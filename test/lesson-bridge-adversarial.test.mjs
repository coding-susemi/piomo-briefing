// allow: SIZE_OK — adversarial regression suite required in this file by Task 15 verification command
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as nodeFs from 'node:fs';
import { join } from 'node:path';
import { readNotification } from '../src/board-events.mjs';
import { formatBoardRoute } from '../src/board-routes.mjs';
import { readFeedback } from '../src/feedback-store.mjs';
import {
  LESSON_LINKS_PATH, PROMOTIONS_PATH, canonicalCandidateRoute, confirmCapture, prepareCapture,
  readLessonInbox, readLessonLinks, readLessonPromotions, reconcileCard, reconcileLink,
} from '../src/lesson-bridge.mjs';
import { admitLessonCandidate, readLessonCandidate } from '../src/lesson-candidates.mjs';
import {
  INDEX_STATE_PATH, RETRACTION_REASONS, USAGE_KINDS, USAGE_PATH, completeLessonIndexing,
  readIndexState, readLessonUsage, readRevocation, recommendLessons, recordLessonUsage,
  retractLesson, revocationPath,
} from '../src/lesson-index.mjs';
import { buildInConditionRange } from '../src/lesson-live-check.mjs';
import { cardHandoffToken } from '../src/lesson-memento-observe.mjs';
import { commitCardWritten, repairLinkAndVerify } from '../src/lesson-promotion-steps.mjs';
import { commitRevocationAndBumpGen } from '../src/lesson-revocations.mjs';
import { SAFETY_FAULT_KINDS, readSafetyState, recordSafetyFault } from '../src/lesson-safety.mjs';
import { readProjectRegistry, tombstoneProject } from '../src/project-registry.mjs';
import { appendReportRevision } from '../src/report-versions.mjs';
import { openStore } from '../src/store.mjs';
import {
  DEFAULT_DECISION_CLAIM, DEFAULT_PIN_CLAIM, T0, addLessonProject,
  createVerifiedDecision, createVerifiedPin, makeDecisionEvent, makePinEvent, setupLessonProject,
} from './helpers/lesson-fixtures.mjs';
import {
  admitAndPromotePin, createFakeMemento, enableLessonFlags, openFaultingStore, ownerActor,
} from './helpers/lesson-bridge-fixtures.mjs';

function openMultiFaultStore(dir, fragments, errorCode = 'EIO') {
  const failIf = p => {
    const s = String(p).replace(/\\/g, '/');
    if (fragments.some(f => s.includes(f))) throw Object.assign(new Error(`fault:${s}`), { code: errorCode });
  };
  return openStore(dir, {
    fs: {
      ...nodeFs,
      renameSync: (src, dst) => { failIf(dst); return nodeFs.renameSync(src, dst); },
      writeFileSync: (p, data, opts) => { failIf(p); return nodeFs.writeFileSync(p, data, opts); },
    },
    sleep: () => {},
  });
}

test('Blocker 1: multi-revision report retraction derives consistent eventPath/eventRev and accurate catch flags', async t => {
  const env = setupLessonProject(t);
  enableLessonFlags(env.store, { notifications: true });
  const memento = createFakeMemento();

  // Rev 1 pin verified earlier (inserted first in lesson-links.json).
  const v1 = await admitAndPromotePin(env, memento, {
    cardId: '20261229-mv1', cardRev: 1, now: T0 + 100,
    claim: { ...DEFAULT_PIN_CLAIM, symptomKey: 'multi.rev.v1' },
  });

  // Append rev 2 on same reportId and verify later pin (higher verifiedAt -> matchedCandidates[0]).
  const { incarnationId } = env.store.readRecord(`sessions/${env.sessionId}/meta.json`);
  const reportV2 = appendReportRevision(env.store, {
    projectId: env.projectId, sourceSessionId: env.sessionId, sourceReportId: 'daily',
    incarnationId, expectedRev: 1, payload: { title: 'Board report v2' },
  }, T0 + 60);
  assert.deepEqual([reportV2.reportId, reportV2.rev], [env.report.reportId, 2]);
  const envV2 = { ...env, report: reportV2 };
  const rawPin2 = createVerifiedPin(envV2, {
    confirmed: false,
    claim: { ...DEFAULT_PIN_CLAIM, symptomKey: 'multi.rev.v2', condition: { ...DEFAULT_PIN_CLAIM.condition, component: 'badge-v2' } },
  });
  rawPin2.act('confirm_resolved', 4, T0 + 80);
  const fb2 = readFeedback(env.store, rawPin2.feedbackId);
  const pin2 = { ...rawPin2, pin: fb2.pins[0], eventSeq: fb2.eventSeq, sourceEventId: `${fb2.pins[0].receipt.deliveryId}-e${fb2.eventSeq}` };
  const adm2 = admitLessonCandidate(env.store, makePinEvent(envV2, pin2), { access: env.access, now: T0 + 120 });
  const prep2 = await prepareCapture(env.store, { candidateId: adm2.candidate.candidateId, actor: ownerActor(env) }, { host: memento.host, now: T0 + 121 });
  memento.addCard({ id: '20261229-mv2', rev: 1, sourceRef: prep2.packet.payload.sourceRef });
  assert.equal((await confirmCapture(env.store, { handoffId: prep2.handoffId, actor: ownerActor(env) }, { host: memento.host, now: T0 + 122 })).ok, true);

  const ret = retractLesson(env.store, {
    subjectId: env.report.reportId, reason: RETRACTION_REASONS.DELETION, eventId: 'evt-multi-rev-1',
  }, { now: T0 + 150 });
  assert.deepEqual([ret.ok, ret.faulted, ret.safetyTripped, ret.eventEmitted], [true, false, false, true]);
  assert.deepEqual(ret.flaggedCards.map(f => f.cardId), ['20261229-mv1', '20261229-mv2']);
  assert.equal(readSafetyState(env.store).halted, false);
  const notice = readNotification(env.store, { eventId: 'evt-multi-rev-1', rev: 1 });
  assert.deepEqual([notice.kind, notice.rev, notice.path], ['retraction', 1, v1.promoted.path]);

  // Fault revocations/ + safety.json: best-effort gen bump succeeds -> genBumped: true, safetyTripped: false.
  const envFault = setupLessonProject(t);
  enableLessonFlags(envFault.store);
  const mFault = createFakeMemento();
  const target = await admitAndPromotePin(envFault, mFault, { cardId: '20261229-mf1', cardRev: 1 });
  const genBefore = completeLessonIndexing(envFault.store, T0 + 200).gen;
  const faultStore = openMultiFaultStore(envFault.dir, ['revocations/', 'safety.json']);
  const failed = retractLesson(faultStore, {
    subjectId: target.candidate.candidateId, reason: RETRACTION_REASONS.REVOCATION, eventId: 'evt-catch-flags',
  }, { now: T0 + 220 });
  assert.deepEqual([
    failed.ok, failed.faulted, failed.revocationWritten, failed.genBumped, failed.gen, failed.safetyTripped,
  ], [false, true, false, true, genBefore + 1, false]);
  assert.equal(readIndexState(envFault.store).gen, genBefore + 1);
});

test('Blocker 2: rejects invalid card.id from api.state(), guards commitCardWritten, and checks cardRev without cardId', async t => {
  const env = setupLessonProject(t);
  enableLessonFlags(env.store);
  const memento = createFakeMemento();

  const verified = createVerifiedPin(env);
  const { candidate } = admitLessonCandidate(env.store, makePinEvent(env, verified), { access: env.access, now: T0 + 100 });
  const candidateId = candidate.candidateId;
  const prep = await prepareCapture(env.store, { candidateId, actor: ownerActor(env) }, { host: memento.host, now: T0 + 110 });
  assert.equal(prep.ok, true);

  // Hostile Memento card carrying traversal card.id MUST NOT be persisted into promotions.json.
  memento.addCard({ id: '../bad/id', rev: 1, sourceRef: prep.packet.payload.sourceRef });
  const paused = await reconcileCard(env.store, { handoffId: prep.handoffId, actor: ownerActor(env) }, { host: memento.host, now: T0 + 120 });
  assert.deepEqual([paused.ok, paused.paused, paused.state, paused.code], [false, true, 'prepared', 'PRE_RESPONSE_DISCONNECT']);
  assert.equal(readLessonPromotions(env.store).promotions[candidateId].cardId, null);
  assert.equal((await readLessonInbox(env.store, { host: memento.host })).items.length, 1);

  // Direct defense-in-depth checks on commitCardWritten.
  assert.throws(() => commitCardWritten(env.store, { candidateId, card: { id: '../bad/id', rev: 1 }, checkGate: () => ({ ok: true }) }, T0 + 121), err => err.code === 'BAD_ID');
  assert.throws(() => commitCardWritten(env.store, { candidateId, card: { id: '20261229-ok1', rev: 0 }, checkGate: () => ({ ok: true }) }, T0 + 122), err => err.code === 'BAD_REVISION');

  // Valid card with cardId omitted + cardRev supplied checks both invalid and mismatched cardRev.
  memento.addCard({ id: '20261229-ok1', rev: 2, sourceRef: prep.packet.payload.sourceRef });
  await assert.rejects(() => confirmCapture(env.store, { handoffId: prep.handoffId, cardRev: 0, actor: ownerActor(env) }, { host: memento.host, now: T0 + 125 }), err => err.code === 'BAD_REVISION');
  const mismatch = await confirmCapture(env.store, { handoffId: prep.handoffId, cardRev: 9, actor: ownerActor(env) }, { host: memento.host, now: T0 + 126 });
  assert.deepEqual([mismatch.ok, mismatch.paused, mismatch.code, mismatch.expectedRev, mismatch.observedRev], [false, true, 'CARD_REV_MISMATCH', 9, 2]);
  const ok = await confirmCapture(env.store, { handoffId: prep.handoffId, cardRev: 2, actor: ownerActor(env) }, { host: memento.host, now: T0 + 127 });
  assert.deepEqual([ok.ok, ok.state, ok.cardId, ok.cardRev], [true, 'verified', '20261229-ok1', 2]);
});

test('Blocker 3: NFKC, zero-width, and ill-formed UTF-16 wildcard smuggling cannot bypass Predicate 3', async t => {
  const env = setupLessonProject(t);
  enableLessonFlags(env.store);
  const memento = createFakeMemento();
  await admitAndPromotePin(env, memento, { cardId: '20261229-w001', cardRev: 1 });
  completeLessonIndexing(env.store, T0 + 200);

  const valid = await recommendLessons(env.store, {
    projectId: env.projectId, symptomKey: DEFAULT_PIN_CLAIM.symptomKey, build: '1.5.0',
  }, { host: memento.host, now: T0 + 210 });
  assert.deepEqual([valid.status, valid.cards.length], ['OK', 1]);

  for (const build of ['\uFF0A', 'a\u200Bll', '1.\uFF58', '1.\u200Bx', '\uFF1E\uFF1D1.0.0', '~\u200B1.0.0', 'A\uFEFFLL', '\u00B9.\uFF58', '1.5.0\uD800']) {
    const res = await recommendLessons(env.store, {
      projectId: env.projectId, symptomKey: DEFAULT_PIN_CLAIM.symptomKey, build,
    }, { host: memento.host, now: T0 + 220 });
    assert.deepEqual([res.status, res.cards.length], ['EMPTY', 0], `build=${JSON.stringify(build)}`);
  }
});

test('Blocker 4: readLessonInbox isolates flaggedCards by projectId and includes card_written retracted promotions', async t => {
  const envA = setupLessonProject(t);
  const envB = addLessonProject(envA.store, envA.dir, { name: 'ProjectB', sessionId: 'lead-b' });
  enableLessonFlags(envA.store);
  const memento = createFakeMemento();

  const makeCardWrittenOnly = async (env, cardId, symptomKey, at) => {
    const v = createVerifiedPin(env, { claim: { ...DEFAULT_PIN_CLAIM, symptomKey } });
    const a = admitLessonCandidate(env.store, makePinEvent(env, v), { access: env.access, now: at });
    const p = await prepareCapture(env.store, { candidateId: a.candidate.candidateId, actor: ownerActor(env) }, { host: memento.host, now: at + 1 });
    memento.addCard({ id: cardId, rev: 1, sourceRef: p.packet.payload.sourceRef });
    const r = await reconcileCard(openFaultingStore(env.dir, 'lesson-links.json'), { handoffId: p.handoffId, actor: ownerActor(env) }, { host: memento.host, now: at + 2 });
    assert.deepEqual([r.ok, r.state, r.code], [false, 'card_written', 'LINK_WRITE_FAILED']);
    return a.candidate;
  };

  const aLinked = await admitAndPromotePin(envA, memento, { cardId: '20261229-pa1', cardRev: 1, now: T0 + 100 });
  const aCardOnly = await makeCardWrittenOnly(envA, '20261229-pa2', 'projA.card_written', T0 + 110);
  const bLinked = await admitAndPromotePin(envB, memento, { cardId: '20261229-pb1', cardRev: 1, now: T0 + 120 });
  const bCardOnly = await makeCardWrittenOnly(envB, '20261229-pb2', 'projB.card_written', T0 + 130);

  for (const [id, ev] of [
    [aLinked.candidate.candidateId, 'evt-a1'], [aCardOnly.candidateId, 'evt-a2'],
    [bLinked.candidate.candidateId, 'evt-b1'], [bCardOnly.candidateId, 'evt-b2'],
  ]) {
    assert.equal(retractLesson(envA.store, { subjectId: id, reason: RETRACTION_REASONS.REVOCATION, eventId: ev }, { now: T0 + 150 }).ok, true);
  }
  assert.equal(readLessonLinks(envA.store).links['20261229-pa2'], undefined);
  assert.equal(readLessonLinks(envA.store).links['20261229-pb2'], undefined);

  const inboxA = await readLessonInbox(envA.store, { host: memento.host, projectId: envA.projectId });
  assert.deepEqual(inboxA.flaggedCards.map(f => f.cardId).sort(), ['20261229-pa1', '20261229-pa2']);
  assert.ok(inboxA.flaggedCards.every(f => f.projectId === envA.projectId && !f.path.includes(envB.projectId) && f.autoSetStatus === false));

  const inboxB = await readLessonInbox(envA.store, { host: memento.host, projectId: envB.projectId });
  assert.deepEqual(inboxB.flaggedCards.map(f => f.cardId).sort(), ['20261229-pb1', '20261229-pb2']);
  assert.ok(inboxB.flaggedCards.every(f => f.projectId === envB.projectId && !f.path.includes(envA.projectId)));

  const inboxAll = await readLessonInbox(envA.store, { host: memento.host });
  assert.deepEqual(inboxAll.flaggedCards.map(f => f.cardId).sort(), ['20261229-pa1', '20261229-pa2', '20261229-pb1', '20261229-pb2']);
});

test('Blocker 5: concurrent tombstoneProject or flag disable during in-flight recommendLessons blocks decision cards', async t => {
  const env = setupLessonProject(t);
  enableLessonFlags(env.store);
  const memento = createFakeMemento();

  const dec = createVerifiedDecision(env);
  const adm = admitLessonCandidate(env.store, makeDecisionEvent(env, dec), { access: env.access, now: T0 + 100 });
  assert.equal(adm.candidate.evidenceRef.reportId, null);
  const prep = await prepareCapture(env.store, { candidateId: adm.candidate.candidateId, actor: ownerActor(env) }, { host: memento.host, now: T0 + 105 });
  memento.addCard({ id: '20261229-dec1', rev: 1, sourceRef: prep.packet.payload.sourceRef });
  assert.equal((await confirmCapture(env.store, { handoffId: prep.handoffId, actor: ownerActor(env) }, { host: memento.host, now: T0 + 106 })).ok, true);
  completeLessonIndexing(env.store, T0 + 120);

  const query = { projectId: env.projectId, symptomKey: DEFAULT_DECISION_CLAIM.symptomKey, build: '1.2.0' };
  assert.equal((await recommendLessons(env.store, query, { host: memento.host, now: T0 + 130 })).cards.length, 1);

  const runConcurrent = async (mutate, at) => {
    const entered = Promise.withResolvers();
    const release = Promise.withResolvers();
    memento.setStateHandler(() => { entered.resolve(); return release.promise; });
    const pending = recommendLessons(env.store, query, { host: memento.host, now: at });
    await entered.promise;
    mutate();
    release.resolve({ schema: 'memento.board-state.v1', ok: true, cards: memento.cards.map(c => ({ ...c })) });
    return pending;
  };

  const flagReply = await runConcurrent(() => enableLessonFlags(env.store, { lessonRecommendations: false }), T0 + 140);
  assert.deepEqual([flagReply.status, flagReply.cards.length], ['DISABLED', 0]);

  enableLessonFlags(env.store, { lessonRecommendations: true });
  const tombReply = await runConcurrent(() => tombstoneProject(env.store, {
    requestId: '22222222-2222-4222-8222-222222222222',
    expectedRevision: readProjectRegistry(env.store).revision,
    projectId: env.projectId,
  }), T0 + 150);
  assert.deepEqual([tombReply.status, tombReply.cards.length], ['EMPTY', 0]);
});

test('Polish: decision with supplemental reportId keeps decision route and verifyLinkStep repairs candidate state gap', async t => {
  const env = setupLessonProject(t);
  enableLessonFlags(env.store);
  const memento = createFakeMemento();

  const dec = createVerifiedDecision(env, { rev: env.report.rev, decisionExtra: { reportId: env.report.reportId } });
  const adm = admitLessonCandidate(env.store, makeDecisionEvent(env, dec, {
    rev: env.report.rev,
    evidenceRef: { reportId: env.report.reportId, pinId: null, decisionRef: dec.decisionRef, evidenceId: `d${dec.id}`, contentHash: dec.contentHash },
  }), { access: env.access, now: T0 + 100 });
  assert.equal(adm.accepted, true);
  const expectedPath = formatBoardRoute({ kind: 'decision', projectId: env.projectId, decisionRef: dec.decisionRef });
  assert.equal(canonicalCandidateRoute(adm.candidate).path, expectedPath);

  const prep = await prepareCapture(env.store, { candidateId: adm.candidate.candidateId, actor: ownerActor(env) }, { host: memento.host, now: T0 + 105 });
  memento.addCard({ id: '20261229-dsup', rev: 1, sourceRef: prep.packet.payload.sourceRef });
  const promoted = await confirmCapture(env.store, { handoffId: prep.handoffId, actor: ownerActor(env) }, { host: memento.host, now: T0 + 106 });
  assert.deepEqual([promoted.ok, promoted.state, promoted.path], [true, 'verified', expectedPath]);
  assert.equal(readLessonLinks(env.store).links['20261229-dsup'].path, expectedPath);

  // Simulate two-file crash gap: promotions.json is 'verified' while candidate record remained 'link_written'.
  const candPath = `board-v1/lessons/candidates/${adm.candidate.candidateId}.json`;
  const cand = readLessonCandidate(env.store, adm.candidate.candidateId);
  env.store.replace(candPath, JSON.stringify({ ...cand, state: 'link_written' }) + '\n');
  assert.equal(readLessonCandidate(env.store, adm.candidate.candidateId).state, 'link_written');
  const repaired = await reconcileLink(env.store, { candidateId: adm.candidate.candidateId, actor: ownerActor(env) }, { host: memento.host, now: T0 + 110 });
  assert.deepEqual([repaired.ok, repaired.state], [true, 'verified']);
  assert.equal(readLessonCandidate(env.store, adm.candidate.candidateId).state, 'verified');
});

function collectBoardDump(dir) {
  const root = join(dir, 'board-v1');
  const chunks = [];
  const walk = cur => {
    if (!nodeFs.existsSync(cur)) return;
    for (const entry of nodeFs.readdirSync(cur, { withFileTypes: true })) {
      const full = join(cur, entry.name);
      chunks.push(entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile()) chunks.push(nodeFs.readFileSync(full, 'utf8'));
    }
  };
  walk(root);
  return chunks.join('\n');
}

function openInterceptStore(dir, onWrite) {
  return openStore(dir, {
    fs: {
      ...nodeFs,
      writeFileSync(p, data, opts) {
        onWrite(String(p).replace(/\\/g, '/'), String(data));
        return nodeFs.writeFileSync(p, data, opts);
      },
    },
    sleep: () => {},
  });
}

test('Round 2 High #1: secret IDs never persist raw across ledgers while canonical Memento cardId 20261229-1234 succeeds', async t => {
  const env = setupLessonProject(t);
  enableLessonFlags(env.store, { notifications: true });
  const memento = createFakeMemento();

  // Canonical all-digit 4-char Memento cardId (hits phone pattern if unhandled) MUST succeed end-to-end.
  const canonical = await admitAndPromotePin(env, memento, { cardId: '20261229-1234', cardRev: 1, now: T0 + 100 });
  completeLessonIndexing(env.store, T0 + 150);
  const rec = await recommendLessons(env.store, {
    projectId: env.projectId, symptomKey: DEFAULT_PIN_CLAIM.symptomKey, build: '1.5.0',
  }, { host: memento.host, now: T0 + 160 });
  assert.deepEqual(rec.cards.map(c => c.cardId), ['20261229-1234']);
  recordLessonUsage(env.store, {
    candidateId: canonical.candidate.candidateId, cardId: '20261229-1234',
    projectId: env.projectId, kind: USAGE_KINDS.SHOWN, sessionId: env.sessionId,
  }, T0 + 165);
  assert.equal(readLessonUsage(env.store, { cardId: '20261229-1234' }).totals.shown, 1);

  const secretEventId = 'ghp_EventIdSecret1234567890abcdef12';
  const secretSubjectId = 'AKIAIOSFODNN7EXAMPLE';
  const secretCardId = 'ghp_CardIdSecret1234567890abcdef12';
  const secretSessionId = 'ghp_SessionSecret1234567890abcdef12';
  const secretFaultCode = 'ghp_FaultCodeSecret1234567890abcdef';

  // Retract canonical cardId with a secret eventId: retraction succeeds, eventId redacted in revocation & pending.json.
  const ret = retractLesson(env.store, {
    subjectId: '20261229-1234', reason: RETRACTION_REASONS.REVOCATION, eventId: secretEventId,
  }, { now: T0 + 170 });
  assert.deepEqual([ret.ok, ret.revocationWritten, ret.eventEmitted], [true, true, true]);
  assert.match(readRevocation(env.store, '20261229-1234').eventId, /^redacted-[0-9a-f]{12}$/);

  // Sensitive subjectId & relatedIds are rejected before touching revocations/ or index-state.json.
  assert.throws(() => retractLesson(env.store, { subjectId: secretSubjectId, reason: RETRACTION_REASONS.REVOCATION }, { now: T0 + 175 }), e => e.code === 'BAD_ID');
  assert.throws(() => commitRevocationAndBumpGen(env.store, { subjectId: secretSubjectId, reason: RETRACTION_REASONS.REVOCATION }, T0 + 176), e => e.code === 'BAD_ID');
  assert.throws(() => commitRevocationAndBumpGen(env.store, {
    subjectId: canonical.candidate.candidateId, reason: RETRACTION_REASONS.REVOCATION, relatedIds: [secretSubjectId],
  }, T0 + 177), e => e.code === 'BAD_ID');

  // Sensitive cardId (observed, explicit confirm, commitCardWritten, usage) and sensitive sessionId are rejected.
  const pin2 = createVerifiedPin(env, { claim: { ...DEFAULT_PIN_CLAIM, symptomKey: 'secret.card.guard' } });
  const adm2 = admitLessonCandidate(env.store, makePinEvent(env, pin2), { access: env.access, now: T0 + 180 });
  const prep2 = await prepareCapture(env.store, { candidateId: adm2.candidate.candidateId, actor: ownerActor(env) }, { host: memento.host, now: T0 + 181 });
  memento.addCard({ id: secretCardId, rev: 1, sourceRef: prep2.packet.payload.sourceRef });
  const obsPaused = await reconcileCard(env.store, { handoffId: prep2.handoffId, actor: ownerActor(env) }, { host: memento.host, now: T0 + 182 });
  assert.deepEqual([obsPaused.ok, obsPaused.paused, obsPaused.code], [false, true, 'PRE_RESPONSE_DISCONNECT']);
  assert.equal(readLessonPromotions(env.store).promotions[adm2.candidate.candidateId].cardId, null);
  await assert.rejects(() => confirmCapture(env.store, {
    handoffId: prep2.handoffId, cardId: secretCardId, cardRev: 1, actor: ownerActor(env),
  }, { host: memento.host, now: T0 + 183 }), e => e.code === 'BAD_ID');
  assert.throws(() => commitCardWritten(env.store, {
    candidateId: adm2.candidate.candidateId, card: { id: secretCardId, rev: 1 }, checkGate: () => ({ ok: true }),
  }, T0 + 184), e => e.code === 'BAD_ID');
  assert.throws(() => recordLessonUsage(env.store, {
    candidateId: adm2.candidate.candidateId, cardId: secretCardId, projectId: env.projectId, kind: USAGE_KINDS.SHOWN,
  }, T0 + 185), e => e.code === 'BAD_ID');
  assert.throws(() => recordLessonUsage(env.store, {
    candidateId: adm2.candidate.candidateId, cardId: '20261229-1234', projectId: env.projectId,
    kind: USAGE_KINDS.SHOWN, sessionId: secretSessionId,
  }, T0 + 186), e => e.code === 'BAD_ID');

  // Sensitive faultCode from reconcileSource or store error is sanitized before persisting to safety.json.
  const faultRet = retractLesson(env.store, {
    subjectId: adm2.candidate.candidateId, reason: RETRACTION_REASONS.DELETION, eventId: 'evt-fault-secret-1',
  }, { now: T0 + 190, reconcileSource: () => ({ ok: false, code: secretFaultCode }) });
  assert.deepEqual([faultRet.ok, faultRet.safetyTripped, faultRet.code], [false, true, 'SOURCE_RECONCILE_FAILED']);
  assert.equal(readSafetyState(env.store).faults[0].code, 'SOURCE_RECONCILE_FAILED');

  const envAws = setupLessonProject(t);
  enableLessonFlags(envAws.store, { notifications: true });
  const mAws = createFakeMemento();
  const awsItem = await admitAndPromotePin(envAws, mAws, { cardId: '20261229-2345', cardRev: 1, now: T0 + 100 });
  const awsFault = retractLesson(envAws.store, {
    subjectId: awsItem.candidate.candidateId, reason: RETRACTION_REASONS.DELETION, eventId: 'evt-aws-fault',
  }, {
    now: T0 + 120,
    reconcileSource() { throw Object.assign(new Error('source boom'), { code: secretSubjectId }); },
  });
  assert.deepEqual([awsFault.ok, awsFault.safetyTripped, awsFault.code], [false, true, 'RETRACTION_FAULT']);
  assert.equal(readSafetyState(envAws.store).faults[0].code, 'RETRACTION_FAULT');

  const dump = `${collectBoardDump(env.dir)}\n${collectBoardDump(envAws.dir)}`;
  for (const secret of [secretEventId, secretSubjectId, secretCardId, secretSessionId, secretFaultCode]) {
    assert.equal(dump.includes(secret), false, `leaked secret on disk: ${secret}`);
  }
});

test('Round 2 High #2: all 11 tampered schema mutations across the 5 Task 15 ledgers are rejected', async t => {
  const env = setupLessonProject(t);
  enableLessonFlags(env.store);
  const memento = createFakeMemento();
  const live = await admitAndPromotePin(env, memento, { cardId: '20261229-sch1', cardRev: 1, now: T0 + 100 });
  const retItem = await admitAndPromotePin(env, memento, {
    cardId: '20261229-sch2', cardRev: 1, now: T0 + 110,
    claim: { ...DEFAULT_PIN_CLAIM, symptomKey: 'schema.retracted' },
  });
  completeLessonIndexing(env.store, T0 + 120);
  recordLessonUsage(env.store, {
    candidateId: live.candidate.candidateId, cardId: '20261229-sch1', projectId: env.projectId, kind: USAGE_KINDS.SHOWN,
  }, T0 + 125);
  assert.equal(retractLesson(env.store, {
    subjectId: retItem.candidate.candidateId, reason: RETRACTION_REASONS.REOPEN, eventId: 'evt-schema-ret',
  }, { now: T0 + 130 }).ok, true);

  const revRel = revocationPath(retItem.candidate.candidateId);
  const mutations = [
    ['linksTopExtraKey', LESSON_LINKS_PATH, d => { d.extra = 1; }, () => readLessonLinks(env.store)],
    ['linksEntryExtraKey', LESSON_LINKS_PATH, d => { d.links['20261229-sch1'].extra = 1; }, () => readLessonLinks(env.store)],
    ['linksBadReasonString', LESSON_LINKS_PATH, d => { d.links['20261229-sch2'].invalidationReason = 'arbitrary'; }, () => readLessonLinks(env.store)],
    ['linksBadOwnerActionReason', LESSON_LINKS_PATH, d => { d.links['20261229-sch2'].ownerActionReason = 'arbitrary'; }, () => readLessonLinks(env.store)],
    ['promosTopExtraKey', PROMOTIONS_PATH, d => { d.extra = 1; }, () => readLessonPromotions(env.store)],
    ['promosEntryExtraKey', PROMOTIONS_PATH, d => { d.promotions[live.candidate.candidateId].extra = 1; }, () => readLessonPromotions(env.store)],
    ['promosBadPauseReason', PROMOTIONS_PATH, d => { d.promotions[live.candidate.candidateId].paused = true; d.promotions[live.candidate.candidateId].pauseReason = 'ARBITRARY'; }, () => readLessonPromotions(env.store)],
    ['promosBadOwnerActionReason', PROMOTIONS_PATH, d => { d.promotions[retItem.candidate.candidateId].ownerActionReason = 'arbitrary'; }, () => readLessonPromotions(env.store)],
    ['promosBadInvalidationReason', PROMOTIONS_PATH, d => { d.promotions[retItem.candidate.candidateId].invalidationReason = 'arbitrary'; }, () => readLessonPromotions(env.store)],
    ['promosBadVerifiedAt', PROMOTIONS_PATH, d => { d.promotions[live.candidate.candidateId].verifiedAt = 'not-a-timestamp'; }, () => readLessonPromotions(env.store)],
    ['promosBadRetractedAt', PROMOTIONS_PATH, d => { d.promotions[retItem.candidate.candidateId].retractedAt = 'not-a-timestamp'; }, () => readLessonPromotions(env.store)],
    ['revocationExtraKey', revRel, d => { d.extra = 1; }, () => readRevocation(env.store, retItem.candidate.candidateId)],
    ['indexStateExtraKey', INDEX_STATE_PATH, d => { d.extra = 1; }, () => readIndexState(env.store)],
    ['usageTopExtraKey', USAGE_PATH, d => { d.extra = 1; }, () => readLessonUsage(env.store)],
    ['usageEntryExtraKey', USAGE_PATH, d => { d.events[0].extra = 1; }, () => readLessonUsage(env.store)],
  ];

  for (const [label, rel, mutate, readFn] of mutations) {
    const original = env.store.readText(rel);
    const tampered = JSON.parse(original);
    mutate(tampered);
    env.store.replace(rel, JSON.stringify(tampered) + '\n');
    try {
      assert.throws(readFn, e => e.code === 'IO_ERROR', label);
    } finally {
      env.store.replace(rel, original);
    }
  }
});

test('Round 2 Medium #3, #4 & Low #5: expiry in all promotion steps, bounded inline handoff, and non-string query filters', async t => {
  const env = setupLessonProject(t);
  enableLessonFlags(env.store);
  const memento = createFakeMemento();
  const expiresAt = T0 + 500;

  // Medium #3a: candidate expiring after prepareCapture blocked at commitCardWritten.
  const v1 = createVerifiedPin(env, { claim: { ...DEFAULT_PIN_CLAIM, symptomKey: 'exp.step1' } });
  const a1 = admitLessonCandidate(env.store, makePinEvent(env, v1, { expiresAt }), { access: env.access, now: T0 + 100 });
  const p1 = await prepareCapture(env.store, { candidateId: a1.candidate.candidateId, actor: ownerActor(env) }, { host: memento.host, now: T0 + 110 });
  memento.addCard({ id: '20261229-ex1', rev: 1, sourceRef: p1.packet.payload.sourceRef });
  const expCommit = await confirmCapture(env.store, { handoffId: p1.handoffId, actor: ownerActor(env) }, { host: memento.host, now: expiresAt });
  assert.deepEqual([expCommit.ok, expCommit.state, expCommit.code], [false, 'prepared', 'CANDIDATE_EXPIRED']);
  assert.equal(readLessonLinks(env.store).links['20261229-ex1'], undefined);

  // Medium #3b: candidate expiring after commitCardWritten blocked at writeLinkStep.
  const commitOk = commitCardWritten(env.store, {
    candidateId: a1.candidate.candidateId, card: { id: '20261229-ex1', rev: 1 }, checkGate: () => ({ ok: true }),
  }, T0 + 200);
  assert.equal(commitOk.ok, true);
  const expWrite = await reconcileLink(env.store, { candidateId: a1.candidate.candidateId, actor: ownerActor(env) }, { host: memento.host, now: expiresAt });
  assert.deepEqual([expWrite.ok, expWrite.state, expWrite.code], [false, 'card_written', 'CANDIDATE_EXPIRED']);
  assert.equal(readLessonLinks(env.store).links['20261229-ex1'], undefined);

  // Medium #3c: candidate expiring after writeLinkStep blocked at verifyLinkStep.
  const stopVerifyStore = openInterceptStore(env.dir, (p, data) => {
    if (p.includes('promotions.json') && data.includes('"state":"verified"')) throw Object.assign(new Error('halt verify'), { code: 'EIO' });
  });
  assert.throws(() => repairLinkAndVerify(stopVerifyStore, a1.candidate.candidateId, T0 + 250));
  assert.equal(readLessonPromotions(env.store).promotions[a1.candidate.candidateId].state, 'link_written');
  const expVerify = await reconcileLink(env.store, { candidateId: a1.candidate.candidateId, actor: ownerActor(env) }, { host: memento.host, now: expiresAt });
  assert.deepEqual([expVerify.ok, expVerify.state, expVerify.code], [false, 'link_written', 'CANDIDATE_EXPIRED']);
  assert.equal(readLessonPromotions(env.store).promotions[a1.candidate.candidateId].state, 'link_written');

  // Medium #4: prefix<handoffId>suffix does not correlate while bounded token does.
  const v4 = createVerifiedPin(env, { claim: { ...DEFAULT_PIN_CLAIM, symptomKey: 'inline.bounds' } });
  const a4 = admitLessonCandidate(env.store, makePinEvent(env, v4), { access: env.access, now: T0 + 100 });
  const p4 = await prepareCapture(env.store, { candidateId: a4.candidate.candidateId, actor: ownerActor(env) }, { host: memento.host, now: T0 + 110 });
  for (const wrapped of [`prefix${p4.handoffId}suffix`, `pre_${p4.handoffId}`, `${p4.handoffId}-suf`]) {
    assert.equal(cardHandoffToken({ id: '20261229-ib1', rev: 1, notes: wrapped }), null, wrapped);
  }
  memento.addCard({ id: '20261229-ib1', rev: 1, sourceRef: 'manual', notes: `prefix${p4.handoffId}suffix` });
  const noMatch = await reconcileCard(env.store, { handoffId: p4.handoffId, actor: ownerActor(env) }, { host: memento.host, now: T0 + 120 });
  assert.deepEqual([noMatch.ok, noMatch.code], [false, 'PRE_RESPONSE_DISCONNECT']);
  memento.updateCard('20261229-ib1', { notes: `handoffId=${p4.handoffId}\nok=1` });
  const matched = await reconcileCard(env.store, { handoffId: p4.handoffId, actor: ownerActor(env) }, { host: memento.host, now: T0 + 125 });
  assert.deepEqual([matched.ok, matched.state], [true, 'verified']);

  // Low #5: non-string optional query filters throw BoardError('BAD_QUERY'), never TypeError.
  completeLessonIndexing(env.store, T0 + 130);
  for (const badFilter of [{ component: 123 }, { platform: ['win32'] }, { scenario: { k: 1 } }, { component: null }]) {
    assert.throws(() => buildInConditionRange({ build: '1.5.0', ...badFilter }, DEFAULT_PIN_CLAIM.condition), e => e.code === 'BAD_QUERY');
    await assert.rejects(() => recommendLessons(env.store, {
      projectId: env.projectId, symptomKey: 'inline.bounds', build: '1.5.0', ...badFilter,
    }, { host: memento.host, now: T0 + 135 }), e => e.code === 'BAD_QUERY');
  }
});

test('Round 2 Low #6: cross-process flag disable, safety halt, or tombstone blocks writeLinkStep and verifyLinkStep', async t => {
  const gateMutators = [
    ['disableFlag', env => enableLessonFlags(env.store, { lessonPromotion: false }), 'PROMOTION_DISABLED', false],
    ['tripSafety', env => recordSafetyFault(env.store, {
      kind: SAFETY_FAULT_KINDS.LEAK, eventId: 'evt-gate-halt', projectId: env.projectId, code: 'LEAK_TEST',
    }, T0 + 210), 'SAFETY_HALTED', false],
    ['tombstone', env => tombstoneProject(env.store, {
      requestId: '33333333-3333-4333-8333-333333333333',
      expectedRevision: readProjectRegistry(env.store).revision,
      projectId: env.projectId,
    }), 'DELETED', true],
  ];

  for (const stage of ['writeLinkStep', 'verifyLinkStep']) {
    for (const [label, mutateGate, expectedCode, expectThrow] of gateMutators) {
      const env = setupLessonProject(t);
      enableLessonFlags(env.store);
      const memento = createFakeMemento();
      const v = createVerifiedPin(env);
      const a = admitLessonCandidate(env.store, makePinEvent(env, v), { access: env.access, now: T0 + 100 });
      const cid = a.candidate.candidateId;
      const p = await prepareCapture(env.store, { candidateId: cid, actor: ownerActor(env) }, { host: memento.host, now: T0 + 110 });
      assert.equal(commitCardWritten(env.store, {
        candidateId: cid, card: { id: '20261229-g001', rev: 1 }, checkGate: () => ({ ok: true }),
      }, T0 + 120).ok, true);

      if (stage === 'verifyLinkStep') {
        const stopVerify = openInterceptStore(env.dir, (fp, data) => {
          if (fp.includes('promotions.json') && data.includes('"state":"verified"')) throw Object.assign(new Error('stop'), { code: 'EIO' });
        });
        assert.throws(() => repairLinkAndVerify(stopVerify, cid, T0 + 125));
        assert.equal(readLessonPromotions(env.store).promotions[cid].state, 'link_written');
      }

      mutateGate(env);
      if (expectThrow) {
        assert.throws(() => repairLinkAndVerify(env.store, cid, T0 + 130), e => e.code === expectedCode, `${stage}:${label}`);
      } else {
        const res = repairLinkAndVerify(env.store, cid, T0 + 130);
        assert.deepEqual([res.ok, res.code], [false, expectedCode], `${stage}:${label}`);
      }
      const expectedState = stage === 'writeLinkStep' ? 'card_written' : 'link_written';
      assert.equal(readLessonPromotions(env.store).promotions[cid].state, expectedState, `${stage}:${label}`);
      if (stage === 'writeLinkStep') assert.equal(readLessonLinks(env.store).links['20261229-g001'], undefined, `${stage}:${label}`);
    }
  }
});
