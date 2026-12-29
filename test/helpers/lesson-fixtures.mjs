import * as fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import { bindAssignee } from '../../src/assignee-registry.mjs';
import {
  acceptFeedback, applyFeedbackAction, readFeedback, updateFeedbackPin,
} from '../../src/feedback-store.mjs';
import { computeDecisionContentHash } from '../../src/lesson-candidates.mjs';
import { createProject, readProjectRegistry } from '../../src/project-registry.mjs';
import { appendReportRevision } from '../../src/report-versions.mjs';
import { openStore } from '../../src/store.mjs';
import { tempDir } from './temp.mjs';

const PNG_FIXTURE = '84fecfda2b6702dc6015b4307ae048524399b4d6493664f11ecc3fc124a7ce37.png';
export const IMAGE_BYTES = fs.readFileSync(new URL(`../fixtures/board-assets/${PNG_FIXTURE}`, import.meta.url));
export const T0 = Date.UTC(2026, 11, 1, 9, 0, 0);
export const DAY = 86_400_000;
const pad6 = n => String(n).padStart(6, '0');

export const DEFAULT_PIN_CLAIM = Object.freeze({
  symptomKey: 'home.badge_clip',
  condition: Object.freeze({
    component: 'status-badge', platforms: Object.freeze(['win32']), versionRange: '>=1.0.0 <2.0.0', scenario: '360px-mobile',
  }),
  conclusion: 'Set flex-shrink: 0 on status badges to stop clipping.',
  exception: null,
});

export const DEFAULT_DECISION_CLAIM = Object.freeze({
  symptomKey: 'home.compact_row',
  condition: Object.freeze({
    component: 'home-row', platforms: Object.freeze(['win32']), versionRange: '1.x', scenario: 'default',
  }),
  conclusion: 'Render one compact row per project on the home list.',
  exception: null,
});

function buildClaim(base, override) {
  if (!override) return { ...base, condition: { ...base.condition, platforms: [...base.condition.platforms] } };
  return {
    ...base, ...override,
    condition: {
      ...base.condition, ...(override.condition ?? {}),
      platforms: [...(override.condition?.platforms ?? base.condition.platforms)],
    },
  };
}

export function addLessonProject(store, dir, opts = {}) {
  const sessionId = opts.sessionId ?? 'lead';
  const incarnationId = randomUUID();
  const rev0 = readProjectRegistry(store).revision;
  const { projectId } = createProject(store, {
    requestId: randomUUID(), expectedRevision: rev0, name: opts.name ?? 'Board', ownerSessionId: sessionId,
  });
  store.replace(`sessions/${sessionId}/meta.json`, {
    projectId, sessionId, incarnationId, hostPid: process.pid, answerKinds: ['feedback'],
  });
  bindAssignee(store, {
    requestId: randomUUID(), expectedRevision: rev0 + 1, projectId, assigneeSessionId: sessionId, incarnationId,
  });
  const report = appendReportRevision(store, {
    projectId, sourceSessionId: sessionId, sourceReportId: opts.sourceReportId ?? 'daily', incarnationId,
    expectedRev: 0, payload: { title: `${opts.name ?? 'Board'} report` },
  }, T0);
  const access = { authorized: true, canRead: route => route.projectId === projectId };
  return { dir, store, projectId, sessionId, report, access };
}

export function setupLessonProject(t) {
  const { dir } = tempDir(t, 'lesson-candidates-');
  const store = openStore(dir);
  return addLessonProject(store, dir);
}

export function createVerifiedPin(env, opts = {}) {
  const feedbackId = randomUUID();
  const pinId = randomUUID();
  const buildId = opts.buildId === undefined ? 'build-100' : opts.buildId;
  const claim = buildClaim(DEFAULT_PIN_CLAIM, opts.claim);
  acceptFeedback(env.store, {
    projectId: env.projectId, feedbackId, imageBytes: IMAGE_BYTES, redactionReviewed: true,
    redactionBoxes: [], rev: env.report.rev, buildId,
    pins: [{ pinId, x: 0.25, y: 0.5, text: opts.pinText ?? JSON.stringify(claim) }],
  }, T0);
  updateFeedbackPin(env.store, { projectId: env.projectId, feedbackId, pinId }, pin => ({
    action: 'acknowledged', at: T0 + 10, receiptOnly: true,
    pin: { ...pin, receipt: { ...pin.receipt, dispatchedAt: T0 + 5, acknowledgedAt: T0 + 10, proven: true } },
  }));
  const act = (action, expectedRevision, at) => applyFeedbackAction(env.store, {
    projectId: env.projectId, feedbackId, pinId, action, expectedRevision,
  }, at);
  act('in_progress', 1, T0 + 20);
  act('review_requested', 2, T0 + 30);
  act('resolve', 3, T0 + 40);
  if (opts.confirmed !== false) act('confirm_resolved', 4, T0 + 50);
  const feedback = readFeedback(env.store, feedbackId);
  const pin = feedback.pins[0];
  const sourceEventId = `${pin.receipt.deliveryId}-e${feedback.eventSeq}`;
  return { feedbackId, pinId, pin, buildId, act, claim, eventSeq: feedback.eventSeq, sourceEventId };
}

export function makePinEvent(env, verified, overrides = {}) {
  return {
    eventKind: 'pin_resolution_verified',
    sourceEventId: verified.sourceEventId,
    projectId: env.projectId,
    feedbackId: verified.feedbackId,
    ...verified.claim,
    evidenceRef: {
      reportId: env.report.reportId, pinId: verified.pinId, decisionRef: null,
      evidenceId: verified.feedbackId, contentHash: verified.pin.payloadHash,
    },
    rev: env.report.rev,
    buildId: verified.buildId,
    verifier: {
      id: env.sessionId, kind: 'owner', verifiedAt: verified.pin.humanConfirmedAt ?? T0 + 50,
      receiptId: verified.pin.receipt.deliveryId,
    },
    expiresAt: T0 + 30 * DAY,
    supersedesId: null,
    policyVersion: 'policy-v1',
    ...overrides,
  };
}

export function createVerifiedDecision(env, opts = {}) {
  const decisionRef = randomUUID();
  const claim = buildClaim(DEFAULT_DECISION_CLAIM, opts.claim);
  const lessonClaims = opts.withoutLessonClaim ? undefined : (opts.lessonClaims ?? { A: claim });
  const id = env.store.allocDecisionId({
    projectId: env.projectId, decisionRef, question: 'Keep compact rows?',
    options: { A: 'Yes', B: 'No' }, rev: opts.rev ?? 1, buildId: opts.buildId ?? 'build-100',
    ...(lessonClaims ? { lessonClaims } : {}),
    ...(opts.decisionExtra ?? {}),
  });
  const file = `${pad6(id)}.json`;
  const answer = { id, option: 'A', at: T0 + 15, fromSessionId: 'board', ...(opts.answerExtra ?? {}) };
  if (opts.withAnswer !== false) env.store.writeNew(`answers/${file}`, answer);
  const receiptId = opts.receiptId ?? `d${id}`;
  if (opts.withReceipt !== false) {
    env.store.writeNew(`receipts/${file}`, {
      id, sessionId: opts.receiptSessionId ?? env.sessionId, deliveredAt: opts.deliveredAt ?? T0 + 25,
      kind: 'option', mode: 'admit', proven: opts.proven ?? true,
      ...(opts.receiptId ? { receiptId: opts.receiptId } : {}),
    });
  }
  if (opts.closure) env.store.writeNew(`decision-closures/${file}`, { id, reason: opts.closure, at: T0 + 30 });
  const decision = env.store.readRecord(`decisions/${file}`);
  return {
    id, decisionRef, receiptId, sourceEventId: `dec-${decisionRef}-${receiptId}`, claim,
    contentHash: computeDecisionContentHash(decision, answer),
  };
}

export function makeDecisionEvent(env, dec, overrides = {}) {
  return {
    eventKind: 'decision_verified',
    sourceEventId: dec.sourceEventId,
    projectId: env.projectId,
    decisionId: dec.id,
    ...dec.claim,
    evidenceRef: {
      reportId: null, pinId: null, decisionRef: dec.decisionRef, evidenceId: `d${dec.id}`, contentHash: dec.contentHash,
    },
    rev: 1,
    buildId: 'build-100',
    verifier: { id: env.sessionId, kind: 'owner', verifiedAt: T0 + 25, receiptId: dec.receiptId },
    expiresAt: T0 + 30 * DAY,
    supersedesId: null,
    policyVersion: 'policy-v1',
    ...overrides,
  };
}
