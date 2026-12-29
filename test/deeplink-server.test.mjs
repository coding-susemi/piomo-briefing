import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as nodeFs from 'node:fs';
import { existsSync, mkdirSync, readFileSync, utimesSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { join } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { crc32, deflateSync } from 'node:zlib';
import vm from 'node:vm';
import { createBriefingExtension } from '../extension.mjs';
import { genericNotice, readNotification, recordBoardEvent } from '../src/board-events.mjs';
import { applyBoardAnswer, applyDecide } from '../src/decide.mjs';
import { acceptFeedback } from '../src/feedback-store.mjs';
import { createLookup, deleteLookup } from '../src/lookup-store.mjs';
import { createProject, readProjectRegistry, tombstoneProject } from '../src/project-registry.mjs';
import { bindAssignee } from '../src/assignee-registry.mjs';
import { buildViewModel, renderPage } from '../src/render.mjs';
import { appendReportRevision, readReportHead } from '../src/report-versions.mjs';
import { cspHeader } from '../src/server.mjs';
import { createServerHost } from '../src/server-host.mjs';
import { openStore } from '../src/store.mjs';
import { makeCtx, makeFakePi } from './helpers/fake-pi.mjs';
import { tempDir } from './helpers/temp.mjs';

const ASSET_PNG_NAME = '84fecfda2b6702dc6015b4307ae048524399b4d6493664f11ecc3fc124a7ce37.png';
const ASSET_PNG = readFileSync(new URL(`./fixtures/board-assets/${ASSET_PNG_NAME}`, import.meta.url));
const NOW = Date.UTC(2026, 6, 1, 12, 0, 0);
const DAY_MS = 24 * 3600 * 1000;

let portSlot = 0;
const nextPortBase = () => 48700 + (process.pid % 20) * 24 + (portSlot++ % 2) * 12;

function makeDistinctPng(r, g, b) {
  const chunk = (type, data) => {
    const out = Buffer.alloc(12 + data.length);
    out.writeUInt32BE(data.length, 0);
    out.write(type, 4, 4, 'latin1');
    data.copy(out, 8);
    out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)) >>> 0, 8 + data.length);
    return out;
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(1, 0); ihdr.writeUInt32BE(1, 4);
  ihdr[8] = 8; ihdr[9] = 2;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(Buffer.from([0, r, g, b]))),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

function httpRequest({ port, method = 'GET', path, headers = {}, body }) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1', port, method, path, agent: false,
      headers: { Host: `127.0.0.1:${port}`, ...headers },
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const buf = Buffer.concat(chunks);
        resolve({ status: res.statusCode, headers: res.headers, buf, body: buf.toString('utf8') });
      });
    });
    req.on('error', reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

function decisionSpec(question) {
  return {
    question,
    options: {
      A: { text: '안 A', consequence: '빠름' },
      B: { text: '안 B', consequence: '안전' },
    },
    recommend: 'A',
    reason: '근거',
    blocks: true,
  };
}

function briefPayload(over = {}) {
  return {
    title: 'Phase1 테스트',
    status: 'in_progress',
    headline: '깊은 링크 점검',
    changes: [],
    done: [],
    next: '다음 단계',
    decisions: [],
    ...over,
  };
}

async function startLeadExtension(t, { now: nowOpt, canRead, notificationTransport, fs } = {}) {
  const { dir } = tempDir(t, 'omo-deeplink-');
  const stateDir = join(dir, 'state');
  const portBase = nextPortBase();
  let clock = NOW;
  const now = nowOpt ?? (() => clock);
  const fake = makeFakePi();
  const { ctx } = makeCtx({ sid: 'sess-lead', cwd: 'C:/work/secret-alpha-repo' });
  createBriefingExtension({
    stateDir,
    server: true,
    env: { OMO_BRIEFING_PORT_BASE: String(portBase) },
    now,
    hostOptions: { now },
    renderOpts: { sleep: () => {} },
    openPage: () => ({}),
    createDeliverer: () => ({ wake: async () => {}, pendingIds: () => [], dispose: async () => {} }),
    createMirror: () => ({ attach: async () => {}, dispose: async () => {} }),
    createWorkersLive: () => ({ start() {}, stop() {}, noteTaskIds() {}, onRpcEvent() {}, pause() {}, resume() {} }),
    ...(canRead ? { canRead } : {}),
    ...(notificationTransport ? { notificationTransport } : {}),
    ...(fs ? { fs } : {}),
  })(fake.pi);
  await fake.emit('session_start', { reason: 'startup' }, ctx);
  t.after(async () => {
    await fake.emit('session_shutdown', { reason: 'quit' }, ctx);
  });
  const serverInfo = JSON.parse(readFileSync(join(stateDir, 'server.json'), 'utf8'));
  const store = openStore(stateDir);
  const meta = () => JSON.parse(readFileSync(join(stateDir, 'sessions', 'sess-lead', 'meta.json'), 'utf8'));
  const readToken = async () => {
    const r = await httpRequest({ port: serverInfo.port, path: '/' });
    const m = /<meta name="omo-board-token" content="([^"]+)">/.exec(r.body);
    assert.ok(m, 'server mode page exposes board write token');
    return m[1];
  };
  return {
    dir, stateDir, store, port: serverInfo.port, ctx, fake, meta, readToken,
    advanceClock: (ms) => { clock += ms; return clock; },
    getClock: () => clock,
    brief: (input) => fake.tool('brief').execute('call', briefPayload(input), undefined, undefined, ctx),
  };
}

function assertCspNonceAndBaseUri(res) {
  const csp = res.headers['content-security-policy'];
  assert.equal(typeof csp, 'string', 'HTML response carries CSP');
  assert.ok(csp.includes("base-uri 'none'"), 'base-uri none intact');
  const m = /script-src 'nonce-([^']+)'/.exec(csp);
  assert.ok(m, 'CSP carries script-src nonce');
  const nonce = m[1];
  assert.equal(csp, cspHeader(nonce));
  const styleNonces = [...res.body.matchAll(/<style nonce="([^"]+)">/g)].map(x => x[1]);
  assert.equal(styleNonces.length, 1);
  assert.equal(styleNonces[0], nonce);
  return nonce;
}

test('happy: /p/.../v/1/pin/... serves 200 with fresh CSP nonce, X-Board-Route, server /assets/..., /l/... and /board/resolve', async (t) => {
  const env = await startLeadExtension(t);
  const shot1 = join(env.dir, 'shot1.png');
  writeFileSync(shot1, ASSET_PNG);

  await env.brief({
    decisions: [decisionSpec('버전 1 결정?')],
    reports: [{ id: 'daily', title: '일일 리포트', summary: 'v1 요약', decisionIndex: 0, images: [{ path: shot1, alt: '캡처1', option: 'A' }] }],
  });
  const m = env.meta();
  const head = readReportHead(env.store, {
    projectId: m.projectId, sourceSessionId: 'sess-lead', sourceReportId: 'daily', incarnationId: m.incarnationId,
  });
  assert.ok(head, 'immutable revision head committed');
  assert.equal(head.rev, 1);

  // Bind assignee and create feedback pin bound to this project & rev 1.
  const reg = readProjectRegistry(env.store);
  bindAssignee(env.store, {
    requestId: randomUUID(), expectedRevision: reg.revision,
    projectId: m.projectId, assigneeSessionId: 'sess-lead', incarnationId: m.incarnationId,
  });
  const pinId = randomUUID();
  const feedbackId = randomUUID();
  acceptFeedback(env.store, {
    projectId: m.projectId, feedbackId, imageBytes: ASSET_PNG,
    redactionReviewed: true, redactionBoxes: [], rev: 1,
    pins: [{ pinId, x: 0.4, y: 0.5, text: '버튼 정렬 확인' }],
  }, env.getClock());

  const deepPath = `/p/${m.projectId}/r/${head.reportId}/v/1/pin/${pinId}`;
  const r1 = await httpRequest({ port: env.port, path: deepPath });
  assert.equal(r1.status, 200);
  assert.match(r1.headers['content-type'], /^text\/html; charset=utf-8/);
  assert.equal(r1.headers['x-board-route'], deepPath);
  const n1 = assertCspNonceAndBaseUri(r1);
  assert.ok(r1.body.includes(`"/assets/${ASSET_PNG_NAME}"`), 'server mode emits root-relative /assets/... for deep links');
  assert.ok(!r1.body.includes(`"assets/${ASSET_PNG_NAME}"`), 'server mode does not emit relative assets/...');

  const r2 = await httpRequest({ port: env.port, path: deepPath });
  assert.equal(r2.status, 200);
  const n2 = assertCspNonceAndBaseUri(r2);
  assert.notEqual(n1, n2, 'fresh CSP nonce per response');

  // /office alias carries CSP nonce & X-Board-Route attestation.
  const office = await httpRequest({ port: env.port, path: '/office' });
  assert.equal(office.status, 200);
  assert.equal(office.headers['x-board-route'], '/office');
  assertCspNonceAndBaseUri(office);

  // /l/<lookupId> HTML shell + GET /board/resolve/<lookupId>.json.
  const { lookupId } = createLookup(env.store, { path: deepPath, expiresAt: env.getClock() + 60_000 }, env.getClock());
  const lookupHtml = await httpRequest({ port: env.port, path: `/l/${lookupId}` });
  assert.equal(lookupHtml.status, 200);
  assert.equal(lookupHtml.headers['x-board-route'], deepPath);
  assertCspNonceAndBaseUri(lookupHtml);

  const lookupJson = await httpRequest({
    port: env.port, path: `/board/resolve/${lookupId}.json`, headers: { 'Sec-Fetch-Site': 'same-origin' },
  });
  assert.equal(lookupJson.status, 200);
  assert.equal(lookupJson.headers['cache-control'], 'no-store');
  assert.equal(lookupJson.headers['x-board-route'], deepPath);
  assert.deepEqual(JSON.parse(lookupJson.body), { ok: true, lookupId, path: deepPath });

  // GET /project-data/<key>/index-0.json & detail-<pid>.json with no-store.
  const vmRes = await httpRequest({ port: env.port, path: '/data.json', headers: { 'Sec-Fetch-Site': 'same-origin' } });
  const vmBody = JSON.parse(vmRes.body);
  assert.ok(vmBody.projectCatalogue?.key, 'server-host wired publishProjects before serving /data.json');
  assert.equal('projectModel' in vmBody, false, 'uncapped projectModel never serialized into /data.json');
  const idxRes = await httpRequest({
    port: env.port, path: `/project-data/${vmBody.projectCatalogue.key}/index-0.json`,
    headers: { 'Sec-Fetch-Site': 'same-origin' },
  });
  assert.equal(idxRes.status, 200);
  assert.equal(idxRes.headers['cache-control'], 'no-store');
  assert.equal(JSON.parse(idxRes.body).items[0].projectId, m.projectId);
  const detRes = await httpRequest({
    port: env.port, path: `/project-data/${vmBody.projectCatalogue.key}/detail-${m.projectId}.json`,
    headers: { 'Sec-Fetch-Site': 'same-origin' },
  });
  assert.equal(detRes.status, 200);
  assert.equal(detRes.headers['cache-control'], 'no-store');
  assert.equal(JSON.parse(detRes.body).items[0].projectId, m.projectId);
});

test('happy: v1 & >30d /assets/<sha>.png authorized via assetAllowed; server-host accepts both assets/ and /assets/', async (t) => {
  const { dir } = tempDir(t, 'omo-hist-asset-');
  const store = openStore(dir);
  const png1 = ASSET_PNG;
  const png2 = makeDistinctPng(10, 200, 30);
  const sha1 = ASSET_PNG_NAME.slice(0, 64);
  const sha2 = createHash('sha256').update(png2).digest('hex');
  const name1 = `${sha1}.png`;
  const name2 = `${sha2}.png`;

  mkdirSync(join(dir, 'assets'), { recursive: true });
  writeFileSync(join(dir, 'assets', name1), png1);
  writeFileSync(join(dir, 'assets', name2), png2);
  utimesSync(join(dir, 'assets', name1), new Date(NOW - 35 * DAY_MS), new Date(NOW - 35 * DAY_MS));

  const { projectId } = createProject(store, {
    requestId: randomUUID(), expectedRevision: 0, name: 'HistProject', ownerSessionId: 'old-lead',
  });
  const source = { projectId, sourceSessionId: 'old-lead', sourceReportId: 'r1', incarnationId: randomUUID() };
  appendReportRevision(store, { ...source, expectedRev: 0, payload: { id: 'r1', title: 'v1', images: [{ sha: sha1, ext: 'png' }] } }, NOW - 35 * DAY_MS);
  appendReportRevision(store, { ...source, expectedRev: 1, payload: { id: 'r1', title: 'v2', images: [{ sha: sha2, ext: 'png' }] } }, NOW - 34 * DAY_MS);
  // Session is >30 days old (absent from buildViewModel) and reports.json is empty.
  store.replace('sessions/old-lead/meta.json', { sessionId: 'old-lead', projectId, lastActivityAt: NOW - 35 * DAY_MS });
  store.replace('sessions/old-lead/reports.json', []);
  store.replace('published.json', { seq: 1, dataHash: 'seed', at: NOW });

  // Also put a live session with root-relative '/assets/...' to verify server-host accepts BOTH prefixes.
  const png3 = makeDistinctPng(220, 40, 90);
  const sha3 = createHash('sha256').update(png3).digest('hex');
  const name3 = `${sha3}.png`;
  writeFileSync(join(dir, 'assets', name3), png3);

  const host = createServerHost({
    stateDir: dir, sessionId: 'host-test', generation: 9,
    isEnabled: () => true,
    readSnapshot: () => store.readSnapshot(),
    buildViewModel: () => ({
      sessions: [{ id: 'live', reports: [{ id: 'live-r', images: [{ src: `/assets/${name3}` }] }] }],
    }),
    getPage: () => '<!doctype html>',
    env: { OMO_BRIEFING_PORT_BASE: String(nextPortBase()) },
    now: () => NOW,
  });
  t.after(() => host.release('quit'));
  const served = await host.ensure();
  const port = Number(new URL(served.url).port);

  const r1 = await httpRequest({ port, path: `/assets/${name1}` });
  assert.equal(r1.status, 200, 'v1 & >30d asset authorized via board-v1/reports/');
  assert.ok(r1.buf.equals(png1));
  const r2 = await httpRequest({ port, path: `/assets/${name2}` });
  assert.equal(r2.status, 200, 'v2 & >30d asset authorized via board-v1/reports/');
  assert.ok(r2.buf.equals(png2));
  const r3 = await httpRequest({ port, path: `/assets/${name3}` });
  assert.equal(r3.status, 200, 'server-host accepts /assets/ prefix in e.assetRefs');
  assert.ok(r3.buf.equals(png3));
  const unknown = await httpRequest({ port, path: `/assets/${'0'.repeat(64)}.png` });
  assert.equal(unknown.status, 404);

  // Tombstoning the project revokes historical revision asset authorization immediately.
  tombstoneProject(store, { requestId: randomUUID(), expectedRevision: 1, projectId });
  const revoked = await httpRequest({ port, path: `/assets/${name1}` });
  assert.equal(revoked.status, 404, 'tombstoned project assets are revoked');
});

test('happy + fail: /board/report/.../v/1.json readOnly+latestRev, v1 decision 409 STALE, v2 decision 200 + hold/reopen preserved', async (t) => {
  const env = await startLeadExtension(t);
  const shot1 = join(env.dir, 's1.png');
  const shot2 = join(env.dir, 's2.png');
  writeFileSync(shot1, ASSET_PNG);
  writeFileSync(shot2, makeDistinctPng(40, 80, 120));

  const res1 = await env.brief({
    decisions: [decisionSpec('1차 결정?')],
    reports: [{ id: 'spec', title: 'v1 제목', summary: '초안', decisionIndex: 0, images: [{ path: shot1, alt: 'v1', option: 'A' }] }],
  });
  const dec1Id = res1.details.newDecisionIds[0];
  const dec1Ref = env.store.readRecord(`decisions/${String(dec1Id).padStart(6, '0')}.json`).decisionRef;

  env.advanceClock(1000);
  const res2 = await env.brief({
    decisions: [decisionSpec('2차 결정?')],
    reports: [{ id: 'spec', title: 'v2 제목', summary: '개정', decisionIndex: 0, images: [{ path: shot2, alt: 'v2', option: 'B' }] }],
  });
  const dec2Id = res2.details.newDecisionIds[0];
  const dec2Ref = env.store.readRecord(`decisions/${String(dec2Id).padStart(6, '0')}.json`).decisionRef;

  const m = env.meta();
  const head = readReportHead(env.store, {
    projectId: m.projectId, sourceSessionId: 'sess-lead', sourceReportId: 'spec', incarnationId: m.incarnationId,
  });
  assert.equal(head.rev, 2);

  // Historical v1 report JSON reports readOnly: true, latestRev: 2.
  const v1Res = await httpRequest({
    port: env.port, path: `/board/report/${head.reportId}/v/1.json`, headers: { 'Sec-Fetch-Site': 'same-origin' },
  });
  assert.equal(v1Res.status, 200);
  const v1 = JSON.parse(v1Res.body);
  assert.equal(v1.readOnly, true);
  assert.equal(v1.latestRev, 2);
  assert.equal(v1.rev, 1);
  assert.equal(v1.payload.title, 'v1 제목');
  assert.match(v1.payload.images[0].src, /^\/assets\/[0-9a-f]{64}\.png$/);

  const v2Res = await httpRequest({
    port: env.port, path: `/board/report/${head.reportId}/v/2.json`, headers: { 'Sec-Fetch-Site': 'same-origin' },
  });
  assert.equal(v2Res.status, 200);
  const v2 = JSON.parse(v2Res.body);
  assert.equal(v2.readOnly, false);
  assert.equal(v2.latestRev, 2);

  // Revision 2 superseded decision #1 via decision-closures/000001.json.
  const closure1 = env.store.readRecord(`decision-closures/${String(dec1Id).padStart(6, '0')}.json`);
  assert.equal(closure1.reason, 'superseded');
  assert.equal(closure1.supersededByRev, 2);

  const token = await env.readToken();
  const origin = `http://127.0.0.1:${env.port}`;
  const postDecision = (payload, extraHeaders = {}) => httpRequest({
    port: env.port, method: 'POST', path: '/board/decision',
    headers: {
      'Content-Type': 'application/json', 'Sec-Fetch-Site': 'same-origin',
      Origin: origin, 'X-Board-Token': token, ...extraHeaders,
    },
    body: typeof payload === 'string' ? payload : JSON.stringify(payload),
  });

  // Guard checks: missing token, bad origin, duplicate key.
  assert.equal((await postDecision({ requestId: randomUUID(), reportId: head.reportId, expectedReportRev: 2, decisionRef: dec2Ref, answer: { option: 'A' } }, { 'X-Board-Token': '' })).status, 403);
  assert.equal((await postDecision({ requestId: randomUUID(), reportId: head.reportId, expectedReportRev: 2, decisionRef: dec2Ref, answer: { option: 'A' } }, { Origin: 'http://evil.invalid' })).status, 403);
  assert.equal((await postDecision(`{"requestId":"${randomUUID()}","reportId":"${head.reportId}","expectedReportRev":2,"decisionRef":"${dec2Ref}","answer":{"option":"A","option":"B"}}`)).status, 400);

  // Old rev v1 returns 409 STALE.
  const stale = await postDecision({
    requestId: randomUUID(), reportId: head.reportId, expectedReportRev: 1, decisionRef: dec1Ref, answer: { option: 'A' },
  });
  assert.equal(stale.status, 409);
  assert.deepEqual(JSON.parse(stale.body), { ok: false, code: 'STALE', latestRev: 2 });
  assert.equal(env.store.readRecord(`answers/${String(dec1Id).padStart(6, '0')}.json`), null);

  // Active hold / reopen preserved on v2.
  const hold = await postDecision({
    requestId: randomUUID(), reportId: head.reportId, expectedReportRev: 2, decisionRef: dec2Ref, answer: { action: 'hold' },
  });
  assert.equal(hold.status, 200);
  assert.equal(env.store.readRecord(`decision-closures/${String(dec2Id).padStart(6, '0')}.json`).reason, 'held');

  const whileHeld = await postDecision({
    requestId: randomUUID(), reportId: head.reportId, expectedReportRev: 2, decisionRef: dec2Ref, answer: { option: 'B' },
  });
  assert.equal(whileHeld.status, 409);
  assert.equal(JSON.parse(whileHeld.body).code, 'HELD');

  const reopen = await postDecision({
    requestId: randomUUID(), reportId: head.reportId, expectedReportRev: 2, decisionRef: dec2Ref, answer: { action: 'reopen' },
  });
  assert.equal(reopen.status, 200);
  assert.equal(env.store.readRecord(`decision-closures/${String(dec2Id).padStart(6, '0')}.json`), null);

  // v2 decision succeeds 200; replay with same requestId returns duplicate: true; conflict returns 409.
  const reqId = randomUUID();
  const ok = await postDecision({
    requestId: reqId, reportId: head.reportId, expectedReportRev: 2, decisionRef: dec2Ref, answer: { option: 'B' },
  });
  assert.equal(ok.status, 200);
  assert.equal(JSON.parse(ok.body).ok, true);
  assert.equal(env.store.readRecord(`answers/${String(dec2Id).padStart(6, '0')}.json`).option, 'B');

  const replay = await postDecision({
    requestId: reqId, reportId: head.reportId, expectedReportRev: 2, decisionRef: dec2Ref, answer: { option: 'B' },
  });
  assert.equal(replay.status, 200);
  assert.equal(JSON.parse(replay.body).duplicate, true);

  const conflict = await postDecision({
    requestId: reqId, reportId: head.reportId, expectedReportRev: 2, decisionRef: dec2Ref, answer: { option: 'A' },
  });
  assert.equal(conflict.status, 409);
  assert.equal(JSON.parse(conflict.body).code, 'REQUEST_ID_CONFLICT');
});

test('fail/adversarial: concurrent claims/<pad6(id)>.json contention between revision supersession and legacy /answer & /decide is mutually exclusive', (t) => {
  const { dir } = tempDir(t, 'omo-claim-race-');
  const store = openStore(dir);
  const { projectId } = createProject(store, {
    requestId: randomUUID(), expectedRevision: 0, name: 'RaceProj', ownerSessionId: 'lead',
  });
  const seedReportAndDecision = (reportKey) => {
    const decisionRef = randomUUID();
    const id = store.allocDecisionId({
      sessionId: 'lead', projectId, decisionRef, createdAt: NOW, source: 'brief', ...decisionSpec(`q-${reportKey}`),
    });
    const source = { projectId, sourceSessionId: 'lead', sourceReportId: reportKey, incarnationId: randomUUID() };
    appendReportRevision(store, { ...source, expectedRev: 0, payload: { id: reportKey, title: 'v1', decisionId: id, decisionRef } }, NOW);
    const pad = `${String(id).padStart(6, '0')}.json`;
    const supersede = (targetStore = store) => appendReportRevision(targetStore, {
      ...source, expectedRev: 1, payload: { id: reportKey, title: 'v2', decisionId: null },
    }, NOW + 10);
    return { id, pad, supersede };
  };

  // (a) Legacy /answer passed precheck; supersession runs right before legacy claim acquisition -> supersession wins, legacy CLOSED.
  {
    const { id, pad, supersede } = seedReportAndDecision('race-a');
    const res = applyBoardAnswer(store, { id, sessionId: 'lead', option: 'A' }, NOW + 20, {
      hooks: { beforeClaim: () => { supersede(); } },
    });
    assert.equal(res.ok, false);
    assert.equal(res.code, 'CLOSED');
    assert.equal(store.readRecord(`answers/${pad}`), null, 'legacy answer never written after supersession');
    assert.deepEqual(store.readRecord(`decision-closures/${pad}`), { id, reason: 'superseded', at: NOW + 10, supersededByRev: 2 });
    assert.equal(existsSync(join(dir, 'claims', pad)), false, 'claim unlinked in finally');
  }

  // (b) Legacy /decide passed precheck; supersession runs at beforeClaim -> supersession wins, /decide writes 0 answers.
  {
    const { id, pad, supersede } = seedReportAndDecision('race-b');
    const res = applyDecide(store, `${id}A`, 'lead', NOW + 20, {
      hooks: { beforeClaim: () => { supersede(); } },
    });
    assert.equal(res.applied.length, 0);
    assert.equal(res.errors[0]?.reason, 'CLOSED');
    assert.equal(store.readRecord(`answers/${pad}`), null);
    assert.equal(store.readRecord(`decision-closures/${pad}`).supersededByRev, 2);
    assert.equal(existsSync(join(dir, 'claims', pad)), false);
  }

  // (c) Supersession holds claims/<pad> live; concurrent legacy /answer & /decide collide mid-claim -> both rejected, supersession wins.
  {
    const { id, pad, supersede } = seedReportAndDecision('race-c');
    let collidedAnswer = null;
    let collidedDecide = null;
    const racingStore = {
      ...store,
      writeNew(rel, data) {
        store.writeNew(rel, data);
        if (rel === `claims/${pad}`) {
          collidedAnswer = applyBoardAnswer(store, { id, sessionId: 'lead', option: 'A' }, NOW + 15);
          collidedDecide = applyDecide(store, `${id}B`, 'lead', NOW + 16);
        }
      },
    };
    supersede(racingStore);
    assert.equal(collidedAnswer.ok, false, 'legacy /answer excluded while supersession holds claim');
    assert.equal(collidedDecide.applied.length, 0, 'legacy /decide excluded while supersession holds claim');
    assert.equal(store.readRecord(`answers/${pad}`), null);
    assert.equal(store.readRecord(`decision-closures/${pad}`).reason, 'superseded');
    assert.equal(existsSync(join(dir, 'claims', pad)), false, 'supersession unlinks its claim in finally');
  }

  // (d) Legacy /answer holds claims/<pad> live; supersession collides mid-claim -> legacy answer wins, 0 superseded closure.
  {
    const { id, pad, supersede } = seedReportAndDecision('race-d');
    const racingStore = {
      ...store,
      writeNew(rel, data) {
        if (rel === `answers/${pad}`) supersede();
        return store.writeNew(rel, data);
      },
    };
    const res = applyBoardAnswer(racingStore, { id, sessionId: 'lead', option: 'B' }, NOW + 20);
    assert.equal(res.ok, true);
    assert.equal(store.readRecord(`answers/${pad}`).option, 'B');
    assert.equal(store.readRecord(`decision-closures/${pad}`), null, 'never both answer and superseded closure');
  }

  // (e) Legacy /decide holds claims/<pad> live; supersession collides mid-claim -> /decide wins, 0 superseded closure.
  {
    const { id, pad, supersede } = seedReportAndDecision('race-e');
    const racingStore = {
      ...store,
      writeNew(rel, data) {
        if (rel === `answers/${pad}`) supersede();
        return store.writeNew(rel, data);
      },
    };
    const res = applyDecide(racingStore, `${id}A`, 'lead', NOW + 20);
    assert.equal(res.applied.length, 1);
    assert.equal(store.readRecord(`answers/${pad}`).option, 'A');
    assert.equal(store.readRecord(`decision-closures/${pad}`), null);
  }

  // (f) Active hold preserved across revision supersession and remains reopenable.
  {
    const { id, pad, supersede } = seedReportAndDecision('race-f');
    assert.equal(applyBoardAnswer(store, { id, sessionId: 'lead', action: 'hold' }, NOW + 5).ok, true);
    supersede();
    assert.equal(store.readRecord(`decision-closures/${pad}`).reason, 'held', 'active hold is never overwritten by superseded');
    assert.equal(existsSync(join(dir, 'claims', pad)), false);
    assert.equal(applyBoardAnswer(store, { id, sessionId: 'lead', action: 'reopen' }, NOW + 25).ok, true);
    assert.equal(store.readRecord(`decision-closures/${pad}`), null);
  }
});

test('happy + parity: file:// snapshot loads .js project data with relative assets/... and preserves legacy byte-equality', (t) => {
  // 1. Project-backed store in file:// mode.
  const { dir } = tempDir(t, 'omo-file-proj-');
  const store = openStore(dir);
  const { projectId } = createProject(store, {
    requestId: randomUUID(), expectedRevision: 0, name: 'OfflineProj', ownerSessionId: 'lead',
  });
  store.replace('sessions/lead/meta.json', { sessionId: 'lead', projectId, incarnationId: randomUUID(), cwd: 'C:/work/offline', lastActivityAt: NOW - 1000 });
  store.writeNew('sessions/lead/briefs/000001.json', {
    at: NOW - 1000, brief: briefPayload({ headline: '오프라인 검증' }),
  });
  store.replace('sessions/lead/reports.json', [{
    id: 'r1', title: '오프라인 그림', summary: '', decisionId: null, at: NOW - 1000,
    images: [{ sha: ASSET_PNG_NAME.slice(0, 64), ext: 'png', alt: 'shot', path: 'C:/work/offline/shot.png' }],
  }]);
  const res = renderPage(store, NOW);
  assert.equal(res.ok, true);

  const evalProject = (rel) => {
    let out = null;
    vm.runInNewContext(store.readText(rel), { window: { __briefProject: (body) => { out = body; } } });
    return JSON.parse(JSON.stringify(out));
  };
  const desc = evalProject('project-data/latest.js');
  assert.equal(desc.total, 1);
  const page0 = evalProject(`project-data/${desc.key}/index-0.js`);
  assert.equal(page0.items[0].projectId, projectId);
  const detail = evalProject(`project-data/${desc.key}/detail-${projectId}.js`);
  assert.equal(detail.items[0].name, 'OfflineProj');

  let fileVm = null;
  vm.runInNewContext(store.readText('data.js'), { window: { __briefData: (m) => { fileVm = m; } } });
  assert.equal(fileVm.projectCatalogue.key, desc.key);
  assert.equal('projectModel' in fileVm, false);
  assert.equal(fileVm.sessions[0].reports[0].images[0].src, `assets/${ASSET_PNG_NAME}`, 'file:// uses relative assets/...');
  assert.equal(store.readText('index.html').includes('omo-board-token'), false);

  // 2. Legacy store (no board-v1/registry.json, no board-v1/flags.json, no projectId/incarnationId) stays byte-identical.
  const { dir: legacyDir } = tempDir(t, 'omo-legacy-eq-');
  const legacyStore = openStore(legacyDir);
  legacyStore.replace('sessions/old/meta.json', { sessionId: 'old', cwd: 'C:/work/legacy', lastActivityAt: NOW - 1000 });
  legacyStore.writeNew('sessions/old/briefs/000001.json', { at: NOW - 1000, brief: briefPayload({ headline: '레거시' }) });
  const withoutStateDir = buildViewModel(legacyStore.readSnapshot(), NOW);
  const withStateDir = buildViewModel(legacyStore.readSnapshot(), NOW, { stateDir: legacyDir });
  const expectedWithStateDir = {
    ...withoutStateDir,
    sessions: withoutStateDir.sessions.map((s) => ({
      ...s,
      briefPath: join(legacyDir, 'sessions', s.id, 'briefs', '000001.json'),
    })),
  };
  assert.equal(JSON.stringify(withStateDir), JSON.stringify(expectedWithStateDir), 'legacy model byte-identical without board metadata/flags');
  assert.equal(renderPage(legacyStore, NOW).ok, true);
  assert.equal(existsSync(join(legacyDir, 'project-data')), false, 'legacy render writes no project-data');
  let legacyData = null;
  vm.runInNewContext(legacyStore.readText('data.js'), { window: { __briefData: (m) => { legacyData = m; } } });
  for (const key of ['flags', 'projects', 'projectCatalogue', 'projectPublicationError']) {
    assert.equal(key in legacyData, false, `legacy data.js omits ${key}`);
  }
});

test('fail/adversarial: /nope stays plain 404 w/o CSP; tampered parent & denied /p/... /l/... non-disclosing; /project-data/../... rejected', async (t) => {
  let allowRead = true;
  const env = await startLeadExtension(t, { canRead: () => allowRead });
  const shot = join(env.dir, 's.png');
  writeFileSync(shot, ASSET_PNG);
  await env.brief({
    reports: [{ id: 'secret-rep', title: 'CONFIDENTIAL_TITLE_999', summary: 'PRIVATE_SUMMARY', images: [{ path: shot, alt: 'a' }] }],
  });
  const m = env.meta();
  const head = readReportHead(env.store, {
    projectId: m.projectId, sourceSessionId: 'sess-lead', sourceReportId: 'secret-rep', incarnationId: m.incarnationId,
  });
  const other = createProject(env.store, {
    requestId: randomUUID(), expectedRevision: 1, name: 'OtherProject', ownerSessionId: 'other',
  });
  const deleted = createProject(env.store, {
    requestId: randomUUID(), expectedRevision: 2, name: 'DeletedSecretName', ownerSessionId: 'other',
  });
  tombstoneProject(env.store, { requestId: randomUUID(), expectedRevision: 3, projectId: deleted.projectId });
  const { lookupId: expiredLookup } = createLookup(env.store, { path: `/p/${m.projectId}`, expiresAt: env.getClock() + 1000 }, env.getClock());
  deleteLookup(env.store, expiredLookup, env.getClock() + 1);

  // Unknown path /nope stays plain-text 404 WITHOUT CSP (preserving test/server.test.mjs:229).
  const nope = await httpRequest({ port: env.port, path: '/nope' });
  assert.equal(nope.status, 404);
  assert.match(nope.headers['content-type'], /^text\/plain/);
  assert.equal(nope.headers['content-security-policy'], undefined, '/nope carries no CSP');

  const assertNonDisclosing = (res, expectedStatus) => {
    assert.equal(res.status, expectedStatus);
    assert.match(res.headers['content-type'], /^text\/html; charset=utf-8/);
    assertCspNonceAndBaseUri(res);
    assert.equal(res.headers['x-board-route'], undefined, 'denied HTML shell never attests X-Board-Route');
    for (const secret of ['omo-board-token', '__briefData', 'CONFIDENTIAL_TITLE_999', 'PRIVATE_SUMMARY', 'DeletedSecretName', 'secret-alpha-repo', m.projectId, head.reportId]) {
      assert.equal(res.body.includes(secret), false, `denied shell must not disclose ${secret}`);
    }
  };

  // Tampered parent on /p/... -> 404 non-disclosing HTML shell.
  assertNonDisclosing(await httpRequest({ port: env.port, path: `/p/${other.projectId}/r/${head.reportId}/v/1` }), 404);
  assertNonDisclosing(await httpRequest({ port: env.port, path: `/p/not-a-valid-project` }), 404);
  // Deleted project & deleted lookup -> 410 non-disclosing HTML shell.
  assertNonDisclosing(await httpRequest({ port: env.port, path: `/p/${deleted.projectId}` }), 410);
  assertNonDisclosing(await httpRequest({ port: env.port, path: `/l/${expiredLookup}` }), 410);
  // Scope denial -> 403 non-disclosing HTML shell.
  allowRead = false;
  assertNonDisclosing(await httpRequest({ port: env.port, path: `/p/${m.projectId}/r/${head.reportId}/v/1` }), 403);
  assert.equal((await httpRequest({ port: env.port, path: `/board/report/${head.reportId}/v/1.json`, headers: { 'Sec-Fetch-Site': 'same-origin' } })).status, 403);
  allowRead = true;

  // Traversal & .js rejection on /project-data/ + Sec-Fetch-Site gate.
  for (const badPath of ['/project-data/../latest.json', '/project-data/%2e%2e/latest.json', '/project-data/latest.json', '/project-data/latest.js']) {
    const r = await httpRequest({ port: env.port, path: badPath, headers: { 'Sec-Fetch-Site': 'same-origin' } });
    assert.equal(r.status, 404, badPath);
  }
  for (const gatedPath of [`/board/report/${head.reportId}/v/1.json`, `/board/resolve/${expiredLookup}.json`, '/project-data/latest.json']) {
    const cross = await httpRequest({ port: env.port, path: gatedPath, headers: { 'Sec-Fetch-Site': 'cross-site' } });
    assert.equal(cross.status, 403, `cross-site rejected on ${gatedPath}`);
  }
});

test('extension: writes immutable rev before head.json and emits board-events with default-OFF outbox and live X-Board-Route flush', async (t) => {
  // 1. Verify write order (rev-000001.json before head.json) and default notifications=false (0 dispatches, 0 backlog).
  const writeLog = [];
  const wrappedFs = {
    ...nodeFs,
    writeFileSync(p, ...rest) {
      const s = String(p).replace(/\\/g, '/');
      if (s.includes('/board-v1/reports/')) writeLog.push(s);
      return nodeFs.writeFileSync(p, ...rest);
    },
    renameSync(src, dst) {
      const s = String(dst).replace(/\\/g, '/');
      if (s.includes('/board-v1/reports/')) writeLog.push(s);
      return nodeFs.renameSync(src, dst);
    },
  };
  const sent = [];
  const env = await startLeadExtension(t, {
    fs: wrappedFs,
    notificationTransport: async (body) => ({ id: `rcpt-${sent.push(body)}` }),
  });
  const shot = join(env.dir, 'rev.png');
  writeFileSync(shot, ASSET_PNG);
  await env.brief({
    status: 'done',
    decisions: [decisionSpec('배포할까요?')],
    reports: [{ id: 'release', title: '릴리즈', summary: '준비 완료', decisionIndex: 0, images: [{ path: shot, alt: 'a', option: 'A' }] }],
  });
  const revIdx = writeLog.findIndex(p => /\/rev-000001\.json$/.test(p));
  const headIdx = writeLog.findIndex(p => /\/head\.json$/.test(p));
  assert.ok(revIdx >= 0 && headIdx > revIdx, 'immutable rev-000001.json written strictly before head.json');
  assert.equal(sent.length, 0, 'flags.notifications=false sends 0 external messages');
  assert.equal(env.store.readText('board-v1/events/pending.json'), null, 'disabled notifications create no backlog');

  // 2. Enable notifications flag: brief_update (fix_ready), decision, and feedback review_requested/reopen emit & flush via live X-Board-Route!
  const dispatched = [];
  let onDispatch = null;
  const envLive = await startLeadExtension(t, {
    notificationTransport: async (body) => {
      dispatched.push(body);
      onDispatch?.();
      return { id: `live-${dispatched.length}` };
    },
  });
  envLive.store.replace('board-v1/flags.json', { notifications: true });
  const waitForCount = (n) => new Promise((resolve, reject) => {
    if (dispatched.length >= n) { resolve(); return; }
    const timer = setTimeout(() => reject(new Error(`timed out waiting for ${n} dispatches (got ${dispatched.length})`)), 5000);
    onDispatch = () => {
      if (dispatched.length >= n) { clearTimeout(timer); onDispatch = null; resolve(); }
    };
  });

  const shot2 = join(envLive.dir, 'done.png');
  writeFileSync(shot2, ASSET_PNG);
  const doneBrief = await envLive.brief({
    status: 'done',
    headline: '빌드 통과 완료',
    decisions: [decisionSpec('최종 승인?')],
    reports: [{ id: 'final', title: '최종 보고', summary: '통과', decisionIndex: 0, images: [{ path: shot2, alt: 'ok', option: 'A' }] }],
  });
  await waitForCount(2);
  assert.equal(dispatched.some(d => d.text.includes('빌드 통과 완료') && d.text.includes('조회 ID:')), true, 'brief_update flushed with live X-Board-Route & lookupId');
  assert.equal(dispatched.some(d => d.text.includes('최종 승인?') && d.text.includes('조회 ID:')), true, 'decision event flushed with live X-Board-Route & lookupId');

  // Feedback review_requested & reopen emit board-events and flush through outbox.
  const ml = envLive.meta();
  const regLive = readProjectRegistry(envLive.store);
  bindAssignee(envLive.store, {
    requestId: randomUUID(), expectedRevision: regLive.revision,
    projectId: ml.projectId, assigneeSessionId: 'sess-lead', incarnationId: ml.incarnationId,
  });
  const feedbackId = randomUUID();
  const pinId = randomUUID();
  acceptFeedback(envLive.store, {
    projectId: ml.projectId, feedbackId, imageBytes: ASSET_PNG,
    redactionReviewed: true, redactionBoxes: [],
    pins: [{ pinId, x: 0.2, y: 0.3, text: '헤더 간격 확인 요청' }],
  }, envLive.getClock());

  const token = await envLive.readToken();
  const origin = `http://127.0.0.1:${envLive.port}`;
  const postFeedbackAction = (action, expectedRevision) => httpRequest({
    port: envLive.port, method: 'POST', path: '/feedback/action',
    headers: { 'Content-Type': 'application/json', 'Sec-Fetch-Site': 'same-origin', Origin: origin, 'X-Board-Token': token },
    body: JSON.stringify({ projectId: ml.projectId, feedbackId, pinId, action, expectedRevision }),
  });
  assert.equal((await postFeedbackAction('in_progress', 1)).status, 200);
  assert.equal((await postFeedbackAction('review_requested', 2)).status, 200);
  await waitForCount(3);
  assert.equal(dispatched[2].text.includes('헤더 간격 확인 요청'), true, 'review_requested flushed');
  assert.equal((await postFeedbackAction('resolve', 3)).status, 200);
  assert.equal((await postFeedbackAction('reopen', 4)).status, 200);
  await waitForCount(4);
  assert.equal(dispatched[3].text.includes('헤더 간격 확인 요청'), true, 'reopen flushed');

  const decId = doneBrief.details.newDecisionIds[0];
  const receipt = readNotification(envLive.store, { eventId: `dec-${decId}`, rev: 1 });
  assert.equal(receipt.status, 'sent');
});

test('fail/adversarial: canRead enforces 403 on POST /board/decision (current, stale, replay), GET /project-data/*, ?projectId= report probe, and nested images[].sha', async (t) => {
  let canReadImpl = () => true;
  const env = await startLeadExtension(t, { canRead: (route, event) => canReadImpl(route, event) });
  const shot = join(env.dir, 'auth.png');
  writeFileSync(shot, ASSET_PNG);

  const res1 = await env.brief({
    decisions: [decisionSpec('1차 결정?')],
    reports: [{ id: 'auth-rep', title: 'SECRET_V1', summary: 'v1', decisionIndex: 0, images: [{ path: shot, alt: 'v1', option: 'A' }] }],
  });
  const dec1Id = res1.details.newDecisionIds[0];
  const dec1Ref = env.store.readRecord(`decisions/${String(dec1Id).padStart(6, '0')}.json`).decisionRef;

  env.advanceClock(1000);
  const res2 = await env.brief({
    decisions: [decisionSpec('2차 결정?')],
    reports: [{ id: 'auth-rep', title: 'SECRET_V2', summary: 'v2', decisionIndex: 0, images: [{ path: shot, alt: 'v2', option: 'B' }] }],
  });
  const dec2Id = res2.details.newDecisionIds[0];
  const dec2Ref = env.store.readRecord(`decisions/${String(dec2Id).padStart(6, '0')}.json`).decisionRef;

  const m = env.meta();
  const other = createProject(env.store, {
    requestId: randomUUID(), expectedRevision: 1, name: 'AllowedOtherProject', ownerSessionId: 'other-lead',
  });
  const head = readReportHead(env.store, {
    projectId: m.projectId, sourceSessionId: 'sess-lead', sourceReportId: 'auth-rep', incarnationId: m.incarnationId,
  });
  assert.equal(head.rev, 2);

  // Trigger project publication & capture key and token while allowed.
  const vmRes = await httpRequest({ port: env.port, path: '/data.json', headers: { 'Sec-Fetch-Site': 'same-origin' } });
  assert.equal(vmRes.status, 200);
  const pubKey = JSON.parse(vmRes.body).projectCatalogue.key;
  assert.ok(pubKey);
  const token = await env.readToken();
  const origin = `http://127.0.0.1:${env.port}`;
  const postDecision = (payload) => httpRequest({
    port: env.port, method: 'POST', path: '/board/decision',
    headers: {
      'Content-Type': 'application/json', 'Sec-Fetch-Site': 'same-origin',
      Origin: origin, 'X-Board-Token': token,
    },
    body: JSON.stringify(payload),
  });

  // 1. Blocker 1: canRead denies scope -> POST /board/decision returns 403 UNAUTHORIZED with zero writes
  //    for BOTH current and stale expectedReportRev (no 409 STALE / latestRev disclosure).
  canReadImpl = () => false;
  const reqCurrent = randomUUID();
  const deniedCurrent = await postDecision({
    requestId: reqCurrent, reportId: head.reportId, expectedReportRev: 2, decisionRef: dec2Ref, answer: { option: 'A' },
  });
  assert.equal(deniedCurrent.status, 403);
  assert.equal(deniedCurrent.headers['cache-control'], 'no-store');
  assert.deepEqual(JSON.parse(deniedCurrent.body), { ok: false, code: 'UNAUTHORIZED' });
  assert.equal(env.store.readRecord(`answers/${String(dec2Id).padStart(6, '0')}.json`), null);
  assert.equal(env.store.readRecord(`board-v1/decision-requests/${reqCurrent}.json`), null);

  const reqStale = randomUUID();
  const deniedStale = await postDecision({
    requestId: reqStale, reportId: head.reportId, expectedReportRev: 1, decisionRef: dec1Ref, answer: { option: 'A' },
  });
  assert.equal(deniedStale.status, 403);
  assert.equal(deniedStale.headers['cache-control'], 'no-store');
  assert.deepEqual(JSON.parse(deniedStale.body), { ok: false, code: 'UNAUTHORIZED' });
  assert.equal('latestRev' in JSON.parse(deniedStale.body), false, 'scope-denied stale POST must not disclose latestRev');
  assert.equal(env.store.readRecord(`answers/${String(dec1Id).padStart(6, '0')}.json`), null);
  assert.equal(env.store.readRecord(`board-v1/decision-requests/${reqStale}.json`), null);

  // Decision-kind-only denial also blocks POST /board/decision with zero writes.
  canReadImpl = (route) => route?.kind !== 'decision';
  const reqDecOnly = randomUUID();
  const deniedDecOnly = await postDecision({
    requestId: reqDecOnly, reportId: head.reportId, expectedReportRev: 2, decisionRef: dec2Ref, answer: { option: 'B' },
  });
  assert.equal(deniedDecOnly.status, 403);
  assert.deepEqual(JSON.parse(deniedDecOnly.body), { ok: false, code: 'UNAUTHORIZED' });
  assert.equal(env.store.readRecord(`answers/${String(dec2Id).padStart(6, '0')}.json`), null);
  assert.equal(env.store.readRecord(`board-v1/decision-requests/${reqDecOnly}.json`), null);

  // Commit while allowed, then revoke scope -> replay of prior requestId must still return 403 (checked before prior).
  canReadImpl = () => true;
  const reqCommitted = randomUUID();
  const committed = await postDecision({
    requestId: reqCommitted, reportId: head.reportId, expectedReportRev: 2, decisionRef: dec2Ref, answer: { option: 'B' },
  });
  assert.equal(committed.status, 200);
  canReadImpl = () => false;
  const deniedReplay = await postDecision({
    requestId: reqCommitted, reportId: head.reportId, expectedReportRev: 2, decisionRef: dec2Ref, answer: { option: 'B' },
  });
  assert.equal(deniedReplay.status, 403);
  assert.deepEqual(JSON.parse(deniedReplay.body), { ok: false, code: 'UNAUTHORIZED' });

  // 2. Blocker 2: GET /project-data/<key>/detail-<pid>.json, index-0.json, and error.json return 403 when denied.
  for (const path of [
    `/project-data/${pubKey}/detail-${m.projectId}.json`,
    `/project-data/${pubKey}/index-0.json`,
    '/project-data/error.json',
  ]) {
    const r = await httpRequest({ port: env.port, path, headers: { 'Sec-Fetch-Site': 'same-origin' } });
    assert.equal(r.status, 403, path);
    assert.equal(r.headers['cache-control'], 'no-store', path);
    assert.deepEqual(JSON.parse(r.body), { ok: false, code: 'UNAUTHORIZED' }, path);
  }

  // Project-scoped canRead allows only the permitted project detail and denies other details & index-0.
  canReadImpl = (route) => route?.projectId === other.projectId;
  const otherDetail = await httpRequest({
    port: env.port, path: `/project-data/${pubKey}/detail-${other.projectId}.json`,
    headers: { 'Sec-Fetch-Site': 'same-origin' },
  });
  assert.equal(otherDetail.status, 200);
  assert.equal(JSON.parse(otherDetail.body).items[0].projectId, other.projectId);
  const deniedLeadDetail = await httpRequest({
    port: env.port, path: `/project-data/${pubKey}/detail-${m.projectId}.json`,
    headers: { 'Sec-Fetch-Site': 'same-origin' },
  });
  assert.equal(deniedLeadDetail.status, 403);
  const deniedIndex = await httpRequest({
    port: env.port, path: `/project-data/${pubKey}/index-0.json`,
    headers: { 'Sec-Fetch-Site': 'same-origin' },
  });
  assert.equal(deniedIndex.status, 403);

  // 3. Polish: explicit ?projectId= on GET /board/report/<rid>/v/<rev>.json checks canRead before readReportRevision (403, not 404).
  canReadImpl = () => false;
  const probeMissing = await httpRequest({
    port: env.port, path: `/board/report/${randomUUID()}/v/1.json?projectId=${m.projectId}`,
    headers: { 'Sec-Fetch-Site': 'same-origin' },
  });
  assert.equal(probeMissing.status, 403);
  assert.deepEqual(JSON.parse(probeMissing.body), { ok: false, code: 'UNAUTHORIZED' });
  canReadImpl = () => true;
  const allowedMissing = await httpRequest({
    port: env.port, path: `/board/report/${randomUUID()}/v/1.json?projectId=${m.projectId}`,
    headers: { 'Sec-Fetch-Site': 'same-origin' },
  });
  assert.equal(allowedMissing.status, 404);

  // 4. Polish: board-events 64-hex sha exemption applies ONLY to top-level images[] array entries.
  env.store.replace('board-v1/flags.json', { notifications: true });
  const hex64 = 'a'.repeat(64);
  const routePath = `/p/${m.projectId}/r/${head.reportId}/v/2`;
  recordBoardEvent(env.store, {
    eventId: 'sha-top', rev: 2, projectId: m.projectId, kind: 'progress', path: routePath,
    summary: '정상 이미지 요약', images: [{ sha: hex64, ext: 'png' }],
  }, env.getClock());
  assert.equal(readNotification(env.store, { eventId: 'sha-top', rev: 2 }).summary, '정상 이미지 요약');

  recordBoardEvent(env.store, {
    eventId: 'sha-nested', rev: 2, projectId: m.projectId, kind: 'progress', path: routePath,
    summary: '중첩 이미지 비밀', nested: { images: [{ sha: hex64, ext: 'png' }] },
  }, env.getClock());
  assert.equal(readNotification(env.store, { eventId: 'sha-nested', rev: 2 }).summary, genericNotice);

  recordBoardEvent(env.store, {
    eventId: 'sha-obj', rev: 2, projectId: m.projectId, kind: 'progress', path: routePath,
    summary: '비배열 이미지 비밀', images: { sha: hex64 },
  }, env.getClock());
  assert.equal(readNotification(env.store, { eventId: 'sha-obj', rev: 2 }).summary, genericNotice);
});
