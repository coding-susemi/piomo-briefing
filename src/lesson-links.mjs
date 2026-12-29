// Canonical lesson backlinks (board-v1/lesson-links.json) and promotion ledger persistence.
import {
  BoardError, PROJECT_ID, SESSION_ID, UUID, readBoardRecord, replaceBoardRecord, requireId, withBoardLock,
} from './board-ledger.mjs';
import { formatBoardRoute, parseBoardRoute } from './board-routes.mjs';
import { readLessonCandidate } from './lesson-candidates.mjs';
import { CANDIDATE_STATES, HEX_64 } from './lesson-scope.mjs';

export const LESSON_LINKS_PATH = 'board-v1/lesson-links.json';
export const LESSON_LINKS_SCHEMA = 'briefing.lesson-links/1';
export const PROMOTIONS_PATH = 'board-v1/lessons/promotions.json';
export const PROMOTIONS_SCHEMA = 'briefing.lesson-promotions/1';
export const HANDOFF_ID_RE = new RegExp(`^lho_${UUID.source.slice(1)}`);
export const PROMOTION_STATES = Object.freeze(['prepared', 'card_written', 'link_written', 'verified', 'retracted']);
export const OWNER_ACTION_REASON = 'owner_status_review_required';

const PROMO_STATE_SET = new Set(PROMOTION_STATES);
const CANDIDATE_STATE_SET = new Set(CANDIDATE_STATES);
const LINK_STATUS_SET = new Set(['active', 'invalidated']);
const isObj = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const positiveInt = n => Number.isSafeInteger(n) && n > 0;
const matches = (re, v) => typeof v === 'string' && re.test(v);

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

function validRouteAndPath(route, path) {
  if (!isObj(route) || typeof path !== 'string') return false;
  try {
    return formatBoardRoute(route) === path && parseBoardRoute(path) !== null;
  } catch (err) {
    if (err instanceof BoardError) return false;
    throw err;
  }
}

function validLinkEntry(cardId, entry) {
  return matches(SESSION_ID, cardId) && isObj(entry)
    && entry.cardId === cardId && positiveInt(entry.cardRev)
    && matches(UUID, entry.candidateId) && matches(HANDOFF_ID_RE, entry.handoffId)
    && matches(PROJECT_ID, entry.projectId) && validRouteAndPath(entry.route, entry.path)
    && positiveInt(entry.rev) && matches(HEX_64, entry.evidenceHash)
    && LINK_STATUS_SET.has(entry.status) && Number.isSafeInteger(entry.linkedAt)
    && (entry.invalidatedAt === null || Number.isSafeInteger(entry.invalidatedAt))
    && (entry.invalidationReason === null || typeof entry.invalidationReason === 'string')
    && typeof entry.ownerActionRequired === 'boolean'
    && (entry.ownerActionReason === null || typeof entry.ownerActionReason === 'string');
}

export function readLessonLinks(store) {
  const raw = readBoardRecord(store, LESSON_LINKS_PATH);
  if (raw === null) return { schema: LESSON_LINKS_SCHEMA, links: {} };
  if (raw.schema !== LESSON_LINKS_SCHEMA || !isObj(raw.links)) throw new BoardError('IO_ERROR', 500);
  const candidates = new Set();
  for (const [cardId, entry] of Object.entries(raw.links)) {
    if (!validLinkEntry(cardId, entry) || candidates.has(entry.candidateId)) throw new BoardError('IO_ERROR', 500);
    candidates.add(entry.candidateId);
  }
  return raw;
}

export function writeLessonLinks(store, ledger) {
  replaceBoardRecord(store, LESSON_LINKS_PATH, ledger);
}

function validPromotionEntry(candidateId, entry) {
  if (!matches(UUID, candidateId) || !isObj(entry) || entry.candidateId !== candidateId
    || !matches(HANDOFF_ID_RE, entry.handoffId) || !matches(PROJECT_ID, entry.projectId)
    || !PROMO_STATE_SET.has(entry.state) || !validRouteAndPath(entry.route, entry.path)
    || !positiveInt(entry.rev) || !matches(HEX_64, entry.evidenceHash)
    || !matches(SESSION_ID, entry.ownerSessionId)
    || !Number.isSafeInteger(entry.preparedAt) || !Number.isSafeInteger(entry.updatedAt)
    || typeof entry.paused !== 'boolean'
    || (entry.pauseReason !== null && typeof entry.pauseReason !== 'string')
    || typeof entry.ownerActionRequired !== 'boolean'
    || (entry.ownerActionReason !== null && typeof entry.ownerActionReason !== 'string')
    || (entry.invalidationReason !== undefined && entry.invalidationReason !== null
      && typeof entry.invalidationReason !== 'string')) return false;
  if (entry.state === 'prepared') return entry.cardId === null && entry.cardRev === null;
  if (entry.state === 'retracted') {
    return (entry.cardId === null && entry.cardRev === null)
      || (matches(SESSION_ID, entry.cardId) && positiveInt(entry.cardRev));
  }
  return matches(SESSION_ID, entry.cardId) && positiveInt(entry.cardRev);
}

export function readLessonPromotions(store) {
  const raw = readBoardRecord(store, PROMOTIONS_PATH);
  if (raw === null) return { schema: PROMOTIONS_SCHEMA, promotions: {} };
  if (raw.schema !== PROMOTIONS_SCHEMA || !isObj(raw.promotions)) throw new BoardError('IO_ERROR', 500);
  const handoffs = new Set();
  const cards = new Set();
  for (const [candidateId, entry] of Object.entries(raw.promotions)) {
    if (!validPromotionEntry(candidateId, entry) || handoffs.has(entry.handoffId)) throw new BoardError('IO_ERROR', 500);
    handoffs.add(entry.handoffId);
    if (entry.cardId !== null) {
      if (cards.has(entry.cardId)) throw new BoardError('IO_ERROR', 500);
      cards.add(entry.cardId);
    }
  }
  return raw;
}

export function writeLessonPromotions(store, ledger) {
  replaceBoardRecord(store, PROMOTIONS_PATH, ledger);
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
  if (!isObj(target) || !Array.isArray(target.subjectIds) || typeof target.reason !== 'string') {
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
      linksLedger.links[cardId] = {
        ...link,
        status: 'invalidated',
        invalidatedAt: link.invalidatedAt ?? now,
        invalidationReason: link.invalidationReason ?? target.reason,
        ownerActionRequired: true,
        ownerActionReason: OWNER_ACTION_REASON,
      };
      invalidatedLinks++;
      flaggedByCard.set(cardId, flagRecord(linksLedger.links[cardId], target.reason));
    }
    let retractedPromotions = 0;
    for (const [candidateId, promo] of Object.entries(promosLedger.promotions)) {
      if (!idSet.has(candidateId) && !idSet.has(promo.handoffId)
        && !(promo.cardId !== null && idSet.has(promo.cardId))) continue;
      const hasCard = promo.cardId !== null;
      promosLedger.promotions[candidateId] = {
        ...promo,
        state: 'retracted',
        paused: false,
        pauseReason: null,
        invalidationReason: promo.invalidationReason ?? target.reason,
        ownerActionRequired: hasCard,
        ownerActionReason: hasCard ? OWNER_ACTION_REASON : null,
        retractedAt: promo.retractedAt ?? now,
        updatedAt: now,
      };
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
