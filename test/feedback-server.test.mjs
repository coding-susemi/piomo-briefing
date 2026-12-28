import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { crc32, deflateSync } from 'node:zlib';
import { createBoardServer } from '../src/server.mjs';
import { createServerHost } from '../src/server-host.mjs';
import { createBriefingExtension } from '../extension.mjs';
import { openStore } from '../src/store.mjs';
import { createProject, readProjectRegistry } from '../src/project-registry.mjs';
import { bindAssignee, rebindTriage, routeAssignee } from '../src/assignee-registry.mjs';
import { acceptFeedback, activeFeedback, applyFeedbackAction, readFeedback } from '../src/feedback-store.mjs';
import { readOfficeTelemetry, recordOfficeTelemetry } from '../src/office-telemetry.mjs';
import { PROJECT_ID, UUID } from '../src/board-ledger.mjs';
import { tempDir } from './helpers/temp.mjs';
import { makeFakeSession } from './helpers/fake-session.mjs';

const TOKEN = 'phase0-test-token-0123456789abcdef';
const PORT_BASE = 47400;
const seenCors = [];

const makeCleanPng = (w, h) => {
  const chunk = (t, d) => { const b = Buffer.alloc(12 + d.length); b.writeUInt32BE(d.length, 0); b.write(t, 4, 'latin1'); d.copy(b, 8); b.writeUInt32BE(crc32(b.subarray(4, 8 + d.length)), 8 + d.length); return b; };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2;
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(Buffer.alloc(h * (1 + w * 3)), { level: 0 })), chunk('IEND', Buffer.alloc(0))]);
};
const SMALL_PNG = makeCleanPng(4, 4);
const BIG_PNG = makeCleanPng(1024, 2600); // ~7.99 MiB valid metadata-free PNG (~10.65 MiB base64)
const makePin = (text = 'fix button') => ({ pinId: randomUUID(), x: 0.25, y: 0.5, text });
const wHeaders = (port, extra = {}) => ({
  Host: `127.0.0.1:${port}`, 'Sec-Fetch-Site': 'same-origin', Origin: `http://127.0.0.1:${port}`,
  'Content-Type': 'application/json', 'X-Board-Token': TOKEN, ...extra,
});

function rawRequest({ port, method = 'GET', path = '/', headers = {}, body }) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path, agent: false, headers: { Host: `127.0.0.1:${port}`, ...headers } }, (res) => {
      for (const k of Object.keys(res.headers)) if (k.toLowerCase().startsWith('access-control-')) seenCors.push(`${method} ${path}:${k}`);
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => { const buf = Buffer.concat(chunks); resolve({ status: res.statusCode, headers: res.headers, buf, text: buf.toString('utf8') }); });
    });
    req.on('error', reject);
    req.end(body);
  });
}

async function startWiredBoard(t, opts = {}) {
  const { dir, onDispose } = tempDir(t, 'fb-srv-');
  const store = openStore(dir);
  const now = opts.now ?? (() => Date.UTC(2026, 11, 1));
  const sessionId = 'lead-1';
  const incarnationId = randomUUID();
  const { projectId } = createProject(store, { requestId: randomUUID(), expectedRevision: 0, name: 'Demo', ownerSessionId: sessionId });
  store.replace(`sessions/${sessionId}/meta.json`, { sessionId, projectId, incarnationId, hostPid: process.pid, answerKinds: ['option', 'text', 'annotation', 'feedback'] });
  bindAssignee(store, { requestId: randomUUID(), expectedRevision: 1, projectId, assigneeSessionId: sessionId, incarnationId });
  const wrap = (fn) => (a) => { try { return fn(a); } catch (e) { return { status: e.status ?? 500, json: { ok: false, code: e.code ?? 'IO_ERROR' } }; } };
  const srv = createBoardServer({
    getPage: () => '<!doctype html>', getViewModel: () => ({ seq: 1, sessions: [] }),
    generation: 1, portBase: PORT_BASE, portCount: 10, token: opts.token === undefined ? TOKEN : opts.token,
    assetsDir: join(dir, 'assets'), assetAllowed: () => false, privateAssetsDir: join(dir, 'board-v1', 'assets'),
    bodyTimeoutMs: opts.bodyTimeoutMs ?? 2000, feedbackBodyTimeoutMs: opts.feedbackBodyTimeoutMs ?? 15000,
    onAnswer: opts.onAnswer ?? (() => ({ status: 200, json: { ok: true } })),
    onFeedback: opts.onFeedback ?? wrap((b) => { const r = acceptFeedback(store, { ...b, imageBytes: Buffer.from(b.imageBase64, 'base64') }, now()); return { status: r.status, json: { ok: true, duplicate: r.duplicate, feedbackId: r.feedbackId, revision: r.revision } }; }),
    onFeedbackAction: opts.onFeedbackAction ?? wrap((b) => { const r = applyFeedbackAction(store, b, now()); return { status: r.status, json: { ok: true, revision: r.revision, pin: r.pin } }; }),
    getFeedback: (fid) => readFeedback(store, fid),
    getFeedbackImage: (fid, sha) => { const rec = readFeedback(store, fid); return rec && activeFeedback(rec, now()) && rec.image?.sha256 === sha ? { ok: true, sha256: sha } : null; },
    getProjectsRegistry: () => ({ status: 200, json: { ok: true, ...readProjectRegistry(store) } }),
    onProjectsRegistry: opts.onProjectsRegistry ?? wrap((b) => ({ status: 200, json: { ok: true, ...({ create: createProject, bind: bindAssignee, route: routeAssignee, rebind_triage: rebindTriage }[b.action])(store, b) } })),
    onOfficeTelemetry: opts.onOfficeTelemetry ?? wrap((b) => ({ status: 200, json: { ok: true, ...recordOfficeTelemetry(store, b) } })),
  });
  const { port } = await srv.start();
  onDispose(() => srv.close());
  return { dir, store, srv, port, projectId, sessionId, incarnationId };
}

test('POST /feedback handles ~8 MiB PNG fast, replays idempotently, gates private image, and runs pin actions', async (t) => {
  const { port, projectId } = await startWiredBoard(t);
  const feedbackId = randomUUID();
  const pins = [makePin('p1'), makePin('p2'), makePin('p3')];
  const payload = { projectId, feedbackId, imageBase64: BIG_PNG.toString('base64'), redactionReviewed: true, redactionBoxes: [{ x: 0.1, y: 0.1, w: 0.2, h: 0.2 }], pins };
  const body = JSON.stringify(payload);
  assert.ok(Buffer.byteLength(body) > 10_000_000 && Buffer.byteLength(body) <= 11_250_348);

  const t0 = performance.now();
  const res = await rawRequest({ port, method: 'POST', path: '/feedback', headers: wHeaders(port), body });
  assert.equal(res.status, 202);
  assert.ok(performance.now() - t0 < 3000, '8 MiB scan/ingest must stay fast');
  assert.deepEqual(JSON.parse(res.text), { ok: true, duplicate: false, feedbackId, revision: 1 });
  const replay = await rawRequest({ port, method: 'POST', path: '/feedback', headers: wHeaders(port), body });
  assert.deepEqual([replay.status, JSON.parse(replay.text).duplicate], [200, true]);
  const conflict = await rawRequest({ port, method: 'POST', path: '/feedback', headers: wHeaders(port), body: JSON.stringify({ ...payload, pins: [{ ...pins[0], text: 'mutated' }, pins[1], pins[2]] }) });
  assert.deepEqual([conflict.status, JSON.parse(conflict.text).code], [409, 'REQUEST_ID_CONFLICT']);

  const metaRes = await rawRequest({ port, path: `/feedback/${feedbackId}.json`, headers: { 'Sec-Fetch-Site': 'same-origin' } });
  assert.deepEqual([metaRes.status, metaRes.headers['cache-control']], [200, 'no-store']);
  const sha = createHash('sha256').update(BIG_PNG).digest('hex');
  assert.equal(JSON.parse(metaRes.text).image.sha256, sha);

  const imgPath = `/feedback/${feedbackId}/image/${sha}`;
  for (const [p, h, st] of [
    [imgPath, { 'Sec-Fetch-Site': 'same-origin' }, 403],
    [`${imgPath}?token=${TOKEN}`, { 'Sec-Fetch-Site': 'same-origin' }, 403],
    [imgPath, { 'Sec-Fetch-Site': 'none', 'X-Board-Token': TOKEN }, 403],
    [imgPath, { 'X-Board-Token': TOKEN }, 403],
    [`/assets/${sha}.png`, { 'Sec-Fetch-Site': 'same-origin' }, 404],
  ]) assert.equal((await rawRequest({ port, path: p, headers: h })).status, st, p);

  const imgRes = await rawRequest({ port, path: imgPath, headers: { 'Sec-Fetch-Site': 'same-origin', 'X-Board-Token': TOKEN } });
  assert.deepEqual([imgRes.status, imgRes.headers['content-type'], imgRes.headers['cache-control'], imgRes.headers['x-content-type-options'], imgRes.headers['x-frame-options']],
    [200, 'image/png', 'no-store', 'nosniff', 'DENY']);
  assert.equal(Buffer.compare(imgRes.buf, BIG_PNG), 0);

  let rev = 1;
  for (const action of ['in_progress', 'review_requested', 'resolve', 'confirm_resolved', 'reopen']) {
    const act = await rawRequest({ port, method: 'POST', path: '/feedback/action', headers: wHeaders(port), body: JSON.stringify({ projectId, feedbackId, pinId: pins[0].pinId, action, expectedRevision: rev }) });
    assert.equal(act.status, 200, action);
    const parsed = JSON.parse(act.text);
    rev = parsed.revision;
    if (action === 'confirm_resolved') assert.equal(typeof parsed.pin.humanConfirmedAt, 'number');
    if (action === 'reopen') assert.deepEqual([parsed.pin.status, parsed.pin.reopenSeq, parsed.pin.humanConfirmedAt], ['queued', 1, null]);
  }
  assert.equal((await rawRequest({ port, method: 'POST', path: '/feedback/action', headers: wHeaders(port), body: JSON.stringify({ projectId, feedbackId, pinId: pins[0].pinId, action: 'in_progress', expectedRevision: 1 }) })).status, 409);
});

test('gate chain, 405 without token, size caps, separate timeouts, dup keys, telemetry, registry, and write slot', async (t) => {
  let called = 0;
  let releaseGate; const gateHeld = new Promise((r) => { releaseGate = r; });
  let entered; const onEnter = new Promise((r) => { entered = r; });
  const { port, store, projectId, sessionId, incarnationId } = await startWiredBoard(t, {
    bodyTimeoutMs: 40, feedbackBodyTimeoutMs: 220, onAnswer: () => { called++; return { status: 200, json: { ok: true } }; },
  });
  for (const p of ['/feedback', '/feedback/action', '/projects/registry', '/telemetry/office']) {
    for (const [m, h, st] of [
      ['POST', wHeaders(port, { Host: 'evil.invalid' }), 403], ['POST', wHeaders(port, { 'Sec-Fetch-Site': 'cross-site' }), 403],
      ['POST', wHeaders(port, { Origin: 'http://evil.invalid' }), 403], ['POST', wHeaders(port, { 'Content-Type': 'text/plain' }), 415],
      ['POST', wHeaders(port, { 'X-Board-Token': 'wrong' }), 403], ['OPTIONS', wHeaders(port), 405],
    ]) assert.equal((await rawRequest({ port, method: m, path: p, headers: h, body: m === 'OPTIONS' ? undefined : '{}' })).status, st, `${m} ${p}`);
  }
  const nope = await rawRequest({ port, path: '/nope' });
  assert.deepEqual([nope.status, nope.headers['content-security-policy']], [404, undefined]);
  assert.equal((await rawRequest({ port, method: 'POST', path: '/feedback', headers: wHeaders(port, { 'Content-Length': '11250349' }), body: '' })).status, 413);
  assert.equal((await rawRequest({ port, method: 'POST', path: '/answer', headers: wHeaders(port), body: 'x'.repeat(65537) })).status, 413);

  const dup = await rawRequest({ port, method: 'POST', path: '/telemetry/office', headers: wHeaders(port), body: '{"action":"open_convo","\\u0061ction":"open_convo","source":"hub","outcome":"success"}' });
  assert.deepEqual([dup.status, JSON.parse(dup.text).code], [400, 'DUPLICATE_KEY']);
  assert.equal((await rawRequest({ port, method: 'POST', path: '/telemetry/office', headers: wHeaders(port), body: JSON.stringify({ action: 'open_convo', source: 'hub', outcome: 'success', path: 'C:/x' }) })).status, 400);
  assert.deepEqual(readOfficeTelemetry(store), {});
  assert.equal(JSON.parse((await rawRequest({ port, method: 'POST', path: '/telemetry/office', headers: wHeaders(port), body: JSON.stringify({ action: 'open_convo', source: 'hub', outcome: 'success' }) })).text).count, 1);

  const reg0 = JSON.parse((await rawRequest({ port, path: '/projects/registry', headers: { 'Sec-Fetch-Site': 'same-origin' } })).text);
  const routed = JSON.parse((await rawRequest({ port, method: 'POST', path: '/projects/registry', headers: wHeaders(port), body: JSON.stringify({ action: 'route', requestId: randomUUID(), expectedRevision: reg0.revision, itemId: 'item-1' }) })).text);
  assert.equal((await rawRequest({ port, method: 'POST', path: '/projects/registry', headers: wHeaders(port), body: JSON.stringify({ action: 'rebind_triage', requestId: randomUUID(), expectedRevision: routed.revision, triageId: routed.triageId, projectId, assigneeSessionId: sessionId, incarnationId }) })).status, 200);
  assert.deepEqual(readProjectRegistry(store).triage, []);

  const slowReq = (path, delayMs, payload) => new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method: 'POST', path, agent: false, headers: wHeaders(port) }, (res) => { res.resume(); res.on('end', () => resolve(res.statusCode)); });
    req.on('error', reject);
    req.write(payload.slice(0, 10));
    setTimeout(() => { if (!req.destroyed) req.end(payload.slice(10)); }, delayMs);
  });
  assert.equal(await slowReq('/answer', 120, JSON.stringify({ id: 1, sessionId: 's', option: 'A' })), 408);
  const fbSmall = JSON.stringify({ projectId, feedbackId: randomUUID(), imageBase64: SMALL_PNG.toString('base64'), redactionReviewed: true, redactionBoxes: [], pins: [makePin()] });
  assert.equal(await slowReq('/feedback', 90, fbSmall), 202);
  assert.equal(called, 0);

  const noTok = await startWiredBoard(t, { token: '' });
  for (const p of ['/feedback', '/feedback/action', '/projects/registry', '/telemetry/office']) {
    assert.equal((await rawRequest({ port: noTok.port, method: 'POST', path: p, headers: wHeaders(noTok.port), body: '{}' })).status, 405);
  }
  const busySrv = await startWiredBoard(t, { onFeedback: async () => { entered(); await gateHeld; return { status: 202, json: { ok: true } }; } });
  const first = rawRequest({ port: busySrv.port, method: 'POST', path: '/feedback', headers: wHeaders(busySrv.port), body: fbSmall });
  await onEnter;
  const second = await rawRequest({ port: busySrv.port, method: 'POST', path: '/answer', headers: wHeaders(busySrv.port), body: JSON.stringify({ id: 1, sessionId: 's', option: 'A' }) });
  assert.deepEqual([second.status, JSON.parse(second.text).code], [429, 'BUSY']);
  releaseGate();
  assert.equal((await first).status, 202);
});

test('extension session_start persists incarnationId/projectId, wakes delivery, and honors flags.json', async (t) => {
  const { dir, onDispose } = tempDir(t, 'fb-ext-');
  const stateDir = join(dir, 'state');
  const cwd = join(dir, 'work', 'same-folder');
  mkdirSync(cwd, { recursive: true });
  const fakeSession = makeFakeSession();
  const startExt = async (sid, priorMeta) => {
    if (priorMeta) {
      mkdirSync(join(stateDir, 'sessions', sid), { recursive: true });
      writeFileSync(join(stateDir, 'sessions', sid, 'meta.json'), JSON.stringify({ sessionId: sid, ...priorMeta }));
    }
    const handlers = new Map();
    const pi = { sessionKind: 'interactive', session: fakeSession, on: (ev, fn) => handlers.set(ev, fn), registerTool() {}, registerCommand() {} };
    let hostOpts;
    createBriefingExtension({ stateDir, now: () => Date.UTC(2026, 11, 1), server: true, env: { OMO_BRIEFING_PORT_BASE: String(PORT_BASE) }, createServerHost: (o) => { hostOpts = o; return createServerHost(o); } })(pi);
    const ctx = { hasUI: true, cwd, isIdle: () => true, sessionManager: { getSessionId: () => sid, getSessionFile: () => join(dir, `${sid}.jsonl`), getBranch: () => [] }, ui: { notify() {} } };
    await handlers.get('session_start')({ reason: 'startup' }, ctx);
    onDispose(() => handlers.get('session_shutdown')?.({ reason: 'quit' }, ctx));
    return { meta: () => JSON.parse(readFileSync(join(stateDir, 'sessions', sid, 'meta.json'), 'utf8')), hostOpts, restart: () => handlers.get('session_start')({ reason: 'reload' }, ctx) };
  };

  const s1 = await startExt('sess-1', { answerKinds: ['option', 'text', 'annotation', 'feedback'] });
  const m1 = s1.meta();
  assert.match(m1.incarnationId, UUID);
  assert.match(m1.projectId, PROJECT_ID);
  const s2 = await startExt('sess-2');
  assert.notEqual(s2.meta().projectId, m1.projectId);

  const reg0 = s1.hostOpts.projectsRegistryState().json;
  assert.equal(s1.hostOpts.projectsRegistry({ action: 'bind', requestId: randomUUID(), expectedRevision: reg0.revision, projectId: m1.projectId, assigneeSessionId: 'sess-1', incarnationId: m1.incarnationId }).status, 200);
  const feedbackId = randomUUID();
  const pin = makePin('fix header');
  const admitted = fakeSession.nextAdmit(2000);
  assert.equal(s1.hostOpts.feedback({ projectId: m1.projectId, feedbackId, imageBase64: SMALL_PNG.toString('base64'), redactionReviewed: true, redactionBoxes: [], pins: [pin] }).status, 202);
  assert.equal((await admitted).delivery_id, `fb-${feedbackId}-${pin.pinId}-r0`);

  writeFileSync(join(stateDir, 'board-v1', 'flags.json'), JSON.stringify({ visualFeedbackWrite: false }));
  assert.equal(s1.hostOpts.feedback({ projectId: m1.projectId, feedbackId: randomUUID(), imageBase64: SMALL_PNG.toString('base64'), redactionReviewed: true, redactionBoxes: [], pins: [makePin()] }).status, 503);
  assert.equal(s1.hostOpts.feedbackAction({ projectId: m1.projectId, feedbackId, pinId: pin.pinId, action: 'in_progress', expectedRevision: 1 }).status, 503);
  assert.equal(s1.hostOpts.getFeedback(feedbackId).status, 200);
  assert.equal(s1.hostOpts.getFeedbackImage(feedbackId, createHash('sha256').update(SMALL_PNG).digest('hex')).ok, true);
  assert.equal(s1.hostOpts.answer({ kind: 'annotation', sessionId: 'sess-1', requestId: randomUUID(), text: 'memo ok' }).status, 200);
  assert.equal(s1.hostOpts.officeTelemetry({ action: 'lead_memo', source: 'hub', outcome: 'success' }).status, 200);

  writeFileSync(join(stateDir, 'board-v1', 'flags.json'), JSON.stringify({ projectBindings: false }));
  assert.equal(s1.hostOpts.projectsRegistry({ action: 'create', requestId: randomUUID(), expectedRevision: 0, name: 'X', ownerSessionId: 'sess-1' }).status, 503);
  assert.equal(s1.hostOpts.projectsRegistryState().status, 200);

  await s1.restart();
  assert.equal(s1.meta().projectId, m1.projectId);
  assert.notEqual(s1.meta().incarnationId, m1.incarnationId);
});

test('server-host missing Phase 0 callbacks return 405, PAUSED returns 503, reload-grace returns 429, and zero CORS appear', async (t) => {
  const startHost = async (prefix, sid, extra = {}) => {
    const { dir, onDispose } = tempDir(t, prefix);
    let pageToken = '';
    const host = createServerHost({
      stateDir: dir, sessionId: sid, generation: 1, isEnabled: () => true,
      readSnapshot: () => ({ sessions: [], decisions: [], answers: [], closures: [], receipts: [], plans: [], readErrors: [], published: { seq: 1 } }),
      buildViewModel: () => ({ seq: 1, sessions: [] }), getPage: (_vm, tok) => { pageToken = tok; return '<!doctype html>'; },
      env: { OMO_BRIEFING_PORT_BASE: String(PORT_BASE) }, ...extra,
    });
    onDispose(() => host.release('quit'));
    const port = Number(new URL((await host.ensure()).url).port);
    await rawRequest({ port, path: '/' });
    return { host, port, headers: wHeaders(port, { 'X-Board-Token': pageToken }), pageToken };
  };
  const fbBody = JSON.stringify({ projectId: `prj_${randomUUID()}`, feedbackId: randomUUID(), imageBase64: SMALL_PNG.toString('base64'), redactionReviewed: true, redactionBoxes: [], pins: [makePin()] });
  const actBody = JSON.stringify({ projectId: `prj_${randomUUID()}`, feedbackId: randomUUID(), pinId: randomUUID(), action: 'resolve', expectedRevision: 1 });
  const regBody = JSON.stringify({ action: 'create', requestId: randomUUID(), expectedRevision: 0, name: 'A', ownerSessionId: 's1' });
  const telBody = JSON.stringify({ action: 'open_convo', source: 'hub', outcome: 'success' });
  const phase0Posts = [['/feedback', fbBody], ['/feedback/action', actBody], ['/projects/registry', regBody], ['/telemetry/office', telBody]];

  const bare = await startHost('fb-host-405-', 's0');
  for (const [path, body] of phase0Posts) assert.equal((await rawRequest({ port: bare.port, method: 'POST', path, headers: bare.headers, body })).status, 405, `missing host hook ${path}`);
  assert.equal((await rawRequest({ port: bare.port, method: 'POST', path: '/answer', headers: bare.headers, body: JSON.stringify({ id: 1, sessionId: 's0', option: 'A' }) })).status, 501);

  let enabled = true; let calls = 0;
  const wired = await startHost('fb-host-', 's1', {
    isEnabled: () => enabled,
    feedback: () => { calls++; return { status: 202, json: { ok: true } }; }, feedbackAction: () => { calls++; return { status: 200, json: { ok: true } }; },
    getFeedback: () => { calls++; return { status: 200, json: {} }; }, getFeedbackImage: () => { calls++; return { ok: true }; },
    projectsRegistryState: () => { calls++; return { status: 200, json: { ok: true } }; }, projectsRegistry: () => { calls++; return { status: 200, json: { ok: true } }; },
    officeTelemetry: () => { calls++; return { status: 200, json: { ok: true } }; },
  });
  enabled = false;
  for (const [path, body] of phase0Posts) {
    const r = await rawRequest({ port: wired.port, method: 'POST', path, headers: wired.headers, body });
    assert.deepEqual([r.status, JSON.parse(r.text).code], [503, 'PAUSED'], path);
  }
  assert.equal((await rawRequest({ port: wired.port, path: `/feedback/${randomUUID()}.json`, headers: { 'Sec-Fetch-Site': 'same-origin' } })).status, 503);
  assert.equal((await rawRequest({ port: wired.port, path: `/feedback/${randomUUID()}/image/${'a'.repeat(64)}`, headers: { 'Sec-Fetch-Site': 'same-origin', 'X-Board-Token': wired.pageToken } })).status, 503);
  assert.equal((await rawRequest({ port: wired.port, path: '/projects/registry', headers: { 'Sec-Fetch-Site': 'same-origin' } })).status, 503);

  enabled = true;
  await wired.host.release('reload');
  const busy = await rawRequest({ port: wired.port, method: 'POST', path: '/feedback', headers: wired.headers, body: fbBody });
  assert.deepEqual([busy.status, JSON.parse(busy.text).code], [429, 'BUSY']);
  assert.equal(calls, 0, 'PAUSED and reload-grace BUSY must never invoke callbacks');
  assert.deepEqual(seenCors, [], 'no Access-Control-* header allowed anywhere');
});
