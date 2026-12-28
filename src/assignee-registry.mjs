import { randomUUID } from 'node:crypto';
import { BoardError, PROJECT_ID, SESSION_ID, UUID, readBoardRecord, requireId, sessionAlive } from './board-ledger.mjs';
import { readProjectRegistry, resolveProject, updateRegistry } from './project-registry.mjs';

const capabilityOf = value => requireId(value ?? 'feedback', /^(?:feedback|annotation|option|text)$/);
const stageOf = value => value == null ? null : requireId(value, SESSION_ID);
const quarantine = reason => ({ routeState: 'triage', queue: 'Dori', reason });

function checkTarget(store, binding, capability) {
  const { projectId, assigneeSessionId, incarnationId } = binding;
  requireId(assigneeSessionId, SESSION_ID);
  requireId(incarnationId, UUID);
  const meta = readBoardRecord(store, `sessions/${assigneeSessionId}/meta.json`);
  if (!meta || !sessionAlive(meta)) return quarantine('OFFLINE');
  if (meta.sessionId !== assigneeSessionId || meta.projectId !== projectId) return quarantine('CONFLICT');
  if (meta.incarnationId !== incarnationId) return quarantine('STALE_INCARNATION');
  if (!Array.isArray(meta.answerKinds) || !meta.answerKinds.includes(capability)) return quarantine('UNSUPPORTED');
  return { routeState: 'assigned', projectId, assigneeSessionId, incarnationId };
}

function resolveRoute(store, registry, input) {
  const { projectId, stageId, capability } = input;
  if (!projectId) return quarantine('LEGACY_UNRESOLVED');
  const project = registry.projects.find(p => p.projectId === projectId);
  if (!project || project.deleted) return quarantine('UNMAPPED');
  const bindings = registry.bindings.filter(b => b.projectId === projectId);
  const exact = bindings.filter(b => b.stageId === stageId);
  const matches = exact.length ? exact : bindings.filter(b => b.stageId === null);
  if (!matches.length) return quarantine('UNMAPPED');
  if (matches.length !== 1) return quarantine('CONFLICT');
  // A stale explicit stage target cannot silently fall through to a different lead.
  return checkTarget(store, matches[0], capability);
}

function routeInput(request) {
  const projectId = request.projectId == null ? null : requireId(request.projectId, PROJECT_ID);
  return { projectId, stageId: stageOf(request.stageId), capability: capabilityOf(request.capability) };
}

// Read-only delivery-time check: do not trust a previously returned route.
export function resolveAssignee(store, request) {
  return resolveRoute(store, readProjectRegistry(store), routeInput(request));
}

export function routeAssignee(store, request) {
  const itemId = requireId(request?.itemId, SESSION_ID);
  const input = routeInput(request);
  return updateRegistry(store, request, draft => {
    const prior = draft.triage.find(item => item.itemId === itemId);
    if (prior) throw new BoardError('ALREADY_IN_TRIAGE', 409);
    const route = resolveRoute(store, draft, input);
    if (route.routeState === 'assigned') return route;
    const item = { ...input, ...route, itemId, triageId: randomUUID() };
    draft.triage.push(item);
    return item;
  });
}

function bind(store, draft, request) {
  const { projectId, assigneeSessionId, incarnationId } = request;
  resolveProject(draft, projectId);
  const stageId = stageOf(request.stageId);
  const binding = { projectId, stageId, assigneeSessionId, incarnationId };
  const route = checkTarget(store, binding, capabilityOf(request.capability));
  if (route.routeState === 'triage') throw new BoardError(route.reason, 409);
  draft.bindings = draft.bindings.filter(b => b.projectId !== projectId || b.stageId !== stageId);
  draft.bindings.push(binding);
  return { ...route, stageId };
}

export function bindAssignee(store, request) {
  return updateRegistry(store, request, draft => bind(store, draft, request));
}

export function rebindTriage(store, request) {
  const triageId = requireId(request?.triageId, UUID);
  return updateRegistry(store, request, draft => {
    const index = draft.triage.findIndex(item => item.triageId === triageId);
    if (index < 0) throw new BoardError('NOT_FOUND', 404);
    const { itemId, stageId, capability } = draft.triage[index];
    const route = bind(store, draft, { ...request, stageId, capability });
    draft.triage.splice(index, 1);
    return { ...route, itemId };
  });
}
