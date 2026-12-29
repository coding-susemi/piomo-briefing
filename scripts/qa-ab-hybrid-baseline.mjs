#!/usr/bin/env node
// Todo 1 BEFORE baseline & gen-67 defect reproduction harness for briefing-uxui-ab-hybrid-20261229.
// Run via:
//   node --import ./test/helpers/refuse-live-writes.mjs scripts/qa-ab-hybrid-baseline.mjs
//   node --import ./test/helpers/refuse-live-writes.mjs scripts/qa-ab-hybrid-baseline.mjs --selftest-link-guard
//   node --import ./test/helpers/refuse-live-writes.mjs scripts/qa-ab-hybrid-baseline.mjs --selftest-session-guard
//   node --import ./test/helpers/refuse-live-writes.mjs scripts/qa-ab-hybrid-baseline.mjs --selftest-guards
import '../test/helpers/refuse-live-writes.mjs';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const SCRIPT_FILE = fileURLToPath(import.meta.url);
const REPO_ROOT = path.resolve(path.dirname(SCRIPT_FILE), '..');
const LIVE_STATE_DIR = 'C:/Users/USER/.omo-stable-500/home/.omo/agent/briefing/state';
const AB_CMD = 'C:\\Users\\USER\\.local\\bin\\agent-browser.cmd';
const EVIDENCE_ROOT = 'C:/Users/USER/orca/projects/piomo-briefing/.omo/evidence/briefing-uxui-ab-hybrid-20261229';
const BASELINE_DIR = path.join(EVIDENCE_ROOT, 'baseline');
const MANIFEST_PATH = path.join(BASELINE_DIR, 'manifest.json');
const SUMMARY_PATH = path.join(EVIDENCE_ROOT, 'task-1-briefing-uxui-ab-hybrid-20261229.json');
const WIN = process.platform === 'win32';
const PLAN_ID_RE = /^p[0-9a-f]{12}$/;
const SESSION_PREFIX = 'omo-ab-before-';

const VIEWPORTS = [
  { tag: '1440x900', width: 1440, height: 900, fontScale: 1, secondary: true },
  { tag: '1024x768', width: 1024, height: 768, fontScale: 1, secondary: false },
  { tag: '390x844', width: 390, height: 844, fontScale: 1, secondary: true },
  { tag: '360x800-130pct', width: 360, height: 800, fontScale: 1.3, secondary: false },
  { tag: '1920x1080', width: 1920, height: 1080, fontScale: 1, secondary: false },
];
const THEMES = ['light', 'dark'];
const HUB_TABS = ['progress', 'decisions', 'compare', 'results', 'knowledge'];
const SECONDARY_SURFACES = ['plans', 'memento', 'settings', 'conv'];

// Top-level generated outputs/locks excluded from live state copy; server regenerates
// project-data and roadmap-data cleanly inside the disposable mkdtemp() directory.
const EXCLUDED_TOP = new Set([
  'roadmap-data',
  'project-data',
  'server.json',
  'server.want',
  'server.lock',
  'render.lock',
  'data.js',
  'folded.js',
  'index.html',
]);

class LinkGuardError extends Error {
  constructor(reason, rel, detail = '') {
    super(`LINK_GUARD_REJECTED (${reason}): ${rel}${detail ? ` (${detail})` : ''}`);
    this.code = 'LINK_GUARD_REJECTED';
    this.reason = reason;
    this.rel = rel;
  }
}

class SessionGuardError extends Error {
  constructor(reason, detail = '') {
    super(`SESSION_GUARD_FAILED (${reason})${detail ? `: ${detail}` : ''}`);
    this.code = 'SESSION_GUARD_FAILED';
    this.reason = reason;
  }
}

const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');

function normWin(p) {
  const s = path.resolve(p).replace(/\\/g, '/').replace(/\/+$/, '');
  return WIN ? s.toLowerCase() : s;
}

function isExcludedEntry(rel, name, isTop) {
  if (isTop && (EXCLUDED_TOP.has(name) || /\.bak-/.test(name))) return true;
  if (name === 'server.json' || name === 'server.want') return true;
  if (/(?:^|\.)lock(?:\.|$)/i.test(name) || /\.lock\.stale-/i.test(name) || /\.tmp(?:\.|$)/i.test(name)) return true;
  return false;
}

function assertNotLink(fullPath, expectedRealPath, rel) {
  const lst = fs.lstatSync(fullPath);
  if (lst.isSymbolicLink()) {
    throw new LinkGuardError('SYMLINK_OR_JUNCTION', rel, 'lstat.isSymbolicLink()=true');
  }
  if (!lst.isFile() && !lst.isDirectory()) {
    throw new LinkGuardError('NON_REGULAR_ENTRY', rel, `mode=${lst.mode}`);
  }
  const realActual = normWin(fs.realpathSync.native(fullPath));
  const realExpected = normWin(expectedRealPath);
  if (realActual !== realExpected) {
    throw new LinkGuardError('REPARSE_OR_JUNCTION', rel, `realpath diverged`);
  }
  if (lst.isFile() && lst.nlink !== 1) {
    throw new LinkGuardError('HARDLINK', rel, `nlink=${lst.nlink}`);
  }
  return lst;
}

function digestFileMap(fileMap) {
  const h = createHash('sha256');
  const keys = [...fileMap.keys()].sort();
  for (const k of keys) {
    h.update(k);
    h.update('\0');
    h.update(fileMap.get(k));
    h.update('\n');
  }
  return h.digest('hex');
}

function extractCoreOwnerSessions(stateDir) {
  const owners = new Set();
  const regPath = path.join(stateDir, 'board-v1', 'registry.json');
  try {
    const reg = JSON.parse(fs.readFileSync(regPath, 'utf8'));
    for (const p of Array.isArray(reg?.projects) ? reg.projects : []) {
      if (typeof p?.ownerSessionId === 'string' && p.ownerSessionId) owners.add(p.ownerSessionId);
    }
  } catch { /* ignore if fixture has no registry */ }
  return owners;
}

function isCoreRel(rel, ownerSessions) {
  const top = rel.split('/')[0];
  if (['board-v1', 'decisions', 'answers', 'decision-closures', 'claims', 'receipts', 'hold-notices', 'mirror', 'plans', 'settings.json'].includes(top)) {
    return true;
  }
  if (top === 'sessions') {
    const sid = rel.split('/')[1];
    return ownerSessions.has(sid);
  }
  return false;
}

// Safely copy regular files & directories only from srcRoot to dstRoot, enforcing
// Windows NTFS lstatSync + realpathSync.native + nlink===1 guards without following links.
function copyStateSafe(srcRoot, dstRoot, { allowTransientSessionEnoent = false } = {}) {
  const srcRootLst = fs.lstatSync(srcRoot);
  if (srcRootLst.isSymbolicLink() || !srcRootLst.isDirectory()) {
    throw new LinkGuardError('ROOT_NOT_REAL_DIR', '.');
  }
  const srcRealRoot = fs.realpathSync.native(srcRoot);
  fs.mkdirSync(dstRoot, { recursive: true });

  const fileHashes = new Map();
  let dirsCopied = 0;
  let filesCopied = 0;
  let bytesCopied = 0;
  let excludedCount = 0;

  function walk(curSrc, curDst, relPrefix) {
    const entries = fs.readdirSync(curSrc).sort();
    for (const name of entries) {
      const rel = relPrefix ? `${relPrefix}/${name}` : name;
      const isTop = !relPrefix;
      if (isExcludedEntry(rel, name, isTop)) {
        excludedCount++;
        continue;
      }
      const srcPath = path.join(curSrc, name);
      const dstPath = path.join(curDst, name);
      const expectedReal = path.join(srcRealRoot, ...rel.split('/'));
      let lst;
      try {
        lst = assertNotLink(srcPath, expectedReal, rel);
      } catch (err) {
        if (allowTransientSessionEnoent && err?.code === 'ENOENT' && rel.startsWith('sessions/')) continue;
        throw err;
      }
      if (lst.isDirectory()) {
        fs.mkdirSync(dstPath, { recursive: true });
        dirsCopied++;
        walk(srcPath, dstPath, rel);
      } else if (lst.isFile()) {
        let data;
        try {
          data = fs.readFileSync(srcPath);
        } catch (err) {
          if (allowTransientSessionEnoent && err?.code === 'ENOENT' && rel.startsWith('sessions/')) continue;
          throw err;
        }
        fs.writeFileSync(dstPath, data, { flag: 'wx' });
        fileHashes.set(rel, sha256(data));
        filesCopied++;
        bytesCopied += data.length;
      }
    }
  }

  walk(srcRoot, dstRoot, '');
  const ownerSessions = extractCoreOwnerSessions(dstRoot);
  const coreHashes = new Map([...fileHashes.entries()].filter(([rel]) => isCoreRel(rel, ownerSessions)));
  return {
    dirsCopied,
    filesCopied,
    bytesCopied,
    excludedCount,
    fileHashes,
    ownerSessions: [...ownerSessions].sort(),
    treeSha256: digestFileMap(fileHashes),
    coreSha256: digestFileMap(coreHashes),
  };
}

// Perform a fresh full path-set enumeration of srcRoot (using the same exclusions and NTFS link
// guards as copyStateSafe) and distinguish coreStateExactMatch vs fullTreeExactMatch honestly,
// reporting added, removed, and changed paths explicitly.
function rehashLiveSnapshot(srcRoot, beforeHashes, ownerSessions, { allowTransientSessionEnoent = false } = {}) {
  const srcRootLst = fs.lstatSync(srcRoot);
  if (srcRootLst.isSymbolicLink() || !srcRootLst.isDirectory()) {
    throw new LinkGuardError('ROOT_NOT_REAL_DIR', '.');
  }
  const srcRealRoot = fs.realpathSync.native(srcRoot);
  const afterHashes = new Map();

  function walk(curSrc, relPrefix) {
    let entries;
    try {
      entries = fs.readdirSync(curSrc).sort();
    } catch (err) {
      if (allowTransientSessionEnoent && err?.code === 'ENOENT' && relPrefix.startsWith('sessions')) return;
      throw err;
    }
    for (const name of entries) {
      const rel = relPrefix ? `${relPrefix}/${name}` : name;
      const isTop = !relPrefix;
      if (isExcludedEntry(rel, name, isTop)) continue;
      const srcPath = path.join(curSrc, name);
      const expectedReal = path.join(srcRealRoot, ...rel.split('/'));
      let lst;
      try {
        lst = assertNotLink(srcPath, expectedReal, rel);
      } catch (err) {
        if (allowTransientSessionEnoent && err?.code === 'ENOENT' && rel.startsWith('sessions/')) continue;
        throw err;
      }
      if (lst.isDirectory()) {
        walk(srcPath, rel);
      } else if (lst.isFile()) {
        let data;
        try {
          data = fs.readFileSync(srcPath);
        } catch (err) {
          if (allowTransientSessionEnoent && err?.code === 'ENOENT' && rel.startsWith('sessions/')) continue;
          throw err;
        }
        afterHashes.set(rel, sha256(data));
      }
    }
  }

  walk(srcRoot, '');

  const ownerSet = new Set(ownerSessions);
  const added = [];
  const removed = [];
  const changed = [];

  const beforeKeys = [...beforeHashes.keys()].sort();
  const afterKeys = [...afterHashes.keys()].sort();

  for (const rel of afterKeys) {
    if (!beforeHashes.has(rel)) {
      added.push({ rel, afterSha: afterHashes.get(rel), isCore: isCoreRel(rel, ownerSet) });
    }
  }
  for (const rel of beforeKeys) {
    const beforeSha = beforeHashes.get(rel);
    if (!afterHashes.has(rel)) {
      removed.push({ rel, beforeSha, isCore: isCoreRel(rel, ownerSet) });
    } else {
      const afterSha = afterHashes.get(rel);
      if (afterSha !== beforeSha) {
        changed.push({ rel, beforeSha, afterSha, isCore: isCoreRel(rel, ownerSet) });
      }
    }
  }

  const coreBefore = new Map([...beforeHashes.entries()].filter(([rel]) => isCoreRel(rel, ownerSet)));
  const coreAfter = new Map([...afterHashes.entries()].filter(([rel]) => isCoreRel(rel, ownerSet)));
  const coreAdded = added.filter((d) => d.isCore);
  const coreRemoved = removed.filter((d) => d.isCore);
  const coreChanged = changed.filter((d) => d.isCore);

  const beforeTreeSha256 = digestFileMap(beforeHashes);
  const afterTreeSha256 = digestFileMap(afterHashes);
  const beforeCoreSha256 = digestFileMap(coreBefore);
  const afterCoreSha256 = digestFileMap(coreAfter);

  const coreStateExactMatch = beforeCoreSha256 === afterCoreSha256
    && coreAdded.length === 0
    && coreRemoved.length === 0
    && coreChanged.length === 0;
  const fullTreeExactMatch = beforeTreeSha256 === afterTreeSha256
    && added.length === 0
    && removed.length === 0
    && changed.length === 0;

  return {
    beforeFileCount: beforeHashes.size,
    afterFileCount: afterHashes.size,
    beforeTreeSha256,
    treeSha256: afterTreeSha256,
    afterTreeSha256,
    beforeCoreSha256,
    coreSha256: afterCoreSha256,
    afterCoreSha256,
    coreStateExactMatch,
    fullTreeExactMatch,
    added,
    removed,
    missing: removed.map((r) => r.rel),
    changed,
    coreAdded,
    coreRemoved,
    coreChanged,
  };
}

function sanitizeSessionName(name) {
  if (typeof name !== 'string') return '<non-string>';
  if (
    /^[A-Za-z0-9._:-]{1,96}$/.test(name)
    && !/[0-9a-f]{32,}/i.test(name)
    && !/(?:token|secret|bearer|apikey|password)/i.test(name)
  ) {
    return name;
  }
  return `<redacted-session:${sha256(Buffer.from(name, 'utf8')).slice(0, 12)}>`;
}

const SESSION_ENTRY_FORBIDDEN_RE = /[\s\u0000-\u001f\u007f-\u009f]/;
const FATAL_STDERR_RE = /\b(?:fatal|panic|error|exception|unhandled|traceback|segfault|abort(?:ed)?|crash(?:ed)?|failed|failure|cannot\s+connect|connection\s+refused|daemon\s+(?:died|exited|unavailable|stopped)|econnrefused|econnreset|enoent|eperm|eacces|etimedout|err_[a-z0-9_]+|sig(?:kill|segv|abrt|bus))\b/i;

// Strict fail-closed validation of `agent-browser session list --json`.
// Never coerces missing/invalid `data.sessions` to `[]`; verifies exitCode===0, no fatal stderr,
// valid JSON, `success===true`, `Array.isArray(parsed.data.sessions)`, well-formed non-blank
// string entries (no leading/trailing/internal whitespace or control chars), and case-insensitive
// complete absence of the entire `omo-ab-before-` prefix.
function validateSessionListTeardown(listRes, { sessionId, prefix = SESSION_PREFIX } = {}) {
  if (!listRes || typeof listRes !== 'object') {
    throw new SessionGuardError('INVALID_RESULT', 'Missing agent-browser session list result');
  }
  const stderrRaw = typeof listRes.stderr === 'string'
    ? listRes.stderr
    : Buffer.isBuffer(listRes.stderr)
      ? listRes.stderr.toString('utf8')
      : '';
  const stderrBytes = Buffer.byteLength(stderrRaw, 'utf8');
  const stderrNonEmpty = stderrBytes > 0;
  const stderrTrimmed = stderrRaw.trim();

  if (listRes.status !== 0) {
    throw new SessionGuardError(
      'NON_ZERO_EXIT',
      `agent-browser session list --json exited with status=${listRes.status} (stderrNonEmpty=${stderrNonEmpty}, stderrBytes=${stderrBytes})`,
    );
  }
  if (stderrTrimmed.length > 0 && FATAL_STDERR_RE.test(stderrRaw)) {
    throw new SessionGuardError(
      'NON_EMPTY_ERROR_STDERR',
      `agent-browser session list --json emitted fatal error output on stderr (stderrNonEmpty=${stderrNonEmpty}, stderrBytes=${stderrBytes})`,
    );
  }
  const raw = typeof listRes.stdout === 'string' ? listRes.stdout.trim() : '';
  if (!raw) {
    throw new SessionGuardError('EMPTY_STDOUT', 'agent-browser session list --json returned empty stdout');
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new SessionGuardError('INVALID_JSON', err?.message || 'JSON parse failed');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new SessionGuardError('INVALID_ROOT_SCHEMA', 'Expected JSON object from session list --json');
  }
  if (parsed.success !== true) {
    throw new SessionGuardError('CLI_SUCCESS_FALSE', `Expected success===true, got ${JSON.stringify(parsed.success)}`);
  }
  if (!parsed.data || typeof parsed.data !== 'object' || Array.isArray(parsed.data)) {
    throw new SessionGuardError('INVALID_DATA_SCHEMA', 'Expected parsed.data to be an object');
  }
  if (!Array.isArray(parsed.data.sessions)) {
    throw new SessionGuardError('INVALID_SESSIONS_SCHEMA', 'Expected parsed.data.sessions to be an array');
  }
  const sessions = parsed.data.sessions;
  for (let i = 0; i < sessions.length; i++) {
    const entry = sessions[i];
    if (typeof entry !== 'string' || entry.length === 0) {
      throw new SessionGuardError('INVALID_SESSION_ENTRY', `Expected parsed.data.sessions[${i}] to be a non-empty string`);
    }
    if (entry.trim().length === 0) {
      throw new SessionGuardError('INVALID_SESSION_ENTRY', `Expected parsed.data.sessions[${i}] to be a non-blank string`);
    }
    if (entry !== entry.trim() || SESSION_ENTRY_FORBIDDEN_RE.test(entry)) {
      throw new SessionGuardError(
        'INVALID_SESSION_ENTRY',
        `Malformed session entry at parsed.data.sessions[${i}] (whitespace or control characters rejected)`,
      );
    }
  }

  const sanitizedResponse = {
    exitCode: listRes.status,
    success: true,
    stderrNonEmpty,
    stderrBytes,
    data: {
      sessions: sessions.map((s) => sanitizeSessionName(s)),
    },
  };

  const prefixLower = typeof prefix === 'string' ? prefix.toLowerCase() : '';
  const sessionIdLower = typeof sessionId === 'string' && sessionId.length > 0 ? sessionId.toLowerCase() : '';
  const survivingPrefixSessions = prefixLower
    ? sessions.filter((s) => s.toLowerCase().startsWith(prefixLower))
    : [];
  const survivingExactSessions = sessionIdLower
    ? sessions.filter((s) => s.toLowerCase() === sessionIdLower)
    : [];
  if (survivingExactSessions.length > 0 || survivingPrefixSessions.length > 0) {
    const survivingSanitized = [...new Set([
      ...survivingExactSessions.map((s) => sanitizeSessionName(s)),
      ...survivingPrefixSessions.map((s) => sanitizeSessionName(s)),
    ])];
    throw new SessionGuardError(
      'SURVIVING_BASELINE_SESSION',
      `Found surviving baseline session(s) matching prefix "${prefix}": ${JSON.stringify(survivingSanitized)}`,
    );
  }

  return {
    ok: true,
    sessionId: sessionId || null,
    sessionPrefixChecked: prefix,
    sessionAbsent: true,
    prefixAbsent: true,
    survivingPrefixSessions: [],
    otherActiveSessionsCount: sessions.length,
    stderrNonEmpty,
    stderrBytes,
    sessionListResponse: sanitizedResponse,
  };
}

function runSelftestLinkGuard({ print = true } = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ab-linkguard-selftest-'));
  const results = {};
  try {
    // Case 1: Windows NTFS directory junction pointing to outside secret dir
    const outsideDir = path.join(tmp, 'outside-secret');
    fs.mkdirSync(outsideDir);
    fs.writeFileSync(path.join(outsideDir, 'canary-secret.txt'), 'TOP_SECRET_MUST_NOT_FOLLOW');
    const srcJunc = path.join(tmp, 'src-junction');
    const dstJunc = path.join(tmp, 'dst-junction');
    fs.mkdirSync(srcJunc);
    fs.writeFileSync(path.join(srcJunc, 'normal.json'), '{"ok":true}');
    fs.symlinkSync(outsideDir, path.join(srcJunc, 'evil-junction'), 'junction');

    const r1 = spawnSync(
      process.execPath,
      ['--import', './test/helpers/refuse-live-writes.mjs', SCRIPT_FILE, '--copy-only-test', srcJunc, dstJunc],
      { cwd: REPO_ROOT, encoding: 'utf8', windowsHide: true },
    );
    const canaryCopied = fs.existsSync(path.join(dstJunc, 'evil-junction', 'canary-secret.txt'));
    results.junctionTest = {
      exitCode: r1.status,
      rejected: r1.status !== 0 && /LINK_GUARD_REJECTED/.test(r1.stderr || ''),
      canaryCopied,
      stderr: (r1.stderr || '').trim().split(/\r?\n/)[0] || '',
    };

    // Case 2: NTFS hardlink (nlink === 2)
    const outsideFile = path.join(tmp, 'outside-file.json');
    fs.writeFileSync(outsideFile, '{"hardlinked":true}');
    const srcHard = path.join(tmp, 'src-hardlink');
    const dstHard = path.join(tmp, 'dst-hardlink');
    fs.mkdirSync(srcHard);
    fs.linkSync(outsideFile, path.join(srcHard, 'evil-hardlink.json'));

    const r2 = spawnSync(
      process.execPath,
      ['--import', './test/helpers/refuse-live-writes.mjs', SCRIPT_FILE, '--copy-only-test', srcHard, dstHard],
      { cwd: REPO_ROOT, encoding: 'utf8', windowsHide: true },
    );
    const hardlinkCopied = fs.existsSync(path.join(dstHard, 'evil-hardlink.json'));
    results.hardlinkTest = {
      exitCode: r2.status,
      rejected: r2.status !== 0 && /LINK_GUARD_REJECTED/.test(r2.stderr || ''),
      hardlinkCopied,
      stderr: (r2.stderr || '').trim().split(/\r?\n/)[0] || '',
    };

    const ok = results.junctionTest.rejected && !results.junctionTest.canaryCopied
      && results.hardlinkTest.rejected && !results.hardlinkTest.hardlinkCopied;
    const out = { selftest: 'link-guard', ok, ...results };
    if (print) {
      console.log(JSON.stringify(out, null, 2));
      if (!ok) process.exitCode = 1;
    }
    return out;
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
    if (fs.existsSync(tmp)) throw new Error(`Selftest temp cleanup failed: ${tmp}`);
  }
}

function runSelftestSessionGuard({ print = true } = {}) {
  const expectFail = (res, opts, expectedReason) => {
    try {
      validateSessionListTeardown(res, opts);
      return { rejected: false, expectedReason, actualReason: null, message: 'Unexpectedly passed' };
    } catch (err) {
      const rejected = err?.code === 'SESSION_GUARD_FAILED' && err?.reason === expectedReason;
      return {
        rejected,
        expectedReason,
        actualCode: err?.code || null,
        actualReason: err?.reason || null,
        message: err?.message || String(err),
      };
    }
  };

  const cases = {
    nonZeroExit: expectFail(
      { status: 1, stdout: '{"success":true,"data":{"sessions":[]}}', stderr: 'daemon unavailable' },
      { sessionId: 'omo-ab-before-current' },
      'NON_ZERO_EXIT',
    ),
    invalidJson: expectFail(
      { status: 0, stdout: 'not valid json', stderr: '' },
      { sessionId: 'omo-ab-before-current' },
      'INVALID_JSON',
    ),
    cliSuccessFalse: expectFail(
      { status: 0, stdout: '{"success":false,"data":{"sessions":[]}}', stderr: '' },
      { sessionId: 'omo-ab-before-current' },
      'CLI_SUCCESS_FALSE',
    ),
    missingDataSessions: expectFail(
      { status: 0, stdout: '{"success":true,"data":{}}', stderr: '' },
      { sessionId: 'omo-ab-before-current' },
      'INVALID_SESSIONS_SCHEMA',
    ),
    nonArrayDataSessions: expectFail(
      { status: 0, stdout: '{"success":true,"data":{"sessions":"none"}}', stderr: '' },
      { sessionId: 'omo-ab-before-current' },
      'INVALID_SESSIONS_SCHEMA',
    ),
    nullDataObject: expectFail(
      { status: 0, stdout: '{"success":true,"data":null}', stderr: '' },
      { sessionId: 'omo-ab-before-current' },
      'INVALID_DATA_SCHEMA',
    ),
    nonStringSessionEntry: expectFail(
      { status: 0, stdout: '{"success":true,"data":{"sessions":[123]}}', stderr: '' },
      { sessionId: 'omo-ab-before-current' },
      'INVALID_SESSION_ENTRY',
    ),
    whitespaceOnlySessionEntry: expectFail(
      { status: 0, stdout: '{"success":true,"data":{"sessions":["   "]}}', stderr: '' },
      { sessionId: 'omo-ab-before-current' },
      'INVALID_SESSION_ENTRY',
    ),
    whitespacePaddedPrefixSessionEntry: expectFail(
      { status: 0, stdout: '{"success":true,"data":{"sessions":[" omo-ab-before-stale "]}}', stderr: '' },
      { sessionId: 'omo-ab-before-current' },
      'INVALID_SESSION_ENTRY',
    ),
    whitespacePaddedValidSessionEntry: expectFail(
      { status: 0, stdout: '{"success":true,"data":{"sessions":[" valid "]}}', stderr: '' },
      { sessionId: 'omo-ab-before-current' },
      'INVALID_SESSION_ENTRY',
    ),
    controlCharSessionEntry: expectFail(
      { status: 0, stdout: '{"success":true,"data":{"sessions":["a\\nb"]}}', stderr: '' },
      { sessionId: 'omo-ab-before-current' },
      'INVALID_SESSION_ENTRY',
    ),
    nulControlCharSessionEntry: expectFail(
      { status: 0, stdout: '{"success":true,"data":{"sessions":["a\\u0000b"]}}', stderr: '' },
      { sessionId: 'omo-ab-before-current' },
      'INVALID_SESSION_ENTRY',
    ),
    internalSpaceSessionEntry: expectFail(
      { status: 0, stdout: '{"success":true,"data":{"sessions":["a b"]}}', stderr: '' },
      { sessionId: 'omo-ab-before-current' },
      'INVALID_SESSION_ENTRY',
    ),
    survivingStalePrefix: expectFail(
      { status: 0, stdout: '{"success":true,"data":{"sessions":["unrelated-session","omo-ab-before-stale"]}}', stderr: '' },
      { sessionId: 'omo-ab-before-current' },
      'SURVIVING_BASELINE_SESSION',
    ),
    caseVariantSurvivingPrefix: expectFail(
      { status: 0, stdout: '{"success":true,"data":{"sessions":["OMO-AB-BEFORE-stale"]}}', stderr: '' },
      { sessionId: 'omo-ab-before-current' },
      'SURVIVING_BASELINE_SESSION',
    ),
    fatalStderr: expectFail(
      { status: 0, stdout: '{"success":true,"data":{"sessions":[]}}', stderr: 'Error: daemon crashed' },
      { sessionId: 'omo-ab-before-current' },
      'NON_EMPTY_ERROR_STDERR',
    ),
  };

  let validEmpty;
  try {
    const r = validateSessionListTeardown(
      { status: 0, stdout: '{"success":true,"data":{"sessions":[]}}', stderr: '' },
      { sessionId: 'omo-ab-before-current' },
    );
    validEmpty = {
      passed: r.ok === true && r.sessionAbsent === true && r.prefixAbsent === true
        && r.otherActiveSessionsCount === 0
        && r.stderrNonEmpty === false && r.stderrBytes === 0
        && r.sessionListResponse?.stderrNonEmpty === false && r.sessionListResponse?.stderrBytes === 0
        && Array.isArray(r.sessionListResponse?.data?.sessions),
      result: r,
    };
  } catch (err) {
    validEmpty = { passed: false, message: err?.message || String(err) };
  }

  let validWhitespaceStderr;
  try {
    const r = validateSessionListTeardown(
      { status: 0, stdout: '{"success":true,"data":{"sessions":[]}}', stderr: '   \n' },
      { sessionId: 'omo-ab-before-current' },
    );
    validWhitespaceStderr = {
      passed: r.ok === true && r.sessionAbsent === true && r.prefixAbsent === true
        && r.otherActiveSessionsCount === 0
        && r.stderrNonEmpty === true && r.stderrBytes === 4
        && r.sessionListResponse?.stderrNonEmpty === true && r.sessionListResponse?.stderrBytes === 4,
      result: r,
    };
  } catch (err) {
    validWhitespaceStderr = { passed: false, message: err?.message || String(err) };
  }

  let validOtherOnly;
  try {
    const r = validateSessionListTeardown(
      { status: 0, stdout: '{"success":true,"data":{"sessions":["unrelated-work"]}}', stderr: '' },
      { sessionId: 'omo-ab-before-current' },
    );
    validOtherOnly = {
      passed: r.ok === true && r.sessionAbsent === true && r.prefixAbsent === true
        && r.otherActiveSessionsCount === 1
        && r.stderrNonEmpty === false && r.stderrBytes === 0
        && r.sessionListResponse?.stderrNonEmpty === false && r.sessionListResponse?.stderrBytes === 0
        && r.sessionListResponse?.data?.sessions?.[0] === 'unrelated-work',
      result: r,
    };
  } catch (err) {
    validOtherOnly = { passed: false, message: err?.message || String(err) };
  }

  const ok = Object.values(cases).every((c) => c.rejected)
    && !/daemon crashed/i.test(cases.fatalStderr.message || '')
    && validEmpty.passed && validWhitespaceStderr.passed && validOtherOnly.passed;
  const out = {
    selftest: 'session-guard',
    ok,
    failClosedCases: cases,
    positiveCases: { validEmpty, validWhitespaceStderr, validOtherOnly },
  };
  if (print) {
    console.log(JSON.stringify(out, null, 2));
    if (!ok) process.exitCode = 1;
  }
  return out;
}

function runSelftestLiveDiffGuard({ print = true } = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ab-livediff-selftest-'));
  try {
    const src = path.join(tmp, 'src');
    const dst = path.join(tmp, 'dst');
    fs.mkdirSync(path.join(src, 'board-v1'), { recursive: true });
    fs.mkdirSync(path.join(src, 'decisions'), { recursive: true });
    fs.mkdirSync(path.join(src, 'sessions', 'owner-1'), { recursive: true });
    fs.mkdirSync(path.join(src, 'sessions', 'other-1'), { recursive: true });
    fs.writeFileSync(path.join(src, 'board-v1', 'registry.json'), JSON.stringify({ projects: [{ projectId: 'p1', ownerSessionId: 'owner-1' }] }));
    fs.writeFileSync(path.join(src, 'decisions', 'd1.json'), '{"id":"d1"}');
    fs.writeFileSync(path.join(src, 'sessions', 'owner-1', 'meta.json'), '{"sid":"owner-1"}');
    fs.writeFileSync(path.join(src, 'sessions', 'other-1', 'meta.json'), '{"sid":"other-1"}');
    fs.writeFileSync(path.join(src, 'published.json'), '{"seq":1}');

    const snap = copyStateSafe(src, dst);

    const exact = rehashLiveSnapshot(src, snap.fileHashes, snap.ownerSessions);
    const exactOk = exact.coreStateExactMatch === true && exact.fullTreeExactMatch === true
      && exact.added.length === 0 && exact.removed.length === 0 && exact.changed.length === 0;

    // Non-core mutations: add new file, modify published.json, remove other-1/meta.json
    fs.mkdirSync(path.join(src, 'sessions', 'other-2'), { recursive: true });
    fs.writeFileSync(path.join(src, 'sessions', 'other-2', 'added.json'), '{"new":true}');
    fs.writeFileSync(path.join(src, 'published.json'), '{"seq":2}');
    fs.unlinkSync(path.join(src, 'sessions', 'other-1', 'meta.json'));

    const nonCoreDiff = rehashLiveSnapshot(src, snap.fileHashes, snap.ownerSessions);
    const nonCoreOk = nonCoreDiff.coreStateExactMatch === true
      && nonCoreDiff.fullTreeExactMatch === false
      && nonCoreDiff.added.some((d) => d.rel === 'sessions/other-2/added.json' && d.isCore === false)
      && nonCoreDiff.changed.some((d) => d.rel === 'published.json' && d.isCore === false)
      && nonCoreDiff.removed.some((d) => d.rel === 'sessions/other-1/meta.json' && d.isCore === false);

    // Core file added: decisions/d2.json -> must break coreStateExactMatch as well as fullTreeExactMatch
    fs.writeFileSync(path.join(src, 'decisions', 'd2.json'), '{"id":"d2"}');
    const coreAddedDiff = rehashLiveSnapshot(src, snap.fileHashes, snap.ownerSessions);
    const coreAddedOk = coreAddedDiff.coreStateExactMatch === false
      && coreAddedDiff.fullTreeExactMatch === false
      && coreAddedDiff.coreAdded.some((d) => d.rel === 'decisions/d2.json');

    // Remove decisions/d2.json and modify core board-v1/registry.json -> must break coreStateExactMatch
    fs.unlinkSync(path.join(src, 'decisions', 'd2.json'));
    fs.writeFileSync(path.join(src, 'board-v1', 'registry.json'), JSON.stringify({ projects: [{ projectId: 'p1', ownerSessionId: 'owner-1', mutated: true }] }));
    const coreChangedDiff = rehashLiveSnapshot(src, snap.fileHashes, snap.ownerSessions);
    const coreChangedOk = coreChangedDiff.coreStateExactMatch === false
      && coreChangedDiff.fullTreeExactMatch === false
      && coreChangedDiff.coreChanged.some((d) => d.rel === 'board-v1/registry.json');

    const ok = exactOk && nonCoreOk && coreAddedOk && coreChangedOk;
    const out = {
      selftest: 'live-diff-guard',
      ok,
      cases: {
        exactMatch: { ok: exactOk, coreStateExactMatch: exact.coreStateExactMatch, fullTreeExactMatch: exact.fullTreeExactMatch },
        nonCoreAddedRemovedChanged: {
          ok: nonCoreOk,
          coreStateExactMatch: nonCoreDiff.coreStateExactMatch,
          fullTreeExactMatch: nonCoreDiff.fullTreeExactMatch,
          added: nonCoreDiff.added.map((d) => d.rel),
          removed: nonCoreDiff.removed.map((d) => d.rel),
          changed: nonCoreDiff.changed.map((d) => d.rel),
        },
        coreFileAdded: {
          ok: coreAddedOk,
          coreStateExactMatch: coreAddedDiff.coreStateExactMatch,
          fullTreeExactMatch: coreAddedDiff.fullTreeExactMatch,
          coreAdded: coreAddedDiff.coreAdded.map((d) => d.rel),
        },
        coreFileChanged: {
          ok: coreChangedOk,
          coreStateExactMatch: coreChangedDiff.coreStateExactMatch,
          fullTreeExactMatch: coreChangedDiff.fullTreeExactMatch,
          coreChanged: coreChangedDiff.coreChanged.map((d) => d.rel),
        },
      },
    };
    if (print) {
      console.log(JSON.stringify(out, null, 2));
      if (!ok) process.exitCode = 1;
    }
    return out;
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
    if (fs.existsSync(tmp)) throw new Error(`Selftest temp cleanup failed: ${tmp}`);
  }
}

function runSelftestGuards() {
  const linkGuard = runSelftestLinkGuard({ print: false });
  const sessionGuard = runSelftestSessionGuard({ print: false });
  const liveDiffGuard = runSelftestLiveDiffGuard({ print: false });
  const ok = Boolean(linkGuard.ok && sessionGuard.ok && liveDiffGuard.ok);
  const out = { selftest: 'guards', ok, linkGuard, sessionGuard, liveDiffGuard };
  console.log(JSON.stringify(out, null, 2));
  if (!ok) process.exitCode = 1;
  return out;
}

function preflightToolchain() {
  const nodeVersion = process.version;
  const nodeMajor = Number(/^v(\d+)/.exec(nodeVersion)?.[1] ?? 0);
  if (nodeMajor < 24) throw new Error(`Node >= 24 required, got ${nodeVersion}`);

  const bunRes = WIN
    ? spawnSync('cmd.exe', ['/d', '/c', 'bun', '--version'], { encoding: 'utf8', windowsHide: true })
    : spawnSync('bun', ['--version'], { encoding: 'utf8', windowsHide: true });
  const bunVersion = (bunRes.stdout || '').trim();
  if (bunRes.status !== 0 || bunVersion !== '1.4.0') {
    throw new Error(`Bun === 1.4.0 required, got status=${bunRes.status} version="${bunVersion}"`);
  }

  const abRes = spawnSync('cmd.exe', ['/d', '/c', AB_CMD, '--help'], { encoding: 'utf8', windowsHide: true });
  if (abRes.status !== 0) {
    throw new Error(`agent-browser.cmd --help failed with status ${abRes.status}: ${abRes.stderr}`);
  }

  return {
    nodeVersion,
    nodeMajor,
    bunVersion,
    agentBrowserCmd: AB_CMD,
    agentBrowserHelpExit: abRes.status,
    toolchainOk: true,
  };
}

function assertRefuseLiveWritesActive() {
  try {
    fs.openSync(path.join(LIVE_STATE_DIR, '.live-write-guard-probe'), 'wx');
  } catch (err) {
    if (err && err.code === 'LIVE_HOME_WRITE_REFUSED') {
      return { active: true, code: err.code };
    }
    throw new Error(`Expected LIVE_HOME_WRITE_REFUSED from refuse-live-writes.mjs, got: ${err?.code || err?.message}`);
  }
  throw new Error('CRITICAL: refuse-live-writes.mjs did NOT block live home write probe!');
}

function gitHeadSha() {
  return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: REPO_ROOT, encoding: 'utf8', windowsHide: true }).trim();
}

function runAgentBrowser(args, { input = undefined, allowFail = false, timeout = 120_000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn('cmd.exe', ['/d', '/c', AB_CMD, ...args], {
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try { child.kill(); } catch { /* ignore */ }
      reject(new Error(`agent-browser ${args.join(' ')} timed out after ${timeout}ms`));
    }, timeout);
    timer.unref();
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    });
    child.on('close', (status) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (!allowFail && status !== 0) {
        reject(new Error(`agent-browser ${args.join(' ')} failed (${status}): ${(stderr || stdout || '').slice(0, 600)}`));
        return;
      }
      resolve({ status, stdout, stderr });
    });
    if (input !== undefined) {
      child.stdin.end(input, 'utf8');
    } else {
      child.stdin.end();
    }
  });
}

async function abEval(session, jsCode) {
  const b64 = Buffer.from(jsCode, 'utf8').toString('base64');
  const res = await runAgentBrowser(['--session', session, 'eval', '-b', b64, '--json']);
  const parsed = JSON.parse(res.stdout.trim());
  if (!parsed.success) throw new Error(`abEval failed: ${JSON.stringify(parsed)}`);
  return parsed.data?.result;
}

async function abBatch(session, commands) {
  const res = await runAgentBrowser(['--session', session, 'batch', '--json', '--bail'], {
    input: JSON.stringify(commands),
    timeout: 180_000,
  });
  const parsed = JSON.parse(res.stdout.trim());
  const rows = Array.isArray(parsed) ? parsed : parsed?.results || parsed?.data?.results || [];
  for (const row of rows) {
    if (row && row.success === false) {
      throw new Error(`abBatch command failed: ${JSON.stringify(row)}`);
    }
  }
  return rows;
}

function validatePng(filePath, expectedWidth, expectedHeight) {
  const bytes = fs.readFileSync(filePath);
  const magic = bytes.subarray(0, 8).toString('hex');
  const ihdr = bytes.toString('ascii', 12, 16);
  const width = bytes.readUInt32BE(16);
  const height = bytes.readUInt32BE(20);
  const iend = bytes.toString('ascii', bytes.length - 8, bytes.length - 4);
  const valid = magic === '89504e470d0a1a0a'
    && ihdr === 'IHDR'
    && iend === 'IEND'
    && width === expectedWidth
    && height === expectedHeight
    && bytes.length > 100;
  if (!valid) {
    throw new Error(`Invalid PNG ${filePath}: magic=${magic} ihdr=${ihdr} ${width}x${height} (expected ${expectedWidth}x${expectedHeight}) iend=${iend} bytes=${bytes.length}`);
  }
  return {
    file: path.basename(filePath),
    magic,
    ihdr,
    iend,
    width,
    height,
    bytes: bytes.length,
    sha256: sha256(bytes),
    valid: true,
  };
}

function scanCopiedPlansForProjects(stateDir, snap, registry) {
  const plansById = new Map();
  for (const p of Array.isArray(snap?.plans) ? snap.plans : []) {
    if (typeof p?.planId === 'string' && PLAN_ID_RE.test(p.planId)) plansById.set(p.planId, p);
  }
  const sessionsByProject = new Map();
  for (const s of Array.isArray(snap?.sessions) ? snap.sessions : []) {
    const pid = s?.meta?.projectId;
    if (typeof pid === 'string' && pid) {
      if (!sessionsByProject.has(pid)) sessionsByProject.set(pid, []);
      sessionsByProject.get(pid).push(s);
    }
  }
  const out = [];
  for (const proj of Array.isArray(registry?.projects) ? registry.projects : []) {
    if (proj.deleted) continue;
    const projSessions = sessionsByProject.get(proj.projectId) || [];
    const projSids = new Set(projSessions.map((s) => s.sid));
    const claimedIds = new Set();
    const addPlanIdsFrom = (val) => {
      if (Array.isArray(val)) {
        for (const item of val) {
          const id = typeof item === 'string' ? item : item?.planId;
          if (typeof id === 'string' && PLAN_ID_RE.test(id)) claimedIds.add(id);
        }
      } else if (val && typeof val === 'object') {
        for (const key of Object.keys(val)) {
          if (PLAN_ID_RE.test(key)) claimedIds.add(key);
        }
      }
    };
    for (const s of projSessions) {
      const m = s.meta || {};
      addPlanIdsFrom(m.planIds);
      addPlanIdsFrom(m.planWrites);
      addPlanIdsFrom(m.planFiles);
    }
    for (const [planId, plan] of plansById.entries()) {
      const owner = plan?.rev?.ownerSessionId;
      if (typeof owner === 'string' && projSids.has(owner)) claimedIds.add(planId);
    }
    const foundPlans = [];
    for (const planId of [...claimedIds].sort()) {
      const rec = plansById.get(planId);
      const boxes = rec?.status?.boxes;
      if (!boxes || typeof boxes !== 'object' || Array.isArray(boxes)) continue;
      let done = 0;
      let excluded = 0;
      let total = 0;
      for (const mark of Object.values(boxes)) {
        if (mark === '~') { excluded++; continue; }
        total++;
        if (mark === 'x' || mark === 'X') done++;
      }
      foundPlans.push({ planId, done, total, excluded, statusBySessionId: rec?.status?.bySessionId ?? null });
    }
    out.push({
      projectId: proj.projectId,
      name: proj.name,
      sessionCount: projSessions.length,
      copiedLegacyPlans: foundPlans,
      hasRealLegacyProgress: foundPlans.some((p) => p.total > 0),
    });
  }
  return out;
}

function runIconsBaselineTest() {
  const res = spawnSync(
    process.execPath,
    ['--import', './test/helpers/refuse-live-writes.mjs', '--test', '--test-isolation=none', 'test/icons.test.mjs'],
    { cwd: REPO_ROOT, encoding: 'utf8', windowsHide: true },
  );
  const combined = `${res.stdout || ''}\n${res.stderr || ''}`;
  const jsonMatch = /icon bytes (\{[^\n]+\})/.exec(combined);
  const stats = jsonMatch ? JSON.parse(jsonMatch[1]) : null;
  const growthMatch = /page growth vs ([0-9a-f]{40}): (\d+) B \(office allowance (\d+) B, office files now (\d+) B, everything else (\d+) B\)/.exec(combined);
  const passMatch = /pass (\d+)/.exec(combined);
  const failMatch = /fail (\d+)/.exec(combined);
  const totalMatch = /tests (\d+)/.exec(combined);
  const baselineBytes = 563709;
  const officeAllowance = growthMatch ? Number(growthMatch[3]) : 151700;
  const growthBudget = 81920;
  const ceilingBytes = baselineBytes + officeAllowance + growthBudget;
  return {
    command: 'node --import ./test/helpers/refuse-live-writes.mjs --test --test-isolation=none test/icons.test.mjs',
    exitCode: res.status,
    tests: totalMatch ? Number(totalMatch[1]) : null,
    passed: passMatch ? Number(passMatch[1]) : null,
    failed: failMatch ? Number(failMatch[1]) : null,
    pageBytes: stats?.page ?? null,
    iconPayloadBytes: stats?.payload ?? null,
    baselineTree: growthMatch?.[1] ?? null,
    growthBytes: growthMatch ? Number(growthMatch[2]) : null,
    officeAllowanceBytes: officeAllowance,
    officeFilesBytes: growthMatch ? Number(growthMatch[4]) : null,
    restBytes: growthMatch ? Number(growthMatch[5]) : null,
    growthBudgetBytes: growthBudget,
    ceilingBytes,
    overageBytes: stats?.page != null ? stats.page - ceilingBytes : null,
    expectedPreExistingFailureOnly: res.status === 1 && Number(passMatch?.[1]) === 6 && Number(failMatch?.[1]) === 1,
  };
}

function scanDirectoryForSecrets(rootDir, secrets) {
  const tokenHeaderName = ['X', 'Board', 'Token'].join('-');
  const tokenMetaName = ['omo', 'board', 'token'].join('-');
  const patterns = [
    { kind: 'board-token-header', re: new RegExp(tokenHeaderName, 'i') },
    { kind: 'board-token-meta', re: new RegExp(tokenMetaName, 'i') },
    { kind: 'bearer-token', re: /\bBearer\s+\S+/i },
    { kind: 'sensitive-key-hex-token', re: /\b(?:token|secret|nonce|password|passwd|authorization|apikey|api_key|cookie|credential|private_key)["']?\s*[:=]\s*["']?[0-9a-f]{32,}\b/i },
    { kind: 'api-key', re: /\b(?:sk-[A-Za-z0-9]{16,}|ghp_[A-Za-z0-9]{20,}|AIza[A-Za-z0-9_-]{20,})\b/ },
  ];
  for (const [label, val] of secrets) {
    if (typeof val === 'string' && val.length >= 12) {
      const escaped = val.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      patterns.push({ kind: label, re: new RegExp(escaped) });
    }
  }
  const findings = [];
  let filesScanned = 0;
  function walk(dir) {
    if (!fs.existsSync(dir)) return;
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, ent.name);
      if (ent.isDirectory()) walk(p);
      else if (ent.isFile() && !ent.name.endsWith('.png')) {
        filesScanned++;
        const text = fs.readFileSync(p, 'utf8');
        for (const pat of patterns) {
          if (pat.re.test(text)) {
            findings.push({ file: path.relative(rootDir, p).replace(/\\/g, '/'), kind: pat.kind });
          }
        }
      }
    }
  }
  walk(rootDir);
  return {
    filesScanned,
    checkedCategories: ['board-token-header', 'board-token-meta', 'ephemeral-token', 'ephemeral-nonce', 'bearer-token', 'sensitive-key-hex-token', 'api-key'],
    secretLeaks: findings.length,
    findings,
  };
}

function buildStateScript(action, opts = {}) {
  return `(async () => {
    const waitFrames = async () => {
      await document.fonts.ready;
      await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
    };
    const applyFontScale = (scale) => {
      const html = document.documentElement;
      if (scale === 1) {
        if (html.dataset.abScaled) {
          html.style.fontSize = '';
          const orig = JSON.parse(html.dataset.abOrigFs || '[]');
          for (const [name, val] of orig) html.style.setProperty(name, val);
          delete html.dataset.abScaled;
        }
        return;
      }
      if (html.dataset.abScaled === String(scale)) return;
      const cs = getComputedStyle(html);
      const orig = [...cs].filter(n => n.startsWith('--fs-')).map(n => [n, cs.getPropertyValue(n).trim()]);
      if (!html.dataset.abOrigFs) html.dataset.abOrigFs = JSON.stringify(orig);
      const baseList = JSON.parse(html.dataset.abOrigFs);
      html.style.fontSize = (scale * 100) + '%';
      for (const [name, size] of baseList) {
        if (/^\\d+(?:\\.\\d+)?px$/.test(size)) html.style.setProperty(name, (parseFloat(size) * scale) + 'px');
      }
      html.dataset.abScaled = String(scale);
    };
    const applyTheme = (theme) => {
      document.documentElement.setAttribute('data-theme', theme);
      const btn = document.querySelector('[data-sh="theme"][data-key="' + theme + '"]');
      if (btn && btn.getAttribute('aria-pressed') !== 'true') btn.click();
    };
    const closePeekIfNeeded = (keepSide) => {
      if (keepSide) return;
      const shell = document.querySelector('[data-shell]');
      if (innerWidth < 900 && shell && shell.getAttribute('data-peek') === 'true') {
        const closeBtn = document.querySelector('#side [data-sh="toggleSide"]');
        if (closeBtn) closeBtn.click();
      }
    };
    const waitFor = async (selector, timeoutMs = 6000) => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        const el = document.querySelector(selector);
        if (el && el.getClientRects().length > 0) return el;
        await new Promise(r => setTimeout(r, 40));
      }
      return document.querySelector(selector);
    };
    const scrollTargetFor = (surface) => {
      if (surface === 'settings') {
        const sideScroll = document.querySelector('#side .sh-scroll');
        if (sideScroll && sideScroll.scrollHeight > sideScroll.clientHeight) return { name: '#side .sh-scroll', el: sideScroll };
      }
      const tabPanel = document.querySelector('[data-hub] [role="tabpanel"]:not([hidden])');
      if (tabPanel && tabPanel.scrollHeight > tabPanel.clientHeight) return { name: '[role=tabpanel]', el: tabPanel };
      const main = document.querySelector('#main');
      return { name: '#main', el: main || document.scrollingElement };
    };
    const scrollables = () => {
      const list = [];
      for (const sel of ['#main', '#side .sh-scroll', '[data-hub] [role="tabpanel"]:not([hidden])']) {
        const el = document.querySelector(sel);
        if (el && el.scrollHeight > el.clientHeight + 1) {
          list.push({ selector: sel, scrollHeight: el.scrollHeight, clientHeight: el.clientHeight });
        }
      }
      return list;
    };

    const action = ${JSON.stringify(action)};
    const opts = ${JSON.stringify(opts)};
    if (opts.fontScale !== undefined) applyFontScale(opts.fontScale);
    if (opts.theme) applyTheme(opts.theme);

    if (action === 'goto-home') {
      const btn = document.querySelector('#rail [data-sh="view"][data-key="home"]');
      if (btn) btn.click();
      await waitFor('.project-home');
      closePeekIfNeeded(false);
    } else if (action === 'goto-hub') {
      const btn = document.querySelector('#rail [data-sh="view"][data-key="home"]');
      if (btn && !document.querySelector('.project-home')) btn.click();
      await waitFor('.project-home');
      const rowBtn = document.querySelector('[data-project-row="' + opts.projectId + '"] button[data-board-path]')
        || document.querySelector('[data-project-row] button[data-board-path]');
      if (!rowBtn) throw new Error('No project row button found');
      rowBtn.click();
      const hub = await waitFor('[data-hub]', 6000);
      if (!hub) throw new Error('Hub did not open');
      if (opts.hubTab && opts.hubTab !== 'progress') {
        const tabBtn = document.querySelector('[data-hub-tab="' + opts.hubTab + '"]');
        if (tabBtn) tabBtn.click();
        await waitFrames();
      }
      closePeekIfNeeded(false);
    } else if (action === 'hub-tab') {
      const tabBtn = document.querySelector('[data-hub-tab="' + opts.hubTab + '"]');
      if (!tabBtn) throw new Error('Missing hub tab: ' + opts.hubTab);
      tabBtn.click();
      await waitFrames();
      closePeekIfNeeded(false);
    } else if (action === 'goto-profiles') {
      const setBtn = document.querySelector('#rail [data-sh="view"][data-key="settings"]');
      if (setBtn) setBtn.click();
      await waitFrames();
      const profBtn = document.querySelector('#side [data-sh="view"][data-key="profiles"]')
        || document.querySelector('#rail [data-sh="view"][data-key="profiles"]');
      if (!profBtn) throw new Error('Profiles button not found');
      profBtn.click();
      await waitFrames();
      await new Promise(r => setTimeout(r, 150));
      closePeekIfNeeded(false);
    } else if (action === 'goto-secondary') {
      const view = opts.surface;
      const railBtn = document.querySelector('#rail [data-sh="view"][data-key="' + view + '"]');
      if (!railBtn) throw new Error('Rail button missing for ' + view);
      railBtn.click();
      await waitFrames();
      if (view === 'conv') {
        const firstConv = document.querySelector('#side .sh-row, #side [data-sh="open"], #side [data-sh="active"]');
        if (firstConv && !document.querySelector('#main .cv-page')) firstConv.click();
        await waitFrames();
      }
      if (view === 'memento') await new Promise(r => setTimeout(r, 120));
      closePeekIfNeeded(view === 'settings');
    }

    const st = scrollTargetFor(opts.surface);
    if (opts.scroll === 'top') {
      if (st.el) st.el.scrollTop = 0;
      const main = document.querySelector('#main');
      if (main) main.scrollTop = 0;
    } else if (opts.scroll === 'end') {
      if (st.el) st.el.scrollTop = Math.max(0, st.el.scrollHeight - st.el.clientHeight);
    }
    await waitFrames();

    const shell = document.querySelector('[data-shell]');
    const main = document.querySelector('#main');
    const h1 = main && main.querySelector('h1');
    const rect = (el) => {
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) };
    };
    return {
      width: innerWidth,
      height: innerHeight,
      dpr: devicePixelRatio,
      mediaTheme: matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light',
      dataTheme: document.documentElement.getAttribute('data-theme'),
      bodyBg: getComputedStyle(document.body).backgroundColor,
      bodyColor: getComputedStyle(document.body).color,
      bodyFontSize: getComputedStyle(document.body).fontSize,
      rootFontSize: getComputedStyle(document.documentElement).fontSize,
      lineHeight: getComputedStyle(document.body).lineHeight,
      dataView: shell ? shell.getAttribute('data-view') : null,
      dataSide: shell ? shell.getAttribute('data-side') : null,
      dataPeek: shell ? shell.getAttribute('data-peek') : null,
      pathname: location.pathname,
      heading: h1 ? h1.textContent.trim().slice(0, 80) : null,
      hasPageError: Boolean(document.querySelector('#page-error')),
      scrollOwner: st.name,
      scrollTop: st.el ? Math.round(st.el.scrollTop) : 0,
      scrollHeight: st.el ? Math.round(st.el.scrollHeight) : 0,
      clientHeight: st.el ? Math.round(st.el.clientHeight) : 0,
      scrollables: scrollables(),
      overflowX: document.documentElement.scrollWidth > innerWidth,
      boxes: {
        rail: rect(document.querySelector('#rail')),
        side: rect(document.querySelector('#side')),
        main: rect(main),
        h1: rect(h1),
      },
    };
  })()`;
}

async function main() {
  const args = process.argv.slice(2);
  if (args[0] === '--copy-only-test') {
    const [, src, dst] = args;
    if (!src || !dst) throw new Error('usage: --copy-only-test <src> <dst>');
    copyStateSafe(src, dst);
    return;
  }
  if (args[0] === '--selftest-link-guard') {
    runSelftestLinkGuard();
    return;
  }
  if (args[0] === '--selftest-session-guard') {
    runSelftestSessionGuard();
    return;
  }
  if (args[0] === '--selftest-guards') {
    runSelftestGuards();
    return;
  }

  // 1. Toolchain preflight & live-write guard verification
  const toolchain = preflightToolchain();
  const writeGuard = assertRefuseLiveWritesActive();
  const headSha = gitHeadSha();
  const headShort = headSha.slice(0, 7);

  // Verify dist/src/server.mjs exists (built artifact of current HEAD)
  const distServerPath = path.join(REPO_ROOT, 'dist', 'src', 'server.mjs');
  if (!fs.existsSync(distServerPath)) {
    throw new Error(`Missing built server: ${distServerPath}. Run 'node scripts/build.mjs' first.`);
  }

  // Import built modules from dist/src/
  const loadDist = (rel) => import(pathToFileURL(path.join(REPO_ROOT, 'dist', 'src', rel)).href);
  const [
    { createBoardServer },
    { openStore },
    { buildViewModel, projectBoardModel, pageHtml, withReports, OWN_GENERATION },
    { publishBoardProjects },
    { publishRoadmaps },
    { resolveBoardRouteTarget, resolveBoardLookupReply, getBoardReportReply },
    { readProjectRegistry },
    { openProfilesStore },
  ] = await Promise.all([
    loadDist('server.mjs'),
    loadDist('store.mjs'),
    loadDist('render.mjs'),
    loadDist('board-projects.mjs'),
    loadDist('roadmap-publication.mjs'),
    loadDist('board-deeplinks.mjs'),
    loadDist('project-registry.mjs'),
    loadDist('profiles/store.mjs'),
  ]);

  // Read-only count of live project-data churn directories (Defect #1 live observation)
  let liveProjectDataChurnDirs = 0;
  try {
    liveProjectDataChurnDirs = fs.readdirSync(path.join(LIVE_STATE_DIR, 'project-data'))
      .filter((n) => /^[a-f0-9]{64}$/.test(n)).length;
  } catch { /* ignore */ }

  // 2. Copy live state safely into disposable mkdtemp()
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'omo-ab-before-state-'));
  const tempStateDir = path.join(tempRoot, 'state');
  const tempProfilesHome = path.join(tempRoot, 'profiles-home');
  fs.mkdirSync(tempProfilesHome, { recursive: true });

  const sessionId = `${SESSION_PREFIX}${Date.now().toString(36)}-${randomBytes(3).toString('hex')}`;
  const ephemeralToken = randomBytes(24).toString('hex');
  const seenNonces = new Set();

  let server = null;
  let sessionOpened = false;
  let copyStats = null;
  let teardown = null;
  let liveCheckAfter = null;

  try {
    copyStats = copyStateSafe(LIVE_STATE_DIR, tempStateDir, { allowTransientSessionEnoent: true });

    // Prepare clean output dir (overwrite prior run artifacts cleanly)
    fs.mkdirSync(BASELINE_DIR, { recursive: true });
    for (const f of fs.readdirSync(BASELINE_DIR)) {
      if (f.endsWith('.png') || f === 'manifest.json') fs.unlinkSync(path.join(BASELINE_DIR, f));
    }

    // 3. Boot built dist/src/server.mjs mirroring extension.mjs:1545-1592
    const store = openStore(tempStateDir);
    const profilesStore = openProfilesStore({
      primaryHome: tempProfilesHome,
      stableHome: tempProfilesHome,
      mirrorHomes: [],
      recommendationManifest: null,
      journal: false,
    });
    const generation = OWN_GENERATION;
    const snap = withReports(store, store.readSnapshot());
    const registry = readProjectRegistry(store);
    const fixedT0 = Date.now();
    let boundPort = 0;
    let currentVm = null;
    let fullById = new Map();
    let assetRefs = new Set();
    let raceHook = null; // enabled strictly during Defect #1b mid-flight race reproduction

    const buildPipeline = (nowMs) => {
      const serverMeta = boundPort ? { port: boundPort, url: `http://127.0.0.1:${boundPort}/`, generation } : null;
      const full = buildViewModel(snap, nowMs, {
        generation,
        server: serverMeta,
        serverError: null,
        stateDir: tempStateDir,
        full: true,
        mode: 'server',
      });
      const published = publishBoardProjects(publishRoadmaps(full, store), store, nowMs);
      const vm = projectBoardModel(published, nowMs);
      if (!Number.isInteger(vm.seq)) vm.seq = snap?.published?.seq ?? 1;
      if (vm.gen === undefined) vm.gen = generation;
      return { full, published, vm };
    };

    // Defect #1 (data-layer): prove ageMs churn across two ticks within 60s TTL
    const tick1 = buildPipeline(fixedT0);
    const tick2 = buildPipeline(fixedT0 + 5000);
    const key1 = tick1.published.projectCatalogue?.key ?? null;
    const key2 = tick2.published.projectCatalogue?.key ?? null;
    const row1 = tick1.published.projects?.[0] ?? null;
    const row2 = tick2.published.projects?.[0] ?? null;

    // Set initial served model to tick1 (stable for baseline screenshots; bumped only during race probe)
    const applyBuilt = (built) => {
      currentVm = built.vm;
      const cards = Array.isArray(built.full?.sessions) ? built.full.sessions : [];
      fullById = new Map(cards.map((s) => [s.id, s]));
      const refs = new Set();
      for (const s of cards) {
        for (const r of Array.isArray(s?.reports) ? s.reports : []) {
          for (const img of Array.isArray(r?.images) ? r.images : []) {
            if (typeof img?.src === 'string') {
              if (img.src.startsWith('assets/')) refs.add(img.src.slice('assets/'.length));
              else if (img.src.startsWith('/assets/')) refs.add(img.src.slice('/assets/'.length));
            }
          }
        }
      }
      assetRefs = refs;
    };
    applyBuilt(tick1);

    // Defect #2 (data-layer): inspect all registered projects' gen-67 progress & #1995 vs #1996 ranking
    const copiedPlanAudit = scanCopiedPlansForProjects(tempStateDir, snap, registry);
    const auditByPid = new Map(copiedPlanAudit.map((x) => [x.projectId, x]));
    const projectsObserved = (tick1.published.projects || []).map((row) => {
      const audit = auditByPid.get(row.projectId);
      return {
        projectId: row.projectId,
        name: row.name,
        statusKey: row.statusKey,
        status: row.status,
        progressDisplay: row.progressDisplay,
        plansCount: row.counts?.plans ?? 0,
        openDecisionsCount: row.counts?.openDecisions ?? 0,
        reason: row.reason,
        nextAction: row.nextAction,
        copiedLegacyPlans: audit?.copiedLegacyPlans || [],
        falsePositiveNoPlan: row.progressDisplay === '계획 미작성' && Boolean(audit?.hasRealLegacyProgress),
      };
    });

    const vlchatPid = 'prj_0a38f40d-779a-44b2-9082-39dd804c4c46';
    const vlchatDetailFile = path.join(tempStateDir, 'project-data', key1, `detail-${vlchatPid}.json`);
    const vlchatDetail = fs.existsSync(vlchatDetailFile)
      ? JSON.parse(fs.readFileSync(vlchatDetailFile, 'utf8')).items?.[0]
      : null;
    const vlchatOpenDecisions = (vlchatDetail?.decisions || [])
      .filter((d) => !d.answered && !d.closed && !d.held)
      .map((d) => ({
        id: d.id,
        source: d.source ?? null,
        blocks: d.blocks ?? false,
        createdAt: d.createdAt ?? null,
        questionPreview: String(d.question || '').slice(0, 90),
      }));
    const idx1995 = vlchatOpenDecisions.findIndex((d) => d.id === 1995);
    const idx1996 = vlchatOpenDecisions.findIndex((d) => d.id === 1996);

    // Boot server with optional detail-delay wrapper ONLY active during Defect #1b race test
    const httpMod = await import('node:http');
    server = createBoardServer({
      portBase: 0,
      portCount: 1,
      generation,
      token: ephemeralToken,
      roadmapStateDir: tempStateDir,
      projectStateDir: tempStateDir,
      assetsDir: path.join(tempStateDir, 'assets'),
      assetAllowed: (name) => assetRefs.has(name),
      getViewModel: () => currentVm,
      getConvo: (sid) => {
        const row = currentVm?.sessions?.find((s) => s.id === sid);
        if (!row) return null;
        return { schema: 1, gen: currentVm.gen, key: row.folded ? row.folded.key : null, session: structuredClone(fullById.get(sid)) };
      },
      getPage: ({ nonce }) => {
        if (typeof nonce === 'string' && nonce) seenNonces.add(nonce);
        return pageHtml(currentVm, generation, { mode: 'server', token: ephemeralToken, nonce });
      },
      profilesState: () => profilesStore.state(),
      onMementoState: () => ({ status: 200, json: { ok: true, cards: [] } }),
      getProjectsRegistry: () => ({
        status: 200,
        json: { ok: true, schema: registry.schema, revision: registry.revision, projects: registry.projects, bindings: registry.bindings, triage: registry.triage },
      }),
      resolveBoardRoute: (route) => resolveBoardRouteTarget(store, route, { at: fixedT0, canRead: () => true }),
      resolveBoardLookup: (id, q) => resolveBoardLookupReply(store, id, { at: fixedT0, forWrite: q?.forWrite === true, canRead: () => true }),
      getBoardReport: (target) => getBoardReportReply(store, target, { canRead: () => true }),
      canReadProject: () => true,
      lessons: () => ({ store, memento: null, canRead: () => true, publicMode: false, actor: null, now: () => fixedT0 }),
      createServer: (handler) => httpMod.default.createServer((req, res) => {
        if (raceHook && req.url && req.url.startsWith('/project-data/')) {
          const hook = raceHook;
          raceHook = null;
          hook();
          setTimeout(() => handler(req, res), 260);
        } else {
          handler(req, res);
        }
      }),
    });
    const started = await server.start();
    boundPort = started.port;
    const baseUrl = `http://127.0.0.1:${boundPort}`;
    // Rebuild once with actual port in server metadata so live link metadata matches
    const tick1Live = buildPipeline(fixedT0);
    const tick2Live = buildPipeline(fixedT0 + 5000);
    tick2Live.vm.seq = tick1Live.vm.seq + 1;
    applyBuilt(tick1Live);

    // 4. Open headless Chrome session via agent-browser-local (private desktop, never visible)
    sessionOpened = true;
    await runAgentBrowser(['--session', sessionId, 'open', `${baseUrl}/`]);
    await runAgentBrowser(['--session', sessionId, 'set', 'viewport', '1440', '900']);
    await runAgentBrowser(['--session', sessionId, 'set', 'media', 'light', 'reduced-motion']);

    // Wait for initial boot
    const firstAliveSid = (currentVm.sessions || []).find((s) => s.alive)?.id || currentVm.sessions?.[0]?.id || 'sess-fallback';
    const targetPid = vlchatPid;

    // Reproduce Defect #3a: sticky legacy conv view with omo-briefing.ui.v2
    await abEval(sessionId, `(() => {
      localStorage.setItem('omo-briefing.ui.v2', JSON.stringify({
        view: 'conv', active: ${JSON.stringify(firstAliveSid)}, tabs: [${JSON.stringify(firstAliveSid)}], theme: 'dark'
      }));
      return true;
    })()`);
    await runAgentBrowser(['--session', sessionId, 'open', `${baseUrl}/`]);
    const stickyConvProbe = await abEval(sessionId, `(async () => {
      const deadline = Date.now() + 5000;
      while (Date.now() < deadline && !document.querySelector('[data-shell]')) await new Promise(r => setTimeout(r, 40));
      await new Promise(r => setTimeout(r, 150));
      const shell = document.querySelector('[data-shell]');
      return {
        seededKey: 'omo-briefing.ui.v2',
        seededView: 'conv',
        seededActive: ${JSON.stringify(firstAliveSid)},
        observedDataView: shell?.getAttribute('data-view') ?? null,
        observedUiView: window.BriefPage?.state?.ui?.view ?? null,
        observedActive: window.BriefPage?.state?.ui?.active ?? null,
        observedProjectBoard: Boolean(window.BriefPage?.state?.ui?.projectBoard),
        stayedStuckInConv: shell?.getAttribute('data-view') === 'conv',
      };
    })()`);

    // Reproduce Defect #3b: hidden profiles switcher in #rail on Home
    await abEval(sessionId, `(() => { localStorage.clear(); sessionStorage.clear(); return true; })()`);
    await runAgentBrowser(['--session', sessionId, 'open', `${baseUrl}/`]);
    const hiddenProfilesProbe = await abEval(sessionId, `(async () => {
      const deadline = Date.now() + 5000;
      while (Date.now() < deadline && !document.querySelector('.project-home')) await new Promise(r => setTimeout(r, 40));
      const railProfilesBefore = document.querySelectorAll('#rail [data-sh="view"][data-key="profiles"]').length;
      const railKeys = [...document.querySelectorAll('#rail [data-sh="view"]')].map(b => b.getAttribute('data-key'));
      const settingsBtn = document.querySelector('#rail [data-sh="view"][data-key="settings"]');
      const settingsLabel = settingsBtn?.getAttribute('aria-label') || null;
      if (settingsBtn) settingsBtn.click();
      await new Promise(r => setTimeout(r, 100));
      const buriedProfilesInSide = document.querySelectorAll('#side [data-sh="view"][data-key="profiles"]').length;
      const homeBtn = document.querySelector('#rail [data-sh="view"][data-key="home"]');
      if (homeBtn) homeBtn.click();
      await new Promise(r => setTimeout(r, 100));
      return {
        railProfilesCount: railProfilesBefore,
        railKeys,
        settingsLabel,
        buriedProfilesInSettingsSide: buriedProfilesInSide,
        profilesHiddenFromTopLevelRail: railProfilesBefore === 0 && buriedProfilesInSide === 1,
      };
    })()`);

    // Reproduce Defect #1b: browser project click outcome (static vs SSE ageMs churn race)
    const staticClickProbe = await abEval(sessionId, `(async () => {
      const rowBtn = document.querySelector('[data-project-row="${targetPid}"] button[data-board-path]');
      const rowText = document.querySelector('[data-project-row="${targetPid}"]')?.innerText?.trim() || '';
      if (!rowBtn) return { clicked: false, reason: 'missing row button' };
      rowBtn.click();
      const deadline = Date.now() + 4000;
      while (Date.now() < deadline && !document.querySelector('[data-hub]')) await new Promise(r => setTimeout(r, 50));
      const hub = document.querySelector('[data-hub]');
      return {
        clicked: true,
        homeRowSnippet: rowText.slice(0, 180),
        pathnameAfter: location.pathname,
        dataViewAfter: document.querySelector('[data-shell]')?.getAttribute('data-view') ?? null,
        hubReachableStatic: Boolean(hub),
        hubHeading: hub?.querySelector('h1')?.textContent?.trim() ?? null,
        hubTabs: [...document.querySelectorAll('[data-hub-tab]')].map(b => ({ key: b.getAttribute('data-hub-tab'), label: b.textContent.trim() })),
      };
    })()`);

    // Now test the live ageMs churn silent-click race deterministically:
    // Navigate back to Home, wait until APPLY_MIN_MS (500ms) has elapsed so SSE applies immediately,
    // arm raceHook so the instant /project-data/<key1>/detail-... hits the server, we broadcast
    // tick2Live (seq+1, different key due to +5000ms ageMs) over SSE while the fetch is in flight!
    await runAgentBrowser(['--session', sessionId, 'open', `${baseUrl}/`]);
    await abEval(sessionId, `(async () => {
      const deadline = Date.now() + 5000;
      while (Date.now() < deadline && !document.querySelector('.project-home')) await new Promise(r => setTimeout(r, 40));
      while (Date.now() < deadline && Date.now() - (window.BriefPage?.state?.appliedAt || 0) < 550) await new Promise(r => setTimeout(r, 40));
      return true;
    })()`);
    const keyBeforeRace = tick1Live.published.projectCatalogue.key;
    const keyAfterRace = tick2Live.published.projectCatalogue.key;
    let sseSentDuringFetch = 0;
    raceHook = () => {
      applyBuilt(tick2Live);
      sseSentDuringFetch = server.broadcast(currentVm);
    };
    let raceClickProbe;
    try {
      raceClickProbe = await abEval(sessionId, `(async () => {
        const beforeKey = window.BriefPage?.state?.model?.projectCatalogue?.key || null;
        const rowBtn = document.querySelector('[data-project-row="${targetPid}"] button[data-board-path]');
        if (!rowBtn) return { clicked: false };
        rowBtn.click();
        const deadline = Date.now() + 3000;
        while (Date.now() < deadline && window.BriefPage?.state?.model?.projectCatalogue?.key === beforeKey) {
          await new Promise(r => setTimeout(r, 40));
        }
        await new Promise(r => setTimeout(r, 450));
        const afterKey = window.BriefPage?.state?.model?.projectCatalogue?.key || null;
        const hub = document.querySelector('[data-hub]');
        const alerts = [...document.querySelectorAll('[role="alert"]')].map(el => el.textContent.trim()).filter(Boolean);
        return {
          clicked: true,
          beforeKey,
          afterKey,
          keyRotatedMidFlight: beforeKey !== null && afterKey !== null && beforeKey !== afterKey,
          pathnameAfter: location.pathname,
          dataViewAfter: document.querySelector('[data-shell]')?.getAttribute('data-view') ?? null,
          hubOpened: Boolean(hub),
          stillOnHome: Boolean(document.querySelector('.project-home')),
          visibleAlerts: alerts,
          silentClickDeathReproduced: !hub && Boolean(document.querySelector('.project-home')) && alerts.length === 0,
        };
      })()`);
      raceClickProbe.sseSentDuringFetch = sseSentDuringFetch;
    } finally {
      raceHook = null;
      applyBuilt(tick1Live);
    }

    // 5. Capture full BEFORE screenshot matrix via headless agent-browser batch
    const hubReachable = Boolean(staticClickProbe?.hubReachableStatic);
    const captures = [];
    const siblingMetrics = {};
    const themePaintedBgs = { light: new Set(), dark: new Set() };

    for (const vp of VIEWPORTS) {
      for (const theme of THEMES) {
        // Fresh navigation + viewport + media per (viewport, theme)
        const commands = [
          ['set', 'viewport', String(vp.width), String(vp.height)],
          ['set', 'media', theme, 'reduced-motion'],
          ['open', `${baseUrl}/`],
          ['eval', '-b', Buffer.from(`(() => { localStorage.clear(); sessionStorage.clear(); return true; })()`).toString('base64')],
          ['open', `${baseUrl}/`],
        ];
        const plan = [];

        const addShot = (surface, action, extraOpts = {}) => {
          for (const scroll of ['top', 'end']) {
            const file = `${surface}-${vp.tag}-${theme}-${scroll}.png`;
            const outPath = path.join(BASELINE_DIR, file);
            const js = buildStateScript(scroll === 'top' ? action : 'scroll-only', {
              surface,
              theme,
              fontScale: vp.fontScale,
              scroll,
              projectId: targetPid,
              ...extraOpts,
            });
            commands.push(['eval', '-b', Buffer.from(js).toString('base64')]);
            const evalIdx = commands.length - 1;
            commands.push(['screenshot', outPath]);
            plan.push({ surface, file, outPath, scroll, evalIdx, extraOpts });
          }
        };

        // Home
        addShot('home', 'goto-home');

        // Project Hub (all 5 tabs if reachable on current build)
        if (hubReachable) {
          addShot('hub-progress', 'goto-hub', { hubTab: 'progress' });
          for (const tab of HUB_TABS.slice(1)) {
            addShot(`hub-${tab}`, 'hub-tab', { hubTab: tab });
          }
        }

        // Profiles / Agents
        addShot('profiles', 'goto-profiles');

        // 4 Secondary Surfaces on desktop (1440x900) and mobile (390x844) in light & dark
        if (vp.secondary) {
          for (const sec of SECONDARY_SURFACES) {
            addShot(sec, 'goto-secondary', { surface: sec });
          }
        }

        const batchResults = await abBatch(sessionId, commands);

        for (const item of plan) {
          const meta = batchResults[item.evalIdx]?.result?.result ?? batchResults[item.evalIdx]?.data?.result ?? null;
          const png = validatePng(item.outPath, vp.width, vp.height);
          if (meta?.hasPageError) {
            throw new Error(`#page-error rendered on ${item.file}`);
          }
          if (meta?.mediaTheme !== theme || meta?.dataTheme !== theme) {
            throw new Error(`Theme mismatch on ${item.file}: media=${meta?.mediaTheme} data=${meta?.dataTheme} expected=${theme}`);
          }
          if (vp.fontScale === 1.3) {
            const bodyPx = parseFloat(meta?.bodyFontSize || '0');
            if (!(bodyPx >= 20)) {
              throw new Error(`Expected scaled >=20px body font at 360x800@130% on ${item.file}, got ${meta?.bodyFontSize}`);
            }
          }
          if (meta?.bodyBg) themePaintedBgs[theme].add(meta.bodyBg);

          const rec = {
            surface: item.surface,
            viewportTag: vp.tag,
            viewport: { width: vp.width, height: vp.height },
            fontScale: vp.fontScale,
            theme,
            scroll: item.scroll,
            ...png,
            dom: meta,
          };
          captures.push(rec);

          // Record Sibling-Screen Anchor telemetry (Home vs Hub-progress & Home vs Profiles at 1440x900 & 390x844 top)
          if (vp.secondary && item.scroll === 'top' && ['home', 'hub-progress', 'profiles'].includes(item.surface)) {
            const k = `${vp.tag}-${theme}`;
            if (!siblingMetrics[k]) siblingMetrics[k] = {};
            siblingMetrics[k][item.surface] = {
              file: item.file,
              sha256: png.sha256,
              dataView: meta?.dataView,
              dataSide: meta?.dataSide,
              bodyBg: meta?.bodyBg,
              bodyColor: meta?.bodyColor,
              bodyFontSize: meta?.bodyFontSize,
              heading: meta?.heading,
              boxes: meta?.boxes,
            };
          }
        }
      }
    }

    // Verify light and dark modes actually rendered distinct backgrounds
    const lightBgs = [...themePaintedBgs.light];
    const darkBgs = [...themePaintedBgs.dark];
    if (!lightBgs.length || !darkBgs.length || lightBgs.every((b) => darkBgs.includes(b))) {
      throw new Error(`Light/dark painted backgrounds did not diverge: light=${JSON.stringify(lightBgs)} dark=${JSON.stringify(darkBgs)}`);
    }

    // Record console/page errors from agent-browser session before closing
    const errRes = await runAgentBrowser(['--session', sessionId, 'errors', '--json'], { allowFail: true });
    let browserPageErrors = [];
    try {
      const parsed = JSON.parse((errRes.stdout || '').trim());
      browserPageErrors = parsed?.data?.errors || [];
    } catch { /* ignore */ }

    // 6. Teardown browser session, server, and temp dir BEFORE after-checksum & manifest write
    await runAgentBrowser(['--session', sessionId, 'close']);
    sessionOpened = false;
    const listRes = await runAgentBrowser(['session', 'list', '--json'], { allowFail: true });
    const sessionCheck = validateSessionListTeardown(listRes, { sessionId, prefix: SESSION_PREFIX });

    await server.close();
    const serverClosed = !server.address();
    server = null;

    fs.rmSync(tempRoot, { recursive: true, force: true });
    const tempDirRemoved = !fs.existsSync(tempRoot);
    if (!serverClosed || !tempDirRemoved) {
      throw new Error(`Teardown incomplete: serverClosed=${serverClosed} tempDirRemoved=${tempDirRemoved}`);
    }

    teardown = {
      sessionId,
      sessionPrefixChecked: sessionCheck.sessionPrefixChecked,
      sessionClosed: true,
      sessionAbsent: sessionCheck.sessionAbsent,
      prefixAbsent: sessionCheck.prefixAbsent,
      survivingPrefixSessions: sessionCheck.survivingPrefixSessions,
      otherActiveSessionsCount: sessionCheck.otherActiveSessionsCount,
      stderrNonEmpty: sessionCheck.stderrNonEmpty,
      stderrBytes: sessionCheck.stderrBytes,
      sessionListResponse: sessionCheck.sessionListResponse,
      serverClosed,
      tempDirRemoved,
    };

    // 7. Fresh full path-set enumeration of live state: distinguish coreStateExactMatch vs
    // fullTreeExactMatch explicitly while proving refuse-live-writes.mjs + temp copy made zero live writes.
    liveCheckAfter = rehashLiveSnapshot(LIVE_STATE_DIR, copyStats.fileHashes, copyStats.ownerSessions, {
      allowTransientSessionEnoent: true,
    });
    const harnessZeroLiveWrites = Boolean(writeGuard.active);
    const coreStateExactMatch = liveCheckAfter.coreStateExactMatch;
    const fullTreeExactMatch = liveCheckAfter.fullTreeExactMatch;
    const liveStateUntouchedByHarness = harnessZeroLiveWrites && coreStateExactMatch;
    const liveStateUntouched = liveStateUntouchedByHarness;
    const concurrentHostMutations = {
      detected: !fullTreeExactMatch,
      totalCount: liveCheckAfter.added.length + liveCheckAfter.removed.length + liveCheckAfter.changed.length,
      addedCount: liveCheckAfter.added.length,
      removedCount: liveCheckAfter.removed.length,
      changedCount: liveCheckAfter.changed.length,
      coreAddedCount: liveCheckAfter.coreAdded.length,
      coreRemovedCount: liveCheckAfter.coreRemoved.length,
      coreChangedCount: liveCheckAfter.coreChanged.length,
      addedPaths: liveCheckAfter.added.slice(0, 50),
      removedPaths: liveCheckAfter.removed.slice(0, 50),
      changedPaths: liveCheckAfter.changed.slice(0, 50),
    };
    if (!liveStateUntouchedByHarness) {
      throw new Error(
        `Live state core verification failed! harnessZeroLiveWrites=${harnessZeroLiveWrites} `
        + `coreStateExactMatch=${coreStateExactMatch} before=${copyStats.coreSha256} after=${liveCheckAfter.coreSha256}`,
      );
    }

    // 8. Record test/icons.test.mjs baseline output (read-only; do NOT edit test/icons.test.mjs)
    const iconsBaseline = runIconsBaselineTest();

    // Build sibling-screen anchor pairs
    const siblingScreenAnchor = {
      anchorSurface: 'home',
      siblingSurfaces: hubReachable ? ['hub-progress', 'profiles'] : ['profiles'],
      pairs: Object.entries(siblingMetrics).map(([k, surfaces]) => ({
        condition: k,
        anchor: surfaces.home || null,
        siblings: Object.fromEntries(Object.entries(surfaces).filter(([s]) => s !== 'home')),
      })),
    };

    // Build defects record
    const defects = {
      defect1_ageMsChurnAndSilentClick: {
        reproduced: Boolean(key1 && key2 && key1 !== key2 && raceClickProbe?.silentClickDeathReproduced),
        dataLayer: {
          t0: fixedT0,
          t1: fixedT0 + 5000,
          deltaMs: 5000,
          withinProjectionTtl60s: true,
          keyAtT0: key1,
          keyAtT1: key2,
          hashChangedOnClockTick: key1 !== key2,
          firstRowReportAgeMsAtT0: row1?.freshness?.report?.ageMs ?? null,
          firstRowReportAgeMsAtT1: row2?.freshness?.report?.ageMs ?? null,
          liveProjectDataChurnDirs,
        },
        browserStaticClick: staticClickProbe,
        browserChurnRaceClick: {
          expectedBeforeKey: keyBeforeRace,
          expectedAfterKey: keyAfterRace,
          ...raceClickProbe,
        },
      },
      defect2_noPlanFalsePositivesAndStale1995: {
        reproduced: projectsObserved.some((p) => p.falsePositiveNoPlan) && idx1995 >= 0 && (idx1996 < 0 || idx1995 < idx1996),
        noPlanFalsePositives: projectsObserved.filter((p) => p.falsePositiveNoPlan).length,
        totalRegisteredProjects: projectsObserved.length,
        projects: projectsObserved,
        vlchatDecisionRanking: {
          projectId: vlchatPid,
          rowReason: projectsObserved.find((p) => p.projectId === vlchatPid)?.reason ?? null,
          openDecisionsOrder: vlchatOpenDecisions,
          index1995: idx1995,
          index1996: idx1996,
          stale1995RankedAbove1996: idx1995 >= 0 && idx1996 >= 0 && idx1995 < idx1996,
        },
      },
      defect3_stickyConvAndHiddenProfiles: {
        reproduced: Boolean(stickyConvProbe?.stayedStuckInConv && hiddenProfilesProbe?.profilesHiddenFromTopLevelRail),
        stickyConv: stickyConvProbe,
        hiddenProfiles: hiddenProfilesProbe,
      },
    };

    // Assemble manifest (placeholder secretScan populated and verified twice)
    const manifest = {
      schema: 'ab-hybrid-baseline/v1',
      kind: 'BEFORE',
      capturedAt: new Date().toISOString(),
      headSha,
      headShort,
      toolchainOk: toolchain.toolchainOk,
      toolchain,
      serverBuild: {
        entry: 'dist/src/server.mjs',
        generation,
        portBase: 0,
        externalDeliveryDisabled: true,
        pipelineMirrored: 'extension.mjs:1545-1592',
      },
      liveStateCopy: {
        sourceDir: LIVE_STATE_DIR,
        refuseLiveWritesGuard: writeGuard,
        harnessZeroLiveWrites,
        isolatedTempCopyUsed: true,
        ntfsLinkGuard: 'lstatSync + realpathSync.native + nlink===1',
        excludedCategories: ['locks', 'server.json', 'server.want', 'roadmap-data', 'project-data', 'data.js', 'folded.js', 'index.html', 'bak-files'],
        dirsCopied: copyStats.dirsCopied,
        filesCopied: copyStats.filesCopied,
        bytesCopied: copyStats.bytesCopied,
        excludedCount: copyStats.excludedCount,
        beforeFileCount: liveCheckAfter.beforeFileCount,
        afterFileCount: liveCheckAfter.afterFileCount,
        beforeTreeSha256: copyStats.treeSha256,
        afterTreeSha256: liveCheckAfter.treeSha256,
        beforeCoreSha256: copyStats.coreSha256,
        afterCoreSha256: liveCheckAfter.coreSha256,
        coreStateExactMatch,
        coreShaMatched: coreStateExactMatch,
        fullTreeExactMatch,
        concurrentHostMutations,
        concurrentExternalDiffCount: concurrentHostMutations.totalCount,
        concurrentExternalDiff: liveCheckAfter.changed.slice(0, 20),
        liveStateUntouchedByHarness,
        liveStateUntouched,
        liveStateUntouchedScope: 'harnessZeroLiveWrites && coreStateExactMatch (distinct from fullTreeExactMatch when concurrent host mutations occur)',
      },
      liveStateUntouched,
      captureMatrix: {
        browserEngine: 'agent-browser-local (headless private desktop)',
        reducedMotion: true,
        scaleMode: '360x800-130pct: root 130% + scaled fixed --fs-* tokens',
        viewports: VIEWPORTS.map((v) => ({ tag: v.tag, width: v.width, height: v.height, fontScale: v.fontScale })),
        themes: THEMES,
        scrollPositions: ['top', 'end'],
        hubReachableStatic: hubReachable,
        totalPngs: captures.length,
        allPngsValid: captures.every((c) => c.valid),
        paintedBackgrounds: { light: lightBgs, dark: darkBgs },
        browserPageErrorsCount: browserPageErrors.length,
      },
      siblingScreenAnchor,
      defects,
      iconsTestBaseline: iconsBaseline,
      teardown,
      secretLeaks: 0,
      secretScan: null,
      captures,
    };

    const writeEvidence = (scan) => {
      manifest.secretLeaks = scan.secretLeaks;
      manifest.secretScan = scan;
      fs.writeFileSync(MANIFEST_PATH, JSON.stringify(manifest, null, 2) + '\n');
      const summary = {
        task: 'task-1-briefing-uxui-ab-hybrid-20261229',
        capturedAt: manifest.capturedAt,
        headSha,
        headShort,
        toolchainOk: manifest.toolchainOk,
        toolchain,
        liveStateUntouched,
        liveStateCopySummary: {
          filesCopied: copyStats.filesCopied,
          beforeFileCount: liveCheckAfter.beforeFileCount,
          afterFileCount: liveCheckAfter.afterFileCount,
          beforeCoreSha256: copyStats.coreSha256,
          afterCoreSha256: liveCheckAfter.coreSha256,
          harnessZeroLiveWrites,
          coreStateExactMatch,
          coreShaMatched: coreStateExactMatch,
          fullTreeExactMatch,
          concurrentHostMutations: {
            detected: concurrentHostMutations.detected,
            totalCount: concurrentHostMutations.totalCount,
            addedCount: concurrentHostMutations.addedCount,
            removedCount: concurrentHostMutations.removedCount,
            changedCount: concurrentHostMutations.changedCount,
          },
          concurrentExternalDiffCount: concurrentHostMutations.totalCount,
          liveStateUntouchedByHarness,
          liveStateUntouchedScope: 'harnessZeroLiveWrites && coreStateExactMatch (distinct from fullTreeExactMatch when concurrent host mutations occur)',
          refuseLiveWritesGuard: writeGuard,
        },
        captureSummary: manifest.captureMatrix,
        siblingAnchorPairsCount: siblingScreenAnchor.pairs.length,
        defectsSummary: {
          defect1Reproduced: defects.defect1_ageMsChurnAndSilentClick.reproduced,
          defect1HashChurn: defects.defect1_ageMsChurnAndSilentClick.dataLayer.hashChangedOnClockTick,
          defect1LiveChurnDirs: liveProjectDataChurnDirs,
          defect1HubReachableStatic: hubReachable,
          defect1SilentRaceReproduced: defects.defect1_ageMsChurnAndSilentClick.browserChurnRaceClick.silentClickDeathReproduced,
          defect2Reproduced: defects.defect2_noPlanFalsePositivesAndStale1995.reproduced,
          defect2NoPlanFalsePositives: defects.defect2_noPlanFalsePositivesAndStale1995.noPlanFalsePositives,
          defect2Stale1995Above1996: defects.defect2_noPlanFalsePositivesAndStale1995.vlchatDecisionRanking.stale1995RankedAbove1996,
          defect3Reproduced: defects.defect3_stickyConvAndHiddenProfiles.reproduced,
          defect3StickyConv: defects.defect3_stickyConvAndHiddenProfiles.stickyConv.stayedStuckInConv,
          defect3HiddenProfiles: defects.defect3_stickyConvAndHiddenProfiles.hiddenProfiles.profilesHiddenFromTopLevelRail,
        },
        iconsTestBaseline: iconsBaseline,
        teardown,
        secretLeaks: scan.secretLeaks,
        secretScan: scan,
        manifestPath: MANIFEST_PATH,
      };
      fs.writeFileSync(SUMMARY_PATH, JSON.stringify(summary, null, 2) + '\n');
      return summary;
    };

    const secretPairs = [
      ['ephemeral-token', ephemeralToken],
      ...[...seenNonces].map((n, i) => [`ephemeral-nonce-${i}`, n]),
    ];
    writeEvidence({ filesScanned: 0, checkedCategories: [], secretLeaks: 0, findings: [] });
    const scan1 = scanDirectoryForSecrets(EVIDENCE_ROOT, secretPairs);
    const summary = writeEvidence(scan1);
    const scan2 = scanDirectoryForSecrets(EVIDENCE_ROOT, secretPairs);
    if (scan1.secretLeaks !== 0 || scan2.secretLeaks !== 0) {
      throw new Error(`Secret scan failed: ${JSON.stringify(scan2.findings)}`);
    }

    console.log(JSON.stringify(summary, null, 2));
  } finally {
    if (sessionOpened) {
      try { await runAgentBrowser(['--session', sessionId, 'close'], { allowFail: true }); } catch { /* ignore */ }
    }
    if (server) {
      try { await server.close(); } catch { /* ignore */ }
    }
    if (fs.existsSync(tempRoot)) {
      try { fs.rmSync(tempRoot, { recursive: true, force: true }); } catch { /* ignore */ }
    }
  }
}

try {
  await main();
} catch (err) {
  console.error(err?.code === 'LIVE_HOME_WRITE_REFUSED' ? err.code : (err?.stack || err?.message || String(err)));
  process.exitCode = 1;
}
