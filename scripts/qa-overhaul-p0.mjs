#!/usr/bin/env node
// Seeded Phase 0 rehearsal. No owner state, real clipboard, live extension, or user browser.
import '../test/helpers/refuse-live-writes.mjs';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { launch, isPidAlive, listProfilePids, watchCsp } from './cdp.mjs';
import { createBoardServer } from '../src/server.mjs';
import { openStore } from '../src/store.mjs';
import { buildViewModel, pageHtml, MAX_VM_BYTES } from '../src/render.mjs';
import { CLASSIC_SCRIPTS } from '../src/page-script.mjs';
import { applyBoardAnnotation } from '../src/decide.mjs';
import { createProject, readProjectRegistry } from '../src/project-registry.mjs';
import { bindAssignee, rebindTriage, routeAssignee } from '../src/assignee-registry.mjs';
import { acceptFeedback, activeFeedback, applyFeedbackAction, readFeedback } from '../src/feedback-store.mjs';
import { recordOfficeTelemetry } from '../src/office-telemetry.mjs';

const root = resolve(import.meta.dirname, '..');
const { values } = parseArgs({ options: { out: { type: 'string' } } });
if (!values.out?.trim()) throw new Error('usage: node scripts/qa-overhaul-p0.mjs --out <evidence-directory>');
const out = resolve(values.out);
fs.mkdirSync(out, { recursive: true });
const seed = 'test/fixtures/view-model-board.json';
const source = fs.readFileSync(join(root, seed));
const fixture = JSON.parse(source);
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const viewports = [[1440, 900, 1], [390, 844, 1], [1024, 768, 1], [360, 800, 1.3]];
const matrix = [
  ['Home', 'overview', 'home', '#main .overview'],
  ['Convo', 'first-session-overview', 'conv', '#main .cv-page[data-sub="ov"]'],
  ['Plans', 'roadmap-index-legacy', 'plans', '#main .rm-legacy'],
  ['Memento', 'offline', 'memento', '#main #memento-cards'],
  ['Rail', 'inbox-open', 'inbox', '#side .sh-scroll'],
];
const metrics = { kind: 'AFTER', source: 'seeded', seed, seedSha256: sha(source), clock: fixture.generatedAt,
  reducedMotion: true, captures: [], blockers: [], themes: [], drawers: [], flow: {}, rollback: {} };
const scratch = fs.mkdtempSync(join(tmpdir(), 'briefing-p0-'));
const store = openStore(join(scratch, 'board'));
const index = join(scratch, 'index.html');
const start = Date.now();
let page, server, origin, viewport, model, projectId;
let submits = 0, reads = 0;

function tamperCheck() {
  const files = ['scripts/minify-page.mjs', 'src/page-script.mjs',
    ...CLASSIC_SCRIPTS.flatMap(s => ['src/page/' + s, 'src/page/generated/' + s.replace('.js', '.min.js')])];
  for (const file of files) {
    const target = join(scratch, file);
    fs.mkdirSync(join(target, '..'), { recursive: true });
    fs.copyFileSync(join(root, file), target);
  }
  fs.appendFileSync(join(scratch, 'src/page/page.js'), '\n// deliberate stale-source probe\n');
  const r = spawnSync('bun', ['scripts/minify-page.mjs', '--check'], { cwd: scratch, timeout: 5000, windowsHide: true, encoding: 'utf8' });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /stale generated script: page\.js/);
  metrics.tamper = { exit: r.status, diagnostic: 'stale generated script: page.js', isolated: true };
}

function publish(flags = {}) {
  store.replace('board-v1/flags.json', flags);
  const vm = buildViewModel(store.readSnapshot(), fixture.generatedAt, { stateDir: store.root, generation: 1 });
  const lead = vm.sessions.find(s => s.id === 'vl-lead');
  assert.equal(lead.incarnationId.length, 36);
  const waiting = { ...fixture.sessions[0], id: 'review', title: '결제 흐름 검토', tabId: 'review', tabLabel: '검토',
    project: 'VL-chat', decisions: [{ id: 12, sessionId: 'review', question: '결제 내역의 오류 메시지를 어떻게 표시할까요?', answered: false }] };
  model = { ...vm, seq: (model?.seq || 0) + 1, sessions: [
    waiting, { id: 'blocked', project: 'Baedal-Radar', title: '빌드 확인', headline: '빌드 실패 · 테스트 3개 실패',
      status: 'blocked', statusKey: 'blocked', lastActivityAt: fixture.generatedAt - 180000 },
    lead, fixture.sessions.at(-1), { id: 'stale', project: 'Moving-Castle', title: '진행 상태 점검', status: 'in_progress',
      chips: ['오래됨'], lastActivityAt: fixture.generatedAt - 25200000 },
  ] };
  metrics.vmBytes = Buffer.byteLength(JSON.stringify(model));
  assert.ok(metrics.vmBytes <= MAX_VM_BYTES);
}

async function serve() {
  const token = randomUUID();
  ({ projectId } = createProject(store, { name: 'VL-chat', requestId: randomUUID(), ownerSessionId: 'vl-lead', expectedRevision: 0 }));
  store.replace('sessions/vl-lead/meta.json', { sessionId: 'vl-lead', cwd: 'C:/qa/VL-chat', title: '상담 화면 검토', projectId,
    incarnationId: randomUUID(), tabLabel: '리드', hostPid: process.pid, lastActivityAt: fixture.generatedAt - 60000,
    answerKinds: ['annotation', 'feedback', 'option', 'text'] });
  store.writeNew('sessions/vl-lead/briefs/000001.json', { at: fixture.generatedAt - 60000, brief: {
    title: '상담 화면 검토', status: 'in_progress', headline: '피드백을 반영하고 있습니다.', next: '모바일 화면 검토',
    changes: [], done: [], decisions: [] } });
  routeAssignee(store, { itemId: 'review-12', expectedRevision: 1, requestId: randomUUID() });
  publish();
  const write = fn => body => {
    const result = fn(body);
    return { status: result.status || 200, json: { ok: true, ...result } };
  };
  server = createBoardServer({
    token, generation: 1, portBase: 47400, portCount: 9,
    getPage: ({ nonce }) => pageHtml(model, 1, { mode: 'server', token, nonce }),
    getViewModel: () => model,
    privateAssetsDir: join(store.root, 'board-v1', 'assets'),
    getProjectsRegistry: () => {
      const { revision, projects, bindings, triage } = readProjectRegistry(store);
      return { ok: true, revision, projects, bindings, triage };
    },
    onProjectsRegistry: write(body => ({ bind: bindAssignee, rebind_triage: rebindTriage })[body.action](store, body)),
    onFeedback: write(body => {
      submits++;
      return acceptFeedback(store, { ...body, imageBytes: Buffer.from(body.imageBase64, 'base64') });
    }),
    onFeedbackAction: write(body => applyFeedbackAction(store, body)),
    getFeedback: id => { reads++; return readFeedback(store, id); },
    getFeedbackImage: (id, digest) => {
      const rec = readFeedback(store, id);
      return rec && activeFeedback(rec, Date.now()) && rec.image.sha256 === digest ? { ok: true } : null;
    },
    onAnswer: write(body => applyBoardAnnotation(store, body)),
    onOfficeTelemetry: write(body => recordOfficeTelemetry(store, body)),
  });
  const { port } = await server.start();
  assert.ok(port >= 47400 && port <= 47408);
  origin = `http://127.0.0.1:${port}`;
  metrics.ports = { board: port, cdp: page.port };
}

// Helpers run inside the instrumented page, never in the owner's browser.
function helpers() {
  const q = sel => document.querySelector(sel);
  const click = sel => {
    const el = q(sel);
    if (!el || el.disabled) throw new Error('Control unavailable: ' + sel);
    el.click();
  };
  const set = (sel, value) => {
    const el = q(sel);
    el.value = value;
    el.dispatchEvent(new Event(el.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true }));
  };
  function nav(view) {
    click(`#rail [data-key="${view}"]`);
    if (view !== 'inbox' && BriefPage.state.ui.peek) click('#side [data-sh="toggleSide"]');
  }
  function wait(check, label) {
    return new Promise((resolve, reject) => {
      let timer;
      const watch = new MutationObserver(done);
      function done() {
        if (!check()) return;
        watch.disconnect();
        clearTimeout(timer);
        resolve();
      }
      watch.observe(document.documentElement, { attributes: true, childList: true, subtree: true, characterData: true });
      timer = setTimeout(() => { watch.disconnect(); reject(new Error('State deadline: ' + label)); }, 3600);
      done();
    });
  }
  function theme(mode) {
    click('#rail [data-key="settings"]');
    click(`[data-sh="theme"][data-key="${mode}"]`);
    if (getComputedStyle(document.documentElement).colorScheme !== mode) throw new Error('Theme mismatch: ' + mode);
    nav('home');
  }
  function scale(factor) {
    const html = document.documentElement;
    if (factor === 1 || html.dataset.scaled) return;
    const style = getComputedStyle(html);
    const sizes = [...style].filter(name => name.startsWith('--fs-')).map(name => [name, style.getPropertyValue(name).trim()]);
    html.style.fontSize = factor * 100 + '%';
    for (const [name, size] of sizes) if (/^\d+(?:\.\d+)?px$/.test(size)) html.style.setProperty(name, parseFloat(size) * factor + 'px');
    html.dataset.scaled = 'true';
  }
  async function inspect(selector, align) {
    const main = q('#main'), side = q('#side .sh-scroll');
    const drawer = q('dialog.triage:modal [data-triage-body]');
    if (!drawer) main.scrollTop = side.scrollTop = 0;
    await document.fonts.ready;
    const frame = () => new Promise(r => requestAnimationFrame(r));
    await frame();
    await Promise.all(document.getAnimations().filter(a => a.effect?.getTiming().iterations !== Infinity).map(a => a.finished.catch(() => {})));
    await frame();
    const el = q(selector);
    if (!el?.getClientRects().length || getComputedStyle(el).visibility !== 'visible' || q('#page-error') || !main.innerText.trim()) {
      throw new Error('Missing or obscured capture target: ' + selector);
    }
    if (align) el.scrollIntoView({ block: align, behavior: 'instant' });
    const box = el.getBoundingClientRect();
    const html = document.documentElement;
    return { width: innerWidth, height: innerHeight, dpr: devicePixelRatio, view: q('[data-shell]').dataset.view,
      seq: BriefPage.state.seq, transport: BriefPage.transport(), live: BriefPage.state.ui.live, theme: html.dataset.theme,
      scheme: getComputedStyle(html).colorScheme, background: getComputedStyle(main).backgroundColor,
      fontSize: getComputedStyle(document.body).fontSize, rootFontSize: getComputedStyle(html).fontSize,
      lineHeight: getComputedStyle(document.body).lineHeight, top: box.top, bottom: box.bottom,
      overflow: { document: html.scrollWidth - innerWidth, main: main.scrollWidth - main.clientWidth,
        ...(drawer && { triage: drawer.scrollWidth - drawer.clientWidth }) },
      scroll: { document: scrollY, main: main.scrollTop, sidebar: side.scrollTop, ...(drawer && { triage: drawer.scrollTop }) },
      scrollable: [main, side, drawer].filter(x => x && x.scrollHeight > x.clientHeight).map(x => x.id || x.className || '[data-triage-body]') };
  }
  // Sample the actual composited PNG, including translucent --ctl-edge over each scheme.
  async function edges(data, selector) {
    const image = await createImageBitmap(new Blob([Uint8Array.from(atob(data), c => c.charCodeAt(0))], { type: 'image/png' }));
    const ctx = new OffscreenCanvas(image.width, image.height).getContext('2d', { willReadFrequently: true });
    ctx.drawImage(image, 0, 0);
    image.close();
    const pixel = (x, y) => [...ctx.getImageData(x, y, 1, 1).data].slice(0, 3);
    const lum = rgb => rgb.reduce((sum, n, i) => {
      const s = n / 255;
      return sum + [0.2126, 0.7152, 0.0722][i] * (s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4);
    }, 0);
    return [...document.querySelectorAll(selector)].map(el => {
      const box = el.getBoundingClientRect();
      const x = Math.round(box.left + box.width / 2), y = Math.round(box.top);
      const border = pixel(x, y), inside = pixel(x, y + 3);
      const a = lum(border), b = lum(inside);
      return { name: el.dataset.triageField || 'inbox', x, y, border, inside,
        contrast: (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05) };
    });
  }
  window.qa = { q, click, set, wait, theme, scale, nav, inspect, edges };
  if (location.protocol === 'file:') {
    localStorage.clear(); sessionStorage.clear();
  }
}

const run = code => page.eval(`(async()=>{const {q, click, set, wait, theme, scale, nav, inspect}=qa; ${code}})()`);
async function resize(width, height, fontScale, theme) {
  const mobile = width < 600;
  viewport = { width, height, fontScale, theme, mobile };
  await page.client.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile });
  await page.client.send('Emulation.setTouchEmulationEnabled', { enabled: mobile });
  // Deliberately emulate the opposite system scheme. A working toggle must override it.
  await page.client.send('Emulation.setEmulatedMedia', { features: [
    { name: 'prefers-color-scheme', value: theme === 'dark' ? 'light' : 'dark' },
    { name: 'prefers-reduced-motion', value: 'reduce' },
  ] });
}
async function shot(surface, state, selector, align = null) {
  if (Date.now() - start > 42000) throw new Error('QA capture deadline');
  const { width, height, fontScale, theme, mobile } = viewport;
  const actual = await run(`return inspect(${JSON.stringify(selector)}, ${JSON.stringify(align)})`);
  const file = `${surface}-${width}x${height}-${theme}.png`;
  assert.deepEqual([actual.width, actual.height, actual.dpr, actual.theme, actual.scheme], [width, height, 1, theme, theme], file);
  assert.ok(!Object.values(actual.overflow).some(Boolean), `${file}: ${JSON.stringify(actual)}`);
  if (selector === '.triage-row') assert.ok(actual.top >= 0 && actual.bottom <= height, 'rebind controls out of view');
  else if (align) assert.ok(actual.top < height && actual.bottom > 44, `${file}: scrolled target off screen`);
  else assert.ok(!Object.values(actual.scroll).some(Boolean), `${file}: unexpected scroll`);
  const { data } = await page.client.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
  const pixels = Buffer.from(data, 'base64');
  assert.equal(pixels.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
  assert.deepEqual([pixels.readUInt32BE(16), pixels.readUInt32BE(20)], [width, height]);
  assert.equal(pixels.subarray(-8, -4).toString(), 'IEND');
  if (surface === 'Home' || surface === 'Blocker' || surface === 'Triage' || surface === 'DoriReady') {
    const inbox = surface === 'Home' || surface === 'Blocker';
    actual.controlEdges = await run(`return qa.edges('${data}', '${inbox ? '.home-reason .more' : '.triage-row:first-of-type select'}')`);
    assert.equal(actual.controlEdges.length, inbox ? 1 : 2);
    for (const edge of actual.controlEdges) assert.ok(edge.contrast >= 3, `${file}: ${JSON.stringify(edge)}`);
  }
  if (surface === 'Home') {
    actual.summary = await run(`const style=getComputedStyle(q('.overview')), stale=q('.sumline span:nth-child(3)');
      return { gutter: [style.paddingLeft, style.paddingRight], stale: stale.textContent, staleLines: stale.getClientRects().length,
        inbox: q('.home-reason .more').textContent }`);
    if (mobile) assert.deepEqual(actual.summary.gutter, ['16px', '16px']);
    assert.equal(actual.summary.staleLines, 1);
    assert.match(actual.summary.inbox, /외 1건 · 수신함 열기/);
  }
  if (surface === 'Blocker') {
    actual.blockerText = await run(`return ['.sessh-w','.rh'].map(sel=>{
      const el=q('.sec-block '+sel), bounds=el.getBoundingClientRect(), range=document.createRange();
      range.selectNodeContents(el);
      const rects=[...range.getClientRects()];
      return { text: el.textContent.trim(), bottom: Math.max(...rects.map(r=>r.bottom)),
        fits: rects.every(r=>r.left>=bounds.left-1 && r.right<=bounds.right+1 && r.bottom<=bounds.bottom+1) };
    })`);
    assert.match(actual.blockerText[0].text, /빌드 확인/);
    assert.match(actual.blockerText[1].text, /빌드 실패 · 테스트 3개 실패/);
    for (const text of actual.blockerText) assert.ok(text.fits && text.bottom <= height, `${file}: ${JSON.stringify(text)}`);
  }
  if (surface === 'Convo') {
    actual.korean = await run(`return ['.path','.note','.dline.opt'].map(selector=>{
      const styles=[...document.querySelectorAll('.cv-page '+selector)].filter(el=>el.getClientRects().length).map(el=>getComputedStyle(el));
      return { selector, count: styles.length, minLeading: Math.min(...styles.map(s=>parseFloat(s.lineHeight)/parseFloat(s.fontSize))) };
    })`);
    for (const sample of actual.korean) assert.ok(sample.count && sample.minLeading >= 1.35, `${file}: ${JSON.stringify(sample)}`);
  }
  if (surface === 'Triage' || surface === 'DoriReady') {
    actual.triage = await run(`const btn=q('[data-act=rebind-triage]'), style=getComputedStyle(btn);
      return { source:q('.triage-context strong').textContent, reason:q('.triage-context .meta').textContent,
        ready: !btn.disabled, background:style.backgroundColor, edge:style.borderColor, text:style.color }`);
    assert.equal(actual.triage.ready, surface === 'DoriReady');
    assert.match(actual.triage.source, /화면 피드백 · review-13/);
    assert.match(actual.triage.reason, /프로젝트를 확인할 수 없습니다/);
  }
  fs.writeFileSync(join(out, file), pixels);
  metrics.captures.push({ file, surface, state, viewport: { width, height }, mobile, fontScale, ...actual,
    sha256: sha(pixels), bytes: pixels.length, capturedAt: new Date().toISOString() });
  return actual;
}

async function live(path = '/') {
  await page.goto(origin + path);
  await run(`await wait(()=>BriefPage.state.ui.registry || BriefPage.state.ui.registryFailed, 'private registry');
    if (!BriefPage.state.ui.registry) throw new Error('No registry'); scale(${viewport.fontScale})`);
}

async function populated(surface, state, selector) {
  await shot(surface, state, selector);
  // Open Settings without navigating back to Home: this keeps the live, unsubmitted
  // composer (or the accepted receipt) mounted during the theme and viewport changes.
  await run(`click('#rail [data-key=settings]');click('[data-sh=theme][data-key=dark]');click('#side [data-sh=toggleSide]')`);
  for (const [width, height] of [[1440, 900], [390, 844]]) {
    await resize(width, height, 1, 'dark');
    const counts = await run(`return [document.querySelectorAll('.fb [data-pin]').length,
      [...document.querySelectorAll('.fb textarea[data-note],.fb .fb-note')].filter(el=>(el.value || el.textContent).trim()).length]`);
    assert.deepEqual(counts, [3, 3], surface);
    await shot(surface, state, selector);
    if (width === 390) await shot(surface + 'Notes', state + '-notes', selector + ' ol', 'start');
  }
  await resize(1440, 900, 1, 'light');
  await run(`click('#rail [data-key=settings]');click('[data-sh=theme][data-key=light]')`);
}

async function flow() {
  await resize(1440, 900, 1, 'light');
  await live('/office');
  assert.equal(await run(`return BriefPage.state.ui.view === 'home' && !q('#rail [data-key=office]')`), true);
  metrics.rollback.officePath = 'home';
  await run(`theme('light'); BriefPage.open('vl-lead','ov'); click('[data-act=hub-bind]');
    await wait(()=>q('[data-act=hub-feedback]'), 'project binding'); click('[data-act=hub-feedback]')`);
  assert.equal(readProjectRegistry(store).bindings[0].assigneeSessionId, 'vl-lead');
  // Use the seeded rendered surface as clipboard pixels. Dispatch the browser's real paste
  // handler with an isolated DataTransfer rather than modifying the user's system clipboard.
  const { data } = await page.client.send('Page.captureScreenshot', { format: 'png' });
  await run(`const blob = new File([Uint8Array.from(atob('${data}'),c=>c.charCodeAt(0))], 'review.png', {type:'image/png'});
    const transfer = new DataTransfer(); transfer.items.add(blob);
    q('[data-empty]').dispatchEvent(new ClipboardEvent('paste',{bubbles:true, clipboardData:transfer}));
    await wait(()=>q('.fb canvas').width === 1440 && !q('.fb fieldset').disabled, 'paste');
    const canvas=q('.fb canvas');
    function point(x,y) { const r=canvas.getBoundingClientRect(); canvas.dispatchEvent(new MouseEvent('click',
      {bubbles:true,clientX:r.left+x*r.width,clientY:r.top+y*r.height})); }
    click('.fb [data-box]'); point(.35,.08); point(.60,.22);
    await wait(()=>q('[data-count]').textContent.includes('1개') && !q('fieldset').disabled,'redaction');
    click('[data-review]');
    for (const [i,x,y,text] of [[0,.12,.24,'왼쪽 목록의 간격을 확인해 주세요.'],[1,.50,.48,'본문 여백을 맞춰 주세요.'],[2,.82,.78,'버튼의 포커스 표시를 확인해 주세요.']]) {
      point(x,y);set('[data-note=\"'+i+'\"]',text);
    }`);
  await populated('FeedbackCompose', 'redacted-three-pins', '.fb-compose');
  // Lose only the first reply, *after* this server has written the ticket. Do not mock
  // acceptance or edit the controller; reconciliation must GET the existing record, not POST again.
  await page.client.send('Fetch.enable', { patterns: [{ urlPattern: origin + '/feedback', requestStage: 'Response' }] });
  const paused = page.client.once('Fetch.requestPaused', 4000);
  await run(`click('[data-send]')`);
  const response = await paused;
  assert.equal(response.request.method, 'POST');
  assert.ok(response.responseStatusCode >= 200 && response.responseStatusCode < 300);
  await page.client.send('Fetch.failRequest', { requestId: response.requestId, errorReason: 'ConnectionClosed' });
  await page.client.send('Fetch.disable');
  await run(`await wait(()=>q('.fb [data-check]') && !q('.fb [data-check]').hidden, 'unknown acceptance');
    window.dispatchEvent(new Event('online'));
    await wait(()=>document.querySelectorAll('.fb-view [data-row]').length===3 && q('.fb-view canvas')?.width===1440, 'three pins')`);
  const dir = join(store.root, 'board-v1/intake');
  const ids = fs.readdirSync(dir);
  assert.equal(ids.length, 1);
  const record = () => readFeedback(store, ids[0]);
  assert.equal(record().pins.length, 3);
  assert.equal(record().redactionBoxes.length, 1);
  assert.equal(record().redactionReviewed, true);
  assert.equal(await run(`return q('.fb-view canvas').getContext('2d').getImageData(650,130,1,1).data.slice(0,3).join(',')`), '26,28,31');
  await populated('FeedbackView', 'accepted-three-pins', '.fb-view');
  const actions = ['in_progress', 'review_requested', 'resolve', 'confirm_resolved', 'reopen'];
  for (const [i, action] of actions.entries()) {
    await run(`click('.fb-view [data-row="0"] [data-action="${action}"]');
      await wait(()=>!q('.fb-view [data-refresh]').disabled && !q('.fb-view [role=status]').textContent, '${action}')`);
    assert.equal(record().revision, i + 2);
    if (i === 3) {
      assert.ok(record().pins[0].humanConfirmedAt);
      await shot('FeedbackConfirmed', 'one-resolved-confirmed', '.fb-view');
    }
  }
  assert.deepEqual(record().pins.map(p => p.reopenSeq), [1, 0, 0]);
  assert.equal(record().pins[0].humanConfirmedAt, null);
  const before = reads;
  await run(`window.dispatchEvent(new Event('online'));
    await wait(()=>!q('.fb-view [data-refresh]').disabled && q('.fb-view canvas')?.width===1440,'receipt reconnect')`);
  assert.ok(reads > before);
  await shot('FeedbackReopened', 'one-reopened', '.fb-view');
  await run(`click('[data-act=hub-assignee]');set('.ap-ta','모바일 화면도 확인해 주세요.'); click('.ap-send');
    await wait(()=>q('.ap-msg')?.textContent.includes('보냄'),'lead memo')`);
  assert.equal(fs.readdirSync(join(store.root, 'answers')).filter(x => x.startsWith('a-')).length, 1);
  await shot('LeadMemo', 'memo-accepted', '.ap-panel');
  await run(`nav('home'); click('[data-act=open-triage]'); set('[data-triage-field=project]', '${projectId}');
    set('[data-triage-field=assignee]','vl-lead')`);
  await shot('DoriSelected', 'rebind-ready', '.triage-row');
  await run(`click('[data-act=rebind-triage]');await wait(()=>!q('dialog.triage') && q('[data-registry-status]')?.textContent.includes('연결했습니다'), 'triage rebind')`);
  assert.equal(readProjectRegistry(store).triage.length, 0);
  await live();
  assert.equal(submits, 1);
  assert.equal(fs.readdirSync(dir).length, 1);
  metrics.flow = { paste: 'ClipboardEvent/DataTransfer', maskedPixelsVerified: true, lostResponseRecovered: true, pins: 3, actions, revision: record().revision,
    reopenSeq: record().pins.map(p => p.reopenSeq), memoCount: 1, triageRemaining: 0, submissions: submits, duplicateTickets: 0 };
}

async function rollback() {
  await run(`localStorage.setItem(BriefShell.KEY_V2, JSON.stringify({view:'office', active:'vl-lead', tabs:['vl-lead']}))`);
  await live();
  assert.equal(await run(`return BriefPage.state.ui.view==='home' && !!q('#main .overview') && !q('#main .cv-page') &&
    JSON.parse(localStorage.getItem(BriefShell.KEY_V2)).view==='office'`), true);
  metrics.rollback.hiddenWithActiveTab = 'home';
  await run(`nav('home'); location.hash='office';
    await wait(()=>BriefPage.state.ui.storedOfficeView && !location.hash, 'office hash');
    click('#rail [data-key=settings]'); click('[data-sh=theme][data-key=dark]');
    if(JSON.parse(localStorage.getItem(BriefShell.KEY_V2)).view!=='office') throw new Error('Office preference lost')`);
  publish({ officeHidden: false, compactHome: false, visualFeedbackWrite: false });
  await live();
  assert.equal(await run(`return BriefPage.state.ui.view==='office' && !!q('#office') && !!q('#rail [data-key=office]')`), true);
  assert.equal(await run(`nav('home');return !!q('.sec-wait .dcard') && !q('.home-reason') && !q('.home-completed')`), true);
  assert.equal(await run(`BriefPage.open('vl-lead','ov');return !!q('[data-act=hub-assignee]') && !q('[data-act=hub-feedback],.fb,[data-act=hub-bind]')`), true);
  Object.assign(metrics.rollback, { officeHash: 'home', savedOfficeRestored: true, compactHomeOff: true, feedbackWriteOff: true });
  publish();
  await live();
  await run(`nav('home'); click('#rail [data-key=settings]'); click('[data-sh=toggleOffice]');
    if(!q('#rail [data-key=office]')) throw new Error('Office opt-in failed');click('[data-sh=toggleOffice]');
    if(q('#rail [data-key=office]')) throw new Error('Office opt-out failed')`);
  metrics.rollback.settingsToggle = true;
}

async function drawerChecks() {
  const { width, height, theme, fontScale } = viewport;
  const before = await run(`const main=q('#main'), trigger=q('[data-act=open-triage]');
    trigger.focus({preventScroll:true});
    return {scroll:main.scrollTop,height:main.scrollHeight,trigger:trigger.getBoundingClientRect().height}`);
  const open = `click('[data-act=open-triage]');await wait(()=>q('dialog.triage:modal'), 'triage opened')`;
  const checkClosed = async scroll => assert.equal(await run(`await wait(()=>!q('dialog.triage'), 'triage closed');
    return document.activeElement===q('[data-act=open-triage]') && q('#main').scrollTop===${scroll}`), true, 'focus and Home scroll return');
  const drawer = await run(`${open};
    const d=q('dialog.triage'), box=d.getBoundingClientRect(), b=q('[data-triage-body]'), main=q('#main');
    const targets=[...d.querySelectorAll('select,button')].map(el=>el.getBoundingClientRect());
    const focus=document.activeElement;
    q('#rail button').focus({preventScroll:true});
    return {modal:d.matches(':modal'), fixed:getComputedStyle(d).position, outsideHome:!main.contains(d),
      focusInside:d.contains(focus), inactive:document.activeElement===focus,
      height:main.scrollHeight, atOpen:main.scrollTop, overflowY:getComputedStyle(b).overflowY,
      minTarget: Math.min(...targets.map(r=>Math.min(r.width,r.height))),
      x:box.left, width:box.width, bodyHeight:b.clientHeight, contentHeight:b.scrollHeight }`);
  assert.ok(drawer.modal && drawer.outsideHome && drawer.focusInside && drawer.inactive);
  assert.equal(drawer.fixed, 'fixed');
  assert.equal(drawer.overflowY, 'auto');
  assert.ok(drawer.x > 0 && drawer.contentHeight > drawer.bodyHeight);
  assert.ok(Math.min(before.trigger, drawer.minTarget) >= (viewport.mobile ? 44 : 28));
  assert.deepEqual([drawer.atOpen, drawer.height], [before.scroll, before.height]);
  const disabled = await shot('Triage', 'drawer-open', '.triage-row');
  await run(`set('[data-triage-field=project]', '${projectId}'); set('[data-triage-field=assignee]', 'vl-lead')`);
  const ready = await shot('DoriReady', 'rebind-ready', '.triage-row');
  assert.notEqual(ready.triage.background, disabled.triage.background);
  assert.notEqual(ready.triage.edge, disabled.triage.edge);
  for (const shot of [disabled, ready]) assert.deepEqual([shot.scroll.main, shot.scroll.triage], [before.scroll, 0]);
  const independent = await run(`const b=q('[data-triage-body]'); b.scrollTop=b.scrollHeight;
    await new Promise(r=>requestAnimationFrame(r)); const end=b.scrollTop;
    const last=b.querySelector('.triage-row:last-child [data-triage-field=project]');
    last.focus({preventScroll:true}); last.value='${projectId}'; last.dispatchEvent(new Event('change',{bubbles:true}));
    return { end, afterChange:q('[data-triage-body]').scrollTop, main:q('#main').scrollTop,
      retained:document.activeElement===q('.triage-row:last-child [data-triage-field=project]') }`);
  assert.ok(independent.end > 0 && independent.retained);
  assert.deepEqual([independent.afterChange, independent.main], [independent.end, before.scroll]);
  await run(`click('[data-act=close-triage]')`);
  await checkClosed(before.scroll);
  // Also test a naturally scrolled Home with a real CDP click on the exposed scrim.
  const scrolled = await run(`const home=q('#main'); home.scrollTop=home.scrollHeight;
    const y=home.scrollTop; ${open}; if(home.scrollTop!==y)throw new Error('Home moved'); return y`);
  for (const type of ['mousePressed', 'mouseReleased']) {
    await page.client.send('Input.dispatchMouseEvent', { type, x: Math.floor(drawer.x / 2), y: Math.floor(height / 2), button: 'left', clickCount: 1 });
  }
  await checkClosed(scrolled);
  await run(open);
  for (const type of ['keyDown', 'keyUp']) {
    await page.client.send('Input.dispatchKeyEvent', { type, key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
  }
  await checkClosed(scrolled);
  metrics.drawers.push({ width, height, theme, fontScale, before, drawer, independent, scrolled,
    dismissAndFocus: ['close', 'backdrop', 'Escape'] });
}

async function captureMatrix() {
  const html = pageHtml(fixture, fixture.gen, { mode: 'file' });
  metrics.htmlSha256 = sha(html);
  fs.writeFileSync(index, html);
  fs.writeFileSync(join(scratch, 'data.js'), `window.__briefData(${JSON.stringify(fixture).replace(/</g, '\\u003c')});\n`);
  fs.cpSync(join(root, 'test/fixtures/board-assets'), join(scratch, 'assets'), { recursive: true });
  // Real unresolved rows, not a forced body height: enough to exercise scrolling even at 1440×900.
  for (let i = 13; i <= 17; i++) {
    routeAssignee(store, { itemId: `review-${i}`, expectedRevision: readProjectRegistry(store).revision, requestId: randomUUID() });
  }
  for (const [width, height, fontScale] of viewports) {
    for (const mode of ['light', 'dark']) {
      await resize(width, height, fontScale, mode);
      console.log('matrix', width, height, fontScale, mode);
      for (const [surface, state, view, selector] of matrix) {
        await page.goto(index);
        await run(`scale(${fontScale});theme('${mode}');nav('${view}');${surface === 'Convo' ? `BriefPage.open('${fixture.sessions[0].id}','ov')` : ''}`);
        const actual = await shot(surface, state, selector);
        assert.deepEqual([actual.view, actual.transport, actual.live, actual.seq], [view, 'file', false, fixture.seq]);
        if (surface === 'Convo' && fontScale > 1) await shot('ConvoDecision', 'decision-options', '.cv-page .dcard', 'start');
      }
      await live();
      await run(`theme('${mode}')`);
      await live();
      assert.equal(await run(`return getComputedStyle(document.documentElement).colorScheme`), mode);
      const blocker = await shot('Blocker', 'waiting-blocked-completed-stale', '#h-block');
      const row = await run(`return q('.sec-block .sessh').getBoundingClientRect().top`);
      assert.ok(row >= 0 && row < height && blocker.top >= 0 && blocker.top < height, 'blocker below fold');
      assert.equal(await run(`return !!q('.home-reason') && !!q('.home-completed:not([open])') && !!q('.stale:not([open])') && !q('#rail [data-key=office]')`), true);
      metrics.blockers.push({ width, height, theme: mode, fontScale, top: blocker.top, rowTop: row });
      metrics.themes.push({ width, mode, fontScale, persisted: true, color: await run(`return getComputedStyle(q('.overview')).color`) });
      await drawerChecks();
      await run(`BriefPage.open('vl-lead','ov');click('[data-act=hub-assignee]')`);
      await shot('Assignee', 'lead', '.ap-panel');
      await run(`click('[data-act=hub-feedback]')`);
      await shot('Feedback', 'compose', '.fb-compose');
    }
    const last = metrics.themes.slice(-2);
    assert.notEqual(last[0].color, last[1].color, 'light-dark tokens did not change');
  }
}

try {
  tamperCheck();
  page = await launch({ extraArgs: ['--remote-debugging-port=47409'] });
  assert.equal(page.port, 47409);
  const csp = await watchCsp(page);
  await page.addInitScript(`(${helpers})();if (location.protocol==='file:') Date.now=()=>${fixture.generatedAt};`);
  await serve();
  await flow();
  await rollback();
  await captureMatrix();
  metrics.cspViolations = csp.violations.length;
  assert.equal(metrics.cspViolations, 0);
  assert.equal(new Set(metrics.captures.map(s => s.sha256)).size, metrics.captures.length, 'duplicate capture');
} finally {
  try { await page?.close(); }
  finally {
    try { await server?.close(); }
    finally { fs.rmSync(scratch, { recursive: true, force: true }); }
  }
  metrics.cleanup = { chromePids: page ? listProfilePids(page.profileDir).length : 0, pidAlive: !!page && isPidAlive(page.pid),
    profileRemoved: !page || !fs.existsSync(page.profileDir), scratchRemoved: !fs.existsSync(scratch), serverClosed: !server?.address() };
  console.log('cleanup', JSON.stringify(metrics.cleanup));
}
assert.deepEqual(metrics.cleanup, { chromePids: 0, pidAlive: false, profileRemoved: true, scratchRemoved: true, serverClosed: true });
metrics.elapsedMs = Date.now() - start;
fs.writeFileSync(join(out, 'manifest.json'), JSON.stringify(metrics, null, 2) + '\n');
console.log(JSON.stringify({ shots: metrics.captures.length, elapsedMs: metrics.elapsedMs, flow: metrics.flow, rollback: metrics.rollback, blockers: metrics.blockers }));
