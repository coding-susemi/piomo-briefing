// Assemble and publish bounded dual (.json + offline .js) project snapshots before the 2 MiB cap,
// leaving legacy stores without board registry/metadata byte-identical.
import { BoardError, UUID, boardEntries, readBoardFlags, readBoardRecord } from './board-ledger.mjs';
import { INTAKE, readFeedback } from './feedback-store.mjs';
import { planIdOf, rootAndSlugOf } from './plan-schema.mjs';
import { buildProjectModel } from './project-model.mjs';
import { publishProjects, readProjectDescriptor } from './project-publication.mjs';
import { readProjectPlans, readProjectRegistry } from './project-registry.mjs';
import { listReportRevisions } from './report-versions.mjs';

function readActiveFeedback(store) {
  const out = [];
  for (const fid of boardEntries(store, INTAKE).filter(name => UUID.test(name))) {
    const fb = readFeedback(store, fid);
    if (fb) out.push(fb);
  }
  return out;
}

const list = value => Array.isArray(value) ? value : [];
const validPlanId = id => typeof id === 'string' && /^p[0-9a-f]{12}$/.test(id);
const sessionId = s => s?.id ?? s?.sessionId;
const conflict = Symbol('conflicting or inactive project');

function sessionProjects(projects, sessions, rawSessions) {
  const bindings = new Map();
  const bind = (id, projectId) => {
    if (!id || projectId == null || projectId === '') return;
    // Only unbound history is absent. An explicit invalid or disputed binding stays rejected.
    const valid = projects.has(projectId) && (!bindings.has(id) || bindings.get(id) === projectId);
    bindings.set(id, valid ? projectId : conflict);
  };
  for (const s of sessions) bind(sessionId(s), s?.projectId);
  for (const s of rawSessions) bind(s?.sid, s?.meta?.projectId);
  return bindings;
}

function planPath(record) {
  const source = record.rev?.source ?? record.source;
  const file = record.rev?.normalizedFullPath ?? record.normalizedFullPath ?? record.path
    ?? source?.planPath ?? source?.draftPath;
  if (!rootAndSlugOf(file) || file.length > 32767 || /[\x00-\x1f<>:"|?*]/.test(file.slice(2))
    || file.slice(3).split(/[\\/]/).some(p => !p || /[. ]$/.test(p))) return '';
  return file.normalize('NFC').replace(/\\/g, '/').toLowerCase();
}

function activeBoardPlans(store, projectId) {
  const active = new Map();
  // Let the registry validate revisions first. Only current instances need status I/O.
  const revisions = readProjectPlans({
    root: store.root,
    readText: (rel, limits) => rel.endsWith('/status.json') ? null : store.readText(rel, limits),
  }, projectId);
  for (const p of revisions) {
    const prior = active.get(p.rev.normalizedFullPath);
    if (!prior || ((p.rev.planSequence ?? 0) - (prior.rev.planSequence ?? 0)
      || (p.rev.at ?? 0) - (prior.rev.at ?? 0)
      || p.planInstanceId.localeCompare(prior.planInstanceId)) > 0) {
      active.set(p.rev.normalizedFullPath, p);
    }
  }
  return [...active.values()].map(p => {
    try {
      return { ...p, status: readBoardRecord(store, `board-v1/plans/${p.planInstanceId}/status.json`) };
    } catch (err) {
      if (!(err instanceof BoardError)) throw err;
      return { ...p, readErrors: [err] };
    }
  });
}

function legacyClaims(bindings, rawSessions) {
  const claims = new Map();
  for (const { sid, meta } of rawSessions) {
    const projectId = bindings.get(sid);
    if (!projectId || projectId === conflict || !meta) continue;
    const files = meta.planFiles ?? {};
    for (const id of new Set([...list(meta.planIds), ...Object.keys(meta.planWrites ?? {}), ...Object.keys(files)])) {
      if (!validPlanId(id)) continue;
      if (!claims.has(id)) claims.set(id, new Map());
      const projects = claims.get(id);
      if (!projects.has(projectId)) projects.set(projectId, new Set());
      const path = Object.hasOwn(files, id) && planPath({ source: files[id] });
      if (path) projects.get(projectId).add(path);
    }
  }
  return claims;
}

function legacyOwner(plan, bindings, claims) {
  const owner = bindings.get(plan.rev?.ownerSessionId);
  const candidates = claims.get(plan.planId);
  if (owner || !candidates) return owner;
  const path = planPath(plan);
  let match;
  for (const [projectId, paths] of candidates) {
    // A pathless observation cannot distinguish even two well-documented claims.
    if (path && paths.size && !paths.has(path)) continue;
    if (match) return conflict;
    match = projectId;
  }
  return match ?? conflict;
}

function projectPlans(store, projectId, sources) {
  const { bindings, sessions, claims, legacy } = sources;
  const plans = [];
  const paths = new Set();
  const ids = new Set();
  const pathless = new Set();
  // A known path disambiguates a colliding ID. A pathless observation can only alias it.
  const add = (p, rejected = false) => {
    const id = p.planId;
    const hints = claims.get(id)?.get(projectId);
    const path = planPath(p) || (hints?.size === 1 ? hints.values().next().value : '');
    const duplicate = path ? paths.has(path) || pathless.has(id) : ids.has(id);
    ids.add(id);
    if (path) {
      paths.add(path);
      const { root, slug } = rootAndSlugOf(path);
      ids.add(planIdOf(root, slug));
    } else if (!duplicate) pathless.add(id);
    if (!duplicate && !rejected) plans.push({ ...p, projectId, path });
  };
  try {
    for (const p of activeBoardPlans(store, projectId)) add(p);
  } catch (err) {
    if (!(err instanceof BoardError)) throw err;
    return [{ projectId, coverage: false, errors: [{ projectId, code: err.code, message: '계획 읽기 실패' }] }];
  }

  const foreign = sid => bindings.has(sid) && bindings.get(sid) !== projectId;
  for (const { plan, owner } of legacy) {
    const rejected = (owner !== undefined && owner !== projectId) || foreign(plan.status?.bySessionId);
    if (!rejected && owner === undefined) continue;
    // Reserve rejected identities too: a rendered session copy cannot reverse a conflict.
    add(plan, rejected);
  }
  for (const s of sessions) {
    const p = s?.plan;
    if (!validPlanId(p?.planId) || s.projectId !== projectId || bindings.get(sessionId(s)) !== projectId
      || bindings.get(p.ownerSessionId) !== projectId || (p.projectId != null && p.projectId !== projectId)
      || foreign(p.status?.bySessionId)) continue;
    add(p);
  }
  return plans;
}

function assembleProjectModel(store, registry, { fullVm, now, snap }) {
  const projects = new Set(registry.projects.filter(p => !p.deleted).map(p => p.projectId));
  const sessions = list(fullVm.sessions);
  const rawSessions = list(snap?.sessions).filter(s => s?.sid);
  const bindings = sessionProjects(projects, sessions, rawSessions);
  const claims = legacyClaims(bindings, rawSessions);
  const legacy = list(snap?.plans).filter(p => validPlanId(p?.planId))
    .map(plan => ({ plan, owner: legacyOwner(plan, bindings, claims) }));
  const sources = { bindings, sessions, claims, legacy };
  return buildProjectModel({
    now,
    registry,
    sessions,
    reports: listReportRevisions(store),
    feedback: readActiveFeedback(store),
    plans: [...projects].flatMap(id => projectPlans(store, id, sources)),
    readErrors: Array.isArray(fullVm?.readErrors) ? fullVm.readErrors : [],
  }, now);
}

function safePriorDescriptor(store) {
  try { return readProjectDescriptor(store); }
  catch (err) {
    if (err instanceof Error) return null;
    throw err;
  }
}

// readProjectRegistry synthesizes an empty registry on ENOENT. Keep that distinction
// without probing the file twice (or racing an intervening registry update).
function existingRegistry(store) {
  let missing = false;
  const registry = readProjectRegistry({
    readText(rel, limits) {
      const text = store.readText(rel, limits);
      missing = text === null;
      return text;
    },
  });
  return missing ? null : registry;
}

// Publishes project artifacts when board project state exists (or fullVm.projectModel is supplied).
// Strips fullVm.projectModel from the returned model so only bounded page-0 rows and the fixed
// descriptor enter the 2 MiB view-model cap.
export function publishBoardProjects(fullVm, store, now = Date.now(), snap) {
  if (!fullVm || typeof fullVm !== 'object' || !store) return fullVm;
  const hasExplicitModel = fullVm.projectModel != null && typeof fullVm.projectModel === 'object';
  let flags;
  try { flags = readBoardFlags(store); }
  catch (err) {
    if (!(err instanceof BoardError)) throw err;
    return fullVm;
  }
  let registry;
  if (!hasExplicitModel) {
    if (!flags.projectAggregation) return fullVm;
    try {
      registry = existingRegistry(store);
      if (!registry) return fullVm;
    }
    catch (err) {
      if (!(err instanceof BoardError)) throw err;
      return {
        ...fullVm,
        projects: [],
        projectCatalogue: safePriorDescriptor(store),
        projectPublicationError: { code: err.code, target: 'board-v1/registry.json', message: err.message, at: now },
      };
    }
  }
  const { projectModel: _inputModel, ...base } = fullVm;
  let projectModel;
  try {
    projectModel = hasExplicitModel ? fullVm.projectModel : assembleProjectModel(store, registry, { fullVm, now, snap });
  } catch (err) {
    if (!(err instanceof Error)) throw err;
    return {
      ...base,
      projects: [],
      projectCatalogue: safePriorDescriptor(store),
      projectPublicationError: {
        code: typeof err.code === 'string' ? err.code : 'IO_ERROR',
        target: null,
        message: err.message,
        at: now,
      },
    };
  }
  const published = publishProjects({ ...base, projectModel }, store, { now });
  const { projectModel: _dropped, ...bounded } = published.model;
  return bounded;
}
