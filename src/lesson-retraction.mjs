// Retraction-first 4-step propagation (reopen / reversal / deletion / revocation / expiry):
// (1) write revocations/<subjectId>.json & evict immediately, (2) bump index gen dropping stale
// in-flight replies, (3) invalidate local board-v1 links & flag Memento card for owner status
// action (never calling cards.setStatus), (4) reconcile source & emit retraction board-event.
// Any fault blocks re-exposure and trips board-v1/safety.json permanently.
import { createHash } from 'node:crypto';
import { recordBoardEvent } from './board-events.mjs';
import { BoardError, PROJECT_ID, SESSION_ID, requireId } from './board-ledger.mjs';
import { formatBoardRoute, parseBoardRoute } from './board-routes.mjs';
import { sanitizeEventId } from './lesson-candidate-guard.mjs';
import { listLessonCandidates } from './lesson-candidates.mjs';
import { requireSafeSubjectId, sanitizeFaultCode } from './lesson-ledger-guard.mjs';
import {
  canonicalCandidateRoute, invalidateLinksAndFlagOwner, readLessonLinks, readLessonPromotions,
} from './lesson-links.mjs';
import { reconcileCandidateSource } from './lesson-live-check.mjs';
import { candidateOwnIds, candidateSubjectIds } from './lesson-promotion-steps.mjs';
import {
  RETRACTION_REASONS, USAGE_KINDS, bumpIndexGenBestEffort, commitRevocationAndBumpGen,
  recordLessonUsage, revocationPath,
} from './lesson-revocations.mjs';
import { SAFETY_FAULT_KINDS, readSafetyState, recordSafetyFault } from './lesson-safety.mjs';
import { containsSensitive } from './redact-patterns.mjs';

const REASON_SET = new Set(Object.values(RETRACTION_REASONS));
const positiveInt = n => Number.isSafeInteger(n) && n > 0;

function makeRetractionEventId(request, subjectId, now) {
  if (request.eventId !== undefined) return sanitizeEventId(requireId(request.eventId, SESSION_ID));
  const direct = `retract-${subjectId}-${now}`;
  if (SESSION_ID.test(direct) && !containsSensitive(direct)) return direct;
  const digest = createHash('sha256').update(subjectId).digest('hex').slice(0, 16);
  return `retract-${digest}-${now}`;
}

function resolveRetractionTargets(store, subjectId, request) {
  const allCandidates = listLessonCandidates(store);
  const promos = readLessonPromotions(store).promotions;
  const links = readLessonLinks(store).links;
  const idSet = new Set([subjectId]);
  const expand = () => {
    let added = false;
    const add = v => { if (typeof v === 'string' && v && !idSet.has(v)) { idSet.add(v); added = true; } };
    for (const c of allCandidates) {
      if (candidateSubjectIds(c).some(id => idSet.has(id))) candidateOwnIds(c).forEach(add);
    }
    for (const p of Object.values(promos)) {
      if (idSet.has(p.candidateId) || idSet.has(p.handoffId) || (p.cardId && idSet.has(p.cardId))) {
        add(p.candidateId); add(p.handoffId); if (p.cardId) add(p.cardId);
      }
    }
    for (const l of Object.values(links)) {
      if (idSet.has(l.cardId) || idSet.has(l.candidateId) || idSet.has(l.handoffId)) {
        add(l.cardId); add(l.candidateId); add(l.handoffId);
      }
    }
    return added;
  };
  while (expand()) { /* converge transitively linked IDs */ }
  const matchedCandidates = allCandidates.filter(c => idSet.has(c.candidateId));
  const matchedLinks = Object.values(links).filter(l => idSet.has(l.cardId) || idSet.has(l.candidateId));
  const anchor = matchedLinks[0] ?? matchedCandidates[0] ?? null;
  const projectId = request.projectId ?? anchor?.projectId ?? null;
  const eventPath = request.path ?? anchor?.path
    ?? (anchor ? canonicalCandidateRoute(anchor).path : null)
    ?? (projectId ? formatBoardRoute({ kind: 'project', projectId }) : null);
  const eventRev = request.rev ?? parseBoardRoute(eventPath)?.rev ?? anchor?.rev ?? 1;
  return { relatedIds: [...idSet], matchedCandidates, matchedLinks, projectId, eventRev, eventPath };
}

function tripRetractionSafety(store, info, now) {
  try {
    return recordSafetyFault(store, {
      kind: SAFETY_FAULT_KINDS.RETRACTION_FAULT,
      eventId: info.eventId,
      projectId: info.projectId,
      candidateId: info.candidateId,
      code: info.code,
    }, now);
  } catch (err) {
    if (err instanceof BoardError) return readSafetyState(store);
    throw err;
  }
}

export function retractLesson(store, request, deps = {}) {
  const subjectId = requireSafeSubjectId(request?.subjectId, SESSION_ID);
  const reason = request?.reason;
  if (!REASON_SET.has(reason)) throw new BoardError('BAD_RETRACTION_REASON');
  const now = deps.now ?? Date.now();
  if (!Number.isSafeInteger(now)) throw new BoardError('BAD_TIME');
  if (request.projectId !== undefined) requireId(request.projectId, PROJECT_ID);
  if (request.rev !== undefined && !positiveInt(request.rev)) throw new BoardError('BAD_REVISION');
  const eventId = makeRetractionEventId(request, subjectId, now);
  const state = {
    step: 'resolve', revocationWritten: false, genBumped: false, linksInvalidated: false,
    sourceReconciled: false, eventEmitted: false, gen: null, flaggedCards: Object.freeze([]),
    projectId: request.projectId ?? null, candidateId: null,
  };
  try {
    const targets = resolveRetractionTargets(store, subjectId, request);
    state.projectId = targets.projectId;
    state.candidateId = targets.matchedCandidates[0]?.candidateId ?? null;
    state.step = 'revocation_and_gen';
    const committed = commitRevocationAndBumpGen(store, {
      subjectId, reason, projectId: targets.projectId, eventId,
      relatedIds: targets.relatedIds, candidateIds: targets.matchedCandidates.map(c => c.candidateId),
    }, now);
    state.revocationWritten = true;
    state.genBumped = true;
    state.gen = committed.indexState.gen;
    if (reason === RETRACTION_REASONS.REVERSAL) {
      for (const link of targets.matchedLinks) {
        recordLessonUsage(store, {
          candidateId: link.candidateId, cardId: link.cardId, projectId: link.projectId, kind: USAGE_KINDS.REVERSED,
        }, now);
      }
    }
    state.step = 'invalidate_links';
    const inv = invalidateLinksAndFlagOwner(store, { subjectIds: targets.relatedIds, reason }, now);
    state.linksInvalidated = true;
    state.flaggedCards = inv.flaggedCards;
    state.step = 'reconcile_source';
    for (const c of targets.matchedCandidates) reconcileCandidateSource(store, c);
    if (typeof deps.reconcileSource === 'function') {
      const check = deps.reconcileSource({
        subjectId, reason, projectId: targets.projectId, candidates: targets.matchedCandidates,
        flaggedCards: state.flaggedCards, now,
      });
      if (check === false || check?.ok === false) {
        throw new BoardError(sanitizeFaultCode(check?.code, 'SOURCE_RECONCILE_FAILED'), 500);
      }
    }
    state.sourceReconciled = true;
    state.step = 'emit_event';
    if (!targets.projectId || !targets.eventPath) throw new BoardError('BAD_EVENT');
    const boardEvent = recordBoardEvent(store, {
      eventId, rev: targets.eventRev, projectId: targets.projectId, path: targets.eventPath,
      kind: 'retraction', summary: request.summary ?? `Lesson retracted (${reason})`,
    }, now);
    state.eventEmitted = true;
    return Object.freeze({
      ok: true, faulted: false, safetyTripped: false, subjectId, reason, gen: state.gen,
      revocationPath: revocationPath(subjectId), revocationWritten: true, genBumped: true,
      linksInvalidated: true, sourceReconciled: true, eventEmitted: true, boardEvent,
      flaggedCards: state.flaggedCards, autoSetStatusCalled: false,
    });
  } catch (err) {
    if (!(err instanceof Error)) throw err;
    const faultCode = sanitizeFaultCode(err.code, 'RETRACTION_FAULT');
    if (!state.genBumped) {
      const bumpedGen = bumpIndexGenBestEffort(store);
      if (bumpedGen !== null) {
        state.gen = bumpedGen;
        state.genBumped = true;
      }
    }
    const safety = tripRetractionSafety(store, {
      eventId, projectId: state.projectId, candidateId: state.candidateId, code: faultCode,
    }, now);
    return Object.freeze({
      ok: false, faulted: true, safetyTripped: safety?.halted === true, failedStep: state.step, code: faultCode,
      subjectId, reason, gen: state.gen, revocationWritten: state.revocationWritten,
      genBumped: state.genBumped, linksInvalidated: state.linksInvalidated,
      sourceReconciled: state.sourceReconciled, eventEmitted: state.eventEmitted,
      flaggedCards: state.flaggedCards, safety, autoSetStatusCalled: false,
    });
  }
}
