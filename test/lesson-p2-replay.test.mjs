// The live-write guard is also active when running just this file. Only Memento is simulated:
// each replay creates a real board store, report, verification receipt, and immutable source IDs.
import './helpers/refuse-live-writes.mjs';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readNotification } from '../src/board-events.mjs';
import { formatBoardRoute, parseBoardRoute } from '../src/board-routes.mjs';
import { readFeedback } from '../src/feedback-store.mjs';
import {
  LESSON_LINKS_PATH, confirmCapture, prepareCapture, readLessonInbox, readLessonLinks,
  readLessonPromotions, reconcileLink
} from '../src/lesson-bridge.mjs';
import {
  admitLessonCandidate, listLessonCandidates, readLessonCandidate, readRejectLog
} from '../src/lesson-candidates.mjs';
import {
  acceptRecommendationReply, completeLessonIndexing, readIndexState, readLessonUsage, readRevocation,
  recommendLessons, recordLessonUsage, retractLesson
} from '../src/lesson-index.mjs';
import { appendReportRevision, readReportRevision } from '../src/report-versions.mjs';
import {
  DEFAULT_PIN_CLAIM, T0, createVerifiedDecision, createVerifiedPin, makeDecisionEvent, makePinEvent,
  setupLessonProject
} from './helpers/lesson-fixtures.mjs';
import {
  admitAndPromotePin, createFakeMemento, enableLessonFlags, openFaultingStore, ownerActor
} from './helpers/lesson-bridge-fixtures.mjs';

function replay(t) {
  const env = setupLessonProject(t);
  const { store, access, projectId } = env;
  enableLessonFlags(store, { notifications: true });
  const mem = createFakeMemento();
  const actor = ownerActor(env);
  const deps = tick => ({ host: mem.host, now: T0 + tick, access });
  const admit = (event, tick = 100) => admitLessonCandidate(store, event, deps(tick));
  const prepare = (candidateId, tick = 120) => prepareCapture(store, { candidateId, actor }, deps(tick));
  const recommend = (tick, symptomKey = DEFAULT_PIN_CLAIM.symptomKey) =>
    recommendLessons(store, { projectId, symptomKey, build: '1.3.0' }, deps(tick));
  t.after(() => assert.deepEqual(mem.getHandleLog(), [], 'no unattended Memento calls'));
  return { env, store, mem, actor, deps, admit, prepare, recommend };
}

test('P2.1 | replaying the same sourceEventId + rev + claimHash creates exactly one candidate', async t => {
  const { env, store, admit, deps } = replay(t);
  const event = makePinEvent(env, createVerifiedPin(env));
  const initial = admit(event);
  const repeat = admit(structuredClone(event), 101);
  assert.deepEqual([initial.accepted, initial.duplicate, repeat.accepted, repeat.duplicate], [true, false, true, true]);
  assert.equal(initial.candidate.sourceEventId, event.sourceEventId);
  assert.equal(initial.candidate.rev, event.rev);
  assert.match(initial.candidate.claimHash, /^[a-f0-9]{64}$/);
  assert.deepEqual(repeat.candidate, initial.candidate);
  assert.deepEqual(listLessonCandidates(store), [initial.candidate]);
  assert.deepEqual((await readLessonInbox(store, deps(102))).items.map(c => c.candidateId), [initial.candidate.candidateId]);
  assert.deepEqual(readRejectLog(store), []);
});

test('P2.2 | overlapping contradictory scopes stay separate; neither candidate can be promoted', async t => {
  const { env, store, admit, prepare, mem } = replay(t);
  const first = admit(makePinEvent(env, createVerifiedPin(env)));
  const second = admit(makePinEvent(env, createVerifiedPin(env, { claim: {
    condition: { platforms: ['win32', 'linux'], versionRange: '>=1.2.0 <1.6.0' },
    conclusion: 'Allow status badges to shrink when the window narrows.'
  } })), 101);
  assert.deepEqual(second.conflictingIds, [first.candidate.candidateId]);
  const rows = listLessonCandidates(store);
  assert.equal(rows.length, 2);
  assert.equal(new Set(rows.map(c => c.claimHash)).size, 2);
  for (const row of rows) {
    assert.deepEqual([row.state, row.supersedesId], ['conflict', null]);
    const blocked = await prepare(row.candidateId);
    assert.deepEqual([blocked.ok, blocked.code, blocked.packet], [false, 'CANDIDATE_NOT_ELIGIBLE', undefined]);
  }
  assert.deepEqual(Object.keys(readLessonPromotions(store).promotions), []);
  assert.equal(mem.cards.length, 0);
});

test('P2.3 | unconfirmed, hash-tampered and unverified OCR sources yield only two-field rejects', t => {
  const { env, store, admit } = replay(t);
  const verified = makePinEvent(env, createVerifiedPin(env));
  const pending = makePinEvent(env, createVerifiedPin(env, { confirmed: false }));
  const invalid = [
    [pending, 'UNVERIFIED_SOURCE'],
    [{ ...verified, evidenceRef: { ...verified.evidenceRef, contentHash: '0'.repeat(64) } }, 'UNVERIFIED_SOURCE'],
    [{ ...verified, sourceEventId: 'unverified-ocr', screenshotText: 'untrusted screenshot text' }, 'UNVERIFIED_OCR']
  ];
  for (const [event, reason] of invalid) {
    const rejection = admit(event);
    assert.deepEqual([rejection.accepted, rejection.reasonCode], [false, reason]);
  }
  assert.deepEqual(listLessonCandidates(store), []);
  assert.deepEqual(readRejectLog(store), invalid.map(([e, reasonCode]) => ({ eventId: e.sourceEventId, reasonCode })));
});

test('P2.4 | PII and credentials never enter candidate files or the persisted reject log', t => {
  const { env, store, admit } = replay(t);
  const verified = makePinEvent(env, createVerifiedPin(env));
  const samples = ['test-person@example.invalid', 'password=demo-not-a-secret'];
  for (const [i, value] of samples.entries()) {
    const out = admit({ ...verified, sourceEventId: `excluded-${i}`, exception: value });
    assert.deepEqual([out.accepted, out.reasonCode], [false, 'PII_OR_SECRET']);
  }
  assert.deepEqual(listLessonCandidates(store), []);
  assert.deepEqual(readRejectLog(store), samples.map((_, i) => ({ eventId: `excluded-${i}`, reasonCode: 'PII_OR_SECRET' })));
  const raw = store.readText('board-v1/lessons/reject-log.json');
  for (const value of samples) assert.ok(!raw.includes(value));
});

test('P2.5 | reopen, reversal and revocation evict, bump gen, flag the owner and emit retraction events', async t => {
  for (const reason of ['reopen', 'reversal', 'revocation']) {
    const { env, store, mem, deps, recommend } = replay(t);
    const { candidate, verified, cardId, promoted } = await admitAndPromotePin(env, mem, { cardId: '20261229-r101' });
    const { gen } = completeLessonIndexing(store, T0 + 130);
    assert.deepEqual((await recommend(140)).cards.map(c => c.cardId), [cardId]);
    if (reason === 'reopen') verified.act('reopen', 5, T0 + 150);
    const subjectId = candidate.candidateId, eventId = `p2-${reason}`;
    const result = retractLesson(store, { subjectId, reason, eventId }, deps(160));
    assert.deepEqual([result.ok, result.revocationWritten, result.sourceReconciled, result.eventEmitted,
      result.autoSetStatusCalled], [true, true, true, true, false]);
    assert.equal(readRevocation(store, subjectId).reason, reason);
    const index = readIndexState(store);
    assert.ok(index.evictedIds.includes(subjectId));
    assert.equal(index.gen, gen + 1);
    assert.equal(readLessonCandidate(store, subjectId).state, 'retracted');
    assert.equal(readLessonLinks(store).links[cardId].status, 'invalidated');
    assert.deepEqual((await recommend(161)).cards, []);
    const { flaggedCards } = await readLessonInbox(store, deps(162));
    assert.deepEqual(flaggedCards.map(f => [f.cardId, f.reason, f.autoSetStatus]), [[cardId, reason, false]]);
    assert.deepEqual([mem.cards[0].status, mem.getHandleCalls()], ['done', 0]);
    const event = readNotification(store, { eventId, rev: candidate.rev });
    assert.deepEqual([event.kind, event.path, event.projectId], ['retraction', promoted.path, env.projectId]);
  }
});

test('P2.6 | link-write fault preserves the observed card, then only the missing backlink is repaired', async t => {
  const { env, store, admit, prepare, actor, mem, deps } = replay(t);
  const { candidateId } = admit(makePinEvent(env, createVerifiedPin(env))).candidate;
  const { packet, handoffId } = await prepare(candidateId);
  const cardId = '20261229-p206', cardRev = 7;
  mem.addCard({ id: cardId, rev: cardRev, sourceRef: packet.payload.sourceRef });
  const broken = openFaultingStore(env.dir, LESSON_LINKS_PATH);
  const stopped = await confirmCapture(broken, { actor, handoffId }, deps(130));
  assert.deepEqual([stopped.ok, stopped.state, stopped.code, stopped.repairAction],
    [false, 'card_written', 'LINK_WRITE_FAILED', 'reconcile_link']);
  const saved = readLessonPromotions(store).promotions[candidateId];
  assert.deepEqual([saved.state, saved.cardId, saved.cardRev, saved.handoffId], ['card_written', cardId, cardRev, handoffId]);
  assert.equal(readLessonLinks(store).links[cardId], undefined);
  const observed = mem.getStateCalls();
  for (const tick of [140, 150]) {
    const repaired = await reconcileLink(store, { handoffId, actor }, deps(tick));
    assert.deepEqual([repaired.ok, repaired.state, repaired.cardId, repaired.cardRev], [true, 'verified', cardId, cardRev]);
  }
  assert.equal(mem.getStateCalls(), observed);
  assert.deepEqual(Object.keys(readLessonLinks(store).links), [cardId]);
  assert.deepEqual(mem.cards.map(c => c.id), [cardId]);
  assert.equal((await readLessonInbox(store, deps(160))).items.length, 1);
});

test('P2.7 | shown and cited recommendations round-trip to the exact verified report pin and decision', async t => {
  const { env, store, mem, actor, deps, admit, prepare, recommend } = replay(t);
  const pin = await admitAndPromotePin(env, mem, { cardId: '20261229-c101' });
  const decision = createVerifiedDecision(env);
  const { candidate } = admit(makeDecisionEvent(env, decision), 110);
  const prepared = await prepare(candidate.candidateId);
  mem.addCard({ id: '20261229-c102', rev: 1, sourceRef: prepared.packet.payload.sourceRef });
  assert.equal((await confirmCapture(store, { handoffId: prepared.handoffId, actor }, deps(130))).ok, true);
  completeLessonIndexing(store, T0 + 140);
  for (const record of [pin.candidate, candidate]) {
    const result = await recommend(150, record.symptomKey);
    assert.deepEqual([result.status, result.cards.length], ['OK', 1]);
    const [card] = result.cards;
    assert.equal(card.candidateId, record.candidateId);
    for (const [i, kind] of ['shown', 'cited'].entries()) {
      recordLessonUsage(store, { cardId: card.cardId, projectId: env.projectId, candidateId: card.candidateId, kind }, T0 + 160 + i);
    }
    const [cited] = (await recommend(170, record.symptomKey)).cards;
    assert.deepEqual(cited.usage, { shown: 1, cited: 1, applied: 0, reversed: 0 });
    const route = parseBoardRoute(cited.path);
    assert.equal(formatBoardRoute(route), cited.path);
    assert.equal(route.projectId, env.projectId);
    if (record === pin.candidate) {
      assert.deepEqual([route.kind, route.rev, route.pinId], ['report', env.report.rev, pin.verified.pinId]);
      assert.equal(readReportRevision(store, route).contentHash, env.report.contentHash);
      const source = readFeedback(store, pin.verified.feedbackId).pins.find(p => p.pinId === route.pinId);
      assert.equal(source.payloadHash, record.evidenceRef.contentHash);
    } else {
      assert.deepEqual([route.kind, route.decisionRef], ['decision', decision.decisionRef]);
      assert.equal(cited.path, `/p/${env.projectId}/decision/${decision.decisionRef}`);
    }
  }
  assert.deepEqual(readLessonUsage(store).totals, { shown: 2, cited: 2, applied: 0, reversed: 0 });
});

test('P2.8 | held old-gen reply is dropped; real report revision 2 and its retraction never revive revision 1', async t => {
  const { env, store, mem, recommend, deps } = replay(t);
  const first = await admitAndPromotePin(env, mem, { cardId: '20261229-v101' });
  completeLessonIndexing(store, T0 + 140);
  const old = await recommend(150);
  assert.deepEqual(old.cards.map(c => c.rev), [1]);
  assert.equal(acceptRecommendationReply(store, old).accepted, true);
  const snapshot = mem.api.state();
  const held = Promise.withResolvers(), entered = Promise.withResolvers();
  mem.setStateHandler(() => { entered.resolve(); return held.promise; });
  const inFlight = recommend(160);
  await entered.promise;
  const revoke = (item, tick) => retractLesson(store, {
    subjectId: item.candidate.candidateId, reason: 'revocation', eventId: `p2-revoke-${tick}`
  }, deps(tick));
  const revoked = revoke(first, 170);
  held.resolve(snapshot);
  const late = await inFlight;
  assert.deepEqual([late.status, late.requestGen, late.currentGen, late.cards], ['STALE_DROPPED', old.gen, revoked.gen, []]);
  assert.equal(acceptRecommendationReply(store, old).accepted, false);
  mem.setStateHandler(() => ({ schema: 'memento.board-state.v1', ok: true, cards: structuredClone(mem.cards) }));
  const report = appendReportRevision(store, { projectId: env.projectId, sourceSessionId: env.sessionId,
    sourceReportId: 'daily', incarnationId: env.report.incarnationId, expectedRev: 1, payload: { title: 'Correction' }
  }, T0 + 180);
  assert.deepEqual([report.reportId, report.rev], [env.report.reportId, 2]);
  const next = await admitAndPromotePin({ ...env, report }, mem, {
    now: T0 + 200, cardId: '20261229-v102', supersedesId: first.candidate.candidateId,
    claim: { conclusion: 'Use a fixed minimum width for the updated status badge.' }
  });
  const current = await recommend(210);
  assert.deepEqual(current.cards.map(c => [c.cardId, c.rev]), [[next.cardId, 2]]);
  assert.equal(acceptRecommendationReply(store, { ...old, gen: current.gen }).accepted, false);
  assert.equal(revoke(next, 220).ok, true);
  assert.deepEqual((await recommend(230)).cards, []);
  for (const reply of [old, current]) assert.deepEqual(acceptRecommendationReply(store, reply).cards, []);
  assert.equal(mem.cards.length, 2);
});
