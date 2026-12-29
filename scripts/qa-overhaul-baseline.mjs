#!/usr/bin/env node
import '../test/helpers/refuse-live-writes.mjs';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { isPidAlive, launch, listProfilePids, watchCsp } from './cdp.mjs';
import { pageHtml } from '../src/render.mjs';

// node scripts/qa-overhaul-baseline.mjs --out <fresh-directory>
// No board server: exercise the shipping, read-only file transport with the committed VM.
const root = fileURLToPath(new URL('../', import.meta.url));
const seed = 'test/fixtures/view-model-board.json';
const viewports = [[390, 844, 1], [1024, 768, 1], [1440, 900, 1], [360, 800, 1.3]];
const cases = [
  ['Home', 'overview', 'home', '#main .overview'],
  ['Convo', 'first-session-overview', 'conv', '#main .cv-page[data-sub="ov"]'],
  ['Plans', 'roadmap-index-legacy', 'plans', '#main .rm-legacy'],
  ['Memento', 'offline', 'memento', '#main #memento-cards'],
  ['Rail', 'inbox-open', 'inbox', '#side .sh-scroll'],
];
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8', timeout: 5000, windowsHide: true }).trim();

function revision() {
  const head = git('rev-parse', 'HEAD');
  if (git('status', '--porcelain', '--untracked-files=normal', '--',
    'src/page', 'src/render.mjs', 'assets/icons/lucide', seed, 'test/fixtures/board-assets')) {
    throw new Error('BEFORE requires unmodified shipping UI and fixture files');
  }
  return head;
}

function destination() {
  const { values: { out, port } } = parseArgs({ options: { out: { type: 'string' }, port: { type: 'string' } } });
  // Validate even though file:// never binds a port. Never silently accept a live-server override.
  if (port !== undefined && !/^4740[0-9]$/.test(port)) throw new Error('PORT_REFUSED: only 47400..47409 reserved for QA');
  if (!out?.trim()) throw new Error('usage: node scripts/qa-overhaul-baseline.mjs --out <fresh-directory>');
  const dir = path.resolve(out);
  fs.mkdirSync(dir, { recursive: true }); // guarded, including junctions, before Chrome or scratch creation
  if (fs.readdirSync(dir).length) throw new Error('Nonempty output directory: refusing to mix BEFORE runs');
  return dir;
}

// Executed in the real page. Only the stress viewport changes type. The shipped --fs-* tokens
// are px, so a root percentage by itself would leave the phone body at 17px, not 22.1px.
async function selectState({ surface, view, selector, fontScale, sid }) {
  const html = document.documentElement;
  const originalFontSize = parseFloat(getComputedStyle(document.body).fontSize);
  if (fontScale !== 1) {
    const style = getComputedStyle(html);
    const sizes = [...style].filter(name => name.startsWith('--fs-'))
      .map(name => [name, style.getPropertyValue(name).trim()]);
    html.style.fontSize = `${fontScale * 100}%`;
    for (const [name, size] of sizes) {
      if (/^\d+(?:\.\d+)?px$/.test(size)) html.style.setProperty(name, `${parseFloat(size) * fontScale}px`);
    }
  }
  document.querySelector(`#rail [data-sh="view"][data-key="${view}"]`).click();
  if (surface === 'Convo') BriefPage.open(sid, 'ov');
  if (surface !== 'Rail' && BriefPage.state.ui.peek) document.querySelector('#side [data-sh="toggleSide"]').click();
  const main = document.querySelector('#main');
  const list = document.querySelector('#side .sh-scroll');
  main.scrollTop = list.scrollTop = 0;
  const frame = () => new Promise(resolve => requestAnimationFrame(resolve));
  await document.fonts.ready;
  await frame();
  await Promise.all(document.getAnimations().filter(a => a.effect?.getTiming().iterations !== Infinity)
    .map(a => a.finished.catch(() => {}))); // cancelled transitions have already stopped
  await frame();
  const target = document.querySelector(selector);
  if (!target || document.querySelector('#page-error') || !main.innerText.trim() ||
      getComputedStyle(target).visibility !== 'visible' || !target.getClientRects().length ||
      document.querySelector('[data-shell]').dataset.view !== view ||
      (innerWidth < 900 && BriefPage.state.ui.peek !== (surface === 'Rail'))) {
    throw new Error(`Wrong or obscured state: ${surface}`);
  }
  return {
    width: innerWidth, height: innerHeight, dpr: devicePixelRatio,
    theme: matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light',
    seq: BriefPage.state.seq, transport: BriefPage.transport(), live: BriefPage.state.ui.live,
    scroll: { document: scrollY, main: main.scrollTop, sidebar: list.scrollTop },
    sidebar: getComputedStyle(document.querySelector('#side')).visibility,
    originalFontSize, fontSize: getComputedStyle(document.body).fontSize,
    rootFontSize: getComputedStyle(html).fontSize, lineHeight: getComputedStyle(document.body).lineHeight,
  };
}

// Shared camera for BEFORE and the matched portion of --overhaul. Neither caller
// can change the routes, scroll positions or display conditions of the five legacy cases.
export async function captureMatched(page, { index, vm, projectCount }, deadline) {
  const states = projectCount
    ? [[`Home-${projectCount}`, 'overview', 'home', '#main :is(.overview,.project-home)']] : cases;
  await page.addInitScript(`if (location.protocol === 'file:') {
    localStorage.clear(); sessionStorage.clear(); Date.now = () => ${vm.generatedAt};
  }`);
  const shots = [];
  for (const [width, height, fontScale] of viewports) {
    const mobile = width < 600;
    await page.client.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile });
    await page.client.send('Emulation.setTouchEmulationEnabled', { enabled: mobile });
    for (const theme of ['light', 'dark']) {
      await page.client.send('Emulation.setEmulatedMedia', { features: [
        { name: 'prefers-color-scheme', value: theme }, { name: 'prefers-reduced-motion', value: 'reduce' },
      ] });
      for (const [surface, state, view, selector] of states) {
        if (Date.now() > deadline) throw new Error('Matched capture deadline exceeded');
        await page.goto(index); // fresh storage and scale, independent of case order
        const input = { surface, view, selector, fontScale, sid: vm.sessions[0].id };
        const actual = await page.eval(`(${selectState})(${JSON.stringify(input)})`);
        if (actual.width !== width || actual.height !== height || actual.dpr !== 1 || actual.theme !== theme ||
            actual.seq !== vm.seq || actual.transport !== 'file' || actual.live || Object.values(actual.scroll).some(Boolean) ||
            Math.abs(parseFloat(actual.fontSize) - actual.originalFontSize * fontScale) > 0.01) {
          throw new Error(`Capture mismatch: ${surface} ${JSON.stringify(actual)}`);
        }
        const { data } = await page.client.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
        const bytes = Buffer.from(data, 'base64');
        const magic = bytes.subarray(0, 8).toString('hex');
        if (magic !== '89504e470d0a1a0a' || bytes.toString('ascii', 12, 16) !== 'IHDR' ||
            bytes.readUInt32BE(16) !== width || bytes.readUInt32BE(20) !== height ||
            bytes.toString('ascii', -8 + bytes.length, bytes.length - 4) !== 'IEND') {
          throw new Error(`Invalid PNG for ${surface} ${width}x${height}`);
        }
        const file = `${surface}-${width}x${height}-${theme}.png`;
        const info = { file, surface, state, view, viewport: { width, height }, mobile, fontScale, ...actual,
          magic, bytes: bytes.length, sha256: sha256(bytes), capturedAt: new Date().toISOString() };
        shots.push({ bytes, info });
      }
    }
  }
  if (new Set(shots.map(s => s.info.sha256)).size !== shots.length) throw new Error('Duplicate matched pixels');
  return shots;
}

async function main() {
  const out = destination();
  const headSha = revision();
  const source = fs.readFileSync(path.join(root, seed));
  const vm = JSON.parse(source);
  if (vm.server !== null || !Number.isSafeInteger(vm.generatedAt)) throw new Error('Expected an offline fixture');
  const html = pageHtml(vm, vm.gen, { mode: 'file' });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'briefing-before-'));
  const index = path.join(dir, 'index.html');
  let page, shots;
  const deadline = Date.now() + 32000;
  try {
    fs.writeFileSync(index, html);
    const data = JSON.stringify(vm).replace(/</g, '\\u003c').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
    fs.writeFileSync(path.join(dir, 'data.js'), `/* seq:${vm.seq} */\nwindow.__briefData && window.__briefData(${data});\n`);
    fs.cpSync(path.join(root, 'test/fixtures/board-assets'), path.join(dir, 'assets'), { recursive: true });
    page = await launch();
    const csp = await watchCsp(page);
    shots = await captureMatched(page, { index, vm }, deadline);
    if (csp.violations.length) throw new Error(`CSP violations: ${csp.violations.length}`);
  } finally {
    try { await page?.close(); }
    finally { fs.rmSync(dir, { recursive: true, force: true }); }
  }
  const cleanup = {
    pid: page.pid, pidAlive: isPidAlive(page.pid), remainingChromePids: listProfilePids(page.profileDir),
    profileRemoved: !fs.existsSync(page.profileDir), scratchRemoved: !fs.existsSync(dir),
  };
  if (cleanup.pidAlive || cleanup.remainingChromePids.length || !cleanup.profileRemoved || !cleanup.scratchRemoved) {
    throw new Error(`Cleanup incomplete: ${JSON.stringify(cleanup)}`);
  }
  if (headSha !== revision()) throw new Error('HEAD changed during capture');
  const manifest = {
    kind: 'BEFORE', headSha, seed, seedSha256: sha256(source), clock: vm.generatedAt, htmlSha256: sha256(html),
    source: 'seeded', route: 'file://index.html', boardServer: null, reducedMotion: true,
    fontScale: 1.3, scaleMode: '360 only: 130% root + scaled fixed --fs-* tokens',
    captures: shots.map(s => s.info), cleanup,
  };
  for (const { info, bytes } of shots) fs.writeFileSync(path.join(out, info.file), bytes, { flag: 'wx' });
  fs.writeFileSync(path.join(out, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n', { flag: 'wx' });
  console.log(JSON.stringify({ headSha, count: shots.length, cleanup, manifest: path.join(out, 'manifest.json') }));
}

if (import.meta.main) {
  try { await main(); }
  catch (error) {
    console.error(error.code === 'LIVE_HOME_WRITE_REFUSED' ? error.code : error.message);
    process.exitCode = 1;
  }
}
