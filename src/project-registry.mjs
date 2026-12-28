import { createHash, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { rootAndSlugOf } from './plan-schema.mjs';
import {
  BoardError, PLAN_INSTANCE_ID, PROJECT_ID, SESSION_ID, UUID, readBoardRecord,
  boardEntries, replaceBoardRecord, requireId, requirePlanOwner, sessionAlive, withBoardLock,
} from './board-ledger.mjs';

const REGISTRY = 'board-v1/registry.json';
const SCHEMA = 'briefing.registry/1';
const matches = (pattern, value) => typeof value === 'string' && pattern.test(value);
const validName = name => typeof name === 'string' && name.trim() && name.length <= 128 && !/[\x00-\x1f]/.test(name);
const validProject = p => matches(PROJECT_ID, p?.projectId) && matches(SESSION_ID, p.ownerSessionId)
  && validName(p.name) && typeof p.deleted === 'boolean';
const validStage = id => id === null || matches(SESSION_ID, id);
const validBinding = b => matches(PROJECT_ID, b?.projectId) && validStage(b.stageId)
  && matches(SESSION_ID, b.assigneeSessionId) && matches(UUID, b.incarnationId);
const validTriage = item => matches(UUID, item?.triageId) && matches(SESSION_ID, item.itemId)
  && item.routeState === 'triage' && typeof item.capability === 'string' && validStage(item.stageId)
  && (item.projectId === null || matches(PROJECT_ID, item.projectId));

export function readProjectRegistry(store) {
  const data = readBoardRecord(store, REGISTRY);
  if (!data) return { schema: SCHEMA, revision: 0, projects: [], bindings: [], triage: [], requestIds: [] };
  if (data.schema !== SCHEMA || !Number.isSafeInteger(data.revision) || data.revision < 0
    || !Array.isArray(data.projects) || !data.projects.every(validProject)
    || new Set(data.projects.map(p => p.projectId)).size !== data.projects.length
    || !Array.isArray(data.requestIds) || data.requestIds.length !== data.revision
    || !data.requestIds.every(id => matches(UUID, id)) || new Set(data.requestIds).size !== data.revision
    || !Array.isArray(data.bindings) || !data.bindings.every(validBinding)
    || !Array.isArray(data.triage) || !data.triage.every(validTriage)) throw new BoardError('IO_ERROR', 500);
  return data;
}

// One CAS covers the directory, assignee changes and removal from triage.
// The request is consumed by the same rename as the change, never on rejection.
export function updateRegistry(store, request, change) {
  const requestId = requireId(request?.requestId, UUID);
  if (!Number.isSafeInteger(request.expectedRevision) || request.expectedRevision < 0) throw new BoardError('BAD_REVISION');
  return withBoardLock(store, () => {
    const draft = readProjectRegistry(store);
    if (draft.requestIds.includes(requestId)) throw new BoardError('REQUEST_ID_CONFLICT', 409);
    if (draft.revision !== request.expectedRevision) throw new BoardError('STALE', 409);
    const result = change(draft);
    draft.requestIds.push(requestId);
    draft.revision++;
    replaceBoardRecord(store, REGISTRY, draft);
    return { ...result, revision: draft.revision };
  });
}

export function createProject(store, request) {
  if (!validName(request?.name) || request.projectId !== undefined) throw new BoardError('BAD_PROJECT');
  const ownerSessionId = requireId(request.ownerSessionId, SESSION_ID);
  return updateRegistry(store, request, draft => {
    const project = { projectId: `prj_${randomUUID()}`, name: request.name, ownerSessionId, deleted: false };
    draft.projects.push(project);
    return project;
  });
}

// Legacy paths, display labels and slugs cannot establish a project binding.
export function resolveProject(registry, projectId) {
  if (projectId == null) throw new BoardError('LEGACY_UNRESOLVED', 409);
  requireId(projectId, PROJECT_ID);
  const project = registry.projects.find(p => p.projectId === projectId);
  if (!project) throw new BoardError('NOT_FOUND', 404);
  if (project.deleted) throw new BoardError('DELETED', 410);
  return project;
}

export function tombstoneProject(store, request) {
  return updateRegistry(store, request, draft => {
    const project = resolveProject(draft, request.projectId);
    project.deleted = true;
    return project;
  });
}

function normalizedPath(file) {
  if (!rootAndSlugOf(file) || file.length > 32767 || /[\x00-\x1f<>:"|?*]/.test(file.slice(2))
    || file.slice(3).split(/[\\/]/).some(p => !p || /[. ]$/.test(p))) throw new BoardError('BAD_PATH');
  return file.normalize('NFC').replace(/\\/g, '/').toLowerCase();
}

export function planInstanceOf({ projectId, fullPath, ownerSessionId, sourceHash }) {
  requireId(projectId, PROJECT_ID);
  requireId(ownerSessionId, SESSION_ID);
  if (!matches(/^[0-9a-f]{64}$/, sourceHash)) throw new BoardError('BAD_SOURCE_HASH');
  const tuple = [projectId, normalizedPath(fullPath), ownerSessionId, sourceHash];
  return `pi_${createHash('sha256').update(JSON.stringify(tuple)).digest('hex')}`;
}

const directory = id => `board-v1/plans/${requireId(id, PLAN_INSTANCE_ID)}`;
function latest(store, id) {
  const dir = directory(id);
  const newest = boardEntries(store, dir).filter(name => /^rev-\d{6,}\.json$/.test(name))
    .sort((a, b) => b.length - a.length || b.localeCompare(a))[0];
  if (!newest) return null;
  const rev = readBoardRecord(store, `${dir}/${newest}`);
  if (!rev || rev.planInstanceId !== id || rev.rev !== Number(newest.slice(4, -5))
    || !Number.isSafeInteger(rev.rev) || rev.rev < 1 || !rev.source
    || (rev.planSequence !== undefined && !(Number.isSafeInteger(rev.planSequence) && rev.planSequence > 0))
    || !matches(PROJECT_ID, rev.projectId) || !matches(SESSION_ID, rev.ownerSessionId)
    || !matches(/^[0-9a-f]{64}$/, rev.sourceHash)
    || rev.sourceHash !== (rev.source.planPath ? rev.source.planSha256 : rev.source.draftSha256)) {
    throw new BoardError('IO_ERROR', 500);
  }
  const fullPath = rev.source.planPath ?? rev.source.draftPath;
  try {
    if (normalizedPath(fullPath) !== rev.normalizedFullPath || planInstanceOf({ ...rev, fullPath }) !== id) {
      throw new BoardError('IO_ERROR', 500);
    }
  } catch (err) {
    if (!(err instanceof BoardError)) throw err;
    throw new BoardError('IO_ERROR', 500);
  }
  return rev;
}

const numberFile = id => `${String(id).padStart(6, '0')}.json`;
const digest = value => createHash('sha256').update(value).digest('hex');

function questionScope(store, record, problems) {
  const { projectId, ownerSessionId, planId, normalizedFullPath } = record;
  const pathKey = normalizedFullPath && digest(normalizedFullPath);
  let snapshot;
  try { snapshot = store.readSnapshot(); }
  catch (err) {
    problems.push(`결정 목록 읽기 실패(${err.code ?? 'IO_ERROR'}) - 질문 연결을 건너뜀`);
    return null;
  }
  if (snapshot.readErrors.some(e => /^decisions[\\/]/.test(e.rel))) {
    problems.push('결정 파일 읽기 실패(IO_ERROR) - 질문 연결을 건너뜀');
    return null;
  }
  const decisions = snapshot.decisions.filter(d => d?.source === 'plan' && d.planId === planId
    && d.projectId === projectId && d.pathKey === pathKey && Number.isSafeInteger(d.id) && d.id > 0);
  for (const q of record.plan.questions) {
    if (q.decisionId === undefined) continue;
    const d = snapshot.decisions.find(item => item?.id === q.decisionId);
    if (!d || d.sessionId !== ownerSessionId || d.projectId !== projectId
      || (d.source === 'plan' && (d.qid !== q.id || !decisions.includes(d)))) throw new BoardError('DECISION_MISMATCH', 409);
  }
  const states = decisions.map(d => {
    const file = numberFile(d.id);
    try {
      if (store.readText(`answers/${file}`) !== null) return { d, state: 'blocked' };
      const closure = readBoardRecord(store, `decision-closures/${file}`);
      if (closure) return { d, state: closure.reason === 'held' ? 'blocked' : 'closed' };
      return { d, state: 'open' };
    } catch (err) {
      problems.push(`결정 #${d.id} 상태 읽기 실패(${err.code ?? 'IO_ERROR'}) - 닫지 않음`);
      return { d, state: 'blocked' };
    }
  });
  for (const { d, state } of states) if (state === 'open') requirePlanOwner(store, record, d.sessionId);
  return { states, pathKey };
}

// Ownership is scoped by project and full source path across revisions. A new
// source hash creates a new plan instance, not a second copy of each open qid.
function syncQuestions(store, record, context) {
  const { claim, scope, problems } = context;
  const { planId, ownerSessionId: sessionId, projectId, planInstanceId, at, plan } = record;
  const out = { opened: [], created: [], closed: [] };
  if (!scope) return out;
  const { states, pathKey } = scope;
  const open = new Map(plan.questions.filter(q => q.state === 'open').map(q => [q.id, q]));
  const blocked = new Set();
  const reusable = new Map();
  for (const { d, state } of states) {
    if (state === 'closed') continue;
    if (state === 'blocked') { blocked.add(d.qid); continue; }
    try {
      claim(d.id, () => {
        if (open.has(d.qid) && d.sessionId === sessionId) {
          reusable.set(d.qid, d.id);
          return;
        }
        store.writeNew(`decision-closures/${numberFile(d.id)}`, { id: d.id, reason: 'superseded', at });
        out.closed.push(d.id);
      });
    } catch (err) {
      blocked.add(d.qid);
      if (!['BUSY', 'ANSWERED', 'CLOSED', 'EEXIST'].includes(err.code)) {
        problems.push(`결정 #${d.id} 닫기 실패(${err.code ?? 'IO_ERROR'})`);
      }
    }
  }
  for (const q of open.values()) {
    if (blocked.has(q.id)) continue;
    const keep = q.decisionId ?? reusable.get(q.id);
    if (keep !== undefined) { out.opened.push(keep); continue; }
    const id = store.allocDecisionId({
      sessionId, question: q.text, options: q.options, recommend: q.recommend, reason: q.reason,
      blocks: q.blocks, createdAt: at, source: 'plan', planId, qid: q.id, projectId, planInstanceId, pathKey,
    });
    out.created.push(id);
    out.opened.push(id);
  }
  return out;
}

// A path-scoped sequence is committed IN the revision: no second pointer write
// to lose on a crash, and ties in the clock cannot revive an older owner.
function activePlan(store, projectId, path) {
  return readProjectPlans(store, projectId).map(p => p.rev).filter(r => r.normalizedFullPath === path)
    .sort((a, b) => (b.planSequence ?? 0) - (a.planSequence ?? 0) || b.at - a.at)[0];
}

function checkLegacyOwner(store, record, concurrent) {
  const previous = store.readPlans().find(p => p.planId === record.planId)?.rev;
  // Original wx writers may race before either has published session metadata.
  if (concurrent && previous && !existsSync(join(store.root, 'sessions', requireId(previous.ownerSessionId, SESSION_ID), 'meta.json'))) return;
  if (previous) requirePlanOwner(store, record, previous.ownerSessionId);
}

export function savePlanBrief(store, record, problems) {
  const { projectId, ownerSessionId, source } = record;
  if (projectId === undefined && !record.plan.questions.length && !existsSync(join(store.root, 'decisions'))
    && !sessionAlive(readBoardRecord(store, `sessions/${requireId(ownerSessionId, SESSION_ID)}/meta.json`) ?? {})) {
    checkLegacyOwner(store, record, true);
    return { ...store.writePlanRev(record.planId, record), questions: { opened: [], created: [], closed: [] } };
  }
  return withBoardLock(store, claim => {
    if (projectId === undefined) {
      checkLegacyOwner(store, record, false);
      const scope = questionScope(store, record, problems);
      const saved = store.writePlanRev(record.planId, record);
      return { ...saved, questions: syncQuestions(store, record, { claim, scope, problems }) };
    }
    const project = resolveProject(readProjectRegistry(store), projectId);
    const fullPath = source.planPath ?? source.draftPath;
    const normalizedFullPath = normalizedPath(fullPath);
    const active = activePlan(store, projectId, normalizedFullPath);
    requirePlanOwner(store, record, active?.ownerSessionId ?? project.ownerSessionId);
    const planSequence = (active?.planSequence ?? 0) + 1;
    const sourceHash = source.planPath ? source.planSha256 : source.draftSha256;
    const planInstanceId = planInstanceOf({ projectId, ownerSessionId, fullPath, sourceHash });
    const rev = (latest(store, planInstanceId)?.rev ?? 0) + 1;
    const rel = `${directory(planInstanceId)}/rev-${String(rev).padStart(6, '0')}.json`;
    const data = { ...record, planInstanceId, sourceHash, normalizedFullPath, planSequence, rev };
    const scope = questionScope(store, data, problems);
    replaceBoardRecord(store, rel, data);
    return { rev, rel, planInstanceId, questions: syncQuestions(store, data, { claim, scope, problems }) };
  });
}

export function readProjectPlans(store, projectId) {
  requireId(projectId, PROJECT_ID);
  const plans = [];
  for (const id of boardEntries(store, 'board-v1/plans').filter(name => PLAN_INSTANCE_ID.test(name))) {
    const rev = latest(store, id);
    if (rev?.projectId !== projectId) continue;
    const status = readBoardRecord(store, `${directory(id)}/status.json`);
    plans.push({ planId: rev.planId, planInstanceId: id, rev, status });
  }
  return plans;
}

export function writeProjectPlanStatus(store, id, status) {
  const rel = `${directory(id)}/status.json`;
  withBoardLock(store, () => {
    const rev = latest(store, id);
    if (!rev || rev.ownerSessionId !== status.bySessionId || rev.planId !== status.planId
      || rev.projectId !== status.projectId) throw new BoardError('STALE', 409);
    resolveProject(readProjectRegistry(store), rev.projectId);
    if (activePlan(store, rev.projectId, rev.normalizedFullPath)?.planInstanceId !== id) throw new BoardError('STALE', 409);
    const previous = readBoardRecord(store, rel);
    if (previous && previous.at > status.at) throw new BoardError('STALE', 409);
    replaceBoardRecord(store, rel, { ...status, planInstanceId: id });
  });
}
