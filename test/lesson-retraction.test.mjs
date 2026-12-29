import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readNotification } from '../src/board-events.mjs';
import { prepareCapture, readLessonInbox, readLessonLinks, readLessonPromotions } from '../src/lesson-bridge.mjs';
import { admitLessonCandidate, readLessonCandidate } from '../src/lesson-candidates.mjs';
import {
  RETRACTION_REASONS, USAGE_KINDS, acceptRecommendationReply, completeLessonIndexing,
  readIndexState, readLessonUsage, readRevocation, recommendLessons, recordLessonUsage,
  retractLesson, revocationPath,
} from '../src/lesson-index.mjs';
import { SAFETY_FAULT_KINDS, evaluateLessonGate, readSafetyState } from '../src/lesson-metrics.mjs';
import { readProjectRegistry, tombstoneProject } from '../src/project-registry.mjs';
import {
  DAY, DEFAULT_DECISION_CLAIM, DEFAULT_PIN_CLAIM, T0, addLessonProject,
  createVerifiedDecision, createVerifiedPin, makeDecisionEvent, makePinEvent, setupLessonProject,
} from './helpers/lesson-fixtures.mjs';
import {
  admitAndPromotePin, createFakeMemento, enableLessonFlags, openFaultingStore, ownerActor,
} from './helpers/lesson-bridge-fixtures.mjs';

test('all 10 pre-recommendation recheck predicates gate exposure live before returning cards', async t => {
  const env = setupLessonProject(t);
  const otherProject = addLessonProject(env.store, env.dir, { name: 'Other', sessionId: 'lead-b' });
  enableLessonFlags(env.store);
  const memento = createFakeMemento();

  const expiresAt = T0 + 5 * DAY;
  const item = await admitAndPromotePin(env, memento, { cardId: '20261229-v001', cardRev: 1, expiresAt });
  completeLessonIndexing(env.store, T0 + 200);
  const query = { projectId: env.projectId, symptomKey: DEFAULT_PIN_CLAIM.symptomKey, build: '1.5.0' };
  const okAt = now => recommendLessons(env.store, query, { host: memento.host, access: env.access, now });

  // Baseline valid right before expiry (now = expiresAt - 1).
  assert.deepEqual((await okAt(expiresAt - 1)).cards.map(c => c.cardId), ['20261229-v001']);
  // (1) Wrong projectId / unauthorized access.
  assert.equal((await recommendLessons(env.store, { ...query, projectId: otherProject.projectId }, { host: memento.host, now: T0 + 300 })).status, 'EMPTY');
  assert.equal((await recommendLessons(env.store, query, { host: memento.host, access: { canRead: () => false }, now: T0 + 300 })).status, 'EMPTY');
  // (2) Wrong symptomKey.
  assert.equal((await recommendLessons(env.store, { ...query, symptomKey: 'other.symptom' }, { host: memento.host, now: T0 + 300 })).status, 'EMPTY');
  // (3) Build out of range + wildcard smuggling rejected.
  for (const badBuild of ['0.9.9', '2.0.0', '*', '1.x', '>=1.0.0', 'build-100']) {
    assert.equal((await recommendLessons(env.store, { ...query, build: badBuild }, { host: memento.host, now: T0 + 300 })).status, 'EMPTY', badBuild);
  }
  // (4) Stale cardRev (Memento card moved to rev 2 while link verified rev 1).
  memento.updateCard('20261229-v001', { rev: 2 });
  assert.equal((await okAt(T0 + 300)).status, 'EMPTY');
  memento.updateCard('20261229-v001', { rev: 1 });
  // (6) Expiry boundary: now === expiresAt MUST fail (strict now < expiresAt).
  assert.equal((await okAt(expiresAt)).status, 'EMPTY');
  // (10) Recheck status or flag on Memento card.
  memento.updateCard('20261229-v001', { status: 'recheck' });
  assert.equal((await okAt(T0 + 300)).status, 'EMPTY');
  memento.updateCard('20261229-v001', { status: 'done', recheck: true });
  assert.equal((await okAt(T0 + 300)).status, 'EMPTY');
  memento.updateCard('20261229-v001', { recheck: false });
  assert.equal((await okAt(T0 + 300)).status, 'OK');
  // (8) Conflicting candidate admitted on overlapping scope blocks recommendation.
  const conflictPin = createVerifiedPin(env, {
    claim: { ...DEFAULT_PIN_CLAIM, conclusion: 'Remove flex-shrink on badges instead.' },
  });
  const conflictRes = admitLessonCandidate(env.store, makePinEvent(env, conflictPin), { access: env.access, now: T0 + 310 });
  assert.equal(conflictRes.conflict, true);
  assert.equal((await okAt(T0 + 320)).status, 'EMPTY');

  // (5) Out-of-band evidence drift (reopened pin & reversed decision) + (9) supersession + tombstoned project.
  const env2 = setupLessonProject(t);
  enableLessonFlags(env2.store);
  const m2 = createFakeMemento();
  const base = await admitAndPromotePin(env2, m2, { cardId: '20261229-v002', cardRev: 1 });
  const dec = createVerifiedDecision(env2);
  const decAdmit = admitLessonCandidate(env2.store, makeDecisionEvent(env2, dec), { access: env2.access, now: T0 + 120 });
  const decPrep = await prepareCapture(env2.store, { candidateId: decAdmit.candidate.candidateId, actor: ownerActor(env2) }, { host: m2.host, now: T0 + 121 });
  m2.addCard({ id: '20261229-d001', rev: 1, sourceRef: decPrep.packet.payload.sourceRef });
  const { confirmCapture } = await import('../src/lesson-bridge.mjs');
  await confirmCapture(env2.store, { handoffId: decPrep.handoffId, actor: ownerActor(env2) }, { host: m2.host, now: T0 + 122 });
  completeLessonIndexing(env2.store, T0 + 200);

  // Out-of-band pin reopen fails live evidence check immediately.
  base.verified.act('reopen', 5, T0 + 210);
  assert.equal((await recommendLessons(env2.store, {
    projectId: env2.projectId, symptomKey: DEFAULT_PIN_CLAIM.symptomKey, build: '1.2.0',
  }, { host: m2.host, now: T0 + 220 })).status, 'EMPTY');

  // Supersession excludes superseded decision card; out-of-band answer reversal excludes replacement.
  const supDec = createVerifiedDecision(env2, { claim: { ...DEFAULT_DECISION_CLAIM, conclusion: 'Render compact row with status dot.' } });
  const sup = admitLessonCandidate(env2.store, makeDecisionEvent(env2, supDec, {
    supersedesId: decAdmit.candidate.candidateId,
  }), { access: env2.access, now: T0 + 230 });
  assert.equal(sup.accepted, true);
  assert.equal((await recommendLessons(env2.store, {
    projectId: env2.projectId, symptomKey: DEFAULT_DECISION_CLAIM.symptomKey, build: '1.2.0',
  }, { host: m2.host, now: T0 + 240 })).status, 'EMPTY');

  // Reversed usage excludes a live card even before retraction; tombstoned project returns EMPTY.
  const fresh = await admitAndPromotePin(env2, m2, {
    cardId: '20261229-v003', cardRev: 1,
    claim: { ...DEFAULT_PIN_CLAIM, symptomKey: 'fresh.only' },
  });
  assert.equal((await recommendLessons(env2.store, {
    projectId: env2.projectId, symptomKey: 'fresh.only', build: '1.2.0',
  }, { host: m2.host, now: T0 + 260 })).cards.length, 1);
  recordLessonUsage(env2.store, {
    candidateId: fresh.candidate.candidateId, cardId: '20261229-v003', projectId: env2.projectId, kind: USAGE_KINDS.REVERSED,
  }, T0 + 270);
  assert.equal((await recommendLessons(env2.store, {
    projectId: env2.projectId, symptomKey: 'fresh.only', build: '1.2.0',
  }, { host: m2.host, now: T0 + 280 })).status, 'EMPTY');

  tombstoneProject(env2.store, {
    requestId: '11111111-1111-4111-8111-111111111111',
    expectedRevision: readProjectRegistry(env2.store).revision,
    projectId: env2.projectId,
  });
  assert.equal((await recommendLessons(env2.store, {
    projectId: env2.projectId, symptomKey: 'fresh.only', build: '1.2.0',
  }, { host: m2.host, now: T0 + 290 })).status, 'EMPTY');
  assert.equal(memento.getHandleCalls(), 0);
  assert.equal(m2.getHandleCalls(), 0);
});

test('retraction evicts immediately, bumps gen, flags Memento card without unattended setStatus, and emits board-event', async t => {
  const env = setupLessonProject(t);
  enableLessonFlags(env.store, { notifications: true });
  const memento = createFakeMemento();

  const item = await admitAndPromotePin(env, memento, { cardId: '20261229-r001', cardRev: 1 });
  const ready = completeLessonIndexing(env.store, T0 + 200);
  const before = await recommendLessons(env.store, {
    projectId: env.projectId, symptomKey: DEFAULT_PIN_CLAIM.symptomKey, build: '1.3.0',
  }, { host: memento.host, now: T0 + 210 });
  assert.deepEqual([before.status, before.cards.length, before.gen], ['OK', 1, ready.gen]);

  item.verified.act('reopen', 5, T0 + 220);
  const ret = retractLesson(env.store, {
    subjectId: item.candidate.candidateId,
    reason: RETRACTION_REASONS.REOPEN,
    eventId: 'evt-retract-reopen-1',
  }, { now: T0 + 230 });

  assert.deepEqual([
    ret.ok, ret.faulted, ret.safetyTripped, ret.revocationWritten, ret.genBumped,
    ret.linksInvalidated, ret.sourceReconciled, ret.eventEmitted, ret.autoSetStatusCalled,
  ], [true, false, false, true, true, true, true, true, false]);
  // (1) Revocation persisted and evicted immediately.
  assert.equal(ret.revocationPath, revocationPath(item.candidate.candidateId));
  const revRecord = readRevocation(env.store, item.candidate.candidateId);
  assert.equal(revRecord.reason, RETRACTION_REASONS.REOPEN);
  assert.equal(readLessonCandidate(env.store, item.candidate.candidateId).state, 'retracted');
  // (2) Index gen bumped monotonically.
  assert.equal(readIndexState(env.store).gen, ready.gen + 1);
  assert.equal(ret.gen, ready.gen + 1);
  // (3) Local backlink invalidated & Memento card flagged for owner action; NEVER calls cards.setStatus.
  const link = readLessonLinks(env.store).links['20261229-r001'];
  assert.deepEqual([link.status, link.ownerActionRequired, link.invalidationReason], ['invalidated', true, 'reopen']);
  assert.equal(readLessonPromotions(env.store).promotions[item.candidate.candidateId].state, 'retracted');
  assert.equal(ret.flaggedCards.length, 1);
  assert.deepEqual([ret.flaggedCards[0].cardId, ret.flaggedCards[0].autoSetStatus], ['20261229-r001', false]);
  assert.equal((await readLessonInbox(env.store, { host: memento.host })).flaggedCards.length, 1);
  assert.equal(memento.getHandleCalls(), 0);
  // (4) Retraction board-event recorded cleanly via src/board-events.mjs.
  const notice = readNotification(env.store, { eventId: 'evt-retract-reopen-1', rev: env.report.rev });
  assert.deepEqual([notice.kind, notice.projectId, notice.path], ['retraction', env.projectId, link.path]);
  assert.equal(readSafetyState(env.store).halted, false);

  // Zero re-exposure after retraction.
  const after = await recommendLessons(env.store, {
    projectId: env.projectId, symptomKey: DEFAULT_PIN_CLAIM.symptomKey, build: '1.3.0',
  }, { host: memento.host, now: T0 + 240 });
  assert.deepEqual([after.status, after.cards.length], ['EMPTY', 0]);

  // Sibling pin on the SAME report remains promotable/recommended; retracting reportId cascades down to siblings.
  const rev2 = await admitAndPromotePin(env, memento, {
    cardId: '20261229-r002', cardRev: 1,
    claim: { ...DEFAULT_PIN_CLAIM, symptomKey: 'reversal.case' },
  });
  const siblingLive = await recommendLessons(env.store, {
    projectId: env.projectId, symptomKey: 'reversal.case', build: '1.3.0',
  }, { host: memento.host, now: T0 + 245 });
  assert.deepEqual(siblingLive.cards.map(c => c.cardId), ['20261229-r002']);
  const r2 = retractLesson(env.store, {
    subjectId: '20261229-r002', reason: RETRACTION_REASONS.REVERSAL, eventId: 'evt-retract-rev-2',
  }, { now: T0 + 250 });
  assert.equal(r2.ok, true);
  assert.equal(readLessonUsage(env.store, { cardId: '20261229-r002' }).totals.reversed, 1);

  const onReport = await admitAndPromotePin(env, memento, {
    cardId: '20261229-r003', cardRev: 1,
    claim: { ...DEFAULT_PIN_CLAIM, symptomKey: 'expiry.case' },
  });
  const rReport = retractLesson(env.store, {
    subjectId: env.report.reportId, reason: RETRACTION_REASONS.EXPIRY, eventId: 'evt-retract-exp-3',
  }, { now: T0 + 260 });
  assert.deepEqual([rReport.ok, rReport.flaggedCards.map(f => f.cardId)], [
    true, ['20261229-r001', '20261229-r002', '20261229-r003'],
  ]);
  assert.equal(readLessonLinks(env.store).links['20261229-r003'].invalidationReason, RETRACTION_REASONS.EXPIRY);
  assert.equal(readLessonLinks(env.store).links['20261229-r001'].invalidationReason, RETRACTION_REASONS.REOPEN);
  assert.equal(readLessonCandidate(env.store, onReport.candidate.candidateId).state, 'retracted');
  assert.equal(memento.getHandleCalls(), 0);
});

test('concurrent retraction bumps gen and drops stale in-flight recommendation reply with zero re-exposure', async t => {
  const env = setupLessonProject(t);
  enableLessonFlags(env.store);
  const memento = createFakeMemento();
  const item = await admitAndPromotePin(env, memento, { cardId: '20261229-s001', cardRev: 1 });
  const ready = completeLessonIndexing(env.store, T0 + 200);
  const staleReplySnapshot = await recommendLessons(env.store, {
    projectId: env.projectId, symptomKey: DEFAULT_PIN_CLAIM.symptomKey, build: '1.3.0',
  }, { host: memento.host, now: T0 + 205 });
  assert.equal(acceptRecommendationReply(env.store, staleReplySnapshot).accepted, true);

  // Hold api.state() mid-flight with Promise.withResolvers() (zero fixed sleeps).
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  memento.setStateHandler(() => {
    entered.resolve();
    return release.promise;
  });

  const inFlight = recommendLessons(env.store, {
    projectId: env.projectId, symptomKey: DEFAULT_PIN_CLAIM.symptomKey, build: '1.3.0',
  }, { host: memento.host, now: T0 + 210 });
  await entered.promise;

  // Retraction lands while recommendLessons is in flight.
  const ret = retractLesson(env.store, {
    subjectId: item.candidate.candidateId, reason: RETRACTION_REASONS.REVOCATION, eventId: 'evt-race-1',
  }, { now: T0 + 215 });
  assert.deepEqual([ret.ok, ret.gen], [true, ready.gen + 1]);

  // Release stale Memento snapshot STILL containing the retracted card.
  release.resolve({ schema: 'memento.board-state.v1', ok: true, cards: memento.cards.map(c => ({ ...c })) });
  const reply = await inFlight;
  assert.deepEqual([reply.status, reply.staleDropped, reply.cards.length, reply.requestGen, reply.currentGen], [
    'STALE_DROPPED', true, 0, ready.gen, ready.gen + 1,
  ]);
  // Pre-retraction cached reply is also dropped by acceptRecommendationReply.
  const guarded = acceptRecommendationReply(env.store, staleReplySnapshot);
  assert.deepEqual([guarded.accepted, guarded.staleDropped, guarded.cards.length], [false, true, 0]);
  assert.equal(memento.getHandleCalls(), 0);
});

test('failed retraction at link, source, or event step trips board-v1/safety.json and blocks all re-exposure', async t => {
  for (const [label, setupFault] of [
    ['emit-event-io-fault', env => ({ store: openFaultingStore(env.dir, 'events/pending.json'), step: 'emit_event' })],
    ['invalidate-links-io-fault', env => ({ store: openFaultingStore(env.dir, 'lesson-links.json'), step: 'invalidate_links' })],
    ['reconcile-source-fault', env => ({
      store: env.store, step: 'reconcile_source',
      reconcileSource: () => ({ ok: false, code: 'SOURCE_DRIFT' }),
    })],
  ]) {
    const env = setupLessonProject(t);
    enableLessonFlags(env.store, { notifications: true });
    const memento = createFakeMemento();
    const target = await admitAndPromotePin(env, memento, { cardId: '20261229-f001', cardRev: 1 });
    await admitAndPromotePin(env, memento, {
      cardId: '20261229-f002', cardRev: 1,
      claim: { ...DEFAULT_PIN_CLAIM, symptomKey: 'sibling.symptom' },
    });
    completeLessonIndexing(env.store, T0 + 200);

    const cfg = setupFault(env);
    const failed = retractLesson(cfg.store, {
      subjectId: target.candidate.candidateId,
      reason: RETRACTION_REASONS.DELETION,
      eventId: `evt-fault-${label}`,
    }, { now: T0 + 220, reconcileSource: cfg.reconcileSource });

    assert.deepEqual([failed.ok, failed.faulted, failed.safetyTripped, failed.failedStep, failed.revocationWritten, failed.genBumped], [
      false, true, true, cfg.step, true, true,
    ], label);
    const safety = readSafetyState(env.store);
    assert.deepEqual([safety.halted, safety.status, safety.faultCount, safety.faults[0].kind], [
      true, 'fault', 1, SAFETY_FAULT_KINDS.RETRACTION_FAULT,
    ], label);
    assert.deepEqual([evaluateLessonGate(env.store, T0 + 230).halted, evaluateLessonGate(env.store, T0 + 230).promotionAllowed], [
      true, false,
    ], label);

    // Zero re-exposure of target OR sibling once safety.json trips.
    for (const sym of [DEFAULT_PIN_CLAIM.symptomKey, 'sibling.symptom']) {
      const rec = await recommendLessons(env.store, {
        projectId: env.projectId, symptomKey: sym, build: '1.3.0',
      }, { host: memento.host, now: T0 + 240 });
      assert.deepEqual([rec.status, rec.halted, rec.cards.length], ['HALTED', true, 0], `${label}:${sym}`);
    }
    const nextPin = createVerifiedPin(env, { claim: { ...DEFAULT_PIN_CLAIM, symptomKey: 'after.halt' } });
    const nextAdmit = admitLessonCandidate(env.store, makePinEvent(env, nextPin), { access: env.access, now: T0 + 245 });
    const blockedPrep = await prepareCapture(env.store, {
      candidateId: nextAdmit.candidate.candidateId, actor: ownerActor(env),
    }, { host: memento.host, now: T0 + 250 });
    assert.deepEqual([blockedPrep.ok, blockedPrep.readOnly, blockedPrep.code], [false, true, 'SAFETY_HALTED'], label);
    assert.equal(memento.getHandleCalls(), 0, label);
  }
});
