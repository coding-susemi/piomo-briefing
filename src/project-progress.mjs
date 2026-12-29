// Per-stage plan progress and split freshness evaluation (report staleness vs projection TTL/clock-skew vs IO errors).
import { PROJECT_ID } from './board-ledger.mjs';
import { STALE_MS } from './truth.mjs';

export { STALE_MS };
export const PROJECTION_TTL_MS = 60_000;
export const CLOCK_SKEW_MS = 60_000;
export const PROGRESS_LABELS = Object.freeze({
  uncounted: '미집계', empty: '작업 없음', noPlan: '계획 미작성',
});

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const arr = (v) => (Array.isArray(v) ? v : []);
const str = (v) => (typeof v === 'string' ? v : '');
const validProjectId = (id) => typeof id === 'string' && PROJECT_ID.test(id);

export function parseTs(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim()) {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

export function normalizeError(entry, fallbackSource) {
  if (typeof entry === 'string' && entry.trim()) return { source: fallbackSource, code: 'IO_ERROR', message: entry.trim() };
  if (!isObj(entry)) return null;
  return {
    source: str(entry.source) || fallbackSource, code: str(entry.code) || 'IO_ERROR',
    message: str(entry.message) || str(entry.code) || '읽기 오류',
    ...(str(entry.path) ? { path: entry.path } : {}),
    ...(validProjectId(entry.projectId) ? { projectId: entry.projectId } : {}),
  };
}

function boxMark(value) {
  if (value === 'x' || value === 'X') return 'x';
  return value === '~' || value === ' ' ? value : null;
}

function tasksOfPlan(plan) {
  const rows = plan.tasks ?? plan.rev?.plan?.tasks ?? plan.status?.skeleton?.tasks;
  const boxes = isObj(plan.status?.boxes) ? plan.status.boxes : null;
  if (!Array.isArray(rows) && !boxes) return null;
  const tasks = [];
  const seen = new Set();
  for (const t of arr(rows).filter(isObj)) {
    const id = str(t.id) || str(t.taskId);
    if (!id) continue;
    const box = boxes && Object.hasOwn(boxes, id) ? boxMark(boxes[id]) : null;
    const state = t.state === 'done' ? 'x' : (t.state === 'dropped' || t.state === 'stopped' ? '~' : ' ');
    tasks.push({ id, mark: box ?? boxMark(t.mark) ?? state, conflict: t.conflict === true });
    seen.add(id); // Keep duplicate task observations for conflict detection below.
  }
  for (const [id, value] of Object.entries(boxes ?? {})) {
    if (id && !seen.has(id)) tasks.push({ id, mark: boxMark(value) ?? ' ', conflict: false });
  }
  return tasks;
}

export function normalizePlan(raw, index) {
  const plan = isObj(raw) ? raw : {};
  const tasks = tasksOfPlan(plan);
  const errors = [...arr(plan.errors), ...arr(plan.status?.errors)].map((e) => normalizeError(e, 'plan')).filter(Boolean);
  const projectId = str(plan.projectId) || str(plan.rev?.projectId) || null;
  const readFailed = arr(plan.readErrors).length > 0;
  const coverage = tasks !== null && !readFailed
    && [plan, plan.rev, plan.rev?.plan, plan.status, plan.status?.skeleton].every(
      part => part?.coverage !== false && part?.incomplete !== true && part?.denominator !== null)
    && !(plan.status && !isObj(plan.status.boxes) && errors.length > 0);
  if (!coverage && projectId && !errors.length) {
    errors.push({ projectId, source: 'plan', code: readFailed ? 'IO_ERROR' : 'INCOMPLETE_PLAN', message: '계획 집계 불가' });
  }
  const planInstanceId = str(plan.planInstanceId) || str(plan.rev?.planInstanceId) || null;
  const planId = str(plan.planId) || str(plan.rev?.planId) || null;
  const path = str(plan.path) || str(plan.rev?.normalizedFullPath) || str(plan.rev?.source?.planPath);
  const scopedKey = projectId && (path || planId) ? `${projectId}:${path || planId}` : `unidentified:${index}`;
  const work = isObj(plan.work) ? plan.work : plan.status?.work;
  return {
    planInstanceId, dedupKey: planInstanceId ?? scopedKey, planId, projectId,
    stageId: str(plan.stageId) || null, ownerSessionId: str(plan.ownerSessionId) || str(plan.rev?.ownerSessionId) || null,
    slug: str(plan.slug) || str(plan.name) || str(plan.rev?.source?.slug) || '',
    path,
    coverage, tasks, work: isObj(work) ? { status: str(work.status) } : null,
    at: parseTs(plan.at) ?? parseTs(plan.rev?.at), checkedAt: parseTs(plan.checkedAt) ?? parseTs(plan.status?.at), errors,
  };
}

// Deduplicate by (instance or scoped plan identity, taskId); only conflict-free [x] counts.
export function computeStageProgress(plans) {
  const list = arr(plans).map((p, i) => (p && 'dedupKey' in p ? p : normalizePlan(p, i)));
  if (list.length === 0) {
    return { kind: 'no_plan', doneConfirmed: 0, denominator: null, observedUniqueIds: 0, excluded: 0, unconfirmed: 0, conflicts: 0, planCount: 0, display: PROGRESS_LABELS.noPlan };
  }
  const unique = new Map();
  for (const plan of list) {
    for (const task of arr(plan.tasks)) {
      const key = `${plan.dedupKey}\0${task.id}`;
      const prior = unique.get(key);
      if (!prior) unique.set(key, { ...task });
      else if (prior.mark !== task.mark) unique.set(key, { id: task.id, mark: prior.mark === '~' ? task.mark : (task.mark === '~' ? prior.mark : 'x'), conflict: true });
      else if (task.conflict) unique.set(key, { ...prior, conflict: true });
    }
  }
  const all = [...unique.values()];
  const included = all.filter((t) => t.mark !== '~');
  const doneConfirmed = included.filter((t) => t.mark === 'x' && !t.conflict).length;
  const unconfirmed = included.filter((t) => t.mark === 'x' && t.conflict).length;
  const conflicts = included.filter((t) => t.conflict).length;
  const planCount = new Set(list.map((p) => p.dedupKey)).size;
  const base = { observedUniqueIds: all.length, excluded: all.length - included.length, unconfirmed, conflicts, planCount };
  if (!list.every((p) => p.coverage === true)) return { kind: 'uncounted', doneConfirmed, denominator: null, ...base, display: PROGRESS_LABELS.uncounted };
  if (included.length === 0) return { kind: 'empty', doneConfirmed: 0, denominator: 0, ...base, display: PROGRESS_LABELS.empty };
  return { kind: 'counted', doneConfirmed, denominator: included.length, ...base, display: `${doneConfirmed}/${included.length}` };
}

export function collectProjectStages(project, plans) {
  const declared = arr(project.stages).filter(isObj);
  const declaredIds = new Set();
  const consumed = new Set();
  const stages = declared.map((stage, i) => {
    const stageId = str(stage.stageId) || str(stage.id) || `stage-${i + 1}`;
    declaredIds.add(stageId);
    const inline = arr(stage.plans).map((p, pi) => normalizePlan({ ...p, projectId: project.projectId, stageId }, `inline:${stageId}:${pi}`));
    const inlineIds = new Set(inline.map((p) => p.planInstanceId).filter(Boolean));
    const matched = plans.filter((p) => {
      const hit = p.stageId === stageId || (!p.stageId && p.planInstanceId && inlineIds.has(p.planInstanceId));
      if (hit) consumed.add(p);
      return hit;
    });
    const stagePlans = [...inline, ...matched];
    return { stageId, label: str(stage.label) || stageId, blocked: stage.blocked === true, plans: stagePlans, progress: computeStageProgress(stagePlans) };
  });
  const extras = new Map();
  for (const plan of plans) {
    if (consumed.has(plan) || (plan.stageId && declaredIds.has(plan.stageId))) continue;
    const stageId = plan.stageId ?? 'default';
    extras.set(stageId, [...(extras.get(stageId) ?? []), plan]);
  }
  for (const [stageId, stagePlans] of extras) {
    stages.push({ stageId, label: stageId === 'default' ? '계획' : stageId, blocked: false, plans: stagePlans, progress: computeStageProgress(stagePlans) });
  }
  return stages;
}

// Explicit 3-axis freshness split: (a) report staleness (>6h), (b) live projection/cache TTL (60s + >+60s clock-skew), (c) errors.
export function buildFreshness(timestamps, errors, now) {
  const reportTs = timestamps.report.filter((t) => t !== null);
  const reportSkew = reportTs.some((t) => t > now + CLOCK_SKEW_MS);
  const lastActivityAt = reportTs.length ? Math.max(...reportTs) : null;
  const reportAgeMs = lastActivityAt === null ? null : now - lastActivityAt;
  const reportStale = lastActivityAt !== null && !reportSkew && reportAgeMs > STALE_MS;
  const projTs = timestamps.projection.filter((t) => t !== null);
  const projSkew = projTs.some((t) => t > now + CLOCK_SKEW_MS);
  const checkedAt = projTs.length ? (projSkew ? Math.max(...projTs) : Math.min(...projTs)) : null;
  const projAgeMs = checkedAt === null ? null : now - checkedAt;
  const projExpired = checkedAt !== null && !projSkew && projAgeMs >= PROJECTION_TTL_MS;
  return {
    report: { lastActivityAt, ageMs: reportAgeMs, staleMs: STALE_MS, stale: reportStale, clockSkew: reportSkew, fresh: lastActivityAt !== null && !reportSkew && !reportStale },
    projection: { checkedAt, ageMs: projAgeMs, ttlMs: PROJECTION_TTL_MS, expired: projExpired, clockSkew: projSkew, fresh: checkedAt !== null && !projSkew && !projExpired },
    errors,
    clockSkew: reportSkew || projSkew,
  };
}
