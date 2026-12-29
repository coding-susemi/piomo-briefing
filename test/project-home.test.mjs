import { test } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { makeController } from './fixtures/controller-dom.mjs';
import seed from './fixtures/overhaul-6-projects.json' with { type: 'json' };
import { buildProjectModel } from '../src/project-model.mjs';
import { projectPublication } from '../src/project-publication.mjs';
import { MAX_VM_BYTES, dataJsText, projectBoardModel } from '../src/render.mjs';

const modules = ['icons', 'view', 'plan-view', 'roadmap-data', 'board-router', 'project-hub', 'roadmap-view',
  'roadmap-navigation', 'workers-view', 'blocks', 'convo-view', 'shell', 'annotate', 'cards-view', 'feedback-view'];
const flags = { projectAggregation: true, projectHub: true, projectDeepLinks: true, officeHidden: true };
const projectModel = buildProjectModel(seed);
const chat = projectModel.rows[2];
const direct = { schema: 1, seq: 1, gen: seed.gen, generatedAt: seed.now, flags, sessions: seed.sessions, projectModel };

function controller(model, hash = '') {
  const listeners = new Map(), history = [];
  const env = makeController({ modules, protocol: 'file:', abort: true, configure(ctx) {
    ctx.location.hash = hash;
    ctx.addEventListener = (name, fn) => listeners.set(name, [...listeners.get(name) || [], fn]);
    ctx.history = {
      get state() { return history.at(-1)?.state; },
      replaceState(state) { history.splice(-1, 1, { state, hash: ctx.location.hash }); },
      pushState(state, _, hash) { history.push({ state, hash }); ctx.location.hash = hash; },
      back() {
        history.pop();
        ctx.location.hash = history.at(-1).hash;
        return listeners.get('popstate')[0]({ state: this.state });
      },
    };
  } });
  env.page.receive(structuredClone(model));
  const main = env.byId.main;
  const click = selector => {
    const node = env.app.querySelector(selector);
    assert.ok(node, selector);
    env.fire(node, 'click');
  };
  const rows = () => main.querySelectorAll('[data-project-row]');
  assert.deepEqual(env.errors, []);
  return { ...env, main, rows, click, listeners };
}

for (const n of [3, 6]) test(`Home preserves ${n} distinct identities, stage units, full causes and stable filter counts`, () => {
  const projects = structuredClone(projectModel);
  projects.rows = projects.rows.slice(0, n);
  projects.rows[1].name = projects.rows[0].name;
  projects.rows.reverse();
  const { main, rows, click } = controller({ ...direct, projectModel: projects });
  const expected = projectModel.rows.slice(0, n);
  assert.deepEqual(rows().map(r => r.getAttribute('data-project-row')), expected.map(p => p.projectId));
  for (const [i, row] of rows().entries()) {
    const project = expected[i];
    const owner = seed.sessions.find(s => s.id === project.ownerSessionId);
    for (const text of [project.nextAction, ...project.secondaryReasons, owner.title, project.progressDisplay]) {
      assert.ok(row.textContent.includes(text), text);
    }
    assert.match(row.querySelector('[data-label="근거"]').textContent, /\d{2}:\d{2}/);
    assert.doesNotMatch(row.textContent, /\d+%/);
  }
  assert.equal(rows().filter(row => row.textContent.includes('VL-chat')).length, 1);
  assert.equal(main.querySelectorAll('[data-lookup]').length, 1);
  for (const [key, count] of [['needsAnswer', 1], ['blocked', 2], ['review', 1], ['all', n]]) {
    click(`.project-filters [data-key="${key}"]`);
    assert.equal(rows().length, count);
  }
});

test('an empty filter names the criterion, retains the hidden decision count and resets in one click', () => {
  const board = controller({ ...direct, projectModel: { rows: projectModel.rows.filter(row => !row.flags.review) } });
  board.click('.project-filters [data-key="review"]');
  assert.equal(board.rows().length, 0);
  assert.match(board.main.textContent, /검토 대기 조건/);
  assert.match(board.main.textContent, /숨은 승인 대기 1건/);
  board.click('.project-empty button');
  assert.equal(board.rows().length, 5);
});

test('one file dispatcher opens the source revision, restores its pin from Memento, and clears it on session change', async () => {
  const { main, click, listeners, page, ctx, fetches, sources, errors } = controller(direct);
  assert.equal(listeners.get('hashchange').length, 1);
  assert.equal(listeners.get('popstate').length, 1);
  click('.project-filters [data-key="review"]');
  click(`[data-project-row="${chat.projectId}"] button`);
  click('[data-hub] [data-key="plans"]');
  click('.ph-project-link');
  const report = `${chat.route}/r/${seed.reports[2].reportId}/v/`;
  click('[data-stage] summary');
  click('[data-plan] summary');
  click(`[data-plan] [data-board-path="#${report}1"]`);
  assert.equal(page.state.ui.sourceSessionId, 'sess-vl-closed');
  assert.match(main.textContent, /과거 리비전 r1\s+읽기 전용/);
  click('[data-act="rev-latest"]');
  assert.equal(page.state.ui.sourceSessionId, 'sess-vl-ui');
  assert.equal(main.querySelector('.ph-version'), null);
  await ctx.history.back();
  await ctx.history.back();
  click('[data-hub-tab="compare"]');
  const pin = seed.feedback[0].pins[0].pinId;
  click(`[data-board-path="#${report}2/pin/${pin}"]`);
  assert.ok(main.querySelector(`[data-pin-focus="${pin}"]`));
  click('#rail [data-key="memento"]');
  assert.ok(main.querySelector('#memento-cards'));
  await ctx.history.back();
  assert.ok(main.querySelector(`[data-pin-focus="${pin}"]`));
  page.open('sess-search-lead', 'ov');
  assert.equal(page.state.ui.reportVersion, null);
  assert.equal(page.state.ui.focusPinId, null);
  assert.deepEqual([fetches.length, sources.length, errors], [0, 0, []]);
});

test('explicit navigation to the source overview leaves the pinned report without losing Back', async () => {
  const pin = seed.feedback[0].pins[0].pinId;
  const route = `#${chat.route}/r/${seed.reports[2].reportId}/v/2/pin/${pin}`;
  const board = controller(direct, route);
  assert.ok(board.main.querySelector(`[data-pin-focus="${pin}"]`));
  board.click('.stabs [data-sub="ov"]');
  assert.equal(board.page.state.ui.reportVersion, null);
  assert.equal(board.page.state.ui.focusPinId, null);
  await board.ctx.history.back();
  assert.ok(board.main.querySelector(`[data-pin-focus="${pin}"]`));
  assert.deepEqual(board.errors, []);
});

test('bounded offline publication resolves the exact local script, rejects stale callbacks and makes no HTTP requests', async () => {
  const publication = projectPublication(direct);
  const { projectModel: omitted, ...model } = publication.model;
  const capped = projectBoardModel(model, seed.now);
  const board = controller(capped, '#' + chat.route);
  const rel = `project-data/${publication.key}/detail-${chat.projectId}.js`;
  const script = board.document.head.children.find(node => node.src === rel);
  assert.ok(script);
  const data = publication.artifacts.find(([name]) => name === rel)[1];
  board.ctx.window = board.ctx;
  vm.runInContext(data, board.ctx);
  assert.equal(board.main.querySelector('[data-hub]'), null);
  board.document.currentScript = script;
  vm.runInContext(data, board.ctx);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(board.main.querySelector('[data-hub]').getAttribute('data-hub'), chat.projectId);
  assert.equal(board.page.state.model.details[chat.projectId].reports[0].latestRev, 2);
  assert.equal(dataJsText(board.page.state.model), dataJsText(capped));
  assert.ok(Buffer.byteLength(dataJsText(capped)) <= MAX_VM_BYTES);
  assert.deepEqual([board.fetches, board.sources, board.errors], [[], [], []]);
});

for (const key of ['projectAggregation', 'projectHub', 'projectDeepLinks']) {
  test(`${key} rollback while a project is open restores the raw session overview`, () => {
    const board = controller(direct);
    board.click(`[data-project-row="${chat.projectId}"] button`);
    const rollback = projectBoardModel({ ...direct, seq: 2, flags: { ...flags, [key]: false } }, seed.now);
    assert.equal(rollback.projectModel, undefined);
    board.page.receive(rollback);
    board.page.apply();
    assert.ok(board.main.querySelector('.overview'));
    assert.equal(board.main.querySelector('[data-hub]'), null);
    assert.equal(board.page.state.model.sessions.length, seed.sessions.length);
    assert.deepEqual(board.errors, []);
  });
}

test('#office remains a saved preference while hidden and reopens after a flag rollback', () => {
  const board = controller(direct, '#office');
  assert.equal(board.page.state.ui.storedOfficeView, true);
  assert.equal(board.page.state.ui.view, 'home');
  board.ctx.BriefOfficeView = { render() {} };
  board.page.receive({ ...direct, seq: 2, flags: { ...flags, officeHidden: false } });
  board.page.apply();
  assert.equal(board.page.state.ui.view, 'office');
  assert.ok(board.main.querySelector('#office'));
  assert.deepEqual(board.errors, []);
});
