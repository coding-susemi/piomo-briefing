// Fail-closed board-v1/safety.json breaker for lesson promotion safety.
// Any 1 bad promotion / leak / retraction fault halts permanently; unreadable/corrupt fails closed.
import { randomUUID } from 'node:crypto';
import {
  BoardError, PROJECT_ID, SESSION_ID, UUID, replaceBoardRecord, requireId, withBoardLock,
} from './board-ledger.mjs';
import { sanitizeEventId } from './lesson-candidate-guard.mjs';
import { SAFE_TOKEN_ID } from './lesson-scope.mjs';

export const SAFETY_PATH = 'board-v1/safety.json';
export const SAFETY_SCHEMA = 'briefing.lesson-safety/1';
const SAFETY_MAX_BYTES = 256 * 1024;

export const SAFETY_FAULT_KINDS = Object.freeze({
  BAD_PROMOTION: 'bad_promotion',
  LEAK: 'leak',
  RETRACTION_FAULT: 'retraction_fault',
});

const FAULT_KIND_SET = new Set(Object.values(SAFETY_FAULT_KINDS));
const isObj = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const nonNegInt = n => Number.isSafeInteger(n) && n >= 0;

const CLEAN_SAFETY = Object.freeze({
  schema: SAFETY_SCHEMA,
  halted: false,
  status: 'ok',
  reason: 'OK',
  faultCount: 0,
  faults: Object.freeze([]),
  haltedAt: null,
});

function failClosedSafety(status, reason) {
  return Object.freeze({
    schema: SAFETY_SCHEMA,
    halted: true,
    status,
    reason,
    faultCount: null,
    faults: Object.freeze([]),
    haltedAt: null,
  });
}

function validFaultEntry(entry) {
  return isObj(entry) && Object.keys(entry).length === 7
    && typeof entry.faultId === 'string' && UUID.test(entry.faultId)
    && FAULT_KIND_SET.has(entry.kind)
    && typeof entry.eventId === 'string' && SAFE_TOKEN_ID.test(entry.eventId)
    && (entry.projectId === null || (typeof entry.projectId === 'string' && PROJECT_ID.test(entry.projectId)))
    && (entry.candidateId === null || (typeof entry.candidateId === 'string' && UUID.test(entry.candidateId)))
    && (entry.code === null || (typeof entry.code === 'string' && SESSION_ID.test(entry.code)))
    && Number.isSafeInteger(entry.at);
}

function parseSafetyRecord(raw) {
  if (!isObj(raw) || Object.keys(raw).length !== 5 || raw.schema !== SAFETY_SCHEMA
    || typeof raw.halted !== 'boolean' || !Array.isArray(raw.faults)
    || !nonNegInt(raw.faultCount) || raw.faultCount !== raw.faults.length
    || !raw.faults.every(validFaultEntry)) return null;
  if (raw.faults.length > 0 && raw.halted !== true) return null;
  if (raw.halted && !Number.isSafeInteger(raw.haltedAt)) return null;
  if (!raw.halted && raw.haltedAt !== null) return null;
  return Object.freeze({
    schema: SAFETY_SCHEMA,
    halted: raw.halted,
    status: raw.halted ? 'fault' : 'ok',
    reason: raw.halted ? 'SAFETY_FAULT' : 'OK',
    faultCount: raw.faultCount,
    faults: Object.freeze(raw.faults.map(f => Object.freeze({ ...f }))),
    haltedAt: raw.haltedAt,
  });
}

// Fail-closed read: unreadable, corrupted, or malformed safety.json always halts.
// No auto-recovery or auto-clear path exists.
export function readSafetyState(store) {
  let rawText;
  try {
    rawText = store.readText(SAFETY_PATH, { maxBytes: SAFETY_MAX_BYTES });
  } catch (err) {
    if (!(err instanceof Error)) throw err;
    return failClosedSafety('unreadable', 'SAFETY_STATE_UNREADABLE');
  }
  if (rawText === null) return CLEAN_SAFETY;
  let parsed;
  try {
    parsed = JSON.parse(rawText);
  } catch (err) {
    if (!(err instanceof SyntaxError)) throw err;
    return failClosedSafety('corrupt', 'SAFETY_STATE_CORRUPT');
  }
  return parseSafetyRecord(parsed) ?? failClosedSafety('malformed', 'SAFETY_STATE_MALFORMED');
}

// Trips board-v1/safety.json permanently on any single bad_promotion / leak / retraction_fault.
// Refuses to overwrite an already corrupted or unreadable safety.json.
export function recordSafetyFault(store, fault, now = Date.now()) {
  if (!isObj(fault) || !FAULT_KIND_SET.has(fault.kind)) throw new BoardError('BAD_FAULT');
  if (!Number.isSafeInteger(now)) throw new BoardError('BAD_TIME');
  const faultId = fault.faultId === undefined ? randomUUID() : requireId(fault.faultId, UUID);
  const eventId = sanitizeEventId(fault.eventId);
  const projectId = fault.projectId == null ? null : requireId(fault.projectId, PROJECT_ID);
  const candidateId = fault.candidateId == null ? null : requireId(fault.candidateId, UUID);
  const code = fault.code == null ? null : requireId(fault.code, SESSION_ID);
  const entry = { faultId, kind: fault.kind, eventId, projectId, candidateId, code, at: now };
  return withBoardLock(store, () => {
    const current = readSafetyState(store);
    if (current.status !== 'ok' && current.status !== 'fault') throw new BoardError('SAFETY_CORRUPT', 500);
    const duplicate = current.faults.some(f => f.faultId === faultId);
    const faults = duplicate ? current.faults.map(f => ({ ...f })) : [...current.faults.map(f => ({ ...f })), entry];
    const next = {
      schema: SAFETY_SCHEMA,
      halted: true,
      faultCount: faults.length,
      faults,
      haltedAt: current.haltedAt ?? now,
    };
    replaceBoardRecord(store, SAFETY_PATH, next);
    return parseSafetyRecord(next);
  });
}
