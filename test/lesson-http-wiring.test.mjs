// allow: SIZE_OK — end-to-end loopback HTTP wiring suite covering server.mjs, server-host.mjs, and extension.mjs lesson routes.
import './helpers/refuse-live-writes.mjs';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import http from 'node:http';
import { join } from 'node:path';
import { test } from 'node:test';
import { createBriefingExtension } from '../extension.mjs';
import { bindAssignee } from '../src/assignee-registry.mjs';
import { readNotification } from '../src/board-events.mjs';
import { readBoardFlags } from '../src/board-ledger.mjs';
import { admitLessonCandidate } from '../src/lesson-candidates.mjs';
import { completeLessonIndexing } from '../src/lesson-index.mjs';
import { recordSafetyFault } from '../src/lesson-metrics.mjs';
import { readProjectRegistry, tombstoneProject } from '../src/project-registry.mjs';
import { appendReportRevision } from '../src/report-versions.mjs';
import { createBoardServer } from '../src/server.mjs';
import { openStore } from '../src/store.mjs';
import { makeCtx, makeFakePi } from './helpers/fake-pi.mjs';
import {
  DEFAULT_PIN_CLAIM, T0, addLessonProject, createVerifiedPin, makePinEvent, setupLessonProject,
} from './helpers/lesson-fixtures.mjs';
import {
  MEMENTO_KEY, admitAndPromotePin, createFakeMemento, enableLessonFlags, ownerActor,
} from './helpers/lesson-bridge-fixtures.mjs';
import { tempDir } from './helpers/temp.mjs';

const TOKEN = 'lesson-wiring-token-9f3a';
let extPortSlot = 0;
const nextExtPortBase = () => 49400 + (process.pid % 40) * 12 + (extPortSlot++ % 2) * 12;

function sendHttp(port, { method = 'GET', path, headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const raw = body === undefined ? undefined : (typeof body === 'string' ? body : JSON.stringify(body));
    const baseHeaders = { Host: `127.0.0.1:${port}`, Connection: 'close' };
    if (raw !== undefined && !Object.keys(headers).some(k => k.toLowerCase() === 'content-length')) {
      baseHeaders['Content-Length'] = Buffer.byteLength(raw);
    }
    const req = http.request({
      host: '127.0.0.1', port, method, path, agent: false,
      headers: { ...baseHeaders, ...headers },
    }, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch (err) { if (!(err instanceof SyntaxError)) throw err; }
        resolve({ status: res.statusCode, headers: res.headers, text, json });
      });
    });
    req.on('error', reject);
    if (raw !== undefined) req.write(raw);
    req.end();
  });
}

function postAction(port, body, { token = TOKEN, headers = {}, path = '/lessons/action' } = {}) {
  return sendHttp(port, {
    method: 'POST', path, body,
    headers: {
      'Sec-Fetch-Site': 'same-origin',
      Origin: `http://127.0.0.1:${port}`,
      'Content-Type': 'application/json',
      ...(token === null ? {} : { 'X-Board-Token': token }),
      ...headers,
    },
  });
}

async function openSse(t, port) {
  const received = [];
  const waiters = [];
  let buf = '';
  const connected = Promise.withResolvers();
  const req = http.request({
    host: '127.0.0.1', port, method: 'GET', path: '/events', agent: false,
    headers: { Host: `127.0.0.1:${port}`, 'Sec-Fetch-Site': 'same-origin' },
  }, res => {
    res.setEncoding('utf8');
    res.on('data', chunk => {
      buf += chunk;
      let cut;
      while ((cut = buf.indexOf('\n\n')) >= 0) {
        const frame = buf.slice(0, cut);
        buf = buf.slice(cut + 2);
        const ev = /^event:\s*(.+)$/m.exec(frame)?.[1]?.trim();
        const dataLine = /^data:\s*(.+)$/m.exec(frame)?.[1];
        if (!ev || dataLine === undefined) continue;
        const parsed = { event: ev, data: JSON.parse(dataLine), raw: frame };
        received.push(parsed);
        for (let i = waiters.length - 1; i >= 0; i--) {
          if (waiters[i].name === ev) {
            const w = waiters.splice(i, 1)[0];
            clearTimeout(w.timer);
            w.resolve(parsed);
          }
        }
      }
    });
    if (res.statusCode === 200) connected.resolve(res);
    else connected.reject(new Error(`SSE status ${res.statusCode}`));
  });
  req.on('error', err => connected.reject(err));
  req.end();
  const res = await connected.promise;
  t.after(() => { res.destroy(); req.destroy(); });
  const waitEvent = (name, timeoutMs = 4000) => {
    const existing = received.find(e => e.event === name);
    if (existing) return Promise.resolve(existing);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = waiters.findIndex(w => w.resolve === resolve);
        if (idx >= 0) waiters.splice(idx, 1);
        reject(new Error(`timed out waiting for SSE event: ${name}`));
      }, timeoutMs);
      timer.unref();
      waiters.push({ name, resolve, timer });
    });
  };
  await waitEvent('data');
  return { waitEvent, received };
}

async function startBoard(t, lessons, extra = {}) {
  const errors = [];
  const server = createBoardServer({
    getPage: ({ nonce }) => `<!doctype html><script nonce="${nonce}"></script>`,
    getViewModel: () => ({ schema: 1, seq: 1, sessions: [] }),
    generation: 42,
    portBase: 0,
    portCount: 1,
    token: TOKEN,
    onError: (key, err) => errors.push({ key, message: err?.message ?? String(err), code: err?.code ?? null }),
    lessons,
    ...extra,
  });
  const { port } = await server.start();
  t.after(() => server.close());
  return { server, port, errors };
}

test('real createBoardServer wires all 4 GET /lessons/* routes (200/404 DISABLED/403/410/bad-route) without breaking core routes', async t => {
  const env = setupLessonProject(t);
  const other = addLessonProject(env.store, env.dir, { name: 'Gone', sessionId: 'lead-b' });
  const mem = createFakeMemento();
  t.after(() => assert.equal(mem.getHandleCalls(), 0));
  enableLessonFlags(env.store);

  const promoted = await admitAndPromotePin(env, mem, { cardId: '20261229-h001', cardRev: 1, now: T0 + 100 });
  completeLessonIndexing(env.store, T0 + 150);
  tombstoneProject(env.store, {
    requestId: randomUUID(), expectedRevision: readProjectRegistry(env.store).revision, projectId: other.projectId,
  });

  let flagsOverride;
  let pub = false;
  let allowRead = true;
  const { port } = await startBoard(t, {
    store: env.store,
    memento: mem,
    flags: () => flagsOverride,
    publicMode: () => pub,
    canRead: r => allowRead && (r.projectId === null || r.projectId === env.projectId || r.projectId === other.projectId),
    now: T0 + 200,
  });

  const cands = await sendHttp(port, { path: `/lessons/candidates/${env.projectId}/0.json`, headers: { 'Sec-Fetch-Site': 'same-origin' } });
  assert.deepEqual([cands.status, cands.json.ok, cands.json.total], [200, true, 1]);
  assert.equal(cands.headers['cache-control'], 'no-store');
  assert.equal(cands.headers['x-content-type-options'], 'nosniff');
  assert.equal(cands.headers['content-security-policy'], undefined);
  assert.equal(cands.headers['access-control-allow-origin'], undefined);

  const rec = await sendHttp(port, {
    path: `/lessons/recommendations/${env.projectId}.json?symptomKey=${encodeURIComponent(DEFAULT_PIN_CLAIM.symptomKey)}&build=1.5.0`,
  });
  assert.deepEqual([rec.status, rec.json.ok, rec.json.status, rec.json.cards.length], [200, true, 'OK', 1]);

  const metrics = await sendHttp(port, { path: '/lessons/metrics.json' });
  assert.deepEqual([metrics.status, metrics.json.ok, metrics.json.halted], [200, true, false]);

  const links = await sendHttp(port, { path: '/lessons/links.json' });
  assert.equal(links.status, 200);
  assert.equal(links.json.links['20261229-h001'].path, promoted.promoted.path);

  // Disabled flag -> 404 DISABLED; denied canRead / publicMode / cross-site / bad Host -> 403; tombstoned -> 410.
  flagsOverride = { lessonCandidates: false };
  const disabled = await sendHttp(port, { path: `/lessons/candidates/${env.projectId}/0.json` });
  assert.deepEqual([disabled.status, disabled.json.code, disabled.json.readOnly], [404, 'DISABLED', true]);
  flagsOverride = undefined;

  allowRead = false;
  assert.equal((await sendHttp(port, { path: `/lessons/candidates/${env.projectId}/0.json` })).status, 403);
  assert.equal((await sendHttp(port, { path: '/lessons/metrics.json' })).status, 403);
  allowRead = true;

  pub = true;
  assert.equal((await sendHttp(port, { path: '/lessons/links.json' })).status, 403);
  pub = false;

  assert.equal((await sendHttp(port, { path: '/lessons/metrics.json', headers: { 'Sec-Fetch-Site': 'cross-site' } })).status, 403);
  assert.equal((await sendHttp(port, { path: '/lessons/metrics.json', headers: { Host: 'evil.invalid' } })).status, 403);

  const gone = await sendHttp(port, { path: `/lessons/candidates/${other.projectId}/0.json` });
  assert.deepEqual([gone.status, gone.json.code], [410, 'DELETED']);

  const uid = env.projectId.slice(4);
  for (const [badPath, expectedStatus] of [
    ['/lessons/candidates/not-a-pid/0.json', 404],
    [`/lessons/candidates/${env.projectId}/../0.json`, 404],
    [`/lessons/candidates/${env.projectId}/..%2f0.json`, 404],
    [`/lessons/candidates/%70rj_${uid}/0.json`, 404],
    ['/lessons/unknown.json', 404],
    [`/lessons/candidates/${env.projectId}/0.json?extra=1`, 400],
    [`/lessons/recommendations/${env.projectId}.json?symptomKey=%ZZ`, 400],
    ['/lessons/links.json?projectId=../../etc', 400],
  ]) {
    const r = await sendHttp(port, { path: badPath });
    assert.equal(r.status, expectedStatus, badPath);
    assert.equal(r.json.ok, false, badPath);
  }

  // Non-GET methods on read routes & OPTIONS stay 405 with no CORS headers; core routes stay intact.
  for (const [method, path] of [['POST', '/lessons/metrics.json'], ['PUT', '/lessons/action'], ['OPTIONS', '/lessons/action']]) {
    const r = await sendHttp(port, { method, path });
    assert.equal(r.status, 405, `${method} ${path}`);
    assert.equal(r.headers['access-control-allow-origin'], undefined);
  }
  const home = await sendHttp(port, { path: '/' });
  assert.equal(home.status, 200);
  assert.ok(home.headers['content-security-policy']);
  assert.equal((await sendHttp(port, { path: '/health' })).status, 200);
  assert.equal((await sendHttp(port, { path: '/data.json' })).status, 200);
});

test('guarded POST /lessons/action enforces HTTP & owner guards and runs prepare -> confirm -> retract with SSE broadcast and zero Memento writes', async t => {
  const env = setupLessonProject(t);
  const mem = createFakeMemento();
  t.after(() => assert.equal(mem.getHandleCalls(), 0));
  enableLessonFlags(env.store, { notifications: true });
  const pin = createVerifiedPin(env);
  const { candidate } = admitLessonCandidate(env.store, makePinEvent(env, pin), { access: env.access, now: T0 + 100 });

  let currentActor = ownerActor(env);
  const retractedEvents = [];
  const { port } = await startBoard(t, {
    store: env.store,
    memento: mem,
    canRead: () => true,
    actor: () => currentActor,
    now: T0 + 200,
    onRetracted: info => { retractedEvents.push(info); },
  });

  const validBody = { action: 'prepare_capture', projectId: env.projectId, candidateId: candidate.candidateId };
  for (const [label, opts, expectedStatus, expectedCode] of [
    ['wrong Host', { headers: { Host: 'evil.invalid' } }, 403, null],
    ['missing Sec-Fetch-Site', { headers: { 'Sec-Fetch-Site': 'cross-site' } }, 403, 'FORBIDDEN_SITE'],
    ['bad Origin', { headers: { Origin: 'http://evil.invalid' } }, 403, 'FORBIDDEN_ORIGIN'],
    ['null Origin', { headers: { Origin: 'null' } }, 403, 'FORBIDDEN_ORIGIN'],
    ['non-JSON Content-Type', { headers: { 'Content-Type': 'text/plain' } }, 415, 'UNSUPPORTED_TYPE'],
    ['missing token', { token: null }, 403, 'FORBIDDEN_TOKEN'],
    ['wrong token', { token: 'wrong-tok' }, 403, 'FORBIDDEN_TOKEN'],
    ['query smuggling', { path: '/lessons/action?extra=1' }, 400, 'BAD_QUERY'],
    ['malformed JSON', { rawBody: '{broken' }, 400, 'BAD_REQUEST'],
    ['duplicate key', { rawBody: `{"action":"recheck","action":"recheck","projectId":"${env.projectId}","candidateId":"${candidate.candidateId}"}` }, 400, 'DUPLICATE_KEY'],
    ['oversized body', { rawBody: JSON.stringify({ ...validBody, pad: 'x'.repeat(4200) }) }, 413, 'TOO_LARGE'],
    ['caller-spoofed actor key', { rawBody: JSON.stringify({ ...validBody, actor: { sessionId: env.sessionId, authorized: true } }) }, 400, 'BAD_REQUEST'],
  ]) {
    const res = await postAction(port, opts.rawBody ?? validBody, opts);
    assert.equal(res.status, expectedStatus, label);
    if (expectedCode) assert.equal(res.json.code, expectedCode, label);
  }

  // Fail-closed server-side actor: null / unauthorized / wrong sessionId -> 403 OWNER_REQUIRED even with valid token.
  for (const badActor of [null, { sessionId: env.sessionId, authorized: false }, { sessionId: 'other-lead', authorized: true }]) {
    currentActor = badActor;
    const denied = await postAction(port, validBody);
    assert.deepEqual([denied.status, denied.json.code], [403, 'OWNER_REQUIRED']);
  }
  currentActor = ownerActor(env);

  // Subscribe to /events BEFORE triggering retraction so we catch the broadcast deterministically.
  const sse = await openSse(t, port);

  const prep = await postAction(port, validBody);
  assert.deepEqual([prep.status, prep.json.ok, prep.json.state, prep.json.packet.autoExecute], [200, true, 'prepared', false]);
  assert.equal(mem.getHandleCalls(), 0);

  mem.addCard({ id: '20261229-w001', rev: 1, status: 'done', sourceRef: prep.json.packet.payload.sourceRef });
  const conf = await postAction(port, {
    action: 'confirm_capture', projectId: env.projectId, candidateId: candidate.candidateId, handoffId: prep.json.handoffId,
  });
  assert.deepEqual([conf.status, conf.json.ok, conf.json.state, conf.json.cardId], [200, true, 'verified', '20261229-w001']);
  assert.equal(mem.getHandleCalls(), 0);

  const retract = await postAction(port, {
    action: 'retract', projectId: env.projectId, candidateId: candidate.candidateId, subjectId: candidate.candidateId, reason: 'revocation',
  });
  assert.deepEqual([retract.status, retract.json.ok, retract.json.state, retract.json.autoSetStatusCalled], [200, true, 'retracted', false]);
  assert.equal(retractedEvents.length, 1);
  assert.equal(mem.getHandleCalls(), 0);

  const sseMsg = await sse.waitEvent('lesson_retracted');
  assert.deepEqual(
    [sseMsg.data.kind, sseMsg.data.projectId, sseMsg.data.candidateId, sseMsg.data.autoSetStatusCalled],
    ['lesson_retracted', env.projectId, candidate.candidateId, false],
  );
  assert.equal(sseMsg.data.flaggedCards[0].cardId, '20261229-w001');
  assert.equal(sseMsg.data.flaggedCards[0].autoSetStatus, false);
  assert.equal('revocationPath' in sseMsg.data, false);
});

test('safety.json halt locks promotion (423) while owner retract still succeeds (200)', async t => {
  const env = setupLessonProject(t);
  const mem = createFakeMemento();
  t.after(() => assert.equal(mem.getHandleCalls(), 0));
  enableLessonFlags(env.store);
  const { candidate } = admitLessonCandidate(env.store, makePinEvent(env, createVerifiedPin(env)), { access: env.access, now: T0 + 100 });
  recordSafetyFault(env.store, { kind: 'bad_promotion', eventId: 'evt-halt-http', projectId: env.projectId }, T0 + 150);

  const { port } = await startBoard(t, {
    store: env.store, memento: mem, canRead: () => true, actor: ownerActor(env), now: T0 + 200,
  });

  const locked = await postAction(port, { action: 'prepare_capture', projectId: env.projectId, candidateId: candidate.candidateId });
  assert.deepEqual([locked.status, locked.json.code, locked.json.readOnly], [423, 'SAFETY_HALTED', true]);

  const retracted = await postAction(port, {
    action: 'retract', projectId: env.projectId, candidateId: candidate.candidateId, subjectId: candidate.candidateId, reason: 'revocation',
  });
  assert.deepEqual([retracted.status, retracted.json.ok, retracted.json.state, retracted.json.autoSetStatusCalled], [200, true, 'retracted', false]);
});

test('MEMENTO_UNAVAILABLE degrades read-only without crashing and GET /lessons/links returns canonical deep link + retraction notice with zero Memento calls', async t => {
  const env = setupLessonProject(t);
  const mem = createFakeMemento();
  t.after(() => assert.equal(mem.getHandleCalls(), 0));
  enableLessonFlags(env.store);

  const promoted = await admitAndPromotePin(env, mem, { cardId: '20261229-m001', cardRev: 1, now: T0 + 100 });
  const { candidate: c2 } = admitLessonCandidate(env.store, makePinEvent(env, createVerifiedPin(env, {
    claim: { symptomKey: 'offline.cand', conclusion: 'Stay readable when offline.' },
  })), { access: env.access, now: T0 + 120 });
  completeLessonIndexing(env.store, T0 + 150);

  let curMem = mem;
  const { port, errors } = await startBoard(t, {
    store: env.store, memento: () => curMem, canRead: () => true, actor: ownerActor(env), now: T0 + 200,
  });

  const r = await postAction(port, {
    action: 'retract', projectId: env.projectId, candidateId: promoted.candidate.candidateId, subjectId: '20261229-m001', reason: 'reversal',
  });
  assert.equal(r.status, 200);

  const stateCallsBefore = mem.getStateCalls();
  const links = await sendHttp(port, { path: '/lessons/links.json' });
  assert.equal(links.status, 200);
  assert.equal(mem.getStateCalls(), stateCallsBefore);
  assert.equal(mem.getHandleCalls(), 0);
  assert.equal(links.json.links['20261229-m001'].path, promoted.promoted.path);
  assert.equal(links.json.links['20261229-m001'].autoSetStatus, false);
  assert.deepEqual(
    [links.json.flaggedCards[0].cardId, links.json.flaggedCards[0].ownerActionRequired, links.json.flaggedCards[0].autoSetStatus],
    ['20261229-m001', true, false],
  );

  // Offline Memento (absent + throwing) stays read-only and keeps server healthy with zero crashes/errors.
  for (const broken of [null, { host: { [MEMENTO_KEY]: { ...mem.api, state: () => { throw new Error('memento pipe down'); } } } }]) {
    curMem = broken;
    const candRes = await sendHttp(port, { path: `/lessons/candidates/${env.projectId}/0.json` });
    assert.deepEqual([candRes.status, candRes.json.mode, candRes.json.readOnly, candRes.json.mementoAvailable, candRes.json.code], [200, 'read_only', true, false, 'MEMENTO_UNAVAILABLE']);
    const recRes = await sendHttp(port, { path: `/lessons/recommendations/${env.projectId}.json` });
    assert.deepEqual([recRes.status, recRes.json.readOnly, recRes.json.mementoAvailable, recRes.json.code], [200, true, false, 'MEMENTO_UNAVAILABLE']);
    const prepRes = await postAction(port, { action: 'prepare_capture', projectId: env.projectId, candidateId: c2.candidateId });
    assert.deepEqual([prepRes.status, prepRes.json.code, prepRes.json.readOnly], [503, 'MEMENTO_UNAVAILABLE', true]);
    assert.equal((await sendHttp(port, { path: '/health' })).status, 200);
  }
  assert.equal(errors.length, 0);
});

test('HTTP error bodies and server error logs never leak secrets or board tokens', async t => {
  const env = setupLessonProject(t);
  const mem = createFakeMemento();
  enableLessonFlags(env.store);
  const { candidate } = admitLessonCandidate(env.store, makePinEvent(env, createVerifiedPin(env)), { access: env.access, now: T0 + 100 });
  const secret = 'ghp_NeverLeakSecretInHttpOrLogs987654321';

  let faultStore = false;
  const { port, errors } = await startBoard(t, {
    store: () => {
      if (faultStore) throw Object.assign(new Error(`disk failure secret=${secret} token=${TOKEN}`), { code: 'EIO' });
      return env.store;
    },
    memento: mem, canRead: () => true, actor: ownerActor(env), now: T0 + 200,
  });

  const badTok = await postAction(port, { action: 'recheck', projectId: env.projectId, candidateId: candidate.candidateId }, { token: secret });
  assert.equal(badTok.status, 403);
  assert.equal(badTok.text.includes(secret), false);

  const badEvt = await postAction(port, {
    action: 'retract', projectId: env.projectId, candidateId: candidate.candidateId, reason: 'revocation', eventId: secret,
  });
  assert.equal(badEvt.status, 400);
  assert.equal(badEvt.text.includes(secret), false);

  faultStore = true;
  const getFault = await sendHttp(port, { path: '/lessons/metrics.json' });
  const postFault = await postAction(port, { action: 'recheck', projectId: env.projectId, candidateId: candidate.candidateId });
  assert.deepEqual([getFault.status, getFault.json.code, postFault.status, postFault.json.code], [500, 'INTERNAL', 500, 'INTERNAL']);
  assert.equal(getFault.text.includes(secret) || getFault.text.includes(TOKEN), false);
  assert.equal(postFault.text.includes(secret) || postFault.text.includes(TOKEN), false);
  assert.equal(errors.length, 2);
  const logText = JSON.stringify(errors);
  assert.equal(logText.includes(secret), false);
  assert.equal(logText.includes(TOKEN), false);
});

test('extension.mjs + server-host.mjs wire read-only Memento bridge, default flags, retraction board-event flush, and pause gate', async t => {
  const prevMemento = globalThis[MEMENTO_KEY];
  const mem = createFakeMemento();
  globalThis[MEMENTO_KEY] = mem.api;

  const { dir, onDispose } = tempDir(t, 'omo-lesson-ext-');
  t.after(() => {
    if (prevMemento === undefined) delete globalThis[MEMENTO_KEY];
    else globalThis[MEMENTO_KEY] = prevMemento;
    assert.equal(mem.getHandleCalls(), 0);
  });
  const stateDir = join(dir, 'state');
  const clock = T0 + 300;
  const delivered = [];
  const sentSignal = Promise.withResolvers();
  const fake = makeFakePi();
  const { ctx } = makeCtx({ sid: 'sess-lesson-lead', cwd: 'C:/work/lesson-repo' });
  createBriefingExtension({
    stateDir,
    server: true,
    env: { OMO_BRIEFING_PORT_BASE: String(nextExtPortBase()) },
    now: () => clock,
    hostOptions: { now: () => clock },
    renderOpts: { sleep: () => {} },
    openPage: () => ({}),
    createDeliverer: () => ({ wake: async () => {}, pendingIds: () => [], dispose: async () => {} }),
    createMirror: () => ({ attach: async () => {}, dispose: async () => {} }),
    createWorkersLive: () => ({ start() {}, stop() {}, noteTaskIds() {}, onRpcEvent() {}, pause() {}, resume() {} }),
    notificationTransport: async (payload, meta) => {
      delivered.push({ payload, meta });
      sentSignal.resolve(payload);
      return { id: 'rcpt-retract-1' };
    },
  })(fake.pi);

  await fake.emit('session_start', { reason: 'startup' }, ctx);
  onDispose(async () => { await fake.emit('session_shutdown', { reason: 'quit' }, ctx); });

  const { port } = JSON.parse(readFileSync(join(stateDir, 'server.json'), 'utf8'));
  const store = openStore(stateDir);
  const meta = JSON.parse(readFileSync(join(stateDir, 'sessions', 'sess-lesson-lead', 'meta.json'), 'utf8'));
  const home = await sendHttp(port, { path: '/' });
  const token = /<meta name="omo-board-token" content="([^"]+)">/.exec(home.text)?.[1];
  assert.ok(token);

  // Bind assignee, create committed report rev 1 and verified pin candidate on the session's project.
  bindAssignee(store, {
    requestId: randomUUID(), expectedRevision: readProjectRegistry(store).revision,
    projectId: meta.projectId, assigneeSessionId: 'sess-lesson-lead', incarnationId: meta.incarnationId,
  });
  const report = appendReportRevision(store, {
    projectId: meta.projectId, sourceSessionId: 'sess-lesson-lead', sourceReportId: 'daily',
    incarnationId: meta.incarnationId, expectedRev: 0, payload: { title: 'Daily' },
  }, T0);
  const env = {
    dir, store, projectId: meta.projectId, sessionId: 'sess-lesson-lead', report,
    access: { authorized: true, canRead: r => r.projectId === meta.projectId },
  };
  const { candidate } = admitLessonCandidate(store, makePinEvent(env, createVerifiedPin(env)), { access: env.access, now: T0 + 100 });

  // Default flags keep lessonPromotion=false (read-only).
  assert.equal(readBoardFlags(store).lessonPromotion, false);
  const ro = await sendHttp(port, { path: `/lessons/candidates/${meta.projectId}/0.json` });
  assert.deepEqual([ro.status, ro.json.mode, ro.json.readOnly, ro.json.promotionEnabled], [200, 'read_only', true, false]);
  const blocked = await postAction(port, { action: 'prepare_capture', projectId: meta.projectId, candidateId: candidate.candidateId }, { token });
  assert.deepEqual([blocked.status, blocked.json.code], [403, 'PROMOTION_DISABLED']);

  // Enable promotion + notifications; promote and retract via real extension server -> flushes retraction board-event without mutating Memento.
  enableLessonFlags(store, { notifications: true });
  const prep = await postAction(port, { action: 'prepare_capture', projectId: meta.projectId, candidateId: candidate.candidateId }, { token });
  assert.equal(prep.status, 200);
  mem.addCard({ id: '20261229-ext1', rev: 1, status: 'done', sourceRef: prep.json.packet.payload.sourceRef });
  const conf = await postAction(port, {
    action: 'confirm_capture', projectId: meta.projectId, candidateId: candidate.candidateId, handoffId: prep.json.handoffId,
  }, { token });
  assert.equal(conf.status, 200);

  const eventId = 'ext-retract-evt-1';
  const retract = await postAction(port, {
    action: 'retract', projectId: meta.projectId, candidateId: candidate.candidateId,
    subjectId: candidate.candidateId, reason: 'revocation', eventId,
  }, { token });
  assert.deepEqual([retract.status, retract.json.state, retract.json.autoSetStatusCalled], [200, 'retracted', false]);

  let flushTimer;
  await Promise.race([
    sentSignal.promise,
    new Promise((_, reject) => {
      flushTimer = setTimeout(() => reject(new Error('timed out waiting for retraction board-event dispatch')), 5000);
      flushTimer.unref();
    }),
  ]).finally(() => clearTimeout(flushTimer));
  assert.equal(delivered.length, 1);
  assert.equal(readNotification(store, { eventId, rev: 1 }).status, 'sent');
  assert.equal(mem.getHandleCalls(), 0);

  const links = await sendHttp(port, { path: '/lessons/links.json' });
  assert.equal(links.status, 200);
  assert.equal(links.json.flaggedCards[0].cardId, '20261229-ext1');
  assert.equal(links.json.flaggedCards[0].autoSetStatus, false);

  // Pausing the board gates both GET and POST /lessons/* with 503 PAUSED.
  store.writeSettings({ ...store.readSettings(), enabled: false });
  const pausedGet = await sendHttp(port, { path: '/lessons/metrics.json' });
  const pausedPost = await postAction(port, { action: 'recheck', projectId: meta.projectId, candidateId: candidate.candidateId }, { token });
  assert.deepEqual([pausedGet.status, pausedGet.json.code], [503, 'PAUSED']);
  assert.deepEqual([pausedPost.status, pausedPost.json.code], [503, 'PAUSED']);
  store.writeSettings({ ...store.readSettings(), enabled: true });
});
