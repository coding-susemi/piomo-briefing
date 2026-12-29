// Persistence for lesson revocations, index generation/status, and Usage(shown|cited|applied|reversed).
import {
  BoardError, PROJECT_ID, SESSION_ID, UUID, boardEntries, readBoardRecord,
  replaceBoardRecord, requireId, withBoardLock,
} from './board-ledger.mjs';
import { sanitizeEventId } from './lesson-candidate-guard.mjs';
import {
  RETRACTION_REASONS, RETRACTION_REASON_SET, hasExactKeys, isSafeCardId, isSafeEventToken,
  isSafeSessionId, isSafeSubjectId, requireSafeCardId, requireSafeSessionId, requireSafeSubjectId,
} from './lesson-ledger-guard.mjs';
import { updateCandidateStateUnlocked } from './lesson-links.mjs';
import { SAFE_TOKEN_ID } from './lesson-scope.mjs';

export { RETRACTION_REASONS };
export const REVOCATIONS_DIR = 'board-v1/revocations';
export const REVOCATION_SCHEMA = 'briefing.lesson-revocation/1';
export const INDEX_STATE_PATH = 'board-v1/lessons/index-state.json';
export const INDEX_STATE_SCHEMA = 'briefing.lesson-index-state/1';
export const USAGE_PATH = 'board-v1/lessons/usage.json';
export const USAGE_SCHEMA = 'briefing.lesson-usage/1';

export const INDEX_STATUS = Object.freeze({ INDEXING: 'INDEXING', READY: 'READY' });
export const USAGE_KINDS = Object.freeze({
  SHOWN: 'shown',
  CITED: 'cited',
  APPLIED: 'applied',
  REVERSED: 'reversed',
});

const REVOCATION_KEYS = Object.freeze(['schema', 'subjectId', 'reason', 'projectId', 'eventId', 'relatedIds', 'retractedAt']);
const INDEX_STATE_KEYS = Object.freeze(['schema', 'status', 'gen', 'indexedAt', 'evictedIds']);
const USAGE_TOP_KEYS = Object.freeze(['schema', 'events']);
const USAGE_ENTRY_KEYS = Object.freeze(['candidateId', 'cardId', 'projectId', 'kind', 'sessionId', 'at']);
const INDEX_STATUS_SET = new Set(Object.values(INDEX_STATUS));
const USAGE_KIND_SET = new Set(Object.values(USAGE_KINDS));
const isObj = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const nonNegInt = n => Number.isSafeInteger(n) && n >= 0;
const matches = (re, v) => typeof v === 'string' && re.test(v);

export const revocationPath = subjectId => `${REVOCATIONS_DIR}/${requireSafeSubjectId(subjectId, SESSION_ID)}.json`;

function validRevocation(raw, expectedSubjectId) {
  return hasExactKeys(raw, REVOCATION_KEYS) && raw.schema === REVOCATION_SCHEMA
    && raw.subjectId === expectedSubjectId && isSafeSubjectId(raw.subjectId, SESSION_ID)
    && RETRACTION_REASON_SET.has(raw.reason)
    && (raw.projectId === null || matches(PROJECT_ID, raw.projectId))
    && isSafeEventToken(raw.eventId)
    && Array.isArray(raw.relatedIds) && raw.relatedIds.every(id => isSafeSubjectId(id, SAFE_TOKEN_ID))
    && Number.isSafeInteger(raw.retractedAt);
}

export function readRevocation(store, subjectId) {
  const id = requireSafeSubjectId(subjectId, SESSION_ID);
  const raw = readBoardRecord(store, revocationPath(id));
  if (raw === null) return null;
  if (!validRevocation(raw, id)) throw new BoardError('IO_ERROR', 500);
  return Object.freeze({
    schema: REVOCATION_SCHEMA, subjectId: raw.subjectId, reason: raw.reason,
    projectId: raw.projectId, eventId: raw.eventId,
    relatedIds: Object.freeze([...raw.relatedIds]), retractedAt: raw.retractedAt,
  });
}

export function listRevocations(store) {
  const records = [];
  for (const name of boardEntries(store, REVOCATIONS_DIR)) {
    if (!name.endsWith('.json')) continue;
    const subjectId = name.slice(0, -5);
    if (!isSafeSubjectId(subjectId, SESSION_ID)) throw new BoardError('IO_ERROR', 500);
    const rec = readRevocation(store, subjectId);
    if (rec) records.push(rec);
  }
  return Object.freeze(records.sort((a, b) => a.retractedAt - b.retractedAt || a.subjectId.localeCompare(b.subjectId)));
}

export function collectRevokedIds(store) {
  const ids = new Set();
  for (const rec of listRevocations(store)) {
    ids.add(rec.subjectId);
    for (const rel of rec.relatedIds) ids.add(rel);
  }
  return ids;
}

// Fail-closed: unreadable or corrupted revocations treat subjects as revoked.
export function isSubjectRevoked(store, ids) {
  let revoked;
  try {
    revoked = collectRevokedIds(store);
  } catch (err) {
    if (err instanceof BoardError) return true;
    throw err;
  }
  return ids.some(id => typeof id === 'string' && revoked.has(id));
}

export function readIndexState(store) {
  const raw = readBoardRecord(store, INDEX_STATE_PATH);
  if (raw === null) {
    return Object.freeze({
      schema: INDEX_STATE_SCHEMA,
      status: INDEX_STATUS.INDEXING,
      gen: 0,
      indexedAt: null,
      evictedIds: Object.freeze([]),
    });
  }
  if (!hasExactKeys(raw, INDEX_STATE_KEYS) || raw.schema !== INDEX_STATE_SCHEMA
    || !INDEX_STATUS_SET.has(raw.status) || !nonNegInt(raw.gen)
    || (raw.indexedAt !== null && !Number.isSafeInteger(raw.indexedAt))
    || !Array.isArray(raw.evictedIds) || !raw.evictedIds.every(id => isSafeSubjectId(id, SAFE_TOKEN_ID))) {
    throw new BoardError('IO_ERROR', 500);
  }
  return Object.freeze({
    schema: INDEX_STATE_SCHEMA, status: raw.status, gen: raw.gen,
    indexedAt: raw.indexedAt, evictedIds: Object.freeze([...raw.evictedIds]),
  });
}

export function setIndexStatus(store, status, now = Date.now()) {
  if (!INDEX_STATUS_SET.has(status)) throw new BoardError('BAD_STATE');
  if (!Number.isSafeInteger(now)) throw new BoardError('BAD_TIME');
  return withBoardLock(store, () => {
    const current = readIndexState(store);
    const next = {
      schema: INDEX_STATE_SCHEMA,
      status,
      gen: current.gen + 1,
      indexedAt: status === INDEX_STATUS.READY ? now : current.indexedAt,
      evictedIds: [...current.evictedIds],
    };
    replaceBoardRecord(store, INDEX_STATE_PATH, next);
    return Object.freeze({ ...next, evictedIds: Object.freeze([...next.evictedIds]) });
  });
}

// Retraction-first Step (1) + Step (2): write revocations/<subjectId>.json, evict immediately, bump index gen.
export function commitRevocationAndBumpGen(store, input, now = Date.now()) {
  const subjectId = requireSafeSubjectId(input?.subjectId, SESSION_ID);
  if (!RETRACTION_REASON_SET.has(input?.reason)) throw new BoardError('BAD_RETRACTION_REASON');
  if (!Number.isSafeInteger(now)) throw new BoardError('BAD_TIME');
  const projectId = input.projectId == null ? null : requireId(input.projectId, PROJECT_ID);
  const eventId = sanitizeEventId(input.eventId ?? `retract-${subjectId}-${now}`);
  if (input.relatedIds !== undefined && !Array.isArray(input.relatedIds)) throw new BoardError('BAD_ID');
  const extraRelated = (input.relatedIds ?? []).map(id => requireSafeSubjectId(id, SAFE_TOKEN_ID));
  const relatedIds = [...new Set([subjectId, ...extraRelated])];
  const candidateIds = [...new Set((input.candidateIds ?? []).filter(id => matches(UUID, id)))];
  return withBoardLock(store, () => {
    const revocation = {
      schema: REVOCATION_SCHEMA,
      subjectId,
      reason: input.reason,
      projectId,
      eventId,
      relatedIds,
      retractedAt: now,
    };
    replaceBoardRecord(store, revocationPath(subjectId), revocation);
    for (const candidateId of candidateIds) updateCandidateStateUnlocked(store, candidateId, 'retracted');
    const current = readIndexState(store);
    const evictedIds = [...new Set([...current.evictedIds, ...relatedIds])];
    const nextIndex = {
      schema: INDEX_STATE_SCHEMA,
      status: current.status,
      gen: current.gen + 1,
      indexedAt: current.indexedAt,
      evictedIds,
    };
    replaceBoardRecord(store, INDEX_STATE_PATH, nextIndex);
    return Object.freeze({
      revocation: Object.freeze({ ...revocation, relatedIds: Object.freeze([...relatedIds]) }),
      indexState: Object.freeze({ ...nextIndex, evictedIds: Object.freeze([...evictedIds]) }),
    });
  });
}

export function bumpIndexGenBestEffort(store) {
  try {
    return withBoardLock(store, () => {
      const current = readIndexState(store);
      const next = {
        schema: INDEX_STATE_SCHEMA,
        status: current.status,
        gen: current.gen + 1,
        indexedAt: current.indexedAt,
        evictedIds: [...current.evictedIds],
      };
      replaceBoardRecord(store, INDEX_STATE_PATH, next);
      return next.gen;
    });
  } catch (err) {
    if (!(err instanceof Error)) throw err;
    return null;
  }
}

function canonicalUsageEvent(entry) {
  return {
    candidateId: entry.candidateId, cardId: entry.cardId, projectId: entry.projectId,
    kind: entry.kind, sessionId: entry.sessionId, at: entry.at,
  };
}

function validUsageEvent(entry) {
  return hasExactKeys(entry, USAGE_ENTRY_KEYS) && matches(UUID, entry.candidateId)
    && isSafeCardId(entry.cardId) && matches(PROJECT_ID, entry.projectId)
    && USAGE_KIND_SET.has(entry.kind)
    && (entry.sessionId === null || isSafeSessionId(entry.sessionId))
    && Number.isSafeInteger(entry.at);
}

function readUsageLedger(store) {
  const raw = readBoardRecord(store, USAGE_PATH);
  if (raw === null) return { schema: USAGE_SCHEMA, events: [] };
  if (!hasExactKeys(raw, USAGE_TOP_KEYS) || raw.schema !== USAGE_SCHEMA
    || !Array.isArray(raw.events) || !raw.events.every(validUsageEvent)) {
    throw new BoardError('IO_ERROR', 500);
  }
  return { schema: USAGE_SCHEMA, events: raw.events.map(canonicalUsageEvent) };
}

const emptyCounts = () => ({ shown: 0, cited: 0, applied: 0, reversed: 0 });

export function recordLessonUsage(store, input, now = Date.now()) {
  if (!isObj(input) || !USAGE_KIND_SET.has(input.kind)) throw new BoardError('BAD_USAGE');
  if (!Number.isSafeInteger(now)) throw new BoardError('BAD_TIME');
  const entry = {
    candidateId: requireId(input.candidateId, UUID),
    cardId: requireSafeCardId(input.cardId),
    projectId: requireId(input.projectId, PROJECT_ID),
    kind: input.kind,
    sessionId: input.sessionId == null ? null : requireSafeSessionId(input.sessionId),
    at: now,
  };
  return withBoardLock(store, () => {
    const ledger = readUsageLedger(store);
    const next = { schema: USAGE_SCHEMA, events: [...ledger.events.map(canonicalUsageEvent), entry] };
    replaceBoardRecord(store, USAGE_PATH, next);
    return Object.freeze({ ...entry });
  });
}

export function readLessonUsage(store, filter = {}) {
  if (filter.projectId !== undefined) requireId(filter.projectId, PROJECT_ID);
  if (filter.candidateId !== undefined) requireId(filter.candidateId, UUID);
  if (filter.cardId !== undefined) requireSafeCardId(filter.cardId);
  if (filter.kind !== undefined && !USAGE_KIND_SET.has(filter.kind)) throw new BoardError('BAD_USAGE');
  const events = readUsageLedger(store).events.filter(e => (filter.projectId === undefined || e.projectId === filter.projectId)
    && (filter.candidateId === undefined || e.candidateId === filter.candidateId)
    && (filter.cardId === undefined || e.cardId === filter.cardId)
    && (filter.kind === undefined || e.kind === filter.kind));
  const totals = emptyCounts();
  const byCard = {};
  const byCandidate = {};
  for (const e of events) {
    totals[e.kind]++;
    byCard[e.cardId] ??= emptyCounts();
    byCard[e.cardId][e.kind]++;
    byCandidate[e.candidateId] ??= emptyCounts();
    byCandidate[e.candidateId][e.kind]++;
  }
  return Object.freeze({
    events: Object.freeze(events.map(e => Object.freeze({ ...e }))),
    totals: Object.freeze(totals),
    byCard: Object.freeze(Object.fromEntries(Object.entries(byCard).map(([k, v]) => [k, Object.freeze(v)]))),
    byCandidate: Object.freeze(Object.fromEntries(Object.entries(byCandidate).map(([k, v]) => [k, Object.freeze(v)]))),
  });
}
