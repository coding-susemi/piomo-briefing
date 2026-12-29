// Live 10-predicate pre-recommendation verification against board-v1 sources, scope, and Memento state.
import { BoardError, readBoardRecord } from './board-ledger.mjs';
import { activeFeedback, readFeedback } from './feedback-store.mjs';
import { candidateSubjectIds } from './lesson-promotion-steps.mjs';
import { candidatesContradict, normKey, scopesOverlap } from './lesson-scope.mjs';
import { computeDecisionContentHash } from './lesson-source-verify.mjs';
import { readProjectRegistry } from './project-registry.mjs';
import { readReportRevision } from './report-versions.mjs';

const MAX_JSON_BYTES = 2 * 1024 * 1024;
const CLOSED_HELD_REASONS = new Set(['withdrawn', 'cancelled', 'canceled', 'held']);
const RECHECK_STATUSES = new Set(['recheck', 'held', 'dropped', 'retracted', 'revoked', 'archived']);
const isObj = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const positiveInt = n => Number.isSafeInteger(n) && n > 0;
const pad6 = n => String(n).padStart(6, '0');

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

export function validateQueryFilters(query) {
  for (const key of ['component', 'platform', 'scenario']) {
    const value = query?.[key];
    if (value !== undefined && (typeof value !== 'string' || !value.isWellFormed())) {
      throw new BoardError('BAD_QUERY');
    }
  }
}

export function buildInConditionRange(query, condition) {
  validateQueryFilters(query);
  const raw = typeof query?.build === 'string' && query.build.isWellFormed() ? normKey(query.build) : '';
  if (!raw || /[*<>~^=\s]/.test(raw) || /^(?:v?\d+(?:\.\d+)?\.x|all)$/i.test(raw)) return false;
  const queryCond = {
    component: query.component ?? '*',
    platforms: query.platform ? [query.platform] : ['*'],
    versionRange: raw,
    scenario: query.scenario ?? '*',
  };
  if (scopesOverlap(queryCond, condition)) return true;
  const sem = /^v?(\d+\.\d+\.\d+)[-+][A-Za-z0-9._-]+$/.exec(raw);
  if (sem && !/^v?\d+\.\d+\.\d+[-+]/.test(normKey(condition.versionRange))) {
    return scopesOverlap({ ...queryCond, versionRange: sem[1] }, condition);
  }
  return false;
}

export function verifyLiveEvidence(store, candidate, now) {
  const { evidenceRef, projectId, rev } = candidate;
  if (evidenceRef.reportId !== null) {
    try {
      readReportRevision(store, { projectId, reportId: evidenceRef.reportId, rev });
    } catch (err) {
      if (err instanceof BoardError) return false;
      throw err;
    }
  }
  if (evidenceRef.pinId !== null) {
    let feedback;
    try { feedback = readFeedback(store, evidenceRef.evidenceId); }
    catch (err) {
      if (err instanceof BoardError) return false;
      throw err;
    }
    if (!feedback || feedback.projectId !== projectId || !activeFeedback(feedback, now)) return false;
    const pin = feedback.pins.find(p => p.pinId === evidenceRef.pinId);
    if (!pin || pin.status !== 'resolved' || pin.payloadHash !== evidenceRef.contentHash) return false;
    if ((feedback.image.rev ?? feedback.revision) !== rev) return false;
    return Number.isSafeInteger(pin.humanConfirmedAt) && pin.receipt.proven === true
      && pin.receipt.failed !== true && candidate.verifier.receiptId === pin.receipt.deliveryId;
  }
  if (evidenceRef.decisionRef !== null) {
    const id = Number(/^d([1-9]\d*)$/.exec(evidenceRef.evidenceId)?.[1] ?? 0);
    if (!positiveInt(id)) return false;
    const file = `${pad6(id)}.json`;
    let decision, closure, answer, receipt;
    try {
      decision = readStrictJson(store, `decisions/${file}`);
      closure = readBoardRecord(store, `decision-closures/${file}`);
      answer = readStrictJson(store, `answers/${file}`);
      receipt = readStrictJson(store, `receipts/${file}`);
    } catch (err) {
      if (err instanceof BoardError) return false;
      throw err;
    }
    if (!decision || decision.id !== id || decision.projectId !== projectId
      || decision.decisionRef !== evidenceRef.decisionRef || closure !== null || decision.held
      || CLOSED_HELD_REASONS.has(decision.status) || !answer || answer.id !== id || answer.reversed === true
      || !receipt || receipt.id !== id || receipt.proven !== true) return false;
    if ((decision.rev ?? 1) !== rev) return false;
    return computeDecisionContentHash(decision, answer) === evidenceRef.contentHash;
  }
  return false;
}

// Reconciles source integrity during retraction Step (4). Throws BoardError on unreadable/corrupt source.
export function reconcileCandidateSource(store, candidate) {
  readProjectRegistry(store);
  const { evidenceRef, projectId, rev } = candidate;
  if (evidenceRef.pinId !== null) readFeedback(store, evidenceRef.evidenceId);
  if (evidenceRef.decisionRef !== null) {
    const id = Number(/^d([1-9]\d*)$/.exec(evidenceRef.evidenceId)?.[1] ?? 0);
    if (!positiveInt(id)) throw new BoardError('BAD_SOURCE', 500);
    const file = `${pad6(id)}.json`;
    readStrictJson(store, `decisions/${file}`);
    readBoardRecord(store, `decision-closures/${file}`);
    readStrictJson(store, `answers/${file}`);
    readStrictJson(store, `receipts/${file}`);
  }
  if (evidenceRef.reportId !== null) {
    try {
      readReportRevision(store, { projectId, reportId: evidenceRef.reportId, rev });
    } catch (err) {
      if (err instanceof BoardError && (err.code === 'NOT_FOUND' || err.code === 'DELETED')) return;
      throw err;
    }
  }
}

// Evaluates all 10 mandatory pre-recommendation checks on one candidate/link/card tuple.
export function evaluateCandidateEligibility(store, entry, ctx) {
  const { candidate, promo, link, liveCard } = entry;
  const { query, now, access, revokedIds, evictedSet, activeCandidates, usage } = ctx;
  if (!candidate || !promo || !link || !liveCard) return false;
  if (candidate.projectId !== query.projectId || link.projectId !== query.projectId) return false;
  if (access?.canRead && access.canRead(Object.freeze({
    kind: 'lesson_recommendation', projectId: candidate.projectId, rev: candidate.rev,
    candidateId: candidate.candidateId, cardId: link.cardId, route: link.route,
  })) !== true) return false;
  if (normKey(candidate.symptomKey) !== normKey(query.symptomKey)) return false;
  if (!buildInConditionRange(query, candidate.condition)) return false;
  if (liveCard.unreadable || !positiveInt(liveCard.rev)
    || link.cardRev !== liveCard.rev || promo.cardRev !== liveCard.rev) return false;
  if (link.status !== 'active' || link.evidenceHash !== candidate.evidenceRef.contentHash
    || link.rev !== candidate.rev || !verifyLiveEvidence(store, candidate, now)) return false;
  if (candidate.expiresAt !== null && now >= candidate.expiresAt) return false;
  if (liveCard.expiresAt != null && (!Number.isSafeInteger(liveCard.expiresAt) || now >= liveCard.expiresAt)) return false;
  const subjects = [...candidateSubjectIds(candidate), link.cardId];
  if (candidate.state !== 'verified' || promo.state !== 'verified'
    || subjects.some(id => revokedIds.has(id) || evictedSet.has(id))) return false;
  const liveOthers = activeCandidates.filter(o => o.candidateId !== candidate.candidateId
    && o.state !== 'retracted' && !revokedIds.has(o.candidateId) && !evictedSet.has(o.candidateId));
  if (liveOthers.some(o => o.state !== 'superseded' && candidatesContradict(candidate, o))) return false;
  if (liveOthers.some(o => o.supersedesId === candidate.candidateId)) return false;
  if (RECHECK_STATUSES.has(normKey(String(liveCard.status ?? '')))
    || liveCard.recheck === true || liveCard.needsRecheck === true
    || link.ownerActionRequired || promo.ownerActionRequired) return false;
  if ((usage.byCandidate[candidate.candidateId]?.reversed ?? 0) > 0
    || (usage.byCard[link.cardId]?.reversed ?? 0) > 0) return false;
  return true;
}
