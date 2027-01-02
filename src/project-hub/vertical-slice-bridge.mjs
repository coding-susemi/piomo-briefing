// Wave 1B vertical-slice bridge connecting chat turn intake, canonical SQLite WAL store,
// PC promote/relink actions, exact-scope reuse bindings, and the Gate-A-guarded sync bridge.
import { isNamedCanonicalSlug } from './identity.mjs';
import { validateLocalPayload } from './redaction.mjs';

const CONTROL_CHAR_RE = /[\u0000-\u001F\u007F]/;

const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v)
  && (Object.getPrototypeOf(v) === Object.prototype || Object.getPrototypeOf(v) === null);

export class VerticalSliceBridgeError extends Error {
  constructor(code, message, details = null) {
    super(message);
    this.name = 'VerticalSliceBridgeError';
    this.code = code;
    this.details = details;
  }
}

export class TransportDropError extends VerticalSliceBridgeError {
  constructor(message = 'Simulated transport drop after durable commit', details = null) {
    super('ERR_TRANSPORT_DROP', message, details);
    this.name = 'TransportDropError';
  }
}

function requirePlainObject(value, name) {
  if (!isPlainObject(value)) {
    throw new VerticalSliceBridgeError('ERR_INVALID_INPUT', `${name} must be a plain object`);
  }
  return value;
}

function requireNonEmptyString(value, name) {
  if (typeof value !== 'string' || !value.trim()) {
    throw new VerticalSliceBridgeError('ERR_INVALID_INPUT', `${name} must be a non-empty string`);
  }
  return value.trim();
}

function optionalNonEmptyString(value, name) {
  if (value === undefined || value === null) return null;
  return requireNonEmptyString(value, name);
}

function validateScopeKey(value, name = 'scopeKey') {
  const clean = requireNonEmptyString(value, name);
  if (CONTROL_CHAR_RE.test(clean) || clean.includes('[') || clean.includes(']')) {
    throw new VerticalSliceBridgeError(
      'ERR_INVALID_INPUT',
      `${name} must not contain control characters or bracket delimiters`,
    );
  }
  validateLocalPayload({ [name]: clean });
  return clean;
}

function optionalScopeKey(value, name = 'scopeKey') {
  if (value === undefined || value === null) return null;
  return validateScopeKey(value, name);
}

function normalizeCallerMetadata(rawMetadata, receiptIdentity) {
  const rawMeta = rawMetadata === undefined || rawMetadata === null
    ? {}
    : requirePlainObject(rawMetadata, 'metadata');
  if (Object.hasOwn(rawMeta, '_turnReceipt')) {
    throw new VerticalSliceBridgeError('ERR_INVALID_INPUT', 'metadata must not own reserved key _turnReceipt');
  }
  let serializedRawMeta;
  try {
    serializedRawMeta = JSON.stringify(rawMeta);
  } catch {
    throw new VerticalSliceBridgeError('ERR_INVALID_INPUT', 'metadata must be JSON-serializable');
  }
  if (typeof serializedRawMeta !== 'string') {
    throw new VerticalSliceBridgeError('ERR_INVALID_INPUT', 'metadata must be JSON-serializable');
  }
  let inertMeta;
  try {
    inertMeta = JSON.parse(serializedRawMeta);
  } catch {
    throw new VerticalSliceBridgeError('ERR_INVALID_INPUT', 'metadata must serialize to valid JSON');
  }
  if (!isPlainObject(inertMeta)) {
    throw new VerticalSliceBridgeError('ERR_INVALID_INPUT', 'metadata must serialize to a plain JSON object');
  }
  if (Object.hasOwn(inertMeta, '_turnReceipt')) {
    throw new VerticalSliceBridgeError('ERR_INVALID_INPUT', 'metadata must not serialize reserved key _turnReceipt');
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
    throw new VerticalSliceBridgeError('ERR_INVALID_INPUT', 'bound metadata must be JSON-serializable');
  }
  if (typeof metadataJson !== 'string') {
    throw new VerticalSliceBridgeError('ERR_INVALID_INPUT', 'bound metadata must be JSON-serializable');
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
    throw new VerticalSliceBridgeError('ERR_INVALID_INPUT', 'Serialized metadata failed _turnReceipt binding verification');
  }
  return { rawMeta, inertMeta, boundMeta, parsedMetadata };
}

/** Binds an exact `scopeKey` to a named canonical project slug (never `unclassified`). */
export function bindScopeMapping(scopeMap, scopeKey, projectSlug) {
  if (!(scopeMap instanceof Map)) {
    throw new VerticalSliceBridgeError('ERR_INVALID_INPUT', 'scopeMap must be a Map');
  }
  const cleanScopeKey = validateScopeKey(scopeKey, 'scopeKey');
  const cleanSlug = requireNonEmptyString(projectSlug, 'projectSlug');
  if (!isNamedCanonicalSlug(cleanSlug)) {
    throw new VerticalSliceBridgeError(
      'ERR_INVALID_SCOPE_TARGET',
      `Scope binding requires a named canonical projectSlug: ${cleanSlug}`,
      { scopeKey: cleanScopeKey, projectSlug: cleanSlug },
    );
  }
  scopeMap.set(cleanScopeKey, cleanSlug);
  return Object.freeze({ scopeKey: cleanScopeKey, projectSlug: cleanSlug });
}

/** Resolves an exact previously bound `scopeKey` to its canonical projectSlug, or `null` if unbound. */
export function resolveScopeSlug(scopeMap, scopeKey) {
  if (!(scopeMap instanceof Map)) {
    throw new VerticalSliceBridgeError('ERR_INVALID_INPUT', 'scopeMap must be a Map');
  }
  if (typeof scopeKey !== 'string' || !scopeKey.trim()) return null;
  return scopeMap.get(scopeKey.trim()) ?? null;
}

function assertBridgeDeps(store, syncBridge, projection) {
  const requiredStoreFns = [
    'commitTurnDraftAtomic', 'promoteItem', 'relinkUnclassified', 'exportExternalSnapshot',
    'getLedgerVersion', 'getLastSyncPromise', 'getItemHistory', 'getTurnReceipt',
  ];
  for (const fn of requiredStoreFns) {
    if (typeof store?.[fn] !== 'function') {
      throw new VerticalSliceBridgeError('ERR_INVALID_DEPENDENCY', `store.${fn} must be a function`);
    }
  }
  const requiredSyncFns = [
    'registerSyncRuntime', 'clearSyncRuntime', 'setCloudSyncEnabled',
    'isCloudSyncEnabled', 'triggerSync', 'getSyncStatus', 'whenSyncIdle',
  ];
  for (const fn of requiredSyncFns) {
    if (typeof syncBridge?.[fn] !== 'function') {
      throw new VerticalSliceBridgeError('ERR_INVALID_DEPENDENCY', `syncBridge.${fn} must be a function`);
    }
  }
  if (typeof projection?.applySnapshot !== 'function') {
    throw new VerticalSliceBridgeError('ERR_INVALID_DEPENDENCY', 'projection.applySnapshot must be a function');
  }
}

export function createVerticalSliceBridge({
  store,
  syncBridge,
  projection,
  cloudSyncEnabled = false,
  scopeBindings = new Map(),
} = {}) {
  assertBridgeDeps(store, syncBridge, projection);
  if (typeof cloudSyncEnabled !== 'boolean') {
    throw new VerticalSliceBridgeError('ERR_INVALID_INPUT', 'cloudSyncEnabled must be a boolean');
  }
  if (!(scopeBindings instanceof Map)) {
    throw new VerticalSliceBridgeError('ERR_INVALID_INPUT', 'scopeBindings must be a Map');
  }

  // Preserve Gate A safe default (cloudSyncEnabled=false -> 0 remote projection calls).
  syncBridge.setCloudSyncEnabled(cloudSyncEnabled);
  syncBridge.registerSyncRuntime(async ({ reason, ctx }) => {
    const activeStore = ctx?.store ?? store;
    const snapshot = activeStore.exportExternalSnapshot();
    const applied = await projection.applySnapshot(snapshot);
    return {
      ok: true,
      reason,
      syncedLedgerVersion: snapshot.ledgerRev,
      ledgerRev: snapshot.ledgerRev,
      applied: Boolean(applied?.applied),
      idempotent: Boolean(applied?.idempotent),
    };
  });

  function resolveEffectiveProjectSlug({ explicitProjectSlug, scopeKey }) {
    if (explicitProjectSlug !== null) return explicitProjectSlug;
    return resolveScopeSlug(scopeBindings, scopeKey);
  }

  async function ingestChatTurn(input) {
    const turn = requirePlainObject(input, 'turn');
    const source = requireNonEmptyString(turn.source, 'source');
    const msgId = requireNonEmptyString(turn.msgId, 'msgId');
    const rawRevision = requireNonEmptyString(turn.rawRevision, 'rawRevision');
    const requestId = requireNonEmptyString(turn.requestId, 'requestId');
    const scopeKey = optionalScopeKey(turn.scopeKey, 'scopeKey');
    const explicitProjectSlug = optionalNonEmptyString(turn.projectSlug, 'projectSlug');
    const simulateDropAfterCommit = turn.simulateDropAfterCommit === undefined ? false : turn.simulateDropAfterCommit;
    if (typeof simulateDropAfterCommit !== 'boolean') {
      throw new VerticalSliceBridgeError('ERR_INVALID_INPUT', 'simulateDropAfterCommit must be a boolean');
    }
    if (turn.receiptLabel !== undefined && turn.receiptLabel !== null && typeof turn.receiptLabel !== 'string') {
      throw new VerticalSliceBridgeError('ERR_INVALID_INPUT', 'receiptLabel must be a string');
    }
    const receiptLabel = typeof turn.receiptLabel === 'string' && turn.receiptLabel.trim()
      ? turn.receiptLabel.trim()
      : 'committed';

    const { rawMeta, inertMeta, boundMeta, parsedMetadata } = normalizeCallerMetadata(
      turn.metadata,
      { source, msgId, rawRevision },
    );

    // Validate all untrusted inputs (including raw, bound, and parsed metadata) before any SQLite transaction.
    validateLocalPayload({
      source, msgId, rawRevision, receiptLabel, requestId,
      title: turn.title, body: turn.body, actor: turn.actor,
      sourceRef: turn.sourceRef, supersedes: turn.supersedes, possibleDuplicateOf: turn.possibleDuplicateOf,
      rawMetadata: rawMeta, boundMetadata: boundMeta, parsedMetadata,
    });

    const effectiveProjectSlug = resolveEffectiveProjectSlug({ explicitProjectSlug, scopeKey });
    const atomicPayload = {
      source,
      msgId,
      rawRevision,
      receiptLabel,
      requestId,
      kind: turn.kind,
      title: turn.title,
      body: turn.body,
      actor: turn.actor,
      metadata: inertMeta,
      sourceRef: turn.sourceRef,
      supersedes: turn.supersedes,
      possibleDuplicateOf: turn.possibleDuplicateOf,
    };
    if (effectiveProjectSlug !== null) {
      atomicPayload.projectSlug = effectiveProjectSlug;
    } else {
      atomicPayload.projectHint = turn.projectHint;
      atomicPayload.projectName = turn.projectName;
      atomicPayload.cwd = turn.cwd;
    }

    const commitResult = store.commitTurnDraftAtomic(atomicPayload);
    const syncResult = await store.getLastSyncPromise();
    await syncBridge.whenSyncIdle();

    if (simulateDropAfterCommit) {
      throw new TransportDropError('Simulated response drop after durable SQLite commit', {
        source,
        msgId,
        rawRevision,
        requestId,
      });
    }

    return {
      item: commitResult.item,
      receipt: commitResult.receipt,
      ledgerRev: commitResult.ledgerRev,
      storeLedgerRev: store.getLedgerVersion(),
      duplicate: commitResult.duplicate,
      resolvedProjectSlug: commitResult.item.projectSlug,
      syncResult,
    };
  }

  async function promoteOnPc(input) {
    const req = requirePlainObject(input, 'promote');
    const itemId = requireNonEmptyString(req.itemId, 'itemId');
    const actor = req.actor === undefined ? 'owner' : req.actor;
    const reason = req.reason === undefined ? '' : req.reason;
    const result = store.promoteItem(itemId, {
      expectedVersion: req.expectedVersion,
      actor,
      reason,
      requestId: req.requestId,
    });
    const syncResult = await store.getLastSyncPromise();
    await syncBridge.whenSyncIdle();
    return {
      item: result.item,
      ledgerRev: result.ledgerRev,
      duplicate: result.duplicate,
      syncResult,
    };
  }

  async function relinkUnclassifiedItem(input) {
    const req = requirePlainObject(input, 'relink');
    const itemId = requireNonEmptyString(req.itemId, 'itemId');
    const targetProjectSlug = requireNonEmptyString(req.targetProjectSlug, 'targetProjectSlug');
    const cleanScopeKey = optionalScopeKey(req.scopeKey, 'scopeKey');
    const cleanRequestId = optionalNonEmptyString(req.requestId, 'requestId');
    const actor = req.actor === undefined ? 'owner' : req.actor;
    if (req.reason !== undefined && req.reason !== null && typeof req.reason !== 'string') {
      throw new VerticalSliceBridgeError('ERR_INVALID_INPUT', 'reason must be a string');
    }
    const cleanReason = typeof req.reason === 'string' ? req.reason.trim() : '';
    if (cleanReason.includes('[scope:')) {
      throw new VerticalSliceBridgeError('ERR_INVALID_INPUT', 'reason must not contain reserved [scope: tag');
    }

    const scopeTag = cleanScopeKey ? `[scope:${cleanScopeKey}]` : '';
    const durableReason = cleanScopeKey
      ? (cleanReason ? `${cleanReason} ${scopeTag}` : scopeTag)
      : cleanReason;

    const result = store.relinkUnclassified(itemId, targetProjectSlug, {
      expectedVersion: req.expectedVersion,
      actor,
      reason: durableReason,
      requestId: cleanRequestId,
    });

    let boundScope = null;
    if (cleanScopeKey) {
      if (!result.duplicate) {
        boundScope = bindScopeMapping(scopeBindings, cleanScopeKey, targetProjectSlug);
      } else {
        const history = store.getItemHistory(itemId);
        const authorizedRow = cleanRequestId
          ? history.find(
            (row) => row.action === 'relink'
              && row.request_id === cleanRequestId
              && row.to_project_slug === targetProjectSlug
              && row.reason === durableReason,
          )
          : null;
        if (!authorizedRow) {
          throw new VerticalSliceBridgeError(
            'ERR_SCOPE_CONFLICT',
            `Replayed relink requestId does not authorize scope binding for ${cleanScopeKey}`,
            { itemId, scopeKey: cleanScopeKey, targetProjectSlug },
          );
        }
        const existingBound = resolveScopeSlug(scopeBindings, cleanScopeKey);
        if (existingBound !== null) {
          if (existingBound !== targetProjectSlug) {
            throw new VerticalSliceBridgeError(
              'ERR_SCOPE_CONFLICT',
              `Scope ${cleanScopeKey} is already bound to ${existingBound}, cannot rebind to ${targetProjectSlug}`,
              { itemId, scopeKey: cleanScopeKey, existingBound, targetProjectSlug },
            );
          }
          boundScope = Object.freeze({ scopeKey: cleanScopeKey, projectSlug: existingBound });
        } else {
          boundScope = bindScopeMapping(scopeBindings, cleanScopeKey, targetProjectSlug);
        }
      }
    }

    const syncResult = await store.getLastSyncPromise();
    await syncBridge.whenSyncIdle();
    return {
      item: result.item,
      ledgerRev: result.ledgerRev,
      duplicate: result.duplicate,
      boundScope,
      syncResult,
    };
  }

  return Object.freeze({
    ingestChatTurn,
    promoteOnPc,
    relinkUnclassifiedItem,
    bindScopeMapping: (scopeKey, projectSlug) => bindScopeMapping(scopeBindings, scopeKey, projectSlug),
    resolveScopeSlug: (scopeKey) => resolveScopeSlug(scopeBindings, scopeKey),
    setCloudSyncEnabled: (enabled) => syncBridge.setCloudSyncEnabled(enabled),
    getSyncStatus: () => syncBridge.getSyncStatus(),
    syncNow: async (reason = 'manual_api') => {
      const res = await syncBridge.triggerSync(reason, { ledgerVersion: store.getLedgerVersion(), store });
      await syncBridge.whenSyncIdle();
      return res;
    },
    detach: () => syncBridge.clearSyncRuntime(),
  });
}
