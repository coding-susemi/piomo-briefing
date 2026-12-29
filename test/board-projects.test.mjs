import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync } from 'node:fs';
import { publishBoardProjects } from '../src/board-projects.mjs';
import { planInstanceOf } from '../src/project-registry.mjs';
import { openStore } from '../src/store.mjs';
import { tempDir } from './helpers/temp.mjs';

const now = 1_800_000_000_000;
const pid = n => `prj_0000000${n}-0000-4000-8000-000000000000`;
const first = 'p9b4b80a80f3a';
const second = 'pc6808ad217b6';
const third = 'p56df8867c225';
const fourth = 'p5069d39d0c1c';
const path = 'C:/Work/.omo/plans/Résumé.md';
const alias = 'c:\\WORK\\.omo\\plans\\RÉSUMÉ.MD';
const tasks = n => Array.from({ length: n }, (_, i) => ({ id: String(i + 1) }));
const checked = n => Object.fromEntries(tasks(n).map(t => [t.id, 'x']));
const session = (n, plan) => ({ id: `s${n}`, projectId: pid(n), plan });
const raw = (n, meta) => ({ sid: `s${n}`, meta: { projectId: pid(n), ...meta } });

function fixture(t, count, deletedId) {
  const store = openStore(tempDir(t, 'project-progress-').dir);
  const projects = Array.from({ length: count }, (_, i) => ({
    projectId: pid(i + 1), ownerSessionId: `s${i + 1}`, name: 'shared', deleted: pid(i + 1) === deletedId,
  }));
  store.replace('board-v1/registry.json', {
    schema: 'briefing.registry/1', revision: 0, projects, bindings: [], triage: [], requestIds: [],
  });
  return store;
}

function boardPlan(store, seed, { planSequence, at, boxes }) {
  const sourceHash = seed.repeat(64);
  const identity = { projectId: pid(1), ownerSessionId: 's1', sourceHash };
  const planInstanceId = planInstanceOf({ ...identity, fullPath: path });
  const dir = `board-v1/plans/${planInstanceId}`;
  store.replace(`${dir}/rev-000001.json`, {
    ...identity, planInstanceId, planId: first, rev: 1, planSequence, at,
    source: { planPath: path, planSha256: sourceHash }, normalizedFullPath: path.toLowerCase(),
    plan: { tasks: tasks(10) },
  });
  store.replace(`${dir}/status.json`, { boxes });
  return planInstanceId;
}

test('board > legacy > session yields 20/20, 10/10, 10/16 with no duplicate plans or raw metadata', t => {
  const store = fixture(t, 3);
  boardPlan(store, 'a', { planSequence: 1, at: now, boxes: {} });
  boardPlan(store, 'b', { planSequence: 2, at: now - 2, boxes: {} });
  const winner = boardPlan(store, 'c', { planSequence: 2, at: now - 1, boxes: checked(10) });
  const snap = {
    sessions: [
      raw(1, { planIds: [first], planWrites: { [second]: now }, privateNote: 'exclude-this' }),
      raw(2, { planFiles: { [third]: { planPath: path } } }), raw(3, { planIds: [fourth] }),
      { sid: 'previous', meta: { projectId: null } },
    ],
    plans: [
      { planId: first, status: { boxes: { 1: ' ' } } },
      { planId: second, rev: { ownerSessionId: 'previous', plan: { tasks: tasks(10) } },
        status: { boxes: checked(10), work: { status: 'running', sessionIds: ['exclude-this'] } } },
      { planId: third, status: { bySessionId: 'previous', skeleton: { tasks: tasks(10) }, boxes: checked(10) } },
      { planId: fourth, status: { bySessionId: 'previous', skeleton: { tasks: tasks(16) }, boxes: checked(10) } },
    ],
  };
  const sessions = [
    session(1, { planId: second, ownerSessionId: 's1', tasks: tasks(5) }),
    session(2, { planId: third, ownerSessionId: 's2', tasks: tasks(1) }), session(3),
  ];
  const vm = publishBoardProjects({ sessions }, { ...store, readPlans: assert.fail, readSnapshot: assert.fail }, now, snap);
  const rows = Object.fromEntries(vm.projects.map(r => [r.projectId, [r.progressDisplay, r.counts.plans]]));
  assert.deepEqual(rows, { [pid(1)]: ['20/20', 2], [pid(2)]: ['10/10', 1], [pid(3)]: ['10/16', 1] });
  const json = store.readText(`project-data/${vm.projectCatalogue.key}/detail-${pid(1)}.json`);
  assert.doesNotMatch(json, /exclude-this|planWrites/);
  assert.deepEqual(JSON.parse(json).items[0].plans.map(p => p.planInstanceId), [winner, null]);
});

test('a sequence and clock tie selects the descending board instance ID', t => {
  const store = fixture(t, 1);
  const ids = ['d', 'e'].map(seed => boardPlan(store, seed, { planSequence: 2, at: now, boxes: {} }));
  const vm = publishBoardProjects({}, store, now);
  const detail = JSON.parse(store.readText(`project-data/${vm.projectCatalogue.key}/detail-${pid(1)}.json`));
  assert.deepEqual(detail.items[0].plans.map(p => p.planInstanceId), [ids.sort().at(-1)]);
});

test('corrupt status on an obsolete instance cannot obscure the active revision', t => {
  const store = fixture(t, 1);
  const obsolete = boardPlan(store, 'a', { planSequence: 1, at: now, boxes: {} });
  store.replace(`board-v1/plans/${obsolete}/status.json`, 'not-json');
  boardPlan(store, 'b', { planSequence: 2, at: now, boxes: checked(10) });
  const vm = publishBoardProjects({}, store, now);
  assert.deepEqual(vm.projects.map(r => [r.progressDisplay, r.freshness.errors]), [['10/10', []]]);
});

test('normalized paths suppress aliases but equal legacy IDs at distinct paths remain independent', t => {
  const store = fixture(t, 1);
  boardPlan(store, 'a', { planSequence: 1, at: now, boxes: checked(10) });
  const snap = { plans: [
    { planId: second, rev: { ownerSessionId: 's1', source: { planPath: alias } }, status: { boxes: { 1: ' ' } } },
    { planId: first, rev: { ownerSessionId: 's1', source: { draftPath: 'C:/work/.omo/drafts/Résumé.md' } },
      status: { boxes: { 1: ' ' } } },
  ] };
  const vm = publishBoardProjects({ sessions: [session(1, { planId: second, ownerSessionId: 's1', tasks: tasks(2) })] }, store, now, snap);
  assert.deepEqual(vm.projects.map(r => [r.progressDisplay, r.counts.plans]), [['10/11', 2]]);
});

test('fallback counts done and excludes stopped only for an independently bound owner and project', t => {
  const store = fixture(t, 2);
  const plan = { planId: first, ownerSessionId: 's1', tasks: [{ id: '1', state: 'done' }, { id: '2', state: 'stopped' }] };
  const sessions = [
    session(1, plan), session(2, plan),
    { id: 'another', projectId: pid(1), plan: { ...plan, planId: second, ownerSessionId: 'another', projectId: pid(2) } },
    { id: 'orphan', projectId: pid(1), plan: { ...plan, planId: third, ownerSessionId: 'unbound' } },
    { id: 'unbound', title: 'shared', cwd: 'C:/shared', plan: { ...plan, planId: fourth } },
  ];
  const vm = publishBoardProjects({ sessions }, store, now);
  assert.deepEqual(vm.projects.map(r => [r.projectId, r.progressDisplay, r.counts.plans]),
    [[pid(1), '1/1', 1], [pid(2), '계획 미작성', 0]]);
});

test('foreign revision owners and status writers reject claims; ambiguous sessions and invalid IDs do not bind', t => {
  const store = fixture(t, 2);
  const sessions = [session(1, { planId: first, ownerSessionId: 's1', tasks: tasks(1) }), session(2)];
  const snap = {
    sessions: [raw(1, { planIds: [first, second, 'p123'] }), raw(2), raw(3, { projectId: pid(1), planIds: [third] }),
      raw(3, { projectId: pid(2) })],
    plans: [
      { planId: first, rev: { ownerSessionId: 's2' }, status: { boxes: checked(1) } },
      { planId: second, rev: { ownerSessionId: 's1' }, status: { bySessionId: 's2', boxes: checked(2) } },
      { planId: third, status: { boxes: checked(3) } },
      { planId: 'p123', rev: { ownerSessionId: 's1' }, status: { boxes: checked(4) } },
    ],
  };
  const vm = publishBoardProjects({ sessions }, store, now, snap);
  assert.deepEqual(Object.fromEntries(vm.projects.map(r => [r.projectId, r.progressDisplay])),
    { [pid(1)]: '계획 미작성', [pid(2)]: '1/1' });
});

test('fallback alone cannot reclaim a foreign legacy ID even when session metadata is missing', t => {
  const store = fixture(t, 2);
  const sessions = [session(1, { planId: first, ownerSessionId: 's1', tasks: tasks(1) }), session(2)];
  const snap = { plans: [{ planId: first, status: { bySessionId: 's2', boxes: checked(1) } }] };
  const vm = publishBoardProjects({ sessions }, store, now, snap);
  assert.deepEqual(vm.projects.map(r => r.counts.plans), [0, 0]);
});

for (const [name, other, ownerSessionId, expected] of [
  ['ambiguous legacy claims block both projects and their session copies', { planIds: [third] }, 'old', ['계획 미작성', '계획 미작성']],
  ['a unique claim retains the unbound historical writer', {}, 'old', ['10/10', '계획 미작성']],
  ['a bound revision owner resolves competing claims', { planFiles: { [third]: { planPath: path } } }, 's2', ['계획 미작성', '10/10']],
]) {
  test(name, t => {
    const store = fixture(t, 2);
    const sessions = [session(1, { planId: third, ownerSessionId: 's1', tasks: tasks(1) }), session(2)];
    const snap = {
      sessions: [raw(1, { planWrites: { [third]: now } }), raw(2, other), { sid: 'old', meta: { projectId: null } }],
      plans: [{ planId: third, rev: { ownerSessionId }, status: { bySessionId: 'old', boxes: checked(10) } }],
    };
    const vm = publishBoardProjects({ sessions }, store, now, snap);
    const displays = new Map(vm.projects.map(r => [r.projectId, r.progressDisplay]));
    assert.deepEqual([displays.get(pid(1)), displays.get(pid(2))], expected);
  });
}

test('deleted or unknown bindings disqualify revision owners and status writers', t => {
  const store = fixture(t, 2, pid(2));
  const snap = {
    sessions: [raw(1, { planIds: [first, second, third, fourth] }), raw(2), raw(3)],
    plans: [
      { planId: first, rev: { ownerSessionId: 's2' }, status: { boxes: checked(1) } },
      { planId: second, status: { bySessionId: 's2', boxes: checked(2) } },
      { planId: third, rev: { ownerSessionId: 's3' }, status: { boxes: checked(3) } },
      { planId: fourth, status: { bySessionId: 's3', boxes: checked(4) } },
    ],
  };
  const vm = publishBoardProjects({}, store, now, snap);
  assert.deepEqual(vm.projects.map(r => [r.projectId, r.counts.plans]), [[pid(1), 0]]);
});

test('distinct verified legacy paths resolve colliding IDs across projects', t => {
  const store = fixture(t, 2);
  const draftPath = 'C:/Work/.omo/drafts/Résumé.md';
  const snap = {
    sessions: [raw(1, { planFiles: { [first]: { planPath: path } } }), raw(2, { planFiles: { [first]: { draftPath } } })],
    plans: [
      { planId: first, rev: { source: { planPath: alias } }, status: { boxes: checked(2) } },
      { planId: first, rev: { source: { draftPath } }, status: { boxes: checked(3) } },
    ],
  };
  const vm = publishBoardProjects({}, store, now, snap);
  assert.deepEqual(Object.fromEntries(vm.projects.map(r => [r.projectId, r.progressDisplay])), {
    [pid(1)]: '2/2', [pid(2)]: '3/3',
  });
});

test('prototype-named status boxes count only own marks, including boxes-only tasks', t => {
  const store = fixture(t, 1);
  const boxes = Object.setPrototypeOf({ ['__proto__']: 'x', constructor: 'X' }, { toString: 'x' });
  const snap = { sessions: [raw(1, { planIds: [first] })], plans: [{
    planId: first, status: { boxes, skeleton: { tasks: [{ id: '__proto__' }, { id: 'toString' }] } },
  }] };
  const vm = publishBoardProjects({}, store, now, snap);
  assert.deepEqual(vm.projects.map(r => r.progressDisplay), ['2/3']);
});

for (const failure of ['corrupt legacy JSON', 'corrupt board JSON', 'coverage:false']) {
  test(`${failure} yields 미집계 and an error only on the affected project`, t => {
    const store = fixture(t, 2);
    if (failure === 'corrupt board JSON') {
      const id = boardPlan(store, 'a', { planSequence: 1, at: now, boxes: checked(10) });
      store.replace(`board-v1/plans/${id}/status.json`, 'not-json');
    } else {
      store.replace(`plans/${first}/rev-000001.json`, { ownerSessionId: 's1', plan: { tasks: tasks(1) } });
      store.replace(`plans/${first}/status.json`, failure === 'coverage:false' ? { coverage: false, boxes: checked(1) } : 'not-json');
    }
    const snap = store.readSnapshot(now);
    const vm = publishBoardProjects({ sessions: [session(1), session(2)] }, store, now, snap);
    assert.deepEqual(vm.projects.map(r => [r.projectId, r.progressDisplay, r.freshness.errors.map(e => e.projectId)]),
      [[pid(1), '미집계', [pid(1)]], [pid(2), '계획 미작성', []]]);
    assert.doesNotMatch(JSON.stringify(vm.projects), /not-json/);
  });
}

test('without a registry raw snapshots leave legacy bytes and the store untouched', t => {
  const store = openStore(tempDir(t, 'legacy-progress-').dir);
  const full = { gen: 42, sessions: [session(1)] };
  const before = JSON.stringify(full);
  const vm = publishBoardProjects(full, store, now, { sessions: [raw(1, { planIds: [first] })] });
  assert.equal(JSON.stringify(vm), before);
  assert.deepEqual(readdirSync(store.root), []);
});

test('explicit model injection publishes without a registry and drops the unbounded model', t => {
  const store = openStore(tempDir(t, 'injected-progress-').dir);
  const rows = [{ projectId: pid(1), progressDisplay: '2/3' }];
  const vm = publishBoardProjects({ projectModel: { rows } }, store, now, { plans: [] });
  assert.deepEqual(vm.projects, rows);
  assert.equal(Object.hasOwn(vm, 'projectModel'), false);
});
