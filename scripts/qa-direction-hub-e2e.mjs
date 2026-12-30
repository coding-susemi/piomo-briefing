#!/usr/bin/env node
// Todo 15 Stage 1 E2E, 66-PNG AFTER matrix, Tier-1 deterministic gates, image diffs,
// before/after comparison sheet, negative probes, and teardown verification for direction-hub.
// Run via:
//   node --import ./test/helpers/refuse-live-writes.mjs scripts/qa-direction-hub-e2e.mjs
import '../test/helpers/refuse-live-writes.mjs';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  copyStateSafe, fileDigest, probeLiveWriteGuards, sha256, validateSessionListTeardown,
} from './qa-direction-hub-guards.mjs';
import {
  scanDirectoryForSecrets, validateCaptureDom, validateCaptureMatrix, validatePng,
} from './qa-direction-hub-png.mjs';
import { runAgentBrowser, verifyPortClosed } from './qa-direction-hub-browser.mjs';
import { DIST_COPIED_INPUTS, digestRelPaths, preflightToolchain } from './qa-direction-hub-verify.mjs';

const SCRIPT_FILE = fileURLToPath(import.meta.url);
const REPO_ROOT = path.resolve(path.dirname(SCRIPT_FILE), '..');
const MAIN_PROJECT_ROOT = path.resolve(REPO_ROOT, '..', '..', 'piomo-briefing');
const USER_HOME = os.userInfo().homedir;
const LIVE_STATE_DIR = path.join(USER_HOME, '.omo-stable-500', 'home', '.omo', 'agent', 'briefing', 'state');
const LIVE_DORI_STATE_DIR = path.join(USER_HOME, '.omo-stable-500', 'home', '.dori', 'state');
const LIVE_WORK_QUEUE_JSON = path.join(LIVE_DORI_STATE_DIR, 'work-queue.json');
const LIVE_CURRENT_JSON = path.join(USER_HOME, '.omo-stable-500', 'home', '.omo', 'agent', 'briefing', 'current.json');
const AB_CMD = path.join(USER_HOME, '.local', 'bin', 'agent-browser.cmd');
const SKILLS_DIR = path.join(USER_HOME, '.omo-stable-500', 'home', '.omo', 'agent', 'skills');
const CONSISTENCY_SCRIPT = path.join(SKILLS_DIR, 'visual-qa', 'scripts', 'check-component-consistency.mjs');
const VISUAL_QA_SCRIPT = path.join(SKILLS_DIR, 'visual-qa', 'scripts', 'visual-qa.mjs');
const DETECT_CLI = path.join(SKILLS_DIR, 'frontend', 'scripts', 'detect', 'cli.ts');
const FIXTURES_ROOT = path.join(REPO_ROOT, 'test', 'fixtures', 'direction-hub');
const DEFAULT_EVIDENCE_ROOT = path.join(MAIN_PROJECT_ROOT, '.omo', 'evidence', 'briefing-full-rebuild-direction-hub-20261230');
const SESSION_PREFIX = 'omo-dh-e2e-';
function resolveAfterCommit() {
  const override = process.env.QA_AFTER_COMMIT?.trim();
  if (override) return override;
  return execFileSync('git', ['rev-parse', '--short', 'HEAD'], {
    cwd: REPO_ROOT, encoding: 'utf8', windowsHide: true,
  }).trim();
}
const EXPECTED_AFTER_COMMIT = resolveAfterCommit();
const DAY_MS = 86_400_000;

const VIEWPORTS = [
  { tag: '390x844', width: 390, height: 844, fontScale: 1, themes: ['light', 'dark'] },
  { tag: '1024x768', width: 1024, height: 768, fontScale: 1, themes: ['light', 'dark'] },
  { tag: '1440x900', width: 1440, height: 900, fontScale: 1, themes: ['light', 'dark'] },
  { tag: '1920x1080', width: 1920, height: 1080, fontScale: 1, themes: ['light', 'dark'] },
  { tag: '2100x1080', width: 2100, height: 1080, fontScale: 1, themes: ['light', 'dark'] },
  { tag: '360x800-130pct', width: 360, height: 800, fontScale: 1.3, themes: ['light'] },
];
const VIEWS = ['home', 'project', 'inbox', 'conv', 'archive', 'profiles'];
const AFTER_VIEW_MARKERS = {
  home: '.project-home',
  project: '[data-hub]',
  inbox: '#main .dh-inbox .dh-in-tier, #main .dh-inbox .dh-banner',
  conv: '#main .cv-workspace, #main .cv-inventory, #main .cv-page',
  archive: '#main .dh-archive .dh-ar-count, #main .dh-archive .dh-ar-grid',
  profiles: '#main .pf, #main [data-pf], #main h1',
};

function redactHomeText(text) {
  if (typeof text !== 'string') return text;
  const hFwd = USER_HOME.replace(/\\/g, '/').replace(/\/$/, '');
  const hBack = hFwd.replace(/\//g, '\\');
  const escRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return text
    .replace(new RegExp(escRe(hBack), 'gi'), '~')
    .replace(new RegExp(escRe(hFwd), 'gi'), '~');
}

function redactDeep(value) {
  if (typeof value === 'string') return redactHomeText(value);
  if (Array.isArray(value)) return value.map(redactDeep);
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = redactDeep(v);
    return out;
  }
  return value;
}

function isPidDead(pid) {
  try { process.kill(pid, 0); return false; } catch (err) { return err?.code === 'ESRCH'; }
}

function copyRegularFileGuarded(srcPath, dstPath, label) {
  const lst = fs.lstatSync(srcPath);
  if (lst.isSymbolicLink() || !lst.isFile() || lst.nlink !== 1) {
    throw new Error(`LINK_GUARD_REJECTED: ${label}`);
  }
  const buf = fs.readFileSync(srcPath);
  fs.mkdirSync(path.dirname(dstPath), { recursive: true });
  fs.writeFileSync(dstPath, buf, { flag: 'wx' });
  return buf.length;
}

const MALFORMED_LANE_FIXTURES = new Set(['edge-malformed-json.json', 'edge-truncated-utf8']);

function copyDoriStateSafe(srcDir, dstDir, { excludeMalformedFixture = false } = {}) {
  fs.mkdirSync(dstDir, { recursive: true });
  const wqSrc = path.join(srcDir, 'work-queue.json');
  const lanesSrc = path.join(srcDir, 'lanes');
  const stats = { workQueueCopied: false, lanesCopied: 0, bytesCopied: 0, excludedMalformedFixture: false };
  if (fs.existsSync(wqSrc)) {
    stats.bytesCopied += copyRegularFileGuarded(wqSrc, path.join(dstDir, 'work-queue.json'), 'work-queue.json');
    stats.workQueueCopied = true;
  }
  if (fs.existsSync(lanesSrc)) {
    const lanesLst = fs.lstatSync(lanesSrc);
    if (lanesLst.isSymbolicLink() || !lanesLst.isDirectory()) throw new Error('LINK_GUARD_REJECTED: lanes');
    const lanesDst = path.join(dstDir, 'lanes');
    fs.mkdirSync(lanesDst, { recursive: true });
    // Mirror exact shallow scope read by src/direction-sources.mjs: lanes/*.json and lanes/<key>/{report.md, reports.jsonl}
    for (const ent of fs.readdirSync(lanesSrc, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const srcEnt = path.join(lanesSrc, ent.name);
      if (ent.name.startsWith('brief-attempt-')) continue;
      if (excludeMalformedFixture && MALFORMED_LANE_FIXTURES.has(ent.name)) { stats.excludedMalformedFixture = true; continue; }
      let lst;
      try { lst = fs.lstatSync(srcEnt); } catch (err) { if (err?.code === 'ENOENT') continue; throw err; }
      if (lst.isSymbolicLink()) continue;
      if (lst.isFile() && ent.name.endsWith('.json')) {
        stats.bytesCopied += copyRegularFileGuarded(srcEnt, path.join(lanesDst, ent.name), `lanes/${ent.name}`);
        stats.lanesCopied++;
      } else if (lst.isDirectory()) {
        const subDst = path.join(lanesDst, ent.name);
        let created = false;
        for (const leaf of ['report.md', 'reports.jsonl']) {
          const leafSrc = path.join(srcEnt, leaf);
          if (!fs.existsSync(leafSrc)) continue;
          const leafLst = fs.lstatSync(leafSrc);
          if (leafLst.isSymbolicLink() || !leafLst.isFile() || leafLst.nlink !== 1) continue;
          if (!created) { fs.mkdirSync(subDst, { recursive: true }); created = true; }
          stats.bytesCopied += copyRegularFileGuarded(leafSrc, path.join(subDst, leaf), `lanes/${ent.name}/${leaf}`);
          stats.lanesCopied++;
        }
      }
    }
  }
  return stats;
}

// Fail loudly if a healthy fixture replay ever renders poisoned deny coverage (every title [REDACTED]).
function assertNotMassRedacted(label, redaction, coverage, latestReadOnly) {
  const lanesOpen = coverage?.queue === 'ok' && (coverage?.lanes === 'ok' || coverage?.lanes === 'partial');
  const summary = {
    count: redaction?.count ?? 0, redacted: redaction?.redacted ?? 0, allRedacted: redaction?.allRedacted ?? false,
    queue: coverage?.queue ?? null, lanes: coverage?.lanes ?? null, latestReadOnly: latestReadOnly ?? null,
  };
  if (!redaction || summary.count <= 0 || summary.allRedacted || !lanesOpen || latestReadOnly === true) {
    throw new Error(`MASS_REDACTED_${label}: ${JSON.stringify(summary)}`);
  }
  return summary;
}

// ---------- Isolated Child Server Worker Mode ----------
async function runServeWorker() {
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  const lines = rl[Symbol.asyncIterator]();
  const first = await lines.next();
  if (first.done) throw new Error('serve-worker: missing config on stdin');
  const cfg = JSON.parse(first.value);
  const loadDist = (rel) => import(pathToFileURL(path.join(REPO_ROOT, 'dist', 'src', rel)).href);
  const [
    { createBoardServer }, { openStore },
    { buildViewModel, projectBoardModel, pageHtml, withReports, OWN_GENERATION },
    { createDirectionHubController },
    { publishBoardProjects }, { publishRoadmaps },
    { resolveBoardRouteTarget, resolveBoardLookupReply, getBoardReportReply },
    { readProjectRegistry }, { openProfilesStore },
  ] = await Promise.all([
    loadDist('server.mjs'), loadDist('store.mjs'), loadDist('render.mjs'),
    loadDist('direction-refresh.mjs'), loadDist('board-projects.mjs'),
    loadDist('roadmap-publication.mjs'), loadDist('board-deeplinks.mjs'),
    loadDist('project-registry.mjs'), loadDist('profiles/store.mjs'),
  ]);

  const GEN = Number.isSafeInteger(OWN_GENERATION) ? OWN_GENERATION : 71;
  const store = openStore(cfg.stateDir);
  const profilesStore = openProfilesStore({
    primaryHome: cfg.profilesHome, stableHome: cfg.profilesHome,
    mirrorHomes: [], recommendationManifest: null, journal: false,
  });
  const fixedT0 = Number.isFinite(cfg.fixedT0) ? cfg.fixedT0 : Date.now();
  const seenNonces = new Set();
  const focusCalls = [];
  let boundPort = 0;
  let currentVm = null;
  let fullById = new Map();
  let assetRefs = new Set();
  let server = null;

  const buildModel = () => {
    const snap = withReports(store, store.readSnapshot());
    const serverMeta = boundPort ? { port: boundPort, url: `http://127.0.0.1:${boundPort}/`, generation: GEN } : null;
    const full = buildViewModel(snap, fixedT0, {
      generation: GEN, server: serverMeta, serverError: null,
      stateDir: cfg.stateDir, full: true, mode: 'server',
      doriStateDir: cfg.doriStateDir ?? undefined,
    });
    const vm = projectBoardModel(publishBoardProjects(publishRoadmaps(full, store), store, fixedT0), fixedT0);
    if (!Number.isInteger(vm.seq)) vm.seq = snap?.published?.seq ?? 1;
    if (vm.gen === undefined) vm.gen = GEN;
    if (cfg.zeroProject) {
      vm.projects = [];
      delete vm.projectCatalogue;
      delete vm.directionCatalogue;
      vm.flags = { ...(vm.flags || {}), directionHub: true };
    }
    currentVm = vm;
    const cards = Array.isArray(full?.sessions) ? full.sessions : [];
    fullById = new Map(cards.map((s) => [s.id, s]));
    assetRefs = new Set(cards.flatMap((s) => (s?.reports || []).flatMap((r) => (r?.images || [])
      .map((im) => (typeof im?.src === 'string' ? im.src.replace(/^\/?assets\//, '') : '')).filter(Boolean))));
  };

  buildModel();
  const directionHub = createDirectionHubController({
    store,
    stateDir: cfg.stateDir,
    doriStateDir: cfg.doriStateDir ?? null,
    ownGeneration: GEN,
    readInstalledGeneration: () => GEN,
    canReadProject: () => true,
    onChanged: (payload) => { server?.sendDirectionHubChanged?.(payload); },
    now: () => (cfg.freezeClock ? fixedT0 : Date.now()),
    pollMs: 0,
  });

  server = createBoardServer({
    portBase: 0, portCount: 1, generation: GEN, token: cfg.token,
    roadmapStateDir: cfg.stateDir, projectStateDir: cfg.stateDir,
    assetsDir: path.join(cfg.stateDir, 'assets'),
    assetAllowed: (name) => assetRefs.has(name),
    getViewModel: () => currentVm,
    getConvo: (sid) => {
      const row = currentVm?.sessions?.find((s) => s.id === sid);
      return row ? { schema: 1, gen: currentVm.gen, key: row.folded?.key ?? null, session: structuredClone(fullById.get(sid)) } : null;
    },
    getPage: ({ nonce }) => {
      if (nonce) seenNonces.add(nonce);
      return pageHtml(currentVm, GEN, { mode: 'server', token: cfg.token, nonce });
    },
    profilesState: () => profilesStore.state(),
    onMementoState: () => ({ status: 200, json: { ok: true, cards: [] } }),
    getProjectsRegistry: () => {
      const registry = readProjectRegistry(store);
      return {
        status: 200,
        json: { ok: true, schema: registry.schema, revision: registry.revision, projects: registry.projects, bindings: registry.bindings, triage: registry.triage },
      };
    },
    resolveBoardRoute: (route) => resolveBoardRouteTarget(store, route, { at: fixedT0, canRead: () => true }),
    resolveBoardLookup: (id, q) => resolveBoardLookupReply(store, id, { at: fixedT0, forWrite: q?.forWrite === true, canRead: () => true }),
    getBoardReport: (target) => getBoardReportReply(store, target, { canRead: () => true }),
    canReadProject: () => true,
    lessons: () => ({ store, memento: null, canRead: () => true, publicMode: false, actor: null, now: () => fixedT0 }),
    onFocus: (body) => {
      focusCalls.push(body?.sessionId || null);
      return { status: 200, json: { ok: true, sessionId: body?.sessionId } };
    },
    directionHub,
  });

  const started = await server.start();
  boundPort = started.port;
  buildModel();
  const initRefresh = await directionHub.refreshNow({ force: true });
  process.stdout.write(JSON.stringify({
    ready: true, pid: process.pid, port: boundPort, baseUrl: `http://127.0.0.1:${boundPort}`,
    ownGeneration: GEN, initRefreshOk: Boolean(initRefresh?.ok),
  }) + '\n');

  const shutdown = async () => {
    try { directionHub.stop(); } catch { /* ignore */ }
    try { await server.close(); } catch { /* ignore */ }
    process.exit(0);
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);

  for await (const line of lines) {
    if (!line.trim()) continue;
    const msg = JSON.parse(line);
    if (msg.cmd === 'refreshNow') {
      buildModel();
      const res = await directionHub.refreshNow({ force: true });
      process.stdout.write(JSON.stringify({ id: msg.id, ok: Boolean(res?.ok), descriptor: res?.descriptor ?? null }) + '\n');
    } else if (msg.cmd === 'stats') {
      process.stdout.write(JSON.stringify({ id: msg.id, nonceCount: seenNonces.size, focusCalls: [...focusCalls] }) + '\n');
    } else if (msg.cmd === 'shutdown') {
      process.stdout.write(JSON.stringify({ id: msg.id, shuttingDown: true, nonceCount: seenNonces.size, nonces: [...seenNonces], focusCalls: [...focusCalls] }) + '\n');
      await shutdown();
    }
  }
}

// ---------- Parent Process Helpers ----------
function spawnServerWorker(cfg, tracker) {
  return new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      ['--import', './test/helpers/refuse-live-writes.mjs', SCRIPT_FILE, '--serve-worker'],
      { cwd: REPO_ROOT, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true },
    );
    let stderr = '';
    let settled = false;
    let cmdSeq = 0;
    const pending = new Map();
    const rl = readline.createInterface({ input: child.stdout });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (c) => { stderr += c; });
    rl.on('line', (line) => {
      if (!line.trim()) return;
      let msg;
      try { msg = JSON.parse(line); } catch { return; }
      if (!settled && msg.ready) {
        settled = true;
        const handle = {
          label: cfg.label || 'worker',
          pid: msg.pid,
          port: msg.port,
          baseUrl: msg.baseUrl,
          ownGeneration: msg.ownGeneration,
          token: cfg.token,
          closed: false,
          send(cmd, extra = {}) {
            const id = ++cmdSeq;
            return new Promise((res, rej) => {
              pending.set(id, { res, rej });
              child.stdin.write(JSON.stringify({ id, cmd, ...extra }) + '\n');
            });
          },
          refreshNow() { return this.send('refreshNow'); },
          stats() { return this.send('stats'); },
          async stop() {
            if (this.closed) return this.teardownReceipt;
            this.closed = true;
            let nonces = [];
            try {
              const ack = await Promise.race([
                this.send('shutdown'),
                new Promise((r) => setTimeout(() => r(null), 4000)),
              ]);
              if (Array.isArray(ack?.nonces)) nonces = ack.nonces;
            } catch { /* ignore */ }
            const exited = await new Promise((r) => {
              if (child.exitCode !== null || child.killed) return r(true);
              const t = setTimeout(() => { try { child.kill('SIGKILL'); } catch { /* ignore */ } r(false); }, 3000);
              child.once('exit', () => { clearTimeout(t); r(true); });
            });
            for (let i = 0; i < 20 && !isPidDead(this.pid); i++) await new Promise((r) => setTimeout(r, 50));
            const kill0Failed = isPidDead(this.pid);
            const portRefused = await verifyPortClosed(this.port);
            this.teardownReceipt = { label: this.label, pid: this.pid, port: this.port, exited, kill0Failed, portRefused };
            for (const n of nonces) tracker.ephemeralSecrets.push([`nonce-${this.label}`, n]);
            tracker.workerReceipts.push(this.teardownReceipt);
            return this.teardownReceipt;
          },
        };
        tracker.workers.add(handle);
        resolve(handle);
      } else if (msg.id && pending.has(msg.id)) {
        const { res } = pending.get(msg.id);
        pending.delete(msg.id);
        res(msg);
      }
    });
    child.once('exit', (code) => {
      for (const { rej } of pending.values()) rej(new Error(`worker exited (${code}): ${stderr.slice(0, 400)}`));
      pending.clear();
      if (!settled) { settled = true; reject(new Error(`serve-worker exited early (${code}): ${stderr.slice(0, 600)}`)); }
    });
    child.stdin.write(JSON.stringify(cfg) + '\n');
  });
}

function httpReq(urlStr, opts = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(urlStr);
    const bodyBuf = opts.body === undefined ? undefined : Buffer.from(typeof opts.body === 'string' ? opts.body : JSON.stringify(opts.body));
    const headers = { ...(opts.headers || {}) };
    if (bodyBuf && !headers['Content-Type']) headers['Content-Type'] = 'application/json';
    const req = http.request({
      host: u.hostname, port: u.port, path: u.pathname + u.search,
      method: opts.method || (bodyBuf ? 'POST' : 'GET'), headers,
      signal: AbortSignal.timeout(opts.timeout || 15_000),
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        if ((res.headers['content-type'] || '').includes('application/json')) {
          try { json = JSON.parse(text); } catch { /* ignore */ }
        }
        resolve({ status: res.statusCode, headers: res.headers, text, json });
      });
    });
    req.on('error', reject);
    req.end(bodyBuf);
  });
}

async function abEval(sessionId, jsCode, timeout = 120_000) {
  const b64 = Buffer.from(jsCode, 'utf8').toString('base64');
  const res = await runAgentBrowser(AB_CMD, ['--session', sessionId, 'batch', '--json', '--bail'], {
    input: JSON.stringify([['eval', '-b', b64]]),
    allowFail: true,
    timeout,
  });
  let parsed = null;
  try { parsed = JSON.parse(res.stdout.trim()); } catch { /* ignore */ }
  const rows = Array.isArray(parsed) ? parsed : parsed?.results || parsed?.data?.results || [];
  const row = rows[0];
  if (res.status !== 0 || !row || row.success === false) {
    const errMsg = row?.error || parsed?.error || res.stderr || res.stdout.slice(-500);
    throw new Error(`abEval failed (${res.status}): ${String(errMsg).slice(0, 600)}`);
  }
  return row?.result?.result ?? row?.data?.result ?? row?.result ?? row;
}

const ERROR_PROBE_JS = `(() => {
  if (!window.__dhQaErrors) {
    const state = { consoleErrors: [], pageErrors: [], cspErrors: [] };
    window.__dhQaErrors = state;
    const origErr = console.error.bind(console);
    console.error = (...args) => {
      state.consoleErrors.push(args.map(a => String(a)).join(' ').slice(0, 200));
      return origErr(...args);
    };
    window.addEventListener('error', (e) => state.pageErrors.push(String(e.message || e.error || 'error').slice(0, 200)));
    window.addEventListener('unhandledrejection', (e) => state.pageErrors.push(String(e.reason || 'rejection').slice(0, 200)));
    document.addEventListener('securitypolicyviolation', (e) => state.cspErrors.push(String(e.violatedDirective || 'csp') + ':' + String(e.blockedURI || '').slice(0, 80)));
  }
  return true;
})()`;

function extractSensitiveInventory(doriDir) {
  const items = [];
  const walk = (o) => {
    if (!o || typeof o !== 'object') return;
    for (const [k, v] of Object.entries(o)) {
      if (v && typeof v === 'object') walk(v);
      else if (typeof v === 'string' && v.length >= 6 && /(?:serial|monitorId|bashId|sha256\w*|apkSha256|token|secret)$/i.test(k)) {
        const low = v.toLowerCase();
        if (!/^0+$/.test(low)) items.push({ kind: k.toLowerCase(), val: low, len: v.length });
      }
    }
  };
  const wqPath = path.join(doriDir, 'work-queue.json');
  if (fs.existsSync(wqPath)) {
    try { walk(JSON.parse(fs.readFileSync(wqPath, 'utf8'))); } catch { /* ignore */ }
  }
  const seen = new Set();
  return items.filter((x) => { const k = `${x.kind}:${x.val}`; if (seen.has(k)) return false; seen.add(k); return true; });
}

function scanTextForLeaks(text, sensitiveInv = [], ephemeralSecrets = []) {
  const low = String(text || '').toLowerCase();
  const findings = [];
  for (const s of sensitiveInv) {
    if (low.includes(s.val)) findings.push({ kind: s.kind, length: s.len, source: 'dori-inventory' });
  }
  for (const [label, secret] of ephemeralSecrets) {
    if (typeof secret === 'string' && secret.length >= 12 && text.includes(secret)) {
      findings.push({ kind: label, length: secret.length, source: 'ephemeral-secret' });
    }
  }
  const regexChecks = [
    ['monitor-id', /\bmon_[A-Za-z0-9_-]{3,}/g],
    ['bash-id', /\bbash_[A-Za-z0-9_-]{2,}/g],
    ['win-home-path', /[A-Za-z]:(?:\\\\|\\|\/)Users(?:\\\\|\\|\/)[^\\/\s"'<>]+/gi],
    ['unix-home-path', /(?:^|[\s"'(=])(?:\/Users\/|\/home\/)[A-Za-z0-9_-]+/g],
    ['bearer-token', /\bBearer\s+\S+/gi],
    ['api-key', /\b(?:sk-[A-Za-z0-9]{16,}|ghp_[A-Za-z0-9]{20,}|AIza[A-Za-z0-9_-]{20,})\b/g],
  ];
  for (const [kind, re] of regexChecks) {
    const m = String(text || '').match(re);
    if (m && m.length > 0) findings.push({ kind, count: m.length, source: 'regex' });
  }
  return findings;
}

async function fetchAllDirectionPages(baseUrl, kind, key) {
  const pages = [];
  let page = 0;
  let totalPages = 1;
  while (page < totalPages && page < 200) {
    const res = await httpReq(`${baseUrl}/direction-hub/${kind}.json?key=${key}&page=${page}&limit=50`);
    if (res.status !== 200 || !res.json) throw new Error(`${kind} page=${page} failed: status=${res.status}`);
    pages.push(res.json);
    totalPages = Number(res.json.totalPages || 1);
    page++;
  }
  return pages;
}

// ---------- 15a: Isolated Live-State Replay ----------
async function run15aLiveStateReplay(ctx) {
  ctx.log('=== 15a: Built-server isolated live-state replay ===');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'omo-dh-15a-'));
  ctx.tempDirs.add(tmpDir);
  const stateDir = path.join(tmpDir, 'state');
  const doriDir = path.join(tmpDir, 'dori');
  const profilesHome = path.join(tmpDir, 'profiles');
  fs.mkdirSync(profilesHome, { recursive: true });
  const copyBoard = copyStateSafe(LIVE_STATE_DIR, stateDir, true);
  const copyDori = copyDoriStateSafe(LIVE_DORI_STATE_DIR, doriDir);
  ctx.log(`15a copied temp live state: boardFiles=${copyBoard.filesCopied} lanesFiles=${copyDori.lanesCopied}`);

  const token = randomBytes(24).toString('hex');
  ctx.ephemeralSecrets.push(['15a-token', token]);
  const worker = await spawnServerWorker({
    label: '15a-live', stateDir, doriStateDir: doriDir, profilesHome, token,
  }, ctx);

  const session1 = `${SESSION_PREFIX}15a-t1-${Date.now().toString(36)}-${randomBytes(2).toString('hex')}`;
  const session2 = `${SESSION_PREFIX}15a-t2-${Date.now().toString(36)}-${randomBytes(2).toString('hex')}`;
  ctx.sessions.add(session1);
  ctx.sessions.add(session2);

  try {
    const latestRes = await httpReq(`${worker.baseUrl}/direction-hub/latest.json`);
    if (latestRes.status !== 200 || !latestRes.json?.ok) throw new Error(`15a latest.json failed: ${latestRes.status}`);
    const latest = latestRes.json;
    const inboxPages = await fetchAllDirectionPages(worker.baseUrl, 'inbox', latest.key);
    const tracksPages = await fetchAllDirectionPages(worker.baseUrl, 'tracks', latest.key);
    const archivePages = await fetchAllDirectionPages(worker.baseUrl, 'archive', latest.key);

    const inboxItems = inboxPages.flatMap((p) => p.items || []);
    const tracksItems = tracksPages.flatMap((p) => p.items || []);
    const archiveItems = archivePages.flatMap((p) => p.items || []);

    // Cross-check ghost queue[].running
    const wq = JSON.parse(fs.readFileSync(path.join(doriDir, 'work-queue.json'), 'utf8'));
    const activeLaneKeys = new Set((wq.activeLanes || []).map((r) => String(r.key || r.laneKey || r.id || r.laneId || '').trim()).filter(Boolean));
    const ghostSourceKeys = new Set(
      (wq.queue || [])
        .filter((r) => String(r.status || '').toLowerCase() === 'running')
        .map((r) => String(r.key || r.laneKey || r.id || r.laneId || '').trim())
        .filter((k) => k && !activeLaneKeys.has(k)),
    );
    const activeTracks = tracksItems.filter((t) => t.status === 'active');
    const ghostActiveTracks = activeTracks.filter((t) => ghostSourceKeys.has(t.laneKey));
    const completedTracks = tracksItems.filter((t) => t.status === 'completed');

    const countBy = (arr, fn) => arr.reduce((m, x) => { const k = fn(x); m[k] = (m[k] || 0) + 1; return m; }, {});
    const surfaceCounts = {
      activeLanesInSource: activeLaneKeys.size,
      activeTracksSurfaced: activeTracks.length,
      ghostRunningInSource: ghostSourceKeys.size,
      ghostRunningActiveRows: ghostActiveTracks.length,
      completedTracksSurfaced: completedTracks.length,
      tier1Count: inboxItems.filter((i) => i.tier === 1).length,
      tier2Count: inboxItems.filter((i) => i.tier === 2).length,
      tier3Count: inboxItems.filter((i) => i.tier === 3).length,
      deferredMemosInInboxOrArchive: [...inboxItems, ...archiveItems].filter((i) => i.kind === 'deferred' || i.category === 'deferred' || i.deferred).length,
      briefOrPlanRows: [...inboxItems, ...archiveItems].filter((i) => ['brief', 'plan', 'report', 'planQuestion'].includes(i.kind)).length,
      inboxKinds: countBy(inboxItems, (i) => i.kind),
      archiveCategories: countBy(archiveItems, (i) => i.category),
      archiveKinds: countBy(archiveItems, (i) => i.kind),
      coverage: latest.coverage,
    };

    // API JSON leak scan
    const sensitiveInv = extractSensitiveInventory(doriDir);
    const apiLeaks = [];
    for (const [label, pages] of [['latest', [latest]], ['inbox', inboxPages], ['tracks', tracksPages], ['archive', archivePages]]) {
      pages.forEach((p, idx) => {
        const hits = scanTextForLeaks(JSON.stringify(p), sensitiveInv, ctx.ephemeralSecrets);
        if (hits.length) {
          // Identify item-level redacted metadata without exposing any secret value
          const itemMeta = [];
          for (const it of (p.items || [])) {
            const ih = scanTextForLeaks(JSON.stringify(it), sensitiveInv, ctx.ephemeralSecrets);
            if (ih.length) {
              const fields = Object.entries(it)
                .filter(([, v]) => typeof v === 'string' && scanTextForLeaks(v, sensitiveInv, ctx.ephemeralSecrets).length > 0)
                .map(([k]) => k);
              itemMeta.push({ kind: it.kind, tier: it.tier, category: it.category, fields, hits: ih });
            }
          }
          apiLeaks.push({ endpoint: `/direction-hub/${label}.json`, page: idx, hits, itemMeta });
        }
      });
    }

    // Open Tab 1 & Tab 2 (two isolated browser contexts against the SAME temp live server)
    await runAgentBrowser(AB_CMD, ['--session', session1, 'set', 'viewport', '1440', '900']);
    await runAgentBrowser(AB_CMD, ['--session', session1, 'open', `${worker.baseUrl}/`]);
    await abEval(session1, ERROR_PROBE_JS);

    await runAgentBrowser(AB_CMD, ['--session', session2, 'set', 'viewport', '1440', '900']);
    await runAgentBrowser(AB_CMD, ['--session', session2, 'open', `${worker.baseUrl}/`]);
    await abEval(session2, ERROR_PROBE_JS);

    // Navigate both tabs to Inbox & attach SSE spy on Tab 2
    const navInboxJs = `(async () => {
      const wait = async (fn, ms = 12000) => {
        const end = Date.now() + ms;
        while (Date.now() < end) { const v = fn(); if (v) return v; await new Promise(r => setTimeout(r, 50)); }
        return fn();
      };
      await wait(() => document.querySelector('#rail [data-sh="view"][data-key="inbox"]'));
      document.querySelector('#rail [data-sh="view"][data-key="inbox"]').click();
      await wait(() => document.querySelector('#main .dh-inbox .dh-in-item'));
      return {
        items: document.querySelectorAll('#main .dh-inbox .dh-in-item').length,
        rev: window.BriefDirectionData?.getState()?.latest?.ownerRevision ?? null,
      };
    })()`;
    const t1Ready = await abEval(session1, navInboxJs);
    const t2Ready = await abEval(session2, navInboxJs);

    // Attach explicit EventSource observer on Tab 2 to verify 3-field SSE payload & zero secret leak
    await abEval(session2, `(() => {
      window.__dhSseFrames = [];
      const es = new EventSource('/events');
      es.addEventListener('direction_hub_changed', (ev) => {
        window.__dhSseFrames.push({ raw: ev.data, parsed: JSON.parse(ev.data) });
      });
      window.__dhSseEs = es;
      return true;
    })()`);

    // DOM leak scan across inbox, conv, archive on Tab 1 (before mutating)
    const domLeakCheck = {};
    for (const v of ['inbox', 'conv', 'archive']) {
      const domText = await abEval(session1, `(async () => {
        const wait = async (fn, ms = 10000) => {
          const end = Date.now() + ms;
          while (Date.now() < end) { const r = fn(); if (r) return r; await new Promise(r => setTimeout(r, 50)); }
          return fn();
        };
        document.querySelector('#rail [data-sh="view"][data-key="${v}"]')?.click();
        if ('${v}' === 'inbox') await wait(() => document.querySelector('#main .dh-inbox .dh-in-tier'));
        else if ('${v}' === 'conv') await wait(() => document.querySelector('#main .cv-workspace, #main .cv-inventory'));
        else await wait(() => document.querySelector('#main .dh-archive .dh-ar-grid, #main .dh-archive .dh-ar-count'));
        return document.querySelector('#main')?.innerText || '';
      })()`);
      domLeakCheck[v] = scanTextForLeaks(domText, sensitiveInv, ctx.ephemeralSecrets);
    }

    // Return Tab 1 to Inbox and exercise real 1-click ack / defer / bookmark / memo_add
    const memoText = '후속 검증 메모 15a';
    const actionResult = await abEval(session1, `(async () => {
      const wait = async (fn, ms = 10000) => {
        const end = Date.now() + ms;
        while (Date.now() < end) { const r = fn(); if (r) return r; await new Promise(r => setTimeout(r, 60)); }
        return fn();
      };
      const waitRevGt = (prev) => wait(() => {
        const r = window.BriefDirectionData?.getState()?.latest?.ownerRevision;
        return typeof r === 'number' && r > prev ? r : null;
      });
      document.querySelector('#rail [data-sh="view"][data-key="inbox"]').click();
      await wait(() => document.querySelector('#main .dh-inbox .dh-in-item'));

      let rev = window.BriefDirectionData.getState().latest.ownerRevision;
      const steps = {};

      // 1. ack
      const ackBtn = document.querySelector('#main .dh-inbox [data-dh-action="ack"]');
      if (ackBtn) {
        const tid = ackBtn.dataset.dhTarget;
        ackBtn.click();
        const nextRev = await waitRevGt(rev);
        steps.ack = { ok: Boolean(nextRev), targetId: tid, rev: nextRev };
        if (nextRev) rev = nextRev;
      } else steps.ack = { ok: false, reason: 'no ack button' };

      // 2. bookmark
      const bmBtn = document.querySelector('#main .dh-inbox [data-dh-action="bookmark"]');
      if (bmBtn) {
        const tid = bmBtn.dataset.dhTarget;
        bmBtn.click();
        const nextRev = await waitRevGt(rev);
        steps.bookmark = { ok: Boolean(nextRev), targetId: tid, rev: nextRev };
        if (nextRev) rev = nextRev;
      } else steps.bookmark = { ok: false, reason: 'no bookmark button' };

      // 3. defer (on a deferrable item)
      const defBtn = document.querySelector('#main .dh-inbox [data-dh-action="defer"]');
      if (defBtn) {
        const tid = defBtn.dataset.dhTarget;
        defBtn.click();
        const nextRev = await waitRevGt(rev);
        steps.defer = { ok: Boolean(nextRev), targetId: tid, rev: nextRev };
        if (nextRev) rev = nextRev;
      } else steps.defer = { ok: false, reason: 'no defer button' };

      // 4. memo_add (Tier 2 composer)
      const details = document.querySelector('#main .dh-inbox details.dh-in-memo');
      if (details) {
        details.open = true;
        const ta = details.querySelector('textarea[data-dh-draft]');
        ta.value = ${JSON.stringify(memoText)};
        ta.dispatchEvent(new Event('input', { bubbles: true }));
        const addBtn = details.querySelector('[data-dh-action="memo_add"]');
        addBtn.click();
        const nextRev = await waitRevGt(rev);
        const memoVisible = await wait(() => (document.querySelector('#main .dh-inbox')?.innerText || '').includes(${JSON.stringify(memoText)}));
        steps.memo_add = { ok: Boolean(nextRev && memoVisible), rev: nextRev, memoVisible: Boolean(memoVisible) };
        if (nextRev) rev = nextRev;
      } else steps.memo_add = { ok: false, reason: 'no memo composer' };

      return { finalRev: rev, steps, errors: window.__dhQaErrors };
    })()`);

    // Check Tab 2 received live SSE direction_hub_changed & updated DOM without reload!
    const tab2Sse = await abEval(session2, `(async () => {
      const wait = async (fn, ms = 10000) => {
        const end = Date.now() + ms;
        while (Date.now() < end) { const r = fn(); if (r) return r; await new Promise(r => setTimeout(r, 60)); }
        return fn();
      };
      const memoInDom = await wait(() => (document.querySelector('#main .dh-inbox')?.innerText || '').includes(${JSON.stringify(memoText)}));
      const frames = window.__dhSseFrames || [];
      try { window.__dhSseEs?.close(); } catch {}
      const validThreeField = frames.length > 0 && frames.every((f) => {
        const keys = Object.keys(f.parsed || {}).sort();
        return keys.length === 3 && keys[0] === 'revision' && keys[1] === 'schema' && keys[2] === 'snapshotKey'
          && f.parsed.schema === 1 && Number.isInteger(f.parsed.revision) && /^[0-9a-f]{64}$/.test(f.parsed.snapshotKey);
      });
      const sseHasMemoText = frames.some((f) => f.raw.includes(${JSON.stringify(memoText)}));
      return {
        frameCount: frames.length,
        validThreeField,
        sseHasMemoText,
        memoInDom: Boolean(memoInDom),
        tab2Rev: window.BriefDirectionData?.getState()?.latest?.ownerRevision ?? null,
        errors: window.__dhQaErrors,
      };
    })()`);

    const allActionsOk = Object.values(actionResult.steps).every((s) => s.ok);
    const totalDomLeaks = Object.values(domLeakCheck).reduce((n, arr) => n + arr.length, 0);
    const pass = surfaceCounts.activeTracksSurfaced > 0
      && surfaceCounts.ghostRunningActiveRows === 0
      && surfaceCounts.tier1Count > 0
      && surfaceCounts.deferredMemosInInboxOrArchive > 0
      && surfaceCounts.completedTracksSurfaced > 0
      && surfaceCounts.briefOrPlanRows > 0
      && apiLeaks.length === 0
      && totalDomLeaks === 0
      && allActionsOk
      && tab2Sse.frameCount > 0 && tab2Sse.validThreeField && !tab2Sse.sseHasMemoText && tab2Sse.memoInDom
      && (actionResult.errors?.consoleErrors?.length || 0) === 0
      && (actionResult.errors?.pageErrors?.length || 0) === 0
      && (actionResult.errors?.cspErrors?.length || 0) === 0
      && (tab2Sse.errors?.consoleErrors?.length || 0) === 0;

    if (apiLeaks.length > 0) {
      ctx.realDefects.push({
        id: 'DEFECT-15A-SERIAL-LEAK',
        severity: 'high',
        area: 'src/direction-model.mjs + src/direction-sources.mjs',
        summary: 'Real device serial from live work-queue.json leaked into Direction Hub API JSON via briefing session brief.headline/summary (direction-model.mjs calls sanitizeHubText without work-queue denySet).',
        evidence: apiLeaks,
      });
    }

    ctx.log(`15a complete: activeTracks=${surfaceCounts.activeTracksSurfaced} ghostActive=${surfaceCounts.ghostRunningActiveRows} apiLeaks=${apiLeaks.length} domLeaks=${totalDomLeaks} actionsOk=${allActionsOk} sseTab2Ok=${tab2Sse.memoInDom && tab2Sse.validThreeField}`);
    return {
      pass, surfaceCounts, t1Ready, t2Ready,
      apiLeakCount: apiLeaks.length, apiLeaks,
      domLeakCount: totalDomLeaks, domLeakCheck,
      actions: actionResult, tab2Sse,
    };
  } finally {
    await closeBrowserSession(session1, ctx);
    await closeBrowserSession(session2, ctx);
    await worker.stop();
    removeTempDir(tmpDir, ctx);
  }
}

// ---------- Seeded fixture builder for 15b ----------
function buildSeeded15bFixture(rootDir, now) {
  const stateDir = path.join(rootDir, 'state');
  const doriDir = path.join(rootDir, 'dori');
  const profilesHome = path.join(rootDir, 'profiles');
  fs.mkdirSync(path.join(stateDir, 'board-v1'), { recursive: true });
  fs.mkdirSync(path.join(stateDir, 'sessions', 'sess-live-01', 'briefs'), { recursive: true });
  fs.mkdirSync(path.join(stateDir, 'sessions', 'sess-live-01', 'reports'), { recursive: true });
  fs.mkdirSync(path.join(stateDir, 'sessions', 'sess-closed-02', 'briefs'), { recursive: true });
  fs.mkdirSync(path.join(stateDir, 'sessions', 'sess-live-archive-03', 'briefs'), { recursive: true });
  fs.mkdirSync(path.join(stateDir, 'decisions'), { recursive: true });
  fs.mkdirSync(path.join(stateDir, 'answers'), { recursive: true });
  fs.mkdirSync(path.join(doriDir, 'lanes'), { recursive: true });
  fs.mkdirSync(profilesHome, { recursive: true });

  const projId = 'prj_11111111-1111-4111-8111-111111111111';
  const inc1 = '22222222-2222-4222-8222-222222222221';
  const inc2 = '22222222-2222-4222-8222-222222222222';
  const inc3 = '22222222-2222-4222-8222-222222222223';
  const req1 = '33333333-3333-4333-8333-333333333331';
  const demoCwd = 'C:\\Users\\TESTUSER\\projects\\demo-hub';
  fs.writeFileSync(path.join(stateDir, 'board-v1', 'registry.json'), JSON.stringify({
    schema: 'briefing.registry/1', revision: 1, requestIds: [req1],
    projects: [{
      projectId: projId, name: '데모 방향 프로젝트', cwd: demoCwd, deleted: false,
      ownerSessionId: 'sess-live-01', createdAt: now - 5 * DAY_MS, updatedAt: now,
    }],
    bindings: [
      { projectId: projId, stageId: null, assigneeSessionId: 'sess-live-01', incarnationId: inc1 },
      { projectId: projId, stageId: null, assigneeSessionId: 'sess-closed-02', incarnationId: inc2 },
      { projectId: projId, stageId: null, assigneeSessionId: 'sess-live-archive-03', incarnationId: inc3 },
    ],
    triage: [],
  }, null, 2));

  // Live session with directives, changes, done, internal tool-call noise, and report
  fs.writeFileSync(path.join(stateDir, 'sessions', 'sess-live-01', 'meta.json'), JSON.stringify({
    sessionId: 'sess-live-01', projectId: projId, incarnationId: inc1, cwd: demoCwd,
    title: '방향 허브 실시간 대화', status: 'in_progress', hostPid: process.pid, running: true, pid: process.pid,
    tabId: 'tab-live-1', paneId: 'pane-01', tabLabel: '허브 작업창', tabLive: true,
    lastBriefAt: now - 300_000, lastActivityAt: now - 60_000,
    lastOwnerInstruction: { text: '방향 허브 3구역 레이아웃과 메모 기능 점검해줘', at: now - 600_000 },
  }, null, 2));
  fs.writeFileSync(path.join(stateDir, 'sessions', 'sess-live-01', 'briefs', '000001.json'), JSON.stringify({
    seq: 1, at: now - 300_000,
    brief: {
      title: '방향 허브 실시간 대화',
      status: 'in_progress',
      headline: '3구역 대화 화면과 분할 메모 동작 검증 중',
      next: '아카이브 검색 및 페이지네이션 최종 확인',
      changes: [
        { text: '상단 고정 방향 요약 카드 배치 완료', at: now - 400_000, truth: 'evidence' },
        { kind: 'tool_call', text: '{"jsonrpc":"2.0","method":"read","tool_call":"tc_1"}', at: now - 390_000 },
        { type: 'worker_heartbeat', text: 'heartbeat ping ok', at: now - 380_000 },
      ],
      done: [
        { text: '차단 결정 보류 금지 가드 적용', at: now - 350_000, truth: 'evidence' },
      ],
    },
  }, null, 2));
  fs.writeFileSync(path.join(stateDir, 'sessions', 'sess-live-01', 'reports', 'rep-demo-01.json'), JSON.stringify({
    id: 'rep-demo-01', title: '방향 허브 검증 리포트', at: now - 250_000,
    summary: '3구역 및 보고서 블록 앵커 점검 완료', body: '본문 검증 완료',
  }, null, 2));

  // Closed session (must NOT render /focus button)
  fs.writeFileSync(path.join(stateDir, 'sessions', 'sess-closed-02', 'meta.json'), JSON.stringify({
    sessionId: 'sess-closed-02', projectId: projId, incarnationId: inc2, cwd: demoCwd,
    title: '종료된 디자인 시안 대화', status: 'done', alive: false, closed: true,
    tabId: 'tab-closed-2', paneId: 'pane-02', tabLabel: '닫힌 작업창', tabClosed: true,
    lastBriefAt: now - 2 * DAY_MS, lastActivityAt: now - 2 * DAY_MS,
  }, null, 2));
  fs.writeFileSync(path.join(stateDir, 'sessions', 'sess-closed-02', 'briefs', '000001.json'), JSON.stringify({
    seq: 1, at: now - 2 * DAY_MS,
    brief: { title: '종료된 디자인 시안 대화', status: 'done', headline: '디자인 시안 검토 종료' },
  }, null, 2));

  // Live session with a completed brief (appears in Archive AND exposes /focus on HTTP)
  fs.writeFileSync(path.join(stateDir, 'sessions', 'sess-live-archive-03', 'meta.json'), JSON.stringify({
    sessionId: 'sess-live-archive-03', projectId: projId, incarnationId: inc3, cwd: demoCwd,
    title: '아카이브 라이브 포커스 테스트', status: 'done', alive: true, closed: false,
    hostPid: process.pid, running: true, pid: process.pid,
    tabId: 'tab-live-3', paneId: 'pane-03', tabLabel: '아카이브 작업창', tabLive: true,
    lastBriefAt: now - 120_000, lastActivityAt: now - 60_000,
  }, null, 2));
  fs.writeFileSync(path.join(stateDir, 'sessions', 'sess-live-archive-03', 'briefs', '000001.json'), JSON.stringify({
    seq: 1, at: now - 120_000,
    brief: { title: '아카이브 라이브 포커스 테스트', status: 'done', headline: '열린 탭에서 완료된 작업 기록' },
  }, null, 2));

  // Decisions: 1 blocking open decision (blocks: true), 1 answered owner decision (for pinned direction)
  fs.writeFileSync(path.join(stateDir, 'decisions', '000001.json'), JSON.stringify({
    id: 1, sessionId: 'sess-live-01', blocks: true,
    question: '차단 결정: 배포 전 보안 게이트 유지 여부?',
    options: [{ text: '유지' }, { text: '보류' }],
    createdAt: now - 500_000,
  }, null, 2));
  fs.writeFileSync(path.join(stateDir, 'decisions', '000002.json'), JSON.stringify({
    id: 2, sessionId: 'sess-live-01', blocks: false, answered: true,
    question: '허브 기본 색상 테마 방향은?',
    options: [{ text: 'Concept B 페어 토큰 유지' }],
    createdAt: now - 700_000,
  }, null, 2));
  fs.writeFileSync(path.join(stateDir, 'answers', '000002.json'), JSON.stringify({
    id: 2, by: 'owner', option: 0, text: 'Concept B 페어 토큰 유지', at: now - 650_000,
  }, null, 2));

  // Load hostile strings to prove XSS/CSP safety on real Direction Hub render
  const hostile = JSON.parse(fs.readFileSync(path.join(FIXTURES_ROOT, 'hostile-strings.json'), 'utf8'));

  // Build 32 completed lanes covering all 5 categories + 7d / 30d / older + NFKC target
  const completedLanes = [
    { key: 'lane-impl-nfkc', title: '배달 PROJ 구현 완료', summary: 'NFKC 검색 대상 구현', cwd: demoCwd, completedAt: now - 1 * DAY_MS },
    { key: 'lane-plan-01', title: '분기 로드맵 계획 확정', summary: '로드맵 마일스톤 승인', cwd: demoCwd, completedAt: now - 2 * DAY_MS },
    { key: 'lane-research-01', title: 'NotebookLM 리서치 조사 완료', summary: '벤치마크 리서치 결과', cwd: demoCwd, completedAt: now - 3 * DAY_MS },
    { key: 'lane-design-01', title: '허브 디자인 시안 확정', summary: '시안 3안 최종 검토', cwd: demoCwd, completedAt: now - 10 * DAY_MS },
    { key: 'lane-hostile-01', title: hostile[1], summary: hostile[2], cwd: demoCwd, completedAt: now - 1 * DAY_MS },
    { key: 'lane-older-01', title: '오래된 초기 구현 아카이브', summary: '45일 전 기록', cwd: demoCwd, completedAt: now - 45 * DAY_MS },
  ];
  for (let i = 1; i <= 26; i++) {
    completedLanes.push({
      key: `lane-page-item-${String(i).padStart(2, '0')}`,
      title: `페이지네이션 구현 항목 ${i}`,
      summary: `아카이브 페이지 분할 검증용 구현 완료 #${i}`,
      cwd: demoCwd,
      completedAt: now - (i <= 12 ? 2 : i <= 20 ? 15 : 40) * DAY_MS - i * 1000,
    });
  }

  fs.writeFileSync(path.join(doriDir, 'work-queue.json'), JSON.stringify({
    updatedAt: new Date(now).toISOString(),
    activeLanes: [
      { key: 'lane-active-01', pane: 'pane-01', title: '방향 허브 실시간 작업 레인', cwd: demoCwd, startedAt: now - 3600_000 },
    ],
    completedLanes,
    pendingActions: [
      { id: 'act-nonblock-01', title: '일반 확인 요청 항목', summary: '보류 및 확인 테스트 대상', cwd: demoCwd, requestedAt: now - 120_000 },
    ],
    deferredMemos: [
      { key: 'memo-def-01', title: '보류된 성능 최적화 메모', summary: '다음 마일스톤에서 검토', cwd: demoCwd, status: 'deferred', recordedAt: now - 15 * DAY_MS },
    ],
    orderedRoadmap: {
      steps: [{ step: 1, name: '다음 단계 이어받기 트랙', lanes: ['lane-active-01'], cwd: demoCwd }],
    },
  }, null, 2));

  return { stateDir, doriDir, profilesHome, projId };
}

// ---------- 15b: Seeded Workflow + 0-Project + Existing Surfaces + Offline file:// ----------
async function run15bSeededAndOffline(ctx) {
  ctx.log('=== 15b: Seeded workflow + 0-project + zero-regression + offline file:// ===');
  const results = {};

  // ---- 15b-1: Seeded full workflow ----
  const tmpSeed = fs.mkdtempSync(path.join(os.tmpdir(), 'omo-dh-15b-seed-'));
  ctx.tempDirs.add(tmpSeed);
  const now = Date.now();
  const seed = buildSeeded15bFixture(tmpSeed, now);
  const seedToken = randomBytes(24).toString('hex');
  ctx.ephemeralSecrets.push(['15b-seed-token', seedToken]);
  const seedWorker = await spawnServerWorker({
    label: '15b-seed', stateDir: seed.stateDir, doriStateDir: seed.doriDir, profilesHome: seed.profilesHome,
    token: seedToken, fixedT0: now, freezeClock: true,
  }, ctx);
  const sessSeed = `${SESSION_PREFIX}15b-seed-${Date.now().toString(36)}-${randomBytes(2).toString('hex')}`;
  ctx.sessions.add(sessSeed);

  try {
    // Check blocking-decision defer guard at HTTP API level
    const latest = (await httpReq(`${seedWorker.baseUrl}/direction-hub/latest.json`)).json;
    const inbox0 = (await httpReq(`${seedWorker.baseUrl}/direction-hub/inbox.json?key=${latest.key}&tier=1`)).json;
    const blockingRow = (inbox0.items || []).find((r) => r.blocking === true);
    let apiBlockingDefer = { tested: false };
    if (blockingRow) {
      const BOARD_TOKEN_HEADER = ['X', 'Board', 'Token'].join('-');
      const deferRes = await httpReq(`${seedWorker.baseUrl}/direction-hub/action`, {
        method: 'POST',
        headers: {
          'Sec-Fetch-Site': 'same-origin', Origin: seedWorker.baseUrl,
          [BOARD_TOKEN_HEADER]: seedToken, 'Content-Type': 'application/json',
        },
        body: {
          action: 'defer', requestId: randomUUID(), targetId: blockingRow.id,
          expectedVersion: blockingRow.version, expectedRevision: latest.ownerRevision,
        },
      });
      apiBlockingDefer = {
        tested: true, status: deferRes.status, code: deferRes.json?.code,
        rejected: deferRes.status === 409 && deferRes.json?.code === 'BLOCKING_DECISION',
      };
    }

    await runAgentBrowser(AB_CMD, ['--session', sessSeed, 'set', 'viewport', '1440', '900']);
    await runAgentBrowser(AB_CMD, ['--session', sessSeed, 'open', `${seedWorker.baseUrl}/`]);
    await abEval(sessSeed, ERROR_PROBE_JS);

    const wfHelpers = `
      const wait = async (fn, ms = 10000) => {
        const end = Date.now() + ms;
        while (Date.now() < end) { const r = fn(); if (r) return r; await new Promise(r => setTimeout(r, 50)); }
        return fn();
      };
      const waitRevGt = (prev) => wait(() => {
        const r = window.BriefDirectionData?.getState()?.latest?.ownerRevision;
        return typeof r === 'number' && r > prev ? r : null;
      });
      const clickRail = (k) => document.querySelector('#rail [data-sh="view"][data-key="' + k + '"]')?.click();
    `;

    // 1. INBOX: 3 tiers + blocking defer guard + filters
    const inboxWf = await abEval(sessSeed, `(async () => {
      ${wfHelpers}
      clickRail('inbox');
      await wait(() => document.querySelector('#main .dh-inbox [data-dh-tier="3"] .dh-in-item'));
      const tierCounts = [1, 2, 3].map((n) => document.querySelectorAll('#main .dh-inbox [data-dh-tier="' + n + '"] .dh-in-item').length);
      const stopNote = Boolean(document.querySelector('#main .dh-inbox .dh-in-stop'));
      const blockingItem = document.querySelector('#main .dh-inbox .dh-in-stop')?.closest('.dh-in-item');
      const blockingHasDeferBtn = Boolean(blockingItem?.querySelector('[data-dh-action="defer"]'));
      const filterChips = [...document.querySelectorAll('#main .dh-inbox [data-dh-filter]')].map((b) => b.dataset.dhFilter);
      return { tierCounts, stopNote, blockingHasDeferBtn, filterChips };
    })()`);

    // 2. CONVERSATIONS: 3 zones + search filter + pinned direction + noise toggle + split-memo + data-block + /focus
    const convWf = await abEval(sessSeed, `(async () => {
      ${wfHelpers}
      clickRail('conv');
      await wait(() => document.querySelector('#main .cv-entry button[data-sh="open"]'));
      const liveBtn = [...document.querySelectorAll('#main .cv-entry button[data-sh="open"]')].find((b) => b.dataset.sid === 'sess-live-01');
      liveBtn?.click();
      await wait(() => document.querySelector('#main .cv-workspace .cv-page[data-sid="sess-live-01"]'));
      const zones = ['projects', 'conversation', 'detail'].map((z) => Boolean(document.querySelector('#main [data-cv-zone="' + z + '"]')));
      const cvSearch = document.querySelector('#cv-search');
      let searchFiltered = false;
      if (cvSearch) {
        cvSearch.value = '실시간';
        cvSearch.dispatchEvent(new Event('input', { bubbles: true }));
        await new Promise((r) => setTimeout(r, 150));
        searchFiltered = document.querySelectorAll('#main .cv-projects .cv-entry').length >= 1;
        cvSearch.value = '';
        cvSearch.dispatchEvent(new Event('input', { bubbles: true }));
        await new Promise((r) => setTimeout(r, 150));
      }
      const pinnedDir = document.querySelector('#main .cv-direction[data-block="now"]')?.innerText || '';
      const noiseEl = document.querySelector('#main details.cv-internal');
      const noiseClosedByDefault = Boolean(noiseEl && !noiseEl.open);
      if (noiseEl) noiseEl.querySelector('summary')?.click();
      await new Promise((r) => setTimeout(r, 100));
      const noiseOpenedAfterClick = Boolean(document.querySelector('#main details.cv-internal')?.open);
      const dataBlocks = [...document.querySelectorAll('#main [data-block]')].map((el) => el.getAttribute('data-block'));
      const liveFocusBtn = document.querySelector('#main .cv-detail [data-act="focus"][data-session="sess-live-01"]');
      const closedFocusBtn = document.querySelector('#main .cv-detail [data-act="focus"][data-session="sess-closed-02"]');
      let convoFocusClicked = false;
      if (liveFocusBtn) {
        liveFocusBtn.click();
        convoFocusClicked = Boolean(await wait(() => (document.querySelector('#main .cv-detail')?.innerText || '').includes('이동'), 2500));
      }
      let splitMemo = { ok: false };
      const cvMemoBox = document.querySelector('#main [data-cv-memo]');
      if (cvMemoBox) {
        const rev0 = window.BriefDirectionData.getState().latest.ownerRevision;
        const ta = cvMemoBox.querySelector('textarea');
        ta.value = '분할 메모 테스트 15b';
        ta.dispatchEvent(new Event('input', { bubbles: true }));
        cvMemoBox.querySelector('[data-dh-action="memo_add"]').click();
        const rev1 = await waitRevGt(rev0);
        const statusTxt = cvMemoBox.querySelector('[role="status"]')?.textContent || '';
        splitMemo = { ok: Boolean(rev1), rev: rev1, statusTxt };
      }
      return {
        zones, searchFiltered, pinnedDirHasConfirmed: pinnedDir.includes('Concept B'),
        noiseClosedByDefault, noiseOpenedAfterClick,
        dataBlocksCount: dataBlocks.length, hasHeadBlock: dataBlocks.includes('head'), hasNowBlock: dataBlocks.includes('now'),
        liveFocusPresent: Boolean(liveFocusBtn), closedFocusAbsent: !closedFocusBtn, convoFocusClicked, splitMemo,
      };
    })()`);

    // 3. ARCHIVE: 5 categories + dateRange + bookmark + NFKC search + pagination + resume-memo + live-vs-closed /focus
    const archiveWf = await abEval(sessSeed, `(async () => {
      ${wfHelpers}
      clickRail('archive');
      await wait(() => document.querySelector('#main .dh-archive .dh-ar-grid .dh-panel'));
      const catCounts = {};
      for (const cat of ['implementation', 'plan', 'research', 'design', 'deferred', 'all']) {
        document.querySelector('#main .dh-archive [data-dh-filter="' + cat + '"]')?.click();
        await wait(() => !document.querySelector('#main .dh-archive .dh-banner[role="status"]')?.textContent?.includes('불러오는 중'));
        await new Promise((r) => setTimeout(r, 120));
        catCounts[cat] = document.querySelectorAll('#main .dh-archive .dh-ar-grid .dh-panel').length;
      }
      const dateCounts = {};
      for (const dr of ['7d', '30d', 'older', 'all']) {
        const sel = document.querySelector('#main .dh-archive select[data-dh-date-range]');
        sel.value = dr;
        sel.dispatchEvent(new Event('change', { bubbles: true }));
        await wait(() => !document.querySelector('#main .dh-archive .dh-banner[role="status"]')?.textContent?.includes('불러오는 중'));
        await new Promise((r) => setTimeout(r, 120));
        dateCounts[dr] = document.querySelectorAll('#main .dh-archive .dh-ar-grid .dh-panel').length;
      }
      const nextBtn = document.querySelector('#main .dh-archive [data-dh-page="1"][data-dh-kind="archive"]');
      let paginationOk = false;
      if (nextBtn && !nextBtn.disabled) {
        nextBtn.click();
        const page2Shown = await wait(() => (document.querySelector('#main .dh-archive .dh-pages')?.innerText || '').includes('2 /'));
        const prevBtn = document.querySelector('#main .dh-archive [data-dh-page="0"][data-dh-kind="archive"]');
        prevBtn?.click();
        const page1Shown = await wait(() => (document.querySelector('#main .dh-archive .dh-pages')?.innerText || '').includes('1 /'));
        paginationOk = Boolean(page2Shown && page1Shown);
      }
      const firstResume = document.querySelector('#main .dh-archive details.dh-ar-resume');
      let archiveBookmarkOk = false, archiveResumeMemoOk = false;
      if (firstResume) {
        firstResume.open = true;
        const bm = firstResume.querySelector('[data-dh-action="bookmark"]');
        if (bm) {
          const r0 = window.BriefDirectionData.getState().latest.ownerRevision;
          bm.click();
          const r1 = await waitRevGt(r0);
          document.querySelector('#main .dh-archive [data-dh-bookmarked]')?.click();
          await new Promise((r) => setTimeout(r, 200));
          const bmCount = document.querySelectorAll('#main .dh-archive .dh-ar-grid .dh-panel').length;
          archiveBookmarkOk = Boolean(r1 && bmCount >= 1);
          document.querySelector('#main .dh-archive [data-dh-bookmarked]')?.click();
          await new Promise((r) => setTimeout(r, 200));
        }
        const res2 = document.querySelector('#main .dh-archive details.dh-ar-resume');
        if (res2) {
          res2.open = true;
          const ta = res2.querySelector('textarea[data-dh-draft]');
          const r0 = window.BriefDirectionData.getState().latest.ownerRevision;
          ta.value = '보관함 재개 메모 15b';
          ta.dispatchEvent(new Event('input', { bubbles: true }));
          res2.querySelector('[data-dh-action="memo_add"]')?.click();
          const r1 = await waitRevGt(r0);
          archiveResumeMemoOk = Boolean(r1);
        }
      }
      const searchInput = document.querySelector('#main .dh-archive input[data-dh-search]');
      searchInput.value = '\uFF30\uFF32\uFF2F\uFF2A';
      searchInput.dispatchEvent(new Event('input', { bubbles: true }));
      const nfkcMatched = await wait(() => {
        const cards = [...document.querySelectorAll('#main .dh-archive .dh-ar-grid .dh-panel')];
        return cards.length === 1 && cards[0].innerText.includes('PROJ');
      }, 4000);
      document.querySelector('#main .dh-archive [data-dh-reset]')?.click();
      await new Promise((r) => setTimeout(r, 200));

      const projSelect = document.querySelector('#main .dh-archive select[data-dh-project]');
      let projectFilterOk = false;
      if (projSelect && projSelect.options.length > 1) {
        const optVal = [...projSelect.options].find((o) => o.value)?.value || '';
        projSelect.value = optVal;
        projSelect.dispatchEvent(new Event('change', { bubbles: true }));
        const filtered = await wait(() => document.querySelectorAll('#main .dh-archive .dh-ar-grid .dh-panel').length >= 1, 3000);
        projSelect.value = '';
        projSelect.dispatchEvent(new Event('change', { bubbles: true }));
        await new Promise((r) => setTimeout(r, 200));
        projectFilterOk = Boolean(optVal && filtered);
      }

      // Verify live-tab /focus and closed suppression on REAL assembled Archive rows (zero mock render)
      searchInput.value = '아카이브 라이브 포커스 테스트';
      searchInput.dispatchEvent(new Event('input', { bubbles: true }));
      const archiveLiveCard = await wait(() => {
        const cards = [...document.querySelectorAll('#main .dh-archive .dh-ar-grid .dh-panel')];
        return cards.find((c) => c.innerText.includes('아카이브 라이브 포커스 테스트')) || null;
      }, 4000);
      let archiveLiveHasFocus = false, archiveLiveFocusClicked = false;
      if (archiveLiveCard) {
        const det = archiveLiveCard.querySelector('details.dh-ar-resume');
        if (det) det.open = true;
        const focusBtn = archiveLiveCard.querySelector('button[data-act="focus"][data-session="sess-live-archive-03"]');
        archiveLiveHasFocus = Boolean(focusBtn);
        if (focusBtn) {
          focusBtn.click();
          await new Promise((r) => setTimeout(r, 300));
          archiveLiveFocusClicked = true;
        }
      }
      searchInput.value = '종료된 디자인 시안 대화';
      searchInput.dispatchEvent(new Event('input', { bubbles: true }));
      const archiveClosedCard = await wait(() => {
        const cards = [...document.querySelectorAll('#main .dh-archive .dh-ar-grid .dh-panel')];
        return cards.find((c) => c.innerText.includes('종료된 디자인 시안 대화')) || null;
      }, 4000);
      let archiveClosedHidesFocus = false;
      if (archiveClosedCard) {
        const det = archiveClosedCard.querySelector('details.dh-ar-resume');
        if (det) det.open = true;
        archiveClosedHidesFocus = !archiveClosedCard.querySelector('button[data-act="focus"]');
      }
      document.querySelector('#main .dh-archive [data-dh-reset]')?.click();
      await new Promise((r) => setTimeout(r, 200));

      clickRail('inbox');
      const memosInInbox = await wait(() => {
        const t = document.querySelector('#main .dh-inbox [data-dh-tier="2"]')?.innerText || '';
        return t.includes('분할 메모 테스트 15b') && t.includes('보관함 재개 메모 15b');
      });
      return {
        archive: { catCounts, dateCounts, paginationOk, archiveBookmarkOk, archiveResumeMemoOk, nfkcMatched: Boolean(nfkcMatched), projectFilterOk, archiveLiveHasFocus, archiveLiveFocusClicked, archiveClosedHidesFocus },
        memosInInbox: Boolean(memosInInbox),
        pwned: globalThis.pwned ?? null,
        errors: window.__dhQaErrors,
      };
    })()`);

    const workflow = {
      inbox: inboxWf,
      conv: convWf,
      archive: archiveWf.archive,
      memosInInbox: archiveWf.memosInInbox,
      pwned: archiveWf.pwned,
      errors: archiveWf.errors,
    };

    const workerStats = await seedWorker.stats();
    const seedChecks = {
      inboxTiers: workflow.inbox.tierCounts.every((c) => c > 0),
      blockingGuard: workflow.inbox.stopNote && !workflow.inbox.blockingHasDeferBtn && apiBlockingDefer.rejected,
      convZones: workflow.conv.zones.every(Boolean),
      pinnedDir: workflow.conv.pinnedDirHasConfirmed,
      noiseToggle: workflow.conv.noiseClosedByDefault && workflow.conv.noiseOpenedAfterClick,
      dataBlocks: workflow.conv.hasHeadBlock && workflow.conv.hasNowBlock,
      focusLiveClosed: workflow.conv.liveFocusPresent && workflow.conv.closedFocusAbsent && workerStats.focusCalls.includes('sess-live-01'),
      splitMemo: workflow.conv.splitMemo.ok,
      archiveCats: ['implementation', 'plan', 'research', 'design', 'deferred'].every((k) => workflow.archive.catCounts[k] >= 1),
      archiveDates: workflow.archive.dateCounts['7d'] >= 1 && workflow.archive.dateCounts['older'] >= 1,
      archivePagination: workflow.archive.paginationOk,
      archiveBookmark: workflow.archive.archiveBookmarkOk,
      archiveResumeMemo: workflow.archive.archiveResumeMemoOk,
      archiveNfkc: workflow.archive.nfkcMatched,
      archiveFocusContract: workflow.archive.projectFilterOk
        && workflow.archive.archiveLiveHasFocus
        && workflow.archive.archiveLiveFocusClicked
        && workflow.archive.archiveClosedHidesFocus
        && workerStats.focusCalls.includes('sess-live-archive-03'),
      memosInInbox: workflow.memosInInbox,
      xssClean: workflow.pwned === null,
      noErrors: (workflow.errors?.consoleErrors?.length || 0) === 0
        && (workflow.errors?.pageErrors?.length || 0) === 0
        && (workflow.errors?.cspErrors?.length || 0) === 0,
    };
    const failedChecks = Object.entries(seedChecks).filter(([, ok]) => !ok).map(([k]) => k);
    results.seededWorkflow = {
      pass: failedChecks.length === 0,
      checks: seedChecks,
      failedChecks,
      apiBlockingDefer,
      focusCallsReceived: workerStats.focusCalls,
      workflow,
    };
    ctx.log(`15b-1 seededWorkflow: pass=${results.seededWorkflow.pass} focusCalls=${workerStats.focusCalls.length}${failedChecks.length ? ` failed=[${failedChecks.join(',')}]` : ''}`);
  } finally {
    await closeBrowserSession(sessSeed, ctx);
    await seedWorker.stop();
    removeTempDir(tmpSeed, ctx);
  }

  // ---- 15b-2: 0-project + absent vm.directionCatalogue + empty-to-first-item SSE arrival ----
  const tmpZero = fs.mkdtempSync(path.join(os.tmpdir(), 'omo-dh-15b-zero-'));
  ctx.tempDirs.add(tmpZero);
  const zState = path.join(tmpZero, 'state');
  const zDori = path.join(tmpZero, 'dori');
  const zProf = path.join(tmpZero, 'profiles');
  fs.mkdirSync(zState, { recursive: true });
  fs.mkdirSync(zDori, { recursive: true });
  fs.mkdirSync(zProf, { recursive: true });
  fs.writeFileSync(path.join(zDori, 'work-queue.json'), JSON.stringify({
    updatedAt: new Date().toISOString(), activeLanes: [], completedLanes: [], pendingActions: [],
  }));
  const zToken = randomBytes(24).toString('hex');
  ctx.ephemeralSecrets.push(['15b-zero-token', zToken]);
  const zWorker = await spawnServerWorker({
    label: '15b-zero', stateDir: zState, doriStateDir: zDori, profilesHome: zProf,
    token: zToken, zeroProject: true,
  }, ctx);
  const sessZero = `${SESSION_PREFIX}15b-zero-${Date.now().toString(36)}-${randomBytes(2).toString('hex')}`;
  ctx.sessions.add(sessZero);

  try {
    const vmRes = await httpReq(`${zWorker.baseUrl}/data.js`);
    const hasDirCatalogueInVm = vmRes.text.includes('"directionCatalogue"');
    await runAgentBrowser(AB_CMD, ['--session', sessZero, 'set', 'viewport', '1440', '900']);
    await runAgentBrowser(AB_CMD, ['--session', sessZero, 'open', `${zWorker.baseUrl}/`]);
    await abEval(sessZero, ERROR_PROBE_JS);

    const emptyBefore = await abEval(sessZero, `(async () => {
      const wait = async (fn, ms = 10000) => {
        const end = Date.now() + ms;
        while (Date.now() < end) { const r = fn(); if (r) return r; await new Promise(r => setTimeout(r, 50)); }
        return fn();
      };
      await wait(() => window.BriefDirectionData?.isReady());
      const hybridShell = document.querySelector('[data-shell]')?.classList.contains('sh-projects');
      document.querySelector('#rail [data-sh="view"][data-key="inbox"]')?.click();
      await wait(() => document.querySelector('#main .dh-inbox'));
      window.__zeroSseCount = 0;
      const es = new EventSource('/events');
      es.addEventListener('direction_hub_changed', () => { window.__zeroSseCount++; });
      window.__zeroEs = es;
      return {
        hybridShell: Boolean(hybridShell),
        hasItems: window.BriefDirectionData.getState().latest?.hasItems,
        itemCount: document.querySelectorAll('#main .dh-inbox .dh-in-item').length,
      };
    })()`);

    // Write first item to temp dori work-queue.json and trigger refreshNow -> SSE direction_hub_changed
    fs.writeFileSync(path.join(zDori, 'work-queue.json'), JSON.stringify({
      updatedAt: new Date().toISOString(),
      activeLanes: [], completedLanes: [],
      pendingActions: [{ id: 'first-sse-item', title: '최초 도착 SSE 작업', requestedAt: Date.now() }],
    }));
    await zWorker.refreshNow();

    const afterArrival = await abEval(sessZero, `(async () => {
      const wait = async (fn, ms = 10000) => {
        const end = Date.now() + ms;
        while (Date.now() < end) { const r = fn(); if (r) return r; await new Promise(r => setTimeout(r, 60)); }
        return fn();
      };
      const arrived = await wait(() => (document.querySelector('#main .dh-inbox')?.innerText || '').includes('최초 도착 SSE 작업'));
      try { window.__zeroEs?.close(); } catch {}
      return {
        arrived: Boolean(arrived),
        sseCount: window.__zeroSseCount,
        hasItems: window.BriefDirectionData.getState().latest?.hasItems,
        itemCount: document.querySelectorAll('#main .dh-inbox .dh-in-item').length,
        errors: window.__dhQaErrors,
      };
    })()`);

    results.zeroProjectBootstrap = {
      pass: !hasDirCatalogueInVm && emptyBefore.hybridShell && emptyBefore.hasItems === false
        && emptyBefore.itemCount === 0 && afterArrival.arrived && afterArrival.sseCount >= 1
        && afterArrival.hasItems === true && afterArrival.itemCount >= 1
        && (afterArrival.errors?.consoleErrors?.length || 0) === 0
        && (afterArrival.errors?.pageErrors?.length || 0) === 0,
      hasDirCatalogueInVm, emptyBefore, afterArrival,
    };
    ctx.log(`15b-2 zeroProjectBootstrap: pass=${results.zeroProjectBootstrap.pass}`);
  } finally {
    await closeBrowserSession(sessZero, ctx);
    await zWorker.stop();
    removeTempDir(tmpZero, ctx);
  }

  // ---- 15b-3: Existing-surface zero-regression sanity (Home, Project Hub 5 tabs, Pin Feedback, Lesson Inbox, Profiles, Roadmap) ----
  const tmpReg = fs.mkdtempSync(path.join(os.tmpdir(), 'omo-dh-15b-reg-'));
  ctx.tempDirs.add(tmpReg);
  const regState = path.join(tmpReg, 'state');
  const regDori = path.join(tmpReg, 'dori');
  const regProf = path.join(tmpReg, 'profiles');
  fs.mkdirSync(regProf, { recursive: true });
  copyStateSafe(LIVE_STATE_DIR, regState, true);
  copyDoriStateSafe(FIXTURES_ROOT, regDori);
  const regToken = randomBytes(24).toString('hex');
  ctx.ephemeralSecrets.push(['15b-reg-token', regToken]);
  const regWorker = await spawnServerWorker({
    label: '15b-reg', stateDir: regState, doriStateDir: regDori, profilesHome: regProf, token: regToken,
  }, ctx);
  const sessReg = `${SESSION_PREFIX}15b-reg-${Date.now().toString(36)}-${randomBytes(2).toString('hex')}`;
  ctx.sessions.add(sessReg);

  try {
    await runAgentBrowser(AB_CMD, ['--session', sessReg, 'set', 'viewport', '1440', '900']);
    await runAgentBrowser(AB_CMD, ['--session', sessReg, 'open', `${regWorker.baseUrl}/`]);
    await abEval(sessReg, ERROR_PROBE_JS);

    const regCheck = await abEval(sessReg, `(async () => {
      const wait = async (fn, ms = 10000) => {
        const end = Date.now() + ms;
        while (Date.now() < end) { const r = fn(); if (r) return r; await new Promise(r => setTimeout(r, 50)); }
        return fn();
      };
      // 1. Home
      document.querySelector('#rail [data-sh="view"][data-key="home"]')?.click();
      await wait(() => document.querySelector('.project-home [data-project-row]'));
      const homeProjects = document.querySelectorAll('[data-project-row]').length;

      // 2. Project Hub + all 5 tabs (roadmap, decisions, compare, feedback [Pin Feedback], memento [Lesson Inbox])
      const projBtn = document.querySelector('[data-project-row][data-board-path], [data-project-row] [data-board-path], .sh-proj-link[data-board-path]');
      projBtn?.click();
      await wait(() => document.querySelector('[data-hub]'));
      const tabKeys = [...document.querySelectorAll('[data-hub-tab]')].map((b) => b.dataset.hubTab);
      const tabResults = {};
      for (const k of tabKeys) {
        const b = document.querySelector('[data-hub-tab="' + k + '"]');
        b?.click();
        await new Promise((r) => setTimeout(r, 120));
        const panel = document.querySelector('#ph-' + k);
        tabResults[k] = {
          selected: b?.getAttribute('aria-selected') === 'true',
          visible: Boolean(panel && !panel.hidden),
          hasFeedbackAnchor: k === 'feedback' ? Boolean(document.querySelector('[data-hub-feedback], [data-feedback-compose]')) : null,
          hasLessonAnchor: k === 'memento' ? Boolean(document.querySelector('[data-lesson-inbox]')) : null,
        };
      }

      // 3. Profiles Switcher
      document.querySelector('#rail [data-sh="view"][data-key="profiles"]')?.click();
      await wait(() => document.querySelector('#main .pf, #main [data-pf], #main h1'));
      const profilesOk = Boolean(document.querySelector('#main .pf, #main [data-pf]'));

      // 4. Roadmap (plans)
      document.querySelector('#rail [data-sh="view"][data-key="plans"]')?.click();
      await wait(() => document.querySelector('#main .rm-board, #main .rmi, #main [data-rm], #main h1'));
      const roadmapOk = Boolean((document.querySelector('#main')?.innerText || '').trim().length > 0);

      return { homeProjects, tabKeys, tabResults, profilesOk, roadmapOk, errors: window.__dhQaErrors };
    })()`);

    const all5TabsOk = regCheck.tabKeys.length === 5
      && regCheck.tabKeys.every((k) => regCheck.tabResults[k]?.selected && regCheck.tabResults[k]?.visible)
      && regCheck.tabResults.feedback?.hasFeedbackAnchor === true
      && regCheck.tabResults.memento?.hasLessonAnchor === true;

    results.existingSurfaces = {
      pass: regCheck.homeProjects > 0 && all5TabsOk && regCheck.profilesOk && regCheck.roadmapOk
        && (regCheck.errors?.consoleErrors?.length || 0) === 0
        && (regCheck.errors?.pageErrors?.length || 0) === 0
        && (regCheck.errors?.cspErrors?.length || 0) === 0,
      ...regCheck,
    };
    ctx.log(`15b-3 existingSurfaces: pass=${results.existingSurfaces.pass} tabs=${regCheck.tabKeys.length}`);
  } finally {
    await closeBrowserSession(sessReg, ctx);
    await regWorker.stop();
    removeTempDir(tmpReg, ctx);
  }

  // ---- 15b-4: Offline file:// mirror (0-project + absent vm.directionCatalogue + progressive latest.js -> inbox-0.js + 0 POST/localhost + negative POST probe) ----
  const tmpOff = fs.mkdtempSync(path.join(os.tmpdir(), 'omo-dh-15b-offline-'));
  ctx.tempDirs.add(tmpOff);
  const offState = path.join(tmpOff, 'state');
  const offDori = path.join(tmpOff, 'dori');
  fs.mkdirSync(offState, { recursive: true });
  copyDoriStateSafe(FIXTURES_ROOT, offDori, { excludeMalformedFixture: true });
  const sessOff = `${SESSION_PREFIX}15b-file-${Date.now().toString(36)}-${randomBytes(2).toString('hex')}`;
  ctx.sessions.add(sessOff);

  try {
    const loadDist = (rel) => import(pathToFileURL(path.join(REPO_ROOT, 'dist', 'src', rel)).href);
    const [{ openStore }, { buildViewModel, projectBoardModel, dataJsText, pageHtml, OWN_GENERATION }, { publishDirectionSnapshotSync }] = await Promise.all([
      loadDist('store.mjs'), loadDist('render.mjs'), loadDist('direction-refresh.mjs'),
    ]);
    const GEN = Number.isSafeInteger(OWN_GENERATION) ? OWN_GENERATION : 71;
    const store = openStore(offState);
    const t0 = Date.now();
    const descriptor = publishDirectionSnapshotSync(store, {
      snapshot: store.readSnapshot(t0), now: t0, generation: GEN,
      installedGen: GEN, doriStateDir: offDori, canReadProject: () => true,
    });
    // Build 0-project VM with ABSENT vm.directionCatalogue to prove pure offline latest.js bootstrap!
    const full = buildViewModel(store.readSnapshot(t0), t0, {
      generation: GEN, stateDir: offState, full: true, mode: 'file', doriStateDir: offDori,
    });
    const vm = projectBoardModel(full, t0);
    vm.seq = 1;
    vm.projects = [];
    delete vm.projectCatalogue;
    delete vm.directionCatalogue;
    vm.flags = { ...(vm.flags || {}), directionHub: true };
    store.replace('data.js', dataJsText(vm));
    store.replace('index.html', pageHtml(vm, GEN, { mode: 'file' }));

    const fileUrl = pathToFileURL(path.join(offState, 'index.html')).href;
    await runAgentBrowser(AB_CMD, ['--session', sessOff, 'set', 'viewport', '1440', '900']);
    await runAgentBrowser(AB_CMD, ['--session', sessOff, 'open', fileUrl]);
    await abEval(sessOff, ERROR_PROBE_JS);

    const offlineCheck = await abEval(sessOff, `(async () => {
      const wait = async (fn, ms = 10000) => {
        const end = Date.now() + ms;
        while (Date.now() < end) { const r = fn(); if (r) return r; await new Promise(r => setTimeout(r, 50)); }
        return fn();
      };
      const fetchCalls = [];
      const origFetch = window.fetch;
      window.fetch = (...args) => { fetchCalls.push(String(args[0])); return origFetch(...args); };
      const appendedScripts = [];
      const origAppend = document.head.appendChild.bind(document.head);
      document.head.appendChild = (node) => {
        if (node && node.tagName === 'SCRIPT' && node.getAttribute('src')) appendedScripts.push(node.getAttribute('src'));
        return origAppend(node);
      };

      await wait(() => window.BriefDirectionData?.isReady());
      // Trigger a fresh progressive bootstrap under spy to observe exact latest.js -> inbox-0.js order
      await window.BriefDirectionData.refresh();
      const st0 = window.BriefDirectionData.getState();
      const redactionStats = (sel) => {
        const list = [...document.querySelectorAll(sel)].map((el) => (el.textContent || '').trim()).filter(Boolean);
        const redacted = list.filter((t) => t === '[REDACTED]').length;
        return { count: list.length, redacted, allRedacted: list.length > 0 && redacted === list.length };
      };
      document.querySelector('#rail [data-sh="view"][data-key="inbox"]')?.click();
      await wait(() => document.querySelector('#main .dh-inbox .dh-in-item'));
      const inboxText = document.querySelector('#main .dh-inbox')?.innerText || '';
      const inboxWriteBtns = document.querySelectorAll('#main .dh-inbox [data-dh-action]').length;
      const readOnlyBadgeVisible = inboxText.includes('오프라인 · 읽기 전용');
      const inboxRedaction = redactionStats('#main .dh-inbox .dh-in-item h3');

      // Progressive loading of archive-0.js and tracks-0.js
      document.querySelector('#rail [data-sh="view"][data-key="archive"]')?.click();
      await wait(() => document.querySelector('#main .dh-archive .dh-ar-grid .dh-panel'));
      const archiveCards = document.querySelectorAll('#main .dh-archive .dh-ar-grid .dh-panel').length;
      const archiveFocusBtns = document.querySelectorAll('#main .dh-archive button[data-act="focus"]').length;
      const archiveRedaction = redactionStats('#main .dh-archive .dh-ar-grid .dh-panel h2');

      document.querySelector('#rail [data-sh="view"][data-key="conv"]')?.click();
      await wait(() => document.querySelector('#main .cv-inventory, #main .cv-workspace'));
      const convEntries = document.querySelectorAll('#main .cv-entry').length;

      // Negative probe: file:// POST refusal
      let postRefusedCode = null;
      try {
        await window.BriefDirectionData.postAction({
          action: 'bookmark',
          targetId: st0.inbox?.items?.[0]?.id || ('dh_' + 'a'.repeat(32)),
          expectedVersion: st0.inbox?.items?.[0]?.version || 'b'.repeat(64),
        });
      } catch (err) {
        postRefusedCode = err?.code || String(err);
      }

      const resources = performance.getEntriesByType('resource').map((r) => r.name);
      const httpOrLocalhostReqs = resources.filter((n) => /^https?:|127\\.0\\.0\\.1|localhost/i.test(n));
      const loadedLatestJs = appendedScripts.some((n) => n === 'direction-hub/data/latest.js');
      const loadedInboxJs = appendedScripts.some((n) => /^direction-hub\\/data\\/[0-9a-f]{64}\\/inbox-0\\.js$/.test(n));
      const loadedArchiveJs = appendedScripts.some((n) => /^direction-hub\\/data\\/[0-9a-f]{64}\\/archive-0\\.js$/.test(n));
      const loadedTracksJs = appendedScripts.some((n) => /^direction-hub\\/data\\/[0-9a-f]{64}\\/tracks-0\\.js$/.test(n));
      const latestBeforeInbox = appendedScripts.findIndex((n) => n === 'direction-hub/data/latest.js')
        < appendedScripts.findIndex((n) => /^direction-hub\\/data\\/[0-9a-f]{64}\\/inbox-0\\.js$/.test(n));

      return {
        protocol: location.protocol,
        offlineFlag: st0.offline,
        readOnlyFlag: st0.readOnly,
        readOnlyBadgeVisible,
        inboxWriteBtns,
        inboxItemsCount: st0.inbox?.items?.length || 0,
        inboxRedaction,
        archiveCards,
        archiveFocusBtns,
        archiveRedaction,
        coverage: st0.latest?.coverage ?? null,
        latestReadOnly: st0.latest?.readOnly ?? null,
        convEntries,
        postRefusedCode,
        fetchCallsCount: fetchCalls.length,
        httpOrLocalhostReqsCount: httpOrLocalhostReqs.length,
        loadedLatestJs, loadedInboxJs, loadedArchiveJs, loadedTracksJs, latestBeforeInbox,
        appendedScripts,
        errors: window.__dhQaErrors,
      };
    })()`);

    const offlineRedaction = {
      inbox: assertNotMassRedacted('15B4_INBOX', offlineCheck.inboxRedaction, offlineCheck.coverage, offlineCheck.latestReadOnly),
      archive: assertNotMassRedacted('15B4_ARCHIVE', offlineCheck.archiveRedaction, offlineCheck.coverage, offlineCheck.latestReadOnly),
    };
    results.offlineFileMirror = {
      pass: offlineCheck.protocol === 'file:'
        && offlineCheck.offlineFlag === true && offlineCheck.readOnlyFlag === true
        && offlineCheck.readOnlyBadgeVisible && offlineCheck.inboxWriteBtns === 0 && offlineCheck.archiveFocusBtns === 0
        && offlineCheck.inboxItemsCount > 0 && offlineCheck.archiveCards > 0 && offlineCheck.convEntries > 0
        && offlineCheck.postRefusedCode === 'READ_ONLY'
        && offlineCheck.fetchCallsCount === 0 && offlineCheck.httpOrLocalhostReqsCount === 0
        && offlineCheck.loadedLatestJs && offlineCheck.loadedInboxJs
        && offlineCheck.loadedArchiveJs && offlineCheck.loadedTracksJs
        && (offlineCheck.errors?.consoleErrors?.length || 0) === 0
        && (offlineCheck.errors?.pageErrors?.length || 0) === 0,
      descriptorKey: descriptor.key,
      redaction: offlineRedaction,
      ...offlineCheck,
    };
  } finally {
    await closeBrowserSession(sessOff, ctx);
    removeTempDir(tmpOff, ctx);
  }

  const pass = results.seededWorkflow.pass && results.zeroProjectBootstrap.pass
    && results.existingSurfaces.pass && results.offlineFileMirror.pass;
  ctx.log(`15b complete: seeded=${results.seededWorkflow.pass} zeroProject=${results.zeroProjectBootstrap.pass} existing=${results.existingSurfaces.pass} offline=${results.offlineFileMirror.pass}`);
  return { pass, ...results };
}

// ---------- 15c: Full 66-PNG AFTER Matrix (1:1 vs Todo 1 Baseline) ----------
function buildAfterNavScript(view, opts) {
  return `(async () => {
    if (!window.__dhQaErrors) {
      const st = { consoleErrors: [], pageErrors: [], cspErrors: [] };
      window.__dhQaErrors = st;
      const origErr = console.error.bind(console);
      console.error = (...args) => { st.consoleErrors.push(args.map((a) => String(a)).join(' ').slice(0, 200)); return origErr(...args); };
      window.addEventListener('error', (e) => st.pageErrors.push(String(e.message || e.error || 'error').slice(0, 200)));
      window.addEventListener('unhandledrejection', (e) => st.pageErrors.push(String(e.reason || 'rejection').slice(0, 200)));
      document.addEventListener('securitypolicyviolation', (e) => st.cspErrors.push(String(e.violatedDirective || 'csp')));
    }
    window.__dhQaErrors.consoleErrors.length = 0;
    window.__dhQaErrors.pageErrors.length = 0;
    window.__dhQaErrors.cspErrors.length = 0;
    const waitFrames = async () => {
      await document.fonts.ready;
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    };
    const waitFor = async (fn, ms = 10000) => {
      const end = Date.now() + ms;
      while (Date.now() < end) { const v = fn(); if (v) return v; await new Promise((r) => setTimeout(r, 40)); }
      return fn();
    };
    const applyFontScale = (scale) => {
      const html = document.documentElement;
      if (scale === 1) {
        if (html.dataset.dhScaled) {
          html.style.fontSize = '';
          for (const [n, v] of JSON.parse(html.dataset.dhOrigFs || '[]')) html.style.setProperty(n, v);
          delete html.dataset.dhScaled;
        }
        return;
      }
      if (html.dataset.dhScaled === String(scale)) return;
      const cs = getComputedStyle(html);
      if (!html.dataset.dhOrigFs) html.dataset.dhOrigFs = JSON.stringify([...cs].filter((n) => n.startsWith('--fs-')).map((n) => [n, cs.getPropertyValue(n).trim()]));
      html.style.fontSize = (scale * 100) + '%';
      for (const [n, sz] of JSON.parse(html.dataset.dhOrigFs)) if (/^\\d+(?:\\.\\d+)?px$/.test(sz)) html.style.setProperty(n, (parseFloat(sz) * scale) + 'px');
      html.dataset.dhScaled = String(scale);
    };
    const ensureTheme = (theme) => {
      if (document.documentElement.getAttribute('data-theme') !== theme) {
        const btn = document.querySelector('[data-sh="theme"][data-key="' + theme + '"]');
        if (btn) btn.click(); else document.documentElement.setAttribute('data-theme', theme);
      }
    };
    const clickView = (key) => {
      const btn = document.querySelector('#rail [data-sh="view"][data-key="' + key + '"]');
      if (!btn) throw new Error('Missing rail view button: ' + key);
      btn.click();
    };
    const closeMenuIfNarrow = () => {
      const sh = document.querySelector('[data-shell]');
      const menuBtn = document.querySelector('#rail .sh-menu[aria-expanded="true"]');
      if (menuBtn) menuBtn.click();
      if (sh?.getAttribute('data-peek') === 'true') {
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      }
      if (sh?.getAttribute('data-peek') === 'true') {
        sh.setAttribute('data-peek', 'false');
      }
    };
    const view = ${JSON.stringify(view)};
    const opts = ${JSON.stringify(opts)};
    await waitFor(() => document.querySelector('[data-shell]'), 8000);
    await waitFor(() => window.BriefDirectionData?.isReady(), 8000);
    applyFontScale(opts.fontScale);
    ensureTheme(opts.theme);
    if (view === 'home') {
      clickView('home');
      await waitFor(() => document.querySelector('.project-home'));
    } else if (view === 'project') {
      if (!document.querySelector('[data-project-row][data-board-path], [data-project-row] [data-board-path], .sh-proj-link[data-board-path]')) {
        clickView('home');
        await waitFor(() => document.querySelector('.project-home'));
      }
      const btn = document.querySelector('[data-project-row][data-board-path], [data-project-row] [data-board-path], .sh-proj-link[data-board-path]');
      if (!btn) throw new Error('No project row button available');
      btn.click();
      await waitFor(() => document.querySelector('[data-hub]'));
    } else if (view === 'inbox') {
      clickView('inbox');
      await waitFor(() => document.querySelector('#main .dh-inbox .dh-in-tier') && !document.querySelector('#main .dh-inbox .dh-banner')?.textContent?.includes('불러오는 중'));
    } else if (view === 'conv') {
      clickView('conv');
      await waitFor(() => document.querySelector('#main .cv-workspace, #main .cv-inventory .cv-entry'));
      if (!document.querySelector('#main .cv-workspace')) {
        const first = document.querySelector('#main .cv-entry button[data-sh="open"]');
        if (first) {
          first.click();
          await waitFor(() => document.querySelector('#main .cv-workspace .cv-page'), 5000);
        }
      }
    } else if (view === 'archive') {
      clickView('archive');
      await waitFor(() => document.querySelector('#main .dh-archive .dh-ar-grid') && !document.querySelector('#main .dh-archive .dh-banner')?.textContent?.includes('불러오는 중'));
    } else if (view === 'profiles') {
      clickView('profiles');
      await waitFor(() => document.querySelector('#main .pf, #main [data-pf]') &&
        !document.querySelector('#main .pf-skel, #main .pf-skeleton, #main [aria-busy="true"]'), 8000);
    }
    closeMenuIfNarrow();
    const main = document.querySelector('#main');
    if (main) main.scrollTop = 0;
    await waitFor(() => {
      const wrap = document.querySelector('.sh-wrap');
      const el = document.querySelector('#main');
      const anims = (document.getAnimations?.() || []).filter((a) => a.id === 'sh-xfade' && a.playState === 'running');
      return anims.length === 0 && (!wrap || parseFloat(getComputedStyle(wrap).opacity || '1') >= 0.99) && (!el || parseFloat(getComputedStyle(el).opacity || '1') >= 0.99);
    }, 3000);
    await waitFrames();
    const sh = document.querySelector('[data-shell]');
    const markerSel = ${JSON.stringify(AFTER_VIEW_MARKERS[view] || '[data-shell]')};
    const markerEls = [...document.querySelectorAll(markerSel)];
    const visMarker = markerEls.find((el) => el.getClientRects().length > 0 && (el.innerText || el.textContent || '').trim().length > 0)
      || markerEls.find((el) => el.getClientRects().length > 0) || null;
    const docOverflow = document.documentElement.scrollWidth > innerWidth;
    const mainOverflow = main ? main.scrollWidth > main.clientWidth + 1 : false;
    const redactionStats = (sel) => {
      const list = [...document.querySelectorAll(sel)].map((el) => (el.textContent || '').trim()).filter(Boolean);
      const redacted = list.filter((t) => t === '[REDACTED]').length;
      return { count: list.length, redacted, allRedacted: list.length > 0 && redacted === list.length };
    };
    const dhLatest = window.BriefDirectionData?.getState?.().latest ?? null;
    return {
      coverage: dhLatest?.coverage ?? null,
      latestReadOnly: dhLatest?.readOnly ?? null,
      inboxRedaction: view === 'inbox' ? redactionStats('#main .dh-inbox .dh-in-item h3') : null,
      archiveRedaction: view === 'archive' ? redactionStats('#main .dh-archive .dh-ar-grid .dh-panel h2') : null,
      width: innerWidth, height: innerHeight, dpr: devicePixelRatio,
      mediaTheme: matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light',
      dataTheme: document.documentElement.getAttribute('data-theme'),
      bodyBg: getComputedStyle(document.body).backgroundColor,
      bodyFontSize: getComputedStyle(document.body).fontSize,
      htmlDataView: document.documentElement.dataset.view ?? null,
      dataView: sh?.getAttribute('data-view') ?? null,
      dataSide: sh?.getAttribute('data-side') ?? null,
      dataPeek: sh?.getAttribute('data-peek') ?? null,
      viewMarkerSelector: markerSel,
      viewMarkerMatched: Boolean(visMarker),
      viewMarkerTextLen: visMarker ? (visMarker.innerText || visMarker.textContent || '').trim().length : 0,
      pathname: location.pathname,
      visibleTextLen: (document.body.innerText || '').trim().length,
      heading: (main?.querySelector('h1')?.textContent || '').trim().slice(0, 80),
      hasPageError: Boolean(document.querySelector('#page-error')),
      overflowX: docOverflow || mainOverflow,
      docScrollWidth: document.documentElement.scrollWidth,
      mainScrollWidth: main ? main.scrollWidth : 0,
      mainClientWidth: main ? main.clientWidth : 0,
      consoleErrors: [...window.__dhQaErrors.consoleErrors],
      pageErrors: [...window.__dhQaErrors.pageErrors],
      cspErrors: [...window.__dhQaErrors.cspErrors],
    };
  })()`;
}

async function run15cAfterMatrix(ctx, afterDir) {
  ctx.log('=== 15c: Full 66-PNG AFTER matrix (sanitized fixture replay) ===');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'omo-dh-15c-'));
  ctx.tempDirs.add(tmpDir);
  const stateDir = path.join(tmpDir, 'state');
  const doriDir = path.join(tmpDir, 'dori');
  const profilesHome = path.join(tmpDir, 'profiles');
  fs.mkdirSync(profilesHome, { recursive: true });
  copyStateSafe(LIVE_STATE_DIR, stateDir, true);
  copyDoriStateSafe(FIXTURES_ROOT, doriDir, { excludeMalformedFixture: true });
  const token = randomBytes(24).toString('hex');
  ctx.ephemeralSecrets.push(['15c-token', token]);

  const worker = await spawnServerWorker({
    label: '15c-after-matrix', stateDir, doriStateDir: doriDir, profilesHome, token,
  }, ctx);
  const sessionId = `${SESSION_PREFIX}15c-${Date.now().toString(36)}-${randomBytes(3).toString('hex')}`;
  ctx.sessions.add(sessionId);

  fs.mkdirSync(afterDir, { recursive: true });
  const captures = [];
  const redactionSeal = [];
  const seenHashes = new Map();
  const themeBgs = { light: new Set(), dark: new Set() };
  const overflowFailures = [];
  const errorFailures = [];

  try {
    // Check CSP headers & nonce uniqueness on two HTML GETs
    const h1 = await httpReq(`${worker.baseUrl}/`);
    const h2 = await httpReq(`${worker.baseUrl}/`);
    const csp1 = h1.headers['content-security-policy'] || '';
    const csp2 = h2.headers['content-security-policy'] || '';
    const n1 = /nonce-([A-Za-z0-9+/=_-]+)/.exec(csp1)?.[1] || null;
    const n2 = /nonce-([A-Za-z0-9+/=_-]+)/.exec(csp2)?.[1] || null;
    if (n1) ctx.ephemeralSecrets.push(['csp-nonce-1', n1]);
    if (n2) ctx.ephemeralSecrets.push(['csp-nonce-2', n2]);
    const cspHeaderCheck = {
      status1: h1.status, status2: h2.status,
      hasStrictCsp: Boolean(csp1 && csp2 && csp1.includes("default-src 'none'")),
      noncesFresh: Boolean(n1 && n2 && n1 !== n2),
    };

    await runAgentBrowser(AB_CMD, ['--session', sessionId, 'open', `${worker.baseUrl}/`]);
    for (const vp of VIEWPORTS) {
      for (const theme of vp.themes) {
        const seedJs = `(() => { localStorage.clear(); sessionStorage.clear(); localStorage.setItem('omo-briefing.ui.v2', JSON.stringify({ theme: ${JSON.stringify(theme)}, uiGen: 'ab-hybrid-v1' })); return true; })()`;
        const commands = [
          ['set', 'viewport', String(vp.width), String(vp.height)],
          ['set', 'media', theme, 'reduced-motion'],
          ['open', `${worker.baseUrl}/`],
          ['eval', '-b', Buffer.from(seedJs).toString('base64')],
          ['open', `${worker.baseUrl}/`],
        ];
        const plan = [];
        for (const view of VIEWS) {
          const file = `${view}-${vp.tag}-${theme}.png`;
          const outPath = path.join(afterDir, file);
          commands.push(['eval', '-b', Buffer.from(buildAfterNavScript(view, { theme, fontScale: vp.fontScale })).toString('base64')]);
          const evalIdx = commands.length - 1;
          commands.push(['screenshot', outPath]);
          plan.push({ view, file, outPath, evalIdx });
        }
        const batchRes = await runAgentBrowser(AB_CMD, ['--session', sessionId, 'batch', '--json', '--bail'], {
          input: JSON.stringify(commands), timeout: 180_000,
        });
        const parsed = JSON.parse(batchRes.stdout.trim());
        const rows = Array.isArray(parsed) ? parsed : parsed?.results || parsed?.data?.results || [];
        for (const row of rows) if (row && row.success === false) throw new Error(`15c batch failed (${vp.tag} ${theme}): ${JSON.stringify(row)}`);
        for (const item of plan) {
          const meta = rows[item.evalIdx]?.result?.result ?? rows[item.evalIdx]?.data?.result ?? null;
          if (!fs.existsSync(item.outPath)) throw new Error(`CAPTURE_MISSING_FILE: ${item.outPath}`);
          const png = validatePng(item.outPath, { ...vp, minBytes: 2048, minUniqueColors: 4, minVariance: 0 });
          validateCaptureDom(meta, { view: item.view, theme, fontScale: vp.fontScale, file: item.file });
          if (item.view === 'inbox' || item.view === 'archive') {
            const redaction = item.view === 'inbox' ? meta?.inboxRedaction : meta?.archiveRedaction;
            const seal = assertNotMassRedacted(`15C_${item.view.toUpperCase()}`, redaction, meta?.coverage, meta?.latestReadOnly);
            redactionSeal.push({ view: item.view, viewportTag: vp.tag, theme, ...seal });
          }
          if (seenHashes.has(png.sha256)) {
            throw new Error(`CAPTURE_DUPLICATE_SHA256: ${item.file} duplicates ${seenHashes.get(png.sha256)}`);
          }
          seenHashes.set(png.sha256, item.file);
          if (meta?.bodyBg) themeBgs[theme].add(meta.bodyBg);
          if (meta?.overflowX) overflowFailures.push({ file: item.file, docScrollWidth: meta.docScrollWidth, width: meta.width, mainScrollWidth: meta.mainScrollWidth, mainClientWidth: meta.mainClientWidth });
          if ((meta?.consoleErrors?.length || 0) + (meta?.pageErrors?.length || 0) + (meta?.cspErrors?.length || 0) > 0) {
            errorFailures.push({ file: item.file, consoleErrors: meta.consoleErrors, pageErrors: meta.pageErrors, cspErrors: meta.cspErrors });
          }
          captures.push({
            view: item.view, viewportTag: vp.tag, viewport: { width: vp.width, height: vp.height },
            fontScale: vp.fontScale, theme, ...png, dom: meta,
          });
        }
        ctx.log(`15c captured ${vp.tag} ${theme}: ${VIEWS.length} views`);
      }
    }

    const matrixStats = validateCaptureMatrix(captures, { viewports: VIEWPORTS, views: VIEWS });
    const lightBgs = [...themeBgs.light], darkBgs = [...themeBgs.dark];
    if (!lightBgs.length || !darkBgs.length || lightBgs.every((b) => darkBgs.includes(b))) {
      throw new Error(`Light/dark backgrounds did not diverge: light=${lightBgs} dark=${darkBgs}`);
    }

    // Run frontend/scripts/detect/cli.ts against THIS live replay server before shutting it down!
    const detectGate = await runDetectGate(worker.baseUrl, ctx);

    return {
      pass: matrixStats.totalPngs === 66 && matrixStats.uniquePngHashes === 66
        && overflowFailures.length === 0 && errorFailures.length === 0
        && cspHeaderCheck.hasStrictCsp && cspHeaderCheck.noncesFresh && redactionSeal.length > 0,
      matrixStats,
      paintedBackgrounds: { light: lightBgs, dark: darkBgs },
      overflowFailures, errorFailures, cspHeaderCheck, redactionSeal,
      captures,
      detectGate,
    };
  } finally {
    await closeBrowserSession(sessionId, ctx);
    await worker.stop();
    removeTempDir(tmpDir, ctx);
  }
}

// ---------- Tier-1 Deterministic Gates ----------
function runCssJsSourceScan() {
  const dir = path.join(REPO_ROOT, 'src', 'page');
  const cssFiles = fs.readdirSync(dir).filter((f) => f.endsWith('.css')).sort();
  const jsFiles = fs.readdirSync(dir).filter((f) => f.endsWith('.js')).sort();
  const stripBlock = (s) => s.replace(/\/\*[\s\S]*?\*\//g, '');
  const dhFiles = new Set([
    'direction.css', 'inbox.css', 'archive.css', 'convo.css', 'shell.css',
    'direction-ui.js', 'direction-data.js', 'inbox-view.js', 'archive-view.js', 'convo-view.js', 'shell.js', 'page.js',
  ]);
  const rawColorHits = [], fontWeightHits = [], symbolHitsAll = [], symbolHitsDirectionHub = [];
  for (const f of cssFiles) {
    const txt = stripBlock(fs.readFileSync(path.join(dir, f), 'utf8'));
    if (f !== 'tokens.css') {
      const m = txt.match(/#[0-9a-fA-F]{3,8}\b|\b(?:rgba?|hsla?|oklch|oklab)\s*\(/gi);
      if (m) rawColorHits.push({ file: `src/page/${f}`, count: m.length, sample: m.slice(0, 5) });
    }
    const fw = txt.match(/font-weight\s*:\s*(?:bold|[789]\d\d)\b/gi);
    if (fw) fontWeightHits.push({ file: `src/page/${f}`, matches: fw });
    const sym = txt.match(/[✓↗]/g);
    if (sym) {
      symbolHitsAll.push({ file: `src/page/${f}`, count: sym.length, symbols: [...new Set(sym)] });
      if (dhFiles.has(f)) symbolHitsDirectionHub.push({ file: `src/page/${f}`, count: sym.length, symbols: [...new Set(sym)] });
    }
  }
  for (const f of jsFiles) {
    const txt = stripBlock(fs.readFileSync(path.join(dir, f), 'utf8'));
    const sym = txt.match(/[✓↗]/g);
    if (sym) {
      symbolHitsAll.push({ file: `src/page/${f}`, count: sym.length, symbols: [...new Set(sym)] });
      if (dhFiles.has(f)) symbolHitsDirectionHub.push({ file: `src/page/${f}`, count: sym.length, symbols: [...new Set(sym)] });
    }
  }
  const tokensTxt = stripBlock(fs.readFileSync(path.join(dir, 'tokens.css'), 'utf8'));
  const inkValue = /--ink\s*:\s*([^;]+);/.exec(tokensTxt)?.[1]?.trim() || null;
  const inkIsSolidHex = Boolean(inkValue && /^#[0-9a-f]{6}$/i.test(inkValue));
  return {
    pass: rawColorHits.length === 0 && fontWeightHits.length === 0 && symbolHitsDirectionHub.length === 0 && inkIsSolidHex,
    cssFilesScanned: cssFiles.length,
    jsFilesScanned: jsFiles.length,
    rawColorHitsOutsideTokens: rawColorHits,
    fontWeightGe700OrBoldHits: fontWeightHits,
    actionSymbolHitsDirectionHub: symbolHitsDirectionHub,
    symbolHitsAllSrcPage: symbolHitsAll,
    inkToken: { value: inkValue, isSolidHex: inkIsSolidHex },
  };
}

function runConsistencyGate() {
  const res = spawnSync(process.execPath, [CONSISTENCY_SCRIPT, '--root', REPO_ROOT], {
    encoding: 'utf8', windowsHide: true,
  });
  let report = null;
  try { report = JSON.parse(res.stdout.trim()); } catch { /* ignore */ }
  return {
    exitCode: res.status,
    pass: res.status === 0 && report?.status === 'PASS',
    status: report?.status ?? 'ERROR',
    summary: report?.summary ?? null,
    violations: report?.violations ?? [],
    stderr: redactHomeText((res.stderr || '').trim().slice(0, 500)),
  };
}

async function runDetectGate(replayUrl, ctx) {
  ctx.log('=== Tier-1 Gate: frontend/scripts/detect/cli.ts (light + dark + --reflow) ===');
  const tmpCasesDir = fs.mkdtempSync(path.join(os.tmpdir(), 'omo-dh-detect-'));
  ctx.tempDirs.add(tmpCasesDir);
  const casesPath = path.join(tmpCasesDir, 'cases.json');
  const sysCasesPath = path.join(tmpCasesDir, 'cases-system.json');
  // Exact 5-key CaseConditions[] for BOTH light and dark across key widths
  const cases = [
    { width: 390, height: 844, theme: 'light', stress: false, state: 'default' },
    { width: 390, height: 844, theme: 'dark', stress: false, state: 'default' },
    { width: 1024, height: 768, theme: 'light', stress: false, state: 'default' },
    { width: 1024, height: 768, theme: 'dark', stress: false, state: 'default' },
    { width: 1440, height: 900, theme: 'light', stress: false, state: 'default' },
    { width: 1440, height: 900, theme: 'dark', stress: false, state: 'default' },
    { width: 1920, height: 1080, theme: 'light', stress: false, state: 'default' },
    { width: 1920, height: 1080, theme: 'dark', stress: false, state: 'default' },
  ];
  const sysCases = [
    { width: 390, height: 844, theme: 'system', stress: false, state: 'default' },
    { width: 1024, height: 768, theme: 'system', stress: false, state: 'default' },
    { width: 1440, height: 900, theme: 'system', stress: false, state: 'default' },
    { width: 1920, height: 1080, theme: 'system', stress: false, state: 'default' },
  ];
  fs.writeFileSync(casesPath, JSON.stringify(cases, null, 2));
  fs.writeFileSync(sysCasesPath, JSON.stringify(sysCases, null, 2));
  const execDetect = (cPath) => spawnSync(
    process.platform === 'win32' ? 'cmd.exe' : 'bun',
    process.platform === 'win32'
      ? ['/d', '/c', 'bun', DETECT_CLI, '--cases', cPath, '--reflow', '--json', replayUrl]
      : [DETECT_CLI, '--cases', cPath, '--reflow', '--json', replayUrl],
    { encoding: 'utf8', windowsHide: true, timeout: 180_000 },
  );
  try {
    const res = execDetect(casesPath);
    let findings = [];
    try { findings = JSON.parse(res.stdout.trim()); } catch { /* ignore */ }
    const errorFindings = Array.isArray(findings) ? findings.filter((f) => f.severity === 'error') : [];
    const warningFindings = Array.isArray(findings) ? findings.filter((f) => f.severity === 'warning') : [];
    const infoFindings = Array.isArray(findings) ? findings.filter((f) => f.severity !== 'error' && f.severity !== 'warning') : [];
    const stderrClean = redactHomeText((res.stderr || '').trim());
    const hasThemeMismatch = /CONDITION_MISMATCH/i.test(stderrClean);
    const hasUnmeasuredBlock = /UNMEASURED_GATE_BLOCKED/i.test(stderrClean);
    const conditionMismatch = hasThemeMismatch || hasUnmeasuredBlock;
    ctx.log(`detect/cli.ts (light+dark) exit=${res.status} errors=${errorFindings.length} warnings=${warningFindings.length} conditionMismatch=${conditionMismatch}`);

    // If primary light+dark gate blocks on CONDITION_MISMATCH:theme, also run a supplemental system-theme pass
    // strictly for diagnostics (NEVER replacing or hiding the primary light+dark gate failure).
    let supplementalSystemDiagnostic = null;
    if (res.status === 2 && conditionMismatch) {
      const sRes = execDetect(sysCasesPath);
      let sFindings = [];
      try { sFindings = JSON.parse(sRes.stdout.trim()); } catch { /* ignore */ }
      const sErr = Array.isArray(sFindings) ? sFindings.filter((f) => f.severity === 'error') : [];
      const sWarn = Array.isArray(sFindings) ? sFindings.filter((f) => f.severity === 'warning') : [];
      const sInfo = Array.isArray(sFindings) ? sFindings.filter((f) => f.severity !== 'error' && f.severity !== 'warning') : [];
      const byRule = {};
      for (const f of (Array.isArray(sFindings) ? sFindings : [])) {
        const k = `${f.severity}:${f.ruleId}`;
        byRule[k] = (byRule[k] || 0) + 1;
      }
      supplementalSystemDiagnostic = {
        exitCode: sRes.status,
        casesCount: sysCases.length,
        reflowIncluded: true,
        errorCount: sErr.length,
        warningCount: sWarn.length,
        infoCount: sInfo.length,
        countsByRule: byRule,
        findingsSample: redactDeep((Array.isArray(sFindings) ? sFindings : []).slice(0, 20)),
        stderr: redactHomeText((sRes.stderr || '').trim().slice(0, 500)),
      };
      ctx.log(`detect/cli.ts (supplemental system diagnostic) exit=${sRes.status} errors=${sErr.length} warnings=${sWarn.length} byRule=${JSON.stringify(byRule)}`);
    }

    if (res.status === 2 || conditionMismatch || errorFindings.length > 0) {
      ctx.realDefects.push({
        id: hasThemeMismatch ? 'DEFECT-DETECT-THEME-MISMATCH' : (hasUnmeasuredBlock ? 'DEFECT-DETECT-UNMEASURED' : 'DEFECT-DETECT-ERROR'),
        severity: 'high',
        area: hasThemeMismatch ? 'src/page/shell.js (BriefShell.sync) + frontend/scripts/detect/cli.ts' : 'frontend/scripts/detect/cli.ts',
        summary: `detect/cli.ts (light+dark+reflow) exited ${res.status} (${stderrClean.slice(0, 160)})`,
        stderr: stderrClean.slice(0, 600),
        errorSample: errorFindings.slice(0, 10),
        supplementalSystemCountsByRule: supplementalSystemDiagnostic?.countsByRule ?? null,
      });
    }
    if (supplementalSystemDiagnostic && supplementalSystemDiagnostic.errorCount > 0) {
      ctx.realDefects.push({
        id: 'DEFECT-DETECT-FINDINGS',
        severity: 'medium',
        area: 'src/page/ (reported by frontend/scripts/detect/cli.ts supplemental system-theme pass)',
        summary: `Supplemental system-theme detect/cli.ts pass reported ${supplementalSystemDiagnostic.errorCount} error(s) and ${supplementalSystemDiagnostic.warningCount} warning(s): ${JSON.stringify(supplementalSystemDiagnostic.countsByRule)}`,
        sample: supplementalSystemDiagnostic.findingsSample.slice(0, 8),
      });
    }
    return {
      exitCode: res.status,
      casesCount: cases.length,
      reflowIncluded: true,
      conditionMismatch,
      errorCount: errorFindings.length,
      warningCount: warningFindings.length,
      infoCount: infoFindings.length,
      findings: redactDeep(Array.isArray(findings) ? findings : []),
      stderr: stderrClean.slice(0, 1000),
      supplementalSystemDiagnostic,
    };
  } finally {
    removeTempDir(tmpCasesDir, ctx);
  }
}

function runImageDiffs(baselineDir, afterDir, outPath, ctx) {
  ctx.log('=== Tier-1 Gate: 1:1 visual-qa.mjs image-diff vs Todo 1 baseline ===');
  const pairs = [];
  const keyTags = new Set(['1440x900|light', '1440x900|dark', '390x844|light', '1920x1080|light', '360x800-130pct|light']);
  for (const vp of VIEWPORTS) {
    for (const theme of vp.themes) {
      for (const view of VIEWS) {
        const file = `${view}-${vp.tag}-${theme}.png`;
        const refPath = path.join(baselineDir, file);
        const actPath = path.join(afterDir, file);
        if (!fs.existsSync(refPath) || !fs.existsSync(actPath)) {
          throw new Error(`image-diff missing file: ${file}`);
        }
        const res = spawnSync(process.execPath, [VISUAL_QA_SCRIPT, 'image-diff', refPath, actPath], {
          encoding: 'utf8', windowsHide: true,
        });
        if (res.status !== 0) throw new Error(`visual-qa image-diff failed on ${file}: ${res.stderr}`);
        const d = JSON.parse(res.stdout.trim());
        pairs.push({
          file, view, viewportTag: vp.tag, theme,
          isKeyPair: keyTags.has(`${vp.tag}|${theme}`),
          dimensionsMatch: d.dimensionsMatch,
          similarityScore: d.similarityScore,
          diffRatio: d.diffRatio,
          diffPixels: d.diffPixels,
          totalPixels: d.totalPixels,
          hotspotCount: Array.isArray(d.hotspots) ? d.hotspots.length : 0,
          summary: d.summary,
        });
      }
    }
  }
  const byViewAvg = {};
  for (const view of VIEWS) {
    const sub = pairs.filter((p) => p.view === view);
    byViewAvg[view] = Number((sub.reduce((a, b) => a + b.similarityScore, 0) / sub.length).toFixed(2));
  }
  const report = {
    schema: 'direction-hub-image-diffs/v1',
    generatedAt: new Date().toISOString(),
    baselineCommit: '4e0c131',
    afterCommit: EXPECTED_AFTER_COMMIT,
    totalPairs: pairs.length,
    dimensionsAllMatch: pairs.every((p) => p.dimensionsMatch),
    keyPairsCount: pairs.filter((p) => p.isKeyPair).length,
    avgSimilarityByView: byViewAvg,
    keyPairs: pairs.filter((p) => p.isKeyPair),
    allPairs: pairs,
  };
  fs.writeFileSync(outPath, JSON.stringify(report, null, 2) + '\n');
  ctx.log(`image-diff complete: ${pairs.length} pairs, allDimensionsMatch=${report.dimensionsAllMatch}, avgByView=${JSON.stringify(byViewAvg)}`);
  return report;
}

function generateComparisonAssets(baselineDir, afterDir, ctx) {
  ctx.log('=== Generating before-after-comparison.jpg (< 2 MB) & sibling-home-vs-inbox-1440-light.png ===');
  const jpgOut = path.join(afterDir, 'before-after-comparison.jpg');
  const siblingOut = path.join(afterDir, 'sibling-home-vs-inbox-1440-light.png');
  const pyCode = `
import os, sys, json
from PIL import Image, ImageDraw, ImageFont

baseline_dir, after_dir, jpg_out, sibling_out, after_commit = sys.argv[1:6]

def get_font(size):
    for p in [
        r"C:\\Windows\\Fonts\\malgunbd.ttf",
        r"C:\\Windows\\Fonts\\segoeui.ttf",
        r"C:\\Windows\\Fonts\\arial.ttf",
    ]:
        if os.path.exists(p):
            try:
                return ImageFont.truetype(p, size)
            except Exception:
                pass
    return ImageFont.load_default()

font_title = get_font(26)
font_label = get_font(20)

# 1. Before/After comparison sheet: 4 rows (inbox, conv, archive, home) at 1440x900 light
views = [("inbox", "Inbox"), ("conv", "Conversations"), ("archive", "Archive"), ("home", "Home")]
tile_w, tile_h = 960, 600
pad = 24
header_h = 56
row_label_h = 34
canvas_w = pad * 3 + tile_w * 2
canvas_h = header_h + pad + len(views) * (row_label_h + tile_h + pad)
sheet = Image.new("RGB", (canvas_w, canvas_h), (242, 244, 250))
draw = ImageDraw.Draw(sheet)
draw.rectangle([0, 0, canvas_w, header_h], fill=(29, 32, 52))
draw.text((pad, 14), f"Direction Hub BEFORE (4e0c131) vs AFTER ({after_commit}) - 1440x900 Light", fill=(244, 245, 254), font=font_title)

y = header_h + pad
for key, label in views:
    fn = f"{key}-1440x900-light.png"
    b_img = Image.open(os.path.join(baseline_dir, fn)).convert("RGB").resize((tile_w, tile_h), Image.Resampling.LANCZOS)
    a_img = Image.open(os.path.join(after_dir, fn)).convert("RGB").resize((tile_w, tile_h), Image.Resampling.LANCZOS)
    draw.text((pad, y + 4), f"BEFORE 4e0c131 | {label} (1440x900 light)", fill=(87, 94, 119), font=font_label)
    draw.text((pad * 2 + tile_w, y + 4), f"AFTER {after_commit} | {label} (1440x900 light)", fill=(81, 67, 189), font=font_label)
    sheet.paste(b_img, (pad, y + row_label_h))
    sheet.paste(a_img, (pad * 2 + tile_w, y + row_label_h))
    draw.rectangle([pad - 1, y + row_label_h - 1, pad + tile_w, y + row_label_h + tile_h], outline=(215, 219, 232), width=1)
    draw.rectangle([pad * 2 + tile_w - 1, y + row_label_h - 1, pad * 2 + tile_w * 2, y + row_label_h + tile_h], outline=(81, 67, 189), width=2)
    y += row_label_h + tile_h + pad

quality = 86
while quality >= 55:
    sheet.save(jpg_out, format="JPEG", quality=quality, optimize=True, progressive=True)
    if os.path.getsize(jpg_out) < 2_000_000:
        break
    quality -= 6

# 2. Sibling-Screen Consistency Pair PNG (AFTER home vs inbox 1440x900 light)
h_img = Image.open(os.path.join(after_dir, "home-1440x900-light.png")).convert("RGB")
i_img = Image.open(os.path.join(after_dir, "inbox-1440x900-light.png")).convert("RGB")
sw, sh = h_img.size
sib_w = pad * 3 + sw * 2
sib_h = header_h + pad + row_label_h + sh + pad
sib = Image.new("RGB", (sib_w, sib_h), (242, 244, 250))
sdraw = ImageDraw.Draw(sib)
sdraw.rectangle([0, 0, sib_w, header_h], fill=(29, 32, 52))
sdraw.text((pad, 14), f"HB8 Sibling-Screen Consistency Pair (AFTER {after_commit}) - Home vs Inbox (1440x900 Light)", fill=(244, 245, 254), font=font_title)
sdraw.text((pad, header_h + pad + 4), "Sibling A: Home (1440x900 light)", fill=(29, 32, 52), font=font_label)
sdraw.text((pad * 2 + sw, header_h + pad + 4), "Sibling B: Direction Hub Inbox (1440x900 light)", fill=(81, 67, 189), font=font_label)
sib.paste(h_img, (pad, header_h + pad + row_label_h))
sib.paste(i_img, (pad * 2 + sw, header_h + pad + row_label_h))
sdraw.rectangle([pad - 1, header_h + pad + row_label_h - 1, pad + sw, header_h + pad + row_label_h + sh], outline=(215, 219, 232), width=1)
sdraw.rectangle([pad * 2 + sw - 1, header_h + pad + row_label_h - 1, pad * 2 + sw * 2, header_h + pad + row_label_h + sh], outline=(81, 67, 189), width=2)
sib.save(sibling_out, format="PNG", optimize=True)

print(json.dumps({
    "jpgBytes": os.path.getsize(jpg_out),
    "jpgWidth": sheet.width, "jpgHeight": sheet.height, "jpgQuality": quality,
    "siblingBytes": os.path.getsize(sibling_out),
    "siblingWidth": sib.width, "siblingHeight": sib.height
}))
`;
  const res = spawnSync('python', ['-c', pyCode, baselineDir, afterDir, jpgOut, siblingOut, EXPECTED_AFTER_COMMIT], {
    encoding: 'utf8', windowsHide: true,
  });
  if (res.status !== 0) throw new Error(`Comparison asset generation failed: ${res.stderr || res.stdout}`);
  const meta = JSON.parse(res.stdout.trim());
  if (!(meta.jpgBytes > 0 && meta.jpgBytes < 2_000_000)) {
    throw new Error(`Comparison JPG size out of bounds: ${meta.jpgBytes}`);
  }
  const sibPng = validatePng(siblingOut, { width: meta.siblingWidth, height: meta.siblingHeight, minBytes: 4096 });
  ctx.log(`comparison assets ok: jpg=${meta.jpgBytes}B (${meta.jpgWidth}x${meta.jpgHeight} q=${meta.jpgQuality}), sibling=${meta.siblingBytes}B`);
  return {
    comparisonJpg: { file: 'before-after-comparison.jpg', bytes: meta.jpgBytes, under2MB: meta.jpgBytes < 2_000_000, width: meta.jpgWidth, height: meta.jpgHeight, quality: meta.jpgQuality, sha256: sha256(fs.readFileSync(jpgOut)) },
    siblingPairPng: { file: 'sibling-home-vs-inbox-1440-light.png', bytes: meta.siblingBytes, width: meta.siblingWidth, height: meta.siblingHeight, sha256: sibPng.sha256, valid: sibPng.valid },
  };
}

// ---------- Negative Probes ----------
async function runMissingDoriProbe(ctx) {
  ctx.log('=== Negative Probe: missing doriStateDir degraded banner ===');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'omo-dh-neg-missing-'));
  ctx.tempDirs.add(tmpDir);
  const stateDir = path.join(tmpDir, 'state');
  const missingDoriDir = path.join(tmpDir, 'does-not-exist-dori-state');
  const profilesHome = path.join(tmpDir, 'profiles');
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(profilesHome, { recursive: true });
  const token = randomBytes(24).toString('hex');
  ctx.ephemeralSecrets.push(['neg-missing-token', token]);
  const worker = await spawnServerWorker({
    label: 'neg-missing-dori', stateDir, doriStateDir: missingDoriDir, profilesHome, token, zeroProject: true,
  }, ctx);
  const sess = `${SESSION_PREFIX}neg-miss-${Date.now().toString(36)}-${randomBytes(2).toString('hex')}`;
  ctx.sessions.add(sess);

  try {
    const latest = (await httpReq(`${worker.baseUrl}/direction-hub/latest.json`)).json;
    await runAgentBrowser(AB_CMD, ['--session', sess, 'set', 'viewport', '1440', '900']);
    await runAgentBrowser(AB_CMD, ['--session', sess, 'open', `${worker.baseUrl}/`]);
    await abEval(sess, ERROR_PROBE_JS);
    const probe = await abEval(sess, `(async () => {
      const wait = async (fn, ms = 10000) => {
        const end = Date.now() + ms;
        while (Date.now() < end) { const r = fn(); if (r) return r; await new Promise(r => setTimeout(r, 50)); }
        return fn();
      };
      await wait(() => window.BriefDirectionData?.isReady());
      document.querySelector('#rail [data-sh="view"][data-key="inbox"]')?.click();
      await wait(() => document.querySelector('#main .dh-inbox .dh-banner[role="alert"]'));
      const missingPill = document.querySelector('#main .dh-inbox .dh-missing')?.textContent?.trim() || null;
      const alertBanner = document.querySelector('#main .dh-inbox .dh-banner[role="alert"]')?.textContent?.trim() || null;
      return { missingPill, alertBanner, errors: window.__dhQaErrors };
    })()`);
    return {
      pass: latest?.coverage?.queue === 'missing' && latest?.coverage?.lanes === 'missing'
        && Boolean(probe.missingPill) && Boolean(probe.alertBanner && probe.alertBanner.includes('작업 대기열 자료가 없습니다'))
        && (probe.errors?.consoleErrors?.length || 0) === 0
        && (probe.errors?.pageErrors?.length || 0) === 0,
      coverage: latest?.coverage ?? null,
      ...probe,
    };
  } finally {
    await closeBrowserSession(sess, ctx);
    await worker.stop();
    removeTempDir(tmpDir, ctx);
  }
}

async function closeBrowserSession(sessionId, ctx) {
  if (!sessionId || !ctx.sessions.has(sessionId)) return;
  ctx.sessions.delete(sessionId);
  try { await runAgentBrowser(AB_CMD, ['--session', sessionId, 'close'], { allowFail: true, timeout: 30_000 }); } catch { /* ignore */ }
  ctx.closedSessions.push(sessionId);
}

function removeTempDir(dir, ctx) {
  if (!dir) return;
  ctx.tempDirs.delete(dir);
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  ctx.tempDirReceipts.push({ removed: !fs.existsSync(dir), name: path.basename(dir) });
}

// ---------- Main Orchestrator ----------
async function main() {
  const argv = process.argv.slice(2);
  if (argv.includes('--serve-worker')) { await runServeWorker(); return; }

  const evidenceRoot = DEFAULT_EVIDENCE_ROOT;
  const baselineDir = path.join(evidenceRoot, 'baseline');
  const afterDir = path.join(evidenceRoot, 'e2e-after');
  const logPath = path.join(evidenceRoot, 'task-15-stage1.log');
  const receiptPath = path.join(afterDir, 'stage1-receipt.json');
  const manifestPath = path.join(afterDir, 'manifest.json');
  const diffsPath = path.join(afterDir, 'image-diffs.json');
  fs.mkdirSync(afterDir, { recursive: true });

  const logLines = [];
  const ctx = {
    log(msg) {
      const line = `[${new Date().toISOString()}] ${redactHomeText(msg)}`;
      logLines.push(line);
      process.stderr.write(line + '\n');
    },
    workers: new Set(),
    workerReceipts: [],
    sessions: new Set(),
    closedSessions: [],
    tempDirs: new Set(),
    tempDirReceipts: [],
    ephemeralSecrets: [],
    realDefects: [],
  };

  const cleanupEmergency = () => {
    for (const s of [...ctx.sessions]) {
      try { spawnSync('cmd.exe', ['/d', '/c', AB_CMD, '--session', s, 'close'], { windowsHide: true }); } catch { /* ignore */ }
    }
    for (const w of [...ctx.workers]) {
      try { process.kill(w.pid, 'SIGKILL'); } catch { /* ignore */ }
    }
    for (const d of [...ctx.tempDirs]) {
      try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* ignore */ }
    }
  };
  const onSig = (sig) => { cleanupEmergency(); process.exit(sig === 'SIGINT' ? 130 : 143); };
  process.once('SIGINT', onSig);
  process.once('SIGTERM', onSig);

  try {
    const toolchain = preflightToolchain(AB_CMD);
    const writeGuard = probeLiveWriteGuards(LIVE_STATE_DIR, LIVE_DORI_STATE_DIR);
    const headSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: REPO_ROOT, encoding: 'utf8', windowsHide: true }).trim();
    const commit = headSha.slice(0, 7);
    const srcDig = digestRelPaths(REPO_ROOT, DIST_COPIED_INPUTS);
    const distDig = digestRelPaths(path.join(REPO_ROOT, 'dist'), ['.'], { excludeRel: new Set(['.build-provenance.json']) });
    const distParity = srcDig.sha256 === distDig.sha256;
    if (!distParity) throw new Error('DIST_OUT_OF_SYNC: dist/ does not match src/ (run npm run build)');
    const workQueueBefore = fileDigest(LIVE_WORK_QUEUE_JSON);
    const liveCurrent = JSON.parse(fs.readFileSync(LIVE_CURRENT_JSON, 'utf8'));
    ctx.log(`preflight ok: node=${toolchain.nodeVersion} bun=${toolchain.bunVersion} commit=${commit} distParity=${distParity} wqBefore=${workQueueBefore.sha256.slice(0, 12)}`);

    const r15a = argv.includes('--only=15b') ? null : await run15aLiveStateReplay(ctx);
    const r15b = await run15bSeededAndOffline(ctx);
    if (argv.includes('--only=15b')) {
      console.log(JSON.stringify(redactDeep(r15b), null, 2));
      return;
    }
    const r15c = await run15cAfterMatrix(ctx, afterDir);
    const negMissingDori = await runMissingDoriProbe(ctx);

    const consistencyGate = runConsistencyGate();
    const cssJsScan = runCssJsSourceScan();
    const imageDiffs = runImageDiffs(baselineDir, afterDir, diffsPath, ctx);
    const comparisonAssets = generateComparisonAssets(baselineDir, afterDir, ctx);

    // Final Teardown Verification
    const sessionListRes = await runAgentBrowser(AB_CMD, ['session', 'list', '--json'], { allowFail: true });
    const sessionTeardown = validateSessionListTeardown(sessionListRes, { sessionId: `${SESSION_PREFIX}final`, prefix: SESSION_PREFIX });
    const workQueueAfter = fileDigest(LIVE_WORK_QUEUE_JSON);
    const workQueueUnchanged = workQueueBefore.sha256 === workQueueAfter.sha256;
    const allWorkersDead = ctx.workerReceipts.length > 0 && ctx.workerReceipts.every((r) => r.kill0Failed && r.portRefused);
    const allTempDirsGone = ctx.tempDirReceipts.length > 0 && ctx.tempDirReceipts.every((r) => r.removed);

    const teardown = {
      sessionGuard: sessionTeardown,
      closedSessionsCount: ctx.closedSessions.length,
      workers: ctx.workerReceipts,
      allWorkersDead,
      tempDirs: ctx.tempDirReceipts,
      allTempDirsGone,
      liveWorkQueue: {
        path: redactHomeText(LIVE_WORK_QUEUE_JSON),
        bytesBefore: workQueueBefore.bytes, bytesAfter: workQueueAfter.bytes,
        sha256Before: workQueueBefore.sha256, sha256After: workQueueAfter.sha256,
        exactMatch: workQueueUnchanged,
        harnessZeroLiveWrites: writeGuard.active,
      },
    };

    const capturedAt = new Date().toISOString();
    const manifest = redactDeep({
      schema: 'direction-hub-after/v1',
      kind: 'AFTER',
      sealed: true,
      sealedAt: capturedAt,
      capturedAt,
      commit,
      headSha,
      baselineCommit: '4e0c131',
      generation: liveCurrent.generation,
      toolchain: { ...toolchain, agentBrowserCmd: redactHomeText(toolchain.agentBrowserCmd) },
      buildInfo: { entry: 'dist/src/server.mjs', distParity, srcDigest: srcDig.sha256, distDigest: distDig.sha256, fileCount: distDig.fileCount },
      matrix: {
        viewports: VIEWPORTS, views: VIEWS, ...r15c.matrixStats,
        paintedBackgrounds: r15c.paintedBackgrounds,
        overflowCount: r15c.overflowFailures.length,
        errorCount: r15c.errorFailures.length,
        cspHeaderCheck: r15c.cspHeaderCheck,
      },
      teardown,
      captures: r15c.captures,
    });
    fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n');

    const negativeProbes = {
      filePostRefusal: {
        pass: r15b.offlineFileMirror.postRefusedCode === 'READ_ONLY' && r15b.offlineFileMirror.fetchCallsCount === 0,
        code: r15b.offlineFileMirror.postRefusedCode,
        fetchCallsCount: r15b.offlineFileMirror.fetchCallsCount,
      },
      missingDoriStateDirDegraded: negMissingDori,
      overflowCspXss: {
        pass: r15c.overflowFailures.length === 0 && r15c.errorFailures.length === 0
          && r15c.cspHeaderCheck.hasStrictCsp && r15c.cspHeaderCheck.noncesFresh
          && r15b.seededWorkflow.workflow.pwned === null,
        overflowCount: r15c.overflowFailures.length,
        browserErrorCount: r15c.errorFailures.length,
        cspHeaderCheck: r15c.cspHeaderCheck,
        hostileXssPwned: r15b.seededWorkflow.workflow.pwned,
      },
    };

    const receipt = redactDeep({
      schema: 'direction-hub-stage1-receipt/v1',
      generatedAt: capturedAt,
      commit,
      headSha,
      distParity,
      part15a: r15a,
      part15b: r15b,
      part15c: {
        pass: r15c.pass,
        totalPngs: r15c.matrixStats.totalPngs,
        uniquePngHashes: r15c.matrixStats.uniquePngHashes,
        paintedBackgrounds: r15c.paintedBackgrounds,
        overflowCount: r15c.overflowFailures.length,
        errorCount: r15c.errorFailures.length,
        cspHeaderCheck: r15c.cspHeaderCheck,
        manifestFile: 'e2e-after/manifest.json',
      },
      tier1Gates: {
        componentConsistency: consistencyGate,
        cssJsSourceScan: cssJsScan,
        frontendDetect: r15c.detectGate,
        imageDiffsSummary: {
          file: 'e2e-after/image-diffs.json',
          totalPairs: imageDiffs.totalPairs,
          keyPairsCount: imageDiffs.keyPairsCount,
          dimensionsAllMatch: imageDiffs.dimensionsAllMatch,
          avgSimilarityByView: imageDiffs.avgSimilarityByView,
        },
        comparisonAssets,
      },
      negativeProbes,
      teardown,
      realDefects: ctx.realDefects,
      secretScan: null,
    });

    // Write logs + receipt, then run text-only secret & raw-home-path scan over artifacts & script
    fs.writeFileSync(receiptPath, JSON.stringify(receipt, null, 2) + '\n');
    fs.writeFileSync(logPath, logLines.join('\n') + '\n');

    const textTargets = [manifestPath, diffsPath, receiptPath, logPath, SCRIPT_FILE];
    const scan1 = scanDirectoryForSecrets(textTargets, ctx.ephemeralSecrets);
    const binaryMediaCount = fs.readdirSync(afterDir).filter((f) => /\.(?:png|jpe?g)$/i.test(f)).length;
    const homeRe = /[A-Za-z]:(?:\\\\|\\|\/)Users(?:\\\\|\\|\/)(?!TESTUSER\b)[^\\/\s"'<>]+/gi;
    const rawHomeLeaks = [];
    for (const f of textTargets) {
      const txt = fs.readFileSync(f, 'utf8');
      const m = txt.match(homeRe);
      if (m) rawHomeLeaks.push({ file: path.basename(f), count: m.length });
    }
    receipt.secretScan = { ...scan1, binaryMediaExcludedFromTextScan: binaryMediaCount, rawHomePathLeaks: rawHomeLeaks.length, rawHomeLeaks };
    fs.writeFileSync(receiptPath, JSON.stringify(receipt, null, 2) + '\n');

    const compactSummary = {
      commit,
      distParity,
      part15aPass: r15a.pass,
      part15bPass: r15b.pass,
      part15cPass: r15c.pass,
      pngs: `${r15c.matrixStats.uniquePngHashes}/${r15c.matrixStats.totalPngs}`,
      consistencyGate: consistencyGate.status,
      cssJsScanPass: cssJsScan.pass,
      detectGate: { exitCode: r15c.detectGate.exitCode, errors: r15c.detectGate.errorCount, warnings: r15c.detectGate.warningCount, conditionMismatch: r15c.detectGate.conditionMismatch },
      comparisonJpgBytes: comparisonAssets.comparisonJpg.bytes,
      siblingPngBytes: comparisonAssets.siblingPairPng.bytes,
      negativeProbesPass: negativeProbes.filePostRefusal.pass && negativeProbes.missingDoriStateDirDegraded.pass && negativeProbes.overflowCspXss.pass,
      teardownOk: allWorkersDead && allTempDirsGone && sessionTeardown.ok && workQueueUnchanged,
      secretLeaks: receipt.secretScan.textSecretLeaks,
      rawHomePathLeaks: rawHomeLeaks.length,
      realDefectsCount: ctx.realDefects.length,
      realDefects: ctx.realDefects.map((d) => ({ id: d.id, severity: d.severity, area: d.area, summary: d.summary })),
    };
    console.log(JSON.stringify(compactSummary, null, 2));
  } finally {
    process.removeListener('SIGINT', onSig);
    process.removeListener('SIGTERM', onSig);
    for (const s of [...ctx.sessions]) await closeBrowserSession(s, ctx);
    for (const w of [...ctx.workers]) { try { await w.stop(); } catch { /* ignore */ } }
    for (const d of [...ctx.tempDirs]) removeTempDir(d, ctx);
  }
}

try {
  await main();
} catch (err) {
  console.error(err?.code === 'LIVE_HOME_WRITE_REFUSED' ? err.code : redactHomeText(err?.stack || err?.message || String(err)));
  process.exitCode = 1;
}
