// Read-only GET /lessons/* HTTP handlers and public module entrypoint for board-v1 lessons.
// Re-exports handleLessonAction and request validators so server.mjs wires all lesson routes from one module.
import { BoardError, PROJECT_ID } from './board-ledger.mjs';
import { handleLessonAction } from './board-lessons-actions.mjs';
import {
  LESSON_ACTION_NAMES, LINKS_QUERY_KEYS, RECOMMEND_QUERY_KEYS, boardErrorReply, errorReply,
  isPublicBlocked, mementoDeps, parseLessonRoute, parseStrictQuery, resolveLessonFlags,
  resolveNow, resolvePageSize, safeCanRead, sanitizeSafetyForReader, validLessonActionBody,
} from './board-lessons-validate.mjs';
import { readLessonInbox } from './lesson-bridge.mjs';
import { listLessonCandidates } from './lesson-candidates.mjs';
import { INDEX_STATUS, readIndexState, recommendLessons } from './lesson-index.mjs';
import { LESSON_LINKS_SCHEMA, readLessonLinks, readLessonPromotions } from './lesson-links.mjs';
import { observeMementoState } from './lesson-memento-observe.mjs';
import { evaluateLessonGate } from './lesson-metrics.mjs';
import { readSafetyState } from './lesson-safety.mjs';
import { readProjectRegistry, resolveProject } from './project-registry.mjs';

export { LESSON_ACTION_NAMES, handleLessonAction, parseLessonRoute, validLessonActionBody };

function projectPublicLink(entry) {
  return Object.freeze({
    cardId: entry.cardId, cardRev: entry.cardRev, candidateId: entry.candidateId, projectId: entry.projectId,
    path: entry.path, route: entry.route, rev: entry.rev, status: entry.status, linkedAt: entry.linkedAt,
    invalidatedAt: entry.invalidatedAt, invalidationReason: entry.invalidationReason,
    ownerActionRequired: entry.ownerActionRequired, ownerActionReason: entry.ownerActionReason,
    autoSetStatus: false,
  });
}

function projectFlaggedNotice(entry, reason) {
  return Object.freeze({
    cardId: entry.cardId, cardRev: entry.cardRev, candidateId: entry.candidateId, projectId: entry.projectId,
    path: entry.path, reason: reason ?? null, ownerActionRequired: true,
    ownerActionReason: entry.ownerActionReason, autoSetStatus: false,
  });
}

async function serveCandidates(request, route) {
  if (!parseStrictQuery(route.query, []).ok) return errorReply(400, 'BAD_QUERY');
  if (isPublicBlocked(request.publicMode)) return errorReply(403, 'UNAUTHORIZED');
  if (!safeCanRead(request.canRead, { kind: 'lesson_candidates', projectId: route.projectId })) {
    return errorReply(403, 'UNAUTHORIZED');
  }
  const pageSize = resolvePageSize(request.pageSize);
  const flagsBefore = resolveLessonFlags(request.store, request.flags);
  if (flagsBefore.lessonCandidates !== true) return errorReply(404, 'DISABLED', { readOnly: true, flags: flagsBefore });
  resolveProject(readProjectRegistry(request.store), route.projectId);
  const inbox = await readLessonInbox(request.store, {
    ...mementoDeps(request.memento), projectId: route.projectId,
  });
  const flags = resolveLessonFlags(request.store, request.flags);
  if (flags.lessonCandidates !== true) return errorReply(404, 'DISABLED', { readOnly: true, flags });
  resolveProject(readProjectRegistry(request.store), route.projectId);
  const allCandidates = listLessonCandidates(request.store, { projectId: route.projectId });
  const safety = sanitizeSafetyForReader(readSafetyState(request.store), request.canRead);
  const promotionEnabled = flags.lessonPromotion === true;
  const readOnly = !promotionEnabled || safety.halted || !inbox.mementoAvailable;
  const code = !promotionEnabled ? 'PROMOTION_DISABLED'
    : safety.halted ? safety.reason : inbox.mementoAvailable ? 'OK' : inbox.code;
  const total = inbox.items.length;
  const totalPages = total === 0 ? 1 : Math.ceil(total / pageSize);
  const start = route.page * pageSize;
  const items = inbox.items.slice(start, start + pageSize);
  const pageIds = new Set(items.map(i => i.candidateId));
  const candidates = allCandidates.filter(c => pageIds.has(c.candidateId));
  return {
    status: 200,
    json: {
      ok: true, projectId: route.projectId, mode: readOnly ? 'read_only' : 'owner_handoff',
      readOnly, promotionEnabled, safetyHalted: safety.halted, safety, flags,
      mementoAvailable: inbox.mementoAvailable, code, items, candidates,
      flaggedCards: inbox.flaggedCards, page: route.page, pageSize, total, totalPages,
      hasMore: start + items.length < total,
    },
  };
}

async function serveRecommendations(request, route) {
  const parsed = parseStrictQuery(route.query, RECOMMEND_QUERY_KEYS);
  if (!parsed.ok) return errorReply(400, 'BAD_QUERY');
  if (isPublicBlocked(request.publicMode)) return errorReply(403, 'UNAUTHORIZED');
  if (!safeCanRead(request.canRead, { kind: 'lesson_recommendation', projectId: route.projectId })) {
    return errorReply(403, 'UNAUTHORIZED');
  }
  const now = resolveNow(request.now);
  const safety = readSafetyState(request.store);
  const index = readIndexState(request.store);
  if (safety.halted) {
    return {
      status: 200,
      json: { ok: true, status: 'HALTED', halted: true, cards: [], gen: index.gen, reason: safety.reason, totalEligible: 0 },
    };
  }
  const flags = resolveLessonFlags(request.store, request.flags);
  if (flags.lessonRecommendations !== true) {
    return { status: 200, json: { ok: true, status: 'DISABLED', cards: [], gen: index.gen, totalEligible: 0 } };
  }
  if (index.status === INDEX_STATUS.INDEXING) {
    return { status: 200, json: { ok: true, status: 'INDEXING', cards: [], gen: index.gen, totalEligible: 0 } };
  }
  const mDeps = mementoDeps(request.memento);
  if (parsed.hasParams) {
    const result = await recommendLessons(request.store, { projectId: route.projectId, ...parsed.params }, {
      ...mDeps, now, access: { canRead: r => safeCanRead(request.canRead, r) },
    });
    return { status: 200, json: { ok: true, ...result } };
  }
  const obs = await observeMementoState(mDeps);
  if (!obs.available) {
    return {
      status: 200,
      json: {
        ok: true, status: 'EMPTY', readOnly: true, mementoAvailable: false,
        code: obs.code, cards: [], gen: index.gen, totalEligible: 0,
      },
    };
  }
  const safetyAfter = readSafetyState(request.store);
  const indexAfter = readIndexState(request.store);
  const flagsAfter = resolveLessonFlags(request.store, request.flags);
  if (safetyAfter.halted) {
    return { status: 200, json: { ok: true, status: 'HALTED', halted: true, cards: [], gen: indexAfter.gen, reason: safetyAfter.reason, totalEligible: 0 } };
  }
  if (flagsAfter.lessonRecommendations !== true) {
    return { status: 200, json: { ok: true, status: 'DISABLED', cards: [], gen: indexAfter.gen, totalEligible: 0 } };
  }
  if (indexAfter.status === INDEX_STATUS.INDEXING) {
    return { status: 200, json: { ok: true, status: 'INDEXING', cards: [], gen: indexAfter.gen, totalEligible: 0 } };
  }
  if (indexAfter.gen !== index.gen) {
    return { status: 200, json: { ok: true, status: 'STALE_DROPPED', staleDropped: true, cards: [], requestGen: index.gen, currentGen: indexAfter.gen, gen: indexAfter.gen } };
  }
  return { status: 200, json: { ok: true, status: 'EMPTY', cards: [], gen: indexAfter.gen, totalEligible: 0 } };
}

function serveMetrics(request, route) {
  if (!parseStrictQuery(route.query, []).ok) return errorReply(400, 'BAD_QUERY');
  if (isPublicBlocked(request.publicMode)) return errorReply(403, 'UNAUTHORIZED');
  if (!safeCanRead(request.canRead, { kind: 'lesson_metrics', projectId: null })) {
    return errorReply(403, 'UNAUTHORIZED');
  }
  const now = resolveNow(request.now);
  const flags = resolveLessonFlags(request.store, request.flags);
  const gate = evaluateLessonGate(request.store, now);
  return {
    status: 200,
    json: {
      ok: true, cohort: gate.cohort, safety: sanitizeSafetyForReader(gate.safety, request.canRead),
      halted: gate.halted, promotionAllowed: gate.promotionAllowed, reason: gate.reason, flags,
    },
  };
}

function serveLinks(request, route) {
  const parsed = parseStrictQuery(route.query, LINKS_QUERY_KEYS);
  if (!parsed.ok) return errorReply(400, 'BAD_QUERY');
  const filterPid = parsed.params.projectId;
  if (filterPid !== undefined && !PROJECT_ID.test(filterPid)) return errorReply(400, 'BAD_QUERY');
  if (isPublicBlocked(request.publicMode) || typeof request.canRead !== 'function') {
    return errorReply(403, 'UNAUTHORIZED');
  }
  if (filterPid !== undefined && !safeCanRead(request.canRead, { kind: 'project', projectId: filterPid })) {
    return errorReply(403, 'UNAUTHORIZED');
  }
  const linksLedger = readLessonLinks(request.store).links;
  const promosLedger = readLessonPromotions(request.store).promotions;
  const links = {};
  const flaggedCards = [];
  const seenFlagged = new Set();
  for (const [cardId, link] of Object.entries(linksLedger)) {
    if (filterPid !== undefined && link.projectId !== filterPid) continue;
    if (!safeCanRead(request.canRead, { ...link.route, projectId: link.projectId })) continue;
    links[cardId] = projectPublicLink(link);
    if (link.ownerActionRequired || link.status === 'invalidated') {
      flaggedCards.push(projectFlaggedNotice(link, link.invalidationReason));
      seenFlagged.add(cardId);
    }
  }
  for (const promo of Object.values(promosLedger)) {
    if (promo.state !== 'retracted' || promo.cardId === null || !promo.ownerActionRequired) continue;
    if (seenFlagged.has(promo.cardId) || (filterPid !== undefined && promo.projectId !== filterPid)) continue;
    if (!safeCanRead(request.canRead, { ...promo.route, projectId: promo.projectId })) continue;
    flaggedCards.push(projectFlaggedNotice(promo, promo.invalidationReason));
    seenFlagged.add(promo.cardId);
  }
  return { status: 200, json: { ok: true, schema: LESSON_LINKS_SCHEMA, links, flaggedCards } };
}

export async function handleLessonGet(request) {
  const route = parseLessonRoute(request);
  if (!route) return errorReply(404, 'NOT_FOUND');
  try {
    switch (route.kind) {
      case 'candidates': return await serveCandidates(request, route);
      case 'recommendations': return await serveRecommendations(request, route);
      case 'metrics': return serveMetrics(request, route);
      case 'links': return serveLinks(request, route);
      default: return errorReply(404, 'NOT_FOUND');
    }
  } catch (err) {
    if (err instanceof BoardError) return boardErrorReply(err);
    throw err;
  }
}
