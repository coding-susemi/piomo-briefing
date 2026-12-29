// 7-day lesson intake cohort metrics and promotion gate combining cohort + safety.json breaker.
import { BoardError, PROJECT_ID, readBoardRecord, replaceBoardRecord, withBoardLock } from './board-ledger.mjs';
import {
  SAFETY_FAULT_KINDS, SAFETY_PATH, SAFETY_SCHEMA, readSafetyState, recordSafetyFault,
} from './lesson-safety.mjs';
import { SAFE_TOKEN_ID } from './lesson-scope.mjs';

export { SAFETY_FAULT_KINDS, SAFETY_PATH, SAFETY_SCHEMA, readSafetyState, recordSafetyFault };

export const COHORT_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
export const UNAGGREGATED_LABEL = '미집계';
const COHORT_PATH = 'board-v1/lessons/cohort-events.json';
const COHORT_SCHEMA = 'briefing.lesson-cohort/1';
const THRESHOLD_NUM = 95n;
const THRESHOLD_DEN = 100n;

export const COHORT_EVENT_KINDS = Object.freeze({
  INTAKE_SUCCESS: 'intake_success',
  TRIAGE: 'triage',
  FAILURE: 'failure',
  OMISSION: 'omission',
  MANUAL_FIX: 'manual_fix',
  APPROVAL: 'approval',
  FEEDBACK: 'feedback',
});

const COHORT_KIND_SET = new Set(Object.values(COHORT_EVENT_KINDS));
const isObj = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const nonNegInt = n => Number.isSafeInteger(n) && n >= 0;

// Exact integer inequality N * 100 >= D * 95 with zero floating-point rounding.
export function meetsAccuracyThreshold(numerator, denominator) {
  if (!nonNegInt(numerator) || !nonNegInt(denominator) || numerator > denominator) {
    throw new BoardError('BAD_COHORT');
  }
  if (denominator === 0) return false;
  return BigInt(numerator) * THRESHOLD_DEN >= BigInt(denominator) * THRESHOLD_NUM;
}

function validCohortEvent(entry) {
  return isObj(entry)
    && COHORT_KIND_SET.has(entry.kind)
    && Number.isSafeInteger(entry.at)
    && (entry.itemId == null || (typeof entry.itemId === 'string' && SAFE_TOKEN_ID.test(entry.itemId)))
    && (entry.projectId == null || (typeof entry.projectId === 'string' && PROJECT_ID.test(entry.projectId)));
}

// Intake denominator D includes clean intake + triage / failures / omissions / manual fixes
// and excludes approvals / feedback. D === 0 yields rate: null ('미집계').
export function calculateCohortMetrics(events, now = Date.now()) {
  if (!Number.isSafeInteger(now)) throw new BoardError('BAD_TIME');
  if (!Array.isArray(events)) throw new BoardError('BAD_COHORT');
  const windowStart = now - COHORT_WINDOW_MS;
  const items = new Map();
  const counts = {
    intakeSuccess: 0, triage: 0, failure: 0, omission: 0, manualFix: 0,
    excludedApproval: 0, excludedFeedback: 0,
  };
  for (const [index, event] of events.entries()) {
    if (!validCohortEvent(event)) throw new BoardError('BAD_COHORT_EVENT');
    if (event.at < windowStart || event.at > now) continue;
    const key = event.itemId == null ? `anon:${index}` : `item:${event.itemId}`;
    switch (event.kind) {
      case COHORT_EVENT_KINDS.INTAKE_SUCCESS:
        counts.intakeSuccess++;
        if (!items.has(key)) items.set(key, { clean: true });
        break;
      case COHORT_EVENT_KINDS.TRIAGE:
        counts.triage++;
        items.set(key, { clean: false });
        break;
      case COHORT_EVENT_KINDS.FAILURE:
        counts.failure++;
        items.set(key, { clean: false });
        break;
      case COHORT_EVENT_KINDS.OMISSION:
        counts.omission++;
        items.set(key, { clean: false });
        break;
      case COHORT_EVENT_KINDS.MANUAL_FIX:
        counts.manualFix++;
        items.set(key, { clean: false });
        break;
      case COHORT_EVENT_KINDS.APPROVAL:
        counts.excludedApproval++;
        break;
      case COHORT_EVENT_KINDS.FEEDBACK:
        counts.excludedFeedback++;
        break;
      default:
        throw new BoardError('BAD_COHORT_EVENT');
    }
  }
  const D = items.size;
  let N = 0;
  for (const item of items.values()) if (item.clean) N++;
  const rate = D === 0 ? null : (N * 100) / D;
  const label = D === 0 ? UNAGGREGATED_LABEL : `${N}/${D}`;
  return Object.freeze({
    windowDays: 7, windowStart, windowEnd: now, N, D, numerator: N, denominator: D,
    rate, label, meetsThreshold: meetsAccuracyThreshold(N, D), counts: Object.freeze(counts),
  });
}

function readCohortRecord(store) {
  const data = readBoardRecord(store, COHORT_PATH);
  if (data === null) return { schema: COHORT_SCHEMA, events: [] };
  if (data.schema !== COHORT_SCHEMA || !Array.isArray(data.events) || !data.events.every(validCohortEvent)) {
    throw new BoardError('IO_ERROR', 500);
  }
  return data;
}

export function readCohortEvents(store) {
  return readCohortRecord(store).events;
}

export function recordCohortEvent(store, event, now = Date.now()) {
  if (!isObj(event)) throw new BoardError('BAD_COHORT_EVENT');
  const at = event.at ?? now;
  const entry = {
    kind: event.kind,
    itemId: event.itemId == null ? null : event.itemId,
    projectId: event.projectId == null ? null : event.projectId,
    at,
  };
  if (!validCohortEvent(entry)) throw new BoardError('BAD_COHORT_EVENT');
  return withBoardLock(store, () => {
    const ledger = readCohortRecord(store);
    ledger.events.push(entry);
    replaceBoardRecord(store, COHORT_PATH, ledger);
    return entry;
  });
}

export function readSevenDayCohort(store, now = Date.now()) {
  return calculateCohortMetrics(readCohortEvents(store), now);
}

export function evaluateLessonGate(store, now = Date.now()) {
  const cohort = readSevenDayCohort(store, now);
  const safety = readSafetyState(store);
  const reason = safety.halted
    ? safety.reason
    : cohort.D === 0
      ? 'NO_DATA'
      : cohort.meetsThreshold
        ? 'OK'
        : 'BELOW_THRESHOLD';
  return Object.freeze({
    cohort, safety, halted: safety.halted,
    promotionAllowed: !safety.halted && cohort.meetsThreshold, reason,
  });
}
