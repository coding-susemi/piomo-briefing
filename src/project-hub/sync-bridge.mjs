// Production single-flight sync bridge with Gate A safe default (cloudSyncEnabled=false),
// monotonic ledger_version anti-downgrade guard, coalescing trailing rerun, and remote error isolation.

export const VALID_SYNC_TRIGGERS = Object.freeze([
  'ledger_commit',
  'dori_turn',
  'server_startup',
  'manual_api',
]);

const TRIGGER_SET = new Set(VALID_SYNC_TRIGGERS);
const ADC_EXPIRED_RE = /adc[_ -]?expired|err_adc_expired|unauthenticated|invalid_grant|reauth|could not refresh access token/i;

export class SyncBridgeError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'SyncBridgeError';
    this.code = code;
  }
}

function isAdcExpiredError(err) {
  const code = typeof err?.code === 'string' ? err.code : '';
  const message = err instanceof Error ? err.message : String(err ?? '');
  return ADC_EXPIRED_RE.test(code) || ADC_EXPIRED_RE.test(message);
}

function extractLedgerVersion(ctx) {
  if (!ctx || typeof ctx !== 'object') return null;
  let raw;
  if (ctx.ledgerVersion !== undefined && ctx.ledgerVersion !== null) {
    raw = ctx.ledgerVersion;
  } else if (ctx.ledgerRev !== undefined && ctx.ledgerRev !== null) {
    raw = ctx.ledgerRev;
  } else if (typeof ctx.store?.getLedgerVersion === 'function') {
    try {
      raw = ctx.store.getLedgerVersion();
    } catch (err) {
      if (!(err instanceof Error)) throw err;
      return null;
    }
  } else {
    return null;
  }
  if (!Number.isSafeInteger(raw) || raw < 0) return null;
  return raw;
}

export function createSyncBridge({ now = () => new Date().toISOString() } = {}) {
  let runtimeHandler = null;
  let cloudSyncEnabled = false;
  let inFlight = false;
  let inFlightPromise = null;
  let activeFlights = 0;
  let maxObservedConcurrency = 0;
  let pending = null;
  let lastSyncedLedgerVersion = 0;
  let lastTriggerReason = null;
  let lastSyncAt = null;
  let lastError = null;
  let adcExpired = false;
  let triggerCount = 0;
  let remoteCalls = 0;
  let coalescedCount = 0;
  let blockedStaleCount = 0;

  function registerSyncRuntime(handler) {
    if (typeof handler !== 'function') {
      throw new SyncBridgeError('ERR_INVALID_RUNTIME', 'Sync runtime handler must be a function');
    }
    runtimeHandler = handler;
  }

  function clearSyncRuntime() {
    runtimeHandler = null;
  }

  function setCloudSyncEnabled(enabled) {
    if (typeof enabled !== 'boolean') {
      throw new SyncBridgeError('ERR_INVALID_FLAG', 'cloudSyncEnabled must be a boolean');
    }
    cloudSyncEnabled = enabled;
    return cloudSyncEnabled;
  }

  function isCloudSyncEnabled() {
    return cloudSyncEnabled;
  }

  function preflightGate(reason, ledgerVersion) {
    if (!cloudSyncEnabled) {
      return { ok: true, skipped: true, reason: 'cloud_sync_disabled', triggerReason: reason, ledgerVersion, remoteCalls };
    }
    if (runtimeHandler === null) {
      return { ok: true, skipped: true, reason: 'no_runtime_registered', triggerReason: reason, ledgerVersion, remoteCalls };
    }
    if (!Number.isSafeInteger(ledgerVersion) || ledgerVersion < 0) {
      return {
        ok: false,
        rejected: 'missing_ledger_version',
        triggerReason: reason,
        ledgerVersion: null,
        lastSyncedLedgerVersion,
        remoteCalls: 0,
      };
    }
    if (ledgerVersion < lastSyncedLedgerVersion) {
      blockedStaleCount++;
      return {
        ok: false,
        rejected: 'stale_ledger_version',
        triggerReason: reason,
        ledgerVersion,
        lastSyncedLedgerVersion,
        remoteCalls: 0,
      };
    }
    return null;
  }

  async function executeOne(job) {
    const blocked = preflightGate(job.reason, job.ledgerVersion);
    if (blocked) return blocked;
    const handler = runtimeHandler;
    activeFlights++;
    if (activeFlights > maxObservedConcurrency) maxObservedConcurrency = activeFlights;
    remoteCalls++;
    try {
      const response = await handler({
        reason: job.reason,
        ledgerVersion: job.ledgerVersion,
        lastSyncedLedgerVersion,
        ctx: job.ctx,
      });
      if (response && response.ok === false) {
        const errCode = typeof response.code === 'string' ? response.code : 'ERR_REMOTE_SYNC';
        const errMsg = typeof response.message === 'string' ? response.message : errCode;
        const expired = Boolean(response.adcExpired) || isAdcExpiredError({ code: errCode, message: errMsg });
        lastError = { code: errCode, message: errMsg, at: now(), triggerReason: job.reason };
        if (expired) adcExpired = true;
        return { ok: false, error: lastError, adcExpired, triggerReason: job.reason, ledgerVersion: job.ledgerVersion };
      }
      const reportedRev = Number.isSafeInteger(response?.syncedLedgerVersion) && response.syncedLedgerVersion >= 0
        ? response.syncedLedgerVersion
        : job.ledgerVersion;
      if (reportedRev > lastSyncedLedgerVersion) {
        lastSyncedLedgerVersion = reportedRev;
      }
      lastError = null;
      adcExpired = false;
      lastSyncAt = now();
      return {
        ok: true,
        synced: true,
        triggerReason: job.reason,
        ledgerVersion: reportedRev,
        lastSyncedLedgerVersion,
        result: response ?? null,
      };
    } catch (err) {
      const code = err instanceof Error && typeof err.code === 'string' ? err.code : 'ERR_REMOTE_SYNC';
      const message = err instanceof Error ? err.message : String(err);
      const expired = isAdcExpiredError(err);
      lastError = { code, message, at: now(), triggerReason: job.reason };
      if (expired) adcExpired = true;
      return { ok: false, error: lastError, adcExpired, triggerReason: job.reason, ledgerVersion: job.ledgerVersion };
    } finally {
      activeFlights--;
    }
  }

  function triggerSync(reason, ctx = {}) {
    if (typeof reason !== 'string' || !TRIGGER_SET.has(reason)) {
      throw new SyncBridgeError('ERR_INVALID_TRIGGER_REASON', `Unsupported sync trigger: ${String(reason)}`);
    }
    const ledgerVersion = extractLedgerVersion(ctx);
    triggerCount++;
    lastTriggerReason = reason;

    const immediate = preflightGate(reason, ledgerVersion);
    if (immediate) return Promise.resolve(immediate);

    if (inFlight || inFlightPromise !== null) {
      coalescedCount++;
      return new Promise((resolve) => {
        if (pending === null) {
          pending = { reason, ledgerVersion, ctx, waiters: [resolve] };
          return;
        }
        if (ledgerVersion >= pending.ledgerVersion) {
          pending.ledgerVersion = ledgerVersion;
          pending.reason = reason;
          pending.ctx = ctx;
        }
        pending.waiters.push(resolve);
      });
    }

    inFlight = true;
    let firstResolve;
    const firstResultPromise = new Promise((resolve) => { firstResolve = resolve; });
    let finishFlight;
    const flightDonePromise = new Promise((resolve) => { finishFlight = resolve; });
    inFlightPromise = flightDonePromise;

    const runLoop = async () => {
      try {
        const firstResult = await executeOne({ reason, ledgerVersion, ctx });
        firstResolve(firstResult);
        while (pending !== null) {
          const next = pending;
          pending = null;
          const nextResult = await executeOne(next);
          for (const resolveWaiter of next.waiters) resolveWaiter(nextResult);
        }
      } finally {
        inFlight = false;
        inFlightPromise = null;
        finishFlight();
      }
    };

    void runLoop();
    return firstResultPromise;
  }

  async function whenSyncIdle() {
    while (inFlightPromise !== null) await inFlightPromise;
  }

  function getSyncStatus() {
    return Object.freeze({
      cloudSyncEnabled,
      runtimeRegistered: runtimeHandler !== null,
      inFlight: inFlight || activeFlights > 0,
      activeFlights,
      maxObservedConcurrency,
      hasPendingRerun: pending !== null,
      lastSyncedLedgerVersion,
      lastTriggerReason,
      lastSyncAt,
      lastError: lastError ? Object.freeze({ ...lastError }) : null,
      adcExpired,
      triggerCount,
      remoteCalls,
      coalescedCount,
      blockedStaleCount,
    });
  }

  return Object.freeze({
    registerSyncRuntime,
    clearSyncRuntime,
    setCloudSyncEnabled,
    isCloudSyncEnabled,
    triggerSync,
    getSyncStatus,
    whenSyncIdle,
  });
}

const defaultBridge = createSyncBridge();

export const registerSyncRuntime = defaultBridge.registerSyncRuntime;
export const clearSyncRuntime = defaultBridge.clearSyncRuntime;
export const setCloudSyncEnabled = defaultBridge.setCloudSyncEnabled;
export const isCloudSyncEnabled = defaultBridge.isCloudSyncEnabled;
export const triggerSync = defaultBridge.triggerSync;
export const getSyncStatus = defaultBridge.getSyncStatus;
export const whenSyncIdle = defaultBridge.whenSyncIdle;
