// Guarded POST /lessons/action command handlers: owner-only promotion handoff, recheck,
// conflict review, and retraction-first propagation without unattended Memento writes.
import { BoardError } from './board-ledger.mjs';
import {
  boardErrorReply, errorReply, hasAuthorizedOwnerActor, isPublicBlocked, mementoDeps,
  parseLessonActionBody, resolveLessonFlags, resolveNow, safeCanRead, sanitizeSafetyForReader,
} from './board-lessons-validate.mjs';
import { confirmCapture, prepareCapture } from './lesson-bridge.mjs';
import { linkCandidateSupersedes, listLessonCandidates, readLessonCandidate } from './lesson-candidates.mjs';
import { readLessonUsage } from './lesson-index.mjs';
import { canonicalCandidateRoute, readLessonLinks, readLessonPromotions } from './lesson-links.mjs';
import { verifyLiveEvidence } from './lesson-live-check.mjs';
import { observeMementoState } from './lesson-memento-observe.mjs';
import { candidateSubjectIds } from './lesson-promotion-steps.mjs';
import { retractLesson } from './lesson-retraction.mjs';
import { isSubjectRevoked } from './lesson-revocations.mjs';
import { readSafetyState } from './lesson-safety.mjs';
import { candidatesContradict, normKey } from './lesson-scope.mjs';
import { readProjectRegistry, resolveProject } from './project-registry.mjs';

const INACTIVE_STATES = new Set(['retracted', 'superseded']);
const RECHECK_CARD_STATUSES = new Set(['recheck', 'held', 'dropped', 'retracted', 'revoked', 'archived']);
const PROMO_CONFLICT_CODES = new Set([
  'CANDIDATE_NOT_ELIGIBLE', 'RETRACTED', 'CANDIDATE_EXPIRED', 'CARD_ALREADY_LINKED',
  'CARD_LINK_CONFLICT', 'CARD_NOT_OBSERVED', 'CARD_REV_MISMATCH', 'HANDOFF_MISMATCH',
  'AMBIGUOUS_HANDOFF_MATCH', 'VERIFICATION_FAILED', 'CARD_NOT_WRITTEN', 'LINK_NOT_WRITTEN',
]);

function mapPromotionReply(res, safetyCanRead) {
  const json = res.safety !== undefined
    ? Object.freeze({ ...res, safety: sanitizeSafetyForReader(res.safety, safetyCanRead) })
    : res;
  if (res.ok === true) return { status: 200, json };
  if (res.code === 'PROMOTION_DISABLED' || res.code === 'OWNER_REQUIRED') return { status: 403, json };
  if (res.code === 'SAFETY_HALTED') return { status: 423, json };
  if (res.code === 'API_VERSION_UNSUPPORTED') return { status: 501, json };
  if (res.code === 'MEMENTO_UNAVAILABLE' || res.code === 'PRE_RESPONSE_DISCONNECT') return { status: 503, json };
  if (res.code === 'LINK_WRITE_FAILED') return { status: 500, json };
  if (PROMO_CONFLICT_CODES.has(res.code)) return { status: 409, json };
  return errorReply(400, res.code ?? 'BAD_REQUEST');
}

function collectLinkedCardIssues({ obs, promo, link, now }) {
  const issues = [];
  const liveCard = obs.cards.find(c => c && typeof c === 'object' && c.id === promo.cardId) ?? null;
  if (!liveCard || liveCard.unreadable) issues.push('CARD_MISSING');
  else {
    if (liveCard.rev !== promo.cardRev) issues.push('CARD_REV_MISMATCH');
    if (RECHECK_CARD_STATUSES.has(normKey(String(liveCard.status ?? '')))
      || liveCard.recheck === true || liveCard.needsRecheck === true) issues.push('CARD_RECHECK');
    if (liveCard.expiresAt != null && (!Number.isSafeInteger(liveCard.expiresAt) || now >= liveCard.expiresAt)) {
      issues.push('CARD_EXPIRED');
    }
  }
  if (!link || link.status !== 'active' || link.ownerActionRequired || promo.ownerActionRequired) {
    issues.push('LINK_INVALIDATED');
  }
  return issues;
}

async function runRecheck(ctx) {
  const { store, parsed, flags, safety, mDeps, now } = ctx;
  if (flags.lessonCandidates !== true) return errorReply(403, 'CANDIDATES_DISABLED', { readOnly: true });
  const candidate = readLessonCandidate(store, parsed.candidateId);
  if (!candidate || candidate.projectId !== parsed.projectId) return errorReply(404, 'NOT_FOUND');
  const promo = readLessonPromotions(store).promotions[candidate.candidateId] ?? null;
  const link = promo?.cardId ? (readLessonLinks(store).links[promo.cardId] ?? null) : null;
  const currentState = promo?.state ?? candidate.state;
  const obs = await observeMementoState(mDeps);
  if (promo?.cardId && !obs.available) {
    return errorReply(obs.code === 'API_VERSION_UNSUPPORTED' ? 501 : 503, obs.code, {
      readOnly: true, mementoAvailable: false, candidateId: candidate.candidateId,
      state: currentState, cardId: promo.cardId, cardRev: promo.cardRev,
    });
  }
  const issues = [];
  const liveEvidenceOk = verifyLiveEvidence(store, candidate, now);
  if (!liveEvidenceOk) issues.push('EVIDENCE_DRIFT');
  const expired = candidate.expiresAt !== null && now >= candidate.expiresAt;
  if (expired) issues.push('EXPIRED');
  const revoked = isSubjectRevoked(store, [...candidateSubjectIds(candidate), ...(promo?.cardId ? [promo.cardId] : [])]);
  if (revoked) issues.push('REVOKED');
  const peers = listLessonCandidates(store, { projectId: parsed.projectId })
    .filter(o => o.candidateId !== candidate.candidateId && !INACTIVE_STATES.has(o.state));
  const conflicted = peers.some(o => candidatesContradict(candidate, o));
  if (conflicted) issues.push('CONFLICT');
  const superseded = peers.some(o => o.supersedesId === candidate.candidateId);
  if (superseded) issues.push('SUPERSEDED');
  const usage = readLessonUsage(store, { projectId: parsed.projectId });
  if ((usage.byCandidate[candidate.candidateId]?.reversed ?? 0) > 0
    || Boolean(promo?.cardId && (usage.byCard[promo.cardId]?.reversed ?? 0) > 0)) issues.push('USAGE_REVERSED');
  if (promo?.cardId) issues.push(...collectLinkedCardIssues({ obs, promo, link, now }));
  const state = revoked || currentState === 'retracted' ? 'retracted'
    : superseded || currentState === 'superseded' ? 'superseded'
    : conflicted || currentState === 'conflict' ? 'conflict'
    : issues.length > 0 ? 'recheck_required' : currentState;
  return {
    status: 200,
    json: {
      ok: true, action: 'recheck', candidateId: candidate.candidateId, projectId: candidate.projectId, state,
      valid: issues.length === 0, issues, liveEvidenceOk, expired, revoked, conflicted, superseded,
      cardId: promo?.cardId ?? null, cardRev: promo?.cardRev ?? null,
      path: link?.path ?? promo?.path ?? canonicalCandidateRoute(candidate).path,
      mementoAvailable: obs.available, safetyHalted: safety.halted,
      readOnly: !obs.available || safety.halted || flags.lessonPromotion !== true,
    },
  };
}

function runReviewConflict(ctx) {
  const { store, parsed, flags, safety } = ctx;
  if (flags.lessonCandidates !== true) return errorReply(403, 'CANDIDATES_DISABLED', { readOnly: true });
  const candidate = readLessonCandidate(store, parsed.candidateId);
  if (!candidate || candidate.projectId !== parsed.projectId) return errorReply(404, 'NOT_FOUND');
  if (candidate.state !== 'conflict') return errorReply(409, 'NOT_IN_CONFLICT', { state: candidate.state });
  if (parsed.supersedesId !== undefined) {
    if (safety.halted) return errorReply(423, 'SAFETY_HALTED', { readOnly: true, safety });
    const updated = linkCandidateSupersedes(store, {
      candidateId: parsed.candidateId, supersedesId: parsed.supersedesId, expectedRevision: parsed.expectedRevision,
    });
    return { status: 200, json: {
      ok: true, action: 'review_conflict', resolved: true, candidateId: updated.candidateId,
      projectId: updated.projectId, state: updated.state, revision: updated.revision,
      supersedesId: updated.supersedesId, path: canonicalCandidateRoute(updated).path,
    } };
  }
  const conflicts = listLessonCandidates(store, { projectId: parsed.projectId })
    .filter(o => o.candidateId !== candidate.candidateId && !INACTIVE_STATES.has(o.state) && candidatesContradict(candidate, o))
    .map(o => ({
      candidateId: o.candidateId, revision: o.revision, symptomKey: o.symptomKey, condition: o.condition,
      conclusion: o.conclusion, exception: o.exception, rev: o.rev, state: o.state, path: canonicalCandidateRoute(o).path,
    }));
  return { status: 200, json: {
    ok: true, action: 'review_conflict', resolved: false, candidateId: candidate.candidateId,
    projectId: candidate.projectId, state: 'conflict', revision: candidate.revision,
    path: canonicalCandidateRoute(candidate).path, candidate, conflicts,
  } };
}

const recordMatchesSubject = (rec, s) => rec.candidateId === s || rec.handoffId === s || rec.cardId === s;

function subjectOwnedByProject(store, parsed) {
  const promos = readLessonPromotions(store).promotions;
  const links = readLessonLinks(store).links;
  const s = parsed.subjectId;
  const allCandidates = listLessonCandidates(store);
  const promoList = Object.values(promos);
  const linkList = Object.values(links);
  const foreign = allCandidates.some(c => c.projectId !== parsed.projectId && candidateSubjectIds(c).includes(s))
    || promoList.some(p => p.projectId !== parsed.projectId && recordMatchesSubject(p, s))
    || linkList.some(l => l.projectId !== parsed.projectId && recordMatchesSubject(l, s));
  if (parsed.candidateId !== undefined) {
    const candidate = readLessonCandidate(store, parsed.candidateId);
    if (!candidate || candidate.projectId !== parsed.projectId) return { ok: false, status: 404, code: 'NOT_FOUND' };
    if (s !== parsed.candidateId) {
      const promo = promos[candidate.candidateId] ?? null;
      const owned = new Set([
        ...candidateSubjectIds(candidate),
        ...(promo ? [promo.handoffId, promo.cardId].filter(Boolean) : []),
        ...linkList.filter(l => l.candidateId === candidate.candidateId).flatMap(l => [l.cardId, l.handoffId]),
      ]);
      if (!owned.has(s)) return { ok: false, status: 400, code: 'BAD_REQUEST' };
    }
    return foreign ? { ok: false, status: 404, code: 'NOT_FOUND' } : { ok: true };
  }
  const owned = allCandidates.some(c => c.projectId === parsed.projectId && candidateSubjectIds(c).includes(s))
    || promoList.some(p => p.projectId === parsed.projectId && recordMatchesSubject(p, s))
    || linkList.some(l => l.projectId === parsed.projectId && recordMatchesSubject(l, s));
  return owned && !foreign ? { ok: true } : { ok: false, status: 404, code: 'NOT_FOUND' };
}

async function runRetract(ctx) {
  const { store, parsed, now, onRetracted, safetyCanRead } = ctx;
  const check = subjectOwnedByProject(store, parsed);
  if (!check.ok) return errorReply(check.status, check.code);
  const result = retractLesson(store, {
    subjectId: parsed.subjectId, reason: parsed.reason, projectId: parsed.projectId,
    ...(parsed.eventId !== undefined ? { eventId: parsed.eventId } : {}),
    ...(parsed.summary !== undefined ? { summary: parsed.summary } : {}),
  }, { now });
  if (!result.ok) {
    return errorReply(500, result.code, {
      failedStep: result.failedStep, safetyTripped: result.safetyTripped,
      safety: sanitizeSafetyForReader(result.safety, safetyCanRead),
      flaggedCards: result.flaggedCards, autoSetStatusCalled: false,
    });
  }
  if (typeof onRetracted === 'function') {
    await onRetracted(Object.freeze({ ...result, projectId: parsed.projectId, candidateId: parsed.candidateId ?? null }));
  }
  return { status: 200, json: {
    ok: true, action: 'retract', state: 'retracted', subjectId: result.subjectId,
    candidateId: parsed.candidateId ?? null, projectId: parsed.projectId, reason: result.reason,
    gen: result.gen, revocationPath: result.revocationPath, flaggedCards: result.flaggedCards,
    boardEvent: result.boardEvent, autoSetStatusCalled: false,
  } };
}

async function runPromotion(ctx) {
  const { store, parsed, actor, flags, safety, safetyCanRead, mDeps, now } = ctx;
  if (flags.lessonPromotion !== true) return errorReply(403, 'PROMOTION_DISABLED', { readOnly: true });
  if (flags.lessonCandidates !== true) return errorReply(403, 'CANDIDATES_DISABLED', { readOnly: true });
  if (safety.halted) return errorReply(423, 'SAFETY_HALTED', { readOnly: true, safety });
  const candidate = readLessonCandidate(store, parsed.candidateId);
  if (!candidate || candidate.projectId !== parsed.projectId) return errorReply(404, 'NOT_FOUND');
  const fn = parsed.action === 'prepare_capture' ? prepareCapture : confirmCapture;
  return mapPromotionReply(await fn(store, { ...parsed, actor }, { ...mDeps, now }), safetyCanRead);
}

export async function handleLessonAction(request) {
  if (isPublicBlocked(request?.publicMode)) return errorReply(403, 'UNAUTHORIZED');
  const parsed = parseLessonActionBody(request?.body);
  if (!parsed) return errorReply(400, 'BAD_REQUEST');
  if (!hasAuthorizedOwnerActor(request?.actor)) return errorReply(403, 'OWNER_REQUIRED', { readOnly: true });
  try {
    if (request.canRead !== undefined && !safeCanRead(request.canRead, { kind: 'project', projectId: parsed.projectId })) {
      return errorReply(403, 'UNAUTHORIZED', { readOnly: true });
    }
    const now = resolveNow(request.now);
    const project = resolveProject(readProjectRegistry(request.store), parsed.projectId);
    if (request.actor.sessionId !== project.ownerSessionId) return errorReply(403, 'OWNER_REQUIRED', { readOnly: true });
    const safetyCanRead = r => r.projectId === parsed.projectId
      && (request.canRead === undefined || safeCanRead(request.canRead, r));
    const ctx = {
      store: request.store, parsed, actor: request.actor,
      flags: resolveLessonFlags(request.store, request.flags),
      safety: sanitizeSafetyForReader(readSafetyState(request.store), safetyCanRead),
      safetyCanRead, mDeps: mementoDeps(request.memento), now, onRetracted: request.onRetracted,
    };
    switch (parsed.action) {
      case 'prepare_capture':
      case 'confirm_capture': return await runPromotion(ctx);
      case 'recheck': return await runRecheck(ctx);
      case 'review_conflict': return runReviewConflict(ctx);
      case 'retract': return await runRetract(ctx);
      default: return errorReply(400, 'BAD_REQUEST');
    }
  } catch (err) {
    if (err instanceof BoardError) return boardErrorReply(err);
    throw err;
  }
}
