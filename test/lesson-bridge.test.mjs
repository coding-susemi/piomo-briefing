import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readBoardFlags } from '../src/board-ledger.mjs';
import { formatBoardRoute, parseBoardRoute } from '../src/board-routes.mjs';
import {
  HANDOFF_ID_RE, HANDOFF_PACKET_SCHEMA, LESSON_LINKS_PATH, PROMOTION_ACTIONS,
  confirmCapture, prepareCapture, readLessonInbox, readLessonLinks, readLessonPromotions,
  reconcileCard, reconcileLink, runPromotionAction,
} from '../src/lesson-bridge.mjs';
import { admitLessonCandidate, readLessonCandidate } from '../src/lesson-candidates.mjs';
import {
  USAGE_KINDS, completeLessonIndexing, readLessonUsage, recommendLessons, recordLessonUsage,
} from '../src/lesson-index.mjs';
import {
  DEFAULT_PIN_CLAIM, T0, createVerifiedDecision, createVerifiedPin,
  makeDecisionEvent, makePinEvent, setupLessonProject,
} from './helpers/lesson-fixtures.mjs';
import {
  MEMENTO_KEY, createFakeMemento, enableLessonFlags, openFaultingStore, ownerActor,
} from './helpers/lesson-bridge-fixtures.mjs';

test('flags.lessonPromotion defaults to false and keeps inbox strictly read-only', async t => {
  const env = setupLessonProject(t);
  const memento = createFakeMemento();
  assert.equal(readBoardFlags(env.store).lessonPromotion, false);

  const verified = createVerifiedPin(env);
  const admitted = admitLessonCandidate(env.store, makePinEvent(env, verified), { access: env.access, now: T0 + 100 });
  assert.equal(admitted.accepted, true);

  const inbox = await readLessonInbox(env.store, { host: memento.host });
  assert.deepEqual([inbox.readOnly, inbox.mode, inbox.promotionEnabled, inbox.code], [
    true, 'read_only', false, 'PROMOTION_DISABLED',
  ]);
  assert.equal(inbox.items.length, 1);
  assert.equal(inbox.items[0].state, 'candidate');

  const blocked = await prepareCapture(env.store, {
    candidateId: admitted.candidate.candidateId, actor: ownerActor(env),
  }, { host: memento.host, now: T0 + 110 });
  assert.deepEqual(blocked, { ok: false, readOnly: true, code: 'PROMOTION_DISABLED' });
  assert.equal(readLessonCandidate(env.store, admitted.candidate.candidateId).state, 'candidate');
  assert.deepEqual(readLessonPromotions(env.store).promotions, {});
  assert.deepEqual(readLessonLinks(env.store).links, {});
  assert.equal(memento.getHandleCalls(), 0);

  enableLessonFlags(env.store);
  const nonOwner = await prepareCapture(env.store, {
    candidateId: admitted.candidate.candidateId, actor: { sessionId: 'other-session', authorized: true },
  }, { host: memento.host, now: T0 + 120 });
  assert.deepEqual(nonOwner, { ok: false, readOnly: true, code: 'OWNER_REQUIRED' });
  assert.equal(memento.getHandleCalls(), 0);
});

test('MEMENTO_UNAVAILABLE and disconnected state degrade cleanly to read-only without crashing', async t => {
  const env = setupLessonProject(t);
  enableLessonFlags(env.store);
  completeLessonIndexing(env.store, T0 + 90);
  const verified = createVerifiedPin(env);
  const admitted = admitLessonCandidate(env.store, makePinEvent(env, verified), { access: env.access, now: T0 + 100 });
  const candidateId = admitted.candidate.candidateId;

  const unavailableHosts = [
    ['missing-slot', {}, 'MEMENTO_UNAVAILABLE'],
    ['null-host', null, 'MEMENTO_UNAVAILABLE'],
    ['wrong-version', { [MEMENTO_KEY]: { version: 2, features: ['cards.read', 'cards.setStatus'], state: () => ({}), handle: () => ({}) } }, 'API_VERSION_UNSUPPORTED'],
    ['throwing-state', {
      [MEMENTO_KEY]: {
        version: 1, features: ['cards.read', 'cards.setStatus'],
        state() { throw new Error('ipc channel closed'); },
        handle() { throw new Error('must never be called'); },
      },
    }, 'MEMENTO_UNAVAILABLE'],
  ];

  for (const [, host, expectedCode] of unavailableHosts) {
    const inbox = await readLessonInbox(env.store, { host });
    assert.deepEqual([inbox.readOnly, inbox.mementoAvailable, inbox.code], [true, false, expectedCode]);
    const prep = await prepareCapture(env.store, { candidateId, actor: ownerActor(env) }, { host, now: T0 + 120 });
    assert.deepEqual([prep.ok, prep.readOnly, prep.mementoAvailable, prep.code], [false, true, false, expectedCode]);
    const rec = await recommendLessons(env.store, {
      projectId: env.projectId, symptomKey: DEFAULT_PIN_CLAIM.symptomKey, build: '1.2.0',
    }, { host, now: T0 + 130 });
    assert.deepEqual([rec.status, rec.readOnly, rec.mementoAvailable, rec.cards.length], ['EMPTY', true, false, 0]);
  }
});

test('happy path: 4 valid -> top 3 (INDEXING vs EMPTY), Usage(shown/cited), prepare_capture + handoffId links cardId', async t => {
  const env = setupLessonProject(t);
  enableLessonFlags(env.store);
  const memento = createFakeMemento();

  // Before indexing completes, recommendLessons MUST return INDEXING, never EMPTY.
  const whileIndexing = await recommendLessons(env.store, {
    projectId: env.projectId, symptomKey: 'home.badge_clip', build: '1.4.0',
  }, { host: memento.host, now: T0 + 50 });
  assert.deepEqual([whileIndexing.status, whileIndexing.cards.length], ['INDEXING', 0]);

  const promoted = [];
  for (let i = 1; i <= 4; i++) {
    const claim = {
      ...DEFAULT_PIN_CLAIM,
      symptomKey: 'home.badge_clip',
      condition: { ...DEFAULT_PIN_CLAIM.condition, component: `badge-${i}`, versionRange: '>=1.0.0 <2.0.0' },
      conclusion: `Keep flex-shrink: 0 on badge-${i}.`,
    };
    const verified = createVerifiedPin(env, { claim });
    const admitted = admitLessonCandidate(env.store, makePinEvent(env, verified), { access: env.access, now: T0 + 100 + i });
    assert.equal(admitted.accepted, true);
    const prep = await runPromotionAction(env.store, {
      action: PROMOTION_ACTIONS.PREPARE_CAPTURE, candidateId: admitted.candidate.candidateId, actor: ownerActor(env),
    }, { host: memento.host, now: T0 + 200 + i });
    assert.equal(prep.ok, true);
    assert.equal(prep.state, 'prepared');
    assert.match(prep.handoffId, HANDOFF_ID_RE);
    assert.deepEqual([prep.packet.schema, prep.packet.tool, prep.packet.autoExecute, prep.packet.ownerOnly], [
      HANDOFF_PACKET_SCHEMA, 'memento_capture', false, true,
    ]);
    assert.equal(prep.packet.handoffId, prep.handoffId);
    // Owner externally invokes memento_capture; 4th card exercises explicit owner confirm_capture seam.
    const cardId = `20261229-c00${i}`;
    memento.addCard({
      id: cardId, rev: i, title: prep.packet.payload.title, status: 'done',
      sourceRef: i === 4 ? 'manual:owner-paste' : prep.packet.payload.sourceRef,
      notes: i === 4 ? 'confirmed manually by owner' : prep.packet.payload.notes,
    });
    const confirmed = await confirmCapture(env.store, i === 4
      ? { handoffId: prep.handoffId, cardId, cardRev: i, actor: ownerActor(env) }
      : { handoffId: prep.handoffId, actor: ownerActor(env) }, { host: memento.host, now: T0 + 300 + i });
    assert.deepEqual([confirmed.ok, confirmed.state, confirmed.cardId, confirmed.cardRev], [true, 'verified', cardId, i]);
    const expectedPath = formatBoardRoute({
      kind: 'report', projectId: env.projectId, reportId: env.report.reportId, rev: env.report.rev, pinId: verified.pinId,
    });
    assert.equal(confirmed.path, expectedPath);
    assert.deepEqual(parseBoardRoute(confirmed.path), {
      kind: 'report', projectId: env.projectId, reportId: env.report.reportId, rev: env.report.rev, pinId: verified.pinId,
    });
    promoted.push({ verified, candidate: admitted.candidate, prep, confirmed, cardId, expectedPath });
  }

  // Verify board-v1/lesson-links.json persisted all 4 canonical links and inbox does NOT double-count card + pointer.
  const links = readLessonLinks(env.store).links;
  assert.equal(Object.keys(links).length, 4);
  for (const item of promoted) {
    assert.equal(links[item.cardId].path, item.expectedPath);
    assert.equal(links[item.cardId].status, 'active');
  }
  const inbox = await readLessonInbox(env.store, { host: memento.host });
  assert.equal(inbox.items.length, 4);
  assert.equal(env.store.readText(LESSON_LINKS_PATH) !== null, true);

  completeLessonIndexing(env.store, T0 + 400);
  const rec = await recommendLessons(env.store, {
    projectId: env.projectId, symptomKey: 'home.badge_clip', build: '1.4.0',
  }, { host: memento.host, now: T0 + 410 });
  assert.deepEqual([rec.status, rec.totalEligible, rec.cards.length], ['OK', 4, 3]);
  assert.deepEqual(rec.cards.map(c => c.cardId), ['20261229-c004', '20261229-c003', '20261229-c002']);

  const empty = await recommendLessons(env.store, {
    projectId: env.projectId, symptomKey: 'unmatched.symptom', build: '1.4.0',
  }, { host: memento.host, now: T0 + 420 });
  assert.deepEqual([empty.status, empty.cards.length], ['EMPTY', 0]);

  // Track Usage(shown | cited | applied).
  for (const card of rec.cards) {
    recordLessonUsage(env.store, {
      candidateId: card.candidateId, cardId: card.cardId, projectId: env.projectId, kind: USAGE_KINDS.SHOWN,
    }, T0 + 430);
  }
  recordLessonUsage(env.store, {
    candidateId: rec.cards[0].candidateId, cardId: rec.cards[0].cardId, projectId: env.projectId, kind: USAGE_KINDS.CITED,
  }, T0 + 431);
  recordLessonUsage(env.store, {
    candidateId: rec.cards[0].candidateId, cardId: rec.cards[0].cardId, projectId: env.projectId, kind: USAGE_KINDS.APPLIED,
  }, T0 + 432);
  const usage = readLessonUsage(env.store, { projectId: env.projectId });
  assert.deepEqual(usage.totals, { shown: 3, cited: 1, applied: 1, reversed: 0 });
  assert.deepEqual(usage.byCard['20261229-c004'], { shown: 1, cited: 1, applied: 1, reversed: 0 });
  assert.equal(memento.getHandleCalls(), 0);
});

test('partial-write recovery: card_written then link_written fault preserves cardId/cardRev and repairs link only (0 dup)', async t => {
  const env = setupLessonProject(t);
  enableLessonFlags(env.store);
  const memento = createFakeMemento();

  const verified = createVerifiedPin(env);
  const admitted = admitLessonCandidate(env.store, makePinEvent(env, verified), { access: env.access, now: T0 + 100 });
  const candidateId = admitted.candidate.candidateId;

  const prep = await prepareCapture(env.store, { candidateId, actor: ownerActor(env) }, { host: memento.host, now: T0 + 110 });
  assert.equal(prep.ok, true);
  // Pre-response disconnect before card is visible pauses without minting a second handoffId.
  const preDisconnect = await reconcileCard(env.store, { handoffId: prep.handoffId, actor: ownerActor(env) }, {
    host: memento.host, now: T0 + 120,
  });
  assert.deepEqual([preDisconnect.ok, preDisconnect.paused, preDisconnect.state, preDisconnect.code], [
    false, true, 'prepared', 'PRE_RESPONSE_DISCONNECT',
  ]);
  const repeatPrep = await prepareCapture(env.store, { candidateId, actor: ownerActor(env) }, { host: memento.host, now: T0 + 125 });
  assert.deepEqual([repeatPrep.ok, repeatPrep.duplicate, repeatPrep.handoffId], [true, true, prep.handoffId]);

  // Card lands in Memento, then writing board-v1/lesson-links.json faults at the filesystem boundary.
  memento.addCard({ id: '20261229-c777', rev: 3, title: prep.packet.payload.title, sourceRef: prep.packet.payload.sourceRef });
  const faultStore = openFaultingStore(env.dir, 'lesson-links.json');
  const faulted = await reconcileCard(faultStore, { handoffId: prep.handoffId, actor: ownerActor(env) }, {
    host: memento.host, now: T0 + 130,
  });
  assert.deepEqual([faulted.ok, faulted.paused, faulted.state, faulted.cardId, faulted.cardRev, faulted.code, faulted.repairAction], [
    false, true, 'card_written', '20261229-c777', 3, 'LINK_WRITE_FAILED', 'reconcile_link',
  ]);
  assert.equal(readLessonPromotions(env.store).promotions[candidateId].cardId, '20261229-c777');
  assert.equal(readLessonPromotions(env.store).promotions[candidateId].cardRev, 3);
  assert.equal(readLessonCandidate(env.store, candidateId).state, 'card_written');
  assert.deepEqual(readLessonLinks(env.store).links, {});

  // Repair link only via reconcileLink (and confirm idempotency on repeat): 0 duplicate cards, 0 double-counting.
  const repaired = await reconcileLink(env.store, { candidateId, actor: ownerActor(env) }, {
    host: memento.host, now: T0 + 140,
  });
  assert.deepEqual([repaired.ok, repaired.state, repaired.cardId, repaired.cardRev], [true, 'verified', '20261229-c777', 3]);
  const again = await reconcileCard(env.store, { candidateId, actor: ownerActor(env) }, {
    host: memento.host, now: T0 + 145,
  });
  assert.deepEqual([again.ok, again.state, again.cardId, again.cardRev], [true, 'verified', '20261229-c777', 3]);
  assert.deepEqual(Object.keys(readLessonLinks(env.store).links), ['20261229-c777']);
  assert.equal(memento.cards.length, 1);
  assert.equal((await readLessonInbox(env.store, { host: memento.host })).items.length, 1);
  assert.equal(memento.getHandleCalls(), 0);
});

test('decision promotion writes canonical /p/:projectId/decision/:decisionRef link and blocks duplicate or ambiguous cards', async t => {
  const env = setupLessonProject(t);
  enableLessonFlags(env.store);
  const memento = createFakeMemento();

  const dec = createVerifiedDecision(env);
  const dAdmit = admitLessonCandidate(env.store, makeDecisionEvent(env, dec), { access: env.access, now: T0 + 100 });
  const dPrep = await prepareCapture(env.store, { candidateId: dAdmit.candidate.candidateId, actor: ownerActor(env) }, {
    host: memento.host, now: T0 + 110,
  });
  memento.addCard({ id: '20261229-d001', rev: 2, sourceRef: dPrep.packet.payload.sourceRef });
  // Card rev mismatch pauses cleanly without advancing.
  const badRev = await confirmCapture(env.store, {
    handoffId: dPrep.handoffId, cardId: '20261229-d001', cardRev: 9, actor: ownerActor(env),
  }, { host: memento.host, now: T0 + 115 });
  assert.deepEqual([badRev.ok, badRev.paused, badRev.code, badRev.state], [false, true, 'CARD_REV_MISMATCH', 'prepared']);

  const ok = await confirmCapture(env.store, { handoffId: dPrep.handoffId, actor: ownerActor(env) }, {
    host: memento.host, now: T0 + 120,
  });
  const expectedPath = formatBoardRoute({ kind: 'decision', projectId: env.projectId, decisionRef: dec.decisionRef });
  assert.deepEqual([ok.ok, ok.state, ok.path], [true, 'verified', expectedPath]);
  assert.equal(readLessonLinks(env.store).links['20261229-d001'].path, expectedPath);

  // Second candidate cannot hijack an already-linked cardId or match ambiguous handoff cards.
  const pin2 = createVerifiedPin(env, { claim: { ...DEFAULT_PIN_CLAIM, symptomKey: 'dup.card.guard' } });
  const pAdmit = admitLessonCandidate(env.store, makePinEvent(env, pin2), { access: env.access, now: T0 + 130 });
  const pPrep = await prepareCapture(env.store, { candidateId: pAdmit.candidate.candidateId, actor: ownerActor(env) }, {
    host: memento.host, now: T0 + 135,
  });
  const hijack = await confirmCapture(env.store, {
    handoffId: pPrep.handoffId, cardId: '20261229-d001', cardRev: 2, actor: ownerActor(env),
  }, { host: memento.host, now: T0 + 140 });
  assert.deepEqual([hijack.ok, hijack.code], [false, 'HANDOFF_MISMATCH']);

  memento.addCard({ id: '20261229-amb1', rev: 1, sourceRef: pPrep.packet.payload.sourceRef });
  memento.addCard({ id: '20261229-amb2', rev: 1, sourceRef: pPrep.packet.payload.sourceRef });
  const amb = await reconcileCard(env.store, { handoffId: pPrep.handoffId, actor: ownerActor(env) }, {
    host: memento.host, now: T0 + 145,
  });
  assert.deepEqual([amb.ok, amb.paused, amb.code, amb.state], [false, true, 'AMBIGUOUS_HANDOFF_MATCH', 'prepared']);
  assert.equal(memento.getHandleCalls(), 0);
});
