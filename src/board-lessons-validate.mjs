// HTTP lesson request parsing, strict schema validation, and fail-closed boundary guards.
import { BoardError, PROJECT_ID, SESSION_ID, UUID, readBoardFlags } from './board-ledger.mjs';
import {
  CANONICAL_MEMENTO_CARD_ID, HANDOFF_ID_RE, RETRACTION_REASON_SET,
  isSafeSessionId, sanitizeFaultCode,
} from './lesson-ledger-guard.mjs';
import { containsSensitive } from './redact-patterns.mjs';

export const DEFAULT_PAGE_SIZE = 25;
export const MAX_PAGE_SIZE = 100;
export const LESSON_ACTION_NAMES = Object.freeze([
  'prepare_capture', 'confirm_capture', 'recheck', 'retract', 'review_conflict',
]);
export const RECOMMEND_QUERY_KEYS = Object.freeze(['symptomKey', 'build', 'component', 'platform', 'scenario']);
export const LINKS_QUERY_KEYS = Object.freeze(['projectId']);

const MEMENTO_KEY = Symbol.for('omo.memento.api.v1');
const LESSON_FLAG_KEYS = Object.freeze(['lessonCandidates', 'lessonPromotion', 'lessonRecommendations']);
const CANDIDATES_RE = /^\/lessons\/candidates\/(prj_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})\/(0|[1-9][0-9]{0,8})\.json$/;
const RECOMMENDATIONS_RE = /^\/lessons\/recommendations\/(prj_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})\.json$/;
const CONTROL_RE = /[\x00-\x1f\x7f]/;
const BAD_PERCENT_RE = /%(?![0-9a-fA-F]{2})/;
const ORIGIN_PREFIX_RE = /^https?:\/\/[^/?#]+/;

const isObj = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const positiveInt = n => Number.isSafeInteger(n) && n > 0;
const matchStr = (re, v) => typeof v === 'string' && re.test(v);
const hasKeys = (obj, req, all = req) => req.every(k => Object.hasOwn(obj, k))
  && Object.keys(obj).every(k => all.includes(k));
const isCanonicalSubject = v => matchStr(UUID, v) || matchStr(CANONICAL_MEMENTO_CARD_ID, v) || matchStr(HANDOFF_ID_RE, v);

export const isPublicBlocked = publicMode => publicMode !== undefined && publicMode !== false;

export const hasAuthorizedOwnerActor = actor => isObj(actor) && actor.authorized === true
  && isSafeSessionId(actor.sessionId);

export function errorReply(status, code, extra) {
  return { status, json: { ok: false, code: sanitizeFaultCode(code, 'BAD_REQUEST'), ...(extra ?? {}) } };
}

export function boardErrorReply(err) {
  const status = Number.isInteger(err.status) && err.status >= 400 && err.status <= 599 ? err.status : 400;
  return errorReply(status, err.code);
}

export function resolveNow(now) {
  const value = typeof now === 'function' ? now() : (now ?? Date.now());
  if (!Number.isSafeInteger(value)) throw new BoardError('BAD_TIME');
  return value;
}

export function resolvePageSize(pageSize) {
  if (pageSize === undefined) return DEFAULT_PAGE_SIZE;
  if (!Number.isSafeInteger(pageSize) || pageSize < 1 || pageSize > MAX_PAGE_SIZE) throw new BoardError('BAD_QUERY');
  return pageSize;
}

export function resolveLessonFlags(store, override) {
  const stored = readBoardFlags(store);
  const out = {};
  for (const key of LESSON_FLAG_KEYS) {
    if (override === undefined) out[key] = stored[key] === true;
    else if (!isObj(override)) out[key] = false;
    else if (Object.hasOwn(override, key)) out[key] = typeof override[key] === 'boolean' && override[key] && stored[key] === true;
    else out[key] = stored[key] === true;
  }
  return Object.freeze(out);
}

export function mementoDeps(memento) {
  if (!isObj(memento)) return { mementoApi: null };
  if (MEMENTO_KEY in memento) return { host: memento };
  if (memento.host !== undefined) return { host: memento.host };
  if (memento.mementoApi !== undefined) return { mementoApi: memento.mementoApi };
  if (memento.api !== undefined) return { mementoApi: memento.api };
  if (typeof memento.state === 'function' || typeof memento.version === 'number') return { mementoApi: memento };
  return { mementoApi: null };
}

export function safeCanRead(canRead, route) {
  if (typeof canRead !== 'function') return false;
  try {
    return canRead(Object.freeze(route)) === true;
  } catch (err) {
    if (err instanceof Error) return false;
    throw err;
  }
}

export function sanitizeSafetyForReader(safety, canRead) {
  if (!isObj(safety) || !Array.isArray(safety.faults) || safety.faults.length === 0) return safety;
  const faults = safety.faults.map(f => (f.projectId === null
    || safeCanRead(canRead, { kind: 'project', projectId: f.projectId })
    ? f : Object.freeze({ ...f, projectId: null, candidateId: null, eventId: null })));
  return Object.freeze({ ...safety, faults: Object.freeze(faults) });
}

export function parseStrictQuery(rawQuery, allowedKeys) {
  if (rawQuery === undefined || rawQuery === '') return { ok: true, params: {}, hasParams: false };
  if (typeof rawQuery !== 'string' || rawQuery.length > 2048 || CONTROL_RE.test(rawQuery)) return { ok: false };
  const allowed = new Set(allowedKeys);
  const params = {};
  let hasParams = false;
  for (const part of rawQuery.split('&')) {
    const eq = part.indexOf('=');
    if (!part || eq <= 0) return { ok: false };
    const rawK = part.slice(0, eq);
    const rawV = part.slice(eq + 1);
    if (BAD_PERCENT_RE.test(rawK) || BAD_PERCENT_RE.test(rawV)) return { ok: false };
    let key, val;
    try {
      key = decodeURIComponent(rawK.replace(/\+/g, ' '));
      val = decodeURIComponent(rawV.replace(/\+/g, ' '));
    } catch (err) {
      if (err instanceof URIError) return { ok: false };
      throw err;
    }
    if (!allowed.has(key) || Object.hasOwn(params, key) || !val.isWellFormed() || CONTROL_RE.test(val)) {
      return { ok: false };
    }
    params[key] = val;
    hasParams = true;
  }
  return { ok: true, params, hasParams };
}

function extractRawPathAndQuery(request) {
  const { url, pathname, query } = request ?? {};
  let rawPath = pathname;
  let rawQuery = query ?? '';
  if (url !== undefined) {
    if (typeof url !== 'string' || url.length > 2304 || url.includes('#') || url.includes('\\') || CONTROL_RE.test(url)) {
      return null;
    }
    const stripped = ORIGIN_PREFIX_RE.test(url) ? url.replace(ORIGIN_PREFIX_RE, '') : url;
    const q = stripped.indexOf('?');
    const urlPath = q < 0 ? stripped : stripped.slice(0, q);
    const urlQuery = q < 0 ? '' : stripped.slice(q + 1);
    if ((rawPath !== undefined && rawPath !== urlPath) || (query !== undefined && query !== urlQuery)) return null;
    rawPath = urlPath;
    rawQuery = urlQuery;
  }
  if (typeof rawPath !== 'string' || rawPath.length > 256 || typeof rawQuery !== 'string'
    || /[?#%\\]/.test(rawPath) || rawPath.includes('..') || CONTROL_RE.test(rawPath)) return null;
  return { pathname: rawPath, query: rawQuery };
}

export function parseLessonRoute(request) {
  const raw = extractRawPathAndQuery(request);
  if (!raw) return null;
  const cand = CANDIDATES_RE.exec(raw.pathname);
  if (cand) {
    const page = Number(cand[2]);
    return Number.isSafeInteger(page) && page >= 0
      ? Object.freeze({ kind: 'candidates', projectId: cand[1], page, query: raw.query }) : null;
  }
  const rec = RECOMMENDATIONS_RE.exec(raw.pathname);
  if (rec) return Object.freeze({ kind: 'recommendations', projectId: rec[1], query: raw.query });
  if (raw.pathname === '/lessons/metrics.json') return Object.freeze({ kind: 'metrics', query: raw.query });
  if (raw.pathname === '/lessons/links.json') return Object.freeze({ kind: 'links', query: raw.query });
  return null;
}

export function parseLessonActionBody(body) {
  if (!isObj(body) || typeof body.action !== 'string' || !matchStr(PROJECT_ID, body.projectId)) return null;
  const req = ['action', 'projectId', 'candidateId'];
  switch (body.action) {
    case 'prepare_capture':
    case 'recheck':
      return hasKeys(body, req) && matchStr(UUID, body.candidateId)
        ? Object.freeze({ action: body.action, projectId: body.projectId, candidateId: body.candidateId }) : null;
    case 'confirm_capture': {
      const reqC = [...req, 'handoffId'];
      if (!hasKeys(body, reqC, [...reqC, 'cardId', 'cardRev']) || !matchStr(UUID, body.candidateId)
        || !matchStr(HANDOFF_ID_RE, body.handoffId)) return null;
      if (Object.hasOwn(body, 'cardId') && !matchStr(CANONICAL_MEMENTO_CARD_ID, body.cardId)) return null;
      if (Object.hasOwn(body, 'cardRev') && !positiveInt(body.cardRev)) return null;
      return Object.freeze({
        action: 'confirm_capture', projectId: body.projectId, candidateId: body.candidateId, handoffId: body.handoffId,
        ...(Object.hasOwn(body, 'cardId') ? { cardId: body.cardId } : {}),
        ...(Object.hasOwn(body, 'cardRev') ? { cardRev: body.cardRev } : {}),
      });
    }
    case 'review_conflict': {
      if (!hasKeys(body, req, [...req, 'supersedesId', 'expectedRevision']) || !matchStr(UUID, body.candidateId)) return null;
      const hasSup = Object.hasOwn(body, 'supersedesId');
      if (hasSup !== Object.hasOwn(body, 'expectedRevision')) return null;
      if (hasSup && (!matchStr(UUID, body.supersedesId) || !positiveInt(body.expectedRevision))) return null;
      return Object.freeze({
        action: 'review_conflict', projectId: body.projectId, candidateId: body.candidateId,
        ...(hasSup ? { supersedesId: body.supersedesId, expectedRevision: body.expectedRevision } : {}),
      });
    }
    case 'retract': {
      const reqR = ['action', 'projectId', 'reason'];
      if (!hasKeys(body, reqR, [...reqR, 'candidateId', 'subjectId', 'eventId', 'summary'])
        || !RETRACTION_REASON_SET.has(body.reason)) return null;
      const hasCand = Object.hasOwn(body, 'candidateId');
      const hasSubj = Object.hasOwn(body, 'subjectId');
      if ((!hasCand && !hasSubj) || (hasCand && !matchStr(UUID, body.candidateId))
        || (hasSubj && !isCanonicalSubject(body.subjectId))) return null;
      if (Object.hasOwn(body, 'eventId') && (!matchStr(SESSION_ID, body.eventId) || containsSensitive(body.eventId))) return null;
      if (Object.hasOwn(body, 'summary')) {
        if (typeof body.summary !== 'string' || !body.summary.isWellFormed() || CONTROL_RE.test(body.summary)) return null;
        const trimmed = body.summary.trim();
        if (!trimmed || [...trimmed].length > 240) return null;
      }
      return Object.freeze({
        action: 'retract', projectId: body.projectId, reason: body.reason,
        subjectId: hasSubj ? body.subjectId : body.candidateId,
        ...(hasCand ? { candidateId: body.candidateId } : {}),
        ...(Object.hasOwn(body, 'eventId') ? { eventId: body.eventId } : {}),
        ...(Object.hasOwn(body, 'summary') ? { summary: body.summary.trim() } : {}),
      });
    }
    default: return null;
  }
}

export const validLessonActionBody = body => parseLessonActionBody(body) !== null;
