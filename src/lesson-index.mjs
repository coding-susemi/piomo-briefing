// Lesson recommendation index: 10-predicate live recheck, <= 3 cards, explicit INDEXING vs EMPTY,
// stale-gen in-flight reply dropping, Usage tracking, and retraction-first propagation.
import { BoardError, PROJECT_ID, readBoardFlags, requireId } from './board-ledger.mjs';
import { listLessonCandidates } from './lesson-candidates.mjs';
import { readLessonLinks, readLessonPromotions } from './lesson-links.mjs';
import { evaluateCandidateEligibility, validateQueryFilters } from './lesson-live-check.mjs';
import { observeMementoState } from './lesson-memento-observe.mjs';
import { retractLesson } from './lesson-retraction.mjs';
import {
  INDEX_STATE_PATH, INDEX_STATUS, RETRACTION_REASONS, REVOCATIONS_DIR, USAGE_KINDS, USAGE_PATH,
  collectRevokedIds, listRevocations, readIndexState, readLessonUsage, readRevocation,
  recordLessonUsage, revocationPath, setIndexStatus,
} from './lesson-revocations.mjs';
import { readSafetyState } from './lesson-safety.mjs';
import { readProjectRegistry, resolveProject } from './project-registry.mjs';

export {
  INDEX_STATE_PATH, INDEX_STATUS, RETRACTION_REASONS, REVOCATIONS_DIR, USAGE_KINDS, USAGE_PATH,
  listRevocations, readIndexState, readLessonUsage, readRevocation, recordLessonUsage,
  retractLesson, revocationPath,
};

export const MAX_RECOMMENDATIONS = 3;
const isObj = v => v !== null && typeof v === 'object' && !Array.isArray(v);

export const beginLessonIndexing = (store, now = Date.now()) => setIndexStatus(store, INDEX_STATUS.INDEXING, now);
export const completeLessonIndexing = (store, now = Date.now()) => setIndexStatus(store, INDEX_STATUS.READY, now);

// Guards an async consumer receiving a gen-tagged recommendation reply against stale-gen re-exposure.
export function acceptRecommendationReply(store, reply) {
  const safety = readSafetyState(store);
  const index = readIndexState(store);
  if (safety.halted) {
    return Object.freeze({
      accepted: false, staleDropped: true, halted: true, cards: Object.freeze([]),
      requestGen: reply?.gen ?? null, currentGen: index.gen, reason: safety.reason,
    });
  }
  if (!isObj(reply) || !Array.isArray(reply.cards) || index.status !== INDEX_STATUS.READY || reply.gen !== index.gen) {
    return Object.freeze({
      accepted: false, staleDropped: true, halted: false, cards: Object.freeze([]),
      requestGen: reply?.gen ?? null, currentGen: index.gen,
    });
  }
  const revoked = collectRevokedIds(store);
  const evicted = new Set(index.evictedIds);
  const staleCard = reply.cards.some(c => !isObj(c) || revoked.has(c.candidateId) || revoked.has(c.cardId)
    || evicted.has(c.candidateId) || evicted.has(c.cardId));
  if (staleCard) {
    return Object.freeze({
      accepted: false, staleDropped: true, halted: false, cards: Object.freeze([]),
      requestGen: reply.gen, currentGen: index.gen,
    });
  }
  return Object.freeze({
    accepted: true, staleDropped: false, halted: false, cards: Object.freeze([...reply.cards]), gen: index.gen,
  });
}

// Rechecks all 10 live conditions before returning <= 3 cards; drops stale in-flight replies on gen bump.
export async function recommendLessons(store, query, deps = {}) {
  const now = deps.now ?? Date.now();
  if (!Number.isSafeInteger(now)) throw new BoardError('BAD_TIME');
  if (!isObj(query) || typeof query.symptomKey !== 'string' || !query.symptomKey.isWellFormed()
    || !query.symptomKey.trim()) {
    throw new BoardError('BAD_QUERY');
  }
  validateQueryFilters(query);
  const projectId = requireId(query.projectId, PROJECT_ID);
  const safetyBefore = readSafetyState(store);
  const indexBefore = readIndexState(store);
  if (safetyBefore.halted) {
    return Object.freeze({
      status: 'HALTED', halted: true, cards: Object.freeze([]), gen: indexBefore.gen, reason: safetyBefore.reason,
    });
  }
  if (!readBoardFlags(store).lessonRecommendations) {
    return Object.freeze({ status: 'DISABLED', cards: Object.freeze([]), gen: indexBefore.gen, totalEligible: 0 });
  }
  if (indexBefore.status === INDEX_STATUS.INDEXING) {
    return Object.freeze({ status: 'INDEXING', cards: Object.freeze([]), gen: indexBefore.gen, totalEligible: 0 });
  }
  const startGen = indexBefore.gen;
  try { resolveProject(readProjectRegistry(store), projectId); }
  catch (err) {
    if (err instanceof BoardError) {
      return Object.freeze({ status: 'EMPTY', cards: Object.freeze([]), gen: startGen, totalEligible: 0 });
    }
    throw err;
  }
  const memento = await observeMementoState(deps);
  if (!memento.available) {
    return Object.freeze({
      status: 'EMPTY', readOnly: true, mementoAvailable: false, code: memento.code,
      cards: Object.freeze([]), gen: startGen, totalEligible: 0,
    });
  }
  const safetyAfter = readSafetyState(store);
  const indexAfter = readIndexState(store);
  if (safetyAfter.halted) {
    return Object.freeze({
      status: 'HALTED', halted: true, cards: Object.freeze([]), gen: indexAfter.gen, reason: safetyAfter.reason,
    });
  }
  if (!readBoardFlags(store).lessonRecommendations) {
    return Object.freeze({ status: 'DISABLED', cards: Object.freeze([]), gen: indexAfter.gen, totalEligible: 0 });
  }
  if (indexAfter.status === INDEX_STATUS.INDEXING) {
    return Object.freeze({ status: 'INDEXING', cards: Object.freeze([]), gen: indexAfter.gen, totalEligible: 0 });
  }
  if (indexAfter.gen !== startGen) {
    return Object.freeze({
      status: 'STALE_DROPPED', staleDropped: true, cards: Object.freeze([]),
      requestGen: startGen, currentGen: indexAfter.gen, gen: indexAfter.gen,
    });
  }
  try { resolveProject(readProjectRegistry(store), projectId); }
  catch (err) {
    if (err instanceof BoardError) {
      return Object.freeze({ status: 'EMPTY', cards: Object.freeze([]), gen: indexAfter.gen, totalEligible: 0 });
    }
    throw err;
  }
  const activeCandidates = listLessonCandidates(store, { projectId });
  const promotions = readLessonPromotions(store).promotions;
  const links = readLessonLinks(store).links;
  const revokedIds = collectRevokedIds(store);
  const evictedSet = new Set(indexAfter.evictedIds);
  const usage = readLessonUsage(store, { projectId });
  const cardById = new Map(memento.cards.filter(c => isObj(c) && typeof c.id === 'string').map(c => [c.id, c]));
  const ctx = { query, now, access: deps.access, revokedIds, evictedSet, activeCandidates, usage };
  const eligible = [];
  for (const candidate of activeCandidates) {
    const promo = promotions[candidate.candidateId] ?? null;
    const link = promo?.cardId ? (links[promo.cardId] ?? null) : null;
    const liveCard = link ? (cardById.get(link.cardId) ?? null) : null;
    if (!evaluateCandidateEligibility(store, { candidate, promo, link, liveCard }, ctx)) continue;
    eligible.push({ candidate, promo, link, liveCard });
  }
  eligible.sort((a, b) => b.candidate.verifier.verifiedAt - a.candidate.verifier.verifiedAt
    || b.liveCard.rev - a.liveCard.rev || a.link.cardId.localeCompare(b.link.cardId));
  const cards = eligible.slice(0, MAX_RECOMMENDATIONS).map(({ candidate, link, liveCard }) => Object.freeze({
    cardId: link.cardId, cardRev: liveCard.rev, candidateId: candidate.candidateId,
    projectId: candidate.projectId, symptomKey: candidate.symptomKey,
    conclusion: candidate.conclusion, exception: candidate.exception,
    path: link.path, rev: candidate.rev, verifiedAt: candidate.verifier.verifiedAt,
    usage: usage.byCard[link.cardId] ?? Object.freeze({ shown: 0, cited: 0, applied: 0, reversed: 0 }),
  }));
  return Object.freeze({
    status: cards.length === 0 ? 'EMPTY' : 'OK',
    cards: Object.freeze(cards), gen: indexAfter.gen, totalEligible: eligible.length,
  });
}
