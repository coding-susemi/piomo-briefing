import { randomBytes } from 'node:crypto';
import { BoardError, readBoardRecord, replaceBoardRecord, requireId, withBoardLock } from './board-ledger.mjs';
import { LOOKUP_ID, formatBoardRoute, parseBoardRoute } from './board-routes.mjs';
import { readProjectRegistry, resolveProject } from './project-registry.mjs';
import { readReportRevision } from './report-versions.mjs';

const alphabet = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const file = id => `board-v1/lookups/${requireId(id, LOOKUP_ID)}.json`;
const denied = () => ({ status: 403, code: 'UNAUTHORIZED' });
const missing = () => ({ status: 404, code: 'NOT_FOUND' });

function target(path) {
  const route = parseBoardRoute(path);
  if (!route || route.kind === 'lookup' || formatBoardRoute(route) !== path) return null;
  return route;
}

function readLookup(store, id) {
  const record = readBoardRecord(store, file(id), 4096);
  if (!record) return null;
  const { lookupId, path, createdAt, expiresAt, deletedAt } = record;
  const route = target(path);
  if (lookupId !== id || !route || !Number.isSafeInteger(createdAt)
    || !Number.isSafeInteger(expiresAt) || expiresAt <= createdAt
    || (deletedAt !== null && !Number.isSafeInteger(deletedAt))) throw new BoardError('IO_ERROR', 500);
  return { record, route };
}

// A lookup is only an alias, never a bearer credential. Persist the canonical
// path rather than any sender-supplied metadata, credentials or origin.
export function createLookup(store, request, at = Date.now()) {
  const { path, expiresAt } = request ?? {};
  if (!target(path)) throw new BoardError('BAD_ROUTE');
  if (!Number.isSafeInteger(at) || !Number.isSafeInteger(expiresAt) || expiresAt <= at) throw new BoardError('BAD_EXPIRY');
  return withBoardLock(store, () => {
    // One uniformly random five-bit index per character, including leading zeroes.
    const lookupId = Array.from(randomBytes(12), byte => alphabet[byte & 31]).join('');
    if (readLookup(store, lookupId)) throw new BoardError('BUSY', 429);
    replaceBoardRecord(store, file(lookupId), { lookupId, path, createdAt: at, expiresAt, deletedAt: null });
    return { lookupId, expiresAt };
  });
}

export function deleteLookup(store, lookupId, at = Date.now()) {
  if (!Number.isSafeInteger(at)) throw new BoardError('BAD_TIME');
  return withBoardLock(store, () => {
    const entry = readLookup(store, lookupId);
    if (!entry) throw new BoardError('NOT_FOUND', 404);
    if (entry.record.deletedAt === null) {
      replaceBoardRecord(store, file(lookupId), { ...entry.record, deletedAt: at });
    }
  });
}

// The host supplies authentication and a synchronous, independent scope check.
// forWrite is advisory only: the actual mutation must recheck CAS under lock.
export function resolveLookup(store, lookupId, access) {
  if (access?.authorized !== true || typeof access.canRead !== 'function') return denied();
  if (access.reachable === false) return { status: 503, code: 'LOOPBACK_UNREACHABLE' };
  if (typeof lookupId !== 'string' || !LOOKUP_ID.test(lookupId)) return missing();
  const at = access.at === undefined ? Date.now() : access.at;
  if (!Number.isSafeInteger(at)) return denied();
  try {
    const entry = readLookup(store, lookupId);
    if (!entry) return missing();
    const { record, route } = entry;
    if (access.canRead(Object.freeze(route)) !== true) return denied();
    if (record.deletedAt !== null) return { status: 410, code: 'DELETED' };
    if (at >= record.expiresAt) return { status: 410, code: 'EXPIRED' };
    if (route.kind === 'report') {
      const report = readReportRevision(store, route);
      if (access.forWrite && report.readOnly) return { status: 409, code: 'STALE' };
    } else if (route.projectId) {
      resolveProject(readProjectRegistry(store), route.projectId);
    }
    return { status: 200, path: record.path };
  } catch (err) {
    if (!(err instanceof BoardError)) throw err;
    return { status: err.status, code: err.code };
  }
}
