import { isDeepStrictEqual } from 'node:util';
import { readProjectRegistry } from './project-registry.mjs';
import { listReportRevisions } from './report-versions.mjs';
import { createSourceCache, hasCompleteDenyContext, readDirectionSources, readDirectionSourcesSync, sameDirectionSources } from './direction-sources.mjs';
import { buildDirectionModel, directionId, searchArchive } from './direction-model.mjs';
import { applyDirectionAction, DirectionStateError, readDirectionOwnerState } from './direction-state.mjs';
import { DIRECTION_LATEST_JSON, publishDirectionHubLocked, readDirectionArtifact } from './direction-publication.mjs';

const inboxRows = model => Object.values(model.inbox).flat();
const targets = model => new Map([...inboxRows(model), ...model.archive].map(row => [row.id, row]));
const reply = json => ({ status: 200, json });
const error = (status, code) => ({ status, json: { ok: false, code } });
const unavailable = () => error(503, 'SOURCE_UNAVAILABLE');
const skipped = reason => ({ ok: false, skipped: reason });
const verified = root => JSON.parse(readDirectionArtifact(root, `/${DIRECTION_LATEST_JSON}`));

// Translate the private owner ledger only here. A deferred version and an acknowledged
// version are independent, and a memo must never outlive access to its source project.
function project(store, sources, { now, snapshot = store.readSnapshot(now), canReadProject = () => true }) {
  const { revision, marks, memos } = readDirectionOwnerState(store);
  const items = Object.fromEntries(Object.entries(marks).map(([id, mark]) => [id, {
    ack: mark.ack, version: mark.defer, deferred: Boolean(mark.defer), bookmarked: mark.bookmark,
  }]));
  const input = { snapshot, sources, now, canReadProject, registry: readProjectRegistry(store),
    committedReports: listReportRevisions(store), ownerState: { items } };
  let model = buildDirectionModel(input);
  const active = memos.filter(m => m.completedAt === null);
  if (active.length) {
    const byId = targets(model), links = new Map(), memoScopes = new Map();
    const notes = [];
    for (const { memoId, text, targetId, createdAt } of active) {
      const target = byId.get(targetId);
      if (!target) continue;
      const { projectKey, projectName } = target;
      // For non-registry targets the model derives an isolated key from the
      // memo UUID. Authorize that key against the original target, not the UUID.
      const projectId = projectKey.startsWith('prj_') ? projectKey : undefined;
      const scope = projectId ?? `isolated_${directionId(['memo', memoId]).slice(3)}`;
      if (!projectId) memoScopes.set(scope, projectKey);
      links.set(directionId([scope, 'memo', memoId]), {
        memoId, targetId, targetVersion: target.version, projectKey, ...(projectName ? { projectName } : {}),
      });
      notes.push({ key: memoId, text, createdAt, projectId });
    }
    model = buildDirectionModel({ ...input, ownerState: { items, memos: notes },
      canReadProject: key => canReadProject(memoScopes.get(key) ?? key) });
    for (const row of [...model.inbox.tier2, ...model.archive]) {
      if (row.kind === 'memo') Object.assign(row, links.get(row.id));
    }
  }
  model.ownerRevision = revision;
  return model;
}

export function publishDirectionSnapshotSync(store, opts) {
  const sources = readDirectionSourcesSync(opts);
  const model = project(store, sources, opts);
  const installedGen = typeof opts.installedGen === 'function' ? opts.installedGen() : opts.installedGen ?? null;
  const result = publishDirectionHubLocked(store, model, {
    gen: opts.generation ?? null, installedGen, sourceCapturedAt: opts.now,
  });
  if (!result.ok) {
    const cause = result.skipped ?? result.error?.code ?? 'IO_ERROR';
    const recovery = result.recoveryFailed ? 'recoveryFailed' : result.initialPublishAborted ? 'initialPublishAborted' : null;
    throw new Error(`direction-hub: ${cause}${recovery ? ` (${recovery})` : ''}`);
  }
  return result.descriptor;
}

// A competing writer can win after capture. Never label a different projection with
// its key, even if the two writers captured the same owner revision.
function matchesPages(root, descriptor, model) {
  if (model.ownerRevision !== descriptor.ownerRevision) return false;
  for (const [kind, count] of Object.entries(descriptor.pages)) {
    const rows = kind === 'inbox' ? inboxRows(model) : model[kind];
    if (rows.length !== descriptor.counts[kind]) return false;
    let offset = 0;
    for (let i = 0; i < count; i++) {
      const page = JSON.parse(readDirectionArtifact(root, `/direction-hub/data/${descriptor.key}/${kind}-${i}.json`));
      if (page?.key !== descriptor.key || !Array.isArray(page.items)
        || JSON.stringify(page.items) !== JSON.stringify(rows.slice(offset, offset + page.items.length))) return false;
      offset += page.items.length;
    }
    if (offset !== rows.length) return false;
  }
  return true;
}

export function createDirectionHubController({
  store, stateDir = store.root, doriStateDir = null, ownGeneration, readInstalledGeneration,
  canReadProject = () => true, onChanged, now = Date.now, debounceMs = 400, pollMs = 2000,
  timers = globalThis, isActive = () => true, onError,
}) {
  const cache = createSourceCache();
  let stopped = false, stale = false, current = null, timer, poll, running, dirty, force;
  const active = () => !stopped && isActive();
  const read = at => readDirectionSources({ doriStateDir, now: at, cache });
  const clock = () => typeof now === 'function' ? now() : now;

  function stop() {
    stopped = true;
    if (timer != null) timers.clearTimeout(timer);
    if (poll != null) timers.clearInterval(poll);
    timer = poll = current = null;
  }

  function accept(descriptor, model, meta = {}) {
    const { key: snapshotKey, gen, publishSeq } = descriptor;
    current = { snapshotKey, gen, publishSeq, descriptor, model, byId: targets(model), ...meta };
  }

  function generationFailure(installed) {
    if (!Number.isSafeInteger(ownGeneration) || ownGeneration < 0 ||
      (installed !== null && (!Number.isSafeInteger(installed) || installed < 0))) return skipped('unknown_generation');
    if (installed > ownGeneration) {
      stale = true;
      stop();
      return skipped('stale_generation');
    }
  }

  async function checkGeneration() {
    const installed = await readInstalledGeneration();
    if (!active()) return { failed: skipped('stopped') };
    const invalid = generationFailure(installed);
    if (invalid) { current = null; return { failed: invalid }; }
    return { installed };
  }

  async function rebuild(forced, polling) {
    const at = clock();
    const sources = await read(at);
    if (!active()) return skipped('stopped');
    const denyComplete = hasCompleteDenyContext(sources);
    if (current?.verifiedSafe && !denyComplete) {
      const gen = await checkGeneration();
      if (gen.failed) return gen.failed;
      if (!isDeepStrictEqual(verified(stateDir), current.descriptor)) { current = null; return skipped('deny_context_unavailable'); }
      current.readOnlyOutage = true;
      return { ok: false, skipped: 'deny_context_unavailable', descriptor: current.descriptor };
    }
    const board = store.readText('published.json');
    if (polling && current && !current.readOnlyOutage && current.board === board && at - current.model.generatedAt < 60000
      && sameDirectionSources(current.sources, sources) && current.model.ownerRevision === readDirectionOwnerState(store).revision
      && isDeepStrictEqual(verified(stateDir), current.descriptor)) {
      const gen = await checkGeneration();
      return gen.failed ?? { ok: true, skipped: 'unchanged', descriptor: current.descriptor };
    }
    const model = project(store, sources, { now: at, canReadProject });
    const gen = await checkGeneration();
    if (gen.failed) return gen.failed;
    const prior = current?.model;
    const same = prior && prior.ownerRevision === model.ownerRevision && prior.readOnly === model.readOnly
      && isDeepStrictEqual(prior.inbox, model.inbox) && isDeepStrictEqual(prior.tracks, model.tracks)
      && isDeepStrictEqual(prior.archive, model.archive) && isDeepStrictEqual(prior.coverage, model.coverage);
    const result = publishDirectionHubLocked(store, model, { gen: ownGeneration, installedGen: gen.installed,
      sourceCapturedAt: same && !forced ? current.descriptor.sourceCapturedAt : at, force: forced });
    if (!result.ok) {
      current = null;
      if (result.skipped === 'stale_generation') { stale = true; stop(); }
      if (result.skipped === 'stale_revision') {
        const descriptor = verified(stateDir);
        if (descriptor?.gen === ownGeneration) {
          const freshSources = readDirectionSourcesSync({ doriStateDir });
          const fresh = project(store, freshSources, { now: descriptor.generatedAt, canReadProject });
          if (matchesPages(stateDir, descriptor, fresh)) accept(descriptor, fresh, { sources: freshSources, board, verifiedSafe: hasCompleteDenyContext(freshSources) });
        }
      }
      return result;
    }
    const descriptor = verified(stateDir);
    if (!isDeepStrictEqual(result.descriptor, descriptor)) { current = null; return skipped('unverified'); }
    const changed = current?.publishSeq !== descriptor.publishSeq;
    accept(descriptor, model, { sources, board, verifiedSafe: denyComplete });
    if (changed && active()) onChanged?.({ schema: 1, revision: descriptor.publishSeq, snapshotKey: descriptor.key });
    return result;
  }

  function refreshNow(options = {}) {
    if (!active()) return Promise.resolve(skipped('stopped'));
    if (timer != null) timers.clearTimeout(timer);
    timer = null;
    force ||= options.force === true;
    if (running) { dirty = true; return running; }
    running = (async () => {
      try {
        let result, polling = options.polling === true;
        do {
          dirty = false;
          const forced = force;
          force = false;
          result = await rebuild(forced, polling);
          polling = false;
        } while (active() && dirty);
        return result;
      } catch (err) {
        if (!(err instanceof Error)) throw err;
        current = null;
        onError?.(err);
        return { ok: false, error: { code: err.code ?? 'IO_ERROR' } };
      } finally { running = null; }
    })();
    return running;
  }

  function scheduleRefresh() {
    if (!active()) return;
    if (timer != null) timers.clearTimeout(timer);
    timer = timers.setTimeout(() => { timer = null; return refreshNow(); }, debounceMs);
    timer.unref?.();
  }

  async function onAction(payload) {
    if (!active() || !current || current.readOnlyOutage) return unavailable();
    try {
      const installed = await readInstalledGeneration();
      if (!active() || !current || current.readOnlyOutage || generationFailure(installed)) return unavailable();
      const disk = verified(stateDir);
      if (!disk || disk.gen !== ownGeneration || disk.readOnly
        || !hasCompleteDenyContext(readDirectionSourcesSync({ doriStateDir, now: clock() }))) return unavailable();
      const { revision, memoId, duplicate } = applyDirectionAction(store, payload, {
        now: clock, canReadProject,
        resolveAuthoritativeTarget(id) {
          const at = clock();
          const sources = readDirectionSourcesSync({ doriStateDir, now: at });
          return targets(project(store, sources, { now: at })).get(id);
        },
      });
      const result = await refreshNow();
      if (!result.ok || !current || current.descriptor.ownerRevision < revision) return unavailable();
      return reply({ ok: true, revision, memoId, duplicate, snapshotKey: current.snapshotKey });
    } catch (err) {
      if (err instanceof DirectionStateError) return error(err.status, err.code);
      throw err;
    }
  }

  function query(kind, opts, select) {
    if (!active() || !current) return unavailable();
    const { snapshotKey: key, gen, model } = current;
    if (key !== opts.key) return error(409, 'STALE');
    const rows = select(model).filter(row => canReadProject(row.projectKey) === true);
    if (kind === 'detail' && !rows.length) return error(404, 'NOT_FOUND');
    const page = Number(opts.page ?? 0), limit = Number(opts.limit ?? 25);
    if (!Number.isSafeInteger(page) || page < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 50) return error(400, 'BAD_QUERY');
    return reply({ ok: true, schema: 1, kind, id: opts.id ?? '', key, gen, ownerRevision: model.ownerRevision,
      total: rows.length, page, totalPages: Math.max(1, Math.ceil(rows.length / limit)),
      items: rows.slice(page * limit, (page + 1) * limit) });
  }

  if (pollMs > 0) {
    poll = timers.setInterval(() => { if (!running && timer == null) return refreshNow({ polling: true }); }, pollMs);
    poll.unref?.();
  }
  return {
    get stale() { return stale; },
    getLatest: () => active() && current
      ? reply(current.readOnlyOutage ? { ...current.descriptor, readOnly: true } : current.descriptor) : unavailable(),
    queryInbox: opts => query('inbox', opts, model => {
      const rows = opts.filter === 'deferred'
        ? model.archive.filter(row => row.deferred || (row.kind === 'deferred' && row.tier === 2))
        : inboxRows(model);
      return rows.filter(row => (!opts.tier || opts.tier === 'all' || row.tier === Number(opts.tier))
        && (opts.filter !== 'unread' || row.unread) && (opts.filter !== 'bookmarked' || row.bookmarked));
    }),
    queryTracks: opts => query('tracks', opts, model => model.tracks.filter(row => !opts.projectKey || row.projectKey === opts.projectKey)),
    queryArchive: opts => query('archive', opts, model => searchArchive(model.index, opts)),
    getDetail: (id, { key }) => query('detail', { key, id }, () => [current.byId.get(id)].filter(Boolean)),
    onAction, scheduleRefresh, refreshNow, stop,
  };
}
