// Source verification for lesson candidates against real board-v1 and decision stores.
import { createHash } from 'node:crypto';
import { BoardError, SESSION_ID, UUID, readBoardRecord } from './board-ledger.mjs';
import { activeFeedback, readFeedback } from './feedback-store.mjs';
import { readProjectRegistry, resolveProject } from './project-registry.mjs';
import { readReportRevision } from './report-versions.mjs';
import { EXCLUSION_REASON_CODES } from './lesson-candidate-guard.mjs';
import { SAFE_TOKEN_ID, computeClaimHash, extractAllowlistedClaim } from './lesson-scope.mjs';

const MAX_JSON_BYTES = 2 * 1024 * 1024;
const CLOSED_HELD_REASONS = new Set(['withdrawn', 'cancelled', 'canceled', 'held']);
const UNVERIFIED = EXCLUSION_REASON_CODES.UNVERIFIED_SOURCE;
const HELD = EXCLUSION_REASON_CODES.CANCELLED_OR_HELD;
const isObj = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const pad6 = n => String(n).padStart(6, '0');
const positiveInt = n => Number.isSafeInteger(n) && n > 0;
const fail = (reasonCode, eventId = null) => ({ ok: false, reasonCode, eventId });

export function computeDecisionContentHash(decision, answer) {
  const selectedOption = typeof answer?.option === 'string' ? answer.option : null;
  const optionLabel = selectedOption !== null && isObj(decision?.options)
    ? (decision.options[selectedOption] ?? null) : null;
  const optionClaim = selectedOption !== null && isObj(decision?.lessonClaims)
    ? (decision.lessonClaims[selectedOption] ?? null) : null;
  const tuple = [
    decision?.id ?? null, decision?.projectId ?? null, decision?.decisionRef ?? null,
    decision?.question ?? null, selectedOption, optionLabel,
    answer?.text ?? null, answer?.at ?? null, optionClaim, answer?.lessonClaim ?? null,
  ];
  return createHash('sha256').update(JSON.stringify(tuple)).digest('hex');
}

function readStrictJson(store, rel) {
  try {
    const text = store.readText(rel, { maxBytes: MAX_JSON_BYTES });
    if (text === null) return null;
    const parsed = JSON.parse(text);
    if (!isObj(parsed)) throw new BoardError('IO_ERROR', 500);
    return parsed;
  } catch (err) {
    if (err instanceof BoardError) throw err;
    if (!(err instanceof Error)) throw err;
    throw new BoardError('IO_ERROR', 500);
  }
}

function parseStrictJsonObject(text) {
  if (typeof text !== 'string') return null;
  const trimmed = text.trim();
  if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) return null;
  try {
    const parsed = JSON.parse(trimmed);
    return isObj(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function verifierMatches(claimed, authoritative) {
  return claimed.id === authoritative.id && claimed.kind === authoritative.kind
    && claimed.verifiedAt === authoritative.verifiedAt && claimed.receiptId === authoritative.receiptId;
}

function extractPinClaim(feedback, pin) {
  const parsed = parseStrictJsonObject(pin.text);
  if (!parsed || (parsed.projectId !== undefined && parsed.projectId !== feedback.projectId)) return null;
  try {
    const claim = extractAllowlistedClaim({ ...parsed, projectId: feedback.projectId });
    return { claim, claimHash: computeClaimHash(claim) };
  } catch (err) {
    if (err instanceof BoardError) return null;
    throw err;
  }
}

function extractDecisionClaim(decision, answer) {
  const sources = [];
  if (typeof answer.option === 'string' && isObj(decision.lessonClaims)
    && Object.hasOwn(decision.lessonClaims, answer.option)) {
    if (!isObj(decision.lessonClaims[answer.option])) return null;
    sources.push(decision.lessonClaims[answer.option]);
  }
  if (answer.lessonClaim !== undefined && answer.lessonClaim !== null) {
    if (!isObj(answer.lessonClaim)) return null;
    sources.push(answer.lessonClaim);
  }
  if (sources.length === 0 && typeof answer.text === 'string') {
    const parsed = parseStrictJsonObject(answer.text);
    if (parsed) sources.push(parsed);
  }
  if (sources.length === 0) return null;
  let canonical = null;
  let canonicalHash = null;
  for (const raw of sources) {
    if (raw.projectId !== undefined && raw.projectId !== decision.projectId) return null;
    let claim;
    try { claim = extractAllowlistedClaim({ ...raw, projectId: decision.projectId }); }
    catch (err) {
      if (err instanceof BoardError) return null;
      throw err;
    }
    const hash = computeClaimHash(claim);
    if (canonicalHash !== null && hash !== canonicalHash) return null;
    canonical = claim;
    canonicalHash = hash;
  }
  return { claim: canonical, claimHash: canonicalHash };
}

function findConfirmResolvedEvent(store, feedback, pin) {
  for (let seq = feedback.eventSeq; seq >= 1; seq--) {
    let ev;
    try { ev = readBoardRecord(store, `board-v1/intake/${feedback.feedbackId}/events/${seq}.json`); }
    catch (err) {
      if (err instanceof BoardError) return null;
      throw err;
    }
    if (!ev || ev.eventSeq !== seq || ev.feedbackId !== feedback.feedbackId || ev.pinId !== pin.pinId) continue;
    if (ev.action === 'reopen' || ev.action === 'delete') return null;
    if (ev.action !== 'confirm_resolved') continue;
    if (ev.at !== pin.humanConfirmedAt || ev.pin?.status !== 'resolved'
      || ev.pin?.reopenSeq !== pin.reopenSeq || ev.pin?.humanConfirmedAt !== pin.humanConfirmedAt
      || ev.pin?.receipt?.deliveryId !== pin.receipt.deliveryId
      || ev.pin?.receipt?.proven !== true || ev.pin?.receipt?.failed === true) return null;
    return ev;
  }
  return null;
}

function reportLinksToSource(report, link) {
  if (report === null) return true;
  const { projectId, evidenceReportId, sourceReportId, sourceRev, authRev, envelopeRev } = link;
  if (report.projectId !== projectId || report.reportId !== evidenceReportId
    || report.rev !== authRev || report.rev !== envelopeRev) return false;
  if (sourceReportId != null) {
    return typeof sourceReportId === 'string' && UUID.test(sourceReportId) && sourceReportId === report.reportId;
  }
  return positiveInt(sourceRev) && sourceRev === report.rev;
}

function finalizeVerifiedSource(envelope, auth) {
  const { authSourceEventId, authVerifier, extracted, evidenceId, contentHash, authRev, authBuildId } = auth;
  if (!SAFE_TOKEN_ID.test(authSourceEventId) || !positiveInt(authRev)) return fail(UNVERIFIED);
  if (!extracted) return fail(UNVERIFIED, authSourceEventId);
  const { claimedVerifier, claimedSourceEventId, claimedClaim, evidenceRef, rev } = envelope;
  if (authRev !== rev
    || (claimedVerifier !== null && !verifierMatches(claimedVerifier, authVerifier))
    || (claimedSourceEventId !== null && claimedSourceEventId !== authSourceEventId)
    || (claimedClaim !== null && computeClaimHash(claimedClaim) !== extracted.claimHash)) {
    return fail(UNVERIFIED, authSourceEventId);
  }
  return {
    ok: true,
    record: {
      claim: extracted.claim, claimHash: extracted.claimHash, sourceEventId: authSourceEventId,
      verifier: authVerifier, rev: authRev, buildId: authBuildId,
      evidenceRef: { ...evidenceRef, evidenceId, contentHash },
    },
  };
}

function verifyPinSource(store, submission) {
  const { envelope, rawEvent, project, report, at } = submission;
  const { evidenceRef, projectId, rev, buildId, hasBuildId, claimedVerifier } = envelope;
  if (evidenceRef.pinId === null || evidenceRef.decisionRef !== null) return fail(UNVERIFIED);
  const feedbackId = rawEvent.feedbackId ?? evidenceRef.evidenceId;
  if (typeof feedbackId !== 'string' || !UUID.test(feedbackId) || evidenceRef.evidenceId !== feedbackId) {
    return fail(UNVERIFIED);
  }
  let feedback;
  try { feedback = readFeedback(store, feedbackId); }
  catch (err) {
    if (err instanceof BoardError) return fail(UNVERIFIED);
    throw err;
  }
  if (!feedback || feedback.projectId !== projectId) return fail(UNVERIFIED);
  if (feedback.deletedAt !== null) return fail(HELD);
  if (!activeFeedback(feedback, at)) return fail(UNVERIFIED);
  const pin = feedback.pins.find(p => p.pinId === evidenceRef.pinId);
  if (!pin) return fail(UNVERIFIED);
  if (claimedVerifier !== null) {
    const roundMatch = /-r(\d+)$/.exec(claimedVerifier.receiptId);
    if (roundMatch && Number(roundMatch[1]) < pin.reopenSeq) return fail(HELD);
  }
  if (pin.status !== 'resolved') return fail(pin.reopenSeq > 0 ? HELD : UNVERIFIED);
  if (!Number.isSafeInteger(pin.humanConfirmedAt) || pin.receipt.proven !== true || pin.receipt.failed === true
    || !Number.isSafeInteger(pin.receipt.acknowledgedAt)
    || pin.humanConfirmedAt < pin.receipt.acknowledgedAt || pin.humanConfirmedAt > at) return fail(UNVERIFIED);
  const confirmEvent = findConfirmResolvedEvent(store, feedback, pin);
  if (!confirmEvent) return fail(UNVERIFIED);
  const authRev = feedback.image.rev ?? feedback.revision;
  if (!positiveInt(authRev) || authRev !== rev || !reportLinksToSource(report, {
    projectId, evidenceReportId: evidenceRef.reportId,
    sourceReportId: feedback.reportId, sourceRev: feedback.image.rev, authRev, envelopeRev: rev,
  })) return fail(UNVERIFIED);
  const authBuildId = feedback.image.buildId;
  if (hasBuildId && buildId !== authBuildId) return fail(UNVERIFIED);
  // Pin payloadHash is authoritative; report contentHash is strictly supplemental and never substituted.
  if (evidenceRef.contentHash !== pin.payloadHash) return fail(UNVERIFIED);
  return finalizeVerifiedSource(envelope, {
    authSourceEventId: `${pin.receipt.deliveryId}-e${confirmEvent.eventSeq}`,
    authVerifier: {
      id: project.ownerSessionId, kind: 'owner', verifiedAt: pin.humanConfirmedAt, receiptId: pin.receipt.deliveryId,
    },
    extracted: extractPinClaim(feedback, pin),
    evidenceId: feedback.feedbackId, contentHash: pin.payloadHash, authRev, authBuildId,
  });
}

function verifyDecisionSource(store, submission) {
  const { envelope, rawEvent, project, report, at } = submission;
  const { evidenceRef, projectId, rev, buildId, hasBuildId } = envelope;
  if (evidenceRef.decisionRef === null || evidenceRef.pinId !== null) return fail(UNVERIFIED);
  const idFromEvidence = Number(/^d([1-9]\d*)$/.exec(evidenceRef.evidenceId)?.[1] ?? 0);
  const parsedId = rawEvent.decisionId === undefined ? idFromEvidence : rawEvent.decisionId;
  if (!positiveInt(parsedId) || idFromEvidence !== parsedId) return fail(UNVERIFIED);
  const file = `${pad6(parsedId)}.json`;
  let decision, answer, receipt, closure;
  try {
    decision = readStrictJson(store, `decisions/${file}`);
    closure = readBoardRecord(store, `decision-closures/${file}`);
    answer = readStrictJson(store, `answers/${file}`);
    receipt = readStrictJson(store, `receipts/${file}`);
  } catch (err) {
    if (err instanceof BoardError) return fail(UNVERIFIED);
    throw err;
  }
  if (!decision || decision.id !== parsedId || decision.projectId !== projectId
    || decision.decisionRef !== evidenceRef.decisionRef) return fail(UNVERIFIED);
  if (closure !== null) return fail(CLOSED_HELD_REASONS.has(closure.reason) ? HELD : UNVERIFIED);
  if (decision.held || CLOSED_HELD_REASONS.has(decision.status)) return fail(HELD);
  if (!answer || answer.id !== parsedId || !Number.isSafeInteger(answer.at)) return fail(UNVERIFIED);
  if (answer.option !== undefined && (!isObj(decision.options) || !Object.hasOwn(decision.options, answer.option))) {
    return fail(UNVERIFIED);
  }
  if (answer.reversed === true) return fail(HELD);
  if (!receipt || receipt.id !== parsedId || receipt.proven !== true
    || typeof receipt.sessionId !== 'string' || !SESSION_ID.test(receipt.sessionId)
    || (decision.sessionId !== undefined && receipt.sessionId !== decision.sessionId)
    || !Number.isSafeInteger(receipt.deliveredAt) || receipt.deliveredAt > at
    || receipt.deliveredAt < answer.at) return fail(UNVERIFIED);
  const expectedReceiptId = receipt.receiptId ?? receipt.deliveryId ?? `d${parsedId}`;
  if (typeof expectedReceiptId !== 'string' || !SAFE_TOKEN_ID.test(expectedReceiptId)) return fail(UNVERIFIED);
  const authRev = decision.rev ?? 1;
  if (!positiveInt(authRev) || authRev !== rev || !reportLinksToSource(report, {
    projectId, evidenceReportId: evidenceRef.reportId,
    sourceReportId: decision.reportId, sourceRev: decision.rev, authRev, envelopeRev: rev,
  })) return fail(UNVERIFIED);
  const authBuildId = decision.buildId ?? null;
  if (authBuildId !== null && (typeof authBuildId !== 'string' || !SESSION_ID.test(authBuildId))) return fail(UNVERIFIED);
  if (hasBuildId && buildId !== authBuildId) return fail(UNVERIFIED);
  // Decision/answer content hash is authoritative; report contentHash is strictly supplemental and never substituted.
  const expectedHash = computeDecisionContentHash(decision, answer);
  if (evidenceRef.contentHash !== expectedHash) return fail(UNVERIFIED);
  return finalizeVerifiedSource(envelope, {
    authSourceEventId: `dec-${decision.decisionRef}-${expectedReceiptId}`,
    authVerifier: {
      id: receipt.sessionId, kind: receipt.sessionId === project.ownerSessionId ? 'owner' : 'session',
      verifiedAt: receipt.deliveredAt, receiptId: expectedReceiptId,
    },
    extracted: extractDecisionClaim(decision, answer),
    evidenceId: `d${parsedId}`, contentHash: expectedHash, authRev, authBuildId,
  });
}

export function verifyCandidateSource(store, submission) {
  const { envelope, rawEvent, access, at } = submission;
  if (access?.authorized !== true || typeof access.canRead !== 'function') return fail(UNVERIFIED);
  if (envelope.expiresAt !== null && envelope.expiresAt <= at) return fail(UNVERIFIED);
  let project;
  try { project = resolveProject(readProjectRegistry(store), envelope.projectId); }
  catch (err) {
    if (err instanceof BoardError) return fail(UNVERIFIED);
    throw err;
  }
  const routeContext = Object.freeze({
    kind: rawEvent.eventKind, projectId: envelope.projectId, rev: envelope.rev,
    evidenceRef: Object.freeze({ ...envelope.evidenceRef }),
  });
  if (access.canRead(routeContext) !== true) return fail(UNVERIFIED);
  let report = null;
  if (envelope.evidenceRef.reportId !== null) {
    try {
      report = readReportRevision(store, {
        projectId: envelope.projectId, reportId: envelope.evidenceRef.reportId, rev: envelope.rev,
      });
    } catch (err) {
      if (err instanceof BoardError) return fail(UNVERIFIED);
      throw err;
    }
    if (rawEvent.reportContentHash !== undefined && rawEvent.reportContentHash !== report.contentHash) {
      return fail(UNVERIFIED);
    }
  } else if (rawEvent.reportContentHash !== undefined) return fail(UNVERIFIED);
  switch (rawEvent.eventKind) {
    case 'pin_resolution_verified': return verifyPinSource(store, { envelope, rawEvent, project, report, at });
    case 'decision_verified': return verifyDecisionSource(store, { envelope, rawEvent, project, report, at });
    default: return fail(UNVERIFIED);
  }
}
