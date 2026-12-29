// Task 15 ledger schema validation, canonical record builders, and ID sensitivity screening.
import { BoardError, PROJECT_ID, SESSION_ID, UUID } from './board-ledger.mjs';
import { formatBoardRoute, parseBoardRoute } from './board-routes.mjs';
import { HEX_64, SAFE_TOKEN_ID } from './lesson-scope.mjs';
import { containsSensitive } from './redact-patterns.mjs';

export const CANONICAL_MEMENTO_CARD_ID = /^(?:19|20)\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])-[a-z0-9]{4}$/;
export const HANDOFF_ID_RE = new RegExp(`^lho_${UUID.source.slice(1)}`);
export const PROMOTION_STATES = Object.freeze(['prepared', 'card_written', 'link_written', 'verified', 'retracted']);
export const OWNER_ACTION_REASON = 'owner_status_review_required';

export const RETRACTION_REASONS = Object.freeze({
  REOPEN: 'reopen',
  REVERSAL: 'reversal',
  DELETION: 'deletion',
  REVOCATION: 'revocation',
  EXPIRY: 'expiry',
});

export const PROMOTION_PAUSE_REASONS = Object.freeze([
  'MEMENTO_UNAVAILABLE',
  'API_VERSION_UNSUPPORTED',
  'PRE_RESPONSE_DISCONNECT',
  'CARD_NOT_OBSERVED',
  'CARD_REV_MISMATCH',
  'HANDOFF_MISMATCH',
  'AMBIGUOUS_HANDOFF_MATCH',
  'LINK_WRITE_FAILED',
]);

export const RETRACTION_REASON_SET = new Set(Object.values(RETRACTION_REASONS));
export const PROMOTION_PAUSE_REASON_SET = new Set(PROMOTION_PAUSE_REASONS);

const LINK_ENTRY_KEYS = Object.freeze([
  'cardId', 'cardRev', 'candidateId', 'handoffId', 'projectId', 'path', 'route', 'rev',
  'evidenceHash', 'status', 'linkedAt', 'invalidatedAt', 'invalidationReason',
  'ownerActionRequired', 'ownerActionReason',
]);
const PROMO_REQUIRED_KEYS = Object.freeze([
  'candidateId', 'handoffId', 'projectId', 'state', 'cardId', 'cardRev', 'path', 'route',
  'rev', 'evidenceHash', 'ownerSessionId', 'preparedAt', 'updatedAt', 'paused', 'pauseReason',
  'ownerActionRequired', 'ownerActionReason',
]);
const PROMO_ALLOWED_KEYS = new Set([...PROMO_REQUIRED_KEYS, 'verifiedAt', 'invalidationReason', 'retractedAt']);
const PROMO_STATE_SET = new Set(PROMOTION_STATES);
const LINK_STATUS_SET = new Set(['active', 'invalidated']);
const FAULT_CODE_RE = /^[A-Z][A-Z0-9_]{0,63}$/;
const isObj = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const positiveInt = n => Number.isSafeInteger(n) && n > 0;
const matches = (re, v) => typeof v === 'string' && re.test(v);
const isOptInt = v => v === undefined || v === null || Number.isSafeInteger(v);
const isNullish = v => v === undefined || v === null;

export function isSensitiveIdentifier(value) {
  if (typeof value !== 'string') return true;
  if (CANONICAL_MEMENTO_CARD_ID.test(value)) return false;
  return containsSensitive(value);
}

export const isSafeCardId = value => typeof value === 'string'
  && SESSION_ID.test(value) && !isSensitiveIdentifier(value);

export function requireSafeCardId(value) {
  if (!isSafeCardId(value)) throw new BoardError('BAD_ID');
  return value;
}

export const isSafeSessionId = value => typeof value === 'string'
  && SESSION_ID.test(value) && !containsSensitive(value);

export function requireSafeSessionId(value) {
  if (!isSafeSessionId(value)) throw new BoardError('BAD_ID');
  return value;
}

export const isSafeSubjectId = (value, pattern = SESSION_ID) => typeof value === 'string'
  && pattern.test(value) && !isSensitiveIdentifier(value);

export function requireSafeSubjectId(value, pattern = SESSION_ID) {
  if (!isSafeSubjectId(value, pattern)) throw new BoardError('BAD_ID');
  return value;
}

export const isSafeEventToken = value => typeof value === 'string'
  && SAFE_TOKEN_ID.test(value) && !containsSensitive(value);

export function sanitizeFaultCode(code, fallback = 'RETRACTION_FAULT') {
  if (typeof code === 'string' && FAULT_CODE_RE.test(code) && !containsSensitive(code)) {
    return code;
  }
  return fallback;
}

export function hasExactKeys(obj, keys) {
  return isObj(obj) && Object.keys(obj).length === keys.length && keys.every(k => Object.hasOwn(obj, k));
}

export function hasOnlyAllowedKeys(obj, requiredKeys, allowedSet) {
  if (!isObj(obj)) return false;
  return requiredKeys.every(k => Object.hasOwn(obj, k))
    && Object.keys(obj).every(k => allowedSet.has(k));
}

export function validRouteAndPath(route, path) {
  if (!isObj(route) || typeof path !== 'string') return false;
  try {
    const parsed = parseBoardRoute(path);
    if (!parsed || formatBoardRoute(route) !== path) return false;
    const keys = Object.keys(parsed);
    return Object.keys(route).length === keys.length && keys.every(k => route[k] === parsed[k]);
  } catch (err) {
    if (err instanceof BoardError) return false;
    throw err;
  }
}

export function canonicalLinkEntry(entry) {
  return {
    cardId: entry.cardId, cardRev: entry.cardRev, candidateId: entry.candidateId,
    handoffId: entry.handoffId, projectId: entry.projectId, path: entry.path,
    route: parseBoardRoute(entry.path), rev: entry.rev, evidenceHash: entry.evidenceHash,
    status: entry.status, linkedAt: entry.linkedAt, invalidatedAt: entry.invalidatedAt,
    invalidationReason: entry.invalidationReason, ownerActionRequired: entry.ownerActionRequired,
    ownerActionReason: entry.ownerActionReason,
  };
}

export function validLinkEntry(cardId, entry) {
  if (!isSafeCardId(cardId) || !hasExactKeys(entry, LINK_ENTRY_KEYS)
    || entry.cardId !== cardId || !positiveInt(entry.cardRev)
    || !matches(UUID, entry.candidateId) || !matches(HANDOFF_ID_RE, entry.handoffId)
    || !matches(PROJECT_ID, entry.projectId) || !validRouteAndPath(entry.route, entry.path)
    || !positiveInt(entry.rev) || !matches(HEX_64, entry.evidenceHash)
    || !LINK_STATUS_SET.has(entry.status) || !Number.isSafeInteger(entry.linkedAt)
    || typeof entry.ownerActionRequired !== 'boolean') return false;
  if (entry.status === 'active') {
    return entry.invalidatedAt === null && entry.invalidationReason === null
      && entry.ownerActionRequired === false && entry.ownerActionReason === null;
  }
  return Number.isSafeInteger(entry.invalidatedAt) && RETRACTION_REASON_SET.has(entry.invalidationReason)
    && entry.ownerActionRequired === true && entry.ownerActionReason === OWNER_ACTION_REASON;
}

export function canonicalPromotionEntry(entry) {
  const out = {
    candidateId: entry.candidateId, handoffId: entry.handoffId, projectId: entry.projectId,
    state: entry.state, cardId: entry.cardId, cardRev: entry.cardRev, path: entry.path,
    route: parseBoardRoute(entry.path), rev: entry.rev, evidenceHash: entry.evidenceHash,
    ownerSessionId: entry.ownerSessionId, preparedAt: entry.preparedAt, updatedAt: entry.updatedAt,
    paused: entry.paused, pauseReason: entry.pauseReason,
    ownerActionRequired: entry.ownerActionRequired, ownerActionReason: entry.ownerActionReason,
  };
  if (entry.verifiedAt !== undefined) out.verifiedAt = entry.verifiedAt;
  if (entry.invalidationReason !== undefined) out.invalidationReason = entry.invalidationReason;
  if (entry.retractedAt !== undefined) out.retractedAt = entry.retractedAt;
  return out;
}

export function validPromotionEntry(candidateId, entry) {
  if (!matches(UUID, candidateId) || !hasOnlyAllowedKeys(entry, PROMO_REQUIRED_KEYS, PROMO_ALLOWED_KEYS)
    || entry.candidateId !== candidateId
    || !matches(HANDOFF_ID_RE, entry.handoffId) || !matches(PROJECT_ID, entry.projectId)
    || !PROMO_STATE_SET.has(entry.state) || !validRouteAndPath(entry.route, entry.path)
    || !positiveInt(entry.rev) || !matches(HEX_64, entry.evidenceHash)
    || !isSafeSessionId(entry.ownerSessionId)
    || !Number.isSafeInteger(entry.preparedAt) || !Number.isSafeInteger(entry.updatedAt)
    || typeof entry.paused !== 'boolean'
    || (entry.paused ? !PROMOTION_PAUSE_REASON_SET.has(entry.pauseReason) : entry.pauseReason !== null)
    || typeof entry.ownerActionRequired !== 'boolean'
    || (entry.ownerActionRequired ? entry.ownerActionReason !== OWNER_ACTION_REASON : entry.ownerActionReason !== null)) return false;
  const invOk = entry.state === 'retracted'
    ? RETRACTION_REASON_SET.has(entry.invalidationReason) : isNullish(entry.invalidationReason);
  const verifiedOk = entry.state === 'verified' ? Number.isSafeInteger(entry.verifiedAt)
    : entry.state === 'retracted' ? isOptInt(entry.verifiedAt) : isNullish(entry.verifiedAt);
  const retractedOk = entry.state === 'retracted' ? Number.isSafeInteger(entry.retractedAt) : isNullish(entry.retractedAt);
  if (!invOk || !verifiedOk || !retractedOk) return false;
  if (entry.state === 'prepared') return entry.cardId === null && entry.cardRev === null;
  if (entry.state === 'retracted') {
    return (entry.cardId === null && entry.cardRev === null)
      || (isSafeCardId(entry.cardId) && positiveInt(entry.cardRev));
  }
  return isSafeCardId(entry.cardId) && positiveInt(entry.cardRev);
}
