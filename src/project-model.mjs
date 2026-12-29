// Pure project-centric aggregation over registry, sessions, report revisions, feedback, plans, and triage.
import { BoardError, PROJECT_ID } from './board-ledger.mjs';
import { formatBoardRoute } from './board-routes.mjs';
import { activeFeedback } from './feedback-store.mjs';
import {
  CLOCK_SKEW_MS, PROGRESS_LABELS, PROJECTION_TTL_MS, STALE_MS,
  buildFreshness, collectProjectStages, computeStageProgress, normalizeError, normalizePlan, parseTs,
} from './project-progress.mjs';

export { CLOCK_SKEW_MS, PROGRESS_LABELS, PROJECTION_TTL_MS, STALE_MS, computeStageProgress };
export const PROJECT_STATUS_ORDER = Object.freeze([
  'needs_answer', 'blocked', 'review_requested', 'needs_check', 'in_progress', 'completed_archived',
]);
export const PROJECT_STATUS_LABELS = Object.freeze({
  needs_answer: '내 답 필요', blocked: '막힘', review_requested: '검토 요청',
  needs_check: '확인 필요', in_progress: '진행 중', completed_archived: '완료·보관',
});

const STATUS_RANK = Object.freeze(Object.fromEntries(PROJECT_STATUS_ORDER.map((k, i) => [k, i])));
const TERMINAL_WORK = new Set(['completed', 'done', 'abandoned', 'discarded', 'cancelled', 'canceled']);
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const arr = (v) => (Array.isArray(v) ? v : []);
const str = (v) => (typeof v === 'string' ? v : '');
const validProjectId = (id) => typeof id === 'string' && PROJECT_ID.test(id);
const sessionIdOf = (s) => str(s?.id) || str(s?.sessionId);
const isClosedSession = (s) => s?.closed === true || s?.tabClosed === true || s?.state === 'closed';

function groupReports(revisions) {
  const byReport = new Map();
  for (const rev of revisions) {
    const id = str(rev.reportId);
    if (id) byReport.set(id, [...(byReport.get(id) ?? []), rev]);
  }
  return [...byReport.entries()].map(([reportId, list]) => {
    const ordered = [...list].sort((a, b) => (b.rev ?? 0) - (a.rev ?? 0));
    const latestRev = Math.max(...ordered.map((r) => r.latestRev ?? r.rev ?? 0));
    return {
      reportId, latestRev, latestAt: parseTs(ordered[0]?.at), sourceSessionId: str(ordered[0]?.sourceSessionId),
      revisions: ordered.map((r) => ({ ...r, latestRev, readOnly: r.rev !== latestRev })),
    };
  });
}

const isHeld = (d) => isObj(d.held) || d.held === true;
const isOpen = (d) => !d.answered && !d.closed && !isHeld(d);
const decisionTime = (d) => parseTs(d.createdAt) ?? -Infinity;
const decisionId = (d) => Number.isSafeInteger(d.id) ? d.id : -Infinity;

function compareDecisions(a, b) {
  return Number(b.blocks === true) - Number(a.blocks === true)
    || decisionTime(b) - decisionTime(a) || decisionId(b) - decisionId(a)
    || (str(a.decisionRef) < str(b.decisionRef) ? -1 : str(a.decisionRef) > str(b.decisionRef) ? 1 : 0);
}

function collectProjectDecisions(sessions, extraDecisions, blockers) {
  const byKey = new Map();
  const add = (d, parentId) => {
    if (!isObj(d)) return;
    const key = str(d.decisionRef) || (Number.isSafeInteger(d.id) ? `id:${d.id}` : '');
    if (key && !byKey.has(key)) byKey.set(key, { d, sid: str(d.sessionId) || parentId });
  };
  for (const d of extraDecisions) add(d, '');
  for (const s of sessions) for (const d of arr(s.decisions)) add(d, sessionIdOf(s));

  const bySession = Map.groupBy(byKey.values(), ({ sid }) => sid);
  const superseded = new Set();
  for (const s of sessions) {
    const sid = sessionIdOf(s);
    const records = bySession.get(sid);
    if (!sid || !records) continue;
    const reliable = !s.readError && !s.autoSummary && !arr(s.chips).includes('보고 없음');
    const briefAt = reliable ? parseTs(s.lastBriefAt) ?? -Infinity : -Infinity;
    const finished = s.status === 'done' && !sessionQuestions(s).length && s.statusKey !== 'blocked'
      && !blockers.some((b) => b.sessionId === sid)
      && !records.some(({ d }) => isOpen(d) && d.blocks === true);
    for (const { d } of records) {
      if (!isOpen(d) || d.source !== 'question-timeout' || d.blocks === true) continue;
      const at = parseTs(d.createdAt);
      if (!Number.isFinite(at)) continue;
      const sameRequest = (other) => str(d.requestId) && other.requestId === d.requestId;
      const newerDecision = records.some(({ d: other }) => !sameRequest(other) && decisionTime(other) > at);
      // Completion alone cannot disambiguate a tied report or an open sibling question.
      const terminalProof = finished && briefAt !== at && !records.some(({ d: other }) =>
        other !== d && isOpen(other) && (sameRequest(other) || decisionTime(other) === at));
      if (terminalProof || briefAt > at || newerDecision) superseded.add(d);
    }
  }
  const history = Array.from(byKey.values(), ({ d }) => d);
  return {
    decisions: history.map((d) => superseded.has(d) ? { ...d, supersededBy: 'timeout_superseded' } : d),
    openDecisions: history.filter((d) => isOpen(d) && !superseded.has(d)).sort(compareDecisions),
    heldDecisions: history.filter((d) => !d.answered && !d.closed && isHeld(d)),
  };
}

const sessionQuestions = (s) => [
  ...(isObj(s.openQuestion) ? [s.openQuestion] : []),
  ...(s.mirrorOpen === true || s.hasOpenQuestion === true ? [{ sessionId: sessionIdOf(s), text: '열린 질문' }] : []),
  ...arr(s.questions).filter((q) => isObj(q) && q.open !== false && q.state !== 'answered'),
];

function projectRowAndDetail(project, bundle, now) {
  const { sessions, reports, feedback, plans, decisions: extraDecisions, triage, errors: scopedErrors } = bundle;
  const activeSessions = sessions.filter((s) => !isClosedSession(s));
  const closedSessions = sessions.filter(isClosedSession);
  const stages = collectProjectStages(project, plans);
  const allPlans = stages.flatMap((st) => st.plans);
  const openQuestions = sessions.flatMap(sessionQuestions);
  const activeFb = feedback.filter((fb) => activeFeedback({ deletedAt: fb.deletedAt ?? null, expiresAt: fb.expiresAt ?? null }, now));
  const pins = activeFb.flatMap((fb) => arr(fb.pins).map((p) => ({ ...p, feedbackId: fb.feedbackId, stageId: fb.stageId })));
  const reviewPins = pins.filter((p) => p.status === 'review_requested');
  const activePins = pins.filter((p) => p.status === 'queued' || p.status === 'in_progress');
  const reviewRequests = [
    ...reviewPins.map((p) => ({ kind: 'feedback_pin', id: p.pinId, text: str(p.text) || '피드백 검토 요청' })),
    ...activeSessions.filter((s) => s.reviewRequested === true || s.status === 'review_requested')
      .map((s) => ({ kind: 'session', id: sessionIdOf(s), text: str(s.headline) || '검토 요청' })),
  ];
  const blockers = [
    ...arr(project.blockers).filter((b) => isObj(b) && b.resolved !== true),
    ...activeSessions.filter((s) => s.status === 'blocked' || s.statusKey === 'blocked')
      .map((s) => ({ kind: 'session', sessionId: sessionIdOf(s), text: str(s.blockerReason) || str(s.headline) || '작업 막힘' })),
    ...stages.filter((st) => st.blocked || st.progress.conflicts > 0)
      .map((st) => ({ kind: 'stage', stageId: st.stageId, text: `${st.label} 충돌 또는 막힘` })),
  ];
  const { decisions, openDecisions, heldDecisions } = collectProjectDecisions(sessions, extraDecisions, blockers);
  const errors = [
    ...scopedErrors, ...arr(project.refreshErrors).map((e) => normalizeError(e, 'refresh')),
    ...arr(project.ioErrors).map((e) => normalizeError(e, 'io')), ...arr(project.errors).map((e) => normalizeError(e, 'project')),
    ...sessions.flatMap((s) => [...(s.readError ? [normalizeError(s.readError, 'session')] : []), ...arr(s.errors).map((e) => normalizeError(e, 'session'))]),
    ...allPlans.flatMap((p) => p.errors),
    ...pins.filter((p) => p.status !== 'resolved' && p.receipt?.failed === true)
      .map((p) => ({ source: 'feedback', code: 'DELIVERY_FAILED', message: `핀 전달 실패(${p.pinId})` })),
  ].filter(Boolean);
  const freshness = buildFreshness({
    report: [
      parseTs(project.lastActivityAt), ...sessions.flatMap((s) => [parseTs(s.lastActivityAt), parseTs(s.lastBriefAt)]),
      ...reports.map((r) => parseTs(r.at)), ...allPlans.map((p) => p.at),
      ...activeFb.flatMap((fb) => [parseTs(fb.acceptedAt), ...arr(fb.pins).flatMap((p) => [parseTs(p.receipt?.acknowledgedAt), parseTs(p.receipt?.dispatchedAt)])]),
    ],
    projection: [parseTs(project.projectionCheckedAt), parseTs(project.checkedAt), ...allPlans.map((p) => p.checkedAt)],
  }, errors, now);
  const evidenceProblems = sessions.some((s) => [...arr(s.items), ...arr(s.changes), ...arr(s.done)].some((it) => isObj(it) && ['changed', 'gone'].includes(it.evidenceState)));
  const hasLiveWork = activeSessions.some((s) => s.alive === true || s.status === 'in_progress') || allPlans.some((p) => p.work?.status === 'running') || activePins.length > 0;
  const allPlansTerminal = allPlans.length > 0 && allPlans.every((p) => TERMINAL_WORK.has(p.work?.status));
  const completedCandidate = project.archived === true || ['archived', 'completed', 'done'].includes(project.status)
    || (!hasLiveWork && sessions.length > 0 && sessions.every((s) => isClosedSession(s) || s.status === 'done') && (allPlans.length === 0 || allPlansTerminal));
  const needsAnswer = openDecisions.length > 0 || openQuestions.length > 0;
  const blocked = blockers.length > 0;
  const review = reviewRequests.length > 0;
  const stale = !completedCandidate && freshness.report.stale;
  const needsCheck = freshness.clockSkew || errors.length > 0 || stale || evidenceProblems || heldDecisions.length > 0 || triage.length > 0;
  const completedArchived = completedCandidate && !needsAnswer && !blocked && !review && !needsCheck;
  const active = !completedArchived && !stale && (hasLiveWork || activeSessions.length > 0);
  const statusKey = needsAnswer ? 'needs_answer' : blocked ? 'blocked' : review ? 'review_requested' : needsCheck ? 'needs_check' : completedArchived ? 'completed_archived' : 'in_progress';
  const reasons = [
    needsAnswer && (str(openDecisions[0]?.question) || str(openQuestions[0]?.text) || '결정 응답 필요'),
    blocked && (str(blockers[0]?.text) || '진행 막힘'),
    review && (str(reviewRequests[0]?.text) || '검토 요청'),
    freshness.clockSkew && '시계 오차(+60초 초과) 확인 필요',
    errors.length > 0 && errors[0].message,
    stale && '6시간 초과 보고 오래됨',
    heldDecisions.length > 0 && `보류 결정 ${heldDecisions.length}건`,
    triage.length > 0 && `미분류 ${triage.length}건`,
  ].filter(Boolean);
  const stageProgress = stages.map((st) => ({ stageId: st.stageId, label: st.label, ...st.progress }));
  const progressDisplay = stageProgress.length === 0 ? PROGRESS_LABELS.noPlan
    : (stageProgress.length === 1 ? stageProgress[0].display : stageProgress.map((st) => `${st.label} ${st.display}`).join(' · '));
  const groupedReports = groupReports(reports);
  const defaultBinding = bundle.bindings.find((b) => b.stageId === null) ?? bundle.bindings[0] ?? null;
  const row = {
    projectId: project.projectId, name: project.name, statusKey, status: PROJECT_STATUS_LABELS[statusKey],
    statusRank: STATUS_RANK[statusKey], flags: { needsAnswer, blocked, review, active, stale },
    reason: reasons[0] ?? (completedArchived ? '완료·보관' : '진행 중'), secondaryReasons: reasons.slice(1),
    nextAction: str(project.nextAction) || (!needsAnswer && str(activeSessions[0]?.next)) || reasons[0] || '',
    ownerSessionId: project.ownerSessionId, assigneeSessionId: defaultBinding?.assigneeSessionId ?? project.ownerSessionId,
    evidenceAt: freshness.report.lastActivityAt, freshness, stageProgress, progressDisplay,
    counts: {
      openDecisions: openDecisions.length, openQuestions: openQuestions.length, blockers: blockers.length,
      reviewRequests: reviewRequests.length, activeSessions: activeSessions.length, closedSessions: closedSessions.length,
      plans: new Set(allPlans.map((p) => p.dedupKey)).size, reports: groupedReports.length, triage: triage.length, activePins: activePins.length + reviewPins.length,
    },
    route: formatBoardRoute({ kind: 'project', projectId: project.projectId }),
  };
  return {
    row,
    detail: {
      ...row, cwd: str(project.cwd) || str(project.folder) || null, bindings: bundle.bindings,
      sessions, activeSessions, closedSessions, stages, plans: allPlans, decisions, blockers,
      reports: groupedReports, feedback: activeFb, triage,
    },
  };
}

function compareRows(a, b) {
  return (a.statusRank - b.statusRank)
    || ((a.flags.blocked === b.flags.blocked) ? 0 : (a.flags.blocked ? -1 : 1))
    || ((a.freshness.clockSkew === b.freshness.clockSkew) ? 0 : (a.freshness.clockSkew ? -1 : 1))
    || ((b.evidenceAt ?? -Infinity) - (a.evidenceAt ?? -Infinity))
    || (a.projectId < b.projectId ? -1 : a.projectId > b.projectId ? 1 : 0);
}

export function buildProjectModel(input, now = input?.now) {
  if (!Number.isFinite(now)) throw new BoardError('BAD_TIME');
  const data = isObj(input) ? input : {};
  const registry = isObj(data.registry) ? data.registry : {};
  const activeProjects = arr(registry.projects).filter((p) => isObj(p) && validProjectId(p.projectId) && !p.deleted);
  const buckets = new Map();
  for (const p of activeProjects) {
    if (buckets.has(p.projectId)) throw new BoardError('DUPLICATE_PROJECT_ID');
    buckets.set(p.projectId, { bindings: [], sessions: [], reports: [], feedback: [], plans: [], decisions: [], triage: [], errors: [] });
  }
  const pushTo = (field, items) => { for (const item of items) if (isObj(item) && buckets.has(item.projectId)) buckets.get(item.projectId)[field].push(item); };
  pushTo('bindings', arr(registry.bindings));
  pushTo('reports', arr(data.reports));
  pushTo('feedback', arr(data.feedback));
  pushTo('plans', arr(data.plans).map((raw, i) => normalizePlan(raw, i)));
  const triageById = new Map();
  for (const t of [...arr(registry.triage), ...arr(data.triage)]) {
    if (isObj(t) && t.routeState === 'triage') triageById.set(str(t.triageId) || `idx:${triageById.size}`, t);
  }
  const triage = [...triageById.values()];
  pushTo('triage', triage);
  const unassignedSessions = [];
  const sessionProject = new Map();
  for (const s of arr(data.sessions)) {
    if (!isObj(s)) continue;
    if (validProjectId(s.projectId) && buckets.has(s.projectId)) {
      buckets.get(s.projectId).sessions.push(s);
      if (sessionIdOf(s)) sessionProject.set(sessionIdOf(s), s.projectId);
    } else unassignedSessions.push({ ...s, closed: isClosedSession(s) });
  }
  for (const d of arr(data.decisions)) {
    if (!isObj(d)) continue;
    const pid = validProjectId(d.projectId) ? d.projectId : sessionProject.get(str(d.sessionId));
    if (pid && buckets.has(pid)) buckets.get(pid).decisions.push(d);
  }
  const errors = [];
  for (const err of [...arr(data.refreshErrors), ...arr(data.ioErrors), ...arr(data.readErrors)].map((e) => normalizeError(e, 'refresh')).filter(Boolean)) {
    if (err.projectId && buckets.has(err.projectId)) buckets.get(err.projectId).errors.push(err);
    else errors.push(err);
  }
  const built = activeProjects.map((project) => projectRowAndDetail(project, buckets.get(project.projectId), now));
  built.sort((a, b) => compareRows(a.row, b.row));
  const rows = built.map((item) => item.row);
  return {
    schema: 1, generatedAt: now, rows, details: Object.fromEntries(built.map((item) => [item.row.projectId, item.detail])),
    counts: {
      total: rows.length, needsAnswer: rows.filter((r) => r.flags.needsAnswer).length,
      blocked: rows.filter((r) => r.flags.blocked).length, review: rows.filter((r) => r.flags.review).length,
      needsCheck: rows.filter((r) => r.statusKey === 'needs_check').length,
      active: rows.filter((r) => r.flags.active).length, stale: rows.filter((r) => r.flags.stale).length, triage: triage.length,
    },
    triage, unassignedSessions, errors,
  };
}

export function filterProjectRows(rows, filter) {
  const list = arr(rows);
  if (!filter || filter === 'all') return [...list];
  if (typeof filter === 'string') return list.filter((row) => row?.flags?.[filter] === true);
  if (!isObj(filter)) return [...list];
  const required = Object.entries(filter).filter(([, want]) => want === true).map(([key]) => key);
  return required.length === 0 ? [...list] : list.filter((row) => required.every((key) => row?.flags?.[key] === true));
}
