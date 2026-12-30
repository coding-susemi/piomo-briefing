// Isolated dist server boot, headless agent-browser capture matrix, PNG validation,
// and secret scanning for the direction-hub BEFORE baseline harness.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { scanDirectoryForSecrets, validateCaptureDom, validateCaptureMatrix, validatePng } from './qa-direction-hub-png.mjs';

export { scanDirectoryForSecrets, validateCaptureDom, validateCaptureMatrix, validatePng };

export const VIEW_MARKERS = {
  home: '.project-home',
  project: '[data-hub]',
  inbox: '#side .sh-pt, #side .sh-empty, #side .sh-ib',
  conv: '#main .cv-page, #main .cv, #side [data-sh="open"], #side .sh-row, #side .sh-empty',
  archive: '#side .sh-back, #side .sh-row, #side .sh-empty',
  profiles: '#main .pf, #main [data-pf], #main h1',
};

export function runAgentBrowser(abCmd, args, opts = {}) {
  const { input = undefined, allowFail = false, timeout = 120_000 } = opts;
  return new Promise((resolve, reject) => {
    const child = spawn('cmd.exe', ['/d', '/c', abCmd, ...args], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '', stderr = '', settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill();
      reject(new Error(`agent-browser ${args.join(' ')} timed out after ${timeout}ms`));
    }, timeout);
    timer.unref();
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (c) => { stdout += c; });
    child.stderr.on('data', (c) => { stderr += c; });
    child.on('error', (err) => { if (!settled) { settled = true; clearTimeout(timer); reject(err); } });
    child.on('close', (status) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (!allowFail && status !== 0) reject(new Error(`agent-browser ${args.join(' ')} failed (${status}): ${(stderr || stdout).slice(0, 600)}`));
      else resolve({ status, stdout, stderr });
    });
    if (input !== undefined) child.stdin.end(input, 'utf8');
    else child.stdin.end();
  });
}

export function verifyPortClosed(port) {
  return new Promise((resolve) => {
    const sock = net.createConnection({ host: '127.0.0.1', port });
    const done = (closed) => { sock.destroy(); resolve(closed); };
    sock.setTimeout(1500, () => done(true));
    sock.on('error', () => done(true));
    sock.on('connect', () => done(false));
  });
}

export function buildNavScript(view, opts) {
  return `(async () => {
    const waitFrames = async () => { await document.fonts.ready; await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))); };
    const waitFor = async (sel, ms = 6000) => {
      const end = Date.now() + ms;
      while (Date.now() < end) { const el = document.querySelector(sel); if (el && el.getClientRects().length > 0) return el; await new Promise((r) => setTimeout(r, 40)); }
      return document.querySelector(sel);
    };
    const applyFontScale = (scale) => {
      const html = document.documentElement;
      if (scale === 1) {
        if (html.dataset.dhScaled) { html.style.fontSize = ''; for (const [n, v] of JSON.parse(html.dataset.dhOrigFs || '[]')) html.style.setProperty(n, v); delete html.dataset.dhScaled; }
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
    const clickView = (key) => { const btn = document.querySelector('#rail [data-sh="view"][data-key="' + key + '"]'); if (!btn) throw new Error('Missing rail view button: ' + key); btn.click(); };
    const closePeek = () => { const sh = document.querySelector('[data-shell]'); if (innerWidth < 900 && sh?.getAttribute('data-peek') === 'true') document.querySelector('#side [data-sh="toggleSide"]')?.click(); };
    const view = ${JSON.stringify(view)}; const opts = ${JSON.stringify(opts)};
    await waitFor('[data-shell]', 6000); applyFontScale(opts.fontScale); ensureTheme(opts.theme);
    if (view === 'home') { clickView('home'); await waitFor('.project-home'); }
    else if (view === 'project') {
      if (!document.querySelector('[data-project-row] button[data-board-path]')) { clickView('home'); await waitFor('.project-home'); }
      const btn = document.querySelector('[data-project-row] button[data-board-path]') || document.querySelector('.sh-proj-link[data-board-path]');
      if (!btn) throw new Error('No project row button available');
      btn.click(); await waitFor('[data-hub]');
    } else if (view === 'inbox') { clickView('inbox'); await waitFor('#side .sh-pt, #side .sh-empty, #side .sh-ib'); }
    else if (view === 'conv') {
      clickView('conv'); await waitFor('#side [data-sh="open"], #side .sh-row, #side .sh-empty');
      if (!document.querySelector('#main .cv-page')) { const first = document.querySelector('#side [data-sh="open"], #side .sh-row'); if (first) first.click(); await waitFor('#main .cv-page, #main .cv', 3000); }
      closePeek();
    } else if (view === 'archive') { clickView('archive'); await waitFor('#side .sh-back, #side .sh-row, #side .sh-empty'); }
    else if (view === 'profiles') { clickView('profiles'); await waitFor('#main .pf, #main [data-pf], #main h1', 6000); closePeek(); }
    const main = document.querySelector('#main'); if (main) main.scrollTop = 0;
    const sideScroll = document.querySelector('#side .sh-scroll'); if (sideScroll) sideScroll.scrollTop = 0;
    await waitFrames();
    const sh = document.querySelector('[data-shell]');
    const markerSel = ${JSON.stringify(VIEW_MARKERS[view] || '[data-shell]')};
    const markerEls = [...document.querySelectorAll(markerSel)];
    const visMarker = markerEls.find((el) => el.getClientRects().length > 0 && (el.innerText || el.textContent || '').trim().length > 0)
      || markerEls.find((el) => el.getClientRects().length > 0) || null;
    return {
      width: innerWidth, height: innerHeight, dpr: devicePixelRatio,
      mediaTheme: matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light',
      dataTheme: document.documentElement.getAttribute('data-theme'),
      bodyBg: getComputedStyle(document.body).backgroundColor,
      bodyFontSize: getComputedStyle(document.body).fontSize,
      htmlDataView: document.documentElement.dataset.view ?? null,
      dataView: sh?.getAttribute('data-view') ?? null, dataSide: sh?.getAttribute('data-side') ?? null, dataPeek: sh?.getAttribute('data-peek') ?? null,
      viewMarkerSelector: markerSel, viewMarkerMatched: Boolean(visMarker),
      viewMarkerTextLen: visMarker ? (visMarker.innerText || visMarker.textContent || '').trim().length : 0,
      pathname: location.pathname, visibleTextLen: (document.body.innerText || '').trim().length,
      heading: (main?.querySelector('h1')?.textContent || document.querySelector('#side [data-sh-part="title"]')?.textContent || '').trim().slice(0, 80),
      hasPageError: Boolean(document.querySelector('#page-error')), overflowX: document.documentElement.scrollWidth > innerWidth,
    };
  })()`;
}

export async function bootIsolatedServer(cfg) {
  const loadDist = (rel) => import(pathToFileURL(path.join(cfg.repoRoot, 'dist', 'src', rel)).href);
  const [
    { createBoardServer }, { openStore }, { buildViewModel, projectBoardModel, pageHtml, withReports, OWN_GENERATION },
    { publishBoardProjects }, { publishRoadmaps }, { resolveBoardRouteTarget, resolveBoardLookupReply, getBoardReportReply },
    { readProjectRegistry }, { openProfilesStore },
  ] = await Promise.all([
    loadDist('server.mjs'), loadDist('store.mjs'), loadDist('render.mjs'), loadDist('board-projects.mjs'),
    loadDist('roadmap-publication.mjs'), loadDist('board-deeplinks.mjs'), loadDist('project-registry.mjs'), loadDist('profiles/store.mjs'),
  ]);
  const store = openStore(cfg.tempStateDir);
  const profilesStore = openProfilesStore({ primaryHome: cfg.tempProfilesHome, stableHome: cfg.tempProfilesHome, mirrorHomes: [], recommendationManifest: null, journal: false });
  const snap = withReports(store, store.readSnapshot());
  const registry = readProjectRegistry(store);
  const fixedT0 = Date.now(), seenNonces = new Set();
  let boundPort = 0, currentVm = null, fullById = new Map(), assetRefs = new Set();
  const buildModel = () => {
    const serverMeta = boundPort ? { port: boundPort, url: `http://127.0.0.1:${boundPort}/`, generation: OWN_GENERATION } : null;
    const full = buildViewModel(snap, fixedT0, { generation: OWN_GENERATION, server: serverMeta, serverError: null, stateDir: cfg.tempStateDir, full: true, mode: 'server' });
    const vm = projectBoardModel(publishBoardProjects(publishRoadmaps(full, store), store, fixedT0), fixedT0);
    if (!Number.isInteger(vm.seq)) vm.seq = snap?.published?.seq ?? 1;
    if (vm.gen === undefined) vm.gen = OWN_GENERATION;
    currentVm = vm;
    const cards = Array.isArray(full?.sessions) ? full.sessions : [];
    fullById = new Map(cards.map((s) => [s.id, s]));
    assetRefs = new Set(cards.flatMap((s) => (s?.reports || []).flatMap((r) => (r?.images || [])
      .map((im) => (typeof im?.src === 'string' ? im.src.replace(/^\/?assets\//, '') : '')).filter(Boolean))));
  };
  buildModel();
  const server = createBoardServer({
    portBase: 0, portCount: 1, generation: OWN_GENERATION, token: cfg.token,
    roadmapStateDir: cfg.tempStateDir, projectStateDir: cfg.tempStateDir, assetsDir: path.join(cfg.tempStateDir, 'assets'),
    assetAllowed: (name) => assetRefs.has(name),
    getViewModel: () => currentVm,
    getConvo: (sid) => {
      const row = currentVm?.sessions?.find((s) => s.id === sid);
      return row ? { schema: 1, gen: currentVm.gen, key: row.folded?.key ?? null, session: structuredClone(fullById.get(sid)) } : null;
    },
    getPage: ({ nonce }) => { if (nonce) seenNonces.add(nonce); return pageHtml(currentVm, OWN_GENERATION, { mode: 'server', token: cfg.token, nonce }); },
    profilesState: () => profilesStore.state(),
    onMementoState: () => ({ status: 200, json: { ok: true, cards: [] } }),
    getProjectsRegistry: () => ({ status: 200, json: { ok: true, schema: registry.schema, revision: registry.revision, projects: registry.projects, bindings: registry.bindings, triage: registry.triage } }),
    resolveBoardRoute: (route) => resolveBoardRouteTarget(store, route, { at: fixedT0, canRead: () => true }),
    resolveBoardLookup: (id, q) => resolveBoardLookupReply(store, id, { at: fixedT0, forWrite: q?.forWrite === true, canRead: () => true }),
    getBoardReport: (target) => getBoardReportReply(store, target, { canRead: () => true }),
    canReadProject: () => true,
    lessons: () => ({ store, memento: null, canRead: () => true, publicMode: false, actor: null, now: () => fixedT0 }),
  });
  const started = await server.start();
  boundPort = started.port;
  buildModel();
  return { server, port: boundPort, baseUrl: `http://127.0.0.1:${boundPort}`, ownGeneration: OWN_GENERATION, seenNonces };
}

export async function captureBaselineMatrix(ctx) {
  await runAgentBrowser(ctx.abCmd, ['--session', ctx.sessionId, 'open', `${ctx.baseUrl}/`]);
  const captures = [];
  const seenHashes = new Map();
  const themeBgs = { light: new Set(), dark: new Set() };
  for (const vp of ctx.viewports) {
    for (const theme of vp.themes) {
      const seedJs = `(() => { localStorage.clear(); sessionStorage.clear(); localStorage.setItem('omo-briefing.ui.v2', JSON.stringify({ theme: ${JSON.stringify(theme)}, uiGen: 'ab-hybrid-v1' })); return true; })()`;
      const commands = [
        ['set', 'viewport', String(vp.width), String(vp.height)],
        ['set', 'media', theme, 'reduced-motion'],
        ['open', `${ctx.baseUrl}/`],
        ['eval', '-b', Buffer.from(seedJs).toString('base64')],
        ['open', `${ctx.baseUrl}/`],
      ];
      const plan = [];
      for (const view of ctx.views) {
        const file = `${view}-${vp.tag}-${theme}.png`;
        const outPath = path.join(ctx.baselineDir, file);
        commands.push(['eval', '-b', Buffer.from(buildNavScript(view, { theme, fontScale: vp.fontScale })).toString('base64')]);
        const evalIdx = commands.length - 1;
        commands.push(['screenshot', outPath]);
        plan.push({ view, file, outPath, evalIdx });
      }
      const batchRes = await runAgentBrowser(ctx.abCmd, ['--session', ctx.sessionId, 'batch', '--json', '--bail'], { input: JSON.stringify(commands), timeout: 180_000 });
      const parsed = JSON.parse(batchRes.stdout.trim());
      const rows = Array.isArray(parsed) ? parsed : parsed?.results || parsed?.data?.results || [];
      for (const row of rows) if (row && row.success === false) throw new Error(`batch failed: ${JSON.stringify(row)}`);
      for (const item of plan) {
        const meta = rows[item.evalIdx]?.result?.result ?? rows[item.evalIdx]?.data?.result ?? null;
        if (!fs.existsSync(item.outPath)) throw Object.assign(new Error(`CAPTURE_MISSING_FILE: ${item.outPath}`), { code: 'CAPTURE_MISSING_FILE' });
        const png = validatePng(item.outPath, { ...vp, minBytes: 2048, minUniqueColors: 4, minVariance: 0 });
        validateCaptureDom(meta, { view: item.view, theme, fontScale: vp.fontScale, file: item.file });
        if (seenHashes.has(png.sha256)) {
          throw Object.assign(new Error(`CAPTURE_DUPLICATE_SHA256: ${item.file} duplicates ${seenHashes.get(png.sha256)} (${png.sha256})`), { code: 'CAPTURE_DUPLICATE_SHA256' });
        }
        seenHashes.set(png.sha256, item.file);
        if (meta?.bodyBg) themeBgs[theme].add(meta.bodyBg);
        captures.push({ view: item.view, viewportTag: vp.tag, viewport: { width: vp.width, height: vp.height }, fontScale: vp.fontScale, theme, ...png, dom: meta });
      }
      ctx.log(`captured ${vp.tag} ${theme}: ${ctx.views.length} views`);
    }
  }
  validateCaptureMatrix(captures, { viewports: ctx.viewports, views: ctx.views });
  const lightBgs = [...themeBgs.light], darkBgs = [...themeBgs.dark];
  if (!lightBgs.length || !darkBgs.length || lightBgs.every((b) => darkBgs.includes(b))) {
    throw new Error(`Light/dark backgrounds did not diverge: light=${lightBgs} dark=${darkBgs}`);
  }
  return { captures, paintedBackgrounds: { light: lightBgs, dark: darkBgs } };
}
