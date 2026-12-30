import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { buildDirectionModel } from '../src/direction-model.mjs';
import { makeDirectionSources } from './helpers/direction-sources.mjs';
import { scanSinks } from './helpers/sink-scan.mjs';

const source = path => readFileSync(new URL(path, import.meta.url), 'utf8');
function scripts(context = {}) {
  for (const file of ['icons', 'view', 'convo-view', 'direction-ui', 'archive-view']) {
    runInNewContext(source(`../src/page/${file}.js`), context, { filename: `${file}.js` });
  }
  return context;
}
const context = scripts();
const { render } = context.BriefArchive;
const now = Date.UTC(2026, 11, 30);
const day = 86400000;
const http = { mode: 'http', now };
const file = { mode: 'file', now };
const key = 'a'.repeat(64);
const projectId = 'prj_11111111-1111-4111-8111-111111111111';
const model = buildDirectionModel({
  now, registry: { projects: [{ projectId, name: '기록실' }] },
  snapshot: { sessions: [{ sid: 'studio', meta: { projectId }, briefs: [{ seq: 1, data: { at: now, brief: {} } }] }] },
  sources: makeDirectionSources({ queue: ['인덱스 완성', '리서치', '작업 계획', '보류'].map((title, i) =>
    ({ key: `item${i}`, title, projectId, status: 'completed', closedAt: now, commit: 'cafead0' })) }),
  committedReports: [{ projectId, reportId: 'design', sourceSessionId: 'studio', sourceReportId: 'weekly', rev: 1, at: now,
    payload: { title: '디자인 시안', summary: '상단 검색 개선', images: [{ sha256: key }] } }],
});
const report = model.archive.find(item => item.kind === 'report');
const live = { ...report, liveTab: true, bookmarked: true };
const page = items => ({ snapshotKey: key, archive: { items, key, page: 1, totalPages: 3 }, projects: model.projects });
const writes = /data-dh-(?:action|target|draft|version)=|<textarea\b|data-act="focus"|열린 작업창으로 이동/;

test('model output: five category badges and filters, Korean search, project, periods, count and reset', () => {
  const html = render(model);
  assert.match(html, /<h1>보관함<\/h1>.*data-dh-search.*프로젝트·결정·결과 검색/s);
  assert.match(html, /data-dh-project>.*전체 프로젝트.*기록실.*data-dh-date-range>.*전체.*최근 7일.*최근 30일.*30일 이전/s);
  assert.match(html, /북마크만 보기.*기록 5건.*data-dh-reset.*조건 초기화.*<article/s);
  assert.match(html, /<time datetime="2026-12-30.*<code class="dh-id"><bdi>cafead0<\/bdi>/s);
  assert.match(html, /class="dh-dot e[0-3]"/);
  const labels = { implementation: '완료 구현', plan: '로드맵·계획', research: '리서치·NotebookLM', design: '디자인 시안', deferred: '보류·폐기' };
  for (const [category, label] of Object.entries(labels)) {
    const filtered = render(model, { category });
    assert.ok(filtered.includes(`data-dh-filter="${category}" aria-pressed="true"`));
    assert.equal(filtered.match(/<article/g)?.length, 1);
    assert.match(filtered, new RegExp(`dh-status s[0-3]">${label}<`));
  }
  assert.doesNotMatch(html, /닫힌 창/);
});

test('시안 intersects with project, category, 7d and bookmarked=1; page 2 stays bound to one snapshot', () => {
  const state = page([live, { ...live, title: '과거 시안', at: now - 7 * day - 1 }, { ...live, title: '다른 시안', projectKey: 'else' },
    { ...live, title: '제외 시안', bookmarked: false }, { ...live, title: '계획 시안', category: 'plan' }, { ...live, title: '아이콘' }]);
  const ui = { q: '시안', projectKey: projectId, category: 'design', dateRange: '7d', bookmarked: 1 };
  const html = render(state, ui, http);
  assert.match(html, /value="시안".*value="7d" selected.*data-dh-bookmarked="1" aria-pressed="true"/s);
  assert.match(html, /기록 1건.*조건 초기화.*디자인 시안.*상단 검색 개선/s);
  assert.doesNotMatch(html, /과거 시안|다른 시안|제외 시안|계획 시안|아이콘/);
  assert.match(html, /data-dh-page="0".*2 \/ 3.*data-dh-page="2"/s);
  assert.equal(html.split(`data-dh-kind="archive" data-snapshot-key="${key}"`).length, 3);
  assert.equal(render(state, ui, http), html);
});

test('resume binds memo, bookmark and copy to the original row; only live HTTP tabs expose focus', () => {
  const html = render(page([live, { ...report, sessionId: 'closed' }]), { drafts: new Map([[live.id, '다음 확인']]) }, http);
  assert.match(html, /이 지점에서 다시 이어하기.*data-copy="프로젝트: 기록실\n작업: 디자인 시안\n결과: 상단 검색 개선/s);
  assert.match(html, /data-dh-action="unbookmark".*열린 작업창으로 이동.*수신함.*다시 실행하지 않습니다/s);
  assert.ok(html.includes(`data-dh-draft="${live.id}">\n다음 확인</textarea>`));
  assert.ok(html.includes(`data-dh-action="memo_add" data-dh-target="${live.id}" data-dh-version="${live.version}"`));
  assert.match(html, /data-dh-action="bookmark"/);
  assert.deepEqual([...html.matchAll(/data-act="focus" data-session="([^"]+)"/g)].map(m => m[1]), ['studio']);
  for (const flags of [{ closed: true }, { status: 'archived' }, { alive: false }, { liveTab: { tabId: 't', alive: false } }]) {
    assert.doesNotMatch(render(page([{ ...live, ...flags }]), {}, http), /data-act="focus"/);
  }
  assert.doesNotMatch(render(page([{ ...live, version: 'bad', liveTab: false }]), {}, http), writes);
});

test('debounce sends only the normalized latest request; an obsolete result cannot replace a newer query', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const pending = [], results = [];
  const api = scripts({ setTimeout, clearTimeout, BriefDirectionData: { loadArchive(opts) {
    const request = Promise.withResolvers();
    pending.push({ opts: { ...opts }, ...request });
    return request.promise;
  } } }).BriefArchive;
  const scheduler = api.createSearch(value => results.push(value), error => results.push(error.code));
  const state = page([live]);
  scheduler.search(state, { q: '시' }, http);
  scheduler.search(state, { q: '시안 Ａ', projectKey: projectId, category: 'design', dateRange: '7d', bookmarked: true }, http);
  t.mock.timers.tick(199);
  assert.equal(pending.length, 0);
  t.mock.timers.tick(1);
  assert.deepEqual(pending.map(request => request.opts), [{ q: '시안 a', projectKey: projectId, category: 'design',
    dateRange: '7d', bookmarked: 1, page: 0, snapshotKey: key }]);
  scheduler.search(state, { q: '후속' }, http);
  t.mock.timers.tick(200);
  pending[1].reject({ code: 'STALE', status: 409 });
  pending[0].resolve('obsolete');
  await new Promise(setImmediate);
  assert.deepEqual(results, ['STALE']);
  scheduler.search(state, {}, http);
  scheduler.cancel();
  scheduler.search(state, { q: '조회' }, file);
  t.mock.timers.tick(200);
  assert.equal(pending.length, 2);
});

test('zero matches emphasize reset; unknown, loading and 409 STALE never show false zero or expired targets', () => {
  const empty = render(page([]), { q: '검색' }, http);
  assert.match(empty, /기록 0건.*dh-ar-primary" data-dh-reset.*조건 초기화.*보관함에 일치하는 기록이 없습니다/s);
  assert.doesNotMatch(empty, /닫힌 창/);
  const state = page([live]);
  for (const change of [{ error: { status: 409, code: 'STALE' } }, { snapshotKey: 'b'.repeat(64) }]) {
    const html = render({ ...state, ...change }, {}, http);
    assert.match(html, /role="alert".*갱신.*최신 기록.*data-dh-retry/s);
    assert.doesNotMatch(html, /기록 0건|data-dh-page=|<article/);
    assert.doesNotMatch(html, writes);
  }
  for (const unknown of [{ loading: true }, { status: 'degraded' }, {}, { ...state, error: 'NETWORK' }]) {
    const html = render(unknown);
    assert.match(html, /건수 미확인.*조건 초기화.*(?:불러오는 중|다시 시도)/s);
    assert.doesNotMatch(html, /기록 0건|일치하는 기록/);
  }
});

test('offline search is bounded, NFKC-normalized, and explicit about page coverage, including zero matches', () => {
  const items = [{ ...live, title: '시안 Ａ', at: now - 7 * day }, { ...live, title: '시안 B', at: now - 30 * day },
    { ...live, title: '시안 C', at: now - 31 * day }, { ...live, title: '날짜 미확인', at: null }];
  const html = render(page(items), { q: '시안'.normalize('NFD') + ' a', dateRange: '7d', bookmarked: '1' }, file);
  assert.match(html, /오프라인.*일부만 검색.*현재 페이지.*기록 1건.*시안 Ａ.*data-copy=/s);
  assert.doesNotMatch(html, writes);
  assert.match(render(page(items), { dateRange: '30d' }, file), /기록 2건/);
  assert.match(render(page(items), { dateRange: 'older' }, file), /기록 1건.*시안 C/s);
  const beyond = render(page([...Array(50).fill(live), { ...live, title: '추가 문서' }]), { q: '추가' }, file);
  assert.match(beyond, /기록 0건.*현재 보관함 페이지.*data-dh-page="2"/s);
  assert.doesNotMatch(beyond, /추가 문서/);
});

test('readOnly and offline remove writes and focus but not the resume context', () => {
  for (const mode of [{ readOnly: true }, { latest: { readOnly: true } }, { offline: true }]) {
    const html = render({ ...page([live]), ...mode }, {}, http);
    assert.match(html, /읽기 전용.*data-copy=/s);
    assert.doesNotMatch(html, writes);
  }
});

test('UUID and opaque report ids stay out of evidence pills and copy context; commits still render', () => {
  const uuid = 'e7733871-edb1-41a7-9f8d-7e465987864a';
  const compact = 'b87ba34772ab4fab4869f97ae9338750';
  const opaqueId = `prj_${'a'.repeat(16)}`;
  for (const opaque of [uuid, compact, opaqueId]) {
    const html = render(page([{ ...report, deliverable: opaque, reportId: opaque }]));
    assert.doesNotMatch(html, /<code class="dh-id">/);
    assert.doesNotMatch(html, new RegExp(opaque, 'i'));
    assert.doesNotMatch(html, /결과물: /);
  }
  const fallback = render(page([{ ...report, deliverable: uuid, reportId: 'design' }]));
  assert.doesNotMatch(fallback, /e7733871/);
  assert.match(fallback, /<code class="dh-id"><bdi>design<\/bdi><\/code>/);
  const withCommit = render(page([{ ...report, commit: 'cafead0', deliverable: uuid, reportId: uuid }]));
  assert.doesNotMatch(withCommit, /e7733871/);
  assert.match(withCommit, /<code class="dh-id"><bdi>cafead0<\/bdi><\/code>/);
  assert.match(withCommit, /커밋: cafead0/);
});

test('opaque synthetic project keys remain filter keys but never surface as project labels', () => {
  const cwd = 'cwd_2254a3c8950c9ad9259096411296cda0';
  const state = { ...page([{ ...report, projectKey: cwd, projectName: undefined, title: undefined }]),
    projects: [{ projectKey: cwd, title: '' }] };
  for (const ui of [{}, { projectKey: cwd }]) {
    const html = render(state, ui, http);
    assert.match(html, new RegExp(`<option value="${cwd}"(?: selected)?>프로젝트 미확인</option>`));
    assert.match(html, /<bdi>프로젝트 미확인<\/bdi>/);
    assert.equal(html.match(new RegExp(cwd, 'gi'))?.length, 1);
    assert.match(html, /기록 1건/);
  }
});

test('both hostile corpora remain text in cards, project options, draft, and copy attributes', () => {
  for (const name of ['direction-hub/hostile-strings.json', 'hostile-strings.json']) {
    for (const text of JSON.parse(source(`./fixtures/${name}`))) {
      const state = page([{ ...live, projectKey: text, projectName: text, title: text, sessionId: text,
        previews: [{ ...live.previews[0], alt: text }] }]);
      const html = render(state, { drafts: { [live.id]: text } }, http);
      const escaped = context.BriefView.escapeHtml(text);
      assert.ok(html.includes(`<bdi>${escaped}</bdi>`));
      assert.ok(html.includes(`\n${escaped}</textarea>`));
      assert.ok(html.includes(`data-copy="프로젝트: ${escaped}`));
      assert.ok(html.includes(`alt="${escaped}"`));
      const tags = html.match(/<[^>]+>/g).map(tag => tag.replace(/"[^"]*"/g, '""')).join(' ');
      assert.doesNotMatch(tags, /<script\b|<!--|\son\w+\s*=|<svg on/i);
      assert.equal(html.match(/<\/textarea>/g)?.length, 1);
    }
  }
});

test('public asset allowlist rejects unsafe links, private images, invalid blocks and untrusted file paths', () => {
  const allowed = render(page([{ ...report, href: 'https://example.test/plan' }]));
  assert.ok(allowed.includes(`src="assets/${key}.png"`));
  assert.match(allowed, /원본: https:\/\/example.test\/plan/);
  for (const unsafe of ['javascript:alert(1)', '//other.test/x', 'data:text/html,x', 'file:///c:/x', '../secret', 'https://x/" onload="x']) {
    const image = report.previews[0];
    const html = render(page([{ ...report, href: unsafe, previews: [{ ...image, src: unsafe },
      { ...image, private: true }, { ...image, block: '../x' }, { ...image, feedbackId: 'private' }] }]));
    assert.doesNotMatch(html, /<img\b|<a\b|원본: |미리보기/);
  }
});

test('classic Archive adds no DOM sinks, inline handlers, emojis, or icons outside the 38 reviewed symbols', () => {
  const text = source('../src/page/archive-view.js');
  assert.deepEqual(scanSinks([{ file: 'archive-view.js', text }]), []);
  assert.doesNotMatch(text, /[\p{Extended_Pictographic}\u2713\u2197]|\son[a-z]+\s*=|닫힌 창/u);
  const list = source('../src/render.mjs').match(/const PAGE_ICONS = \[([^\]]+)\]/)[1];
  const sprite = new Set([...list.matchAll(/'([^']+)'/g)].map(m => m[1]));
  assert.equal(sprite.size, 38);
  for (const [, name] of text.matchAll(/\bicon\('([^']+)'/g)) assert.ok(sprite.has(name), name);
  const html = render(page([live]), {}, http);
  assert.match(html, /<use href="#i-star"/);
  for (const [, name] of html.matchAll(/<use href="#i-([^"]+)"/g)) assert.ok(sprite.has(name), name);
});

test('Archive uses shared palette, control edges, type weights and responsive grid', () => {
  const css = source('../src/page/archive.css');
  assert.doesNotMatch(css, /#[a-f\d]{3,8}\b|\b(?:rgb|hsl)a?\s*\(|\b(?:bold(?:er)?|[789]00)\b/i);
  for (const [, value] of css.matchAll(/font-weight:\s*([^;]+);/g)) {
    assert.match(value, /^(?:[456]00|var\(--fw-(?:regular|medium|semibold)\))$/);
  }
  assert.match(css, /1px solid var\(--b-edge\)/);
  assert.match(css, /1px solid var\(--b-line\)/);
  assert.match(css, /min-height: var\(--hit\)/);
  assert.match(css, /grid-template-columns: minmax\(0, 1fr\);/);
  const widths = [...css.matchAll(/min-width: (\d+)px\) \{\s+\.dh-ar-grid\.dh-grid \{ grid-template-columns: repeat\((\d),/g)];
  assert.deepEqual(widths.map(m => m.slice(1)), [['1024', '2'], ['1440', '3'], ['1920', '4']]);
});

test('Archive resolves live-tab focus eligibility from ctx.model.sessions', () => {
  const rowLive = { ...report, id: 'dh_' + 'a'.repeat(32), sessionId: 'sess-open-tab', title: 'Live tab record' };
  const rowDead = { ...report, id: 'dh_' + 'b'.repeat(32), sessionId: 'sess-closed-tab', title: 'Closed tab record' };
  const rowNoTab = { ...report, id: 'dh_' + 'c'.repeat(32), sessionId: 'sess-no-tab', title: 'No tabId record' };
  const rowMarkedClosed = { ...report, id: 'dh_' + 'd'.repeat(32), sessionId: 'sess-open-tab', status: 'closed', title: 'Closed row' };
  const liveModel = {
    sessions: [
      { id: 'sess-open-tab', alive: true, tabId: 'tab-42' },
      { id: 'sess-closed-tab', alive: false, tabId: 'tab-43' },
      { id: 'sess-no-tab', alive: true },
    ],
  };
  const liveHtml = render(page([rowLive, rowDead, rowNoTab, rowMarkedClosed]), {}, { ...http, model: liveModel });
  assert.equal((liveHtml.match(/data-act="focus"/g) || []).length, 1);
  assert.match(liveHtml, /data-act="focus" data-session="sess-open-tab"/);
  const offlineHtml = render(page([rowLive]), {}, { mode: 'file', readOnly: true, model: liveModel });
  assert.doesNotMatch(offlineHtml, /data-act="focus"/);
});
