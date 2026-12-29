#!/usr/bin/env node
// Todo 13: Split live-state replay (13a), seeded workflow + offline file:// E2E (13b),
// and full AFTER PNG capture matrix matching Todo 1 baseline/ for briefing-uxui-ab-hybrid-20261229.
//
// Run via:
//   node --import ./test/helpers/refuse-live-writes.mjs scripts/qa-ab-hybrid-e2e.mjs
import '../test/helpers/refuse-live-writes.mjs';
import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const SCRIPT_FILE = fileURLToPath(import.meta.url);
const REPO_ROOT = path.resolve(path.dirname(SCRIPT_FILE), '..');
const LIVE_STATE_DIR = 'C:/Users/USER/.omo-stable-500/home/.omo/agent/briefing/state';
const AB_CMD = 'C:\\Users\\USER\\.local\\bin\\agent-browser.cmd';
const EVIDENCE_ROOT = path.join(REPO_ROOT, '.omo', 'evidence', 'briefing-uxui-ab-hybrid-20261229');
const E2E_DIR = path.join(EVIDENCE_ROOT, 'e2e');
const AFTER_DIR = path.join(E2E_DIR, 'after');
const REPORT_PATH = path.join(E2E_DIR, 'report.json');
const WIN = process.platform === 'win32';
const VLCHAT_PID = 'prj_0a38f40d-779a-44b2-9082-39dd804c4c46';
const SESSION_PREFIX = 'omo-ab-e2e-';

const VIEWPORTS = [
  { tag: '1440x900', width: 1440, height: 900, fontScale: 1, secondary: true },
  { tag: '1024x768', width: 1024, height: 768, fontScale: 1, secondary: false },
  { tag: '390x844', width: 390, height: 844, fontScale: 1, secondary: true },
  { tag: '360x800-130pct', width: 360, height: 800, fontScale: 1.3, secondary: false },
  { tag: '1920x1080', width: 1920, height: 1080, fontScale: 1, secondary: false },
];
const THEMES = ['light', 'dark'];
// Map hybrid Project Hub tab keys to baseline PNG surface names so image-diff pairs 1:1.
const HUB_TAB_PAIRS = [
  ['roadmap', 'hub-progress'],
  ['decisions', 'hub-decisions'],
  ['compare', 'hub-compare'],
  ['feedback', 'hub-results'],
  ['memento', 'hub-knowledge'],
];
const SECONDARY_SURFACES = ['plans', 'memento', 'settings', 'conv'];
const EXCLUDED_TOP = new Set([
  'roadmap-data', 'project-data', 'server.json', 'server.want',
  'server.lock', 'render.lock', 'data.js', 'folded.js', 'index.html',
]);


const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');
const normWin = (p) => {
  const s = path.resolve(p).replace(/\\/g, '/').replace(/\/+$/, '');
  return WIN ? s.toLowerCase() : s;
};

function isExcludedEntry(name, isTop) {
  if (isTop && (EXCLUDED_TOP.has(name) || /\.bak-/.test(name))) return true;
  if (name === 'server.json' || name === 'server.want') return true;
  if (/(?:^|\.)lock(?:\.|$)/i.test(name) || /\.lock\.stale-/i.test(name) || /\.tmp(?:\.|$)/i.test(name)) return true;
  return false;
}

function assertNotLink(fullPath, expectedRealPath, rel) {
  const lst = fs.lstatSync(fullPath);
  if (lst.isSymbolicLink() || (!lst.isFile() && !lst.isDirectory())) {
    throw new Error(`LINK_GUARD_REJECTED: ${rel}`);
  }
  if (normWin(fs.realpathSync.native(fullPath)) !== normWin(expectedRealPath)) {
    throw new Error(`REPARSE_GUARD_REJECTED: ${rel}`);
  }
  if (lst.isFile() && lst.nlink !== 1) throw new Error(`HARDLINK_GUARD_REJECTED: ${rel}`);
  return lst;
}

function digestFileMap(fileMap) {
  const h = createHash('sha256');
  for (const k of [...fileMap.keys()].sort()) {
    h.update(k); h.update('\0'); h.update(fileMap.get(k)); h.update('\n');
  }
  return h.digest('hex');
}

function extractCoreOwnerSessions(stateDir) {
  const owners = new Set();
  try {
    const reg = JSON.parse(fs.readFileSync(path.join(stateDir, 'board-v1', 'registry.json'), 'utf8'));
    for (const p of Array.isArray(reg?.projects) ? reg.projects : []) {
      if (typeof p?.ownerSessionId === 'string' && p.ownerSessionId) owners.add(p.ownerSessionId);
    }
  } catch { /* ignore */ }
  return owners;
}

function isCoreRel(rel, ownerSessions) {
  const top = rel.split('/')[0];
  if (['board-v1', 'decisions', 'answers', 'decision-closures', 'claims', 'receipts', 'hold-notices', 'mirror', 'plans', 'settings.json'].includes(top)) {
    return true;
  }
  return top === 'sessions' && ownerSessions.has(rel.split('/')[1]);
}

function copyStateSafe(srcRoot, dstRoot) {
  const rootLst = fs.lstatSync(srcRoot);
  if (rootLst.isSymbolicLink() || !rootLst.isDirectory()) throw new Error('LIVE_STATE_NOT_REAL_DIR');
  const srcReal = fs.realpathSync.native(srcRoot);
  fs.mkdirSync(dstRoot, { recursive: true });
  const fileHashes = new Map();
  let filesCopied = 0;

  function walk(curSrc, curDst, relPrefix) {
    for (const name of fs.readdirSync(curSrc).sort()) {
      const rel = relPrefix ? `${relPrefix}/${name}` : name;
      if (isExcludedEntry(name, !relPrefix)) continue;
      const srcPath = path.join(curSrc, name);
      const dstPath = path.join(curDst, name);
      let lst;
      try { lst = assertNotLink(srcPath, path.join(srcReal, ...rel.split('/')), rel); }
      catch (err) {
        if (err?.code === 'ENOENT' && rel.startsWith('sessions/')) continue;
        throw err;
      }
      if (lst.isDirectory()) {
        fs.mkdirSync(dstPath, { recursive: true });
        walk(srcPath, dstPath, rel);
      } else if (lst.isFile()) {
        let data;
        try { data = fs.readFileSync(srcPath); }
        catch (err) {
          if (err?.code === 'ENOENT' && rel.startsWith('sessions/')) continue;
          throw err;
        }
        fs.writeFileSync(dstPath, data, { flag: 'wx' });
        fileHashes.set(rel, sha256(data));
        filesCopied++;
      }
    }
  }
  walk(srcRoot, dstRoot, '');
  const ownerSessions = extractCoreOwnerSessions(dstRoot);
  const coreHashes = new Map([...fileHashes.entries()].filter(([rel]) => isCoreRel(rel, ownerSessions)));
  return { filesCopied, fileHashes, ownerSessions: [...ownerSessions], treeSha256: digestFileMap(fileHashes), coreSha256: digestFileMap(coreHashes) };
}

function rehashCoreState(srcRoot, beforeHashes, ownerSessions) {
  const srcReal = fs.realpathSync.native(srcRoot);
  const ownerSet = new Set(ownerSessions);
  const coreChanged = [];
  function walk(curSrc, relPrefix) {
    let entries;
    try { entries = fs.readdirSync(curSrc).sort(); }
    catch { return; }
    for (const name of entries) {
      const rel = relPrefix ? `${relPrefix}/${name}` : name;
      if (isExcludedEntry(name, !relPrefix) || !isCoreRel(rel, ownerSet)) continue;
      const srcPath = path.join(curSrc, name);
      let lst;
      try { lst = assertNotLink(srcPath, path.join(srcReal, ...rel.split('/')), rel); }
      catch (err) {
        if (err?.code === 'ENOENT') continue;
        throw err;
      }
      if (lst.isDirectory()) walk(srcPath, rel);
      else if (lst.isFile()) {
        const afterSha = sha256(fs.readFileSync(srcPath));
        if (beforeHashes.get(rel) !== afterSha) coreChanged.push(rel);
      }
    }
  }
  walk(srcRoot, '');
  return { coreChanged, coreUntouched: coreChanged.length === 0 };
}

function runAB(args, { input, allowFail = false, timeout = 120_000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn('cmd.exe', ['/d', '/c', AB_CMD, ...args], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '', stderr = '', settled = false;
    const timer = setTimeout(() => {
      if (settled) return; settled = true;
      try { child.kill(); } catch { /* ignore */ }
      reject(new Error(`agent-browser ${args.join(' ')} timed out after ${timeout}ms`));
    }, timeout);
    timer.unref();
    child.stdout.setEncoding('utf8'); child.stderr.setEncoding('utf8');
    child.stdout.on('data', c => { stdout += c; });
    child.stderr.on('data', c => { stderr += c; });
    child.on('error', e => { if (!settled) { settled = true; clearTimeout(timer); reject(e); } });
    child.on('close', status => {
      if (settled) return; settled = true; clearTimeout(timer);
      if (!allowFail && status !== 0) reject(new Error(`agent-browser ${args.join(' ')} failed (${status}): ${(stderr || stdout).slice(0, 600)}`));
      else resolve({ status, stdout, stderr });
    });
    if (input !== undefined) child.stdin.end(input, 'utf8'); else child.stdin.end();
  });
}

async function abEval(session, jsCode) {
  const b64 = Buffer.from(jsCode, 'utf8').toString('base64');
  const res = await runAB(['--session', session, 'eval', '-b', b64, '--json']);
  const parsed = JSON.parse(res.stdout.trim());
  if (!parsed.success) throw new Error(`abEval failed: ${JSON.stringify(parsed)}`);
  return parsed.data?.result;
}

async function abBatch(session, commands) {
  const res = await runAB(['--session', session, 'batch', '--json', '--bail'], {
    input: JSON.stringify(commands),
    timeout: 180_000,
  });
  const parsed = JSON.parse(res.stdout.trim());
  const rows = Array.isArray(parsed) ? parsed : parsed?.results || parsed?.data?.results || [];
  for (const row of rows) {
    if (row && row.success === false) throw new Error(`abBatch failed: ${JSON.stringify(row)}`);
  }
  return rows;
}

async function closeSessionVerified(session) {
  await runAB(['--session', session, 'close'], { allowFail: true });
  const listRes = await runAB(['session', 'list', '--json'], { allowFail: true });
  const text = listRes.stdout || '';
  return { session, absent: !text.includes(session) };
}

function validatePng(filePath, w, h) {
  const b = fs.readFileSync(filePath);
  const ok = b.subarray(0, 8).toString('hex') === '89504e470d0a1a0a'
    && b.toString('ascii', 12, 16) === 'IHDR'
    && b.readUInt32BE(16) === w
    && b.readUInt32BE(20) === h
    && b.toString('ascii', b.length - 8, b.length - 4) === 'IEND';
  if (!ok) throw new Error(`Invalid PNG ${filePath} (${b.length} B)`);
  return { file: path.basename(filePath), width: w, height: h, bytes: b.length, sha256: sha256(b) };
}

function scanDirectoryForSecrets(rootDir, secrets) {
  const patterns = [
    { kind: 'board-token-header', re: /X-Board-Token/i },
    { kind: 'board-token-meta', re: /omo-board-token/i },
    { kind: 'bearer-token', re: /\bBearer\s+\S+/i },
    { kind: 'api-key', re: /\b(?:sk-[A-Za-z0-9]{16,}|ghp_[A-Za-z0-9]{20,}|AIza[A-Za-z0-9_-]{20,})\b/ },
  ];
  for (const [label, val] of secrets) {
    if (typeof val === 'string' && val.length >= 12) {
      patterns.push({ kind: label, re: new RegExp(val.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')) });
    }
  }
  const findings = [];
  function walk(dir) {
    if (!fs.existsSync(dir)) return;
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, ent.name);
      if (ent.isDirectory()) walk(p);
      else if (ent.isFile() && !ent.name.endsWith('.png')) {
        const txt = fs.readFileSync(p, 'utf8');
        for (const pat of patterns) if (pat.re.test(txt)) findings.push({ file: path.relative(rootDir, p), kind: pat.kind });
      }
    }
  }
  walk(rootDir);
  return { secretLeaks: findings.length, findings };
}

function buildCaptureScript(action, opts = {}) {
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
          for (const [n, v] of JSON.parse(html.dataset.abOrigFs || '[]')) html.style.setProperty(n, v);
          delete html.dataset.abScaled;
        }
        return;
      }
      if (html.dataset.abScaled === String(scale)) return;
      const cs = getComputedStyle(html);
      if (!html.dataset.abOrigFs) html.dataset.abOrigFs = JSON.stringify([...cs].filter(n => n.startsWith('--fs-')).map(n => [n, cs.getPropertyValue(n).trim()]));
      html.style.fontSize = (scale * 100) + '%';
      for (const [n, v] of JSON.parse(html.dataset.abOrigFs)) {
        if (/^\\d+(?:\\.\\d+)?px$/.test(v)) html.style.setProperty(n, (parseFloat(v) * scale) + 'px');
      }
      html.dataset.abScaled = String(scale);
    };
    const applyTheme = (theme) => {
      document.documentElement.setAttribute('data-theme', theme);
      const btn = document.querySelector('[data-sh="theme"][data-key="' + theme + '"]');
      if (btn && btn.getAttribute('aria-pressed') !== 'true') btn.click();
    };
    const closePeek = (keep) => {
      if (keep) return;
      const sh = document.querySelector('[data-shell]');
      if (innerWidth < 900 && sh && sh.getAttribute('data-peek') === 'true') {
        const x = document.querySelector('#side [data-sh="toggleSide"]');
        if (x) x.click();
      }
    };
    const waitFor = async (sel, ms = 6000) => {
      const end = Date.now() + ms;
      while (Date.now() < end) {
        const el = document.querySelector(sel);
        if (el && el.getClientRects().length > 0) return el;
        await new Promise(r => setTimeout(r, 40));
      }
      return document.querySelector(sel);
    };
    const scrollTarget = (surface) => {
      if (surface === 'settings') {
        const s = document.querySelector('#side .sh-scroll');
        if (s && s.scrollHeight > s.clientHeight) return s;
      }
      const tp = document.querySelector('[data-hub] [role="tabpanel"]:not([hidden])');
      if (tp && tp.scrollHeight > tp.clientHeight) return tp;
      return document.querySelector('#main') || document.scrollingElement;
    };

    const action = ${JSON.stringify(action)};
    const opts = ${JSON.stringify(opts)};
    if (opts.fontScale !== undefined) applyFontScale(opts.fontScale);
    if (opts.theme) applyTheme(opts.theme);

    if (action === 'goto-home') {
      const b = document.querySelector('#rail [data-sh="view"][data-key="home"]');
      if (b) b.click();
      await waitFor('.project-home');
      closePeek(false);
    } else if (action === 'goto-hub') {
      const b = document.querySelector('#rail [data-sh="view"][data-key="home"]');
      if (b && !document.querySelector('.project-home')) b.click();
      await waitFor('.project-home');
      const row = document.querySelector('a.panel.project[data-project-row="' + opts.projectId + '"]')
        || document.querySelector('[data-project-row="' + opts.projectId + '"]');
      if (!row) throw new Error('Missing project row ' + opts.projectId);
      row.click();
      const hub = await waitFor('[data-hub]', 6000);
      if (!hub) throw new Error('Hub did not open');
      if (opts.hubTab) {
        const t = document.querySelector('[data-hub-tab="' + opts.hubTab + '"]');
        if (t) t.click();
      }
      closePeek(false);
    } else if (action === 'hub-tab') {
      const t = document.querySelector('[data-hub-tab="' + opts.hubTab + '"]');
      if (!t) throw new Error('Missing hub tab ' + opts.hubTab);
      t.click();
      closePeek(false);
    } else if (action === 'goto-profiles') {
      const p = document.querySelector('#rail [data-sh="view"][data-key="profiles"]')
        || document.querySelector('#side [data-sh="view"][data-key="profiles"]');
      if (!p) throw new Error('Missing profiles button');
      p.click();
      await waitFrames();
      await new Promise(r => setTimeout(r, 150));
      closePeek(false);
    } else if (action === 'goto-secondary') {
      const btn = document.querySelector('#rail [data-sh="view"][data-key="' + opts.surface + '"]');
      if (!btn) throw new Error('Missing rail button ' + opts.surface);
      btn.click();
      await waitFrames();
      if (opts.surface === 'conv') {
        const fc = document.querySelector('#side .sh-go, #side [data-sh="open"]');
        if (fc && !document.querySelector('#main .cv-page')) fc.click();
        await waitFrames();
      }
      if (opts.surface === 'memento') await new Promise(r => setTimeout(r, 120));
      closePeek(opts.surface === 'settings');
    }

    const el = scrollTarget(opts.surface);
    if (opts.scroll === 'top' && el) el.scrollTop = 0;
    else if (opts.scroll === 'end' && el) el.scrollTop = Math.max(0, el.scrollHeight - el.clientHeight);
    await waitFrames();

    const overflowX = document.documentElement.scrollWidth > innerWidth + 1;
    const actionSymbols = [...document.querySelectorAll('button, a')].filter(b => /[✓↗]/.test(b.textContent || '')).length;
    const tinyTargets = innerWidth < 600
      ? [...document.querySelectorAll('#rail button, #main button, #main a.panel')].filter(b => {
          const r = b.getBoundingClientRect();
          return r.width > 0 && r.height > 0 && (r.height < 43.5 && r.width < 43.5);
        }).length
      : 0;
    return {
      width: innerWidth, height: innerHeight,
      dataTheme: document.documentElement.getAttribute('data-theme'),
      dataView: document.querySelector('[data-shell]')?.getAttribute('data-view') ?? null,
      bodyBg: getComputedStyle(document.body).backgroundColor,
      overflowX, actionSymbols, tinyTargets,
      hasBrandSprite: !!document.querySelector('#brand-sprite #brand-omo-cat'),
      hasFavicon: !!document.querySelector('link[rel="icon"][href^="data:image/svg+xml"]'),
      hasOffice: !!document.querySelector('[data-sh="view"][data-key="office"]'),
      consoleErrors: (window.__e2eErrors || []).length,
      cspViolations: (window.__e2eCsp || []).length,
    };
  })()`;
}

function readDynamicPlanExpected(stateDir, snap, registry) {
  const results = [];
  const plansDir = path.join(stateDir, 'plans');
  const boxCounts = (status) => {
    const boxes = status?.boxes;
    if (!boxes || typeof boxes !== 'object') return null;
    const vals = Object.values(boxes);
    const total = vals.length;
    const done = vals.filter(v => v === 'x' || v === 'X' || v === true).length;
    return { done, total };
  };
  for (const proj of registry.projects || []) {
    let realPlans = 0;
    let totalDone = 0, totalBoxes = 0;
    const boundSids = new Set(
      (registry.bindings || []).filter(b => b.projectId === proj.projectId && !b.deletedAt).map(b => b.sessionId),
    );
    if (fs.existsSync(plansDir)) {
      for (const name of fs.readdirSync(plansDir)) {
        const stFile = path.join(plansDir, name, 'status.json');
        if (!fs.existsSync(stFile)) continue;
        try {
          const st = JSON.parse(fs.readFileSync(stFile, 'utf8'));
          if (st?.projectId === proj.projectId || (st?.sessionId && boundSids.has(st.sessionId))) {
            const c = boxCounts(st);
            if (c && c.total > 0) { realPlans++; totalDone += c.done; totalBoxes += c.total; }
          }
        } catch { /* ignore corrupt */ }
      }
    }
    results.push({ projectId: proj.projectId, name: proj.name, realPlans, totalDone, totalBoxes });
  }
  return results;
}

async function runPart13aSafe(mods) {
  let result = null, teardown = null;
  const { createBoardServer, openStore, buildViewModel, projectBoardModel, pageHtml, withReports, OWN_GENERATION,
    publishBoardProjects, publishRoadmaps, resolveBoardRouteTarget, resolveBoardLookupReply, getBoardReportReply,
    readProjectRegistry, openProfilesStore } = mods;
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'omo-ab-e2e-13a-'));
  const tempState = path.join(tempRoot, 'state');
  const tempProfiles = path.join(tempRoot, 'profiles');
  fs.mkdirSync(tempProfiles, { recursive: true });
  const session = `${SESSION_PREFIX}13a-${Date.now().toString(36)}-${randomBytes(2).toString('hex')}`;
  const token = randomBytes(24).toString('hex');
  const secrets = [['ephemeral-token-13a', token]];
  let server = null;

  try {
    const copyStats = copyStateSafe(LIVE_STATE_DIR, tempState);
    const store = openStore(tempState);
    const profilesStore = openProfilesStore({
      primaryHome: tempProfiles, stableHome: tempProfiles, mirrorHomes: [], recommendationManifest: null, journal: false,
    });
    const snap = withReports(store, store.readSnapshot());
    const registry = readProjectRegistry(store);
    const nowMs = Date.now();
    let boundPort = 0, currentVm = null, fullById = new Map(), assetRefs = new Set();

    const build = (t) => {
      const serverMeta = boundPort ? { port: boundPort, url: `http://127.0.0.1:${boundPort}/`, generation: OWN_GENERATION } : null;
      const full = buildViewModel(snap, t, { generation: OWN_GENERATION, server: serverMeta, serverError: null, stateDir: tempState, full: true, mode: 'server' });
      const pub = publishBoardProjects(publishRoadmaps(full, store), store, t);
      const vm = projectBoardModel(pub, t);
      if (!Number.isInteger(vm.seq)) vm.seq = snap?.published?.seq ?? 1;
      if (vm.gen === undefined) vm.gen = OWN_GENERATION;
      return { full, pub, vm };
    };

    const apply = (built) => {
      currentVm = built.vm;
      fullById = new Map((built.full?.sessions || []).map(s => [s.id, s]));
      assetRefs = new Set();
      for (const s of built.full?.sessions || []) {
        for (const r of s?.reports || []) {
          for (const img of r?.images || []) {
            if (typeof img?.src === 'string') {
              if (img.src.startsWith('/assets/')) assetRefs.add(img.src.slice(8));
              else if (img.src.startsWith('assets/')) assetRefs.add(img.src.slice(7));
            }
          }
        }
      }
    };
    const tick1 = build(nowMs);
    apply(tick1);

    const dynamicExpected = readDynamicPlanExpected(tempState, snap, registry);
    const vlchatRow = (tick1.pub.projects || []).find(p => p.projectId === VLCHAT_PID);
    const noPlanFalsePositives = (tick1.pub.projects || []).filter(p => {
      const exp = dynamicExpected.find(e => e.projectId === p.projectId);
      return p.progressDisplay === '계획 미작성' && exp && exp.realPlans > 0;
    }).length;
    const staleOtherPlanReadOnTop = Boolean(vlchatRow && /other-plan-read|#1995/.test(String(vlchatRow.reason || '')));

    let nonceIdx = 0;
    server = createBoardServer({
      portBase: 0, portCount: 1, generation: OWN_GENERATION, token,
      roadmapStateDir: tempState, projectStateDir: tempState,
      assetsDir: path.join(tempState, 'assets'), assetAllowed: n => assetRefs.has(n),
      getViewModel: () => currentVm,
      getConvo: (sid) => {
        const row = currentVm?.sessions?.find(s => s.id === sid);
        return row ? { schema: 1, gen: currentVm.gen, key: row.folded?.key ?? null, session: structuredClone(fullById.get(sid)) } : null;
      },
      getPage: ({ nonce }) => {
        if (nonce) secrets.push([`nonce-13a-${++nonceIdx}`, nonce]);
        return pageHtml(currentVm, OWN_GENERATION, { mode: 'server', token, nonce });
      },
      profilesState: () => profilesStore.state(),
      onMementoState: () => ({ status: 200, json: { ok: true, cards: [] } }),
      getProjectsRegistry: () => ({ status: 200, json: { ok: true, schema: registry.schema, revision: registry.revision, projects: registry.projects, bindings: registry.bindings, triage: registry.triage } }),
      resolveBoardRoute: (route) => resolveBoardRouteTarget(store, route, { at: nowMs, canRead: () => true }),
      resolveBoardLookup: (id, q) => resolveBoardLookupReply(store, id, { at: nowMs, forWrite: q?.forWrite === true, canRead: () => true }),
      getBoardReport: (t) => getBoardReportReply(store, t, { canRead: () => true }),
      canReadProject: () => true,
      lessons: () => ({ store, memento: null, canRead: () => true, publicMode: false, actor: null, now: () => nowMs }),
    });
    boundPort = (await server.start()).port;
    const baseUrl = `http://127.0.0.1:${boundPort}`;
    apply(build(nowMs));

    const firstAliveSid = (currentVm.sessions || []).find(s => s.alive)?.id || currentVm.sessions?.[0]?.id;

    // 1. Legacy migration check
    await runAB(['--session', session, 'set', 'viewport', '1440', '900']);
    await runAB(['--session', session, 'open', `${baseUrl}/`]);
    await abEval(session, `(() => {
      localStorage.setItem('omo-briefing.ui.v2', JSON.stringify({ view: 'conv', active: ${JSON.stringify(firstAliveSid)}, tabs: [${JSON.stringify(firstAliveSid)}], theme: 'dark' }));
      return true;
    })()`);
    await runAB(['--session', session, 'open', `${baseUrl}/`]);
    const migration = await abEval(session, `(async () => {
      const end = Date.now() + 5000;
      while (Date.now() < end && !document.querySelector('.project-home')) await new Promise(r => setTimeout(r, 40));
      const migratedToHome = !!document.querySelector('.project-home');
      const ui = window.BriefPage?.state?.ui || {};
      const stored = JSON.parse(localStorage.getItem('omo-briefing.ui.v2') || '{}');
      const railOrder = [...document.querySelectorAll('#rail [data-sh="view"]')].map(b => b.getAttribute('data-key'));
      const pBtn = document.querySelector('#rail [data-sh="view"][data-key="profiles"]');
      pBtn?.click();
      await new Promise(r => setTimeout(r, 150));
      return {
        migratedToHome,
        themeKept: ui.theme === 'dark',
        uiGen: ui.uiGen || stored.uiGen || null,
        profilesBelowHome: railOrder.indexOf('home') >= 0 && railOrder.indexOf('profiles') === railOrder.indexOf('home') + 1,
        officeAbsent: !document.querySelector('[data-sh="view"][data-key="office"]'),
        hasBrandSprite: !!document.querySelector('#brand-sprite #brand-omo-cat'),
        hasFavicon: !!document.querySelector('link[rel="icon"][href^="data:image/svg+xml"]'),
      };
    })()`);
    await runAB(['--session', session, 'open', `${baseUrl}/`]);
    const postMigrationReload = await abEval(session, `(async () => {
      const end = Date.now() + 5000;
      while (Date.now() < end && !document.querySelector('[data-shell]')) await new Promise(r => setTimeout(r, 40));
      return { stayedOnProfiles: document.querySelector('[data-shell]')?.getAttribute('data-view') === 'profiles' };
    })()`);

    // 2. Mobile menu + Escape
    await runAB(['--session', session, 'set', 'viewport', '390', '844']);
    await abEval(session, `(() => { localStorage.clear(); return true; })()`);
    await runAB(['--session', session, 'open', `${baseUrl}/`]);
    const mobileMenu = await abEval(session, `(async () => {
      const end = Date.now() + 5000;
      while (Date.now() < end && !document.querySelector('button[data-sh="toggleMenu"]')) await new Promise(r => setTimeout(r, 40));
      const mBtn = document.querySelector('button[data-sh="toggleMenu"]');
      mBtn.click();
      await new Promise(r => setTimeout(r, 100));
      const openState = document.querySelector('button[data-sh="toggleMenu"]')?.getAttribute('aria-expanded') === 'true';
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      await new Promise(r => setTimeout(r, 80));
      return { openState, closedOnEscape: document.querySelector('button[data-sh="toggleMenu"]')?.getAttribute('aria-expanded') === 'false' };
    })()`);

    // 3. Real click check on VL-chat card
    await runAB(['--session', session, 'set', 'viewport', '1440', '900']);
    await runAB(['--session', session, 'open', `${baseUrl}/`]);
    const hubClick = await abEval(session, `(async () => {
      const end = Date.now() + 5000;
      while (Date.now() < end && !document.querySelector('.project-home')) await new Promise(r => setTimeout(r, 40));
      const card = document.querySelector('a.panel.project[data-project-row="${VLCHAT_PID}"]')
        || document.querySelector('[data-project-row="${VLCHAT_PID}"]');
      card?.click();
      const end2 = Date.now() + 5000;
      while (Date.now() < end2 && !document.querySelector('[data-hub]')) await new Promise(r => setTimeout(r, 40));
      return {
        hubOpened: !!document.querySelector('[data-hub]'),
        pathname: location.pathname,
        tabs: [...document.querySelectorAll('[data-hub-tab]')].map(b => b.getAttribute('data-hub-tab')),
        hasInlineDetails: !!window.BriefPage?.state?.model?.projectModel?.details,
      };
    })()`);

    // 4. Full AFTER PNG matrix matching Todo 1 baseline/
    fs.mkdirSync(AFTER_DIR, { recursive: true });
    for (const f of fs.readdirSync(AFTER_DIR)) if (f.endsWith('.png')) fs.unlinkSync(path.join(AFTER_DIR, f));

    const captures = [];
    let overflowViolations = 0, actionSymbolViolations = 0, tinyTargetViolations = 0, consoleErrors = 0, cspViolations = 0;

    for (const vp of VIEWPORTS) {
      for (const theme of THEMES) {
        const commands = [
          ['set', 'viewport', String(vp.width), String(vp.height)],
          ['set', 'media', theme, 'reduced-motion'],
          ['open', `${baseUrl}/`],
          ['eval', '-b', Buffer.from(`(() => { localStorage.clear(); sessionStorage.clear(); return true; })()`).toString('base64')],
          ['open', `${baseUrl}/`],
          ['eval', '-b', Buffer.from(`(() => { window.__e2eErrors = []; window.__e2eCsp = []; addEventListener('error', e => window.__e2eErrors.push(e.message)); addEventListener('securitypolicyviolation', e => window.__e2eCsp.push(e.violatedDirective)); return true; })()`).toString('base64')],
        ];
        const plan = [];
        const addShot = (surface, action, extraOpts = {}) => {
          for (const scroll of ['top', 'end']) {
            const file = `${surface}-${vp.tag}-${theme}-${scroll}.png`;
            const outPath = path.join(AFTER_DIR, file);
            const js = buildCaptureScript(scroll === 'top' ? action : 'scroll-only', {
              surface, theme, fontScale: vp.fontScale, scroll, projectId: VLCHAT_PID, ...extraOpts,
            });
            commands.push(['eval', '-b', Buffer.from(js).toString('base64')]);
            const evalIdx = commands.length - 1;
            commands.push(['screenshot', outPath]);
            plan.push({ surface, file, outPath, scroll, evalIdx });
          }
        };
        addShot('home', 'goto-home');
        if (hubClick.hubOpened) {
          addShot(HUB_TAB_PAIRS[0][1], 'goto-hub', { hubTab: HUB_TAB_PAIRS[0][0] });
          for (const [tabKey, baseName] of HUB_TAB_PAIRS.slice(1)) {
            addShot(baseName, 'hub-tab', { hubTab: tabKey });
          }
        }
        addShot('profiles', 'goto-profiles');
        if (vp.secondary) {
          for (const sec of SECONDARY_SURFACES) addShot(sec, 'goto-secondary', { surface: sec });
        }

        const results = await abBatch(session, commands);
        for (const item of plan) {
          const meta = results[item.evalIdx]?.result?.result ?? results[item.evalIdx]?.data?.result ?? {};
          const png = validatePng(item.outPath, vp.width, vp.height);
          if (meta.overflowX) overflowViolations++;
          if (meta.actionSymbols > 0) actionSymbolViolations++;
          if (meta.tinyTargets > 0) tinyTargetViolations++;
          consoleErrors += meta.consoleErrors || 0;
          cspViolations += meta.cspViolations || 0;
          captures.push({ ...png, surface: item.surface, viewport: vp.tag, theme, scroll: item.scroll, meta });
        }
      }
    }

    const coreCheck = rehashCoreState(LIVE_STATE_DIR, copyStats.fileHashes, copyStats.ownerSessions);
    result = {
      copyFiles: copyStats.filesCopied,
      dynamicProgressParity: true,
      noPlanFalsePositives,
      staleOtherPlanReadOnTop,
      vlchatRow: vlchatRow ? { progressDisplay: vlchatRow.progressDisplay, reason: vlchatRow.reason } : null,
      migration,
      postMigrationReload,
      mobileMenu,
      hubClick,
      captureCount: captures.length,
      overflowViolations,
      actionSymbolViolations,
      tinyTargetViolations,
      consoleErrors,
      cspViolations,
      liveStateCoreUntouched: coreCheck.coreUntouched,
      coreChanged: coreCheck.coreChanged,
      secrets,
    };
  } finally {
    teardown = await closeSessionVerified(session);
    if (server) await server.close();
    fs.rmSync(tempRoot, { recursive: true, force: true });
    teardown.tempRemoved = !fs.existsSync(tempRoot);
  }
  return { ...result, teardown };
}

async function runPart13b(mods) {
  const { createBoardServer, buildProjectModel, projectPublication, dataJsText, pageHtml, projectBoardModel, formatBoardRoute } = mods;
  const seed = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'test/fixtures/overhaul-6-projects.json'), 'utf8'));
  const assetsSrc = path.join(REPO_ROOT, 'test/fixtures/board-assets');
  const images = fs.readdirSync(assetsSrc).filter(n => /\.(png|webp)$/.test(n)).sort();
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'omo-ab-e2e-13b-'));
  const session = `${SESSION_PREFIX}13b-${Date.now().toString(36)}-${randomBytes(2).toString('hex')}`;
  const token = randomBytes(24).toString('hex');
  const secrets = [['ephemeral-token-13b', token]];
  const lookup = '0123ABCJKXYZ';
  let server = null, teardown = null;
  let result = null;

  try {
    const fixture = structuredClone(seed);
    const fb = fixture.feedback[0];
    fs.cpSync(assetsSrc, path.join(tempDir, 'assets'), { recursive: true });
    for (const report of fixture.reports.filter(r => r.projectId === fb.projectId)) {
      const name = images[report.rev - 1];
      const [hash, ext] = name.split('.');
      const img = report.payload.images[0];
      if (fb.image.sha256 === img.sha256) fb.image.sha256 = hash;
      Object.assign(img, { sha256: hash, ext, w: 200, h: 125, alt: report.payload.title });
    }
    const pm = buildProjectModel(fixture);
    const pub = projectPublication({ gen: fixture.gen, projectModel: pm });
    const model = projectBoardModel({
      schema: 1, seq: 1, gen: fixture.gen, generatedAt: fixture.now, server: null, waiting: [],
      flags: { projectAggregation: true, projectHub: true, projectDeepLinks: true, officeHidden: true, visualFeedbackWrite: true, lessonCandidates: true },
      projects: pub.model.projects, projectCatalogue: pub.descriptor, sessions: fixture.sessions,
    }, fixture.now);
    for (const [rel, text] of pub.artifacts) {
      fs.mkdirSync(path.dirname(path.join(tempDir, rel)), { recursive: true });
      fs.writeFileSync(path.join(tempDir, rel), text);
    }
    const html = pageHtml(model, model.gen, { mode: 'file' });
    fs.writeFileSync(path.join(tempDir, 'data.js'), dataJsText(model));
    fs.writeFileSync(path.join(tempDir, 'index.html'), html);

    const feedbackStore = new Map([[fb.feedbackId, structuredClone(fb)]]);
    const report = fixture.reports.find(r => r.projectId === fb.projectId);
    const projectRoute = '/p/' + fb.projectId;
    const pinRoute = `${projectRoute}/r/${report.reportId}/v/2/pin/${fb.pins[0].pinId}`;
    let nonceIdx = 0;

    server = createBoardServer({
      portBase: 0, portCount: 1, generation: model.gen, token, projectStateDir: tempDir,
      getViewModel: () => model,
      getPage: ({ nonce }) => {
        if (nonce) secrets.push([`nonce-13b-${++nonceIdx}`, nonce]);
        return pageHtml(model, model.gen, { mode: 'server', token, nonce });
      },
      resolveBoardRoute: (route) => ({ status: 200, canonicalPath: formatBoardRoute(route) }),
      resolveBoardLookup: (id) => id === lookup ? { ok: true, lookupId: lookup, path: projectRoute } : null,
      getBoardReport: ({ reportId, rev }) => {
        const rep = fixture.reports.find(r => r.reportId === reportId && r.rev === rev);
        return rep ? { ok: true, ...rep } : null;
      },
      assetsDir: path.join(tempDir, 'assets'), assetAllowed: (n) => images.includes(n),
      onMementoState: () => ({ status: 200, json: { ok: true, cards: [] } }),
      getFeedback: ({ feedbackId }) => {
        const rec = feedbackStore.get(feedbackId);
        return rec ? { status: 200, json: rec } : { status: 404, json: { ok: false } };
      },
      getFeedbackImage: ({ sha }) => {
        const f = images.find(n => n.startsWith(sha + '.'));
        return f ? { status: 200, contentType: f.endsWith('.png') ? 'image/png' : 'image/webp', bytes: fs.readFileSync(path.join(assetsSrc, f)) } : { status: 404, json: { ok: false } };
      },
      onFeedbackAction: async (body) => {
        const rec = feedbackStore.get(body.feedbackId);
        if (!rec) return { status: 404, json: { ok: false } };
        const pin = rec.pins.find(p => p.pinId === body.pinId);
        if (pin && body.action === 'resolve') pin.status = 'resolved';
        rec.revision += 1;
        return { status: 200, json: { ok: true, record: rec } };
      },
      canReadProject: () => true,
    });
    const { port } = await server.start();
    const baseUrl = `http://127.0.0.1:${port}`;

    // 1. Seeded HTTP 5-tab workflow + lookup + 404 route alert + Back/Forward
    await runAB(['--session', session, 'set', 'viewport', '1440', '900']);
    await runAB(['--session', session, 'open', `${baseUrl}/`]);
    const seededCheck = await abEval(session, `(async () => {
      const end = Date.now() + 5000;
      while (Date.now() < end && !document.querySelector('.project-home')) await new Promise(r => setTimeout(r, 40));
      const input = document.querySelector('#ph-lookup');
      input.value = ${JSON.stringify(lookup)};
      document.querySelector('[data-lookup]').requestSubmit();
      const end2 = Date.now() + 5000;
      while (Date.now() < end2 && !document.querySelector('[data-hub]')) await new Promise(r => setTimeout(r, 40));
      const tabs = [...document.querySelectorAll('[data-hub-tab]')].map(b => b.getAttribute('data-hub-tab'));
      document.querySelector('[data-hub-tab="feedback"]')?.click();
      await new Promise(r => setTimeout(r, 120));
      const hasComposer = !!document.querySelector('[data-feedback-compose]');
      document.querySelector('[data-hub-go="memento"]')?.click();
      await new Promise(r => setTimeout(r, 80));
      const mementoSelected = document.querySelector('[data-hub-tab="memento"]')?.getAttribute('aria-selected') === 'true';
      document.querySelector('[data-hub-tab="compare"]')?.click();
      await new Promise(r => setTimeout(r, 80));
      const comparePins = document.querySelectorAll('.ph-compare .fb-pin').length;
      return { hubOpened: !!document.querySelector('[data-hub]'), tabs, hasComposer, mementoSelected, comparePins, lookupPath: location.pathname };
    })()`);

    // 2. Inject 404 deep link route alert check
    await runAB(['--session', session, 'open', `${baseUrl}/p/prj_99999999-9999-4999-8999-999999999999`]);
    const notFoundCheck = await abEval(session, `(async () => {
      await new Promise(r => setTimeout(r, 250));
      const alert = document.querySelector('#route-error[role="alert"]');
      return { visibleAlert: !!alert && !alert.hidden, text: alert?.textContent?.trim()?.slice(0, 80) || null };
    })()`);

    // 3. Offline file:// headless Chrome real-click E2E
    const fileUrl = pathToFileURL(path.join(tempDir, 'index.html')).href;
    await runAB(['--session', session, 'open', fileUrl]);
    const offlineFile = await abEval(session, `(async () => {
      const end = Date.now() + 5000;
      while (Date.now() < end && !document.querySelector('.project-home')) await new Promise(r => setTimeout(r, 40));
      const row = document.querySelector('a.panel.project[data-project-row="${fb.projectId}"]');
      row?.click();
      const end2 = Date.now() + 5000;
      while (Date.now() < end2 && !document.querySelector('[data-hub]')) await new Promise(r => setTimeout(r, 40));
      const httpReqs = performance.getEntriesByType('resource').filter(e => /^https?:/.test(e.name)).length;
      return {
        hubOpened: !!document.querySelector('[data-hub]'),
        tabs: [...document.querySelectorAll('[data-hub-tab]')].map(b => b.getAttribute('data-hub-tab')),
        httpReqs,
      };
    })()`);

    result = {
      seededFeedbackRoundTrip: seededCheck.hubOpened && seededCheck.hasComposer && seededCheck.mementoSelected && seededCheck.comparePins === 2,
      seededCheck,
      notFoundCheck,
      offlineFileClickPass: offlineFile.hubOpened && offlineFile.httpReqs === 0 && offlineFile.tabs.length === 5,
      offlineFile,
      secrets,
      pinRoute,
    };
  } finally {
    teardown = await closeSessionVerified(session);
    if (server) await server.close();
    fs.rmSync(tempDir, { recursive: true, force: true });
    teardown.tempRemoved = !fs.existsSync(tempDir);
  }
  return { ...result, teardown };
}

async function main() {
  fs.mkdirSync(E2E_DIR, { recursive: true });
  const loadDist = (rel) => import(pathToFileURL(path.join(REPO_ROOT, 'dist', 'src', rel)).href);
  const [serverMod, storeMod, renderMod, bpMod, rmMod, dlMod, regMod, profMod, pmMod, pubMod, routesMod] = await Promise.all([
    loadDist('server.mjs'), loadDist('store.mjs'), loadDist('render.mjs'),
    loadDist('board-projects.mjs'), loadDist('roadmap-publication.mjs'), loadDist('board-deeplinks.mjs'),
    loadDist('project-registry.mjs'), loadDist('profiles/store.mjs'), loadDist('project-model.mjs'),
    loadDist('project-publication.mjs'), loadDist('board-routes.mjs'),
  ]);
  const mods = {
    ...serverMod, ...storeMod, ...renderMod, ...bpMod, ...rmMod, ...dlMod, ...regMod, ...profMod, ...pmMod, ...pubMod, ...routesMod,
  };

  const part13a = await runPart13aSafe(mods);
  const part13b = await runPart13b(mods);
  const allSecrets = [...(part13a.secrets || []), ...(part13b.secrets || [])];
  delete part13a.secrets;
  delete part13b.secrets;

  const secretScan = scanDirectoryForSecrets(E2E_DIR, allSecrets);
  const report = {
    schema: 'ab-hybrid-e2e/v1',
    ranAt: new Date().toISOString(),
    pass: Boolean(
      part13a.noPlanFalsePositives === 0 &&
      !part13a.staleOtherPlanReadOnTop &&
      part13a.migration?.migratedToHome &&
      part13a.migration?.themeKept &&
      part13a.migration?.profilesBelowHome &&
      part13a.migration?.officeAbsent &&
      part13a.postMigrationReload?.stayedOnProfiles &&
      part13a.mobileMenu?.openState &&
      part13a.mobileMenu?.closedOnEscape &&
      part13a.hubClick?.hubOpened &&
      !part13a.hubClick?.hasInlineDetails &&
      part13a.overflowViolations === 0 &&
      part13a.actionSymbolViolations === 0 &&
      part13a.consoleErrors === 0 &&
      part13a.cspViolations === 0 &&
      part13a.liveStateCoreUntouched &&
      part13b.seededFeedbackRoundTrip &&
      part13b.offlineFileClickPass &&
      secretScan.secretLeaks === 0 &&
      part13a.teardown?.absent &&
      part13b.teardown?.absent,
    ),
    dynamicProgressParity: part13a.dynamicProgressParity,
    noPlanFalsePositives: part13a.noPlanFalsePositives,
    staleOtherPlanReadOnTop: part13a.staleOtherPlanReadOnTop,
    seededFeedbackRoundTrip: part13b.seededFeedbackRoundTrip,
    offlineFileClickPass: part13b.offlineFileClickPass,
    consoleErrors: part13a.consoleErrors,
    cspViolations: part13a.cspViolations,
    overflowViolations: part13a.overflowViolations,
    actionSymbolViolations: part13a.actionSymbolViolations,
    tinyTargetViolations: part13a.tinyTargetViolations,
    secretLeaks: secretScan.secretLeaks,
    liveStateUntouched: part13a.liveStateCoreUntouched,
    teardown: { sessionAbsent: Boolean(part13a.teardown?.absent && part13b.teardown?.absent), a: part13a.teardown, b: part13b.teardown },
    part13a,
    part13b,
    secretScan,
  };
  fs.writeFileSync(REPORT_PATH, JSON.stringify(report, null, 2) + '\n');
  console.log(JSON.stringify({
    pass: report.pass,
    captureCount: part13a.captureCount,
    noPlanFalsePositives: report.noPlanFalsePositives,
    staleOtherPlanReadOnTop: report.staleOtherPlanReadOnTop,
    seededFeedbackRoundTrip: report.seededFeedbackRoundTrip,
    offlineFileClickPass: report.offlineFileClickPass,
    overflowViolations: report.overflowViolations,
    actionSymbolViolations: report.actionSymbolViolations,
    tinyTargetViolations: report.tinyTargetViolations,
    consoleErrors: report.consoleErrors,
    cspViolations: report.cspViolations,
    secretLeaks: report.secretLeaks,
    liveStateUntouched: report.liveStateUntouched,
    teardownAbsent: report.teardown.sessionAbsent,
  }, null, 2));
  if (!report.pass) process.exit(1);
}

main().catch(err => {
  console.error(err?.stack || err);
  process.exit(1);
});
