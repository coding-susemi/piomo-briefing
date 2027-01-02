import './helpers/refuse-live-writes.mjs';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { NAMED_CANONICAL_PROJECTS, UNCLASSIFIED_SLUG } from '../src/project-hub/identity.mjs';
import { ProjectHubError, STABLE_PRIVATE_HUB_ROOT } from '../src/project-hub/schema.mjs';
import { openProjectHubStore } from '../src/project-hub/store.mjs';
import { createSyncBridge } from '../src/project-hub/sync-bridge.mjs';
import {
  bindScopeMapping,
  createVerticalSliceBridge,
  resolveScopeSlug,
  TransportDropError,
} from '../src/project-hub/vertical-slice-bridge.mjs';
import { scanString } from '../../memento-atlas/portal/guard/leak-scanner.mjs';
import {
  createMockMobileProjection,
  ProjectionError,
  ProjectionLeakError,
} from '../../memento-atlas/test/helpers/project-hub-mock-projection.mjs';

const ROADMAP_SCHEMA_PATH = fileURLToPath(new URL('../src/roadmap-schema.mjs', import.meta.url));
const EXPECTED_ROADMAP_SCHEMA_SHA256 = 'df4b4d71b0e7a0a434bbb757faeeb55ed63f256992a448924634072bd9a4e375';
const LIVE_AGENT_PROJECT_HUB = resolve('C:/Users/USER/.omo-stable-500/home/.omo/agent/project-hub');
const LIVE_REGISTRY_PATH = resolve('C:/Users/USER/.omo-stable-500/home/.omo/agent/briefing/state/board-v1/registry.json');
const STORE_MODULE_URL = new URL('../src/project-hub/store.mjs', import.meta.url).href;
const SYNC_BRIDGE_MODULE_URL = new URL('../src/project-hub/sync-bridge.mjs', import.meta.url).href;
const BRIDGE_MODULE_URL = new URL('../src/project-hub/vertical-slice-bridge.mjs', import.meta.url).href;
const PROJECTION_MODULE_URL = new URL('../../memento-atlas/test/helpers/project-hub-mock-projection.mjs', import.meta.url).href;
const REFUSE_LIVE_WRITES_URL = new URL('./helpers/refuse-live-writes.mjs', import.meta.url).href;

const sha256File = (filePath) => createHash('sha256').update(readFileSync(filePath)).digest('hex');
const initialRegistryHash = existsSync(LIVE_REGISTRY_PATH) ? sha256File(LIVE_REGISTRY_PATH) : null;
const initialAgentHubExists = existsSync(LIVE_AGENT_PROJECT_HUB);
const initialStableHubExists = existsSync(STABLE_PRIVATE_HUB_ROOT);
const STABLE_HUB_DB_PATH = join(STABLE_PRIVATE_HUB_ROOT, 'ledger.sqlite');
const initialStableHubDbHash = existsSync(STABLE_HUB_DB_PATH) ? sha256File(STABLE_HUB_DB_PATH) : null;

const createdTempDirs = [];
const spawnedChildren = new Set();

function makeIsolatedRoot(prefix = 'project-hub-vs-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  createdTempDirs.push(dir);
  return dir;
}

function snapshotAllTables(dbPath) {
  const ro = new DatabaseSync(dbPath, { readOnly: true });
  const plainRows = (sql) => ro.prepare(sql).all().map((row) => ({ ...row }));
  try {
    return {
      meta: plainRows('SELECT * FROM meta ORDER BY key ASC'),
      projects: plainRows('SELECT * FROM projects ORDER BY project_slug ASC'),
      items: plainRows('SELECT * FROM items ORDER BY id ASC'),
      item_history: plainRows('SELECT * FROM item_history ORDER BY seq ASC'),
      tombstones: plainRows('SELECT * FROM tombstones ORDER BY id ASC'),
      turn_receipts: plainRows('SELECT * FROM turn_receipts ORDER BY id ASC'),
      source_watermarks: plainRows('SELECT * FROM source_watermarks ORDER BY source ASC'),
    };
  } finally {
    ro.close();
  }
}

function getLedgerRevFromSnapshot(snap) {
  const row = snap.meta.find((entry) => entry.key === 'ledger_rev');
  return row ? Number(row.value) : 0;
}

function isPidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    if (err && typeof err === 'object' && err.code === 'ESRCH') return false;
    throw err;
  }
}

function withTimeout(promise, ms, label) {
  let timer = null;
  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`Timed out after ${ms}ms waiting for ${label}`)), ms);
  });
  return Promise.race([promise, timeoutPromise]).finally(() => {
    if (timer !== null) clearTimeout(timer);
  });
}

after(() => {
  for (const child of spawnedChildren) {
    if (child.exitCode === null && child.signalCode === null) {
      try { child.kill('SIGKILL'); } catch { /* already gone */ }
    }
  }
  spawnedChildren.clear();
  for (const dir of createdTempDirs) {
    rmSync(dir, { recursive: true, force: true });
  }
  for (const dir of createdTempDirs) {
    assert.equal(existsSync(dir), false, `Leftover temp dir not cleaned: ${dir}`);
  }
});

describe('Scenario A: Real project vertical slice (memento-atlas) & Gate A cloudSyncEnabled default', () => {
  test('A1: default cloudSyncEnabled=false commits locally with 0 remote projection calls', async () => {
    const rootDir = makeIsolatedRoot('project-hub-vs-a1-');
    const persistPath = join(rootDir, 'mobile-projection.json');
    const syncBridge = createSyncBridge();
    const store = openProjectHubStore({ rootDir, skipPreflight: true, syncBridge });
    const projection = createMockMobileProjection({ persistPath });
    const bridge = createVerticalSliceBridge({ store, syncBridge, projection });

    try {
      assert.equal(syncBridge.isCloudSyncEnabled(), false);

      const draft = await bridge.ingestChatTurn({
        source: 'dori',
        msgId: 'msg-a1-1',
        rawRevision: 'v1',
        requestId: 'req-a1-draft',
        scopeKey: 'session:memento-local-only',
        kind: 'decision',
        title: 'Keep cloud sync disabled by default until Gate A opens',
        body: 'Local SQLite WAL commits remain fully durable offline.',
        projectHint: 'memento-atlas',
        cwd: 'C:/Users/USER/orca/projects/memento-atlas',
        actor: 'dori',
      });
      assert.equal(draft.item.projectSlug, 'memento-atlas');
      assert.equal(draft.item.status, 'draft');
      assert.equal(draft.receipt.status, 'ok');
      assert.deepEqual(draft.receipt.itemIds, [draft.item.id]);

      const promoted = await bridge.promoteOnPc({
        itemId: draft.item.id,
        expectedVersion: 1,
        actor: 'owner',
        reason: 'Approve offline decision',
        requestId: 'req-a1-promote',
      });
      assert.equal(promoted.item.status, 'active');
      assert.equal(promoted.item.version, 2);
      assert.equal(promoted.ledgerRev, store.getLedgerVersion());

      const status = bridge.getSyncStatus();
      assert.equal(status.cloudSyncEnabled, false);
      assert.equal(status.remoteCalls, 0);
      assert.equal(projection.getMetrics().appliedCount, 0);
      assert.equal(projection.getSnapshot(), null);
      assert.equal(existsSync(persistPath), false);
    } finally {
      bridge.detach();
      projection.close();
      store.close();
    }
  });

  test('A2: memento-atlas chat turn -> draft -> PC promote -> sync-bridge -> mock mobile projection passes real leak-scanner with 0 leaks', async () => {
    const rootDir = makeIsolatedRoot('project-hub-vs-a2-');
    const persistPath = join(rootDir, 'mobile-projection.json');
    const syncBridge = createSyncBridge();
    const store = openProjectHubStore({ rootDir, skipPreflight: true, syncBridge });
    const projection = createMockMobileProjection({ persistPath });
    const bridge = createVerticalSliceBridge({
      store,
      syncBridge,
      projection,
      cloudSyncEnabled: true,
    });

    try {
      const turn = await bridge.ingestChatTurn({
        source: 'dori',
        msgId: 'msg-a2-1',
        rawRevision: 'v1',
        requestId: 'req-a2-draft',
        scopeKey: 'session:memento-vertical-slice',
        kind: 'direction',
        title: 'Unify project-hub mobile projection under strict leak scanner',
        body: 'memento-atlas renders read-only projected items without exposing local workspace paths.',
        projectHint: 'memento-atlas',
        cwd: 'C:/Users/USER/orca/projects/memento-atlas',
        actor: 'dori',
      });

      assert.equal(turn.duplicate, false);
      assert.equal(turn.item.status, 'draft');
      assert.equal(turn.item.projectSlug, 'memento-atlas');
      assert.equal(turn.item.version, 1);
      assert.equal(turn.receipt.status, 'ok');
      assert.equal(turn.receipt.draftCount, 1);
      assert.deepEqual(turn.receipt.itemIds, [turn.item.id]);
      assert.equal(projection.getSnapshot()?.ledgerRev, store.getLedgerVersion());

      const beforePromoteRev = store.getLedgerVersion();
      const promoted = await bridge.promoteOnPc({
        itemId: turn.item.id,
        expectedVersion: 1,
        actor: 'owner',
        reason: 'PC promotion verified for Wave 1B vertical slice',
        requestId: 'req-a2-promote',
      });

      assert.equal(promoted.item.status, 'active');
      assert.equal(promoted.item.version, 2);
      assert.equal(promoted.item.projectSlug, 'memento-atlas');
      assert.ok(promoted.ledgerRev > beforePromoteRev);
      assert.equal(promoted.ledgerRev, store.getLedgerVersion());
      assert.equal(promoted.syncResult?.ok, true);

      const snapshot = projection.getSnapshot();
      assert.ok(snapshot !== null);
      assert.equal(snapshot.ledgerRev, store.getLedgerVersion());
      assert.equal(snapshot.ledgerVersion, store.getLedgerVersion());
      assert.equal(Object.isFrozen(snapshot), true);

      const projectedProject = projection.getProject('memento-atlas');
      assert.ok(projectedProject !== null);
      assert.equal(projectedProject.projectSlug, 'memento-atlas');
      assert.equal(projectedProject.items.length, 1);
      assert.equal(projectedProject.items[0].id, turn.item.id);
      assert.equal(projectedProject.items[0].projectSlug, 'memento-atlas');
      assert.equal(projectedProject.items[0].status, 'active');
      assert.equal(projectedProject.items[0].version, 2);

      // Verify persisted atomic snapshot inside os.tmpdir() matches in-memory state.
      assert.equal(existsSync(persistPath), true);
      const persistedRaw = readFileSync(persistPath, 'utf8');
      assert.deepEqual(JSON.parse(persistedRaw), snapshot);

      // Direct real MA/portal/guard/leak-scanner.mjs verification on both in-memory and persisted JSON.
      const memoryVerdict = scanString(JSON.stringify(snapshot), { path: 'snapshot.json', profile: 'strict' });
      assert.deepEqual(memoryVerdict, { ok: true, hits: [] });

      const diskVerdict = scanString(persistedRaw, { path: 'snapshot.json', profile: 'strict' });
      assert.deepEqual(diskVerdict, { ok: true, hits: [] });
    } finally {
      bridge.detach();
      projection.close();
      store.close();
    }
  });

  test('A3: mock mobile projection enforces monotonic ledgerRev, idempotent equal rev, and os.tmpdir()-only persistPath', () => {
    // Reject paths outside os.tmpdir() or inside live homes.
    assert.throws(
      () => createMockMobileProjection({ persistPath: 'C:/Users/USER/.omo-stable-500/home/.omo/project-hub/snap.json' }),
      (err) => err instanceof ProjectionError && err.code === 'ERR_UNSAFE_PERSIST_PATH',
    );
    assert.throws(
      () => createMockMobileProjection({ persistPath: 'C:/Users/USER/orca/projects/memento-atlas/snap.json' }),
      (err) => err instanceof ProjectionError && err.code === 'ERR_UNSAFE_PERSIST_PATH',
    );
    assert.throws(
      () => createMockMobileProjection({ persistPath: tmpdir() }),
      (err) => err instanceof ProjectionError && err.code === 'ERR_UNSAFE_PERSIST_PATH',
    );

    const rootDir = makeIsolatedRoot('project-hub-vs-a3-');
    const projection = createMockMobileProjection({ persistPath: join(rootDir, 'snap.json') });
    try {
      const snap2 = {
        schemaVersion: 1,
        ledgerRev: 2,
        ledgerVersion: 2,
        projects: [{ projectSlug: 'memento-atlas', displayName: 'Memento Atlas', items: [] }],
      };
      const applied = projection.applySnapshot(snap2);
      assert.equal(applied.applied, true);
      assert.equal(applied.idempotent, false);
      assert.equal(applied.ledgerRev, 2);

      // Equal rev is an idempotent no-op.
      const noop = projection.applySnapshot({ ...snap2 });
      assert.equal(noop.applied, false);
      assert.equal(noop.idempotent, true);
      assert.equal(noop.ledgerRev, 2);
      assert.equal(projection.getMetrics().appliedCount, 1);

      // Stored snapshot is deep-cloned & deep-frozen against external mutation.
      snap2.projects[0].displayName = 'Mutated Caller Copy';
      assert.equal(projection.getProject('memento-atlas').displayName, 'Memento Atlas');
      assert.throws(() => { projection.getSnapshot().ledgerRev = 999; }, TypeError);

      // Stale rev is rejected without mutating state.
      assert.throws(
        () => projection.applySnapshot({ ...snap2, ledgerRev: 1, ledgerVersion: 1 }),
        (err) => err instanceof ProjectionError && err.code === 'ERR_STALE_SNAPSHOT',
      );
      assert.equal(projection.getMetrics().rejectedStaleCount, 1);
      assert.equal(projection.getSnapshot().ledgerRev, 2);
    } finally {
      projection.close();
    }
  });

  test('A3.2: mock mobile projection validates post-JSON-normalized payload (toJSON spoofing & same-rev mutation fail closed with 0 memory/disk mutation)', () => {
    const rootDir = makeIsolatedRoot('project-hub-vs-a3-norm-');
    const persistPath = join(rootDir, 'snap-norm.json');
    const projection = createMockMobileProjection({ persistPath });
    try {
      const baseSnap = {
        schemaVersion: 1,
        ledgerRev: 2,
        ledgerVersion: 2,
        projects: [{ projectSlug: 'memento-atlas', displayName: 'Memento Atlas', items: [] }],
      };
      const applied = projection.applySnapshot(baseSnap);
      assert.equal(applied.applied, true);
      const baselineSnapshot = projection.getSnapshot();
      const baselineDisk = readFileSync(persistPath, 'utf8');

      // 1. Identical snapshot at same ledgerRev remains an idempotent no-op.
      const noop = projection.applySnapshot({
        schemaVersion: 1,
        ledgerRev: 2,
        ledgerVersion: 2,
        projects: [{ projectSlug: 'memento-atlas', displayName: 'Memento Atlas', items: [] }],
      });
      assert.equal(noop.applied, false);
      assert.equal(noop.idempotent, true);
      assert.equal(noop.ledgerRev, 2);
      assert.equal(readFileSync(persistPath, 'utf8'), baselineDisk);

      // 2. Same ledgerRev with mutated project/item payload MUST fail closed with 0 memory/disk mutation.
      assert.throws(
        () => projection.applySnapshot({
          schemaVersion: 1,
          ledgerRev: 2,
          ledgerVersion: 2,
          projects: [{ projectSlug: 'memento-atlas', displayName: 'Tampered Name', items: [] }],
        }),
        (err) => err instanceof ProjectionError && err.code === 'ERR_STALE_SNAPSHOT',
      );
      assert.deepEqual(projection.getSnapshot(), baselineSnapshot);
      assert.equal(readFileSync(persistPath, 'utf8'), baselineDisk);
      assert.equal(projection.getMetrics().appliedCount, 1);
      assert.equal(projection.getMetrics().lastLedgerRev, 2);

      // 3. Custom toJSON() downgrading ledgerRev (raw says 5, serialized emits 1 < current 2) fails closed.
      const spoofedStaleRev = {
        schemaVersion: 1,
        ledgerRev: 5,
        ledgerVersion: 5,
        projects: [{ projectSlug: 'memento-atlas', displayName: 'Memento Atlas', items: [] }],
        toJSON() {
          return {
            schemaVersion: 1,
            ledgerRev: 1,
            ledgerVersion: 1,
            projects: [{ projectSlug: 'memento-atlas', displayName: 'Spoofed Downgrade', items: [] }],
          };
        },
      };
      assert.throws(
        () => projection.applySnapshot(spoofedStaleRev),
        (err) => err instanceof ProjectionError && err.code === 'ERR_STALE_SNAPSHOT',
      );
      assert.deepEqual(projection.getSnapshot(), baselineSnapshot);
      assert.equal(readFileSync(persistPath, 'utf8'), baselineDisk);
      assert.equal(projection.getMetrics().lastLedgerRev, 2);

      // 4. Custom toJSON() emitting malformed projects ("not-array") fails closed with ERR_INVALID_SNAPSHOT.
      const spoofedMalformedProjects = {
        schemaVersion: 1,
        ledgerRev: 6,
        ledgerVersion: 6,
        projects: [{ projectSlug: 'memento-atlas', displayName: 'Memento Atlas', items: [] }],
        toJSON() {
          return {
            schemaVersion: 1,
            ledgerRev: 6,
            ledgerVersion: 6,
            projects: 'not-array',
          };
        },
      };
      assert.throws(
        () => projection.applySnapshot(spoofedMalformedProjects),
        (err) => err instanceof ProjectionError && err.code === 'ERR_INVALID_SNAPSHOT',
      );
      assert.deepEqual(projection.getSnapshot(), baselineSnapshot);
      assert.equal(readFileSync(persistPath, 'utf8'), baselineDisk);
      assert.equal(projection.getMetrics().lastLedgerRev, 2);

      // 5. Custom toJSON() emitting invalid ledgerRev ("bad") fails closed with ERR_INVALID_SNAPSHOT.
      const spoofedMalformedRev = {
        schemaVersion: 1,
        ledgerRev: 7,
        ledgerVersion: 7,
        projects: [{ projectSlug: 'memento-atlas', displayName: 'Memento Atlas', items: [] }],
        toJSON() {
          return {
            schemaVersion: 1,
            ledgerRev: 'bad',
            ledgerVersion: 'bad',
            projects: [{ projectSlug: 'memento-atlas', displayName: 'Memento Atlas', items: [] }],
          };
        },
      };
      assert.throws(
        () => projection.applySnapshot(spoofedMalformedRev),
        (err) => err instanceof ProjectionError && err.code === 'ERR_INVALID_SNAPSHOT',
      );
      assert.deepEqual(projection.getSnapshot(), baselineSnapshot);
      assert.equal(readFileSync(persistPath, 'utf8'), baselineDisk);
      assert.equal(projection.getMetrics().appliedCount, 1);
      assert.equal(projection.getMetrics().lastLedgerRev, 2);
    } finally {
      projection.close();
    }
  });
});

describe('Scenario B: Ambiguous 기타 작업 counterexample -> unclassified -> 1 manual relink -> exact scope reuse', () => {
  test('B1: zero misattribution on unbound 기타 작업, 1 relink binds exact scopeKey, different scopeKey stays unclassified', async () => {
    const rootDir = makeIsolatedRoot('project-hub-vs-b1-');
    const syncBridge = createSyncBridge();
    const store = openProjectHubStore({ rootDir, skipPreflight: true, syncBridge });
    const projection = createMockMobileProjection({ persistPath: join(rootDir, 'mobile-projection.json') });
    const scopeMap = new Map();
    const bridge = createVerticalSliceBridge({
      store,
      syncBridge,
      projection,
      cloudSyncEnabled: true,
      scopeBindings: scopeMap,
    });

    try {
      // Turn 1: Ambiguous `기타 작업` with unbound scopeKey -> MUST land in `unclassified` (0 misattribution).
      const turn1 = await bridge.ingestChatTurn({
        source: 'dori',
        msgId: 'msg-b1-1',
        rawRevision: 'v1',
        requestId: 'req-b1-turn1',
        scopeKey: 'session:ambig-alpha',
        kind: 'idea',
        title: 'Refine briefing sidebar density and status pill layout',
        body: 'Captured from shared scratch folder without explicit project tag.',
        cwd: 'C:/Users/USER/orca/projects/기타 작업',
        actor: 'dori',
      });

      assert.equal(turn1.item.projectSlug, UNCLASSIFIED_SLUG);
      assert.equal(turn1.item.status, 'draft');
      assert.equal(resolveScopeSlug(scopeMap, 'session:ambig-alpha'), null);

      // Verify 0 misattribution to any named canonical project in both store and projection.
      for (const named of NAMED_CANONICAL_PROJECTS) {
        assert.equal(store.listProjectItems(named.projectSlug).items.length, 0);
        assert.equal(projection.getProject(named.projectSlug)?.items.length ?? 0, 0);
      }
      assert.equal(projection.getProject(UNCLASSIFIED_SLUG)?.items.length, 1);
      assert.equal(projection.getProject(UNCLASSIFIED_SLUG).items[0].id, turn1.item.id);

      // Failed relink (stale expectedVersion) must NOT bind scopeKey.
      await assert.rejects(
        () => bridge.relinkUnclassifiedItem({
          itemId: turn1.item.id,
          expectedVersion: 99,
          targetProjectSlug: 'piomo-briefing',
          scopeKey: 'session:ambig-alpha',
          actor: 'owner',
          reason: 'Stale version attempt',
        }),
        (err) => err instanceof ProjectHubError && err.code === 'ERR_CONFLICT',
      );
      assert.equal(resolveScopeSlug(scopeMap, 'session:ambig-alpha'), null);

      // 1 manual PC relink -> moves item to `piomo-briefing` and binds `session:ambig-alpha`.
      const revBeforeRelink = store.getLedgerVersion();
      const relinked = await bridge.relinkUnclassifiedItem({
        itemId: turn1.item.id,
        expectedVersion: 1,
        targetProjectSlug: 'piomo-briefing',
        scopeKey: 'session:ambig-alpha',
        actor: 'owner',
        reason: 'Owner manually linked ambiguous scratch thread to piomo-briefing',
        requestId: 'req-b1-relink',
      });

      assert.equal(relinked.item.projectSlug, 'piomo-briefing');
      assert.equal(relinked.item.version, 2);
      assert.ok(relinked.ledgerRev > revBeforeRelink);
      assert.deepEqual(relinked.boundScope, {
        scopeKey: 'session:ambig-alpha',
        projectSlug: 'piomo-briefing',
      });
      assert.equal(bridge.resolveScopeSlug('session:ambig-alpha'), 'piomo-briefing');
      assert.equal(projection.getSnapshot().ledgerRev, store.getLedgerVersion());
      assert.equal(projection.getProject(UNCLASSIFIED_SLUG).items.length, 0);
      assert.equal(projection.getProject('piomo-briefing').items.length, 1);
      assert.equal(projection.getProject('piomo-briefing').items[0].id, turn1.item.id);

      // Turn 2: SAME scopeKey `session:ambig-alpha` with `기타 작업` cwd -> automatically reuses `piomo-briefing`!
      const turn2 = await bridge.ingestChatTurn({
        source: 'dori',
        msgId: 'msg-b1-2',
        rawRevision: 'v1',
        requestId: 'req-b1-turn2',
        scopeKey: 'session:ambig-alpha',
        kind: 'decision',
        title: 'Keep compact keyboard shortcuts in briefing header',
        body: 'Follow-up turn in the exact same relinked scope.',
        cwd: 'C:/Users/USER/orca/projects/기타 작업',
        actor: 'dori',
      });

      assert.equal(turn2.item.projectSlug, 'piomo-briefing');
      assert.equal(projection.getProject('piomo-briefing').items.length, 2);
      assert.equal(projection.getProject(UNCLASSIFIED_SLUG).items.length, 0);

      // Turn 3: DIFFERENT scopeKey `session:ambig-beta` with `기타 작업` cwd -> STILL lands in `unclassified` (0 bleed!).
      const turn3 = await bridge.ingestChatTurn({
        source: 'dori',
        msgId: 'msg-b1-3',
        rawRevision: 'v1',
        requestId: 'req-b1-turn3',
        scopeKey: 'session:ambig-beta',
        kind: 'idea',
        title: 'Unrelated scratch brainstorm from another thread',
        body: 'Must stay isolated in unclassified without inheriting alpha scope.',
        cwd: 'C:/Users/USER/orca/projects/기타 작업',
        actor: 'dori',
      });

      assert.equal(turn3.item.projectSlug, UNCLASSIFIED_SLUG);
      assert.equal(projection.getProject(UNCLASSIFIED_SLUG).items.length, 1);
      assert.equal(projection.getProject(UNCLASSIFIED_SLUG).items[0].id, turn3.item.id);
      assert.equal(projection.getProject('piomo-briefing').items.length, 2);

      // Helper bindScopeMapping rejects non-named slug `unclassified`.
      assert.throws(
        () => bindScopeMapping(scopeMap, 'session:bad', UNCLASSIFIED_SLUG),
        (err) => err.code === 'ERR_INVALID_SCOPE_TARGET',
      );

      // Final projection snapshot must pass real leak-scanner with 0 leaks.
      const verdict = scanString(JSON.stringify(projection.getSnapshot()), { path: 'snapshot.json', profile: 'strict' });
      assert.deepEqual(verdict, { ok: true, hits: [] });
    } finally {
      bridge.detach();
      projection.close();
      store.close();
    }
  });

  test('B2: relink scopeKey is durably bound to requestId fingerprint — conflicting scope replay fails closed (same bridge & cold restart) without binding second scope', async () => {
    const rootDir = makeIsolatedRoot('project-hub-vs-b2-');
    const syncBridge = createSyncBridge();
    const store = openProjectHubStore({ rootDir, skipPreflight: true, syncBridge });
    const projection = createMockMobileProjection({ persistPath: join(rootDir, 'mobile-projection.json') });
    const scopeMap = new Map();
    const bridge = createVerticalSliceBridge({
      store,
      syncBridge,
      projection,
      cloudSyncEnabled: true,
      scopeBindings: scopeMap,
    });

    try {
      const turn1 = await bridge.ingestChatTurn({
        source: 'dori',
        msgId: 'msg-b2-1',
        rawRevision: 'v1',
        requestId: 'req-b2-turn1',
        scopeKey: 'session:relink-alpha',
        kind: 'idea',
        title: 'Ambiguous scratch item for scope-binding replay test',
        body: 'Captured from shared scratch folder.',
        cwd: 'C:/Users/USER/orca/projects/기타 작업',
        actor: 'dori',
      });
      assert.equal(turn1.item.projectSlug, UNCLASSIFIED_SLUG);

      // Reject malformed/control-char scopeKey before mutating SQLite or scopeMap.
      const snapBeforeInvalid = snapshotAllTables(store.dbPath);
      await assert.rejects(
        () => bridge.relinkUnclassifiedItem({
          itemId: turn1.item.id,
          expectedVersion: 1,
          targetProjectSlug: 'piomo-briefing',
          scopeKey: 'session:bad\nscope',
          actor: 'owner',
          reason: 'Invalid control char scope',
          requestId: 'req-b2-bad-scope',
        }),
        (err) => err.code === 'ERR_INVALID_INPUT',
      );
      assert.deepStrictEqual(snapshotAllTables(store.dbPath), snapBeforeInvalid);
      assert.equal(scopeMap.size, 0);

      // Commit legitimate relink with scopeKey `session:relink-alpha`.
      const relinkReq = {
        itemId: turn1.item.id,
        expectedVersion: 1,
        targetProjectSlug: 'piomo-briefing',
        scopeKey: 'session:relink-alpha',
        actor: 'owner',
        reason: 'Owner linked scratch item to piomo-briefing',
        requestId: 'req-b2-relink-1',
      };
      const relinked = await bridge.relinkUnclassifiedItem(relinkReq);
      assert.equal(relinked.duplicate, false);
      assert.equal(relinked.item.projectSlug, 'piomo-briefing');
      assert.deepEqual(relinked.boundScope, {
        scopeKey: 'session:relink-alpha',
        projectSlug: 'piomo-briefing',
      });
      const snapAfterRelink = snapshotAllTables(store.dbPath);

      // 1. Exact replay with SAME requestId + SAME scopeKey is idempotent (0 history/rev bump, 0 extra bindings).
      const exactReplay = await bridge.relinkUnclassifiedItem({ ...relinkReq });
      assert.equal(exactReplay.duplicate, true);
      assert.equal(exactReplay.ledgerRev, relinked.ledgerRev);
      assert.deepEqual(exactReplay.boundScope, {
        scopeKey: 'session:relink-alpha',
        projectSlug: 'piomo-briefing',
      });
      assert.deepStrictEqual(snapshotAllTables(store.dbPath), snapAfterRelink);
      assert.equal(scopeMap.size, 1);

      // 2. Replaying SAME requestId with DIFFERENT scopeKey on SAME bridge fails closed with ERR_REQUEST_CONFLICT.
      await assert.rejects(
        () => bridge.relinkUnclassifiedItem({
          ...relinkReq,
          scopeKey: 'session:relink-hijack-1',
        }),
        (err) => err instanceof ProjectHubError && err.code === 'ERR_REQUEST_CONFLICT',
      );
      assert.deepStrictEqual(snapshotAllTables(store.dbPath), snapAfterRelink);
      assert.equal(bridge.resolveScopeSlug('session:relink-hijack-1'), null);
      assert.equal(scopeMap.size, 1);

      // Follow-up ambiguous 기타 작업 turn on `session:relink-hijack-1` MUST stay `unclassified`.
      const hijackTurn1 = await bridge.ingestChatTurn({
        source: 'dori',
        msgId: 'msg-b2-hijack-1',
        rawRevision: 'v1',
        requestId: 'req-b2-hijack-turn-1',
        scopeKey: 'session:relink-hijack-1',
        kind: 'idea',
        title: 'Unrelated turn on hijacked scope 1',
        body: 'Must remain unclassified.',
        cwd: 'C:/Users/USER/orca/projects/기타 작업',
        actor: 'dori',
      });
      assert.equal(hijackTurn1.item.projectSlug, UNCLASSIFIED_SLUG);

      // 3. Cold restart: fresh store + fresh bridge + fresh scopeMap over same SQLite DB.
      bridge.detach();
      store.close();

      const coldSync = createSyncBridge();
      const coldStore = openProjectHubStore({ rootDir, skipPreflight: true, syncBridge: coldSync });
      const coldScopeMap = new Map();
      const coldBridge = createVerticalSliceBridge({
        store: coldStore,
        syncBridge: coldSync,
        projection,
        cloudSyncEnabled: true,
        scopeBindings: coldScopeMap,
      });
      try {
        const snapBeforeColdReplay = snapshotAllTables(coldStore.dbPath);

        // Conflicting scopeKey on cold-restart bridge MUST fail closed with ERR_REQUEST_CONFLICT & 0 DB/scope mutation.
        await assert.rejects(
          () => coldBridge.relinkUnclassifiedItem({
            ...relinkReq,
            scopeKey: 'session:relink-hijack-2',
          }),
          (err) => err instanceof ProjectHubError && err.code === 'ERR_REQUEST_CONFLICT',
        );
        assert.deepStrictEqual(snapshotAllTables(coldStore.dbPath), snapBeforeColdReplay);
        assert.equal(coldBridge.resolveScopeSlug('session:relink-hijack-2'), null);
        assert.equal(coldScopeMap.size, 0);

        // Follow-up ambiguous 기타 작업 turn on `session:relink-hijack-2` MUST STILL classify as `unclassified`.
        const hijackTurn2 = await coldBridge.ingestChatTurn({
          source: 'dori',
          msgId: 'msg-b2-hijack-2',
          rawRevision: 'v1',
          requestId: 'req-b2-hijack-turn-2',
          scopeKey: 'session:relink-hijack-2',
          kind: 'idea',
          title: 'Unrelated turn on hijacked scope 2 after cold restart',
          body: 'Must remain unclassified.',
          cwd: 'C:/Users/USER/orca/projects/기타 작업',
          actor: 'dori',
        });
        assert.equal(hijackTurn2.item.projectSlug, UNCLASSIFIED_SLUG);

        // Exact replay on cold-restart bridge with SAME requestId + SAME scopeKey is idempotent and restores ONLY the authorized binding.
        const snapBeforeExactCold = snapshotAllTables(coldStore.dbPath);
        const coldExactReplay = await coldBridge.relinkUnclassifiedItem({ ...relinkReq });
        assert.equal(coldExactReplay.duplicate, true);
        assert.equal(coldExactReplay.ledgerRev, relinked.ledgerRev);
        assert.deepEqual(coldExactReplay.boundScope, {
          scopeKey: 'session:relink-alpha',
          projectSlug: 'piomo-briefing',
        });
        assert.deepStrictEqual(snapshotAllTables(coldStore.dbPath), snapBeforeExactCold);
        assert.equal(coldBridge.resolveScopeSlug('session:relink-alpha'), 'piomo-briefing');
        assert.equal(coldBridge.resolveScopeSlug('session:relink-hijack-2'), null);
        assert.equal(coldScopeMap.size, 1);
      } finally {
        coldBridge.detach();
        coldStore.close();
      }
    } finally {
      projection.close();
      try { store.close(); } catch { /* already closed */ }
    }
  });
});

describe('Scenario F1: Response-drop retry idempotency & requestId conflict fail-closed', () => {
  test('F1: drop after durable commit retries idempotently (0 duplicates) and mutated requestId fails closed with ERR_REQUEST_CONFLICT', async () => {
    const rootDir = makeIsolatedRoot('project-hub-vs-f1-');
    const syncBridge = createSyncBridge();
    const store = openProjectHubStore({ rootDir, skipPreflight: true, syncBridge });
    const projection = createMockMobileProjection({ persistPath: join(rootDir, 'mobile-projection.json') });
    const bridge = createVerticalSliceBridge({
      store,
      syncBridge,
      projection,
      cloudSyncEnabled: true,
    });

    const baseTurn = {
      source: 'dori',
      msgId: 'msg-f1-100',
      rawRevision: 'rev-1',
      requestId: 'req-f1-idempotent-100',
      scopeKey: 'session:f1-retry',
      kind: 'idea',
      title: 'Preserve idempotency across transport response drops',
      body: 'Client retries the exact turn payload after losing the reply.',
      projectHint: 'memento-atlas',
      cwd: 'C:/Users/USER/orca/projects/memento-atlas',
      actor: 'dori',
    };

    try {
      // 1. Initial call commits durably, then drops transport response.
      await assert.rejects(
        () => bridge.ingestChatTurn({ ...baseTurn, simulateDropAfterCommit: true }),
        (err) => err instanceof TransportDropError && err.code === 'ERR_TRANSPORT_DROP',
      );

      const snapAfterDrop = snapshotAllTables(store.dbPath);
      const revAfterDrop = getLedgerRevFromSnapshot(snapAfterDrop);
      assert.equal(snapAfterDrop.items.length, 1);
      assert.equal(snapAfterDrop.item_history.length, 1);
      assert.equal(snapAfterDrop.turn_receipts.length, 1);

      const committedItems = store.listProjectItems('memento-atlas').items;
      assert.equal(committedItems.length, 1);
      const committedItem = committedItems[0];
      const committedReceipt = store.getTurnReceipt(baseTurn.source, baseTurn.msgId, baseTurn.rawRevision);
      assert.equal(committedReceipt?.status, 'ok');
      assert.equal(committedReceipt?.draftCount, 1);
      assert.deepEqual(committedReceipt?.itemIds, [committedItem.id]);

      // 2. Identical retry succeeds with duplicate=true, identical item.id & ledgerRev, and exact full-table equality.
      const retry = await bridge.ingestChatTurn({ ...baseTurn, simulateDropAfterCommit: false });
      assert.equal(retry.duplicate, true);
      assert.equal(retry.item.id, committedItem.id);
      assert.equal(retry.ledgerRev, committedItem.ledgerRev);
      assert.equal(retry.storeLedgerRev, revAfterDrop);
      assert.equal(store.getLedgerVersion(), revAfterDrop);
      assert.deepStrictEqual(snapshotAllTables(store.dbPath), snapAfterDrop);

      // 3. Reusing the same requestId with a mutated payload (same msgId AND different msgId) fails closed with 0 mutations.
      await assert.rejects(
        () => bridge.ingestChatTurn({ ...baseTurn, title: 'Mutated title with reused requestId' }),
        (err) => err instanceof ProjectHubError && err.code === 'ERR_REQUEST_CONFLICT',
      );
      assert.deepStrictEqual(snapshotAllTables(store.dbPath), snapAfterDrop);

      await assert.rejects(
        () => bridge.ingestChatTurn({
          ...baseTurn,
          msgId: 'msg-f1-101',
          title: 'Mutated title with different msgId but reused requestId',
        }),
        (err) => err instanceof ProjectHubError && err.code === 'ERR_REQUEST_CONFLICT',
      );
      assert.deepStrictEqual(snapshotAllTables(store.dbPath), snapAfterDrop);

      // Reusing an already-'ok' (source, msgId, rawRevision) with a DIFFERENT requestId fails closed with 0 mutations.
      await assert.rejects(
        () => bridge.ingestChatTurn({
          ...baseTurn,
          requestId: 'req-f1-different-same-bridge',
        }),
        (err) => err instanceof ProjectHubError && err.code === 'ERR_REQUEST_CONFLICT',
      );
      assert.deepStrictEqual(snapshotAllTables(store.dbPath), snapAfterDrop);

      // 4. Cold-restart retry & conflict checks (fresh store + fresh bridge on same SQLite DB, zero process-local state).
      bridge.detach();
      store.close();

      const reopenedSync = createSyncBridge();
      const reopenedStore = openProjectHubStore({ rootDir, skipPreflight: true, syncBridge: reopenedSync });
      const reopenedBridge = createVerticalSliceBridge({
        store: reopenedStore,
        syncBridge: reopenedSync,
        projection,
        cloudSyncEnabled: true,
      });
      try {
        const coldRetry = await reopenedBridge.ingestChatTurn({ ...baseTurn, simulateDropAfterCommit: false });
        assert.equal(coldRetry.duplicate, true);
        assert.equal(coldRetry.item.id, committedItem.id);
        assert.equal(coldRetry.ledgerRev, committedItem.ledgerRev);
        assert.equal(coldRetry.storeLedgerRev, revAfterDrop);
        assert.deepStrictEqual(snapshotAllTables(reopenedStore.dbPath), snapAfterDrop);

        // Cold-restart mutated payload conflict -> ERR_REQUEST_CONFLICT with exact full-table equality across all 7 tables.
        await assert.rejects(
          () => reopenedBridge.ingestChatTurn({ ...baseTurn, title: 'Cold restart mutated conflict' }),
          (err) => err instanceof ProjectHubError && err.code === 'ERR_REQUEST_CONFLICT',
        );
        assert.deepStrictEqual(snapshotAllTables(reopenedStore.dbPath), snapAfterDrop);

        // Cold-restart reused requestId with DIFFERENT (source, msgId, rawRevision) (even with identical title/body!)
        // MUST throw ERR_REQUEST_CONFLICT with exact full-table equality (0 writes across all 7 tables).
        await assert.rejects(
          () => reopenedBridge.ingestChatTurn({
            ...baseTurn,
            msgId: 'msg-f1-cold-different',
          }),
          (err) => err instanceof ProjectHubError && err.code === 'ERR_REQUEST_CONFLICT',
        );
        assert.equal(reopenedStore.getTurnReceipt(baseTurn.source, 'msg-f1-cold-different', baseTurn.rawRevision), null);
        assert.deepStrictEqual(snapshotAllTables(reopenedStore.dbPath), snapAfterDrop);

        await assert.rejects(
          () => reopenedBridge.ingestChatTurn({
            ...baseTurn,
            rawRevision: 'rev-2-cold-different',
          }),
          (err) => err instanceof ProjectHubError && err.code === 'ERR_REQUEST_CONFLICT',
        );
        assert.equal(reopenedStore.getTurnReceipt(baseTurn.source, baseTurn.msgId, 'rev-2-cold-different'), null);
        assert.deepStrictEqual(snapshotAllTables(reopenedStore.dbPath), snapAfterDrop);

        // Cold-restart reuse of already-'ok' (source, msgId, rawRevision) with DIFFERENT requestId -> ERR_REQUEST_CONFLICT, 0 mutations.
        await assert.rejects(
          () => reopenedBridge.ingestChatTurn({
            ...baseTurn,
            requestId: 'req-f1-different-cold-restart',
          }),
          (err) => err instanceof ProjectHubError && err.code === 'ERR_REQUEST_CONFLICT',
        );
        assert.deepStrictEqual(snapshotAllTables(reopenedStore.dbPath), snapAfterDrop);
      } finally {
        reopenedBridge.detach();
        reopenedStore.close();
      }
    } finally {
      projection.close();
      try { store.close(); } catch { /* already closed */ }
    }
  });

  test('F1.2: B1a custom toJSON() metadata is normalized inertly before _turnReceipt binding and reserved _turnReceipt fails closed with 0 writes', async () => {
    const rootDir = makeIsolatedRoot('project-hub-vs-f1-tojson-');
    const syncBridge = createSyncBridge();
    const store = openProjectHubStore({ rootDir, skipPreflight: true, syncBridge });
    const projection = createMockMobileProjection({ persistPath: join(rootDir, 'mobile-projection.json') });
    const bridge = createVerticalSliceBridge({
      store,
      syncBridge,
      projection,
      cloudSyncEnabled: false,
    });

    const makeCustomToJsonMeta = () => ({
      raw: 'ignored',
      toJSON() {
        return { note: 'harmless-custom-json' };
      },
    });

    try {
      const committed = await bridge.ingestChatTurn({
        source: 'dori',
        msgId: 'm-1',
        rawRevision: 'r-1',
        requestId: 'req-tojson-1',
        kind: 'decision',
        title: 'Custom toJSON metadata preserves _turnReceipt binding',
        body: 'Inert JSON normalization strips custom toJSON before attaching _turnReceipt.',
        projectSlug: 'memento-atlas',
        actor: 'dori',
        metadata: makeCustomToJsonMeta(),
      });

      assert.equal(committed.duplicate, false);
      assert.equal(committed.item.metadata.note, 'harmless-custom-json');
      assert.equal(Object.hasOwn(committed.item.metadata, 'raw'), false);
      assert.deepStrictEqual(committed.item.metadata._turnReceipt, {
        source: 'dori',
        msgId: 'm-1',
        rawRevision: 'r-1',
      });
      const persisted = store.getItem(committed.item.id);
      assert.deepStrictEqual(persisted.metadata._turnReceipt, {
        source: 'dori',
        msgId: 'm-1',
        rawRevision: 'r-1',
      });
      assert.equal(persisted.metadata.note, 'harmless-custom-json');

      const snapAfterCommit = snapshotAllTables(store.dbPath);

      // Replay SAME requestId + SAME custom toJSON() metadata + CHANGED receipt identity -> MUST throw ERR_REQUEST_CONFLICT with 0 writes.
      await assert.rejects(
        () => bridge.ingestChatTurn({
          source: 'dori',
          msgId: 'm-2',
          rawRevision: 'r-1',
          requestId: 'req-tojson-1',
          kind: 'decision',
          title: 'Custom toJSON metadata preserves _turnReceipt binding',
          body: 'Inert JSON normalization strips custom toJSON before attaching _turnReceipt.',
          projectSlug: 'memento-atlas',
          actor: 'dori',
          metadata: makeCustomToJsonMeta(),
        }),
        (err) => err instanceof ProjectHubError && err.code === 'ERR_REQUEST_CONFLICT',
      );
      assert.deepStrictEqual(snapshotAllTables(store.dbPath), snapAfterCommit);

      // Replay exact SAME requestId + SAME receipt identity + SAME custom toJSON() -> succeeds with duplicate=true and 0 writes.
      const exactReplay = await bridge.ingestChatTurn({
        source: 'dori',
        msgId: 'm-1',
        rawRevision: 'r-1',
        requestId: 'req-tojson-1',
        kind: 'decision',
        title: 'Custom toJSON metadata preserves _turnReceipt binding',
        body: 'Inert JSON normalization strips custom toJSON before attaching _turnReceipt.',
        projectSlug: 'memento-atlas',
        actor: 'dori',
        metadata: makeCustomToJsonMeta(),
      });
      assert.equal(exactReplay.duplicate, true);
      assert.equal(exactReplay.item.id, committed.item.id);
      assert.equal(exactReplay.ledgerRev, committed.ledgerRev);
      assert.deepStrictEqual(snapshotAllTables(store.dbPath), snapAfterCommit);

      // Reserved _turnReceipt key on raw metadata OR emitted via toJSON() fails closed with ERR_INVALID_INPUT and 0 writes.
      await assert.rejects(
        () => bridge.ingestChatTurn({
          source: 'dori',
          msgId: 'm-reserved-1',
          rawRevision: 'r-1',
          requestId: 'req-reserved-1',
          kind: 'idea',
          title: 'Reject raw reserved _turnReceipt',
          body: 'Must reject.',
          projectSlug: 'memento-atlas',
          metadata: { _turnReceipt: { source: 'spoof', msgId: 'spoof', rawRevision: 'spoof' } },
        }),
        (err) => err.code === 'ERR_INVALID_INPUT',
      );
      assert.deepStrictEqual(snapshotAllTables(store.dbPath), snapAfterCommit);

      await assert.rejects(
        () => bridge.ingestChatTurn({
          source: 'dori',
          msgId: 'm-reserved-2',
          rawRevision: 'r-1',
          requestId: 'req-reserved-2',
          kind: 'idea',
          title: 'Reject toJSON reserved _turnReceipt',
          body: 'Must reject.',
          projectSlug: 'memento-atlas',
          metadata: {
            ok: true,
            toJSON() {
              return { _turnReceipt: { source: 'spoof', msgId: 'spoof', rawRevision: 'spoof' } };
            },
          },
        }),
        (err) => err.code === 'ERR_INVALID_INPUT',
      );
      assert.deepStrictEqual(snapshotAllTables(store.dbPath), snapAfterCommit);

      // Direct store.commitTurnDraftAtomic enforces the exact same inert normalization & reserved key checks.
      assert.throws(
        () => store.commitTurnDraftAtomic({
          source: 'dori',
          msgId: 'm-direct-reserved',
          rawRevision: 'r-1',
          requestId: 'req-direct-reserved',
          kind: 'idea',
          title: 'Direct store rejects toJSON _turnReceipt',
          body: 'Must reject.',
          projectSlug: 'memento-atlas',
          metadata: {
            toJSON() {
              return { _turnReceipt: { source: 'spoof', msgId: 'spoof', rawRevision: 'spoof' } };
            },
          },
        }),
        (err) => err instanceof ProjectHubError && err.code === 'ERR_INVALID_INPUT',
      );
      assert.deepStrictEqual(snapshotAllTables(store.dbPath), snapAfterCommit);

      const directCommitted = store.commitTurnDraftAtomic({
        source: 'dori',
        msgId: 'm-direct-1',
        rawRevision: 'r-1',
        requestId: 'req-direct-tojson-1',
        kind: 'idea',
        title: 'Direct store custom toJSON normalization',
        body: 'Binds _turnReceipt after inert JSON round-trip.',
        projectSlug: 'memento-atlas',
        metadata: makeCustomToJsonMeta(),
      });
      assert.deepStrictEqual(directCommitted.item.metadata._turnReceipt, {
        source: 'dori',
        msgId: 'm-direct-1',
        rawRevision: 'r-1',
      });
      const snapAfterDirect = snapshotAllTables(store.dbPath);
      assert.throws(
        () => store.commitTurnDraftAtomic({
          source: 'dori',
          msgId: 'm-direct-2',
          rawRevision: 'r-1',
          requestId: 'req-direct-tojson-1',
          kind: 'idea',
          title: 'Direct store custom toJSON normalization',
          body: 'Binds _turnReceipt after inert JSON round-trip.',
          projectSlug: 'memento-atlas',
          metadata: makeCustomToJsonMeta(),
        }),
        (err) => err instanceof ProjectHubError && err.code === 'ERR_REQUEST_CONFLICT',
      );
      assert.deepStrictEqual(snapshotAllTables(store.dbPath), snapAfterDirect);
    } finally {
      bridge.detach();
      projection.close();
      store.close();
    }
  });

  test('F1.3: B1b two isolated concurrent WAL child-process writers race atomically on same receipt (different requestIds AND same requestId)', async () => {
    const workerScript = `
      import { openProjectHubStore } from ${JSON.stringify(STORE_MODULE_URL)};
      import { createSyncBridge } from ${JSON.stringify(SYNC_BRIDGE_MODULE_URL)};
      import { createVerticalSliceBridge } from ${JSON.stringify(BRIDGE_MODULE_URL)};
      import { createMockMobileProjection } from ${JSON.stringify(PROJECTION_MODULE_URL)};

      const payload = JSON.parse(process.argv[1]);
      const syncBridge = createSyncBridge();
      const store = openProjectHubStore({ rootDir: payload.rootDir, skipPreflight: true, syncBridge });
      const projection = createMockMobileProjection();
      const bridge = createVerticalSliceBridge({
        store,
        syncBridge,
        projection,
        cloudSyncEnabled: false,
      });

      const waitGo = new Promise((resolve) => {
        let buf = '';
        process.stdin.setEncoding('utf8');
        process.stdin.on('data', (chunk) => {
          buf += chunk;
          if (buf.includes('GO')) resolve();
        });
      });

      process.stdout.write('READY\\n');
      await waitGo;

      let outcome;
      try {
        const res = await bridge.ingestChatTurn(payload.turn);
        outcome = {
          ok: true,
          duplicate: res.duplicate,
          itemId: res.item.id,
          ledgerRev: res.ledgerRev,
          receiptId: res.receipt.id,
          receiptStatus: res.receipt.status,
          draftCount: res.receipt.draftCount,
          itemIds: res.receipt.itemIds,
        };
      } catch (err) {
        outcome = {
          ok: false,
          errorCode: err?.code ?? 'UNKNOWN',
          errorName: err?.name ?? 'Error',
          message: err?.message ?? String(err),
        };
      } finally {
        bridge.detach();
        projection.close();
        store.close();
      }
      process.stdout.write('RESULT:' + JSON.stringify(outcome) + '\\n');
      process.exit(0);
    `;

    async function runSynchronizedRace(turnA, turnB, rootDir) {
      const spawnWorker = (turn) => {
        const child = spawn(
          process.execPath,
          ['--import', REFUSE_LIVE_WRITES_URL, '--input-type=module', '-e', workerScript, JSON.stringify({ rootDir, turn })],
          { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] },
        );
        spawnedChildren.add(child);
        let stdout = '';
        let stderr = '';
        let resolveReady;
        let rejectReady;
        let resolveResult;
        let rejectResult;
        const ready = new Promise((res, rej) => { resolveReady = res; rejectReady = rej; });
        const result = new Promise((res, rej) => { resolveResult = res; rejectResult = rej; });
        const exited = new Promise((res, rej) => {
          child.once('error', (err) => { rejectReady(err); rejectResult(err); rej(err); });
          child.once('exit', (code, signal) => {
            spawnedChildren.delete(child);
            if (code !== 0) {
              const err = new Error(`Race worker exited code=${code} signal=${signal} stderr=${stderr}`);
              rejectReady(err);
              rejectResult(err);
            }
            res({ code, signal });
          });
        });
        child.stdout.on('data', (chunk) => {
          stdout += chunk.toString('utf8');
          const lines = stdout.split(/\r?\n/);
          if (lines.includes('READY')) resolveReady();
          const resultLine = lines.find((line) => line.startsWith('RESULT:'));
          if (resultLine) {
            try { resolveResult(JSON.parse(resultLine.slice('RESULT:'.length))); }
            catch (err) { rejectResult(err); }
          }
        });
        child.stderr.on('data', (chunk) => { stderr += chunk.toString('utf8'); });
        return { child, pid: child.pid, ready, result, exited };
      };

      const w1 = spawnWorker(turnA);
      const w2 = spawnWorker(turnB);
      try {
        await withTimeout(Promise.all([w1.ready, w2.ready]), 15_000, 'concurrent WAL workers READY barrier');
        w1.child.stdin.write('GO\n');
        w2.child.stdin.write('GO\n');
        w1.child.stdin.end();
        w2.child.stdin.end();
        const [r1, r2] = await withTimeout(Promise.all([w1.result, w2.result]), 15_000, 'concurrent WAL workers RESULT');
        await withTimeout(Promise.all([w1.exited, w2.exited]), 10_000, 'concurrent WAL workers exit');
        assert.equal(isPidAlive(w1.pid), false, `Worker 1 PID ${w1.pid} must not linger`);
        assert.equal(isPidAlive(w2.pid), false, `Worker 2 PID ${w2.pid} must not linger`);
        return [r1, r2];
      } finally {
        for (const w of [w1, w2]) {
          if (w.child.exitCode === null && w.child.signalCode === null) {
            try { w.child.kill('SIGKILL'); } catch { /* already gone */ }
          }
        }
      }
    }

    // Race 1: Same (source, msgId, rawRevision), DIFFERENT requestIds -> exactly 1 commits, 1 gets ERR_REQUEST_CONFLICT.
    const diffRoot = makeIsolatedRoot('project-hub-vs-f1-race-diff-');
    const seedStore1 = openProjectHubStore({ rootDir: diffRoot, skipPreflight: true, syncBridge: createSyncBridge() });
    const diffDbPath = seedStore1.dbPath;
    seedStore1.close();

    const baseDiffTurn = {
      source: 'dori',
      msgId: 'msg-race-diff-1',
      rawRevision: 'v1',
      kind: 'decision',
      title: 'Concurrent WAL race with different requestIds',
      body: 'Exactly one writer must own this receipt.',
      projectSlug: 'memento-atlas',
      actor: 'dori',
    };
    const diffOutcomes = await runSynchronizedRace(
      { ...baseDiffTurn, requestId: 'req-race-diff-A' },
      { ...baseDiffTurn, requestId: 'req-race-diff-B' },
      diffRoot,
    );

    const diffWinners = diffOutcomes.filter((o) => o.ok);
    const diffLosers = diffOutcomes.filter((o) => !o.ok);
    assert.equal(diffWinners.length, 1, `Expected exactly 1 winner, got ${JSON.stringify(diffOutcomes)}`);
    assert.equal(diffLosers.length, 1, `Expected exactly 1 loser, got ${JSON.stringify(diffOutcomes)}`);
    assert.equal(diffWinners[0].duplicate, false);
    assert.equal(diffWinners[0].receiptStatus, 'ok');
    assert.equal(diffWinners[0].draftCount, 1);
    assert.deepStrictEqual(diffWinners[0].itemIds, [diffWinners[0].itemId]);
    assert.equal(diffLosers[0].errorCode, 'ERR_REQUEST_CONFLICT');

    const diffSnap = snapshotAllTables(diffDbPath);
    assert.equal(diffSnap.items.length, 1);
    assert.equal(diffSnap.item_history.length, 1);
    assert.equal(diffSnap.turn_receipts.length, 1);
    assert.equal(diffSnap.turn_receipts[0].status, 'ok');
    assert.equal(diffSnap.turn_receipts[0].draft_count, 1);
    assert.deepStrictEqual(JSON.parse(diffSnap.turn_receipts[0].item_ids_json), [diffWinners[0].itemId]);
    const checkDb1 = new DatabaseSync(diffDbPath, { readOnly: true });
    try {
      assert.equal(checkDb1.prepare('PRAGMA integrity_check').get()?.integrity_check, 'ok');
    } finally {
      checkDb1.close();
    }

    // Race 2: Same (source, msgId, rawRevision) AND SAME requestId + payload -> both succeed (1 fresh, 1 duplicate), 1 row each.
    const sameRoot = makeIsolatedRoot('project-hub-vs-f1-race-same-');
    const seedStore2 = openProjectHubStore({ rootDir: sameRoot, skipPreflight: true, syncBridge: createSyncBridge() });
    const sameDbPath = seedStore2.dbPath;
    seedStore2.close();

    const sameTurn = {
      source: 'dori',
      msgId: 'msg-race-same-1',
      rawRevision: 'v1',
      requestId: 'req-race-same-1',
      kind: 'decision',
      title: 'Concurrent WAL race with identical requestId and payload',
      body: 'One writer commits fresh, second writer observes idempotent duplicate.',
      projectSlug: 'memento-atlas',
      actor: 'dori',
    };
    const sameOutcomes = await runSynchronizedRace({ ...sameTurn }, { ...sameTurn }, sameRoot);
    assert.equal(sameOutcomes.every((o) => o.ok), true, `Expected both identical writers to succeed: ${JSON.stringify(sameOutcomes)}`);
    assert.equal(sameOutcomes.filter((o) => !o.duplicate).length, 1);
    assert.equal(sameOutcomes.filter((o) => o.duplicate).length, 1);
    assert.equal(sameOutcomes[0].itemId, sameOutcomes[1].itemId);
    assert.equal(sameOutcomes[0].ledgerRev, sameOutcomes[1].ledgerRev);
    assert.equal(sameOutcomes[0].receiptId, sameOutcomes[1].receiptId);

    const sameSnap = snapshotAllTables(sameDbPath);
    assert.equal(sameSnap.items.length, 1);
    assert.equal(sameSnap.item_history.length, 1);
    assert.equal(sameSnap.turn_receipts.length, 1);
    assert.equal(sameSnap.turn_receipts[0].status, 'ok');
    assert.equal(sameSnap.turn_receipts[0].draft_count, 1);
    assert.deepStrictEqual(JSON.parse(sameSnap.turn_receipts[0].item_ids_json), [sameOutcomes[0].itemId]);
    const checkDb2 = new DatabaseSync(sameDbPath, { readOnly: true });
    try {
      assert.equal(checkDb2.prepare('PRAGMA integrity_check').get()?.integrity_check, 'ok');
    } finally {
      checkDb2.close();
    }
  });

  test('F1.4: B1b partial recovery from pending receipt & exact single-item binding negative checks fail closed with 0 writes', async () => {
    const rootDir = makeIsolatedRoot('project-hub-vs-f1-recover-');
    const syncBridge = createSyncBridge();
    const store = openProjectHubStore({ rootDir, skipPreflight: true, syncBridge });
    const projection = createMockMobileProjection({ persistPath: join(rootDir, 'mobile-projection.json') });
    const bridge = createVerticalSliceBridge({
      store,
      syncBridge,
      projection,
      cloudSyncEnabled: false,
    });

    try {
      // 1. Pre-create a 'pending' receipt simulating a crash before item insert, then recover atomically via ingestChatTurn.
      const pending = store.recordTurnReceiptPending({
        source: 'dori',
        msgId: 'msg-pending-recover-1',
        rawRevision: 'v1',
        receiptLabel: 'pending',
      });
      assert.equal(pending.duplicate, false);
      assert.equal(pending.receipt.status, 'pending');

      const recoverTurn = {
        source: 'dori',
        msgId: 'msg-pending-recover-1',
        rawRevision: 'v1',
        requestId: 'req-pending-recover-1',
        kind: 'idea',
        title: 'Recover pending receipt atomically in one transaction',
        body: 'Commits item + history and transitions existing pending receipt to ok.',
        projectSlug: 'memento-atlas',
        actor: 'dori',
      };
      const recovered = await bridge.ingestChatTurn(recoverTurn);
      assert.equal(recovered.duplicate, false);
      assert.equal(recovered.receipt.id, pending.receipt.id);
      assert.equal(recovered.receipt.status, 'ok');
      assert.equal(recovered.receipt.draftCount, 1);
      assert.deepStrictEqual(recovered.receipt.itemIds, [recovered.item.id]);

      const snapAfterRecover = snapshotAllTables(store.dbPath);
      assert.equal(snapAfterRecover.items.length, 1);
      assert.equal(snapAfterRecover.item_history.length, 1);
      assert.equal(snapAfterRecover.turn_receipts.length, 1);

      // Exact replay after recovery returns duplicate=true with exact full-table equality.
      const replayAfterRecover = await bridge.ingestChatTurn(recoverTurn);
      assert.equal(replayAfterRecover.duplicate, true);
      assert.equal(replayAfterRecover.item.id, recovered.item.id);
      assert.deepStrictEqual(snapshotAllTables(store.dbPath), snapAfterRecover);

      // Optional expectedStatus guard in finalizeTurnReceipt rejects mismatched status with ERR_RECEIPT_CONFLICT & 0 writes.
      assert.throws(
        () => store.finalizeTurnReceipt({
          source: 'dori',
          msgId: 'msg-pending-recover-1',
          rawRevision: 'v1',
          status: 'failed',
          expectedStatus: 'pending',
          draftCount: 0,
          receiptLabel: 'should-fail',
          itemIds: [],
          errorMessage: 'cannot overwrite ok receipt',
        }),
        (err) => err instanceof ProjectHubError && err.code === 'ERR_RECEIPT_CONFLICT',
      );
      assert.deepStrictEqual(snapshotAllTables(store.dbPath), snapAfterRecover);

      // 2. Partial recovery when item committed earlier via plain createDraft before receipt row existed.
      const preCommitted = store.createDraft({
        projectSlug: 'memento-atlas',
        kind: 'direction',
        title: 'Pre-committed draft missing turn receipt',
        body: 'Atomic recovery creates ok receipt without creating a duplicate item.',
        requestId: 'req-missing-rcpt-1',
        actor: 'dori',
        metadata: {
          note: 'pre-committed',
          _turnReceipt: { source: 'dori', msgId: 'msg-missing-rcpt-1', rawRevision: 'v1' },
        },
      });
      assert.equal(store.getTurnReceipt('dori', 'msg-missing-rcpt-1', 'v1'), null);
      const recoveredMissingReceipt = await bridge.ingestChatTurn({
        source: 'dori',
        msgId: 'msg-missing-rcpt-1',
        rawRevision: 'v1',
        requestId: 'req-missing-rcpt-1',
        kind: 'direction',
        title: 'Pre-committed draft missing turn receipt',
        body: 'Atomic recovery creates ok receipt without creating a duplicate item.',
        projectSlug: 'memento-atlas',
        actor: 'dori',
        metadata: { note: 'pre-committed' },
      });
      assert.equal(recoveredMissingReceipt.duplicate, true);
      assert.equal(recoveredMissingReceipt.item.id, preCommitted.item.id);
      assert.equal(recoveredMissingReceipt.receipt.status, 'ok');
      assert.equal(recoveredMissingReceipt.receipt.draftCount, 1);
      assert.deepStrictEqual(recoveredMissingReceipt.receipt.itemIds, [preCommitted.item.id]);

      // 3. Exact single-item binding negative test: corrupt 'ok' receipt to draft_count=2 + extra itemId -> ERR_RECEIPT_CONFLICT, 0 mutations.
      const rw = new DatabaseSync(store.dbPath);
      try {
        rw.prepare(
          'UPDATE turn_receipts SET draft_count = 2, item_ids_json = ? WHERE id = ?',
        ).run(JSON.stringify([recovered.item.id, 'itm_extra_tampered']), recovered.receipt.id);
      } finally {
        rw.close();
      }
      const snapCorrupted = snapshotAllTables(store.dbPath);

      await assert.rejects(
        () => bridge.ingestChatTurn(recoverTurn),
        (err) => err instanceof ProjectHubError && err.code === 'ERR_RECEIPT_CONFLICT',
      );
      assert.deepStrictEqual(snapshotAllTables(store.dbPath), snapCorrupted);

      // Even if draft_count=1, having 2 itemIds in item_ids_json MUST still fail closed with ERR_RECEIPT_CONFLICT and 0 mutations.
      const rw2 = new DatabaseSync(store.dbPath);
      try {
        rw2.prepare(
          'UPDATE turn_receipts SET draft_count = 1, item_ids_json = ? WHERE id = ?',
        ).run(JSON.stringify([recovered.item.id, 'itm_extra_tampered_2']), recovered.receipt.id);
      } finally {
        rw2.close();
      }
      const snapCorrupted2 = snapshotAllTables(store.dbPath);

      await assert.rejects(
        () => bridge.ingestChatTurn(recoverTurn),
        (err) => err instanceof ProjectHubError && err.code === 'ERR_RECEIPT_CONFLICT',
      );
      assert.deepStrictEqual(snapshotAllTables(store.dbPath), snapCorrupted2);
    } finally {
      bridge.detach();
      projection.close();
      store.close();
    }
  });
});

describe('Scenario F2: Hard kill / crash WAL recovery (real child process SIGKILL)', () => {
  test('F2: SIGKILL while holding open WAL handle preserves all committed rows with PRAGMA integrity_check=ok and 0 leaks', async () => {
    const rootDir = makeIsolatedRoot('project-hub-vs-f2-');
    const childScript = `
      import { openProjectHubStore } from ${JSON.stringify(STORE_MODULE_URL)};
      import { createSyncBridge } from ${JSON.stringify(SYNC_BRIDGE_MODULE_URL)};

      const rootDir = process.argv[1];
      const store = openProjectHubStore({ rootDir, skipPreflight: true, syncBridge: createSyncBridge() });

      const pending = store.recordTurnReceiptPending({
        source: 'dori',
        msgId: 'msg-crash-1',
        rawRevision: 'v1',
        receiptLabel: 'pending',
      });
      const draft = store.createDraft({
        projectSlug: 'memento-atlas',
        kind: 'decision',
        title: 'Survive hard SIGKILL crash in WAL mode',
        body: 'Committed draft, promotion, turn receipt, and watermark before abrupt process termination.',
        requestId: 'req-crash-draft-1',
        actor: 'dori',
      });
      const receipt = store.finalizeTurnReceipt({
        source: 'dori',
        msgId: 'msg-crash-1',
        rawRevision: 'v1',
        status: 'ok',
        draftCount: 1,
        receiptLabel: 'committed',
        itemIds: [draft.item.id],
      });
      const promoted = store.promoteItem(draft.item.id, {
        expectedVersion: 1,
        actor: 'owner',
        reason: 'Promoted right before hard crash',
        requestId: 'req-crash-promote-1',
      });
      const watermark = store.advanceSourceWatermark('dori:crash-channel', '900001');

      // Intentionally do NOT call store.close(): hold the open SQLite WAL handle until SIGKILL.
      process.stdout.write('READY:' + JSON.stringify({
        itemId: promoted.item.id,
        receiptId: receipt.id,
        pendingDuplicate: pending.duplicate,
        watermarkId: watermark.lastContiguousId,
        ledgerRev: store.getLedgerVersion(),
        dbPath: store.dbPath,
      }) + '\\n');
      process.stdin.resume();
    `;

    const child = spawn(process.execPath, ['--input-type=module', '-e', childScript, rootDir], {
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    spawnedChildren.add(child);
    assert.ok(Number.isInteger(child.pid) && child.pid > 0, 'Child process must have a valid PID');

    let stdoutBuf = '';
    let stderrBuf = '';
    let resolveReady;
    let rejectReady;
    const readyPromise = new Promise((res, rej) => {
      resolveReady = res;
      rejectReady = rej;
    });

    const exitPromise = new Promise((res, rej) => {
      child.once('error', (err) => {
        rejectReady(err);
        rej(err);
      });
      child.once('exit', (code, signal) => {
        spawnedChildren.delete(child);
        res({ code, signal });
      });
    });

    child.stdout.on('data', (chunk) => {
      stdoutBuf += chunk.toString('utf8');
      const line = stdoutBuf.split(/\r?\n/).find((entry) => entry.startsWith('READY:'));
      if (line) {
        try {
          resolveReady(JSON.parse(line.slice('READY:'.length)));
        } catch (err) {
          rejectReady(err);
        }
      }
    });
    child.stderr.on('data', (chunk) => {
      stderrBuf += chunk.toString('utf8');
    });

    let readyPayload;
    try {
      readyPayload = await withTimeout(readyPromise, 15_000, 'child WAL commit READY marker');
      const walPath = `${readyPayload.dbPath}-wal`;
      assert.equal(existsSync(walPath), true, 'Active WAL file must exist before SIGKILL');
      assert.ok(statSync(walPath).size > 0, 'Active WAL file must hold committed frames before SIGKILL');

      const killed = child.kill('SIGKILL');
      assert.equal(killed, true, 'SIGKILL delivery to child must succeed');

      const exitInfo = await withTimeout(exitPromise, 10_000, 'child process exit after SIGKILL');
      assert.ok(
        exitInfo.signal === 'SIGKILL' || (exitInfo.code !== null && exitInfo.code !== 0),
        `Expected abrupt crash termination, got code=${exitInfo.code} signal=${exitInfo.signal} stderr=${stderrBuf}`,
      );
      assert.equal(isPidAlive(child.pid), false, `Child PID ${child.pid} must not linger after SIGKILL`);
    } finally {
      if (child.exitCode === null && child.signalCode === null) {
        try { child.kill('SIGKILL'); } catch { /* already gone */ }
      }
    }

    // Reopen the exact same SQLite DB from parent process and verify full WAL recovery with 0 loss.
    const reopenedSync = createSyncBridge();
    const reopenedStore = openProjectHubStore({ rootDir, skipPreflight: true, syncBridge: reopenedSync });
    const projection = createMockMobileProjection({ persistPath: join(rootDir, 'recovered-projection.json') });
    try {
      const checkDb = new DatabaseSync(reopenedStore.dbPath, { readOnly: true });
      try {
        const integrity = checkDb.prepare('PRAGMA integrity_check').get();
        assert.equal(integrity?.integrity_check, 'ok');
      } finally {
        checkDb.close();
      }

      assert.equal(reopenedStore.getLedgerVersion(), readyPayload.ledgerRev);

      const item = reopenedStore.getItem(readyPayload.itemId);
      assert.ok(item !== null);
      assert.equal(item.projectSlug, 'memento-atlas');
      assert.equal(item.status, 'active');
      assert.equal(item.version, 2);
      assert.equal(item.title, 'Survive hard SIGKILL crash in WAL mode');

      const history = reopenedStore.getItemHistory(readyPayload.itemId);
      assert.equal(history.length, 2);
      assert.deepEqual(history.map((h) => h.action), ['create_draft', 'promote']);

      const receipt = reopenedStore.getTurnReceipt('dori', 'msg-crash-1', 'v1');
      assert.ok(receipt !== null);
      assert.equal(receipt.id, readyPayload.receiptId);
      assert.equal(receipt.status, 'ok');
      assert.equal(receipt.draftCount, 1);
      assert.deepEqual(receipt.itemIds, [readyPayload.itemId]);

      const watermark = reopenedStore.getSourceWatermark('dori:crash-channel');
      assert.ok(watermark !== null);
      assert.equal(watermark.lastContiguousId, '900001');
      assert.equal(watermark.gapHold, false);

      // Export recovered state to mock projection and scan with real leak-scanner.mjs.
      const snapshot = reopenedStore.exportExternalSnapshot();
      const applyRes = projection.applySnapshot(snapshot);
      assert.equal(applyRes.applied, true);
      assert.equal(projection.getSnapshot().ledgerRev, readyPayload.ledgerRev);
      assert.equal(projection.getProject('memento-atlas').items[0].id, readyPayload.itemId);

      const verdict = scanString(JSON.stringify(snapshot), { path: 'snapshot.json', profile: 'strict' });
      assert.deepEqual(verdict, { ok: true, hits: [] });
    } finally {
      projection.close();
      reopenedStore.close();
    }
  });
});

describe('Scenario F3: Local path & canary injection blocked fail-closed by real MA leak-scanner.mjs', () => {
  test('F3.1: direct raw snapshot injection with Windows path, canary token, email, or discord_ ID fails closed with 0 secret echo and 0 state mutation', () => {
    const rootDir = makeIsolatedRoot('project-hub-vs-f3-direct-');
    const persistPath = join(rootDir, 'projection.json');
    const projection = createMockMobileProjection({ persistPath });

    try {
      const cleanBaseline = {
        schemaVersion: 1,
        ledgerRev: 1,
        ledgerVersion: 1,
        exportedAt: '2027-01-02T00:00:00.000Z',
        projects: [{
          projectSlug: 'memento-atlas',
          displayName: 'Memento Atlas',
          items: [{
            id: 'itm_0123456789abcdef',
            projectSlug: 'memento-atlas',
            kind: 'decision',
            status: 'active',
            version: 1,
            title: 'Clean baseline item',
            body: 'No private paths or credentials.',
            ledgerRev: 1,
          }],
        }],
      };

      const applied = projection.applySnapshot(cleanBaseline);
      assert.equal(applied.applied, true);
      const baselineSnapshot = projection.getSnapshot();
      const baselineDisk = readFileSync(persistPath, 'utf8');

      // Construct synthetic canary dynamically so it never appears verbatim as a credential literal.
      const syntheticGhCanary = ['ghp', 'AaBbCcDdEeFf0123456789ZzYyXxWwVvUu'].join('_');
      const winPathLeak = 'C:\\Users\\USER\\private-folder\\notes.md';
      const emailLeak = 'owner-private@example.com';
      const discordIdLeak = 'discord_998877665544';

      const maliciousCases = [
        { label: 'windows-local-path', expectedRule: 'local-path', secretValue: winPathLeak },
        { label: 'github-canary', expectedRule: 'provider', secretValue: syntheticGhCanary },
        { label: 'email-address', expectedRule: 'email', secretValue: emailLeak },
        { label: 'discord-internal-id', expectedRule: 'internal-id', secretValue: discordIdLeak },
      ];

      for (const tc of maliciousCases) {
        const poisoned = {
          ...cleanBaseline,
          ledgerRev: 2,
          ledgerVersion: 2,
          projects: [{
            projectSlug: 'memento-atlas',
            displayName: 'Memento Atlas',
            items: [{
              ...cleanBaseline.projects[0].items[0],
              body: `Injected leak payload: ${tc.secretValue}`,
              ledgerRev: 2,
            }],
          }],
        };

        let caught = null;
        try {
          projection.applySnapshot(poisoned);
        } catch (err) {
          caught = err;
        }
        assert.ok(caught instanceof ProjectionLeakError, `Expected ProjectionLeakError for ${tc.label}`);
        assert.equal(caught.code, 'ERR_PROJECTION_LEAK');
        assert.ok(caught.rules.includes(tc.expectedRule), `Expected rule ${tc.expectedRule} in ${JSON.stringify(caught.rules)}`);
        assert.ok(caught.hitCount >= 1);

        // Error message and structured details must NEVER echo raw secret/path substrings.
        const serializedError = `${caught.message} ${JSON.stringify(caught.rules)} ${JSON.stringify(caught.hits)}`;
        assert.equal(serializedError.includes(tc.secretValue), false, `Error echoed raw leak value for ${tc.label}`);
        assert.equal(serializedError.includes('private-folder'), false);
        assert.equal(serializedError.includes('owner-private'), false);
        assert.equal(serializedError.includes('998877665544'), false);

        // Stored projection and persisted snapshot remain 100% unmutated.
        assert.deepEqual(projection.getSnapshot(), baselineSnapshot);
        assert.equal(readFileSync(persistPath, 'utf8'), baselineDisk);
      }

      const metrics = projection.getMetrics();
      assert.equal(metrics.appliedCount, 1);
      assert.equal(metrics.rejectedLeakCount, maliciousCases.length);
      assert.equal(metrics.lastLedgerRev, 1);
    } finally {
      projection.close();
    }
  });

  test('F3.2: normal store/bridge path strips Windows local paths in Tier-2 exportExternalSnapshot before reaching projection', async () => {
    const rootDir = makeIsolatedRoot('project-hub-vs-f3-tier2-');
    const persistPath = join(rootDir, 'projection.json');
    const syncBridge = createSyncBridge();
    const store = openProjectHubStore({ rootDir, skipPreflight: true, syncBridge });
    const projection = createMockMobileProjection({ persistPath });
    const bridge = createVerticalSliceBridge({
      store,
      syncBridge,
      projection,
      cloudSyncEnabled: true,
    });

    try {
      const turn = await bridge.ingestChatTurn({
        source: 'dori',
        msgId: 'msg-f3-1',
        rawRevision: 'v1',
        requestId: 'req-f3-path-body',
        kind: 'direction',
        title: 'Sanitize Windows paths in mobile projection export',
        body: 'Checked C:\\Users\\USER\\work\\doc.md and C:/Users/USER/orca/projects/memento-atlas/notes.md before promoting.',
        projectHint: 'memento-atlas',
        cwd: 'C:/Users/USER/orca/projects/memento-atlas',
        actor: 'dori',
      });

      const promoted = await bridge.promoteOnPc({
        itemId: turn.item.id,
        expectedVersion: 1,
        actor: 'owner',
        reason: 'Verify Tier-2 path stripping',
      });
      assert.equal(promoted.item.status, 'active');

      const snapshot = projection.getSnapshot();
      assert.ok(snapshot !== null);
      assert.equal(snapshot.ledgerRev, store.getLedgerVersion());
      assert.equal(projection.getMetrics().rejectedLeakCount, 0);

      const snapshotJson = JSON.stringify(snapshot);
      const diskJson = readFileSync(persistPath, 'utf8');
      for (const rawJson of [snapshotJson, diskJson]) {
        assert.equal(rawJson.includes('C:\\\\Users'), false);
        assert.equal(rawJson.includes('C:/Users'), false);
        assert.equal(rawJson.includes('work\\\\doc.md'), false);
        assert.equal(rawJson.includes('orca/projects'), false);
        assert.equal(rawJson.includes('[REDACTED_PATH]'), true);
      }

      const verdict = scanString(snapshotJson, { path: 'snapshot.json', profile: 'strict' });
      assert.deepEqual(verdict, { ok: true, hits: [] });
    } finally {
      bridge.detach();
      projection.close();
      store.close();
    }
  });

  test('F3.3: projection leak error during bridge sync is isolated without rolling back local SQLite commit', async () => {
    const rootDir = makeIsolatedRoot('project-hub-vs-f3-iso-');
    const syncBridge = createSyncBridge();
    const store = openProjectHubStore({ rootDir, skipPreflight: true, syncBridge });
    const rejectingProjection = createMockMobileProjection({
      leakScanner: () => ({ ok: false, hits: [{ rule: 'synthetic-policy', path: '$', redacted: 'len:10 hash:0123456789ab' }] }),
    });
    const bridge = createVerticalSliceBridge({
      store,
      syncBridge,
      projection: rejectingProjection,
      cloudSyncEnabled: true,
    });

    try {
      const res = await bridge.ingestChatTurn({
        source: 'dori',
        msgId: 'msg-f3-iso-1',
        rawRevision: 'v1',
        requestId: 'req-f3-iso-1',
        kind: 'idea',
        title: 'Local SQLite commit survives remote projection rejection',
        body: 'Sync error is surfaced cleanly without reverting canonical ledger.',
        projectHint: 'memento-atlas',
        actor: 'dori',
      });
      assert.equal(res.item.status, 'draft');
      assert.equal(res.syncResult?.ok, false);
      assert.equal(res.syncResult?.error?.code, 'ERR_PROJECTION_LEAK');
      assert.ok(store.getItem(res.item.id) !== null);
      assert.equal(rejectingProjection.getSnapshot(), null);
      assert.ok(rejectingProjection.getMetrics().rejectedLeakCount >= 1);
    } finally {
      bridge.detach();
      rejectingProjection.close();
      store.close();
    }
  });
});

describe('Invariant checks: frozen roadmap-schema.mjs, live registry.json unchanged, live project-hub absent', () => {
  test('INV: roadmap-schema.mjs SHA-256 matches frozen hash, live registry.json unchanged, live project-hub dirs absent', () => {
    assert.equal(sha256File(ROADMAP_SCHEMA_PATH), EXPECTED_ROADMAP_SCHEMA_SHA256);
    if (initialRegistryHash !== null) {
      assert.equal(sha256File(LIVE_REGISTRY_PATH), initialRegistryHash);
    }
    assert.equal(existsSync(LIVE_AGENT_PROJECT_HUB), initialAgentHubExists);
    assert.equal(existsSync(STABLE_PRIVATE_HUB_ROOT), initialStableHubExists);
    assert.equal(existsSync(STABLE_HUB_DB_PATH) ? sha256File(STABLE_HUB_DB_PATH) : null, initialStableHubDbHash);
  });
});
