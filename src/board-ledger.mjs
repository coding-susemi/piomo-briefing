// Only writers take write.lock. Render and asset GC read atomic snapshots without
// taking this lock; publishing, asset ingestion and other locks belong outside it.
import { randomUUID } from 'node:crypto';
import { readdirSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { isAsyncFunction } from 'node:util/types';
import { isPidAlive } from './store.mjs';

// hostPid survives idle turns and is removed at shutdown. Older hosts only
// expose the running process. Missing metadata is never proof of a shutdown.
export function sessionAlive(meta) {
  return isPidAlive(meta.hostPid) || (meta.running === true && isPidAlive(meta.pid));
}

export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
export const PROJECT_ID = new RegExp(`^prj_${UUID.source.slice(1)}`);
export const PLAN_INSTANCE_ID = /^pi_[0-9a-f]{64}$/;
export const SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const LOCK = 'board-v1/write.lock';
const MAX_BYTES = 2 * 1024 * 1024;

export class BoardError extends Error {
  constructor(code, status = 400) {
    super(code);
    this.name = 'BoardError';
    this.code = code;
    this.status = status;
  }
}

export function requireId(value, pattern) {
  if (typeof value !== 'string' || !pattern.test(value)) throw new BoardError('BAD_ID');
  return value;
}

function checkRecordPath(rel) {
  if (typeof rel !== 'string' || !/^(?:board-v1|sessions|claims|decision-closures)\//.test(rel)
    || rel.split('/').some(segment => !SESSION_ID.test(segment) || segment.endsWith('.')
      || /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(segment))) throw new BoardError('BAD_PATH');
}

export function boardEntries(store, rel) {
  checkRecordPath(rel);
  try { return readdirSync(join(store.root, rel)); }
  catch (err) {
    if (err.code === 'ENOENT') return [];
    throw new BoardError('IO_ERROR', 500);
  }
}

// A missing session is not a shutdown receipt.
export function requirePlanOwner(store, record, previous) {
  if (previous === record.ownerSessionId) return;
  const meta = readBoardRecord(store, `sessions/${requireId(previous, SESSION_ID)}/meta.json`);
  if (!meta || meta.sessionId !== previous || meta.projectId !== record.projectId
    || (meta.hostPid !== undefined && !(Number.isInteger(meta.hostPid) && meta.hostPid > 0))
    || (meta.running === true && !(Number.isInteger(meta.pid) && meta.pid > 0))
    || sessionAlive(meta)) throw new BoardError('LIVE_OWNER', 409);
}

// readRecord intentionally collapses broken JSON into null; that would let a
// writer silently replace a damaged registry with an empty one.
export function readBoardRecord(store, rel, maxBytes = MAX_BYTES) {
  checkRecordPath(rel);
  try {
    const text = store.readText(rel, { maxBytes });
    if (text === null) return null;
    const record = JSON.parse(text);
    if (!record || typeof record !== 'object' || Array.isArray(record)) throw new BoardError('IO_ERROR', 500);
    return record;
  } catch (err) {
    if (!(err instanceof Error)) throw err;
    throw new BoardError('IO_ERROR', 500);
  }
}

export function replaceBoardRecord(store, rel, record) {
  checkRecordPath(rel);
  if (!rel.startsWith('board-v1/')) throw new BoardError('BAD_PATH');
  const text = JSON.stringify(record) + '\n';
  if (Buffer.byteLength(text) > MAX_BYTES) throw new BoardError('LIMIT', 413);
  try { store.replace(rel, text); }
  catch (err) {
    if (!(err instanceof Error)) throw err;
    throw new BoardError('IO_ERROR', 500);
  }
}

export const DEFAULT_BOARD_FLAGS = Object.freeze({
  projectBindings: true, visualFeedbackWrite: true, compactHome: true, officeHidden: true,
  notifications: false, projectHub: true, projectAggregation: true, projectDeepLinks: true,
  lessonCandidates: true, lessonPromotion: false, lessonRecommendations: true,
});
const safe = Object.freeze(Object.fromEntries(Object.keys(DEFAULT_BOARD_FLAGS).map(key => [key, false])));

export function readBoardFlags(store) {
  const defaults = DEFAULT_BOARD_FLAGS;
  try {
    const flags = readBoardRecord(store, 'board-v1/flags.json', 16384);
    if (flags === null) return defaults;
    if (Object.entries(flags).some(([k, v]) => !Object.hasOwn(defaults, k) || typeof v !== 'boolean')) return safe;
    return Object.freeze({ ...defaults, ...flags });
  } catch (error) {
    if (error instanceof BoardError && error.code === 'IO_ERROR') return safe;
    throw error;
  }
}

function exclusive(store, lock, action) {
  const { rel, id, answer } = lock;
  const record = { id, pid: process.pid, nonce: randomUUID(), at: Date.now() };
  try {
    try { store.writeNew(rel, record); }
    catch (err) {
      if (err.code !== 'EEXIST') throw err;
      // Empty while a rival is writing, malformed or unknown nonce: never steal it.
      const old = store.readRecord(rel, { maxBytes: 4096 });
      if (!old || typeof old.nonce !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(old.nonce)
        || !Number.isSafeInteger(old.pid) || old.pid <= 0 || old.at == null || isPidAlive(old.pid)
        || (answer && store.readText(answer) !== null) || !store.reclaimStale(rel, old)) {
        throw new BoardError('BUSY', 429);
      }
      store.writeNew(rel, record);
    }
  } catch (err) {
    if (err instanceof BoardError) throw err;
    if (err.code === 'EEXIST') throw new BoardError('BUSY', 429);
    throw new BoardError('IO_ERROR', 500);
  }
  try { return action(); }
  finally {
    const current = readBoardRecord(store, rel, 4096);
    if (current?.nonce === record.nonce && current.pid === record.pid) unlinkSync(join(store.root, rel));
  }
}

// This capability exists only inside the synchronous board transaction. It
// cannot be reused later or nested with another claim. /decide and /answer
// take this same claim and recheck closures before committing an answer.
export function withBoardLock(store, action) {
  if (isAsyncFunction(action)) throw new BoardError('ASYNC_TRANSACTION');
  return exclusive(store, { rel: LOCK }, () => {
    let available = true;
    const withDecisionClaim = (id, change) => {
      if (isAsyncFunction(change)) throw new BoardError('ASYNC_TRANSACTION');
      if (!available || !Number.isSafeInteger(id) || id <= 0) throw new BoardError('BAD_CLAIM');
      const name = String(id).padStart(6, '0') + '.json';
      const lock = { id, rel: `claims/${name}`, answer: `answers/${name}` };
      available = false;
      try {
        return exclusive(store, lock, () => {
          if (store.readText(lock.answer) !== null) throw new BoardError('ANSWERED', 409);
          if (store.readText(`decision-closures/${name}`) !== null) throw new BoardError('CLOSED', 409);
          return change();
        });
      } finally { available = true; }
    };
    try { return action(withDecisionClaim); }
    finally { available = false; }
  });
}
