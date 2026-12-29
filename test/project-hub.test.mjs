import { test } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';
import { makeController } from './fixtures/controller-dom.mjs';
import fixture from './fixtures/overhaul-6-projects.json' with { type: 'json' };
import { buildProjectModel } from '../src/project-model.mjs';

const file = name => readFileSync(new URL('../src/page/' + name, import.meta.url), 'utf8');
const modules = ['icons', 'view', 'shell', 'plan-view', 'workers-view', 'blocks', 'convo-view', 'feedback-view',
  'board-router', 'project-hub', 'roadmap-view'];
const model = buildProjectModel(fixture);
const [board, , compare] = Object.values(model.details);
const [old] = compare.reports[0].revisions.filter(v => v.readOnly);
const conditions = { theme: 'dark', buildId: 'build-v2', fontScale: 1, dpr: 2, viewport: { width: 390, height: 844 } };
const shots = { before: { ...conditions, rev: 1, ...old.payload.images[0] },
  after: { ...conditions, rev: 2, ...compare.reports[0].revisions[0].payload.images[0] }, pins: fixture.feedback[0].pins };
function mount(project = board, options = {}) {
  const env = makeController({ modules });
  const root = env.byId.main, ui = { live: true, ...options.ui };
  const ctx = { ui, project, rows: model.rows, ...options };
  const hub = env.ctx.BriefProjectHub;
  const html = hub.render(project, ui, ctx);
  root.innerHTML = html;
  hub.bind(root, ctx);
  const query = sel => root.querySelector(sel);
  return { ...env, hub, root, ui, html, query };
}

test('classic modules compile, Hub uses only declared theme tokens and distinct PC/mobile comparison modes', () => {
  for (const name of ['board-router', 'project-hub', 'roadmap-navigation', 'roadmap-view', 'convo-view']) {
    new vm.Script(file(name + '.js'), { filename: name + '.js' });
  }
  const css = file('project-hub.css'), tokens = file('tokens.css');
  assert.doesNotMatch(css, /#[0-9a-f]{3,8}\b|\b(?:rgb|hsl)a?\s*\(/i);
  for (const [, name] of css.matchAll(/var\((--[\w-]+)/g)) {
    assert.ok((tokens + css).includes(name + ':'), `undefined ${name}`);
  }
  assert.match(css, /grid-template-columns:\s*repeat\(2,\s*minmax\(0,\s*1fr\)\)/);
  assert.match(css, /@media \(max-width: 599px\)[\s\S]*\.ph-frames\s*\{\s*grid-template-columns:\s*minmax\(0, 1fr\)/);
  assert.match(css, /--ph-target: var\(--hit\)/);
  assert.match(css, /border: 1px solid var\(--ctl-edge\)/);
});

test('six real project details preserve status, owner, timestamps, stage-local denominators and folded sessions', () => {
  const { hub, html, root, query } = mount();
  assert.equal(root.querySelectorAll('[data-project-id]').length, 6);
  assert.equal(query('[aria-current="page"]').textContent, board.name);
  assert.equal(query('[data-key="plans"]').textContent, '로드맵');
  for (const p of Object.values(model.details)) {
    const page = hub.render(p);
    for (const required of [p.name, p.status, p.nextAction, new Date(p.evidenceAt).toISOString(), ...p.stages.map(s => s.progress.display)]) {
      assert.ok(page.includes(required), `${p.name} missing ${required}`);
    }
    assert.match(page, /<details><summary>대화와 작업자/);
  }
  for (const item of ['완료/전체', '2/3', '미집계', '작업 없음', '계획 미작성', '상황판 개편 리드', '최신']) assert.ok(html.includes(item));
  assert.doesNotMatch(query('#ph-progress').textContent, /\d+%/);
  assert.match(hub.render(null, {}, { loading: true }), /불러오는 중/);
  assert.match(hub.render(null), /열 수 없습니다/);
});

test('five tab relationships and roving tab focus keep one active panel and survive rerender', () => {
  const { root, query, ui, fire, document, hub } = mount();
  const buttons = root.querySelectorAll('[role="tab"]');
  assert.deepEqual(Array.from(buttons, b => b.textContent), ['진행', '결정', '화면 비교', '결과', '지식']);
  assert.equal(root.querySelectorAll('[role="tabpanel"]').length, 5);
  for (const b of buttons) {
    const panel = query('#' + b.getAttribute('aria-controls'));
    assert.equal(panel.getAttribute('aria-labelledby'), b.getAttribute('id'));
  }
  fire(buttons[0], 'keydown', { key: 'ArrowLeft' });
  assert.equal(document.activeElement, buttons[4]);
  assert.equal(ui.hubTab, 'knowledge');
  assert.equal(query('#ph-knowledge').hidden, false);
  assert.equal(query('#ph-progress').hidden, true);
  fire(buttons[1], 'click');
  assert.equal(ui.hubTab, 'decisions');
  assert.equal(query('#ph-decisions').hidden, false);
  assert.match(hub.render(board, ui), /data-hub-tab="decisions"[^>]+aria-selected="true"/);
});

test('mobile projects disclosure reaches all six projects and delegates exact canonical links', () => {
  const paths = [];
  const { fire, query } = mount(board, { router: { navigate(path) { paths.push(path); } } });
  const toggle = query('[data-projects]');
  // The controller DOM has no browser ARIA property reflection.
  Object.defineProperty(toggle, 'ariaExpanded', { get() { return this.getAttribute('aria-expanded'); },
    set(value) { this.setAttribute('aria-expanded', value); } });
  assert.equal(toggle.getAttribute('aria-expanded'), 'false');
  fire(toggle, 'click');
  assert.equal(toggle.getAttribute('aria-expanded'), 'true');
  fire(query(`[data-project-id="${compare.projectId}"]`), 'click');
  assert.deepEqual(paths, [compare.route]);
  fire(toggle, 'click');
  assert.equal(toggle.getAttribute('aria-expanded'), 'false');
});

test('matched captures enable diff and zoom; incomplete and changed conditions suppress the overlay', () => {
  const { html, root, query, fire, hub } = mount(compare, { comparison: shots });
  assert.doesNotMatch(html, /참고용/);
  assert.equal(root.querySelectorAll('img').length, 2);
  for (const action of ['diff', 'zoom', 'before']) {
    fire(query(`[data-compare="${action}"]`), 'click');
    assert.ok(query('.ph-compare').classList.contains('is-' + action));
  }
  fire(query('[data-compare="after"]'), 'click');
  assert.equal(query('.ph-compare').classList.contains('is-before'), false);
  for (const [field, value] of Object.entries({ theme: 'light', buildId: 'old', fontScale: 1.3, dpr: 1,
    viewport: { width: 1440, height: 900 }, state: 'open', seed: 'new' })) {
    const changed = hub.render(compare, {}, { comparison: { ...shots, after: { ...shots.after, [field]: value } } });
    assert.match(changed, /참고용 \(조건 불일치\)/);
    assert.ok(changed.includes(field));
    assert.doesNotMatch(changed, /data-compare="diff"/);
  }
  assert.doesNotMatch(hub.render(compare), /data-compare="diff"/);
});

test('feedback marker, keyboard arrows, Enter and Space focus exact pins, exposing only proven receipt stages', () => {
  const comparison = structuredClone(shots);
  comparison.pins[1].receipt.proven = false;
  const { document, root, ui, fire, html } = mount(compare, { comparison });
  const pins = root.querySelectorAll('[data-pin-id]');
  const markers = root.querySelectorAll('.fb-pin');
  assert.equal(markers.length, 2);
  assert.equal(pins.length, 2);
  assert.deepEqual(Array.from(pins, pin => pin.parentElement.querySelector('.ph-status').getAttribute('data-status')),
    ['review_requested', 'in_progress']);
  assert.match(html, /검토 요청/);
  assert.match(html, /작업 중/);
  assert.equal(html.match(/수신 확인됨/g).length, 1);
  assert.match(html, /전송됨/);
  fire(markers[0], 'click');
  assert.equal(document.activeElement, pins[0]);
  for (const [key, index] of [['ArrowRight', 1], ['Enter', 1], ['ArrowDown', 0], [' ', 0], ['ArrowLeft', 1], ['ArrowUp', 0]]) {
    fire(document.activeElement, 'keydown', { key });
    assert.equal(document.activeElement, pins[index], key);
    assert.equal(ui.focusPinId, shots.pins[index].pinId);
  }
  assert.doesNotMatch(mount(compare, { publicMode: true }).html, /data-pin-id|버튼 대비 재확인 요청/);
});

test('decision history links original revisions; missing artifacts state the recovery owner and never imply success', () => {
  const decisions = ['open', 'held', 'closed', 'answered', 'superseded'].map(status => ({ ...board.decisions[0], status,
    sourceRevision: board.reports[0].revisions[1] }));
  const artifacts = [{ name: 'generated', rev: 1, state: 'generated', lastCheckedAt: 1000 },
    { name: 'applied', rev: 2, state: 'applied' }, { name: 'gone', rev: 3, state: 'missing', recoveryOwner: '복구 리드' }];
  const { query, html } = mount({ ...board, decisions, artifacts }, { reportVersion: old });
  for (const { status } of decisions) assert.ok(query(`[data-decision-ref] .ph-status[data-status="${status}"]`), status);
  for (const label of ['결정 대기', '보류', '종료', '답변 완료', '대체됨', '원본 r1 보기', '원본 결정 보기']) assert.ok(html.includes(label));
  assert.match(html, /과거 리비전 r1 읽기 전용/);
  assert.match(html, /최신 r2으로 이동/);
  assert.doesNotMatch(html, /data-act="ans-|data-send/);
  const result = query('#ph-results').textContent;
  assert.match(result, /생성[\s\S]*적용[\s\S]*파일을 열 수 없음/);
  assert.match(result, /마지막 확인/);
  assert.match(result, /복구 담당자 복구 리드/);
  assert.doesNotMatch(result.slice(result.indexOf('gone')), /적용|생성|결과가 없습니다/);
});

test('lesson shell distinguishes unavailable, indexing, empty and verified candidates', () => {
  const { hub } = mount();
  const show = lessons => hub.render(board, {}, { lessons });
  assert.match(show(undefined), /불러올 수 없습니다/);
  assert.match(show({ state: 'INDEXING' }), /색인 중/);
  assert.match(show({ state: 'EMPTY' }), /검증된 후보가 없습니다/);
  const linked = show({ state: 'READY', items: [{ verified: false, claim: 'unverified' },
    { verified: true, claim: '검증된 규칙', path: board.route }] });
  assert.doesNotMatch(linked, /unverified/);
  assert.match(linked, /검증된 규칙[\s\S]*근거 열기/);
});

test('lookup is submit-only, IME-safe and reflects a non-disclosing error without navigating away', async () => {
  const calls = [];
  const router = { async jump(id) { calls.push(id); return { ok: false, message: '데스크톱 상황판에서 조회 ID를 입력하세요.' }; } };
  const { query, root, fire, html, document } = mount(board, { router });
  assert.match(html, /조회 ID로 열기/);
  assert.match(html, /12자를 입력하세요/);
  const form = query('[data-lookup]'), input = query('#ph-lookup');
  input.value = '0123ABCJKXYZ';
  fire(input, 'paste');
  fire(input, 'input');
  fire(input, 'keydown', { key: 'Enter', isComposing: true });
  fire(input, 'compositionstart');
  fire(form, 'submit');
  fire(input, 'compositionend');
  assert.deepEqual(calls, []);
  // Controller.fire deliberately discards event promises; await the installed handler for the completion assertion.
  await root.listeners.keydown.list.at(-1).fn({ target: input, key: 'Enter', preventDefault() {} });
  assert.match(query('#ph-result').textContent, /데스크톱 상황판/);
  assert.equal(document.activeElement, input);
  assert.equal(fire(form, 'submit').defaultPrevented, true);
  assert.deepEqual(calls, [input.value, input.value]);
});

test('untrusted content and route values cannot escape text, attributes or the asset allowlist', () => {
  const bad = '"><script>alert(1)</script><img src=x onerror="secret">';
  const p = { ...board, name: bad, status: bad, nextAction: bad, ownerSessionId: bad, projectId: bad,
    artifacts: [{ name: bad, rev: bad, missing: true, recoveryOwner: bad }], decisions: [{ question: bad, decisionRef: bad, status: bad }] };
  const { root, html } = mount(p, { comparison: { before: { ...shots.before, src: 'javascript:prompt()' },
    after: { ...shots.after, src: bad }, pins: [{ pinId: bad, text: bad, status: 'constructor' }] } });
  assert.equal(root.querySelectorAll('.ph-status[data-status="unknown"]').length, 2);
  assert.equal(root.querySelectorAll('script').length, 0);
  assert.equal(root.querySelectorAll('img').length, 0);
  assert.equal(root.querySelectorAll('[onerror]').length, 0);
  assert.match(html, /&lt;script&gt;/);
  assert.doesNotMatch(html, /javascript:prompt/);
});

test('historical conversation uses its original payload and absolute local assets; no answers, writes or latest drift', () => {
  const { ctx } = mount();
  const version = board.reports[0].revisions[1], sid = version.sourceSessionId, pin = shots.pins[0].pinId;
  const session = { id: sid, title: '세션', tabId: 'w1:t1', decisions: board.decisions,
    reports: [{ id: 'new', title: 'latest title' }], answerKinds: ['annotation'] };
  const reportVersion = { ...version, payload: { ...version.payload, images: [{ src: `/assets/${'1'.repeat(64)}.png` }],
    blocks: [{ kind: 'checklist', items: [{ id: 'item', text: '확인 항목' }] }] } };
  const draw = (sub, context) => ctx.BriefConvo.render(session, { sub, live: true }, context);
  const oldReport = draw('rep', { reportVersion, focusPinId: pin });
  assert.ok(oldReport.includes(version.payload.title));
  assert.match(oldReport, /src="\/assets\/1{64}\.png"/);
  assert.match(oldReport, /data-act="rev-latest">최신 r2으로 이동/);
  assert.ok(oldReport.includes(`data-pin-focus="${pin}"`));
  assert.match(oldReport, /type="checkbox"[^>]* disabled/);
  assert.doesNotMatch(oldReport, /data-check-key/);
  assert.doesNotMatch(oldReport, /latest title|data-act="ans-|data-ann-tray/);
  assert.doesNotMatch(draw('dec', { reportVersion }), /data-act="ans-/);
  assert.match(draw('dec', {}), /data-act="ans-/);
  assert.match(draw('rep', {}), /latest title/);
  const roadmap = ctx.BriefRoadmapView;
  assert.ok(roadmap.render({ roadmaps: [], projectId: board.projectId }, {}).includes(`data-project-id="${board.projectId}"`));
  assert.doesNotMatch(roadmap.render({ roadmaps: [] }, {}), /data-project-id/);
});
