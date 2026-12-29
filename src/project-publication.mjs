// Bounded dual (.json + offline .js) paginated publication for project snapshots.
import { createHash } from 'node:crypto';
import { lstatSync, realpathSync } from 'node:fs';
import { relative, resolve } from 'node:path';
import { PROJECT_ID } from './board-ledger.mjs';
import { readRoadmapFile } from './roadmap-files.mjs';
import { TOO_BIG_CODE } from './store.mjs';

export const PROJECT_INDEX_BYTES = 128 * 1024;
export const PROJECT_DETAIL_BYTES = 2 * 1024 * 1024;
export const PROJECT_DESCRIPTOR_PATH = 'project-data/latest.json';
export const PROJECT_DESCRIPTOR_SCRIPT = 'project-data/latest.js';
export const PROJECT_ERROR_PATH = 'project-data/error.json';
export const PROJECT_ARTIFACT_PATH = /^\/project-data\/[a-f0-9]{64}\/(?:index-\d+|detail-prj_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})\.json$/;

// Escape literal U+FFFD so invalid UTF-8 decoded by readText can never equal canonical text.
const json = (value) => JSON.stringify(value)
  .replace(/</g, '\\u003c').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029').replace(/\ufffd/g, '\\ufffd');
const script = (text) => `window.__briefProject&&window.__briefProject(${text});`;

export class ProjectPublicationError extends Error {
  constructor(code, target, message) {
    super(message);
    this.name = 'ProjectPublicationError';
    this.code = code;
    this.target = target;
    this.status = code === 'LIMIT' ? 413 : 500;
  }
}

function bounded(envelope, maxBytes, target) {
  const text = json(envelope);
  if (Buffer.byteLength(script(text)) > maxBytes) {
    throw new ProjectPublicationError('LIMIT', target, `project artifact exceeds ${maxBytes} bytes: ${target}`);
  }
  return text;
}

function paginateRows(rows, context) {
  const maxPages = Math.max(1, rows.length);
  const batches = [];
  let batch = [];
  const probe = (items, page) => ({ ...context, kind: 'index', id: String(page), page, totalPages: maxPages, total: rows.length, items });
  for (const row of rows) {
    if (!PROJECT_ID.test(row?.projectId ?? '')) {
      throw new ProjectPublicationError('BAD_ID', String(row?.projectId ?? ''), 'invalid projectId in project row');
    }
    if (batch.length && Buffer.byteLength(script(json(probe([...batch, row], batches.length)))) > PROJECT_INDEX_BYTES) {
      bounded(probe(batch, batches.length), PROJECT_INDEX_BYTES, `index-${batches.length}`);
      batches.push(batch);
      batch = [];
    }
    bounded(probe([row], batches.length), PROJECT_INDEX_BYTES, row.projectId);
    batch.push(row);
  }
  batches.push(batch);
  const totalPages = batches.length;
  return batches.map((items, page) => bounded(
    { ...context, kind: 'index', id: String(page), page, totalPages, total: rows.length, items },
    PROJECT_INDEX_BYTES, `index-${page}`,
  ));
}

// Keep the timestamps and threshold transitions, not the elapsed time between refreshes.
function snapshotItem(item) {
  if (!item?.freshness) return item;
  const freshness = { ...item.freshness };
  for (const axis of ['report', 'projection']) {
    if (freshness[axis]?.ageMs === undefined) continue;
    const { ageMs: _ageMs, ...stable } = freshness[axis];
    freshness[axis] = stable;
  }
  return { ...item, freshness };
}

export function projectPublication(vm) {
  const source = vm?.projectModel ?? (vm?.projects && !Array.isArray(vm.projects) ? vm.projects : vm);
  const rows = Array.isArray(source?.rows) ? source.rows.map(snapshotItem) : [];
  const details = rows.map((row) => snapshotItem(source.details?.[row.projectId]) ?? row);
  const gen = Number.isInteger(vm?.gen) ? vm.gen : null;
  const key = createHash('sha256').update(json({ gen, rows, details })).digest('hex');
  const context = { schema: 1, key, gen };
  const indexPages = paginateRows(rows, context);
  const artifacts = [];
  const add = (kind, id, text) => {
    const rel = `project-data/${key}/${kind}-${id}`;
    artifacts.push([`${rel}.json`, text], [`${rel}.js`, script(text)]);
  };
  indexPages.forEach((text, page) => add('index', page, text));
  for (const [i, { projectId }] of rows.entries()) {
    const text = bounded({ ...context, kind: 'detail', id: projectId, items: [details[i]] }, PROJECT_DETAIL_BYTES, projectId);
    add('detail', projectId, text);
  }
  const descriptor = {
    schema: 1, key, gen, kind: 'descriptor', id: 'latest',
    generatedAt: Number.isFinite(source?.generatedAt) ? source.generatedAt : null,
    total: rows.length, indexPages: indexPages.length, counts: source?.counts ?? { total: rows.length },
    triageCount: Array.isArray(source?.triage) ? source.triage.length : 0,
    unassignedCount: Array.isArray(source?.unassignedSessions) ? source.unassignedSessions.length : 0,
    errorCount: Array.isArray(source?.errors) ? source.errors.length : 0,
  };
  const descriptorJson = bounded(descriptor, PROJECT_INDEX_BYTES, 'descriptor');
  const descriptorScript = script(descriptorJson);
  return {
    key, descriptor, descriptorJson, descriptorScript, artifacts,
    model: { ...vm, projects: JSON.parse(indexPages[0]).items, projectCatalogue: descriptor, projectPublicationError: null },
  };
}

function parseProjectDescriptor(text) {
  try {
    const parsed = JSON.parse(text);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || typeof parsed.key !== 'string') {
      throw new ProjectPublicationError('IO_ERROR', PROJECT_DESCRIPTOR_PATH, 'invalid project descriptor');
    }
    return parsed;
  } catch (err) {
    if (err instanceof ProjectPublicationError) throw err;
    if (err instanceof SyntaxError) throw new ProjectPublicationError('IO_ERROR', PROJECT_DESCRIPTOR_PATH, 'corrupt project descriptor');
    throw err;
  }
}

// The configured store root is the trust boundary. Missing components are created
// lazily by replace(); each existing component must be the exact child requested.
function checkedProjectPath(root, rel) {
  const unsafe = () => new ProjectPublicationError('UNSAFE_PATH', rel, 'unsafe project publication path');
  if (typeof root !== 'string' || !root) throw unsafe();
  if (!lstatSync(root, { throwIfNoEntry: false })) return null;
  let parent = realpathSync.native(root);
  const parts = rel.split('/');
  for (const [i, name] of parts.entries()) {
    const path = resolve(parent, name);
    const entry = lstatSync(path, { throwIfNoEntry: false });
    if (!entry) return null;
    if (entry.isSymbolicLink()) throw unsafe();
    if (i === parts.length - 1 ? !entry.isFile() || entry.nlink !== 1 : !entry.isDirectory()) throw unsafe();
    const child = realpathSync.native(path);
    if (relative(parent, child) !== name) throw unsafe();
    parent = child;
  }
  return parent;
}

function projectFiles(store) {
  if (store.root === undefined) return store; // In-memory stores have no filesystem paths.
  return {
    readText(rel, limits) {
      checkedProjectPath(store.root, rel);
      return store.readText(rel, limits);
    },
    replace(rel, data) {
      checkedProjectPath(store.root, rel);
      return store.replace(rel, data);
    },
  };
}

export function readProjectDescriptor(store) {
  const text = projectFiles(store).readText(PROJECT_DESCRIPTOR_PATH, { maxBytes: PROJECT_INDEX_BYTES });
  return text === null ? null : parseProjectDescriptor(text);
}

export function readProjectPublicationError(store) {
  const text = projectFiles(store).readText(PROJECT_ERROR_PATH, { maxBytes: 16384 });
  if (text === null) return null;
  try {
    const parsed = JSON.parse(text);
    return parsed && typeof parsed === 'object' && parsed.error ? parsed.error : null;
  } catch (err) {
    if (err instanceof SyntaxError) return { code: 'IO_ERROR', target: PROJECT_ERROR_PATH, message: 'corrupt error record', at: null };
    throw err;
  }
}

function readPriorRows(store, prior) {
  if (!/^[a-f0-9]{64}$/.test(prior?.key)) return [];
  try {
    const text = store.readText(`project-data/${prior.key}/index-0.json`, { maxBytes: PROJECT_INDEX_BYTES });
    const page = text === null ? null : JSON.parse(text);
    return Array.isArray(page?.items) ? page.items : [];
  } catch (err) {
    if (err instanceof Error) return [];
    throw err;
  }
}

function restoreDescriptorFile(store, rel, priorText, fallbackText, wasWritten) {
  if (!wasWritten) {
    try {
      if (store.readText(rel, { maxBytes: PROJECT_INDEX_BYTES }) === priorText) return true;
    } catch (err) {
      if (!(err instanceof Error)) throw err;
    }
  }
  const target = priorText ?? fallbackText;
  if (target === null) return false;
  try {
    store.replace(rel, target);
    return true;
  } catch (err) {
    if (!(err instanceof Error)) throw err;
    return false;
  }
}

export function publishProjects(vm, targetStore, opts = {}) {
  const store = projectFiles(targetStore);
  const at = Number.isFinite(opts.now) ? opts.now
    : (Number.isFinite(vm?.generatedAt) ? vm.generatedAt : (Number.isFinite(vm?.projectModel?.generatedAt) ? vm.projectModel.generatedAt : null));
  let prior = null;
  let priorJson = null;
  let priorScript = null;
  try {
    const text = store.readText(PROJECT_DESCRIPTOR_PATH, { maxBytes: PROJECT_INDEX_BYTES });
    if (text !== null) {
      prior = parseProjectDescriptor(text);
      priorJson = text;
      priorScript = store.readText(PROJECT_DESCRIPTOR_SCRIPT, { maxBytes: PROJECT_INDEX_BYTES });
    }
  } catch (err) {
    if (!(err instanceof Error)) throw err;
    prior = null;
    priorJson = null;
    priorScript = null;
  }
  let descriptorAttempted = false;
  let wroteScript = false;
  let wroteJson = false;
  let pub;
  try {
    pub = projectPublication(vm);
    for (const [rel, text] of pub.artifacts) {
      const cap = rel.includes('/detail-') ? PROJECT_DETAIL_BYTES : PROJECT_INDEX_BYTES;
      try {
        if (store.readText(rel, { maxBytes: cap }) === text) continue;
      } catch (err) {
        // Oversized artifacts cannot match bounded output. Never bypass other read failures.
        if (!(err instanceof Error) || err.code !== TOO_BIG_CODE) throw err;
      }
      store.replace(rel, text);
    }
    descriptorAttempted = true;
    store.replace(PROJECT_DESCRIPTOR_SCRIPT, pub.descriptorScript);
    wroteScript = true;
    store.replace(PROJECT_DESCRIPTOR_PATH, pub.descriptorJson);
    wroteJson = true;
  } catch (err) {
    if (!(err instanceof Error)) throw err;
    let restoreFailed = false;
    if (descriptorAttempted) {
      const fallbackScript = priorJson === null ? null : script(priorJson);
      const scriptOk = restoreDescriptorFile(store, PROJECT_DESCRIPTOR_SCRIPT, priorScript, fallbackScript, wroteScript);
      const jsonOk = restoreDescriptorFile(store, PROJECT_DESCRIPTOR_PATH, priorJson, null, wroteJson);
      restoreFailed = !(scriptOk && jsonOk);
    }
    const retained = prior !== null && !restoreFailed;
    const error = {
      code: typeof err.code === 'string' ? err.code : 'IO_ERROR',
      target: typeof err.target === 'string' ? err.target : null,
      message: err.message,
      at,
      ...(restoreFailed ? { restoreFailed: true } : {}),
    };
    try { store.replace(PROJECT_ERROR_PATH, json({ error, retainedKey: retained ? prior.key : null })); }
    catch (recordErr) { if (!(recordErr instanceof Error)) throw recordErr; error.recordFailed = true; }
    return {
      ok: false,
      retained,
      key: retained ? prior.key : null,
      descriptor: retained ? prior : null,
      model: {
        ...vm,
        projects: retained ? readPriorRows(store, prior) : [],
        projectCatalogue: retained ? prior : null,
        projectPublicationError: error,
      },
      error,
    };
  }
  // Best-effort post-commit error.json cleanup: never rolls back a committed dual descriptor pair.
  let cleanupError = null;
  try {
    if (store.readText(PROJECT_ERROR_PATH, { maxBytes: 16384 }) !== null) {
      store.replace(PROJECT_ERROR_PATH, json({ error: null, key: pub.key, at }));
    }
  } catch (err) {
    if (!(err instanceof Error)) throw err;
    cleanupError = {
      code: typeof err.code === 'string' ? err.code : 'IO_ERROR',
      target: typeof err.target === 'string' ? err.target : PROJECT_ERROR_PATH,
      message: err.message,
      at,
    };
  }
  return {
    ok: true,
    retained: false,
    key: pub.key,
    descriptor: pub.descriptor,
    model: pub.model,
    error: null,
    ...(cleanupError ? { cleanupError } : {}),
  };
}

export function readProjectArtifact(stateDir, pathname) {
  if (typeof stateDir !== 'string' || typeof pathname !== 'string' || !PROJECT_ARTIFACT_PATH.test(pathname)) return null;
  const maxBytes = pathname.includes('/detail-') ? PROJECT_DETAIL_BYTES : PROJECT_INDEX_BYTES;
  try {
    const target = checkedProjectPath(stateDir, pathname.slice(1));
    return target === null ? null : readRoadmapFile(target, maxBytes);
  } catch (err) {
    if (err instanceof ProjectPublicationError && err.code === 'UNSAFE_PATH') return null;
    if (err instanceof Error && (err.code === 'ENOENT' || err.code === 'ENOTDIR')) return null;
    throw err;
  }
}
