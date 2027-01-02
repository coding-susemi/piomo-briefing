// Dedicated project-hub HTTP API: paginated ledger reads, one CAS action dispatcher, cloud sync status and the
// manual ledger sync. Every read and write goes to the injected project-hub store only; direction-hub owner.json
// is never read or written here, and nothing here schedules work (sync runs only when a caller triggers it).
//
// createProjectHubApi({ store, syncBridge?, getAdcStatus?, onError? })
//   store        project-hub store (src/project-hub/store.mjs) or a function returning it; missing -> 503
//   syncBridge   { triggerSync, getSyncStatus }; defaults to the process-wide bridge of src/project-hub/sync-bridge.mjs
//   getAdcStatus optional probe -> { state?, expired?, code?, checkedAt?, ... }; sanitized to a fixed safe schema
//   onError      receives sanitized ProjectHubApiError only (never raw err.message, details, paths, or secrets)
// -> { handlesGet(pathname), get(pathname, query), action(body), sync(), triggerStartupSync() }
// Every handler resolves to { status, json }. Routes:
//   GET  /api/project-hub/summary
//   GET  /api/project-hub/projects/:slug/items?cursor=&limit=&status=&kind=
//   GET  /api/project-hub/unclassified?cursor=&limit=
//   GET  /api/project-hub/sync-status
//   POST /api/project-hub/actions   { action: create_draft | promote | hold | discard | relink, ... }
//   POST /api/ledger/sync           {}
// The store's schema module loads node:sqlite, so its error class is recognized by name instead of imported here.
import { getCanonicalProject } from './project-hub/identity.mjs';
import { RedactionError, scanExternalPayload } from './project-hub/redaction.mjs';
import * as processSyncBridge from './project-hub/sync-bridge.mjs';
import { VALID_SYNC_TRIGGERS } from './project-hub/sync-bridge.mjs';
import { matchSensitiveKinds } from './redact-patterns.mjs';

export const PROJECT_HUB_PREFIX = '/api/project-hub/';
export const PROJECT_HUB_ACTIONS = '/api/project-hub/actions';
export const LEDGER_SYNC = '/api/ledger/sync';

const ITEMS_RE = /^\/api\/project-hub\/projects\/([a-z0-9][a-z0-9-]{0,63})\/items$/;
const ITEM_ID_RE = /^itm_[0-9a-f]{8,32}$/;
const UPPER_CODE_RE = /^[A-Z][A-Z0-9_]{1,47}$/;
const SOURCE_ID_RE = /^[a-z0-9][a-z0-9:_-]{0,47}$/;
const HEX_RUN_RE = /[0-9a-f]{32,}/i;
const ISO_TS_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;
const MAX_LIMIT = 200;

const TRIGGER_SET = new Set(VALID_SYNC_TRIGGERS);
const ADC_STATES = new Set(['ok', 'expired', 'unconfigured', 'error']);
const SKIP_REASONS = new Set(['cloud_sync_disabled', 'no_runtime_registered']);
const REJECT_CODES = new Set(['MISSING_LEDGER_VERSION', 'STALE_LEDGER_VERSION']);
const TRANSITION_METHOD = Object.freeze({ promote: 'promoteItem', hold: 'holdItem', discard: 'discardItem' });

// Strict narrow exact-key allowlists per HTTP action (forbids allowTombstoned, contentFingerprint, sourceRef,
// metadata, actor, cwd, privateCwd, projectHint, projectName, and any unknown key).
const CREATE_DRAFT_TOP_KEYS = new Set(['action', 'draft']);
const CREATE_DRAFT_KEYS = new Set([
  'projectSlug',
  'kind',
  'title',
  'body',
  'requestId',
  'supersedes',
  'possibleDuplicateOf',
]);
const TRANSITION_KEYS = new Set(['action', 'id', 'expectedVersion', 'reason', 'requestId']);
const RELINK_KEYS = new Set(['action', 'id', 'targetProjectSlug', 'expectedVersion', 'reason', 'requestId']);

const SAFE_PUBLIC_FIELDS = new Set([
  'action',
  'draft',
  'id',
  'projectSlug',
  'targetProjectSlug',
  'kind',
  'title',
  'body',
  'expectedVersion',
  'reason',
  'requestId',
  'supersedes',
  'possibleDuplicateOf',
  'cursor',
  'limit',
  'status',
]);

const KNOWN_ERROR_STATUS = Object.freeze({
  ERR_CONFLICT: 409,
  ERR_TOMBSTONED: 409,
  ERR_REQUEST_CONFLICT: 409,
  ERR_IMMUTABLE_SLUG: 409,
  ERR_GAP_HOLD: 409,
  ERR_RECEIPT_CONFLICT: 409,
  ERR_INVALID_INPUT: 400,
  ERR_INVALID_CURSOR: 400,
  ERR_UNKNOWN_PROJECT: 400,
  ERR_INVALID_ACTION: 400,
  ERR_NOT_FOUND: 404,
  ERR_PREFLIGHT_HOLD: 503,
  ERR_BUSY: 503,
  ERR_STORE_CLOSED: 500,
});

const PUBLIC_ERROR_MESSAGES = Object.freeze({
  BAD_REQUEST: 'Invalid request payload',
  BAD_QUERY: 'Invalid query parameters',
  NOT_FOUND: 'Resource not found',
  UNKNOWN_PROJECT: 'Unknown project',
  PROJECT_HUB_UNAVAILABLE: 'Project hub store is unavailable',
  INTERNAL: 'Internal server error',
  ADC_EXPIRED: 'Cloud sync credentials expired',
  REMOTE_SYNC_FAILED: 'Cloud sync failed',
  MISSING_LEDGER_VERSION: 'Missing ledger version for sync',
  STALE_LEDGER_VERSION: 'Stale ledger version rejected',
  SYNC_REJECTED: 'Sync request rejected',
  ERR_SECRET_REDACTION: 'Request rejected by secret redaction policy',
  ERR_EXTERNAL_LEAK: 'Payload rejected by leak guard',
  ERR_CONFLICT: 'Version conflict',
  ERR_TOMBSTONED: 'Item is tombstoned and cannot be mutated or resurrected',
  ERR_REQUEST_CONFLICT: 'Request ID already used with a different payload',
  ERR_IMMUTABLE_SLUG: 'Project slug cannot be changed once assigned',
  ERR_GAP_HOLD: 'Source is paused by gap hold',
  ERR_RECEIPT_CONFLICT: 'Turn receipt conflict',
  ERR_INVALID_INPUT: 'Invalid input value',
  ERR_INVALID_CURSOR: 'Invalid pagination cursor',
  ERR_UNKNOWN_PROJECT: 'Unknown project',
  ERR_INVALID_ACTION: 'Unsupported action',
  ERR_NOT_FOUND: 'Item not found',
  ERR_PREFLIGHT_HOLD: 'Project hub storage preflight failed',
  ERR_BUSY: 'Project hub storage is busy',
  ERR_STORE_CLOSED: 'Project hub store is closed',
});

const DETAILS_ALLOWLIST_BY_CODE = Object.freeze({
  ERR_CONFLICT: new Set(['itemId', 'expectedVersion', 'actualVersion', 'source']),
  ERR_TOMBSTONED: new Set(['itemId']),
  ERR_IMMUTABLE_SLUG: new Set(['itemId', 'currentSlug', 'targetSlug']),
  ERR_GAP_HOLD: new Set(['source']),
  ERR_REQUEST_CONFLICT: new Set(['itemId', 'source']),
  ERR_RECEIPT_CONFLICT: new Set(['itemId', 'source']),
  ERR_INVALID_INPUT: new Set(['field']),
  ERR_INVALID_ACTION: new Set(['field']),
  ERR_INVALID_CURSOR: new Set(['field']),
  ERR_UNKNOWN_PROJECT: new Set(['field']),
  BAD_REQUEST: new Set(['field']),
});

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function hasOnlyAllowedKeys(obj, requiredKeys, allowedKeys) {
  const keys = Reflect.ownKeys(obj);
  for (const key of keys) {
    if (typeof key !== 'string' || !allowedKeys.has(key)) return false;
  }
  for (const req of requiredKeys) {
    if (!Object.hasOwn(obj, req)) return false;
  }
  return true;
}

const isNonEmptyString = value => typeof value === 'string' && value.trim().length > 0;
const isPositiveSafeInt = value => Number.isSafeInteger(value) && value >= 1;
const isNonNegSafeInt = value => Number.isSafeInteger(value) && value >= 0;

function safeUpperCode(value) {
  if (typeof value !== 'string' || !UPPER_CODE_RE.test(value)) return null;
  if (HEX_RUN_RE.test(value)) return null;
  if (matchSensitiveKinds(value).length > 0) return null;
  if (!scanExternalPayload(value).ok) return null;
  return value;
}

function safeSourceId(value) {
  if (typeof value !== 'string' || !SOURCE_ID_RE.test(value)) return null;
  if (HEX_RUN_RE.test(value)) return null;
  if (matchSensitiveKinds(value).length > 0) return null;
  if (!scanExternalPayload(value).ok) return null;
  return value;
}

function safeItemId(value) {
  return typeof value === 'string' && ITEM_ID_RE.test(value) ? value : null;
}

function safeIsoTimestamp(value) {
  return typeof value === 'string' && ISO_TS_RE.test(value) && !Number.isNaN(Date.parse(value)) ? value : null;
}

function safeTriggerReason(value) {
  return typeof value === 'string' && TRIGGER_SET.has(value) ? value : null;
}

function safeCanonicalSlug(value) {
  return typeof value === 'string' && Boolean(getCanonicalProject(value)) ? value : null;
}

function toSafeError(err, fallbackCode = 'INTERNAL') {
  const code = safeUpperCode(err?.code) ?? fallbackCode;
  const safeErr = new Error(`project-hub error: ${code}`);
  safeErr.name = 'ProjectHubApiError';
  safeErr.code = code;
  return safeErr;
}

function fail(status, code, extra) {
  const safeCode = Object.hasOwn(PUBLIC_ERROR_MESSAGES, code) ? code : 'INTERNAL';
  const json = { ok: false, code: safeCode, message: PUBLIC_ERROR_MESSAGES[safeCode] };
  if (extra) Object.assign(json, extra);
  return { status, json };
}

// Strict allowlist sanitizer for public error details: drops raw strings, paths, tokens,
// contentFingerprint, sourceRef, gapReason, stack traces, and any unrecognized field.
export function sanitizePublicErrorDetails(code, details) {
  if (typeof code !== 'string' || !Object.hasOwn(DETAILS_ALLOWLIST_BY_CODE, code)) return undefined;
  if (!details || typeof details !== 'object' || Array.isArray(details)) return undefined;
  const allowed = DETAILS_ALLOWLIST_BY_CODE[code];
  const out = {};
  let count = 0;

  if (allowed.has('itemId') && Object.hasOwn(details, 'itemId')) {
    const id = safeItemId(details.itemId);
    if (id !== null) { out.itemId = id; count++; }
  }
  if (allowed.has('expectedVersion') && Object.hasOwn(details, 'expectedVersion')) {
    if (isNonNegSafeInt(details.expectedVersion)) { out.expectedVersion = details.expectedVersion; count++; }
  }
  if (allowed.has('actualVersion') && Object.hasOwn(details, 'actualVersion')) {
    if (isNonNegSafeInt(details.actualVersion)) { out.actualVersion = details.actualVersion; count++; }
  }
  if (allowed.has('source') && Object.hasOwn(details, 'source')) {
    const src = safeSourceId(details.source);
    if (src !== null) { out.source = src; count++; }
  }
  if (allowed.has('field') && Object.hasOwn(details, 'field')) {
    if (typeof details.field === 'string' && SAFE_PUBLIC_FIELDS.has(details.field)) {
      out.field = details.field;
      count++;
    }
  }
  if (allowed.has('currentSlug') && Object.hasOwn(details, 'currentSlug')) {
    const slug = safeCanonicalSlug(details.currentSlug);
    if (slug !== null) { out.currentSlug = slug; count++; }
  }
  if (allowed.has('targetSlug') && Object.hasOwn(details, 'targetSlug')) {
    const slug = safeCanonicalSlug(details.targetSlug);
    if (slug !== null) { out.targetSlug = slug; count++; }
  }

  return count > 0 ? out : undefined;
}

function sanitizeBridgeLastError(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  return {
    code: safeUpperCode(raw.code) ?? 'ERR_REMOTE_SYNC',
    at: safeIsoTimestamp(raw.at),
    triggerReason: safeTriggerReason(raw.triggerReason),
  };
}

function sanitizeGapHolds(rows) {
  if (!Array.isArray(rows)) return [];
  const out = [];
  for (const row of rows) {
    if (!row || typeof row !== 'object' || Array.isArray(row)) continue;
    out.push({
      source: safeSourceId(row.source) ?? 'unknown_source',
      gapHold: row.gapHold === true,
      gapDetectedAt: safeIsoTimestamp(row.gapDetectedAt),
      updatedAt: safeIsoTimestamp(row.updatedAt),
    });
  }
  return out;
}

class ApiUnavailable extends Error {
  constructor() {
    super('project hub store unavailable');
    this.name = 'ApiUnavailable';
  }
}

// Known store failures map to fixed public messages and strictly allowlisted structural details;
// raw err.message and unallowlisted err.details are never echoed.
function knownFailure(err) {
  if (err instanceof RedactionError) {
    const code = err.code === 'ERR_EXTERNAL_LEAK' ? 'ERR_EXTERNAL_LEAK' : 'ERR_SECRET_REDACTION';
    return fail(400, code);
  }
  if (err instanceof ApiUnavailable) return fail(503, 'PROJECT_HUB_UNAVAILABLE');
  if (err?.name !== 'ProjectHubError' || typeof err.code !== 'string') return null;
  if (!Object.hasOwn(KNOWN_ERROR_STATUS, err.code)) return null;
  const status = KNOWN_ERROR_STATUS[err.code];
  const details = sanitizePublicErrorDetails(err.code, err.details);
  return fail(status, err.code, details ? { details } : undefined);
}

// Pagination and filter options, or null for an unknown/repeated parameter or an invalid limit. An empty value
// (the first page's `cursor=`) counts as absent.
function pageQuery(query, allowed) {
  const seen = new Set();
  const opts = {};
  for (const [name, value] of new URLSearchParams(query)) {
    if (!allowed.includes(name) || seen.has(name)) return null;
    seen.add(name);
    if (value === '') continue;
    if (name === 'limit') {
      if (!/^\d{1,3}$/.test(value) || Number(value) < 1 || Number(value) > MAX_LIMIT) return null;
      opts.limit = Number(value);
    } else opts[name] = value;
  }
  return opts;
}

// Validates the HTTP action DTO against strict exact-key allowlists and constructs a brand-new
// clean object picking only validated public fields (never forwarding raw request JSON).
function parseActionDto(body) {
  if (!isPlainObject(body) || typeof body.action !== 'string') return null;
  const { action } = body;

  if (action === 'create_draft') {
    if (!hasOnlyAllowedKeys(body, ['action', 'draft'], CREATE_DRAFT_TOP_KEYS)) return null;
    const rawDraft = body.draft;
    if (!isPlainObject(rawDraft)) return null;
    if (!hasOnlyAllowedKeys(rawDraft, ['kind', 'title'], CREATE_DRAFT_KEYS)) return null;
    if (!isNonEmptyString(rawDraft.kind) || !isNonEmptyString(rawDraft.title)) return null;

    const cleanDraft = {
      kind: rawDraft.kind,
      title: rawDraft.title,
    };
    if (Object.hasOwn(rawDraft, 'projectSlug')) {
      if (!isNonEmptyString(rawDraft.projectSlug)) return null;
      cleanDraft.projectSlug = rawDraft.projectSlug;
    }
    if (Object.hasOwn(rawDraft, 'body')) {
      if (typeof rawDraft.body !== 'string') return null;
      cleanDraft.body = rawDraft.body;
    }
    if (Object.hasOwn(rawDraft, 'requestId')) {
      if (!isNonEmptyString(rawDraft.requestId)) return null;
      cleanDraft.requestId = rawDraft.requestId;
    }
    if (Object.hasOwn(rawDraft, 'supersedes')) {
      if (!isNonEmptyString(rawDraft.supersedes)) return null;
      cleanDraft.supersedes = rawDraft.supersedes;
    }
    if (Object.hasOwn(rawDraft, 'possibleDuplicateOf')) {
      if (!isNonEmptyString(rawDraft.possibleDuplicateOf)) return null;
      cleanDraft.possibleDuplicateOf = rawDraft.possibleDuplicateOf;
    }
    return { action, draft: cleanDraft };
  }

  if (action === 'promote' || action === 'hold' || action === 'discard') {
    if (!hasOnlyAllowedKeys(body, ['action', 'id', 'expectedVersion'], TRANSITION_KEYS)) return null;
    if (!isNonEmptyString(body.id) || !isPositiveSafeInt(body.expectedVersion)) return null;
    const opts = { expectedVersion: body.expectedVersion };
    if (Object.hasOwn(body, 'reason')) {
      if (typeof body.reason !== 'string') return null;
      opts.reason = body.reason;
    }
    if (Object.hasOwn(body, 'requestId')) {
      if (!isNonEmptyString(body.requestId)) return null;
      opts.requestId = body.requestId;
    }
    return { action, id: body.id, opts };
  }

  if (action === 'relink') {
    if (!hasOnlyAllowedKeys(body, ['action', 'id', 'targetProjectSlug', 'expectedVersion'], RELINK_KEYS)) return null;
    if (!isNonEmptyString(body.id) || !isNonEmptyString(body.targetProjectSlug) || !isPositiveSafeInt(body.expectedVersion)) {
      return null;
    }
    const opts = { expectedVersion: body.expectedVersion };
    if (Object.hasOwn(body, 'reason')) {
      if (typeof body.reason !== 'string') return null;
      opts.reason = body.reason;
    }
    if (Object.hasOwn(body, 'requestId')) {
      if (!isNonEmptyString(body.requestId)) return null;
      opts.requestId = body.requestId;
    }
    return { action, id: body.id, targetProjectSlug: body.targetProjectSlug, opts };
  }

  return null;
}

export function createProjectHubApi({ store, syncBridge = processSyncBridge, getAdcStatus, onError = () => {} }) {
  function hub() {
    const s = typeof store === 'function' ? store() : store;
    if (!s) throw new ApiUnavailable();
    return s;
  }

  function reportSafeError(err, fallbackCode) {
    onError(toSafeError(err, fallbackCode));
  }

  async function guarded(fn) {
    try {
      return await fn();
    } catch (err) {
      const known = knownFailure(err);
      if (known) return known;
      reportSafeError(err, 'INTERNAL');
      return fail(500, 'INTERNAL');
    }
  }

  async function resolveAdcStatus(bridge) {
    const bridgeExpired = bridge?.adcExpired === true;
    if (typeof getAdcStatus !== 'function') {
      return bridgeExpired
        ? { state: 'expired', expired: true, code: 'ADC_EXPIRED', checkedAt: null }
        : { state: 'unconfigured', expired: false, code: 'ADC_UNCONFIGURED', checkedAt: null };
    }

    let raw;
    try {
      raw = await getAdcStatus();
    } catch (err) {
      reportSafeError(err, 'ADC_PROBE_FAILED');
      const checkedAt = new Date().toISOString();
      return bridgeExpired
        ? { state: 'expired', expired: true, code: 'ADC_EXPIRED', checkedAt }
        : { state: 'error', expired: false, code: 'ADC_PROBE_FAILED', checkedAt };
    }

    const checkedAt = safeIsoTimestamp(raw?.checkedAt) ?? new Date().toISOString();
    const probeCode = safeUpperCode(raw?.code);
    const probeExpired = raw?.expired === true
      || raw?.state === 'expired'
      || probeCode === 'ADC_EXPIRED'
      || probeCode === 'ERR_ADC_EXPIRED';
    const adcExpired = bridgeExpired || probeExpired;

    let state;
    if (adcExpired) state = 'expired';
    else if (typeof raw?.state === 'string' && ADC_STATES.has(raw.state)) state = raw.state;
    else if (raw?.ok === false) state = 'error';
    else if (raw?.unconfigured === true || raw?.configured === false) state = 'unconfigured';
    else if (raw && typeof raw === 'object' && !Array.isArray(raw) && (raw.ok === true || raw.expired === false)) {
      state = 'ok';
    } else {
      state = 'error';
    }

    let code;
    if (state === 'expired') {
      code = probeCode && probeCode !== 'ADC_OK' && probeCode !== 'ADC_UNCONFIGURED' ? probeCode : 'ADC_EXPIRED';
    } else if (state === 'ok') {
      code = 'ADC_OK';
    } else if (state === 'unconfigured') {
      code = 'ADC_UNCONFIGURED';
    } else {
      code = probeCode && probeCode !== 'ADC_OK' ? probeCode : 'ADC_ERROR';
    }

    return { state, expired: state === 'expired', code, checkedAt };
  }

  async function syncState(s) {
    const bridge = syncBridge.getSyncStatus();
    const adcStatus = await resolveAdcStatus(bridge);
    const lastError = sanitizeBridgeLastError(bridge?.lastError);
    const cloudSyncEnabled = bridge?.cloudSyncEnabled === true;
    const runtimeRegistered = bridge?.runtimeRegistered === true;
    const inFlight = bridge?.inFlight === true;
    const state = !cloudSyncEnabled ? 'disabled'
      : adcStatus.expired ? 'adc_expired'
        : inFlight ? 'syncing'
          : lastError ? 'error' : 'idle';
    return {
      ledgerRev: s.getLedgerVersion(),
      cloudSyncEnabled,
      runtimeRegistered,
      state,
      adcStatus,
      gapHolds: sanitizeGapHolds(s.listGapHolds()),
      lastSync: {
        at: safeIsoTimestamp(bridge?.lastSyncAt),
        ledgerVersion: isNonNegSafeInt(bridge?.lastSyncedLedgerVersion) ? bridge.lastSyncedLedgerVersion : 0,
        triggerReason: safeTriggerReason(bridge?.lastTriggerReason),
        error: lastError,
      },
    };
  }

  async function summary() {
    const s = hub();
    const sum = s.getSummary();
    const sync = await syncState(s);
    return { status: 200, json: {
      ok: true, ledgerRev: sum.ledgerRev, ledgerVersion: sum.ledgerVersion, totalItems: sum.totalItems,
      projects: sum.byProject, byKind: sum.byKind, byStatus: sum.byStatus,
      unclassifiedCount: sum.unclassifiedCount, gapHolds: sanitizeGapHolds(sum.gapHolds),
      syncStatus: { state: sync.state, cloudSyncEnabled: sync.cloudSyncEnabled, adcExpired: sync.adcStatus.expired },
    } };
  }

  function page(result) {
    return { status: 200, json: {
      ok: true, ledgerRev: result.ledgerRev, items: result.items, hasMore: result.hasMore, nextCursor: result.nextCursor,
    } };
  }

  function handlesGet(pathname) {
    return pathname.startsWith(PROJECT_HUB_PREFIX);
  }

  function get(pathname, query) {
    return guarded(async () => {
      if (pathname === `${PROJECT_HUB_PREFIX}summary`) {
        return query ? fail(400, 'BAD_QUERY') : summary();
      }
      if (pathname === `${PROJECT_HUB_PREFIX}sync-status`) {
        return query ? fail(400, 'BAD_QUERY') : { status: 200, json: { ok: true, ...(await syncState(hub())) } };
      }
      if (pathname === `${PROJECT_HUB_PREFIX}unclassified`) {
        const opts = pageQuery(query, ['cursor', 'limit']);
        return opts ? page(hub().listUnclassified(opts)) : fail(400, 'BAD_QUERY');
      }
      const slug = ITEMS_RE.exec(pathname)?.[1];
      if (slug !== undefined) {
        if (!getCanonicalProject(slug)) return fail(404, 'UNKNOWN_PROJECT');
        const opts = pageQuery(query, ['cursor', 'limit', 'status', 'kind']);
        return opts ? page(hub().listProjectItems(slug, opts)) : fail(400, 'BAD_QUERY');
      }
      return fail(404, 'NOT_FOUND');
    });
  }

  function action(body) {
    return guarded(async () => {
      const dto = parseActionDto(body);
      if (!dto) return fail(400, 'BAD_REQUEST');
      const s = hub();
      let result;
      if (dto.action === 'create_draft') result = s.createDraft(dto.draft);
      else if (dto.action === 'relink') result = s.relinkUnclassified(dto.id, dto.targetProjectSlug, dto.opts);
      else result = s[TRANSITION_METHOD[dto.action]](dto.id, dto.opts);
      const created = dto.action === 'create_draft' && !result.duplicate;
      return { status: created ? 201 : 200, json: {
        ok: true, item: result.item, ledgerRev: result.ledgerRev, duplicate: result.duplicate,
      } };
    });
  }

  // A manual sync never writes the ledger: the bridge only reads ledgerVersion and hands the store to its runtime.
  function sync() {
    return guarded(async () => {
      const s = hub();
      const result = await syncBridge.triggerSync('manual_api', { ledgerVersion: s.getLedgerVersion(), store: s });
      const ledgerRev = s.getLedgerVersion();
      if (result?.skipped) {
        const reason = typeof result.reason === 'string' && SKIP_REASONS.has(result.reason)
          ? result.reason : 'sync_skipped';
        return { status: 200, json: { ok: true, status: 'no-op', reason, ledgerRev } };
      }
      if (result?.ok) {
        const syncedLedgerVersion = isNonNegSafeInt(result.lastSyncedLedgerVersion)
          ? result.lastSyncedLedgerVersion : ledgerRev;
        return { status: 200, json: { ok: true, status: 'synced', ledgerRev, syncedLedgerVersion } };
      }
      if (result?.adcExpired) return fail(503, 'ADC_EXPIRED', { status: 'adc_expired', ledgerRev });
      if (typeof result?.rejected === 'string') {
        const rejectCode = result.rejected.toUpperCase();
        const safeRejectCode = REJECT_CODES.has(rejectCode) ? rejectCode : 'SYNC_REJECTED';
        return fail(409, safeRejectCode, { status: 'rejected', ledgerRev });
      }
      return fail(502, 'REMOTE_SYNC_FAILED', { status: 'error', ledgerRev });
    });
  }

  // Called once when the board server starts listening; the bridge result is visible through sync-status.
  function triggerStartupSync() {
    try {
      const s = hub();
      return Promise.resolve(
        syncBridge.triggerSync('server_startup', { ledgerVersion: s.getLedgerVersion(), store: s }),
      ).catch(err => {
        throw toSafeError(err, 'STARTUP_SYNC_FAILED');
      });
    } catch (err) {
      return Promise.reject(toSafeError(err, 'STARTUP_SYNC_FAILED'));
    }
  }

  return Object.freeze({ handlesGet, get, action, sync, triggerStartupSync });
}
