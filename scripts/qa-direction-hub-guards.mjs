// Isolation, NTFS link, live-write, and browser-session safety guards
// for the direction-hub BEFORE baseline harness.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const WIN = process.platform === 'win32';
const EXCLUDED_TOP = new Set([
  'roadmap-data', 'project-data', 'server.json', 'server.want',
  'server.lock', 'render.lock', 'data.js', 'folded.js', 'index.html',
]);
const CORE_TOP = new Set([
  'board-v1', 'decisions', 'answers', 'decision-closures', 'claims',
  'receipts', 'hold-notices', 'mirror', 'plans', 'settings.json',
]);
const SESSION_FORBIDDEN_RE = /[\s\u0000-\u001f\u007f-\u009f]/;
const FATAL_STDERR_RE = /\b(?:fatal|panic|error|exception|unhandled|traceback|segfault|abort(?:ed)?|crash(?:ed)?|failed|failure|cannot\s+connect|connection\s+refused|daemon\s+(?:died|exited|unavailable|stopped)|econnrefused|econnreset|enoent|eperm|eacces|etimedout|err_[a-z0-9_]+|sig(?:kill|segv|abrt|bus))\b/i;

export class LinkGuardError extends Error {
  constructor(reason, rel, detail = '') { super(`LINK_GUARD_REJECTED (${reason}): ${rel}${detail ? ` (${detail})` : ''}`); this.code = 'LINK_GUARD_REJECTED'; this.reason = reason; this.rel = rel; }
}
export class SessionGuardError extends Error {
  constructor(reason, detail = '') { super(`SESSION_GUARD_FAILED (${reason})${detail ? `: ${detail}` : ''}`); this.code = 'SESSION_GUARD_FAILED'; this.reason = reason; }
}

export const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');

export function fileDigest(filePath) {
  const bytes = fs.readFileSync(filePath);
  const st = fs.statSync(filePath);
  return { path: filePath, bytes: bytes.length, mtimeMs: Math.round(st.mtimeMs), sha256: sha256(bytes) };
}

function normWin(p) {
  const s = path.resolve(p).replace(/\\/g, '/').replace(/\/+$/, '');
  return WIN ? s.toLowerCase() : s;
}

function isExcluded(name, isTop) {
  if (isTop && (EXCLUDED_TOP.has(name) || /\.bak-/.test(name))) return true;
  if (name === 'server.json' || name === 'server.want') return true;
  return /(?:^|\.)lock(?:\.|$)/i.test(name) || /\.lock\.stale-/i.test(name) || /\.tmp(?:\.|$)/i.test(name);
}

function assertNotLink(fullPath, expectedReal, rel) {
  const lst = fs.lstatSync(fullPath);
  if (lst.isSymbolicLink()) throw new LinkGuardError('SYMLINK_OR_JUNCTION', rel, 'isSymbolicLink=true');
  if (!lst.isFile() && !lst.isDirectory()) throw new LinkGuardError('NON_REGULAR_ENTRY', rel, `mode=${lst.mode}`);
  if (normWin(fs.realpathSync.native(fullPath)) !== normWin(expectedReal)) {
    throw new LinkGuardError('REPARSE_OR_JUNCTION', rel, 'realpath diverged');
  }
  if (lst.isFile() && lst.nlink !== 1) throw new LinkGuardError('HARDLINK', rel, `nlink=${lst.nlink}`);
  return lst;
}

function digestFileMap(fileMap) {
  const h = createHash('sha256');
  for (const k of [...fileMap.keys()].sort()) h.update(`${k}\0${fileMap.get(k)}\n`);
  return h.digest('hex');
}

function readOwnerSessions(stateDir) {
  const owners = new Set();
  const regPath = path.join(stateDir, 'board-v1', 'registry.json');
  if (!fs.existsSync(regPath)) return owners;
  const reg = JSON.parse(fs.readFileSync(regPath, 'utf8'));
  for (const p of Array.isArray(reg?.projects) ? reg.projects : []) {
    if (typeof p?.ownerSessionId === 'string' && p.ownerSessionId) owners.add(p.ownerSessionId);
  }
  return owners;
}

const isCoreRel = (rel, owners) => CORE_TOP.has(rel.split('/')[0]) || (rel.split('/')[0] === 'sessions' && owners.has(rel.split('/')[1]));

function walkGuardedTree(srcRoot, visitor, allowTransient) {
  const rootLst = fs.lstatSync(srcRoot);
  if (rootLst.isSymbolicLink() || !rootLst.isDirectory()) throw new LinkGuardError('ROOT_NOT_REAL_DIR', '.');
  const realRoot = fs.realpathSync.native(srcRoot);
  const walk = (curSrc, relPrefix) => {
    let entries;
    try { entries = fs.readdirSync(curSrc).sort(); } catch (err) {
      if (allowTransient && err?.code === 'ENOENT' && relPrefix.startsWith('sessions')) return;
      throw err;
    }
    for (const name of entries) {
      const rel = relPrefix ? `${relPrefix}/${name}` : name;
      if (isExcluded(name, !relPrefix)) { visitor.onExcluded(); continue; }
      const srcPath = path.join(curSrc, name);
      let lst;
      try { lst = assertNotLink(srcPath, path.join(realRoot, ...rel.split('/')), rel); } catch (err) {
        if (allowTransient && err?.code === 'ENOENT' && rel.startsWith('sessions/')) continue;
        throw err;
      }
      if (lst.isDirectory()) { visitor.onDir(rel); walk(srcPath, rel); }
      else if (lst.isFile()) {
        let data;
        try { data = fs.readFileSync(srcPath); } catch (err) {
          if (allowTransient && err?.code === 'ENOENT' && rel.startsWith('sessions/')) continue;
          throw err;
        }
        visitor.onFile(rel, data);
      }
    }
  };
  walk(srcRoot, '');
}

export function copyStateSafe(srcRoot, dstRoot, allowTransient = false) {
  fs.mkdirSync(dstRoot, { recursive: true });
  const fileHashes = new Map();
  let dirsCopied = 0, filesCopied = 0, bytesCopied = 0, excludedCount = 0;
  walkGuardedTree(srcRoot, {
    onExcluded: () => { excludedCount++; },
    onDir: (rel) => { fs.mkdirSync(path.join(dstRoot, ...rel.split('/')), { recursive: true }); dirsCopied++; },
    onFile: (rel, data) => {
      fs.writeFileSync(path.join(dstRoot, ...rel.split('/')), data, { flag: 'wx' });
      fileHashes.set(rel, sha256(data));
      filesCopied++;
      bytesCopied += data.length;
    },
  }, allowTransient);
  const ownerSessions = readOwnerSessions(dstRoot);
  const coreHashes = new Map([...fileHashes.entries()].filter(([rel]) => isCoreRel(rel, ownerSessions)));
  return {
    dirsCopied, filesCopied, bytesCopied, excludedCount, fileHashes,
    ownerSessions: [...ownerSessions].sort(),
    treeSha256: digestFileMap(fileHashes), coreSha256: digestFileMap(coreHashes),
  };
}

export function rehashLiveSnapshot(srcRoot, snap, allowTransient = false) {
  const afterHashes = new Map();
  walkGuardedTree(srcRoot, { onExcluded: () => {}, onDir: () => {}, onFile: (rel, data) => afterHashes.set(rel, sha256(data)) }, allowTransient);
  const ownerSet = new Set(snap.ownerSessions);
  const added = [], removed = [], changed = [];
  for (const [rel] of afterHashes) if (!snap.fileHashes.has(rel)) added.push({ rel, isCore: isCoreRel(rel, ownerSet) });
  for (const [rel, beforeSha] of snap.fileHashes) {
    if (!afterHashes.has(rel)) removed.push({ rel, isCore: isCoreRel(rel, ownerSet) });
    else if (afterHashes.get(rel) !== beforeSha) changed.push({ rel, isCore: isCoreRel(rel, ownerSet) });
  }
  const coreBefore = digestFileMap(new Map([...snap.fileHashes.entries()].filter(([rel]) => isCoreRel(rel, ownerSet))));
  const coreAfter = digestFileMap(new Map([...afterHashes.entries()].filter(([rel]) => isCoreRel(rel, ownerSet))));
  const mutations = [...added, ...removed, ...changed];
  const coreMutations = mutations.filter((d) => d.isCore);
  const afterTreeSha256 = digestFileMap(afterHashes);
  return {
    beforeFileCount: snap.fileHashes.size, afterFileCount: afterHashes.size,
    beforeCoreSha256: coreBefore, afterCoreSha256: coreAfter,
    beforeTreeSha256: snap.treeSha256, afterTreeSha256,
    coreStateExactMatch: coreBefore === coreAfter && coreMutations.length === 0,
    fullTreeExactMatchClaimed: false,
    observedSnapshotUnchanged: snap.treeSha256 === afterTreeSha256 && mutations.length === 0,
    concurrentMutationCount: mutations.length,
    mutatedRelSample: mutations.map((d) => d.rel).slice(0, 20), coreMutations,
  };
}

export function validateSessionListTeardown(listRes, target) {
  const stderrRaw = typeof listRes?.stderr === 'string' ? listRes.stderr : '';
  const stderrBytes = Buffer.byteLength(stderrRaw, 'utf8');
  if (!listRes || listRes.status !== 0) throw new SessionGuardError('NON_ZERO_EXIT', `status=${listRes?.status}`);
  if (stderrRaw.trim().length > 0 && FATAL_STDERR_RE.test(stderrRaw)) throw new SessionGuardError('NON_EMPTY_ERROR_STDERR', `stderrBytes=${stderrBytes}`);
  const raw = typeof listRes.stdout === 'string' ? listRes.stdout.trim() : '';
  if (!raw) throw new SessionGuardError('EMPTY_STDOUT', 'empty stdout');
  let parsed;
  try { parsed = JSON.parse(raw); } catch (err) { throw new SessionGuardError('INVALID_JSON', err instanceof Error ? err.message : 'parse'); }
  if (!parsed || typeof parsed !== 'object' || parsed.success !== true || !Array.isArray(parsed.data?.sessions)) {
    throw new SessionGuardError('INVALID_SCHEMA', 'expected {success:true,data:{sessions:[]}}');
  }
  const sessions = parsed.data.sessions;
  for (const entry of sessions) {
    if (typeof entry !== 'string' || !entry.trim() || entry !== entry.trim() || SESSION_FORBIDDEN_RE.test(entry)) {
      throw new SessionGuardError('INVALID_SESSION_ENTRY', 'malformed session name');
    }
  }
  const prefixLower = String(target.prefix || '').toLowerCase();
  const sidLower = String(target.sessionId || '').toLowerCase();
  const surviving = sessions.filter((s) => s.toLowerCase() === sidLower || (prefixLower && s.toLowerCase().startsWith(prefixLower)));
  if (surviving.length > 0) throw new SessionGuardError('SURVIVING_BASELINE_SESSION', surviving.join(','));
  return { ok: true, sessionId: target.sessionId, prefix: target.prefix, sessionAbsent: true, otherSessionsCount: sessions.length, stderrBytes };
}

function expectRefused(label, fn) {
  try { fn(); return { label, refused: false, code: null }; } catch (err) {
    const code = err instanceof Error && 'code' in err ? String(err.code) : 'UNKNOWN';
    return { label, refused: code === 'LIVE_HOME_WRITE_REFUSED', code };
  }
}

export function probeLiveWriteGuards(liveStateDir, liveDoriStateDir) {
  const homes = [...new Set([os.homedir(), os.userInfo().homedir])];
  const probes = [
    expectRefused('live-omo-state-probe', () => fs.openSync(path.join(liveStateDir, '.live-write-guard-probe'), 'wx')),
    expectRefused('live-dori-state-probe', () => fs.openSync(path.join(liveDoriStateDir, 'probe.tmp'), 'wx')),
    ...homes.map((h, i) => expectRefused(`home-${i}-omo-probe`, () => fs.openSync(path.join(h, '.omo', '.live-write-guard-probe'), 'wx'))),
    ...homes.map((h, i) => expectRefused(`home-${i}-dori-probe`, () => fs.openSync(path.join(h, '.dori', 'state', 'probe.tmp'), 'wx'))),
    expectRefused('dori-dotdot-traversal', () => fs.writeFileSync(path.join(os.userInfo().homedir, '.dori', 'state', '..', 'state', 'probe.tmp'), 'x')),
  ];
  const active = probes.every((p) => p.refused);
  if (!active) throw new Error(`Live write guard incomplete: ${JSON.stringify(probes)}`);
  return { active, probes };
}

export function runSelftestGuards(cfg) {
  const writeGuards = probeLiveWriteGuards(cfg.liveStateDir, cfg.liveDoriStateDir);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dh-guards-selftest-'));
  try {
    const symlinkEscapes = [
      expectRefused('symlink-junction-to-dori', () => fs.symlinkSync(path.join(os.userInfo().homedir, '.dori'), path.join(tmp, 'esc-dori'), 'junction')),
      expectRefused('symlink-junction-to-omo', () => fs.symlinkSync(path.join(os.userInfo().homedir, '.omo'), path.join(tmp, 'esc-omo'), 'junction')),
      expectRefused('symlink-file-to-dori-probe', () => fs.symlinkSync(path.join(os.homedir(), '.dori', 'state', 'probe.tmp'), path.join(tmp, 'esc-dori-f'))),
    ];
    const outsideDir = path.join(tmp, 'outside-secret');
    fs.mkdirSync(outsideDir);
    fs.writeFileSync(path.join(outsideDir, 'canary.txt'), 'SECRET');
    const srcJunc = path.join(tmp, 'src-junc'), dstJunc = path.join(tmp, 'dst-junc');
    fs.mkdirSync(srcJunc);
    fs.symlinkSync(outsideDir, path.join(srcJunc, 'evil-junc'), 'junction');
    const rJunc = spawnSync(process.execPath, ['--import', './test/helpers/refuse-live-writes.mjs', cfg.scriptFile, '--copy-only-test', srcJunc, dstJunc],
      { cwd: cfg.repoRoot, encoding: 'utf8', windowsHide: true });
    const outsideFile = path.join(tmp, 'outside.json');
    fs.writeFileSync(outsideFile, '{"x":1}');
    const srcHard = path.join(tmp, 'src-hard'), dstHard = path.join(tmp, 'dst-hard');
    fs.mkdirSync(srcHard);
    fs.linkSync(outsideFile, path.join(srcHard, 'evil-hard.json'));
    const rHard = spawnSync(process.execPath, ['--import', './test/helpers/refuse-live-writes.mjs', cfg.scriptFile, '--copy-only-test', srcHard, dstHard],
      { cwd: cfg.repoRoot, encoding: 'utf8', windowsHide: true });
    let sessionSurviving = false;
    try {
      validateSessionListTeardown({ status: 0, stdout: '{"success":true,"data":{"sessions":["omo-dh-before-stale"]}}', stderr: '' },
        { sessionId: 'omo-dh-before-cur', prefix: 'omo-dh-before-' });
    } catch (err) { sessionSurviving = err instanceof SessionGuardError && err.reason === 'SURVIVING_BASELINE_SESSION'; }
    const sessionClean = validateSessionListTeardown({ status: 0, stdout: '{"success":true,"data":{"sessions":["other-agent"]}}', stderr: '' },
      { sessionId: 'omo-dh-before-cur', prefix: 'omo-dh-before-' }).ok;
    const junctionCopyRejected = rJunc.status !== 0 && /LINK_GUARD_REJECTED/.test(rJunc.stderr || '') && !fs.existsSync(path.join(dstJunc, 'evil-junc', 'canary.txt'));
    const hardlinkCopyRejected = rHard.status !== 0 && /LINK_GUARD_REJECTED/.test(rHard.stderr || '') && !fs.existsSync(path.join(dstHard, 'evil-hard.json'));
    const ok = writeGuards.active && symlinkEscapes.every((s) => s.refused) && junctionCopyRejected && hardlinkCopyRejected && sessionSurviving && sessionClean;
    return { selftest: 'guards', ok, writeGuards, symlinkEscapes, copyGuards: { junctionCopyRejected, hardlinkCopyRejected }, sessionGuards: { sessionSurviving, sessionClean } };
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}
