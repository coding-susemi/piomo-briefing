/* The direction snapshot is independent of the page VM. Only the caller owns drafts and selection. */
(function (g) {
  'use strict';
  const http = /^https?:$/.test(g.location?.protocol);
  const base = '/direction-hub/';
  const keyPattern = /^[a-f0-9]{64}$/;
  const detailPattern = /^dh_[a-f0-9]{32}$/;
  const matches = (pattern, value) => typeof value === 'string' && pattern.test(value);
  const natural = value => Number.isSafeInteger(value) && value >= 0;
  const fields = {
    inbox: ['limit', 'tier', 'filter'],
    tracks: ['limit', 'projectKey'],
    archive: ['limit', 'category', 'q', 'projectKey', 'dateRange', 'bookmarked'],
  };
  const listeners = new Set(), scripts = new Map(), requests = new Map();
  const initial = {
    status: 'loading', ready: false, loading: true, degraded: false, error: null, offline: !http, readOnly: true,
    latest: null, snapshotKey: null, inbox: null, tracks: null, archive: null, detail: null,
  };
  let state = initial, epoch = 0, pending;
  const getState = () => ({ ...state });
  const failure = (code, status = 0) => Object.assign(new Error(code), { code, status });

  // A file callback belongs to its executing script, not whichever request started most recently.
  if (!http) (g.window ?? g).__briefDirection = body => {
    const script = g.document.currentScript;
    const handler = scripts.get(script) ?? (!('currentScript' in g.document) && scripts.size === 1
      ? scripts.values().next().value : null);
    handler?.(body);
  };
  function local(key, kind, id) {
    return new Promise((resolve, reject) => {
      const sc = g.document.createElement('script');
      const timer = g.setTimeout?.(() => finish(null, failure('TIMEOUT')), 10000);
      function finish(body, error) {
        if (!scripts.delete(sc)) return;
        g.clearTimeout?.(timer);
        sc.remove?.();
        if (error) reject(error);
        else resolve(body);
      }
      scripts.set(sc, body => finish(body));
      sc.addEventListener('load', () => finish(null, failure('INVALID_ARTIFACT')), { once: true });
      sc.addEventListener('error', () => finish(null, failure('MISSING_ARTIFACT')), { once: true });
      try { g.BriefRoadmapData.directionScript(sc, key, kind, id); }
      catch (error) { finish(null, error); }
    });
  }
  async function remote(path, options) {
    const response = await g.fetch(base + path, {
      method: 'GET', cache: 'no-store', mode: 'same-origin', redirect: 'error',
      signal: g.AbortSignal?.timeout(10000), ...options,
    });
    const body = await response.json();
    if (!response.ok || body?.ok === false) {
      throw failure(body?.error?.code ?? body?.code ?? body?.error ?? 'HTTP_ERROR', response.status);
    }
    return body;
  }
  async function descriptor() {
    const d = await (http ? remote('latest.json') : local('latest', 'latest', ''));
    if (d?.schema !== 1 || d.ok !== true || d.kind !== 'latest' || d.id !== '' || !matches(keyPattern, d.key) ||
        !natural(d.gen) || !natural(d.ownerRevision) || typeof d.hasItems !== 'boolean' || typeof d.readOnly !== 'boolean' ||
        !d.coverage || typeof d.coverage !== 'object' || Array.isArray(d.coverage) ||
        !Object.keys(fields).every(k => natural(d.counts?.[k]) && natural(d.pages?.[k]) && d.pages[k] > 0) ||
        d.hasItems !== Object.keys(fields).some(k => d.counts[k] > 0)) throw failure('INVALID_ARTIFACT');
    return Object.freeze(d);
  }
  async function artifact(d, kind, opts) {
    const detail = kind === 'detail', page = opts.page ?? 0;
    if (detail ? !matches(detailPattern, opts.id) : !natural(page)) throw failure('INVALID_ID');
    const id = detail ? opts.id : String(page);
    let body;
    if (http) {
      let path = detail ? `detail/${id}.json?key=${d.key}` : `${kind}.json?key=${d.key}&page=${page}`;
      for (const field of fields[kind] ?? []) {
        if (opts[field] != null && opts[field] !== '') path += `&${field}=${encodeURIComponent(opts[field])}`;
      }
      body = await remote(path);
    } else body = await local(d.key, kind, id);
    // Offline lists use page as the identity; the controller also supplies an empty id.
    if (body?.schema !== 1 || body.kind !== kind || body.key !== d.key || body.gen !== d.gen ||
        !Array.isArray(body.items) || !body.items.every(row => row && typeof row === 'object' && !Array.isArray(row)) ||
        (body.ownerRevision !== undefined && body.ownerRevision !== d.ownerRevision) ||
        (detail ? body.id !== id || body.items.length !== 1 :
          body.page !== page || (body.id !== undefined && body.id !== '' && body.id !== id))) throw failure('INVALID_ARTIFACT');
    return Object.freeze(body);
  }

  // Install descriptor + first page atomically. A second STALE settles as degraded rather than looping.
  const stale = error => error.status === 409 && error.code === 'STALE';
  async function bootstrap(ticket, retry) {
    try {
      const latest = await descriptor();
      if (ticket !== epoch) return;
      const inbox = await artifact(latest, 'inbox', {});
      if (ticket !== epoch) return;
      state = {
        ...initial, status: latest.hasItems ? 'ready' : 'empty', ready: true, loading: false,
        latest, snapshotKey: latest.key, inbox, readOnly: !http || latest.readOnly === true,
      };
    } catch (error) {
      if (ticket !== epoch) return;
      if (retry && stale(error)) return bootstrap(ticket, false);
      state = { ...initial, status: 'degraded', loading: false, degraded: true,
        error: http ? '최신 작업을 불러오지 못했습니다.' : '오프라인 작업 자료가 없거나 손상되었습니다.' };
    }
    for (const listener of listeners) listener(getState());
    return getState();
  }
  function refresh(retrying) {
    requests.clear();
    // Only the read that triggered a STALE refresh keeps its place. Listener reads can supersede it.
    if (retrying) requests.set(retrying.kind, retrying);
    state = { ...state, loading: true, readOnly: true };
    pending = bootstrap(++epoch, true);
    return pending;
  }
  function onBootstrap(listener) {
    listeners.add(listener);
    if (!state.loading) listener(getState());
    return () => listeners.delete(listener);
  }
  async function load(kind, opts = {}) {
    const request = { kind };
    requests.set(kind, request);
    if (state.loading) await pending;
    return read(request, opts, true);
  }
  async function read(request, opts, retry) {
    const { kind } = request;
    if (requests.get(kind) !== request) throw failure('SUPERSEDED');
    const d = state.latest;
    if (!d || state.loading) throw failure('UNAVAILABLE');
    if ((opts.snapshotKey ?? opts.key ?? d.key) !== d.key) throw failure('STALE', 409);
    try {
      const page = await artifact(d, kind, opts);
      if (requests.get(kind) !== request) throw failure('SUPERSEDED');
      state = { ...state, [kind]: page };
      return page;
    } catch (error) {
      if (requests.get(kind) !== request) throw failure('SUPERSEDED');
      if (!retry || !stale(error)) throw error;
      await refresh(request);
      return read(request, opts, false);
    }
  }

  async function postAction(payload) {
    if (!http || state.readOnly) throw failure('READ_ONLY');
    const meta = g.document?.querySelector?.('meta[name="omo-board' + '-token"]');
    const token = meta?.getAttribute?.('content') ?? meta?.content;
    if (!token) throw failure('UNAUTHORIZED', 403);
    const { action, targetId, text, memoId } = payload;
    const item = [state.detail, state.inbox, state.archive, state.tracks]
      .flatMap(page => page?.items ?? []).find(row => row.id === targetId);
    const expectedVersion = payload.expectedVersion ?? item?.version;
    const expectedRevision = payload.expectedRevision ?? state.latest.ownerRevision;
    if (!matches(detailPattern, targetId) || !matches(keyPattern, expectedVersion) || !natural(expectedRevision)) {
      throw failure('BAD_PAYLOAD');
    }
    const requestId = g.crypto.randomUUID();
    try {
      const result = await remote('action', {
        method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Board-Token': token },
        body: JSON.stringify({ action, targetId, text, memoId, requestId, expectedVersion, expectedRevision }),
      });
      if (state.latest?.ownerRevision !== result.revision) await refresh();
      return result;
    } catch (error) {
      // Refresh the displayed target, never replay a write against its replacement.
      if (stale(error)) await refresh();
      throw error;
    }
  }
  async function onSseChanged(payload) {
    if (!http || !payload || (payload.type && payload.type !== 'direction_hub_changed')) return;
    if (payload.schema !== undefined && payload.schema !== 1) return;
    // The same snapshot may be republished with different coverage or write permissions.
    return refresh();
  }

  g.BriefDirectionData = {
    onBootstrap, isReady: () => state.ready, getState, refresh: () => refresh(), postAction, onSseChanged,
    loadInbox: opts => load('inbox', opts), loadTracks: opts => load('tracks', opts),
    loadArchive: opts => load('archive', opts), loadDetail: id => load('detail', { id }),
  };
  refresh();
})(typeof globalThis !== 'undefined' ? globalThis : this);
