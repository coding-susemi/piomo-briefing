import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (f) => fs.readFileSync(path.join(ROOT, f), 'utf8');
const FIXTURE = JSON.parse(read('test/fixtures/view-model-board.json'));
const ASSET_DIR = path.join(ROOT, 'test/fixtures/board-assets');
const NOW = FIXTURE.generatedAt; // injected clock: the model's own generatedAt
const WALL = NOW + 30000; // wall clock for the worker rows; nothing here reads the real one
const [A, B, C] = FIXTURE.sessions;
const SUB_KEYS = ['ov', 'plan', 'wk', 'dec', 'rep'];
const MODULES = ['src/page/icons.js', 'src/page/view.js', 'src/page/plan-view.js', 'src/page/workers-view.js', 'src/page/blocks.js', 'src/page/convo-view.js'];
const HYBRID = ['src/page/direction-ui.js', ...MODULES];
const clone = (v) => JSON.parse(JSON.stringify(v));
const pad = (n) => String(n).padStart(2, '0');
const hhmm = (ms) => { const d = new Date(ms); return pad(d.getHours()) + ':' + pad(d.getMinutes()); };
// C-BLOCK grammar of data-block values (plan elements are plan-view data-anchors, never data-block)
const BLOCK = /^(?:head|now|flow|card\/(?:plan|wk|dec|rep)|change\/\d+\/\d+|done\/\d+\/\d+|dec\/[1-9]\d*|plan\/todo\/\d+|wk\/[A-Za-z0-9_-]+|rep\/[a-z0-9][a-z0-9_-]{0,63}(?:\/img\/\d+|\/blk\/\d+)?|note\/[^/\s]+|att\/\d+)$/;
const ASSET = /^assets\/[0-9a-f]{64}\.(?:png|jpg|webp)$/;
const HOSTILE = '<img src=x onerror="alert(1)">\'`&</textarea><script>alert(2)</script>';

// Each test gets its own realm with the page modules in PAGE_JS order.
function load(files = MODULES) {
  const ctx = vm.createContext({});
  for (const f of files) vm.runInContext(read(f), ctx, { filename: f });
  assert.equal(typeof ctx.BriefConvo?.render, 'function');
  return ctx;
}
function render(ctx, s, sub, extra = {}) {
  return ctx.BriefConvo.render(s, { sub, live: true, expanded: {}, answers: {}, wallNow: WALL, ...extra }, { now: NOW });
}

// ---- a strict parser for the renderer's own HTML: double-quoted attributes, escaped text; anything else throws ----------
const VOID = new Set(['img', 'br', 'hr', 'input', 'meta', 'link', 'wbr', 'source', 'col', 'area']);
const ENT = { '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&#39;': "'", '&#96;': '`' };
const decode = (s) => s.replace(/&(?:amp|lt|gt|quot|#39|#96);/g, (e) => ENT[e]);
function parse(html) {
  const root = { tag: '#root', attrs: {}, kids: [], parent: null };
  const TOKEN = /<!--[\s\S]*?-->|<\/([a-z][a-z0-9]*)>|<([a-z][a-z0-9]*)((?:\s+[a-z][a-z0-9-]*(?:="[^"<>]*")?)*)\s*>|[^<]+/y;
  let cur = root, i = 0;
  while (i < html.length) {
    TOKEN.lastIndex = i;
    const m = TOKEN.exec(html);
    if (!m) throw new Error('unparsable html at ' + i + ': ' + html.slice(i, i + 80));
    i = TOKEN.lastIndex;
    if (m[0].startsWith('<!--')) continue;
    if (m[1]) {
      if (cur.tag !== m[1]) throw new Error(`</${m[1]}> closes <${cur.tag}> at ${i}`);
      cur = cur.parent;
    } else if (m[2]) {
      const el = { tag: m[2], attrs: {}, kids: [], parent: cur };
      for (const a of m[3].matchAll(/([a-z][a-z0-9-]*)(?:="([^"]*)")?/g)) {
        if (Object.hasOwn(el.attrs, a[1])) throw new Error('duplicate attribute ' + a[1] + ' on <' + m[2] + '>');
        el.attrs[a[1]] = a[2] === undefined ? '' : decode(a[2]);
      }
      cur.kids.push(el);
      if (!VOID.has(m[2])) cur = el;
    } else cur.kids.push({ text: decode(m[0]), parent: cur });
  }
  if (cur !== root) throw new Error('unclosed <' + cur.tag + '>');
  return root;
}
function* walk(n) { for (const k of n.kids || []) if (k.tag) { yield k; yield* walk(k); } }
const els = (n, pred = () => true) => [...walk(n)].filter(pred);
const hasCls = (el, c) => String(el.attrs.class || '').split(/\s+/).includes(c);
const cls = (n, c) => els(n, (e) => hasCls(e, c));
const attrs = (n, k, v) => els(n, (e) => Object.hasOwn(e.attrs, k) && (v === undefined || e.attrs[k] === v));
const text = (n) => (n.text !== undefined ? n.text : (n.kids || []).map(text).join(''));
const flat = (n) => text(n).replace(/\s+/g, ' ').trim();
// text with each icons.js icon read as [name] (an icon has no text of its own)
const shown = (n) => (n.text !== undefined ? n.text : n.tag === 'svg' ? '[' + ((n.kids.find((k) => k.tag === 'use') || { attrs: {} }).attrs.href || '').replace('#i-', '') + ']'
  : (n.kids || []).map(shown).join(''));
const flatShown = (n) => shown(n).replace(/\s+/g, ' ').trim();
const marks = (html) => html.replace(/<svg class="ic[^"]*" aria-hidden="true" focusable="false"><use href="#i-([a-z0-9-]+)"><\/use><\/svg>/g, '[$1]');
const block = (root, id) => { const hit = attrs(root, 'data-block', id); assert.equal(hit.length, 1, 'one element for block ' + id); return hit[0]; };
const blocks = (root) => attrs(root, 'data-block').map((e) => e.attrs['data-block']);
const panel = (root) => { const p = cls(root, 'cv-panel'); assert.equal(p.length, 1, 'exactly one panel'); return p[0]; };
// the old card list (renderOverview) for one conversation, live
function oldCard(ctx, s, ui = {}) {
  const tab = { '나를 기다림': 'wait', '진행 중': 'run', '끝남': 'done' }[s.tab];
  return ctx.BriefView.renderOverview({ generatedAt: NOW, sessions: [s] }, { tab, live: true, answers: {}, expanded: {}, wallNow: WALL, ...ui });
}

test('prev line: with ctx.windowLive the first child precedes the header outside every block', () => {
  const ctx = load();
  for (const sub of SUB_KEYS) {
    const html = ctx.BriefConvo.render(A, { sub }, { now: NOW, windowLive: 'a185' });
    const root = parse(html), page = cls(root, 'cv-page')[0], line = cls(root, 'cv-prevline')[0];
    assert.ok(line, 'previous-conversation line exists');
    assert.equal(page.kids[0], line);
    assert.equal(page.kids[1], cls(root, 'cv-head')[0]);
    assert.equal(line.tag, 'p');
    assert.equal(flat(line), '이전 대화 보는 중 · 지금 대화로');
    assert.equal(line.attrs.role, undefined);
    assert.equal(line.attrs['data-block'], undefined);
    const go = cls(line, 'cv-prevgo')[0];
    assert.deepEqual(go.attrs, { type: 'button', class: 'cv-prevgo', 'data-sh': 'open', 'data-sid': 'a185' });
    for (let p = go; p; p = p.parent) assert.equal(p.attrs['data-block'], undefined);
  }
});

test('prev line: without ctx.windowLive the output is byte-identical to the base render', () => {
  const ctx = load();
  // Exact render() snapshot from Task4 HEAD 086da0d, using the same unchanged
  // helpers and clock in a separate realm so local date formatting stays portable.
  const baseline = load(), source = read('src/page/convo-view.js');
  const start = source.indexOf('  function render(session, ui, ctx) {');
  const end = source.indexOf('\n  g.BriefConvo =', start);
  assert.ok(start >= 0 && end > start);
  vm.runInContext(source.slice(0, start) + `
  function render(session, ui, ctx) {
    var s = obj(session) || {};
    var u = obj(ui) || {};
    var now = toMs(obj(ctx) ? ctx.now : null);
    var U = { live: u.live === true, answers: obj(u.answers) || {}, expanded: obj(u.expanded) || {}, focus: obj(u.focus), wallNow: num(u.wallNow),
      decision: ctx && typeof ctx.decision === 'function' ? ctx.decision : null, checked: ctx && typeof ctx.checked === 'function' ? ctx.checked : null };
    var sid = str(s.id), sub = subOf(u, sid), panelId = 'cvp-' + safeId(sid);
    var counts = countsOf(s);
    var fold = ctx && obj(ctx.fold) && obj(s.folded) ? ctx.fold : null;
    var body = fold ? foldPanel(s, fold) : sub === 'plan' ? planPanel(s, U, now) : sub === 'wk' ? workersPanel(s, U) : sub === 'dec' ? decisionsPanel(s, U, now)
      : sub === 'rep' ? reportsPanel(s, U, now) : overview(s, U, now, counts);
    var name = SUBS.filter(function (t) { return t[0] === sub; })[0][1];
    return '<div class="cv-page" data-sid="' + esc(sid) + '" data-sub="' + sub + '">' + header(s, U, now) + subTabs(s, sub, counts, panelId) +
      '<div class="ann-tray" data-ann-tray="' + esc(sid) + '"></div>' +
      '<section class="cv-panel" id="' + panelId + '" role="tabpanel" data-sub="' + sub + '" aria-label="' + name + '"' +
      (obj(s.folded) ? ' tabindex="-1" data-fold-focus' : '') + '>' + body + '</section></div>';
  }
` + source.slice(end), baseline);
  SUB_KEYS.forEach(sub => {
    const html = render(ctx, A, sub);
    assert.equal(html, render(baseline, A, sub), sub);
    const folded = { ...A, folded: { reports: 5, decisions: 2 } };
    assert.equal(ctx.BriefConvo.render(folded, { sub }, { now: NOW, fold: { status: 'loading' } }),
      baseline.BriefConvo.render(folded, { sub }, { now: NOW, fold: { status: 'loading' } }));
    for (const windowLive of [undefined, null, '', false, 185, {}]) {
      assert.equal(ctx.BriefConvo.render(A, { sub, live: true, expanded: {}, answers: {}, wallNow: WALL }, { now: NOW, windowLive }), html);
    }
  });
});

test('prev line: the folded placeholder also carries the line', () => {
  const ctx = load(), s = { ...A, folded: { reports: 5, decisions: 2 } };
  for (const status of ['loading', 'error', 'restart']) {
    const root = parse(ctx.BriefConvo.render(s, {}, { now: NOW, windowLive: 'a185', fold: { status, reason: 'network' } }));
    assert.ok(cls(root, 'cv-prevline')[0], 'folded previous-conversation line exists');
    assert.equal(cls(root, 'cv-page')[0].kids[0], cls(root, 'cv-prevline')[0]);
    assert.equal(cls(root, 'cv-fold').length, 1);
    assert.equal(cls(root, 'cv-prevgo')[0].attrs['data-sid'], 'a185');
  }
});

test('prev line: a hostile sid is escaped', () => {
  const ctx = load();
  const html = ctx.BriefConvo.render(A, {}, { now: NOW, windowLive: HOSTILE });
  const root = parse(html), go = cls(root, 'cv-prevgo')[0];
  assert.equal(go.attrs['data-sid'], HOSTILE);
  assert.equal(Object.keys(go.attrs).length, 4);
  assert.equal(els(root, e => e.tag === 'script').length, 0);
  assert.ok(!html.includes(HOSTILE));
});

// ---- fixture -----------------------------------------------------------------------------------------------------------

test('fixture: every C-VM, C-NOTE and C-REPORT field, and one PNG, JPEG and WebP named by their sha256', () => {
  for (const s of FIXTURE.sessions) {
    assert.equal(typeof s.alive, 'boolean', s.id + ' alive');
    assert.ok(Number.isInteger(s.briefSeq), s.id + ' briefSeq');
    for (const k of ['briefPath', 'sessionFile']) assert.ok(typeof s[k] === 'string' && /^[A-Z]:\//.test(s[k]), s.id + ' ' + k);
    assert.ok(Array.isArray(s.todo.items) && Number.isInteger(s.todo.more), s.id + ' todo');
    assert.ok(s.attachments.length > 0 && s.attachments.every((a) => typeof a.label === 'string' && typeof a.path === 'string'), s.id + ' attachments');
    assert.deepEqual(s.attachments[0], { label: '대화 id', path: s.id });
    for (const [k, v] of Object.entries(s.blockSources)) {
      assert.match(k, BLOCK);
      assert.ok(v.paths.length > 0 && new Set(v.paths).size === v.paths.length, k + ' paths');
    }
    assert.ok(Array.isArray(s.notes) && Array.isArray(s.reports), s.id + ' notes/reports');
  }
  assert.deepEqual(new Set(FIXTURE.sessions.map((s) => s.alive)), new Set([true, false]));
  assert.ok(A.answerKinds.includes('annotation'));
  assert.deepEqual(A.notes.map((n) => n.delivery.replace(/\d\d:\d\d$/, 'hh:mm')).sort(),
    ['대기: 그 대화가 다시 열리면 전달', '대기: 작업이 끝나면 전달', '전달 중', '전달됨 ⏱hh:mm'].sort());
  for (const n of A.notes) assert.deepEqual(Object.keys(n).sort(), ['at', 'delivery', 'key', 'preview']);
  assert.deepEqual(A.reports.map((r) => r.status).sort(), ['결정 기다림', '답함', '참고'].sort());
  for (const r of A.reports) {
    assert.deepEqual(Object.keys(r).sort(), ['at', ...(r.blocks !== undefined ? ['blocks'] : []), 'decisionId', 'id', 'images', 'status', 'summary', 'title']);
    for (const im of r.images) assert.deepEqual(Object.keys(im).sort(), ['alt', 'h', 'option', 'path', 'src', 'w']);
  }
  const files = fs.readdirSync(ASSET_DIR).sort();
  assert.deepEqual(files.map((f) => f.split('.')[1]).sort(), ['jpg', 'png', 'webp']);
  const MAGIC = { png: (b) => b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])),
    jpg: (b) => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff, webp: (b) => b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WEBP' };
  for (const f of files) {
    const bytes = fs.readFileSync(path.join(ASSET_DIR, f));
    const [sha, ext] = f.split('.');
    assert.equal(crypto.createHash('sha256').update(bytes).digest('hex'), sha, f + ' is named by its sha256');
    assert.ok(bytes.length <= 4096, f + ' <= 4 KiB');
    assert.ok(MAGIC[ext](bytes), f + ' magic bytes');
  }
  const srcs = FIXTURE.sessions.flatMap((s) => s.reports.flatMap((r) => r.images.map((im) => im.src)));
  assert.deepEqual([...new Set(srcs)].sort(), files.map((f) => 'assets/' + f).sort(), 'every image src is one of the committed files');
});

// ---- the view.js kit ---------------------------------------------------------------------------------------------------

test('BriefView.kit hands out the card list\'s own building blocks: same functions, same markup as renderOverview', () => {
  const ctx = load();
  const kit = ctx.BriefView.kit;
  assert.deepEqual(Object.keys(kit).sort(), ['answerBox', 'appliedChip', 'confirmRow', 'copyBtn', 'decisionCard', 'esc', 'flowSvg', 'row', 'sentLine', 'truthChip', 'whereLabel']);
  assert.equal(kit.esc, ctx.BriefView.escapeHtml);
  const old = oldCard(ctx, A, { expanded: { ['detail:' + A.id]: true } });
  const view = { title: A.title, workName: A.workName, paneId: A.paneId, tabLabel: A.tabLabel, tabNumber: A.tabNumber, tabId: A.tabId, sessionId: A.id, __now: NOW };
  const ui = { live: true, answers: {} };
  for (const id of [97, 98]) {
    const d = A.decisions.find((x) => x.id === id);
    const card = kit.decisionCard(d, view, ui, A);
    assert.ok(card.startsWith(`<div class="dcard`) && old.includes(card), 'decision card #' + id + ' is the one renderOverview draws');
  }
  for (const c of A.changes) assert.ok(old.includes(kit.row('chg', c)), 'change row ' + c.text);
  for (const id of [91, 94]) assert.ok(old.includes(kit.sentLine(A.decisions.find((x) => x.id === id))), 'sent line #' + id);
  assert.ok(old.includes(kit.copyBtn(A.cwd)));
  assert.ok(old.includes(kit.whereLabel(A)));
});

// ---- sub-tab bar -------------------------------------------------------------------------------------------------------

test('sub-tab bar: 개요 계획 작업자 결정 보고서 in order with counts from the data; the shown one is selected and drawn alone', () => {
  const ctx = load();
  const expected = {
    [A.id]: { ov: '', plan: '4/8', wk: '3', dec: '2', rep: '3' }, // 4 of 8 plan tasks done, 3 workers, 2 open decisions, 3 reports
    [B.id]: { ov: '', plan: '2/7', wk: '', dec: '', rep: '' }, // no plan: auto's todo counts
    [C.id]: { ov: '', plan: '', wk: '', dec: '', rep: '' },
  };
  for (const s of FIXTURE.sessions) {
    for (const sub of SUB_KEYS) {
      const root = parse(render(ctx, s, sub));
      const tabs = cls(root, 'stabs');
      assert.equal(tabs.length, 1);
      assert.equal(tabs[0].attrs.role, 'tablist');
      const btns = els(tabs[0], (e) => e.tag === 'button');
      assert.deepEqual(btns.map((b) => b.attrs['data-sub']), SUB_KEYS);
      assert.deepEqual(btns.map((b) => b.kids[0].text), ['개요', '계획', '작업자', '결정', '보고서']);
      for (const b of btns) {
        assert.deepEqual([b.attrs.role, b.attrs['data-act'], b.attrs['data-sid']], ['tab', 'sub', s.id]);
        assert.equal(b.attrs['aria-selected'], b.attrs['data-sub'] === sub ? 'true' : 'false');
        assert.equal(hasCls(b, 'on'), b.attrs['data-sub'] === sub);
      }
      const counts = Object.fromEntries(btns.map((b) => [b.attrs['data-sub'], cls(b, 'c').map(text).join('')]));
      assert.deepEqual(counts, expected[s.id], s.id + ' counts');
      const p = panel(root);
      assert.equal(p.attrs['data-sub'], sub);
      assert.equal(p.attrs.role, 'tabpanel');
      assert.equal(btns.find((b) => b.attrs['data-sub'] === 'dec').kids.some((k) => k.tag && hasCls(k, 'o')), s.id === A.id, 'open decisions mark the 결정 count');
      assert.equal(attrs(root, 'data-ann-tray', s.id).length, 1, 'annotate.js tray slot under the sub-tabs');
    }
  }
  // the C-UI shape {sid: key} works too; an unknown key falls back to 개요
  assert.equal(panel(parse(ctx.BriefConvo.render(A, { sub: { [A.id]: 'dec' } }, { now: NOW }))).attrs['data-sub'], 'dec');
  assert.equal(panel(parse(ctx.BriefConvo.render(A, { sub: 'nope' }, { now: NOW }))).attrs['data-sub'], 'ov');
  assert.equal(panel(parse(ctx.BriefConvo.render(A, { sub: { other: 'dec' } }, { now: NOW }))).attrs['data-sub'], 'ov');
});

// ---- header ------------------------------------------------------------------------------------------------------------

test('page header: one h1 title, one summary line (chips, project, plan, tab number, time, focus button), and the cwd row', () => {
  const ctx = load();
  const s = clone(A);
  s.chips = ['작업 중', '오래됨', '이 대화는 예전 세대라 실시간 상황판을 맡지 않음 · 대화를 재시작하면 최신 상황판이 열림', '새 칩'];
  s.autoSummary = true;
  s.answerTrimmed = true;
  const root = parse(render(ctx, s, 'ov'));
  const head = block(root, 'head');
  assert.equal(head.tag, 'header');
  assert.ok(hasCls(head, 'pagehead'), 'uses shared .pagehead');
  const ico = cls(head, 'cv-ico')[0];
  assert.equal(text(ico), '#185');
  assert.ok(hasCls(ico, 'sh-h' + ((185 * 5) % 12)), 'the tab bar colour (shell.js hueOf)');
  const h1 = els(head, (e) => e.tag === 'h1')[0];
  assert.equal(text(h1), '상황판제작');
  assert.equal(h1.attrs.title, '상황판제작 #185 · 상황판 v6 대화 페이지');
  assert.equal(cls(head, 'cv-sub').length, 0, 'no duplicate title sub-header below h1');
  assert.equal(flatShown(cls(head, 'cv-plan')[0]), '[list-todo] briefing-board-redesign');
  assert.equal(shown(cls(head, 'time')[0]), '[clock] ' + hhmm(A.lastActivityAt));
  assert.ok(shown(cls(head, 'cv-cwd')[0]).startsWith('[folder]'), 'the cwd row');
  assert.deepEqual(attrs(head, 'data-act', 'focus').map((b) => b.attrs['data-session']), [A.id]);
  // the chips are the old card header's, stale-generation chip markup included
  const chipsOf = (el) => cls(el, 'chip').map((c) => [c.attrs.class, text(c), c.attrs.style || '', c.attrs.title || '']);
  const oldRoot = parse(oldCard(ctx, s));
  const oldHead = els(oldRoot, (e) => e.tag === 'article')[0].kids.find((k) => k.tag && hasCls(k, 'ch'));
  assert.deepEqual(chipsOf(cls(head, 'cv-chips')[0]), chipsOf(oldHead));
  assert.equal(chipsOf(head).length, 7);
  const cwd = cls(head, 'cv-cwd')[0];
  assert.equal(text(els(cwd, (e) => e.tag === 'code')[0]), A.cwd.replace(/^[a-zA-Z]:[\\/]+Users[\\/]+[^\\/]+/i, '~'));
  assert.equal(attrs(cwd, 'data-copy', A.cwd).length, 1);
  // a conversation outside a herdr tab: grey dot, the pane, no focus button
  const loose = parse(render(ctx, { ...clone(C), tabNumber: null, tabId: '' }, 'ov'));
  assert.equal(text(cls(loose, 'cv-ico')[0]), '·');
  assert.equal(text(els(loose, (e) => e.tag === 'h1')[0]), '옛 설치 점검');
  assert.equal(flat(cls(loose, 'cv-pane')[0]), '창 w2-p3');
  assert.equal(attrs(loose, 'data-act', 'focus').length, 0);
});

// ---- 개요 --------------------------------------------------------------------------------------------------------------

test('개요: 지금/다음 callout, flow chips with →, four summary cards with counts that open their sub-tab, then the decisions', () => {
  const ctx = load();
  const root = parse(render(ctx, A, 'ov'));
  const p = panel(root);
  const now = block(p, 'now');
  assert.equal(flat(cls(now, 'cv-hl')[0]), '지금 ' + A.headline);
  assert.equal(flat(cls(now, 'cv-next')[0]), '다음: ' + A.next);
  const flow = block(p, 'flow');
  assert.deepEqual(cls(flow, 'cv-fs').map((f) => [text(f), f.attrs.class]), A.flow.map((f) => [f.label, 'cv-fs is-' + f.state]));
  assert.deepEqual(cls(flow, 'cv-arr').map(shown), Array(A.flow.length - 1).fill('[arrow-right]'));
  const card = (k) => {
    const el = block(p, 'card/' + k);
    const go = els(el, (e) => e.tag === 'button')[0];
    assert.deepEqual([go.attrs['data-act'], go.attrs['data-sub'], go.attrs['data-sid']], ['sub', k, A.id]);
    return [flatShown(cls(el, 'scard-l')[0]), flat(cls(el, 'scard-v')[0])];
  };
  // counts from the model's rows: tasks, live workers, decisions and reports
  const running = A.live.workers.filter((w) => w.state === 'running' && !w.stale).length;
  assert.deepEqual(card('plan'), ['[list-todo] 계획', '4/8 · briefing-board-redesign']);
  assert.deepEqual(card('wk'), ['[users] 작업자', `${A.live.workers.length} · ${running}명 진행 중`]);
  assert.deepEqual(card('dec'), ['[bell] 결정', '2 대기 · 4 답함']);
  assert.deepEqual(card('rep'), ['[file-text] 보고서', '3 · ' + A.reports[0].title]);
  assert.equal(cls(p, 'grid4').length, 1);
  // open decision cards with answer boxes (dec/<id>) first, then the sent lines of answers still on their way; a settled one stays in the evidence fold
  const kit = ctx.BriefView.kit;
  for (const id of [97, 98]) {
    const el = block(p, 'dec/' + id);
    assert.equal(cls(el, 'dcard').length, 1);
    assert.equal(attrs(el, 'data-ans', String(id)).length, 1, 'answer box #' + id);
  }
  assert.deepEqual(cls(p, 'dsent').map((e) => e.attrs['data-block']), ['dec/91', 'dec/100', 'dec/94']);
  const html = render(ctx, A, 'ov');
  assert.ok(html.includes(kit.sentLine(A.decisions.find((d) => d.id === 91)).replace(/^<p/, '<p data-block="dec/91"')));
  // #90 was delivered: it shows again only while this page follows its own send
  assert.deepEqual(cls(parse(render(ctx, A, 'ov', { answers: { 90: { phase: 'sent' } } })), 'dsent').map((e) => e.attrs['data-block']), ['dec/90', 'dec/91', 'dec/100', 'dec/94']);
  assert.ok(flat(p).includes('질문창으로 옮김 · 여기서 답할 것 없음'));
  // the open-question line is the old card's markup
  const oq = (h) => /<p class="oq">[\s\S]*?<\/p>/.exec(h)[0];
  assert.equal(oq(render(ctx, B, 'ov')), oq(oldCard(ctx, B)));
  assert.ok(marks(oq(render(ctx, B, 'ov'))).includes('답할 창: <code>[app-window] 문서 #184</code> (읽기 전용): <span class="oq-t">문서 말투는 존댓말로 할까요?</span>'));
});

test('an answer on its way stays above the evidence fold even when the owner closed that fold', () => {
  const ctx = load();
  const ui = { answers: { 90: { phase: 'sent' } }, expanded: { ['cv:' + A.id + ':fold']: false } };
  const root = parse(render(ctx, A, 'ov', ui));
  const fold = cls(root, 'cv-ev-fold')[0];
  assert.ok(fold && !Object.hasOwn(fold.attrs, 'open'), 'the saved closed choice is kept');
  assert.deepEqual(cls(cls(root, 'cv-sec-dec')[0], 'dsent').map((e) => e.attrs['data-block']), ['dec/90', 'dec/91', 'dec/100']);
  assert.deepEqual(cls(fold, 'dsent').map((e) => e.attrs['data-block']), ['dec/94'], 'only the settled line stays folded');
  assert.deepEqual(cls(parse(render(ctx, A, 'ov', { answers: {} })), 'cv-ev-fold').flatMap((f) => cls(f, 'dsent')).map((e) => e.attrs['data-block']), ['dec/94'], 'an answer taken in the question window is settled history');
});

test('개요: 최근 변화 and 한 일 start collapsed inside 근거와 기록; kit rows keep their chips and every row with evidence has its path and copy in a collapsed .dt', () => {
  const ctx = load();
  const kit = ctx.BriefView.kit;
  const html = render(ctx, A, 'ov');
  const p = panel(parse(html));
  const secs = cls(p, 'cv-sec');
  const sec = (title) => secs.find((d) => flatShown(d.kids[0]).includes(title));
  assert.ok(!Object.hasOwn(sec('[plus] 새로 바뀜').attrs, 'open'), '최근 변화 starts collapsed by default');
  assert.ok(!Object.hasOwn(sec('[check] 한 일').attrs, 'open'), '한 일 starts collapsed by default');
  assert.equal(flatShown(sec('[plus] 새로 바뀜').kids[0]), '[chevron-right] [plus] 새로 바뀜 3');
  assert.equal(flatShown(sec('[check] 한 일').kids[0]), '[chevron-right] [check] 한 일 2');
  const rows = [...A.changes.map((c, i) => ['chg', 'change/12/' + i, c]), ...A.done.map((c, i) => ['done', 'done/12/' + i, c])];
  for (const [kind, id, item] of rows) {
    const li = block(p, id);
    assert.ok(hasCls(li, 'row') && hasCls(li, kind), id);
    const base = kit.row(kind, { ...item, evidence: '' }).replace(/^<li/, '<li data-block="' + id + '"');
    const dts = cls(li, 'dt');
    if (item.evidence) {
      assert.ok(html.includes(base.slice(0, -'</li>'.length) + '<details class="dt"'), id + ' is kit.row, then its 상세');
      assert.equal(dts.length, 1, id);
      assert.equal(dts[0].tag, 'details');
      assert.ok(!Object.hasOwn(dts[0].attrs, 'open'), id + ' 상세 starts collapsed');
      assert.equal(text(dts[0].kids[0]), '상세 · 증거 파일');
      const pathEl = cls(dts[0], 'path')[0];
      assert.equal(text(els(pathEl, (e) => e.tag === 'code')[0]), item.evidence.replace(/^[a-zA-Z]:[\\/]+Users[\\/]+[^\\/]+/i, '~'));
      assert.equal(attrs(pathEl, 'data-copy', item.evidence).filter((b) => hasCls(b, 'copy')).length, 1, id + ' copy button');
      assert.equal(cls(li, 'path').length, 1, id + ' path only inside the 상세');
    } else {
      assert.ok(html.includes(base), id + ' is kit.row');
      assert.equal(dts.length, 0, id);
    }
  }
  const chip = (id, c) => cls(block(p, id), c).length;
  assert.deepEqual([chip('change/12/0', 't-evidence'), chip('change/12/1', 't-changed'), chip('change/12/2', 't-reported'), chip('done/12/1', 't-unverified')], [1, 1, 1, 1]);
  assert.deepEqual([chip('change/12/0', 'a-candidate'), chip('change/12/2', 'a-none')], [1, 1]);
});

test('overview flow direction slots are decorative Lucide SVGs and labels retain literal arrows', () => {
  const ctx = load(), s = clone(A);
  s.flow[0].label = 'label → literal ▾';
  const flow = block(parse(render(ctx, s, 'ov')), 'flow');
  assert.equal(text(cls(flow, 'cv-fs')[0]), s.flow[0].label);
  const arrows = cls(flow, 'cv-arr');
  assert.equal(arrows.length, s.flow.length - 1);
  for (const arrow of arrows) {
    assert.equal(arrow.attrs['aria-hidden'], 'true');
    assert.equal(text(arrow), '');
    const svg = els(arrow, e => e.tag === 'svg');
    assert.equal(svg.length, 1);
    assert.equal(svg[0].attrs['aria-hidden'], 'true');
    assert.equal(svg[0].attrs.focusable, 'false');
    assert.deepEqual(els(svg[0], e => e.tag === 'use').map(e => e.attrs.href), ['#i-arrow-right']);
  }
  s.flow = [s.flow[0]];
  assert.equal(cls(block(parse(render(ctx, s, 'ov')), 'flow'), 'cv-arr').length, 0);
  s.flow = [];
  assert.equal(attrs(parse(render(ctx, s, 'ov')), 'data-block', 'flow').length, 0);
});

test('개요: 보낸 피드백 lists notes[] with their delivery strings; 이 대화 자료 lists the attachments in C-VM order with copy', () => {
  const ctx = load();
  const p = panel(parse(render(ctx, A, 'ov')));
  const notes = cls(p, 'cv-notes')[0];
  assert.ok(!Object.hasOwn(notes.attrs, 'open'));
  assert.equal(flatShown(notes.kids[0]), '[chevron-right] [send] 보낸 피드백 4');
  const CLASS = { '전달됨': 's-done', '전달 중': 'x-busy', '대기: 작업이 끝나면 전달': 'x-stale', '대기: 그 대화가 다시 열리면 전달': 'x-stale' };
  for (const n of A.notes) {
    const li = block(notes, 'note/' + n.key);
    assert.equal(text(cls(li, 'rt')[0]), n.preview);
    assert.equal(shown(cls(li, 'time')[0]), '[clock] ' + hhmm(n.at));
    const chip = cls(li, 'chip')[0];
    assert.equal(shown(chip), n.delivery.replace('⏱', '[clock]'), 'the delivery string, its stopwatch drawn as the clock icon');
    assert.ok(hasCls(chip, CLASS[n.delivery.replace(/ ⏱\d\d:\d\d$/, '')]), n.delivery);
  }
  const none = cls(parse(render(ctx, B, 'ov')), 'cv-notes')[0];
  assert.deepEqual([flatShown(none.kids[0]), text(cls(none, 'cv-empty')[0])], ['[chevron-right] [send] 보낸 피드백 0', '아직 보낸 피드백 없음']);
  const att = cls(p, 'att')[0];
  assert.equal(att.tag, 'details');
  assert.ok(!Object.hasOwn(att.attrs, 'open'));
  assert.equal(flatShown(att.kids[0]), `[chevron-right] [paperclip] 이 대화 자료 ${A.attachments.length} (AI에게 "이거 고쳐줘" 할 때 같이 붙음)`);
  const rows = cls(att, 'path');
  assert.deepEqual(rows.map((r) => r.attrs['data-block']), A.attachments.map((_, n) => 'att/' + n), 'C-VM order');
  rows.forEach((r, n) => {
    assert.equal(text(cls(r, 'lb')[0]), A.attachments[n].label);
    assert.equal(text(els(r, (e) => e.tag === 'code')[0]), A.attachments[n].path.replace(/^[a-zA-Z]:[\\/]+Users[\\/]+[^\\/]+/i, '~'));
    assert.equal(attrs(r, 'data-copy', A.attachments[n].path).length, 1);
  });
});

// ---- 계획 --------------------------------------------------------------------------------------------------------------

test('계획: the box plan view is BriefPlanView.render output byte for byte inside div.plan-host; no fallback table with a plan', () => {
  const ctx = load();
  const id = A.plan.planId;
  for (const expanded of [{}, { ['plan:' + id]: true }, { ['plan:' + id]: true, ['plan-tasks:' + id]: true, ['plan-out:' + id]: true }]) {
    const html = render(ctx, A, 'plan', { expanded });
    const open = '<div class="plan-host">', close = '</div><!--plan-host-->';
    const inner = html.slice(html.indexOf(open) + open.length, html.indexOf(close));
    assert.ok(html.indexOf(open) > 0 && html.indexOf(close) > 0);
    assert.equal(inner, ctx.BriefPlanView.render(A.plan, NOW, { esc: ctx.BriefView.escapeHtml, expanded }), JSON.stringify(expanded));
    const p = panel(parse(html));
    assert.equal(cls(p, 'cv-fb').length, 0, 'A has todo items but a plan: no fallback');
    assert.ok(!blocks(p).some((b) => b.startsWith('plan/')), 'plan elements keep data-anchor only');
    if (Object.keys(expanded).length) assert.ok(attrs(p, 'data-anchor').length > 0, 'the box view keeps its anchors');
    assert.equal(cls(p, Object.keys(expanded).length ? 'plan-expanded' : 'plan-collapsed').length, 1);
    assert.ok(flat(cls(p, 'cv-auto')[0]).includes('todo 현재: 5. 대화 페이지 모듈 · 다음: 7. 컨트롤러 통합 · 4/12'), 'the old ⚙ 자동 정보 lines');
  }
});

test('계획 without a plan: work name as goal, progress bar and the todo table (#/할 일/상태), rows plan/todo/<i>', () => {
  const ctx = load();
  const p = panel(parse(render(ctx, B, 'plan')));
  const fb = cls(p, 'cv-fb');
  assert.equal(fb.length, 1);
  assert.equal(shown(cls(fb[0], 'cv-goal')[0]), '[target] readme-pass');
  assert.ok(els(fb[0], (e) => e.tag === 'h3').some((h) => text(h) === '할 일 2/7'));
  const bar = cls(fb[0], 'prog')[0];
  assert.deepEqual([bar.attrs.role, bar.attrs['aria-valuenow'], bar.attrs['aria-valuemax']], ['progressbar', '2', '7']);
  assert.equal(bar.kids[0].attrs.style, 'width:29%');
  const table = els(fb[0], (e) => e.tag === 'table')[0];
  assert.deepEqual(els(table, (e) => e.tag === 'th').map(text), ['#', '할 일', '상태']);
  const rows = els(table, (e) => e.tag === 'tr' && e.attrs['data-block']);
  assert.deepEqual(rows.map((r) => r.attrs['data-block']), B.todo.items.map((_, i) => 'plan/todo/' + i));
  assert.deepEqual(rows.map((r) => r.kids.map(shown)), [
    ['1', '열기 절', '[check] 완료'], ['2', '화면 구성 표', '[check] 완료'], ['3', '화면 구성 절', '[clock] 진행 중'], ['4', '주석 보내기 절', '[list-todo] 남음'], ['5', '옛 목차 지우기', '[x] 취소'],
  ]);
  assert.ok(flat(p).includes('외 2개'));
  assert.equal(cls(p, 'plan-host').length, 0);
  // the same conversation with a plan: the plan view, no fallback
  const withPlan = panel(parse(render(ctx, { ...clone(B), plan: clone(A.plan) }, 'plan')));
  assert.deepEqual([cls(withPlan, 'plan-host').length, cls(withPlan, 'cv-fb').length], [1, 0]);
});

test('failure: plan null and no todo shows 이 대화에는 계획이 없어 and does not throw', () => {
  const ctx = load();
  const none = [clone(C), { ...clone(C), plan: null, todo: undefined }, { id: 'bare', plan: null }, { ...clone(B), todo: { items: [], more: 0 }, auto: undefined, workName: '' }, { id: 'named', plan: null, workName: 'named' }];
  for (const s of none) {
    let html;
    assert.doesNotThrow(() => { html = render(ctx, s, 'plan'); });
    const p = panel(parse(html));
    assert.equal(flat(p), '이 대화에는 계획이 없어', s.id);
    assert.equal(cls(p, 'cv-fb').length, 0);
  }
});

test('계획: a conversation running another one\'s plan shows the plan link line and opens the owner', () => {
  const ctx = load();
  const s = { ...clone(C), planLink: { planId: A.plan.planId, ownerId: A.id, source: { slug: 'briefing-board-redesign' }, stage: 'running', goal: A.plan.goal } };
  const html = render(ctx, s, 'plan');
  assert.ok(html.includes(ctx.BriefPlanView.renderLink(s.planLink, { esc: ctx.BriefView.escapeHtml })));
  const p = panel(parse(html));
  assert.deepEqual(attrs(p, 'data-sh', 'open').map((b) => [b.attrs['data-sid'], b.attrs['data-sub']]), [[A.id, 'plan']]);
  assert.ok(!flat(p).includes('이 대화에는 계획이 없어'));
});

// ---- 작업자 ------------------------------------------------------------------------------------------------------------

test('작업자: section h2 + active BriefWorkersView rows on top, finished workers in a collapsed .fold with data-block="wk/<id>"', () => {
  const ctx = load();
  const expanded = { 'worker:st_01a14958': true };
  const html = render(ctx, A, 'wk', { expanded });
  const p = panel(parse(html));
  assert.equal(flat(cls(p, 'sec-h2')[0]), '작업자 ' + A.live.workers.length);
  const rows = cls(p, 'w-row');
  assert.equal(rows.length, A.live.workers.length);
  for (const r of rows) assert.equal(r.attrs['data-block'], 'wk/' + r.attrs['data-worker']);
  const wkFold = cls(p, 'cv-wk-fold')[0];
  assert.ok(wkFold && !Object.hasOwn(wkFold.attrs, 'open'), 'finished workers start collapsed in .fold');
  assert.equal(cls(wkFold, 'w-row').length, 2, 'done workers are inside the fold');
  assert.equal(cls(p, 'w-todos').length, 1, 'the todo toggle still expands');
  assert.equal(flat(panel(parse(render(ctx, B, 'wk')))), '작업자 없음');
});

// ---- 결정 --------------------------------------------------------------------------------------------------------------

test('결정: section h2, open cards, 보류됨 fold with 다시 열기, and 결정 기록 fold with a one-row-per-decision table (# / 질문 / 내 답 / 결과 / 전달)', () => {
  const ctx = load();
  const p = panel(parse(render(ctx, A, 'dec')));
  assert.equal(flat(cls(p, 'sec-h2')[0]), '결정 2');
  for (const id of [97, 98]) assert.equal(cls(block(p, 'dec/' + id), 'dcard').length, 1);
  assert.equal(cls(p, 'dsent').length, 0, 'the history list carries the delivery here');
  const held = cls(p, 'held-decs')[0];
  assert.ok(!Object.hasOwn(held.attrs, 'open'), '보류됨 starts collapsed');
  assert.equal(flatShown(held.kids[0]), '[chevron-right] 보류됨 1개');
  assert.deepEqual(attrs(block(held, 'dec/92'), 'data-act', 'ans-reopen').map((b) => b.attrs['data-id']), ['92']);
  const histFold = cls(p, 'cv-hist-fold')[0];
  assert.ok(histFold && !Object.hasOwn(histFold.attrs, 'open'), '결정 기록 starts collapsed');
  const table = cls(p, 'cv-hist')[0];
  assert.equal(table.tag, 'table');
  const heads = els(table, (e) => e.tag === 'th');
  assert.deepEqual(heads.map(text), ['#', '질문', '내 답', '결과', '전달'], 'each history field keeps its column heading');
  assert.ok(heads.every((h) => h.attrs.scope === 'col'), 'headings label their columns for assistive tech');
  const rows = cls(table, 'cv-hist-row');
  assert.ok(rows.every((r) => r.tag === 'tr' && r.kids.every((k) => k.tag === 'td')));
  assert.deepEqual(rows.map((r) => r.attrs['data-block']), ['dec/90', 'dec/91', 'dec/94', 'dec/100']);
  assert.deepEqual(rows.map((r) => r.kids.map(shown)), [
    ['#90', '알림 띠는 어디에 둘까요?', 'A · 탭 바 위', '레일과 사이드바를 가리지 않음', A.decisions[0].delivery.replace('⏱', '[clock]')],
    ['#91', '사이드바 기본 폭은?', '답글 “260으로 하되 끌어서 바꿀 수 있게 해 줘”', '-', '대기: 작업이 끝나면 전달'],
    ['#94', '시안 v7 주석 창 위치', '답글 “고른 곳 아래, 넘치면 위로”', '-', '질문창에서 답 받음'],
    ['#100', '사이드바 입력 값', '너비=280', '-', '대기: 작업이 끝나면 전달'],
  ]);
  assert.deepEqual(rows.map((r) => cls(r, 'chip')[0].attrs.class), ['chip s-done', 'chip x-stale', 'chip x-info', 'chip x-stale']);
  assert.ok(flat(p).includes('질문창으로 옮김 · 여기서 답할 것 없음'));
  // a delivery proof without a delivery string, an answer without one
  const s = clone(A);
  delete s.decisions[0].delivery;
  s.decisions[1].delivery = '';
  const rows2 = cls(cls(panel(parse(render(ctx, s, 'dec'))), 'cv-hist')[0], 'cv-hist-row');
  assert.deepEqual(rows2.slice(0, 2).map((r) => shown(r.kids[4])), ['전달됨 [clock]' + hhmm(A.decisions[0].receipt.deliveredAt), '전달 기다림']);
  const empty = panel(parse(render(ctx, B, 'dec')));
  assert.ok(flat(empty).includes('답을 기다리는 결정 없음'));
  assert.ok(flat(empty).includes('결정 기록'));
  assert.ok(flat(empty).includes('아직 답한 결정 없음'));
});

// ---- 보고서 ------------------------------------------------------------------------------------------------------------

test('보고서: callout header, side-by-side .ropt images with the decision\'s options, 추천 and 이걸로 고르기 (data-dec/data-opt)', () => {
  const ctx = load();
  const p = panel(parse(render(ctx, A, 'rep')));
  assert.deepEqual(cls(p, 'rep').map((r) => r.attrs['data-block']), ['rep/r1', 'rep/r2', 'rep/r3']);
  const r1 = block(p, 'rep/r1');
  assert.equal(flatShown(cls(r1, 'rep-t')[0]), A.reports[0].title + '결정 기다림[clock] ' + hhmm(A.reports[0].at));
  assert.equal(cls(r1, 'chip')[0].attrs.class, 'chip s-needs_decision');
  assert.equal(text(cls(r1, 'rep-sum')[0]), A.reports[0].summary);
  assert.equal(shown(cls(r1, 'rep-dq')[0]), '[bell] #97 상황판 대화 구분은 어느 시안으로 갈까요?');
  assert.equal(shown(cls(r1, 'rep-hint')[0]), '[map-pin] 그림을 누르면 그 자리에 주석이 붙어');
  const d97 = A.decisions.find((d) => d.id === 97);
  const cells = cls(cls(r1, 'rgrid')[0], 'ropt');
  assert.deepEqual(cells.map((c) => c.attrs['data-block']), ['rep/r1/img/0', 'rep/r1/img/1', 'rep/r1/img/2']);
  cells.forEach((c, n) => {
    const im = A.reports[0].images[n];
    const img = els(c, (e) => e.tag === 'img')[0];
    assert.deepEqual([img.attrs.src, img.attrs.alt, img.attrs.loading, img.attrs.width, img.attrs.height], [im.src, im.alt, 'lazy', '200', '125']);
    assert.equal(text(cls(c, 'nm')[0]), im.option + ' · ' + d97.options[im.option].text + (im.option === 'C' ? ' 추천' : ''));
    assert.equal(text(cls(c, 'nt')[0]), d97.options[im.option].consequence);
    assert.equal(hasCls(c, 'rec'), im.option === 'C', 'recommendation C');
    const pick = attrs(c, 'data-act', 'ans-pick');
    assert.equal(pick.length, 1);
    assert.deepEqual([pick[0].tag, pick[0].attrs['data-dec'], pick[0].attrs['data-opt'], text(pick[0])], ['button', '97', im.option, '이걸로 고르기']);
    assert.equal(Object.hasOwn(pick[0].attrs, 'disabled'), false, 'an open decision: the button works');
  });
  // text-only report: one callout and no pin hint; a report of an answered decision (#90, answered A): its button is off
  // with 이미 답했거나 닫힌 결정 and the chosen option is highlighted
  const r2 = block(p, 'rep/r2');
  assert.deepEqual([cls(r2, 'rgrid').length, cls(r2, 'rep-head').length, cls(r2, 'chip')[0].attrs.class, cls(r2, 'rep-hint').length], [0, 1, 'chip x-info', 0]);
  assert.equal(text(cls(r2, 'rep-sum')[0]), A.reports[1].summary);
  const r3 = block(p, 'rep/r3');
  const off = attrs(r3, 'data-act', 'ans-pick');
  assert.deepEqual([cls(r3, 'chip')[0].attrs.class, off.length, Object.hasOwn(off[0].attrs, 'disabled'), off[0].attrs.title, cls(r3, 'ropt').length],
    ['chip s-done', 1, true, '이미 답했거나 닫힌 결정', 1]);
  assert.deepEqual(cls(r3, 'rep-closed').map(text), ['이미 답했거나 닫힌 결정']);
  assert.ok(hasCls(cls(r3, 'ropt')[0], 'chosen'));
  assert.equal(flat(panel(parse(render(ctx, B, 'rep')))), '보고서 없음');
});

test('보고서 이걸로 고르기: the picked option shows the decision answer box\'s own confirm row in place; the send state stays on that option; an answered or closed decision turns every button off with 이미 답했거나 닫힌 결정 and the chosen option is highlighted', () => {
  const ctx = load();
  const kit = ctx.BriefView.kit;
  const CLOSED = '이미 답했거나 닫힌 결정';
  const report = (html) => block(panel(parse(html)), 'rep/r1');
  const cells = (r) => cls(r, 'ropt');
  const picks = (c) => attrs(c, 'data-act', 'ans-pick');
  const off = (r) => cells(r).map((c) => picks(c).map((b) => Object.hasOwn(b.attrs, 'disabled')));
  let r = report(render(ctx, A, 'rep'));
  assert.deepEqual(off(r), [[false], [false], [false]], 'nothing picked: every option can be picked');
  assert.equal(cls(r, 'rep-closed').length, 0);
  // B picked: its button gives way to the confirm row the decision card draws; A and C can still be picked instead
  const answers = { 97: { confirm: { option: 'B' }, phase: '', error: '' } };
  const html = render(ctx, A, 'rep', { answers });
  const row = kit.confirmRow(97, A, { option: 'B' }, 'rep');
  assert.ok(html.includes(row), 'the answer box\'s own confirm row');
  const dc = /<div class="ans-confirm"[\s\S]*?<\/div>/.exec(render(ctx, A, 'dec', { answers }))[0];
  assert.equal(dc.replaceAll('data-where="dc"', 'data-where="rep"'), row, 'the very row of the decision card');
  r = report(html);
  const [ca, cb, cc] = cells(r);
  assert.equal(flatShown(cls(cb, 'ans-confirm')[0]), '[app-window] 상황판제작 #185 대화에 B를 보낼까요?보내기취소');
  assert.deepEqual(attrs(cb, 'data-act', 'ans-send').map((b) => [b.attrs['data-id'], b.attrs['data-where']]), [['97', 'rep']]);
  assert.deepEqual([picks(ca).length, picks(cb).length, picks(cc).length, cls(ca, 'ans-confirm').length], [1, 0, 1, 0]);
  assert.deepEqual(off(r), [[false], [], [false]]);
  // a refusal that can be retried keeps the row, with its error under it
  r = report(render(ctx, A, 'rep', { answers: { 97: { confirm: { option: 'B' }, phase: '', error: 'e1' } } }));
  assert.deepEqual([cls(cells(r)[1], 'ans-confirm').length, cls(cells(r)[1], 'ans-err').map(text)], [1, ['e1']]);
  // sending, sent, refused for good: the state shows on B where 보내기 was pressed, every other button is off, no 보내기 anywhere
  for (const [a, cl, want] of [
    [{ phase: 'sending', confirm: { option: 'B' }, sentOption: 'B' }, 'ans-state', '보내는 중…'],
    [{ phase: 'sent', confirm: null, sentOption: 'B' }, 'ans-state', '보냄 · 전달 상태 기다리는 중…'],
    [{ phase: 'closed', confirm: null, sentOption: 'B', error: CLOSED }, 'ans-err', CLOSED],
  ]) {
    r = report(render(ctx, A, 'rep', { answers: { 97: a } }));
    assert.deepEqual(cls(cells(r)[1], cl).map(text), [want], a.phase);
    assert.deepEqual(off(r), [[true], [], [true]], a.phase + ': nothing to press twice');
    assert.equal(attrs(r, 'data-act', 'ans-send').length, 0, a.phase);
    assert.deepEqual([cls(r, 'chip')[0].attrs.class, cls(r, 'chosen').length], ['chip s-needs_decision', 0], a.phase + ': status and choice stay the model\'s');
  }
  // a reply sent from the decision card (no option of this report): its state shows once, under the header
  r = report(render(ctx, A, 'rep', { answers: { 97: { phase: 'sending', confirm: { text: '답글' }, sentOption: '' } } }));
  assert.deepEqual(cls(r, 'ans-state').map(text), ['보내는 중…']);
  assert.deepEqual(off(r), [[true], [true], [true]]);
  // answered (here or elsewhere): every button off with the note, the chosen option highlighted; a stale confirm shows nothing
  const s = clone(A);
  Object.assign(s.decisions.find((d) => d.id === 97), { answered: true, answer: { option: 'A', text: '', at: NOW } });
  s.reports[0].status = '답함';
  r = report(render(ctx, s, 'rep', { answers }));
  assert.deepEqual(off(r), [[true], [true], [true]]);
  assert.deepEqual(cells(r).map((c) => picks(c)[0].attrs.title), [CLOSED, CLOSED, CLOSED]);
  assert.deepEqual(cls(r, 'rep-closed').map(text), [CLOSED]);
  assert.deepEqual([attrs(r, 'data-act', 'ans-send').length, cls(r, 'ans-confirm').length], [0, 0]);
  assert.deepEqual(cells(r).map((c) => hasCls(c, 'chosen')), [true, false, false]);
  assert.deepEqual(cls(cells(r)[0], 'cv-chosen').map(shown), ['[check] 고른 안']);
  assert.equal(cls(r, 'chip')[0].attrs.class, 'chip s-done');
  // closed without an answer (held, timed out): off with the note, nothing highlighted
  const h = clone(A);
  Object.assign(h.decisions.find((d) => d.id === 97), { closed: true, held: true });
  h.reports[0].status = '참고';
  r = report(render(ctx, h, 'rep'));
  assert.deepEqual([off(r), cls(r, 'rep-closed').map(text), cls(r, 'chosen').length], [[[true], [true], [true]], [CLOSED], 0]);
  // the file page: no buttons and no note; the chosen option is still highlighted
  r = report(render(ctx, s, 'rep', { live: false }));
  assert.deepEqual([attrs(r, 'data-act', 'ans-pick').length, cls(r, 'rep-closed').length, cells(r).map((c) => hasCls(c, 'chosen'))], [0, 0, [true, false, false]]);
  // a hostile tab label and option text stay text in the confirm row and the option card
  const evil = clone(A);
  evil.tabLabel = HOSTILE;
  evil.decisions.find((d) => d.id === 97).options.B.text = HOSTILE;
  r = report(render(ctx, evil, 'rep', { answers }));
  assert.ok(flatShown(cls(r, 'ans-confirm')[0]).includes('[app-window] ' + HOSTILE + ' #185 대화에 B를 보낼까요?'));
  assert.ok(text(cls(cells(r)[1], 'nm')[0]).includes(HOSTILE));
  for (const e of els(r)) for (const k of Object.keys(e.attrs)) assert.ok(!/^on/i.test(k), k);
});

// ---- contracts over every page ---------------------------------------------------------------------------------------

test('every data-block follows the C-BLOCK grammar, is unique on its page, and the pages cover every blockSources key', () => {
  const ctx = load();
  for (const s of FIXTURE.sessions) {
    const drawn = new Set();
    for (const sub of SUB_KEYS) {
      for (const live of [true, false]) {
        const ids = blocks(parse(render(ctx, s, sub, { live })));
        for (const id of ids) assert.match(id, BLOCK, `${s.id} ${sub}: ${id}`);
        assert.equal(new Set(ids).size, ids.length, `${s.id} ${sub}: unique block ids`);
        ids.forEach((id) => drawn.add(id));
      }
    }
    for (const k of Object.keys(s.blockSources)) assert.ok(drawn.has(k), `${s.id}: blockSources ${k} is on a page`);
  }
  const ov = blocks(parse(render(ctx, A, 'ov')));
  assert.deepEqual(ov.slice(0, 9), ['head', 'dec/97', 'dec/98', 'dec/91', 'dec/100', 'now', 'flow', 'card/plan', 'card/wk'], 'open decisions first, then answers still on their way');
});

test('hostile model strings are escaped in text and attributes; images only from assets/<64 hex>.<png|jpg|webp>', () => {
  const ctx = load();
  const s = clone(A);
  const H = HOSTILE;
  Object.assign(s, { title: H, tabLabel: H, headline: H, next: H, workName: H, cwd: 'C:/' + H, chips: [H], paneId: H });
  s.changes[0].text = H; s.changes[0].evidence = 'C:/ev/' + H; s.done[1].text = H;
  s.flow[0].label = H;
  const d = s.decisions.find((x) => x.id === 97);
  d.question = H; d.reason = H; d.options.A.text = H; d.options.B.consequence = H;
  s.decisions.find((x) => x.id === 91).answer.text = H;
  s.notes[0].preview = H; s.notes[1].key = H;
  s.attachments[1] = { label: H, path: 'C:/' + H };
  s.reports[0].title = H; s.reports[0].summary = H; s.reports[0].id = 'r1"><b>';
  const ok = s.reports[0].images[0].src;
  s.reports[0].images[0].alt = H;
  s.reports[0].images[1].src = 'javascript:alert(1)';
  s.reports[0].images[2].src = ok.replace(/\.png$/, '.svg');
  s.reports[2].images[0].src = 'https://evil.example/' + ok;
  s.reports[1].images = [{ src: ok + '" onerror="alert(3)', alt: 'x' }, { src: '../../' + ok, alt: 'y' }, { src: 'assets/' + 'g'.repeat(64) + '.png', alt: 'z' }];
  s.live.workers[0].name = H; s.live.workers[1].id = 'st_1" onclick="alert(4)';
  s.plan.goal = H;
  s.openQuestion = { text: H, at: NOW };
  for (const sub of SUB_KEYS) {
    for (const live of [true, false]) {
      const html = render(ctx, s, sub, { live, expanded: { ['plan:' + s.plan.planId]: true } });
      const root = parse(html); // throws on any unescaped < > or quote
      assert.ok(!/<(?:script|img src=x|textarea)/i.test(html), sub);
      for (const e of els(root)) {
        assert.ok(!['script', 'iframe', 'object', 'embed', 'textarea'].includes(e.tag), sub + ' <' + e.tag + '>');
        for (const k of Object.keys(e.attrs)) assert.ok(!/^on/i.test(k), `${sub}: attribute ${k}`);
        if (e.tag === 'img') assert.match(e.attrs.src, ASSET, sub);
      }
      assert.ok(text(root).includes(H), sub + ': shown as text');
      for (const id of blocks(root)) assert.match(id, BLOCK, sub);
    }
  }
  const ov = parse(render(ctx, s, 'ov'));
  assert.equal(attrs(ov, 'data-copy', 'C:/' + H).length, 2, 'cwd and attachment copy values round-trip');
  assert.equal(els(ov, (e) => e.tag === 'h1')[0].attrs.title, H + ' #185 · ' + H);
  const rep = parse(render(ctx, s, 'rep'));
  assert.deepEqual(els(rep, (e) => e.tag === 'img').map((e) => [e.attrs.src, e.attrs.alt]), [[ok, H]], 'only the valid source is drawn');
  assert.ok(!blocks(rep).some((b) => b.startsWith('rep/r1')), 'a malformed report id gets no block id');
  assert.equal(cls(rep, 'rimg-x').length, 6, 'each refused source leaves a placeholder');
  const rows = cls(parse(render(ctx, s, 'wk')), 'w-row');
  assert.equal(rows.length, 3);
  assert.deepEqual(rows.filter((r) => r.attrs['data-worker'] === 'st_1" onclick="alert(4)').map((r) => r.attrs['data-block']), [undefined], 'a worker id outside the grammar gets no block id');
});

test('no element carries an inline text-overflow; convo.css clips nothing with an ellipsis and uses only design tokens', () => {
  const ctx = load();
  for (const s of FIXTURE.sessions) {
    for (const sub of SUB_KEYS) {
      for (const e of attrs(parse(render(ctx, s, sub, { expanded: { ['plan:' + A.plan.planId]: true } })), 'style')) {
        assert.ok(!/text-overflow|ellipsis/i.test(e.attrs.style), `${s.id} ${sub}: ${e.attrs.style}`);
      }
    }
  }
  const css = read('src/page/convo.css');
  assert.ok(!/text-overflow|ellipsis/i.test(css));
  assert.ok(!/#[0-9a-f]{3,8}\b|\brgba?\(|\bhsla?\(/i.test(css), 'colours come from page.css tokens');
  assert.match(css, /--stabs-h:\s*var\(--bar-h\)/, 'annotate.css shares the sub-tab geometry token');
  assert.match(css, /height:\s*var\(--stabs-h\)/, 'the sub-tab bar consumes its shared height');
  assert.match(read('src/page/tokens.css'), /--bar-h:\s*44px/, 'the shared bar height resolves to 44px');
  const prose = /\.cv-page\s*\{([^}]*)\}/.exec(css);
  assert.ok(prose, 'ordinary conversation prose rule');
  assert.match(prose[1], /word-break:\s*keep-all/);
  assert.match(prose[1], /overflow-wrap:\s*normal/);
  assert.match(css, /--cv-fs: var\(--fs-base\)/);
  assert.ok(!/(?<!\()max-width:\s*\d+px/.test(css), 'no fixed max-width (media queries aside): the page takes the full width');
});

test('a model without the C-VM fields (or notes and reports) renders every sub-tab and leaves out only what needs them', () => {
  const ctx = load();
  const strip = (s) => {
    const x = clone(s);
    for (const k of ['alive', 'briefSeq', 'briefPath', 'sessionFile', 'todo', 'attachments', 'blockSources']) delete x[k];
    return x;
  };
  const a = strip(A);
  const ov = panel(parse(render(ctx, a, 'ov')));
  assert.equal(cls(ov, 'att').length, 0, 'no attachments list');
  assert.ok(!blocks(ov).some((b) => /^(?:change|done|att)\//.test(b)), 'no row ids without briefSeq');
  assert.equal(cls(ov, 'row').filter((r) => hasCls(r, 'chg')).length, 3, 'the rows themselves stay');
  assert.equal(cls(ov, 'dt').length, 3, 'with their 상세 paths');
  assert.equal(cls(ov, 'cv-notes').length, 1);
  delete a.notes;
  delete a.reports;
  for (const sub of SUB_KEYS) assert.doesNotThrow(() => parse(render(ctx, a, sub)), sub);
  assert.equal(cls(parse(render(ctx, a, 'ov')), 'cv-notes').length, 0, 'no 보낸 피드백 without notes[]');
  assert.equal(flat(panel(parse(render(ctx, a, 'rep')))), '보고서 없음');
  assert.equal(cls(parse(render(ctx, a, 'rep')), 'c').map(text).join(','), '4/8,3,2', 'no 보고서 count');
  // no todo: the fallback still has the work name and auto's progress, without a table
  const b = panel(parse(render(ctx, strip(B), 'plan')));
  assert.deepEqual([flatShown(cls(b, 'cv-goal')[0]), cls(b, 'prog').length, els(b, (e) => e.tag === 'table').length], ['[target] readme-pass', 1, 0]);
  // the older fixtures (before C-VM, C-NOTE and C-REPORT) render on every sub-tab
  for (const f of ['test/fixtures/view-model.json', 'test/fixtures/view-model-workers.json']) {
    for (const s of JSON.parse(read(f)).sessions) {
      for (const sub of SUB_KEYS) {
        const root = parse(render(ctx, s, sub));
        assert.equal(cls(root, 'att').length, 0);
        for (const id of blocks(root)) assert.match(id, BLOCK, `${f} ${s.id} ${sub}`);
      }
    }
  }
});

test('malformed sessions, decisions, options, reports and rows never throw and never make up a block id', () => {
  const ctx = load();
  const bad = {
    id: 'm1', tabNumber: 'x', briefSeq: 1.5, title: 7, chips: 'no', flow: [null, { label: 3, state: 'weird' }], changes: [null, 5, { text: 'ok' }],
    decisions: [null, 'x', { id: 'NaN', question: 'q' }, { id: 7, options: null, question: 'no options' }, { id: 8, options: { Z: { text: 'z' } }, recommend: 'Z' }],
    reports: [null, { id: 'ok', decisionId: 999, images: [null, { option: 'Z', src: 'assets/' + 'a'.repeat(64) + '.png', w: -1, h: 1e9 }] }, { id: 'ok2', decisionId: 8, images: [{ option: 'Z', src: 'nope' }] }],
    attachments: [null, { path: '' }, { label: 'x', path: 'C:/x' }], notes: [null, { key: 'bad key/' }, { key: 'k1' }],
    todo: { items: 'x', more: -3 }, live: { workers: [null, { id: '' }, { id: 'a b', state: 'running' }] }, plan: 'nope', auto: [], openQuestion: 'x',
  };
  for (const s of [null, undefined, 'x', 5, {}, bad, { ...bad, briefSeq: -1 }, { ...bad, briefSeq: '12' }]) {
    for (const sub of SUB_KEYS) {
      for (const live of [true, false]) {
        let html;
        assert.doesNotThrow(() => { html = ctx.BriefConvo.render(s, { sub, live, wallNow: WALL }, { now: NOW }); }, `${JSON.stringify(s)?.slice(0, 40)} ${sub}`);
        for (const id of blocks(parse(html))) assert.match(id, BLOCK);
      }
    }
  }
  assert.doesNotThrow(() => ctx.BriefConvo.render(A));
  const ov = parse(render(ctx, bad, 'ov'));
  assert.deepEqual(blocks(ov).filter((b) => !/^(?:head|now|flow|card\/)/.test(b)), ['dec/7', 'dec/8', 'note/k1', 'att/2']);
  const rep = parse(render(ctx, bad, 'rep'));
  assert.deepEqual(blocks(rep), ['head', 'rep/ok', 'rep/ok/img/1', 'rep/ok2', 'rep/ok2/img/0']);
  assert.equal(attrs(rep, 'data-act', 'ans-pick').length, 0, 'no option to pick from an unknown decision or option');
  assert.ok(!Object.hasOwn(els(rep, (e) => e.tag === 'img')[0].attrs, 'width'), 'out-of-range sizes are dropped');
});

test('file page: no answer box, pick, focus or reopen control; /decide copy lines and the read-only note instead', () => {
  const ctx = load();
  for (const sub of SUB_KEYS) {
    const html = render(ctx, A, sub, { live: false });
    assert.ok(!/data-act="(?:ans-[a-z]+|focus)"|class="ans-box"/.test(html), sub);
  }
  const ov = render(ctx, A, 'ov', { live: false });
  assert.ok(ov.includes('data-copy="/decide 97C"') && ov.includes('data-copy="/decide 98A"'));
  assert.ok(ov.includes('이 페이지는 보기 전용입니다 - 답은 아무 대화창에 /decide 로, 또는 실시간 상황판에서'));
  assert.equal(cls(parse(ov), 'dsent').length, 0, 'sent lines follow this page\'s own sends: live only');
  assert.ok(!render(ctx, A, 'ov').includes('이 페이지는 보기 전용입니다'));
});

test('sections take the owner\'s open/closed toggles from ui.expanded (cv:<sid>:<part>), else their defaults', () => {
  const ctx = load();
  const key = (part) => 'cv:' + A.id + ':' + part;
  const opened = (root) => Object.fromEntries(attrs(root, 'data-open-key').map((e) => [e.attrs['data-open-key'], Object.hasOwn(e.attrs, 'open')]));
  const def = opened(parse(render(ctx, A, 'ov')));
  assert.deepEqual([def[key('chg')], def[key('done')], def[key('notes')], def[key('att')], def[key('dt/change/12/0')]], [false, false, false, false, false]);
  const ui = { expanded: { [key('chg')]: true, [key('done')]: true, [key('att')]: true, [key('dt/change/12/0')]: true, [key('notes')]: 'yes' } };
  const got = opened(parse(render(ctx, A, 'ov', ui)));
  assert.deepEqual([got[key('chg')], got[key('done')], got[key('notes')], got[key('att')], got[key('dt/change/12/0')]], [true, true, false, true, true]);
});

test('counts come from the rows themselves, not from summary fields', () => {
  const ctx = load();
  const s = clone(A);
  s.auto.workers = { running: 99, done: 99, error: 99 };
  s.auto.todoDone = 11; // a plan exists: its tasks count
  s.plan.stageNote = '12개 중 12개 끝';
  const p = panel(parse(render(ctx, s, 'ov')));
  assert.equal(flat(cls(block(p, 'card/wk'), 'scard-v')[0]), '3 · 1명 진행 중');
  assert.equal(flat(cls(block(p, 'card/plan'), 'scard-v')[0]), '4/8 · briefing-board-redesign');
  s.live.workers[0].stale = true; // unresponsive is not 진행 중 (workers-view.js summary)
  assert.equal(flat(cls(block(panel(parse(render(ctx, s, 'ov'))), 'card/wk'), 'scard-v')[0]), '3 · 0명 진행 중');
});

test('mobile page padding stays within 12-16 px (convo.css max-width 599px --cv-pad-x)', async () => {
  const { readFileSync } = await import('node:fs');
  const css = readFileSync(new URL('../src/page/convo.css', import.meta.url), 'utf8');
  const m = /@media \(max-width: 599px\) \{[^}]*--cv-pad-x:\s*var\(--sp-3\)/.exec(css);
  assert.ok(m, 'mobile --cv-pad-x uses the shared --sp-3 token');
  const token = /--sp-3:\s*(\d+)px/.exec(readFileSync(new URL('../src/page/tokens.css', import.meta.url), 'utf8'));
  assert.ok(token, '--sp-3 resolves to a pixel length');
  const px = Number(token[1]);
  assert.equal(px, 12, 'compact padding resolves to 12px');
  assert.ok(px >= 12 && px <= 16, 'mobile padding ' + px + 'px');
});

test('C-HOLD: 보류 on every open decision in 개요, 결정 and 보고서, its confirm row in place, held ones only under 보류됨; none on the file page', () => {
  const ctx = load();
  const holdIds = (html, where) => [...html.matchAll(new RegExp('data-act="ans-hold" data-id="(\\d+)" data-where="' + where + '"', 'g'))].map((m) => Number(m[1]));
  for (const sub of ['ov', 'dec']) assert.deepEqual(holdIds(render(ctx, A, sub), 'dc'), [97, 98], sub + ': every open decision card, never the held #92');
  assert.deepEqual(holdIds(render(ctx, A, 'rep'), 'rep'), [97], '보고서: the report linked to open #97');
  const Q = '[app-window] 상황판제작 #185 대화의 #97를 보류할까요? 대화는 다시 묻지 않아요';
  const answers = { 97: { open: false, draft: '', confirm: { hold: true }, phase: '', error: '' } };
  for (const [sub, where] of [['ov', 'dc'], ['dec', 'dc'], ['rep', 'rep']]) {
    const html = render(ctx, A, sub, { answers });
    assert.ok(marks(html).includes(Q), sub + ': the hold confirm row');
    assert.ok(html.includes('data-act="ans-send" data-id="97" data-where="' + where + '">보류</button>'), sub + ': 보류 sends');
    assert.ok(html.includes('data-act="ans-cancel" data-id="97" data-where="' + where + '">취소</button>'), sub + ': 취소');
    assert.ok(!/를 보낼까요\?/.test(html), sub + ': the answer-only confirm row is not drawn for a hold');
    assert.ok(!html.includes('undefined'));
  }
  for (const sub of ['ov', 'dec', 'rep']) assert.ok(!render(ctx, A, sub, { live: false }).includes('data-act="ans-hold"'), sub + ': file page has no 보류');
  const dec = render(ctx, A, 'dec');
  assert.equal((dec.match(/data-act="ans-reopen" data-id="92"/g) || []).length, 1, '#92 sits under 보류됨 with 다시 열기');
});

test('conversation sub-tabs: a press paints the shared pressed variant at once; on a phone each tab is a 44 px target its bar holds (A6-03)', () => {
  const strip = (f) => read(f).replace(/\/\*[\s\S]*?\*\//g, '');
  const rules = (css) => [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map((r) => ({ sels: r[1].split(',').map((x) => x.replace(/\s+/g, ' ').trim()), body: r[2] }));
  const pressed = rules(strip('src/page/shell.css')).filter((r) => r.sels.includes('.stabs .st:active:not(:disabled)'));
  assert.equal(pressed.length, 1, 'the sub-tab joins the shared pressed rule');
  assert.ok(pressed[0].sels.some((s) => s.startsWith(':is(.sh-rb')), 'the very rule the shell controls use, not a copy of it');
  assert.match(pressed[0].body, /background: var\(--press\); box-shadow: inset 0 0 0 1px var\(--press-edge\); transition-duration: 0s;/);
  const css = strip('src/page/convo.css'), at = css.indexOf('@media (max-width: 599px)');
  assert.ok(at > 0);
  const wide = rules(css.slice(0, at)), phone = rules(css.slice(at));
  assert.ok(wide.some((r) => r.sels.includes('.stabs .st') && /height: 30px/.test(r.body)), 'pointer widths keep the 30 px tab');
  assert.ok(phone.some((r) => r.sels.includes('.stabs .st') && /min-height: var\(--hit\)/.test(r.body) && /min-width: var\(--hit\)/.test(r.body)), 'a phone tab is at least --hit square');
  assert.ok(phone.some((r) => r.sels.includes(':root') && /--stabs-h: calc\(var\(--hit\) \+ var\(--hair\)\)/.test(r.body)),
    'the phone bar is the 44 px tab plus its hairline, so overflow-y: hidden clips none of the target');
});

test('the conversation page draws the open-question line as one sentence beside its icon, like the board card (B6-01)', () => {
  const ctx = load(), s = clone(A);
  s.openQuestion = { text: '문서 말투는 존댓말로 할까요?', at: NOW, paneId: s.paneId };
  const line = /<p class="oq">([\s\S]*?)<\/p>/.exec(render(ctx, s, 'ov'));
  assert.ok(line);
  assert.match(line[1], /^<span class="sym"><svg [^>]*><use href="#i-circle-question-mark"><\/use><\/svg><\/span><span class="oq-b">질문 알림 열림 - [\s\S]*<span class="oq-t">문서 말투는 존댓말로 할까요\?<\/span> <span class="time">[\s\S]*<\/span>$/);
});

// todo 2: each of the five reviewed hostile strings is placed in every named conversation surface at once,
// and each surface's own element must carry it as text on the sub-tab that draws that surface
test('hostile fixture strings stay text per surface: title, headline, report title/summary and decision question/option', () => {
  const ctx = load();
  const H = JSON.parse(read('test/fixtures/hostile-strings.json'));
  const build = (s) => {
    const sess = clone(A);
    sess.tabLabel = ''; // the header names a herdr label when there is one; without it the h1 is the title
    sess.title = s;
    sess.headline = s;
    sess.reports[0].title = s;
    sess.reports[0].summary = s;
    const d = sess.decisions.find((x) => x.id === 97);
    d.question = s;
    d.options.A.text = s;
    return sess;
  };
  // real tags and real event attributes only: the strict parser keeps escaped text inside a quoted value as text
  const structure = (html) => {
    const root = parse(html);
    let tags = 0, events = 0;
    for (const el of els(root)) {
      if (/^(b|script|img|svg|textarea)$/.test(el.tag)) tags++;
      events += Object.keys(el.attrs).filter((k) => /^on[a-z]+$/.test(k)).length;
    }
    return [tags, events];
  };
  for (const s of H) {
    const sess = build(s);
    const ov = parse(render(ctx, sess, 'ov'));
    assert.equal(flat(cls(ov, 'cv-h1')[0]), s, 'title: ' + s);
    assert.ok(flat(cls(ov, 'cv-hl')[0]).includes(s), 'headline: ' + s);
    const rep = parse(render(ctx, sess, 'rep'));
    assert.ok(flat(cls(rep, 'rep-t')[0]).includes(s), 'report title: ' + s);
    assert.equal(flat(cls(rep, 'rep-sum')[0]), s, 'report summary: ' + s);
    const dec = parse(render(ctx, sess, 'dec'));
    const card = attrs(dec, 'data-decision', '97')[0];
    assert.ok(card, 'decision #97 card is drawn');
    assert.ok(flat(cls(card, 'dq')[0]).includes(s), 'decision question: ' + s);
    const optA = attrs(card, 'data-opt', 'A')[0];
    assert.ok(optA, 'option A button is drawn');
    assert.ok(flat(optA).includes(s), 'option: ' + s);
    const neutral = build('NEUTRAL');
    for (const sub of ['ov', 'rep', 'dec']) {
      // injected markup would add a real tag or an event attribute; escaped text adds neither
      assert.deepEqual(structure(render(ctx, build(s), sub)), structure(render(ctx, neutral, sub)),
        sub + ' structure: ' + s);
    }
  }
});

// A real session, a closed window in the same project, and a published track with no backing session.
function workspace() {
  const active = { ...clone(A), projectKey: 'proj', lastOwnerInstruction: '결정부터 보여 주세요', lastOwnerInputAt: NOW - 3600000 };
  const closed = { ...clone(B), projectKey: 'proj', alive: false };
  const item = { id: 'dh_' + 'a'.repeat(32), version: 'b'.repeat(64), sessionId: active.id, projectKey: 'proj', title: '작업 확인' };
  const hub = {
    latest: { ownerRevision: 7 }, inbox: { items: [item] },
    tracks: { items: [{ projectKey: 'proj', trackKey: 'doc', status: 'completed', title: '별도 기록' }] },
    projects: [{ projectKey: 'proj', title: '브리핑', sessions: [{ sessionId: active.id }, { sessionId: closed.id }],
      summary: { direction: '오너가 승인한 방향', current: '대화 구현', next: '화면 확인' } }],
  };
  const ui = { view: 'conv', projectBoard: true, live: true, wallNow: WALL, tabs: [closed.id, active.id], pinned: [active.id], favs: [closed.id] };
  return { active, closed, ui, context: { hub, model: { sessions: [active, closed] }, now: NOW } };
}

test('hybrid inventory groups sessions and sessionless tracks, switches pinned tabs and filters owner instructions', () => {
  const { BriefConvo: cv } = load(HYBRID);
  const { active, closed, ui, context } = workspace();
  const html = cv.renderInventory(context.hub, ui, context);
  assert.equal(html, cv.render(null, ui, context));
  const root = parse(html);
  assert.equal(cls(root, 'cv-page').length, 0);
  assert.equal(cls(root, 'cv-group').length, 1);
  assert.equal(cls(root, 'cv-entry').length, 3);
  assert.deepEqual(cls(root, 'dh-status').map(text), ['대기', '진행 중', '완료']);
  assert.deepEqual(attrs(root, 'data-sh', 'open').map(el => el.attrs['data-sid']), [active.id, closed.id]);
  assert.deepEqual(attrs(root, 'data-sh', 'active').map(el => el.attrs['data-sid']), [active.id, closed.id]);
  for (const action of ['pin', 'fav', 'close']) assert.equal(attrs(root, 'data-sh', action).length, 2);
  assert.equal(attrs(root, 'data-sh', 'search').length, 1);
  assert.ok(!text(root).includes(active.id));
  const search = search => parse(cv.render(null, { ...ui, search }, context));
  assert.deepEqual(cls(search('결정부터'), 'cv-last').map(text), [active.lastOwnerInstruction]);
  assert.match(text(search('not found')), /검색 결과가 없습니다/);
  assert.match(cv.renderInventory({ tracks: [] }, ui), /연결된 대화가 없습니다/);
  assert.match(cv.renderInventory({ loading: true }, ui), /불러오는 중/);
  assert.match(cv.renderInventory({ degraded: true }, ui), /data-dh-retry/);
  assert.equal(cls(parse(cv.render(active, { ...ui, projectBoard: false }, context)), 'cv-workspace').length, 0);
});

test('hybrid three zones keep five panels, original plan, worker, image and decision annotation identities', () => {
  const { BriefConvo: cv } = load(HYBRID);
  const { active, closed, ui, context } = workspace();
  active.reports[0].images.unshift(null);
  const expanded = { ['plan:' + active.plan.planId]: true };
  const page = sub => parse(cv.render(active, { ...ui, sub, expanded }, context));
  for (const sub of SUB_KEYS) {
    const root = page(sub);
    assert.deepEqual(attrs(root, 'data-cv-zone').map(e => e.attrs['data-cv-zone']), ['projects', 'conversation', 'detail']);
    assert.deepEqual(attrs(root, 'role', 'tab').map(e => e.attrs['data-sub']), SUB_KEYS);
    assert.equal(panel(root).attrs['data-sub'], sub);
    assert.equal(attrs(root, 'data-ann-tray', active.id).length, 1);
    assert.ok(blocks(root).every(id => BLOCK.test(id)));
    assert.equal(new Set(blocks(root)).size, blocks(root).length);
  }
  const plan = cls(page('plan'), 'plan-host')[0];
  assert.equal(plan.tag, 'div');
  assert.ok(attrs(plan, 'data-anchor').length);
  block(page('wk'), 'wk/' + active.live.workers[0].id);
  const image = block(page('rep'), 'rep/r1/img/1');
  assert.ok(hasCls(image, 'ropt'));
  assert.equal(attrs(image, 'data-dec', '97')[0].attrs['data-opt'], 'A');
  const history = page('dec');
  assert.ok(cls(history, 'fold').length && cls(history, 'cv-answers').length);
  assert.equal(cls(history, 'cv-hist').length, 0);
  const tasks = parse(cv.render(closed, { ...ui, sub: 'plan' }, context));
  assert.equal(block(tasks, 'plan/todo/2').tag, 'li');
  assert.equal(cls(tasks, 'cv-todo').length, 0);
});

test('direction is owner-confirmed, never inferred from progress, recommendations or agent replies', () => {
  const { BriefConvo: cv } = load(HYBRID);
  const { active, ui, context } = workspace();
  const summary = (s, ctx) => els(cls(parse(cv.render(s, ui, ctx)), 'cv-direction')[0], n => n.tag === 'dd').map(text);
  assert.deepEqual(summary(active, context), ['오너가 승인한 방향', '대화 구현', '화면 확인']);
  const missing = '확인된 내용 없음';
  const bare = { id: 'bare', decisions: [{ id: 1, answered: true, answer: { by: 'agent', text: 'agent guess' } }] };
  assert.deepEqual(summary(bare, {}), [missing, missing, missing]);
  assert.deepEqual(summary({ ...bare, headline: '아직 확인 중', next: '예정' }, {}), [missing, '아직 확인 중', '예정']);
  assert.equal(summary({ ...bare, decisions: [A.decisions[0]] }, {})[0], A.decisions[0].options.A.text);
});

test('timeline orders dated events, keeps pre-filter indices and only discloses sanitized log metadata on request', () => {
  const { BriefConvo: cv } = load(HYBRID);
  const { active, ui, context } = workspace();
  active.lastOwnerInputAt = NOW - 5000;
  active.changes = [null, { type: 'tool_call', text: 'PRIVATE_ARGS' }, { at: NOW - 1000, text: '변경 완료' }];
  active.done = [{ role: 'worker_heartbeat', text: 'PRIVATE_BEAT' }, { text: '{"jsonrpc":"PRIVATE_RPC"}' }, { text: '결과 확인', at: NOW - 4000 }];
  active.decisions = [{ id: 4, answered: true, question: '질문', answer: { text: '내 답', at: NOW - 3000 }, receipt: {} }];
  active.reports = [{ id: 'r', title: '최종 보고', at: NOW - 2000 }];
  for (const open of [false, true]) {
    const html = cv.render(active, { ...ui, expanded: { ['cv:' + active.id + ':internal']: open } }, context);
    const timeline = cls(parse(html), 'cv-timeline')[0];
    const logs = cls(timeline, 'cv-internal')[0];
    assert.equal(Object.hasOwn(logs.attrs, 'open'), open);
    assert.match(flat(logs), /내부 작업 로그 보기/);
    assert.doesNotMatch(html, /PRIVATE_|jsonrpc/i);
    assert.ok(text(block(timeline, 'change/12/2')).includes('변경 완료'));
    assert.ok(text(block(timeline, 'done/12/2')).includes('결과 확인'));
    assert.deepEqual(blocks(logs), ['change/12/1', 'done/12/0', 'done/12/1']);
    assert.deepEqual(cls(timeline, 'cv-when').map(n => text(n).split(' ')[0]), ['지시', '결과', '결정', '보고서', '변화']);
    assert.equal(attrs(timeline, 'data-sub', 'rep')[0].attrs['data-sid'], active.id);
    assert.equal(attrs(timeline, 'data-sub', 'rep')[0].attrs['data-cv-report'], 'rep/r');
  }
});

test('only live linked tabs can focus; composer targets the session source and is absent on file, read-only and stale revisions', () => {
  const realm = load(HYBRID);
  const { active, ui, context } = workspace();
  realm.location = { protocol: 'https:' };
  const draw = (u = ui, ctx = context) => parse(realm.BriefConvo.render(active, u, ctx));
  const detail = cls(draw(), 'cv-detail')[0];
  assert.deepEqual(attrs(detail, 'data-act', 'focus').map(e => e.attrs['data-session']), [active.id]);
  assert.equal(cls(detail, 'cv-result').length, active.reports.length);
  assert.equal(attrs(detail, 'data-target-id')[0].attrs['data-target-id'], context.hub.inbox.items[0].id);
  assert.equal(attrs(detail, 'data-dh-action', 'memo_add').length, 1);
  active.tabClosed = true;
  assert.equal(attrs(draw(), 'data-act', 'focus').length, 0);
  active.tabClosed = false;
  const locked = root => {
    assert.equal(attrs(root, 'data-act', 'focus').length, 0);
    assert.equal(attrs(root, 'data-dh-action', 'memo_add').length, 0);
  };
  locked(draw({ ...ui, live: false }));
  locked(draw({ ...ui, readOnly: true }));
  locked(draw(ui, { ...context, hub: { ...context.hub, readOnly: true } }));
  locked(draw(ui, { ...context, reportVersion: { rev: 1, latestRev: 2 } }));
  const [source] = context.hub.inbox.items;
  source.sessionId = 'other';
  assert.equal(cls(draw(), 'cv-memo').length, 0);
  source.sessionId = active.id;
  realm.location.protocol = 'file:';
  locked(draw());
  assert.equal(attrs(draw({ ...ui, sub: 'rep' }), 'data-act', 'ans-pick').length, 0);
});

test('hybrid model strings remain text or escaped attributes, never executable markup or arbitrary URLs', () => {
  const { BriefConvo: cv } = load(HYBRID);
  const { active, ui, context } = workspace();
  active.lastOwnerInstruction = active.tabLabel = active.title = active.paneId = HOSTILE;
  context.hub.projects[0].title = context.hub.projects[0].summary.direction = HOSTILE;
  context.hub.tracks.items[0].summary = context.hub.inbox.items[0].title = HOSTILE;
  active.reports = [{ id: 'r', title: HOSTILE, url: 'javascript:alert(1)' }];
  for (const session of [null, active]) {
    const root = parse(cv.render(session, ui, context));
    assert.ok(text(root).includes(HOSTILE));
    assert.ok(!els(root).some(n => ['script', 'iframe', 'img'].includes(n.tag)));
    for (const n of els(root)) {
      assert.ok(!Object.keys(n.attrs).some(name => /^on/.test(name)));
      if (n.attrs.href) assert.match(n.attrs.href, /^#i-[a-z-]+$/);
    }
  }
});

test('a pending memo belongs to the captured source, rejects duplicate sends and retains a failed draft for retry', async () => {
  const { active, ui, context } = workspace();
  const listeners = new EventTarget();
  const requests = [];
  const realm = vm.createContext({
    location: { protocol: 'https:' },
    document: {
      addEventListener: listeners.addEventListener.bind(listeners),
      querySelectorAll: () => [box],
    },
    BriefDirectionData: {
      getState: () => context.hub,
      postAction(payload) {
        const request = Promise.withResolvers();
        requests.push({ payload: { ...payload }, ...request });
        return request.promise;
      },
    },
  });
  for (const file of HYBRID) vm.runInContext(read(file), realm, { filename: file });
  const draw = () => cls(parse(realm.BriefConvo.render(active, ui, context)), 'cv-memo')[0];
  const source = context.hub.inbox.items[0];
  const memo = draw();
  const input = { value: '원본에 남길 메모' }, status = {}, button = new EventTarget();
  const box = {
    dataset: { cvMemo: memo.attrs['data-cv-memo'], targetId: memo.attrs['data-target-id'],
      version: memo.attrs['data-version'], revision: memo.attrs['data-revision'] },
    querySelector: selector => ({ textarea: input, button, '[role="status"]': status })[selector],
  };
  button.closest = selector => selector === '[data-dh-action="memo_add"]' ? button : selector === '[data-cv-memo]' ? box : null;
  const click = () => {
    const event = new Event('click');
    Object.defineProperty(event, 'target', { value: button });
    listeners.dispatchEvent(event);
  };
  click();
  click();
  assert.equal(requests.length, 1);
  assert.deepEqual(requests[0].payload, {
    action: 'memo_add', targetId: source.id, expectedVersion: source.version, expectedRevision: 7, text: input.value,
  });
  assert.ok(button.disabled && input.disabled);
  context.hub.inbox.items = [{ ...source, id: 'dh_' + 'c'.repeat(32) }];
  assert.equal(text(els(draw(), n => n.tag === 'textarea')[0]), '');
  requests[0].reject({ code: 'STALE' });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(input.disabled, false);
  assert.match(status.textContent, /변경/);
  context.hub.inbox.items = [source];
  assert.equal(text(els(draw(), n => n.tag === 'textarea')[0]), '원본에 남길 메모');
  click();
  requests[1].resolve({ ok: true });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(input.value, '');
  assert.match(status.textContent, /저장했습니다/);
});

test('conversation, plan and worker styles only use token colors, control boundaries and regular-to-semibold weights', () => {
  for (const name of ['convo', 'plan-view', 'workers-view']) {
    const css = read(`src/page/${name}.css`);
    assert.doesNotMatch(css, /#[0-9a-f]{3,8}\b|\b(?:rgb|hsl)a?\s*\(/i, name);
    for (const [, weight] of css.matchAll(/font-weight:\s*([^;}]+)/gi)) {
      assert.match(weight.trim(), /^(?:400|500|600|var\(--fw-[\w-]+\))$/, name);
    }
    assert.match(css, /1px solid var\(--b-edge\)/);
    assert.match(css, /1px solid var\(--b-line\)/);
    assert.match(css, /min-height: var\(--hit\)/);
    assert.match(css, /word-break: keep-all/);
    assert.match(css, /font-variant-numeric: tabular-nums/);
  }
});
