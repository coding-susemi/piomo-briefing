// Verified lesson candidate store (briefing.lesson-candidate/1):
// 7-code reject logging, dedup, unmerged conflicts, and acyclic supersession.
import {
  BoardError, PROJECT_ID, UUID, boardEntries, readBoardFlags,
  readBoardRecord, replaceBoardRecord, requireId, withBoardLock,
} from './board-ledger.mjs';
import {
  EXCLUSION_REASON_CODES, sanitizeEventId, screenCandidateEvent, screenPersistedCandidate,
} from './lesson-candidate-guard.mjs';
import {
  CANDIDATE_STATES, LESSON_CANDIDATE_SCHEMA, SAFE_TOKEN_ID, buildBaseCandidate,
  candidatesContradict, computeClaimHash, parseCandidateEnvelope, scopesOverlap, validateStoredCandidate,
} from './lesson-scope.mjs';
import { computeDecisionContentHash, verifyCandidateSource } from './lesson-source-verify.mjs';
import { readProjectRegistry, resolveProject } from './project-registry.mjs';

export {
  CANDIDATE_STATES, EXCLUSION_REASON_CODES, LESSON_CANDIDATE_SCHEMA,
  candidatesContradict, computeClaimHash, computeDecisionContentHash,
  sanitizeEventId, scopesOverlap, screenCandidateEvent,
};

const CANDIDATES_DIR = 'board-v1/lessons/candidates';
const REJECT_LOG_PATH = 'board-v1/lessons/reject-log.json';
const REJECT_LOG_SCHEMA = 'briefing.lesson-reject-log/1';
const CANDIDATE_FILE_RE = new RegExp(`^${UUID.source.slice(1, -1)}\\.json$`);
const INACTIVE_FOR_CONFLICT = new Set(['retracted', 'superseded']);
const REASON_SET = new Set(Object.values(EXCLUSION_REASON_CODES));
const STATE_SET = new Set(CANDIDATE_STATES);

const isObj = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const positiveInt = n => Number.isSafeInteger(n) && n > 0;
const candidateFile = id => `${CANDIDATES_DIR}/${requireId(id, UUID)}.json`;

export function readLessonCandidate(store, candidateId) {
  const record = readBoardRecord(store, candidateFile(candidateId));
  return record === null ? null : validateStoredCandidate(record, candidateId);
}

function loadAllCandidates(store) {
  const byId = new Map();
  for (const name of boardEntries(store, CANDIDATES_DIR)) {
    if (!CANDIDATE_FILE_RE.test(name)) continue;
    const id = name.slice(0, -5);
    const record = readLessonCandidate(store, id);
    if (record) byId.set(id, record);
  }
  return byId;
}

export function listLessonCandidates(store, filter = {}) {
  if (filter.projectId !== undefined) requireId(filter.projectId, PROJECT_ID);
  if (filter.state !== undefined && !STATE_SET.has(filter.state)) throw new BoardError('BAD_STATE');
  return [...loadAllCandidates(store).values()]
    .filter(c => (filter.projectId === undefined || c.projectId === filter.projectId)
      && (filter.state === undefined || c.state === filter.state))
    .sort((a, b) => b.verifier.verifiedAt - a.verifier.verifiedAt || a.candidateId.localeCompare(b.candidateId));
}

function readRejectLogRecord(store) {
  const data = readBoardRecord(store, REJECT_LOG_PATH);
  if (data === null) return { schema: REJECT_LOG_SCHEMA, entries: [] };
  if (Object.keys(data).length !== 2 || data.schema !== REJECT_LOG_SCHEMA || !Array.isArray(data.entries)
    || data.entries.some(e => !isObj(e) || Object.keys(e).length !== 2
      || typeof e.eventId !== 'string' || !SAFE_TOKEN_ID.test(e.eventId)
      || !REASON_SET.has(e.reasonCode))) {
    throw new BoardError('IO_ERROR', 500);
  }
  return data;
}

export function readRejectLog(store) {
  return readRejectLogRecord(store).entries;
}

function recordRejectionUnlocked(store, rejection) {
  const log = readRejectLogRecord(store);
  const entry = { eventId: sanitizeEventId(rejection.eventId), reasonCode: rejection.reasonCode };
  log.entries.push(entry);
  replaceBoardRecord(store, REJECT_LOG_PATH, log);
  return { accepted: false, excluded: true, reasonCode: rejection.reasonCode, rejectEntry: entry, candidate: null };
}

function assertAcyclicSupersedes(byId, link) {
  const { candidateId, supersedesId, projectId } = link;
  if (supersedesId === null) return null;
  if (supersedesId === candidateId) throw new BoardError('CYCLIC_SUPERSEDES', 409);
  const target = byId.get(supersedesId);
  if (!target || target.projectId !== projectId) throw new BoardError('BAD_SUPERSEDES', 400);
  const visited = new Set([candidateId]);
  let cursor = supersedesId;
  while (cursor !== null) {
    if (visited.has(cursor)) throw new BoardError('CYCLIC_SUPERSEDES', 409);
    visited.add(cursor);
    cursor = byId.get(cursor)?.supersedesId ?? null;
  }
  return target;
}

export function admitLessonCandidate(store, rawEvent, context = {}) {
  const at = context.now ?? Date.now();
  if (!Number.isSafeInteger(at)) throw new BoardError('BAD_TIME');
  if (!readBoardFlags(store).lessonCandidates) return { accepted: false, disabled: true, candidate: null };
  const screened = screenCandidateEvent(rawEvent);
  if (!screened.ok) {
    return withBoardLock(store, () => {
      if (!readBoardFlags(store).lessonCandidates) return { accepted: false, disabled: true, candidate: null };
      return recordRejectionUnlocked(store, { eventId: screened.safeEventId, reasonCode: screened.reasonCode });
    });
  }
  const envelope = parseCandidateEnvelope(rawEvent);
  if (!envelope) {
    return withBoardLock(store, () => {
      if (!readBoardFlags(store).lessonCandidates) return { accepted: false, disabled: true, candidate: null };
      return recordRejectionUnlocked(store, {
        eventId: screened.safeEventId, reasonCode: EXCLUSION_REASON_CODES.UNVERIFIED_SOURCE,
      });
    });
  }
  return withBoardLock(store, () => {
    if (!readBoardFlags(store).lessonCandidates) return { accepted: false, disabled: true, candidate: null };
    const verified = verifyCandidateSource(store, { envelope, rawEvent, access: context.access, at });
    if (!verified.ok) {
      const rejectId = envelope.claimedSourceEventId ?? verified.eventId ?? screened.safeEventId;
      return recordRejectionUnlocked(store, { eventId: rejectId, reasonCode: verified.reasonCode });
    }
    const baseCandidate = buildBaseCandidate(envelope, verified.record);
    if (!baseCandidate) {
      return recordRejectionUnlocked(store, {
        eventId: verified.record.sourceEventId, reasonCode: EXCLUSION_REASON_CODES.UNVERIFIED_SOURCE,
      });
    }
    const postScreen = screenPersistedCandidate(baseCandidate);
    if (!postScreen.ok) {
      return recordRejectionUnlocked(store, { eventId: postScreen.safeEventId, reasonCode: postScreen.reasonCode });
    }
    const existing = loadAllCandidates(store);
    const duplicate = [...existing.values()].find(c => c.sourceEventId === baseCandidate.sourceEventId
      && c.rev === baseCandidate.rev && c.claimHash === baseCandidate.claimHash);
    if (duplicate) {
      return { accepted: true, duplicate: true, conflict: duplicate.state === 'conflict', candidate: duplicate };
    }
    if (existing.has(baseCandidate.candidateId)) throw new BoardError('CANDIDATE_ID_CONFLICT', 409);
    const superseded = assertAcyclicSupersedes(existing, {
      candidateId: baseCandidate.candidateId,
      supersedesId: baseCandidate.supersedesId,
      projectId: baseCandidate.projectId,
    });
    const conflicts = [...existing.values()].filter(c => c.candidateId !== baseCandidate.supersedesId
      && !INACTIVE_FOR_CONFLICT.has(c.state) && candidatesContradict(c, baseCandidate));
    const candidate = { ...baseCandidate, state: conflicts.length > 0 ? 'conflict' : 'candidate' };
    for (const other of conflicts) {
      if (other.state !== 'conflict') {
        replaceBoardRecord(store, candidateFile(other.candidateId), {
          ...other, revision: other.revision + 1, state: 'conflict',
        });
      }
    }
    if (superseded && !INACTIVE_FOR_CONFLICT.has(superseded.state)) {
      replaceBoardRecord(store, candidateFile(superseded.candidateId), {
        ...superseded, revision: superseded.revision + 1, state: 'superseded',
      });
    }
    replaceBoardRecord(store, candidateFile(candidate.candidateId), candidate);
    return {
      accepted: true, duplicate: false, conflict: conflicts.length > 0,
      conflictingIds: conflicts.map(c => c.candidateId), candidate,
    };
  });
}

export function linkCandidateSupersedes(store, request) {
  const candidateId = requireId(request?.candidateId, UUID);
  const supersedesId = requireId(request?.supersedesId, UUID);
  if (!positiveInt(request?.expectedRevision)) throw new BoardError('BAD_REVISION');
  if (!readBoardFlags(store).lessonCandidates) throw new BoardError('PAUSED', 503);
  return withBoardLock(store, () => {
    if (!readBoardFlags(store).lessonCandidates) throw new BoardError('PAUSED', 503);
    const registry = readProjectRegistry(store);
    const byId = loadAllCandidates(store);
    const current = byId.get(candidateId);
    if (!current) throw new BoardError('NOT_FOUND', 404);
    resolveProject(registry, current.projectId);
    const target = byId.get(supersedesId);
    if (target) resolveProject(registry, target.projectId);
    if (current.revision !== request.expectedRevision) throw new BoardError('STALE', 409);
    const superseded = assertAcyclicSupersedes(byId, { candidateId, supersedesId, projectId: current.projectId });
    const updated = { ...current, revision: current.revision + 1, supersedesId };
    if (superseded && !INACTIVE_FOR_CONFLICT.has(superseded.state)) {
      replaceBoardRecord(store, candidateFile(superseded.candidateId), {
        ...superseded, revision: superseded.revision + 1, state: 'superseded',
      });
    }
    replaceBoardRecord(store, candidateFile(candidateId), updated);
    return updated;
  });
}
