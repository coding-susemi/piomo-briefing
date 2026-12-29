// Canonical lesson backlinks (board-v1/lesson-links.json) and promotion ledger persistence.
import {
  BoardError, UUID, readBoardRecord, replaceBoardRecord, requireId, withBoardLock,
} from './board-ledger.mjs';
import { formatBoardRoute, parseBoardRoute } from './board-routes.mjs';
import { readLessonCandidate } from './lesson-candidates.mjs';
import {
  HANDOFF_ID_RE, OWNER_ACTION_REASON, PROMOTION_STATES, RETRACTION_REASON_SET,
  canonicalLinkEntry, canonicalPromotionEntry, hasExactKeys, validLinkEntry, validPromotionEntry,
} from './lesson-ledger-guard.mjs';
import { CANDIDATE_STATES } from './lesson-scope.mjs';

export { HANDOFF_ID_RE, OWNER_ACTION_REASON, PROMOTION_STATES };
export const LESSON_LINKS_PATH = 'board-v1/lesson-links.json';
export const LESSON_LINKS_SCHEMA = 'briefing.lesson-links/1';
export const PROMOTIONS_PATH = 'board-v1/lessons/promotions.json';
export const PROMOTIONS_SCHEMA = 'briefing.lesson-promotions/1';

const LINKS_TOP_KEYS = Object.freeze(['schema', 'links']);
const PROMOS_TOP_KEYS = Object.freeze(['schema', 'promotions']);
const CANDIDATE_STATE_SET = new Set(CANDIDATE_STATES);
const isObj = v => v !== null && typeof v === 'object' && !Array.isArray(v);

export function canonicalCandidateRoute(candidate) {
  if (!isObj(candidate) || !isObj(candidate.evidenceRef)) throw new BoardError('BAD_ROUTE');
  const { projectId, rev, evidenceRef } = candidate;
  const { reportId, pinId, decisionRef } = evidenceRef;
  let route;
  if (reportId !== null && pinId !== null) route = { kind: 'report', projectId, reportId, rev, pinId };
  else if (decisionRef !== null) route = { kind: 'decision', projectId, decisionRef };
  else if (reportId !== null) route = { kind: 'report', projectId, reportId, rev };
  else if (pinId !== null) route = { kind: 'pin', pinId };
  else throw new BoardError('BAD_ROUTE');
  const path = formatBoardRoute(route);
  if (!parseBoardRoute(path)) throw new BoardError('BAD_ROUTE');
  return Object.freeze({ route: Object.freeze(route), path });
}

export function readLessonLinks(store) {
  const raw = readBoardRecord(store, LESSON_LINKS_PATH);
  if (raw === null) return { schema: LESSON_LINKS_SCHEMA, links: {} };
  if (!hasExactKeys(raw, LINKS_TOP_KEYS) || raw.schema !== LESSON_LINKS_SCHEMA || !isObj(raw.links)) {
    throw new BoardError('IO_ERROR', 500);
  }
  const candidates = new Set();
  const links = {};
  for (const [cardId, entry] of Object.entries(raw.links)) {
    if (!validLinkEntry(cardId, entry) || candidates.has(entry.candidateId)) throw new BoardError('IO_ERROR', 500);
    candidates.add(entry.candidateId);
    links[cardId] = canonicalLinkEntry(entry);
  }
  return { schema: LESSON_LINKS_SCHEMA, links };
}

export function writeLessonLinks(store, ledger) {
  const links = {};
  for (const [cardId, entry] of Object.entries(ledger.links)) {
    if (!validLinkEntry(cardId, entry)) throw new BoardError('IO_ERROR', 500);
    links[cardId] = canonicalLinkEntry(entry);
  }
  replaceBoardRecord(store, LESSON_LINKS_PATH, { schema: LESSON_LINKS_SCHEMA, links });
}

export function readLessonPromotions(store) {
  const raw = readBoardRecord(store, PROMOTIONS_PATH);
  if (raw === null) return { schema: PROMOTIONS_SCHEMA, promotions: {} };
  if (!hasExactKeys(raw, PROMOS_TOP_KEYS) || raw.schema !== PROMOTIONS_SCHEMA || !isObj(raw.promotions)) {
    throw new BoardError('IO_ERROR', 500);
  }
  const handoffs = new Set();
  const cards = new Set();
  const promotions = {};
  for (const [candidateId, entry] of Object.entries(raw.promotions)) {
    if (!validPromotionEntry(candidateId, entry) || handoffs.has(entry.handoffId)) throw new BoardError('IO_ERROR', 500);
    handoffs.add(entry.handoffId);
    if (entry.cardId !== null) {
      if (cards.has(entry.cardId)) throw new BoardError('IO_ERROR', 500);
      cards.add(entry.cardId);
    }
    promotions[candidateId] = canonicalPromotionEntry(entry);
  }
  return { schema: PROMOTIONS_SCHEMA, promotions };
}

export function writeLessonPromotions(store, ledger) {
  const promotions = {};
  for (const [candidateId, entry] of Object.entries(ledger.promotions)) {
    if (!validPromotionEntry(candidateId, entry)) throw new BoardError('IO_ERROR', 500);
    promotions[candidateId] = canonicalPromotionEntry(entry);
  }
  replaceBoardRecord(store, PROMOTIONS_PATH, { schema: PROMOTIONS_SCHEMA, promotions });
}

export function updateCandidateStateUnlocked(store, candidateId, nextState) {
  requireId(candidateId, UUID);
  if (!CANDIDATE_STATE_SET.has(nextState)) throw new BoardError('BAD_STATE');
  const current = readLessonCandidate(store, candidateId);
  if (!current) return null;
  if (current.state === nextState) return current;
  const updated = { ...current, revision: current.revision + 1, state: nextState };
  replaceBoardRecord(store, `board-v1/lessons/candidates/${candidateId}.json`, updated);
  return updated;
}

function routeMatchesIds(route, idSet) {
  return Boolean(route && (idSet.has(route.pinId) || idSet.has(route.decisionRef) || idSet.has(route.reportId)));
}

function flagRecord(entry, reason) {
  return Object.freeze({
    cardId: entry.cardId,
    cardRev: entry.cardRev,
    candidateId: entry.candidateId,
    path: entry.path,
    reason,
    action: 'owner_status_action_required',
    autoSetStatus: false,
  });
}

// Invalidates local board-v1 backlinks and flags linked Memento cards for owner status review.
// Never invokes cards.setStatus or writes to Memento.
export function invalidateLinksAndFlagOwner(store, target, now = Date.now()) {
  if (!isObj(target) || !Array.isArray(target.subjectIds) || !RETRACTION_REASON_SET.has(target.reason)) {
    throw new BoardError('BAD_RETRACTION');
  }
  if (!Number.isSafeInteger(now)) throw new BoardError('BAD_TIME');
  return withBoardLock(store, () => {
    const idSet = new Set(target.subjectIds.filter(id => typeof id === 'string' && id.length > 0));
    const linksLedger = readLessonLinks(store);
    const promosLedger = readLessonPromotions(store);
    for (const link of Object.values(linksLedger.links)) {
      if (idSet.has(link.cardId) || idSet.has(link.candidateId) || idSet.has(link.handoffId)
        || routeMatchesIds(link.route, idSet)) {
        idSet.add(link.cardId);
        idSet.add(link.candidateId);
        idSet.add(link.handoffId);
      }
    }
    for (const promo of Object.values(promosLedger.promotions)) {
      if (idSet.has(promo.candidateId) || idSet.has(promo.handoffId)
        || (promo.cardId !== null && idSet.has(promo.cardId)) || routeMatchesIds(promo.route, idSet)) {
        idSet.add(promo.candidateId);
        idSet.add(promo.handoffId);
        if (promo.cardId !== null) idSet.add(promo.cardId);
      }
    }
    const flaggedByCard = new Map();
    let invalidatedLinks = 0;
    for (const [cardId, link] of Object.entries(linksLedger.links)) {
      if (!idSet.has(cardId) && !idSet.has(link.candidateId)) continue;
      linksLedger.links[cardId] = canonicalLinkEntry({
        cardId: link.cardId, cardRev: link.cardRev, candidateId: link.candidateId,
        handoffId: link.handoffId, projectId: link.projectId, path: link.path,
        route: link.route, rev: link.rev, evidenceHash: link.evidenceHash,
        status: 'invalidated', linkedAt: link.linkedAt,
        invalidatedAt: link.invalidatedAt ?? now,
        invalidationReason: link.invalidationReason ?? target.reason,
        ownerActionRequired: true, ownerActionReason: OWNER_ACTION_REASON,
      });
      invalidatedLinks++;
      flaggedByCard.set(cardId, flagRecord(linksLedger.links[cardId], target.reason));
    }
    let retractedPromotions = 0;
    for (const [candidateId, promo] of Object.entries(promosLedger.promotions)) {
      if (!idSet.has(candidateId) && !idSet.has(promo.handoffId)
        && !(promo.cardId !== null && idSet.has(promo.cardId))) continue;
      const hasCard = promo.cardId !== null;
      promosLedger.promotions[candidateId] = canonicalPromotionEntry({
        candidateId: promo.candidateId, handoffId: promo.handoffId, projectId: promo.projectId,
        state: 'retracted', cardId: promo.cardId, cardRev: promo.cardRev, path: promo.path,
        route: promo.route, rev: promo.rev, evidenceHash: promo.evidenceHash,
        ownerSessionId: promo.ownerSessionId, preparedAt: promo.preparedAt, updatedAt: now,
        paused: false, pauseReason: null,
        ownerActionRequired: hasCard, ownerActionReason: hasCard ? OWNER_ACTION_REASON : null,
        verifiedAt: promo.verifiedAt,
        invalidationReason: promo.invalidationReason ?? target.reason,
        retractedAt: promo.retractedAt ?? now,
      });
      retractedPromotions++;
      updateCandidateStateUnlocked(store, candidateId, 'retracted');
      if (hasCard && !flaggedByCard.has(promo.cardId)) {
        flaggedByCard.set(promo.cardId, flagRecord(promosLedger.promotions[candidateId], target.reason));
      }
    }
    if (invalidatedLinks > 0) writeLessonLinks(store, linksLedger);
    if (retractedPromotions > 0) writeLessonPromotions(store, promosLedger);
    return Object.freeze({
      invalidatedLinks,
      retractedPromotions,
      flaggedCards: Object.freeze([...flaggedByCard.values()]),
    });
  });
}
