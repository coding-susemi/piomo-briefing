import { createHash, randomUUID } from 'node:crypto';
import { lstatSync, realpathSync, unlinkSync } from 'node:fs';
import { join, relative } from 'node:path';
import { isAsyncFunction } from 'node:util/types';
import { UUID } from './board-ledger.mjs';
import { containsSensitive, redactText } from './redact-patterns.mjs';
import { TOO_BIG_CODE } from './store.mjs';

export const DIRECTION_OWNER_PATH = 'direction-hub/owner.json';
export const DIRECTION_LOCK_PATH = 'direction-hub/write.lock';
const MAX_BYTES = 2 * 1024 * 1024;
const KEEP = 512;
const TARGET = /^dh_[0-9a-f]{32}$/;
const VERSION = /^[0-9a-f]{64}$/;
const CONTROL = /\p{Cc}/u;

export class DirectionStateError extends Error {
  constructor(code, status = 400) {
    super(code);
    this.name = 'DirectionStateError';
    this.code = code;
    this.status = status;
  }
}

const ioError = () => new DirectionStateError('IO_ERROR', 500);
const busy = () => new DirectionStateError('BUSY', 429);
const matches = (pattern, value) => typeof value === 'string' && pattern.test(value);
const natural = value => Number.isSafeInteger(value) && value >= 0;
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const exact = (value, keys) => record(value) && Reflect.ownKeys(value).length === keys.length
  && keys.every(key => Object.hasOwn(value, key));

// A closed allowlist excludes devices, ADS, trailing dots/spaces and traversal. Only
// lstat ENOENT means absent: readText also returns null for a non-directory parent.
function present(store, rel) {
  if (rel !== DIRECTION_OWNER_PATH && rel !== DIRECTION_LOCK_PATH) throw new DirectionStateError('BAD_PATH');
  const parent = join(store.root, 'direction-hub');
  const path = join(store.root, rel);
  for (const entry of [store.root, parent, path]) {
    let info;
    try { info = lstatSync(entry); }
    catch (err) {
      if (err.code === 'ENOENT') return false;
      throw err;
    }
    if (info.isSymbolicLink() || !(entry === path ? info.isFile() : info.isDirectory())) {
      if (entry === path && rel === DIRECTION_LOCK_PATH) throw busy();
      throw ioError();
    }
    if (entry !== store.root && relative(realpathSync(store.root), realpathSync(entry)) !== relative(store.root, entry)) {
      throw ioError();
    }
  }
  return true;
}

function safeText(value) {
  return typeof value === 'string' && value.isWellFormed() && value.length > 0 && Buffer.byteLength(value) <= 2000
    && [...value].length <= 500 && !CONTROL.test(value)
    && value.normalize('NFKC').trim() === value && !containsSensitive(value) && redactText(value) === value;
}

function validMark([id, mark]) {
  return matches(TARGET, id) && record(mark) && Object.keys(mark).length > 0
    && Object.entries(mark).every(([key, value]) => key === 'bookmark' ? value === true
      : (key === 'ack' || key === 'defer') && matches(VERSION, value));
}

function validMemo(memo) {
  return exact(memo, ['memoId', 'targetId', 'version', 'text', 'createdAt', 'completedAt'])
    && matches(UUID, memo.memoId) && matches(TARGET, memo.targetId) && matches(VERSION, memo.version)
    && safeText(memo.text) && natural(memo.createdAt) && (memo.completedAt === null || natural(memo.completedAt));
}

function validState(state) {
  return exact(state, ['schema', 'revision', 'updatedAt', 'marks', 'memos', 'requests'])
    && state.schema === 1 && natural(state.revision) && (state.revision === 0 ? state.updatedAt === null : natural(state.updatedAt))
    && record(state.marks) && Object.entries(state.marks).every(validMark)
    && Array.isArray(state.memos) && state.memos.every(validMemo)
    && new Set(state.memos.map(m => m.memoId)).size === state.memos.length
    && Array.isArray(state.requests) && state.requests.length === Math.min(KEEP, state.revision)
    && state.requests.every((r, i) => exact(r, ['requestId', 'fingerprint', 'revision', 'memoId'])
      && matches(UUID, r.requestId) && matches(VERSION, r.fingerprint) && (r.memoId === null || matches(UUID, r.memoId))
      && r.revision === state.revision - state.requests.length + i + 1)
    && new Set(state.requests.map(r => r.requestId)).size === state.requests.length;
}

export function readDirectionOwnerState(store) {
  try {
    if (!present(store, DIRECTION_OWNER_PATH)) {
      return { schema: 1, revision: 0, updatedAt: null, marks: {}, memos: [], requests: [] };
    }
    const text = store.readText(DIRECTION_OWNER_PATH, { maxBytes: MAX_BYTES });
    const state = JSON.parse(text);
    if (!validState(state)) throw ioError();
    return state;
  } catch (err) {
    if (!(err instanceof Error)) throw err;
    throw ioError();
  }
}

function readLock(store) {
  if (!present(store, DIRECTION_LOCK_PATH)) return null;
  try { return store.readRecord(DIRECTION_LOCK_PATH, { maxBytes: 4096 }); }
  catch (err) {
    if (err.code === TOO_BIG_CODE) return null;
    throw err;
  }
}

// Only ESRCH proves absence; an unavailable process probe must not grant ownership.
function verifiedDead(pid) {
  try { process.kill(pid, 0); return false; }
  catch (err) { return err instanceof Error && err.code === 'ESRCH'; }
}

function acquire(store, claim) {
  const path = DIRECTION_LOCK_PATH;
  present(store, path);
  try { store.writeNew(path, claim); }
  catch (err) {
    if (err.code !== 'EEXIST') throw err;
    const old = readLock(store);
    // reclaimStale uses the nonce in a tombstone filename, so constrain it before passing it on.
    if (!exact(old, ['pid', 'nonce', 'at']) || !natural(old.pid) || old.pid === 0 || old.pid > 0x7fffffff
      || !natural(old.at) || !matches(/^[a-zA-Z0-9_-]{1,128}$/, old.nonce)
      || !verifiedDead(old.pid) || !store.reclaimStale(path, old)) throw busy();
    store.writeNew(path, claim);
  }
}

export function withDirectionLock(store, fn) {
  if (isAsyncFunction(fn)) throw new DirectionStateError('ASYNC_TRANSACTION');
  const claim = { pid: process.pid, nonce: randomUUID(), at: Date.now() };
  const ownsLock = () => {
    const current = readLock(store);
    return current?.pid === claim.pid && current.nonce === claim.nonce;
  };
  try {
    acquire(store, claim);
    try { return fn(ownsLock); }
    finally { if (ownsLock()) unlinkSync(join(store.root, DIRECTION_LOCK_PATH)); }
  } catch (err) {
    if (err instanceof DirectionStateError || !(err instanceof Error)) throw err;
    if (err.code === 'EEXIST') throw busy();
    throw ioError();
  }
}

const baseKeys = ['action', 'requestId', 'targetId', 'expectedVersion', 'expectedRevision'];
const fields = {
  memo_add: ['text'], memo_complete: ['memoId'], memo_remove: ['memoId'],
  ack: [], unack: [], defer: [], undefer: [], bookmark: [], unbookmark: [],
};

function parseAction(payload) {
  const { action, requestId, targetId, expectedVersion, expectedRevision, memoId, text } = payload ?? {};
  if (typeof action !== 'string' || !Object.hasOwn(fields, action) || !exact(payload, [...baseKeys, ...fields[action]])
    || !matches(UUID, requestId) || !matches(TARGET, targetId) || !matches(VERSION, expectedVersion)
    || !natural(expectedRevision) || (fields[action].includes('memoId') && !matches(UUID, memoId))) {
    throw new DirectionStateError('BAD_PAYLOAD');
  }
  const normalized = action === 'memo_add' && typeof text === 'string' ? text.normalize('NFKC').trim() : null;
  if (action === 'memo_add' && (!safeText(normalized) || CONTROL.test(text))) throw new DirectionStateError('BAD_TEXT');
  const id = fields[action].includes('memoId') ? memoId : null;
  const tuple = [action, targetId, expectedVersion, expectedRevision, id, normalized];
  const fingerprint = createHash('sha256').update(JSON.stringify(tuple)).digest('hex');
  return { action, requestId, targetId, expectedVersion, expectedRevision, memoId: id, text: normalized, fingerprint };
}

function authorize(context, request) {
  const unavailable = () => new DirectionStateError('SOURCE_UNAVAILABLE', 503);
  let target;
  try { target = context.resolveAuthoritativeTarget(request.targetId); }
  catch (error) {
    if (!(error instanceof Error)) throw error;
    throw unavailable();
  }
  if (target == null) throw new DirectionStateError('NOT_FOUND', 404);
  if (target.unavailable || target.available === false || target.error || !matches(VERSION, target.version)
    || (target.targetId !== undefined && target.targetId !== request.targetId)) throw unavailable();
  if (context.canReadProject?.(target.projectKey) !== true) throw new DirectionStateError('UNAUTHORIZED', 403);
  if (target.version !== request.expectedVersion) throw new DirectionStateError('STALE', 409);
  if (request.action === 'defer' && target.blocking === true
    && (target.unresolved !== false || (target.tier === 1 && target.resolved !== true))) {
    throw new DirectionStateError('BLOCKING_DECISION', 409);
  }
}

// Mutate only the private, freshly parsed snapshot while the writer holds the lock.
function change(state, request, now) {
  const { action, targetId, expectedVersion: version, text, memoId } = request;
  const mark = state.marks[targetId] ?? {};
  switch (action) {
    case 'memo_add': {
      const id = randomUUID();
      state.memos.push({ memoId: id, targetId, version, text, createdAt: now, completedAt: null });
      return id;
    }
    case 'memo_complete':
    case 'memo_remove': {
      const index = state.memos.findIndex(m => m.memoId === memoId && m.targetId === targetId);
      if (index < 0) throw new DirectionStateError('NOT_FOUND', 404);
      if (action === 'memo_complete') state.memos[index].completedAt ??= now;
      else state.memos.splice(index, 1);
      return memoId;
    }
    case 'ack': mark.ack = version; break;
    case 'defer': mark.defer = version; break;
    case 'bookmark': mark.bookmark = true; break;
    case 'unack': delete mark.ack; break;
    case 'undefer': delete mark.defer; break;
    case 'unbookmark': delete mark.bookmark; break;
    default: throw new DirectionStateError('BAD_PAYLOAD');
  }
  if (Object.keys(mark).length) state.marks[targetId] = mark;
  else delete state.marks[targetId];
  return null;
}

export function applyDirectionAction(store, payload, context) {
  const request = parseAction(payload);
  const { requestId, fingerprint, expectedRevision } = request;
  return withDirectionLock(store, ownsLock => {
    const state = readDirectionOwnerState(store);
    const prior = state.requests.find(r => r.requestId === requestId);
    if (prior) {
      if (prior.fingerprint !== fingerprint) throw new DirectionStateError('REQUEST_ID_CONFLICT', 409);
      return { ok: true, revision: prior.revision, memoId: prior.memoId, duplicate: true, state };
    }
    if (state.revision !== expectedRevision) throw new DirectionStateError('STALE', 409);
    authorize(context, request);
    const now = typeof context.now === 'function' ? context.now() : context.now ?? Date.now();
    const revision = state.revision + 1;
    if (!natural(now) || !natural(revision)) throw ioError();
    const memoId = change(state, request, now);
    const requests = [...state.requests, { requestId, fingerprint, revision, memoId }].slice(-KEEP);
    const next = { ...state, updatedAt: now, revision, requests };
    // Match openStore's object serialization, including indentation and final newline.
    if (Buffer.byteLength(JSON.stringify(next, null, 2)) + 1 > MAX_BYTES) throw new DirectionStateError('LIMIT', 413);
    if (!ownsLock()) throw busy();
    present(store, DIRECTION_OWNER_PATH);
    store.replace(DIRECTION_OWNER_PATH, next);
    return { ok: true, revision, memoId, duplicate: false, state: next };
  });
}
