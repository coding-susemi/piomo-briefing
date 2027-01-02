import './helpers/refuse-live-writes.mjs';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, describe, test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { PROJECT_ID } from '../src/board-ledger.mjs';
import { parseBoardRoute } from '../src/board-routes.mjs';
import {
  CANONICAL_PROJECTS, classifyProject, getCanonicalProject,
  privateCwd, reconcileSourceRows, UNCLASSIFIED_SLUG,
} from '../src/project-hub/identity.mjs';
import {
  assertExternalClean, RedactionError, sanitizeExternalPayload,
  scanExternalPayload, validateLocalPayload,
} from '../src/project-hub/redaction.mjs';
import {
  discoverRoadmapLinks, loadRoadmapLinks, saveRoadmapLinks,
} from '../src/project-hub/roadmap-links.mjs';
import {
  DEFAULT_PRIVATE_HUB_ROOT, ENTITY_KINDS, ProjectHubError,
  resolvePrivateHubRoot, runNodeSqlitePreflight, STABLE_PRIVATE_HUB_ROOT,
} from '../src/project-hub/schema.mjs';
import { openProjectHubStore } from '../src/project-hub/store.mjs';
import {
  clearSyncRuntime, createSyncBridge, getSyncStatus, isCloudSyncEnabled,
  registerSyncRuntime, setCloudSyncEnabled, SyncBridgeError, whenSyncIdle,
} from '../src/project-hub/sync-bridge.mjs';
import { scanJson, scanString } from '../../memento-atlas/portal/guard/leak-scanner.mjs';

const ROADMAP_SCHEMA_PATH = 'C:/Users/USER/orca/projects/piomo-briefing/src/roadmap-schema.mjs';
const EXPECTED_ROADMAP_SCHEMA_SHA256 = 'df4b4d71b0e7a0a434bbb757faeeb55ed63f256992a448924634072bd9a4e375';
const LIVE_BRIEFING_STATE = 'C:/Users/USER/.omo-stable-500/home/.omo/agent/briefing/state';
const LIVE_REGISTRY_PATH = join(LIVE_BRIEFING_STATE, 'board-v1', 'registry.json');
const LIVE_ROADMAPS_DIR = join(LIVE_BRIEFING_STATE, 'roadmaps');

const sha256File = (filePath) => createHash('sha256').update(readFileSync(filePath)).digest('hex');
const initialRegistryHash = existsSync(LIVE_REGISTRY_PATH) ? sha256File(LIVE_REGISTRY_PATH) : null;
const liveHubExistedInitially = existsSync(STABLE_PRIVATE_HUB_ROOT);

const createdTempDirs = [];
function makeIsolatedRoot(prefix = 'project-hub-core-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  createdTempDirs.push(dir);
  return dir;
}

function listAllFilesRecursive(dir, out = []) {
  if (!existsSync(dir)) return out;
  for (const ent of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, ent.name);
    if (ent.isDirectory()) listAllFilesRecursive(full, out);
    else out.push(ent.name);
  }
  return out;
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function snapshotDbState(dbPath) {
  const ro = new DatabaseSync(dbPath, { readOnly: true });
  try {
    return {
      meta: ro.prepare('SELECT key, value FROM meta ORDER BY key ASC').all(),
      projects: ro.prepare('SELECT * FROM projects ORDER BY project_slug ASC').all(),
      items: ro.prepare('SELECT * FROM items ORDER BY id ASC').all(),
      itemHistory: ro.prepare('SELECT * FROM item_history ORDER BY seq ASC').all(),
      tombstones: ro.prepare('SELECT * FROM tombstones ORDER BY id ASC').all(),
      turnReceipts: ro.prepare('SELECT * FROM turn_receipts ORDER BY id ASC').all(),
      sourceWatermarks: ro.prepare('SELECT * FROM source_watermarks ORDER BY source ASC').all(),
    };
  } finally {
    ro.close();
  }
}

after(() => {
  clearSyncRuntime();
  setCloudSyncEnabled(false);
  for (const dir of createdTempDirs) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('W1A preflight gate (node >= 24 + isolated WAL smoke)', () => {
  test('passes on live Node 24 runtime and leaves zero target DB files', async () => {
    const result = await runNodeSqlitePreflight();
    assert.equal(result.ok, true);
    assert.equal(result.status, 'PASS');
    assert.equal(result.walMode, 'wal');
    assert.equal(result.smokePassed, true);
    assert.equal(result.dbCreated, false);
  });

  test('returns HOLD with dbCreated=false on Node < 24 or sqlite loader failure and creates zero DB files', async () => {
    const oldNode = await runNodeSqlitePreflight({ nodeVersion: 'v22.14.0' });
    assert.equal(oldNode.ok, false);
    assert.equal(oldNode.status, 'HOLD');
    assert.equal(oldNode.dbCreated, false);

    const missingSqlite = await runNodeSqlitePreflight({
      sqliteLoader: async () => { throw new Error('ERR_UNKNOWN_BUILTIN_MODULE: node:sqlite'); },
    });
    assert.equal(missingSqlite.ok, false);
    assert.equal(missingSqlite.status, 'HOLD');
    assert.equal(missingSqlite.dbCreated, false);

    const parent = makeIsolatedRoot('project-hub-hold-');
    const targetRoot = join(parent, 'should-not-exist');
    assert.throws(
      () => openProjectHubStore({ rootDir: targetRoot, preflightOptions: { nodeVersion: 'v20.11.0' } }),
      (err) => err instanceof ProjectHubError && err.code === 'ERR_PREFLIGHT_HOLD' && err.details?.status === 'HOLD' && err.details?.dbCreated === false,
    );
    assert.equal(existsSync(targetRoot), false);
  });
});

describe('Canonical single-writer SQLite ledger & direct sync-bridge commit hook', () => {
  test('creates draft across 4 kinds, promotes/holds/discards with monotonic ledgerRev and invokes default triggerSync', async () => {
    const rootDir = makeIsolatedRoot();
    const calls = [];
    setCloudSyncEnabled(true);
    registerSyncRuntime(async (payload) => {
      calls.push(payload);
      return { ok: true, syncedLedgerVersion: payload.ledgerVersion };
    });

    const store = openProjectHubStore({ rootDir });
    try {
      assert.equal(store.getLedgerVersion(), 0);

      // Verify all 4 entity kinds work cleanly
      const createdIds = [];
      for (const kind of ENTITY_KINDS) {
        const res = store.createDraft({
          projectSlug: 'memento-atlas',
          kind,
          title: `Sample ${kind} title`,
          body: `Body for ${kind}`,
          sourceRef: `dori:turn-1:${kind}`,
          requestId: `req-create-${kind}`,
        });
        assert.equal(res.duplicate, false);
        assert.equal(res.item.status, 'draft');
        assert.equal(res.item.version, 1);
        assert.equal(res.item.projectSlug, 'memento-atlas');
        createdIds.push(res.item.id);
      }
      assert.equal(store.getLedgerVersion(), 4);

      // Idempotent requestId replay returns prior item without bumping ledgerRev
      const replay = store.createDraft({
        projectSlug: 'memento-atlas',
        kind: 'roadmap',
        title: 'Sample roadmap title',
        body: 'Body for roadmap',
        sourceRef: 'dori:turn-1:roadmap',
        requestId: 'req-create-roadmap',
      });
      assert.equal(replay.duplicate, true);
      assert.equal(replay.item.id, createdIds[0]);
      assert.equal(store.getLedgerVersion(), 4);

      // Same requestId with different payload is rejected
      assert.throws(
        () => store.createDraft({
          projectSlug: 'memento-atlas',
          kind: 'roadmap',
          title: 'Tampered title',
          body: 'Different body',
          requestId: 'req-create-roadmap',
        }),
        (err) => err instanceof ProjectHubError && err.code === 'ERR_REQUEST_CONFLICT',
      );

      // Promote -> active, Hold -> held, Discard -> discarded + tombstone
      const promoted = store.promoteItem(createdIds[0], { expectedVersion: 1, reason: 'Owner approved', requestId: 'req-promote-1' });
      assert.equal(promoted.item.status, 'active');
      assert.equal(promoted.item.version, 2);
      assert.equal(promoted.ledgerRev, 5);

      const held = store.holdItem(createdIds[0], { expectedVersion: 2, reason: 'Wait for Wave 2' });
      assert.equal(held.item.status, 'held');
      assert.equal(held.item.version, 3);
      assert.equal(held.ledgerRev, 6);

      const discarded = store.discardItem(createdIds[0], { expectedVersion: 3, reason: 'Superseded by v2' });
      assert.equal(discarded.item.status, 'discarded');
      assert.equal(discarded.item.version, 4);
      assert.ok(discarded.item.tombstonedAt);
      assert.equal(discarded.item.tombstoneReason, 'Superseded by v2');
      assert.equal(store.isTombstoned(discarded.item.contentFingerprint), true);
      assert.equal(store.isTombstoned('dori:turn-1:roadmap'), true);

      // Tombstoned content cannot resurrect on re-intake
      assert.throws(
        () => store.createDraft({
          projectSlug: 'memento-atlas',
          kind: 'roadmap',
          title: 'Sample roadmap title',
          body: 'Body for roadmap',
        }),
        (err) => err instanceof ProjectHubError && err.code === 'ERR_TOMBSTONED',
      );

      // History tracks every transition
      const history = store.getItemHistory(createdIds[0]);
      assert.deepEqual(history.map((h) => h.action), ['create_draft', 'promote', 'hold', 'discard']);

      await whenSyncIdle();
      assert.ok(calls.length >= 1);
      assert.equal(calls[0].reason, 'ledger_commit');
      assert.equal(calls.at(-1).ledgerVersion, 7);
      assert.equal(getSyncStatus().lastSyncedLedgerVersion, 7);
    } finally {
      store.close();
      clearSyncRuntime();
      setCloudSyncEnabled(false);
    }
  });

  test('rejects stale expectedVersion with ERR_CONFLICT without mutating state', () => {
    const rootDir = makeIsolatedRoot();
    const bridge = createSyncBridge();
    const store = openProjectHubStore({ rootDir, syncBridge: bridge });
    try {
      const { item } = store.createDraft({
        projectSlug: 'piomo-briefing',
        kind: 'direction',
        title: 'Keep shell under 1,050,000 bytes',
      });
      const promoted = store.promoteItem(item.id, { expectedVersion: 1 });
      assert.equal(promoted.item.version, 2);
      const revBefore = store.getLedgerVersion();

      assert.throws(
        () => store.holdItem(item.id, { expectedVersion: 1, reason: 'stale client' }),
        (err) => err instanceof ProjectHubError && err.code === 'ERR_CONFLICT'
          && err.details?.expectedVersion === 1 && err.details?.actualVersion === 2,
      );
      assert.equal(store.getItem(item.id).status, 'active');
      assert.equal(store.getItem(item.id).version, 2);
      assert.equal(store.getLedgerVersion(), revBefore);
    } finally {
      store.close();
    }
  });

  test('paginates deterministically with opaque cursors even when timestamps collide', () => {
    const rootDir = makeIsolatedRoot();
    const fixedClock = () => '2027-01-02T03:00:00.000Z';
    const store = openProjectHubStore({ rootDir, syncBridge: createSyncBridge(), now: fixedClock });
    try {
      const created = new Set();
      for (let i = 0; i < 11; i++) {
        const { item } = store.createDraft({
          projectSlug: 'piomo-briefing',
          kind: 'idea',
          title: `Paginated item ${i}`,
        });
        created.add(item.id);
      }

      const seen = [];
      let cursor = null;
      let pages = 0;
      do {
        const page = store.listProjectItems('piomo-briefing', { cursor, limit: 4 });
        seen.push(...page.items.map((it) => it.id));
        cursor = page.nextCursor;
        pages++;
      } while (cursor !== null);

      assert.equal(pages, 3);
      assert.equal(seen.length, 11);
      assert.equal(new Set(seen).size, 11);
      for (const id of created) assert.ok(seen.includes(id));
    } finally {
      store.close();
    }
  });
});

describe('Two-tier redaction: local fail-closed secrets, 40-char SHA preservation, and MA leak-scanner 0 leaks', () => {
  const SECRET_CASES = [
    ['github-pat', 'Use token ghp_1234567890abcdef1234567890abcdef1234 for push'],
    ['openai-sk', 'Key sk-proj-abcdef1234567890abcdef1234567890'],
    ['aws-key', 'AKIAIOSFODNN7EXAMPLE'],
    ['jwt', 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U'],
    ['bearer', 'Authorization: Bearer AbCdEf1234567890GhIjKlMnOpQr'],
    ['pem-key', '-----BEGIN RSA PRIVATE KEY-----\nMIIEpAIBAAKCAQEA\n-----END RSA PRIVATE KEY-----'],
    ['discord-token', 'MTIzNDU2Nzg5MDEyMzQ1Njc4OTAxMg.GhIjKl.MnOpQrStUvWxYz0123456789abcdef'],
    ['mcp-endpoint', 'https://example.com/mcp-supersecrettoken12345'],
    ['query-token', 'https://example.com/hook?api_key=superSecretValue999'],
    ['assigned-secret', 'password=mySuperSecretPassword123'],
    ['percent-encoded', 'prefix %73%6b%2d%70%72%6f%6a%2d%61%62%63%64%65%66%31%32%33%34%35%36%37%38%39%30'],
  ];

  test('Tier 1 rejects every secret class fail-closed with ERR_SECRET_REDACTION and writes 0 rows', () => {
    const rootDir = makeIsolatedRoot();
    const store = openProjectHubStore({ rootDir, syncBridge: createSyncBridge() });
    try {
      for (const [label, secretText] of SECRET_CASES) {
        assert.throws(
          () => store.createDraft({
            projectSlug: 'memento-atlas',
            kind: 'decision',
            title: `Secret case ${label}`,
            body: secretText,
          }),
          (err) => err instanceof RedactionError && err.code === 'ERR_SECRET_REDACTION',
          `Expected Tier 1 rejection for ${label}`,
        );
      }
      assert.equal(store.getSummary().totalItems, 0);
      assert.equal(store.getLedgerVersion(), 0);
    } finally {
      store.close();
    }
  });

  test('Tier 1 preserves 40-char git commit SHAs locally while Tier 2 passes real MA leak-scanner with 0 hits', () => {
    const gitSha = '9f86d081884c7d659a2feaa0c55ad015a3bf4f1b';
    const localPayload = {
      title: `Verify commit ${gitSha}`,
      body: `Checked C:\\Users\\USER\\orca\\projects\\memento-atlas\\src\\app.mjs and /Users/dev/project at http://localhost:8080 by owner@example.com on commit ${gitSha}`,
    };
    assert.deepEqual(validateLocalPayload(localPayload), localPayload);

    const rootDir = makeIsolatedRoot();
    const store = openProjectHubStore({ rootDir, syncBridge: createSyncBridge() });
    try {
      const { item } = store.createDraft({
        projectSlug: 'memento-atlas',
        kind: 'decision',
        title: localPayload.title,
        body: localPayload.body,
        sourceRef: 'discord:123456789012345678#0',
      });
      // Local SQLite preserves 40-char git SHA intact
      assert.ok(store.getItem(item.id).title.includes(gitSha));
      assert.ok(store.getItem(item.id).body.includes(gitSha));

      // External projection strips local paths, emails, localhost, internal IDs, and 32+ hex
      const externalSnapshot = store.exportExternalSnapshot();
      const internalScan = scanExternalPayload(externalSnapshot);
      assert.equal(internalScan.ok, true, JSON.stringify(internalScan.hits));

      const realJsonScan = scanJson(externalSnapshot, { path: 'project-hub/snapshot.json' });
      assert.equal(realJsonScan.ok, true, JSON.stringify(realJsonScan.hits));

      const realStringScan = scanString(JSON.stringify(externalSnapshot), { path: 'project-hub/snapshot.json' });
      assert.equal(realStringScan.ok, true, JSON.stringify(realStringScan.hits));

      // Direct sanitizeExternalPayload also redacts mixed secrets/paths/PII cleanly
      const sanitized = sanitizeExternalPayload({
        note: 'File C:\\Users\\USER\\secret.txt, /home/alice/key, owner@example.com, token=topsecret999, sk-proj-abcdef1234567890abcdef1234567890',
        source_ref: 'discord:123456789012345678',
        canonicalProjectId: getCanonicalProject('memento-atlas').canonicalProjectId,
      });
      assert.equal('source_ref' in sanitized, false);
      assert.equal('canonicalProjectId' in sanitized, false);
      assert.equal(scanJson(sanitized, { path: 'external.json' }).ok, true);

      // assertExternalClean fails closed on unredacted local path
      assert.throws(
        () => assertExternalClean({ body: 'C:\\Users\\USER\\orca\\projects\\memento-atlas' }),
        (err) => err instanceof RedactionError && err.code === 'ERR_EXTERNAL_LEAK',
      );
    } finally {
      store.close();
    }
  });
});

describe('sync-bridge: Gate A default, remote fault isolation, monotonic guard, single-flight coalescing', () => {
  test('defaults to cloudSyncEnabled=false producing 0 remote calls', async () => {
    assert.equal(isCloudSyncEnabled(), false);
    const bridge = createSyncBridge();
    let remoteInvocations = 0;
    bridge.registerSyncRuntime(async () => { remoteInvocations++; return { ok: true }; });

    const rootDir = makeIsolatedRoot();
    const store = openProjectHubStore({ rootDir, syncBridge: bridge });
    try {
      store.createDraft({ projectSlug: 'memento-atlas', kind: 'idea', title: 'Offline local draft' });
      const manual = await bridge.triggerSync('manual_api', { ledgerVersion: store.getLedgerVersion() });
      assert.equal(manual.ok, true);
      assert.equal(manual.skipped, true);
      assert.equal(manual.reason, 'cloud_sync_disabled');
      assert.equal(remoteInvocations, 0);
      assert.equal(bridge.getSyncStatus().remoteCalls, 0);
    } finally {
      store.close();
    }
  });

  test('isolates throwing remote handler + ADC expiry without breaking local SQLite commit', async () => {
    const bridge = createSyncBridge();
    bridge.setCloudSyncEnabled(true);
    bridge.registerSyncRuntime(async () => {
      const err = new Error('ERR_ADC_EXPIRED: Google Application Default Credentials expired');
      err.code = 'ERR_ADC_EXPIRED';
      throw err;
    });

    const rootDir = makeIsolatedRoot();
    const store = openProjectHubStore({ rootDir, syncBridge: bridge });
    try {
      const { item, ledgerRev } = store.createDraft({
        projectSlug: 'piomo-briefing',
        kind: 'direction',
        title: 'Local commit must survive remote crash',
      });
      const syncResult = await store.getLastSyncPromise();
      assert.equal(syncResult.ok, false);
      assert.equal(syncResult.adcExpired, true);
      assert.equal(bridge.getSyncStatus().adcExpired, true);
      assert.equal(bridge.getSyncStatus().lastError?.code, 'ERR_ADC_EXPIRED');

      // Local SQLite commit succeeded and is durable
      assert.equal(store.getItem(item.id)?.title, 'Local commit must survive remote crash');
      assert.equal(store.getLedgerVersion(), ledgerRev);
    } finally {
      store.close();
    }
  });

  test('blocks stale ledger_version and coalesces overlapping triggers into single-flight mutex', async () => {
    const bridge = createSyncBridge();
    bridge.setCloudSyncEnabled(true);

    const firstGate = deferred();
    const secondGate = deferred();
    const started = [];
    let callIndex = 0;

    bridge.registerSyncRuntime(async ({ reason, ledgerVersion }) => {
      const idx = ++callIndex;
      started.push({ idx, reason, ledgerVersion });
      if (idx === 1) await firstGate.promise;
      if (idx === 2) await secondGate.promise;
      return { ok: true, syncedLedgerVersion: ledgerVersion };
    });

    // Fire rev 1 (starts flight 1), then 4 overlapping calls while flight 1 is paused
    const p1 = bridge.triggerSync('ledger_commit', { ledgerVersion: 1 });
    const p2 = bridge.triggerSync('ledger_commit', { ledgerVersion: 2 });
    const p3 = bridge.triggerSync('dori_turn', { ledgerVersion: 5 });
    const p4 = bridge.triggerSync('ledger_commit', { ledgerVersion: 3 }); // must not downgrade pending rev 5
    const p5 = bridge.triggerSync('manual_api', { ledgerVersion: 5 });

    assert.equal(bridge.getSyncStatus().activeFlights, 1);
    assert.equal(bridge.getSyncStatus().hasPendingRerun, true);

    firstGate.resolve();
    const r1 = await p1;
    assert.equal(r1.ok, true);
    assert.equal(r1.ledgerVersion, 1);

    secondGate.resolve();
    const [r2, r3, r4, r5] = await Promise.all([p2, p3, p4, p5]);
    assert.equal(r2.ok, true);
    assert.equal(r3.ledgerVersion, 5);
    assert.equal(r4.ledgerVersion, 5);
    assert.equal(r5.ledgerVersion, 5);

    const status = bridge.getSyncStatus();
    assert.equal(status.maxObservedConcurrency, 1);
    assert.equal(status.remoteCalls, 2); // flight 1 (rev 1) + ONE coalesced rerun (rev 5)
    assert.equal(status.lastSyncedLedgerVersion, 5);
    assert.deepEqual(started.map((s) => s.ledgerVersion), [1, 5]);

    // Stale ledger_version < 5 is blocked without calling remote
    const stale = await bridge.triggerSync('ledger_commit', { ledgerVersion: 3 });
    assert.equal(stale.ok, false);
    assert.equal(stale.rejected, 'stale_ledger_version');
    assert.equal(bridge.getSyncStatus().remoteCalls, 2);
    assert.equal(bridge.getSyncStatus().blockedStaleCount, 1);

    // Equal ledger_version === 5 is permitted (e.g. server_startup/manual_api pull)
    const equal = await bridge.triggerSync('server_startup', { ledgerVersion: 5 });
    assert.equal(equal.ok, true);
    assert.equal(bridge.getSyncStatus().remoteCalls, 3);

    // Invalid trigger reason is rejected synchronously
    assert.throws(
      () => bridge.triggerSync('cron_poll', { ledgerVersion: 6 }),
      (err) => err instanceof SyncBridgeError && err.code === 'ERR_INVALID_TRIGGER_REASON',
    );
  });

  test('blocks stale queued pending trigger and skips pending trigger if cloudSync is disabled mid-flight', async () => {
    // Case A: flight 1 advances syncedLedgerVersion to 10 while pending trigger holds rev 4
    const bridgeA = createSyncBridge();
    bridgeA.setCloudSyncEnabled(true);
    const gateA = deferred();
    let callsA = 0;
    bridgeA.registerSyncRuntime(async () => {
      callsA++;
      await gateA.promise;
      return { ok: true, syncedLedgerVersion: 10 };
    });
    const f1 = bridgeA.triggerSync('ledger_commit', { ledgerVersion: 2 });
    const f2 = bridgeA.triggerSync('ledger_commit', { ledgerVersion: 4 });
    gateA.resolve();
    const [res1, res2] = await Promise.all([f1, f2]);
    assert.equal(res1.ok, true);
    assert.equal(res2.ok, false);
    assert.equal(res2.rejected, 'stale_ledger_version');
    assert.equal(callsA, 1);

    // Case B: cloudSyncEnabled switched to false while flight 1 is awaiting
    const bridgeB = createSyncBridge();
    bridgeB.setCloudSyncEnabled(true);
    const gateB = deferred();
    let callsB = 0;
    bridgeB.registerSyncRuntime(async ({ ledgerVersion }) => {
      callsB++;
      await gateB.promise;
      return { ok: true, syncedLedgerVersion: ledgerVersion };
    });
    const g1 = bridgeB.triggerSync('ledger_commit', { ledgerVersion: 1 });
    const g2 = bridgeB.triggerSync('ledger_commit', { ledgerVersion: 2 });
    bridgeB.setCloudSyncEnabled(false);
    gateB.resolve();
    const [gr1, gr2] = await Promise.all([g1, g2]);
    assert.equal(gr1.ok, true);
    assert.equal(gr2.skipped, true);
    assert.equal(gr2.reason, 'cloud_sync_disabled');
    assert.equal(callsB, 1);
  });
});

describe('Identity, 기타 작업 quarantine, 8 roadmap links, and 178-row conservation accounting', () => {
  test('defines 19 canonical slugs with deterministic PROJECT_ID compatible with board-routes', () => {
    assert.equal(CANONICAL_PROJECTS.length, 19);
    const ids = new Set();
    for (const project of CANONICAL_PROJECTS) {
      assert.match(project.canonicalProjectId, PROJECT_ID);
      const parsedRoute = parseBoardRoute(`/p/${project.canonicalProjectId}`);
      assert.deepEqual(parsedRoute, { kind: 'project', projectId: project.canonicalProjectId });
      ids.add(project.canonicalProjectId);
    }
    assert.equal(ids.size, 19);

    // privateCwd normalization & zero raw path leakage
    const a = privateCwd('C:\\Users\\USER\\orca\\projects\\memento-atlas');
    const b = privateCwd('c:/users/user/orca/projects/memento-atlas/');
    assert.deepEqual(a, b);
    assert.equal(a.alias, 'memento-atlas');
    assert.equal(a.hash.length, 64);
    assert.equal(a.token.startsWith('/cwd/'), true);
    assert.equal(JSON.stringify(a).includes('Users'), false);
  });

  test('quarantines 기타 작업 to unclassified with 0 false attribution and allows relink once', () => {
    const inputs = [
      { name: '기타 작업' },
      { name: '%EA%B8%B0%ED%83%80%20%EC%9E%91%EC%97%85' },
      { cwd: 'C:\\Users\\USER\\orca\\projects\\기타 작업' },
      { cwd: 'C:/Users/USER/orca/projects/기타 작업/memento-atlas-notes' },
    ];
    for (const input of inputs) {
      const res = classifyProject(input);
      assert.equal(res.projectSlug, UNCLASSIFIED_SLUG);
      assert.equal(res.bucket, 'quarantined');
    }

    const rootDir = makeIsolatedRoot();
    const store = openProjectHubStore({ rootDir, syncBridge: createSyncBridge() });
    try {
      const { item } = store.createDraft({
        cwd: 'C:\\Users\\USER\\orca\\projects\\기타 작업',
        kind: 'idea',
        title: 'Scratchpad architecture idea',
      });
      assert.equal(item.projectSlug, UNCLASSIFIED_SLUG);
      assert.equal(store.listUnclassified().items.length, 1);

      // Relink once from unclassified -> memento-atlas
      const relinked = store.relinkUnclassified(item.id, 'memento-atlas', { expectedVersion: 1, reason: 'Owner confirmed' });
      assert.equal(relinked.item.projectSlug, 'memento-atlas');
      assert.equal(relinked.item.canonicalProjectId, getCanonicalProject('memento-atlas').canonicalProjectId);
      assert.equal(relinked.item.version, 2);

      // Second relink fails because projectSlug is immutable once non-unclassified
      assert.throws(
        () => store.relinkUnclassified(item.id, 'piomo-briefing', { expectedVersion: 2 }),
        (err) => err instanceof ProjectHubError && err.code === 'ERR_IMMUTABLE_SLUG',
      );
    } finally {
      store.close();
    }
  });

  test('reconciles 178-row baseline, live registry, and synthetic deleted/invalid rows with exact conservation', () => {
    assert.equal(existsSync(LIVE_REGISTRY_PATH), true);
    const liveReg = JSON.parse(readFileSync(LIVE_REGISTRY_PATH, 'utf8'));

    // Exact 178-row snapshot from plan baseline (read-only slice)
    const slice178 = liveReg.projects.slice(0, 178);
    const acc178 = reconcileSourceRows(slice178);
    assert.equal(acc178.total_rows_read, 178);
    assert.equal(acc178.quarantined, 70); // 70x 기타 작업 -> unclassified
    assert.equal(acc178.mapped, 108);
    assert.equal(acc178.excluded, 0);
    assert.equal(acc178.mapped + acc178.quarantined + acc178.excluded, acc178.total_rows_read);

    // Live current registry (read-only)
    const accLive = reconcileSourceRows(liveReg.projects);
    assert.equal(accLive.mapped + accLive.quarantined + accLive.excluded, accLive.total_rows_read);
    assert.equal(accLive.total_rows_read, liveReg.projects.length);

    // Adversarial dataset with deleted + invalid rows
    const mixed = reconcileSourceRows([
      { projectId: 'prj_1', name: 'memento-atlas', deleted: false },
      { projectId: 'prj_2', name: '기타 작업', deleted: false },
      { projectId: 'prj_3', name: 'piomo-briefing', deleted: true },
      { projectId: 'prj_4', name: '   ', deleted: false },
      null,
    ]);
    assert.equal(mixed.mapped, 1);
    assert.equal(mixed.quarantined, 1);
    assert.equal(mixed.excluded, 3);
    assert.equal(mixed.mapped + mixed.quarantined + mixed.excluded, 5);
  });

  test('discovers and validates all 8 live roadmaps read-only and saves non-leaking roadmap-links.json', () => {
    assert.equal(existsSync(LIVE_ROADMAPS_DIR), true);
    const linksDoc = discoverRoadmapLinks({ roadmapsDir: LIVE_ROADMAPS_DIR });
    assert.equal(linksDoc.count, 8);
    assert.equal(linksDoc.links.length, 8);
    for (const link of linksDoc.links) {
      assert.equal(link.schemaValid, true);
      assert.ok(getCanonicalProject(link.projectSlug));
      assert.equal(link.canonicalProjectId, getCanonicalProject(link.projectSlug).canonicalProjectId);
      assert.equal(JSON.stringify(link).includes('C:'), false);
    }

    const hubRoot = makeIsolatedRoot('project-hub-links-');
    const savedPath = saveRoadmapLinks(hubRoot, linksDoc);
    assert.equal(existsSync(savedPath), true);
    const loaded = loadRoadmapLinks(hubRoot);
    assert.deepEqual(loaded, linksDoc);
    assert.equal(listAllFilesRecursive(hubRoot).filter((f) => f.includes('.stale-')).length, 0);
  });
});

describe('100 parallel WAL writes, T3 turn_receipts/source_watermarks, and immutability invariants', () => {
  test('commits 100 parallel writes across concurrent WAL handles with 0 .stale-* files', async () => {
    const rootDir = makeIsolatedRoot('project-hub-100-');
    const bridge = createSyncBridge();
    const handles = Array.from({ length: 4 }, () => openProjectHubStore({ rootDir, skipPreflight: true, syncBridge: bridge }));
    try {
      const results = await Promise.all(
        Array.from({ length: 100 }, (_, index) => Promise.resolve().then(() => {
          const handle = handles[index % handles.length];
          return handle.createDraft({
            projectSlug: index % 2 === 0 ? 'memento-atlas' : 'piomo-briefing',
            kind: ENTITY_KINDS[index % ENTITY_KINDS.length],
            title: `Parallel draft #${index}`,
            body: `Concurrent payload ${index}`,
          });
        })),
      );

      assert.equal(results.length, 100);
      const revs = results.map((r) => r.ledgerRev).sort((a, b) => a - b);
      assert.equal(revs[0], 1);
      assert.equal(revs.at(-1), 100);
      assert.equal(new Set(revs).size, 100);

      const files = listAllFilesRecursive(rootDir);
      assert.equal(files.filter((name) => name.includes('.stale-')).length, 0);
    } finally {
      for (const h of handles) h.close();
    }

    // Reopen to confirm durable persistence across close/reopen
    const reopened = openProjectHubStore({ rootDir, skipPreflight: true, syncBridge: bridge });
    try {
      assert.equal(reopened.getSummary().totalItems, 100);
      assert.equal(reopened.getLedgerVersion(), 100);
    } finally {
      reopened.close();
    }
  });

  test('round-trips turn_receipts and source_watermarks with GAP_HOLD enforcement', () => {
    const rootDir = makeIsolatedRoot('project-hub-t3-');
    const store = openProjectHubStore({ rootDir, syncBridge: createSyncBridge() });
    try {
      const p1 = store.recordTurnReceiptPending({
        source: 'dori:home',
        msgId: '1320000000000000001',
        rawRevision: 'v1',
        receiptLabel: 'pending',
      });
      assert.equal(p1.duplicate, false);
      assert.equal(p1.receipt.status, 'pending');

      const dup = store.recordTurnReceiptPending({
        source: 'dori:home',
        msgId: '1320000000000000001',
        rawRevision: 'v1',
      });
      assert.equal(dup.duplicate, true);
      assert.equal(dup.receipt.id, p1.receipt.id);

      const done = store.finalizeTurnReceipt({
        source: 'dori:home',
        msgId: '1320000000000000001',
        rawRevision: 'v1',
        status: 'ok',
        draftCount: 2,
        receiptLabel: '초안 2건',
        itemIds: ['itm_aaaaaaaaaaaaaaaa', 'itm_bbbbbbbbbbbbbbbb'],
      });
      assert.equal(done.status, 'ok');
      assert.equal(done.draftCount, 2);
      assert.deepEqual(done.itemIds, ['itm_aaaaaaaaaaaaaaaa', 'itm_bbbbbbbbbbbbbbbb']);
      assert.deepEqual(store.getTurnReceipt('dori:home', '1320000000000000001', 'v1'), done);

      // Numeric snowflake watermark ordering (999... < 1000...)
      const w1 = store.advanceSourceWatermark('dori:home', '999999999999999999');
      assert.equal(w1.lastContiguousId, '999999999999999999');
      const w2 = store.advanceSourceWatermark('dori:home', '1000000000000000000', { expectedPreviousId: '999999999999999999' });
      assert.equal(w2.lastContiguousId, '1000000000000000000');

      // Backward regression rejected
      assert.throws(
        () => store.advanceSourceWatermark('dori:home', '999999999999999999'),
        (err) => err instanceof ProjectHubError && err.code === 'ERR_CONFLICT',
      );

      // GAP_HOLD refuses silent cursor advance until explicitly cleared
      const held = store.setGapHold('dori:home', 'inbound-spool pruned >200 files');
      assert.equal(held.gapHold, true);
      assert.equal(store.listGapHolds().length, 1);
      assert.equal(store.getSummary().gapHolds.length, 1);

      assert.throws(
        () => store.advanceSourceWatermark('dori:home', '1000000000000000001'),
        (err) => err instanceof ProjectHubError && err.code === 'ERR_GAP_HOLD',
      );

      const cleared = store.clearGapHold('dori:home', 'owner');
      assert.equal(cleared.gapHold, false);
      assert.equal(cleared.clearedBy, 'owner');
      const w3 = store.advanceSourceWatermark('dori:home', '1000000000000000001');
      assert.equal(w3.lastContiguousId, '1000000000000000001');
    } finally {
      store.close();
    }
  });

  test('commits 100 parallel writes across 4 real OS child processes with 0 .stale-* files', async () => {
    const rootDir = makeIsolatedRoot('project-hub-mp-100-');
    const storeUrl = pathToFileURL('C:/Users/USER/orca/projects/piomo-briefing/src/project-hub/store.mjs').href;
    const workerScript = `
      const { openProjectHubStore } = await import(${JSON.stringify(storeUrl)});
      const workerId = Number(process.argv[1]);
      const rootDir = process.argv[2];
      const store = openProjectHubStore({ rootDir, skipPreflight: true });
      try {
        for (let i = 0; i < 25; i++) {
          store.createDraft({
            projectSlug: i % 2 === 0 ? 'memento-atlas' : 'piomo-briefing',
            kind: ['roadmap', 'direction', 'idea', 'decision'][i % 4],
            title: \`MP worker \${workerId} item \${i}\`,
            body: \`Committed from child \${workerId}\`,
          });
        }
      } finally {
        store.close();
      }
    `;

    const runWorker = (id) => new Promise((resolve, reject) => {
      const child = spawn(process.execPath, ['--input-type=module', '-e', workerScript, String(id), rootDir], {
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let stderr = '';
      child.stderr.on('data', (chunk) => { stderr += chunk; });
      child.on('error', reject);
      child.on('exit', (code) => {
        if (code === 0) resolve();
        else reject(new Error(`Worker ${id} exited ${code}: ${stderr}`));
      });
    });

    await Promise.all([0, 1, 2, 3].map((id) => runWorker(id)));
    assert.equal(listAllFilesRecursive(rootDir).filter((name) => name.includes('.stale-')).length, 0);

    const checkStore = openProjectHubStore({ rootDir, skipPreflight: true, syncBridge: createSyncBridge() });
    try {
      assert.equal(checkStore.getSummary().totalItems, 100);
      assert.equal(checkStore.getLedgerVersion(), 100);
    } finally {
      checkStore.close();
    }
  });

  test('refuses writes into live DEFAULT_PRIVATE_HUB_ROOT under refuse-live-writes guard', () => {
    assert.throws(
      () => openProjectHubStore({ rootDir: DEFAULT_PRIVATE_HUB_ROOT, skipPreflight: true }),
      (err) => err instanceof Error && err.code === 'LIVE_HOME_WRITE_REFUSED',
    );
    assert.throws(
      () => openProjectHubStore({ rootDir: STABLE_PRIVATE_HUB_ROOT, skipPreflight: true }),
      (err) => err instanceof Error && err.code === 'LIVE_HOME_WRITE_REFUSED',
    );
    if (!process.env.OMO_PROJECT_HUB_ROOT) {
      assert.equal(DEFAULT_PRIVATE_HUB_ROOT, STABLE_PRIVATE_HUB_ROOT);
      assert.throws(
        () => openProjectHubStore({ skipPreflight: true }),
        (err) => err instanceof Error && err.code === 'LIVE_HOME_WRITE_REFUSED',
      );
    }
    assert.equal(existsSync(STABLE_PRIVATE_HUB_ROOT), liveHubExistedInitially);
  });

  test('preserves roadmap-schema.mjs and live registry.json SHA-256 unchanged', () => {
    assert.equal(sha256File(ROADMAP_SCHEMA_PATH), EXPECTED_ROADMAP_SCHEMA_SHA256);
    if (initialRegistryHash !== null) {
      assert.equal(sha256File(LIVE_REGISTRY_PATH), initialRegistryHash);
    }
  });
});

describe('Gate-review regressions: atomic WAL snapshots, reentry/ledgerVersion guards, full Tier-1 boundary, stable-home root', () => {
  test('Fix 1: atomic read transactions prevent torn snapshots across concurrent cross-process & dual-handle WAL writes', async () => {
    const rootDir = makeIsolatedRoot('project-hub-snap-');
    const reader = openProjectHubStore({ rootDir, skipPreflight: true, syncBridge: createSyncBridge() });
    const expectedForRev = (rev) => {
      const q = Math.floor(rev / 3);
      const r = rev % 3;
      const memento = q + (r >= 1 ? 1 : 0);
      const unclassified = q + (r >= 2 ? 1 : 0);
      return { memento, unclassified, total: memento + unclassified, gapHolds: q % 2 };
    };

    const assertAtomicViews = (storeHandle) => {
      const summary = storeHandle.getSummary();
      const expS = expectedForRev(summary.ledgerRev);
      assert.equal(summary.ledgerVersion, summary.ledgerRev);
      assert.equal(summary.totalItems, expS.total, `summary totalItems mismatch at rev ${summary.ledgerRev}`);
      assert.equal(summary.unclassifiedCount, expS.unclassified, `summary unclassified mismatch at rev ${summary.ledgerRev}`);
      assert.equal(
        summary.byProject.find((p) => p.projectSlug === 'memento-atlas')?.total,
        expS.memento,
        `summary memento count mismatch at rev ${summary.ledgerRev}`,
      );
      assert.equal(summary.gapHolds.length, expS.gapHolds, `summary gapHolds mismatch at rev ${summary.ledgerRev}`);

      const ext = storeHandle.exportExternalSnapshot();
      const expE = expectedForRev(ext.ledgerRev);
      assert.equal(ext.ledgerVersion, ext.ledgerRev);
      const extM = ext.projects.find((p) => p.projectSlug === 'memento-atlas')?.items ?? [];
      const extU = ext.projects.find((p) => p.projectSlug === UNCLASSIFIED_SLUG)?.items ?? [];
      assert.equal(extM.length, expE.memento, `external memento mismatch at rev ${ext.ledgerRev}`);
      assert.equal(extU.length, expE.unclassified, `external unclassified mismatch at rev ${ext.ledgerRev}`);
      for (const it of [...extM, ...extU]) {
        assert.ok(it.ledgerRev <= ext.ledgerRev, `external item rev ${it.ledgerRev} > snapshot rev ${ext.ledgerRev}`);
      }

      const mPage = storeHandle.listProjectItems('memento-atlas', { limit: 200 });
      const expM = expectedForRev(mPage.ledgerRev);
      assert.equal(mPage.items.length, expM.memento, `listProjectItems memento mismatch at rev ${mPage.ledgerRev}`);
      for (const it of mPage.items) {
        assert.ok(it.ledgerRev <= mPage.ledgerRev, `listProjectItems item rev ${it.ledgerRev} > page rev ${mPage.ledgerRev}`);
      }

      const uPage = storeHandle.listUnclassified({ limit: 200 });
      const expU = expectedForRev(uPage.ledgerRev);
      assert.equal(uPage.items.length, expU.unclassified, `listUnclassified mismatch at rev ${uPage.ledgerRev}`);
      for (const it of uPage.items) {
        assert.ok(it.ledgerRev <= uPage.ledgerRev, `listUnclassified item rev ${it.ledgerRev} > page rev ${uPage.ledgerRev}`);
      }

      return [summary.ledgerRev, ext.ledgerRev, mPage.ledgerRev, uPage.ledgerRev];
    };

    const storeUrl = pathToFileURL('C:/Users/USER/orca/projects/piomo-briefing/src/project-hub/store.mjs').href;
    const maxCycles = 180;
    const writerScript = `
      const { openProjectHubStore } = await import(${JSON.stringify(storeUrl)});
      const rootDir = process.argv[1];
      const maxCycles = Number(process.argv[2]);
      const store = openProjectHubStore({ rootDir, skipPreflight: true });
      let stop = false;
      process.stdin.resume();
      process.stdin.on('data', () => { stop = true; });
      process.stdin.on('end', () => { stop = true; });
      let k = 0;
      console.log('READY');
      const step = () => {
        try {
          const batchEnd = Math.min(k + 4, maxCycles);
          for (; k < batchEnd && !stop; k++) {
            store.createDraft({
              projectSlug: 'memento-atlas',
              kind: 'idea',
              title: \`Snapshot memento \${k}\`,
              body: \`Cycle \${k}\`,
            });
            store.createDraft({
              projectSlug: 'unclassified',
              kind: 'decision',
              title: \`Snapshot unclassified \${k}\`,
              body: \`Cycle \${k}\`,
            });
            if (k % 2 === 0) store.setGapHold('dori:snap', \`Gap cycle \${k}\`);
            else store.clearGapHold('dori:snap', 'owner');
          }
          if (stop || k >= maxCycles) {
            store.close();
            console.log('FINAL:' + k);
            process.exit(0);
          }
          setImmediate(step);
        } catch (err) {
          store.close();
          console.error(err);
          process.exit(1);
        }
      };
      setImmediate(step);
    `;

    try {
      const ready = deferred();
      const child = spawn(process.execPath, ['--input-type=module', '-e', writerScript, rootDir, String(maxCycles)], {
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      let stdoutBuf = '';
      let stderrBuf = '';
      child.stdout.on('data', (chunk) => {
        stdoutBuf += chunk.toString('utf8');
        if (stdoutBuf.includes('READY')) ready.resolve();
      });
      child.stderr.on('data', (chunk) => { stderrBuf += chunk.toString('utf8'); });

      let childDone = false;
      const childExit = new Promise((res, rej) => {
        child.on('error', rej);
        child.on('exit', (code) => {
          childDone = true;
          ready.resolve();
          if (code === 0) res();
          else rej(new Error(`Snapshot writer exited ${code}: ${stderrBuf}`));
        });
      });

      await ready.promise;
      const observedRevs = new Set();
      let reads = 0;
      let stopSent = false;
      while (!childDone) {
        for (const rev of assertAtomicViews(reader)) observedRevs.add(rev);
        reads++;
        if (!stopSent && reads >= 10 && observedRevs.size >= 12) {
          stopSent = true;
          child.stdin.end('STOP\n');
        }
        await new Promise((res) => setImmediate(res));
      }
      await childExit;

      const finalMatch = /FINAL:(\d+)/.exec(stdoutBuf);
      assert.ok(finalMatch, `Expected FINAL marker from writer, got: ${stdoutBuf}`);
      const completedCycles = Number(finalMatch[1]);
      const finalRev = completedCycles * 3;
      const intermediateRevs = [...observedRevs].filter((rev) => rev > 0 && rev < finalRev);
      assert.ok(reads >= 1);
      assert.ok(intermediateRevs.length >= 2, `Expected concurrent intermediate WAL snapshots, saw: ${JSON.stringify([...observedRevs])}`);

      // Final view matches all completed cycles
      const finalRevs = assertAtomicViews(reader);
      assert.deepEqual(finalRevs, [finalRev, finalRev, finalRev, finalRev]);

      // Dual-handle in-process verification + transaction cleanup after read error
      const secondHandle = openProjectHubStore({ rootDir, skipPreflight: true, syncBridge: createSyncBridge() });
      try {
        assert.throws(
          () => reader.listProjectItems('memento-atlas', { cursor: 'not-valid-base64-json' }),
          (err) => err instanceof ProjectHubError && err.code === 'ERR_INVALID_CURSOR',
        );
        secondHandle.createDraft({ projectSlug: 'memento-atlas', kind: 'idea', title: 'Dual-handle commit' });
        assert.equal(reader.getSummary().ledgerRev, finalRev + 1);
        assert.equal(reader.exportExternalSnapshot().ledgerRev, finalRev + 1);
        assert.equal(reader.listProjectItems('memento-atlas', { limit: 200 }).items.length, completedCycles + 1);
      } finally {
        secondHandle.close();
      }
    } finally {
      reader.close();
    }
  });

  test('Fix 2a: synchronous reentrant triggerSync at top of handler before any await coalesces with maxObservedConcurrency === 1', async () => {
    const bridge = createSyncBridge();
    bridge.setCloudSyncEnabled(true);

    const firstGate = deferred();
    const secondGate = deferred();
    const started = [];
    const reentrantPromises = [];
    let triggeredOnce = false;

    bridge.registerSyncRuntime(async ({ reason, ledgerVersion }) => {
      // Trigger reentrantly SYNCHRONOUSLY before any await!
      if (!triggeredOnce) {
        triggeredOnce = true;
        assert.equal(bridge.getSyncStatus().inFlight, true);
        assert.equal(bridge.getSyncStatus().activeFlights, 1);
        assert.equal(bridge.getSyncStatus().maxObservedConcurrency, 1);
        reentrantPromises.push(bridge.triggerSync('ledger_commit', { ledgerVersion: 2 }));
        reentrantPromises.push(bridge.triggerSync('dori_turn', { ledgerVersion: 4 }));
        reentrantPromises.push(bridge.triggerSync('ledger_commit', { ledgerVersion: 3 }));
        // Still single-flight immediately after synchronous reentrant triggers
        assert.equal(bridge.getSyncStatus().activeFlights, 1);
        assert.equal(bridge.getSyncStatus().maxObservedConcurrency, 1);
        assert.equal(bridge.getSyncStatus().hasPendingRerun, true);
      }
      started.push({ reason, ledgerVersion });
      if (started.length === 1) await firstGate.promise;
      if (started.length === 2) await secondGate.promise;
      return { ok: true, syncedLedgerVersion: ledgerVersion };
    });

    const p1 = bridge.triggerSync('ledger_commit', { ledgerVersion: 1 });
    assert.equal(reentrantPromises.length, 3);
    assert.equal(bridge.getSyncStatus().maxObservedConcurrency, 1);

    firstGate.resolve();
    const r1 = await p1;
    assert.equal(r1.ok, true);
    assert.equal(r1.ledgerVersion, 1);

    secondGate.resolve();
    const reentrantResults = await Promise.all(reentrantPromises);
    for (const res of reentrantResults) {
      assert.equal(res.ok, true);
      assert.equal(res.ledgerVersion, 4);
    }
    await bridge.whenSyncIdle();

    const status = bridge.getSyncStatus();
    assert.equal(status.maxObservedConcurrency, 1);
    assert.equal(status.activeFlights, 0);
    assert.equal(status.inFlight, false);
    assert.equal(status.remoteCalls, 2);
    assert.equal(status.coalescedCount, 3);
    assert.equal(status.lastSyncedLedgerVersion, 4);
    assert.deepEqual(started, [
      { reason: 'ledger_commit', ledgerVersion: 1 },
      { reason: 'dori_turn', ledgerVersion: 4 },
    ]);

    // Non-async synchronous handler that triggers reentrantly and returns immediately
    const syncBridge = createSyncBridge();
    syncBridge.setCloudSyncEnabled(true);
    let syncReentrant = null;
    const syncOrder = [];
    syncBridge.registerSyncRuntime(({ ledgerVersion }) => {
      syncOrder.push(ledgerVersion);
      if (ledgerVersion === 1) {
        syncReentrant = syncBridge.triggerSync('manual_api', { ledgerVersion: 2 });
      }
      return { ok: true, syncedLedgerVersion: ledgerVersion };
    });
    const sr1 = await syncBridge.triggerSync('ledger_commit', { ledgerVersion: 1 });
    const sr2 = await syncReentrant;
    assert.equal(sr1.ok, true);
    assert.equal(sr2.ok, true);
    assert.deepEqual(syncOrder, [1, 2]);
    assert.equal(syncBridge.getSyncStatus().maxObservedConcurrency, 1);
  });

  test('Fix 2b: missing, null, NaN, negative, or non-integer ledgerVersion fails closed with 0 remote calls', async () => {
    const bridge = createSyncBridge();
    bridge.setCloudSyncEnabled(true);
    let remoteInvocations = 0;
    bridge.registerSyncRuntime(async ({ ledgerVersion }) => {
      remoteInvocations++;
      return { ok: true, syncedLedgerVersion: ledgerVersion };
    });

    const invalidInputs = [
      undefined,
      null,
      {},
      { ledgerVersion: undefined },
      { ledgerVersion: null },
      { ledgerVersion: Number.NaN },
      { ledgerVersion: 1.5 },
      { ledgerVersion: -1 },
      { ledgerVersion: '5' },
      { ledgerVersion: Number.POSITIVE_INFINITY },
      { store: { getLedgerVersion: () => null } },
      { store: { getLedgerVersion: () => Number.NaN } },
      { store: { getLedgerVersion: () => -2 } },
      { store: { getLedgerVersion: () => 2.25 } },
    ];

    for (const ctx of invalidInputs) {
      const res = await bridge.triggerSync('manual_api', ctx);
      assert.equal(res.ok, false, `Expected rejection for ${JSON.stringify(ctx)}`);
      assert.equal(res.rejected, 'missing_ledger_version');
      assert.equal(res.remoteCalls, 0);
    }
    assert.equal(remoteInvocations, 0);
    assert.equal(bridge.getSyncStatus().remoteCalls, 0);

    // Valid derivation from ctx.store.getLedgerVersion() succeeds, and subsequent missing version still fails closed
    const derived = await bridge.triggerSync('manual_api', { store: { getLedgerVersion: () => 3 } });
    assert.equal(derived.ok, true);
    assert.equal(derived.ledgerVersion, 3);
    assert.equal(remoteInvocations, 1);
    assert.equal(bridge.getSyncStatus().lastSyncedLedgerVersion, 3);

    const missingAfterSync = await bridge.triggerSync('dori_turn', {});
    assert.equal(missingAfterSync.ok, false);
    assert.equal(missingAfterSync.rejected, 'missing_ledger_version');
    assert.equal(missingAfterSync.remoteCalls, 0);
    assert.equal(remoteInvocations, 1);
  });

  test('Fix 3: complete Tier-1 validation boundary rejects secrets and invalid types across all write methods with zero DB mutation', () => {
    const rootDir = makeIsolatedRoot('project-hub-tier1-full-');
    const store = openProjectHubStore({ rootDir, syncBridge: createSyncBridge() });
    const SECRET_GH = 'ghp_1234567890abcdef1234567890abcdef1234';
    const SECRET_SK = 'sk-proj-abcdef1234567890abcdef1234567890';
    const SECRET_AWS = 'AKIAIOSFODNN7EXAMPLE';
    const SECRET_BEARER = 'Authorization: Bearer AbCdEf1234567890GhIjKlMnOpQr';
    const SECRET_ASSIGN = 'password=mySuperSecretPassword123';

    try {
      const { item: namedItem } = store.createDraft({
        projectSlug: 'memento-atlas',
        kind: 'decision',
        title: 'Baseline clean item',
        body: 'Safe baseline body',
      });
      const { item: unclassItem } = store.createDraft({
        projectSlug: UNCLASSIFIED_SLUG,
        kind: 'idea',
        title: 'Baseline unclassified item',
      });
      store.recordTurnReceiptPending({
        source: 'dori:home',
        msgId: '1320000000000000099',
        rawRevision: 'v1',
        receiptLabel: 'pending',
      });
      store.setGapHold('dori:gap', 'initial clean gap');

      const revBefore = store.getLedgerVersion();
      const dbBefore = snapshotDbState(store.dbPath);

      const assertSecretRejected = (fn, label) => {
        assert.throws(
          fn,
          (err) => err instanceof RedactionError && err.code === 'ERR_SECRET_REDACTION',
          `Expected ERR_SECRET_REDACTION for ${label}`,
        );
      };
      const assertInputRejected = (fn, label) => {
        assert.throws(
          fn,
          (err) => err instanceof ProjectHubError && err.code === 'ERR_INVALID_INPUT',
          `Expected ERR_INVALID_INPUT for ${label}`,
        );
      };

      // createDraft secrets across every persisted field
      assertSecretRejected(() => store.createDraft({ projectSlug: 'memento-atlas', kind: 'idea', title: 'Clean', actor: SECRET_GH }), 'createDraft.actor');
      assertSecretRejected(() => store.createDraft({ projectSlug: 'memento-atlas', kind: 'idea', title: 'Clean', requestId: SECRET_AWS }), 'createDraft.requestId');
      assertSecretRejected(() => store.createDraft({ projectSlug: 'memento-atlas', kind: 'idea', title: 'Clean', sourceRef: SECRET_BEARER }), 'createDraft.sourceRef');
      assertSecretRejected(() => store.createDraft({ projectSlug: 'memento-atlas', kind: 'idea', title: 'Clean', supersedes: SECRET_SK }), 'createDraft.supersedes');
      assertSecretRejected(() => store.createDraft({ projectSlug: 'memento-atlas', kind: 'idea', title: 'Clean', possibleDuplicateOf: SECRET_ASSIGN }), 'createDraft.possibleDuplicateOf');
      assertSecretRejected(() => store.createDraft({ projectSlug: 'memento-atlas', kind: 'idea', title: 'Clean', metadata: { api_key: 'live-secret-9999' } }), 'createDraft.metadata key');
      assertSecretRejected(() => store.createDraft({ projectSlug: 'memento-atlas', kind: 'idea', title: 'Clean', metadata: { nested: [SECRET_GH] } }), 'createDraft.metadata nested');
      assertSecretRejected(() => store.createDraft({ projectSlug: 'memento-atlas', kind: 'idea', title: 'Clean', metadata: { toJSON() { return { leaked: SECRET_SK }; } } }), 'createDraft.metadata toJSON');
      assertSecretRejected(() => store.createDraft({ projectSlug: 'memento-atlas', kind: 'idea', title: 'Clean', contentFingerprint: SECRET_GH }), 'createDraft.contentFingerprint');

      // createDraft invalid types
      assertInputRejected(() => store.createDraft({ projectSlug: 'memento-atlas', kind: 'idea', title: 'Clean', actor: 123 }), 'createDraft.actor type');
      assertInputRejected(() => store.createDraft({ projectSlug: 'memento-atlas', kind: 'idea', title: 'Clean', actor: '   ' }), 'createDraft.actor blank');
      assertInputRejected(() => store.createDraft({ projectSlug: 'memento-atlas', kind: 'idea', title: 'Clean', requestId: '' }), 'createDraft.requestId empty');
      assertInputRejected(() => store.createDraft({ projectSlug: 'memento-atlas', kind: 'idea', title: 'Clean', supersedes: 42 }), 'createDraft.supersedes type');
      assertInputRejected(() => store.createDraft({ projectSlug: 'memento-atlas', kind: 'idea', title: 'Clean', possibleDuplicateOf: ['x'] }), 'createDraft.possibleDuplicateOf type');
      assertInputRejected(() => store.createDraft({ projectSlug: 'memento-atlas', kind: 'idea', title: 'Clean', metadata: ['not-object'] }), 'createDraft.metadata array');
      assertInputRejected(() => store.createDraft({ projectSlug: 'memento-atlas', kind: 'idea', title: 'Clean', body: { bad: true } }), 'createDraft.body type');

      // transitionItem secrets & invalid types (actor / reason / requestId)
      assertSecretRejected(() => store.transitionItem(namedItem.id, 'promote', { expectedVersion: 1, actor: SECRET_GH }), 'transitionItem.actor');
      assertSecretRejected(() => store.transitionItem(namedItem.id, 'promote', { expectedVersion: 1, reason: SECRET_SK }), 'transitionItem.reason');
      assertSecretRejected(() => store.transitionItem(namedItem.id, 'promote', { expectedVersion: 1, requestId: SECRET_AWS }), 'transitionItem.requestId');
      assertInputRejected(() => store.transitionItem(namedItem.id, 'promote', { expectedVersion: 1, actor: 123 }), 'transitionItem.actor type');
      assertInputRejected(() => store.transitionItem(namedItem.id, 'promote', { expectedVersion: 1, reason: { secret: SECRET_GH } }), 'transitionItem.reason type');
      assertInputRejected(() => store.transitionItem(namedItem.id, 'promote', { expectedVersion: 1, requestId: 999 }), 'transitionItem.requestId type');
      assertInputRejected(() => store.transitionItem(123, 'promote', { expectedVersion: 1 }), 'transitionItem.id type');

      // relinkUnclassified secrets & invalid types
      assertSecretRejected(() => store.relinkUnclassified(unclassItem.id, 'memento-atlas', { expectedVersion: 1, actor: SECRET_GH }), 'relink.actor');
      assertSecretRejected(() => store.relinkUnclassified(unclassItem.id, 'memento-atlas', { expectedVersion: 1, reason: SECRET_BEARER }), 'relink.reason');
      assertSecretRejected(() => store.relinkUnclassified(unclassItem.id, 'memento-atlas', { expectedVersion: 1, requestId: SECRET_ASSIGN }), 'relink.requestId');
      assertInputRejected(() => store.relinkUnclassified(unclassItem.id, 'memento-atlas', { expectedVersion: 1, actor: '' }), 'relink.actor empty');

      // recordTurnReceiptPending secrets & invalid types
      assertSecretRejected(() => store.recordTurnReceiptPending({ source: 'dori:home', msgId: '200', rawRevision: 'v1', receiptLabel: SECRET_GH }), 'recordTurnReceiptPending.receiptLabel');
      assertSecretRejected(() => store.recordTurnReceiptPending({ source: SECRET_SK, msgId: '201', rawRevision: 'v1' }), 'recordTurnReceiptPending.source');
      assertSecretRejected(() => store.recordTurnReceiptPending({ source: 'dori:home', msgId: SECRET_AWS, rawRevision: 'v1' }), 'recordTurnReceiptPending.msgId');
      assertSecretRejected(() => store.recordTurnReceiptPending({ source: 'dori:home', msgId: '202', rawRevision: SECRET_ASSIGN }), 'recordTurnReceiptPending.rawRevision');
      assertSecretRejected(() => store.recordTurnReceiptPending({ id: SECRET_GH, source: 'dori:home', msgId: '203', rawRevision: 'v1' }), 'recordTurnReceiptPending.id');
      assertInputRejected(() => store.recordTurnReceiptPending({ source: 'dori:home', msgId: 12345, rawRevision: 'v1' }), 'recordTurnReceiptPending.msgId numeric');
      assertInputRejected(() => store.recordTurnReceiptPending({ source: 'dori:home', msgId: '204', rawRevision: 1 }), 'recordTurnReceiptPending.rawRevision numeric');
      assertInputRejected(() => store.recordTurnReceiptPending({ source: 'dori:home', msgId: '205', rawRevision: 'v1', receiptLabel: 42 }), 'recordTurnReceiptPending.receiptLabel type');

      // finalizeTurnReceipt secrets & invalid types (errorMessage / receiptLabel / itemIds)
      assertSecretRejected(() => store.finalizeTurnReceipt({
        source: 'dori:home', msgId: '1320000000000000099', rawRevision: 'v1', status: 'failed', errorMessage: SECRET_BEARER,
      }), 'finalizeTurnReceipt.errorMessage');
      assertSecretRejected(() => store.finalizeTurnReceipt({
        source: 'dori:home', msgId: '1320000000000000099', rawRevision: 'v1', status: 'ok', receiptLabel: SECRET_SK,
      }), 'finalizeTurnReceipt.receiptLabel');
      assertSecretRejected(() => store.finalizeTurnReceipt({
        source: 'dori:home', msgId: '1320000000000000099', rawRevision: 'v1', status: 'ok', itemIds: [SECRET_GH],
      }), 'finalizeTurnReceipt.itemIds');
      assertInputRejected(() => store.finalizeTurnReceipt({
        source: 'dori:home', msgId: '1320000000000000099', rawRevision: 'v1', status: 'failed', errorMessage: { raw: SECRET_GH },
      }), 'finalizeTurnReceipt.errorMessage type');
      assertInputRejected(() => store.finalizeTurnReceipt({
        source: 'dori:home', msgId: '1320000000000000099', rawRevision: 'v1', status: 'ok', draftCount: -1,
      }), 'finalizeTurnReceipt.draftCount negative');
      assertInputRejected(() => store.finalizeTurnReceipt({
        source: 'dori:home', msgId: '1320000000000000099', rawRevision: 'v1', status: 'ok', itemIds: [123],
      }), 'finalizeTurnReceipt.itemIds element type');

      // setGapHold & clearGapHold & advanceSourceWatermark secrets & invalid types
      assertSecretRejected(() => store.setGapHold('dori:gap', SECRET_ASSIGN), 'setGapHold.gapReason');
      assertSecretRejected(() => store.setGapHold(SECRET_GH, 'clean reason'), 'setGapHold.source');
      assertInputRejected(() => store.setGapHold('dori:gap', 999), 'setGapHold.reason type');
      assertSecretRejected(() => store.clearGapHold('dori:gap', SECRET_GH), 'clearGapHold.clearedBy');
      assertSecretRejected(() => store.clearGapHold(SECRET_SK, 'owner'), 'clearGapHold.source');
      assertInputRejected(() => store.clearGapHold('dori:gap', 42), 'clearGapHold.clearedBy type');
      assertSecretRejected(() => store.advanceSourceWatermark('dori:clean', SECRET_AWS), 'advanceSourceWatermark.nextId');
      assertInputRejected(() => store.advanceSourceWatermark('dori:clean', 12345), 'advanceSourceWatermark.nextId type');

      // Verify ZERO mutation across every table and ledgerRev
      assert.equal(store.getLedgerVersion(), revBefore);
      assert.deepEqual(snapshotDbState(store.dbPath), dbBefore);
    } finally {
      store.close();
    }
  });

  test('Fix 3b (B3): Tier-1 scans arbitrary nested object keys pre/post-JSON without leaking raw keys or mutating SQLite', () => {
    const rootDir = makeIsolatedRoot('project-hub-b3-keys-');
    const store = openProjectHubStore({ rootDir, syncBridge: createSyncBridge() });
    const gitSha = '9f86d081884c7d659a2feaa0c55ad015a3bf4f1b';

    const SECRET_KEY_CASES = [
      ['nested-ghp', 'ghp_1234567890abcdef1234567890abcdef1234', 'ok'],
      ['nested-sk', 'sk-proj-abcdef1234567890abcdef1234567890', 'ok'],
      ['nested-bearer', 'Bearer AbCdEf1234567890GhIjKlMnOpQr', 'ok'],
      ['nested-jwt', 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U', 'ok'],
      ['nested-aws', 'AKIAIOSFODNN7EXAMPLE', 'ok'],
      ['nested-query-token', 'https://example.com/hook?api_key=superSecretValue999', 'ok'],
      ['nested-credentials-url', 'https://alice:topSecretPass9@example.com/repo', 'ok'],
      ['nested-pem', '-----BEGIN RSA PRIVATE KEY-----', 'ok'],
      ['nested-percent-encoded-token', '%67%68%70%5f1234567890abcdef1234567890abcdef1234', 'ok'],
      ['nested-nfkc-zw-token', 'ｇｈｐ\u200B_1234567890abcdef1234567890abcdef1234', 'ok'],
      ['nested-percent-encoded-secret-field', 'api%5Fkey', 'live-secret-9999'],
    ];

    try {
      // Seed baseline rows so non-empty tables are checked for zero mutation
      store.createDraft({
        projectSlug: 'memento-atlas',
        kind: 'decision',
        title: 'B3 baseline clean draft',
      });
      store.recordTurnReceiptPending({
        source: 'dori:b3',
        msgId: '1320000000000000777',
        rawRevision: 'v1',
        receiptLabel: 'baseline',
      });
      store.setGapHold('dori:b3', 'baseline gap');

      const revBefore = store.getLedgerVersion();
      const dbBefore = snapshotDbState(store.dbPath);
      const countsBefore = {
        items: dbBefore.items.length,
        item_history: dbBefore.itemHistory.length,
        tombstones: dbBefore.tombstones.length,
        turn_receipts: dbBefore.turnReceipts.length,
        source_watermarks: dbBefore.sourceWatermarks.length,
        projects: dbBefore.projects.length,
      };

      const assertNoLeakRedaction = (fn, rawKey, label) => {
        let caught = null;
        assert.throws(
          fn,
          (err) => {
            caught = err;
            return err instanceof RedactionError && err.code === 'ERR_SECRET_REDACTION';
          },
          `Expected ERR_SECRET_REDACTION for ${label}`,
        );
        const serializedDetails = JSON.stringify(caught.details);
        assert.equal(caught.message.includes(rawKey), false, `err.message leaked raw key for ${label}`);
        assert.equal(serializedDetails.includes(rawKey), false, `err.details leaked raw key for ${label}`);
      };

      // 1. Direct nested object property names carrying Tier-1 secrets & percent-encoded secret field names
      for (const [label, secretKey, value] of SECRET_KEY_CASES) {
        assertNoLeakRedaction(
          () => store.createDraft({
            projectSlug: 'memento-atlas',
            kind: 'idea',
            title: `B3 ${label}`,
            metadata: { nested: { [secretKey]: value } },
          }),
          secretKey,
          `createDraft.${label}`,
        );
        assertNoLeakRedaction(
          () => validateLocalPayload({ nested: { [secretKey]: value } }),
          secretKey,
          `validateLocalPayload.${label}`,
        );
      }

      // 2. Secret-bearing property names produced only after JSON normalization via custom toJSON()
      const toJsonSecretKey = 'ghp_99887766554433221100abcdef1234567890ab';
      const toJsonBearerKey = 'Bearer ZyXwVu9876543210TsRqPoNmLkJi';
      assertNoLeakRedaction(
        () => store.createDraft({
          projectSlug: 'memento-atlas',
          kind: 'idea',
          title: 'B3 toJSON top-level secret key',
          metadata: { toJSON() { return { [toJsonSecretKey]: 'ok' }; } },
        }),
        toJsonSecretKey,
        'createDraft.toJSON.topLevel',
      );
      assertNoLeakRedaction(
        () => store.createDraft({
          projectSlug: 'memento-atlas',
          kind: 'idea',
          title: 'B3 toJSON nested secret key',
          metadata: { nested: { toJSON() { return { [toJsonBearerKey]: 'ok' }; } } },
        }),
        toJsonBearerKey,
        'createDraft.toJSON.nested',
      );
      assertNoLeakRedaction(
        () => store.createDraft({
          projectSlug: 'memento-atlas',
          kind: 'idea',
          title: 'B3 toJSON percent-encoded secret field',
          metadata: { toJSON() { return { 'api%5Fkey': 'live-secret-9999' }; } },
        }),
        'api%5Fkey',
        'createDraft.toJSON.percentField',
      );

      // 3. Verify ZERO mutation across ALL 6 SQLite tables and unchanged ledgerVersion
      const dbAfterRejected = snapshotDbState(store.dbPath);
      const countsAfterRejected = {
        items: dbAfterRejected.items.length,
        item_history: dbAfterRejected.itemHistory.length,
        tombstones: dbAfterRejected.tombstones.length,
        turn_receipts: dbAfterRejected.turnReceipts.length,
        source_watermarks: dbAfterRejected.sourceWatermarks.length,
        projects: dbAfterRejected.projects.length,
      };
      assert.deepEqual(countsAfterRejected, countsBefore);
      assert.deepEqual(dbAfterRejected, dbBefore);
      assert.equal(store.getLedgerVersion(), revBefore);

      // 4. Safe 40-char git SHA as BOTH property name and value is STILL accepted locally
      const shaPayload = { [gitSha]: gitSha, nested: { [gitSha]: gitSha } };
      assert.deepEqual(validateLocalPayload(shaPayload), shaPayload);
      const created = store.createDraft({
        projectSlug: 'memento-atlas',
        kind: 'decision',
        title: `Allow git SHA key ${gitSha}`,
        metadata: shaPayload,
      });
      assert.equal(store.getLedgerVersion(), revBefore + 1);
      assert.equal(created.item.metadata[gitSha], gitSha);
      assert.equal(created.item.metadata.nested[gitSha], gitSha);
    } finally {
      store.close();
    }
  });

  test('Fix 4: resolvePrivateHubRoot follows OMO_PROJECT_HUB_ROOT -> OMO_CODING_AGENT_DIR -> stable-home fallback purely', () => {
    const expectedStable = resolve('C:/Users/USER/.omo-stable-500/home/.omo/project-hub');
    assert.equal(STABLE_PRIVATE_HUB_ROOT, expectedStable);

    // 1. Explicit OMO_PROJECT_HUB_ROOT takes precedence
    assert.equal(
      resolvePrivateHubRoot({
        OMO_PROJECT_HUB_ROOT: 'D:/custom/hub-root',
        OMO_CODING_AGENT_DIR: 'C:/Users/USER/.omo-stable-500/home/.omo/agent',
      }),
      resolve('D:/custom/hub-root'),
    );

    // 2. OMO_CODING_AGENT_DIR resolves ../project-hub when OMO_PROJECT_HUB_ROOT is unset or blank
    assert.equal(
      resolvePrivateHubRoot({
        OMO_PROJECT_HUB_ROOT: '   ',
        OMO_CODING_AGENT_DIR: 'D:/sandbox-home/.omo/agent',
      }),
      resolve('D:/sandbox-home/.omo/project-hub'),
    );
    assert.equal(
      resolvePrivateHubRoot({
        OMO_CODING_AGENT_DIR: 'C:/Users/USER/.omo-stable-500/home/.omo/agent',
      }),
      expectedStable,
    );

    // 3. Fallback when both env vars are absent matches plan Must-have #1 stable home (never os.homedir()/.omo/project-hub)
    assert.equal(resolvePrivateHubRoot({}), expectedStable);
    assert.equal(resolvePrivateHubRoot(null), expectedStable);

    // Never created live directory
    assert.equal(existsSync(STABLE_PRIVATE_HUB_ROOT), liveHubExistedInitially);
  });
});
