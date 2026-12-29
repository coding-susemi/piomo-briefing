import { test } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';
import { makeController } from './fixtures/controller-dom.mjs';
import fixture from './fixtures/overhaul-6-projects.json' with { type: 'json' };
import { buildProjectModel } from '../src/project-model.mjs';
import { projectPublication } from '../src/project-publication.mjs';

const file = name => readFileSync(new URL('../src/page/' + name, import.meta.url), 'utf8');
const modules = ['icons', 'view', 'shell', 'plan-view', 'workers-view', 'blocks', 'convo-view', 'feedback-view',
  'board-router', 'project-hub', 'roadmap-view'];
const model = buildProjectModel(fixture);
const [board, , compare] = Object.values(model.details);
const [old] = compare.reports[0].revisions.filter(v => v.readOnly);
const conditions = { theme: 'dark', buildId: 'build-v2', fontScale: 1, dpr: 2, viewport: { width: 390, height: 844 } };
const shots = { before: { ...conditions, rev: 1, ...old.payload.images[0] },
  after: { ...conditions, rev: 2, ...compare.reports[0].revisions[0].payload.images[0] },
  pins: fixture.feedback[0].pins.map(pin => ({ ...pin, image: fixture.feedback[0].image, reportId: old.reportId })) };
function mount(project = board, options = {}) {
  const env = makeController({ modules: options.hybrid ? [...modules, 'feedback-compose', 'lesson-inbox'] : modules, abort: true });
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

test('hybrid header and roadmap retain local totals, drill-down and a conversation escape without a second sidebar', () => {
  const { root, query } = mount(board, { hybrid: true });
  assert.equal(query('.ph-nav'), null);
  assert.equal(query('.detail h1[tabindex="-1"]').textContent, board.name);
  assert.ok(query('.detail .emblem.e0') && query('.detail [data-lookup]'));
  assert.match(query('.detail').textContent, /보고 최신 · 갱신 오류: 계획 집계 불가/);
  assert.deepEqual(root.querySelectorAll('.phase').map(el => el.textContent.trim().slice(0, 2)), ['01', '02', '03', '04']);
  const [meter] = root.querySelectorAll('#ph-roadmap progress');
  assert.equal(root.querySelectorAll('#ph-roadmap progress').length, 1);
  assert.deepEqual([meter.getAttribute('value'), meter.getAttribute('max')], ['2', '3']);
  assert.ok(query('[data-stage] [data-plan]') && query('[data-key="plans"]'));
  assert.equal(query('[data-sh="open"]').textContent, '대화 열기');
  assert.equal(query('[data-assignee]').closest('details').open, false);
});

test('published Hub detail shows elapsed evidence time at the supplied generation, even without ageMs', () => {
  const { artifacts, descriptor } = projectPublication({ ...model, generatedAt: board.evidenceAt + 300000 });
  const [, json] = artifacts.find(([path]) => path.endsWith(`/detail-${board.projectId}.json`));
  const [detail] = JSON.parse(json).items;
  assert.equal(detail.freshness.report.ageMs, undefined);
  const { query } = mount(detail, { hybrid: true, generatedAt: descriptor.generatedAt, ui: { generatedAt: board.evidenceAt } });
  assert.match(query('.ph-meta').textContent, /\s5분 전 ·/);
});

test('both tab vocabularies restore every panel in standalone and hybrid modes', () => {
  const { root, hub } = mount();
  for (const [standalone, hybrid] of [['progress', 'roadmap'], ['decisions', 'decisions'], ['compare', 'compare'],
    ['results', 'feedback'], ['knowledge', 'memento']]) {
    for (const hubTab of [standalone, hybrid]) {
      for (const [ctx, id] of [[undefined, standalone], [{ hybrid: true }, hybrid]]) {
        root.innerHTML = hub.render(compare, { hubTab }, ctx);
        assert.equal(root.querySelector('[aria-selected="true"]').dataset.hubTab, id);
        assert.equal(root.querySelector('#ph-' + id).hasAttribute('hidden'), false);
      }
    }
  }
});

test('hybrid keyboard cycling, comparison and Memento handoffs keep a single focused tab and visible panel', () => {
  const changes = [];
  const { root, query, ui, fire, document } = mount(compare, { hybrid: true, onTab: tab => changes.push(tab) });
  const buttons = root.querySelectorAll('.tabs [role="tab"]');
  assert.deepEqual(buttons.map(t => t.textContent), ['로드맵', '진척·결정', '결과물 비교', '핀 피드백', '메멘토']);
  function check(index) {
    assert.equal(document.activeElement, buttons[index]);
    assert.equal(ui.hubTab, buttons[index].dataset.hubTab);
    assert.equal(changes.at(-1), ui.hubTab);
    for (const [i, item] of buttons.entries()) {
      assert.equal(item.getAttribute('aria-selected'), String(i === index));
      assert.equal(item.getAttribute('tabindex'), i === index ? '0' : '-1');
      assert.equal(query('#' + item.getAttribute('aria-controls')).hidden, i !== index);
    }
  }
  buttons.forEach((button, index) => { fire(button, 'click'); check(index); });
  for (const [key, index] of [['ArrowRight', 0], ['ArrowLeft', 4], ['Home', 0], ['End', 4], ['ArrowRight', 0]]) {
    assert.equal(fire(document.activeElement, 'keydown', { key }).defaultPrevented, true);
    check(index);
  }
  fire(buttons[2], 'click');
  for (const [action, index] of [['수정본에 의견 남기기', 3], ['메멘토 보기', 4]]) {
    fire(root.querySelectorAll('button').find(el => el.textContent === action), 'click');
    check(index);
  }
  assert.ok(query('#ph-feedback [data-hub-feedback]') && query('#ph-memento [data-lesson-inbox]'));
});

test('verified Memento sources use actual pin order, project scope and a single delegated route', () => {
  const paths = [], linkPath = `${compare.route}/r/${old.reportId}/v/2/pin/${shots.pins[1].pinId}`;
  const card = { projectId: compare.projectId, state: 'verified', symptomKey: '여백', linkPath };
  const lessons = { items: [card, { ...card, projectId: board.projectId }, { ...card, state: 'candidate' },
    { ...card, linkStatus: 'invalidated' }, { ...card, linkPath: linkPath.replace(compare.route, board.route) }] };
  const { root, fire } = mount(compare, { hybrid: true, lessons, delegateRoutes: false, router: { navigate: p => paths.push(p) } });
  const links = root.querySelectorAll('[data-hub-backlinks] [data-board-path]');
  assert.equal(links.length, 1);
  assert.equal(links[0].textContent, '원본 r2 · 핀 2');
  root.parentElement.addEventListener('click', e => paths.push(e.target.dataset.boardPath));
  fire(links[0], 'click');
  assert.deepEqual(paths, [linkPath]);
});

test('hybrid decisions prefer the newest open question, tag the actual report head, and never write history', () => {
  const p = structuredClone(board), [d] = p.decisions;
  const head = p.reports[0].revisions[0];
  head.payload.blocks = [{ kind: 'compare', decision: d.id }];
  p.decisions.push({ ...d, id: d.id + 1, decisionRef: shots.pins[0].pinId, question: '새 요청', createdAt: d.createdAt + 1 },
    { ...d, answered: true }, { ...d, held: { at: 1 }, closed: true }, { ...d, supersededBy: 'timeout_superseded' });
  const { root, query } = mount(p, { hybrid: true });
  const articles = root.querySelectorAll('#ph-decisions article');
  assert.equal(articles[0].querySelector('h3').textContent, '새 요청');
  assert.equal(articles[0].querySelector('.primary').dataset.endpoint, '/answer');
  const choice = articles[1].querySelector('.control');
  assert.deepEqual([choice.dataset.endpoint, choice.dataset.reportId, choice.dataset.expectedReportRev],
    ['/board/decision', head.reportId, String(head.rev)]);
  assert.match(query('#ph-decisions').textContent, /막힘[\s\S]*답변 완료[\s\S]*보류[\s\S]*만료·대체됨/);
  for (const history of articles.slice(2)) assert.equal(history.querySelector('[data-hub-decision]'), null);
  const past = mount(p, { hybrid: true, reportVersion: p.reports[0].revisions[1] });
  assert.ok(past.root.querySelectorAll('[data-hub-decision]').every(b => b.hasAttribute('disabled')));
  assert.equal(past.query('.ph-version button').dataset.boardPath, `${p.route}/r/${head.reportId}/v/${head.rev}`);
});

test('hybrid compares one report at a time and keeps a historical feedback target read only', () => {
  const pair = { ...shots, before: { ...shots.before, reportId: board.reports[0].reportId } };
  const { query } = mount(compare, { hybrid: true, comparison: pair });
  assert.equal(query('.ph-compare').querySelectorAll('img').length, 1);
  assert.equal(query('[data-compare="diff"]'), null);
  const past = mount(compare, { hybrid: true, reportVersion: old });
  assert.match(past.query('.ph-version').textContent, /읽기 전용[\s\S]*최신 r2으로 이동/);
  assert.ok(past.query('[data-hub-go="feedback"]').hasAttribute('disabled'));
  assert.equal(past.query('[data-feedback-compose]'), null);
  assert.equal(past.query('.ph-compare').querySelectorAll('img').length, 2);
});

test('live feedback mounts the real composer, keeps detached pins on their original, and sends the exact revision', async t => {
  const record = compare.feedback[0];
  const current = { ...record, feedbackId: shots.pins[1].pinId, image: { ...record.image, sha256: 'a'.repeat(64) } };
  const { hub, query, root, fetches, fire } = mount(compare, { hybrid: true, ui: { hubTab: 'feedback' }, current });
  // The fixture DOM only parses quoted attribute values; the live receipt uses [role=status].
  const receipt = query('[data-feedback-view]'), select = receipt.querySelector.bind(receipt);
  receipt.querySelector = selector => select(selector.replace('[role=status]', '[role="status"]'));
  const panel = hub.mountFeedback(root, { project: compare, writable: true, token: 'test-only', live: true, current });
  t.after(() => panel.destroy());
  assert.ok(query('[data-feedback-compose] [data-review]') && query('[data-send]').disabled);
  assert.equal(fetches[0].url, `/feedback/${record.feedbackId}.json`);
  fetches[0].resolve({ ok: true, json: async () => record });
  await panel.ready;
  assert.match(query('.fb-view').textContent, /현재판 · 분리됨/);
  const figures = root.querySelectorAll('.fb-view figure');
  assert.deepEqual(figures.map(f => f.querySelectorAll('.fb-pin').length), [2, 0]);
  fire(query('[data-action="resolve"]'), 'click');
  const action = fetches.at(-1);
  assert.equal(action.url, '/feedback/action');
  assert.deepEqual(JSON.parse(action.opts.body), { feedbackId: record.feedbackId, pinId: record.pins[0].pinId,
    action: 'resolve', expectedRevision: record.revision, projectId: compare.projectId });
});

test('hostile hybrid content stays text across the header, phases, choices, captures, pin notes and backlinks', () => {
  const bad = '"><img src=x onerror="bad"><script>bad()</script>';
  const p = structuredClone(compare);
  p.name = p.nextAction = p.stageProgress[0].label = p.feedback[0].pins[0].text = bad;
  p.decisions = [{ ...board.decisions[0], question: bad, options: { A: { text: bad } }, requestId: bad }];
  const lessons = { items: [{ projectId: p.projectId, state: 'verified', claim: bad,
    linkPath: `${p.route}/r/${old.reportId}/v/2/pin/${shots.pins[0].pinId}` }] };
  const { root, query, html } = mount(p, { hybrid: true, lessons, comparison: { ...shots, after: { ...shots.after, theme: bad } } });
  for (const selector of ['.detail', '.phase', '[data-hub-decision]', '.ph-frames', '[data-hub-feedback]', '[data-hub-backlinks]']) {
    assert.ok(query(selector).textContent.includes(bad), selector);
  }
  assert.equal(root.querySelectorAll('script, [onerror], [style]').length, 0);
  assert.doesNotMatch(html, /[✓↗]/);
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

test('comparison detaches supplied pins without matching capture identity and never links them to the current image', () => {
  const [pin] = shots.pins;
  const mismatches = [{ image: { ...pin.image, sha256: shots.before.sha256 } }, { image: { sha256: shots.after.sha256 } },
    { image: undefined }, { revision: 1 }, { reportId: board.reports[0].reportId }];
  const cases = mismatches.map(change => ({ ...shots, pins: [{ ...pin, ...change }] }));
  cases.push({ ...shots, after: { ...shots.after, src: `/assets/${shots.before.sha256}.png` } });
  for (const comparison of cases) {
    const panel = mount(compare, { hybrid: true, comparison }).query('.ph-compare');
    assert.equal(panel.querySelectorAll('.fb-pin').length, 0);
    assert.match(panel.querySelector('[role="status"]').textContent, /분리됨/);
    assert.equal(panel.querySelector('ol [data-board-path]'), null);
  }
});

const [record] = compare.feedback;
const unbound = { ...record.pins[0], image: record.image };
const duplicateReport = {
  ...compare,
  reports: [
    compare.reports[0],
    {
      ...compare.reports[0],
      reportId: board.reports[0].reportId,
      revisions: compare.reports[0].revisions.map(v => ({ ...v, reportId: board.reports[0].reportId }))
    }
  ]
};
for (const [reason, project, comparison, extraCtx] of [
  ['supplied pin lacks a report ID', compare, { ...shots, pins: [unbound] }],
  ['stored feedback lacks a report ID and matches multiple report revisions', duplicateReport, undefined],
  ['stored feedback lacks a report ID and session mismatches report owner', { ...compare, feedback: [{ ...record, sessionId: 'other-session' }] }, undefined],
  ['current capture lacks a report ID', { ...compare, reports: [] }, { ...shots, pins: [unbound] }],
  ['both report IDs are empty', compare, { after: { ...shots.after, reportId: '' }, pins: [{ ...unbound, reportId: '' }] }],
  ['both report IDs are whitespace', compare, { after: { ...shots.after, reportId: '   ' }, pins: [{ ...unbound, reportId: '   ' }] }],
  ['both report IDs are non-canonical', compare, { after: { ...shots.after, reportId: 'not-a-uuid' }, pins: [{ ...unbound, reportId: 'not-a-uuid' }] }],
  ['capture and pin both omit revision', compare, { after: { ...shots.after, rev: null }, pins: [{ ...unbound, reportId: old.reportId, rev: null, revision: null, image: { sha256: shots.after.sha256 } }] }],
  ['capture has non-positive revision', compare, { after: { ...shots.after, rev: 0 }, pins: [{ ...shots.pins[0], rev: 0, revision: 0 }] }],
  ['supplied frame conflicts with selected reportVersion', compare, { after: { ...shots.after, reportId: board.reports[0].reportId }, pins: [{ ...shots.pins[0], reportId: board.reports[0].reportId }] }, { reportVersion: old }],
  ['self-declared frame has no matching report group', { ...compare, reports: [] }, { after: { ...shots.after, reportId: old.reportId, rev: 2 }, pins: [{ ...shots.pins[0], reportId: old.reportId }] }]
]) {
  test(`comparison detaches matching image and revision when ${reason}`, () => {
    const panel = mount(project, { hybrid: true, comparison, ...extraCtx }).query('.ph-compare');
    assert.equal(panel.querySelectorAll('.fb-pin').length, 0);
    assert.equal(panel.querySelector('ol [role="status"]')?.textContent, '현재판 · 분리됨');
    assert.equal(panel.querySelector('ol [data-board-path]'), null);
  });
}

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
