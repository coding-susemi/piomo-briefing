// Assemble and publish bounded dual (.json + offline .js) project snapshots before the 2 MiB cap,
// leaving legacy stores without board registry/metadata byte-identical.
import { BoardError, UUID, boardEntries, readBoardFlags, readBoardRecord } from './board-ledger.mjs';
import { INTAKE, readFeedback } from './feedback-store.mjs';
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

function assembleProjectModel(fullVm, store, now) {
  if (fullVm?.projectModel && typeof fullVm.projectModel === 'object') return fullVm.projectModel;
  const registry = readProjectRegistry(store);
  const plans = [];
  for (const project of registry.projects) {
    if (!project.deleted) plans.push(...readProjectPlans(store, project.projectId));
  }
  return buildProjectModel({
    now,
    registry,
    sessions: Array.isArray(fullVm?.sessions) ? fullVm.sessions : [],
    reports: listReportRevisions(store),
    feedback: readActiveFeedback(store),
    plans,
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

// Publishes project artifacts when board project state exists (or fullVm.projectModel is supplied).
// Strips fullVm.projectModel from the returned model so only bounded page-0 rows and the fixed
// descriptor enter the 2 MiB view-model cap.
export function publishBoardProjects(fullVm, store, now = Date.now()) {
  if (!fullVm || typeof fullVm !== 'object' || !store) return fullVm;
  const hasExplicitModel = fullVm.projectModel != null && typeof fullVm.projectModel === 'object';
  let flags;
  try { flags = readBoardFlags(store); }
  catch (err) {
    if (!(err instanceof BoardError)) throw err;
    return fullVm;
  }
  if (!hasExplicitModel) {
    if (!flags.projectAggregation) return fullVm;
    let hasRegistry = false;
    try { hasRegistry = readBoardRecord(store, 'board-v1/registry.json') !== null; }
    catch (err) {
      if (!(err instanceof BoardError)) throw err;
      return {
        ...fullVm,
        projects: [],
        projectCatalogue: safePriorDescriptor(store),
        projectPublicationError: { code: err.code, target: 'board-v1/registry.json', message: err.message, at: now },
      };
    }
    if (!hasRegistry) return fullVm;
  }
  const { projectModel: _inputModel, ...base } = fullVm;
  if (!flags.projectAggregation && !hasExplicitModel) return base;
  let projectModel;
  try {
    projectModel = assembleProjectModel(fullVm, store, now);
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
