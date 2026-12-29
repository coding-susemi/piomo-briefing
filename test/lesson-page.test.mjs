import './helpers/refuse-live-writes.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate as settle } from 'node:timers/promises';
import { makeController } from './fixtures/controller-dom.mjs';
import seed from './fixtures/overhaul-6-projects.json' with { type: 'json' };
import { buildProjectModel } from '../src/project-model.mjs';
import { PAGE_JS } from '../src/render.mjs';

const report = seed.reports.find(r => r.projectId === seed.feedback[0].projectId && r.rev === 2);
const { projectId, reportId } = report;
const { pinId } = seed.feedback[0].pins[0];
const path = `/p/${projectId}/r/${reportId}/v/2/pin/${pinId}`;
const candidate = { candidateId: '10000000-0000-4000-8000-000000000001', projectId, state: 'candidate',
  symptomKey: '검증된 근거', rev: 2, evidenceRef: { reportId, pinId } };
const flags = { projectAggregation: true, projectHub: true, projectDeepLinks: true, officeHidden: true,
  lessonCandidates: true, lessonPromotion: true, lessonRecommendations: true };
const snapshot = { schema: 1, seq: 1, gen: seed.gen, generatedAt: seed.now, flags,
  sessions: seed.sessions, projectModel: buildProjectModel(seed) };
const endpoints = {
  candidates: `/lessons/candidates/${projectId}/0.json`,
  recommendations: `/lessons/recommendations/${projectId}.json`,
  metrics: '/lessons/metrics.json',
  links: '/lessons/links.json'
};

async function board(protocol = 'http:') {
  const replies = new Map([
    [endpoints.candidates, { ok: true, projectId, items: [candidate], promotionEnabled: true, safetyHalted: false }],
    [endpoints.recommendations, { ok: true, status: 'INDEXING' }],
    [endpoints.metrics, { ok: true, cohort: { N: 19, D: 20, rate: 95 }, safety: { halted: false, faults: [] } }],
    [endpoints.links, { ok: true, links: { one: { projectId, path } }, flaggedCards: [] }],
    ['/board/report/' + reportId + '/v/2.json', { ...report, ok: true }],
    ['/memento/state', { ok: true, cards: [{ id: 'one', title: '<img src=x>', status: 'idea', rev: 1 }] }],
    ['/lessons/action', { ok: false, code: 'MEMENTO_UNAVAILABLE' }]
  ]);
  const requests = [], history = [], events = new Map();
  const model = structuredClone(snapshot);
  if (protocol === 'file:') model.lessons = structuredClone(replies.get(endpoints.candidates));
  const env = makeController({ protocol, token: protocol === 'file:' ? null : 'test-board', abort: true,
    modules: PAGE_JS.slice(0, -1).map(file => file.slice(0, -3)), configure(ctx) {
      ctx.localStorage.setItem('omo-briefing.sound', 'off');
      ctx.location.pathname = '/';
      ctx.location.hash = '';
      ctx.addEventListener = (name, listener) => events.set(name, listener);
      ctx.history = {
        get state() { return history.at(-1)?.state; },
        replaceState(state) { history.splice(-1, 1, { state, path: ctx.location.pathname }); },
        pushState(state, _, path) { history.push({ state, path }); ctx.location.pathname = path; },
        back() {
          history.pop();
          ctx.location.pathname = history.at(-1).path;
          events.get('popstate')({ state: this.state });
        }
      };
      ctx.fetch = async (url, opts) => {
        requests.push({ url, ...opts });
        const value = url === '/data.json' ? model : replies.get(url);
        return { ok: !!value, status: value ? 200 : 404, json: async () => structuredClone(value) };
      };
    } });
  if (protocol === 'file:') env.page.receive(model);
  await settle();
  const query = selector => env.app.querySelector(selector);
  const click = async selector => {
    const node = query(selector);
    assert.ok(node, `${selector}: ${JSON.stringify(env.errors)}`);
    env.fire(node, 'click');
    await settle();
    assert.deepEqual(env.errors, []);
  };
  await click(`[data-project-row="${projectId}"] button`);
  assert.equal(requests.filter(r => r.url.startsWith('/lessons/')).length, 0);
  await click('[data-hub-tab="knowledge"]');
  return { ...env, requests, replies, click, query, model };
}

test('Knowledge mounts lazily, opens the canonical pin, and posts only a token-guarded owner action', async () => {
  const b = await board();
  const requests = b.requests.filter(r => r.url.startsWith('/lessons/'));
  assert.deepEqual(requests.map(r => r.url), Object.values(endpoints));
  assert.ok(requests.every(r => r.method === 'GET' && r.headers['X-Board-Token'] === 'test-board'));
  assert.match(b.query('.lesson-inbox').textContent, /색인 중.*검증된 근거.*95% · 충족/);
  await b.click('.lesson-inbox .li-source');
  assert.equal(b.ctx.location.pathname, path);
  assert.equal(b.page.state.ui.focusPinId, pinId);
  b.ctx.history.back();
  await settle();
  assert.equal(b.page.state.ui.hubTab, 'knowledge');
  await b.click('[data-act="prepare_capture"]');
  const writes = b.requests.filter(r => r.method === 'POST');
  assert.equal(writes.length, 1);
  assert.equal(writes[0].url, '/lessons/action');
  assert.equal(writes[0].headers['X-Board-Token'], 'test-board');
  assert.deepEqual(JSON.parse(writes[0].body), { action: 'prepare_capture', projectId, candidateId: candidate.candidateId });
  assert.match(b.query('.lesson-inbox').textContent, /읽기 전용/);
  assert.equal(b.query('[data-act="prepare_capture"]').disabled, true);
});

test('Knowledge retraction reloads current safety, and rollback retains read-only evidence without action calls', async () => {
  const b = await board();
  b.replies.get(endpoints.metrics).safety = { halted: true, faults: [{ kind: 'retraction_fault' }] };
  b.replies.set(endpoints.recommendations, { status: 'EMPTY' });
  b.sources[0].emit('lesson_retracted', {});
  await settle();
  assert.match(b.query('.li-stop').textContent, /등록 중단.*철회 처리 오류/);
  assert.equal(b.query('[data-act="prepare_capture"]').disabled, true);
  b.replies.get(endpoints.metrics).safety = { halted: false, faults: [] };
  const rolledBack = { ...flags, lessonCandidates: false, lessonPromotion: false, lessonRecommendations: false };
  b.page.receive({ ...b.model, seq: 2, flags: rolledBack });
  b.page.apply();
  await settle();
  assert.match(b.query('.lesson-inbox').textContent, /후보 수집이 꺼져.*추천 기능이 꺼져.*검증된 근거/);
  assert.equal(b.query('[data-act="prepare_capture"]').disabled, true);
  assert.equal(b.requests.some(r => r.method === 'POST'), false);
});

test('Memento backlinks restore the open card on Back and reload only links on retraction', async () => {
  const b = await board();
  await b.click('#rail [data-key="memento"]');
  assert.equal(b.query('.li-backlink a').href, path);
  assert.equal(b.query('.mcards-card-title').textContent, '<img src=x>');
  assert.equal(b.query('.mcards-card-title img'), null);
  await b.click('.mcards-expand');
  await b.click('.li-backlink a');
  assert.equal(b.page.state.ui.focusPinId, pinId);
  b.ctx.history.back();
  await settle();
  assert.equal(b.page.state.ui.view, 'memento');
  assert.equal(b.query('.mcards-expand').ariaExpanded, 'true');
  assert.equal(b.document.activeElement, b.query('.li-backlink a'));
  const start = b.requests.length;
  b.replies.get(endpoints.links).flaggedCards.push({ cardId: 'one', path });
  b.sources[0].emit('lesson_retracted', {});
  await settle();
  assert.deepEqual(b.requests.slice(start).map(r => r.url), [endpoints.links]);
  assert.match(b.query('.li-backlink').textContent, /철회됨 · 소유자 확인 필요/);
  assert.equal(b.requests.some(r => r.method === 'POST'), false);
});

test('file Knowledge and Memento never fetch; snapshot candidates remain read-only', async () => {
  const b = await board('file:');
  assert.equal(b.query('[data-act="prepare_capture"]').disabled, true);
  await b.click('.lesson-inbox .li-source');
  assert.equal(b.page.state.ui.focusPinId, pinId);
  await b.click('#rail [data-key="memento"]');
  assert.ok(b.query('#memento-cards'));
  assert.deepEqual(b.requests, []);
  assert.deepEqual(b.sources, []);
});
