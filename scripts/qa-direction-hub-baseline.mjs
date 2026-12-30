#!/usr/bin/env node
// Todo 1 BEFORE baseline capture harness for briefing-full-rebuild-direction-hub-20261230.
// Run via:
//   node --import ./test/helpers/refuse-live-writes.mjs scripts/qa-direction-hub-baseline.mjs --selftest-guards
//   node --import ./test/helpers/refuse-live-writes.mjs scripts/qa-direction-hub-baseline.mjs --selftest-baseline
//   node --import ./test/helpers/refuse-live-writes.mjs scripts/qa-direction-hub-baseline.mjs [--replace-baseline]
import '../test/helpers/refuse-live-writes.mjs';
import { execFileSync, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  copyStateSafe, fileDigest, probeLiveWriteGuards, rehashLiveSnapshot,
  runSelftestGuards, validateSessionListTeardown,
} from './qa-direction-hub-guards.mjs';
import {
  bootIsolatedServer, captureBaselineMatrix, runAgentBrowser,
  scanDirectoryForSecrets, validateCaptureMatrix, verifyPortClosed,
} from './qa-direction-hub-browser.mjs';
import {
  EXPECTED_COMMIT, assertBaselineWritable, preflightToolchain,
  promoteBaselineStaging, rebuildAndStampDist, runIconsBaselineTest,
  verifyDirectionHubFixtures, verifyDistProvenance,
} from './qa-direction-hub-verify.mjs';
import { runSelftestBaseline } from './qa-direction-hub-selftest.mjs';

const SCRIPT_FILE = fileURLToPath(import.meta.url);
const REPO_ROOT = path.resolve(path.dirname(SCRIPT_FILE), '..');
const FIXTURES_ROOT = path.join(REPO_ROOT, 'test', 'fixtures', 'direction-hub');
const LIVE_STATE_DIR = 'C:/Users/USER/.omo-stable-500/home/.omo/agent/briefing/state';
const LIVE_CURRENT_JSON = 'C:/Users/USER/.omo-stable-500/home/.omo/agent/briefing/current.json';
const LIVE_DORI_STATE_DIR = 'C:/Users/USER/.omo-stable-500/home/.dori/state';
const LIVE_WORK_QUEUE_JSON = 'C:/Users/USER/.omo-stable-500/home/.dori/state/work-queue.json';
const AB_CMD = 'C:\\Users\\USER\\.local\\bin\\agent-browser.cmd';
const DEFAULT_EVIDENCE_ROOT = 'C:/Users/USER/orca/projects/piomo-briefing/.omo/evidence/briefing-full-rebuild-direction-hub-20261230';
const SESSION_PREFIX = 'omo-dh-before-';

const VIEWPORTS = [
  { tag: '390x844', width: 390, height: 844, fontScale: 1, themes: ['light', 'dark'] },
  { tag: '1024x768', width: 1024, height: 768, fontScale: 1, themes: ['light', 'dark'] },
  { tag: '1440x900', width: 1440, height: 900, fontScale: 1, themes: ['light', 'dark'] },
  { tag: '1920x1080', width: 1920, height: 1080, fontScale: 1, themes: ['light', 'dark'] },
  { tag: '2100x1080', width: 2100, height: 1080, fontScale: 1, themes: ['light', 'dark'] },
  { tag: '360x800-130pct', width: 360, height: 800, fontScale: 1.3, themes: ['light'] },
];
const VIEWS = ['home', 'project', 'inbox', 'conv', 'archive', 'profiles'];

function parseCli(argv) {
  const opts = { mode: 'capture', replaceBaseline: false, evidenceRoot: DEFAULT_EVIDENCE_ROOT, copySrc: '', copyDst: '' };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--copy-only-test') { opts.mode = 'copy-only-test'; opts.copySrc = argv[++i]; opts.copyDst = argv[++i]; }
    else if (a === '--selftest-guards') opts.mode = 'selftest-guards';
    else if (a === '--selftest-baseline') opts.mode = 'selftest-baseline';
    else if (a === '--replace-baseline') opts.replaceBaseline = true;
    else if (a === '--evidence-root') opts.evidenceRoot = argv[++i];
    else throw new Error(`Unknown CLI argument: ${a}`);
  }
  return opts;
}

async function main() {
  const cli = parseCli(process.argv.slice(2));
  if (cli.mode === 'copy-only-test') { copyStateSafe(cli.copySrc, cli.copyDst); return; }
  if (cli.mode === 'selftest-guards') {
    const out = runSelftestGuards({ scriptFile: SCRIPT_FILE, repoRoot: REPO_ROOT, liveStateDir: LIVE_STATE_DIR, liveDoriStateDir: LIVE_DORI_STATE_DIR });
    console.log(JSON.stringify(out, null, 2));
    if (!out.ok) process.exitCode = 1;
    return;
  }
  if (cli.mode === 'selftest-baseline') {
    const out = runSelftestBaseline({ scriptFile: SCRIPT_FILE, repoRoot: REPO_ROOT });
    console.log(JSON.stringify(out, null, 2));
    if (!out.ok) process.exitCode = 1;
    return;
  }

  const evidenceRoot = path.resolve(cli.evidenceRoot);
  const baselineDir = path.join(evidenceRoot, 'baseline');
  const manifestPath = path.join(baselineDir, 'manifest.json');
  const summaryPath = path.join(evidenceRoot, 'task-1-briefing-full-rebuild-direction-hub-20261230.json');
  const logPath = path.join(evidenceRoot, 'task-1-briefing-full-rebuild-direction-hub-20261230.log');
  assertBaselineWritable(baselineDir, cli.replaceBaseline);

  const logLines = [];
  const log = (msg) => logLines.push(`[${new Date().toISOString()}] ${msg}`);
  const toolchain = preflightToolchain(AB_CMD);
  const writeGuard = probeLiveWriteGuards(LIVE_STATE_DIR, LIVE_DORI_STATE_DIR);
  const headSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: REPO_ROOT, encoding: 'utf8', windowsHide: true }).trim();
  const commit = headSha.slice(0, 7);
  const buildInfo = rebuildAndStampDist({ repoRoot: REPO_ROOT, commit, headSha, expectedCommit: EXPECTED_COMMIT });
  const liveCurrent = JSON.parse(fs.readFileSync(LIVE_CURRENT_JSON, 'utf8'));
  const currentBefore = fileDigest(LIVE_CURRENT_JSON);
  const workQueueBefore = fileDigest(LIVE_WORK_QUEUE_JSON);
  log(`preflight ok: node=${toolchain.nodeVersion} bun=${toolchain.bunVersion} commit=${commit} liveGen=${liveCurrent.generation} distDigest=${buildInfo.distDigest.slice(0, 12)}`);

  const runTag = `${Date.now()}-${randomBytes(3).toString('hex')}`;
  fs.mkdirSync(evidenceRoot, { recursive: true });
  const stagingDir = path.join(evidenceRoot, `baseline.staging-${runTag}`);
  const stagedManifestPath = path.join(stagingDir, 'manifest.json');
  const stagedSummaryPath = `${summaryPath}.staging-${runTag}`;
  const stagedLogPath = `${logPath}.staging-${runTag}`;
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'omo-dh-before-state-'));
  const tempStateDir = path.join(tempRoot, 'state');
  const tempProfilesHome = path.join(tempRoot, 'profiles-home');
  fs.mkdirSync(tempProfilesHome, { recursive: true });
  const sessionId = `${SESSION_PREFIX}${Date.now().toString(36)}-${randomBytes(3).toString('hex')}`;
  const ephemeralToken = randomBytes(24).toString('hex');
  let srv = null, sessionOpened = false, seenNonces = [];

  const cleanupSync = () => {
    for (const p of [stagingDir, tempRoot, stagedSummaryPath, stagedLogPath]) {
      if (fs.existsSync(p)) { try { fs.rmSync(p, { recursive: true, force: true }); } catch { /* no-excuse-ok: catch */ } }
    }
  };
  const onSignal = (sig) => {
    if (sessionOpened) { try { spawnSync('cmd.exe', ['/d', '/c', AB_CMD, '--session', sessionId, 'close'], { windowsHide: true }); } catch { /* no-excuse-ok: catch */ } }
    cleanupSync();
    process.exit(sig === 'SIGINT' ? 130 : 143);
  };
  process.once('SIGINT', onSignal);
  process.once('SIGTERM', onSignal);

  try {
    const copyStats = copyStateSafe(LIVE_STATE_DIR, tempStateDir, true);
    log(`copied live state read-only: files=${copyStats.filesCopied} bytes=${copyStats.bytesCopied}`);
    fs.mkdirSync(stagingDir, { recursive: true });
    srv = await bootIsolatedServer({ repoRoot: REPO_ROOT, tempStateDir, tempProfilesHome, token: ephemeralToken });
    log(`ephemeral server listening on ${srv.baseUrl} (pid=${process.pid})`);
    sessionOpened = true;
    const { captures, paintedBackgrounds } = await captureBaselineMatrix({
      abCmd: AB_CMD, sessionId, baseUrl: srv.baseUrl, viewports: VIEWPORTS, views: VIEWS, baselineDir: stagingDir, log,
    });
    seenNonces = [...srv.seenNonces];

    await runAgentBrowser(AB_CMD, ['--session', sessionId, 'close']);
    sessionOpened = false;
    const sessionCheck = validateSessionListTeardown(await runAgentBrowser(AB_CMD, ['session', 'list', '--json'], { allowFail: true }),
      { sessionId, prefix: SESSION_PREFIX });
    const closedPort = srv.port;
    await srv.server.close();
    const serverAddressCleared = !srv.server.address();
    const serverPortRefused = await verifyPortClosed(closedPort);
    srv = null;
    fs.rmSync(tempRoot, { recursive: true, force: true });
    const tempDirRemoved = !fs.existsSync(tempRoot);
    if (!serverAddressCleared || !serverPortRefused || !tempDirRemoved) {
      throw new Error(`Teardown incomplete: addr=${serverAddressCleared} portRefused=${serverPortRefused} temp=${tempDirRemoved}`);
    }
    log(`teardown verified: session=${sessionId} absent, port=${closedPort} closed, temp removed`);

    const verifiedBuild = verifyDistProvenance({ repoRoot: REPO_ROOT, commit, headSha, expectedCommit: EXPECTED_COMMIT });
    const matrixStats = validateCaptureMatrix(captures, { viewports: VIEWPORTS, views: VIEWS });
    const liveAfter = rehashLiveSnapshot(LIVE_STATE_DIR, copyStats, true);
    const currentAfter = fileDigest(LIVE_CURRENT_JSON);
    const workQueueAfter = fileDigest(LIVE_WORK_QUEUE_JSON);
    const currentJsonExactMatch = currentBefore.sha256 === currentAfter.sha256;
    const workQueueExactMatch = workQueueBefore.sha256 === workQueueAfter.sha256;
    if (!currentJsonExactMatch) throw new Error(`Live current.json changed mid-capture: ${currentBefore.sha256} -> ${currentAfter.sha256}`);
    const iconsBaseline = runIconsBaselineTest(REPO_ROOT);
    const fixturesVerification = verifyDirectionHubFixtures(FIXTURES_ROOT, scanDirectoryForSecrets);
    if (!fixturesVerification.ok) throw new Error(`Fixture verification failed: ${JSON.stringify(fixturesVerification)}`);
    log(`verified: 66/66 unique decoded PNGs, provenance=${verifiedBuild.distDigest.slice(0, 12)}, icons=${iconsBaseline.passed}/${iconsBaseline.tests}, fixtures=${fixturesVerification.fileCount} (${fixturesVerification.totalBytes}B)`);

    const capturedAt = new Date().toISOString();
    const liveStateVerification = {
      harnessZeroLiveWrites: writeGuard.active,
      writeGuardModule: 'test/helpers/refuse-live-writes.mjs',
      causalScope: 'harnessZeroLiveWrites is enforced by test/helpers/refuse-live-writes.mjs for this harness process and all NODE_OPTIONS child processes; concurrent external PiOMO host sessions may mutate live files (e.g. sessions/.../meta.json) independently, so fullTreeExactMatch=true is NOT claimed.',
      ...liveAfter,
    };
    const manifest = {
      schema: 'direction-hub-baseline/v1', kind: 'BEFORE', sealed: true, sealedAt: capturedAt, capturedAt,
      commit, headSha, expectedCommit: EXPECTED_COMMIT, generation: liveCurrent.generation, liveInstalledAt: liveCurrent.installedAt,
      liveCurrentJsonSha256: currentAfter.sha256, currentJsonExactMatch,
      liveWorkQueue: {
        path: LIVE_WORK_QUEUE_JSON, bytesBefore: workQueueBefore.bytes, bytesAfter: workQueueAfter.bytes,
        sha256Before: workQueueBefore.sha256, sha256After: workQueueAfter.sha256,
        exactMatch: workQueueExactMatch, harnessZeroLiveWrites: writeGuard.active, concurrentExternalMutation: !workQueueExactMatch,
      },
      toolchain, buildInfo: verifiedBuild, liveStateVerification,
      matrix: { viewports: VIEWPORTS, views: VIEWS, ...matrixStats, paintedBackgrounds },
      iconsBaseline, fixturesVerification,
      teardown: { ...sessionCheck, ephemeralPort: closedPort, ephemeralServerPid: process.pid, serverAddressCleared, serverPortRefused, tempDirRemoved },
      secretScan: null, captures,
    };

    const writeStaged = (scan) => {
      manifest.secretScan = scan;
      fs.writeFileSync(stagedManifestPath, JSON.stringify(manifest, null, 2) + '\n');
      const summary = {
        task: 'task-1-briefing-full-rebuild-direction-hub-20261230', sealed: true, capturedAt,
        commit, headSha, expectedCommit: EXPECTED_COMMIT, generation: manifest.generation,
        toolchain, buildInfo: verifiedBuild, liveCurrentJsonSha256: manifest.liveCurrentJsonSha256,
        liveWorkQueue: manifest.liveWorkQueue, liveStateVerification,
        matrixSummary: { ...matrixStats, paintedBackgrounds }, iconsBaseline,
        fixturesSummary: { ok: fixturesVerification.ok, fileCount: fixturesVerification.fileCount, totalBytes: fixturesVerification.totalBytes, secretScan: fixturesVerification.secretScan, edgeChecks: fixturesVerification.edgeChecks },
        teardown: manifest.teardown, textSecretLeaks: scan.textSecretLeaks, secretScan: scan,
        manifestPath, logPath,
      };
      fs.writeFileSync(stagedSummaryPath, JSON.stringify(summary, null, 2) + '\n');
      fs.writeFileSync(stagedLogPath, logLines.join('\n') + '\n');
      return summary;
    };

    const secrets = [['ephemeral-token', ephemeralToken], ...seenNonces.map((n, i) => [`ephemeral-nonce-${i}`, n])];
    writeStaged({ textFilesScanned: 0, binaryPngsExcludedFromTextScan: 0, textSecretLeaks: 0, pngPixelsTextScanned: false, findings: [] });
    const stagedTargets = [stagingDir, stagedSummaryPath, stagedLogPath];
    const scan1 = scanDirectoryForSecrets(stagedTargets, secrets);
    const summary = writeStaged(scan1);
    const scan2 = scanDirectoryForSecrets(stagedTargets, secrets);
    if (scan1.textSecretLeaks !== 0 || scan2.textSecretLeaks !== 0) throw new Error(`Secret scan failed: ${JSON.stringify(scan2.findings)}`);

    promoteBaselineStaging({ baselineDir, stagingDir, replaceBaseline: cli.replaceBaseline });
    fs.renameSync(stagedSummaryPath, summaryPath);
    fs.renameSync(stagedLogPath, logPath);
    const finalScan = scanDirectoryForSecrets(evidenceRoot, secrets);
    if (finalScan.textSecretLeaks !== 0) throw new Error(`Post-promotion secret scan failed: ${JSON.stringify(finalScan.findings)}`);
    console.log(JSON.stringify(summary, null, 2));
  } finally {
    process.removeListener('SIGINT', onSignal);
    process.removeListener('SIGTERM', onSignal);
    if (sessionOpened) { try { await runAgentBrowser(AB_CMD, ['--session', sessionId, 'close'], { allowFail: true }); } catch { /* no-excuse-ok: catch */ } }
    if (srv) { try { await srv.server.close(); } catch { /* no-excuse-ok: catch */ } }
    cleanupSync();
  }
}

try {
  await main();
} catch (err) { // no-excuse-ok: catch
  console.error(err?.code === 'LIVE_HOME_WRITE_REFUSED' ? err.code : (err?.stack || err?.message || String(err)));
  process.exitCode = 1;
}
