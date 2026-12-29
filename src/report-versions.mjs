import { createHash, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { ASSET_NAME_RE } from './assets.mjs';
import {
  BoardError, PROJECT_ID, SESSION_ID, UUID, boardEntries, readBoardRecord,
  replaceBoardRecord, requireId, withBoardLock,
} from './board-ledger.mjs';
import { readProjectRegistry, resolveProject } from './project-registry.mjs';

const REPORTS = 'board-v1/reports';
const BINDINGS = 'board-v1/report-bindings';
const SOURCE_REPORT = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const corrupt = () => new BoardError('IO_ERROR', 500);
const missing = () => new BoardError('NOT_FOUND', 404);
const positive = rev => Number.isSafeInteger(rev) && rev > 0;
const directory = id => `${REPORTS}/${requireId(id, UUID)}`;
const file = (id, rev) => `${directory(id)}/rev-${String(rev).padStart(6, '0')}.json`;
const pad6 = id => `${String(id).padStart(6, '0')}.json`;

export function reportDecisionIds(payload) {
  const ids = new Set();
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return ids;
  if (positive(payload.decisionId)) ids.add(payload.decisionId);
  if (Array.isArray(payload.decisions)) {
    for (const entry of payload.decisions) {
      const id = typeof entry === 'number' ? entry : entry?.id;
      if (positive(id)) ids.add(id);
    }
  }
  if (Array.isArray(payload.blocks)) {
    for (const block of payload.blocks) {
      if (block?.kind === 'compare' && positive(block.decision)) ids.add(block.decision);
    }
  }
  return ids;
}

function supersedeDroppedDecisions(store, withDecisionClaim, { head, nextPayload, explicit, rev, at }) {
  const prevIds = reportDecisionIds(head.payload);
  const nextIds = reportDecisionIds(nextPayload);
  const candidates = new Set();
  for (const id of prevIds) if (!nextIds.has(id)) candidates.add(id);
  if (Array.isArray(explicit)) for (const id of explicit) if (positive(id)) candidates.add(id);
  for (const id of candidates) {
    const name = pad6(id);
    const rec = store.readRecord(`decisions/${name}`);
    if (!rec || rec.sessionId !== head.source.sourceSessionId
      || (rec.projectId !== undefined && rec.projectId !== head.source.projectId)) continue;
    try {
      withDecisionClaim(id, () => {
        store.writeNew(`decision-closures/${name}`, { id, reason: 'superseded', at, supersededByRev: rev });
      });
    } catch (err) {
      if (!(err instanceof Error) || !['BUSY', 'ANSWERED', 'CLOSED', 'EEXIST'].includes(err.code)) throw err;
    }
  }
}

function sourceOf(input) {
  return {
    projectId: requireId(input?.projectId, PROJECT_ID),
    sourceSessionId: requireId(input.sourceSessionId, SESSION_ID),
    sourceReportId: requireId(input.sourceReportId, SOURCE_REPORT),
    incarnationId: requireId(input.incarnationId, UUID),
  };
}

// The source key is private. Public links contain a random UUID, never a slug
// or a digest derived from text a reader could guess.
const bindingPath = source => `${BINDINGS}/${digest(source)}.json`;
function bindingFor(store, source) {
  const binding = readBoardRecord(store, bindingPath(source));
  if (!binding) return null;
  if (typeof binding.reportId !== 'string' || !UUID.test(binding.reportId)
    || !isDeepStrictEqual(binding.source, source)) throw corrupt();
  return binding.reportId;
}

function imageName(image) {
  if (image?.sha !== undefined && image.sha256 !== undefined && image.sha !== image.sha256) return null;
  const sha = image?.sha256 ?? image?.sha;
  const ext = image?.ext ?? 'png';
  if (typeof sha !== 'string' || typeof ext !== 'string') return null;
  const name = `${sha}.${ext}`;
  return ASSET_NAME_RE.test(name) ? name : null;
}

function validPayload(payload, source) {
  return payload !== null && typeof payload === 'object' && !Array.isArray(payload)
    && (payload.id === undefined || payload.id === source.sourceReportId)
    && (payload.images === undefined || (Array.isArray(payload.images)
      && payload.images.length <= 6 && payload.images.every(imageName)));
}

function revision(store, head, rev) {
  const record = readBoardRecord(store, file(head.reportId, rev));
  if (!record || record.reportId !== head.reportId || record.rev !== rev
    || !isDeepStrictEqual(record.source, head.source) || !Number.isSafeInteger(record.at)
    || !validPayload(record.payload, head.source)) throw corrupt();
  const { contentHash, ...body } = record;
  if (digest(body) !== contentHash || (rev === head.rev && head.contentHash !== contentHash)) throw corrupt();
  return record;
}

function loadHead(store, reportId) {
  const head = readBoardRecord(store, `${directory(reportId)}/head.json`);
  if (!head) return null;
  if (head.reportId !== reportId || !positive(head.rev)) throw corrupt();
  try {
    const source = sourceOf(head.source);
    if (!isDeepStrictEqual(head.source, source) || bindingFor(store, source) !== reportId) throw corrupt();
  } catch (err) {
    if (!(err instanceof BoardError)) throw err;
    throw corrupt();
  }
  return revision(store, head, head.rev);
}

function snapshot(record, latestRev) {
  const { source, ...fields } = record;
  return { ...fields, ...source, latestRev, readOnly: record.rev !== latestRev };
}

// Resolve a source before a CAS append. The writer rechecks under write.lock.
export function readReportHead(store, input) {
  const source = sourceOf(input);
  const id = bindingFor(store, source);
  if (!id) return null;
  const head = loadHead(store, id);
  if (!head || !isDeepStrictEqual(head.source, source)) throw corrupt();
  resolveProject(readProjectRegistry(store), source.projectId);
  return snapshot(head, head.rev);
}

export function readReportHeadById(store, reportId, projectId) {
  const id = requireId(reportId, UUID);
  if (projectId !== undefined) requireId(projectId, PROJECT_ID);
  const head = loadHead(store, id);
  if (!head || (projectId !== undefined && head.source.projectId !== projectId)) return null;
  resolveProject(readProjectRegistry(store), head.source.projectId);
  return snapshot(head, head.rev);
}

// No age filter, implicit latest fallback or dependency on sessions/*/reports.json.
export function readReportRevision(store, target) {
  const reportId = requireId(target?.reportId, UUID);
  const { projectId, rev } = target;
  if (!positive(rev)) throw new BoardError('BAD_REVISION');
  if (projectId !== undefined) requireId(projectId, PROJECT_ID);
  const head = loadHead(store, reportId);
  if (!head || rev > head.rev || (projectId !== undefined && projectId !== head.source.projectId)) throw missing();
  resolveProject(readProjectRegistry(store), head.source.projectId);
  return snapshot(rev === head.rev ? head : revision(store, head, rev), head.rev);
}

// `at` is publication metadata, outside the content compared for idempotency.
// Only the head rename commits a revision. A retry after a failed rename may
// publish the identical staged record, never replace it or skip a number.
export function appendReportRevision(store, request, at = Date.now()) {
  const source = sourceOf(request);
  const { payload, expectedRev, reportId: requested } = request;
  if (requested !== undefined) requireId(requested, UUID);
  if (expectedRev !== 0 && !positive(expectedRev)) throw new BoardError('BAD_REVISION');
  if (!Number.isSafeInteger(at) || !validPayload(payload, source)) throw new BoardError('BAD_REPORT');
  let json;
  try { json = JSON.stringify(payload); }
  catch (err) {
    if (!(err instanceof TypeError || err instanceof RangeError)) throw err;
    throw new BoardError('BAD_REPORT');
  }
  if (!json || !isDeepStrictEqual(payload, JSON.parse(json))) throw new BoardError('BAD_REPORT');
  return withBoardLock(store, withDecisionClaim => {
    resolveProject(readProjectRegistry(store), source.projectId);
    const bound = bindingFor(store, source);
    if (requested !== undefined && requested !== bound) throw missing();
    const head = bound && loadHead(store, bound);
    // A missing commit pointer on an already-bound source is not a new
    // history. In particular, never reconstruct a head from an old v1 file.
    if (bound && (!head || !isDeepStrictEqual(source, head.source))) throw corrupt();
    if ((head?.rev ?? 0) !== expectedRev) throw new BoardError('STALE', 409);
    if (head && isDeepStrictEqual(head.payload, payload)) return snapshot(head, head.rev);
    const rev = expectedRev + 1;
    if (!positive(rev)) throw new BoardError('BAD_REVISION');
    const reportId = bound ?? randomUUID();
    const body = { reportId, source, rev, at, payload };
    let record = { ...body, contentHash: digest(body) };
    const text = JSON.stringify(record) + '\n';
    if (Buffer.byteLength(text) > 2 * 1024 * 1024) throw new BoardError('LIMIT', 413);
    try { store.writeNew(file(reportId, rev), text); }
    catch (err) {
      if (!(err instanceof Error) || err.code !== 'EEXIST' || !bound) throw corrupt();
      const staged = revision(store, { reportId, source }, rev);
      if (!isDeepStrictEqual(staged.payload, payload)) throw corrupt();
      record = staged;
    }
    replaceBoardRecord(store, `${directory(reportId)}/head.json`, {
      reportId, source, rev, contentHash: record.contentHash,
    });
    // First publication is discoverable only once the source binding also
    // exists. A failed first write must not strand the source behind a bad ID.
    if (!bound) replaceBoardRecord(store, bindingPath(source), { source, reportId });
    if (head) supersedeDroppedDecisions(store, withDecisionClaim, {
      head, nextPayload: payload, explicit: request.supersedeDecisionIds, rev, at,
    });
    return snapshot(record, rev);
  });
}

export function listReportRevisions(store, projectId) {
  if (projectId !== undefined) requireId(projectId, PROJECT_ID);
  const { projects } = readProjectRegistry(store);
  const active = new Set(projects.filter(p => !p.deleted).map(p => p.projectId));
  const out = [];
  for (const name of boardEntries(store, BINDINGS).filter(n => /^[0-9a-f]{64}\.json$/.test(n))) {
    const binding = readBoardRecord(store, `${BINDINGS}/${name}`);
    const id = binding?.reportId;
    if (typeof id !== 'string' || !UUID.test(id)) throw corrupt();
    const head = loadHead(store, id);
    if (!head || bindingPath(head.source) !== `${BINDINGS}/${name}`) throw corrupt();
    if (!active.has(head.source.projectId)
      || (projectId !== undefined && head.source.projectId !== projectId)) continue;
    for (let rev = head.rev; rev > 0; rev--) {
      const record = rev === head.rev ? head : revision(store, head, rev);
      out.push(snapshot(record, head.rev));
    }
  }
  return out;
}

// Unlike conservative GC, authorization includes only actual image fields of
// committed revisions. Never infer access from a filename in report prose.
export function reportAssetRefs(store, projectId) {
  if (projectId !== undefined) requireId(projectId, PROJECT_ID);
  const { projects } = readProjectRegistry(store);
  const active = new Set(projects.filter(p => !p.deleted).map(p => p.projectId));
  const refs = new Set();
  for (const name of boardEntries(store, BINDINGS).filter(name => /^[0-9a-f]{64}\.json$/.test(name))) {
    const binding = readBoardRecord(store, `${BINDINGS}/${name}`);
    const id = binding?.reportId;
    if (typeof id !== 'string' || !UUID.test(id)) throw corrupt();
    const head = loadHead(store, id);
    if (!head || bindingPath(head.source) !== `${BINDINGS}/${name}`) throw corrupt();
    if (!active.has(head.source.projectId)
      || (projectId !== undefined && head.source.projectId !== projectId)) continue;
    for (let rev = head.rev; rev > 0; rev--) {
      const record = rev === head.rev ? head : revision(store, head, rev);
      for (const image of record.payload.images ?? []) refs.add(imageName(image));
    }
  }
  return refs;
}
