// allow: SIZE_OK — the assigned single-file regression suite covers the full direction model.
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { readDirectionSourcesSync } from '../src/direction-sources.mjs';
import {
  buildDirectionModel, directionId, directionVersion, normalizeProjectKey, searchArchive, trackKey,
} from '../src/direction-model.mjs';
import { makeDirectionSources } from './helpers/direction-sources.mjs';
import { tempDir } from './helpers/temp.mjs';

const now = 1798582115000;
const day = 86400000;
const a = 'prj_11111111-1111-4111-8111-111111111111';
const b = 'prj_22222222-2222-4222-8222-222222222222';
const registry = { projects: [{ projectId: a, name: '첫째' }, { projectId: b, name: '둘째' }] };
const session = (sid, meta = {}, brief = {}) => ({ sid, meta, briefs: [{ seq: 7, data: { at: now, brief } }] });
const decision = (id, extra = {}) => ({ id, question: `Q${id}`, sessionId: 's', createdAt: now, ...extra });
const sources = (queue, lanes = []) => makeDirectionSources(queue, lanes);
const emptySources = makeDirectionSources();
const build = (input) => buildDirectionModel({ now, registry, sources: emptySources, ...input });
const titles = rows => rows.map(r => r.title).sort();
const approved = 'completed_plan_okay_awaiting_execute';

test('queue secrets cannot echo through briefing inbox, conversations, archive or search', t => {
  const { dir } = tempDir(t, 'brief-direction-privacy-');
  writeFileSync(join(dir, 'work-queue.json'), JSON.stringify({
    s25Installs: [{ serial: 'ＦakeUnitXYZ' }, { serial: 7654321 }],
  }));
  const echo = 'Checked fakeUNIT\u200bxyz';
  const brief = { title: echo, headline: echo, next: 'Test 7654321', changes: [{ text: echo }], done: [{ text: '7654321' }] };
  const snapshot = { sessions: [session('s', { projectId: a }, { ...brief, status: 'done' }), session('current', { projectId: a }, brief)] };
  const model = build({ snapshot, sources: readDirectionSourcesSync({ doriStateDir: dir }) });
  const hidden = '[REDACTED]';
  for (const rows of [model.inbox.tier3, model.archive]) {
    assert.deepEqual(rows.map(row => [row.title, row.summary]), [[hidden, hidden]]);
  }
  const [project] = model.projects;
  assert.deepEqual([project.summary.current, project.summary.next], [hidden, hidden]);
  for (const view of project.sessions) {
    assert.equal(view.title, hidden);
    assert.deepEqual(view.blocks.map(block => block.text), [hidden, hidden]);
  }
  assert.deepEqual(searchArchive(model.index, { q: 'fakeunitxyz' }), []);
  assert.doesNotMatch(JSON.stringify(model), /fakeunit|7654321/i);
});

test('canonical hashes ignore field order, but only versions ignore polling and local flags', () => {
  const seed = { key: 'lane', rev: 1 };
  assert.match(directionId(seed), /^dh_[a-f0-9]{32}$/);
  assert.match(trackKey(seed), /^trk_[a-f0-9]{32}$/);
  assert.match(directionVersion(seed), /^[a-f0-9]{64}$/);
  assert.equal(directionId(seed), directionId({ rev: 1, key: 'lane' }));
  assert.equal(directionVersion(seed), directionVersion({ rev: 1, key: 'lane', ageMs: 500, polledAt: now, bookmarked: true, ack: true }));
  assert.notEqual(directionVersion(seed), directionVersion({ ...seed, rev: 2 }));
});

test('rank wins over zombie queue; only activeLanes proves active even for terminal conflict', () => {
  const { tracks } = build({ sources: sources({
    activeLanes: [{ key: 'live', status: 'done' }],
    completedLanes: [{ key: 'closed', title: 'winner' }, { key: 'live' }],
    recentCompleted: [{ key: 'closed', title: 'ignored' }, { key: 'recent' }],
    completedRecent: [{ key: 'recent' }, { key: 'recent2' }],
    queue: ['closed', 'file', 'tail', 'zombie'].map(key => ({ key, status: 'running' }))
      .concat({ key: 'unknown', status: 'incomplete' }),
  }, [{ key: 'file', status: 'completed_and_pushed', reports: [{ state: 'running' }] },
    { key: 'tail', report: '', reports: [{ state: 'done', at: now }] }]) });
  assert.deepEqual(Object.fromEntries(tracks.map(t => [t.laneKey, [t.rank, t.status]])), {
    live: [0, 'active'], closed: [1, 'completed'], recent: [2, 'completed'], recent2: [3, 'completed'],
    file: [4, 'completed'], tail: [5, 'completed'], zombie: [6, 'unverified'], unknown: [6, 'unverified'],
  });
  assert.equal(tracks.find(t => t.laneKey === 'live').conflict, true);
  assert.equal(tracks.find(t => t.laneKey === 'closed').title, 'winner');
});

test('missing, malformed or unreliable active coverage cannot promote running queue entries', () => {
  for (const [queue, activeLanes] of [['ok', undefined], ['ok', {}], ['partial', [{ key: 'z' }]], ['error', []]]) {
    const model = build({ sources: { coverage: { queue }, queue: { activeLanes, queue: [{ key: 'z', status: 'running' }] } } });
    assert.equal(model.coverage.active, 'unknown');
    assert.equal(model.tracks[0].status, 'unverified');
  }
});

test('approved planning emits distinct result and execution action; independent completions survive deduplication', () => {
  const run = { key: 'p', title: 'plan', status: approved, closedAt: now };
  const { inbox } = build({ sources: sources({ queue: [run], completedLanes: [run,
    { key: 'p', closedAt: now - 1, revision: 1 }, { key: 'p', closedAt: now - 1, revision: 2 }] }) });
  assert.equal(inbox.tier2.length, 1);
  assert.equal(inbox.tier3.length, 3);
  assert.equal(new Set([...inbox.tier2, ...inbox.tier3].map(x => x.id)).size, 4);
});

test('pending requests require owner intervention, not an already installed device or automated task', () => {
  const { inbox } = build({ sources: sources({
    pendingActions: [{ title: 'approve', requiresOwner: true }, { title: 'build', requiresOwner: false }],
    queue: [{ key: 'owner', title: 'choose', status: 'awaiting_owner' }],
    s25Installs: [{ title: 'test', status: 'pending' }, { title: 'finished', status: 'installed' }],
  }) });
  assert.deepEqual(titles(inbox.tier1), ['approve', 'choose', 'test']);
});

test('next up normalizes actionable follow-ups, owner memos and first eligible ordered step', () => {
  const queue = {
    deferredMemos: [{ summary: 'unsigned' }, { key: 'x', summary: 'hold', status: 'deferred' },
      { id: 'y', items: ['다시 확인', '공유'] }, { summary: 'done', status: 'closed' }],
    completedLanes: [{ key: 'first', nextAction: 'QA' }, { key: 'second', followUp: 'release' }],
    savedRoadmaps: [{ title: 'roadmap' }], orderedRoadmap: [{ name: 'done', lanes: ['first'] }, { name: 'step' }, { name: 'later' }],
    pendingAfterRestart: [{ task: 'restart', status: 'awaiting_owner' }, { task: 'auto', status: 'running' }],
    ownerNotes: [{ note: 'irrelevant' }, { orderedFollowups: ['note'] }],
  };
  const { inbox } = build({ sources: sources(queue), ownerState: { memos: [{ text: 'owner', status: 'active' }, { text: 'inactive', status: 'deleted' }] } });
  assert.deepEqual(titles(inbox.tier2), ['QA', 'hold', 'note', 'owner', 'release', 'restart', 'roadmap', 'step', 'unsigned', '다시 확인'].sort());
  assert.match(inbox.tier2.find(x => x.title === '다시 확인').summary, /공유/);
  const reordered = build({ sources: sources({ deferredMemos: queue.deferredMemos.toReversed() }) });
  assert.equal(reordered.inbox.tier2.find(x => x.title === 'unsigned').id, inbox.tier2.find(x => x.title === 'unsigned').id);
});

test('numeric answers and closures close; claims and corrupt records lock; annotations never close', () => {
  const snapshot = {
    sessions: [session('s')], decisions: [1, 2, 3, 4, 5, 6].map(id => decision(id, { blocks: id === 3 })),
    answers: [{ id: 1, text: 'yes' }, { kind: 'annotation', id: 3, text: 'not an answer' }],
    closures: [{ id: 2, reason: 'held' }], claims: [{ id: 4 }],
    readErrors: [{ rel: 'decision-closures/000005.json' }, { rel: 'answers/000006.json' }],
  };
  const { tier1 } = build({ snapshot }).inbox;
  assert.deepEqual(tier1.map(x => [x.decisionId, x.mutable]).sort(), [[3, true], [4, false], [5, false], [6, false]]);
  const item = tier1.find(x => x.decisionId === 3);
  const deferred = build({ snapshot, ownerState: { items: { [item.id]: { version: item.version, deferred: true } } } });
  assert.equal(deferred.inbox.tier1.find(x => x.id === item.id).blocking, true);
});

test('plan snapshots and backed questions are reconciled per project, instance and qid', () => {
  const plan = (projectId, planInstanceId) => ({ planId: 'p', planInstanceId, rev: { projectId,
    plan: { questions: [{ id: 'Q', text: 'question', state: 'open' }] } } });
  const snapshot = { sessions: [session('s', { projectId: a })], plans: [plan(a, 'one'), plan(b, 'one'), plan(a, 'two')],
    decisions: [decision(7, { projectId: a, source: 'plan', planId: 'p', planInstanceId: 'one', qid: 'Q',
      options: { A: { text: 'no' }, B: { text: 'yes' } } })] };
  assert.equal(build({ snapshot }).inbox.tier1.length, 3);
  const remaining = build({ snapshot: { ...snapshot, answers: [{ id: 7, option: 'B' }] } });
  assert.deepEqual(remaining.inbox.tier1.map(x => x.projectKey).sort(), [a, b]);
});

test('mirror and timeout siblings share one request, later reliable work supersedes nonblocking timeouts only', () => {
  const timeout = { source: 'question-timeout', requestId: 'request', createdAt: now - 20 };
  const snapshot = { sessions: [session('s'), session('other')], mirror: [{ sid: 's', data: { open: false,
    unconverted: [{ requestId: 'request', questions: [{ question: 'original' }], required: true }] } }],
    decisions: [decision(1, timeout), decision(2, { ...timeout, blocks: true }), decision(3, { ...timeout, sessionId: 'other' })] };
  const { tier1 } = build({ snapshot }).inbox;
  assert.deepEqual(tier1.map(x => [x.sessionId, x.title, x.blocking]), [['s', 'original', true]]);
});

test('equal brief times and same-request siblings are not independent completion proof', () => {
  const timeout = { source: 'question-timeout', requestId: 'r' };
  const snapshot = { sessions: [session('s', {}, { status: 'done' })], decisions: [decision(1, timeout), decision(2, timeout)] };
  assert.equal(build({ snapshot }).inbox.tier1.length, 1);
});

test('registry wins, unauthorized and invalid bindings cannot fall through, cwd grouping never uses a leaf', () => {
  const sessions = [session('one', { cwd: 'C:\\X\\데모\\' }), session('two', { cwd: 'c:/x/데모'.normalize('NFD') }),
    session('three', { cwd: 'D:/x/데모' }), session('bound', { projectId: a, cwd: 'D:/x/데모' }),
    session('deny', { projectId: b, cwd: 'C:/x/데모' }), session('invalid', { projectId: 'bad', cwd: 'C:/x/데모' }),
    session('alias', { laneKey: 'first' }), session('relative', { cwd: '데모' })];
  const { projects } = build({ snapshot: { sessions }, registry: { ...registry, laneAliases: { first: a } }, canReadProject: key => key !== b });
  assert.deepEqual(projects.map(p => p.sessions.map(s => s.sessionId).sort().join()).sort(), ['alias,bound,three', 'one,two', 'relative']);
  assert.notEqual(normalizeProjectKey('C:/'), normalizeProjectKey('C:'));
});

test('noise leaves original block offsets and cannot masquerade as confirmed direction', () => {
  const brief = { recommend: 'agent suggestion', next: 'check', changes: [{ type: 'tool_call', text: 'rawTool' }, { text: 'real' }],
    done: [{ text: '{"jsonrpc":"2.0","method":"private"}' }, { type: 'worker_heartbeat', text: 'rawBeat' }, { text: 'ok' }] };
  const snapshot = { sessions: [session('s', {}, brief)], decisions: [decision(1, { recommend: 'agent' })] };
  const [project] = build({ snapshot }).projects;
  assert.equal(project.summary.direction, '확인된 내용 없음');
  assert.equal(project.summary.next, 'check');
  assert.deepEqual(project.sessions[0].blocks.map(x => x.block), ['change/7/1', 'done/7/2']);
  assert.equal(project.sessions[0].noise.count, 3);
  assert.doesNotMatch(JSON.stringify(project), /rawTool|private|rawBeat/);
  assert.equal(build({ snapshot: { ...snapshot, answers: [{ id: 1, text: 'owner choice' }] } }).projects[0].summary.direction, 'owner choice');
});

const report = rev => ({ projectId: a, reportId: '11111111-1111-4111-8111-111111111111', rev, at: now, sourceSessionId: 's',
  sourceReportId: 'demo', payload: { id: 'demo', title: 'report', images: [{ path: 'private.png' },
    { sha: 'a'.repeat(64), ext: 'png' }, { private: true, sha: 'b'.repeat(64) }], markdown: '![x](private.md)' } });
test('committed head replaces completion, only public image fields preview, and a new revision is unread', () => {
  const snapshot = { sessions: [session('s', { projectId: a }, { status: 'done' })] };
  const first = build({ snapshot, committedReports: [report(1)] }).inbox.tier3[0];
  assert.deepEqual(first.previews, [{ block: 'rep/demo/img/1', src: `assets/${'a'.repeat(64)}.png` }]);
  const ownerState = { items: { [first.id]: { ack: true, version: first.version } } };
  assert.equal(build({ snapshot, committedReports: [report(1)], ownerState }).inbox.tier3[0].unread, false);
  const model = build({ snapshot, committedReports: [report(1), report(2)], ownerState });
  assert.deepEqual(model.inbox.tier3.map(x => [x.rev, x.unread]), [[2, true]]);
  assert.deepEqual(model.archive.map(x => x.rev).sort(), [1, 2]);
  assert.doesNotMatch(JSON.stringify(model), /private|bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb/);
});

test('seven days inclusive, unknown and skewed times last, only newest 50 surfaced, validated commits only', () => {
  const rows = [null, now + 120000, now - 7 * day - 1, now - 7 * day, now + 60000].map((closedAt, i) =>
    ({ key: `k${i}`, closedAt, commit: i === 3 ? 'abc1234' : 'junk' }));
  const { inbox, archive } = build({ sources: sources({ completedLanes: rows }) });
  assert.deepEqual(inbox.tier3.map(x => [x.laneKey, x.commit]), [['k4', null], ['k3', 'abc1234']]);
  assert.deepEqual(archive.slice(-2).map(r => r.laneKey).sort(), ['k0', 'k1']);
  const many = build({ sources: sources({ completedLanes: Array.from({ length: 60 }, (_, i) => ({ key: `l${i}`, at: now - i })) }) });
  assert.equal(many.inbox.tier3.at(-1).at, now - 49);
  assert.equal(many.archive.length, 60);
});

test('authorization denies before any projection, including archive search, even with a truthy non-boolean', () => {
  const input = { snapshot: { sessions: [session('s')], decisions: [decision(1)] }, committedReports: [report(1)],
    sources: sources({ completedLanes: [{ key: 'secret', at: now, nextAction: 'private' }] }) };
  for (const canReadProject of [() => false, () => 1, null]) {
    const model = build({ ...input, canReadProject });
    assert.deepEqual([model.tracks, model.projects, model.archive, searchArchive(model.index, {})], [[], [], [], []]);
    assert.equal(Object.values(model.counts).reduce((sum, count) => sum + count, 0), 0);
  }
});

test('archive category precedence and normalized AND search use only sanitized display fields', () => {
  const rows = ['보류 디자인 리서치 계획', '디자인 NotebookLM 계획', '리서치 계획', '로드맵', '구현'].map((title, i) =>
    ({ key: `l${i}`, projectId: i === 2 ? b : a, title: `${title} 배\u200b달 보관함 Ｓearch`, closedAt: now - i * 10 * day,
      summary: 'password=private', raw: 'hidden' }));
  const input = { sources: sources({ completedLanes: rows }) };
  const id = build(input).archive[1].id;
  const { index } = build({ ...input, ownerState: { items: { [id]: { bookmarked: true } } } });
  const find = params => searchArchive(index, params).map(x => x.category);
  assert.deepEqual(find({ q: '배달 보관함 SEAR' }), ['deferred', 'design', 'research', 'plan', 'implementation']);
  assert.deepEqual(find({ q: '배달 SEARCH', category: 'research', projectKey: b }), ['research']);
  assert.deepEqual(find({ dateRange: '7d' }), ['deferred']);
  assert.deepEqual(find({ dateRange: '30d', bookmarked: true }), ['design']);
  assert.deepEqual(find({ dateRange: 'older' }), ['implementation']);
  for (const q of ['private', 'hidden', '보관함 missing', '배'.repeat(101), '배 '.repeat(9)]) assert.deepEqual(find({ q }), []);
});

test('building and searching never reorder or modify the source, snapshot, reports, registry or owner records', () => {
  const input = { registry, snapshot: { sessions: [session('s')], decisions: [decision(2), decision(1)] }, ownerState: { items: {} },
    committedReports: [report(1), report(2)], sources: sources({ activeLanes: [{ key: 'live' }] }, [{ key: 'x', reports: [{ text: 'ok' }] }]) };
  const before = structuredClone(input);
  const model = build(input);
  searchArchive(model.index, { q: 'report' });
  assert.deepEqual(input, before);
});

test('matching-version ack and defer expire when display semantics change under the same identity', () => {
  const run = { key: 'lane', at: now, summary: 'initial' };
  const result = row => sources({ completedLanes: [row] });
  const [first] = build({ sources: result(run) }).inbox.tier3;
  const items = { [first.id]: { version: first.version, ack: true, deferred: true } };
  assert.deepEqual(build({ sources: result(run), ownerState: { items } }).inbox.tier3, []);
  const [changed] = build({ sources: result({ ...run, summary: 'revised' }), ownerState: { items } }).inbox.tier3;
  assert.deepEqual([changed.id, changed.unread], [first.id, true]);
});

test('invalid closure and answer bodies cannot silently hide an owner decision', () => {
  const snapshot = { sessions: [session('s')], decisions: [decision(1), decision(2)],
    closures: [{ id: 1, reason: null }], answers: [{ id: 2, text: {} }] };
  assert.deepEqual(build({ snapshot }).inbox.tier1.map(x => [x.decisionId, x.mutable]).sort(), [[1, false], [2, false]]);
});

test('stale binding incarnation cannot override permissions; ambiguous cwd does not choose either registry id', () => {
  const cwd = 'C:/work/shared';
  const bound = { projects: registry.projects.map(p => ({ ...p, cwd })),
    bindings: [{ assigneeSessionId: 'stale', incarnationId: 'old', projectId: a }] };
  const snapshot = { sessions: [session('stale', { cwd, incarnationId: 'new' }), session('plain', { cwd })] };
  const { projects } = build({ registry: bound, snapshot });
  assert.deepEqual(projects.flatMap(p => p.sessions.map(s => s.sessionId)), ['plain']);
  assert.equal([a, b].includes(projects[0].projectKey), false);
});

test('owner-only notes and deferred status take precedence over design content in the archive', () => {
  const queue = { deferredMemos: [{ title: '디자인 시안', status: 'deferred' }], ownerDecisions: [{ projectId: a, choice: 'blue' }] };
  const result = build({ sources: sources(queue), snapshot: { sessions: [session('s', { projectId: a })] } });
  assert.equal(result.projects[0].summary.direction, 'blue');
  assert.equal(result.archive[0].category, 'deferred');
});

test('search boundaries count code points and verify contiguous matches after gram intersection', () => {
  const title = '🧭'.repeat(100);
  const { index } = build({ sources: sources({ completedLanes: [{ key: 'x', title, summary: 'abc bcd 보관 관함' }] }) });
  assert.deepEqual(titles(searchArchive(index, { q: title })), [title]);
  for (const q of [title + '🧭', 'abcd', '보관함']) assert.deepEqual(searchArchive(index, { q }), []);
});

test('discarded work is archived, not promoted; denied roadmaps cannot crowd out authorized next steps', () => {
  const { archive, inbox } = build({ canReadProject: key => key === a, sources: sources({
    queue: [{ key: 'old', projectId: a, title: '디자인', status: 'discarded', at: now }],
    orderedRoadmap: [{ projectId: b, title: 'private' }, { projectId: a, title: 'allowed' }],
  }) });
  assert.deepEqual(titles(inbox.tier2), ['allowed']);
  assert.deepEqual(inbox.tier3, []);
  assert.deepEqual(archive.filter(r => r.category === 'deferred').map(r => r.title), ['디자인']);
});

test('two runs with equal closing timestamps but different starts retain separate results', () => {
  const completedLanes = [1, 2].map(i => ({ key: 'repeat', startedAt: now - i, closedAt: now }));
  const { inbox } = build({ sources: sources({ completedLanes }) });
  assert.equal(inbox.tier3.length, 2);
});

test('a lane key reused across projects neither relabels denied rows nor merges authorized projects', () => {
  const queue = { activeLanes: [{ key: 'same', project: a, title: 'active A' }],
    completedLanes: [{ key: 'same', project: b, closedAt: now, title: 'DENIED', nextAction: 'DENIED action' }] };
  const input = { sources: sources(queue) };
  const onlyA = build({ ...input, canReadProject: key => key === a });
  assert.deepEqual(onlyA.tracks.map(t => [t.projectKey, t.title]), [[a, 'active A']]);
  assert.deepEqual(onlyA.inbox, { tier1: [], tier2: [], tier3: [] });
  assert.equal(onlyA.counts.archive, 0);
  assert.deepEqual(searchArchive(onlyA.index, { q: 'denied' }), []);
  const both = build(input);
  assert.deepEqual(both.tracks.map(t => [t.projectKey, t.status]), [[a, 'active'], [b, 'completed']]);
  assert.deepEqual(both.archive.map(e => [e.projectKey, e.title]), [[b, 'DENIED']]);
  const onlyB = build({ ...input, canReadProject: key => key === b });
  assert.deepEqual(onlyB.inbox.tier2.map(e => e.projectKey), [b]);
});

test('higher-ranked older completion does not suppress a newer approved planning run', () => {
  const queue = { activeLanes: [], completedLanes: [{ key: 'p', closedAt: now - 2000 }],
    queue: [{ key: 'p', status: approved, closedAt: now }] };
  const { inbox } = build({ sources: sources(queue) });
  assert.deepEqual(inbox.tier2.map(e => [e.laneKey, e.at]), [['p', now]]);
  assert.deepEqual(inbox.tier3.map(e => [e.kind, e.at]), [['plan', now], ['completion', now - 2000]]);
});

test('bogus closure and array answer keep blocking decisions visible and immutable', () => {
  const snapshot = { sessions: [session('s')], decisions: [1, 2].map(id => decision(id, { blocks: true })),
    closures: [{ id: 1, reason: 'bogus' }], answers: [{ id: 2, values: [] }] };
  assert.deepEqual(build({ snapshot }).inbox.tier1.map(d => [d.decisionId, d.blocking, d.mutable]).sort(),
    [[1, true, false], [2, true, false]]);
});

test('only valid field, text, option and closure shapes resolve corresponding decisions', () => {
  const fields = [{ id: 'color', kind: 'text', label: 'Color', maxLen: 40 }];
  const decisions = Array.from({ length: 12 }, (_, i) => decision(i + 1, i < 3 ? { fields } : { options: { A: { text: 'yes' } } }));
  const snapshot = { sessions: [session('s')], decisions, answers: [
    { id: 1, values: { color: 'blue' } }, { id: 2, values: {} }, { id: 3, values: { color: 9 } },
    { id: 4, option: 'A' }, { id: 5, option: 'C' }, { id: 6, option: 'A', text: 'no' }, { id: 7, text: 'yes' },
    { id: 8, text: '\0' }], closures: ['withdrawn', 'held', 'superseded', 'answered'].map((reason, i) => ({ id: i + 9, reason, answer: 'ok' })) };
  assert.deepEqual(build({ snapshot }).inbox.tier1.map(d => [d.decisionId, d.mutable]).sort(),
    [[2, false], [3, false], [5, false], [6, false], [8, false]]);
});

test('an open required mirror survives its only timeout being superseded by a reliable brief', () => {
  const snapshot = { sessions: [session('s')], mirror: [{ sid: 's', data: { open: true, requests: [
    { required: true, requestId: 'r', questions: [{ question: 'required' }], at: now - 10 }] } }],
    decisions: [decision(1, { source: 'question-timeout', requestId: 'r', blocks: false, createdAt: now - 1 })] };
  assert.deepEqual(build({ snapshot }).inbox.tier1.map(d => [d.title, d.blocking, d.decisionId]), [['required', true, undefined]]);
});

test('missing private denySet fails closed across inbox, tracks, archive, projects and search', () => {
  const secret = 'SYNTHETIC_UNIT_9911';
  const brief = {
    status: 'done', title: `Brief ${secret}`, headline: `Headline ${secret}`, next: `Next ${secret}`,
    changes: [{ text: `Change ${secret}` }], done: [{ text: `Done ${secret}` }],
  };
  const snapshot = {
    sessions: [session('s', { projectId: a, title: `Meta ${secret}` }, brief)],
    decisions: [decision(1, { question: `Decide ${secret}` })],
  };
  const committedReports = [{
    projectId: a, reportId: '11111111-1111-4111-8111-111111111111', rev: 1, at: now,
    sourceSessionId: 'other', sourceReportId: 'demo',
    payload: { title: `Report ${secret}`, summary: `Summary ${secret}`, images: [{ sha: 'a'.repeat(64), ext: 'png' }] },
  }];
  const ownerState = { memos: [{ key: 'm1', projectId: a, text: `Memo ${secret}`, status: 'active' }] };
  const plainSources = {
    coverage: { queue: 'ok', lanes: 'ok' },
    queue: {
      activeLanes: [{ key: 'lane-a', projectId: a, title: `Track ${secret}`, summary: `TrackSum ${secret}` }],
      completedLanes: [{ key: 'lane-b', projectId: a, title: `Done ${secret}`, closedAt: now, commit: 'abcdef123456' }],
      ownerDecisions: [{ key: 'od1', projectId: a, choice: `Choice ${secret}`, decidedAt: now }],
      ownerNotes: [{ key: 'on1', projectId: a, orderedFollowups: [`Note ${secret}`] }],
    },
    lanes: new Map([['lane-a', { key: 'lane-a', projectId: a, report: `LaneReport ${secret}`, reports: [] }]]),
  };
  for (const untrusted of [undefined, {}, plainSources]) {
    const model = buildDirectionModel({ now, registry, snapshot, committedReports, ownerState, sources: untrusted });
    assert.equal(model.readOnly, true);
    assert.doesNotMatch(JSON.stringify(model), new RegExp(secret, 'i'));
    assert.deepEqual(searchArchive(model.index, { q: secret }), []);
    for (const row of [...model.inbox.tier1, ...model.inbox.tier2, ...model.inbox.tier3, ...model.archive]) {
      assert.equal(row.title, '[REDACTED]');
      if (row.summary) assert.equal(row.summary, '[REDACTED]');
      assert.equal(row.commit ?? null, null);
      if (row.previews) assert.deepEqual(row.previews, []);
    }
    for (const track of model.tracks) {
      assert.equal(track.title, '[REDACTED]');
      if (track.summary) assert.equal(track.summary, '[REDACTED]');
    }
    for (const project of model.projects) {
      assert.equal(project.title, '[REDACTED]');
      for (const view of project.sessions) {
        assert.equal(view.title, '[REDACTED]');
        assert.ok(view.blocks.every(block => block.text === '[REDACTED]'));
      }
    }
  }
});

test('degraded queue or lane deny coverage suppresses free text while preserving exact coverage status', t => {
  const secret = 'SYNTHETIC_UNIT_9922';
  const snapshot = {
    sessions: [session('s', { projectId: a }, { status: 'done', title: `Title ${secret}`, headline: `Head ${secret}` })],
    decisions: [decision(1, { question: `Question ${secret}` })],
  };
  const ownerState = { memos: [{ key: 'm1', projectId: a, text: `Memo ${secret}`, status: 'active' }] };
  const cases = [
    {
      name: 'corrupt work-queue.json',
      make: () => {
        const { dir } = tempDir(t, 'brief-model-corrupt-q-');
        mkdirSync(join(dir, 'lanes'));
        writeFileSync(join(dir, 'work-queue.json'), '{"broken":');
        return readDirectionSourcesSync({ doriStateDir: dir });
      },
      expected: { queue: 'error', lanes: 'ok', active: 'unknown' },
    },
    {
      name: 'partial work-queue.json group',
      make: () => {
        const { dir } = tempDir(t, 'brief-model-partial-q-');
        mkdirSync(join(dir, 'lanes'));
        writeFileSync(join(dir, 'work-queue.json'), JSON.stringify({ activeLanes: 'bad' }));
        return readDirectionSourcesSync({ doriStateDir: dir });
      },
      expected: { queue: 'partial', lanes: 'ok', active: 'unknown' },
    },
    {
      name: 'missing doriStateDir',
      make: () => readDirectionSourcesSync({ doriStateDir: join(tempDir(t, 'brief-model-missing-').dir, 'absent') }),
      expected: { queue: 'missing', lanes: 'missing', active: 'unknown' },
    },
    {
      name: 'corrupt lane metadata JSON',
      make: () => {
        const { dir } = tempDir(t, 'brief-model-corrupt-lane-');
        mkdirSync(join(dir, 'lanes'));
        writeFileSync(join(dir, 'work-queue.json'), JSON.stringify({ activeLanes: [] }));
        writeFileSync(join(dir, 'lanes', 'bad.json'), '{"broken":');
        return readDirectionSourcesSync({ doriStateDir: dir });
      },
      expected: { queue: 'ok', lanes: 'partial', active: 'ok' },
    },
    {
      name: 'unreadable queue coverage fixture',
      make: () => ({ coverage: { queue: 'unreadable', lanes: 'ok' }, queue: {} }),
      expected: { queue: 'unreadable', lanes: 'ok', active: 'unknown' },
    },
  ];
  for (const { name, make, expected } of cases) {
    const model = buildDirectionModel({ now, registry, snapshot, ownerState, sources: make() });
    assert.deepEqual(model.coverage, expected, name);
    assert.equal(model.readOnly, true, name);
    assert.doesNotMatch(JSON.stringify(model), new RegExp(secret, 'i'), name);
    assert.deepEqual(searchArchive(model.index, { q: secret }), [], name);
    assert.ok(model.inbox.tier1.every(r => r.title === '[REDACTED]'), name);
    assert.ok(model.inbox.tier2.every(r => r.title === '[REDACTED]'), name);
    assert.ok(model.inbox.tier3.every(r => r.title === '[REDACTED]' && r.summary === '[REDACTED]'), name);
  }
});

test('events attach human-readable projectName from registry or session title without leaking opaque keys', () => {
  const regId = 'prj_22222222-2222-4222-8222-222222222222';
  const model = buildDirectionModel({
    now,
    registry: { projects: [{ projectId: regId, name: 'piomo-briefing' }] },
    snapshot: {
      sessions: [
        { sid: 's-reg', meta: { projectId: regId, title: '등록 세션' }, briefs: [{ seq: 1, data: { at: now, brief: {} } }] },
        { sid: 's-cwd', meta: { cwd: 'C:/unregistered/repo-x', title: '미등록 작업 세션' }, briefs: [{ seq: 1, data: { at: now, brief: {} } }] },
        { sid: 's-iso', meta: { title: '격리 세션 제목' }, briefs: [{ seq: 1, data: { at: now, brief: {} } }] },
        { sid: 's-bare', meta: {}, briefs: [{ seq: 1, data: { at: now, brief: {} } }] },
      ],
      decisions: [
        { sessionId: 's-reg', id: 1, question: 'q1', createdAt: now },
        { sessionId: 's-cwd', id: 2, question: 'q2', createdAt: now },
        { sessionId: 's-iso', id: 3, question: 'q3', createdAt: now },
        { sessionId: 's-bare', id: 4, question: 'q4', createdAt: now },
      ],
    },
    sources: makeDirectionSources({
      ownerNotes: [{ key: 'orphan', followUp: '독립 후속 작업', createdAt: now }],
    }),
  });
  const byTitle = new Map([...model.inbox.tier1, ...model.inbox.tier2].map(r => [r.title, r]));
  assert.equal(byTitle.get('q1').projectName, 'piomo-briefing');
  assert.equal(byTitle.get('q2').projectName, '미등록 작업 세션');
  assert.equal(byTitle.get('q3').projectName, '격리 세션 제목');
  assert.equal(byTitle.get('q4').projectName, undefined);
  assert.equal(byTitle.get('독립 후속 작업').projectName, undefined);
});
