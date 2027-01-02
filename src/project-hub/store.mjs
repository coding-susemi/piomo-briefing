// allow: SIZE_OK — fixed Wave 1A single-writer store scope owns items, CAS, tombstones, turn_receipts, and source_watermarks in one SQLite module.
// Single-writer WAL SQLite project ledger with monotonic ledgerRev, CAS concurrency,
// immutable projectSlug, tombstone protection, turn receipts/watermarks, and direct sync-bridge commits.
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  CANONICAL_PROJECTS, classifyProject, getCanonicalProject,
  isNamedCanonicalSlug, UNCLASSIFIED_SLUG,
} from './identity.mjs';
import { sanitizeExternalPayload, validateLocalPayload } from './redaction.mjs';
import {
  assertValidKind, assertValidStatus, compareWatermarkIds, computeContentFingerprint,
  computeRequestFingerprint, decodeCursor, DEFAULT_PRIVATE_HUB_ROOT, encodeCursor,
  mapItemRow, mapReceiptRow, mapWatermarkRow, newItemId, newReceiptId, ProjectHubError,
  resolvePrivateHubRoot, runNodeSqlitePreflight, runNodeSqlitePreflightSync, SCHEMA_SQL,
  SCHEMA_VERSION, STABLE_PRIVATE_HUB_ROOT, RECEIPT_STATUSES, TERMINAL_RECEIPT_STATUSES,
  transitionTargetStatus, WAL_PRAGMAS_SQL,
} from './schema.mjs';
import { triggerSync as defaultTriggerSync } from './sync-bridge.mjs';

export {
  runNodeSqlitePreflight, runNodeSqlitePreflightSync, ProjectHubError,
  DEFAULT_PRIVATE_HUB_ROOT, STABLE_PRIVATE_HUB_ROOT, resolvePrivateHubRoot,
};

const RECEIPT_STATUS_SET = new Set(RECEIPT_STATUSES);
const TERMINAL_RECEIPT_SET = new Set(TERMINAL_RECEIPT_STATUSES);
const WAIT_BUF = new Int32Array(new SharedArrayBuffer(4));

const trimOrNull = (v) => (typeof v === 'string' && v.trim() ? v.trim() : null);

const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v)
  && (Object.getPrototypeOf(v) === Object.prototype || Object.getPrototypeOf(v) === null);

function requirePlainObject(value, fieldName) {
  if (!isPlainObject(value)) {
    throw new ProjectHubError('ERR_INVALID_INPUT', `${fieldName} must be a plain object`);
  }
  return value;
}

function requireNonEmptyString(value, fieldName) {
  if (typeof value !== 'string' || !value.trim()) {
    throw new ProjectHubError('ERR_INVALID_INPUT', `${fieldName} must be a non-empty string`);
  }
  return value.trim();
}

function optionalNonEmptyString(value, fieldName, defaultValue = null) {
  if (value === undefined || value === null) return defaultValue;
  return requireNonEmptyString(value, fieldName);
}

function optionalRawString(value, fieldName, defaultValue = '') {
  if (value === undefined || value === null) return defaultValue;
  if (typeof value !== 'string') {
    throw new ProjectHubError('ERR_INVALID_INPUT', `${fieldName} must be a string`);
  }
  return value;
}

function requireStringArray(value, fieldName) {
  if (!Array.isArray(value)) {
    throw new ProjectHubError('ERR_INVALID_INPUT', `${fieldName} must be an array of non-empty strings`);
  }
  return value.map((entry, idx) => requireNonEmptyString(entry, `${fieldName}[${idx}]`));
}

function normalizeMetadata(value) {
  if (value === undefined || value === null) {
    return { metadata: {}, parsedMetadata: {}, metadataJson: '{}' };
  }
  requirePlainObject(value, 'metadata');
  let metadataJson;
  try {
    metadataJson = JSON.stringify(value);
  } catch {
    throw new ProjectHubError('ERR_INVALID_INPUT', 'metadata must be JSON-serializable');
  }
  if (typeof metadataJson !== 'string') {
    throw new ProjectHubError('ERR_INVALID_INPUT', 'metadata must be JSON-serializable');
  }
  const parsedMetadata = JSON.parse(metadataJson);
  requirePlainObject(parsedMetadata, 'metadata');
  return { metadata: value, parsedMetadata, metadataJson };
}

function normalizeTurnDraftMetadata(rawMetadata, receiptIdentity) {
  const rawMeta = rawMetadata === undefined || rawMetadata === null
    ? {}
    : requirePlainObject(rawMetadata, 'metadata');
  if (Object.hasOwn(rawMeta, '_turnReceipt')) {
    throw new ProjectHubError('ERR_INVALID_INPUT', 'metadata must not own reserved key _turnReceipt');
  }
  let serializedRawMeta;
  try {
    serializedRawMeta = JSON.stringify(rawMeta);
  } catch {
    throw new ProjectHubError('ERR_INVALID_INPUT', 'metadata must be JSON-serializable');
  }
  if (typeof serializedRawMeta !== 'string') {
    throw new ProjectHubError('ERR_INVALID_INPUT', 'metadata must be JSON-serializable');
  }
  let inertMeta;
  try {
    inertMeta = JSON.parse(serializedRawMeta);
  } catch {
    throw new ProjectHubError('ERR_INVALID_INPUT', 'metadata must serialize to valid JSON');
  }
  if (!isPlainObject(inertMeta)) {
    throw new ProjectHubError('ERR_INVALID_INPUT', 'metadata must serialize to a plain JSON object');
  }
  if (Object.hasOwn(inertMeta, '_turnReceipt')) {
    throw new ProjectHubError('ERR_INVALID_INPUT', 'metadata must not serialize reserved key _turnReceipt');
  }

  const boundMeta = Object.create(null);
  for (const [k, v] of Object.entries(inertMeta)) {
    boundMeta[k] = v;
  }
  const receiptObj = Object.create(null);
  receiptObj.source = receiptIdentity.source;
  receiptObj.msgId = receiptIdentity.msgId;
  receiptObj.rawRevision = receiptIdentity.rawRevision;
  boundMeta._turnReceipt = receiptObj;

  let metadataJson;
  try {
    metadataJson = JSON.stringify(boundMeta);
  } catch {
    throw new ProjectHubError('ERR_INVALID_INPUT', 'bound metadata must be JSON-serializable');
  }
  if (typeof metadataJson !== 'string') {
    throw new ProjectHubError('ERR_INVALID_INPUT', 'bound metadata must be JSON-serializable');
  }
  const parsedMetadata = JSON.parse(metadataJson);
  if (
    !isPlainObject(parsedMetadata)
    || !isPlainObject(parsedMetadata._turnReceipt)
    || Object.keys(parsedMetadata._turnReceipt).length !== 3
    || parsedMetadata._turnReceipt.source !== receiptIdentity.source
    || parsedMetadata._turnReceipt.msgId !== receiptIdentity.msgId
    || parsedMetadata._turnReceipt.rawRevision !== receiptIdentity.rawRevision
  ) {
    throw new ProjectHubError('ERR_INVALID_INPUT', 'Serialized metadata failed _turnReceipt binding verification');
  }
  return { rawMeta, inertMeta, boundMeta, parsedMetadata, metadataJson };
}

function canonicalizeJsonValue(value) {
  if (Array.isArray(value)) return value.map(canonicalizeJsonValue);
  if (isPlainObject(value)) {
    const sorted = Object.create(null);
    for (const key of Object.keys(value).sort()) {
      sorted[key] = canonicalizeJsonValue(value[key]);
    }
    return sorted;
  }
  return value;
}

function normalizeInertTurnMetadata(rawMetadata, fieldLabel = 'metadata') {
  const rawMeta = rawMetadata === undefined || rawMetadata === null
    ? {}
    : requirePlainObject(rawMetadata, fieldLabel);
  if (Object.hasOwn(rawMeta, '_turnReceipt')) {
    throw new ProjectHubError('ERR_INVALID_INPUT', `${fieldLabel} must not own reserved key _turnReceipt`);
  }
  let serializedRawMeta;
  try {
    serializedRawMeta = JSON.stringify(rawMeta);
  } catch {
    throw new ProjectHubError('ERR_INVALID_INPUT', `${fieldLabel} must be JSON-serializable`);
  }
  if (typeof serializedRawMeta !== 'string') {
    throw new ProjectHubError('ERR_INVALID_INPUT', `${fieldLabel} must be JSON-serializable`);
  }
  let inertMeta;
  try {
    inertMeta = JSON.parse(serializedRawMeta);
  } catch {
    throw new ProjectHubError('ERR_INVALID_INPUT', `${fieldLabel} must serialize to valid JSON`);
  }
  if (!isPlainObject(inertMeta)) {
    throw new ProjectHubError('ERR_INVALID_INPUT', `${fieldLabel} must serialize to a plain JSON object`);
  }
  if (Object.hasOwn(inertMeta, '_turnReceipt')) {
    throw new ProjectHubError('ERR_INVALID_INPUT', `${fieldLabel} must not serialize reserved key _turnReceipt`);
  }
  const inertMetaCanonicalJson = JSON.stringify(canonicalizeJsonValue(inertMeta));
  return { rawMeta, inertMeta, inertMetaCanonicalJson };
}

function bindBatchTurnReceiptMetadata(inertMeta, receiptBinding) {
  const boundMeta = Object.create(null);
  for (const [k, v] of Object.entries(inertMeta)) {
    boundMeta[k] = v;
  }
  const receiptObj = Object.create(null);
  receiptObj.source = receiptBinding.source;
  receiptObj.msgId = receiptBinding.msgId;
  receiptObj.rawRevision = receiptBinding.rawRevision;
  receiptObj.batchFingerprint = receiptBinding.batchFingerprint;
  receiptObj.batchIndex = receiptBinding.batchIndex;
  receiptObj.batchSize = receiptBinding.batchSize;
  boundMeta._turnReceipt = receiptObj;

  let metadataJson;
  try {
    metadataJson = JSON.stringify(boundMeta);
  } catch {
    throw new ProjectHubError('ERR_INVALID_INPUT', 'bound metadata must be JSON-serializable');
  }
  if (typeof metadataJson !== 'string') {
    throw new ProjectHubError('ERR_INVALID_INPUT', 'bound metadata must be JSON-serializable');
  }
  const parsedMetadata = JSON.parse(metadataJson);
  if (
    !isPlainObject(parsedMetadata)
    || !isPlainObject(parsedMetadata._turnReceipt)
    || Object.keys(parsedMetadata._turnReceipt).length !== 6
    || parsedMetadata._turnReceipt.source !== receiptBinding.source
    || parsedMetadata._turnReceipt.msgId !== receiptBinding.msgId
    || parsedMetadata._turnReceipt.rawRevision !== receiptBinding.rawRevision
    || parsedMetadata._turnReceipt.batchFingerprint !== receiptBinding.batchFingerprint
    || parsedMetadata._turnReceipt.batchIndex !== receiptBinding.batchIndex
    || parsedMetadata._turnReceipt.batchSize !== receiptBinding.batchSize
  ) {
    throw new ProjectHubError('ERR_INVALID_INPUT', 'Serialized metadata failed batch _turnReceipt binding verification');
  }
  return { boundMeta, parsedMetadata, metadataJson };
}

function turnBatchMetaKey(source, msgId, rawRevision) {
  return `turn_batch_fp:${computeRequestFingerprint(['turn_batch_meta_key', source, msgId, rawRevision])}`;
}

function isSqliteBusy(err) {
  const msg = err instanceof Error ? err.message : '';
  return err?.errcode === 5 || err?.errcode === 6 || /database is locked|SQLITE_BUSY|SQLITE_LOCKED/i.test(msg);
}

function resolveProjectForDraft({ projectSlug, projectHint, projectName, cwd }) {
  if (projectSlug !== null) {
    if (projectSlug === '기타 작업' || projectSlug === UNCLASSIFIED_SLUG) return getCanonicalProject(UNCLASSIFIED_SLUG);
    const exact = getCanonicalProject(projectSlug);
    if (!exact) throw new ProjectHubError('ERR_UNKNOWN_PROJECT', `Unknown canonical projectSlug: ${projectSlug}`);
    return exact;
  }
  const classified = classifyProject({ name: projectHint ?? projectName, cwd });
  return getCanonicalProject(classified.projectSlug);
}

function requireExpectedVersion(expectedVersion) {
  if (!Number.isSafeInteger(expectedVersion) || expectedVersion < 1) {
    throw new ProjectHubError('ERR_INVALID_INPUT', 'Positive integer expectedVersion is required');
  }
}

export function openProjectHubStore({
  rootDir = resolvePrivateHubRoot(),
  dbFileName = 'ledger.sqlite',
  skipPreflight = false,
  preflightOptions,
  syncBridge = null,
  now = () => new Date().toISOString(),
} = {}) {
  const cleanRootDir = requireNonEmptyString(rootDir, 'rootDir');
  const cleanDbFileName = requireNonEmptyString(dbFileName, 'dbFileName');
  const preflight = skipPreflight
    ? Object.freeze({ ok: true, status: 'SKIPPED', nodeVersion: process.versions.node, walMode: 'wal', dbCreated: false })
    : runNodeSqlitePreflightSync(preflightOptions);

  if (!preflight.ok) {
    throw new ProjectHubError('ERR_PREFLIGHT_HOLD', preflight.reason, { status: 503, details: preflight });
  }

  mkdirSync(cleanRootDir, { recursive: true });
  const dbPath = join(cleanRootDir, cleanDbFileName);
  const db = new DatabaseSync(dbPath);

  function withBusyRetry(op) {
    for (let attempt = 0; attempt < 12; attempt++) {
      try {
        return op();
      } catch (err) {
        if (isSqliteBusy(err) && attempt < 11) {
          Atomics.wait(WAIT_BUF, 0, 0, 15 * (attempt + 1));
          continue;
        }
        throw err;
      }
    }
    throw new ProjectHubError('ERR_BUSY', 'SQLite writer busy after retries', { status: 503 });
  }

  withBusyRetry(() => {
    db.exec(WAL_PRAGMAS_SQL);
    db.exec(SCHEMA_SQL);
  });

  let closed = false;
  let lastSyncPromise = Promise.resolve(null);
  const fireSync = syncBridge
    ? (reason, ctx) => syncBridge.triggerSync(reason, ctx)
    : (reason, ctx) => defaultTriggerSync(reason, ctx);

  const assertOpen = () => {
    if (closed) throw new ProjectHubError('ERR_STORE_CLOSED', 'Project hub store is closed', { status: 500 });
  };
  const readLedgerVersionRaw = () => {
    const row = db.prepare("SELECT value FROM meta WHERE key = 'ledger_rev'").get();
    return row ? Number(row.value) : 0;
  };

  const stmtInsertHistory = db.prepare(`
    INSERT INTO item_history (
      item_id, action, from_status, to_status, from_project_slug, to_project_slug,
      from_version, to_version, reason, actor, request_id, request_fingerprint, ledger_rev, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  function logHistory(entry) {
    stmtInsertHistory.run(
      entry.itemId, entry.action, entry.fromStatus, entry.toStatus, entry.fromSlug, entry.toSlug,
      entry.fromVersion, entry.toVersion, entry.reason, entry.actor, entry.requestId,
      entry.requestFingerprint, entry.ledgerRev, entry.ts,
    );
  }

  withBusyRetry(() => {
    const ts = now();
    const upsertMeta = db.prepare('INSERT OR IGNORE INTO meta (key, value) VALUES (?, ?)');
    const upsertProject = db.prepare(`
      INSERT OR IGNORE INTO projects
        (project_slug, canonical_project_id, display_name, aliases_json, private_cwd_hash, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `);
    db.exec('BEGIN IMMEDIATE');
    try {
      upsertMeta.run('schema_version', String(SCHEMA_VERSION));
      upsertMeta.run('ledger_rev', '0');
      upsertMeta.run('ledger_version', '0');
      for (const p of CANONICAL_PROJECTS) {
        upsertProject.run(p.projectSlug, p.canonicalProjectId, p.displayName, JSON.stringify(p.aliases), null, ts, ts);
      }
      db.exec('COMMIT');
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch (rbErr) { if (!(rbErr instanceof Error)) throw rbErr; }
      throw err;
    }
  });

  function readTx(action) {
    assertOpen();
    return withBusyRetry(() => {
      let inTx = false;
      let committed = false;
      try {
        db.exec('BEGIN');
        inTx = true;
        const result = action();
        db.exec('COMMIT');
        committed = true;
        return result;
      } finally {
        if (inTx && !committed) {
          try { db.exec('ROLLBACK'); } catch (rbErr) { if (!(rbErr instanceof Error)) throw rbErr; }
        }
      }
    });
  }

  function writeTx(action, { notifySync = true } = {}) {
    assertOpen();
    return withBusyRetry(() => {
      let inTx = false;
      try {
        db.exec('BEGIN IMMEDIATE');
        inTx = true;
        const currentRev = readLedgerVersionRaw();
        const nextRev = currentRev + 1;
        const result = action({ currentRev, nextRev, ts: now() });
        const committedRev = result?.skipLedgerBump ? currentRev : nextRev;
        if (!result?.skipLedgerBump) {
          db.prepare("UPDATE meta SET value = ? WHERE key IN ('ledger_rev', 'ledger_version')").run(String(committedRev));
        }
        db.exec('COMMIT');
        inTx = false;
        if (notifySync && !result?.skipLedgerBump) {
          try {
            lastSyncPromise = Promise.resolve(fireSync('ledger_commit', { ledgerVersion: committedRev, store }));
          } catch (syncErr) {
            if (!(syncErr instanceof Error)) throw syncErr;
            lastSyncPromise = Promise.resolve({ ok: false, error: { code: syncErr.code ?? 'ERR_REMOTE_SYNC', message: syncErr.message } });
          }
        }
        if (result && typeof result === 'object' && Object.hasOwn(result, 'skipLedgerBump')) {
          const { skipLedgerBump: _skip, ...clean } = result;
          return clean;
        }
        return result;
      } catch (err) {
        if (inTx) {
          try { db.exec('ROLLBACK'); } catch (rbErr) { if (!(rbErr instanceof Error)) throw rbErr; }
        }
        throw err;
      }
    });
  }

  function findRequestHit(requestId, fingerprint) {
    if (!requestId) return null;
    const hit = db.prepare('SELECT item_id, request_fingerprint, ledger_rev FROM item_history WHERE request_id = ?').get(requestId);
    if (!hit) return null;
    if (hit.request_fingerprint !== fingerprint) {
      throw new ProjectHubError('ERR_REQUEST_CONFLICT', `requestId reused with different payload: ${requestId}`, { status: 409 });
    }
    return { item: mapItemRow(db.prepare('SELECT * FROM items WHERE id = ?').get(hit.item_id)), ledgerRev: hit.ledger_rev, duplicate: true, skipLedgerBump: true };
  }

  function loadMutableItem(id, expectedVersion) {
    const existing = db.prepare('SELECT * FROM items WHERE id = ?').get(id);
    if (!existing) throw new ProjectHubError('ERR_NOT_FOUND', `Item not found: ${id}`, { status: 404 });
    if (existing.version !== expectedVersion) {
      throw new ProjectHubError('ERR_CONFLICT', `Version mismatch for ${id}: expected ${expectedVersion}, actual ${existing.version}`, {
        status: 409, details: { itemId: id, expectedVersion, actualVersion: existing.version },
      });
    }
    if (existing.status === 'discarded') {
      throw new ProjectHubError('ERR_TOMBSTONED', `Discarded item ${id} is tombstoned and immutable`, { status: 409 });
    }
    return existing;
  }

  function isTombstoned(fingerprintOrRef) {
    assertOpen();
    const key = trimOrNull(fingerprintOrRef);
    if (!key) return false;
    return Boolean(db.prepare(
      'SELECT 1 AS hit FROM tombstones WHERE content_fingerprint = ? OR source_ref = ? OR item_id = ? LIMIT 1',
    ).get(key, key, key)?.hit);
  }

  function createDraft(input) {
    const draft = requirePlainObject(input, 'draft');
    const kind = assertValidKind(draft.kind);
    const title = requireNonEmptyString(draft.title, 'title');
    const body = optionalRawString(draft.body, 'body', '');
    const sourceRef = optionalNonEmptyString(draft.sourceRef, 'sourceRef', null);
    const supersedes = optionalNonEmptyString(draft.supersedes, 'supersedes', null);
    const possibleDuplicateOf = optionalNonEmptyString(draft.possibleDuplicateOf, 'possibleDuplicateOf', null);
    const requestId = optionalNonEmptyString(draft.requestId, 'requestId', null);
    const actor = optionalNonEmptyString(draft.actor, 'actor', 'owner');
    const customFingerprint = optionalNonEmptyString(draft.contentFingerprint, 'contentFingerprint', null);
    const rawProjectSlug = optionalNonEmptyString(draft.projectSlug, 'projectSlug', null);
    const projectHint = optionalRawString(draft.projectHint, 'projectHint', null);
    const projectName = optionalRawString(draft.projectName, 'projectName', null);
    const cwd = optionalRawString(draft.cwd, 'cwd', null);
    const allowTombstoned = draft.allowTombstoned === undefined ? false : draft.allowTombstoned;
    if (typeof allowTombstoned !== 'boolean') {
      throw new ProjectHubError('ERR_INVALID_INPUT', 'allowTombstoned must be a boolean');
    }
    const { metadata, parsedMetadata, metadataJson } = normalizeMetadata(draft.metadata);
    validateLocalPayload({
      projectSlug: rawProjectSlug, title, body, sourceRef, supersedes, possibleDuplicateOf,
      contentFingerprint: customFingerprint, requestId, actor, metadata, parsedMetadata,
    });

    const project = resolveProjectForDraft({ projectSlug: rawProjectSlug, projectHint, projectName, cwd });
    const fingerprint = customFingerprint ?? computeContentFingerprint(kind, title, body);
    const reqFp = requestId
      ? computeRequestFingerprint([
        'create_draft', project.projectSlug, kind, title, body, sourceRef,
        supersedes, possibleDuplicateOf, metadataJson, actor,
      ])
      : null;

    return writeTx(({ nextRev, ts }) => {
      const prior = findRequestHit(requestId, reqFp);
      if (prior) return prior;
      if (!allowTombstoned && (isTombstoned(fingerprint) || (sourceRef && isTombstoned(sourceRef)))) {
        throw new ProjectHubError('ERR_TOMBSTONED', 'Item matches a discarded tombstone and cannot resurrect', {
          status: 409, details: { contentFingerprint: fingerprint, sourceRef },
        });
      }
      const id = newItemId();
      db.prepare(`
        INSERT INTO items (
          id, project_slug, canonical_project_id, kind, status, version, title, body,
          source_ref, content_fingerprint, supersedes, possible_duplicate_of,
          metadata_json, created_at, updated_at, ledger_rev
        ) VALUES (?, ?, ?, ?, 'draft', 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        id, project.projectSlug, project.canonicalProjectId, kind, title, body, sourceRef, fingerprint,
        supersedes, possibleDuplicateOf, metadataJson, ts, ts, nextRev,
      );
      logHistory({
        itemId: id, action: 'create_draft', fromStatus: null, toStatus: 'draft', fromSlug: null, toSlug: project.projectSlug,
        fromVersion: null, toVersion: 1, reason: '', actor, requestId, requestFingerprint: reqFp, ledgerRev: nextRev, ts,
      });
      return { item: mapItemRow(db.prepare('SELECT * FROM items WHERE id = ?').get(id)), ledgerRev: nextRev, duplicate: false };
    });
  }

  function commitTurnDraftAtomic(input) {
    const raw = requirePlainObject(input, 'turnDraft');
    const draftSrc = raw.draft !== undefined ? requirePlainObject(raw.draft, 'draft') : raw;
    const source = requireNonEmptyString(raw.source, 'source');
    const msgId = requireNonEmptyString(raw.msgId, 'msgId');
    const rawRevision = requireNonEmptyString(raw.rawRevision, 'rawRevision');
    if (raw.draft !== undefined && raw.requestId !== undefined && raw.draft.requestId !== undefined) {
      const topReqId = requireNonEmptyString(raw.requestId, 'requestId');
      const nestedReqId = requireNonEmptyString(raw.draft.requestId, 'draft.requestId');
      if (topReqId !== nestedReqId) {
        throw new ProjectHubError('ERR_INVALID_INPUT', 'requestId and draft.requestId must match when both are provided');
      }
    }
    const requestId = requireNonEmptyString(raw.requestId ?? draftSrc.requestId, 'requestId');
    const rawReceiptLabel = optionalRawString(raw.receiptLabel, 'receiptLabel', '');
    const receiptLabel = rawReceiptLabel.trim() || 'committed';

    const kind = assertValidKind(draftSrc.kind);
    const title = requireNonEmptyString(draftSrc.title, 'title');
    const body = optionalRawString(draftSrc.body, 'body', '');
    const sourceRef = optionalNonEmptyString(draftSrc.sourceRef, 'sourceRef', null);
    const supersedes = optionalNonEmptyString(draftSrc.supersedes, 'supersedes', null);
    const possibleDuplicateOf = optionalNonEmptyString(draftSrc.possibleDuplicateOf, 'possibleDuplicateOf', null);
    const actor = optionalNonEmptyString(draftSrc.actor, 'actor', 'owner');
    const customFingerprint = optionalNonEmptyString(draftSrc.contentFingerprint, 'contentFingerprint', null);
    const rawProjectSlug = optionalNonEmptyString(draftSrc.projectSlug, 'projectSlug', null);
    const projectHint = optionalRawString(draftSrc.projectHint, 'projectHint', null);
    const projectName = optionalRawString(draftSrc.projectName, 'projectName', null);
    const cwd = optionalRawString(draftSrc.cwd, 'cwd', null);
    const allowTombstoned = draftSrc.allowTombstoned === undefined ? false : draftSrc.allowTombstoned;
    if (typeof allowTombstoned !== 'boolean') {
      throw new ProjectHubError('ERR_INVALID_INPUT', 'allowTombstoned must be a boolean');
    }

    const { rawMeta, boundMeta, parsedMetadata, metadataJson } = normalizeTurnDraftMetadata(
      draftSrc.metadata,
      { source, msgId, rawRevision },
    );

    validateLocalPayload({
      source, msgId, rawRevision, receiptLabel,
      projectSlug: rawProjectSlug, title, body, sourceRef, supersedes, possibleDuplicateOf,
      contentFingerprint: customFingerprint, requestId, actor,
      rawMetadata: rawMeta, boundMetadata: boundMeta, parsedMetadata,
    });

    const project = resolveProjectForDraft({ projectSlug: rawProjectSlug, projectHint, projectName, cwd });
    const fingerprint = customFingerprint ?? computeContentFingerprint(kind, title, body);
    const reqFp = computeRequestFingerprint([
      'create_draft', project.projectSlug, kind, title, body, sourceRef,
      supersedes, possibleDuplicateOf, metadataJson, actor,
    ]);

    return writeTx(({ nextRev, ts }) => {
      const priorReq = db.prepare(
        'SELECT item_id, request_fingerprint, ledger_rev FROM item_history WHERE request_id = ?',
      ).get(requestId);
      const priorReceipt = db.prepare(
        'SELECT * FROM turn_receipts WHERE source = ? AND msg_id = ? AND raw_revision = ?',
      ).get(source, msgId, rawRevision);

      if (priorReq) {
        if (priorReq.request_fingerprint !== reqFp) {
          throw new ProjectHubError('ERR_REQUEST_CONFLICT', `requestId reused with different payload: ${requestId}`, { status: 409 });
        }
        const priorItemRow = db.prepare('SELECT * FROM items WHERE id = ?').get(priorReq.item_id);
        if (!priorItemRow) {
          throw new ProjectHubError('ERR_RECEIPT_CONFLICT', `Referenced item not found for requestId: ${requestId}`, { status: 409 });
        }
        if (priorReceipt) {
          if (priorReceipt.status === 'ok') {
            let itemIds = null;
            try {
              itemIds = JSON.parse(priorReceipt.item_ids_json);
            } catch {
              itemIds = null;
            }
            if (
              priorReceipt.draft_count !== 1
              || !Array.isArray(itemIds)
              || itemIds.length !== 1
              || itemIds[0] !== priorReq.item_id
            ) {
              throw new ProjectHubError(
                'ERR_RECEIPT_CONFLICT',
                `Turn receipt (${source}, ${msgId}, ${rawRevision}) failed exact single-item binding`,
                { status: 409, details: { source, msgId, rawRevision, expectedItemId: priorReq.item_id } },
              );
            }
            return {
              item: mapItemRow(priorItemRow),
              ledgerRev: priorReq.ledger_rev,
              duplicate: true,
              receipt: mapReceiptRow(priorReceipt),
              skipLedgerBump: true,
            };
          }
          if (priorReceipt.status === 'pending') {
            const upd = db.prepare(`
              UPDATE turn_receipts
              SET status = 'ok', draft_count = 1, receipt_label = ?, item_ids_json = ?, error_message = NULL, updated_at = ?
              WHERE id = ? AND status = 'pending' AND draft_count = 0 AND item_ids_json = '[]'
            `).run(receiptLabel, JSON.stringify([priorReq.item_id]), ts, priorReceipt.id);
            if (upd.changes !== 1) {
              throw new ProjectHubError(
                'ERR_RECEIPT_CONFLICT',
                `Pending turn receipt (${source}, ${msgId}, ${rawRevision}) could not be finalized cleanly`,
                { status: 409, details: { source, msgId, rawRevision } },
              );
            }
            const updatedReceipt = db.prepare('SELECT * FROM turn_receipts WHERE id = ?').get(priorReceipt.id);
            return {
              item: mapItemRow(priorItemRow),
              ledgerRev: priorReq.ledger_rev,
              duplicate: true,
              recoveredReceipt: true,
              receipt: mapReceiptRow(updatedReceipt),
              skipLedgerBump: true,
            };
          }
          throw new ProjectHubError(
            'ERR_RECEIPT_CONFLICT',
            `Turn receipt (${source}, ${msgId}, ${rawRevision}) is in conflicting status: ${priorReceipt.status}`,
            { status: 409, details: { source, msgId, rawRevision, status: priorReceipt.status } },
          );
        }

        const receiptId = newReceiptId();
        db.prepare(`
          INSERT INTO turn_receipts
            (id, source, msg_id, raw_revision, status, draft_count, receipt_label, item_ids_json, error_message, created_at, updated_at)
          VALUES (?, ?, ?, ?, 'ok', 1, ?, ?, NULL, ?, ?)
        `).run(receiptId, source, msgId, rawRevision, receiptLabel, JSON.stringify([priorReq.item_id]), ts, ts);
        const insertedReceipt = db.prepare('SELECT * FROM turn_receipts WHERE id = ?').get(receiptId);
        return {
          item: mapItemRow(priorItemRow),
          ledgerRev: priorReq.ledger_rev,
          duplicate: true,
          recoveredReceipt: true,
          receipt: mapReceiptRow(insertedReceipt),
          skipLedgerBump: true,
        };
      }

      if (priorReceipt) {
        if (priorReceipt.status === 'pending' && priorReceipt.draft_count === 0 && priorReceipt.item_ids_json === '[]') {
          if (!allowTombstoned && (isTombstoned(fingerprint) || (sourceRef && isTombstoned(sourceRef)))) {
            throw new ProjectHubError('ERR_TOMBSTONED', 'Item matches a discarded tombstone and cannot resurrect', {
              status: 409, details: { contentFingerprint: fingerprint, sourceRef },
            });
          }
          const id = newItemId();
          db.prepare(`
            INSERT INTO items (
              id, project_slug, canonical_project_id, kind, status, version, title, body,
              source_ref, content_fingerprint, supersedes, possible_duplicate_of,
              metadata_json, created_at, updated_at, ledger_rev
            ) VALUES (?, ?, ?, ?, 'draft', 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          `).run(
            id, project.projectSlug, project.canonicalProjectId, kind, title, body, sourceRef, fingerprint,
            supersedes, possibleDuplicateOf, metadataJson, ts, ts, nextRev,
          );
          logHistory({
            itemId: id, action: 'create_draft', fromStatus: null, toStatus: 'draft', fromSlug: null, toSlug: project.projectSlug,
            fromVersion: null, toVersion: 1, reason: '', actor, requestId, requestFingerprint: reqFp, ledgerRev: nextRev, ts,
          });
          const upd = db.prepare(`
            UPDATE turn_receipts
            SET status = 'ok', draft_count = 1, receipt_label = ?, item_ids_json = ?, error_message = NULL, updated_at = ?
            WHERE id = ? AND status = 'pending' AND draft_count = 0 AND item_ids_json = '[]'
          `).run(receiptLabel, JSON.stringify([id]), ts, priorReceipt.id);
          if (upd.changes !== 1) {
            throw new ProjectHubError(
              'ERR_RECEIPT_CONFLICT',
              `Pending turn receipt (${source}, ${msgId}, ${rawRevision}) changed concurrently during recovery`,
              { status: 409, details: { source, msgId, rawRevision } },
            );
          }
          return {
            item: mapItemRow(db.prepare('SELECT * FROM items WHERE id = ?').get(id)),
            ledgerRev: nextRev,
            duplicate: false,
            recoveredPendingReceipt: true,
            receipt: mapReceiptRow(db.prepare('SELECT * FROM turn_receipts WHERE id = ?').get(priorReceipt.id)),
          };
        }
        throw new ProjectHubError(
          'ERR_REQUEST_CONFLICT',
          `Turn receipt (${source}, ${msgId}, ${rawRevision}) already owned by another request`,
          { status: 409, details: { source, msgId, rawRevision, receiptStatus: priorReceipt.status } },
        );
      }

      if (!allowTombstoned && (isTombstoned(fingerprint) || (sourceRef && isTombstoned(sourceRef)))) {
        throw new ProjectHubError('ERR_TOMBSTONED', 'Item matches a discarded tombstone and cannot resurrect', {
          status: 409, details: { contentFingerprint: fingerprint, sourceRef },
        });
      }
      const id = newItemId();
      db.prepare(`
        INSERT INTO items (
          id, project_slug, canonical_project_id, kind, status, version, title, body,
          source_ref, content_fingerprint, supersedes, possible_duplicate_of,
          metadata_json, created_at, updated_at, ledger_rev
        ) VALUES (?, ?, ?, ?, 'draft', 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        id, project.projectSlug, project.canonicalProjectId, kind, title, body, sourceRef, fingerprint,
        supersedes, possibleDuplicateOf, metadataJson, ts, ts, nextRev,
      );
      logHistory({
        itemId: id, action: 'create_draft', fromStatus: null, toStatus: 'draft', fromSlug: null, toSlug: project.projectSlug,
        fromVersion: null, toVersion: 1, reason: '', actor, requestId, requestFingerprint: reqFp, ledgerRev: nextRev, ts,
      });
      const receiptId = newReceiptId();
      db.prepare(`
        INSERT INTO turn_receipts
          (id, source, msg_id, raw_revision, status, draft_count, receipt_label, item_ids_json, error_message, created_at, updated_at)
        VALUES (?, ?, ?, ?, 'ok', 1, ?, ?, NULL, ?, ?)
      `).run(receiptId, source, msgId, rawRevision, receiptLabel, JSON.stringify([id]), ts, ts);
      return {
        item: mapItemRow(db.prepare('SELECT * FROM items WHERE id = ?').get(id)),
        ledgerRev: nextRev,
        duplicate: false,
        receipt: mapReceiptRow(db.prepare('SELECT * FROM turn_receipts WHERE id = ?').get(receiptId)),
      };
    });
  }

  function commitTurnBatchAtomic(input) {
    const raw = requirePlainObject(input, 'turnBatch');
    const source = requireNonEmptyString(raw.source, 'source');
    const msgId = requireNonEmptyString(raw.msgId, 'msgId');
    const rawRevision = requireNonEmptyString(raw.rawRevision, 'rawRevision');
    const rawReceiptLabel = optionalRawString(raw.receiptLabel, 'receiptLabel', '');
    const receiptLabel = rawReceiptLabel.trim() || 'committed';
    const payloadDigest = optionalNonEmptyString(raw.payloadDigest, 'payloadDigest', null);
    if (!Array.isArray(raw.drafts)) {
      throw new ProjectHubError('ERR_INVALID_INPUT', 'drafts must be an array');
    }

    validateLocalPayload({ source, msgId, rawRevision, receiptLabel, payloadDigest });

    const seenRequestIds = new Set();
    const stagedDrafts = raw.drafts.map((entry, idx) => {
      const draftSrc = requirePlainObject(entry, `drafts[${idx}]`);
      const requestId = requireNonEmptyString(draftSrc.requestId, `drafts[${idx}].requestId`);
      if (seenRequestIds.has(requestId)) {
        throw new ProjectHubError('ERR_INVALID_INPUT', `Duplicate requestId within batch: ${requestId}`);
      }
      seenRequestIds.add(requestId);

      const kind = assertValidKind(draftSrc.kind);
      const title = requireNonEmptyString(draftSrc.title, `drafts[${idx}].title`);
      const body = optionalRawString(draftSrc.body, `drafts[${idx}].body`, '');
      const sourceRef = optionalNonEmptyString(draftSrc.sourceRef, `drafts[${idx}].sourceRef`, null);
      const supersedes = optionalNonEmptyString(draftSrc.supersedes, `drafts[${idx}].supersedes`, null);
      const possibleDuplicateOf = optionalNonEmptyString(draftSrc.possibleDuplicateOf, `drafts[${idx}].possibleDuplicateOf`, null);
      const actor = optionalNonEmptyString(draftSrc.actor, `drafts[${idx}].actor`, 'owner');
      const customFingerprint = optionalNonEmptyString(draftSrc.contentFingerprint, `drafts[${idx}].contentFingerprint`, null);
      const rawProjectSlug = optionalNonEmptyString(draftSrc.projectSlug, `drafts[${idx}].projectSlug`, null);
      const projectHint = optionalRawString(draftSrc.projectHint, `drafts[${idx}].projectHint`, null);
      const projectName = optionalRawString(draftSrc.projectName, `drafts[${idx}].projectName`, null);
      const cwd = optionalRawString(draftSrc.cwd, `drafts[${idx}].cwd`, null);
      const allowTombstoned = draftSrc.allowTombstoned === undefined ? false : draftSrc.allowTombstoned;
      if (typeof allowTombstoned !== 'boolean') {
        throw new ProjectHubError('ERR_INVALID_INPUT', `drafts[${idx}].allowTombstoned must be a boolean`);
      }

      const { rawMeta, inertMeta, inertMetaCanonicalJson } = normalizeInertTurnMetadata(
        draftSrc.metadata,
        `drafts[${idx}].metadata`,
      );

      validateLocalPayload({
        projectSlug: rawProjectSlug, title, body, sourceRef, supersedes, possibleDuplicateOf,
        contentFingerprint: customFingerprint, requestId, actor, rawMetadata: rawMeta, inertMeta,
      });

      const project = resolveProjectForDraft({ projectSlug: rawProjectSlug, projectHint, projectName, cwd });
      const fingerprint = customFingerprint ?? computeContentFingerprint(kind, title, body);

      return {
        index: idx,
        requestId,
        kind,
        title,
        body,
        sourceRef,
        supersedes,
        possibleDuplicateOf,
        actor,
        project,
        fingerprint,
        allowTombstoned,
        inertMeta,
        inertMetaCanonicalJson,
      };
    });

    const batchFingerprint = computeRequestFingerprint([
      'turn_batch_v1',
      source,
      msgId,
      rawRevision,
      payloadDigest,
      stagedDrafts.map((d) => [
        d.requestId,
        d.project.projectSlug,
        d.kind,
        d.title,
        d.body,
        d.sourceRef,
        d.supersedes,
        d.fingerprint,
        d.actor,
        d.inertMetaCanonicalJson,
      ]),
    ]);

    const preparedDrafts = stagedDrafts.map((d) => {
      const { boundMeta, parsedMetadata, metadataJson } = bindBatchTurnReceiptMetadata(d.inertMeta, {
        source,
        msgId,
        rawRevision,
        batchFingerprint,
        batchIndex: d.index,
        batchSize: stagedDrafts.length,
      });
      validateLocalPayload({ boundMetadata: boundMeta, parsedMetadata });
      const reqFp = computeRequestFingerprint([
        'create_draft_batch', source, msgId, rawRevision, batchFingerprint, d.index,
        d.project.projectSlug, d.kind, d.title, d.body, d.sourceRef, d.supersedes, metadataJson, d.actor,
      ]);
      return { ...d, metadataJson, reqFp };
    });

    const batchMetaKey = turnBatchMetaKey(source, msgId, rawRevision);

    return writeTx(({ currentRev, nextRev, ts }) => {
      const priorReceipt = db.prepare(
        'SELECT * FROM turn_receipts WHERE source = ? AND msg_id = ? AND raw_revision = ?',
      ).get(source, msgId, rawRevision);
      const priorBatchMeta = db.prepare('SELECT value FROM meta WHERE key = ?').get(batchMetaKey);

      if (priorReceipt?.status === 'ok') {
        let priorItemIds = null;
        try {
          priorItemIds = JSON.parse(priorReceipt.item_ids_json);
        } catch {
          priorItemIds = null;
        }
        if (!Array.isArray(priorItemIds) || priorReceipt.draft_count !== priorItemIds.length) {
          throw new ProjectHubError(
            'ERR_RECEIPT_CONFLICT',
            `Committed turn receipt (${source}, ${msgId}, ${rawRevision}) has corrupt item binding`,
            { status: 409, details: { source, msgId, rawRevision } },
          );
        }

        if (priorBatchMeta) {
          if (priorBatchMeta.value !== batchFingerprint || priorReceipt.draft_count !== preparedDrafts.length) {
            throw new ProjectHubError(
              'ERR_RECEIPT_CONFLICT',
              `Turn receipt (${source}, ${msgId}, ${rawRevision}) already committed with conflicting batch payload`,
              {
                status: 409,
                details: {
                  source,
                  msgId,
                  rawRevision,
                  existingBatchFingerprint: priorBatchMeta.value,
                  incomingBatchFingerprint: batchFingerprint,
                },
              },
            );
          }
          const priorRows = priorItemIds.map((id) => db.prepare('SELECT * FROM items WHERE id = ?').get(id));
          if (priorRows.some((row) => !row)) {
            throw new ProjectHubError(
              'ERR_RECEIPT_CONFLICT',
              `Turn receipt (${source}, ${msgId}, ${rawRevision}) references missing items`,
              { status: 409, details: { source, msgId, rawRevision } },
            );
          }
          for (let i = 0; i < priorRows.length; i++) {
            const parsedMeta = JSON.parse(priorRows[i].metadata_json || '{}');
            if (parsedMeta?._turnReceipt?.batchFingerprint !== batchFingerprint) {
              throw new ProjectHubError(
                'ERR_RECEIPT_CONFLICT',
                `Committed item ${priorRows[i].id} failed batchFingerprint binding check`,
                { status: 409, details: { source, msgId, rawRevision, itemId: priorRows[i].id } },
              );
            }
          }
          const committedRev = priorRows.length > 0 ? priorRows[0].ledger_rev : currentRev;
          return {
            items: priorRows.map(mapItemRow),
            itemIds: priorItemIds,
            draftCount: priorReceipt.draft_count,
            ledgerRev: committedRev,
            duplicate: true,
            batchFingerprint,
            receipt: mapReceiptRow(priorReceipt),
            skipLedgerBump: true,
          };
        }

        // Legacy 'ok' receipt without meta batch fingerprint: verify exact field-for-field equivalence.
        if (priorReceipt.draft_count !== preparedDrafts.length) {
          throw new ProjectHubError(
            'ERR_RECEIPT_CONFLICT',
            `Turn receipt (${source}, ${msgId}, ${rawRevision}) already committed with conflicting draft count (${priorReceipt.draft_count} vs ${preparedDrafts.length})`,
            { status: 409, details: { source, msgId, rawRevision } },
          );
        }
        const priorRows = priorItemIds.map((id) => db.prepare('SELECT * FROM items WHERE id = ?').get(id));
        if (priorRows.some((row) => !row)) {
          throw new ProjectHubError(
            'ERR_RECEIPT_CONFLICT',
            `Turn receipt (${source}, ${msgId}, ${rawRevision}) references missing items`,
            { status: 409, details: { source, msgId, rawRevision } },
          );
        }
        for (let i = 0; i < preparedDrafts.length; i++) {
          const row = priorRows[i];
          const d = preparedDrafts[i];
          const hist = db.prepare('SELECT item_id FROM item_history WHERE request_id = ?').get(d.requestId);
          if (
            row.project_slug !== d.project.projectSlug
            || row.kind !== d.kind
            || row.title !== d.title
            || row.body !== d.body
            || (row.source_ref ?? null) !== d.sourceRef
            || (row.supersedes ?? null) !== d.supersedes
            || row.content_fingerprint !== d.fingerprint
            || (hist && hist.item_id !== row.id)
          ) {
            throw new ProjectHubError(
              'ERR_RECEIPT_CONFLICT',
              `Turn receipt (${source}, ${msgId}, ${rawRevision}) already committed with conflicting payload at draft #${i}`,
              { status: 409, details: { source, msgId, rawRevision, draftIndex: i } },
            );
          }
        }
        const committedRev = priorRows.length > 0 ? priorRows[0].ledger_rev : currentRev;
        return {
          items: priorRows.map(mapItemRow),
          itemIds: priorItemIds,
          draftCount: priorReceipt.draft_count,
          ledgerRev: committedRev,
          duplicate: true,
          batchFingerprint,
          receipt: mapReceiptRow(priorReceipt),
          skipLedgerBump: true,
        };
      }

      if (priorReceipt) {
        const recoverable = (priorReceipt.status === 'pending' || priorReceipt.status === 'unprocessed')
          && priorReceipt.draft_count === 0
          && priorReceipt.item_ids_json === '[]'
          && !priorBatchMeta;
        if (!recoverable) {
          throw new ProjectHubError(
            'ERR_RECEIPT_CONFLICT',
            `Turn receipt (${source}, ${msgId}, ${rawRevision}) is in conflicting status: ${priorReceipt.status}`,
            { status: 409, details: { source, msgId, rawRevision, status: priorReceipt.status } },
          );
        }
      } else if (priorBatchMeta) {
        throw new ProjectHubError(
          'ERR_RECEIPT_CONFLICT',
          `Orphaned batch fingerprint exists without receipt for (${source}, ${msgId}, ${rawRevision})`,
          { status: 409, details: { source, msgId, rawRevision } },
        );
      }

      // Check existing item_history requestIds before inserting anything in this batch.
      const priorReqHits = preparedDrafts.map((d) => ({
        draft: d,
        hit: db.prepare('SELECT item_id, request_fingerprint, ledger_rev FROM item_history WHERE request_id = ?').get(d.requestId),
      }));
      const matchedHits = priorReqHits.filter((entry) => Boolean(entry.hit));
      if (matchedHits.length > 0) {
        for (const { draft: d, hit } of matchedHits) {
          if (hit.request_fingerprint !== d.reqFp) {
            throw new ProjectHubError(
              'ERR_REQUEST_CONFLICT',
              `requestId reused with different payload: ${d.requestId}`,
              { status: 409, details: { requestId: d.requestId, draftIndex: d.index } },
            );
          }
        }
        if (matchedHits.length !== preparedDrafts.length) {
          throw new ProjectHubError(
            'ERR_RECEIPT_CONFLICT',
            `Partial requestId overlap detected for turn batch (${source}, ${msgId}, ${rawRevision})`,
            { status: 409, details: { source, msgId, rawRevision, matched: matchedHits.length, total: preparedDrafts.length } },
          );
        }
        const existingIds = matchedHits.map(({ hit }) => hit.item_id);
        const existingRows = existingIds.map((id) => db.prepare('SELECT * FROM items WHERE id = ?').get(id));
        if (existingRows.some((row) => !row)) {
          throw new ProjectHubError(
            'ERR_RECEIPT_CONFLICT',
            `Referenced items missing while recovering receipt (${source}, ${msgId}, ${rawRevision})`,
            { status: 409, details: { source, msgId, rawRevision } },
          );
        }
        let recoveredReceiptRow;
        if (priorReceipt) {
          const upd = db.prepare(`
            UPDATE turn_receipts
            SET status = 'ok', draft_count = ?, receipt_label = ?, item_ids_json = ?, error_message = NULL, updated_at = ?
            WHERE id = ? AND status IN ('pending', 'unprocessed') AND draft_count = 0 AND item_ids_json = '[]'
          `).run(existingIds.length, receiptLabel, JSON.stringify(existingIds), ts, priorReceipt.id);
          if (upd.changes !== 1) {
            throw new ProjectHubError('ERR_RECEIPT_CONFLICT', `Turn receipt (${source}, ${msgId}, ${rawRevision}) changed concurrently`, { status: 409 });
          }
          recoveredReceiptRow = db.prepare('SELECT * FROM turn_receipts WHERE id = ?').get(priorReceipt.id);
        } else {
          const receiptId = newReceiptId();
          db.prepare(`
            INSERT INTO turn_receipts
              (id, source, msg_id, raw_revision, status, draft_count, receipt_label, item_ids_json, error_message, created_at, updated_at)
            VALUES (?, ?, ?, ?, 'ok', ?, ?, ?, NULL, ?, ?)
          `).run(receiptId, source, msgId, rawRevision, existingIds.length, receiptLabel, JSON.stringify(existingIds), ts, ts);
          recoveredReceiptRow = db.prepare('SELECT * FROM turn_receipts WHERE id = ?').get(receiptId);
        }
        db.prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
          .run(batchMetaKey, batchFingerprint);
        return {
          items: existingRows.map(mapItemRow),
          itemIds: existingIds,
          draftCount: existingIds.length,
          ledgerRev: matchedHits[0].hit.ledger_rev,
          duplicate: true,
          recoveredReceipt: true,
          batchFingerprint,
          receipt: mapReceiptRow(recoveredReceiptRow),
          skipLedgerBump: true,
        };
      }

      const stmtInsertItem = db.prepare(`
        INSERT INTO items (
          id, project_slug, canonical_project_id, kind, status, version, title, body,
          source_ref, content_fingerprint, supersedes, possible_duplicate_of,
          metadata_json, created_at, updated_at, ledger_rev
        ) VALUES (?, ?, ?, ?, 'draft', 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);

      const insertedIds = [];
      for (const d of preparedDrafts) {
        if (!d.allowTombstoned && (isTombstoned(d.fingerprint) || (d.sourceRef && isTombstoned(d.sourceRef)))) {
          throw new ProjectHubError(
            'ERR_TOMBSTONED',
            `Draft #${d.index} matches a discarded tombstone and cannot resurrect`,
            { status: 409, details: { draftIndex: d.index, contentFingerprint: d.fingerprint, sourceRef: d.sourceRef } },
          );
        }
        const id = newItemId();
        stmtInsertItem.run(
          id, d.project.projectSlug, d.project.canonicalProjectId, d.kind, d.title, d.body, d.sourceRef, d.fingerprint,
          d.supersedes, d.possibleDuplicateOf, d.metadataJson, ts, ts, nextRev,
        );
        logHistory({
          itemId: id, action: 'create_draft', fromStatus: null, toStatus: 'draft', fromSlug: null, toSlug: d.project.projectSlug,
          fromVersion: null, toVersion: 1, reason: '', actor: d.actor, requestId: d.requestId, requestFingerprint: d.reqFp, ledgerRev: nextRev, ts,
        });
        insertedIds.push(id);
      }

      let receiptRow;
      if (priorReceipt) {
        const upd = db.prepare(`
          UPDATE turn_receipts
          SET status = 'ok', draft_count = ?, receipt_label = ?, item_ids_json = ?, error_message = NULL, updated_at = ?
          WHERE id = ? AND status IN ('pending', 'unprocessed') AND draft_count = 0 AND item_ids_json = '[]'
        `).run(insertedIds.length, receiptLabel, JSON.stringify(insertedIds), ts, priorReceipt.id);
        if (upd.changes !== 1) {
          throw new ProjectHubError(
            'ERR_RECEIPT_CONFLICT',
            `Pending/unprocessed turn receipt (${source}, ${msgId}, ${rawRevision}) changed concurrently during batch commit`,
            { status: 409, details: { source, msgId, rawRevision } },
          );
        }
        receiptRow = db.prepare('SELECT * FROM turn_receipts WHERE id = ?').get(priorReceipt.id);
      } else {
        const receiptId = newReceiptId();
        db.prepare(`
          INSERT INTO turn_receipts
            (id, source, msg_id, raw_revision, status, draft_count, receipt_label, item_ids_json, error_message, created_at, updated_at)
          VALUES (?, ?, ?, ?, 'ok', ?, ?, ?, NULL, ?, ?)
        `).run(receiptId, source, msgId, rawRevision, insertedIds.length, receiptLabel, JSON.stringify(insertedIds), ts, ts);
        receiptRow = db.prepare('SELECT * FROM turn_receipts WHERE id = ?').get(receiptId);
      }

      db.prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
        .run(batchMetaKey, batchFingerprint);

      const insertedItems = insertedIds.map((id) => mapItemRow(db.prepare('SELECT * FROM items WHERE id = ?').get(id)));
      return {
        items: insertedItems,
        itemIds: insertedIds,
        draftCount: insertedIds.length,
        ledgerRev: nextRev,
        duplicate: false,
        ...(priorReceipt ? { recoveredPendingReceipt: true } : {}),
        batchFingerprint,
        receipt: mapReceiptRow(receiptRow),
      };
    }, { notifySync: preparedDrafts.length > 0 });
  }

  function transitionItem(id, action, options = {}) {
    const cleanId = requireNonEmptyString(id, 'id');
    const nextStatus = transitionTargetStatus(action);
    const opts = options === undefined ? {} : requirePlainObject(options, 'options');
    requireExpectedVersion(opts.expectedVersion);
    const cleanReason = optionalRawString(opts.reason, 'reason', '').trim();
    const cleanActor = optionalNonEmptyString(opts.actor, 'actor', 'owner');
    const reqId = optionalNonEmptyString(opts.requestId, 'requestId', null);
    validateLocalPayload({ id: cleanId, reason: cleanReason, actor: cleanActor, requestId: reqId });
    const reqFp = reqId ? computeRequestFingerprint(['transition', cleanId, action, opts.expectedVersion, cleanReason, cleanActor]) : null;

    return writeTx(({ nextRev, ts }) => {
      const prior = findRequestHit(reqId, reqFp);
      if (prior) return prior;
      const existing = loadMutableItem(cleanId, opts.expectedVersion);
      const nextVersion = existing.version + 1;
      const tombstonedAt = nextStatus === 'discarded' ? ts : existing.tombstoned_at;
      const tombstoneReason = nextStatus === 'discarded' ? cleanReason : existing.tombstone_reason;
      db.prepare(`
        UPDATE items SET status = ?, version = ?, tombstoned_at = ?, tombstone_reason = ?, updated_at = ?, ledger_rev = ?
        WHERE id = ? AND version = ?
      `).run(nextStatus, nextVersion, tombstonedAt, tombstoneReason, ts, nextRev, cleanId, opts.expectedVersion);
      if (nextStatus === 'discarded') {
        db.prepare(`
          INSERT INTO tombstones (item_id, content_fingerprint, source_ref, reason, tombstoned_at, ledger_rev)
          VALUES (?, ?, ?, ?, ?, ?)
        `).run(cleanId, existing.content_fingerprint, existing.source_ref, cleanReason, ts, nextRev);
      }
      logHistory({
        itemId: cleanId, action, fromStatus: existing.status, toStatus: nextStatus, fromSlug: existing.project_slug,
        toSlug: existing.project_slug, fromVersion: existing.version, toVersion: nextVersion, reason: cleanReason,
        actor: cleanActor, requestId: reqId, requestFingerprint: reqFp, ledgerRev: nextRev, ts,
      });
      return { item: mapItemRow(db.prepare('SELECT * FROM items WHERE id = ?').get(cleanId)), ledgerRev: nextRev, duplicate: false };
    });
  }

  function relinkUnclassified(id, targetSlug, options = {}) {
    const cleanId = requireNonEmptyString(id, 'id');
    const cleanTarget = requireNonEmptyString(targetSlug, 'targetSlug');
    const opts = options === undefined ? {} : requirePlainObject(options, 'options');
    requireExpectedVersion(opts.expectedVersion);
    const cleanReason = optionalRawString(opts.reason, 'reason', '').trim();
    const cleanActor = optionalNonEmptyString(opts.actor, 'actor', 'owner');
    const reqId = optionalNonEmptyString(opts.requestId, 'requestId', null);
    validateLocalPayload({ id: cleanId, targetSlug: cleanTarget, reason: cleanReason, actor: cleanActor, requestId: reqId });
    if (!isNamedCanonicalSlug(cleanTarget)) {
      throw new ProjectHubError('ERR_INVALID_INPUT', `Target must be a named canonical projectSlug: ${String(targetSlug)}`);
    }
    const target = getCanonicalProject(cleanTarget);
    const reqFp = reqId ? computeRequestFingerprint(['relink', cleanId, cleanTarget, opts.expectedVersion, cleanReason, cleanActor]) : null;

    return writeTx(({ nextRev, ts }) => {
      const prior = findRequestHit(reqId, reqFp);
      if (prior) return prior;
      const existing = db.prepare('SELECT * FROM items WHERE id = ?').get(cleanId);
      if (!existing) throw new ProjectHubError('ERR_NOT_FOUND', `Item not found: ${cleanId}`, { status: 404 });
      if (existing.project_slug !== UNCLASSIFIED_SLUG) {
        throw new ProjectHubError('ERR_IMMUTABLE_SLUG', `projectSlug is immutable once assigned: ${existing.project_slug}`, {
          status: 409, details: { itemId: cleanId, currentSlug: existing.project_slug, targetSlug: cleanTarget },
        });
      }
      loadMutableItem(cleanId, opts.expectedVersion);
      const nextVersion = existing.version + 1;
      db.prepare(`
        UPDATE items SET project_slug = ?, canonical_project_id = ?, version = ?, updated_at = ?, ledger_rev = ?
        WHERE id = ? AND version = ?
      `).run(target.projectSlug, target.canonicalProjectId, nextVersion, ts, nextRev, cleanId, opts.expectedVersion);
      logHistory({
        itemId: cleanId, action: 'relink', fromStatus: existing.status, toStatus: existing.status, fromSlug: existing.project_slug,
        toSlug: target.projectSlug, fromVersion: existing.version, toVersion: nextVersion, reason: cleanReason,
        actor: cleanActor, requestId: reqId, requestFingerprint: reqFp, ledgerRev: nextRev, ts,
      });
      return { item: mapItemRow(db.prepare('SELECT * FROM items WHERE id = ?').get(cleanId)), ledgerRev: nextRev, duplicate: false };
    });
  }

  function listProjectItems(slug, options = {}) {
    assertOpen();
    const cleanSlug = requireNonEmptyString(slug, 'projectSlug');
    const opts = options === undefined ? {} : requirePlainObject(options, 'options');
    const { cursor = null, limit = 50, kind = null, status = null } = opts;
    const safeLimit = Math.min(Math.max(Number.isSafeInteger(limit) ? limit : 50, 1), 200);
    const decoded = decodeCursor(cursor);
    const clauses = ['project_slug = ?'];
    const args = [cleanSlug];
    if (kind !== null) { clauses.push('kind = ?'); args.push(assertValidKind(kind)); }
    if (status !== null) { clauses.push('status = ?'); args.push(assertValidStatus(status)); }
    if (decoded) { clauses.push('(updated_at < ? OR (updated_at = ? AND id < ?))'); args.push(decoded.updatedAt, decoded.updatedAt, decoded.id); }
    const { rows, ledgerRev } = readTx(() => {
      const ledgerRevVal = readLedgerVersionRaw();
      const fetched = db.prepare(`SELECT * FROM items WHERE ${clauses.join(' AND ')} ORDER BY updated_at DESC, id DESC LIMIT ?`)
        .all(...args, safeLimit + 1);
      return { rows: fetched, ledgerRev: ledgerRevVal };
    });
    const hasMore = rows.length > safeLimit;
    const pageRows = hasMore ? rows.slice(0, safeLimit) : rows;
    const last = pageRows.at(-1);
    return { items: pageRows.map(mapItemRow), hasMore, nextCursor: hasMore && last ? encodeCursor(last.updated_at, last.id) : null, ledgerRev };
  }

  function getSummary() {
    const { ledgerRev, groupedRows, gapHoldRows } = readTx(() => ({
      ledgerRev: readLedgerVersionRaw(),
      groupedRows: db.prepare('SELECT project_slug, kind, status, COUNT(*) AS cnt FROM items GROUP BY project_slug, kind, status').all(),
      gapHoldRows: db.prepare('SELECT * FROM source_watermarks WHERE gap_hold = 1 ORDER BY source ASC').all(),
    }));
    const byProject = new Map(CANONICAL_PROJECTS.map((p) => [p.projectSlug, {
      projectSlug: p.projectSlug, canonicalProjectId: p.canonicalProjectId, displayName: p.displayName,
      total: 0, draft: 0, active: 0, held: 0, discarded: 0,
    }]));
    const byKind = { roadmap: 0, direction: 0, idea: 0, decision: 0 };
    const byStatus = { draft: 0, active: 0, held: 0, discarded: 0 };
    let totalItems = 0;
    for (const row of groupedRows) {
      const n = Number(row.cnt);
      totalItems += n;
      byKind[row.kind] = (byKind[row.kind] ?? 0) + n;
      byStatus[row.status] = (byStatus[row.status] ?? 0) + n;
      const proj = byProject.get(row.project_slug);
      if (proj) { proj.total += n; proj[row.status] += n; }
    }
    const gapHolds = gapHoldRows.map(mapWatermarkRow);
    return { ledgerRev, ledgerVersion: ledgerRev, totalItems, unclassifiedCount: byProject.get(UNCLASSIFIED_SLUG)?.total ?? 0, byProject: [...byProject.values()], byKind, byStatus, gapHolds };
  }

  function exportExternalSnapshot() {
    const { ledgerRev, rows } = readTx(() => ({
      ledgerRev: readLedgerVersionRaw(),
      rows: db.prepare("SELECT * FROM items WHERE status != 'discarded' ORDER BY project_slug ASC, updated_at DESC, id DESC").all(),
    }));
    const grouped = Object.fromEntries(CANONICAL_PROJECTS.map((p) => [p.projectSlug, { projectSlug: p.projectSlug, displayName: p.displayName, items: [] }]));
    for (const r of rows) {
      grouped[r.project_slug]?.items.push({
        id: r.id, projectSlug: r.project_slug, kind: r.kind, status: r.status, version: r.version,
        title: r.title, body: r.body, supersedes: r.supersedes ?? null, possibleDuplicateOf: r.possible_duplicate_of ?? null,
        createdAt: r.created_at, updatedAt: r.updated_at, ledgerRev: r.ledger_rev,
      });
    }
    return sanitizeExternalPayload({ schemaVersion: SCHEMA_VERSION, ledgerRev, ledgerVersion: ledgerRev, exportedAt: now(), projects: Object.values(grouped) });
  }

  function recordTurnReceiptPending(input) {
    const opts = requirePlainObject(input, 'turnReceipt');
    const id = optionalNonEmptyString(opts.id, 'id', null) ?? newReceiptId();
    const source = requireNonEmptyString(opts.source, 'source');
    const msgId = requireNonEmptyString(opts.msgId, 'msgId');
    const rawRevision = requireNonEmptyString(opts.rawRevision, 'rawRevision');
    const receiptLabel = optionalRawString(opts.receiptLabel, 'receiptLabel', '');
    validateLocalPayload({ id, source, msgId, rawRevision, receiptLabel });
    return writeTx(({ ts }) => {
      const existing = db.prepare('SELECT * FROM turn_receipts WHERE source = ? AND msg_id = ? AND raw_revision = ?').get(source, msgId, rawRevision);
      if (existing) return { receipt: mapReceiptRow(existing), duplicate: true, skipLedgerBump: true };
      db.prepare(`
        INSERT INTO turn_receipts
          (id, source, msg_id, raw_revision, status, draft_count, receipt_label, item_ids_json, error_message, created_at, updated_at)
        VALUES (?, ?, ?, ?, 'pending', 0, ?, '[]', NULL, ?, ?)
      `).run(id, source, msgId, rawRevision, receiptLabel, ts, ts);
      return { receipt: mapReceiptRow(db.prepare('SELECT * FROM turn_receipts WHERE id = ?').get(id)), duplicate: false };
    }, { notifySync: false });
  }

  function finalizeTurnReceipt(input) {
    const opts = requirePlainObject(input, 'turnReceipt');
    const source = requireNonEmptyString(opts.source, 'source');
    const msgId = requireNonEmptyString(opts.msgId, 'msgId');
    const rawRevision = requireNonEmptyString(opts.rawRevision, 'rawRevision');
    if (typeof opts.status !== 'string' || !TERMINAL_RECEIPT_SET.has(opts.status)) {
      throw new ProjectHubError('ERR_INVALID_INPUT', `Invalid terminal receipt status: ${String(opts.status)}`);
    }
    const draftCount = opts.draftCount === undefined ? 0 : opts.draftCount;
    if (!Number.isSafeInteger(draftCount) || draftCount < 0) {
      throw new ProjectHubError('ERR_INVALID_INPUT', 'draftCount must be a non-negative integer');
    }
    const receiptLabel = optionalRawString(opts.receiptLabel, 'receiptLabel', '');
    const itemIds = opts.itemIds === undefined ? [] : requireStringArray(opts.itemIds, 'itemIds');
    const errorMessage = optionalRawString(opts.errorMessage, 'errorMessage', null);
    const expectedStatus = opts.expectedStatus === undefined || opts.expectedStatus === null
      ? null
      : requireNonEmptyString(opts.expectedStatus, 'expectedStatus');
    if (expectedStatus !== null && !RECEIPT_STATUS_SET.has(expectedStatus)) {
      throw new ProjectHubError('ERR_INVALID_INPUT', `Invalid expectedStatus: ${String(opts.expectedStatus)}`);
    }
    validateLocalPayload({ source, msgId, rawRevision, receiptLabel, itemIds, errorMessage });
    return writeTx(({ ts }) => {
      const existing = db.prepare('SELECT * FROM turn_receipts WHERE source = ? AND msg_id = ? AND raw_revision = ?').get(source, msgId, rawRevision);
      if (!existing) throw new ProjectHubError('ERR_NOT_FOUND', 'Turn receipt not found', { status: 404 });
      if (expectedStatus !== null) {
        const upd = db.prepare(`
          UPDATE turn_receipts SET status = ?, draft_count = ?, receipt_label = ?, item_ids_json = ?, error_message = ?, updated_at = ?
          WHERE id = ? AND status = ?
        `).run(opts.status, draftCount, receiptLabel, JSON.stringify(itemIds), errorMessage, ts, existing.id, expectedStatus);
        if (upd.changes !== 1) {
          throw new ProjectHubError(
            'ERR_RECEIPT_CONFLICT',
            `Turn receipt status mismatch: expected ${expectedStatus}, actual ${existing.status}`,
            { status: 409, details: { source, msgId, rawRevision, expectedStatus, actualStatus: existing.status } },
          );
        }
      } else {
        db.prepare(`
          UPDATE turn_receipts SET status = ?, draft_count = ?, receipt_label = ?, item_ids_json = ?, error_message = ?, updated_at = ? WHERE id = ?
        `).run(opts.status, draftCount, receiptLabel, JSON.stringify(itemIds), errorMessage, ts, existing.id);
      }
      return mapReceiptRow(db.prepare('SELECT * FROM turn_receipts WHERE id = ?').get(existing.id));
    }, { notifySync: false });
  }

  function advanceSourceWatermark(source, nextId, options = {}) {
    const cleanSource = requireNonEmptyString(source, 'source');
    const cleanNextId = requireNonEmptyString(nextId, 'nextId');
    const opts = options === undefined ? {} : requirePlainObject(options, 'options');
    const expectedPreviousId = optionalRawString(opts.expectedPreviousId, 'expectedPreviousId', null);
    const allowWhileGapHold = opts.allowWhileGapHold === undefined ? false : opts.allowWhileGapHold;
    if (typeof allowWhileGapHold !== 'boolean') {
      throw new ProjectHubError('ERR_INVALID_INPUT', 'allowWhileGapHold must be a boolean');
    }
    validateLocalPayload({ source: cleanSource, nextId: cleanNextId, expectedPreviousId });
    return writeTx(({ ts }) => {
      const existing = db.prepare('SELECT * FROM source_watermarks WHERE source = ?').get(cleanSource);
      if (existing?.gap_hold === 1 && !allowWhileGapHold) {
        throw new ProjectHubError('ERR_GAP_HOLD', `GAP_HOLD active for source ${cleanSource}: ${existing.gap_reason ?? ''}`, { status: 409, details: { source: cleanSource, gapReason: existing.gap_reason } });
      }
      if (expectedPreviousId !== null && (existing?.last_contiguous_id ?? '') !== expectedPreviousId) {
        throw new ProjectHubError('ERR_CONFLICT', `Watermark continuity mismatch for ${cleanSource}`, { status: 409, details: { source: cleanSource, expectedPreviousId, actualPreviousId: existing?.last_contiguous_id ?? '' } });
      }
      if (existing && compareWatermarkIds(cleanNextId, existing.last_contiguous_id) < 0) {
        throw new ProjectHubError('ERR_CONFLICT', `Cannot regress watermark for ${cleanSource}`, { status: 409, details: { source: cleanSource, current: existing.last_contiguous_id, nextId: cleanNextId } });
      }
      db.prepare(`
        INSERT INTO source_watermarks (source, last_contiguous_id, gap_hold, updated_at) VALUES (?, ?, 0, ?)
        ON CONFLICT(source) DO UPDATE SET last_contiguous_id = excluded.last_contiguous_id, updated_at = excluded.updated_at
      `).run(cleanSource, cleanNextId, ts);
      return mapWatermarkRow(db.prepare('SELECT * FROM source_watermarks WHERE source = ?').get(cleanSource));
    }, { notifySync: false });
  }

  function setGapHold(source, reason) {
    const cleanSource = requireNonEmptyString(source, 'source');
    const cleanReason = requireNonEmptyString(reason, 'reason');
    validateLocalPayload({ source: cleanSource, gapReason: cleanReason });
    return writeTx(({ ts }) => {
      db.prepare(`
        INSERT INTO source_watermarks (source, last_contiguous_id, gap_hold, gap_reason, gap_detected_at, updated_at) VALUES (?, '', 1, ?, ?, ?)
        ON CONFLICT(source) DO UPDATE SET gap_hold = 1, gap_reason = excluded.gap_reason, gap_detected_at = excluded.gap_detected_at, updated_at = excluded.updated_at
      `).run(cleanSource, cleanReason, ts, ts);
      return mapWatermarkRow(db.prepare('SELECT * FROM source_watermarks WHERE source = ?').get(cleanSource));
    }, { notifySync: false });
  }

  function clearGapHold(source, clearedBy) {
    const cleanSource = requireNonEmptyString(source, 'source');
    const cleanActor = requireNonEmptyString(clearedBy, 'clearedBy');
    validateLocalPayload({ source: cleanSource, clearedBy: cleanActor });
    return writeTx(({ ts }) => {
      const existing = db.prepare('SELECT * FROM source_watermarks WHERE source = ?').get(cleanSource);
      if (!existing) throw new ProjectHubError('ERR_NOT_FOUND', `Source watermark not found: ${cleanSource}`, { status: 404 });
      db.prepare('UPDATE source_watermarks SET gap_hold = 0, cleared_by = ?, cleared_at = ?, updated_at = ? WHERE source = ?').run(cleanActor, ts, ts, cleanSource);
      return mapWatermarkRow(db.prepare('SELECT * FROM source_watermarks WHERE source = ?').get(cleanSource));
    }, { notifySync: false });
  }

  function getRequestCommit(requestId) {
    const cleanRequestId = requireNonEmptyString(requestId, 'requestId');
    return readTx(() => {
      const row = db.prepare(`
        SELECT seq, item_id, action, from_status, to_status, from_project_slug, to_project_slug,
               from_version, to_version, reason, actor, request_id, ledger_rev, created_at
        FROM item_history
        WHERE request_id = ?
      `).get(cleanRequestId);
      if (!row) return null;
      const itemRow = db.prepare('SELECT * FROM items WHERE id = ?').get(row.item_id);
      return {
        seq: row.seq,
        requestId: row.request_id,
        itemId: row.item_id,
        action: row.action,
        fromStatus: row.from_status ?? null,
        toStatus: row.to_status ?? null,
        fromProjectSlug: row.from_project_slug ?? null,
        toProjectSlug: row.to_project_slug ?? null,
        fromVersion: row.from_version ?? null,
        toVersion: row.to_version ?? null,
        reason: row.reason ?? '',
        actor: row.actor,
        ledgerRev: row.ledger_rev,
        createdAt: row.created_at,
        item: mapItemRow(itemRow),
      };
    });
  }

  const store = Object.freeze({
    rootDir: cleanRootDir, dbPath, preflight, createDraft, commitTurnDraftAtomic, commitTurnBatchAtomic, transitionItem,
    promoteItem: (id, opts) => transitionItem(id, 'promote', opts),
    holdItem: (id, opts) => transitionItem(id, 'hold', opts),
    discardItem: (id, opts) => transitionItem(id, 'discard', opts),
    relinkUnclassified,
    getItem: (id) => { assertOpen(); return mapItemRow(db.prepare('SELECT * FROM items WHERE id = ?').get(requireNonEmptyString(id, 'id'))); },
    getItemHistory: (id) => { assertOpen(); return db.prepare('SELECT * FROM item_history WHERE item_id = ? ORDER BY seq ASC').all(requireNonEmptyString(id, 'id')); },
    getRequestCommit,
    listProjectItems,
    listUnclassified: (opts) => listProjectItems(UNCLASSIFIED_SLUG, opts),
    getSummary,
    getLedgerVersion: () => { assertOpen(); return readLedgerVersionRaw(); },
    exportExternalSnapshot,
    recordTurnReceiptPending, finalizeTurnReceipt,
    getTurnReceipt: (source, msgId, rawRevision) => {
      assertOpen();
      return mapReceiptRow(db.prepare('SELECT * FROM turn_receipts WHERE source = ? AND msg_id = ? AND raw_revision = ?').get(
        requireNonEmptyString(source, 'source'),
        requireNonEmptyString(msgId, 'msgId'),
        requireNonEmptyString(rawRevision, 'rawRevision'),
      ));
    },
    getSourceWatermark: (source) => { assertOpen(); return mapWatermarkRow(db.prepare('SELECT * FROM source_watermarks WHERE source = ?').get(requireNonEmptyString(source, 'source'))); },
    advanceSourceWatermark, setGapHold, clearGapHold,
    listGapHolds: () => { assertOpen(); return db.prepare('SELECT * FROM source_watermarks WHERE gap_hold = 1 ORDER BY source ASC').all().map(mapWatermarkRow); },
    isTombstoned,
    getLastSyncPromise: () => lastSyncPromise,
    close() { if (!closed) { closed = true; db.close(); } },
  });

  return store;
}
