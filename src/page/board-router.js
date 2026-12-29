/* Classic file:// counterpart of board-routes.mjs. Tested against the server grammar in both directions. */
(function (g) {
  'use strict';
  const LOOKUP_ID = /^[0-9A-HJKMNP-TV-Z]{12}$/;
  const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
  const fields = {
    projectId: new RegExp(`^prj_${UUID.source.slice(1)}`), reportId: UUID, pinId: UUID, decisionRef: UUID,
    lookupId: LOOKUP_ID, rev: /^[1-9][0-9]{0,15}$/,
  };
  const routes = [
    ['project', '/p/:projectId'], ['pin', '/pin/:pinId'],
    ['report', '/p/:projectId/r/:reportId/v/:rev'], ['report', '/p/:projectId/r/:reportId/v/:rev/pin/:pinId'],
    ['decision', '/decision/:decisionRef'], ['decision', '/p/:projectId/decision/:decisionRef'],
    ['lookup', '/l/:lookupId'], ['office', '/office'],
  ].map(([kind, template]) => {
    const parts = template.split('/');
    return { kind, parts, keys: parts.filter(part => part.startsWith(':')).map(part => part.slice(1)) };
  });

  function parseBoardRoute(raw) {
    if (typeof raw !== 'string' || raw.length > 256) return null;
    if (raw === '#office') return { kind: 'office' };
    const values = raw.replace(/^\/?#(?=\/)/, '').split('/');
    for (const { kind, parts } of routes) {
      if (parts.length !== values.length) continue;
      const route = { kind };
      if (parts.every((part, i) => {
        const value = values[i];
        if (!part.startsWith(':')) return part === value;
        const key = part.slice(1);
        if (!fields[key].test(value)) return false;
        route[key] = key === 'rev' ? Number(value) : value;
        return key !== 'rev' || Number.isSafeInteger(route.rev);
      })) return route;
    }
    return null;
  }

  function formatBoardRoute(route, { hash = false } = {}) {
    for (const { kind, parts, keys } of routes) {
      if (route?.kind !== kind || !Object.hasOwn(route, 'kind') || Object.keys(route).length !== keys.length + 1) continue;
      if (!keys.every(key => Object.hasOwn(route, key) && (key === 'rev'
        ? Number.isSafeInteger(route.rev) && route.rev > 0
        : typeof route[key] === 'string' && fields[key].test(route[key])))) continue;
      const path = parts.map(part => part.startsWith(':') ? route[part.slice(1)] : part).join('/');
      return hash ? `#${path}` : path;
    }
    throw Object.assign(new Error('BAD_ROUTE'), { name: 'BoardError', code: 'BAD_ROUTE', status: 400 });
  }

  const http = () => /^https?:$/.test(g.location?.protocol);
  const pathOf = route => formatBoardRoute(route, { hash: !http() });
  const locationPath = () => !http() || g.location.hash === '#office'
    ? g.location?.hash : g.location.pathname + (g.location.search || '') + (g.location.hash || '');
  // A traversal that changes the fragment emits popstate *then* hashchange. Catalogue entries
  // can have identical URLs and must be distinguished by history state, not by path.
  let catalogue, board, listening = false, ignoreHash;
  function onPop(event) {
    ignoreHash = locationPath();
    if (event.state?.briefingCatalogue) { board?.cancel(); return catalogue?.(event); }
    return board?.handleLocation(event.state);
  }
  function onHash() {
    const duplicate = ignoreHash === locationPath();
    ignoreHash = undefined;
    if (!duplicate) return board?.handleLocation(null);
  }
  function listen() {
    if (listening || !g.addEventListener) return;
    g.addEventListener('popstate', onPop);
    g.addEventListener('hashchange', onHash);
    listening = true;
  }
  function registerCatalogue(handler) { catalogue = handler; listen(); }

  // Match offline callbacks to the actual script that invoked them, not just the last requested ID.
  const offline = new WeakMap();
  g.__briefProject = body => offline.get(g.document.currentScript)?.(body);
  function localArtifact({ key, kind, id }, signal) {
    return new Promise(resolve => {
      const script = g.document.createElement('script');
      const timer = g.setTimeout(fail, 15000);
      function finish(body) {
        g.clearTimeout(timer);
        signal?.removeEventListener('abort', fail);
        offline.delete(script);
        script.remove();
        resolve(body);
      }
      function fail() { finish(error(404)); }
      offline.set(script, finish);
      signal?.addEventListener('abort', fail, { once: true });
      script.addEventListener('error', fail);
      script.addEventListener('load', fail);
      g.BriefRoadmapData.projectScript(script, key, kind, id);
    });
  }

  const ignored = { ok: false, ignored: true };
  const unavailable = 'LOOPBACK_UNREACHABLE';
  function error(code) {
    const message = code === unavailable ? '데스크톱 상황판에서 조회 ID를 입력하세요.'
      : code === 'BAD_LOOKUP' ? '조회 ID 12자를 입력하세요.'
      : code === 'STALE_SNAPSHOT' ? '상황판이 갱신되었습니다. 다시 열어 주세요.'
      : '열 수 없습니다. 조회 ID를 확인하세요.';
    return { ok: false, code, message };
  }
  const hasPin = (v, id) => v.payload?.pins?.some(p => (p?.pinId || p) === id);
  function target(model, route) {
    const details = model.projectModel?.details || model.projects?.details || model.details || {};
    if (route.projectId && !Object.hasOwn(details, route.projectId)) return {};
    const projects = route.projectId ? [details[route.projectId]].filter(Boolean) : Object.values(details);
    for (const project of projects) {
      const decision = route.decisionRef && project.decisions?.find(d => d.decisionRef === route.decisionRef);
      if (decision) return { project, decision, sid: decision.sourceSessionId || decision.sessionId };
      const feedback = route.pinId && project.feedback?.find(f => f.pins?.some(p => p.pinId === route.pinId));
      for (const group of project.reports || []) {
        const version = group.revisions.find(v => route.reportId
          ? v.reportId === route.reportId && v.rev === route.rev
          : route.pinId && (hasPin(v, route.pinId) ||
            (feedback?.image?.sha256 && feedback.image.rev === v.rev &&
              v.payload?.images?.some(im => im.sha256 === feedback.image.sha256))));
        if (version) return { project, version, feedback, sid: version.sourceSessionId };
      }
      if (route.kind === 'pin' && feedback) return { project, feedback, sid: feedback.sessionId };
      if (route.projectId) return { project, feedback };
    }
    return {};
  }
  function select(ui, arrival) {
    const { route, projectId, sid, decision } = arrival;
    const tab = route.decisionRef ? 'dec' : 'rep';
    const hubTab = route.pinId ? 'feedback' : route.decisionRef ? 'decisions' : route.reportId ? 'compare' : 'roadmap';
    const expanded = ui.expanded = { ...ui.expanded };
    expanded[`project:${projectId}`] = true;
    Object.assign(ui, { projectId, sourceSessionId: sid, reportVersion: null, routeError: null,
      focusPinId: null, decisionRef: null, storedOfficeView: false, peek: false, view: 'project', hubTab });
    if (!sid) { ui.active = null; return; }
    const key = ui.members?.[sid]?.key || sid;
    expanded[`session:${sid}`] = true;
    if (decision) expanded[`cv:${sid}:${decision.held ? 'held' : 'hist'}`] = true;
    if (route.reportId) expanded[`report:${route.reportId}`] = true;
    ui.exp = { ...ui.exp, [sid]: true };
    if (!ui.tabs?.includes(key)) ui.tabs = [...(ui.tabs || []), key];
    ui.active = key;
    ui.sub = { ...ui.sub, [sid]: tab };
    if (key !== sid) {
      ui.shown = { ...ui.shown, [key]: sid };
      ui.follow = { ...ui.follow };
      delete ui.follow[key];
    }
  }

  function create(options = {}) {
    const { state = { ui: {}, model: {} }, main, render } = options;
    let navEpoch = 0, activeEpoch, controller, rollback, indexController;
    function cancel() {
      navEpoch++;
      activeEpoch = undefined;
      rollback?.();
      controller?.abort();
      controller = g.AbortController && new g.AbortController();
    }
    const model = () => state.model || {};
    const gen = () => model().gen ?? model().projectCatalogue?.gen;
    const snapshot = () => model().snapshotKey ?? model().projectCatalogue?.key;
    function context() {
      const ui = state.ui, focus = g.document?.activeElement;
      return { filter: ui.filter, projectFilter: ui.projectFilter, scrollTop: main?.scrollTop ?? ui.scrollTop,
        focus: focus?.id || ui.focusId, tab: ui.sub?.[ui.sourceSessionId], hubTab: ui.hubTab,
        projectId: ui.projectId, rev: ui.reportVersion?.rev, pinId: ui.focusPinId };
    }
    function remember() {
      const saved = context();
      const entry = g.history?.state;
      if (g.history?.replaceState && !entry?.briefingCatalogue && !entry?.briefingShell &&
          (entry?.briefingBoard || parseBoardRoute(locationPath()) || state.ui.view === 'home')) {
        g.history.replaceState({ ...entry, briefingBoard: true, context: saved }, '');
      }
      return saved;
    }
    function push(route) {
      const path = pathOf(route);
      try {
        g.history.pushState({ briefingBoard: true, context: context() }, '', path);
      } catch (err) {
        if (http() || err.name !== 'SecurityError') throw err;
        ignoreHash = path;
        g.location.hash = path;
      }
    }
    async function request(path, abort = controller?.signal) {
      if (!http() || g.navigator?.onLine === false) return error(unavailable);
      try {
        const signal = g.AbortSignal ? g.AbortSignal.any([abort, g.AbortSignal.timeout(15000)]) : undefined;
        const res = await (options.fetcher || g.fetch)(path, { cache: 'no-store', redirect: 'error', mode: 'same-origin', signal });
        if ([403, 404, 410].includes(res?.status)) return error(res.status);
        if (!res || res.ok === false) return error(unavailable);
        const data = res.json ? await res.json() : res;
        return data?.ok === true || (path.startsWith('/project-data/') && ['detail', 'index'].includes(data?.kind)) ? data : error(404);
      } catch { return error(unavailable); }
    }
    async function artifact(kind, id, signal) {
      const key = snapshot(), generation = gen();
      if (!/^[0-9a-f]{64}$/.test(key) || (kind === 'detail' && !fields.projectId.test(id))) return error(404);
      const body = http() ? await request(`/project-data/${key}/${kind}-${id}.json`, signal)
        : await localArtifact({ key, kind, id }, signal);
      if (!body || typeof body !== 'object') return error(404);
      if (body.ok === false) return body;
      if (body.gen !== generation) return error('STALE_SNAPSHOT');
      if (body.schema !== 1 || body.key !== key || body.kind !== kind ||
          body.id !== id || !Array.isArray(body.items) || (kind === 'detail' && body.items[0]?.projectId !== id)) return ignored;
      return body;
    }
    async function loadIndex(next) {
      const desc = next.projectCatalogue;
      if (!desc || !Array.isArray(next.projects) || !(desc.indexPages > 1)) return;
      indexController = new g.AbortController();
      const { signal } = indexController, key = snapshot(), generation = gen();
      const rows = next.projects.slice();
      let failure;
      state.ui.loadingIndex = true;
      for (let i = 1; i < desc.indexPages; ++i) {
        const page = await artifact('index', String(i), signal);
        if (signal.aborted || snapshot() !== key || gen() !== generation) return;
        if (page.ok === false) { failure = page; break; }
        if (!page.items?.length || rows.length + page.items.length > desc.total) break;
        rows.push(...page.items);
      }
      state.ui.loadingIndex = false;
      state.ui.indexError = rows.length !== desc.total;
      if (!state.ui.indexError) state.ui.projectRows = rows;
      render?.();
      return failure;
    }
    function focusTarget(arrival, saved) {
      const { route, decision } = arrival;
      const byId = saved?.focus && g.document?.getElementById(saved.focus);
      const selector = route.pinId ? `[data-pin-id="${route.pinId}"],[data-pin-focus="${route.pinId}"]`
        : decision ? `[data-decision-ref="${route.decisionRef}"],[data-block="dec/${Number(decision.id)}"]` : 'h1';
      const node = byId || main?.querySelector?.(selector);
      if (node) {
        if (node.tabIndex < 0) node.tabIndex = -1;
        node.focus({ preventScroll: !!saved });
      }
      if (main && saved?.scrollTop != null) main.scrollTop = saved.scrollTop;
    }
    async function arrive(raw, pushEntry, saved) {
      let route;
      try { route = typeof raw === 'string' ? parseBoardRoute(raw) : parseBoardRoute(formatBoardRoute(raw)); }
      catch { route = null; }
      cancel();
      const epoch = navEpoch, generation = gen();
      const stillOwnsNavigation = () => epoch === navEpoch && generation === gen() && !controller?.signal?.aborted;
      function fail(code) {
        if (!stillOwnsNavigation()) return ignored;
        state.ui.routeError = error(code);
        options.onError?.(state.ui.routeError);
        return state.ui.routeError;
      }
      const allowed = value => !options.canRead || options.canRead(value) === true;
      if (!route) return fail('BAD_ROUTE');
      if (!allowed(route)) return fail(403);
      activeEpoch = epoch;
      try {
        if (route.kind === 'lookup') {
          const lookup = await request(`/board/resolve/${route.lookupId}.json`);
          if (!stillOwnsNavigation()) return ignored;
          if (!lookup.ok) return fail(lookup.code);
          const resolved = parseBoardRoute(lookup.path);
          if (lookup.lookupId !== route.lookupId || !resolved || resolved.kind === 'lookup' ||
            formatBoardRoute(resolved) !== lookup.path) return fail(404);
          if (!allowed(resolved)) return fail(403);
          route = resolved;
        }
        const previous = pushEntry ? remember() : context();
        if (route.kind === 'office') {
          if (options.onOffice) options.onOffice();
          else Object.assign(state.ui, { view: 'office', routeError: null });
          if (pushEntry) push(route);
          render?.();
          return { ok: true, route };
        }
        // Only snapshot-bound reads repeat. A newer click or generation always wins.
        resolve: for (let attempt = 0; attempt < 2; attempt++) {
          if (attempt && !allowed(route)) return fail(403);
          const key = snapshot();
          const sameSnapshot = () => key === snapshot();
          let found = target(model(), route);
          if (!found.project && /^[0-9a-f]{64}$/.test(key) && model().projectCatalogue) {
            if (!route.projectId) {
              const failure = await indexReady;
              if (!stillOwnsNavigation()) return ignored;
              if (!sameSnapshot()) continue resolve;
              if (failure?.ignored) return ignored;
              if (failure) return fail(failure.code);
            }
            const rows = route.projectId ? [route] : state.ui.projectRows || model().projects || [];
            for (const { projectId } of rows) {
              if (!allowed({ ...route, projectId })) continue;
              const detail = await artifact('detail', projectId, controller?.signal);
              if (!stillOwnsNavigation()) return ignored;
              if (!sameSnapshot()) continue resolve;
              if (detail.ignored) return ignored;
              if (detail.ok === false) return fail(detail.code);
              found = target({ details: { [projectId]: detail.items[0] } }, route);
              if (found.project) break;
            }
          }
          const projectId = route.projectId || found.project?.projectId;
          if (!projectId || (route.decisionRef && !found.decision) || (route.kind === 'project' && !found.project)) return fail(404);
          if (!route.projectId && !allowed({ ...route, projectId })) return fail(403);
          const sameProject = (saved?.projectId ?? state.ui.projectId) === projectId;
          const arrival = { ...found, route, projectId, saved: sameProject ? saved : null };
          if (route.kind === 'report' && (options.loadDetail || http())) {
            const { reportId, rev } = route;
            const ticket = { gen: generation, snapshotKey: key, navEpoch: epoch, reportId, rev };
            if (options.loadDetail && found.sid) {
              const initial = { ...state.ui };
              select(state.ui, arrival);
              const pending = { ...state.ui };
              rollback = () => {
                for (const k in pending) if (state.ui[k] === pending[k] && pending[k] !== initial[k]) state.ui[k] = initial[k];
                rollback = null;
              };
            }
            let reply;
            try {
              reply = options.loadDetail ? await options.loadDetail({ ...ticket, projectId, sourceSessionId: found.sid, signal: controller?.signal })
                : await request(`/board/report/${reportId}/v/${rev}.json`);
            } catch { reply = error(unavailable); }
            finally { if (navEpoch === epoch) rollback?.(); }
            if (!stillOwnsNavigation()) return ignored;
            if (!sameSnapshot()) continue resolve;
            if (reply?.ok === false) return fail([403, 404, 410].includes(reply.code) ? reply.code : unavailable);
            // HTTP envelopes carry report identity; the other three tokens are bound by this
            // request's closure. Folded-data providers must echo all five, including the epoch.
            if (!reply || typeof reply !== 'object') return ignored;
            if ('gen' in reply && reply.gen !== generation) {
              const failure = fail('STALE_SNAPSHOT');
              // A folded provider's invalid ticket is still discarded by its caller.
              return options.loadDetail ? ignored : failure;
            }
            if (Object.keys(ticket).some(k => (options.loadDetail || k in reply) && reply[k] !== ticket[k])) return ignored;
            if (reply.projectId !== projectId || reply.reportId !== reportId || reply.rev !== rev ||
              (found.sid && reply.sourceSessionId !== found.sid)) return ignored;
            arrival.version = reply;
            arrival.sid = reply.sourceSessionId;
          }
          if (route.kind === 'report' && !arrival.version) return fail(404);
          if (route.kind !== 'project' && !arrival.sid) return fail(404);
          if (route.pinId && !(arrival.version && hasPin(arrival.version, route.pinId))) {
            const f = found.feedback;
            if (!f || (route.rev && f.image?.rev != null && route.rev !== f.image.rev)) return fail(404);
            if (f.deletedAt != null || (f.expiresAt != null && f.expiresAt <= (state.now?.() ?? Date.now()))) return fail(410);
          }
          return publish(arrival, previous, pushEntry);
        }
        return fail('STALE_SNAPSHOT');
      } finally {
        if (activeEpoch === epoch) activeEpoch = undefined;
      }
    }
    function publish(arrival, previous, pushEntry) {
      const { route, projectId, project, version, saved } = arrival;
      const ui = state.ui;
      const priorVersion = ui.projectId === projectId ? ui.reportVersion : null;
      select(ui, arrival);
      ui.projectDetail = project;
      if (!http() && project && model().projectCatalogue) {
        // Keep one local detail outside the serialized, capped first-paint payload.
        Object.defineProperty(model(), 'details', { configurable: true, value: { [projectId]: project } });
      }
      ui.returnContext = previous;
      if (saved?.hubTab != null) ui.hubTab = saved.hubTab;
      if (saved?.tab && arrival.sid) ui.sub[arrival.sid] = saved.tab;
      ui.filter = saved?.filter ?? 'all';
      ui.projectFilter = saved?.projectFilter ?? previous.projectFilter ?? 'all';
      ui.focusPinId = route.pinId || saved?.pinId || null;
      ui.decisionRef = route.decisionRef || null;
      if (version) {
        ui.reportVersion = { ...version, readOnly: version.readOnly === true || version.rev < version.latestRev };
        updateHead(project, priorVersion);
      }
      const result = { ok: true, route, projectId, project, sourceSessionId: arrival.sid, reportVersion: ui.reportVersion };
      if (pushEntry) push(route);
      render?.();
      focusTarget(arrival, saved);
      options.onArrival?.(result);
      return result;
    }
    function handleLocation(entry = g.history?.state) {
      const raw = locationPath();
      if (entry?.briefingShell && options.onShell) { cancel(); return options.onShell(entry); }
      if (!raw || raw === '/') { cancel(); return options.onHome?.(entry?.context); }
      return arrive(raw, false, entry?.briefingBoard ? entry.context : null);
    }
    let indexReady;
    function applySnapshot(next) {
      const changed = snapshot() !== (next.snapshotKey ?? next.projectCatalogue?.key) || gen() !== (next.gen ?? next.projectCatalogue?.gen);
      const previous = model();
      state.model = next;
      // A refresh can replace the model while navigation is awaiting this snapshot's index.
      if (changed) {
        indexController?.abort();
        Object.assign(state.ui, { projectRows: null, loadingIndex: false, indexError: false });
      }
      if (!state.ui.projectRows && !state.ui.loadingIndex && options.enabled?.()) indexReady = loadIndex(next);
      if (!changed && previous.details && !next.details && next.projectCatalogue && !http()) {
        Object.defineProperty(next, 'details', { configurable: true, value: previous.details });
      }
      if (activeEpoch === navEpoch) return;
      const id = state.ui.projectId;
      const detail = id && target(next, { kind: 'project', projectId: id }).project;
      if (detail) state.ui.projectDetail = detail;
      if (changed && id && !detail && next.projectCatalogue && options.enabled?.()) {
        const epoch = navEpoch, key = snapshot(), generation = gen();
        artifact('detail', id, controller?.signal).then(body => {
          if (epoch !== navEpoch || key !== snapshot() || generation !== gen() || state.ui.projectId !== id) return;
          if (body.items) {
            state.ui.projectDetail = body.items[0];
            updateHead(body.items[0]);
          } else state.ui.routeError = error(404);
          render?.();
        });
      }
      updateHead(detail);
    }
    function updateHead(project, priorVersion) {
      const version = state.ui.reportVersion;
      if (!version) return;
      const group = project?.reports?.find(r => r.reportId === version.reportId);
      // A bounded snapshot may retain only the head. Never replace the pinned revision or regress the head.
      let latestRev = version.latestRev ?? version.rev;
      const heads = group ? [group, ...group.revisions] : [];
      if (priorVersion?.reportId === version.reportId) heads.push(priorVersion);
      for (const row of heads) {
        const head = row.latestRev ?? row.rev;
        if (Number.isSafeInteger(head) && head > latestRev) latestRev = head;
      }
      if (latestRev > version.rev) state.ui.reportVersion = { ...version, latestRev, readOnly: true };
    }
    function jump(lookupId, event) {
      if (event?.isComposing || event?.keyCode === 229) return Promise.resolve(ignored);
      if (typeof lookupId !== 'string' || !LOOKUP_ID.test(lookupId)) { cancel(); return Promise.resolve(error('BAD_LOOKUP')); }
      return arrive({ kind: 'lookup', lookupId }, true);
    }
    const router = { navigate: raw => arrive(raw, true), handleLocation, remember, jump, applySnapshot, cancel,
      get navEpoch() { return navEpoch; }, destroy() { cancel(); indexController?.abort(); if (board === router) board = null; } };
    board?.cancel();
    board = router;
    listen();
    return router;
  }
  g.BriefBoardRouter = { LOOKUP_ID, parseBoardRoute, formatBoardRoute, pathOf, registerCatalogue, create };
})(typeof globalThis !== 'undefined' ? globalThis : this);
