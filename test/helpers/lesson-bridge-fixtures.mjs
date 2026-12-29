import assert from 'node:assert/strict';
import * as nodeFs from 'node:fs';
import { admitLessonCandidate } from '../../src/lesson-candidates.mjs';
import { confirmCapture, prepareCapture } from '../../src/lesson-bridge.mjs';
import { openStore } from '../../src/store.mjs';
import { DAY, T0, createVerifiedPin, makePinEvent } from './lesson-fixtures.mjs';

export const MEMENTO_KEY = Symbol.for('omo.memento.api.v1');

export function createFakeMemento(initialCards = []) {
  const cards = initialCards.map(c => ({ ...c }));
  let stateCalls = 0;
  let handleCalls = 0;
  const handleLog = [];
  let stateHandler = () => ({ schema: 'memento.board-state.v1', ok: true, cards: cards.map(c => ({ ...c })) });
  const api = {
    version: 1,
    features: ['cards.read', 'cards.setStatus'],
    state() {
      stateCalls++;
      return stateHandler();
    },
    handle(body) {
      handleCalls++;
      handleLog.push(body);
      return { status: 200, body: { ok: true, rev: 99, discord: 'pushed' } };
    },
  };
  return {
    host: { [MEMENTO_KEY]: api },
    api,
    cards,
    addCard(card) { cards.push({ status: 'done', ...card }); },
    updateCard(id, patch) {
      const idx = cards.findIndex(c => c.id === id);
      assert.ok(idx >= 0, `card not found: ${id}`);
      cards[idx] = { ...cards[idx], ...patch };
    },
    setStateHandler(fn) { stateHandler = fn; },
    getStateCalls: () => stateCalls,
    getHandleCalls: () => handleCalls,
    getHandleLog: () => handleLog,
  };
}

export function enableLessonFlags(store, overrides = {}) {
  store.replace('board-v1/flags.json', {
    lessonPromotion: true,
    lessonRecommendations: true,
    ...overrides,
  });
}

export function ownerActor(env) {
  return { sessionId: env.sessionId, authorized: true };
}

export function openFaultingStore(dir, targetFragment, errorCode = 'EIO') {
  const failIfTarget = filePath => {
    if (String(filePath).replace(/\\/g, '/').includes(targetFragment)) {
      throw Object.assign(new Error(`injected fault on ${targetFragment}`), { code: errorCode });
    }
  };
  return openStore(dir, {
    fs: {
      ...nodeFs,
      renameSync(src, dst) {
        failIfTarget(dst);
        return nodeFs.renameSync(src, dst);
      },
      writeFileSync(filePath, data, opts) {
        failIfTarget(filePath);
        return nodeFs.writeFileSync(filePath, data, opts);
      },
    },
    sleep: () => {},
  });
}

export async function admitAndPromotePin(env, memento, opts = {}) {
  const at = opts.now ?? (T0 + 100);
  const verified = createVerifiedPin(env, { claim: opts.claim, buildId: opts.buildId });
  const admitted = admitLessonCandidate(env.store, makePinEvent(env, verified, {
    expiresAt: opts.expiresAt === undefined ? T0 + 30 * DAY : opts.expiresAt,
    supersedesId: opts.supersedesId ?? null,
    ...(opts.eventOverrides ?? {}),
  }), { access: env.access, now: at });
  assert.equal(admitted.accepted, true);
  const candidate = admitted.candidate;
  const prepared = await prepareCapture(env.store, {
    candidateId: candidate.candidateId, actor: ownerActor(env),
  }, { host: memento.host, now: at + 1 });
  assert.equal(prepared.ok, true);
  assert.equal(prepared.state, 'prepared');
  const cardId = opts.cardId ?? `20261229-${candidate.candidateId.slice(0, 8)}`;
  const cardRev = opts.cardRev ?? 1;
  memento.addCard({
    id: cardId,
    rev: cardRev,
    title: prepared.packet.payload.title,
    status: opts.cardStatus ?? 'done',
    sourceRef: opts.omitHandoffOnCard ? 'manual:owner' : prepared.packet.payload.sourceRef,
    notes: opts.omitHandoffOnCard ? 'owner captured manually' : prepared.packet.payload.notes,
  });
  const confirmReq = opts.explicitConfirm
    ? { handoffId: prepared.handoffId, cardId, cardRev, actor: ownerActor(env) }
    : { handoffId: prepared.handoffId, actor: ownerActor(env) };
  const promoted = await confirmCapture(env.store, confirmReq, { host: memento.host, now: at + 2 });
  assert.equal(promoted.ok, true);
  assert.equal(promoted.state, 'verified');
  return { verified, candidate, prepared, promoted, cardId, cardRev };
}
