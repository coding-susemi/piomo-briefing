// Atomic promotion state-machine transitions: prepared -> card_written -> link_written -> verified.
import { BoardError, UUID, readBoardFlags, requireId, withBoardLock } from './board-ledger.mjs';
import { readLessonCandidate } from './lesson-candidates.mjs';
import { PROMOTION_PAUSE_REASON_SET, isSafeCardId, requireSafeCardId } from './lesson-ledger-guard.mjs';
import {
  HANDOFF_ID_RE, canonicalCandidateRoute, readLessonLinks, readLessonPromotions,
  updateCandidateStateUnlocked, writeLessonLinks, writeLessonPromotions,
} from './lesson-links.mjs';
import { isSubjectRevoked } from './lesson-revocations.mjs';
import { readSafetyState } from './lesson-safety.mjs';
import { readProjectRegistry, resolveProject } from './project-registry.mjs';

const INELIGIBLE_STATES = new Set(['conflict', 'retracted', 'superseded']);
const positiveInt = n => Number.isSafeInteger(n) && n > 0;
const isExpired = (candidate, now) => candidate.expiresAt !== null && now >= candidate.expiresAt;

export function checkPromotionEnvGate(store, projectId) {
  if (readBoardFlags(store).lessonPromotion !== true) {
    return Object.freeze({ ok: false, readOnly: true, code: 'PROMOTION_DISABLED' });
  }
  const safety = readSafetyState(store);
  if (safety.halted) return Object.freeze({ ok: false, readOnly: true, code: 'SAFETY_HALTED', safety });
  const project = resolveProject(readProjectRegistry(store), projectId);
  return { ok: true, project };
}

export function checkPromotionGate(store, projectId, actor) {
  const env = checkPromotionEnvGate(store, projectId);
  if (!env.ok) return env;
  if (actor?.authorized !== true || actor.sessionId !== env.project.ownerSessionId) {
    return Object.freeze({ ok: false, readOnly: true, code: 'OWNER_REQUIRED' });
  }
  return env;
}

// Own IDs uniquely identifying one candidate (safe to place in relatedIds on retraction).
export const candidateOwnIds = c => [
  c.candidateId,
  c.evidenceRef.pinId,
  c.evidenceRef.decisionRef,
  c.evidenceRef.pinId === null ? c.evidenceRef.evidenceId : null,
  c.sourceEventId,
].filter(Boolean);

// All IDs whose revocation blocks this candidate (own IDs + parent report/feedback containers).
export const candidateSubjectIds = c => [
  ...candidateOwnIds(c),
  c.evidenceRef.reportId,
  c.evidenceRef.evidenceId,
].filter(Boolean);

export function findPromotion(ledger, request) {
  const byCandidate = request?.candidateId === undefined ? null
    : (ledger.promotions[requireId(request.candidateId, UUID)] ?? null);
  const byHandoff = request?.handoffId === undefined ? null
    : (Object.values(ledger.promotions).find(p => p.handoffId === requireId(request.handoffId, HANDOFF_ID_RE)) ?? null);
  if (request?.candidateId !== undefined && request?.handoffId !== undefined) {
    return byCandidate && byHandoff && byCandidate.candidateId === byHandoff.candidateId ? byCandidate : null;
  }
  return byCandidate ?? byHandoff;
}

export function pausePromotion(store, update, now) {
  if (!PROMOTION_PAUSE_REASON_SET.has(update?.pauseReason)) return null;
  try {
    return withBoardLock(store, () => {
      const ledger = readLessonPromotions(store);
      const current = ledger.promotions[update.candidateId];
      if (!current) return null;
      const updated = { ...current, paused: true, pauseReason: update.pauseReason, updatedAt: now };
      ledger.promotions[update.candidateId] = updated;
      writeLessonPromotions(store, ledger);
      return updated;
    });
  } catch (err) {
    if (!(err instanceof Error)) throw err;
    return null;
  }
}

export function commitCardWritten(store, commit, now) {
  const { candidateId, card, checkGate } = commit;
  const cardId = requireSafeCardId(card?.id);
  if (!positiveInt(card?.rev)) throw new BoardError('BAD_REVISION');
  return withBoardLock(store, () => {
    if (typeof checkGate === 'function') {
      const lockedGate = checkGate();
      if (!lockedGate.ok) return lockedGate;
    }
    const ledger = readLessonPromotions(store);
    const cur = ledger.promotions[candidateId];
    if (!cur || cur.state === 'retracted') return Object.freeze({ ok: false, state: 'retracted', code: 'RETRACTED' });
    if (typeof checkGate !== 'function') {
      const lockedGate = checkPromotionEnvGate(store, cur.projectId);
      if (!lockedGate.ok) return lockedGate;
    }
    if (cur.state !== 'prepared') return { ok: true };
    const candidate = readLessonCandidate(store, candidateId);
    if (!candidate || INELIGIBLE_STATES.has(candidate.state)
      || isSubjectRevoked(store, [...candidateSubjectIds(candidate), cardId])) {
      return Object.freeze({ ok: false, state: cur.state, code: 'RETRACTED' });
    }
    if (isExpired(candidate, now)) return Object.freeze({ ok: false, state: cur.state, code: 'CANDIDATE_EXPIRED' });
    if (Object.values(ledger.promotions).some(p => p.cardId === cardId && p.candidateId !== candidateId)) {
      return Object.freeze({ ok: false, state: cur.state, code: 'CARD_ALREADY_LINKED' });
    }
    ledger.promotions[candidateId] = {
      ...cur, state: 'card_written', cardId, cardRev: card.rev,
      paused: false, pauseReason: null, updatedAt: now,
    };
    writeLessonPromotions(store, ledger);
    updateCandidateStateUnlocked(store, candidateId, 'card_written');
    return { ok: true };
  });
}

function writeLinkStep(store, target, now) {
  const { candidateId, checkGate } = target;
  return withBoardLock(store, () => {
    const promos = readLessonPromotions(store);
    const cur = promos.promotions[candidateId];
    if (!cur || cur.state !== 'card_written') return { ok: true, promo: cur };
    const gate = typeof checkGate === 'function' ? checkGate() : checkPromotionEnvGate(store, cur.projectId);
    if (!gate.ok) return { ok: false, gate };
    const candidate = readLessonCandidate(store, candidateId);
    if (!candidate || INELIGIBLE_STATES.has(candidate.state)
      || isSubjectRevoked(store, [...candidateSubjectIds(candidate), cur.cardId])) {
      throw new BoardError('RETRACTED', 409);
    }
    if (isExpired(candidate, now)) throw new BoardError('CANDIDATE_EXPIRED', 409);
    if (!isSafeCardId(cur.cardId)) throw new BoardError('BAD_ID');
    const { route, path } = canonicalCandidateRoute(candidate);
    const links = readLessonLinks(store);
    const existing = links.links[cur.cardId];
    if (existing && existing.candidateId !== candidateId) throw new BoardError('CARD_LINK_CONFLICT', 409);
    links.links[cur.cardId] = {
      cardId: cur.cardId, cardRev: cur.cardRev, candidateId, handoffId: cur.handoffId,
      projectId: candidate.projectId, path, route, rev: candidate.rev,
      evidenceHash: candidate.evidenceRef.contentHash, status: 'active',
      linkedAt: existing?.linkedAt ?? now, invalidatedAt: null, invalidationReason: null,
      ownerActionRequired: false, ownerActionReason: null,
    };
    writeLessonLinks(store, links);
    const next = { ...cur, state: 'link_written', path, route, paused: false, pauseReason: null, updatedAt: now };
    promos.promotions[candidateId] = next;
    writeLessonPromotions(store, promos);
    updateCandidateStateUnlocked(store, candidateId, 'link_written');
    return { ok: true, promo: next };
  });
}

function verifyLinkStep(store, target, now) {
  const { candidateId, checkGate } = target;
  return withBoardLock(store, () => {
    const promos = readLessonPromotions(store);
    const cur = promos.promotions[candidateId];
    if (!cur || (cur.state !== 'link_written' && cur.state !== 'verified')) {
      return Object.freeze({ ok: false, state: cur?.state ?? null, code: 'LINK_NOT_WRITTEN' });
    }
    const gate = typeof checkGate === 'function' ? checkGate() : checkPromotionEnvGate(store, cur.projectId);
    if (!gate.ok) return gate;
    const candidate = readLessonCandidate(store, candidateId);
    const link = readLessonLinks(store).links[cur.cardId];
    if (!candidate || !link || link.status !== 'active' || link.candidateId !== candidateId
      || link.cardRev !== cur.cardRev || INELIGIBLE_STATES.has(candidate.state)
      || isSubjectRevoked(store, [...candidateSubjectIds(candidate), cur.cardId])) {
      return Object.freeze({ ok: false, state: cur.state, cardId: cur.cardId, cardRev: cur.cardRev, code: 'VERIFICATION_FAILED' });
    }
    if (isExpired(candidate, now)) {
      return Object.freeze({ ok: false, state: cur.state, cardId: cur.cardId, cardRev: cur.cardRev, code: 'CANDIDATE_EXPIRED' });
    }
    const verified = cur.state === 'verified' ? cur : {
      ...cur, state: 'verified', verifiedAt: now, paused: false, pauseReason: null, updatedAt: now,
    };
    if (cur.state !== 'verified') {
      promos.promotions[candidateId] = verified;
      writeLessonPromotions(store, promos);
    }
    if (candidate.state !== 'verified') updateCandidateStateUnlocked(store, candidateId, 'verified');
    return Object.freeze({
      ok: true, state: 'verified', cardId: verified.cardId, cardRev: verified.cardRev,
      handoffId: verified.handoffId, path: link.path, link: Object.freeze({ ...link }),
      promotion: Object.freeze({ ...verified }),
    });
  });
}

// Repairs link_written from durable card_written(cardId, cardRev) without creating any duplicate card.
export function repairLinkAndVerify(store, target, now) {
  const candidateId = typeof target === 'string' ? target : target?.candidateId;
  const checkGate = typeof target === 'string' ? null : target?.checkGate;
  const promo = readLessonPromotions(store).promotions[candidateId];
  if (!promo || !promo.cardId || !positiveInt(promo.cardRev)) {
    return Object.freeze({ ok: false, state: promo?.state ?? null, code: 'CARD_NOT_WRITTEN' });
  }
  if (promo.state === 'card_written') {
    try {
      const step = writeLinkStep(store, { candidateId, checkGate }, now);
      if (step && step.ok === false) return step.gate;
    } catch (err) {
      if (!(err instanceof Error)) throw err;
      if (err instanceof BoardError && (err.code === 'DELETED' || err.code === 'NOT_FOUND' || err.code === 'BAD_ID')) {
        throw err;
      }
      if (err instanceof BoardError
        && (err.code === 'RETRACTED' || err.code === 'CARD_LINK_CONFLICT' || err.code === 'CANDIDATE_EXPIRED')) {
        return Object.freeze({ ok: false, state: promo.state, cardId: promo.cardId, cardRev: promo.cardRev, code: err.code });
      }
      const paused = pausePromotion(store, { candidateId, pauseReason: 'LINK_WRITE_FAILED' }, now) ?? promo;
      return Object.freeze({
        ok: false, paused: true, state: 'card_written', cardId: promo.cardId, cardRev: promo.cardRev,
        handoffId: promo.handoffId, code: 'LINK_WRITE_FAILED', repairAction: 'reconcile_link',
        promotion: Object.freeze({ ...paused }),
      });
    }
  }
  return verifyLinkStep(store, { candidateId, checkGate }, now);
}
