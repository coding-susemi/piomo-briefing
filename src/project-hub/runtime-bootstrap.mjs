// Production composition bootstrapper for Project Hub sync runtime.
// Gate A default: cloudSyncEnabled=false => 0 remote calls, no Firestore/composition import.
import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import * as defaultSyncBridge from './sync-bridge.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const COMPOSITION_CANDIDATES = Object.freeze([
  resolve(HERE, '../../../memento-atlas/portal/private-hub/composition.mjs'),
  resolve(HERE, '../../../../memento-atlas/portal/private-hub/composition.mjs'),
]);
const SAFE_CODE_RE = /^[A-Z][A-Z0-9_]{1,63}$/;
const ADC_EXPIRED_RE = /adc[_ -]?expired|err_adc_expired|unauthenticated|invalid_grant|reauth|could not load the default credentials|could not refresh access token/i;

export const DEFAULT_COMPOSITION_MODULE_PATH = COMPOSITION_CANDIDATES.find((p) => existsSync(p))
  ?? COMPOSITION_CANDIDATES[0];

export class RuntimeBootstrapError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'RuntimeBootstrapError';
    this.code = code;
  }
}

function sanitizeBootstrapError(err, at) {
  const rawCode = typeof err?.code === 'string' ? err.code : '';
  const msg = err instanceof Error ? err.message : '';
  const adcExpired = err?.code === 16 || ADC_EXPIRED_RE.test(rawCode) || ADC_EXPIRED_RE.test(msg);
  const code = adcExpired ? 'ERR_ADC_EXPIRED' : (SAFE_CODE_RE.test(rawCode) ? rawCode : 'ERR_RUNTIME_BOOTSTRAP');
  const message = adcExpired
    ? 'Google ADC credentials expired or unavailable; local SQLite remains active.'
    : 'Project hub cloud sync bootstrap failed; local SQLite remains active.';
  return Object.freeze({ code, message, adcExpired, at });
}

function parseCloudSyncEnabled(explicit, env) {
  if (explicit !== undefined) {
    if (typeof explicit !== 'boolean') {
      throw new RuntimeBootstrapError('ERR_INVALID_FLAG', 'cloudSyncEnabled must be a boolean.');
    }
    return explicit;
  }
  return env?.PROJECT_HUB_CLOUD_SYNC_ENABLED === 'true';
}

function resolveCompositionPath(explicitPath, env) {
  const configured = typeof explicitPath === 'string' && explicitPath.trim()
    ? explicitPath.trim()
    : (typeof env?.PROJECT_HUB_COMPOSITION_MODULE === 'string' && env.PROJECT_HUB_COMPOSITION_MODULE.trim()
      ? env.PROJECT_HUB_COMPOSITION_MODULE.trim() : null);
  return configured ? resolve(configured) : (COMPOSITION_CANDIDATES.find((p) => existsSync(p)) ?? COMPOSITION_CANDIDATES[0]);
}

function resolveTargetMode(options, env) {
  if (options.mode !== undefined) return options.mode;
  return (options.production === true || env?.PROJECT_HUB_SYNC_MODE === 'production') ? 'production' : 'emulator';
}

async function loadCompositionAndTarget(options, env, mode) {
  const compPath = resolveCompositionPath(options.compositionModulePath, env);
  if (!existsSync(compPath)) {
    throw new RuntimeBootstrapError('ERR_COMPOSITION_MISSING', 'Private hub composition module not found.');
  }
  const compMod = await import(pathToFileURL(compPath).href);
  if (typeof compMod.bindPrivateHubSyncRuntime !== 'function') {
    throw new RuntimeBootstrapError('ERR_INVALID_COMPOSITION', 'Composition module missing bindPrivateHubSyncRuntime.');
  }
  let target = options.target ?? null;
  if (!target) {
    const guardMod = await import(pathToFileURL(resolve(dirname(compPath), 'guard.mjs')).href);
    target = guardMod.resolveConnectionTarget({ mode, production: options.production, projectId: options.projectId, env });
  }
  return { bindRuntime: compMod.bindPrivateHubSyncRuntime, target };
}

export function createRuntimeBootstrapper({
  syncBridge: baseSyncBridge = defaultSyncBridge,
  now = () => new Date().toISOString(),
} = {}) {
  let state = 'disabled';
  let generation = 0;
  let lifecycleChain = Promise.resolve();
  let activeBinding = null;
  let activeKey = null;
  let activeBridge = baseSyncBridge;
  let compositionLoaded = false;
  let remoteClientOpened = false;
  let lastError = null;
  let lastBootstrappedAt = null;
  let bootstrapAttempts = 0;

  const enqueue = (work) => {
    const run = lifecycleChain.then(work, work);
    lifecycleChain = run.then(() => undefined, () => undefined);
    return run;
  };

  const makeStatus = () => Object.freeze({
    state,
    cloudSyncEnabled: state === 'bound' || state === 'armed',
    bound: activeBinding !== null,
    compositionLoaded,
    remoteClientOpened,
    bootstrapAttempts,
    lastBootstrappedAt,
    lastError: lastError ? Object.freeze({ ...lastError }) : null,
  });

  async function releaseActiveBinding(clearBridgeWhenUnbound) {
    const binding = activeBinding;
    const bridge = activeBridge;
    activeBinding = null;
    activeKey = null;
    remoteClientOpened = false;
    if (binding && typeof binding.unbind === 'function') {
      try { await binding.unbind(); } catch (err) { lastError = sanitizeBootstrapError(err, now()); } // no-excuse-ok: catch
    } else if (clearBridgeWhenUnbound && bridge) {
      try {
        bridge.setCloudSyncEnabled(false);
        bridge.clearSyncRuntime();
      } catch (err) { lastError = sanitizeBootstrapError(err, now()); } // no-excuse-ok: catch
    }
  }

  function bootstrapProjectHubRuntime(options = {}) {
    const env = options.env ?? process.env;
    const enabled = parseCloudSyncEnabled(options.cloudSyncEnabled, env);
    const bridge = options.syncBridge ?? baseSyncBridge;
    const myGen = ++generation;

    return enqueue(async () => {
      bootstrapAttempts++;
      if (myGen !== generation) return Object.freeze({ ok: false, skipped: true, reason: 'superseded', status: makeStatus() });

      if (enabled !== true) {
        await releaseActiveBinding(true);
        activeBridge = bridge;
        bridge.setCloudSyncEnabled(false);
        state = 'disabled';
        lastError = null;
        return Object.freeze({ ok: true, enabled: false, bound: false, cloudSyncEnabled: false, reused: false, status: makeStatus() });
      }

      const ownerUid = options.ownerUid ?? env?.PROJECT_HUB_OWNER_UID ?? null;
      const mode = options.target?.mode ?? resolveTargetMode(options, env);
      const nextKey = Object.freeze({ bridge, store: options.store ?? null, ownerUid, mode });
      if (
        activeBinding !== null && activeKey !== null
        && activeKey.bridge === nextKey.bridge && activeKey.store === nextKey.store
        && activeKey.ownerUid === nextKey.ownerUid && activeKey.mode === nextKey.mode
        && bridge.isCloudSyncEnabled()
      ) {
        return Object.freeze({ ok: true, enabled: true, bound: true, cloudSyncEnabled: true, reused: true, binding: activeBinding, status: makeStatus() });
      }

      await releaseActiveBinding(false);
      activeBridge = bridge;

      try {
        if (!options.store || typeof options.store.exportExternalSnapshot !== 'function') {
          throw new RuntimeBootstrapError('ERR_INVALID_STORE', 'Project hub store is required when cloudSyncEnabled is true.');
        }
        let bindRuntime = options.bindRuntime ?? null;
        let resolvedTarget = options.target ?? null;
        if (typeof bindRuntime !== 'function') {
          const loaded = await loadCompositionAndTarget(options, env, mode);
          if (myGen !== generation) return Object.freeze({ ok: false, skipped: true, reason: 'superseded', status: makeStatus() });
          bindRuntime = loaded.bindRuntime;
          resolvedTarget = loaded.target;
          compositionLoaded = true;
        }
        const binding = bindRuntime({
          store: options.store,
          syncBridge: bridge,
          firestore: options.firestore ?? null,
          ownerUid,
          target: resolvedTarget,
          cloudSyncEnabled: true,
          now: options.now ?? now,
          writePerProjectDocs: options.writePerProjectDocs ?? true,
        });
        if (myGen !== generation) {
          if (binding && typeof binding.unbind === 'function') await binding.unbind();
          return Object.freeze({ ok: false, skipped: true, reason: 'superseded', status: makeStatus() });
        }
        activeBinding = binding;
        activeKey = nextKey;
        remoteClientOpened = true;
        state = 'bound';
        lastError = null;
        lastBootstrappedAt = now();
        return Object.freeze({ ok: true, enabled: true, bound: true, cloudSyncEnabled: true, reused: false, binding, status: makeStatus() });
      } catch (err) { // no-excuse-ok: catch
        const safeErr = sanitizeBootstrapError(err, now());
        lastError = safeErr;
        state = 'error';
        try {
          bridge.setCloudSyncEnabled(false);
          bridge.clearSyncRuntime();
        } catch (cleanupErr) { lastError = sanitizeBootstrapError(cleanupErr, now()); } // no-excuse-ok: catch
        return Object.freeze({ ok: false, enabled: false, bound: false, cloudSyncEnabled: false, error: safeErr, status: makeStatus() });
      }
    });
  }

  function teardownProjectHubRuntime() {
    generation++;
    return enqueue(async () => {
      await releaseActiveBinding(true);
      state = 'disabled';
      return Object.freeze({ ok: true, status: makeStatus() });
    });
  }

  function armLazyEnvBootstrap(env = process.env) {
    if (env?.PROJECT_HUB_CLOUD_SYNC_ENABLED !== 'true') return false;
    if (state === 'bound' || state === 'armed') return true;
    state = 'armed';
    activeBridge = baseSyncBridge;
    baseSyncBridge.registerSyncRuntime(async (meta) => {
      const res = await bootstrapProjectHubRuntime({ store: meta?.ctx?.store ?? null, syncBridge: baseSyncBridge, cloudSyncEnabled: true, env });
      if (!res.ok || !res.binding) {
        return Object.freeze({
          ok: false,
          code: res.error?.code ?? 'ERR_RUNTIME_BOOTSTRAP',
          message: res.error?.message ?? 'Runtime bootstrap unavailable.',
          adcExpired: Boolean(res.error?.adcExpired),
        });
      }
      return res.binding.runSyncCycle({ reason: meta?.reason ?? 'manual_api', ledgerVersion: meta?.ledgerVersion ?? null });
    });
    baseSyncBridge.setCloudSyncEnabled(true);
    return true;
  }

  return Object.freeze({ bootstrapProjectHubRuntime, getBootstrapStatus: makeStatus, teardownProjectHubRuntime, armLazyEnvBootstrap });
}

const processBootstrapper = createRuntimeBootstrapper({ syncBridge: defaultSyncBridge });
if (process.env.PROJECT_HUB_CLOUD_SYNC_ENABLED === 'true') {
  processBootstrapper.armLazyEnvBootstrap(process.env);
}

export const bootstrapProjectHubRuntime = processBootstrapper.bootstrapProjectHubRuntime;
export const getBootstrapStatus = processBootstrapper.getBootstrapStatus;
export const teardownProjectHubRuntime = processBootstrapper.teardownProjectHubRuntime;
