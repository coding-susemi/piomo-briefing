// Dist provenance binding, immutable atomic baseline sealing, toolchain preflight,
// icons baseline measurement, and fixture verification for the direction-hub harness.
import { spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { sha256 } from './qa-direction-hub-guards.mjs';
import { taggedError } from './qa-direction-hub-png.mjs';

export const EXPECTED_COMMIT = '4e0c131';
export const PROVENANCE_FILE = 'dist/.build-provenance.json';
export const DIST_COPIED_INPUTS = ['extension.mjs', 'src', 'assets', 'scripts/install.mjs'];
export const SOURCE_DIGEST_INPUTS = ['extension.mjs', 'src', 'assets', 'scripts/build.mjs', 'scripts/install.mjs'];
const WIN = process.platform === 'win32';

export function preflightToolchain(abCmd) {
  const nodeVersion = process.version;
  const nodeMajor = Number(/^v(\d+)/.exec(nodeVersion)?.[1] ?? 0);
  if (nodeMajor < 24) throw new Error(`Node >= 24 required, got ${nodeVersion}`);
  const bunRes = WIN
    ? spawnSync('cmd.exe', ['/d', '/c', 'bun', '--version'], { encoding: 'utf8', windowsHide: true })
    : spawnSync('bun', ['--version'], { encoding: 'utf8', windowsHide: true });
  const bunVersion = (bunRes.stdout || '').trim();
  if (bunRes.status !== 0 || bunVersion !== '1.4.0') throw new Error(`Bun === 1.4.0 required, got "${bunVersion}"`);
  const abRes = spawnSync('cmd.exe', ['/d', '/c', abCmd, '--help'], { encoding: 'utf8', windowsHide: true });
  if (abRes.status !== 0) throw new Error(`agent-browser --help failed (${abRes.status})`);
  return { nodeVersion, nodeMajor, bunVersion, agentBrowserCmd: abCmd, toolchainOk: true };
}

export function runIconsBaselineTest(repoRoot) {
  const res = spawnSync(
    process.execPath,
    ['--import', './test/helpers/refuse-live-writes.mjs', '--test', '--test-isolation=none', 'test/icons.test.mjs'],
    { cwd: repoRoot, encoding: 'utf8', windowsHide: true },
  );
  const combined = `${res.stdout || ''}\n${res.stderr || ''}`;
  const stats = JSON.parse(/icon bytes (\{[^\n]+\})/.exec(combined)?.[1] ?? 'null');
  const gm = /page growth vs ([0-9a-f]{40}): (\d+) B \(office allowance (\d+) B, office files now (\d+) B, everything else (\d+) B\)/.exec(combined);
  const tests = Number(/tests (\d+)/.exec(combined)?.[1] ?? 0);
  const passed = Number(/pass (\d+)/.exec(combined)?.[1] ?? 0);
  const failed = Number(/fail (\d+)/.exec(combined)?.[1] ?? 0);
  const baselineBytes = 563709, allowanceBytes = gm ? Number(gm[3]) : 151700, growthBudgetBytes = 81920;
  const restBytes = gm ? Number(gm[5]) : null;
  return {
    command: 'node --import ./test/helpers/refuse-live-writes.mjs --test --test-isolation=none test/icons.test.mjs',
    exitCode: res.status, tests, passed, failed,
    bytes: {
      sprite: stats?.sprite ?? null, notice: stats?.notice ?? null, script: stats?.script ?? null,
      payload: stats?.payload ?? null, page: stats?.page ?? null, baseline: baselineBytes,
      growth: gm ? Number(gm[2]) : null, office: gm ? Number(gm[4]) : null, allowance: allowanceBytes,
      rest: restBytes, growthBudget: growthBudgetBytes,
      ceiling: baselineBytes + allowanceBytes + growthBudgetBytes,
      overage: restBytes !== null ? restBytes - growthBudgetBytes : null,
    },
    baselineTree: gm?.[1] ?? null,
    expectedPreExistingFailureOnly: res.status === 1 && tests === 10 && passed === 9 && failed === 1,
  };
}

export function digestRelPaths(baseDir, relPaths, opts = {}) {
  const exclude = opts.excludeRel || new Set();
  const entries = [];
  let maxMtimeMs = 0;
  const walk = (abs, rel) => {
    const st = fs.statSync(abs);
    if (st.isDirectory()) {
      for (const name of fs.readdirSync(abs).sort()) {
        const childRel = rel === '.' ? name : `${rel}/${name}`;
        if (!exclude.has(childRel)) walk(path.join(abs, name), childRel);
      }
    } else if (st.isFile()) {
      if (st.mtimeMs > maxMtimeMs) maxMtimeMs = st.mtimeMs;
      entries.push([rel, sha256(fs.readFileSync(abs))]);
    }
  };
  for (const rel of [...relPaths].sort()) {
    const abs = rel === '.' ? baseDir : path.join(baseDir, rel);
    if (!fs.existsSync(abs)) throw taggedError('STALE_DIST_PROVENANCE', `missing path: ${rel}`);
    walk(abs, rel);
  }
  entries.sort((a, b) => a[0].localeCompare(b[0]));
  const h = createHash('sha256');
  for (const [rel, digest] of entries) h.update(`${rel}\0${digest}\n`);
  return { sha256: h.digest('hex'), fileCount: entries.length, maxMtimeMs: Math.round(maxMtimeMs) };
}

export function verifyDistProvenance({ repoRoot, commit, headSha = '', expectedCommit = EXPECTED_COMMIT }) {
  if (commit !== expectedCommit || (headSha && !headSha.startsWith(expectedCommit))) {
    throw taggedError('EXPECTED_COMMIT_MISMATCH', `want=${expectedCommit} got=${commit} (${headSha})`);
  }
  const distDir = path.join(repoRoot, 'dist');
  const distServer = path.join(distDir, 'src', 'server.mjs');
  const stampPath = path.join(repoRoot, PROVENANCE_FILE);
  if (!fs.existsSync(distServer) || !fs.existsSync(stampPath)) {
    throw taggedError('STALE_DIST_PROVENANCE', 'missing dist/src/server.mjs or dist/.build-provenance.json');
  }
  const stamp = JSON.parse(fs.readFileSync(stampPath, 'utf8'));
  const source = digestRelPaths(repoRoot, SOURCE_DIGEST_INPUTS);
  const srcCopied = digestRelPaths(repoRoot, DIST_COPIED_INPUTS);
  const dist = digestRelPaths(distDir, ['.'], { excludeRel: new Set(['.build-provenance.json']) });
  const mismatches = [];
  if (stamp.expectedCommit !== expectedCommit || stamp.commit !== commit) mismatches.push(`commit(${stamp.commit}!=${commit})`);
  if (headSha && stamp.headSha !== headSha) mismatches.push('headSha');
  if (stamp.sourceDigest !== source.sha256) mismatches.push('sourceDigest');
  if (stamp.distDigest !== dist.sha256) mismatches.push('distDigest');
  if (srcCopied.sha256 !== dist.sha256) mismatches.push('distContentDivergedFromSource');
  if (source.maxMtimeMs > Number(stamp.builtAtMs || 0) + 5000) mismatches.push('sourceNewerThanBuildStamp');
  if (mismatches.length > 0) throw taggedError('STALE_DIST_PROVENANCE', mismatches.join(', '));
  return {
    entry: 'dist/src/server.mjs', builtDuringRun: Boolean(stamp.builtDuringRun), expectedCommit, commit, headSha,
    sourceDigest: source.sha256, distDigest: dist.sha256, sourceFileCount: source.fileCount, distFileCount: dist.fileCount,
    provenanceVerified: true, sourceInputs: SOURCE_DIGEST_INPUTS, provenanceStampPath: PROVENANCE_FILE,
  };
}

export function rebuildAndStampDist({ repoRoot, commit, headSha, expectedCommit = EXPECTED_COMMIT }) {
  if (commit !== expectedCommit || !headSha.startsWith(expectedCommit)) {
    throw taggedError('EXPECTED_COMMIT_MISMATCH', `want=${expectedCommit} got=${commit} (${headSha})`);
  }
  const res = spawnSync(process.execPath, ['--import', './test/helpers/refuse-live-writes.mjs', 'scripts/build.mjs'],
    { cwd: repoRoot, encoding: 'utf8', windowsHide: true });
  if (res.status !== 0) throw new Error(`Worktree build failed (${res.status}): ${res.stderr || res.stdout}`);
  const source = digestRelPaths(repoRoot, SOURCE_DIGEST_INPUTS);
  const dist = digestRelPaths(path.join(repoRoot, 'dist'), ['.'], { excludeRel: new Set(['.build-provenance.json']) });
  const stamp = {
    schema: 'dist-provenance/v1', expectedCommit, commit, headSha, builtDuringRun: true,
    sourceDigest: source.sha256, distDigest: dist.sha256, builtAt: new Date().toISOString(), builtAtMs: Date.now(),
  };
  fs.writeFileSync(path.join(repoRoot, PROVENANCE_FILE), JSON.stringify(stamp, null, 2) + '\n');
  return verifyDistProvenance({ repoRoot, commit, headSha, expectedCommit });
}

export function assertBaselineWritable(baselineDir, replaceBaseline) {
  const manifestPath = path.join(baselineDir, 'manifest.json');
  if (fs.existsSync(manifestPath) && !replaceBaseline) {
    throw taggedError('BASELINE_ALREADY_SEALED', `${manifestPath} already exists (pass --replace-baseline to replace)`);
  }
}

export function promoteBaselineStaging({ baselineDir, stagingDir, replaceBaseline }) {
  assertBaselineWritable(baselineDir, replaceBaseline);
  const backupDir = `${baselineDir}.prev-${Date.now()}-${randomBytes(3).toString('hex')}`;
  let movedOld = false;
  try {
    if (fs.existsSync(baselineDir)) { fs.renameSync(baselineDir, backupDir); movedOld = true; }
    fs.renameSync(stagingDir, baselineDir);
  } catch (err) {
    if (movedOld && !fs.existsSync(baselineDir) && fs.existsSync(backupDir)) {
      try { fs.renameSync(backupDir, baselineDir); } catch { /* no-excuse-ok: catch */ }
    }
    throw err;
  }
  if (movedOld && fs.existsSync(backupDir)) fs.rmSync(backupDir, { recursive: true, force: true });
}

export function verifyDirectionHubFixtures(fixturesRoot, scanFn) {
  const files = [];
  const walk = (dir) => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const p = path.join(dir, ent.name);
      if (ent.isDirectory()) walk(p);
      else if (ent.isFile()) files.push({ rel: path.relative(fixturesRoot, p).split(path.sep).join('/'), abs: p });
    }
  };
  walk(fixturesRoot);
  const privacyLeaks = [], fileInventory = [];
  let totalBytes = 0, malformedOk = false, oversizedBytes = 0, truncatedOk = false, validJsonOk = true;
  for (const f of files) {
    const buf = fs.readFileSync(f.abs), txt = buf.toString('utf8');
    totalBytes += buf.length;
    fileInventory.push({ rel: f.rel, bytes: buf.length, sha256: sha256(buf) });
    for (const m of txt.matchAll(/Users[^A-Za-z0-9]+([A-Za-z0-9_-]+)/gi)) if (m[1] !== 'TESTUSER') privacyLeaks.push({ file: f.rel, user: m[1] });
    if (/orca[\\/]projects|\.omo-stable-500|\.dori[\\/]state/i.test(txt)) privacyLeaks.push({ file: f.rel, kind: 'real-path' });
    if (f.rel === 'lanes/edge-malformed-json.json') { try { JSON.parse(txt); } catch { malformedOk = true; } }
    else if (f.rel.endsWith('.json')) { try { JSON.parse(txt); } catch { validJsonOk = false; } }
    if (f.rel === 'lanes/edge-oversized-note/report.md') oversizedBytes = buf.length;
    if (f.rel === 'lanes/edge-truncated-utf8/reports.jsonl') {
      const lastLine = txt.split(/\r?\n/).filter(Boolean).at(-1) || '';
      let lastBroken = false;
      try { JSON.parse(lastLine); } catch { lastBroken = true; }
      truncatedOk = txt.includes('\uFFFD') && lastBroken;
    }
  }
  const secretScan = scanFn(fixturesRoot, []);
  const ok = files.length === 15 && secretScan.textFilesScanned === files.length && secretScan.textSecretLeaks === 0
    && privacyLeaks.length === 0 && malformedOk && oversizedBytes > 65536 && truncatedOk && validJsonOk;
  return {
    ok, root: fixturesRoot, fileCount: files.length, totalBytes, files: fileInventory, secretScan, privacyLeaks,
    edgeChecks: { malformedJsonRejected: malformedOk, oversizedReportBytes: oversizedBytes, oversizedOver64KiB: oversizedBytes > 65536, truncatedUtf8Detected: truncatedOk, otherJsonFilesValid: validJsonOk },
  };
}
