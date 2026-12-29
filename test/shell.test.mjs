import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { projectBoardModel, slimDecision, MAX_VM_BYTES } from '../src/render.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (f) => fs.readFileSync(path.join(ROOT, f), 'utf8');
const plain = (v) => JSON.parse(JSON.stringify(v)); // vm-realm objects -> this realm
const esc = (v) => String(v).replace(/[&<>"'`]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;', '`': '&#96;' })[c]);
const DAY = 24 * 3600 * 1000;
const NOW = 1792170000000; // injected clock; nothing in shell.js reads the real one
const HOSTILE = '<img src=x onerror="alert(1)">\'`&';
const GONE = '(지금 안 보임)';

// Each test gets its own realm; extra = globals such as BriefAlarm or a console that records warnings. icons.js comes
// first, as render.mjs inlines it.
function load(extra = {}, files = ['src/page/icons.js', 'src/page/shell.js']) {
  const ctx = vm.createContext({ ...extra });
  for (const f of files) vm.runInContext(read(f), ctx, { filename: f });
  assert.equal(typeof ctx.BriefShell?.reduce, 'function');
  return ctx;
}

function fixture() {
  return {
    generatedAt: NOW,
    sessions: [
      {
        id: 'a185', alive: true, tabId: 'tab-185', tabNumber: 185, tabLabel: '상황판제작', title: '상황판 v5 셸', headline: '레일과 탭 바를 만드는 중',
        tab: '나를 기다림', status: 'in_progress', statusKey: 'needs_decision', lastActivityAt: NOW - 60e3,
        decisions: [
          { id: 101, question: '색은 어떻게 할까?', options: { A: { text: '기존 토큰' }, B: { text: '새 팔레트' } }, recommend: 'A', blocks: true, createdAt: NOW - 120e3, answered: false, closed: false },
          { id: 102, question: '탭 고정은?', options: { A: { text: '두 번 누르기' } }, createdAt: NOW - 90e3, answered: false, closed: false },
          { id: 90, question: '사이드바 기본 폭?', options: { A: { text: '260px' }, B: { text: '300px' } }, answered: true, closed: true, answer: { option: 'A', at: NOW - 5 * 60e3 }, delivery: '전달됨 ⏱11:58' },
          { id: 95, question: '보류한 질문', options: { A: { text: 'x' } }, answered: false, closed: true, held: true },
          'garbage', null,
        ],
        plan: { goal: '보드 다시 짜기', source: { slug: 'briefing-board-redesign' }, tasks: [{ id: '1', state: 'done' }, { id: '2', state: 'done' }, { id: '3', state: 'doing' }] },
        live: { workers: [{ id: 'w1', state: 'running' }, { id: 'w2', state: 'done' }] },
      },
      {
        id: 'p185', alive: false, tabId: 'tab-185', tabNumber: 185, tabLabel: '상황판제작', title: HOSTILE + ' 옛 대화', headline: '옛 대화',
        tab: '끝남', status: 'done', statusKey: 'done', lastActivityAt: NOW - 3 * 3600e3, decisions: [],
      },
      {
        id: 'c184', alive: true, tabId: 'tab-184', tabNumber: 184, tabLabel: HOSTILE, title: HOSTILE + ' 제목', headline: HOSTILE + ' 헤드라인',
        tab: '나를 기다림', status: 'blocked', statusKey: 'blocked', lastActivityAt: NOW - 30 * 60e3, decisions: [],
      },
      {
        id: 'd012', alive: true, tabId: 'tab-12', tabNumber: 12, tabLabel: 'Docs', title: 'Docs pass', headline: 'README 손보는 중',
        tab: '진행 중', status: 'in_progress', statusKey: 'in_progress', lastActivityAt: NOW - 10 * 60e3, decisions: [],
        workName: 'docs-plan', auto: { stage: 'running', todoDone: 1, todoTotal: 4 },
      },
      {
        id: 'e-done', alive: false, tabId: '', tabNumber: null, tabLabel: '', title: '끝난 설치 작업', headline: '설치 끝, 결과 확인 필요',
        tab: '끝남', status: 'done', statusKey: 'recheck', lastActivityAt: NOW - 2 * 3600e3,
        decisions: [{ id: 80, question: '설치할까?', options: { A: { text: '지금' } }, answered: true, closed: true, answer: { text: '내일 해 줘' }, delivery: '전달 중' }],
      },
      {
        id: 'f-q', alive: false, tabId: 'tab-99', tabNumber: 99, title: '질문 기다리는 대화', headline: '파일을 골라야 함',
        tab: '나를 기다림', status: 'in_progress', statusKey: 'in_progress', lastActivityAt: NOW - 45 * 60e3, decisions: [],
        openQuestion: { text: '어느 파일?', at: NOW - 40 * 60e3 },
      },
      { id: 'g-old', alive: false, tabId: '', title: '오래전 끝난 일', headline: '정리 완료', tab: '끝남', status: 'done', statusKey: 'done', lastActivityAt: NOW - 5 * DAY, decisions: [] },
      'not a session', { id: '' }, { title: 'no id' },
    ],
  };
}
const IDS = ['a185', 'p185', 'c184', 'd012', 'e-done', 'f-q', 'g-old'];
const PREFS = { favs: ['d012', 'gone-1'], tabs: ['a185', 'c184', 'gone-1'], active: 'a185', seen: { 'e-done': NOW - DAY, 'g-old': NOW - 3600e3 } };
const base = (S, prefs = PREFS) => S.reduce(undefined, { type: 'load', json: JSON.stringify(prefs), known: IDS, now: NOW });
const saved = (S, st) => JSON.parse(S.serialize(st));
const DEFAULT_SAVED = { sideOpen: true, sideWidth: 260, view: 'conv', filter: 'all', favs: [], tabs: [], pinned: [], active: null, sub: {}, seen: {}, absent: {}, tabSchema: 2, shown: {}, follow: {} };

// html probes
const all = (html, re) => [...html.matchAll(re)].map((m) => m[1]);
// icons.js markup -> [name]: which icon is drawn where
const marks = (html) => html.replace(/<svg class="ic[^"]*" aria-hidden="true" focusable="false"><use href="#i-([a-z0-9-]+)"><\/use><\/svg>/g, '[$1]');
const headings = (html) => all(html, /class="sh-sht">([^<]*)</g);
function sections(html) {
  const out = {};
  for (const chunk of html.split('<div class="sh-sec"').slice(1)) {
    const key = /^ data-sec="([^"]+)"/.exec(chunk)?.[1] ?? 'archive-link';
    out[key] = all(chunk, /data-row="([^"]*)"/g);
  }
  return out;
}
const tabOrder = (html) => all(html, /class="tb[^"]*" data-tab="([^"]*)"/g);
const activeTab = (html) => /class="tb on[^"]*" data-tab="([^"]*)"/.exec(html)?.[1] ?? null;
const items = (html) => all(html, /class="sh-it[^"]*" data-sh="open" data-sid="([^"]*)"/g);
const kinds = (html) => all(html, /class="sh-k">([^<]*)</g);

// ---- reducer ------------------------------------------------------------------------------------------------------

test('reduce: toggleSide flips the docked sidebar, and the overlay when narrow', () => {
  const S = load().BriefShell;
  const st = S.defaults();
  const closed = S.reduce(st, { type: 'toggleSide' });
  assert.equal(closed.sideOpen, false);
  assert.equal(S.reduce(closed, { type: 'toggleSide' }).sideOpen, true);
  const peeked = S.reduce(S.reduce(closed, { type: 'peek' }), { type: 'toggleSide' });
  assert.equal(peeked.peek, false, 'toggling from the peek panel docks it and drops the peek');
  const overlay = S.reduce(st, { type: 'toggleSide', narrow: true });
  assert.deepEqual([overlay.sideOpen, overlay.peek], [true, true]);
  assert.equal(S.reduce(overlay, { type: 'toggleSide', narrow: true }).peek, false);
});

test('reduce: peek only over a closed sidebar, unpeek closes it, no-ops keep the same state object', () => {
  const S = load().BriefShell;
  const open = S.defaults();
  assert.equal(S.reduce(open, { type: 'peek' }), open);
  const closed = S.reduce(open, { type: 'toggleSide' });
  const peek = S.reduce(closed, { type: 'peek' });
  assert.equal(peek.peek, true);
  assert.equal(S.reduce(peek, { type: 'peek' }), peek);
  const unpeek = S.reduce(peek, { type: 'unpeek' });
  assert.equal(unpeek.peek, false);
  assert.equal(S.reduce(unpeek, { type: 'unpeek' }), unpeek);
});

test('reduce: resize clamps 199 -> 200 and 481 -> 480 and ignores NaN or non-numbers', () => {
  const S = load().BriefShell;
  const st = S.defaults();
  assert.equal(S.reduce(st, { type: 'resize', px: 199 }).sideWidth, 200);
  assert.equal(S.reduce(st, { type: 'resize', px: 481 }).sideWidth, 480);
  assert.equal(S.reduce(st, { type: 'resize', px: 333.4 }).sideWidth, 333);
  for (const px of [NaN, Infinity, -Infinity, '300', null, undefined, {}]) assert.equal(S.reduce(st, { type: 'resize', px }), st, String(px));
});

test('reduce: view switches the one sidebar column, opens it, and refuses unknown keys', () => {
  const S = load().BriefShell;
  const closed = S.reduce(S.defaults(), { type: 'toggleSide' });
  const inbox = S.reduce(closed, { type: 'view', key: 'inbox', box: 'done' });
  assert.deepEqual([inbox.view, inbox.box, inbox.sideOpen, inbox.peek], ['inbox', 'done', true, false]);
  assert.equal(S.reduce(inbox, { type: 'view', key: 'home', box: 'nope' }).box, 'done', 'unknown inbox sub-tab ignored');
  for (const key of ['nope', '__proto__', 'constructor', '', 7]) assert.equal(S.reduce(closed, { type: 'view', key }), closed, String(key));
  const narrow = S.reduce(closed, { type: 'view', key: 'archive', narrow: true });
  assert.deepEqual([narrow.view, narrow.sideOpen, narrow.peek], ['archive', false, true], 'narrow: the overlay opens, the docked state stays');
  for (const key of ['conv', 'inbox', 'plans', 'home', 'archive', 'profiles', 'settings', 'memento']) assert.equal(S.reduce(closed, { type: 'view', key }).view, key);
  const open = S.reduce(S.defaults(), { type: 'open', sid: 'w:w1:t1', now: 1 });
  assert.equal(open.active, 'w:w1:t1');
  const home = S.reduce(open, { type: 'view', key: 'home' });
  assert.deepEqual([home.view, home.active, home.tabs], ['home', null, open.tabs], '홈 shows the overview and keeps the open tab');
  for (const key of ['conv', 'inbox', 'plans', 'archive', 'profiles', 'settings', 'memento']) assert.equal(S.reduce(open, { type: 'view', key }).active, 'w:w1:t1', `${key} keeps the open conversation`);
});

test('reduce: filter, search, fav and expand', () => {
  const S = load().BriefShell;
  const st = S.defaults();
  assert.equal(S.reduce(st, { type: 'filter', key: 'wait' }).filter, 'wait');
  assert.equal(S.reduce(st, { type: 'filter', key: 'bogus' }), st);
  assert.equal(S.reduce(st, { type: 'search', text: 'Docs' }).search, 'Docs');
  assert.equal(S.reduce(st, { type: 'search', text: 42 }), st);
  assert.equal(Array.from(S.reduce(st, { type: 'search', text: '가'.repeat(300) }).search).length, 200);
  const fav = S.reduce(st, { type: 'fav', sid: 'a185' });
  assert.deepEqual(plain(fav.favs), ['a185']);
  assert.deepEqual(plain(S.reduce(fav, { type: 'fav', sid: 'a185' }).favs), []);
  for (const sid of ['', 5, 'a\nb', 'x'.repeat(257), null]) assert.equal(S.reduce(st, { type: 'fav', sid }), st, JSON.stringify(sid));
  const ex = S.reduce(st, { type: 'expand', sid: 'a185' });
  assert.equal(ex.exp.a185, true);
  assert.equal(S.reduce(ex, { type: 'expand', sid: 'a185' }).exp.a185, false);
  assert.equal(S.reduce(st, { type: 'expand', sid: 'sec:recent' }).exp['sec:recent'], true, '최근 항목 starts folded');
  assert.equal(S.reduce(st, { type: 'expand', sid: 'sec:tabs' }).exp['sec:tabs'], false, '열린 탭 starts open');
  assert.equal(S.reduce(st, { type: 'expand', sid: '' }), st);
});

test('reduce: open adds and activates a tab once, keeps its sub-tab, stamps seen and drops the peek', () => {
  const S = load().BriefShell;
  let st = S.reduce(S.reduce(S.defaults(), { type: 'toggleSide' }), { type: 'peek' });
  st = S.reduce(st, { type: 'open', sid: 'a185', sub: 'dec', now: NOW });
  assert.deepEqual(plain(st.tabs), ['a185']);
  assert.equal(st.active, 'a185');
  assert.equal(st.sub.a185, 'dec');
  assert.equal(st.seen.a185, NOW);
  assert.equal(st.exp.a185, true);
  assert.equal(st.peek, false);
  st = S.reduce(st, { type: 'open', sid: 'd012', sub: 'zzz' });
  assert.equal(st.sub.d012, undefined, 'unknown sub-tab is not stored');
  st = S.reduce(st, { type: 'open', sid: 'a185', now: NOW + 5 });
  assert.deepEqual(plain(st.tabs), ['a185', 'd012'], 'no duplicate tab');
  assert.deepEqual([st.active, st.sub.a185, st.seen.a185], ['a185', 'dec', NOW + 5]);
  assert.equal(S.reduce(st, { type: 'open', sid: '' }), st);
});

test('reduce: closing the active tab activates the previous one; other closes keep the active tab', () => {
  const S = load().BriefShell;
  let st = S.defaults();
  for (const sid of ['a', 'b', 'c', 'd']) st = S.reduce(st, { type: 'open', sid });
  st = S.reduce(st, { type: 'active', sid: 'c' });
  const closedC = S.reduce(st, { type: 'close', sid: 'c' });
  assert.deepEqual([plain(closedC.tabs), closedC.active], [['a', 'b', 'd'], 'b']);
  const closedA = S.reduce(st, { type: 'close', sid: 'a' });
  assert.deepEqual([plain(closedA.tabs), closedA.active], [['b', 'c', 'd'], 'c']);
  const first = S.reduce(S.reduce(st, { type: 'active', sid: 'a' }), { type: 'close', sid: 'a' });
  assert.equal(first.active, 'b', 'the first tab has no previous: the next one takes over');
  let one = S.reduce(S.defaults(), { type: 'open', sid: 'solo' });
  one = S.reduce(one, { type: 'close', sid: 'solo' });
  assert.deepEqual([plain(one.tabs), one.active], [[], null]);
  assert.equal(S.reduce(st, { type: 'close', sid: 'zz' }), st);
  // by display order: pinned d sits first, so closing active a (now second) activates d
  const pinned = S.reduce(S.reduce(S.reduce(st, { type: 'pin', sid: 'd' }), { type: 'active', sid: 'a' }), { type: 'close', sid: 'a' });
  assert.equal(pinned.active, 'd');
  const unpinned = S.reduce(S.reduce(st, { type: 'pin', sid: 'b' }), { type: 'close', sid: 'b' });
  assert.deepEqual(plain(unpinned.pinned), [], 'a closed tab is no longer pinned');
  const html = S.tabs(fixture(), closedC);
  assert.equal(activeTab(html), 'b');
});

test('reduce: pin toggles, pinned tabs sort first in pin order, and only open tabs pin', () => {
  const S = load().BriefShell;
  let st = S.defaults();
  for (const sid of ['a185', 'c184', 'd012']) st = S.reduce(st, { type: 'open', sid });
  assert.deepEqual(tabOrder(S.tabs(fixture(), st)), ['a185', 'c184', 'd012']);
  st = S.reduce(st, { type: 'pin', sid: 'd012' });
  assert.deepEqual(plain(S.order(st)), ['d012', 'a185', 'c184']);
  const html = S.tabs(fixture(), st);
  assert.deepEqual(tabOrder(html), ['d012', 'a185', 'c184'], 'the pin re-sorts the tab bar');
  assert.match(marks(html), /class="tb[^"]* pinned" data-tab="d012"[^>]*><button[^>]*><span class="tb-pin"[^>]*>\[pin\]<\/span>/);
  st = S.reduce(st, { type: 'pin', sid: 'a185' });
  assert.deepEqual(tabOrder(S.tabs(fixture(), st)), ['d012', 'a185', 'c184']);
  st = S.reduce(st, { type: 'pin', sid: 'd012' });
  assert.deepEqual(tabOrder(S.tabs(fixture(), st)), ['a185', 'c184', 'd012'], 'unpinning puts the tab back in opening order');
  assert.equal(S.reduce(st, { type: 'pin', sid: 'not-open' }), st);
});

test('reduce: active only switches to open tabs; unknown actions and junk return the same state', () => {
  const S = load().BriefShell;
  let st = S.reduce(S.reduce(S.defaults(), { type: 'open', sid: 'a' }), { type: 'open', sid: 'b' });
  const act = S.reduce(st, { type: 'active', sid: 'a', now: NOW });
  assert.deepEqual([act.active, act.seen.a], ['a', NOW]);
  assert.equal(S.reduce(st, { type: 'active', sid: 'zzz' }), st);
  for (const a of [null, undefined, 5, 'toggleSide', {}, { type: 'nope' }, { type: '__proto__' }]) assert.equal(S.reduce(st, a), st, JSON.stringify(a));
  assert.deepEqual(saved(S, S.reduce(null, { type: 'nope' })), DEFAULT_SAVED, 'a missing state means the defaults');
});

function deepFreeze(o) {
  if (o && typeof o === 'object' && !Object.isFrozen(o)) {
    Object.freeze(o);
    for (const k of Object.keys(o)) deepFreeze(o[k]);
  }
  return o;
}

// Window fixtures share the real sidebar data; membership is the reducer's model boundary.
const WIN = {
  generatedAt: NOW,
  sessions: [
    { ...fixture().sessions[0], tabId: 'w4:t185' },
    { ...fixture().sessions[1], tabId: 'w4:t185' },
    { id: 'q185', alive: true, tabId: 'w4:t185', title: 'Second pane', lastActivityAt: NOW - 2 * 60e3, decisions: [] },
    { ...fixture().sessions[4] },
  ],
};
const WK = 'w:w4:t185';
const winMembers = (model = WIN) => model.sessions.map((s) => ({ id: s.id, tabId: s.tabId || '', alive: s.alive === true, at: s.lastActivityAt || 0 }));
const winKnown = (S, st = S.defaults(), members = winMembers()) => S.reduce(st, { type: 'known', ids: members.filter((s) => s && typeof s.id === 'string').map((s) => s.id), members, now: NOW });
const selectedRows = (html) => all(html, /class="sh-row sel(?: sh-prev)?" data-row="([^"]+)"/g);

test('tab bar: window representative stays stable and its bell totals all members', () => {
  const S = load().BriefShell;
  const model = { ...WIN, sessions: WIN.sessions.map(s => s.id === 'p185' ? { ...s, decisions: [{ id: 501, question: 'old pending' }] } : s) };
  let st = winKnown(S, S.defaults(), winMembers(model));
  st = S.reduce(st, { type: 'open', sid: 'a185', now: NOW });
  const live = S.tabs(model, st);
  st = S.reduce(st, { type: 'open', sid: 'p185', now: NOW });
  const previous = S.tabs(model, st);
  assert.equal(previous, live, 'shown conversation does not rename or recolour its window tab');
  assert.deepEqual(tabOrder(previous), [WK]);
  assert.match(previous, /title="상황판제작 #185 · 상황판 v5 셸 \(두 번 누르면 탭 고정\)"/);
  assert.match(previous, /aria-label="상황판제작 · 기다리는 결정 3개\(창 전체\)"/);
  assert.match(marks(previous), /<span class="sh-bdg" title="창 전체">\[bell\]3<\/span>/);
  assert.match(previous, /class="sh-ico sh-ico-n sh-h1" aria-hidden="true">185<\/span>/);
  assert.equal(S.windowLiveOf(model, st), 'a185');
  st = S.reduce(st, { type: 'open', sid: 'q185' });
  assert.equal(S.windowLiveOf(model, st), null, 'a second alive pane is not a previous conversation');
});

test('tab bar: standalone output is byte-identical to the legacy tab markup', () => {
  const S = load().BriefShell;
  const st = S.reduce(winKnown(S), { type: 'open', sid: 'e-done' });
  assert.equal(marks(S.tabs(WIN, st)),
    '<button type="button" class="sh-topen" data-sh="toggleSide" title="사이드바 열기 (Ctrl+\\)" aria-label="사이드바 열기">[panel-left-open]</button>' +
    '<div class="tb on" data-tab="e-done" title="끝난 설치 작업 (두 번 누르면 탭 고정)">' +
    '<button type="button" class="tb-go" data-sh="active" data-sid="e-done" aria-pressed="true">' +
    '<span class="sh-ico" aria-hidden="true">·</span><span class="tt">끝난 설치 작업</span></button>' +
    '<button type="button" class="tb-x" data-sh="close" data-sid="e-done" aria-label="탭 닫기: 끝난 설치 작업" title="탭 닫기">[x]</button></div>' +
    '<button type="button" class="sh-tadd" data-sh="view" data-key="home" title="새 탭: 홈" aria-label="홈 보기">[plus]</button>');
});

test('tab bar: a ghost window is labelled with its window identity', () => {
  const S = load().BriefShell;
  const st = { ...S.defaults(), tabs: ['w:missing'], active: 'w:missing' };
  assert.match(S.tabs({ sessions: [] }, st), /title="\(지금 안 보임\) · 창 missing \(두 번 누르면 탭 고정\)"/);
  assert.equal(S.windowLiveOf({ sessions: [] }, st), null);
});

test('hostile tab labels and window keys are escaped in every tab attribute', () => {
  const S = load().BriefShell;
  const model = { sessions: [{ id: 'evil', tabId: HOSTILE, tabLabel: HOSTILE, title: HOSTILE, alive: true,
    decisions: [{ id: 1, question: '?' }] }] };
  const st = S.reduce(winKnown(S, S.defaults(), winMembers(model)), { type: 'open', sid: 'evil' });
  const html = S.tabs(model, st), key = esc('w:' + HOSTILE);
  assert.match(html, new RegExp('data-tab="' + key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '"'));
  assert.equal(all(html, /data-sid="([^"]*)"/g).every(s => s === key), true);
  assert.ok(html.includes('aria-label="' + esc(HOSTILE + ' · 기다리는 결정 1개(창 전체)') + '"'));
  assert.ok(html.includes('title="' + esc(HOSTILE + ' · ' + HOSTILE + ' (두 번 누르면 탭 고정)') + '"'));
  assert.doesNotMatch(html, /<img|onerror="/);
});

test('window keys: shared windows, standalone ids, length boundaries and reserved model ids', () => {
  // Given
  const S = load().BriefShell;
  const extra = [
    { id: 'long', tabId: 't'.repeat(255), alive: true, at: NOW },
    { id: 'max', tabId: 't'.repeat(256), alive: true, at: NOW },
    { id: 'oversize', tabId: 't'.repeat(300) },
    ...['\u0000', '\u001f', '\u007f'].map((c, i) => ({ id: 'control' + i, tabId: 't' + c })),
    { id: 'w:reserved', tabId: 'w4:t185', alive: true, at: NOW + 1 },
    { id: '__proto__', tabId: 'bad' }, null, { id: '' },
  ];
  // When
  const st = winKnown(S, S.defaults(), [...winMembers(), ...extra]);
  // Then
  for (const sid of ['a185', 'p185', 'q185']) assert.equal(S.keyOf(st, sid), WK);
  for (const sid of ['e-done', 'oversize', 'control0', 'control1', 'control2', 'w:reserved']) assert.equal(S.keyOf(st, sid), sid);
  assert.equal(S.keyOf(st, 'long'), 'w:' + 't'.repeat(255));
  assert.equal(S.keyOf(st, 'max'), 'w:' + 't'.repeat(256));
  assert.equal(Object.hasOwn(st.members, 'w:reserved'), false);
  assert.equal(Object.hasOwn(st.members, '__proto__'), false);
  assert.deepEqual(plain(st.groups[WK]), ['a185', 'q185', 'p185']);
  assert.deepEqual(plain([st.shown, st.follow, st.seen]), [{}, {}, {}]);
});

test('shown: selection fallback orders alive first, then activity, then sid without mutating reads', () => {
  // Given
  const S = load().BriefShell;
  const members = [
    { id: 'ended', tabId: 'tie', alive: false, at: NOW + 10 },
    { id: 'z', tabId: 'tie', alive: true, at: NOW },
    { id: 'b', tabId: 'tie', alive: true, at: NOW + 1 },
    { id: 'a', tabId: 'tie', alive: true, at: NOW + 1 },
  ];
  const st = winKnown(S, S.defaults(), members);
  const ended = { ...st, shown: { 'w:tie': 'ended' }, follow: { 'w:tie': true } };
  deepFreeze(ended);
  // When
  const shown = S.shownOf(ended, 'w:tie');
  // Then
  assert.equal(shown, 'ended', 'follow is committed on known, never by shownOf');
  assert.equal(S.shownOf(st, 'w:tie'), 'a');
  assert.deepEqual(plain(st.groups['w:tie']), ['a', 'b', 'z', 'ended']);
  assert.equal(S.shownOf({ ...st, shown: { 'w:tie': 'outside' } }, 'w:tie'), 'a');
  assert.equal(S.shownOf(winKnown(S, S.defaults(), members.map((s) => ({ ...s, alive: false }))), 'w:tie'), 'ended');
  assert.equal(S.shownOf({ ...S.defaults(), shown: { 'w:ghost': 'remembered' } }, 'w:ghost'), 'remembered');
  assert.equal(S.shownOf({ ...st, shown: { 'w:ghost': 'remembered' } }, 'w:ghost'), null);
  assert.equal(S.shownOf(st, 'e-done'), 'e-done');
});

test('follow: open a185 alive commits the replacement when its conversation ends', () => {
  // Given
  const S = load().BriefShell;
  const st = S.reduce(winKnown(S), { type: 'open', sid: 'a185', now: NOW });
  const members = winMembers().map((s) => ({ ...s, alive: false })).concat({ id: 'n1', tabId: 'w4:t185', alive: true, at: NOW + 1 });
  // When
  const next = winKnown(S, st, members);
  // Then
  assert.equal(next.shown[WK], 'n1');
  assert.equal(next.follow[WK], true);
  assert.equal(S.shownOf(next, WK), 'n1');
  assert.deepEqual(plain(next.tabs), [WK]);
  assert.deepEqual(plain(next.seen), { a185: NOW }, 'background follow does not mark an unviewed conversation seen');
});

test('follow: opening ended p185 deliberately preserves look-back after a new live member appears', () => {
  // Given
  const S = load().BriefShell;
  const st = S.reduce(winKnown(S), { type: 'open', sid: 'p185' });
  // When
  const next = winKnown(S, st, winMembers().concat({ id: 'n1', tabId: 'w4:t185', alive: true, at: NOW + 1 }));
  // Then
  assert.equal(next.shown[WK], 'p185');
  assert.equal(Object.hasOwn(next.follow, WK), false);
});

test('follow: restored committed live selection follows on the first already-ended model', () => {
  // Given: storage loading is task3; this is its restored state before the first known action.
  const S = load().BriefShell;
  const restored = { ...S.defaults(), tabs: [WK], active: WK, shown: { [WK]: 'a185' }, follow: { [WK]: true } };
  const members = winMembers().map((s) => ({ ...s, alive: false })).concat({ id: 'n1', tabId: 'w4:t185', alive: true, at: NOW + 1 });
  // When
  const next = winKnown(S, restored, members);
  // Then
  assert.deepEqual([next.shown[WK], next.follow[WK]], ['n1', true]);
  assert.deepEqual(plain(next.seen), {});
});

test('follow chain: committed selection follows once, keeps a live pane and survives every member ending', () => {
  const S = load().BriefShell;
  const opened = S.reduce(winKnown(S), { type: 'open', sid: 'a185' });
  const ended = winMembers().map((s) => ({ ...s, alive: false }));
  const cases = [
    ended.concat({ id: 'n1', tabId: 'w4:t185', alive: true, at: NOW + 1 }),
    ended.concat({ id: 'n1', tabId: 'w4:t185', alive: true, at: NOW + 1 }, { id: 'n2', tabId: 'w4:t185', alive: true, at: NOW + 2 }),
    ended.concat({ id: 'n1', tabId: 'w4:t185', alive: false, at: NOW + 1 }, { id: 'n2', tabId: 'w4:t185', alive: false, at: NOW + 2 }),
  ];
  let st = opened;
  for (const members of cases) {
    // Given
    const before = st;
    // When
    st = winKnown(S, before, members);
    // Then
    assert.deepEqual([st.shown[WK], st.follow[WK], S.shownOf(st, WK)], ['n1', true, 'n1']);
    assert.equal(winKnown(S, st, members), st, 'an unchanged committed model is a reference no-op');
  }
});

test('two panes: opening q185 selects the older live pane in the same tab', () => {
  // Given
  const S = load().BriefShell;
  const opened = S.reduce(winKnown(S), { type: 'open', sid: 'a185' });
  // When
  const st = S.reduce(opened, { type: 'open', sid: 'q185', sub: 'dec' });
  // Then
  assert.deepEqual(plain(st.tabs), [WK]);
  assert.deepEqual([st.active, st.shown[WK], st.follow[WK], st.sub.q185], [WK, 'q185', true, 'dec']);
  assert.equal(winKnown(S, st).shown[WK], 'q185', 'newer alive a185 never replaces the clicked live pane');
});

test('open: a second conversation activates its window and stamps only its own seen', () => {
  // Given
  const S = load().BriefShell;
  const opened = S.reduce(winKnown(S), { type: 'open', sid: 'a185', now: NOW });
  // When
  const st = S.reduce(opened, { type: 'open', sid: 'p185', sub: 'rep', now: NOW + 1 });
  // Then
  assert.deepEqual(plain(st.tabs), [WK]);
  assert.deepEqual(plain(st.seen), { a185: NOW, p185: NOW + 1 });
  assert.deepEqual([st.active, st.shown[WK], st.sub.p185, st.exp.p185], [WK, 'p185', 'rep', true]);
  assert.equal(Object.hasOwn(st.follow, WK), false);
});

test('open: previous, inbox, archive, overview and plan-owner targets select their sid and subpage', () => {
  const S = load().BriefShell;
  for (const [entry, sid, sub] of [['previous', 'p185', ''], ['inbox', 'p185', 'dec'], ['archive', 'p185', ''], ['overview', 'q185', 'ov'], ['plan-owner', 'a185', 'plan']]) {
    // Given
    const st = S.reduce(winKnown(S), { type: 'open', sid: 'a185' });
    const attrs = { 'data-sh': 'open', 'data-sid': sid, ...(sub ? { 'data-sub': sub } : {}) };
    // When
    const next = S.reduce(st, S.actionOf({ getAttribute: (k) => attrs[k] || null }, { now: NOW }));
    // Then
    assert.deepEqual(plain(next.tabs), [WK], entry);
    assert.deepEqual([next.active, S.shownOf(next, WK), next.sub[sid]], [WK, sid, sub || undefined], entry);
    assert.deepEqual(plain(next.seen), { [sid]: NOW }, entry);
  }
});

test('active: window activation marks its shown conversation seen, clears finished inbox and ignores ghosts', () => {
  // Given
  const S = load().BriefShell;
  const st = S.reduce(winKnown(S), { type: 'open', sid: 'p185' });
  assert.ok(S.inbox(WIN, st).done.some((x) => x.s.id === 'p185'));
  // When
  const next = S.reduce(st, { type: 'active', sid: WK, now: NOW });
  // Then
  assert.deepEqual(plain(next.seen), { p185: NOW });
  assert.equal(S.inbox(WIN, next).done.some((x) => x.s.id === 'p185'), false);
  const ghost = { ...next, tabs: [...next.tabs, 'w:ghost'], shown: { ...next.shown, 'w:ghost': 'missing' } };
  assert.deepEqual(plain(S.reduce(ghost, { type: 'active', sid: 'w:ghost', now: NOW + 1 }).seen), { p185: NOW });
});

test('active: round trip keeps q185 shown, highlighted and following without changing selection maps', () => {
  // Given
  const S = load().BriefShell;
  const pane = S.reduce(winKnown(S), { type: 'open', sid: 'q185', sub: 'dec' });
  const other = S.reduce(pane, { type: 'open', sid: 'e-done' });
  // When
  const back = S.reduce(other, { type: 'active', sid: WK, now: NOW });
  // Then
  assert.equal(back.shown, pane.shown);
  assert.equal(back.follow, pane.follow);
  assert.deepEqual([S.shownOf(back, WK), back.sub.q185], ['q185', 'dec']);
  assert.deepEqual(selectedRows(S.side(WIN, back)), ['q185']);
  assert.deepEqual(plain(back.seen), { q185: NOW });
});

test('active, close and pin: board keys retain pin order and closing clears window selection', () => {
  // Given
  const S = load().BriefShell;
  let st = S.reduce(S.reduce(winKnown(S), { type: 'open', sid: 'a185' }), { type: 'open', sid: 'e-done' });
  st = S.reduce(st, { type: 'pin', sid: WK });
  st = S.reduce(st, { type: 'pin', sid: 'e-done' });
  assert.deepEqual(plain(S.order(st)), [WK, 'e-done']);
  st = S.reduce(st, { type: 'active', sid: WK });
  // When
  const closed = S.reduce(st, { type: 'close', sid: WK });
  // Then
  assert.deepEqual([plain(closed.tabs), plain(closed.pinned), closed.active], [['e-done'], ['e-done'], 'e-done']);
  assert.equal(Object.hasOwn(closed.shown, WK), false);
  assert.equal(Object.hasOwn(closed.follow, WK), false);
  const long = winKnown(S, S.defaults(), [{ id: 'long', tabId: 't'.repeat(256), alive: true }]);
  const opened = S.reduce(long, { type: 'open', sid: 'long' });
  const pinned = S.reduce(opened, { type: 'pin', sid: opened.active });
  assert.deepEqual(plain(pinned.pinned), [opened.active]);
  assert.equal(S.reduce(pinned, { type: 'active', sid: opened.active, now: NOW }).seen.long, NOW);
  assert.deepEqual(plain(S.reduce(pinned, { type: 'close', sid: opened.active }).tabs), []);
});

test('cap: an existing window accepts another member at 200 tabs but a new window changes nothing', () => {
  // Given
  const S = load().BriefShell;
  const known = winKnown(S, S.defaults(), [...winMembers(), { id: 'new', tabId: 'new', alive: true }]);
  let st = S.reduce(known, { type: 'open', sid: 'a185' });
  for (let i = 0; i < 199; i++) st = S.reduce(st, { type: 'open', sid: 'solo' + i });
  // When
  const selected = S.reduce(st, { type: 'open', sid: 'q185', now: NOW });
  // Then
  assert.deepEqual([selected.tabs.length, selected.active, selected.shown[WK]], [200, WK, 'q185']);
  assert.equal(S.reduce(selected, { type: 'open', sid: 'new', now: NOW }), selected);
});

test('known without members: legacy tabs stay standalone without window metadata or absence stamps', () => {
  // Given
  const S = load().BriefShell;
  const opened = S.reduce(S.defaults(), { type: 'open', sid: 'a185', now: NOW });
  // When
  const st = S.reduce(opened, { type: 'known', ids: ['a185'], now: NOW });
  // Then
  assert.deepEqual(plain(st.tabs), ['a185']);
  assert.deepEqual(plain([st.shown, st.follow, st.absent]), [{}, {}, {}]);
  assert.equal(S.keyOf(st, 'a185'), 'a185');
  const pending = { ...S.defaults(), tabs: [WK], active: WK, shown: { [WK]: 'a185' }, follow: { [WK]: true } };
  assert.equal(S.reduce(pending, { type: 'known', ids: [], now: NOW + 40 * DAY }), pending);
});

test('known without members: previous kids keep legacy markup when their conversation is open', () => {
  // Given
  const S = load().BriefShell;
  const model = { sessions: [
    { id: 'alive', tabId: 'window', alive: true, lastActivityAt: 2, decisions: [] },
    { id: 'previous', tabId: 'window', alive: false, lastActivityAt: 1, decisions: [] },
  ] };
  const known = S.reduce(S.defaults(), { type: 'known', ids: ['alive', 'previous'], now: NOW });
  const expanded = S.reduce(known, { type: 'expand', sid: 'alive' });
  const st = S.reduce(expanded, { type: 'open', sid: 'previous' });
  // When
  const html = S.side(model, st);
  // Then
  assert.equal(st.members, null);
  assert.equal(st.active, 'previous');
  assert.match(html, /class="sh-row sh-kid sh-prev">.*?data-sid="previous"/);
  assert.doesNotMatch(html, /class="sh-row sh-kid sh-prev sel"/);
});

test('highlight: shown rows and previous kids select only the shown conversation without expanding hosts', () => {
  const S = load().BriefShell;
  const known = winKnown(S);
  for (const [sid, view] of [['a185', 'conv'], ['a185', 'home'], ['p185', 'conv'], ['e-done', 'archive']]) {
    // Given
    const prefs = { ...known, view, favs: sid === 'a185' ? ['a185'] : [], exp: { a185: true, 'sec:recent': true } };
    // When
    const st = S.reduce(prefs, { type: 'open', sid });
    const html = S.side(WIN, st);
    // Then
    assert.ok(selectedRows(html).every((id) => id === sid));
    if (sid === 'p185') {
      assert.deepEqual(selectedRows(html), []);
      assert.match(html, /class="sh-row sh-kid sh-prev sel">.*?data-sid="p185"/);
      assert.doesNotMatch(html, /class="sh-row sh-kid sel"/);
      assert.doesNotMatch(S.side(WIN, { ...st, exp: {} }), /class="sh-row[^"]*\bsel\b/);
    } else {
      assert.ok(selectedRows(html).length > 0);
      assert.doesNotMatch(html, /class="sh-row sh-kid[^"]*\bsel\b/);
    }
  }
});

test('reduce stays pure with members: frozen state and membership inputs survive every window action', () => {
  // Given
  const S = load().BriefShell;
  const members = deepFreeze(winMembers());
  const st = deepFreeze(S.reduce(winKnown(S), { type: 'open', sid: 'a185' }));
  const before = plain(st), input = plain(members);
  // When
  const results = [
    S.reduce(st, { type: 'known', ids: members.map((s) => s.id), members, now: NOW }),
    S.reduce(st, { type: 'open', sid: 'p185', sub: 'plan', now: NOW }),
    S.reduce(st, { type: 'active', sid: WK, now: NOW }),
    S.reduce(st, { type: 'close', sid: WK }),
    S.reduce(st, { type: 'pin', sid: WK }),
  ];
  // Then
  assert.equal(results[0], st);
  assert.deepEqual(plain(st.groups[WK]), ['a185', 'q185', 'p185']);
  assert.deepEqual(plain(st), before);
  assert.deepEqual(plain(members), input);
});

test('reduce is pure: a deep-frozen state survives every action unchanged', () => {
  const S = load().BriefShell;
  let st = base(S);
  st = S.reduce(st, { type: 'pin', sid: 'c184' });
  const before = plain(st);
  deepFreeze(st);
  const actions = [
    { type: 'toggleSide' }, { type: 'toggleSide', narrow: true }, { type: 'peek' }, { type: 'unpeek' }, { type: 'resize', px: 300 },
    { type: 'view', key: 'inbox', box: 'ans' }, { type: 'filter', key: 'run' }, { type: 'search', text: 'x' }, { type: 'fav', sid: 'a185' },
    { type: 'expand', sid: 'a185' }, { type: 'open', sid: 'e-done', sub: 'plan', now: NOW }, { type: 'close', sid: 'a185' },
    { type: 'pin', sid: 'a185' }, { type: 'active', sid: 'c184', now: NOW }, { type: 'known', ids: ['a185'], now: NOW + 40 * DAY },
    { type: 'load', json: '{}', known: IDS, now: NOW },
  ];
  for (const a of actions) assert.doesNotThrow(() => S.reduce(st, a), a.type);
  assert.deepEqual(plain(st), before);
});

// ---- prefs (C-UI) ---------------------------------------------------------------------------------------------------

test('storage: persist writes only omo-briefing.ui.v2 with tabSchema 2, shown and follow; v1 is never written or removed', () => {
  // Given
  const S = load().BriefShell, calls = [];
  const st = S.reduce(winKnown(S), { type: 'open', sid: 'q185' });
  const store = { setItem: (key, value) => calls.push(['write', key, JSON.parse(value)]), removeItem: key => calls.push(['remove', key]) };
  // When
  const result = S.persist(store, st);
  // Then
  assert.equal(result, true);
  assert.deepEqual(calls, [['write', 'omo-briefing.ui.v2', { ...DEFAULT_SAVED, tabSchema: 2, tabs: [WK], active: WK, shown: { [WK]: 'q185' }, follow: { [WK]: true } }]]);
});

test('storage: restore reads v2 when present, else v1; corrupt v2 never reads v1', () => {
  // Given
  const S = load().BriefShell;
  for (const v2 of ['{"tabSchema":2,"view":"plans"}', '{bad', null]) {
    const reads = [];
    const store = { getItem: key => { reads.push(key); return key.endsWith('v2') ? v2 : '{"view":"home"}'; } };
    // When
    const st = S.reduce(null, { type: 'load', json: S.restore(store) });
    // Then
    assert.deepEqual(reads, v2 === null ? ['omo-briefing.ui.v2', 'omo-briefing.ui.v1'] : ['omo-briefing.ui.v2']);
    assert.equal(st.view, v2 === null ? 'home' : v2 === '{bad' ? 'conv' : 'plans');
    assert.equal(st.prefsError, v2 === '{bad' ? 'corrupt' : '');
  }
});

test('legacy: v1 values are conversation ids; a v1 value starting with w: is dropped', () => {
  // Given
  const S = load().BriefShell;
  const raw = { tabs: [WK, 'a185'], pinned: [WK, 'a185'], active: WK, absent: { [WK]: NOW }, shown: { [WK]: 'p185' }, follow: { [WK]: true } };
  // When
  const st = S.reduce(null, { type: 'load', json: JSON.stringify(raw) });
  // Then
  assert.deepEqual(plain([st.tabs, st.pinned, st.active, st.absent, st.shown, st.follow]), [['a185'], ['a185'], null, {}, {}, {}]);
});

test('migration: order, pins and active survive the merge; a pinned conversation pins its window', () => {
  // Given
  const S = load().BriefShell;
  const old = S.reduce(null, { type: 'load', json: JSON.stringify({ tabs: ['p185', 'e-done', 'q185', 'a185'], pinned: ['q185', 'e-done'], active: 'q185', sub: { p185: 'rep' }, seen: { a185: NOW } }) });
  deepFreeze(old);
  // When
  const st = winKnown(S, old);
  // Then
  assert.deepEqual(plain([st.tabs, st.pinned, st.active, st.shown, st.follow, st.sub, st.seen]), [[WK, 'e-done'], [WK, 'e-done'], WK, { [WK]: 'q185' }, { [WK]: true }, { p185: 'rep' }, { a185: NOW }]);
});

test('migration: shown takes active source, valid shown, greatest seen, then tab order; migrated slots follow', () => {
  const S = load().BriefShell;
  for (const [extra, expected, follows] of [
    [{ active: 'q185', shown: { [WK]: 'p185' } }, 'q185', true],
    [{ shown: { [WK]: 'p185' } }, 'p185', false],
    [{ seen: { p185: 2, q185: 3 } }, 'q185', true],
    [{}, 'p185', true],
  ]) {
    // Given: ended-only groups expose the migration choice without a subsequent live follow.
    const st = { ...S.defaults(), tabs: ['p185', WK, 'q185'], ...extra };
    // When
    const next = winKnown(S, st, winMembers().map(m => ({ ...m, alive: false })));
    // Then
    assert.equal(next.shown[WK], expected);
    assert.equal(next.follow[WK] === true, follows);
  }
});

test('migration: reload and delayed first model agree; canonicalising twice returns the same object', () => {
  // Given
  const S = load().BriefShell;
  const raw = JSON.stringify({ tabs: ['p185', 'q185'], active: 'q185', seen: { p185: NOW } });
  const first = winKnown(S, S.reduce(null, { type: 'load', json: raw }));
  // When
  const reload = winKnown(S, S.reduce(null, { type: 'load', json: S.serialize(first) }));
  const delayed = winKnown(S, S.reduce(S.reduce(null, { type: 'load', json: raw }), { type: 'known', ids: [], now: NOW - 40 * DAY }));
  // Then
  assert.deepEqual(saved(S, reload), saved(S, first));
  assert.deepEqual(saved(S, delayed), saved(S, first));
  assert.deepEqual(plain(first.tabs), [WK]);
  assert.equal(winKnown(S, first), first);
});

for (const [schemaName, schema] of [['legacy', {}], ['v2', { tabSchema: 2 }]]) {
  test(`migration repair: stale restored ${schemaName} sid-only records wait for membership`, () => {
    // Given: the reviewer's exact stale conversation-id-only cross-product.
    const S = load().BriefShell;
    const raw = { ...schema, tabs: ['returning'], pinned: ['returning'], active: 'returning',
      sub: { returning: 'rep' }, seen: { returning: NOW - 50 * DAY }, absent: { returning: NOW - 31 * DAY } };
    const loaded = S.reduce(null, { type: 'load', json: JSON.stringify(raw), known: [], now: NOW });
    const publication = { type: 'known', ids: ['returning'], members: [{ id: 'returning', tabId: 'win', alive: true, at: NOW }], now: NOW };
    deepFreeze(loaded);
    // When
    const delayed = [NOW, NOW + 1, NOW + 2].reduce((st, now) => S.reduce(st, { type: 'known', ids: [], now }), loaded);
    const immediate = S.reduce(loaded, publication);
    const afterDelay = S.reduce(delayed, publication);
    // Then
    assert.deepEqual(saved(S, delayed), { ...DEFAULT_SAVED, ...raw });
    assert.equal(delayed, loaded);
    assert.equal(loaded.awaitingMembers, true);
    assert.deepEqual(plain(afterDelay), plain(immediate));
    assert.deepEqual(plain([afterDelay.tabs, afterDelay.pinned, afterDelay.active, afterDelay.sub, afterDelay.seen, afterDelay.absent]),
      [['w:win'], ['w:win'], 'w:win', raw.sub, raw.seen, {}]);
    assert.equal(afterDelay.awaitingMembers, false);
    assert.equal(S.reduce(afterDelay, publication), afterDelay);
    assert.equal(Object.hasOwn(saved(S, loaded), 'awaitingMembers'), false);
    assert.equal(Object.hasOwn(saved(S, afterDelay), 'awaitingMembers'), false);
  });

  test(`migration repair: actual empty first ${schemaName} membership releases pending and expiry`, () => {
    // Given
    const S = load().BriefShell;
    const raw = { ...schema, tabs: ['returning'], pinned: ['returning'], active: 'returning',
      sub: { returning: 'rep' }, seen: { returning: NOW - 50 * DAY }, absent: { returning: NOW - 31 * DAY } };
    const loaded = S.reduce(null, { type: 'load', json: JSON.stringify(raw) });
    const fresh = S.reduce(null, { type: 'load', json: JSON.stringify({ ...raw, absent: {} }) });
    // When
    const empty = S.reduce(loaded, { type: 'known', ids: [], members: [], now: NOW });
    const stamped = S.reduce(fresh, { type: 'known', ids: [], members: [], now: NOW });
    // Then
    assert.equal(loaded.awaitingMembers, true);
    assert.equal(fresh.awaitingMembers, true);
    assert.equal(empty.awaitingMembers, false);
    assert.deepEqual(saved(S, empty), DEFAULT_SAVED);
    assert.equal(stamped.awaitingMembers, false);
    assert.deepEqual(plain(stamped.absent), { returning: NOW });
    assert.equal(S.reduce(stamped, { type: 'known', ids: [], now: NOW + 30 * DAY }), stamped);
    assert.deepEqual(saved(S, S.reduce(stamped, { type: 'known', ids: [], now: NOW + 30 * DAY + 1 })), DEFAULT_SAVED);
  });
}

test('migration repair: invalid and absent prefs do not defer ordinary legacy stamping or expiry', () => {
  for (const json of [undefined, null, '', '{bad', '[]', 'null', '4']) {
    // Given
    const S = load().BriefShell;
    const loaded = S.reduce(null, { type: 'load', json });
    const opened = S.reduce(loaded, { type: 'open', sid: 'ordinary', sub: 'rep', now: NOW });
    // When
    const missing = S.reduce(opened, { type: 'known', ids: [], now: NOW });
    // Then
    assert.equal(loaded.awaitingMembers, false);
    assert.equal(missing.members, null);
    assert.deepEqual(plain(missing.absent), { ordinary: NOW });
    assert.equal(S.reduce(missing, { type: 'known', ids: [], now: NOW + 30 * DAY }), missing);
    assert.deepEqual(saved(S, S.reduce(missing, { type: 'known', ids: [], now: NOW + 30 * DAY + 1 })), DEFAULT_SAVED);
  }
});

test('migration: before any members nothing is pruned or stamped; an empty first model canonicalises', () => {
  // Given
  const S = load().BriefShell;
  const raw = JSON.stringify({ tabSchema: 2, tabs: [WK, 'gone'], active: WK, shown: { [WK]: 'gone' }, follow: { [WK]: true }, absent: { [WK]: NOW - 40 * DAY } });
  const st = S.reduce(null, { type: 'load', json: raw });
  // When
  const before = S.reduce(st, { type: 'known', ids: [], now: NOW });
  const empty = S.reduce(before, { type: 'known', ids: [], members: [], now: NOW });
  // Then
  assert.equal(before, st);
  assert.deepEqual(plain(st.absent), { [WK]: NOW - 40 * DAY });
  assert.deepEqual(plain(empty.tabs), ['gone']);
  assert.deepEqual(plain(empty.absent), { gone: NOW });
  assert.deepEqual(plain(empty.seen), {});
});

test('absence: window membership and strict 30-day boundary; sid metadata expires independently and drops shown', () => {
  // Given
  const S = load().BriefShell;
  const opened = S.reduce(S.reduce(winKnown(S), { type: 'open', sid: 'p185', sub: 'rep', now: NOW }), { type: 'fav', sid: 'p185' });
  const known = (st, members, now) => S.reduce(st, { type: 'known', ids: members.map(m => m.id), members, now });
  const missing = known(opened, [], NOW);
  // When
  const boundary = known(missing, [], NOW + 30 * DAY);
  const expired = known(missing, [], NOW + 30 * DAY + 1);
  const surviving = known(known(opened, [{ id: 'other', tabId: 'w4:t185', alive: false }], NOW), [{ id: 'other', tabId: 'w4:t185', alive: false }], NOW + 30 * DAY + 1);
  // Then
  assert.equal(boundary, missing);
  assert.deepEqual(plain([expired.tabs, expired.pinned, expired.active, expired.shown, expired.follow, expired.sub, expired.seen, expired.favs, expired.absent]), [[], [], null, {}, {}, {}, {}, [], {}]);
  assert.deepEqual(plain(surviving.tabs), [WK]);
  assert.equal(Object.hasOwn(surviving.absent, WK), false);
  assert.equal(Object.values(surviving.shown).includes('p185'), false);
  assert.deepEqual(plain([surviving.sub, surviving.seen, surviving.favs]), [{}, {}, []]);
});

test('rekey: ghost shown sid reappearing under a new tabId transfers tab, pin and active once', () => {
  // Given
  const S = load().BriefShell;
  const ghost = { ...S.defaults(), tabs: [WK, 'e-done'], pinned: [WK], active: WK, shown: { [WK]: 'q185' }, follow: { [WK]: true } };
  const members = [{ id: 'q185', tabId: 'new', alive: true, at: NOW }];
  // When
  const st = winKnown(S, ghost, members);
  // Then
  assert.deepEqual(plain([st.tabs, st.pinned, st.active, st.shown, st.follow]), [['w:new', 'e-done'], ['w:new'], 'w:new', { 'w:new': 'q185' }, { 'w:new': true }]);
  assert.equal(winKnown(S, st, members), st);
});

test('R2 regression: reducer-created v2 state survives reload including 258-character window keys', () => {
  // Given
  const S = load().BriefShell;
  const members = Array.from({ length: 201 }, (_, i) => ({ id: 's' + i, tabId: String(i).padStart(256, 't'), alive: true, at: NOW }));
  let st = winKnown(S, S.defaults(), members);
  for (const m of members) {
    st = S.reduce(st, { type: 'open', sid: m.id, sub: 'dec', now: NOW });
    st = S.reduce(st, { type: 'pin', sid: S.keyOf(st, m.id) });
    st = S.reduce(st, { type: 'fav', sid: m.id });
  }
  // When
  const again = winKnown(S, S.reduce(null, { type: 'load', json: S.serialize(st) }), members);
  // Then
  assert.deepEqual(saved(S, again), saved(S, st));
  assert.equal(again.tabs.length, 200);
  assert.equal(again.tabs[0].length, 258);
  assert.equal(again.prefsError, '');
  for (const key of ['members', 'groups', 'exp']) assert.equal(Object.hasOwn(saved(S, st), key), false);
});

test('load reads every C-UI field and serialize writes exactly the C-UI keys', () => {
  const S = load().BriefShell;
  const prefs = {
    sideOpen: false, sideWidth: 333, view: 'plans', filter: 'done', favs: ['d012'], tabs: ['a185', 'c184'], pinned: ['c184'],
    active: 'c184', sub: { a185: 'wk' }, seen: { 'g-old': NOW - 3600e3 }, absent: {},
  };
  const st = S.reduce(undefined, { type: 'load', json: JSON.stringify(prefs), known: IDS, now: NOW });
  assert.equal(st.prefsError, '');
  const v2 = { ...prefs, tabSchema: 2, shown: {}, follow: {} };
  assert.deepEqual(saved(S, st), v2);
  assert.deepEqual(Object.keys(saved(S, st)), ['sideOpen', 'sideWidth', 'view', 'filter', 'favs', 'tabs', 'pinned', 'active', 'sub', 'seen', 'absent', 'tabSchema', 'shown', 'follow']);
  const again = S.reduce(undefined, { type: 'load', json: S.serialize(st), known: IDS, now: NOW });
  assert.deepEqual(saved(S, again), v2, 'round trip');
  assert.equal(S.KEY, 'omo-briefing.ui.v1');
});

test('load keeps ids missing from the model as (지금 안 보임) and prunes them only after 30 days of absence', () => {
  const S = load().BriefShell;
  const model = fixture();
  let st = S.reduce(undefined, {
    type: 'load', known: IDS, now: NOW,
    json: JSON.stringify({ tabs: ['a185', 'gone-1'], pinned: ['gone-1'], favs: ['gone-1'], active: 'gone-1', sub: { 'gone-1': 'dec' }, seen: { 'gone-1': NOW - 40 * DAY } }),
  });
  assert.equal(st.awaitingMembers, true);
  assert.deepEqual(plain(st.absent), {}, 'restoration alone does not stamp a missing conversation');
  st = S.reduce(st, { type: 'known', ids: IDS, members: IDS.map(id => ({ id })), now: NOW });
  assert.equal(st.awaitingMembers, false);
  assert.equal(st.absent['gone-1'], NOW, 'first missing now');
  assert.deepEqual(plain(st.tabs), ['a185', 'gone-1']);
  const bar = S.tabs(model, st);
  assert.match(bar, /class="tb on pinned sh-gone" data-tab="gone-1" title="\(지금 안 보임\) · gone-1 \(두 번 누르면 탭 고정 풀기\)">/);
  assert.match(bar, /<span class="tt">\(지금 안 보임\)<\/span>/);
  assert.match(S.side(model, st), /<span class="sh-t" title="\(지금 안 보임\) · gone-1">\(지금 안 보임\)<\/span>/);

  const day30 = S.reduce(st, { type: 'known', ids: IDS, now: NOW + 30 * DAY });
  assert.equal(day30, st, 'exactly 30 days: still kept, nothing changes');
  const back = S.reduce(st, { type: 'known', ids: [...IDS, 'gone-1'], now: NOW + 10 * DAY });
  assert.deepEqual(plain(back.absent), {}, 'it came back: no longer absent');
  assert.equal(S.reduce(back, { type: 'known', ids: IDS, now: NOW + 40 * DAY }).absent['gone-1'], NOW + 40 * DAY, 'a new absence starts a new clock');

  const pruned = S.reduce(st, { type: 'known', ids: IDS, now: NOW + 30 * DAY + 1 });
  assert.deepEqual(saved(S, pruned), { ...DEFAULT_SAVED, tabs: ['a185'], active: 'a185' });
  assert.doesNotMatch(S.tabs(model, pruned) + S.side(model, pruned), /지금 안 보임/);

  let stale = S.reduce(undefined, { type: 'load', known: IDS, now: NOW, json: JSON.stringify({ favs: ['gone-2'], absent: { 'gone-2': NOW - 31 * DAY } }) });
  assert.equal(stale.awaitingMembers, true);
  assert.deepEqual(plain(stale.favs), ['gone-2'], 'restoration retains stale records until first membership');
  stale = S.reduce(stale, { type: 'known', ids: IDS, members: IDS.map(id => ({ id })), now: NOW });
  assert.equal(stale.awaitingMembers, false);
  assert.deepEqual(plain(stale.favs), [], 'a stored absence older than 30 days is pruned at load');
  assert.equal(S.reduce(st, { type: 'known', ids: 'nope', now: NOW + 99 * DAY }), st, 'no id list: nothing is judged');
  assert.equal(S.reduce(st, { type: 'known', ids: IDS }), st, 'no clock: nothing is judged');
});

test('regression R1: first start and unusable prefs mark nothing seen; unopened finished conversations stay in 끝남 확인', () => {
  const S = load().BriefShell;
  const one = { generatedAt: NOW, sessions: [{ id: 'done', title: 'Unread result', tab: '끝남', status: 'done', lastActivityAt: NOW - 1, decisions: [] }] };
  for (const json of [null, '', '{bad', '[]', '{}']) {
    const st = S.reduce(undefined, { type: 'load', json, known: ['done'], now: NOW });
    assert.deepEqual(plain(st.seen), {}, JSON.stringify(json));
    assert.deepEqual(plain(S.inbox(one, st).done.map((x) => x.s.id)), ['done'], JSON.stringify(json));
    assert.equal(S.badge(one, st), 0, JSON.stringify(json));
  }
  const fresh = S.reduce(undefined, { type: 'load', json: null, known: IDS, now: NOW });
  assert.deepEqual(plain(S.inbox(fixture(), fresh).done.map((x) => x.s.id)), ['e-done', 'p185', 'g-old'], 'every finished conversation counts until opened');
  assert.equal(S.badge(fixture(), fresh), 4);
  const opened = S.reduce(fresh, { type: 'open', sid: 'e-done', now: NOW + 1 });
  assert.deepEqual(plain(opened.seen), { 'e-done': NOW + 1 }, 'seen holds only what the owner opened');
  assert.deepEqual(plain(S.inbox(fixture(), opened).done.map((x) => x.s.id)), ['p185', 'g-old']);
  assert.equal(S.badge(fixture(), opened), 4);
  assert.deepEqual(plain(S.reduce(opened, { type: 'active', sid: 'e-done', now: NOW + 2 }).seen), { 'e-done': NOW + 2 });
});

test('regression R2: everything the reducer can create survives a reload; lists stop at the same cap in both places', () => {
  const S = load().BriefShell;
  let st = S.defaults();
  for (let i = 0; i < 201; i++) {
    st = S.reduce(st, { type: 'open', sid: 's' + i, sub: 'dec', now: NOW });
    st = S.reduce(st, { type: 'fav', sid: 's' + i });
  }
  st = S.reduce(st, { type: 'known', ids: [], now: NOW }); // every id missing from the model from now on
  const again = S.reduce(undefined, { type: 'load', json: S.serialize(st), known: [], now: NOW + 1 });
  assert.deepEqual(saved(S, again), saved(S, st), 'a reload 1 ms later keeps every tab, favourite, sub, seen and absent stamp and the active tab');
  assert.deepEqual([st.tabs.length, st.favs.length, st.active, again.active], [200, 200, 's199', 's199'], 'the 201st tab and favourite are refused when made');
  assert.equal(S.LIST_MAX, 200);
  assert.equal(S.reduce(st, { type: 'open', sid: 'one-more', now: NOW }), st, 'a refused open changes nothing');
  assert.equal(S.reduce(st, { type: 'open', sid: 's5', now: NOW }).active, 's5', 'switching to an open tab still works at the cap');
  assert.equal(S.reduce(st, { type: 'fav', sid: 's5' }).favs.length, 199, 'un-starring still works at the cap');
  // maps grow with history (one entry per conversation ever opened), not with one screen: no cap, exact round trip
  let big = S.defaults();
  for (let i = 0; i < 600; i++) big = S.reduce(S.reduce(big, { type: 'open', sid: 'h' + i, sub: 'plan', now: NOW + i }), { type: 'close', sid: 'h' + i });
  big = S.reduce(big, { type: 'known', ids: [], now: NOW + 1000 });
  const big2 = S.reduce(undefined, { type: 'load', json: S.serialize(big), known: [], now: NOW + 2000 });
  assert.deepEqual(saved(S, big2), saved(S, big));
  assert.equal(Object.keys(plain(big2.seen)).length, 600);
  // a stored list longer than the reducer can make is cut at the same cap, and the load says so
  const tabs = Array.from({ length: 30000 }, (_, i) => 'id-' + i);
  const cut = S.reduce(undefined, { type: 'load', json: JSON.stringify({ tabs, favs: tabs, pinned: ['id-0', 'id-29999'], active: 'id-29999' }), known: [], now: NOW });
  assert.deepEqual([cut.tabs.length, cut.tabs[199], cut.favs.length, plain(cut.pinned), cut.active, cut.prefsError], [200, 'id-199', 200, ['id-0'], null, 'trimmed']);
});

test('failure: a corrupted omo-briefing.ui.v1 falls back to the defaults without throwing', () => {
  const S = load().BriefShell;
  const cases = [
    ['{"sideOpen": fal', 'corrupt'],
    ['\u0000\u0001 not json', 'corrupt'],
    ['[1,2,3]', 'shape'],
    ['"a string"', 'shape'],
    ['null', 'shape'],
    ['5', 'shape'],
  ];
  for (const [json, why] of cases) {
    let st;
    assert.doesNotThrow(() => { st = S.reduce(undefined, { type: 'load', json, known: IDS, now: NOW }); }, why);
    assert.equal(st.prefsError, why, json.slice(0, 20));
    assert.deepEqual(saved(S, st), DEFAULT_SAVED, json.slice(0, 20));
    assert.doesNotThrow(() => S.rail(fixture(), st) + S.side(fixture(), st) + S.tabs(fixture(), st) + S.sideFrame(st));
  }
  // foreign-typed fields fall back one by one; the valid ones survive
  const foreign = {
    sideOpen: 'yes', sideWidth: 'wide', view: 'main', filter: ['wait'], favs: 'a185', tabs: [1, {}, 'a185', 'a185', '', 'x\ny', 'c184'],
    pinned: ['zzz', 'c184'], active: 'zzz', sub: { a185: 'dec', c184: 'bogus', constructor: 'plan' },
    seen: { a185: 'yesterday', c184: -5, d012: NOW }, absent: [], extra: { deep: true },
  };
  const json = JSON.stringify(foreign).replace('"sub":{', '"sub":{"__proto__":"dec",');
  assert.match(json, /"sub":\{"__proto__":"dec","a185"/);
  let st = S.reduce(undefined, { type: 'load', json, known: IDS, now: NOW });
  assert.equal(st.awaitingMembers, true);
  assert.deepEqual(plain(st.absent), {}, 'accepted restored fields await membership before absence stamping');
  st = S.reduce(st, { type: 'known', ids: IDS, members: IDS.map(id => ({ id })), now: NOW });
  assert.equal(st.awaitingMembers, false);
  assert.equal(st.prefsError, '');
  assert.deepEqual(saved(S, st), {
    ...DEFAULT_SAVED, tabs: ['a185', 'c184'], pinned: ['c184'], sub: { a185: 'dec', constructor: 'plan' }, seen: { d012: NOW },
    absent: { constructor: NOW }, // a remembered key the model does not have: kept and stamped like any missing id
  });
  assert.equal(Object.getPrototypeOf(st.sub), null, 'id maps have no prototype to pollute');
  assert.equal(Object.hasOwn(JSON.parse(S.serialize(st)).sub, '__proto__'), false, '__proto__ is never taken as an id');
});

test('persist uses v2 and restore falls back to v1 without throwing on blocked storage', () => {
  const warns = [];
  const ctx = load({ console: { warn: (...a) => warns.push(a.map(String).join(' ')) } });
  const S = ctx.BriefShell;
  const writes = [];
  const store = { getItem: (k) => (k === 'omo-briefing.ui.v1' ? '{"view":"home"}' : null), setItem: (k, v) => writes.push([k, v]) };
  assert.equal(S.restore(store), '{"view":"home"}');
  assert.equal(S.persist(store, S.defaults()), true);
  assert.deepEqual(writes.map((w) => w[0]), ['omo-briefing.ui.v2']);
  assert.deepEqual(JSON.parse(writes[0][1]), DEFAULT_SAVED);
  const blocked = { getItem() { throw new Error('denied'); }, setItem() { throw new Error('quota'); } };
  assert.equal(S.restore(blocked), null);
  assert.equal(S.persist(blocked, S.defaults()), false);
  assert.equal(S.restore(null), null);
  assert.equal(warns.length, 2, warns.join('\n'));
  const src = read('src/page/shell.js');
  assert.equal((src.match(/\.(?:setItem|getItem|removeItem)\(/g) || []).length, 3);
  assert.equal((src.match(/\.getItem\(KEY\b/g) || []).length, 1, 'v1 remains read-only');
  assert.equal((src.match(/\.(?:setItem|getItem)\(KEY_V2\b/g) || []).length, 2);
  assert.match(S.KEY, /^omo-briefing\./);
});

// ---- rail, sidebar views, tab bar ---------------------------------------------------------------------------------

test('rail with officeHidden=false: home first, then every destination, a spacer and settings; sidebar controls stay in its header and the tab bar', () => {
  const S = load().BriefShell;
  const st = base(S);
  const html = S.rail({ ...fixture(), flags: { officeHidden: false } }, st);
  assert.deepEqual(all(html, /data-key="([^"]+)"/g), ['home', 'conv', 'inbox', 'plans', 'office', 'memento', 'archive', 'profiles', 'settings']);
  assert.equal(all(marks(html), /class="sh-ri"[^>]*>([^<]*)</g).join(' '),
    '[house] [message-square] [inbox] [list-todo] [layout-grid] [lightbulb] [archive] [users] [settings]');
  assert.equal((html.match(/class="ic ic-rail"/g) || []).length, 8, 'rail-sized icons');
  assert.match(html, /data-key="conv"[^>]*><span class="sh-ri" aria-hidden="true"><svg class="ic ic-rail ic-sel"/, 'the selected view: a heavier stroke');
  assert.equal((html.match(/ic-sel/g) || []).length, 1);
  assert.doesNotMatch(html, /data-sh="toggleSide"/);
  assert.match(marks(S.sideFrame(st)), /data-sh="toggleSide"[^>]*>\[panel-left-close\]/, 'the header control closes');
  assert.match(marks(S.tabs(fixture(), S.reduce(st, { type: 'toggleSide' }))), /^<button[^>]*class="sh-topen"[^>]*>\[panel-left-open\]/, 'the tab-bar control opens');
  assert.deepEqual(all(html, /class="sh-tip"[^>]*>([^<]*)</g), ['홈', '대화', '수신함', '계획', '사무실', '메멘토', '닫힌 창', '프로필·에이전트', '설정']);
  assert.match(html, /data-key="inbox" aria-label="수신함 기다리는 것 4개"/, 'the waiting count is spoken, not shown in the tooltip');
  assert.match(marks(html), /\[archive\]<\/span><span class="sh-tip"[^>]*>닫힌 창<\/span><\/button><button[^>]*data-key="profiles"[\s\S]*?\[users\]<\/span><span class="sh-tip"[^>]*>프로필·에이전트<\/span><\/button><span class="sh-rsp" aria-hidden="true"><\/span><button[^>]*data-key="settings"/);
  assert.match(html, /<span class="sh-n" aria-hidden="true">4<\/span>/);
  assert.match(html, /class="sh-rb on" data-sh="view" data-key="conv"/);
  assert.equal((html.match(/<button /g) || []).length, 9, 'every destination, no rail toggle or second panel');
});

test('hybrid rail: pinned Profiles, direct project links, and only the applied profile in the footer', () => {
  const { BriefShell: S } = load({ location: { protocol: 'https:' } },
    ['src/page/icons.js', 'src/page/view.js', 'src/page/board-router.js', 'src/page/shell.js']);
  const rows = [1, 2, 3, 4].map(i => ({ projectId: `prj_0000000${i}-1111-4111-8111-111111111111`, name: `P${i} ${HOSTILE}` }));
  const model = { ...fixture(), projectModel: { rows } };
  const st = { ...base(S), projectBoard: true, view: 'project', projectId: rows[1].projectId,
    profilesState: { shown: 'draft', view: { activeProfile: { key: 'live' },
      profiles: [{ key: 'live', name: '실제 ' + HOSTILE }, { key: 'draft', name: '미리보기' }] } } };
  const html = S.rail(model, st);
  const [primary, global] = html.split('id="sh-global"');
  assert.deepEqual(all(primary, /data-sh="view" data-key="([^"]+)"/g), ['home', 'profiles']);
  assert.match(primary, /#brand-omo-cat[\s\S]*PiOMO[\s\S]*<small>상황판<\/small>/);
  assert.match(primary, /data-sh="theme"/);
  assert.doesNotMatch(html, /data-key="office"|data-sh="toggleOffice"|미리보기|<img | style=/);
  for (const label of ['전체 로드맵', '메멘토', '설정', '대화', '수신함', '보관함', '프로젝트', '실제 ' + esc(HOSTILE)]) {
    assert.ok(global.includes(label), label);
  }
  assert.deepEqual(all(global, /data-board-path="([^"]+)"/g), rows.map(r => '/p/' + r.projectId));
  assert.deepEqual(all(global, /class="emblem (e\d)"/g), ['e0', 'e1', 'e2', 'e3']);
  assert.deepEqual(all(global, /<a href="([^"]+)"[^>]*aria-current="page"/g), ['/p/' + st.projectId]);
  assert.ok(global.includes(esc(rows[0].name)));
  const settings = S.side(model, { ...st, view: 'settings' });
  assert.doesNotMatch(settings, /data-key="profiles"|프로필·에이전트/);
  assert.match(settings, /data-sh="toggleOffice"/);
  assert.match(S.rail(model, S.reduce(st, { type: 'toggleOffice' })), /data-key="office"/);
  for (const view of ['home', 'project']) {
    const tabs = S.tabs(model, { ...st, view });
    assert.match(tabs, /aria-label="화면 모드"/);
    assert.doesNotMatch(tabs, /data-tab=|sh-topen/);
  }
});

test('hybrid preferences: only ab-hybrid-v1 survives storage, and a corrupt v2 record keeps Profiles safe to reach', () => {
  const store = { getItem(key) { return this[key] ?? null; }, setItem(key, value) { this[key] = value; } };
  const S = load({ localStorage: store }).BriefShell;
  const restore = () => S.reduce(null, { type: 'load', json: S.restore() });
  for (const uiGen of [undefined, null, 'legacy', 'ab-hybrid-v1']) {
    store[S.KEY_V2] = JSON.stringify({ uiGen, menuOpen: true });
    const st = restore();
    assert.equal(st.uiGen, uiGen === 'ab-hybrid-v1' ? uiGen : undefined);
    assert.equal(st.menuOpen, false);
    S.persist(undefined, { ...st, menuOpen: true });
    const written = JSON.parse(S.restore());
    assert.equal('menuOpen' in written, false);
    assert.equal('uiGen' in written, uiGen === 'ab-hybrid-v1');
    assert.equal(written.uiGen, st.uiGen);
  }
  store[S.KEY_V2] = '{"showOffice":true,';
  const recovered = restore();
  assert.deepEqual([recovered.prefsError, recovered.officeHidden, recovered.showOffice], ['corrupt', true, false]);
  const rail = S.rail(fixture(), { ...recovered, projectBoard: true });
  assert.deepEqual(all(rail, /data-sh="view" data-key="([^"]+)"/g).slice(0, 2), ['home', 'profiles']);
  assert.doesNotMatch(rail, /data-key="office"/);
});

test('hidden Office uses Home without overwriting the saved destination on unrelated writes', () => {
  const S = load().BriefShell;
  const model = { ...fixture(), flags: { officeHidden: true } };
  let st = S.reduce(null, { type: 'load', json: JSON.stringify({ view: 'office', tabs: ['lead'], active: 'lead' }) });
  assert.equal(st.view, 'home');
  assert.equal(st.active, null, 'an old conversation must not cover the Home fallback');
  assert.equal(st.tabs[0], 'lead', 'the previous conversation is still available');
  assert.doesNotMatch(S.rail(model, st), /data-key="office"/);
  const storage = { setItem(k, v) { this[k] = v; }, getItem(k) { return this[k] ?? null; } };
  for (const action of [{ type: 'known', flags: model.flags }, { type: 'resize', px: 302 },
    { type: 'view', key: 'settings' }, { type: 'theme', key: 'light' }, { type: 'theme', key: 'dark' }]) {
    st = S.reduce(st, action);
    assert.equal(S.persist(storage, st), true);
    assert.equal(JSON.parse(S.restore(storage)).view, 'office', action.type);
  }
  const savedState = S.reduce(null, { type: 'load', json: S.restore(storage) });
  assert.equal(savedState.theme, 'dark');
  assert.equal(S.reduce(savedState, { type: 'known', flags: { officeHidden: false } }).view, 'office');
  assert.match(S.rail(model, S.reduce(st, { type: 'toggleOffice' })), /data-key="office"/);
  assert.equal(saved(S, S.reduce(st, { type: 'view', key: 'inbox' })).view, 'inbox');
});

test('regression R4: the inbox tooltip is exactly 수신함 while its badge carries the count', () => {
  const S = load().BriefShell;
  const vm = { sessions: [{ id: 'one', decisions: [{ id: 1, answered: false, closed: false }] }] };
  const html = S.rail(vm, S.defaults());
  assert.deepEqual(all(html, /class="sh-tip"[^>]*>([^<]*)</g), ['홈', '대화', '수신함', '계획', '메멘토', '닫힌 창', '프로필·에이전트', '설정']);
  assert.match(marks(html), /\[inbox\]<\/span><span class="sh-n" aria-hidden="true">1<\/span><span class="sh-tip" aria-hidden="true">수신함<\/span>/);
  assert.doesNotMatch(S.rail({ sessions: [] }, S.defaults()), /sh-n|수신함 0/, 'nothing waiting: no badge, plain label');
});

test('inbox badge = open decisions + blocked + open questions, never done-check, held or answered ones', () => {
  const S = load().BriefShell;
  const model = fixture();
  let st = base(S);
  const ib = S.inbox(model, st);
  assert.deepEqual(plain(ib.wait.map((x) => [x.s.id, x.kind])), [
    ['a185', '#102 결정 기다림'], ['a185', '#101 결정 기다림 · 작업 멈춤'], ['c184', '막힘'], ['f-q', '질문 열림 · 그 창에서 답하기'],
  ]);
  assert.deepEqual(plain(ib.done.map((x) => x.s.id)), ['e-done', 'p185'], 'g-old was seen after it finished');
  assert.deepEqual(plain(ib.ans.map((x) => x.kind)), ['#90', '#80']);
  assert.equal(S.badge(model, st), 4);
  st = S.reduce(st, { type: 'open', sid: 'e-done', now: NOW + 1 });
  assert.deepEqual(plain(S.inbox(model, st).done.map((x) => x.s.id)), ['p185'], 'opening a finished conversation marks it seen');
  assert.equal(S.badge(model, st), 4, 'opening a finished conversation leaves the waiting badge count unchanged');
  assert.match(S.rail(model, st), /<span class="sh-n" aria-hidden="true">4<\/span>/);
  const quiet = { generatedAt: NOW, sessions: [{ id: 'q', alive: true, tab: '진행 중', decisions: [{ id: 1, held: true, closed: true }, { id: 2, answered: true }] }] };
  assert.equal(S.badge(quiet, st), 0);
  assert.doesNotMatch(S.rail(quiet, st), /sh-n/);
});

test('💬 대화 view: 즐겨찾기, 열린 탭 with kids, 최근 항목 and the 닫힌 창 row', () => {
  const S = load().BriefShell;
  const model = fixture();
  let st = base(S);
  let html = S.side(model, st);
  assert.deepEqual(headings(html), ['즐겨찾기', '열린 탭', '최근 항목', '닫힌 창']);
  assert.deepEqual(all(html, /class="sh-cnt">([^<]*)</g), ['2', '3', '5', '4']);
  assert.deepEqual(sections(html), { fav: ['d012', 'gone-1'], tabs: ['d012', 'c184', 'a185'], recent: [], 'archive-link': [] }, '최근 항목 starts folded');
  assert.match(html, /<div class="sh-row sel" data-row="a185">/, 'the active tab is the selected row');
  assert.match(html, /data-sh="view" data-key="archive"><span class="sh-sht">닫힌 창<\/span><span class="sh-cnt">4<\/span>/);
  st = S.reduce(S.reduce(st, { type: 'expand', sid: 'sec:recent' }), { type: 'expand', sid: 'a185' });
  html = S.side(model, st);
  assert.deepEqual(sections(html).recent, ['a185', 'd012', 'c184', 'f-q', 'e-done'], 'top 5 by lastActivityAt, older conversations of an open tab left out');
  const kids = all(html.split('<div class="sh-kids"')[1].split('</div></div>')[0] + '</div>', /class="sh-t" title="[^"]*">([^<]*)</g);
  assert.deepEqual(kids, ['계획 2/3', '작업자 2', '결정 2 대기 · 1 답함', '이전 대화 · ' + esc(HOSTILE) + ' 옛 대화']);
  assert.match(html, /data-sid="a185" data-sub="plan">/);
  assert.match(html, /data-sid="a185" data-sub="wk">/);
  assert.match(html, /data-sid="a185" data-sub="dec">/);
  assert.match(html, /<div class="sh-row sh-kid sh-prev">.*?data-sid="p185">/);
  assert.match(html, /<span class="sh-ico sh-ico-n sh-h1" aria-hidden="true">185<\/span>/, 'hue from the tab number (185 * 5 mod 12 = 1)');
  assert.match(marks(html), /data-sid="d012"><span class="sh-ico sh-ico-n sh-h0" aria-hidden="true">12<\/span><span class="sh-bdg sh-bdg-t">진행 중<\/span><span class="sh-t" title="Docs #12 · Docs pass">Docs<\/span><span class="sh-sub">10분 전<\/span><\/button>/, 'one-line row: status chip, title once, time');
});

test('수신함 on the server page: 보류 with its confirm row on open decisions, 다시 열기 in 보류됨, badge never counts held', () => {
  const S = load().BriefShell;
  const model = fixture();
  const st = Object.assign(S.reduce(base(S), { type: 'view', key: 'inbox' }), { live: true, answers: {} });
  let html = S.side(model, st);
  assert.deepEqual(all(html, /data-act="ans-hold" data-id="(\d+)" data-where="inbox"/g), ['102', '101'], '보류 on every open decision item only');
  assert.doesNotMatch(html, /<button[^>]*class="sh-it[^"]*"[^>]*>(?:(?!<\/button>).)*data-act=/s, 'controls sit beside the item button, never inside it');
  html = S.side(model, Object.assign({}, st, { answers: { 101: { confirm: { hold: true }, phase: '' } } }));
  assert.match(marks(html), /\[app-window\] 상황판제작 #185 대화의 #101를 보류할까요\? 대화는 다시 묻지 않아요/);
  assert.match(html, /data-act="ans-send" data-id="101" data-where="inbox">보류<\/button><button type="button" class="sh-act" data-act="ans-cancel" data-id="101"/);
  html = S.side(model, Object.assign({}, st, { box: 'held' }));
  assert.deepEqual(all(html, /data-act="ans-reopen" data-id="(\d+)"/g), ['95']);
  const before = S.badge(model, st);
  const heldMore = plain(model);
  heldMore.sessions[0].decisions[0] = Object.assign({}, heldMore.sessions[0].decisions[0], { held: { at: NOW }, closed: true });
  assert.equal(S.badge(heldMore, st), before - 1, 'holding an open decision takes it off the badge');
  assert.deepEqual(plain(S.inbox(heldMore, st).held.map((x) => x.kind)), ['#101 보류됨', '#95 보류됨']);
});

test('the other sidebar views: 수신함 groups, 계획, 홈 counts, 닫힌 창 and 설정', () => {
  const S = load({ BriefAlarm: { soundButtonHtml: () => '<button type="button" class="alarm-sound" data-alarm-sound>🔔</button>' } }).BriefShell;
  const model = fixture();
  const st = base(S);
  const view = (key, box) => S.side(model, S.reduce(st, { type: 'view', key, box }));
  let html = view('inbox');
  assert.deepEqual(all(html, /class="sh-pt(?: on)?"[^>]*>([^<]*)</g), ['기다리는 것 4', '끝남 확인 2', '내가 답함', '보류됨 1']);
  assert.deepEqual(items(html), ['a185', 'a185', 'c184', 'f-q']);
  assert.doesNotMatch(html, /data-act="ans-/, 'the file page draws no 보류 controls');
  html = view('inbox', 'held');
  assert.deepEqual(kinds(html), ['상황판제작 · #95 보류됨'], 'the 4th group lists the held decision');
  assert.match(html, /data-sid="a185" data-sub="dec">/);
  assert.match(html, /data-sid="a185" data-sub="dec">/);
  assert.deepEqual(items(view('inbox', 'done')), ['e-done', 'p185']);
  html = view('inbox', 'ans');
  assert.deepEqual(kinds(html), ['상황판제작 · #90', '끝난 설치 작업 · #80']);
  assert.match(html, /사이드바 기본 폭\? <span class="sh-ans"><svg[^>]*><use href="#i-arrow-right"><\/use><\/svg> A · 260px<\/span>/);
  assert.deepEqual(all(marks(html), /class="sh-w">([^<]*)</g), ['5분 전 · 전달됨 [clock]11:58', '전달 중'], 'the delivery text\'s stopwatch is the clock icon');
  assert.match(html, /설치할까\? <span class="sh-ans"><svg[^>]*><use href="#i-arrow-right"><\/use><\/svg> 답글 “내일 해 줘”<\/span>/);
  html = view('plans');
  assert.deepEqual(items(html), ['a185', 'd012']);
  assert.deepEqual(all(html, /class="sh-iq">([^<]*)</g), ['briefing-board-redesign · 2/3', 'docs-plan · 1/4']);
  html = view('home');
  assert.deepEqual(all(html, /class="sh-hl">([^<]*)<\/span><b class="sh-num">/g), ['기다리는 것', '끝남 확인', '열린 탭']);
  assert.deepEqual(all(marks(html), /class="sh-ki" aria-hidden="true">([^<]*)</g), ['[bell]', '[check]', '[layout-grid]']);
  assert.deepEqual(all(html, /class="sh-num">([^<]*)</g), ['4', '2', '3']);
  assert.deepEqual(headings(html), ['열린 탭']);
  html = view('archive');
  assert.deepEqual(all(html, /data-row="([^"]*)"/g), ['f-q', 'e-done', 'p185', 'g-old']);
  assert.deepEqual(all(html, /class="sh-sub">([^<]*)</g), ['45분 전', '2시간 전', '3시간 전', '5일 전']);
  html = view('settings');
  assert.deepEqual(all(marks(html), /class="sh-seth">([^<]*)</g), ['화면 모드', '탐색 메뉴', '[bell] 알림 소리', '[info] 표시 뜻']);
  assert.match(html, /data-alarm-sound>🔔<\/button>/, 'the sound toggle is BriefAlarm\'s own button');
  assert.match(load().BriefShell.side(model, S.reduce(st, { type: 'view', key: 'settings' })), /알림 모듈이 없어 바꿀 수 없음/);
});

test('regression R3: 🗂 계획 lists only conversations with a plan or auto.work, never worker or todo telemetry alone', () => {
  const S = load().BriefShell;
  // render.mjs autoInfo shape; stage = auto.work.phase and workName = auto.work.name are the work evidence
  const auto = (extra) => ({ stage: '', todoCurrent: '', todoNext: '', todoDone: null, todoTotal: null, workers: { running: 1, done: 0, error: 0 }, ...extra });
  const vm = {
    generatedAt: NOW,
    sessions: [
      { id: 'worker-only', title: 'Only worker telemetry', alive: true, tabId: 't1', tabNumber: 1, workName: '', auto: auto() },
      { id: 'todo-only', title: 'Only todo counts', alive: true, tabId: 't2', tabNumber: 2, workName: '', auto: auto({ todoDone: 1, todoTotal: 3, todoCurrent: 'x' }) },
      { id: 'with-plan', title: 'Plan', alive: true, tabId: 't3', tabNumber: 3, plan: { goal: 'g', source: { slug: 'p' }, tasks: [] } },
      { id: 'with-work', title: 'Work', alive: true, tabId: 't4', tabNumber: 4, workName: 'w', auto: auto({ stage: 'running' }) },
      { id: 'work-phase', title: 'Phase only', alive: true, tabId: 't5', tabNumber: 5, workName: '', auto: auto({ stage: 'gate' }) },
    ],
  };
  const plans = S.reduce(S.defaults(), { type: 'view', key: 'plans' });
  assert.deepEqual(items(S.side(vm, plans)).sort(), ['with-plan', 'with-work', 'work-phase']);
  let conv = S.defaults();
  for (const s of vm.sessions) conv = S.reduce(conv, { type: 'expand', sid: s.id });
  assert.deepEqual(all(S.side(vm, conv), /data-sid="([^"]*)" data-sub="plan"/g).sort(), ['with-plan', 'with-work', 'work-phase'], 'the 🗂 계획 kid row too');
  assert.equal(items(S.side({ sessions: [vm.sessions[0]] }, plans)).length, 0);
  assert.match(S.side({ sessions: [vm.sessions[0]] }, plans), /계획이 있는 대화 없음/);
});

test('search filters by title, tab label, headline and decision questions, case-insensitive', () => {
  const S = load().BriefShell;
  const model = fixture();
  const st = S.reduce(base(S), { type: 'expand', sid: 'sec:recent' });
  const conv = (text) => sections(S.side(model, S.reduce(st, { type: 'search', text })));
  assert.deepEqual(conv('docs'), { fav: ['d012'], tabs: ['d012'], recent: ['d012'], 'archive-link': [] });
  assert.deepEqual(conv('DOCS'), conv('docs'));
  assert.deepEqual(conv('readme').tabs, ['d012'], 'headline');
  assert.deepEqual(conv('색은').tabs, ['a185'], 'decision question');
  assert.deepEqual(conv('상황판제작').tabs, ['a185'], 'tab label');
  assert.equal(conv('색은').fav, undefined, 'no favourite matches: the section goes, the remembered (지금 안 보임) row too');
  assert.deepEqual(conv('zzz'), { tabs: [], recent: [], 'archive-link': [] });
  assert.match(S.side(model, S.reduce(st, { type: 'search', text: 'zzz' })), /맞는 대화 없음/);
  const arch = S.reduce(S.reduce(st, { type: 'view', key: 'archive' }), { type: 'search', text: '설치' });
  assert.deepEqual(all(S.side(model, arch), /data-row="([^"]*)"/g), ['e-done']);
  assert.match(S.side(model, S.reduce(st, { type: 'search', text: '설치' })), /<span class="sh-sht">닫힌 창<\/span><span class="sh-cnt">1<\/span>/);
});

test('filter chips use the same 나를 기다림 / 진행 중 / 끝남 split as view.js tabOf', () => {
  const ctx = load({}, ['src/page/view.js', 'src/page/plan-view.js', 'src/page/shell.js']);
  const S = ctx.BriefShell;
  const model = fixture();
  model.sessions.push(
    { id: 'x1', status: 'blocked' }, { id: 'x2', status: 'done' }, { id: 'x3', openQuestion: { text: 'q' } },
    { id: 'x4', decisions: [{ id: 1, answered: false, closed: false }] }, { id: 'x5', decisions: [{ id: 2, held: true }] },
    { id: 'x6', tab: 'constructor' }, { id: 'x7', tab: '끝남', status: 'blocked' },
  );
  const ids = new Set(model.sessions.filter((s) => s && typeof s.id === 'string' && s.id).map((s) => s.id));
  for (const s of model.sessions) {
    if (!s || !ids.has(s.id)) continue;
    delete s.plan;
    s.planLink = { ownerId: s.id, planId: 'p123456789abc' };
  }
  const overview = ctx.BriefView.renderOverview(model, {});
  for (const key of ['wait', 'run', 'done']) {
    const theirs = overview.split('<article ').slice(1).filter((card) => card.includes(`data-tab="${key}"`))
      .map((card) => /data-card="([^"]*)"/.exec(card)[1]).filter((id) => ids.has(id)).sort();
    const mine = [...ids].filter((id) => S.tabOf(model.sessions.find((s) => s && s.id === id)) === key).sort();
    assert.deepEqual(mine, theirs, key);
  }
  assert.deepEqual(plain(ctx.BriefView.TABS.map((t) => t.label)), ['나를 기다림', '진행 중', '끝남']);
  const st = S.reduce(base(S), { type: 'expand', sid: 'sec:recent' });
  const conv = (key) => sections(S.side(fixture(), S.reduce(st, { type: 'filter', key })));
  assert.deepEqual(conv('wait'), { tabs: ['c184', 'a185'], recent: ['a185', 'c184', 'f-q'], 'archive-link': [] });
  assert.deepEqual(conv('run'), { fav: ['d012'], tabs: ['d012'], recent: ['d012'], 'archive-link': [] });
  assert.deepEqual(conv('done'), { tabs: [], recent: ['e-done', 'g-old'], 'archive-link': [] });
  assert.deepEqual(all(S.sideFrame(st), /data-sh="filter" data-key="[^"]*" aria-pressed="[^"]*">([^<]*)</g), ['전체', '나를 기다림', '진행 중', '끝남']);
});

test('⚙ legend preserves every legacy legend entry after the overview footer is removed', () => {
  const ctx = load({}, ['src/page/view.js', 'src/page/shell.js']);
  const old = ctx.BriefView.legend.map(([cls, label, meaning]) => '<li><span class="chip ' + cls + '">' +
    ctx.BriefView.escapeHtml(label) + '</span> = ' + ctx.BriefView.escapeHtml(meaning) + '</li>').join('');
  const st = ctx.BriefShell.reduce(ctx.BriefShell.defaults(), { type: 'view', key: 'settings' });
  const moved = /<ul class="legend-list sh-legend">(.*?)<\/ul>/s.exec(ctx.BriefShell.side(fixture(), st))[1];
  assert.equal(moved, old);
  assert.equal((moved.match(/<li>/g) || []).length, 11);
  assert.doesNotMatch(ctx.BriefView.renderOverview(fixture(), {}), /legend-list/);
});

test('tab bar: the open-sidebar button, the tabs with icon, full title tooltip and bell count, then plus (홈 in the sidebar)', () => {
  const S = load().BriefShell;
  const html = S.tabs(fixture(), base(S));
  assert.match(marks(html), /^<button type="button" class="sh-topen" data-sh="toggleSide" title="사이드바 열기 \(Ctrl\+\\\)" aria-label="사이드바 열기">\[panel-left-open\]<\/button>/);
  assert.match(marks(html), /<button type="button" class="sh-tadd" data-sh="view" data-key="home" title="새 탭: 홈" aria-label="홈 보기">\[plus\]<\/button>$/);
  assert.deepEqual(tabOrder(html), ['a185', 'c184', 'gone-1']);
  assert.match(html, /class="tb on" data-tab="a185" title="상황판제작 #185 · 상황판 v5 셸 \(두 번 누르면 탭 고정\)">/);
  assert.match(marks(html), /<span class="tt">상황판제작<\/span><span class="sh-bdg">\[bell\]2<\/span>/);
  assert.equal((marks(html).match(/aria-label="탭 닫기: [^"]*" title="탭 닫기">\[x\]<\/button>/g) || []).length, 3);
  assert.match(html, /<span class="sh-ico sh-ico-n sh-h1" aria-hidden="true">185<\/span>/);
  assert.equal((html.match(/data-sh="close"/g) || []).length, 3);
  assert.equal((html.match(/<button /g) || []).length, 2 + 3 * 2, '», ＋ and each tab\'s own two buttons only');
  const st = S.reduce(base(S), { type: 'view', key: 'inbox' });
  assert.equal(S.tabs(fixture(), st), html, 'a rail view switch does not touch the tab bar');
});

test('hostile titles, labels, headlines and ids are escaped everywhere, title attributes included', () => {
  const S = load().BriefShell;
  const model = fixture();
  const evil = 'x"><svg onload=alert(2)>';
  model.sessions.push({ id: evil, alive: true, tabId: 'tab-7', tabNumber: 7, tabLabel: HOSTILE, title: HOSTILE, headline: HOSTILE, tab: '나를 기다림',
    lastActivityAt: NOW, decisions: [{ id: 7, question: HOSTILE, createdAt: NOW, answered: false, closed: false }], openQuestion: { text: HOSTILE } });
  let st = S.reduce(base(S), { type: 'open', sid: evil, now: NOW - 1 });
  st = S.reduce(S.reduce(st, { type: 'expand', sid: 'a185' }), { type: 'expand', sid: 'sec:recent' });
  st = S.reduce(st, { type: 'search', text: HOSTILE });
  const html = [
    S.rail(model, st), S.tabs(model, st), S.sideFrame(st), S.skeleton(st),
    ...['conv', 'inbox', 'plans', 'home', 'archive'].map((key) => S.side(model, { ...st, view: key, search: '' })),
    S.side(model, st), S.side(model, { ...st, view: 'archive' }), S.side(model, { ...st, view: 'inbox', box: 'wait' }),
  ].join('\n');
  assert.doesNotMatch(marks(html), /<img|<svg|onerror="|onload=alert\(2\)>/, 'past the page\'s own icons, no element comes from the data');
  assert.ok(html.includes(esc(HOSTILE)), 'the hostile text is shown, escaped');
  for (const [, value] of html.matchAll(/ (?:title|aria-label|data-sid|data-tab|data-row|value)="([^"]*)"/g)) assert.doesNotMatch(value, /[<>"`']/, value);
  assert.match(html, new RegExp('data-tab="' + esc(evil).replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '"'));
  assert.match(html, /value="&lt;img src=x onerror=&quot;alert\(1\)&quot;&gt;&#39;&#96;&amp;"/, 'the search box value is escaped too');
});

// ---- frame, keyboard and listeners ----------------------------------------------------------------------------------

class El {
  constructor(attrs = {}, parent = null, rect = null) {
    this.attrs = { ...attrs };
    this.cls = new Set(String(attrs.class || '').split(/\s+/).filter(Boolean));
    this.parentNode = parent;
    this.children = [];
    this.listeners = {};
    this.value = attrs.value ?? '';
    this.textContent = '';
    this.rect = rect;
    const props = {};
    this.style = { props, setProperty: (k, v) => { props[k] = v; } };
    if (parent) parent.children.push(this);
    const cls = this.cls;
    this.classList = { add: (c) => cls.add(c), remove: (c) => cls.delete(c), contains: (c) => cls.has(c) };
  }
  getAttribute(k) { return Object.hasOwn(this.attrs, k) ? this.attrs[k] : null; }
  setAttribute(k, v) { this.attrs[k] = String(v); }
  removeAttribute(k) { delete this.attrs[k]; }
  matches(sel) {
    let m = /^\[([\w-]+)(?:="([^"]*)")?\]$/.exec(sel);
    if (m) return m[2] === undefined ? this.getAttribute(m[1]) !== null : this.getAttribute(m[1]) === m[2];
    m = /^\.([\w-]+)$/.exec(sel);
    if (m) return this.cls.has(m[1]);
    throw new Error('unsupported selector ' + sel);
  }
  closest(sel) {
    for (let n = this; n; n = n.parentNode) if (n.matches(sel)) return n;
    return null;
  }
  contains(o) {
    for (let n = o; n; n = n.parentNode) if (n === this) return true;
    return false;
  }
  querySelectorAll(sel) {
    const out = [];
    const walk = (n) => n.children.forEach((c) => { if (c.matches(sel)) out.push(c); walk(c); });
    walk(this);
    return out;
  }
  querySelector(sel) { return this.querySelectorAll(sel)[0] ?? null; }
  getBoundingClientRect() { return this.rect; }
  addEventListener(t, f) { (this.listeners[t] ||= []).push(f); }
  removeEventListener(t, f) { this.listeners[t] = (this.listeners[t] || []).filter((x) => x !== f); }
  fire(t, ev) { for (const f of [...(this.listeners[t] || [])]) f(ev); }
}

function bound(S, start = S.defaults(), narrow = false) {
  const doc = new El();
  const root = new El({ class: 'sh-shell' });
  root.ownerDocument = doc;
  const seen = [];
  const box = { st: start };
  const unbind = S.bind(root, {
    doc, narrow: () => narrow, now: () => NOW,
    dispatch: (a) => { seen.push(plain(a)); box.st = S.reduce(box.st, a); },
  });
  return { doc, root, seen, box, unbind };
}
const key = (extra) => {
  const ev = { ctrlKey: true, altKey: false, metaKey: false, shiftKey: false, key: '\\', code: 'Backslash', prevented: 0, ...extra };
  ev.preventDefault = () => { ev.prevented++; };
  return ev;
};

test('Ctrl+\\ toggles the sidebar twice, each time with preventDefault; other keys pass through', () => {
  const S = load().BriefShell;
  const k = key();
  assert.deepEqual(plain(S.keyAction(k)), { type: 'toggleSide' });
  assert.equal(k.prevented, 1);
  const { doc, seen, box } = bound(S);
  const first = key();
  doc.fire('keydown', first);
  assert.equal(box.st.sideOpen, false);
  const second = key({ key: '₩' }); // Korean layouts: the same physical key
  doc.fire('keydown', second);
  assert.equal(box.st.sideOpen, true);
  assert.deepEqual([first.prevented, second.prevented], [1, 1]);
  assert.deepEqual(seen, [{ type: 'toggleSide', narrow: false }, { type: 'toggleSide', narrow: false }]);
  const others = [key({ ctrlKey: false }), key({ key: 'a', code: 'KeyA' }), key({ shiftKey: true }), key({ altKey: true }), key({ metaKey: true })];
  for (const ev of others) doc.fire('keydown', ev);
  assert.equal(seen.length, 2);
  assert.deepEqual(others.map((e) => e.prevented), [0, 0, 0, 0, 0]);
  const held = key({ repeat: true });
  assert.equal(S.keyAction(held), null, 'a held key does not flicker the sidebar');
  assert.equal(held.prevented, 1);
  const narrow = bound(S, S.defaults(), true);
  narrow.doc.fire('keydown', key());
  assert.deepEqual([narrow.box.st.sideOpen, narrow.box.st.peek], [true, true], 'narrow: Ctrl+\\ opens the overlay');
});

test('bind: clicks, double-click pin, search input, edge peek, leaving the peek panel and the resize drag', () => {
  const S = load().BriefShell;
  const { root, doc, seen, box, unbind } = bound(S);
  const click = (attrs) => root.fire('click', { target: new El(attrs, root) });
  click({ 'data-sh': 'open', 'data-sid': 'a185', 'data-sub': 'dec' });
  click({ 'data-sh': 'open', 'data-sid': 'c184' });
  click({ 'data-sh': 'view', 'data-key': 'inbox', 'data-box': 'ans' });
  click({ 'data-sh': 'filter', 'data-key': 'run' });
  click({ 'data-sh': 'fav', 'data-sid': 'c184' });
  click({ 'data-sh': 'expand', 'data-sid': 'sec:recent' });
  click({ 'data-sh': 'active', 'data-sid': 'a185' });
  click({ 'data-sh': 'close', 'data-sid': 'c184' });
  click({ 'data-sh': 'rz' });
  click({ class: 'plain' });
  assert.deepEqual(seen, [
    { type: 'open', sid: 'a185', now: NOW, sub: 'dec' }, { type: 'open', sid: 'c184', now: NOW },
    { type: 'view', key: 'inbox', narrow: false, box: 'ans' }, { type: 'filter', key: 'run' }, { type: 'fav', sid: 'c184' },
    { type: 'expand', sid: 'sec:recent' }, { type: 'active', sid: 'a185', now: NOW }, { type: 'close', sid: 'c184' },
  ]);
  assert.deepEqual([plain(box.st.tabs), box.st.active, box.st.view, box.st.box, box.st.filter], [['a185'], 'a185', 'inbox', 'ans', 'run']);
  seen.length = 0;
  const tab = new El({ class: 'tb', 'data-tab': 'a185' }, root);
  const go = new El({ 'data-sh': 'active', 'data-sid': 'a185' }, tab);
  const x = new El({ 'data-sh': 'close', 'data-sid': 'a185' }, tab);
  root.fire('dblclick', { target: go });
  root.fire('dblclick', { target: x });
  assert.deepEqual(seen, [{ type: 'pin', sid: 'a185' }], 'double-click pins; not on ✕');
  assert.deepEqual(plain(box.st.pinned), ['a185']);
  seen.length = 0;
  root.fire('input', { target: new El({ 'data-sh': 'search', value: 'docs' }, root) });
  assert.equal(box.st.search, 'docs');
  box.st = S.reduce(box.st, { type: 'toggleSide' });
  const edge = new El({ class: 'sh-edge' }, root);
  const side = new El({ class: 'sh-side' }, root, { width: 260 });
  const inside = new El({ class: 'sh-row' }, side);
  root.fire('mouseover', { target: edge });
  assert.equal(box.st.peek, true);
  root.fire('mouseout', { target: inside, relatedTarget: side });
  assert.equal(box.st.peek, true, 'moving inside the panel keeps it');
  root.fire('mouseout', { target: inside, relatedTarget: root });
  assert.equal(box.st.peek, false, 'leaving the panel closes the peek');
  const rz = new El({ 'data-sh': 'rz' }, side);
  let prevented = 0;
  root.fire('mousedown', { target: rz, button: 0, clientX: 300, preventDefault: () => { prevented++; } });
  assert.equal(root.classList.contains('is-resizing'), true);
  doc.fire('mousemove', { clientX: 300 - 61 });
  assert.equal(box.st.sideWidth, 200, '260 - 61 = 199 -> 200');
  doc.fire('mousemove', { clientX: 300 + 221 });
  assert.equal(box.st.sideWidth, 480, '260 + 221 = 481 -> 480');
  doc.fire('mouseup', {});
  assert.equal(root.classList.contains('is-resizing'), false);
  assert.equal((doc.listeners.mousemove || []).length, 0, 'the drag listeners go on mouseup');
  assert.equal(prevented, 1);
  unbind();
  for (const t of ['click', 'dblclick', 'input', 'mouseover', 'mouseout', 'mousedown']) assert.equal((root.listeners[t] || []).length, 0, t);
  assert.equal((doc.listeners.keydown || []).length, 0);
});

test('sideFrame is rendered once from state alone; sync keeps its title, chips, search hint and width current', () => {
  const S = load().BriefShell;
  const st = S.reduce(S.reduce(S.defaults(), { type: 'search', text: 'abc' }), { type: 'resize', px: 300 });
  const frame = S.sideFrame(st);
  assert.match(frame, /^<div class="sh-rz" data-sh="rz" role="separator"[^>]*aria-valuenow="300"/);
  assert.match(frame, /<span class="sh-title" data-sh-part="title">대화<\/span>/);
  assert.match(frame, /<label class="sh-qlbl" for="sh-q">검색<\/label>/);
  assert.match(frame, /<input type="search" id="sh-q" class="sh-q" data-sh="search" maxlength="200"[^>]*placeholder="대화·결정 검색"[^>]*value="abc">/);
  assert.match(marks(frame), /<button type="button" class="sh-back" data-sh="view" data-key="conv">\[arrow-left\] 사이드바로 돌아가기<\/button>/);
  assert.match(marks(frame), /aria-label="사이드바 닫기">\[panel-left-close\]<\/button>/);
  assert.match(marks(frame), /<label class="sh-srch">\[search\]<input type="search"/);
  assert.match(frame, /<div class="sh-scroll" data-sh-part="list"><\/div>$/);
  const sk = S.skeleton(st);
  assert.deepEqual(all(sk, / id="([^"]+)"/g), ['rail', 'edge', 'side', 'sh-q', 'tabs', 'main']);
  assert.equal((sk.match(/<aside/g) || []).length, 1, 'one sidebar column, no second panel');
  assert.match(sk, /^<div class="sh-shell" data-shell data-side="open" data-peek="false" data-view="conv">/);
  assert.doesNotMatch(sk, / style=/, 'width is applied by sync, not inline markup');

  const root = new El({ class: 'sh-shell' });
  root.ownerDocument = { activeElement: null };
  S.sync(root, st);
  assert.equal(root.style.props['--sw'], '300px', 'the initial restored width is applied before rendering the regions');
  const title = new El({ 'data-sh-part': 'title' }, root);
  const input = new El({ 'data-sh': 'search', value: 'stale' }, root);
  const rz = new El({ 'data-sh': 'rz' }, root);
  const chips = ['all', 'wait', 'run', 'done'].map((k) => new El({ class: 'sh-chip' + (k === 'all' ? ' on' : ''), 'data-sh': 'filter', 'data-key': k }, root));
  let next = S.reduce(S.reduce(st, { type: 'view', key: 'archive' }), { type: 'filter', key: 'wait' });
  next = S.reduce(next, { type: 'toggleSide' });
  S.sync(root, next);
  assert.deepEqual([root.attrs['data-side'], root.attrs['data-peek'], root.attrs['data-view'], root.style.props['--sw']], ['closed', 'false', 'archive', '300px']);
  assert.equal(title.textContent, '닫힌 창');
  assert.deepEqual([input.attrs.placeholder, input.value], ['닫힌 창 검색', 'abc']);
  assert.equal(rz.attrs['aria-valuenow'], '300');
  assert.deepEqual(chips.map((c) => [c.cls.has('on'), c.attrs['aria-pressed']]), [[false, 'false'], [true, 'true'], [false, 'false'], [false, 'false']]);
  input.value = 'typing';
  root.ownerDocument.activeElement = input;
  S.sync(root, next);
  assert.equal(input.value, 'typing', 'a focused search box is never overwritten');
});

test('shell.css: mockup tokens mapped onto tokens.css, colour literals only in the token block, ellipsis only on titles', () => {
  const css = read('src/page/shell.css').replace(/\/\*[\s\S]*?\*\//g, '');
  const root = /:root\s*\{[^}]*\}/.exec(css)[0];
  for (const t of ['--rail', '--side', '--hov', '--sel', '--tx', '--tx2', '--tx3', '--acc', '--sw']) assert.match(root, new RegExp('\\s' + t + ':'), t);
  for (const t of ['--rail', '--side', '--hov', '--sel', '--tx', '--tx2', '--tx3', '--acc']) {
    const value = new RegExp('^' + t + ':\\s*([^;]*);').exec(root.slice(root.indexOf(t + ':')))[1];
    assert.match(value, /var\(--(?:c-rail|c-side|fill-hover|fill-sel|c-fg|c-fg-2|c-fg-4|c-accent)\)/, t + ' maps onto tokens.css');
    assert.doesNotMatch(value, /#[0-9a-f]|\brgba?\(|\bhsla?\(/i, t);
  }
  const rest = css.replace(root, '');
  assert.doesNotMatch(rest, /#[0-9a-fA-F]{3,8}\b|rgba?\(|hsla?\(/);
  assert.deepEqual(all(rest, /([^{}]+)\{[^}]*text-overflow:\s*ellipsis/g).map((s) => s.trim()), ['.sh-t', '.tt']);
  for (let i = 0; i < 12; i++) assert.match(css, new RegExp('\\.sh-h' + i + ' \\{ --sh-hue: var\\(--tabhue-' + i + '\\); --sh-hue-bg: var\\(--tabhue-' + i + '-bg\\); \\}'));
  assert.match(css, /@media \(max-width: 899px\)/);
});

// ---- A6-02 (visual-qa I1/I2): the narrow sidebar overlay ------------------------------------------------------------
const NARROW_Q = '(max-width: 899px)';
function mediaList(matches) {
  return {
    matches, listeners: [],
    addEventListener(t, f) { this.listeners.push([t, f]); },
    removeEventListener(t, f) { this.listeners = this.listeners.filter((l) => l[0] !== t || l[1] !== f); },
  };
}

test('sync: below 900 px the open overlay makes the column it covers inert; shut, or on the wide layout, nothing is inert', () => {
  const mq = mediaList(true);
  const S = load({ matchMedia: (q) => (q === NARROW_Q ? mq : { matches: false }) }).BriefShell;
  const root = new El({ class: 'sh-shell' });
  root.ownerDocument = { activeElement: null };
  const rail = new El({ class: 'sh-rail' }, root);
  const side = new El({ class: 'sh-side' }, root);
  const wrap = new El({ class: 'sh-wrap' }, root);
  const open = S.reduce(S.defaults(), { type: 'toggleSide', narrow: true });
  S.sync(root, open);
  assert.deepEqual([wrap.getAttribute('inert'), rail.getAttribute('inert'), side.getAttribute('inert')], ['', null, null],
    'the tab bar and #main under the overlay go inert; the rail and the panel stay usable');
  S.sync(root, S.reduce(open, { type: 'unpeek' }));
  assert.equal(wrap.getAttribute('inert'), null, 'shutting the overlay gives the column back');
  mq.matches = false;
  S.sync(root, open);
  assert.equal(wrap.getAttribute('inert'), null, 'the wide layout docks the sidebar: no overlay, nothing inert');
});

test('bind: crossing the 900 px line re-applies the cover without a render, and unbind drops that listener', () => {
  const mq = mediaList(true);
  const S = load({ matchMedia: (q) => (q === NARROW_Q ? mq : { matches: false }) }).BriefShell;
  const doc = new El();
  const root = new El({ class: 'sh-shell', 'data-peek': 'true' });
  root.ownerDocument = doc;
  const wrap = new El({ class: 'sh-wrap' }, root);
  const unbind = S.bind(root, { doc, dispatch: () => {} });
  const change = () => mq.listeners.filter((l) => l[0] === 'change').forEach((l) => l[1]({ matches: mq.matches }));
  mq.matches = false;
  change();
  assert.equal(wrap.getAttribute('inert'), null, 'widened past 900 px: the open overlay is the docked sidebar now');
  mq.matches = true;
  change();
  assert.equal(wrap.getAttribute('inert'), '', 'narrowed again with the overlay open: covered again');
  unbind();
  assert.equal(mq.listeners.length, 0);
});

test('Escape shuts the narrow overlay with preventDefault; wide, shut, modified, composing, handled or under a dialog it passes', () => {
  const S = load().BriefShell;
  const esc = (extra) => {
    const ev = { key: 'Escape', code: 'Escape', ctrlKey: false, altKey: false, metaKey: false, shiftKey: false, prevented: 0, ...extra };
    ev.preventDefault = () => { ev.prevented++; };
    return ev;
  };
  const open = S.reduce(S.defaults(), { type: 'toggleSide', narrow: true });
  const narrow = bound(S, open, true);
  narrow.root.setAttribute('data-peek', 'true'); // what sync() keeps on .sh-shell
  const first = esc();
  narrow.doc.fire('keydown', first);
  assert.deepEqual(narrow.seen, [{ type: 'unpeek' }]);
  assert.deepEqual([narrow.box.st.peek, first.prevented], [false, 1]);
  const pass = [esc({ shiftKey: true }), esc({ ctrlKey: true }), esc({ altKey: true }), esc({ metaKey: true }), esc({ isComposing: true }),
    esc({ defaultPrevented: true }), esc({ key: 'Enter', code: 'Enter' })];
  for (const ev of pass) narrow.doc.fire('keydown', ev);
  const shut = bound(S, S.defaults(), true);
  shut.root.setAttribute('data-peek', 'false');
  const shutEv = esc();
  shut.doc.fire('keydown', shutEv);
  const wide = bound(S, open, false);
  wide.root.setAttribute('data-peek', 'true');
  const wideEv = esc();
  wide.doc.fire('keydown', wideEv);
  const layered = bound(S, open, true);
  layered.root.setAttribute('data-peek', 'true');
  new El({ class: 'pop', role: 'dialog' }, layered.doc); // the annotation composer sits above the overlay and takes Escape first
  const layeredEv = esc();
  layered.doc.fire('keydown', layeredEv);
  assert.equal(narrow.seen.length, 1, 'only the plain Escape acted');
  assert.deepEqual([shut.seen, wide.seen, layered.seen], [[], [], []]);
  assert.deepEqual([...pass, shutEv, wideEv, layeredEv].map((ev) => ev.prevented), [0, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
});

test('fold parity: side, rail, tabs, search and inbox render identically with folding on and off apart from the 접힘 marker', () => {
  const S = load().BriefShell;
  const baseModel = fixture(), markedModel = fixture();
  const basePrev = baseModel.sessions.find((s) => s.id === 'p185');
  const prev = markedModel.sessions.find((s) => s.id === 'p185');
  const decision = { id: 501, question: 'fold parity decision', options: { A: { text: 'yes' } }, answered: false, closed: false, createdAt: NOW - 3600e3 };
  basePrev.decisions = [decision];
  prev.decisions = [decision];
  prev.folded = { reports: 2, decisions: 1, key: 'a'.repeat(20) };
  const st = S.reduce(base(S), { type: 'expand', sid: 'a185' });
  const strip = (html) => html.replace(/<span class="sh-fold">접힘<\/span>/g, '');
  const normalize = (html) => strip(html).replace(/<span class="sh-sub"><\/span>/g, '');
  const parity = (a, b, label, markedRow = false) => {
    if (markedRow) assert.ok(b.includes('<span class="sh-fold">접힘</span>'), label + ' carries the marker');
    assert.equal(normalize(b), a, label);
  };
  parity(S.side(baseModel, S.reduce(st, { type: 'view', key: 'archive' })), S.side(markedModel, S.reduce(st, { type: 'view', key: 'archive' })), '닫힌 창', true);
  parity(S.side(baseModel, st), S.side(markedModel, st), '대화 side', true);
  parity(S.rail(baseModel, st), S.rail(markedModel, st), 'rail');
  parity(S.tabs(baseModel, st), S.tabs(markedModel, st), 'tabs');
  parity(S.side(baseModel, S.reduce(st, { type: 'search', text: '설치' })), S.side(markedModel, S.reduce(st, { type: 'search', text: '설치' })), 'search');
  parity(S.side(baseModel, S.reduce(st, { type: 'view', key: 'inbox' })), S.side(markedModel, S.reduce(st, { type: 'view', key: 'inbox' })), 'inbox');
  const recent = { id: 'recent-fold', alive: false, status: 'done', statusKey: 'done', tab: '끝남', title: '최근 접힘', headline: '최근', lastActivityAt: NOW - 2 * DAY, decisions: [] };
  const recentFolded = Object.assign({}, recent, { folded: { reports: 1, decisions: 0, key: 'b'.repeat(20) }, chips: ['접어 둠'] });
  const stRecent = S.reduce(undefined, { type: 'load', json: JSON.stringify({ view: 'conv', favs: ['recent-fold'] }), known: ['recent-fold'], now: NOW });
  const openRecent = S.reduce(stRecent, { type: 'expand', sid: 'sec:recent' });
  const plainRecent = S.side({ generatedAt: NOW, sessions: [recent] }, openRecent);
  const markedRecent = S.side({ generatedAt: NOW, sessions: [recentFolded] }, openRecent);
  assert.equal((markedRecent.match(/<span class="sh-fold">접힘<\/span>/g) || []).length, 2, 'favourite and recent rows each carry the marker');
  assert.equal(normalize(markedRecent), plainRecent, 'empty grey subtext containers differ only by the marker');
});

test('fold parity: settled decisions render the same from their SLIM form on a folded row', () => {
  const S = load().BriefShell;
  const strip = (html) => html.replace(/<span class="sh-fold">접힘<\/span>/g, '').replace(/<span class="sh-sub"><\/span>/g, '');
  const settled = [
    { id: 90, sessionId: 'p185', question: '사이드바 기본 폭?', options: { A: { text: '260px' }, B: { text: '300px' } }, recommend: 'B', reason: '이유', answered: true, closed: true, answer: { option: 'A', at: NOW - 5 * 60e3 }, receipt: { kind: 'started', mode: 'immediate', deliveredAt: NOW - 4 * 60e3, proven: true }, delivery: '전달됨 ⏱11:58' },
    { id: 91, sessionId: 'p185', question: '답글로 답한 질문', options: { A: { text: 'a' } }, answered: true, closed: false, answer: { option: '', text: '답글 본문', at: NOW - 3 * 60e3 }, receipt: null, delivery: '전달됨 ⏱11:59' },
    { id: 96, sessionId: 'p185', question: '보류한 질문', options: { A: { text: 'x' } }, answered: false, closed: true, held: { at: NOW - 60e3 } },
  ];
  const full = fixture(), folded = fixture();
  full.sessions.find((s) => s.id === 'p185').decisions = settled;
  const row = folded.sessions.find((s) => s.id === 'p185');
  row.decisions = settled.map(slimDecision);
  row.folded = { reports: 0, decisions: settled.length, key: 'c'.repeat(20) };
  const st = S.reduce(base(S), { type: 'expand', sid: 'p185' });
  const views = [st, S.reduce(st, { type: 'view', key: 'inbox' }), S.reduce(st, { type: 'search', text: '사이드바' })];
  for (const v of views) assert.equal(strip(S.side(folded, v)), S.side(full, v), 'side matches with the SLIM decisions');
  assert.equal(strip(S.rail(folded, st)), S.rail(full, st), 'rail matches');
  assert.ok(S.inbox(full, st).held.some((i) => i.id === 96), 'the held decision is listed on the full card');
  assert.ok(S.inbox(folded, st).held.some((i) => i.id === 96), 'the held decision stays whole on the folded row');
  const withoutSession = (list) => list.map(({ s: _s, ...rest }) => rest);
  for (const key of ['wait', 'done', 'ans', 'held']) {
    assert.deepEqual(withoutSession(S.inbox(folded, st)[key]), withoutSession(S.inbox(full, st)[key]), `inbox ${key} items match the full card`);
    assert.deepEqual(S.inbox(folded, st)[key].map((i) => i.s.id), S.inbox(full, st)[key].map((i) => i.s.id), `inbox ${key} items point at the same session`);
  }
});

test('fold parity: the overview decision areas match with folding on and off', () => {
  const V = load({}, ['src/page/icons.js', 'src/page/shell.js', 'src/page/view.js']).BriefView;
  const receipt = { kind: 'started', mode: 'immediate', deliveredAt: NOW - 3 * 60e3, proven: true };
  const answered = { at: NOW - 4 * 60e3 };
  const decisions = [
    { id: 201, sessionId: 'ov1', question: '옵션 답', options: { A: { text: '가', consequence: '결과' }, B: { text: '나' } }, recommend: 'B', reason: '이유', answered: true, closed: false, questionPrompt: true, answer: { option: 'A', text: '', ...answered }, receipt, delivery: '전달됨 ⏱11:57' },
    { id: 202, sessionId: 'ov1', question: '답글 답', options: { A: { text: '가' } }, answered: true, closed: false, answer: { option: '', text: '답글 본문', ...answered }, receipt, delivery: '전달됨 ⏱11:57' },
    { id: 203, sessionId: 'ov1', question: '입력 답', options: {}, fields: [{ id: 'size', label: '크기' }], answered: true, closed: false, answer: { option: '', text: '', values: { size: '크' }, ...answered }, receipt, delivery: '전달됨 ⏱11:57' },
    { id: 204, sessionId: 'ov1', question: '닫힌 결정', options: { A: { text: '가' } }, answered: true, closed: true, answer: { option: 'A', text: '', ...answered }, receipt, delivery: '전달됨 ⏱11:57' },
    { id: 205, sessionId: 'ov1', question: '보류한 결정', options: { A: { text: '가' } }, answered: false, closed: true, answer: null, held: { at: NOW - 60e3 } },
  ];
  const full = { schema: 1, seq: 1, gen: null, generatedAt: NOW, summary: { openDecisions: 0, blocked: 0, stale: 0 }, readErrors: [], server: null, waiting: [],
    sessions: [{ id: 'ov1', title: '개요 카드', alive: false, status: 'done', statusKey: 'done', tab: '끝남', headline: 'h', lastActivityAt: NOW - 3 * DAY, decisions, notes: [], reports: [], chips: [] }] };
  const foldOn = projectBoardModel(full, NOW);
  const foldOff = projectBoardModel(full, NOW, { fold: false });
  const row = foldOn.sessions[0];
  assert.ok(row.folded, 'precondition: the card folds');
  assert.equal(foldOff.sessions[0].folded, undefined, 'precondition: folding off keeps the card whole');
  assert.deepEqual(row.decisions.find((d) => d.id === 203).fields, [{ id: 'size', label: '크기' }], 'the input-values answer keeps its fields');
  assert.deepEqual(row.decisions.find((d) => d.id === 205), decisions[4], 'the held decision stays whole');
  const ui = { live: true, answers: Object.fromEntries([201, 202, 203, 204].map((id) => [String(id), { phase: 'sent' }])) };
  const htmlOn = V.renderOverview(foldOn, ui), htmlOff = V.renderOverview(foldOff, ui);
  const areas = (html) => ({
    sent: html.match(/<p class="dsent">[\s\S]*?<\/p>/g) || [],
    held: html.match(/<details class="held-decs"[\s\S]*?<\/details>/g) || [],
    prompt: html.match(/질문창으로 옮김[^<]*/g) || [],
  });
  assert.equal(areas(htmlOff).sent.length, 4, 'the four settled answers show their sent line');
  assert.equal(areas(htmlOff).held.length, 1, 'the held decision is listed');
  assert.equal(areas(htmlOff).prompt.length, 1, 'the questionPrompt line is shown');
  assert.deepEqual(areas(htmlOn), areas(htmlOff), 'decision areas match with folding on and off');
  assert.equal(htmlOn.includes('전달 기다림'), false, 'the folded row adds no waiting-for-delivery line');
});

test('C-SLIM overview parity: a card that the cap slims shows the same decision areas as the unslimmed card', () => {
  // Given the same settled card once with a short reason and once with a reason so big that the cap slims it,
  // When the overview draws both, Then the decision areas match, and only the slimmed decisions lost their reason.
  const V = load({}, ['src/page/icons.js', 'src/page/shell.js', 'src/page/view.js']).BriefView;
  const receipt = { kind: 'started', mode: 'immediate', deliveredAt: NOW - 3 * 60e3, proven: true };
  const answered = { at: NOW - 4 * 60e3 };
  const decisions = (reason) => [
    { id: 301, sessionId: 'cs1', question: '옵션 답', options: { A: { text: '가', consequence: '결과' }, B: { text: '나' } }, recommend: 'B', reason, answered: true, closed: false, questionPrompt: true, answer: { option: 'A', text: '', ...answered }, receipt, delivery: '전달됨 ⏱11:57' },
    { id: 302, sessionId: 'cs1', question: '답글 답', options: { A: { text: '가' } }, answered: true, closed: false, answer: { option: '', text: '답글 본문', ...answered }, receipt, delivery: '전달됨 ⏱11:57' },
    { id: 303, sessionId: 'cs1', question: '입력 답', options: {}, fields: [{ id: 'size', label: '크기' }], answered: true, closed: false, answer: { option: '', text: '', values: { size: '크' }, ...answered }, receipt, delivery: '전달됨 ⏱11:57' },
    { id: 305, sessionId: 'cs1', question: '보류한 결정', options: { A: { text: '가' } }, answered: false, closed: true, answer: null, held: { at: NOW - 60e3 } },
  ];
  const model = (reason) => ({ generatedAt: NOW, seq: 1, gen: null, summary: { openDecisions: 0, blocked: 0, stale: 0 }, readErrors: [], server: null, waiting: [],
    sessions: [{ id: 'cs1', title: '상황판 카드', alive: false, status: 'done', statusKey: 'done', tab: '끝남', headline: 'h', lastActivityAt: NOW - 60e3, decisions: decisions(reason), notes: [], reports: [], chips: [] }] });
  const small = projectBoardModel(model(''), NOW, { fold: false });
  const big = projectBoardModel(model('r'.repeat(MAX_VM_BYTES + 1000)), NOW, { fold: false });
  assert.equal(small.sessions[0].decisions[0].reason, '', 'precondition: the short reason is kept');
  assert.equal(big.sessions[0].decisions[0].reason, undefined, 'precondition: the cap slimmed the settled decision');
  const ui = { live: true, answers: Object.fromEntries([301, 302, 303].map((id) => [String(id), { phase: 'sent' }])) };
  const areas = (html) => ({
    sent: html.match(/<p class="dsent">[\s\S]*?<\/p>/g) || [],
    held: html.match(/<details class="held-decs"[\s\S]*?<\/details>/g) || [],
    prompt: html.match(/질문창으로 옮김[^<]*/g) || [],
  });
  const before = areas(V.renderOverview(small, ui)), after = areas(V.renderOverview(big, ui));
  assert.equal(before.sent.length, 3, 'the three settled answers show their sent line');
  assert.equal(before.held.length, 1, 'the held decision is listed');
  assert.equal(before.prompt.length, 1, 'the questionPrompt line is shown');
  assert.deepEqual(after, before, 'the decision areas match before and after slimming');
});

test('fold marker placement: 접힘 is a shrink-0 sibling outside the ellipsized .sh-t for every row caller', () => {
  const S = load().BriefShell;
  const model = fixture();
  const prev = model.sessions.find((s) => s.id === 'p185');
  prev.folded = { reports: 2, decisions: 1, key: 'a'.repeat(20) };
  const st = S.reduce(base(S), { type: 'expand', sid: 'a185' });
  const archive = S.side(model, S.reduce(st, { type: 'view', key: 'archive' }));
  const conv = S.side(model, st);
  const recent = {
    id: 'recent-fold', alive: false, status: 'done', statusKey: 'done', tab: '끝남', title: '최근 접힘', headline: '최근',
    lastActivityAt: NOW - 2 * DAY, decisions: [], folded: { reports: 1, decisions: 0, key: 'b'.repeat(20) }, chips: ['접어 둠'],
  };
  const stRecent = S.reduce(undefined, { type: 'load', json: JSON.stringify({ view: 'conv', favs: ['recent-fold'] }), known: ['recent-fold'], now: NOW });
  const openRecent = S.reduce(stRecent, { type: 'expand', sid: 'sec:recent' });
  const recentHtml = S.side({ generatedAt: NOW, sessions: [recent] }, openRecent);
  const marker = '<span class="sh-fold">접힘</span>';
  const outside = (html, label) => {
    assert.ok(html.includes(marker), label + ' carries the marker');
    assert.match(html, /<\/span><span class="sh-fold">접힘<\/span>/, label + ' places the marker after the closed .sh-t');
    const subs = [...html.matchAll(/<span class="sh-sub">([\s\S]*?)<\/span>/g)].map((m) => m[1]);
    assert.ok(subs.every((s) => !s.includes('sh-fold')), label + ' keeps the marker out of .sh-sub');
    return html;
  };
  outside(archive, '닫힌 창');
  outside(conv, '이전 대화 kid');
  outside(recentHtml, '즐겨찾기 and 최근 항목');
  assert.equal((recentHtml.match(/<span class="sh-fold">접힘<\/span>/g) || []).length, 2, 'favourite and recent rows each carry the marker');
  const row = /<div class="sh-row[^"]*" data-row="p185">([\s\S]*?)<\/div>/.exec(archive)?.[1] || '';
  const at = row.indexOf(marker);
  const before = row.slice(0, at);
  assert.ok(at > 0 && before.lastIndexOf('<span class="sh-t"') >= 0 && before.lastIndexOf('</span>') > before.lastIndexOf('<span class="sh-t"'), 'the marker follows the closed .sh-t');
  assert.match(archive, /<button type="button" class="sh-go" data-sh="open" data-sid="p185">/, 'row action hook is unchanged');
  assert.match(archive, /class="sh-fav" data-sh="fav" data-sid="p185" aria-pressed="false"/, 'favourite action hook is unchanged');
});

test('fold row metadata: phone compaction preserves the title and previous-row contrast', () => {
  const css = read('src/page/shell.css');
  assert.match(css, /\.sh-fold \{[^}]*font-size: var\(--fs-base\)/, 'desktop marker text is 14px');
  assert.match(css, /\.sh-prev \.sh-t \{[^}]*color: var\(--tx\)/, 'previous-row title meets contrast after ancestor opacity');
  assert.match(css, /\.sh-prev \.sh-fold \{[^}]*color: var\(--tx\)/, 'previous-row marker meets contrast after ancestor opacity');
  assert.ok(css.includes('.sh-row:has(> .sh-go > .sh-fold) { gap: var(--sp-2); }'), 'folded phone rows keep the minimum action gap');
  assert.ok(css.includes('.sh-row:has(> .sh-go > .sh-fold) > .sh-tg[aria-hidden="true"] { width: var(--sp-2); min-width: var(--sp-2); }'), 'the non-interactive folded spacer gives width back to the title');
  assert.ok(css.includes('.sh-row:has(> .sh-go > .sh-fold) .sh-go { gap: var(--sp-1); padding: 0 var(--sp-1); }'), 'the folded row keeps compact internal spacing');
  assert.ok(css.includes('.sh-row:has(> .sh-go > .sh-fold) .sh-ico { min-width: var(--sp-4); }'), 'the folded icon column is compact');
  assert.ok(css.includes('.sh-row:has(> .sh-go > .sh-fold) .sh-ki { width: var(--sp-4); }'), 'the previous-kid icon column is compact');
  assert.ok(css.includes('.sh-row:has(> .sh-go > .sh-fold) .sh-fold { font-size: var(--fs-sm); }'), 'phone marker keeps the 15px secondary size');
  assert.match(read('src/page/page.css'), /\.cv-fold-note \{[^}]*font-size: var\(--fs-base\)/, 'the fold instruction is 14px on desktop');
});
