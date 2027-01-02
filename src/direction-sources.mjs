// allow: SIZE_OK — the assigned single reader owns both adapters and their shared privacy boundary.
import { createHash } from 'node:crypto';
import nodeFs from 'node:fs';
import { homedir } from 'node:os';
import { join, posix, relative, win32 } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { classifyProject, UNCLASSIFIED_SLUG } from './project-hub/identity.mjs';
import { redactText } from './redact-patterns.mjs';

const freeze = Object.freeze;
const bounds = { queue: 8 * 1024 * 1024, lane: 256 * 1024, report: 16 * 1024, reports: 64 * 1024 };
const same = (a, b) => ['dev', 'ino', 'size', 'mtimeMs'].every(key => a[key] === b[key]);
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const status = error => {
  if (!(error instanceof Error)) throw error;
  return error.code === 'ENOENT' ? 'missing' : 'error';
};

export function createSourceCache({ maxBytes = 32 * 1024 * 1024 } = {}) {
  const entries = new Map();
  const budget = Math.min(maxBytes, 32 * 1024 * 1024);
  let used = 0;
  function remove(key) {
    used -= entries.get(key)?.bytes ?? 0;
    entries.delete(key);
  }
  return {
    get(key, stat, now) {
      const hit = entries.get(key);
      if (!hit || !same(stat, hit.stat) || now < hit.at || now - hit.at > 2000) return;
      entries.delete(key);
      entries.set(key, hit);
      return hit.buffer;
    },
    put(key, stat, { buffer, at }) {
      const bytes = buffer.buffer.byteLength + Buffer.byteLength(key);
      if (at - stat.mtimeMs <= 2000 || bytes > budget || entries.get(key)?.at > at) return;
      remove(key);
      while (used + bytes > budget) remove(entries.keys().next().value);
      entries.set(key, { stat, buffer, at, bytes });
      used += bytes;
    },
  };
}

// One read protocol: a sync adapter returns values, the promises adapter suspends at the same yields.
function run(job, input, method = 'next') {
  let step = job[method](input);
  while (!step.done) {
    if (step.value instanceof Promise) return step.value.then(value => run(job, value), error => run(job, error, 'throw'));
    step = job.next(step.value);
  }
  return step.value;
}

function syncFiles(fs) {
  return {
    lstat: fs.lstatSync, realpath: fs.realpathSync, readdir: fs.readdirSync,
    open(path, flags) {
      const fd = fs.openSync(path, flags);
      return {
        stat: () => fs.fstatSync(fd), close: () => fs.closeSync(fd),
        read: (buffer, { offset, length, position }) => ({ bytesRead: fs.readSync(fd, buffer, offset, length, position) }),
      };
    },
  };
}

function* checked(fs, parent, name) {
  const path = parent ? join(parent, name) : name;
  const stat = yield fs.lstat(path);
  if (stat.isSymbolicLink()) throw new TypeError('link');
  const real = yield fs.realpath(path);
  if (parent && relative(parent, real) !== name) throw new TypeError('containment');
  return { path: real, stat };
}

function* bounded(io, parent, { name, kind }) {
  const { fs, now, cache } = io;
  const limit = Math.min(bounds[kind], io.limits?.[kind] ?? bounds[kind]);
  const { path, stat } = yield* checked(fs, parent, name);
  const json = kind === 'queue' || kind === 'lane';
  if (!stat.isFile() || (json && stat.size > limit)) throw new RangeError('invalid source');
  const key = `${path}:${limit}`;
  const hit = cache?.get(key, stat, now);
  const clipped = stat.size > limit;
  if (hit) return { bytes: hit, clipped };
  const handle = yield fs.open(path, nodeFs.constants.O_RDONLY | nodeFs.constants.O_NOFOLLOW);
  try {
    const before = yield handle.stat();
    if (!same(stat, before) || !before.isFile()) throw new TypeError('changed');
    const size = Math.min(before.size, limit);
    const offset = kind === 'reports' ? before.size - size : 0;
    const buffer = Buffer.alloc(size + Number(json));
    let got = 0;
    while (got < buffer.length) {
      const { bytesRead } = yield handle.read(buffer, { offset: got, length: buffer.length - got, position: offset + got });
      if (!bytesRead) break;
      got += bytesRead;
    }
    if (got !== size || !same(before, yield handle.stat())) throw new TypeError('torn');
    const bytes = buffer.subarray(0, size);
    cache?.put(key, before, { buffer: bytes, at: now });
    return { bytes, clipped };
  } finally { yield handle.close(); }
}

const decode = (bytes, stream = false) => new TextDecoder('utf-8', { fatal: true }).decode(bytes, { stream });
function parseRecord(bytes) {
  const record = JSON.parse(decode(bytes));
  if (!object(record)) throw new TypeError('invalid record');
  return record;
}

function readTail({ bytes, clipped }) {
  const reports = [];
  const denyReports = [];
  let end = bytes.lastIndexOf(10) + 1;
  let partial = clipped || end !== bytes.length;
  let denyPartial = clipped || end !== bytes.length;
  let count = 0;
  while (end > 0) {
    if (bytes[end - 1] === 10) end--;
    if (!end) break;
    const start = bytes.lastIndexOf(10, end - 1) + 1;
    if (!start && clipped) break;
    try {
      const record = parseRecord(bytes.subarray(start, end));
      if (count < 32) reports.push(record);
      else {
        partial = true;
        denyReports.push(record);
      }
    } catch (error) {
      if (!(error instanceof SyntaxError || error instanceof TypeError)) throw error;
      partial = true;
      denyPartial = true;
    }
    count++;
    end = start;
  }
  return { reports: reports.reverse(), denyReports, partial, denyPartial };
}

const validKey = key => /^[\p{L}\p{N}_-][\p{L}\p{N}_.-]*$/u.test(key)
  && !key.includes('..') && !key.endsWith('.') && !/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(key);

function* lanePart(io, parent, entry) {
  const { name } = entry;
  const directory = entry.isDirectory();
  if (name.startsWith('brief-attempt-') || (!directory && entry.isFile() && !name.endsWith('.json'))) return;
  const key = directory ? name : name.slice(0, -5);
  if (!validKey(key) || !(directory || entry.isFile())) return 'partial';
  try {
    if (!directory) return { key, data: parseRecord((yield* bounded(io, parent, { name, kind: 'lane' })).bytes) };
    const dir = yield* checked(io.fs, parent, name);
    if (!dir.stat.isDirectory()) return 'partial';
    const part = { key, report: '', reports: [], partial: false, denyPartial: false };
    for (const [kind, file] of [['report', 'report.md'], ['reports', 'reports.jsonl']]) {
      try {
        const piece = yield* bounded(io, dir.path, { name: file, kind });
        if (kind === 'report') {
          part.report = decode(piece.bytes, piece.clipped);
          part.partial = piece.clipped;
        } else {
          const tail = readTail(piece);
          part.reports = tail.reports;
          part.denyReports = tail.denyReports;
          part.partial ||= tail.partial;
          part.denyPartial ||= tail.denyPartial;
        }
      } catch (error) {
        if (status(error) !== 'missing') {
          part.partial = true;
          part.denyPartial = true;
        }
      }
    }
    return part;
  } catch (error) { return status(error); }
}

function* load(io, root) {
  const coverage = { queue: 'missing', lanes: 'missing' };
  const lanes = new Map();
  let queue = {};
  let lanesDenyOk = false;
  if (root) {
    let base;
    try {
      const dir = yield* checked(io.fs, null, root);
      if (!dir.stat.isDirectory()) throw new TypeError('invalid root');
      base = dir.path;
    } catch (error) { coverage.queue = coverage.lanes = status(error); }
    if (base) {
      try {
        const piece = yield* bounded(io, base, { name: 'work-queue.json', kind: 'queue' });
        queue = parseRecord(piece.bytes);
        coverage.queue = 'ok';
      } catch (error) { coverage.queue = status(error); }
      let lanesMissing = false;
      try {
        const lanesPath = join(base, 'lanes');
        let stat;
        try {
          stat = yield io.fs.lstat(lanesPath);
        } catch (error) {
          if (status(error) === 'missing') {
            lanesMissing = true;
            coverage.lanes = 'missing';
            lanesDenyOk = true;
          } else {
            throw error;
          }
        }
        if (!lanesMissing) {
          if (stat.isSymbolicLink()) throw new TypeError('link');
          const real = yield io.fs.realpath(lanesPath);
          if (relative(base, real) !== 'lanes') throw new TypeError('containment');
          if (!stat.isDirectory()) throw new TypeError('invalid lanes');
          const entries = yield io.fs.readdir(real, { withFileTypes: true });
          coverage.lanes = 'ok';
          lanesDenyOk = true;
          for (let index = 0; index < entries.length; index += 8) {
            const jobs = entries.slice(index, index + 8).map(entry => run(lanePart(io, real, entry)));
            for (const part of io.sync ? jobs : yield Promise.all(jobs)) {
              if (!part) continue;
              if (!part.key || part.partial) coverage.lanes = 'partial';
              if (!part.key || part.denyPartial) lanesDenyOk = false;
              if (part.key) lanes.set(part.key, { ...lanes.get(part.key), ...part });
            }
          }
        }
      } catch (error) {
        coverage.lanes = status(error);
        lanesDenyOk = false;
      }
    }
  }
  return snapshot(queue, lanes, coverage, { lanesDenyOk });
}

const groups = `activeLanes completedLanes recentCompleted completedRecent deferredMemos pendingActions
  pendingAfterRestart savedRoadmaps orderedRoadmap ownerDecisions ownerNotes queue`.split(/\s+/);
const numeric = new Set(`order step count seq total revision port at openedAt startedAt closedAt updatedAt completedAt
  requestedAt recordedAt createdAt decidedAt approvedAt`.split(/\s+/));
const flags = new Set(['resolved', 'nextActionResolved', 'followUpResolved', 'requiresOwner', 'ownerIntervention']);
const lists = new Set(['items', 'lanes', 'orderedFollowups']);
const fields = new Set([...flags, ...lists, ...numeric, ...Array.from(numeric).filter(key => key.endsWith('At')).map(key => `${key}Kst`),
  ...`key id title name pane agent model status summary notes note text task state event type project
  nextAction followUp projectId projectKey cwd repo targetRepo targetArea priority trigger source laneId laneKey rule
  choice decision autoExecuteAfterPlanOkay commit branch pushed verdict`.split(/\s+/)]);
const actionFields = new Set('title name task summary text note key status state'.split(' '));
const deviceFields = new Set(`title app status state laneKey laneId project projectId projectKey targetRepo targetArea repo
  at atKst requestedAt requestedAtKst createdAt createdAtKst updatedAt updatedAtKst`.split(/\s+/));
const pendingDevice = new Set(`pending awaiting_owner waiting_for_owner awaiting_owner_confirmation awaiting_owner_approval
  needs_owner owner_required pending_owner pending_device_test pending_install awaiting_device_test`.split(/\s+/));

const normalize = value => value.normalize('NFKC').replace(/[\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g, '');
const GIT_SHA = /^[0-9a-f]{7,40}$/i;
const textLike = value => typeof value === 'string' || Number.isFinite(value);
const foldToken = token => normalize(String(token)).toLowerCase();
function denied(value, tokens) {
  const folded = value.toLowerCase();
  for (const token of tokens) if (token && folded.includes(token)) return true;
  return false;
}
function sanitize(raw, tokens) {
  const value = normalize(raw).replaceAll(homedir(), '~').replace(/(?:[a-z]:[\\/]users|\/users|\/home)[\\/][^\\/\r\n]+[\\/]/gi, '~/');
  if (/(?:mon|bash)_[\w-]+|[a-z]:users/i.test(value) || denied(value, tokens)) return '[REDACTED]';
  return redactText(value);
}
export function sanitizeHubText(raw, denySet = []) {
  return sanitize(raw, Array.from(denySet, foldToken));
}

// Keep normalized tokens and coverage provenance private, even when a source snapshot is inspected or serialized.
const denyContextByQueue = new WeakMap();
export function hasCompleteDenyContext(sources) {
  const context = denyContextByQueue.get(sources?.queue);
  return Boolean(context?.complete) && sources?.coverage?.queue === 'ok';
}
export function sourceSanitizer(sources = {}) {
  const context = denyContextByQueue.get(sources?.queue);
  if (!context?.complete || sources?.coverage?.queue !== 'ok') {
    return text => (normalize(text).trim() ? '[REDACTED]' : '');
  }
  return text => sanitize(text, context.deny);
}

export function sameDirectionSources(a, b) {
  const ctxA = denyContextByQueue.get(a?.queue);
  const ctxB = denyContextByQueue.get(b?.queue);
  return isDeepStrictEqual(a, b)
    && isDeepStrictEqual(ctxA?.deny, ctxB?.deny)
    && Boolean(ctxA?.complete) === Boolean(ctxB?.complete);
}

function secrets(queue, lanes) {
  const deny = new Set();
  const pending = [queue, ...lanes.values()];
  for (const record of pending) {
    for (const [key, value] of Object.entries(record)) {
      if (value && typeof value === 'object') pending.push(value);
      else if (textLike(value) && /(?:serial|monitorId|bashId|sha256\w*|hash|digest|checksum)$/i.test(key)) deny.add(foldToken(value));
      else if (/apk|install/i.test(key)) for (const hex of foldToken(value).match(/[a-f0-9]{8,}/g) ?? []) deny.add(hex);
    }
  }
  return deny;
}

// The model needs an absolute cwd, but the source snapshot must not contain path components.
function privateCwd(value) {
  const path = value.trim().normalize('NFC').replaceAll('\\', '/');
  if (!/^(?:[a-z]:\/|\/)/i.test(path) || /[\0-\x1f]/.test(path)) return;
  const windows = /^(?:[a-z]:\/|\/\/[^/]+\/[^/]+)/i.test(path);
  const canonical = windows ? win32.normalize(path).toLowerCase() : posix.normalize(path);
  return '/cwd/' + createHash('sha256').update(canonical.replace(/[\\/]$/, '')).digest('base64url');
}

function hasLaneIdentifier(row) {
  const key = row.key || row.laneKey || row.id || row.laneId;
  return typeof key === 'string' && key.trim() !== '' && key.trim() !== '[REDACTED]';
}

function snapshot(source, parts, coverage, { lanesDenyOk = false } = {}) {
  const deny = secrets(source, parts);
  const clean = text => sanitize(text, deny);
  function project(record, allowed = fields) {
    const row = {};
    for (const [key, value] of Object.entries(record)) {
      if (!allowed.has(key)) continue;
      // Local references are derived from the raw value first: the general sanitizer below strips paths and
      // redacts every 32+ hex run, which would erase a full 40-char commit SHA and the cwd's project-hub slug.
      if (key === 'cwd') {
        const cwd = typeof value === 'string' && privateCwd(value);
        if (cwd) {
          row.cwd = cwd;
          const { projectSlug } = classifyProject({ cwd: value });
          if (projectSlug !== UNCLASSIFIED_SLUG) row.projectSlug = projectSlug;
        }
      } else if (key === 'commit' && typeof value === 'string' && GIT_SHA.test(value.trim()) && !denied(value.trim(), deny)) {
        row.commit = value.trim().toLowerCase();
      } else if (flags.has(key)) {
        if (typeof value === 'boolean') row[key] = value;
      } else if (lists.has(key)) {
        if (Array.isArray(value)) row[key] = freeze(value.filter(item => typeof item === 'string').map(clean));
      } else if (numeric.has(key) && Number.isFinite(value)) row[key] = denied(String(value), deny) ? '[REDACTED]' : value;
      else if (textLike(value)) row[key] = clean(String(value));
      else if ((key === 'nextAction' || key === 'followUp') && object(value)) row[key] = project(value, actionFields);
      else if (allowed === fields && typeof value === 'boolean') row[key] = value;
    }
    return freeze(row);
  }
  const queue = {};
  for (const group of groups) {
    let rows = source[group] ?? [];
    if (group === 'orderedRoadmap') rows = rows.steps ?? rows;
    if (['ownerDecisions', 'ownerNotes'].includes(group) && object(rows)) {
      rows = Object.entries(rows).map(([key, item]) => object(item) ? { ...item, key } : item);
    }
    const valid = Array.isArray(rows) && rows.every(object);
    if (!valid) coverage.queue = 'partial';
    const projected = Array.isArray(rows) ? rows.filter(object).map(row => project(row)) : [];
    // Only an explicit list of identifiable lanes can attest to active coverage.
    if (group === 'activeLanes' && (!valid || source[group] == null || !projected.every(hasLaneIdentifier))) queue[group] = null;
    else queue[group] = freeze(projected);
  }
  const installs = Array.isArray(source.s25Installs) ? source.s25Installs : [];
  const requests = [];
  for (const row of installs) {
    if (!object(row) || row.installedAt != null || row.installedAtKst != null ||
      row.requiresOwner === false || row.ownerIntervention === false) continue;
    const state = row.status || row.state;
    if (typeof state === 'string' && pendingDevice.has(state.trim().toLowerCase())) requests.push(project(row, deviceFields));
    else if (!state && (row.requiresOwner === true || row.ownerIntervention === true)) {
      requests.push(project({ ...row, status: 'pending_owner' }, deviceFields));
    }
  }
  queue.s25Installs = freeze(requests);
  const lanes = new Map();
  for (const [key, { data, report = '', reports = [] }] of parts) {
    if (clean(key) !== key) { coverage.lanes = 'partial'; continue; }
    lanes.set(key, freeze({ ...project(data ?? {}), key, report: clean(report), reports: freeze(reports.map(row => project(row))) }));
  }
  const reject = () => { throw new TypeError('read-only lanes'); };
  for (const method of ['set', 'delete', 'clear']) Object.defineProperty(lanes, method, { value: reject });
  // Legacy lanes/ records are evidence only: they can never write or complete a canonical project-hub item.
  Object.defineProperties(lanes, { readOnly: { value: true }, denyComplete: { value: true } });
  const complete = coverage.queue === 'ok' && lanesDenyOk;
  denyContextByQueue.set(queue, { deny, complete });
  return freeze({ queue: freeze(queue), lanes: freeze(lanes), coverage: freeze(coverage) });
}

function read({ doriStateDir, fs = nodeFs, now = Date.now(), cache, limits }, sync) {
  const files = doriStateDir && (sync ? syncFiles(fs) : fs.promises ?? fs);
  return run(load({ fs: files, sync, now: typeof now === 'function' ? now() : now, cache, limits }, doriStateDir));
}

export async function readDirectionSources(options = {}) { return read(options, false); }
export function readDirectionSourcesSync(options = {}) { return read(options, true); }
