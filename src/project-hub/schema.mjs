// Canonical SQLite schema, W1A node:sqlite preflight gate, domain constants, and row codecs for project-hub.
import { createHash, randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync as DefaultDatabaseSync } from 'node:sqlite';

const _baseHome = homedir();
export const STABLE_PRIVATE_HUB_ROOT = _baseHome.toLowerCase().includes('.omo-stable-500')
  ? resolve(_baseHome, '.omo', 'project-hub')
  : resolve(_baseHome, '.omo-stable-500', 'home', '.omo', 'project-hub');

export function resolvePrivateHubRoot(env = process.env) {
  const explicit = typeof env?.OMO_PROJECT_HUB_ROOT === 'string' ? env.OMO_PROJECT_HUB_ROOT.trim() : '';
  if (explicit) return resolve(explicit);
  const codingAgentDir = typeof env?.OMO_CODING_AGENT_DIR === 'string' ? env.OMO_CODING_AGENT_DIR.trim() : '';
  if (codingAgentDir) return resolve(codingAgentDir, '..', 'project-hub');
  return STABLE_PRIVATE_HUB_ROOT;
}

export const DEFAULT_PRIVATE_HUB_ROOT = resolvePrivateHubRoot();
export const SCHEMA_VERSION = 1;
export const ENTITY_KINDS = Object.freeze(['roadmap', 'direction', 'idea', 'decision']);
export const ITEM_STATUSES = Object.freeze(['draft', 'active', 'held', 'discarded']);
export const RECEIPT_STATUSES = Object.freeze(['pending', 'ok', 'failed', 'unprocessed']);
export const TERMINAL_RECEIPT_STATUSES = Object.freeze(['ok', 'failed', 'unprocessed']);

const KIND_SET = new Set(ENTITY_KINDS);
const STATUS_SET = new Set(ITEM_STATUSES);

export class ProjectHubError extends Error {
  constructor(code, message, meta = {}) {
    super(message);
    this.name = 'ProjectHubError';
    this.code = code;
    this.status = meta.status ?? 400;
    this.details = meta.details ?? null;
  }
}

export const WAL_PRAGMAS_SQL = [
  'PRAGMA busy_timeout = 5000;',
  'PRAGMA journal_mode = WAL;',
  'PRAGMA synchronous = NORMAL;',
  'PRAGMA foreign_keys = ON;',
].join('\n');

export const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS projects (
  project_slug TEXT PRIMARY KEY, canonical_project_id TEXT NOT NULL UNIQUE,
  display_name TEXT NOT NULL, aliases_json TEXT NOT NULL DEFAULT '[]',
  private_cwd_hash TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS items (
  id TEXT PRIMARY KEY, project_slug TEXT NOT NULL REFERENCES projects(project_slug),
  canonical_project_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('roadmap', 'direction', 'idea', 'decision')),
  status TEXT NOT NULL CHECK (status IN ('draft', 'active', 'held', 'discarded')),
  version INTEGER NOT NULL DEFAULT 1, title TEXT NOT NULL, body TEXT NOT NULL DEFAULT '',
  source_ref TEXT, content_fingerprint TEXT NOT NULL, supersedes TEXT, possible_duplicate_of TEXT,
  tombstoned_at TEXT, tombstone_reason TEXT, metadata_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL, ledger_rev INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_items_project_status_updated ON items (project_slug, status, updated_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_items_fingerprint ON items (content_fingerprint);
CREATE INDEX IF NOT EXISTS idx_items_source_ref ON items (source_ref);
CREATE TABLE IF NOT EXISTS item_history (
  seq INTEGER PRIMARY KEY AUTOINCREMENT, item_id TEXT NOT NULL REFERENCES items(id),
  action TEXT NOT NULL, from_status TEXT, to_status TEXT, from_project_slug TEXT, to_project_slug TEXT,
  from_version INTEGER, to_version INTEGER, reason TEXT NOT NULL DEFAULT '',
  actor TEXT NOT NULL DEFAULT 'owner', request_id TEXT, request_fingerprint TEXT,
  ledger_rev INTEGER NOT NULL, created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_item_history_item ON item_history (item_id, seq);
CREATE UNIQUE INDEX IF NOT EXISTS idx_item_history_request_id ON item_history (request_id) WHERE request_id IS NOT NULL;
CREATE TABLE IF NOT EXISTS turn_receipts (
  id TEXT PRIMARY KEY, source TEXT NOT NULL, msg_id TEXT NOT NULL, raw_revision TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending', 'ok', 'failed', 'unprocessed')),
  draft_count INTEGER NOT NULL DEFAULT 0, receipt_label TEXT NOT NULL DEFAULT '',
  item_ids_json TEXT NOT NULL DEFAULT '[]', error_message TEXT,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
  UNIQUE (source, msg_id, raw_revision)
);
CREATE TABLE IF NOT EXISTS source_watermarks (
  source TEXT PRIMARY KEY, last_contiguous_id TEXT NOT NULL DEFAULT '',
  gap_hold INTEGER NOT NULL DEFAULT 0 CHECK (gap_hold IN (0, 1)),
  gap_reason TEXT, gap_detected_at TEXT, cleared_by TEXT, cleared_at TEXT, updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS tombstones (
  id INTEGER PRIMARY KEY AUTOINCREMENT, item_id TEXT NOT NULL, content_fingerprint TEXT NOT NULL,
  source_ref TEXT, reason TEXT NOT NULL DEFAULT '', tombstoned_at TEXT NOT NULL, ledger_rev INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_tombstones_fingerprint ON tombstones (content_fingerprint);
CREATE INDEX IF NOT EXISTS idx_tombstones_source_ref ON tombstones (source_ref);
`;

function parseNodeMajor(rawVersion) {
  if (typeof rawVersion !== 'string') return null;
  const match = /^v?(\d+)(?:\.\d+\.\d+)?/.exec(rawVersion.trim());
  return match ? Number(match[1]) : null;
}

const holdResult = (reason, nodeVersion, checkedAt) => Object.freeze({
  ok: false, status: 'HOLD', reason,
  nodeVersion: String(nodeVersion), walMode: null, smokePassed: false, dbCreated: false, checkedAt,
});

function runWalSmoke(DatabaseSyncCtor, tmpBaseDir) {
  const dir = mkdtempSync(join(tmpBaseDir, 'project-hub-preflight-'));
  let db = null;
  try {
    db = new DatabaseSyncCtor(join(dir, 'smoke.sqlite'));
    db.exec(WAL_PRAGMAS_SQL);
    const journalMode = String(db.prepare('PRAGMA journal_mode').get()?.journal_mode ?? '').toLowerCase();
    if (journalMode !== 'wal') throw new Error(`Expected SQLite WAL journal_mode, got '${journalMode || 'unknown'}'`);
    db.exec('CREATE TABLE smoke (id INTEGER PRIMARY KEY, val TEXT NOT NULL);');
    db.prepare('INSERT INTO smoke (val) VALUES (?)').run('ok');
    if (db.prepare('SELECT val FROM smoke WHERE id = 1').get()?.val !== 'ok') {
      throw new Error('SQLite WAL smoke round-trip mismatch');
    }
    return journalMode;
  } finally {
    if (db) {
      try { db.close(); } catch (err) { if (!(err instanceof Error)) throw err; }
    }
    rmSync(dir, { recursive: true, force: true });
  }
}

export function runNodeSqlitePreflightSync({
  nodeVersion = process.versions.node,
  DatabaseSync = DefaultDatabaseSync,
  tmpBaseDir = tmpdir(),
  minMajor = 24,
  now = () => new Date().toISOString(),
} = {}) {
  const checkedAt = now();
  const major = parseNodeMajor(nodeVersion);
  if (!Number.isInteger(major) || major < minMajor) {
    return holdResult(`Node >= ${minMajor} required, found ${String(nodeVersion)}`, nodeVersion, checkedAt);
  }
  if (typeof DatabaseSync !== 'function') {
    return holdResult('node:sqlite DatabaseSync constructor unavailable', nodeVersion, checkedAt);
  }
  try {
    const walMode = runWalSmoke(DatabaseSync, tmpBaseDir);
    return Object.freeze({
      ok: true, status: 'PASS', nodeVersion: String(nodeVersion),
      walMode, smokePassed: true, dbCreated: false, checkedAt,
    });
  } catch (err) {
    return holdResult(err instanceof Error ? err.message : String(err), nodeVersion, checkedAt);
  }
}

/** W1A preflight gate: verifies Node >= 24 and an isolated os.tmpdir() WAL node:sqlite smoke test. */
export async function runNodeSqlitePreflight({
  nodeVersion = process.versions.node,
  sqliteLoader = () => import('node:sqlite'),
  tmpBaseDir = tmpdir(),
  minMajor = 24,
  now = () => new Date().toISOString(),
} = {}) {
  const checkedAt = now();
  const major = parseNodeMajor(nodeVersion);
  if (!Number.isInteger(major) || major < minMajor) {
    return holdResult(`Node >= ${minMajor} required, found ${String(nodeVersion)}`, nodeVersion, checkedAt);
  }
  let sqliteMod;
  try {
    sqliteMod = await sqliteLoader();
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return holdResult(`Failed loading node:sqlite: ${msg}`, nodeVersion, checkedAt);
  }
  return runNodeSqlitePreflightSync({ nodeVersion, DatabaseSync: sqliteMod?.DatabaseSync, tmpBaseDir, minMajor, now: () => checkedAt });
}

export const newItemId = () => `itm_${randomBytes(8).toString('hex')}`;
export const newReceiptId = () => `rcp_${randomBytes(8).toString('hex')}`;

export function computeContentFingerprint(kind, title, body = '') {
  const canonical = JSON.stringify([
    String(kind).trim().toLowerCase(),
    String(title).normalize('NFKC').trim(),
    String(body).normalize('NFKC').trim(),
  ]);
  return createHash('sha256').update(canonical).digest('hex');
}

export const computeRequestFingerprint = (parts) => createHash('sha256').update(JSON.stringify(parts)).digest('hex');

export function assertValidKind(kind) {
  if (typeof kind !== 'string' || !KIND_SET.has(kind)) throw new ProjectHubError('ERR_INVALID_INPUT', `Unsupported kind: ${String(kind)}`);
  return kind;
}

export function assertValidStatus(status) {
  if (typeof status !== 'string' || !STATUS_SET.has(status)) throw new ProjectHubError('ERR_INVALID_INPUT', `Unsupported status: ${String(status)}`);
  return status;
}

export function transitionTargetStatus(action) {
  switch (action) {
    case 'promote': return 'active';
    case 'hold': return 'held';
    case 'discard': return 'discarded';
    default: throw new ProjectHubError('ERR_INVALID_ACTION', `Unsupported transition action: ${String(action)}`);
  }
}

export const encodeCursor = (updatedAt, id) => Buffer.from(JSON.stringify({ u: updatedAt, i: id }), 'utf8').toString('base64url');

export function decodeCursor(cursor) {
  if (cursor === null || cursor === undefined || cursor === '') return null;
  if (typeof cursor !== 'string') throw new ProjectHubError('ERR_INVALID_CURSOR', 'Cursor must be a string');
  try {
    const parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
    if (typeof parsed?.u !== 'string' || typeof parsed?.i !== 'string') {
      throw new ProjectHubError('ERR_INVALID_CURSOR', 'Malformed pagination cursor');
    }
    return { updatedAt: parsed.u, id: parsed.i };
  } catch (err) {
    if (err instanceof ProjectHubError) throw err;
    throw new ProjectHubError('ERR_INVALID_CURSOR', 'Invalid pagination cursor');
  }
}

export function compareWatermarkIds(a, b) {
  if (a === b) return 0;
  if (!a) return -1;
  if (!b) return 1;
  if (/^\d+$/.test(a) && /^\d+$/.test(b)) return BigInt(a) < BigInt(b) ? -1 : 1;
  return a < b ? -1 : 1;
}

export const mapItemRow = (r) => r ? ({
  id: r.id, projectSlug: r.project_slug, canonicalProjectId: r.canonical_project_id,
  kind: r.kind, status: r.status, version: r.version, title: r.title, body: r.body,
  sourceRef: r.source_ref ?? null, contentFingerprint: r.content_fingerprint,
  supersedes: r.supersedes ?? null, possibleDuplicateOf: r.possible_duplicate_of ?? null,
  tombstonedAt: r.tombstoned_at ?? null, tombstoneReason: r.tombstone_reason ?? null,
  metadata: JSON.parse(r.metadata_json || '{}'), createdAt: r.created_at, updatedAt: r.updated_at, ledgerRev: r.ledger_rev,
}) : null;

export const mapReceiptRow = (r) => r ? ({
  id: r.id, source: r.source, msgId: r.msg_id, rawRevision: r.raw_revision, status: r.status,
  draftCount: r.draft_count, receiptLabel: r.receipt_label, itemIds: JSON.parse(r.item_ids_json || '[]'),
  errorMessage: r.error_message ?? null, createdAt: r.created_at, updatedAt: r.updated_at,
}) : null;

export const mapWatermarkRow = (r) => r ? ({
  source: r.source, lastContiguousId: r.last_contiguous_id, gapHold: r.gap_hold === 1,
  gapReason: r.gap_reason ?? null, gapDetectedAt: r.gap_detected_at ?? null,
  clearedBy: r.cleared_by ?? null, clearedAt: r.cleared_at ?? null, updatedAt: r.updated_at,
}) : null;
