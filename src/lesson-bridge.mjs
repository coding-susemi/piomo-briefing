// Non-bypassing Memento lesson bridge: owner-only memento_capture handoff, api.state()
// correlation (prepared -> card_written -> link_written -> verified), and partial-write recovery.
import { randomUUID } from 'node:crypto';
import { BoardError, UUID, readBoardFlags, requireId, withBoardLock } from './board-ledger.mjs';
import { listLessonCandidates, readLessonCandidate } from './lesson-candidates.mjs';
import {
  HANDOFF_ID_RE, LESSON_LINKS_PATH, PROMOTIONS_PATH, PROMOTION_STATES,
  canonicalCandidateRoute, readLessonLinks, readLessonPromotions,
  updateCandidateStateUnlocked, writeLessonPromotions,
} from './lesson-links.mjs';
import {
  HANDOFF_PACKET_SCHEMA, buildCapturePacket, correlateObservedCard, observeMementoState,
} from './lesson-memento-observe.mjs';
import {
  candidateSubjectIds, commitCardWritten, findPromotion, pausePromotion, repairLinkAndVerify,
} from './lesson-promotion-steps.mjs';
import { isSubjectRevoked } from './lesson-revocations.mjs';
import { readSafetyState } from './lesson-safety.mjs';
import { readProjectRegistry, resolveProject } from './project-registry.mjs';

export {
  HANDOFF_ID_RE, HANDOFF_PACKET_SCHEMA, LESSON_LINKS_PATH, PROMOTIONS_PATH, PROMOTION_STATES,
  buildCapturePacket, canonicalCandidateRoute, observeMementoState, readLessonLinks, readLessonPromotions,
};

export const PROMOTION_ACTIONS = Object.freeze({
  PREPARE_CAPTURE: 'prepare_capture',
  CONFIRM_CAPTURE: 'confirm_capture',
  RECONCILE_CARD: 'reconcile_card',
  RECONCILE_LINK: 'reconcile_link',
});

const INELIGIBLE_STATES = new Set(['conflict', 'retracted', 'superseded']);
const isObj = v => v !== null && typeof v === 'object' && !Array.isArray(v);

function checkPromotionGate(store, projectId, actor) {
  if (readBoardFlags(store).lessonPromotion !== true) {
    return Object.freeze({ ok: false, readOnly: true, code: 'PROMOTION_DISABLED' });
  }
  const safety = readSafetyState(store);
  if (safety.halted) return Object.freeze({ ok: false, readOnly: true, code: 'SAFETY_HALTED', safety });
  const project = resolveProject(readProjectRegistry(store), projectId);
  if (actor?.authorized !== true || actor.sessionId !== project.ownerSessionId) {
    return Object.freeze({ ok: false, readOnly: true, code: 'OWNER_REQUIRED' });
  }
  return { ok: true, project };
}

// Read-only lesson inbox view. Merges each OMO candidate + promotion + Memento card into one item (0 double-counting).
export async function readLessonInbox(store, deps = {}) {
  const flags = readBoardFlags(store);
  const safety = readSafetyState(store);
  const memento = await observeMementoState(deps);
  const candidates = listLessonCandidates(store, deps.projectId ? { projectId: deps.projectId } : {});
  const promotions = readLessonPromotions(store).promotions;
  const links = readLessonLinks(store).links;
  const cardById = new Map(memento.cards.filter(c => isObj(c) && typeof c.id === 'string').map(c => [c.id, c]));
  const items = candidates.map(c => {
    const promo = promotions[c.candidateId] ?? null;
    const link = promo?.cardId ? (links[promo.cardId] ?? null) : null;
    const card = promo?.cardId ? (cardById.get(promo.cardId) ?? null) : null;
    return Object.freeze({
      candidateId: c.candidateId, projectId: c.projectId, symptomKey: c.symptomKey,
      state: promo?.state ?? c.state, handoffId: promo?.handoffId ?? null,
      cardId: promo?.cardId ?? null, cardRev: promo?.cardRev ?? null,
      linkPath: link?.path ?? promo?.path ?? null, linkStatus: link?.status ?? null,
      ownerActionRequired: Boolean(link?.ownerActionRequired || promo?.ownerActionRequired),
      mementoStatus: card?.status ?? null, paused: promo?.paused ?? false,
    });
  });
  const projectMatches = entry => !deps.projectId || entry.projectId === deps.projectId;
  const flaggedCards = [
    ...Object.values(links).filter(l => l.ownerActionRequired && projectMatches(l)).map(l => Object.freeze({
      cardId: l.cardId, cardRev: l.cardRev, candidateId: l.candidateId, projectId: l.projectId, path: l.path,
      reason: l.invalidationReason, ownerActionReason: l.ownerActionReason, autoSetStatus: false,
    })),
    ...Object.values(promotions)
      .filter(p => p.state === 'retracted' && p.cardId !== null && p.ownerActionRequired
        && !links[p.cardId] && projectMatches(p))
      .map(p => Object.freeze({
        cardId: p.cardId, cardRev: p.cardRev, candidateId: p.candidateId, projectId: p.projectId, path: p.path,
        reason: p.invalidationReason ?? null, ownerActionReason: p.ownerActionReason, autoSetStatus: false,
      })),
  ];
  const readOnly = flags.lessonPromotion !== true || safety.halted || !memento.available;
  const code = flags.lessonPromotion !== true ? 'PROMOTION_DISABLED'
    : safety.halted ? safety.reason : memento.available ? 'OK' : memento.code;
  return Object.freeze({
    mode: readOnly ? 'read_only' : 'owner_handoff', readOnly,
    promotionEnabled: flags.lessonPromotion === true, safetyHalted: safety.halted,
    mementoAvailable: memento.available, code, items: Object.freeze(items),
    flaggedCards: Object.freeze(flaggedCards),
  });
}

// Persists state='prepared' + opaque handoffId and emits owner-only memento_capture packet.
// Never auto-invokes memento_capture or writes Memento cards directly.
export async function prepareCapture(store, request, deps = {}) {
  const candidateId = requireId(request?.candidateId, UUID);
  const now = deps.now ?? Date.now();
  if (!Number.isSafeInteger(now)) throw new BoardError('BAD_TIME');
  const candidate = readLessonCandidate(store, candidateId);
  if (!candidate) throw new BoardError('NOT_FOUND', 404);
  const gate = checkPromotionGate(store, candidate.projectId, request.actor);
  if (!gate.ok) return gate;
  const memento = await observeMementoState(deps);
  if (!memento.available) return Object.freeze({ ok: false, readOnly: true, mementoAvailable: false, code: memento.code });
  return withBoardLock(store, () => {
    const lockedGate = checkPromotionGate(store, candidate.projectId, request.actor);
    if (!lockedGate.ok) return lockedGate;
    const latest = readLessonCandidate(store, candidateId);
    if (!latest || INELIGIBLE_STATES.has(latest.state) || (latest.expiresAt !== null && now >= latest.expiresAt)
      || isSubjectRevoked(store, candidateSubjectIds(latest))) {
      return Object.freeze({ ok: false, code: 'CANDIDATE_NOT_ELIGIBLE' });
    }
    const ledger = readLessonPromotions(store);
    const existing = ledger.promotions[candidateId];
    if (existing) {
      if (existing.state === 'retracted') return Object.freeze({ ok: false, code: 'CANDIDATE_NOT_ELIGIBLE' });
      const packet = existing.state === 'prepared' ? buildCapturePacket(latest, existing) : null;
      return Object.freeze({
        ok: true, duplicate: true, state: existing.state, handoffId: existing.handoffId,
        cardId: existing.cardId, cardRev: existing.cardRev, packet, promotion: Object.freeze({ ...existing }),
      });
    }
    const { route, path } = canonicalCandidateRoute(latest);
    const handoffId = `lho_${randomUUID()}`;
    const promo = {
      candidateId, handoffId, projectId: latest.projectId, state: 'prepared', cardId: null, cardRev: null,
      path, route, rev: latest.rev, evidenceHash: latest.evidenceRef.contentHash,
      ownerSessionId: lockedGate.project.ownerSessionId, preparedAt: now, updatedAt: now,
      paused: false, pauseReason: null, ownerActionRequired: false, ownerActionReason: null,
    };
    ledger.promotions[candidateId] = promo;
    writeLessonPromotions(store, ledger);
    updateCandidateStateUnlocked(store, candidateId, 'prepared');
    return Object.freeze({
      ok: true, duplicate: false, state: 'prepared', handoffId,
      packet: buildCapturePacket(latest, promo), promotion: Object.freeze({ ...promo }),
    });
  });
}

// Advances prepared -> card_written(cardId, cardRev) -> link_written -> verified via api.state()
// handoffId match or explicit owner confirm_capture. Pauses on pre-response disconnect (0 dup cards).
export async function reconcileCard(store, request, deps = {}) {
  const now = deps.now ?? Date.now();
  if (!Number.isSafeInteger(now)) throw new BoardError('BAD_TIME');
  const existing = findPromotion(readLessonPromotions(store), request);
  if (!existing) throw new BoardError('NOT_FOUND', 404);
  const gate = checkPromotionGate(store, existing.projectId, request.actor);
  if (!gate.ok) return gate;
  if (existing.state === 'retracted') return Object.freeze({ ok: false, state: 'retracted', code: 'RETRACTED' });
  if (existing.state !== 'prepared') return repairLinkAndVerify(store, existing.candidateId, now);
  const memento = await observeMementoState(deps);
  if (!memento.available) {
    const code = memento.disconnected ? 'PRE_RESPONSE_DISCONNECT' : memento.code;
    const paused = pausePromotion(store, { candidateId: existing.candidateId, pauseReason: code }, now) ?? existing;
    return Object.freeze({
      ok: false, readOnly: true, paused: true, mementoAvailable: false, code,
      state: 'prepared', handoffId: existing.handoffId, promotion: Object.freeze({ ...paused }),
    });
  }
  const match = correlateObservedCard(memento.cards, {
    handoffId: existing.handoffId, cardId: request.cardId, cardRev: request.cardRev,
  });
  if (!match.ok) {
    const paused = pausePromotion(store, { candidateId: existing.candidateId, pauseReason: match.code }, now) ?? existing;
    return Object.freeze({
      ...match, paused: true, state: 'prepared', handoffId: existing.handoffId, promotion: Object.freeze({ ...paused }),
    });
  }
  const commit = commitCardWritten(store, {
    candidateId: existing.candidateId,
    card: match.card,
    checkGate: () => checkPromotionGate(store, existing.projectId, request.actor),
  }, now);
  if (!commit.ok) return commit;
  return repairLinkAndVerify(store, existing.candidateId, now);
}

export async function reconcileLink(store, request, deps = {}) {
  const now = deps.now ?? Date.now();
  if (!Number.isSafeInteger(now)) throw new BoardError('BAD_TIME');
  const existing = findPromotion(readLessonPromotions(store), request);
  if (!existing) throw new BoardError('NOT_FOUND', 404);
  const gate = checkPromotionGate(store, existing.projectId, request.actor);
  if (!gate.ok) return gate;
  if (existing.state === 'retracted') return Object.freeze({ ok: false, state: 'retracted', code: 'RETRACTED' });
  if (existing.state === 'prepared') {
    return Object.freeze({ ok: false, state: 'prepared', handoffId: existing.handoffId, code: 'CARD_NOT_WRITTEN' });
  }
  return repairLinkAndVerify(store, existing.candidateId, now);
}

export function confirmCapture(store, request, deps = {}) {
  return reconcileCard(store, request, deps);
}

export function runPromotionAction(store, request, deps = {}) {
  switch (request?.action) {
    case PROMOTION_ACTIONS.PREPARE_CAPTURE: return prepareCapture(store, request, deps);
    case PROMOTION_ACTIONS.CONFIRM_CAPTURE: return confirmCapture(store, request, deps);
    case PROMOTION_ACTIONS.RECONCILE_CARD: return reconcileCard(store, request, deps);
    case PROMOTION_ACTIONS.RECONCILE_LINK: return reconcileLink(store, request, deps);
    default: throw new BoardError('BAD_ACTION');
  }
}
