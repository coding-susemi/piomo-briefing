// allow: SIZE_OK — one publication state machine; the worktree permits only this module and its tests.
import { createHash, randomUUID } from 'node:crypto';
import { lstatSync, realpathSync, readdirSync, rmSync, unlinkSync } from 'node:fs';
import { join, relative } from 'node:path';
import { readRoadmapFile } from './roadmap-files.mjs';
import { TOO_BIG_CODE } from './store.mjs';

export const DIRECTION_INDEX_BYTES = 128 * 1024;
export const DIRECTION_DETAIL_BYTES = 256 * 1024;
export const DIRECTION_HOT_DETAIL_LIMIT = 100;
export const DIRECTION_PUBLISH_LOCK = 'direction-hub/publish.lock';
const data = 'direction-hub/data';
export const DIRECTION_COMMIT_PATH = `${data}/commit.json`;
export const DIRECTION_LATEST_JSON = `${data}/latest.json`;
export const DIRECTION_LATEST_JS = `${data}/latest.js`;
export const DIRECTION_ERROR_PATH = `${data}/error.json`;
const kinds = ['inbox', 'tracks', 'archive'];
const keyPattern = /^[a-f0-9]{64}$/;
const detailPattern = /^dh_[a-f0-9]{32}$/;
const integer = value => Number.isSafeInteger(value) && value >= 0;
const json = value => JSON.stringify(value)
  .replace(/</g, '\\u003c').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029').replace(/\ufffd/g, '\\ufffd');
const prefix = 'window.__briefDirection&&window.__briefDirection(';
const script = text => `${prefix}${text});`;
const hash = text => createHash('sha256').update(text).digest('hex');
const cap = rel => rel.includes('/detail-') ? DIRECTION_DETAIL_BYTES : DIRECTION_INDEX_BYTES;

class PublicationError extends Error {
  constructor(code, target) {
    super(`${code}: ${target}`);
    this.code = code;
    this.target = target;
  }
}

// The configured state root is trusted; reject redirected components even for writes.
function checked(root, rel) {
  if (!lstatSync(root, { throwIfNoEntry: false })) return null;
  let parent = realpathSync.native(root);
  const parts = rel.split('/');
  for (const [i, part] of parts.entries()) {
    const child = join(parent, part);
    const stat = lstatSync(child, { throwIfNoEntry: false });
    if (!stat) return null;
    if (stat.isSymbolicLink() || relative(parent, realpathSync.native(child)) !== part
      || (i === parts.length - 1 ? !stat.isFile() || stat.nlink !== 1 : !stat.isDirectory())) {
      throw new PublicationError('UNSAFE_PATH', rel);
    }
    parent = child;
  }
  return parent;
}

function acquire(store, record) {
  const lock = DIRECTION_PUBLISH_LOCK;
  checked(store.root, lock);
  for (let attempt = 0; attempt < 2; attempt++) {
    try { store.writeNew(lock, record); return true; }
    catch (err) {
      if (!(err instanceof Error) || err.code !== 'EEXIST') throw err;
      const stale = store.readRecord(lock, { maxBytes: 4096 });
      if (attempt || !/^[\w-]{1,128}$/.test(stale?.nonce ?? '') || !store.reclaimStale(lock, stale)) return false;
    }
  }
  return false;
}

export function publishDirectionHubLocked(store, model, opts = {}) {
  const record = { pid: process.pid, nonce: randomUUID(), at: Date.now() };
  if (!acquire(store, record)) return { ok: false, skipped: 'busy' };
  try {
    const { gen, installedGen } = opts;
    if (!integer(gen) || (installedGen !== null && !integer(installedGen))) return { ok: false, skipped: 'unknown_generation' };
    const files = {
      root: store.root,
      read(rel) {
        checked(store.root, rel);
        return store.readText(rel, { maxBytes: cap(rel) });
      },
      write(rel, text) {
        checked(store.root, rel);
        store.replace(rel, text);
      },
    };
    let current;
    try { current = readCommit(files); }
    catch (err) {
      if (!(err instanceof Error)) throw err;
      return { ok: false, skipped: 'corrupt_commit' };
    }
    let consistent;
    try { consistent = pairConsistent(files, current); }
    catch (err) {
      if (!(err instanceof Error)) throw err;
      return { ok: false, error: { code: err.code ?? 'IO_ERROR', message: err.message } };
    }
    const requiredGen = Math.max(installedGen ?? 0, current?.gen ?? 0);
    if (gen < requiredGen) return { ok: false, skipped: 'stale_generation', requiredGen, current };
    const ownerRevision = model.ownerRevision ?? 0;
    const sourceCapturedAt = [opts.sourceCapturedAt, model.sourceCapturedAt, model.generatedAt, current?.sourceCapturedAt]
      .find(Number.isFinite) ?? null;
    if (current && (ownerRevision < current.ownerRevision || (Number.isFinite(sourceCapturedAt)
      && Number.isFinite(current.sourceCapturedAt) && sourceCapturedAt < current.sourceCapturedAt))) {
      return { ok: false, skipped: 'stale_revision', current };
    }
    return publish(files, model, { ...opts, current, consistent, ownerRevision, sourceCapturedAt });
  } finally {
    const held = store.readRecord(DIRECTION_PUBLISH_LOCK, { maxBytes: 4096 });
    if (held?.pid === record.pid && held.nonce === record.nonce) unlinkSync(join(store.root, DIRECTION_PUBLISH_LOCK));
  }
}

// Hash the canonical, fully paginated bodies before inserting their self-referential key.
function snapshotKey(gen, artifacts) {
  const digest = createHash('sha256').update(`${gen}\0`);
  for (const [name, body] of artifacts) digest.update(json([name, body]));
  return digest.digest('hex');
}

function snapshot(model, { gen, ownerRevision, pageSize }) {
  if (!integer(ownerRevision)) throw new PublicationError('INVALID', 'ownerRevision');
  const ranked = model.inbox ?? [];
  const inbox = Array.isArray(ranked) ? ranked : [ranked.tier1, ranked.tier2, ranked.tier3].flat();
  const groups = { inbox, tracks: model.tracks ?? [], archive: model.archive ?? [] };
  const limit = integer(pageSize) && pageSize ? Math.min(50, pageSize) : 25;
  const context = { schema: 1, gen, ownerRevision };
  const counts = {}, pages = {}, artifacts = [];
  for (const kind of kinds) {
    const rows = groups[kind];
    const total = rows.length;
    counts[kind] = total;
    const batches = [[]];
    const header = { ...context, kind, total };
    const probe = { key: '0'.repeat(64), ...header, page: total, totalPages: total, items: [] };
    const budget = DIRECTION_INDEX_BYTES - Buffer.byteLength(script(json(probe)));
    let used = 0;
    for (const row of rows) {
      const size = Buffer.byteLength(json(row));
      if (size > budget) throw new PublicationError('LIMIT', kind);
      if (batches.at(-1).length === limit || used + size > budget) {
        batches.push([]);
        used = 0;
      }
      batches.at(-1).push(row);
      used += size + 1;
    }
    const totalPages = batches.length;
    pages[kind] = totalPages;
    batches.forEach((items, page) => artifacts.push([`${kind}-${page}`, { ...header, page, totalPages, items }]));
  }
  const hot = new Map();
  for (const row of [...inbox, ...groups.archive, ...groups.tracks]) {
    if (hot.size === DIRECTION_HOT_DETAIL_LIMIT) break;
    if (row.trackKey && !row.id) continue;
    if (typeof row.id !== 'string' || !detailPattern.test(row.id)) throw new PublicationError('INVALID', 'direction id');
    if (!hot.has(row.id)) hot.set(row.id, model.details?.[row.id] ?? row);
  }
  for (const [id, detail] of hot) artifacts.push([`detail-${id}`, { ...context, kind: 'detail', id, items: [detail] }]);
  const key = snapshotKey(gen, artifacts);
  return { key, counts, pages, artifacts, hotDetailIds: [...hot.keys()] };
}

function writeArtifacts(files, { key, artifacts }) {
  for (const [name, body] of artifacts) {
    const base = `${data}/${key}/${name}`;
    const text = json({ key, ...body });
    const js = script(text);
    if (Buffer.byteLength(js) > cap(base)) throw new PublicationError('LIMIT', name);
    for (const [path, content] of [[`${base}.json`, text], [`${base}.js`, js]]) {
      const existing = files.read(path);
      if (existing === null) files.write(path, content);
      else if (existing !== content) throw new PublicationError('IMMUTABLE', path);
    }
  }
}

function commitFor(descriptor, committedAt) {
  const { schema, key, gen, ownerRevision, publishSeq, sourceCapturedAt } = descriptor;
  const text = json(descriptor);
  return { schema, key, gen, ownerRevision, publishSeq, sourceCapturedAt, jsonSha256: hash(text),
    jsSha256: hash(script(text)), committedAt, lastGoodDescriptor: descriptor };
}

const descriptorFields = new Set(['ok', 'schema', 'kind', 'id', 'key', 'gen', 'publishSeq', 'sourceCapturedAt',
  'generatedAt', 'ownerRevision', 'counts', 'coverage', 'pages', 'hasItems', 'readOnly']);

function validateDescriptor(d) {
  if (d?.ok !== true || d.schema !== 1 || d.kind !== 'latest' || d.id !== ''
    || Object.keys(d).some(field => !descriptorFields.has(field))
    || typeof d.key !== 'string' || !keyPattern.test(d.key)
    || !integer(d.gen) || !integer(d.ownerRevision) || !integer(d.publishSeq) || !d.publishSeq
    || !(d.sourceCapturedAt === null || Number.isFinite(d.sourceCapturedAt)) || !Number.isFinite(d.generatedAt)
    || !d.coverage || typeof d.coverage !== 'object' || Array.isArray(d.coverage) || typeof d.readOnly !== 'boolean'
    || !kinds.every(k => integer(d.counts?.[k]) && integer(d.pages?.[k]) && d.pages[k] > 0 && d.pages[k] <= Math.max(1, d.counts[k]))
    || Object.keys(d.pages).length !== kinds.length || d.hasItems !== kinds.some(k => d.counts[k] > 0)) {
    throw new PublicationError('INVALID', DIRECTION_LATEST_JSON);
  }
}

function readCommit(files) {
  const text = files.read(DIRECTION_COMMIT_PATH);
  if (text === null) return null;
  const record = JSON.parse(text);
  const d = record?.lastGoodDescriptor;
  validateDescriptor(d);
  const { hotDetailIds, previousKeys } = record;
  if (!Number.isFinite(record.committedAt)
    || !Array.isArray(hotDetailIds) || hotDetailIds.length > DIRECTION_HOT_DETAIL_LIMIT
    || !hotDetailIds.every(id => typeof id === 'string' && detailPattern.test(id))
    || !Array.isArray(previousKeys) || previousKeys.length > 2
    || !previousKeys.every(key => typeof key === 'string' && keyPattern.test(key))) {
    throw new PublicationError('INVALID', DIRECTION_COMMIT_PATH);
  }
  const expected = commitFor(d, record.committedAt);
  if (Object.keys(expected).some(k => record[k] !== expected[k])) throw new PublicationError('INVALID', DIRECTION_COMMIT_PATH);
  return record;
}

function pairConsistent(files, record) {
  try {
    const text = files.read(DIRECTION_LATEST_JSON);
    const js = files.read(DIRECTION_LATEST_JS);
    if (!record || !text || !js?.startsWith(prefix) || !js.endsWith(');')) return false;
    const offline = JSON.parse(js.slice(prefix.length, -2));
    return text === json(offline) && text === json(record.lastGoodDescriptor)
      && hash(text) === record.jsonSha256 && hash(js) === record.jsSha256;
  } catch (err) {
    if (err instanceof SyntaxError || (err instanceof Error && err.code === TOO_BIG_CODE)) return false;
    throw err;
  }
}

function replacePair(files, record) {
  const text = json(record.lastGoodDescriptor);
  if (Buffer.byteLength(script(text)) > DIRECTION_INDEX_BYTES) throw new PublicationError('LIMIT', DIRECTION_LATEST_JS);
  files.write(DIRECTION_LATEST_JSON, text);
  files.write(DIRECTION_LATEST_JS, script(text));
  if (!pairConsistent(files, record)) throw new PublicationError('VERIFY', DIRECTION_LATEST_JSON);
}

function publish(files, model, opts) {
  const { current, consistent, sourceCapturedAt, gen, ownerRevision } = opts;
  let attempted = false;
  let record;
  try {
    const plan = snapshot(model, opts);
    const { key, counts, pages, hotDetailIds } = plan;
    const coverage = model.coverage ?? {};
    const readOnly = opts.readOnly ?? model.readOnly ?? false;
    if (consistent && !opts.force && key === current.key && gen === current.gen && ownerRevision === current.ownerRevision
      && sourceCapturedAt === current.sourceCapturedAt && readOnly === current.lastGoodDescriptor.readOnly
      && json(coverage) === json(current.lastGoodDescriptor.coverage)) {
      return { ok: true, skipped: 'unchanged', key, descriptor: current.lastGoodDescriptor };
    }
    const previousKeys = current ? [current.key, ...current.previousKeys].filter(k => k !== key).slice(0, 2) : [];
    const now = Number.isFinite(opts.now) ? opts.now : Date.now();
    const descriptor = {
      ok: true, schema: 1, kind: 'latest', id: '', key, gen, publishSeq: (current?.publishSeq ?? 0) + 1, sourceCapturedAt,
      generatedAt: Number.isFinite(model.generatedAt) ? model.generatedAt : now, ownerRevision, counts, coverage,
      pages, hasItems: kinds.some(k => counts[k] > 0), readOnly,
    };
    if (!integer(descriptor.publishSeq)) throw new PublicationError('LIMIT', 'publishSeq');
    validateDescriptor(descriptor);
    // Recovery and pruning metadata stay private, outside the public latest envelope.
    record = { ...commitFor(descriptor, now), previousKeys, hotDetailIds };
    const commitText = json(record);
    if (Buffer.byteLength(commitText) > DIRECTION_INDEX_BYTES) throw new PublicationError('LIMIT', DIRECTION_COMMIT_PATH);
    writeArtifacts(files, plan);
    attempted = true;
    replacePair(files, record);
    files.write(DIRECTION_COMMIT_PATH, commitText);
  } catch (err) {
    if (!(err instanceof Error)) throw err;
    return failure(files, { current, attempted, consistent }, err);
  }
  const result = { ok: true, key: record.key, descriptor: record.lastGoodDescriptor };
  if (consistent) {
    try { prune(files, record); }
    catch (err) {
      if (!(err instanceof Error)) throw err;
      return { ...result, cleanupError: err.message };
    }
  }
  return result;
}

function* priorBodies(files, { key, lastGoodDescriptor: { pages }, hotDetailIds }) {
  function read(name) {
    const path = `${data}/${key}/${name}`;
    const text = files.read(`${path}.json`);
    const { key: stored, ...body } = JSON.parse(text);
    if (stored !== key || text !== json({ key, ...body }) || files.read(`${path}.js`) !== script(text)) {
      throw new PublicationError('VERIFY', path);
    }
    return [name, body];
  }
  for (const kind of kinds) {
    for (let page = 0; page < pages[kind]; page++) yield read(`${kind}-${page}`);
  }
  for (const id of hotDetailIds) yield read(`detail-${id}`);
}

function failure(files, { current, attempted, consistent }, err) {
  const error = { code: err.code ?? 'IO_ERROR', message: err.message, target: err.target ?? null };
  const result = { ok: false, error };
  if (attempted && !current) result.initialPublishAborted = true;
  if (current && (attempted || !consistent)) {
    try {
      if (snapshotKey(current.gen, priorBodies(files, current)) !== current.key) {
        throw new PublicationError('VERIFY', current.key);
      }
      replacePair(files, current);
      result.descriptor = current.lastGoodDescriptor;
      result.key = current.key;
    } catch (restore) {
      if (!(restore instanceof Error)) throw restore;
      result.recoveryFailed = true;
      error.recovery = restore.message;
    }
  }
  try { files.write(DIRECTION_ERROR_PATH, json(result)); }
  catch (recordErr) {
    if (!(recordErr instanceof Error)) throw recordErr;
    error.recordFailed = true;
  }
  return result;
}

// Keep committed history, not directory mtimes: failed attempts can be newer than the last good snapshots.
function prune(files, record) {
  const disk = readCommit(files);
  if (disk?.key !== record.key || disk.publishSeq !== record.publishSeq || !pairConsistent(files, disk)) return;
  const keep = new Set([disk.key, ...disk.previousKeys]);
  const root = join(files.root, data);
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (entry.isDirectory() && keyPattern.test(entry.name) && !keep.has(entry.name)) {
      rmSync(join(root, entry.name), { recursive: true });
    }
  }
}

const artifact = /^\/direction-hub\/data\/[a-f0-9]{64}\/(?:(?:inbox|tracks|archive)-\d+|detail-dh_[a-f0-9]{32})\.json$/;

export function readDirectionArtifact(stateDir, pathname) {
  if (typeof stateDir !== 'string' || !stateDir || typeof pathname !== 'string') return null;
  const latest = pathname === `/${DIRECTION_LATEST_JSON}`;
  if (!latest && !artifact.test(pathname)) return null;
  const read = rel => {
    const file = checked(stateDir, rel);
    return file && readRoadmapFile(file, cap(rel));
  };
  try {
    if (!latest) return read(pathname.slice(1));
    const files = { read };
    const record = readCommit(files);
    return pairConsistent(files, record) ? json(record.lastGoodDescriptor) : null;
  } catch (err) {
    if (err instanceof PublicationError || err instanceof SyntaxError
      || (err instanceof Error && ['ENOENT', 'ENOTDIR'].includes(err.code))) return null;
    throw err;
  }
}

export function buildDirectionCatalogue(descriptor) {
  if (!descriptor) return null;
  const { schema, key, gen, ownerRevision, publishSeq, sourceCapturedAt, counts, pages } = descriptor;
  const summary = { schema, key, gen, ownerRevision, publishSeq, sourceCapturedAt, counts, pages };
  if (Buffer.byteLength(json(summary)) >= 2048) throw new PublicationError('LIMIT', 'directionCatalogue');
  return summary;
}
