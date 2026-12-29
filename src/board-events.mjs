import { createHash } from 'node:crypto';
import { get } from 'node:http';
import {
  BoardError, PROJECT_ID, SESSION_ID, UUID, readBoardFlags, readBoardRecord, replaceBoardRecord, requireId, withBoardLock,
} from './board-ledger.mjs';
import { formatBoardRoute, parseBoardRoute } from './board-routes.mjs';
import { readProjectRegistry, resolveProject } from './project-registry.mjs';
import { containsSensitive } from './redact-patterns.mjs';
import { readReportRevision } from './report-versions.mjs';
import { HEALTH_TIMEOUT_MS, urlOf } from './server-host.mjs';

const intents = 'board-v1/events/pending.json';
const kinds = new Set(['fix_ready', 'progress', 'decision', 'blocker', 'review_request', 'review_requested', 'reopen', 'retraction']);
const digest = input => createHash('sha256').update(JSON.stringify(input)).digest('hex');
export const genericNotice = '확인할 보고서가 있습니다';

function notificationKey({ eventId, rev, channel = 'discord' }) {
  requireId(eventId, SESSION_ID);
  requireId(channel, SESSION_ID);
  if (!Number.isSafeInteger(rev) || rev < 1) throw new BoardError('BAD_REVISION');
  return digest([eventId, rev, channel]);
}

// Inspect actual strings, not escaped JSON or numeric metadata (epoch times
// resemble phone numbers) or validated image content-address hashes. Include
// field names to catch assigned credentials.
function sensitiveContent(value, inImages = false, depth = 0) {
  if (Array.isArray(value)) return value.some(item => (item && typeof item === 'object' ? sensitiveContent(item, inImages && !Array.isArray(item), depth + 1) : typeof item === 'string' && containsSensitive(item)));
  return Object.entries(value).some(([key, field]) => {
    if (field && typeof field === 'object') return sensitiveContent(field, depth === 0 && key === 'images' && Array.isArray(field), depth + 1);
    if (inImages && (key === 'sha' || key === 'sha256') && typeof field === 'string' && /^[0-9a-f]{64}$/.test(field)) return false;
    return typeof field === 'string' && containsSensitive(`${key}: ${field}`);
  });
}

export const deliveryFile = key => `board-v1/notification-outbox/${requireId(key, /^[a-f0-9]{64}$/)}.json`;

function target(event) {
  const route = parseBoardRoute(event.path);
  requireId(event.projectId, PROJECT_ID);
  if (!route || formatBoardRoute(route) !== event.path || (route.projectId && route.projectId !== event.projectId)
    || (route.rev && route.rev !== event.rev) || ['office', 'lookup'].includes(route.kind)) {
    throw new BoardError('BAD_ROUTE');
  }
  return Object.freeze(route);
}

function pending(store) {
  const ledger = readBoardRecord(store, intents) ?? { owner: null, events: {} };
  if (!(ledger.owner === null || (Number.isSafeInteger(ledger.owner?.pid) && ledger.owner.pid > 0
    && typeof ledger.owner.nonce === 'string' && UUID.test(ledger.owner.nonce)))
    || !ledger.events || typeof ledger.events !== 'object' || Array.isArray(ledger.events)
    || Object.entries(ledger.events).some(([key, e]) => !e || notificationKey(e) !== key
      || !kinds.has(e.kind) || !Number.isSafeInteger(e.at) || typeof e.summary !== 'string'
      || e.publicationIntent !== true || !Number.isSafeInteger(e.retryAt))) throw new BoardError('IO_ERROR', 500);
  return ledger;
}

// Only synchronous changes run under write.lock. A worker never saves a stale
// snapshot over an event appended during a probe or transport call.
export function updateIntents(store, change) {
  return withBoardLock(store, () => {
    const ledger = pending(store);
    const result = change(ledger);
    if (result !== false) replaceBoardRecord(store, intents, ledger);
    return result;
  });
}

export function readNotification(store, identity) {
  const key = notificationKey(identity);
  return readBoardRecord(store, deliveryFile(key)) ?? pending(store).events[key] ?? null;
}

// Called under write.lock. Classification can only become stricter. A replay
// of an already folded tick applies to the surviving pending tick as well.
export function restrictNotice(store, events, key) {
  const seen = new Set();
  let current = key;
  while (!seen.has(current)) {
    seen.add(current);
    const file = deliveryFile(current);
    const job = readBoardRecord(store, file);
    if (job?.status === 'coalesced') {
      current = job.replacement;
      continue;
    }
    if (!events[current] || job?.status === 'sent') return;
    events[current].summary = genericNotice;
    if (job) replaceBoardRecord(store, file, privateJob(job));
    return;
  }
  throw new BoardError('IO_ERROR', 500);
}

export function privateJob(job) {
  const { lookupId, expiresAt, ...record } = job;
  return { ...record, summary: genericNotice };
}

// Call after committing the source. One rename records the event projection
// and its publication intent. Disabled events never become a future backlog.
export function recordBoardEvent(store, input, at = Date.now()) {
  const key = notificationKey(input);
  const { eventId, rev, channel = 'discord', projectId, path, summary, kind: rawKind, ...content } = input;
  const kind = typeof rawKind === 'string' && rawKind.replaceAll('-', '_');
  if (!kinds.has(kind) || typeof summary !== 'string' || !summary.trim()
    || !Number.isSafeInteger(at)) throw new BoardError('BAD_EVENT');
  target(input);
  const fingerprint = digest([key, projectId, kind, path, summary]);
  const sensitive = containsSensitive(summary) || sensitiveContent(content) || /(?:https?:\/\/|@|<|>)/i.test(summary);
  const line = sensitive ? genericNotice : Array.from(summary.trim().replace(/\s+/gu, ' ')).slice(0, 240).join('');
  const event = {
    eventId, rev, channel, projectId, kind, path, summary: line, fingerprint, at,
    publicationIntent: true, retryAt: at,
  };
  if (!readBoardFlags(store).notifications) return { disabled: true };
  return updateIntents(store, ({ events }) => {
    const prior = events[key] ?? readBoardRecord(store, deliveryFile(key));
    if (prior && prior.fingerprint !== fingerprint) throw new BoardError('EVENT_CONFLICT', 409);
    if (!prior) events[key] = event;
    else if (sensitive) restrictNotice(store, events, key);
    return { key, duplicate: Boolean(prior) };
  });
}

// A bare 200 can be the root shell. The host must attest the path it actually
// resolved, not echo the request URL. Never follow redirects or read page data.
function probeRoute(link, signal) {
  return new Promise((resolve, reject) => {
    const request = get(link, { signal, agent: false }, response => {
      const path = response.headers['x-board-route'];
      response.destroy();
      resolve({ status: response.statusCode, path });
    });
    request.on('error', reject);
  });
}

function liveLink(host, path) {
  const status = host?.status();
  if (!['owner', 'client'].includes(status?.role) || status.stale || !Number.isInteger(status.port)
    || status.port < 1 || status.port > 65535 || status.url !== urlOf(status.port)) {
    throw new BoardError('HOST_UNAVAILABLE', 503);
  }
  return status.url.slice(0, -1) + path;
}

export function checkSource(store, event, deps) {
  const route = target(event);
  if (deps.canRead?.(route, Object.freeze(event)) !== true) throw new BoardError('UNAUTHORIZED', 403);
  resolveProject(readProjectRegistry(store), event.projectId);
  const report = route.kind === 'report' ? readReportRevision(store, route) : null;
  return {
    link: liveLink(deps.host, event.path),
    sensitive: event.summary === genericNotice || containsSensitive(event.summary)
      || (report !== null && sensitiveContent(report.payload)),
  };
}

export async function verifyPublication(store, event, deps) {
  const source = checkSource(store, event, deps);
  const { link } = source;
  const probe = deps.probeRoute ?? probeRoute;
  const result = await probe(link, AbortSignal.timeout(HEALTH_TIMEOUT_MS));
  if (result?.status !== 200 || result.path !== event.path || result.redirected
    || (result.url !== undefined && result.url !== link)) throw new BoardError('UNVERIFIED_ROUTE', 503);
  return source;
}
