import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { bindAssignee, routeAssignee } from '../src/assignee-registry.mjs';
import { acceptFeedback, applyFeedbackAction, readFeedback } from '../src/feedback-store.mjs';
import { createProject, readProjectRegistry } from '../src/project-registry.mjs';
import { appendReportRevision, readReportRevision } from '../src/report-versions.mjs';
import { openStore } from '../src/store.mjs';
import {
  CLOCK_SKEW_MS, PROGRESS_LABELS, PROJECTION_TTL_MS, STALE_MS,
  buildProjectModel, computeStageProgress, filterProjectRows,
} from '../src/project-model.mjs';
import { tempDir } from './helpers/temp.mjs';

const FIXTURE = JSON.parse(readFileSync(new URL('./fixtures/overhaul-6-projects.json', import.meta.url), 'utf8'));
const PNG_BYTES = readFileSync(new URL('./fixtures/board-assets/84fecfda2b6702dc6015b4307ae048524399b4d6493664f11ecc3fc124a7ce37.png', import.meta.url));
const NOW = FIXTURE.now;
const pid = (n) => `prj_${String(n).padStart(8, '0')}-0000-4000-8000-000000000000`;
const pi = (ch) => `pi_${ch.repeat(64)}`;

function singleProject(overrides = {}) {
  const projectId = overrides.projectId ?? pid(1);
  return {
    now: NOW,
    registry: {
      projects: [{ projectId, name: 'Test', ownerSessionId: 'lead', deleted: false, projectionCheckedAt: NOW - 10_000, ...overrides.project }],
      bindings: overrides.bindings ?? [],
      triage: overrides.triage ?? [],
    },
    sessions: overrides.sessions ?? [{ id: 'lead', projectId, alive: true, closed: false, status: 'in_progress', lastActivityAt: NOW - 5_000 }],
    reports: overrides.reports ?? [],
    feedback: overrides.feedback ?? [],
    plans: overrides.plans ?? [],
    decisions: overrides.decisions ?? [],
    refreshErrors: overrides.refreshErrors ?? [],
    ioErrors: overrides.ioErrors ?? [],
  };
}

test('overhaul-6-projects emits 1 ranked row per project with dual filter matching, non-merging, and exact denominators', () => {
  const model = buildProjectModel(FIXTURE, NOW);
  assert.equal(model.rows.length, 6);
  assert.deepEqual(model.rows.map((r) => [r.projectId, r.status]), [
    ['prj_11111111-1111-4111-8111-111111111111', '내 답 필요'],
    ['prj_22222222-2222-4222-8222-222222222222', '막힘'],
    ['prj_33333333-3333-4333-8333-333333333333', '검토 요청'],
    ['prj_55555555-5555-4555-8555-555555555555', '확인 필요'],
    ['prj_44444444-4444-4444-8444-444444444444', '확인 필요'],
    ['prj_66666666-6666-4666-8666-666666666666', '진행 중'],
  ]);

  const [p1, p2, p3, p5, p4, p6] = model.rows;
  // Dual decision + blocker: primary is 내 답 필요, matches BOTH needsAnswer and blocked filters.
  assert.deepEqual(p1.flags, { needsAnswer: true, blocked: true, review: false, active: true, stale: false });
  assert.deepEqual(filterProjectRows(model.rows, 'needsAnswer').map((r) => r.projectId), [p1.projectId]);
  assert.deepEqual(filterProjectRows(model.rows, 'blocked').map((r) => r.projectId), [p1.projectId, p2.projectId]);
  assert.deepEqual(filterProjectRows(model.rows, { needsAnswer: true, blocked: true }).map((r) => r.projectId), [p1.projectId]);
  assert.deepEqual(filterProjectRows(model.rows, 'review').map((r) => r.projectId), [p3.projectId]);
  assert.deepEqual(filterProjectRows(model.rows, 'stale').map((r) => r.projectId), [p4.projectId]);
  assert.ok(p1.secondaryReasons.some((text) => text.includes('CDN 배포 권한 대기')));

  // Same-folder distinct projectId stay separate (p1 & p2 share C:/work/shared-suite).
  assert.equal(model.details[p1.projectId].cwd, 'C:/work/shared-suite');
  assert.equal(model.details[p2.projectId].cwd, 'C:/work/shared-suite');

  // Incompatible denominators stay unaveraged across stages (no percent field).
  assert.deepEqual(p1.stageProgress.map((s) => [s.stageId, s.kind, s.doneConfirmed, s.denominator, s.display]), [
    ['st-design', 'counted', 2, 3, '2/3'],
    ['st-impl', 'uncounted', 1, null, PROGRESS_LABELS.uncounted],
    ['st-cleanup', 'empty', 0, 0, PROGRESS_LABELS.empty],
    ['st-release', 'no_plan', 0, null, PROGRESS_LABELS.noPlan],
  ]);
  for (const stage of p1.stageProgress) assert.equal('percent' in stage, false);

  // Same-slug distinct planInstanceId stay separate (p2 has two migration-plan instances: 3 + 2 = 5 tasks, 1 conflict).
  assert.equal(model.details[p2.projectId].plans.length, 2);
  assert.deepEqual([p2.stageProgress[0].doneConfirmed, p2.stageProgress[0].denominator, p2.stageProgress[0].conflicts, p2.stageProgress[0].display],
    [2, 5, 1, '2/5']);

  // Multi-lane VL-chat = 1 row; closed tab on identical tabId stays separate; unattached closed tab never merges.
  assert.equal(p3.counts.activeSessions, 3);
  assert.equal(p3.counts.closedSessions, 1);
  assert.deepEqual(model.details[p3.projectId].closedSessions.map((s) => s.id), ['sess-vl-closed']);
  assert.deepEqual(model.unassignedSessions.map((s) => [s.id, s.closed]), [['sess-orphan-closed', true]]);
  assert.equal(model.triage.length, 1);
  assert.equal(model.details[p1.projectId].reports[0].revisions.map((r) => [r.rev, r.readOnly]).toString(), '2,false,1,true');

  // 6h stale (p4) vs +61s clock-skew (p5) vs healthy active (p6).
  assert.equal(p4.freshness.report.stale, true);
  assert.equal(p4.freshness.projection.fresh, true);
  assert.equal(p5.freshness.clockSkew, true);
  assert.equal(p5.freshness.projection.clockSkew, true);
  assert.equal(p5.freshness.projection.fresh, false);
  assert.equal(p5.freshness.report.stale, false);
  assert.equal(p6.flags.active, true);
  assert.equal(p6.stageProgress[0].display, '2/4');
});

test('all six status ranks order strictly from 내 답 필요 through 완료·보관', () => {
  const input = {
    now: NOW,
    registry: {
      projects: [
        { projectId: pid(6), name: 'Done', ownerSessionId: 's6', deleted: false, archived: true, projectionCheckedAt: NOW - 5_000 },
        { projectId: pid(5), name: 'Active', ownerSessionId: 's5', deleted: false, projectionCheckedAt: NOW - 5_000 },
        { projectId: pid(4), name: 'Check', ownerSessionId: 's4', deleted: false, projectionCheckedAt: NOW - 5_000 },
        { projectId: pid(3), name: 'Review', ownerSessionId: 's3', deleted: false, projectionCheckedAt: NOW - 5_000 },
        { projectId: pid(2), name: 'Blocked', ownerSessionId: 's2', deleted: false, projectionCheckedAt: NOW - 5_000 },
        { projectId: pid(1), name: 'Answer', ownerSessionId: 's1', deleted: false, projectionCheckedAt: NOW - 5_000 },
      ],
    },
    sessions: [
      { id: 's6', projectId: pid(6), alive: false, closed: true, status: 'done', lastActivityAt: NOW - STALE_MS - 3_600_000 },
      { id: 's5', projectId: pid(5), alive: true, closed: false, status: 'in_progress', lastActivityAt: NOW - 10_000 },
      { id: 's4', projectId: pid(4), alive: false, closed: false, status: 'in_progress', lastActivityAt: NOW - STALE_MS - 1 },
      { id: 's3', projectId: pid(3), alive: true, closed: false, status: 'review_requested', lastActivityAt: NOW - 10_000 },
      { id: 's2', projectId: pid(2), alive: true, closed: false, status: 'blocked', lastActivityAt: NOW - 10_000 },
      { id: 's1', projectId: pid(1), alive: true, closed: false, status: 'in_progress', lastActivityAt: NOW - 10_000 },
    ],
    decisions: [{ id: 1, projectId: pid(1), sessionId: 's1', question: '선택?', answered: false, closed: false }],
  };
  const { rows } = buildProjectModel(input, NOW);
  assert.deepEqual(rows.map((r) => r.status), ['내 답 필요', '막힘', '검토 요청', '확인 필요', '진행 중', '완료·보관']);
  assert.deepEqual(rows[5].flags, { needsAnswer: false, blocked: false, review: false, active: false, stale: false });
});

const timeout = Object.freeze({
  id: 1995, sessionId: 'lead', question: '#1995', source: 'question-timeout',
  blocks: false, requestId: 'req-1', createdAt: NOW - 48_218_000,
});
const newer = { id: 1996, sessionId: 'lead', question: '#1996', source: 'brief', createdAt: NOW };
const lead = { id: 'lead', projectId: pid(1), status: 'in_progress', lastActivityAt: NOW, next: 'obsolete' };
const reported = { lastBriefAt: NOW, chips: ['오류 있음'], meta: { errors: { 'server:sse': 'transient' } } };

test('a done session with a transient SSE error keeps #1995 in history and promotes #1996 alone', () => {
  const input = singleProject({ sessions: [{ ...lead, ...reported, status: 'done', decisions: [timeout, newer] }] });
  const { rows: [row], details } = buildProjectModel(input);
  assert.deepEqual([row.reason, row.nextAction, row.statusKey, row.counts.openDecisions], ['#1996', '#1996', 'needs_answer', 1]);
  assert.deepEqual(details[pid(1)].decisions, [{ ...timeout, supersededBy: 'timeout_superseded' }, newer]);
});

test('a later reliable brief, independent decision or unblocked completion each clears the last active timeout', () => {
  for (const [session, decisions] of [
    [reported, []],
    [{}, [{ ...newer, answered: true }]],
    [{ status: 'done' }, [{ ...newer, blocks: true, closed: true, createdAt: timeout.createdAt }]],
  ]) {
    const input = singleProject({ sessions: [{ ...lead, ...session, decisions: [timeout] }], decisions });
    const { rows: [row], details } = buildProjectModel(input);
    assert.deepEqual([row.counts.openDecisions, row.flags.needsAnswer], [0, false]);
    assert.notEqual(row.statusKey, 'needs_answer');
    assert.notEqual(row.reason, '#1995');
    assert.equal(details[pid(1)].decisions.find((d) => d.id === 1995).supersededBy, 'timeout_superseded');
  }
});

for (const createdAt of [undefined, 'not-a-date', NaN, Infinity]) {
  test(`done cannot supersede a timeout with createdAt ${createdAt}`, () => {
    const decision = { ...timeout, createdAt };
    if (createdAt === undefined) delete decision.createdAt;
    const sessions = [{ ...lead, status: 'done', decisions: [decision] }];
    const { rows: [row], details } = buildProjectModel(singleProject({ sessions }));
    assert.deepEqual([row.counts.openDecisions, row.flags.needsAnswer, row.reason], [1, true, '#1995']);
    assert.equal(details[pid(1)].decisions[0].supersededBy, undefined);
  });
}

test('timeouts stay actionable without independent same-session proof and blocking decisions always win', () => {
  for (const [name, session, other, original = timeout] of [
    ['blocking', { status: 'done', ...reported }, newer, { ...timeout, blocks: true }],
    ['same request', {}, { ...newer, requestId: 'req-1' }],
    ['equal times', { lastBriefAt: timeout.createdAt }, { ...newer, createdAt: timeout.createdAt }],
    ['cross session', {}, { ...newer, sessionId: 'peer' }],
    ['invalid time', {}, { ...newer, createdAt: 'invalid' }],
    ['missing timeout time', reported, newer, { ...timeout, createdAt: null }],
    ['invalid timeout time', reported, newer, { ...timeout, createdAt: 'not-a-date' }],
    ['done with same request', { status: 'done' }, { ...newer, requestId: 'req-1' }],
    ['done with equal decision', { status: 'done' }, { ...newer, createdAt: timeout.createdAt }],
    ['done with equal brief', { status: 'done', lastBriefAt: timeout.createdAt }],
    ['read error', { ...reported, readError: 'EIO' }],
    ['automatic summary', { ...reported, autoSummary: true }],
    ['no report', { ...reported, chips: ['보고 없음'] }],
    ['done with live mirror', { status: 'done', openQuestion: { text: 'pending' } }],
    ['done with live blocker', { status: 'done' }, { ...newer, createdAt: timeout.createdAt, blocks: true }],
  ]) {
    const sessions = [{ ...lead, ...session }, { ...lead, ...reported, id: 'peer', status: 'done' }];
    const decisions = other ? [original, other] : [original];
    const { rows: [row], details } = buildProjectModel(singleProject({ sessions, decisions }));
    assert.deepEqual(details[pid(1)].decisions, decisions, name);
    assert.equal(row.counts.openDecisions, decisions.length, name);
    assert.equal(row.flags.needsAnswer, true, name);
    if (original.blocks || !other) assert.equal(row.reason, '#1995', name);
  }
});

test('completion never demotes held, closed, answered or non-timeout history', () => {
  const decisions = ['brief', 'ask', 'plan', 'held', 'unknown'].map((source, id) => ({ ...timeout, id, source }));
  decisions.push({ ...timeout, held: { at: NOW } }, { ...timeout, id: 20, answered: true }, { ...timeout, id: 21, closed: true });
  const { rows: [row], details } = buildProjectModel(singleProject({ sessions: [{ ...lead, ...reported, status: 'done', decisions }] }));
  assert.deepEqual(details[pid(1)].decisions, decisions);
  assert.equal(row.counts.openDecisions, 5);
});

test('actionable questions outrank session next and sort by blocking, valid time, numeric ID, then lexical ref', () => {
  for (const [lower, higher] of [
    [{ id: 10, createdAt: NOW }, { id: 9, createdAt: NOW - 1, blocks: true }],
    [{ id: 10, createdAt: 'invalid' }, { id: 9, createdAt: NOW }],
    [{ id: 10, createdAt: NOW - 1 }, { id: 9, createdAt: new Date(NOW).toISOString() }],
    [{ id: 9, createdAt: NOW }, { id: 10, createdAt: NOW }],
    [{ decisionRef: 'b' }, { decisionRef: 'a' }],
  ]) {
    const decisions = [{ ...lower, question: 'lower' }, { ...higher, question: 'higher' }];
    const { rows: [row] } = buildProjectModel(singleProject({ sessions: [{ ...lead, decisions }] }));
    assert.deepEqual([row.reason, row.nextAction, row.counts.openDecisions], ['higher', 'higher', 2]);
  }
});

test('freshness splits 6h staleness, 60s TTL, +61s clock-skew, and IO errors while ignoring file mtime', () => {
  const cases = [
    {
      name: 'exact 6h boundary is still fresh',
      input: singleProject({ sessions: [{ id: 'lead', projectId: pid(1), alive: true, status: 'in_progress', lastActivityAt: NOW - STALE_MS }] }),
      expect: { status: '진행 중', reportStale: false, reportFresh: true, projExpired: false, projFresh: true, clockSkew: false, errCount: 0 },
    },
    {
      name: '6h+1ms is stale and ignores recent file mtime',
      input: singleProject({
        project: { mtime: NOW - 1000, mtimeMs: NOW - 1000 },
        sessions: [{ id: 'lead', projectId: pid(1), alive: false, status: 'in_progress', lastActivityAt: NOW - STALE_MS - 1, mtime: NOW - 500, mtimeMs: NOW - 500 }],
      }),
      expect: { status: '확인 필요', reportStale: true, reportFresh: false, projExpired: false, projFresh: true, clockSkew: false, errCount: 0 },
    },
    {
      name: '60s projection TTL expires without setting report stale',
      input: singleProject({ project: { projectionCheckedAt: NOW - PROJECTION_TTL_MS } }),
      expect: { status: '진행 중', reportStale: false, reportFresh: true, projExpired: true, projFresh: false, clockSkew: false, errCount: 0 },
    },
    {
      name: '+60s future projection is within tolerance',
      input: singleProject({ project: { projectionCheckedAt: NOW + CLOCK_SKEW_MS } }),
      expect: { status: '진행 중', reportStale: false, reportFresh: true, projExpired: false, projFresh: true, clockSkew: false, errCount: 0 },
    },
    {
      name: '+61s future projection flags clock-skew 확인 필요 and is never fresh',
      input: singleProject({ project: { projectionCheckedAt: NOW + CLOCK_SKEW_MS + 1000 } }),
      expect: { status: '확인 필요', reportStale: false, reportFresh: true, projExpired: false, projFresh: false, clockSkew: true, errCount: 0 },
    },
    {
      name: '+61s future report evidence flags clock-skew 확인 필요 and is never fresh',
      input: singleProject({ reports: [{ reportId: 'a1111111-1111-4111-8111-111111111101', projectId: pid(1), rev: 1, at: NOW + 61_000, payload: {} }] }),
      expect: { status: '확인 필요', reportStale: false, reportFresh: false, projExpired: false, projFresh: true, clockSkew: true, errCount: 0 },
    },
    {
      name: 'refresh IO error is recorded separately without conflating staleness or TTL',
      input: singleProject({ refreshErrors: [{ projectId: pid(1), source: 'refresh', code: 'EIO', message: '디스크 읽기 실패' }] }),
      expect: { status: '확인 필요', reportStale: false, reportFresh: true, projExpired: false, projFresh: true, clockSkew: false, errCount: 1 },
    },
  ];
  for (const tc of cases) {
    const row = buildProjectModel(tc.input, NOW).rows[0];
    assert.deepEqual({
      status: row.status,
      reportStale: row.freshness.report.stale,
      reportFresh: row.freshness.report.fresh,
      projExpired: row.freshness.projection.expired,
      projFresh: row.freshness.projection.fresh,
      clockSkew: row.freshness.clockSkew,
      errCount: row.freshness.errors.length,
    }, tc.expect, tc.name);
  }
});

test('computeStageProgress deduplicates (planInstanceId, taskId), flags mark conflicts, and isolates distinct planInstanceId', () => {
  assert.equal(computeStageProgress([]).display, '계획 미작성');
  assert.equal(computeStageProgress([{ planInstanceId: pi('a'), coverage: false, tasks: [{ id: '1', mark: 'x' }] }]).display, '미집계');
  assert.equal(computeStageProgress([{ planInstanceId: pi('a'), coverage: true, tasks: [{ id: '1', mark: '~' }] }]).display, '작업 없음');

  const conflictingDup = computeStageProgress([{
    planInstanceId: pi('a'), coverage: true,
    tasks: [{ id: '1', mark: 'x' }, { id: '1', mark: ' ' }, { id: '2', mark: 'x' }, { id: '3', mark: '~' }],
  }]);
  assert.deepEqual([conflictingDup.doneConfirmed, conflictingDup.denominator, conflictingDup.conflicts, conflictingDup.excluded, conflictingDup.display],
    [1, 2, 1, 1, '1/2']);

  const distinctSameSlug = computeStageProgress([
    { planInstanceId: pi('a'), slug: 'same', coverage: true, tasks: [{ id: '1', mark: 'x' }, { id: '2', mark: ' ' }] },
    { planInstanceId: pi('b'), slug: 'same', coverage: true, tasks: [{ id: '1', mark: 'x' }, { id: '2', mark: 'x' }] },
  ]);
  assert.deepEqual([distinctSameSlug.doneConfirmed, distinctSameSlug.denominator, distinctSameSlug.display], [3, 4, '3/4']);
});

test('tombstoned projects, expired feedback, duplicate projectId, and invalid clocks are strictly enforced', () => {
  const input = {
    now: NOW,
    registry: {
      projects: [
        { projectId: pid(1), name: 'Same', ownerSessionId: 'lead1', deleted: true, cwd: 'C:/shared' },
        { projectId: pid(2), name: 'Same', ownerSessionId: 'lead2', deleted: false, cwd: 'C:/shared', projectionCheckedAt: NOW - 5_000 },
      ],
    },
    sessions: [
      { id: 'lead1', projectId: pid(1), cwd: 'C:/shared', alive: true, status: 'blocked', lastActivityAt: NOW - 1_000 },
      { id: 'lead2', projectId: pid(2), cwd: 'C:/shared', alive: true, status: 'in_progress', lastActivityAt: NOW - 1_000 },
    ],
    feedback: [{
      feedbackId: 'f1111111-1111-4111-8111-111111111111', projectId: pid(2), deletedAt: null, expiresAt: NOW - 1,
      pins: [{ pinId: 'e1111111-1111-4111-8111-111111111111', status: 'review_requested', text: 'expired' }],
    }],
  };
  const model = buildProjectModel(input, NOW);
  assert.deepEqual(model.rows.map((r) => [r.projectId, r.status]), [[pid(2), '진행 중']]);
  assert.equal(model.rows[0].flags.blocked, false);
  assert.equal(model.rows[0].flags.review, false);
  assert.deepEqual(model.unassignedSessions.map((s) => s.id), ['lead1']);

  assert.throws(() => buildProjectModel(singleProject(), Number.NaN), { code: 'BAD_TIME' });
  assert.throws(() => buildProjectModel({
    registry: { projects: [{ projectId: pid(1), name: 'A', ownerSessionId: 's', deleted: false }, { projectId: pid(1), name: 'B', ownerSessionId: 's', deleted: false }] },
  }, NOW), { code: 'DUPLICATE_PROJECT_ID' });
});

test('real registry, report-versions, feedback-store, and triage records join into 1 ranked row', (t) => {
  const store = openStore(tempDir(t, 'project-model-store-').dir);
  const incarnationId = randomUUID();
  const { projectId } = createProject(store, { requestId: randomUUID(), expectedRevision: 0, name: 'Live Hub', ownerSessionId: 'lead' });
  store.replace('sessions/lead/meta.json', { projectId, sessionId: 'lead', incarnationId, hostPid: process.pid, answerKinds: ['feedback'] });
  bindAssignee(store, { requestId: randomUUID(), expectedRevision: 1, projectId, assigneeSessionId: 'lead', incarnationId });
  routeAssignee(store, { requestId: randomUUID(), expectedRevision: 2, itemId: 'orphan-triage' });
  const r1 = appendReportRevision(store, { projectId, sourceSessionId: 'lead', sourceReportId: 'status', incarnationId, expectedRev: 0, payload: { id: 'status', title: 'v1' } }, NOW - 60_000);
  const r2 = appendReportRevision(store, { projectId, sourceSessionId: 'lead', sourceReportId: 'status', incarnationId, expectedRev: 1, payload: { id: 'status', title: 'v2' } }, NOW - 5_000);
  const feedbackId = randomUUID();
  const pinId = randomUUID();
  acceptFeedback(store, { projectId, feedbackId, imageBytes: PNG_BYTES, redactionReviewed: true, redactionBoxes: [], pins: [{ pinId, x: 0.2, y: 0.3, text: '간격 확인' }] }, NOW - 4_000);
  applyFeedbackAction(store, { projectId, feedbackId, pinId, action: 'in_progress', expectedRevision: 1 }, NOW - 3_000);
  applyFeedbackAction(store, { projectId, feedbackId, pinId, action: 'review_requested', expectedRevision: 2 }, NOW - 2_000);

  const model = buildProjectModel({
    registry: readProjectRegistry(store),
    sessions: [{ id: 'lead', projectId, alive: true, closed: false, status: 'in_progress', lastActivityAt: NOW - 2_000 }],
    reports: [readReportRevision(store, { reportId: r1.reportId, rev: 1 }), readReportRevision(store, { reportId: r2.reportId, rev: 2 })],
    feedback: [readFeedback(store, feedbackId)],
  }, NOW);

  assert.equal(model.rows.length, 1);
  assert.equal(model.rows[0].status, '검토 요청');
  assert.deepEqual(model.rows[0].flags, { needsAnswer: false, blocked: false, review: true, active: true, stale: false });
  assert.equal(model.details[projectId].reports[0].revisions.length, 2);
  assert.equal(model.details[projectId].reports[0].revisions[1].readOnly, true);
  assert.equal(model.triage.length, 1);
});

test('buildProjectModel reconciles inline and separately loaded plans sharing planInstanceId by (planInstanceId, taskId)', () => {
  // (a1) Conflicting status plus extra open task: inline 1 [x] vs loaded 1 [ ] + 2 [ ] -> 0/2 confirmed, conflict: 1.
  const conflictWithExtra = buildProjectModel(singleProject({
    project: {
      stages: [{
        stageId: 'st-impl',
        label: '구현',
        plans: [{ planInstanceId: pi('c'), coverage: true, tasks: [{ id: '1', mark: 'x' }] }],
      }],
    },
    plans: [{
      planInstanceId: pi('c'),
      projectId: pid(1),
      stageId: 'st-impl',
      coverage: true,
      tasks: [{ id: '1', mark: ' ' }, { id: '2', mark: ' ' }],
    }],
  }), NOW);
  const rowConflictExtra = conflictWithExtra.rows[0];
  assert.deepEqual(
    [
      rowConflictExtra.stageProgress[0].doneConfirmed,
      rowConflictExtra.stageProgress[0].denominator,
      rowConflictExtra.stageProgress[0].conflicts,
      rowConflictExtra.stageProgress[0].unconfirmed,
      rowConflictExtra.stageProgress[0].planCount,
      rowConflictExtra.stageProgress[0].display,
    ],
    [0, 2, 1, 1, 1, '0/2'],
  );
  assert.equal(rowConflictExtra.counts.plans, 1);
  assert.equal(rowConflictExtra.flags.blocked, true);
  assert.equal(rowConflictExtra.statusKey, 'blocked');

  // (a2) Direct conflicting task status: inline 1 [x] vs loaded 1 [ ] -> 0 confirmed, conflict: 1.
  const directConflict = buildProjectModel(singleProject({
    project: {
      stages: [{
        stageId: 'st-impl',
        label: '구현',
        plans: [{ planInstanceId: pi('d'), coverage: true, tasks: [{ id: '1', mark: 'x' }] }],
      }],
    },
    plans: [{
      planInstanceId: pi('d'),
      projectId: pid(1),
      stageId: 'st-impl',
      coverage: true,
      tasks: [{ id: '1', mark: ' ' }],
    }],
  }), NOW);
  const stDirect = directConflict.rows[0].stageProgress[0];
  assert.deepEqual([stDirect.doneConfirmed, stDirect.denominator, stDirect.conflicts, stDirect.display], [0, 1, 1, '0/1']);
  assert.equal(directConflict.rows[0].flags.blocked, true);

  // (b) Disjoint task sets: inline 1 [x] + loaded 2 [ ] -> 1/2, conflicts: 0.
  const disjoint = buildProjectModel(singleProject({
    project: {
      stages: [{
        stageId: 'st-impl',
        label: '구현',
        plans: [{ planInstanceId: pi('e'), coverage: true, tasks: [{ id: '1', mark: 'x' }] }],
      }],
    },
    plans: [{
      planInstanceId: pi('e'),
      projectId: pid(1),
      stageId: 'st-impl',
      coverage: true,
      tasks: [{ id: '2', mark: ' ' }],
    }],
  }), NOW);
  const rowDisjoint = disjoint.rows[0];
  assert.deepEqual(
    [
      rowDisjoint.stageProgress[0].doneConfirmed,
      rowDisjoint.stageProgress[0].denominator,
      rowDisjoint.stageProgress[0].conflicts,
      rowDisjoint.stageProgress[0].unconfirmed,
      rowDisjoint.stageProgress[0].planCount,
      rowDisjoint.stageProgress[0].display,
    ],
    [1, 2, 0, 0, 1, '1/2'],
  );
  assert.equal(rowDisjoint.counts.plans, 1);
  assert.equal(rowDisjoint.flags.blocked, false);
  assert.equal(rowDisjoint.statusKey, 'in_progress');

  // (c) Loaded plan omitting stageId still reconciles into the declared stage sharing its planInstanceId.
  const omittedStage = buildProjectModel(singleProject({
    project: {
      stages: [{
        stageId: 'st-impl',
        label: '구현',
        plans: [{ planInstanceId: pi('f'), coverage: true, tasks: [{ id: '1', mark: 'x' }] }],
      }],
    },
    plans: [{
      planInstanceId: pi('f'),
      projectId: pid(1),
      coverage: true,
      tasks: [{ id: '2', mark: ' ' }],
    }],
  }), NOW);
  assert.equal(omittedStage.rows[0].stageProgress.length, 1);
  assert.deepEqual(
    [omittedStage.rows[0].stageProgress[0].doneConfirmed, omittedStage.rows[0].stageProgress[0].denominator, omittedStage.rows[0].stageProgress[0].conflicts],
    [1, 2, 0],
  );
});
