// allow: SIZE_OK — single required test file covering 4 GET routes, 5 POST actions, loopback HTTP, and lesson-inbox.js wire integration.
import './helpers/refuse-live-writes.mjs';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import http from 'node:http';
import { test } from 'node:test';
import vm from 'node:vm';
import { readNotification } from '../src/board-events.mjs';
import { handleLessonAction, handleLessonGet, validLessonActionBody } from '../src/board-lessons.mjs';
import { admitLessonCandidate, listLessonCandidates } from '../src/lesson-candidates.mjs';
import { completeLessonIndexing, readIndexState, readRevocation } from '../src/lesson-index.mjs';
import { COHORT_EVENT_KINDS, meetsAccuracyThreshold, recordCohortEvent, recordSafetyFault } from '../src/lesson-metrics.mjs';
import { readProjectRegistry, tombstoneProject } from '../src/project-registry.mjs';
import {
  DAY, DEFAULT_PIN_CLAIM, T0, addLessonProject, createVerifiedDecision, createVerifiedPin,
  makeDecisionEvent, makePinEvent, setupLessonProject,
} from './helpers/lesson-fixtures.mjs';
import {
  admitAndPromotePin, createFakeMemento, enableLessonFlags, openFaultingStore, ownerActor,
} from './helpers/lesson-bridge-fixtures.mjs';

function loadLessonInboxUi() {
  const ctx = { AbortController, AbortSignal };
  new vm.Script(readFileSync(new URL('../src/page/lesson-inbox.js', import.meta.url), 'utf8'), { filename: 'lesson-inbox.js' })
    .runInNewContext(ctx);
  return ctx.BriefLessonInbox;
}

function makePanel() {
  let listener;
  const doc = {
    createTextNode: textContent => ({ textContent }),
    createElement: tag => ({
      tag, dataset: {}, children: [], ownerDocument: doc,
      append(...nodes) { this.children.push(...nodes); },
      closest() { return this; },
    }),
  };
  const all = n => [n, ...(n.children || []).flatMap(all)];
  const root = {
    ownerDocument: doc, children: [],
    addEventListener(_, fn) { listener = fn; },
    removeEventListener(_, fn) { if (listener === fn) listener = undefined; },
    replaceChildren(...nodes) { root.children = nodes; },
    contains(n) { return all(root).includes(n); },
    querySelector() { return all(root).find(n => n.role === 'status'); },
    querySelectorAll() { return all(root).filter(n => n.tag === 'button' && !n.disabled); },
    find(act) { return all(root).find(n => n.dataset?.act === act); },
    rowState(cid) { return all(root).find(n => n.dataset?.candidate === cid)?.dataset?.state; },
    click(act) { const target = root.find(act); assert.ok(target, act); return listener?.({ target }); },
    words() { return all(root).map(n => n.textContent).join(''); },
  };
  return root;
}

async function startLessonLoopback(t, getCtx) {
  const server = http.createServer(async (req, res) => {
    const ctx = getCtx();
    let out;
    if (req.method === 'GET') {
      out = await handleLessonGet({ url: req.url, ...ctx });
    } else if (req.method === 'POST' && req.url === '/lessons/action') {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      let body = null;
      try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); }
      catch (err) { if (!(err instanceof SyntaxError)) throw err; }
      out = await handleLessonAction({ body, ...ctx });
    } else {
      out = { status: 405, json: { ok: false, code: 'METHOD_NOT_ALLOWED' } };
    }
    const payload = JSON.stringify(out.json);
    res.writeHead(out.status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(payload) });
    res.end(payload);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  t.after(() => new Promise(resolve => server.close(() => resolve())));
  const send = (method, path, body) => new Promise((resolve, reject) => {
    const raw = body === undefined ? undefined : JSON.stringify(body);
    const req = http.request({
      host: '127.0.0.1', port, method, path, agent: false,
      headers: raw === undefined ? {} : { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(raw) },
    }, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        resolve({ status: res.statusCode, text, json: JSON.parse(text) });
      });
    });
    req.on('error', reject);
    if (raw !== undefined) req.write(raw);
    req.end();
  });
  return { port, send };
}

test('GET /lessons/candidates paginates bounded rows, honors rollback without deleting records, and rejects unknown/tombstoned projects', async t => {
  const env = setupLessonProject(t);
  const other = addLessonProject(env.store, env.dir, { name: 'Other', sessionId: 'lead-b' });
  const mem = createFakeMemento();
  t.after(() => assert.equal(mem.getHandleCalls(), 0));
  enableLessonFlags(env.store);

  const ids = [];
  for (let i = 0; i < 3; i++) {
    const pin = createVerifiedPin(env, { claim: { symptomKey: `sym.${i}`, conclusion: `Use fix ${i}.` } });
    const res = admitLessonCandidate(env.store, makePinEvent(env, pin), { access: env.access, now: T0 + 100 + i });
    ids.push(res.candidate.candidateId);
  }
  const otherPin = createVerifiedPin(other, { claim: { symptomKey: 'other.only', conclusion: 'Private other claim.' } });
  admitLessonCandidate(env.store, makePinEvent(other, otherPin), { access: other.access, now: T0 + 110 });

  let flagsOverride;
  const { send } = await startLessonLoopback(t, () => ({
    store: env.store, memento: mem, now: T0 + 200, canRead: () => true, pageSize: 2, flags: flagsOverride,
  }));

  const p0 = await send('GET', `/lessons/candidates/${env.projectId}/0.json`);
  assert.equal(p0.status, 200);
  assert.deepEqual([p0.json.ok, p0.json.page, p0.json.pageSize, p0.json.total, p0.json.totalPages, p0.json.hasMore], [true, 0, 2, 3, 2, true]);
  assert.equal(p0.json.items.length, 2);
  assert.deepEqual(p0.json.candidates.map(c => c.candidateId), p0.json.items.map(i => i.candidateId));
  assert.equal(p0.text.includes('Private other claim'), false);

  const p1 = await send('GET', `/lessons/candidates/${env.projectId}/1.json`);
  assert.equal(p1.status, 200);
  assert.deepEqual([p1.json.items.length, p1.json.hasMore], [1, false]);
  assert.deepEqual(new Set([...p0.json.items, ...p1.json.items].map(i => i.candidateId)), new Set(ids));

  const p2 = await send('GET', `/lessons/candidates/${env.projectId}/2.json`);
  assert.deepEqual([p2.status, p2.json.items.length, p2.json.hasMore], [200, 0, false]);

  // Rollback via flags override and via store flags returns 404 DISABLED while preserving every candidate on disk.
  flagsOverride = { lessonCandidates: false };
  const rolled = await send('GET', `/lessons/candidates/${env.projectId}/0.json`);
  assert.deepEqual([rolled.status, rolled.json.ok, rolled.json.code, rolled.json.readOnly, rolled.json.flags.lessonCandidates], [404, false, 'DISABLED', true, false]);
  flagsOverride = undefined;
  enableLessonFlags(env.store, { lessonCandidates: false });
  const storeOff = await send('GET', `/lessons/candidates/${env.projectId}/0.json`);
  assert.deepEqual([storeOff.status, storeOff.json.code], [404, 'DISABLED']);
  enableLessonFlags(env.store, { lessonCandidates: true });
  assert.equal(listLessonCandidates(env.store, { projectId: env.projectId }).length, 3);
  assert.equal((await send('GET', `/lessons/candidates/${env.projectId}/0.json`)).json.total, 3);

  const unknown = await send('GET', `/lessons/candidates/prj_${randomUUID()}/0.json`);
  assert.deepEqual([unknown.status, unknown.json.code], [404, 'NOT_FOUND']);
  tombstoneProject(env.store, {
    requestId: randomUUID(), expectedRevision: readProjectRegistry(env.store).revision, projectId: other.projectId,
  });
  const gone = await send('GET', `/lessons/candidates/${other.projectId}/0.json`);
  assert.deepEqual([gone.status, gone.json.code], [410, 'DELETED']);
});

test('GET /lessons/recommendations enforces INDEXING, <=3 live-checked cards, flags, MEMENTO_UNAVAILABLE read-only, and HALTED', async t => {
  const env = setupLessonProject(t);
  const mem = createFakeMemento();
  t.after(() => assert.equal(mem.getHandleCalls(), 0));
  enableLessonFlags(env.store);

  const promoted = [];
  for (let i = 1; i <= 4; i++) {
    promoted.push(await admitAndPromotePin(env, mem, {
      cardId: `20261229-r00${i}`, cardRev: 1, now: T0 + 100 + i * 10,
      claim: { ...DEFAULT_PIN_CLAIM, condition: { ...DEFAULT_PIN_CLAIM.condition, scenario: `case-${i}` }, conclusion: `Fix #${i}` },
    }));
  }
  const baseUrl = `/lessons/recommendations/${env.projectId}.json`;
  const qUrl = `${baseUrl}?symptomKey=${encodeURIComponent(DEFAULT_PIN_CLAIM.symptomKey)}&build=1.5.0`;
  let curMem = mem;
  let flagsOverride;
  const { send } = await startLessonLoopback(t, () => ({
    store: env.store, memento: curMem, now: T0 + 500, canRead: () => true, flags: flagsOverride,
  }));

  assert.deepEqual((await send('GET', qUrl)).json.status, 'INDEXING');
  assert.deepEqual((await send('GET', baseUrl)).json.status, 'INDEXING');

  completeLessonIndexing(env.store, T0 + 400);
  assert.deepEqual((await send('GET', baseUrl)).json.status, 'EMPTY');

  const ok = await send('GET', qUrl);
  assert.deepEqual([ok.status, ok.json.ok, ok.json.status, ok.json.cards.length, ok.json.totalEligible], [200, true, 'OK', 3, 4]);

  // Live predicate recheck drops drifted card rev and out-of-range build immediately.
  mem.updateCard('20261229-r004', { rev: 2 });
  const drifted = await send('GET', qUrl);
  assert.deepEqual([drifted.json.status, drifted.json.totalEligible, drifted.json.cards.some(c => c.cardId === '20261229-r004')], ['OK', 3, false]);
  const outRange = await send('GET', `${baseUrl}?symptomKey=${encodeURIComponent(DEFAULT_PIN_CLAIM.symptomKey)}&build=2.0.0`);
  assert.deepEqual([outRange.json.status, outRange.json.cards.length], ['EMPTY', 0]);

  flagsOverride = { lessonRecommendations: false };
  assert.deepEqual((await send('GET', qUrl)).json.status, 'DISABLED');
  flagsOverride = undefined;

  curMem = null;
  const offlineQ = await send('GET', qUrl);
  assert.deepEqual([offlineQ.status, offlineQ.json.readOnly, offlineQ.json.mementoAvailable, offlineQ.json.code], [200, true, false, 'MEMENTO_UNAVAILABLE']);
  const offlineBase = await send('GET', baseUrl);
  assert.deepEqual([offlineBase.status, offlineBase.json.readOnly, offlineBase.json.mementoAvailable, offlineBase.json.code], [200, true, false, 'MEMENTO_UNAVAILABLE']);
  curMem = mem;

  recordSafetyFault(env.store, { kind: 'bad_promotion', eventId: 'evt-halt-rec', projectId: env.projectId }, T0 + 450);
  const halted = await send('GET', qUrl);
  assert.deepEqual([halted.status, halted.json.status, halted.json.halted, halted.json.cards.length], [200, 'HALTED', true, 0]);
});

test('GET /lessons/metrics reports exact N/D 95% BigInt threshold, safety.json halt/corrupt fail-closed, and fault scoping', async t => {
  const env = setupLessonProject(t);
  const other = addLessonProject(env.store, env.dir, { name: 'Other', sessionId: 'lead-b' });
  const at = T0 + DAY;
  const { send } = await startLessonLoopback(t, () => ({ store: env.store, now: at, canRead: () => true }));

  const empty = await send('GET', '/lessons/metrics.json');
  assert.deepEqual([empty.status, empty.json.cohort.N, empty.json.cohort.D, empty.json.cohort.rate, empty.json.cohort.label, empty.json.promotionAllowed, empty.json.reason], [200, 0, 0, null, '미집계', false, 'NO_DATA']);

  // Approvals/feedback excluded; 9499/10000 = 94.99% fails without rounding, and 94.9999% BigInt fails strictly.
  recordCohortEvent(env.store, { kind: COHORT_EVENT_KINDS.APPROVAL, itemId: 'ap-1' }, at - 10);
  recordCohortEvent(env.store, { kind: COHORT_EVENT_KINDS.FEEDBACK, itemId: 'fb-1' }, at - 9);
  const bulk = [];
  for (let i = 0; i < 9499; i++) bulk.push({ kind: COHORT_EVENT_KINDS.INTAKE_SUCCESS, itemId: `s-${i}`, projectId: null, at: at - 100 });
  for (let i = 0; i < 501; i++) bulk.push({ kind: COHORT_EVENT_KINDS.MANUAL_FIX, itemId: `m-${i}`, projectId: null, at: at - 100 });
  env.store.replace('board-v1/lessons/cohort-events.json', { schema: 'briefing.lesson-cohort/1', events: bulk });

  const below = await send('GET', '/lessons/metrics.json');
  assert.deepEqual([below.json.cohort.N, below.json.cohort.D, below.json.cohort.meetsThreshold, below.json.promotionAllowed, below.json.reason], [9499, 10000, false, false, 'BELOW_THRESHOLD']);
  assert.equal(meetsAccuracyThreshold(949999, 1000000), false);
  assert.equal(meetsAccuracyThreshold(950000, 1000000), true);

  // Flip 1 item to reach exact 9500/10000 = 95%.
  bulk[9499].kind = COHORT_EVENT_KINDS.INTAKE_SUCCESS;
  env.store.replace('board-v1/lessons/cohort-events.json', { schema: 'briefing.lesson-cohort/1', events: bulk });
  const pass = await send('GET', '/lessons/metrics.json');
  assert.deepEqual([pass.json.cohort.N, pass.json.cohort.D, pass.json.cohort.meetsThreshold, pass.json.promotionAllowed, pass.json.reason], [9500, 10000, true, true, 'OK']);

  // Single fault halts permanently and redacts foreign project fault IDs for scoped readers.
  recordSafetyFault(env.store, { kind: 'leak', eventId: 'evt-foreign-1', projectId: other.projectId }, at - 1);
  const halted = await send('GET', '/lessons/metrics.json');
  assert.deepEqual([halted.json.halted, halted.json.promotionAllowed, halted.json.safety.faultCount, halted.json.reason], [true, false, 1, 'SAFETY_FAULT']);
  const scoped = await handleLessonGet({
    pathname: '/lessons/metrics.json', store: env.store, now: at,
    canRead: r => r.kind === 'lesson_metrics' || r.projectId === env.projectId,
  });
  assert.deepEqual([scoped.status, scoped.json.halted, scoped.json.safety.faults[0].kind, scoped.json.safety.faults[0].projectId], [200, true, 'leak', null]);

  // Corrupt safety.json fails closed.
  env.store.replace('board-v1/safety.json', '{broken-json');
  const corrupt = await send('GET', '/lessons/metrics.json');
  assert.deepEqual([corrupt.status, corrupt.json.halted, corrupt.json.safety.status, corrupt.json.promotionAllowed], [200, true, 'corrupt', false]);
});

test('GET /lessons/links returns canonical deep links + retraction flags for renderCardBacklink without calling Memento and honors canRead', async t => {
  const { renderCardBacklink } = loadLessonInboxUi();
  const envA = setupLessonProject(t);
  const envB = addLessonProject(envA.store, envA.dir, { name: 'SecretB', sessionId: 'lead-b' });
  const mem = createFakeMemento();
  t.after(() => assert.equal(mem.getHandleCalls(), 0));
  enableLessonFlags(envA.store);

  const a = await admitAndPromotePin(envA, mem, { cardId: '20261229-a001', cardRev: 1 });
  const b = await admitAndPromotePin(envB, mem, { cardId: '20261229-b001', cardRev: 1 });
  const callsBefore = mem.getStateCalls();

  const scopedRes = await handleLessonGet({
    pathname: '/lessons/links.json', store: envA.store, memento: mem,
    canRead: r => r.projectId === envA.projectId,
  });
  assert.equal(mem.getStateCalls(), callsBefore);
  assert.deepEqual([scopedRes.status, Object.keys(scopedRes.json.links), scopedRes.json.flaggedCards.length], [200, ['20261229-a001'], 0]);
  assert.equal(scopedRes.json.links['20261229-a001'].path, a.promoted.path);
  assert.equal(scopedRes.json.links['20261229-b001'], undefined);

  const activeHtml = renderCardBacklink('20261229-a001', scopedRes.json, scopedRes.json.flaggedCards);
  assert.ok(activeHtml.includes(`href="${a.promoted.path}"`));
  assert.equal(activeHtml.includes('li-warn'), false);
  assert.equal(renderCardBacklink('20261229-b001', scopedRes.json, scopedRes.json.flaggedCards), '');

  // Retract A's card via action -> links.json exposes owner retraction flag without calling Memento.
  const retract = await handleLessonAction({
    body: { action: 'retract', projectId: envA.projectId, candidateId: a.candidate.candidateId, subjectId: '20261229-a001', reason: 'reversal' },
    store: envA.store, actor: ownerActor(envA), memento: mem, now: T0 + 300,
  });
  assert.deepEqual([retract.status, retract.json.ok, retract.json.autoSetStatusCalled], [200, true, false]);

  const afterLinks = await handleLessonGet({
    pathname: '/lessons/links.json', store: envA.store, memento: mem,
    canRead: r => r.projectId === envA.projectId,
  });
  assert.equal(mem.getStateCalls(), callsBefore);
  assert.deepEqual([afterLinks.json.links['20261229-a001'].status, afterLinks.json.links['20261229-a001'].ownerActionRequired, afterLinks.json.flaggedCards.length], ['invalidated', true, 1]);
  const warnHtml = renderCardBacklink('20261229-a001', afterLinks.json, afterLinks.json.flaggedCards);
  assert.ok(warnHtml.includes(`href="${a.promoted.path}"`));
  assert.ok(warnHtml.includes('class="li-warn"'));

  // Total denial returns empty non-disclosing map; omitted canRead or unauthorized projectId filter returns 403.
  const deniedAll = await handleLessonGet({ pathname: '/lessons/links.json', store: envA.store, canRead: () => false });
  assert.deepEqual([deniedAll.status, Object.keys(deniedAll.json.links), deniedAll.json.flaggedCards], [200, [], []]);
  const noFn = await handleLessonGet({ pathname: '/lessons/links.json', store: envA.store });
  assert.deepEqual([noFn.status, noFn.json.code], [403, 'UNAUTHORIZED']);
  const foreignFilter = await handleLessonGet({
    url: `/lessons/links.json?projectId=${envB.projectId}`, store: envA.store, canRead: r => r.projectId === envA.projectId,
  });
  assert.deepEqual([foreignFilter.status, foreignFilter.json.code], [403, 'UNAUTHORIZED']);
  assert.ok(b.cardId === '20261229-b001');
});

test('POST /lessons/action drives all 5 owner actions, emits retraction board-event + callback, and never calls setStatus', async t => {
  const env = setupLessonProject(t);
  const mem = createFakeMemento();
  t.after(() => assert.equal(mem.getHandleCalls(), 0));
  enableLessonFlags(env.store, { notifications: true });

  const retractedEvents = [];
  const { send } = await startLessonLoopback(t, () => ({
    store: env.store, actor: ownerActor(env), memento: mem, now: T0 + 200,
    canRead: () => true, onRetracted: ev => { retractedEvents.push(ev); },
  }));

  const pin = createVerifiedPin(env);
  const { candidate } = admitLessonCandidate(env.store, makePinEvent(env, pin), { access: env.access, now: T0 + 100 });

  const prep = await send('POST', '/lessons/action', { action: 'prepare_capture', projectId: env.projectId, candidateId: candidate.candidateId });
  assert.deepEqual([prep.status, prep.json.ok, prep.json.state, prep.json.packet.tool, prep.json.packet.autoExecute, prep.json.packet.ownerOnly], [200, true, 'prepared', 'memento_capture', false, true]);
  assert.equal(mem.getHandleCalls(), 0);

  mem.addCard({ id: '20261229-c001', rev: 1, status: 'done', sourceRef: prep.json.packet.payload.sourceRef });
  const conf = await send('POST', '/lessons/action', {
    action: 'confirm_capture', projectId: env.projectId, candidateId: candidate.candidateId,
    handoffId: prep.json.handoffId, cardId: '20261229-c001', cardRev: 1,
  });
  assert.deepEqual([conf.status, conf.json.ok, conf.json.state, conf.json.cardId, conf.json.cardRev], [200, true, 'verified', '20261229-c001', 1]);

  const checkOk = await send('POST', '/lessons/action', { action: 'recheck', projectId: env.projectId, candidateId: candidate.candidateId });
  assert.deepEqual([checkOk.status, checkOk.json.ok, checkOk.json.valid, checkOk.json.state, checkOk.json.issues], [200, true, true, 'verified', []]);

  mem.updateCard('20261229-c001', { rev: 2 });
  const checkDrift = await send('POST', '/lessons/action', { action: 'recheck', projectId: env.projectId, candidateId: candidate.candidateId });
  assert.deepEqual([checkDrift.status, checkDrift.json.valid, checkDrift.json.state, checkDrift.json.issues], [200, false, 'recheck_required', ['CARD_REV_MISMATCH']]);

  const ret = await send('POST', '/lessons/action', {
    action: 'retract', projectId: env.projectId, candidateId: candidate.candidateId,
    subjectId: candidate.candidateId, reason: 'revocation', eventId: 'evt-http-retract-1',
  });
  assert.deepEqual([ret.status, ret.json.ok, ret.json.state, ret.json.autoSetStatusCalled, ret.json.flaggedCards.length], [200, true, 'retracted', false, 1]);
  assert.equal(ret.json.flaggedCards[0].cardId, '20261229-c001');
  assert.equal(retractedEvents.length, 1);
  assert.equal(retractedEvents[0].subjectId, candidate.candidateId);
  const notice = readNotification(env.store, { eventId: 'evt-http-retract-1', rev: 1 });
  assert.equal(notice?.kind, 'retraction');

  // Conflict review compares contradicting candidates unmerged, then optionally resolves via supersedesId.
  const c1 = admitLessonCandidate(env.store, makePinEvent(env, createVerifiedPin(env, {
    claim: { symptomKey: 'c.dup', conclusion: 'Keep badge fixed width.' },
  })), { access: env.access, now: T0 + 120 }).candidate;
  const c2 = admitLessonCandidate(env.store, makePinEvent(env, createVerifiedPin(env, {
    claim: { symptomKey: 'c.dup', conclusion: 'Allow badge width shrink.' },
  })), { access: env.access, now: T0 + 121 }).candidate;

  const cmp = await send('POST', '/lessons/action', { action: 'review_conflict', projectId: env.projectId, candidateId: c2.candidateId });
  assert.deepEqual([cmp.status, cmp.json.ok, cmp.json.resolved, cmp.json.state, cmp.json.conflicts.map(c => c.candidateId)], [200, true, false, 'conflict', [c1.candidateId]]);

  const sup = await send('POST', '/lessons/action', {
    action: 'review_conflict', projectId: env.projectId, candidateId: c2.candidateId,
    supersedesId: c1.candidateId, expectedRevision: cmp.json.revision,
  });
  assert.deepEqual([sup.status, sup.json.ok, sup.json.resolved, sup.json.supersedesId], [200, true, true, c1.candidateId]);
  assert.equal(listLessonCandidates(env.store, { projectId: env.projectId, state: 'superseded' })[0].candidateId, c1.candidateId);
});

test('POST /lessons/action enforces flag gates (403), safety halt (423), MEMENTO_UNAVAILABLE (503), and non-owner refusal (403)', async t => {
  const env = setupLessonProject(t);
  const other = addLessonProject(env.store, env.dir, { name: 'Other', sessionId: 'lead-b' });
  const mem = createFakeMemento();
  t.after(() => assert.equal(mem.getHandleCalls(), 0));
  enableLessonFlags(env.store);

  const c1 = admitLessonCandidate(env.store, makePinEvent(env, createVerifiedPin(env)), { access: env.access, now: T0 + 100 }).candidate;
  const prep1 = await handleLessonAction({
    body: { action: 'prepare_capture', projectId: env.projectId, candidateId: c1.candidateId },
    store: env.store, actor: ownerActor(env), memento: mem, now: T0 + 101,
  });
  assert.equal(prep1.status, 200);

  // lessonPromotion=false returns 403 for prepare_capture and confirm_capture while preserving records.
  const c2 = admitLessonCandidate(env.store, makePinEvent(env, createVerifiedPin(env, {
    claim: { symptomKey: 'second.sym', conclusion: 'Keep second.' },
  })), { access: env.access, now: T0 + 102 }).candidate;
  for (const body of [
    { action: 'prepare_capture', projectId: env.projectId, candidateId: c2.candidateId },
    { action: 'confirm_capture', projectId: env.projectId, candidateId: c1.candidateId, handoffId: prep1.json.handoffId },
  ]) {
    const off = await handleLessonAction({ body, store: env.store, actor: ownerActor(env), flags: { lessonPromotion: false }, memento: mem, now: T0 + 103 });
    assert.deepEqual([off.status, off.json.ok, off.json.code, off.json.readOnly], [403, false, 'PROMOTION_DISABLED', true]);
  }
  assert.equal(listLessonCandidates(env.store, { projectId: env.projectId }).length, 2);

  // MEMENTO_UNAVAILABLE returns graceful 503 read-only without crashing.
  const brokenMem = { state() { throw new Error('bridge offline'); }, handle() { throw new Error('never'); }, version: 1, features: ['cards.read', 'cards.setStatus'] };
  const prepOff = await handleLessonAction({
    body: { action: 'prepare_capture', projectId: env.projectId, candidateId: c2.candidateId },
    store: env.store, actor: ownerActor(env), memento: brokenMem, now: T0 + 104,
  });
  assert.deepEqual([prepOff.status, prepOff.json.readOnly, prepOff.json.mementoAvailable, prepOff.json.code], [503, true, false, 'MEMENTO_UNAVAILABLE']);
  const confOff = await handleLessonAction({
    body: { action: 'confirm_capture', projectId: env.projectId, candidateId: c1.candidateId, handoffId: prep1.json.handoffId },
    store: env.store, actor: ownerActor(env), memento: brokenMem, now: T0 + 105,
  });
  assert.deepEqual([confOff.status, confOff.json.readOnly, confOff.json.paused, confOff.json.mementoAvailable], [503, true, true, false]);

  // Non-owner actors rejected with 403 OWNER_REQUIRED across mutating actions.
  for (const badActor of [undefined, null, { sessionId: env.sessionId, authorized: false }, { sessionId: other.sessionId, authorized: true }]) {
    const denied = await handleLessonAction({
      body: { action: 'retract', projectId: env.projectId, candidateId: c2.candidateId, subjectId: c2.candidateId, reason: 'revocation' },
      store: env.store, actor: badActor, memento: mem, now: T0 + 106,
    });
    assert.deepEqual([denied.status, denied.json.ok, denied.json.code], [403, false, 'OWNER_REQUIRED']);
  }

  // safety.json halted locks promotion with 423 while still allowing owner retract.
  recordSafetyFault(env.store, { kind: 'leak', eventId: 'evt-lock-1', projectId: env.projectId }, T0 + 107);
  const locked = await handleLessonAction({
    body: { action: 'prepare_capture', projectId: env.projectId, candidateId: c2.candidateId },
    store: env.store, actor: ownerActor(env), memento: mem, now: T0 + 108,
  });
  assert.deepEqual([locked.status, locked.json.code, locked.json.readOnly, locked.json.safety.halted], [423, 'SAFETY_HALTED', true, true]);
  const stillRetracts = await handleLessonAction({
    body: { action: 'retract', projectId: env.projectId, candidateId: c2.candidateId, subjectId: c2.candidateId, reason: 'revocation' },
    store: env.store, actor: ownerActor(env), memento: mem, now: T0 + 109,
  });
  assert.deepEqual([stillRetracts.status, stillRetracts.json.ok, stillRetracts.json.state], [200, true, 'retracted']);
});

test('security boundaries reject bad routes, traversal, percent-encoding, extra keys, publicMode, cross-project IDs, and never leak secrets', async t => {
  const envA = setupLessonProject(t);
  const envB = addLessonProject(envA.store, envA.dir, { name: 'B', sessionId: 'lead-b' });
  const mem = createFakeMemento();
  enableLessonFlags(envA.store);
  const candB = admitLessonCandidate(envA.store, makePinEvent(envB, createVerifiedPin(envB)), { access: envB.access, now: T0 + 100 }).candidate;
  const uid = envA.projectId.slice(4);

  const badGets = [
    ['/lessons/candidates/not-a-project/0.json', 404],
    [`/lessons/candidates/${envA.projectId}/-1.json`, 404],
    [`/lessons/candidates/${envA.projectId}/01.json`, 404],
    [`/lessons/candidates/${envA.projectId}/../0.json`, 404],
    [`/lessons/candidates/${envA.projectId}/..%2f0.json`, 404],
    [`/lessons/candidates/%70rj_${uid}/0.json`, 404],
    ['/lessons/unknown.json', 404],
    [`/lessons/candidates/${envA.projectId}/0.json?extra=1`, 400],
    [`/lessons/recommendations/${envA.projectId}.json?symptomKey=a&extra=1`, 400],
    [`/lessons/recommendations/${envA.projectId}.json?symptomKey=a&symptomKey=b`, 400],
    [`/lessons/recommendations/${envA.projectId}.json?symptomKey=%ZZ`, 400],
    ['/lessons/metrics.json?foo=bar', 400],
    ['/lessons/links.json?projectId=../../etc', 400],
  ];
  for (const [url, expected] of badGets) {
    const res = await handleLessonGet({ url, store: envA.store, memento: mem, now: T0 + 200, canRead: () => true });
    assert.equal(res.status, expected, url);
    assert.equal(res.json.ok, false, url);
  }

  // publicMode fails closed with 403 across all 4 GET routes and POST action.
  for (const url of [
    `/lessons/candidates/${envB.projectId}/0.json`, `/lessons/recommendations/${envB.projectId}.json`,
    '/lessons/metrics.json', '/lessons/links.json',
  ]) {
    const pub = await handleLessonGet({ url, store: envA.store, memento: mem, now: T0 + 200, canRead: () => true, publicMode: true });
    assert.deepEqual([pub.status, pub.json.code], [403, 'UNAUTHORIZED'], url);
    assert.equal(JSON.stringify(pub.json).includes(candB.candidateId), false);
  }
  const pubPost = await handleLessonAction({
    body: { action: 'recheck', projectId: envB.projectId, candidateId: candB.candidateId },
    store: envA.store, actor: ownerActor(envB), publicMode: true,
  });
  assert.deepEqual([pubPost.status, pubPost.json.code], [403, 'UNAUTHORIZED']);

  // Strict POST validation: unknown action, extra keys, bad cardId, sensitive eventId -> 400 with zero secret echo.
  const secret = 'ghp_NeverEchoSecretInErrorResponse1234';
  const badPosts = [
    null,
    { action: 'auto_promote', projectId: envA.projectId, candidateId: candB.candidateId },
    { action: 'prepare_capture', projectId: envA.projectId, candidateId: candB.candidateId, extra: true },
    { action: 'confirm_capture', projectId: envA.projectId, candidateId: candB.candidateId, handoffId: `lho_${candB.candidateId}`, cardId: '../secret' },
    { action: 'confirm_capture', projectId: envA.projectId, candidateId: candB.candidateId, handoffId: `lho_${candB.candidateId}`, cardId: '20261229-UPPER' },
    { action: 'confirm_capture', projectId: envA.projectId, candidateId: candB.candidateId, handoffId: `lho_${candB.candidateId}`, cardRev: 0 },
    { action: 'retract', projectId: envA.projectId, candidateId: candB.candidateId, reason: 'invalid_reason' },
    { action: 'retract', projectId: envA.projectId, candidateId: candB.candidateId, reason: 'revocation', eventId: secret },
    { action: 'review_conflict', projectId: envA.projectId, candidateId: candB.candidateId, supersedesId: candB.candidateId },
  ];
  for (const body of badPosts) {
    assert.equal(validLessonActionBody(body), false);
    const res = await handleLessonAction({ body, store: envA.store, actor: ownerActor(envA), memento: mem, now: T0 + 200 });
    assert.deepEqual([res.status, res.json.ok, res.json.code], [400, false, 'BAD_REQUEST']);
    assert.equal(JSON.stringify(res.json).includes(secret), false);
  }

  // Cross-project isolation: owner of A cannot target B's candidate under A's projectId.
  const cross = await handleLessonAction({
    body: { action: 'retract', projectId: envA.projectId, candidateId: candB.candidateId, subjectId: candB.candidateId, reason: 'revocation' },
    store: envA.store, actor: ownerActor(envA), memento: mem, now: T0 + 201,
  });
  assert.deepEqual([cross.status, cross.json.code], [404, 'NOT_FOUND']);
});

test('BriefLessonInbox.mount integrates end-to-end over live loopback HTTP GET and POST /lessons/action', async t => {
  const { mount } = loadLessonInboxUi();
  const env = setupLessonProject(t);
  const mem = createFakeMemento();
  t.after(() => assert.equal(mem.getHandleCalls(), 0));
  enableLessonFlags(env.store);
  const pin = createVerifiedPin(env);
  const { candidate } = admitLessonCandidate(env.store, makePinEvent(env, pin), { access: env.access, now: T0 + 100 });
  for (let i = 0; i < 20; i++) {
    recordCohortEvent(env.store, { kind: COHORT_EVENT_KINDS.INTAKE_SUCCESS, itemId: `ok-${i}` }, T0 + 110 + i);
  }

  const { send } = await startLessonLoopback(t, () => ({
    store: env.store, actor: ownerActor(env), memento: mem, now: T0 + 200, canRead: () => true,
  }));
  const root = makePanel();
  const copied = [];
  const ui = mount(root, {
    owner: true, projectId: env.projectId, token: 'board-tok', confirmRetract: () => true,
    copy: value => copied.push(JSON.parse(value)),
    fetch: async (url, init) => {
      const res = await send(init.method, url, init.body ? JSON.parse(init.body) : undefined);
      return { ok: res.status >= 200 && res.status < 300, status: res.status, json: async () => res.json };
    },
  });
  await ui.ready;
  assert.equal(root.rowState(candidate.candidateId), 'candidate');
  assert.equal(Boolean(root.find('prepare_capture')?.disabled), false);
  await root.click('prepare_capture');
  assert.equal(root.rowState(candidate.candidateId), 'prepared');
  await root.click('lesson-copy');
  assert.equal(copied.length, 1);
  mem.addCard({ id: '20261229-e2e1', rev: 1, status: 'done', sourceRef: copied[0].payload.sourceRef });
  await root.click('confirm_capture');
  assert.equal(root.rowState(candidate.candidateId), 'verified');
  assert.equal(Boolean(root.find('retract')?.disabled), false);
  await root.click('retract');
  assert.equal(root.rowState(candidate.candidateId), 'retracted');
  assert.equal(root.find('retract'), undefined);
  assert.equal(listLessonCandidates(env.store, { projectId: env.projectId, state: 'retracted' })[0].candidateId, candidate.candidateId);
  ui.destroy();
});

test('P2b_post_safety_redacted: POST /lessons/action redacts foreign project safety fault IDs across all 4 error paths', async t => {
  const envA = setupLessonProject(t);
  const envB = addLessonProject(envA.store, envA.dir, { name: 'ForeignB', sessionId: 'lead-b' });
  const mem = createFakeMemento();
  t.after(() => assert.equal(mem.getHandleCalls(), 0));
  enableLessonFlags(envA.store, { notifications: true });

  const candA = admitLessonCandidate(envA.store, makePinEvent(envA, createVerifiedPin(envA)), { access: envA.access, now: T0 + 100 }).candidate;
  const candA2 = admitLessonCandidate(envA.store, makePinEvent(envA, createVerifiedPin(envA, {
    claim: { symptomKey: 'p2b.conflict', conclusion: 'Keep old layout.' },
  })), { access: envA.access, now: T0 + 101 }).candidate;
  const candA3 = admitLessonCandidate(envA.store, makePinEvent(envA, createVerifiedPin(envA, {
    claim: { symptomKey: 'p2b.conflict', conclusion: 'Switch to new layout.' },
  })), { access: envA.access, now: T0 + 102 }).candidate;
  const candB = admitLessonCandidate(envA.store, makePinEvent(envB, createVerifiedPin(envB)), { access: envB.access, now: T0 + 103 }).candidate;

  const foreignEventId = 'evt-secret-b-fault';
  const ownEventId = 'evt-own-a-fault';
  recordSafetyFault(envA.store, {
    kind: 'leak', eventId: foreignEventId, projectId: envB.projectId, candidateId: candB.candidateId,
  }, T0 + 110);
  recordSafetyFault(envA.store, {
    kind: 'bad_promotion', eventId: ownEventId, projectId: envA.projectId, candidateId: candA.candidateId,
  }, T0 + 111);

  const assertForeignRedacted = (res, label) => {
    const text = JSON.stringify(res.json);
    assert.equal(text.includes(envB.projectId), false, `${label}: projectId leaked`);
    assert.equal(text.includes(candB.candidateId), false, `${label}: candidateId leaked`);
    assert.equal(text.includes(foreignEventId), false, `${label}: eventId leaked`);
    const foreignFault = res.json.safety.faults.find(f => f.kind === 'leak');
    assert.deepEqual([foreignFault.projectId, foreignFault.candidateId, foreignFault.eventId], [null, null, null], label);
    const ownFault = res.json.safety.faults.find(f => f.eventId === ownEventId);
    assert.deepEqual([ownFault?.projectId, ownFault?.candidateId], [envA.projectId, candA.candidateId], label);
  };

  // Path 1: runPromotion 423 (both with canRead omitted and with canRead: () => true).
  for (const [tag, extra] of [['promo-no-canRead', {}], ['promo-open-canRead', { canRead: () => true }]]) {
    const res = await handleLessonAction({
      body: { action: 'prepare_capture', projectId: envA.projectId, candidateId: candA.candidateId },
      store: envA.store, actor: ownerActor(envA), memento: mem, now: T0 + 120, ...extra,
    });
    assert.deepEqual([res.status, res.json.code, res.json.safety.halted], [423, 'SAFETY_HALTED', true], tag);
    assertForeignRedacted(res, tag);
  }

  // Path 2: runReviewConflict 423 when resolving conflict under safety halt.
  const revConf = await handleLessonAction({
    body: {
      action: 'review_conflict', projectId: envA.projectId, candidateId: candA3.candidateId,
      supersedesId: candA2.candidateId, expectedRevision: candA3.revision,
    },
    store: envA.store, actor: ownerActor(envA), canRead: () => true, now: T0 + 121,
  });
  assert.deepEqual([revConf.status, revConf.json.code, revConf.json.safety.halted], [423, 'SAFETY_HALTED', true]);
  assertForeignRedacted(revConf, 'review_conflict');

  // Path 3: runRetract 500 when retractLesson trips safety during emit_event.
  const faultingStore = openFaultingStore(envA.dir, 'events/pending.json');
  const retFail = await handleLessonAction({
    body: {
      action: 'retract', projectId: envA.projectId, candidateId: candA.candidateId,
      subjectId: candA.candidateId, reason: 'revocation', eventId: 'evt-a-retract-fail',
    },
    store: faultingStore, actor: ownerActor(envA), canRead: () => true, now: T0 + 122,
  });
  assert.deepEqual([retFail.status, retFail.json.safetyTripped, retFail.json.safety.halted], [500, true, true]);
  assertForeignRedacted(retFail, 'retract-500');
  const retractFault = retFail.json.safety.faults.find(f => f.eventId === 'evt-a-retract-fail');
  assert.equal(retractFault?.projectId, envA.projectId);

  // Path 4: mapPromotionReply sanitizes res.safety when safety trips mid-await in prepare_capture and confirm_capture.
  for (const [mode, midEventId] of [['prepare_capture', 'evt-mid-b-prepare'], ['confirm_capture', 'evt-mid-b-confirm']]) {
    const env2A = setupLessonProject(t);
    const env2B = addLessonProject(env2A.store, env2A.dir, { name: 'MidB', sessionId: 'lead-b2' });
    const mem2 = createFakeMemento();
    enableLessonFlags(env2A.store);
    const c2A = admitLessonCandidate(env2A.store, makePinEvent(env2A, createVerifiedPin(env2A)), { access: env2A.access, now: T0 + 100 }).candidate;
    const c2B = admitLessonCandidate(env2A.store, makePinEvent(env2B, createVerifiedPin(env2B)), { access: env2B.access, now: T0 + 101 }).candidate;
    let body = { action: 'prepare_capture', projectId: env2A.projectId, candidateId: c2A.candidateId };
    if (mode === 'confirm_capture') {
      const prep = await handleLessonAction({
        body, store: env2A.store, actor: ownerActor(env2A), memento: mem2, now: T0 + 105,
      });
      assert.equal(prep.status, 200);
      mem2.addCard({ id: '20261229-m001', rev: 1, status: 'done', sourceRef: prep.json.packet.payload.sourceRef });
      body = {
        action: 'confirm_capture', projectId: env2A.projectId, candidateId: c2A.candidateId,
        handoffId: prep.json.handoffId, cardId: '20261229-m001', cardRev: 1,
      };
    }
    const entered = Promise.withResolvers();
    const release = Promise.withResolvers();
    mem2.setStateHandler(() => {
      entered.resolve();
      return release.promise;
    });
    const inFlight = handleLessonAction({
      body, store: env2A.store, actor: ownerActor(env2A), canRead: () => true, memento: mem2, now: T0 + 110,
    });
    await entered.promise;
    recordSafetyFault(env2A.store, {
      kind: 'leak', eventId: midEventId, projectId: env2B.projectId, candidateId: c2B.candidateId,
    }, T0 + 111);
    release.resolve({ schema: 'memento.board-state.v1', ok: true, cards: mem2.cards.map(c => ({ ...c })) });
    const res = await inFlight;
    assert.deepEqual([res.status, res.json.code, res.json.safety.halted], [423, 'SAFETY_HALTED', true], mode);
    const raw = JSON.stringify(res.json);
    assert.equal(raw.includes(env2B.projectId), false, `${mode}: projectId leaked`);
    assert.equal(raw.includes(c2B.candidateId), false, `${mode}: candidateId leaked`);
    assert.equal(raw.includes(midEventId), false, `${mode}: eventId leaked`);
    assert.deepEqual([
      res.json.safety.faults[0].projectId, res.json.safety.faults[0].candidateId, res.json.safety.faults[0].eventId,
    ], [null, null, null], mode);
  }
});

test('P1e_cross_project_prerevoke: POST /lessons/action retract enforces positive project ownership when candidateId is omitted', async t => {
  const envA = setupLessonProject(t);
  const envB = addLessonProject(envA.store, envA.dir, { name: 'TargetB', sessionId: 'lead-b' });
  const mem = createFakeMemento();
  t.after(() => assert.equal(mem.getHandleCalls(), 0));
  enableLessonFlags(envA.store);
  completeLessonIndexing(envA.store, T0 + 100);
  const genBefore = readIndexState(envA.store).gen;

  const unadmittedPinB = createVerifiedPin(envB);
  const unadmittedDecB = createVerifiedDecision(envB);
  const unlinkedCardId = '20261229-b999';
  const randomSubject = randomUUID();

  for (const [label, subjectId] of [
    ['foreign-unadmitted-pin', unadmittedPinB.pinId],
    ['foreign-unadmitted-report', envB.report.reportId],
    ['foreign-unadmitted-decision', unadmittedDecB.decisionRef],
    ['unlinked-memento-card', unlinkedCardId],
    ['arbitrary-uuid', randomSubject],
  ]) {
    const res = await handleLessonAction({
      body: { action: 'retract', projectId: envA.projectId, subjectId, reason: 'revocation' },
      store: envA.store, actor: ownerActor(envA), memento: mem, now: T0 + 150,
    });
    assert.deepEqual([res.status, res.json.ok, res.json.code], [404, false, 'NOT_FOUND'], label);
    assert.equal(readRevocation(envA.store, subjectId), null, `${label}: wrote revocation`);
    assert.equal(readIndexState(envA.store).gen, genBefore, `${label}: bumped index.gen`);
  }

  // Project B remains completely unblocked: admission and promotion of its pin, decision, and card succeed.
  const decAdmit = admitLessonCandidate(envA.store, makeDecisionEvent(envB, unadmittedDecB), { access: envB.access, now: T0 + 160 });
  assert.equal(decAdmit.accepted, true);
  const prepDecB = await handleLessonAction({
    body: { action: 'prepare_capture', projectId: envB.projectId, candidateId: decAdmit.candidate.candidateId },
    store: envA.store, actor: ownerActor(envB), memento: mem, now: T0 + 160,
  });
  assert.deepEqual([prepDecB.status, prepDecB.json.state], [200, 'prepared']);
  const pinAdmit = admitLessonCandidate(envA.store, makePinEvent(envB, unadmittedPinB), { access: envB.access, now: T0 + 161 });
  assert.equal(pinAdmit.accepted, true);
  const prepB = await handleLessonAction({
    body: { action: 'prepare_capture', projectId: envB.projectId, candidateId: pinAdmit.candidate.candidateId },
    store: envA.store, actor: ownerActor(envB), memento: mem, now: T0 + 162,
  });
  assert.equal(prepB.status, 200);
  mem.addCard({ id: unlinkedCardId, rev: 1, status: 'done', sourceRef: prepB.json.packet.payload.sourceRef });
  const confB = await handleLessonAction({
    body: {
      action: 'confirm_capture', projectId: envB.projectId, candidateId: pinAdmit.candidate.candidateId,
      handoffId: prepB.json.handoffId, cardId: unlinkedCardId, cardRev: 1,
    },
    store: envA.store, actor: ownerActor(envB), memento: mem, now: T0 + 163,
  });
  assert.deepEqual([confB.status, confB.json.state, confB.json.cardId], [200, 'verified', unlinkedCardId]);

  // Owner A also cannot retract Project B's now-admitted/linked subjects without candidateId.
  for (const foreignId of [pinAdmit.candidate.candidateId, prepB.json.handoffId, unlinkedCardId]) {
    const res = await handleLessonAction({
      body: { action: 'retract', projectId: envA.projectId, subjectId: foreignId, reason: 'revocation' },
      store: envA.store, actor: ownerActor(envA), memento: mem, now: T0 + 164,
    });
    assert.deepEqual([res.status, res.json.code], [404, 'NOT_FOUND']);
    assert.equal(readRevocation(envA.store, foreignId), null);
  }

  // Positive controls: Owner A CAN retract its own owned cardId and pinId with candidateId omitted.
  const ownedA = await admitAndPromotePin(envA, mem, { cardId: '20261229-a999', cardRev: 1, now: T0 + 170 });
  const ownCardRet = await handleLessonAction({
    body: { action: 'retract', projectId: envA.projectId, subjectId: ownedA.cardId, reason: 'revocation' },
    store: envA.store, actor: ownerActor(envA), memento: mem, now: T0 + 175,
  });
  assert.deepEqual([ownCardRet.status, ownCardRet.json.ok, ownCardRet.json.state], [200, true, 'retracted']);
  assert.notEqual(readRevocation(envA.store, ownedA.cardId), null);

  const pinA2 = createVerifiedPin(envA, { claim: { symptomKey: 'own.pin.retract', conclusion: 'Owned pin.' } });
  const candA2 = admitLessonCandidate(envA.store, makePinEvent(envA, pinA2), { access: envA.access, now: T0 + 176 });
  assert.equal(candA2.accepted, true);
  const ownPinRet = await handleLessonAction({
    body: { action: 'retract', projectId: envA.projectId, subjectId: pinA2.pinId, reason: 'revocation' },
    store: envA.store, actor: ownerActor(envA), memento: mem, now: T0 + 177,
  });
  assert.deepEqual([ownPinRet.status, ownPinRet.json.ok, ownPinRet.json.state], [200, true, 'retracted']);
  assert.notEqual(readRevocation(envA.store, pinA2.pinId), null);
});

test('P1d_post_canRead_oracle: POST /lessons/action fails closed with uniform 403 UNAUTHORIZED when canRead denies', async t => {
  const envA = setupLessonProject(t);
  const envB = addLessonProject(envA.store, envA.dir, { name: 'ForeignB', sessionId: 'lead-b' });
  const envGone = addLessonProject(envA.store, envA.dir, { name: 'TombstonedC', sessionId: 'lead-c' });
  enableLessonFlags(envA.store);
  const candA = admitLessonCandidate(envA.store, makePinEvent(envA, createVerifiedPin(envA)), { access: envA.access, now: T0 + 100 }).candidate;
  tombstoneProject(envA.store, {
    requestId: randomUUID(), expectedRevision: readProjectRegistry(envA.store).revision, projectId: envGone.projectId,
  });

  const cases = [
    ['unknown', `prj_${randomUUID()}`, randomUUID()],
    ['tombstoned', envGone.projectId, randomUUID()],
    ['foreign', envB.projectId, randomUUID()],
    ['owned', envA.projectId, candA.candidateId],
  ];
  for (const [label, projectId, candidateId] of cases) {
    const res = await handleLessonAction({
      body: { action: 'recheck', projectId, candidateId },
      store: envA.store, actor: ownerActor(envA), canRead: () => false, now: T0 + 200,
    });
    assert.deepEqual(res, { status: 403, json: { ok: false, code: 'UNAUTHORIZED', readOnly: true } }, label);
  }
});

test('P7_candidates_post_await_flags: GET /lessons/candidates re-checks flags and project tombstone after await readLessonInbox', async t => {
  const env = setupLessonProject(t);
  const mem = createFakeMemento();
  t.after(() => assert.equal(mem.getHandleCalls(), 0));
  enableLessonFlags(env.store);
  admitLessonCandidate(env.store, makePinEvent(env, createVerifiedPin(env)), { access: env.access, now: T0 + 100 });

  const runMidAwait = async mutate => {
    const entered = Promise.withResolvers();
    const release = Promise.withResolvers();
    mem.setStateHandler(() => {
      entered.resolve();
      return release.promise;
    });
    const pending = handleLessonGet({
      pathname: `/lessons/candidates/${env.projectId}/0.json`,
      store: env.store, memento: mem, now: T0 + 200, canRead: () => true,
    });
    await entered.promise;
    mutate();
    release.resolve({ schema: 'memento.board-state.v1', ok: true, cards: [] });
    return pending;
  };

  // 1. lessonCandidates flipped false mid-await -> 404 DISABLED with no leaked candidates.
  const disabled = await runMidAwait(() => enableLessonFlags(env.store, { lessonCandidates: false, lessonPromotion: true }));
  assert.deepEqual([disabled.status, disabled.json.ok, disabled.json.code, disabled.json.readOnly, disabled.json.flags.lessonCandidates, disabled.json.items], [
    404, false, 'DISABLED', true, false, undefined,
  ]);

  // 2. lessonPromotion flipped false mid-await -> 200 read-only PROMOTION_DISABLED from post-await flags.
  enableLessonFlags(env.store, { lessonCandidates: true, lessonPromotion: true });
  const promoOff = await runMidAwait(() => enableLessonFlags(env.store, { lessonCandidates: true, lessonPromotion: false }));
  assert.deepEqual([
    promoOff.status, promoOff.json.ok, promoOff.json.promotionEnabled, promoOff.json.readOnly,
    promoOff.json.mode, promoOff.json.code, promoOff.json.flags.lessonPromotion,
  ], [200, true, false, true, 'read_only', 'PROMOTION_DISABLED', false]);

  // 3. lessonPromotion flipped true mid-await -> 200 owner_handoff OK strictly from post-await flags (not stale inbox).
  const promoOn = await runMidAwait(() => enableLessonFlags(env.store, { lessonCandidates: true, lessonPromotion: true }));
  assert.deepEqual([
    promoOn.status, promoOn.json.ok, promoOn.json.promotionEnabled, promoOn.json.readOnly,
    promoOn.json.mode, promoOn.json.code, promoOn.json.flags.lessonPromotion,
  ], [200, true, true, false, 'owner_handoff', 'OK', true]);

  // 4. Project tombstoned mid-await -> 410 DELETED with no leaked candidates.
  const gone = await runMidAwait(() => tombstoneProject(env.store, {
    requestId: randomUUID(), expectedRevision: readProjectRegistry(env.store).revision, projectId: env.projectId,
  }));
  assert.deepEqual([gone.status, gone.json.ok, gone.json.code, gone.json.items], [410, false, 'DELETED', undefined]);
});
