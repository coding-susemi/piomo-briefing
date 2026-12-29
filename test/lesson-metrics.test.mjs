import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import {
  COHORT_EVENT_KINDS, COHORT_WINDOW_MS, SAFETY_FAULT_KINDS, SAFETY_PATH, SAFETY_SCHEMA,
  UNAGGREGATED_LABEL, calculateCohortMetrics, evaluateLessonGate, meetsAccuracyThreshold,
  readSafetyState, readSevenDayCohort, recordCohortEvent, recordSafetyFault,
} from '../src/lesson-metrics.mjs';
import { openStore } from '../src/store.mjs';
import { tempDir } from './helpers/temp.mjs';

const T0 = Date.UTC(2026, 11, 1, 0, 0, 0);
const DAY = 86_400_000;

function makeStore(t) {
  const { dir } = tempDir(t, 'lesson-metrics-');
  return { dir, store: openStore(dir) };
}

test('7-day cohort returns null/미집계 when D=0, excludes approvals/feedback, and respects fake clock window', t => {
  const { store } = makeStore(t);
  const empty = readSevenDayCohort(store, T0);
  assert.deepEqual([empty.N, empty.D, empty.rate, empty.label, empty.meetsThreshold], [0, 0, null, UNAGGREGATED_LABEL, false]);
  recordCohortEvent(store, { kind: COHORT_EVENT_KINDS.APPROVAL, itemId: 'ap-1' }, T0 + 1_000);
  recordCohortEvent(store, { kind: COHORT_EVENT_KINDS.FEEDBACK, itemId: 'fb-1' }, T0 + 2_000);
  const excludedOnly = readSevenDayCohort(store, T0 + DAY);
  assert.deepEqual([excludedOnly.N, excludedOnly.D, excludedOnly.rate, excludedOnly.label], [0, 0, null, '미집계']);
  assert.deepEqual([excludedOnly.counts.excludedApproval, excludedOnly.counts.excludedFeedback], [1, 1]);

  const now = T0 + 10 * DAY;
  const events = [
    { kind: COHORT_EVENT_KINDS.INTAKE_SUCCESS, itemId: 'too-old', at: now - COHORT_WINDOW_MS - 1 },
    { kind: COHORT_EVENT_KINDS.INTAKE_SUCCESS, itemId: 'at-edge', at: now - COHORT_WINDOW_MS },
    { kind: COHORT_EVENT_KINDS.INTAKE_SUCCESS, itemId: 'in-1', at: now - 2 * DAY },
    { kind: COHORT_EVENT_KINDS.TRIAGE, itemId: 'tr-1', at: now - DAY },
    { kind: COHORT_EVENT_KINDS.FAILURE, itemId: 'fl-1', at: now - DAY },
    { kind: COHORT_EVENT_KINDS.OMISSION, itemId: 'om-1', at: now - DAY },
    { kind: COHORT_EVENT_KINDS.MANUAL_FIX, itemId: 'mf-1', at: now - DAY },
    { kind: COHORT_EVENT_KINDS.APPROVAL, itemId: 'ap-2', at: now - 100 },
    { kind: COHORT_EVENT_KINDS.FEEDBACK, itemId: 'fb-2', at: now - 100 },
    { kind: COHORT_EVENT_KINDS.INTAKE_SUCCESS, itemId: 'future', at: now + 1 },
  ];
  const cohort = calculateCohortMetrics(events, now);
  assert.deepEqual([cohort.N, cohort.D, cohort.label, cohort.meetsThreshold], [2, 6, '2/6', false]);
  const rolledOut = calculateCohortMetrics(events, now + COHORT_WINDOW_MS + DAY);
  assert.deepEqual([rolledOut.N, rolledOut.D, rolledOut.rate, rolledOut.label], [0, 0, null, '미집계']);
});

test('manual fix lowers N for an admitted item and threshold enforces exact unrounded N * 100 >= D * 95', t => {
  const { store } = makeStore(t);
  for (let i = 1; i <= 20; i++) {
    recordCohortEvent(store, { kind: COHORT_EVENT_KINDS.INTAKE_SUCCESS, itemId: `item-${i}` }, T0 + i);
  }
  const clean = readSevenDayCohort(store, T0 + DAY);
  assert.deepEqual([clean.N, clean.D, clean.rate, clean.meetsThreshold], [20, 20, 100, true]);
  recordCohortEvent(store, { kind: COHORT_EVENT_KINDS.MANUAL_FIX, itemId: 'item-1' }, T0 + 1000);
  const oneFix = readSevenDayCohort(store, T0 + DAY);
  assert.deepEqual([oneFix.N, oneFix.D, oneFix.rate, oneFix.meetsThreshold], [19, 20, 95, true]);
  recordCohortEvent(store, { kind: COHORT_EVENT_KINDS.MANUAL_FIX, itemId: 'item-2' }, T0 + 1001);
  const twoFixes = readSevenDayCohort(store, T0 + DAY);
  assert.deepEqual([twoFixes.N, twoFixes.D, twoFixes.rate, twoFixes.meetsThreshold], [18, 20, 90, false]);

  // Exact unrounded integer boundary cases where floating-point rounding to 95% must STILL fail.
  assert.equal(meetsAccuracyThreshold(18, 19), false);
  assert.equal(meetsAccuracyThreshold(19, 20), true);
  assert.equal(meetsAccuracyThreshold(189, 200), false);
  assert.equal(meetsAccuracyThreshold(190, 200), true);
  assert.equal(meetsAccuracyThreshold(949, 1000), false);
  assert.equal(meetsAccuracyThreshold(950, 1000), true);
  assert.equal(meetsAccuracyThreshold(0, 0), false);
});

test('any 1 bad_promotion, leak, or retraction_fault at 99% halts safety.json and never auto-clears', t => {
  const secretId = 'ghp_NeverWriteSecretsIntoSafetyJson1234';
  for (const kind of Object.values(SAFETY_FAULT_KINDS)) {
    const { store } = makeStore(t);
    for (let i = 1; i <= 99; i++) {
      recordCohortEvent(store, { kind: COHORT_EVENT_KINDS.INTAKE_SUCCESS, itemId: `ok-${i}` }, T0 + i);
    }
    recordCohortEvent(store, { kind: COHORT_EVENT_KINDS.TRIAGE, itemId: 'tr-100' }, T0 + 100);
    const before = evaluateLessonGate(store, T0 + DAY);
    assert.deepEqual([before.cohort.N, before.cohort.D, before.cohort.rate, before.halted, before.promotionAllowed], [
      99, 100, 99, false, true,
    ]);
    const tripped = recordSafetyFault(store, { kind, eventId: secretId, code: 'FAULT_1' }, T0 + DAY + 1);
    assert.deepEqual([tripped.halted, tripped.faultCount, tripped.faults[0].kind], [true, 1, kind]);
    assert.match(tripped.faults[0].eventId, /^redacted-[0-9a-f]{12}$/);
    const rawSafety = store.readText(SAFETY_PATH);
    assert.equal(rawSafety.includes(secretId), false);
    const after = evaluateLessonGate(store, T0 + DAY + 2);
    assert.deepEqual([after.cohort.rate, after.halted, after.promotionAllowed, after.reason], [
      99, true, false, 'SAFETY_FAULT',
    ]);
    // Advance fake clock 30 days and feed 100% clean cohort: breaker MUST NOT auto-recover or auto-clear.
    const later = T0 + 30 * DAY;
    for (let i = 1; i <= 25; i++) {
      recordCohortEvent(store, { kind: COHORT_EVENT_KINDS.INTAKE_SUCCESS, itemId: `fresh-${i}` }, later - i);
    }
    const stillHalted = evaluateLessonGate(store, later);
    assert.deepEqual([stillHalted.cohort.rate, stillHalted.halted, stillHalted.promotionAllowed], [100, true, false]);
    assert.equal(readSafetyState(openStore(store.root)).faultCount, 1);
  }
});

test('corrupted, malformed, tampered, oversized, or unreadable safety.json fails closed and refuses silent overwrite', t => {
  const badPayloads = [
    ['truncated-json', '{"schema":', 'corrupt'],
    ['empty-file', '', 'corrupt'],
    ['array-json', '[]', 'malformed'],
    ['missing-schema', JSON.stringify({ halted: false }), 'malformed'],
    ['tampered-halted-false-with-fault', JSON.stringify({
      schema: SAFETY_SCHEMA,
      halted: false,
      faultCount: 1,
      haltedAt: null,
      faults: [{
        faultId: randomUUID(), kind: SAFETY_FAULT_KINDS.LEAK, eventId: 'evt-1',
        projectId: null, candidateId: null, code: null, at: T0,
      }],
    }), 'malformed'],
    ['oversized', `${' '.repeat(260 * 1024)}{}`, 'unreadable'],
  ];
  for (const [, content, expectedStatus] of badPayloads) {
    const { store } = makeStore(t);
    recordCohortEvent(store, { kind: COHORT_EVENT_KINDS.INTAKE_SUCCESS, itemId: 'ok-1' }, T0);
    store.replace(SAFETY_PATH, content);
    const state = readSafetyState(store);
    assert.deepEqual([state.halted, state.status], [true, expectedStatus]);
    const gate = evaluateLessonGate(store, T0 + 100);
    assert.deepEqual([gate.halted, gate.promotionAllowed], [true, false]);
    assert.throws(() => recordSafetyFault(store, { kind: SAFETY_FAULT_KINDS.LEAK, eventId: 'evt-x' }, T0 + 200), {
      code: 'SAFETY_CORRUPT', status: 500,
    });
    assert.equal(store.readText(SAFETY_PATH), content);
  }

  // Unreadable via directory collision (EISDIR on Windows/POSIX) AND via fs EACCES error.
  const { dir, store } = makeStore(t);
  fs.mkdirSync(join(dir, SAFETY_PATH), { recursive: true });
  const dirState = readSafetyState(store);
  assert.deepEqual([dirState.halted, dirState.status], [true, 'unreadable']);

  const deniedStore = openStore(dir, {
    fs: {
      ...fs,
      openSync() { throw Object.assign(new Error('permission denied'), { code: 'EACCES' }); },
    },
    sleep: () => {},
  });
  const eaccesState = readSafetyState(deniedStore);
  assert.deepEqual([eaccesState.halted, eaccesState.status], [true, 'unreadable']);
});
