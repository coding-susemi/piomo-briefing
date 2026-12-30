import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { buildDirectionModel, directionId, directionVersion } from '../src/direction-model.mjs';
import { makeDirectionSources } from './helpers/direction-sources.mjs';
import { scanSinks } from './helpers/sink-scan.mjs';

const source = path => readFileSync(new URL(path, import.meta.url), 'utf8');
const context = {};
for (const file of ['icons', 'view', 'convo-view', 'direction-ui', 'inbox-view']) {
  runInNewContext(source(`../src/page/${file}.js`), context, { filename: `${file}.js` });
}
const { render } = context.BriefInbox;
const page = items => ({ inbox: { items }, latest: { coverage: { queue: 'ok' } } });
const now = 1798582115000;
const projectId = 'prj_11111111-1111-4111-8111-111111111111';
const sha = 'a'.repeat(64);
const src = `assets/${sha}.png`;
const model = buildDirectionModel({
  now, registry: { projects: [{ projectId, name: '기록실' }] },
  snapshot: {
    sessions: [{ sid: 's', meta: { projectId }, briefs: [{ seq: 1, data: { at: now, brief: {} } }] }],
    decisions: [{ sessionId: 's', id: 1, question: '적용 범위 결정', createdAt: now, blocks: true }],
  },
  sources: makeDirectionSources({
    s25Installs: [{ title: '설치 테스트', status: 'pending' }],
    savedRoadmaps: [{ title: '계획 이어받기', projectId }],
    queue: [{ key: 'ship', title: '배포 검증', status: 'completed_and_pushed', closedAt: now, commit: '1234abcdef5678' }],
  }),
  committedReports: [{ projectId, reportId: 'r', sourceSessionId: 's', sourceReportId: 'weekly', rev: 1, at: now,
    payload: { title: '검증 보고서', images: [{ sha256: sha }, { private: true, sha256: 'b'.repeat(64) }] } }],
});
const decision = model.inbox.tier1.find(row => row.kind === 'decision');
const [next] = model.inbox.tier2;
const report = model.inbox.tier3.find(row => row.kind === 'report');
const memoId = '22222222-2222-4222-8222-222222222222';
const memo = { ...next, kind: 'memo', title: '검토 메모', id: directionId(memoId), version: directionVersion(memoId),
  targetId: next.id, targetVersion: next.version, memoId, deferred: true, bookmarked: true };
const noWrites = /data-dh-(?:action|draft|memo-id)=|<textarea\b/;

test('real model: three live tier counts, decision priority, continuation and result evidence', () => {
  const html = render(model);
  assert.match(html, /<h1>수신함<\/h1>.*결정·확인 2건 · 다음 할 일 1건 · 결과 2건/);
  assert.match(html, /\[지금 결정·확인 필요\].*적용 범위 결정.*설치 테스트/s);
  assert.match(html, /\[다음 할 일 \/ 이어받을 트랙 \(Next Up\)\].*계획 이어받기.*후속 메모 추가/s);
  assert.match(html, /\[방금 도착한 결과·미리보기\].*<code class="dh-id"><bdi>1234abcdef56<\/bdi>/s);
  assert.match(html, /전체.*미확인.*보류됨.*북마크/);
  assert.match(html, /data-sh="open" data-sid="s" data-sub="dec"/);
  assert.ok(html.includes(`data-dh-draft="${next.id}"`));
  assert.ok(html.includes(`data-dh-action="memo_add" data-dh-target="${next.id}"`));
  assert.ok(html.includes(`data-dh-action="defer" data-dh-target="${next.id}"`));
  assert.ok(html.includes(`data-dh-action="bookmark" data-dh-target="${next.id}"`));
});

test('published pages prioritize blockers without changing the source order or native wait count', () => {
  const items = Object.freeze([next, report, { ...decision, id: directionId(2), title: '일반 결정', blocking: false }, decision]);
  const html = render({ inbox: { items, key: sha, page: 0, totalPages: 4 }, snapshotKey: sha });
  assert.match(html, /현재 페이지 · 결정·확인 2건 · 다음 할 일 1건 · 결과 1건/);
  assert.match(html, /적용 범위 결정.*일반 결정.*계획 이어받기.*검증 보고서/s);
  assert.match(html, /data-dh-page="1" data-dh-kind="inbox"/);
  assert.match(html, /차단 결정은 보류할 수 없습니다/);
  assert.ok(!html.includes(`data-dh-action="defer" data-dh-target="${decision.id}"`));
  assert.match(render(page([{ ...decision, resolved: true }])), /data-dh-action="defer"/);
});

test('filters keep unresolved decisions visible and expose only the relevant follow-ups', () => {
  const state = page([{ ...decision, unread: false }, memo, { ...next, unread: false }]);
  for (const filter of ['deferred', 'bookmarked', 'unread']) {
    const html = render(state, { filter });
    assert.ok(html.includes(`data-dh-filter="${filter}" aria-pressed="true"`));
    assert.match(html, /적용 범위 결정.*검토 메모/s);
    assert.doesNotMatch(html, /계획 이어받기/);
  }
});

test('memo operations target the parent version while toggles target the displayed row', () => {
  const html = render(page([memo]));
  for (const name of ['memo_complete', 'memo_remove']) {
    assert.ok(html.includes(`data-dh-action="${name}" data-dh-target="${next.id}" data-dh-version="${next.version}" data-dh-memo-id="${memoId}"`));
  }
  assert.match(html, /메모 완료.*삭제.*보류 해제.*확인 완료.*북마크 해제/);
  for (const name of ['undefer', 'unbookmark', 'ack']) {
    assert.ok(html.includes(`data-dh-action="${name}" data-dh-target="${memo.id}" data-dh-version="${memo.version}"`));
  }
});

test('version-specific result acknowledgement reverses and a new version requests confirmation', () => {
  for (const row of [report, { ...report, unread: false }, { ...report, version: directionVersion('new') }]) {
    const html = render(page([row]));
    assert.ok(html.includes(`data-dh-action="${row.unread ? 'ack' : 'unack'}" data-dh-target="${row.id}" data-dh-version="${row.version}"`));
    assert.match(html, row.unread ? /확인 완료/ : /다시 미확인/);
  }
});

test('public previews link only to authorized report assets, not private, unsafe or removed images', () => {
  const [preview] = report.previews;
  const html = render(page([report]));
  assert.ok(html.includes(`data-dh-preview="${src}"`));
  assert.match(html, /role="link".*미리보기 1/);
  assert.match(html, /<img src="assets\/a{64}\.png" alt="[^"]+"/);
  assert.doesNotMatch(html, /b{64}\.png/);
  const invalid = ['javascript:alert(1)', 'data:image/png,a', 'https://example.com/x', `../${src}`, `//${src}`, `${src}?a=1`]
    .map(path => ({ ...preview, src: path }));
  for (const flag of [{ feedbackId: 3 }, { visibility: 'private' }, { private: true }, { public: false }, { block: '../' }]) {
    invalid.push({ ...preview, ...flag });
  }
  for (const row of [{ ...report, previews: invalid }, { ...report, private: true }, { ...report, kind: 'completion' }]) {
    assert.doesNotMatch(render(page([row])), /data-dh-preview|<img|javascript:|data:image/);
  }
});

test('file and read-only snapshots retain decisions and public evidence but omit every write control', () => {
  const state = page([decision, next, memo, report]);
  for (const html of [render(state, {}, { mode: 'file' }), render({ ...state, readOnly: true }),
    render({ ...state, offline: true }), render({ ...state, latest: { readOnly: true } })]) {
    assert.match(html, /읽기 전용/);
    assert.match(html, /적용 범위 결정.*검토 메모.*data-dh-preview/s);
    assert.doesNotMatch(html, noWrites);
  }
});

test('immutable and malformed rows have no writable target, even alongside valid entries', () => {
  for (const row of [{ ...decision, mutable: false }, { ...memo, mutable: false }, { ...report, mutable: false },
    { ...next, id: 'bad' }, { ...next, version: null }]) {
    const html = render(page([row]));
    assert.match(html, /읽기 전용/);
    assert.doesNotMatch(html, noWrites);
  }
  const mixed = render(page([{ ...next, mutable: false }, report]));
  assert.ok(!mixed.includes(`data-dh-target="${next.id}"`));
  assert.ok(mixed.includes(`data-dh-target="${report.id}"`));
});

test('queue errors preserve native decisions; unavailable snapshots never claim an empty queue', () => {
  for (const queue of ['ok', 'partial', 'stale', 'missing', 'error']) {
    const html = render({ ...model, coverage: { queue } });
    assert.ok(html.includes(`dh-coverage dh-${queue}`));
    assert.match(html, /적용 범위 결정/);
    if (queue === 'ok') assert.doesNotMatch(html, /data-dh-retry/);
    else assert.match(html, /role="alert".*data-dh-retry/);
    if (queue === 'error') assert.match(html, /작업 대기열을 읽지 못했습니다.*브리핑.*결정/);
  }
  const error = render({ inbox: null, degraded: true, error: '자료를 읽을 수 없습니다.' });
  assert.match(error, /자료를 읽을 수 없습니다.*다시 시도/);
  assert.doesNotMatch(error, /0건|표시할 항목이 없습니다/);
  assert.match(render({ loading: true, inbox: null }), /불러오는 중/);
  assert.match(render(page([])), /표시할 항목이 없습니다/);
});

test('inbox hides raw opaque scope/UUID keys and omits decorative icons on open-session CTAs', () => {
  const opaqueRows = [
    { ...decision, projectName: undefined, projectKey: 'prj_e00ae185-f9fe-4fbb-ad05-f346d1966f3b' },
    { ...decision, id: directionId('cwd-row'), projectName: undefined, projectKey: 'cwd_19ad9e63c3ef291d80fbbd877c2d6996', kind: 'question' },
    { ...decision, id: directionId('iso-row'), projectName: undefined, projectKey: 'isolated_347decfff425a4edb2ca5fe88e0e7112', kind: 'planQuestion', decisionId: undefined },
    { ...decision, id: directionId('named-row'), projectName: '기록실', projectKey: 'prj_11111111-1111-4111-8111-111111111111' },
  ];
  const html = render(page(opaqueRows));
  assert.doesNotMatch(html, /prj_e00ae185-f9fe-4fbb-ad05-f346d1966f3b|cwd_19ad9e63c3ef291d80fbbd877c2d6996|isolated_347decfff425a4edb2ca5fe88e0e7112/);
  assert.match(html, /<bdi>기록실<\/bdi>/);
  assert.doesNotMatch(html, /#i-message-square/);
  for (const [, btn] of html.matchAll(/<button[^>]*data-sh="open"[^>]*>([\s\S]*?)<\/button>/g)) {
    assert.doesNotMatch(btn, /<svg\b/);
  }
});

test('refresh preserves the matching draft including leading whitespace and textarea delimiters', () => {
  const text = '\n  한 줄 </textarea><script>bad()</script> & ';
  for (const drafts of [Object.freeze({ [next.id]: text }), new Map([[next.id, text]])]) {
    const html = render(page([memo, { ...next, version: directionVersion(2) }]), { drafts });
    assert.match(html, /<details [^>]* open>.*후속 메모 추가/s);
    assert.ok(html.includes(`data-dh-draft="${next.id}">\n\n  한 줄 &lt;/textarea&gt;&lt;script&gt;bad()&lt;/script&gt; &amp; </textarea>`));
    assert.equal(html.match(/한 줄 &lt;/g)?.length, 1);
    assert.doesNotMatch(html, /<script>/);
  }
});

test('both hostile corpora stay text in labels, metadata, preview alt, draft and session attributes', () => {
  const fixtures = ['direction-hub/hostile-strings.json', 'hostile-strings.json'];
  for (const text of fixtures.flatMap(name => JSON.parse(source(`./fixtures/${name}`)))) {
    const img = { ...report.previews[0], alt: text };
    const state = page([{ ...decision, title: text, sessionId: text }, { ...next, summary: text, projectName: text },
      { ...report, title: text, previews: [img] }, { ...memo, memoId: text, version: text }]);
    const html = render(state, { drafts: { [next.id]: text } });
    const escaped = context.BriefView.escapeHtml(text);
    assert.ok(html.includes(`data-sid="${escaped}"`));
    assert.ok(html.includes(`alt="${escaped}"`));
    assert.ok(html.includes(`<bdi>${escaped}</bdi>`));
    assert.ok(html.includes(`\n${escaped}</textarea>`));
    const tags = html.match(/<[^>]+>/g).map(tag => tag.replace(/"[^"]*"/g, '""')).join(' ');
    assert.doesNotMatch(tags, /<script\b|<!--|\son\w+\s*=|data-dh-memo-id=/i);
    assert.equal(html.match(/<img\b/g)?.length, 1);
    assert.equal(html.match(/<\/textarea>/g)?.length, 1);
  }
  assert.equal(context.pwned, undefined);
});

test('view introduces no unreviewed DOM sink, action glyph, emoji, or non-sprite icon', () => {
  const text = source('../src/page/inbox-view.js');
  assert.deepEqual(scanSinks([{ file: 'inbox-view.js', text }]), []);
  assert.doesNotMatch(text, /[\p{Extended_Pictographic}\u2713\u2197]|\son[a-z]+\s*=/u);
  const list = source('../src/render.mjs').match(/const PAGE_ICONS = \[([^\]]+)\]/)[1];
  const sprite = new Set([...list.matchAll(/'([^']+)'/g)].map(m => m[1]));
  assert.equal(sprite.size, 38);
  const names = [...text.matchAll(/\bicon(?:\(|:\s*)'([^']+)'/g)].map(m => m[1]);
  for (const name of names) assert.ok(sprite.has(name), name);
  const html = render(model);
  assert.match(html, /<use href="#i-star"/);
  for (const [, name] of html.matchAll(/<use href="#i-([^"]+)"/g)) assert.ok(sprite.has(name), name);
});

test('Inbox keeps the shared palette, type ladder and explicit result grid breakpoints', () => {
  const css = source('../src/page/inbox.css');
  assert.doesNotMatch(css, /#[a-f\d]{3,8}\b|\b(?:rgb|hsl)a?\s*\(|\b(?:bold(?:er)?|[789]00)\b/i);
  for (const [, weight] of css.matchAll(/font-weight:\s*([^;]+);/g)) {
    assert.match(weight, /^(?:[456]00|var\(--fw-(?:regular|medium|semibold)\))$/);
  }
  assert.match(css, /1px solid var\(--b-edge\)/);
  assert.match(css, /1px solid var\(--b-line\)/);
  assert.match(css, /min-height: var\(--hit\)/);
  assert.match(css, /\.dh-in-results\.dh-grid \{ grid-template-columns: minmax\(0, 1fr\);/);
  const grids = [...css.matchAll(/min-width: (\d+)px\) \{\s+\.dh-in-results\.dh-grid \{ grid-template-columns: repeat\((\d),/g)];
  assert.deepEqual(grids.map(m => m.slice(1)), [['1024', '2'], ['1440', '3'], ['2100', '4']]);
});
