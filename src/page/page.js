/* omo-briefing page controller, classic script (file:// safe, no modules).
 * Load order: view, plan-view, workers-view, convo-view, shell, profiles-view, alarm, annotate, cards-view, page.
 * Transport:
 *  - http(s) origin (live board server): one fetch of /data.json + EventSource('/events').
 *    No polling. A dropped stream shows a banner; the browser reconnects by itself.
 *  - file:// origin: re-insert <script src="data.js?v=n"> every 2 s while the page is visible.
 * A larger seq is applied automatically (normally at most once per 500 ms, latest wins). While the
 * owner is selecting text, typing, or holding the pointer down inside the board the update is held
 * back and a badge says so; release takes priority over that throttle and applies within 300 ms.
 * Applying keeps the tab, the opened cards and the card that was at the top of the screen.
 * Server page only: decision answers (A/B/C buttons, reply box) go out as POST /answer with the page's write token
 * (see 'board answers' below). */
(function (g) {
  'use strict';
  var doc = g.document;
  if (!doc) return;
  var DATA_URL = g.BRIEF_DATA_URL || 'data.js';
  var POLL_MS = 2000;
  var APPLY_MIN_MS = 500;
  var RELEASE_MS = 100;
  var GENERATION_DRAFT_RELEASE_MS = 900;
  var GLOW_MS = 900;
  var EMPTY = { seq: -1, generatedAt: null, sessions: [] };
  var stampEl = doc.querySelector && doc.querySelector('meta[name="omo-briefing' + '-generation"]');
  var stamp = stampEl && stampEl.getAttribute('content');
  var ownGeneration = typeof stamp === 'string' && /^\d+$/.test(stamp) ? generationOf(Number(stamp)) : null;
  var generationFloor = ownGeneration;
  var pendingGeneration = null;
  var generationDraftFocus = null, reloadDraftFocus = null;
  var generationDraftTimer = null;
  var reconnectErrors = 0;
  var closedNotice = false;

  function generationOf(v) { return typeof v === 'number' && Number.isInteger(v) && v >= 0 ? v : null; }
  function rememberGeneration(v) {
    var n = generationOf(v);
    if (n !== null && (generationFloor === null || n > generationFloor)) generationFloor = n;
  }

  var state = {
    model: null,
    real: false,
    seq: -1,
    pending: null,
    n: 0,
    appliedAt: 0,
    transport: 'file',
    pointerDown: false,
    now: function () { return Date.now(); },
    ui: { expanded: Object.create(null), live: false, focus: Object.create(null), roadmapSearch: '', roadmapTrack: 'all', roadmapStatus: 'ready', roadmapTab: 'summary', roadmapSubView: 'board', roadmapReturnContext: null, roadmapSheetReturnKey: null, sendNote: function (sid, text) { var s = sessionById(sid); if (s) sendAnnotation(s, text, { keepTray: true }); } },
    full: new Map(),
    fullFlight: Object.create(null),
    fold: Object.create(null),
    foldDeferred: false,
    foldedFor: null
  };
  var hooks = { beforeApply: [], afterApply: [] };
  var root, badge, statusEl, linkEl, errEl, applyTimer = null, releaseTimer = null, sessionJson = {}, glowTimers = {};
  var heldForBusy = false;
  var shell, main, sideList, rail, tabs, trimEl, router, routeReady = false;
  var projects = false;
  var directionViews = ['inbox', 'archive', 'conv'];
  var routeAlert, retryRoute, userNavigated = false;
  var profilesCtl = null;
  var profilesSaveAckPending = false;
  var regionHtml = Object.create(null), scrollMemory = Object.create(null), renderedKey = null;
  var cardsView = null, cardsEpoch = 0, cardsRead = 0, cardsOwnerAction = null;
  var cardsRestore = null, linksRequest = null, linksEnabled = false;
  var lessonsView = null, lessonsKey = '', lessonsProject = '';
  var hubFeedback = null, hubFeedbackKey = '';
  // A constant region keeps TASK14's own DOM, filters and expanded rows outside string-rendered agent updates.
  var CARDS_REGION = '<section><h1 class="mc-h1" aria-label="메멘토">메멘토</h1><p id="memento-load" role="status"></p><div id="memento-cards"></div></section>';
  var OFFICE_REGION = '<section id="office" class="of" aria-label="사무실"></section>'; // office-view.js draws in it
  var registryRead = 0, hubPane = '', feedbackMount = null, feedbackKey = '';
  var receipts = Object.create(null);

  // Fail closed: without view.js, model text still cannot become markup (same mapping as view.js escapeHtml).
  function esc(v) {
    if (g.BriefView && g.BriefView.escapeHtml) return g.BriefView.escapeHtml(v);
    return String(v).replace(/[&<>"'`]/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;', '`': '&#96;' }[c];
    });
  }
  function seqOf(d) { return d && typeof d.seq === 'number' && isFinite(d.seq) ? d.seq : 0; }
  function has(o, k) { return o != null && typeof k === 'string' && Object.prototype.hasOwnProperty.call(o, k); }
  function obj(v) { return v && typeof v === 'object' && !Array.isArray(v) ? v : null; }

  // Page script errors are never swallowed: console.error + a small 'screen error' mark.
  function fail(where, e) {
    if (g.console && g.console.error) g.console.error('[omo-briefing] ' + where, e);
    if (!errEl && doc.body) {
      errEl = doc.createElement('div');
      errEl.id = 'page-error';
      errEl.setAttribute('style', 'position:fixed;right:8px;bottom:8px;z-index:9999;background:#7a1f1f;color:#fff;font:12px sans-serif;padding:4px 8px;border-radius:4px');
      doc.body.appendChild(errEl);
    }
    if (errEl) { errEl.textContent = '화면 오류'; errEl.hidden = false; }
  }
  function guard(where, fn) {
    return function () {
      try { return fn.apply(this, arguments); } catch (e) { fail(where, e); }
    };
  }

  function ensureRoot() {
    root = doc.getElementById('app');
    if (!root) { root = doc.createElement('div'); root.id = 'app'; doc.body.appendChild(root); }
    var prefs = g.BriefShell.reduce(null, { type: 'load', json: g.BriefShell.restore() });
    for (var key in state.ui) prefs[key] = state.ui[key];
    state.ui = prefs;
    root.innerHTML = g.BriefShell.skeleton(state.ui);
    shell = root.querySelector('[data-shell]');
    main = doc.getElementById('main');
    rail = doc.getElementById('rail');
    tabs = doc.getElementById('tabs');
    sideList = shell.querySelector('[data-sh-part="list"]');
    badge = doc.getElementById('new-badge');
    if (!badge) {
      badge = doc.createElement('button');
      badge.type = 'button';
      badge.id = 'new-badge';
      badge.className = 'new-badge';
      badge.hidden = true;
      badge.setAttribute('aria-label', '● 새 내용 - 선택·입력이 끝나면 반영');
      badge.innerHTML = (g.BriefIcons ? g.BriefIcons.icon('refresh-cw', 'ic-xs') : '') + ' 새 내용 - 선택·입력이 끝나면 반영';
      doc.body.appendChild(badge);
    }
    statusEl = doc.getElementById('live-status');
    if (!statusEl) {
      statusEl = doc.createElement('div');
      statusEl.id = 'live-status';
      statusEl.className = 'live-status';
      statusEl.hidden = true;
      statusEl.setAttribute('style', 'position:sticky;top:0;z-index:50;background:#444;color:#fff;font:13px sans-serif;padding:4px 10px;text-align:center');
      if (doc.body.insertBefore && doc.body.firstChild) doc.body.insertBefore(statusEl, doc.body.firstChild);
      else doc.body.appendChild(statusEl);
    }
    linkEl = doc.getElementById('live-link');
    if (!linkEl) {
      linkEl = doc.createElement('a');
      linkEl.id = 'live-link';
      linkEl.className = 'live-link';
      linkEl.hidden = true;
      linkEl.setAttribute('style', 'display:none;text-align:center;font:13px sans-serif;padding:4px');
      if (doc.body.insertBefore) doc.body.insertBefore(linkEl, root);
      else doc.body.appendChild(linkEl);
    }
    // These nodes are persistent, above the tabs, never part of a refreshed region.
    var wrap = shell.querySelector('.sh-wrap');
    wrap.insertBefore(statusEl, tabs);
    wrap.insertBefore(linkEl, tabs);
    trimEl = doc.createElement('p');
    trimEl.className = 'trimmed-note';
    trimEl.hidden = true;
    wrap.insertBefore(trimEl, tabs);
    badge.addEventListener('click', guard('badge', apply));
    if (g.BriefBoardRouter && g.BriefProjectHub) {
      routeAlert = doc.createElement('div');
      routeAlert.id = 'route-error';
      routeAlert.setAttribute('role', 'alert');
      routeAlert.className = 'trimmed-note';
      routeAlert.hidden = true;
      routeAlert.innerHTML = '<span></span> <button type="button" class="sh-chip" data-act="route-retry">다시 시도</button> ' +
        '<button type="button" class="sh-chip" data-act="route-home">홈으로</button>';
      wrap.insertBefore(routeAlert, tabs);
      router = g.BriefBoardRouter.create({
        state: state, main: main, render: render,
        enabled: function () { return projects; },
        canRead: function (route) { return route.kind === 'office' || projects; },
        onOffice: function () {
          clearProject();
          state.ui = g.BriefShell.reduce(state.ui, { type: 'officeRoute', flags: state.model && state.model.flags });
          g.BriefShell.persist(undefined, state.ui);
          if (/^https?:$/.test(g.location.protocol)) g.history.replaceState(null, '', '/');
        },
        onHome: function (saved) {
          if (!routeReady || !state.ui.projectBoard) return;
          clearProject();
          state.ui = g.BriefShell.reduce(state.ui, { type: 'view', key: 'home' });
          state.ui.projectFilter = saved && saved.projectFilter || 'all';
          render();
          var focus = saved && saved.focus && doc.getElementById(saved.focus);
          if (focus) focus.focus({ preventScroll: true });
          main.scrollTop = saved && saved.scrollTop || 0;
        },
        onShell: function (entry) {
          if (!state.ui.projectBoard) return;
          if (directionViews.includes(entry.briefingShell)) clearProject();
          state.ui.routeError = null;
          cardsRestore = entry.briefingShell === 'memento' ? entry.card : null;
          state.ui = g.BriefShell.reduce(state.ui, { type: 'view', key: entry.briefingShell });
          state.ui.peek = false;
          render();
        },
        onError: syncRouteError
      });
    }
    if (g.BriefRoadmapNavigation) g.BriefRoadmapNavigation.bind(root, g.BriefPage, main);
    root.addEventListener('click', guard('click', onClick));
    root.addEventListener('keydown', guard('sheet keyboard', function (ev) {
      if (!ev) return;
      var dlg = main.querySelector('.rm-sheet-dialog[open]');
      if (!dlg) return;

      // Escape key closes sheet and restores focus
      if (ev.key === 'Escape' && !ev.defaultPrevented && !ev.isComposing && !ev.ctrlKey && !ev.altKey && !ev.metaKey && !ev.shiftKey) {
        if (typeof ev.preventDefault === 'function') ev.preventDefault();
        if (typeof ev.stopPropagation === 'function') ev.stopPropagation();
        var escReturnKey = state.ui.roadmapSheetReturnKey;
        var escVanished = state.ui.roadmapSheetVanished;
        Object.keys(state.ui.expanded).forEach(function (ek) {
          if (ek.indexOf('rm-stage:') === 0) delete state.ui.expanded[ek];
        });
        state.ui.roadmapSheetReturnKey = null;
        state.ui.roadmapSheetVanished = false;
        render();
        var escBtn = null;
        if (escReturnKey) {
          escBtn = main.querySelector('[data-act="exp"][data-key="' + escReturnKey + '"]');
          if (escBtn && typeof escBtn.focus === 'function') escBtn.focus({ preventScroll: true });
        }
        if (escVanished || !escBtn || doc.activeElement !== escBtn) focusRoadmapHeading();
        return;
      }

      // Tab key inside open sheet: focus trap
      if (ev.key === 'Tab') {
        var focusables = Array.prototype.slice.call(dlg.querySelectorAll('button, [tabindex], a[href], input, select, textarea')).filter(function (el) {
          return (!el.hasAttribute('tabindex') || Number(el.getAttribute('tabindex')) >= 0) && !el.hasAttribute('disabled') &&
            !el.closest('[hidden], [inert]') && el.offsetParent !== null;
        });
        if (focusables.length > 0) {
          var firstF = focusables[0];
          var lastF = focusables[focusables.length - 1];
          if (ev.shiftKey) {
            if (doc.activeElement === firstF || !dlg.contains(doc.activeElement)) {
              if (typeof ev.preventDefault === 'function') ev.preventDefault();
              lastF.focus();
            }
          } else {
            if (doc.activeElement === lastF || !dlg.contains(doc.activeElement)) {
              if (typeof ev.preventDefault === 'function') ev.preventDefault();
              firstF.focus();
            }
          }
        }
        return;
      }

      // ArrowLeft / ArrowRight / Home / End for roving tabindex on tabs
      var tabBtn = ev.target && ev.target.closest && ev.target.closest('.rm-sheet-tab');
      if (tabBtn && dlg.contains(tabBtn)) {
        var tabList = Array.prototype.slice.call(dlg.querySelectorAll('.rm-sheet-tab'));
        var curIdx = tabList.indexOf(tabBtn);
        if (curIdx >= 0) {
          var nextIdx = -1;
          if (ev.key === 'ArrowRight') nextIdx = (curIdx + 1) % tabList.length;
          else if (ev.key === 'ArrowLeft') nextIdx = (curIdx - 1 + tabList.length) % tabList.length;
          else if (ev.key === 'Home') nextIdx = 0;
          else if (ev.key === 'End') nextIdx = tabList.length - 1;

          if (nextIdx >= 0) {
            if (typeof ev.preventDefault === 'function') ev.preventDefault();
            var nextTabBtn = tabList[nextIdx];
            var nextTabKey = nextTabBtn.getAttribute('data-tab');
            state.ui.roadmapTab = nextTabKey;
            render();
            var focusedTab = main.querySelector('.rm-sheet-tab[data-tab="' + nextTabKey + '"]');
            if (focusedTab && typeof focusedTab.focus === 'function') focusedTab.focus();
          }
        }
      }
    }));
    root.addEventListener('input', guard('input', onInput));
    root.addEventListener('change', guard('checklist', onCheck));
    // TASK14 calls setStatus synchronously from click/change handlers, then again for a BUSY retry.
    // eventPhase becomes NONE after dispatch, including when capture consumes the event.
    ['click', 'change'].forEach(function (type) {
      doc.addEventListener(type, function (ev) {
        cardsOwnerAction = cardsView && main.contains(ev.target) ? ev : null;
      }, true);
    });
    root.addEventListener('click', guard('details choice', function (ev) {
      if (!ev.isTrusted || ev.defaultPrevented) return;
      var summary = ev.target.closest('summary');
      if (!summary || ev.target.closest('a,button,input,select,textarea')) return;
      var t = summary.parentElement;
      if (!t || t.tagName !== 'DETAILS' || t.querySelector('summary') !== summary) return;
      var k = t.getAttribute('data-open-key');
      if (!k && t && t.classList && t.classList.contains('sess')) {
        var c = t.querySelector && t.querySelector('[data-card]');
        if (c) k = 'sess:' + c.getAttribute('data-card');
      }
      if (k) {
        var open = !t.open;
        // Let click dispatch finish so later listeners can cancel the choice.
        g.setTimeout(function () { if (!ev.defaultPrevented) state.ui.expanded[k] = open; }, 0);
      }
    }));
    g.BriefShell.bind(shell, { dispatch: dispatch, now: function () { return state.now(); } });
    if (g.BriefProfiles && typeof g.BriefProfiles.bind === 'function') {
      g.BriefProfiles.bind(root, { controller: ensureProfiles, reload: function () { g.location.reload(); }, render: render });
    }
    g.BriefAnnotate.mount(main, { context: annotationContext, send: sendAnnotation, idle: scheduleRelease, status: function (sid) {
      if (g.BriefOfficeView) g.BriefOfficeView.status(sid);
      if (g.BriefAssigneePanel) g.BriefAssigneePanel.status(sid);
    } });
    // "busy" release triggers
    doc.addEventListener('selectionchange', guard('selectionchange', scheduleRelease));
    doc.addEventListener('focusout', guard('focusout', scheduleRelease));
    doc.addEventListener('focusin', guard('focusin', function (ev) {
      if (generationDraftFocus && ev.target !== doc.body &&
          (ev.target.getAttribute('data-draft') !== generationDraftFocus.key || ev.target.getAttribute('data-where') !== generationDraftFocus.where)) generationDraftFocus = null;
    }));
    doc.addEventListener('pointerdown', guard('pointerdown', function (ev) {
      if (ev && ev.target && root.contains(ev.target)) state.pointerDown = true;
    }));
    var up = guard('pointerup', function () { state.pointerDown = false; scheduleRelease(); });
    doc.addEventListener('pointerup', up);
    doc.addEventListener('pointercancel', up);
    g.addEventListener('error', function (ev) { fail('window.onerror', ev && (ev.error || ev.message)); });
  }

  // ---- busy: the owner is selecting, typing or pressing inside the board -------------------------
  function busy(allowGenerationDraft) {
    if (state.pointerDown) return true;
    var sel = g.getSelection && g.getSelection();
    if (g.BriefAnnotate.busy()) return true;
    if (sel && !sel.isCollapsed && String(sel).length > 0 && (!sel.anchorNode || main.contains(sel.anchorNode))) return true;
    var a = doc.activeElement;
    if (a && main.contains(a)) {
      var tag = String(a.tagName || '').toLowerCase();
      // a checklist box is no typing
      if ((tag === 'input' && a.getAttribute('type') !== 'checkbox') || tag === 'textarea' || a.isContentEditable) {
        if (!(allowGenerationDraft && tag === 'textarea' && generationDraftFocus &&
            a.getAttribute('data-draft') === generationDraftFocus.key && a.getAttribute('data-where') === generationDraftFocus.where)) return true;
      }
    }
    return false;
  }

  // checklist ticks (blocks.js): this browser only, never sent
  var tickFails = 0;
  function tick(fn) { try { return fn(g.localStorage); } catch (e) { if (!tickFails++) warn('checklist tick', e); } }
  function isChecked(key) { return tick(function (s) { return s.getItem(key) === '1'; }) === true; }
  function onCheck(ev) {
    var t = ev.target;
    if (t?.hasAttribute?.('data-dh-project')) return changeDirection({ projectKey: t.value });
    if (t?.hasAttribute?.('data-dh-date-range')) return changeDirection({ dateRange: t.value });
    if (t?.hasAttribute?.('data-dh-tier')) return changeDirection({ tier: t.value });
    var field = t && t.getAttribute && t.getAttribute('data-triage-field');
    if (field) {
      var id = t.closest('[data-triage]').getAttribute('data-triage');
      var choices = state.ui.triageChoices || (state.ui.triageChoices = Object.create(null));
      var row = choices[id] || (choices[id] = {});
      if (field === 'project') { row.projectId = t.value; row.sid = ''; }
      else row.sid = t.value;
      syncTriage();
      return;
    }
    var rmAct = t && t.getAttribute && t.getAttribute('data-act');
    if (rmAct === 'rm-track') {
      state.ui.roadmapTrack = String(t.value || 'all');
      render();
      return;
    }
    if (rmAct === 'rm-status') {
      state.ui.roadmapStatus = String(t.value || 'ready');
      render();
      return;
    }
    var key = t.getAttribute('data-check-key'), list = t.closest('.rbk-chk'), n = 0;
    if (!key || !list) return;
    tick(function (s) { if (t.checked) s.setItem(key, '1'); else s.removeItem(key); });
    var boxes = list.querySelectorAll('input');
    for (var i = 0; i < boxes.length; i++) n += boxes[i].checked ? 1 : 0;
    list.parentNode.querySelector('.rbk-m').textContent = g.BriefBlocks.checkCount(n, boxes.length);
  }

  function scheduleRelease() {
    if (pendingGeneration !== null && generationDraftFocus && !generationDraftTimer) scheduleGenerationDraft();
    if ((!state.pending && pendingGeneration === null && !state.foldDeferred) || releaseTimer) return;
    releaseTimer = g.setTimeout(function () {
      releaseTimer = null;
      // A busy-held update has a 300 ms release deadline, even inside the normal 500 ms window.
      if (state.foldDeferred && !busy()) { state.foldDeferred = false; render(); }
      if (heldForBusy && !busy()) apply();
      else consider();
    }, RELEASE_MS);
  }

  function scheduleGenerationDraft() {
    if (generationDraftTimer) g.clearTimeout(generationDraftTimer);
    generationDraftTimer = g.setTimeout(function () {
      generationDraftTimer = null;
      reloadGeneration(true);
    }, GENERATION_DRAFT_RELEASE_MS);
  }

  // ---- region scroll: first stable block visible inside #main, never DOM position --------------
  function captureAnchor() {
    if (!main) return null;
    var top = main.getBoundingClientRect().top;
    var cards = main.querySelectorAll('[data-block]');
    for (var i = 0; i < cards.length; i++) {
      var r = cards[i].getBoundingClientRect();
      if (r.bottom === undefined || r.bottom > top) {
        return { id: cards[i].getAttribute('data-block'), top: r.top - top };
      }
    }
    return null;
  }
  function restoreAnchor(a, y) {
    main.scrollTop = y;
    if (!a) return;
    var cards = main.querySelectorAll('[data-block]');
    for (var i = 0; i < cards.length; i++) {
      if (cards[i].getAttribute('data-block') === a.id) {
        main.scrollTop += cards[i].getBoundingClientRect().top - main.getBoundingClientRect().top - a.top;
        return;
      }
    }
  }

  function sessionById(id) {
    var sessions = state.model && Array.isArray(state.model.sessions) ? state.model.sessions : [];
    for (var i = 0; i < sessions.length; i++) if (sessions[i] && sessions[i].id === id) return sessions[i];
    return null;
  }
  function foldKeyOf(s) {
    var f = obj(s && s.folded);
    return f && typeof f.key === 'string' && f.key ? f.key : '';
  }
  function fullCacheKey(sid, key) { return sid + '|' + key; }
  function cachedFull(s) {
    var key = foldKeyOf(s);
    if (!key || typeof s.id !== 'string') return null;
    var hit = state.full.get(fullCacheKey(s.id, key));
    return hit && obj(hit.card) ? hit.card : null;
  }
  // The cached full card supplies the heavy fields and, for a folded base row, the whole decisions (its own are SLIM).
  function mergeFull(base, full) {
    var out = {}, k;
    for (k in full) if (has(full, k)) out[k] = full[k];
    for (k in base) if (has(base, k)) out[k] = base[k];
    if (has(base, 'folded') && has(full, 'decisions')) out.decisions = full.decisions;
    else if (has(base, 'decisions')) out.decisions = base.decisions; else delete out.decisions;
    if (has(base, 'notes')) out.notes = base.notes; else delete out.notes;
    return out;
  }
  function shownSid() { return g.BriefShell.shownOf(state.ui, state.ui.active); }
  function currentSession() {
    var sid = shownSid(), base = sessionById(sid);
    if (!base && sid && sid === state.ui.sourceSessionId && state.ui.reportVersion) {
      // Historical reports may outlive the 30-day session inventory.
      var detail = state.ui.projectDetail;
      return detail && detail.sessions && detail.sessions.find(function (s) { return s.id === sid; }) ||
        { id: sid, title: sid, project: detail && detail.name };
    }
    if (!base) return null;
    var full = cachedFull(base);
    return full ? mergeFull(base, full) : base;
  }
  // Cache entries live under sid|key: an unfolded row, a vanished row or a re-keyed row drops its old card.
  function pruneFull() {
    var list = state.model && Array.isArray(state.model.sessions) ? state.model.sessions : [];
    var keep = Object.create(null), byId = Object.create(null);
    for (var i = 0; i < list.length; i++) {
      var s = list[i];
      if (!s || typeof s.id !== 'string') continue;
      byId[s.id] = s;
      var key = foldKeyOf(s);
      if (key) keep[fullCacheKey(s.id, key)] = true;
    }
    var dropped = false;
    state.full.forEach(function (v, k) { if (!keep[k]) { state.full.delete(k); dropped = true; } });
    // A successful file load is deduplicated by aggregate key, but its usable cards live in this cache. Once a card is
    // pruned (gone, unfolded or re-keyed), the success marker must no longer suppress the next load.
    if (dropped || !state.model || typeof state.model.foldedKey !== 'string') state.foldedFor = null;
    for (var sid in state.fold) {
      if (!has(state.fold, sid)) continue;
      if (!byId[sid] || state.fold[sid].key !== foldKeyOf(byId[sid])) delete state.fold[sid];
    }
  }
  function foldStatus(s) {
    if (!obj(s.folded) || cachedFull(s)) return null;
    var key = foldKeyOf(s), f = state.fold[s.id];
    var current = f && f.key === key ? f : null;
    return { status: current ? current.status : 'loading', reason: current ? current.reason : null, httpStatus: current ? current.httpStatus : null };
  }
  function applyFold(sid) {
    if (shownSid() !== sid) return;
    if (busy()) { state.foldDeferred = true; return; }
    state.foldDeferred = false;
    render();
  }
  function ensureFull(sid, retry) {
    var base = sessionById(sid), key = foldKeyOf(base);
    if (!base || !key) return;
    var cacheKey = fullCacheKey(sid, key);
    if (state.full.has(cacheKey)) { delete state.fold[sid]; return; }
    var f = state.fold[sid];
    if (!retry && f && f.key === key && (f.status === 'error' || f.status === 'restart')) return;
    if (state.transport === 'http') {
      if (state.fullFlight[cacheKey]) return;
      ensureServerFull(sid, key, cacheKey);
      return;
    }
    var foldedKey = state.model && typeof state.model.foldedKey === 'string' ? state.model.foldedKey : '';
    if (!foldedKey) { state.fold[sid] = { status: 'error', key: key, reason: 'unready' }; return; }
    ensureFileFull(foldedKey, sid, retry);
  }
  function ensureServerFull(sid, key, cacheKey) {
    state.fold[sid] = { status: 'loading', key: key };
    state.fullFlight[cacheKey] = true;
    var wantGen = generationOf(state.model && state.model.gen);
    g.fetch('/convo/' + encodeURIComponent(sid) + '.json', { cache: 'no-store' }).then(function (r) {
      if (r.status === 404) return { status: 404 };
      if (r.status !== 200) return { status: 'http', httpStatus: r.status };
      return r.json().then(function (body) { return { status: 200, body: body }; }, function () { return { status: 'payload' }; });
    }).then(function (res) {
      delete state.fullFlight[cacheKey];
      var base = sessionById(sid);
      if (!base || foldKeyOf(base) !== key) return; // a stale reply never replaces the current conversation
      if (res.status === 404) { state.fold[sid] = { status: 'restart', key: key }; applyFold(sid); return; }
      var body = res.body, gen = body ? generationOf(body.gen) : null;
      if (res.status !== 200 || !body || body.schema !== 1 || body.key !== key || !obj(body.session) || body.session.id !== sid ||
          (wantGen !== null && gen !== wantGen)) {
        state.fold[sid] = res.status === 'http'
          ? { status: 'error', key: key, reason: 'http', httpStatus: res.httpStatus }
          : { status: 'error', key: key, reason: 'payload' };
        applyFold(sid);
        return;
      }
      state.full.set(cacheKey, { sid: sid, key: key, card: body.session });
      delete state.fold[sid];
      applyFold(sid);
    }, function (e) {
      delete state.fullFlight[cacheKey];
      var base = sessionById(sid);
      if (!base || foldKeyOf(base) !== key) return;
      warn('convo load', e);
      state.fold[sid] = { status: 'error', key: key, reason: 'network' };
      applyFold(sid);
    });
  }
  function ensureFileFull(key, sid, retry) {
    var model = state.model, flight = 'file|' + key;
    if (!model || model.foldedKey !== key) return;
    if (state.foldedFor === key) {
      var current = sessionById(sid);
      if (current && cachedFull(current)) return; // unchanged key with its usable card: zero extra loads
      state.foldedFor = null; // the success marker outlived its cached card (pruned by an unfold or re-key)
    }
    if (state.fullFlight[flight]) return;
    state.fullFlight[flight] = true;
    var reload = retry ? (state.fileReload = (state.fileReload || 0) + 1) : 0;
    var sc = doc.createElement('script');
    sc.src = 'folded.js?v=' + encodeURIComponent(key) + (reload ? '&r=' + reload : '');
    sc.addEventListener('load', function () {
      sc.remove();
      delete state.fullFlight[flight];
      if (!state.model || state.model.foldedKey !== key) return;
      var list = Array.isArray(state.model.sessions) ? state.model.sessions : [], missing = false;
      for (var i = 0; i < list.length; i++) {
        var row = list[i], rowKey = foldKeyOf(row);
        if (!rowKey || cachedFull(row)) continue;
        state.fold[row.id] = { status: 'error', key: rowKey, reason: 'missing' }; // completed script supplied no usable card
        missing = true;
      }
      if (missing) { state.foldedFor = null; applyFold(shownSid()); }
    });
    sc.addEventListener('error', function () {
      delete state.fullFlight[flight];
      sc.remove();
      state.foldedFor = null;
      if (!state.model || state.model.foldedKey !== key) return;
      var list = Array.isArray(state.model.sessions) ? state.model.sessions : [];
      for (var i = 0; i < list.length; i++) {
        var rowKey = foldKeyOf(list[i]);
        if (rowKey) state.fold[list[i].id] = { status: 'error', key: rowKey, reason: 'file' };
      }
      applyFold(shownSid());
    });
    doc.head.appendChild(sc);
  }
  function installFolded() {
    g.__briefFolded = function (payload) {
      try {
        var model = state.model, body = obj(payload);
        if (!model || typeof model.foldedKey !== 'string') return;
        if (!body || body.schema !== 1 || body.key !== model.foldedKey) return;
        var want = generationOf(model.gen), got = generationOf(body.gen);
        if (want !== null && got !== want) return;
        var sessions = obj(body.sessions);
        if (!sessions) return;
        var list = Array.isArray(model.sessions) ? model.sessions : [], changed = false;
        for (var i = 0; i < list.length; i++) {
          var base = list[i];
          if (!base) continue;
          var key = foldKeyOf(base);
          if (!key || !has(sessions, base.id)) continue;
          var card = obj(sessions[base.id]);
          if (!card || card.id !== base.id) continue;
          state.full.set(fullCacheKey(base.id, key), { sid: base.id, key: key, card: card });
          delete state.fold[base.id];
          changed = true;
        }
        delete state.fullFlight['file|' + body.key];
        if (changed) {
          state.foldedFor = body.key;
          applyFold(shownSid());
        }
      } catch (e) { warn('folded.js', e); }
    };
  }
  function foldRetry() {
    var base = sessionById(shownSid());
    if (!base) return;
    var keepFocus = doc.activeElement && main.contains(doc.activeElement) &&
      doc.activeElement.getAttribute('data-act') === 'fold-retry';
    delete state.fold[base.id];
    state.foldDeferred = false;
    ensureFull(base.id, true);
    render();
    if (keepFocus) {
      var panel = main.querySelector('.cv-panel[data-fold-focus]');
      if (panel) panel.focus({ preventScroll: true });
    }
  }
  function mainKey() {
    if (state.ui.projectBoard && directionViews.includes(state.ui.view)) {
      var session = shownSid();
      return state.ui.view === 'conv' && session ? 'conv:' + session + '/' + (state.ui.sub[session] || 'ov') : state.ui.view;
    }
    if (state.ui.view === 'project') return 'project:' + state.ui.projectId;
    if (state.ui.view === 'profiles') return 'profiles';
    if (state.ui.view === 'plans' && g.BriefRoadmapView) return 'plans:' + (state.ui.roadmapSubView || 'board');
    var sid = shownSid() || state.ui.active;
    return state.ui.view === 'memento' || state.ui.view === 'office' ? state.ui.view : sid ? sid + '/' + (state.ui.sub[sid] || 'ov') : 'overview';
  }
  function saveScroll() {
    if (renderedKey !== null) scrollMemory[renderedKey] = { y: main.scrollTop, anchor: captureAnchor() };
  }
  function seedPlan() {
    var s = currentSession();
    if (!s || state.ui.sub[s.id] !== 'plan' || !s.plan) return;
    var id = s.plan.planId;
    if (typeof id !== 'string' && typeof id !== 'number') return;
    ['plan:', 'plan-tasks:'].forEach(function (p) {
      var k = p + id;
      if (!Object.prototype.hasOwnProperty.call(state.ui.expanded, k)) state.ui.expanded[k] = true;
    });
  }
  // The narrow sidebar overlay (visual-qa I1/I2): shell.js keeps the column under it inert while it is open. A focus the
  // overlay covered moves into it; once it shuts, a focus it hid goes back to the control that opened it (the rail button,
  // », or the control Ctrl+\ came from; found again by its focusKey if a render replaced it), else to ».
  var overlayOpener = null;
  function overlayOpen() { return !!(g.matchMedia && g.matchMedia('(max-width: 899px)').matches) && state.ui.peek === true; }
  function overlayFocus(open, before) {
    var side = shell.querySelector('.sh-side'), wrap = shell.querySelector('.sh-wrap'), a = doc.activeElement;
    var away = !a || a === doc.body;
    if (open) {
      var from = !away && !side.contains(a) && !wrap.contains(a) ? a
        : before && before !== doc.body && shell.contains(before) && !side.contains(before) ? before : null;
      overlayOpener = from ? { el: from, key: focusKey(from) } : null;
      var into = side.querySelector('.sh-head [data-sh="toggleSide"]');
      if (into && (away || wrap.contains(a))) into.focus({ preventScroll: true });
      return;
    }
    var o = overlayOpener, back = null;
    overlayOpener = null;
    if (!away && !side.contains(a)) return;
    if (o && shell.contains(o.el)) back = o.el;
    else if (o) back = Array.prototype.filter.call(shell.querySelectorAll(CONTROLS), function (el) { return !side.contains(el) && focusKey(el) === o.key; })[0];
    if (!back || side.contains(back)) back = shell.querySelector('.sh-topen');
    if (back) back.focus({ preventScroll: true });
  }
  function clearProject() {
    Object.assign(state.ui, { projectId: null, projectDetail: null, sourceSessionId: null,
      reportVersion: null, focusPinId: null, decisionRef: null, routeError: null, hubTab: null });
    hubPane = '';
  }
  function syncRouteError() {
    if (!routeAlert) return;
    var err = state.ui.routeError;
    routeAlert.hidden = !err;
    if (!err) return;
    var messages = {
      403: '이 항목을 열 권한이 없습니다.',
      404: '요청한 항목을 찾을 수 없습니다.',
      410: '항목이 만료되었거나 삭제되었습니다.',
      STALE_SNAPSHOT: '상황판이 갱신되었습니다. 다시 열어 주세요.',
      BAD_ROUTE: '올바른 상황판 주소가 아닙니다.'
    };
    routeAlert.querySelector('span').textContent = messages[err.code] || '상황판에 연결할 수 없습니다. 연결을 확인하세요.';
  }
  function navigate(route) {
    userNavigated = true;
    retryRoute = route;
    state.ui.routeError = null;
    syncRouteError();
    return router.navigate(route);
  }
  function leaveRoute(action) {
    if (!router || !state.ui.projectBoard) return;
    var manual = action.type === 'open' || action.type === 'active' ||
      action.type === 'close' && action.sid === state.ui.active;
    if (!manual && action.type !== 'view') return;
    if (action.type === 'open' && action.sid === state.ui.sourceSessionId && action.sub === state.ui.sub[action.sid]) return;
    var key = manual ? 'conv' : action.key;
    // Administration changes the sidebar, not the selected report or pinned historical context.
    if (key === 'settings') return;
    var moving = key === 'memento' || key === 'plans';
    var direction = directionViews.includes(key) && (!manual || state.ui.view !== 'conv');
    if (moving || direction || state.ui.projectId || (g.history?.state?.briefingShell && !manual)) {
      router.remember();
      router.cancel();
      var entry = moving || direction ? { briefingShell: key } : { briefingBoard: true, context: { projectFilter: state.ui.projectFilter } };
      if (g.history?.pushState) g.history.pushState(entry, '', state.transport === 'http' ? '/' : '#');
    } else router.cancel();
    if (!moving) clearProject();
  }
  function dispatch(action) {
    if (['open', 'active', 'view', 'close'].includes(action.type)) userNavigated = true;
    var active = doc.activeElement;
    var sideToggle = active && active.getAttribute && active.getAttribute('data-sh') === 'toggleSide';
    var overlay = overlayOpen();
    leaveRoute(action);
    if (!state.ui.registryFailed && !state.ui.registryPending && ['view', 'open', 'active'].indexOf(action.type) >= 0) {
      state.ui.registryMessage = '';
    }
    if (action.type === 'open' || action.type === 'active' || action.type === 'close' ||
        (action.type === 'view' && action.key !== 'settings')) hubPane = '';
    if ((state.ui.view === 'memento' || state.ui.view === 'office' || state.ui.view === 'project' ||
        (state.ui.projectBoard && ['home', 'inbox', 'archive'].includes(state.ui.view)) || (state.ui.view === 'plans' && g.BriefRoadmapView)) && (action.type === 'open' || action.type === 'active')) {
      state.ui = g.BriefShell.reduce(state.ui, { type: 'view', key: 'conv' });
    }
    state.ui = g.BriefShell.reduce(state.ui, action);
    if (state.ui.projectBoard && ['home', 'plans', 'memento', 'conv', 'inbox', 'archive', 'project'].includes(state.ui.view)) state.ui.peek = false;
    if (action.type === 'toggleOffice' && state.ui.live && g.BriefAssigneePanel) {
      g.BriefAssigneePanel.telemetry({ action: 'toggle_office', source: 'settings', outcome: 'success' }, { token: boardToken() });
    }
    g.BriefShell.persist(undefined, state.ui);
    render();
    if (action && action.type === 'view' && action.key === 'profiles') openProfiles();
    if (sideToggle && action.type === 'toggleSide') {
      var narrow = g.matchMedia && g.matchMedia('(max-width: 899px)').matches;
      var shown = narrow ? state.ui.peek : state.ui.sideOpen || state.ui.peek;
      var target = shell.querySelector(shown ? '.sh-head [data-sh="toggleSide"]' : '.sh-topen');
      if (target) target.focus({ preventScroll: true });
    }
    if (overlayOpen() !== overlay) overlayFocus(!overlay, active);
  }
  function open(sid, sub) { dispatch({ type: 'open', sid: sid, sub: sub, now: state.now() }); }
  // Match control identity, including the radio value and containing card/block, not just the first field in a group.
  // Values of editable text/number/select controls are state, not identity. Selection survives replacing a text node.
  var CONTROLS = 'button,input,textarea,select,summary,a[href],[tabindex]';
  function focusKey(el) {
    var names = ['id', 'name', 'type', 'data-sh', 'data-act', 'data-key', 'data-sid', 'data-sub', 'data-id', 'data-dec',
      'data-opt', 'data-where', 'data-draft', 'data-field', 'data-session', 'data-copy', 'data-pf', 'data-agent', 'data-route',
      'data-profile', 'data-main', 'data-memory', 'data-lane', 'data-target', 'data-index', 'data-triage-field',
      'data-dh-action', 'data-dh-target', 'data-dh-filter', 'data-dh-draft', 'data-dh-page', 'data-dh-search', 'data-dh-project', 'data-dh-date-range'];
    var key = [el.tagName];
    names.forEach(function (n) { key.push(el.getAttribute(n)); });
    if (el.getAttribute('type') === 'radio' || el.getAttribute('type') === 'checkbox') key.push(el.getAttribute('value'));
    var group = el.closest('[data-block],[data-card],[data-row],[data-tab],[data-decision],[data-triage]');
    if (group) ['data-block', 'data-card', 'data-row', 'data-tab', 'data-decision', 'data-triage'].forEach(function (n) { key.push(group.getAttribute(n)); });
    // Status regrouping reorders home rows. A row summary has no identity of its own, so it takes its disclosure's key;
    // controls inside the row keep their own identity and survive the row moving to another group.
    if (el.tagName === 'SUMMARY' && el.parentElement && el.parentElement.hasAttribute('data-open-key')) key.push(el.parentElement.getAttribute('data-open-key'));
    return JSON.stringify(key);
  }
  function region(name, el, html) {
    if (regionHtml[name] === html) return false;
    var active = doc.activeElement, key = null, ordinal = 0, start, end, direction, group;
    if (active && el.contains(active) && active.matches(CONTROLS)) {
      key = focusKey(active);
      var before = el.querySelectorAll(CONTROLS);
      for (var i = 0; i < before.length && before[i] !== active; i++) if (focusKey(before[i]) === key) ordinal++;
      start = active.selectionStart; end = active.selectionEnd; direction = active.selectionDirection;
      group = active.closest('[data-block],[data-decision]');
      group = group && (group.getAttribute('data-block') || group.getAttribute('data-decision'));
    }
    var oldHost = name === 'main' && el.querySelector('#rm-sheet-host');
    if (oldHost) oldHost.parentNode.removeChild(oldHost);
    el.innerHTML = html;
    var newHost = oldHost && el.querySelector('#rm-sheet-host');
    if (newHost) {
      var sheetHtml = newHost.innerHTML;
      newHost.parentNode.insertBefore(oldHost, newHost);
      newHost.parentNode.removeChild(newHost);
      if (oldHost.innerHTML !== sheetHtml) oldHost.innerHTML = sheetHtml;
    }
    regionHtml[name] = html;
    if (key !== null) {
      var after = el.querySelectorAll(CONTROLS), target = null;
      for (var j = 0; j < after.length; j++) if (focusKey(after[j]) === key && ordinal-- === 0) { target = after[j]; break; }
      // A report pick is replaced by its confirmation. Keep focus in that exact option, on Cancel, never Send.
      if (!target && group) {
        var groups = el.querySelectorAll('[data-block],[data-decision]');
        for (var k = 0; k < groups.length; k++) if ((groups[k].getAttribute('data-block') || groups[k].getAttribute('data-decision')) === group) {
          target = groups[k].querySelector('[data-act="ans-cancel"]'); break;
        }
      }
      if (!target && active.matches('.cv-prevgo')) target = el.querySelector('.stabs [aria-selected="true"]');
      if (target && !target.hasAttribute('disabled')) {
        target.focus({ preventScroll: true });
        if (typeof start === 'number' && typeof target.setSelectionRange === 'function') target.setSelectionRange(start, end, direction);
      }
    }
    return true;
  }
  function focusRoadmapHeading() {
    var heading = main.querySelector('.rm-title, .rm-col-title, .rm-sec-title, h1, h2');
    if (heading) {
      if (!heading.hasAttribute('tabindex')) heading.setAttribute('tabindex', '-1');
      heading.focus({ preventScroll: true });
    }
  }
  function privateBoard(model) {
    var f = model && model.flags;
    if (!state.ui.live || !model || model.publicMode || state.ui.publicMode || !f) return false;
    var keys = Object.keys(f);
    return keys.length > 0 && !(keys.length === 1 && keys[0] === 'directionHub');
  }
  // The modal is a sibling of the shell, never a scroll anchor or child of Home.
  // Keep the dialog itself mounted when selections or registry publications replace its rows.
  var triageDialog = null;
  function closeTriage() {
    if (!triageDialog) return;
    triageDialog.close();
    triageDialog.remove();
    triageDialog = null;
    delete regionHtml.triage;
    var back = main.querySelector('[data-act="open-triage"]') || main.querySelector('[data-registry-status]');
    if (back) back.focus({ preventScroll: true });
  }
  function syncTriage() {
    if (!triageDialog) return;
    var html = main.querySelector('[data-act="open-triage"]') && g.BriefView.renderTriage(state.model, state.ui);
    if (!html) { closeTriage(); return; }
    var body = triageDialog.querySelector('[data-triage-body]');
    var scroll = body ? body.scrollTop : 0;
    if (region('triage', triageDialog, html)) {
      triageDialog.querySelector('[data-triage-body]').scrollTop = scroll;
      if (triageDialog.open && !triageDialog.contains(doc.activeElement)) {
        triageDialog.querySelector('[data-act="close-triage"]').focus({ preventScroll: true });
      }
    }
  }
  function openTriage() {
    if (triageDialog) return;
    triageDialog = doc.createElement('dialog');
    triageDialog.className = 'triage';
    triageDialog.setAttribute('aria-labelledby', 'triage-title');
    triageDialog.addEventListener('cancel', function (ev) { ev.preventDefault(); closeTriage(); });
    triageDialog.addEventListener('click', function (ev) {
      if (ev.target !== triageDialog) return;
      var box = triageDialog.getBoundingClientRect();
      if (ev.clientX < box.left || ev.clientX >= box.right || ev.clientY < box.top || ev.clientY >= box.bottom) closeTriage();
    });
    root.appendChild(triageDialog);
    syncTriage();
    if (triageDialog) triageDialog.showModal();
  }
  function refreshRegistry(message) {
    var ui = state.ui, model = state.model, read = ++registryRead;
    if (!privateBoard(model) || model.flags.projectBindings === false) {
      ui.registry = null; ui.registryMessage = ''; ui.registryFailed = false;
      return;
    }
    if (ui.registryPending) return;
    // Read the private registry separately from the capped file/SSE model. A newer publication
    // or write invalidates outstanding reads; never submit against a different roster revision.
    g.fetch('/projects/registry', { cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(10000) })
      .then(function (r) { if (!r.ok) throw new Error('registry'); return r.json(); })
      .then(function (reg) {
        if (!Number.isSafeInteger(reg.revision) || !Array.isArray(reg.projects) ||
            !Array.isArray(reg.bindings) || !Array.isArray(reg.triage)) throw new Error('registry');
        if (read !== registryRead) return;
        state.ui.registry = reg; state.ui.registryMessage = message || ''; state.ui.registryFailed = false;
        render();
      }).catch(function () {
        if (read !== registryRead) return;
        state.ui.registry = null; state.ui.registryFailed = true;
        state.ui.registryMessage = '프로젝트 연결을 확인하지 못했습니다.';
        render();
      });
  }
  function assignProject(s, projectId, triageId) {
    var ui = state.ui, reg = ui.registry;
    if (!privateBoard(state.model) || !state.model.flags.projectBindings || !reg || ui.registryPending ||
        !s || !s.alive || !s.incarnationId || s.projectId !== projectId) return;
    var body = { action: triageId ? 'rebind_triage' : 'bind', projectId: projectId, assigneeSessionId: s.id,
      incarnationId: s.incarnationId, requestId: g.crypto.randomUUID(), expectedRevision: reg.revision };
    if (triageId) body.triageId = triageId;
    ++registryRead;
    ui.registryPending = true;
    ui.registryMessage = '연결 중…';
    render();
    postJson('/projects/registry', body).then(guard('bind project', function (r) {
      state.ui.registryPending = false;
      var ok = r.status === 200 && r.json && r.json.ok && r.json.routeState === 'assigned';
      if (ok && triageId && state.ui.triageChoices) delete state.ui.triageChoices[triageId];
      refreshRegistry(ok ? '담당자를 연결했습니다.' : '연결하지 못했습니다. 프로젝트와 담당자를 확인한 후 다시 시도하세요.');
    }));
  }
  function projectTools(s, model) {
    var ui = state.ui, reg = ui.registry, flags = model.flags;
    if (!s || !privateBoard(model) || !g.BriefAssigneePanel || flags.projectHub === false) return null;
    var project = reg && reg.projects.find(function (p) { return !p.deleted && p.projectId === s.projectId; });
    var binding = project && reg.bindings.find(function (b) { return b.projectId === project.projectId && b.stageId === null; });
    var lead = binding && sessionById(binding.assigneeSessionId);
    if (!lead || lead.projectId !== s.projectId || !lead.alive || binding.incarnationId !== lead.incarnationId ||
        !Array.isArray(lead.answerKinds) || lead.answerKinds.indexOf('feedback') < 0) lead = null;
    var canWrite = !!(project && flags.visualFeedbackWrite && g.BriefFeedbackCompose && g.BriefFeedbackView);
    var canBind = canWrite && !lead && s.incarnationId && s.alive && Array.isArray(s.answerKinds) && s.answerKinds.indexOf('feedback') >= 0;
    var pane = hubPane === 'assignee' || (hubPane === 'feedback' && lead && canWrite) ? hubPane : '';
    var html = '<div class="hub-tools"><strong>' + esc(project ? project.name : s.project) + '</strong>' +
      '<button type="button" class="sh-chip" data-act="hub-assignee" aria-pressed="' + (pane === 'assignee') + '">담당자</button>' +
      (canBind ? '<button type="button" class="sh-chip" data-act="hub-bind"' + (ui.registryPending ? ' disabled' : '') + '>담당자로 연결</button>' : '') +
      (canWrite && lead ? '<button type="button" class="sh-chip" data-act="hub-feedback" aria-pressed="' + (pane === 'feedback') + '">화면 피드백</button>' : '') +
      (pane ? '<button type="button" class="sh-chip" data-act="hub-close">대화로 돌아가기</button>' : '') +
      (ui.registryMessage && !pane ? '<span role="status" class="meta">' + esc(ui.registryMessage) + '</span>' : '') +
      (ui.registryFailed ? '<button type="button" class="sh-chip" data-act="registry-reload">다시 확인</button>' : '') + '</div>';
    return { html: html, pane: pane, lead: lead, project: project };
  }
  function mountTools(tools, s, model) {
    var host = tools && tools.pane && main.querySelector('#hub-panel');
    var key = host && tools.pane === 'feedback' ? [tools.project.projectId, tools.lead.incarnationId].join('/') : '';
    if (feedbackMount && (key !== feedbackKey || feedbackMount.host !== host)) {
      feedbackMount.controller.destroy(); feedbackMount = null; feedbackKey = '';
    }
    if (!host) return;
    if (tools.pane === 'assignee') {
      g.BriefAssigneePanel.render(host, model, state.ui, { sid: s.id, source: 'hub', token: boardToken() });
    } else if (!feedbackMount) {
      feedbackKey = key;
      var opts = { projectId: tools.project.projectId, projectName: tools.project.name, token: boardToken(),
        assignee: tools.lead.tabLabel || tools.lead.title || tools.lead.id, writable: model.flags.visualFeedbackWrite,
        onAccepted: function (result) { receipts[key] = result.feedbackId; } };
      if (receipts[key]) opts.feedbackId = receipts[key];
      var module = opts.feedbackId ? g.BriefFeedbackView : g.BriefFeedbackCompose;
      feedbackMount = { host: host, controller: module.mount(host, opts) };
    }
  }
  // Direction pages have their own snapshot clock. Never route their updates through the board seq gate.
  var direction = g.BriefDirectionData, drafts = new Map();
  var queries = { inbox: {}, archive: {}, conv: {} }, pages = {}, pendingReads = {};
  var archiveSearch, writing = false, writeError = '';
  function directionKind(view) { return view === 'conv' ? 'tracks' : view; }
  function changeDirection(patch, page = 0) {
    var view = state.ui.view;
    queries[view] = { ...queries[view], ...patch, page };
    delete pages[view];
    delete pendingReads[view];
    archiveSearch?.cancel();
    render();
  }
  function readDirection(view, snapshot, debounce) {
    var kind = directionKind(view), query = queries[view];
    var local = state.transport === 'file', deferred = local && view === 'inbox' && query.filter === 'deferred';
    var opts = { ...query, snapshotKey: snapshot.snapshotKey };
    var request = pendingReads[view] = {};
    function settle(page, error) {
      if (pendingReads[view] !== request) return;
      delete pendingReads[view];
      if (error?.code !== 'SUPERSEDED') {
        if (page && deferred) page = { ...page, items: page.items.filter(row => row.deferred || row.kind === 'deferred') };
        if (page && local && view === 'inbox' && query.tier && query.tier !== 'all') {
          page = { ...page, items: page.items.filter(row => row.tier === Number(query.tier)) };
        }
        pages[view] = { page, error };
      }
      if (state.ui.view === view) render();
    }
    if (debounce) {
      archiveSearch = g.BriefArchive.createSearch(page => settle(page), error => settle(null, error));
      archiveSearch.search(snapshot, query);
      return;
    }
    var read = kind === 'archive' || deferred ? direction.loadArchive : kind === 'tracks' ? direction.loadTracks : direction.loadInbox;
    read(opts).then(page => settle(page), error => settle(null, error));
  }
  function directionState(model) {
    var view = state.ui.view;
    if (archiveSearch && view !== 'archive') {
      archiveSearch.cancel();
      archiveSearch = null;
      delete pendingReads.archive;
    }
    if (!direction || !state.ui.projectBoard || !directionViews.includes(view)) return null;
    var snapshot = direction.getState(), result = pages[view];
    if (snapshot.ready && !snapshot.loading && !result && !pendingReads[view]) readDirection(view, snapshot);
    if (result?.error) Object.assign(snapshot, { degraded: true, status: 'error', readOnly: true });
    if (pendingReads[view]) snapshot.loading = true;
    snapshot[directionKind(view)] = result?.page;
    snapshot.readOnly ||= !state.ui.live || !!model.publicMode || !!state.ui.publicMode;
    return snapshot;
  }
  function bootstrapDirection(snapshot) {
    archiveSearch?.cancel();
    archiveSearch = null;
    pages = {};
    pendingReads = {};
    var q = queries.inbox;
    if (snapshot.inbox && !q.page && (!q.filter || q.filter === 'all') && (!q.tier || q.tier === 'all')) {
      pages.inbox = { page: snapshot.inbox };
    }
    syncWorkspace(state.model || EMPTY);
    render();
  }
  function searchDirection(value) {
    archiveSearch?.cancel();
    archiveSearch = null;
    delete pendingReads.archive;
    queries.archive = { ...queries.archive, q: value, page: 0 };
    var snapshot = direction.getState();
    var normalized = value.trim().normalize('NFKC').replace(/[\u200B-\u200D\uFEFF]/g, '');
    if (state.transport === 'file' || !snapshot.ready || !normalized || [...normalized].length > 100 || normalized.split(/\s+/).length > 8) {
      if (!normalized && state.transport === 'http') return changeDirection({ q: '' });
      render();
      return;
    }
    delete pages.archive;
    readDirection('archive', snapshot, true);
  }
  function directionClick(button) {
    if (button.disabled) return;
    var view = state.ui.view, data = button.dataset;
    if (button.hasAttribute('data-dh-retry')) {
      writeError = '';
      direction.refresh();
      render();
    } else if (data.dhPage !== undefined) {
      if (data.dhKind === directionKind(view) && data.snapshotKey === direction.getState().snapshotKey) {
        changeDirection({}, Number(data.dhPage));
      }
    } else if (data.dhFilter !== undefined) {
      changeDirection(view === 'archive' ? { category: data.dhFilter } : { filter: data.dhFilter });
    } else if (data.dhTier !== undefined) changeDirection({ tier: data.dhTier });
    else if (data.dhBookmarked !== undefined) changeDirection({ bookmarked: Number(data.dhBookmarked !== '1') });
    else if (button.hasAttribute('data-dh-reset')) {
      queries.archive = {};
      changeDirection({});
    } else if (data.dhAction && data.dhTarget && !writing && !directionState(state.model).readOnly) {
      var targetId = data.dhTarget, action = data.dhAction;
      var payload = { action, targetId, expectedVersion: data.dhVersion };
      if (data.dhMemoId) payload.memoId = data.dhMemoId;
      if (action === 'memo_add') payload.text = drafts.get(targetId) || '';
      writing = true;
      writeError = '';
      direction.postAction(payload).then(function () {
        if (action === 'memo_add' && drafts.get(targetId) === payload.text) drafts.delete(targetId);
      }, function (error) {
        writeError = error.code === 'STALE' ? '기록이 변경되었습니다. 내용을 확인한 뒤 다시 시도해 주세요.' : '저장하지 못했습니다. 내용을 확인하고 다시 시도해 주세요.';
      }).finally(function () { writing = false; render(); });
      render();
    }
  }
  function render() {
    syncRouteError();
    saveScroll();
    var base = sessionById(shownSid());
    if (base && foldKeyOf(base) && !cachedFull(base)) ensureFull(base.id);
    var key = mainKey(), sideY = sideList.scrollTop;
    try {
      var model = state.model || EMPTY;
      (Array.isArray(model.sessions) ? model.sessions : []).forEach(function (session) {
        var key = annotationSent[session.id];
        if (!key || !Array.isArray(session.notes)) return;
        if (session.notes.some(function (note) { return note.key === key && typeof note.delivery === 'string' && note.delivery.indexOf('전달됨') === 0; })) {
          delete annotationSent[session.id];
          g.BriefAnnotate.status(session.id, null);
        }
      });
      seedPlan();
      // one clock per applied model: worker rows draw their pulse phase and elapsed time from the wall clock of the apply,
      // so a render that changes nothing in #main (a rail click, the sidebar) writes the same HTML and region() keeps it
      state.ui.wallNow = state.appliedAt;
      g.BriefShell.sync(shell, state.ui);
      region('rail', rail, g.BriefShell.rail(model, state.ui));
      region('side', sideList, g.BriefShell.side(model, state.ui));
      region('tabs', tabs, g.BriefShell.tabs(model, state.ui));
      var hub = directionState(model), list = hub && state.ui.view !== 'conv';
      var s = list ? null : currentSession();
      var cards = state.ui.view === 'memento', office = state.ui.view === 'office';
      var project = state.ui.projectBoard && (state.ui.view === 'project' ||
        state.ui.view === 'settings' && state.ui.projectDetail && !state.ui.sourceSessionId);
      var routed = s && s.id === state.ui.sourceSessionId;
      var version = routed && state.ui.reportVersion;
      var tools = !project && !cards && !office && !version && state.ui.view !== 'profiles' && state.ui.view !== 'plans' && projectTools(s, model);
      if (!cards && cardsView) { cardsView.destroy(); cardsView = null; cardsEpoch++; }
      var html;
      if (list) {
        var hubUi = { ...queries[state.ui.view], drafts, focus: state.ui.focus };
        var ctx = { mode: state.transport, model };
        html = state.ui.view === 'inbox' ? g.BriefInbox.render(hub, hubUi, ctx) : g.BriefArchive.render(hub, hubUi, ctx);
        if (writing || writeError) html = g.BriefDirectionUI.banner(writing ? 'status' : 'error', writing ? '저장 중입니다.' : writeError) + html;
      } else if (project) {
        var detail = state.ui.projectDetail;
        html = g.BriefProjectHub.render(detail, state.ui, {
          hybrid: true, generatedAt: model.generatedAt, rows: g.BriefView.projectRows(model, state.ui), comparison: detail?.comparison,
          current: detail?.currentImageMeta, writable: privateBoard(model) && !!boardToken(),
          lessons: detail && detail.lessons || model.lessons, flags: model.flags, publicMode: !!model.publicMode
        });
      } else if (state.ui.view === 'profiles') {
        if (profilesSaveAckPending) return;
        var ps = state.ui.profilesState || null;
        var pfUrl = liveServerUrl(model);
        var pfMoved = portMovedFor(pfUrl);
        var pe = ps
          ? Object.assign({}, ps, { live: state.ui.live === true, serverUrl: pfUrl, portMoved: pfMoved })
          : { live: state.ui.live === true, serverUrl: pfUrl, portMoved: pfMoved };
        html = g.BriefProfiles && typeof g.BriefProfiles.render === 'function'
          ? g.BriefProfiles.render(ps && ps.view, pe)
          : '<p class="empty">프로필 화면 모듈이 없어요</p>';
      } else if (state.ui.view === 'plans' && g.BriefRoadmapView && typeof g.BriefRoadmapView.render === 'function') {
        html = g.BriefRoadmapView.render(model, state.ui, { now: model.generatedAt, decision: findDecision });
        if (state.ui.roadmapSheetVanished) {
          var endBoard = html.lastIndexOf('</div>');
          var vanishedHost = '<div id="rm-sheet-host"><dialog class="rm-sheet-dialog" role="dialog" aria-modal="true" aria-labelledby="rm-vanished-title" open><div class="rm-sheet-container" role="document"><header class="rm-sheet-header"><h2 id="rm-vanished-title">단계 갱신</h2><button type="button" class="rm-sheet-close-btn" data-act="rm-sheet-close">닫기</button></header><div class="rm-sheet-body"><p role="status">이 단계는 갱신으로 사라졌습니다.</p></div></div></dialog></div>';
          if (html.indexOf('<div id="rm-sheet-host"></div>') >= 0) html = html.replace('<div id="rm-sheet-host"></div>', vanishedHost);
          else html = html.slice(0, endBoard) + vanishedHost + html.slice(endBoard);
        }
      } else if (tools && tools.pane) html = tools.html + '<section id="hub-panel" data-pane="' + tools.pane + '"></section>';
      else html = cards ? CARDS_REGION : office ? OFFICE_REGION : s || (state.ui.projectBoard && state.ui.view === 'conv') ? (tools ? tools.html : '') + g.BriefConvo.render(s || null, state.ui, {
        model, hub, transport: state.transport,
        now: model.generatedAt, decision: findDecision, checked: isChecked, fold: s && foldStatus(s),
        reportVersion: version || null, focusPinId: routed ? state.ui.focusPinId : null,
        windowLive: g.BriefShell.windowLiveOf(model, state.ui) })
        : state.ui.active ? '<p class="empty">(지금 안 보임)</p>' : g.BriefView.renderOverview(model, state.ui);
      var openGuide = state.ui.view === 'profiles' && main.querySelector('#pf-guide-dlg[open]');
      var guideScroll = openGuide ? openGuide.scrollTop : 0;
      if (region('main', main, html)) {
        if (openGuide) {
          var nextGuide = main.querySelector('#pf-guide-dlg');
          if (nextGuide && typeof nextGuide.showModal === 'function') {
            nextGuide.showModal();
            nextGuide.scrollTop = guideScroll;
          }
        }
        // Handle sheet focus, disappearing card, and background inert when in plans view
        if (state.ui.view === 'plans' && g.BriefRoadmapView) {
          var curSheet = main.querySelector('.rm-sheet-dialog[open]');
          var openExpKey = null;
          Object.keys(state.ui.expanded).forEach(function (ek) {
            if (ek.indexOf('rm-stage:') === 0 && state.ui.expanded[ek]) openExpKey = ek;
          });
          if (openExpKey) {
            // Check if card still exists in view
            var survivingCard = main.querySelector('[data-act="exp"][data-key="' + openExpKey + '"]');
            if (!survivingCard && !state.ui.roadmapSheetVanished) {
              // Keep the sheet open long enough to explain the vanished stage.
              state.ui.roadmapSheetVanished = true;
              render();
              return;
            }
          }
          if (curSheet) {
            // Move focus into the sheet if outside
            if (!curSheet.contains(doc.activeElement)) {
              var initialTab = curSheet.querySelector('.rm-sheet-tab[aria-selected="true"]') || curSheet.querySelector('.rm-sheet-close-btn');
              if (initialTab && typeof initialTab.focus === 'function') initialTab.focus({ preventScroll: true });
            }
            // Mark background inert and aria-hidden
            var host = main.querySelector('#rm-sheet-host');
            var boardEl = host && host.parentNode;
            if (boardEl) {
              for (var ci = 0; ci < boardEl.children.length; ci++) {
                var child = boardEl.children[ci];
                if (child !== host) {
                  child.setAttribute('inert', '');
                  child.setAttribute('aria-hidden', 'true');
                }
              }
            }
          } else {
            // Clean up any stale inert attributes
            var inertEls = main.querySelectorAll('[inert]');
            for (var ii = 0; ii < inertEls.length; ii++) {
              inertEls[ii].removeAttribute('inert');
              inertEls[ii].removeAttribute('aria-hidden');
            }
          }
        }
        g.BriefAnnotate.decorate();
        // a #main drawn later than the apply shows the current elapsed times at once, not the apply's (the 1 s ticker goes on)
        if (g.BriefWorkersView) g.BriefWorkersView.tick(main, state.now());
      }
      syncTriage();
      if (reloadDraftFocus && state.real) {
        var focus = reloadDraftFocus, decision = findDecision(Number(focus.key));
        reloadDraftFocus = null;
        if (doc.activeElement === doc.body && decision && decision.sessionId === focus.sessionId) focusDraft(focus.key, focus.where);
      }
      if (office) g.BriefOfficeView.render(doc.getElementById('office'), model, state.ui);
      mountTools(tools, s, model);
      syncHub();
      if (cards && !cardsView) {
        var restore = cardsRestore;
        cardsRestore = null;
        var cardBodies = Object.create(null);
        cardsView = g.BriefCards.mount(doc.getElementById('memento-cards'), {
          live: state.ui.live,
          restore: restore, onOpenSource: openCardSource,
          setStatus: function (id, status, rev) {
            var body = cardBodies[id];
            if ((cardsOwnerAction && cardsOwnerAction.eventPhase > 0) || !body) {
              body = { action: 'setStatus', id: id, status: status, rev: rev, requestId: g.crypto.randomUUID() };
              cardBodies[id] = body;
            }
            return postJson('/memento', body).then(function (res) {
              refreshMemento();
              return { status: res.status, body: res.json };
            });
          },
          refresh: refreshMemento
        });
        var mounted = cardsView;
        Promise.all([refreshMemento(), syncCardLinks()]).then(function () {
          if (restore && mounted === cardsView) main.scrollTop = restore.scrollTop;
        });
      } else {
        syncCardLinks();
      }
      var trimmed = model.trimmed;
      var n = trimmed && trimmed.cards;
      trimEl.hidden = !(Number.isInteger(n) && n > 0);
      trimEl.textContent = trimEl.hidden ? '' : '오래된 대화 ' + n + '개는 자세한 정보를 줄였어요';
    } catch (e) {
      fail('render', e);
      main.innerHTML = '<p class="fatal">화면을 그리지 못했습니다: ' + esc(e && e.message) + '</p>';
    }
    sideList.scrollTop = sideY;
    var memory = scrollMemory[key];
    if (memory) restoreAnchor(memory.anchor, memory.y); else main.scrollTop = 0;
    renderedKey = key;
  }

  function syncHub() {
    syncLessons();
    var ui = state.ui, model = state.model, detail = ui.projectDetail;
    var lead = detail && (detail.assigneeSessionId || detail.ownerSessionId);
    var host = ui.view === 'project' && (ui.hubTab === 'feedback' || ui.hubTab === 'results') &&
      lead && privateBoard(model) && state.transport === 'http' && boardToken() && model.flags.visualFeedbackWrite === true &&
      main.querySelector('[data-hub-feedback]');
    if (host && host.closest('[data-readonly]')) host = null;
    var key = host && JSON.stringify([detail.projectId, lead, detail.sessions?.find(s => s.id === lead)?.incarnationId,
      detail.currentImageMeta?.image, detail.feedback?.map(f => [f.feedbackId, f.deletedAt, f.image?.sha256])]);
    if (hubFeedback && key === hubFeedbackKey) {
      // The composer holds the selected bitmap and unsaved pin text, not just input values.
      if (host !== hubFeedback.host) {
        host.parentNode.insertBefore(hubFeedback.host, host);
        host.remove();
      }
      return;
    }
    hubFeedback?.destroy();
    hubFeedbackKey = key;
    hubFeedback = host ? g.BriefProjectHub.mountFeedback(main, {
      project: detail, token: boardToken(), live: true, writable: true,
      reportVersion: ui.reportVersion, current: detail.currentImageMeta
    }) : null;
  }
  async function lessonFetch(url, options) {
    var response = await g.fetch(url, options);
    if (url === '/lessons/action' && response.status === 403) {
      return { ok: false, json: async function () {
        return { ok: false, code: '등록 권한이 없습니다.', readOnly: true };
      } };
    }
    return response;
  }
  function syncLessons() {
    if (!g.BriefLessonInbox || !g.BriefProjectHub) return;
    var ui = state.ui, model = state.model, detail = ui.projectDetail;
    var host = ui.view === 'project' && (ui.hubTab === 'knowledge' || ui.hubTab === 'memento') &&
      detail && main.querySelector('[data-lesson-inbox]');
    var flags = model?.flags || {}, live = state.transport === 'http' && privateBoard(model);
    var publicMode = !!(ui.publicMode || model?.publicMode);
    var inbox = detail?.lessons || model?.lessons;
    var owner = live && flags.lessonPromotion === true && (inbox?.capabilities?.lessonAction ?? model?.capabilities?.lessonAction ?? true);
    var key = [detail?.projectId, live, publicMode, flags.lessonCandidates, owner,
      flags.lessonRecommendations].join(':');
    if (host && lessonsView?.host === host && lessonsKey === key) return;
    var previous = host && !publicMode && lessonsProject === detail.projectId && lessonsView?.snapshot;
    lessonsView?.destroy();
    lessonsView = null;
    if (!host) return;
    lessonsKey = key;
    lessonsProject = detail.projectId;
    lessonsView = g.BriefProjectHub.mountLessons(main, {
      router: { navigate: navigate }, project: detail, projectId: lessonsProject, flags: flags, publicMode: publicMode,
      live: live, owner: owner, token: live ? boardToken() : '', fetch: lessonFetch,
      inbox: previous || inbox, refreshOnMount: live
    });
  }
  function openCardSource(path, card) {
    var saved = router.remember();
    g.history.replaceState({ briefingShell: 'memento', card: { ...card, scrollTop: saved.scrollTop } }, '');
    router.navigate(path);
  }
  async function syncCardLinks(force) {
    var enabled = !!(cardsView && g.BriefLessonInbox && state.ui.projectBoard &&
      state.transport === 'http' && privateBoard(state.model));
    if (!force && enabled === linksEnabled) return;
    linksEnabled = enabled;
    linksRequest?.abort();
    if (!enabled) { cardsView?.updateLinks(null); return; }
    var request = linksRequest = new AbortController(), view = cardsView;
    try {
      var response = await g.fetch('/lessons/links.json', {
        cache: 'no-store', mode: 'same-origin', redirect: 'error', headers: { 'X-Board-Token': boardToken() },
        signal: AbortSignal.any([request.signal, AbortSignal.timeout(15000)])
      });
      var data = response.ok && await response.json();
      if (request.signal.aborted || cardsView !== view) return;
      view.updateLinks(data && data.ok !== false ? data : null);
    } catch (error) {
      if (request.signal.aborted || cardsView !== view) return;
      view.updateLinks(null);
      warn('lesson links', error);
    }
  }
  function refreshMemento() {
    if (!cardsView || state.ui.view !== 'memento' || state.transport !== 'http') return Promise.resolve();
    var epoch = cardsEpoch, read = ++cardsRead, view = cardsView;
    var notice = doc.getElementById('memento-load');
    return g.fetch('/memento/state', { cache: 'no-store' }).then(function (res) {
      if (!res.ok) throw new Error('memento unavailable');
      return res.json();
    }).then(function (value) {
      if (epoch !== cardsEpoch || read !== cardsRead || view !== cardsView) return;
      notice.textContent = '';
      view.update(value);
    }, function () {
      if (epoch !== cardsEpoch || read !== cardsRead || view !== cardsView) return;
      notice.textContent = '지금은 메멘토를 쓸 수 없어요';
    });
  }

  function runHooks(list, arg) {
    for (var i = 0; i < list.length; i++) {
      try { list[i](arg); } catch (e) { fail('hook', e); }
    }
  }

  function glow(model) {
    var next = {}, sessions = model && Array.isArray(model.sessions) ? model.sessions : [];
    var first = !state.glowReady;
    for (var i = 0; i < sessions.length; i++) {
      var s = sessions[i];
      if (!s || typeof s.id !== 'string') continue;
      var j = JSON.stringify(s);
      next[s.id] = j;
      if (!first && sessionJson[s.id] !== j) startGlow(s.id);
    }
    sessionJson = next;
    state.glowReady = true;
    // every render replaces the card elements: re-apply glows still inside their own 900 ms
    for (var id in glowTimers) setFlash(id, true);
  }

  function setFlash(id, on) {
    if (shownSid() === id) {
      var blocks = main.querySelectorAll('[data-block]');
      for (var b = 0; b < blocks.length; b++) blocks[b].classList[on ? 'add' : 'remove']('flash');
    }
    var cards = root.querySelectorAll('[data-card]');
    for (var k = 0; k < cards.length; k++) {
      var el = cards[k];
      if (el.getAttribute('data-card') === id && el.classList) {
        if (on) el.classList.add('flash'); else el.classList.remove('flash');
      }
    }
  }

  function startGlow(id) {
    if (glowTimers[id]) g.clearTimeout(glowTimers[id]);
    glowTimers[id] = g.setTimeout(function () { delete glowTimers[id]; setFlash(id, false); }, GLOW_MS);
  }

  function liveServerUrl(model) {
    var url = model && model.server && model.server.url;
    return typeof url === 'string' && /^http:\/\/(127\.0\.0\.1|localhost):\d+\//.test(url) ? url : '';
  }

  function portMovedFor(url) {
    if (state.transport !== 'http' || !url || !g.location) return false;
    var m = /^(http:\/\/(?:127\.0\.0\.1|localhost):\d+)\//.exec(url);
    var origin = m ? m[1] : '';
    var locOrigin = typeof g.location.origin === 'string' && g.location.origin !== '' && g.location.origin !== 'null'
      ? g.location.origin
      : (g.location.protocol && g.location.host ? g.location.protocol + '//' + g.location.host : '');
    return !!origin && !!locOrigin && locOrigin !== origin;
  }

  function showLink(model) {
    var url = liveServerUrl(model);
    var ok = !!url && (state.transport === 'file' || portMovedFor(url));
    linkEl.hidden = !ok;
    linkEl.setAttribute('style', 'display:' + (ok ? 'block' : 'none') + ';text-align:center;font:13px sans-serif;padding:4px');
    if (ok) {
      linkEl.href = url; linkEl.setAttribute('aria-label', '실시간 보기 열기 → ' + url);
      linkEl.innerHTML = '실시간 보기 열기 ' + (g.BriefIcons ? g.BriefIcons.icon('arrow-right', 'ic-xs') : '') + ' ' + esc(url);
    }
  }

  function syncWorkspace(model) {
    var directionHub = !!(model.flags && model.flags.directionHub === true) ||
      !!(g.BriefDirectionData && g.BriefDirectionData.isReady());
    state.ui.projectBoard = projects || directionHub;
    if (state.ui.projectBoard && directionViews.includes(state.ui.view)) state.ui.peek = false;
  }
  function show(model) {
    var hadProjects = projects;
    projects = !!router && g.BriefView.hasProjects(model);
    syncWorkspace(model);
    if (!projects && hadProjects) {
      router.cancel();
      var routed = state.ui.projectId || state.ui.view === 'project';
      clearProject();
      if (routed || !state.ui.projectBoard) {
        state.ui = g.BriefShell.reduce(state.ui, { type: 'view', key: 'home' });
        if (g.history?.replaceState) g.history.replaceState(null, '', state.transport === 'http' ? '/' : '#');
      }
    }
    if (projects && state.ui.uiGen !== 'ab-hybrid-v1' && (model.projectCatalogue || g.BriefView.projectRows(model, {}).length)) {
      // Mark the in-memory preferences too: storage may be blocked for this entire stream.
      state.ui.uiGen = 'ab-hybrid-v1';
      var loc = g.location;
      var bare = !loc.hash && !loc.search && (state.transport === 'file' || !loc.pathname || loc.pathname === '/');
      if (bare && g.history?.state == null && !userNavigated) {
        Object.assign(state.ui, { view: 'home', active: null, storedOfficeView: false, peek: false });
      }
    }
    if (router) router.applySnapshot(model);
    else state.model = model;
    state.seq = seqOf(model); state.appliedAt = state.now();
    pruneFull();
    state.ui = g.BriefShell.reduce(state.ui, { type: 'known', flags: model.flags,
      ids: (Array.isArray(model.sessions) ? model.sessions : []).filter(function (s) { return s && typeof s.id === 'string'; }).map(function (s) { return s.id; }),
      members: (Array.isArray(model.sessions) ? model.sessions : []).filter(function (s) { return s && typeof s.id === 'string'; }).map(function (s) {
        var at = typeof s.lastActivityAt === 'number' ? s.lastActivityAt : typeof s.lastActivityAt === 'string' ? Date.parse(s.lastActivityAt) : 0;
        return { id: s.id, tabId: typeof s.tabId === 'string' ? s.tabId : '', alive: s.alive === true, at: isFinite(at) ? at : 0 };
      }), now: state.now() });
    g.BriefShell.persist(undefined, state.ui);
    refreshRegistry();
    runHooks(hooks.beforeApply, model);
    render();
    if (router && !routeReady) {
      g.BriefProjectHub.bind(main, { state: state, router: router, delegateRoutes: false, assignee: { token: boardToken() }, onTab: syncHub,
        get publicMode() { return !!(state.model && state.model.publicMode); } });
      router.handleLocation();
      routeReady = true;
    }
    glow(model);
    showLink(model);
    runHooks(hooks.afterApply, model);
  }

  function receive(d) {
    if (!d || typeof d !== 'object' || Array.isArray(d)) return;
    var gen = generationOf(d.gen);
    rememberGeneration(gen);
    var healthy = gen !== null && gen >= generationFloor;
    if (gen !== null && gen < generationFloor) {
      closedNotice = true;
      updateConnectionStatus();
      return; // an older owner must not replace the visible board or trigger a reload
    }
    if (healthy) {
      closedNotice = false;
      updateConnectionStatus();
      var serverGen = generationOf(d.server && d.server.generation);
      var newer = serverGen !== null ? Math.max(gen, serverGen) : gen;
      if (ownGeneration !== null && newer > ownGeneration) {
        var active = doc.activeElement, draft = active && active.getAttribute && active.getAttribute('data-draft');
        var owner = validKey(draft) && findDecision(Number(draft));
        if (owner) generationDraftFocus = { key: draft, where: active.getAttribute('data-where'), sessionId: owner.sessionId };
        pendingGeneration = pendingGeneration === null ? newer : Math.max(pendingGeneration, newer);
        reloadGeneration();
        if (generationDraftFocus) scheduleGenerationDraft();
      }
    }
    var s = seqOf(d);
    if (!state.real) {
      state.real = true;
      show(d);
      return;
    }
    if (s > state.seq && (!state.pending || s > seqOf(state.pending))) {
      state.pending = d;
      consider();
    }
  }

  // Normal streaming applies at most once per APPLY_MIN_MS; busy release takes precedence.
  function consider() {
    reloadGeneration();
    if (!state.pending) { badge.hidden = true; return; }
    if (busy()) { heldForBusy = true; badge.hidden = false; return; }
    if (heldForBusy) { scheduleRelease(); return; }
    var wait = APPLY_MIN_MS - (state.now() - state.appliedAt);
    if (wait > 0) {
      if (!applyTimer) applyTimer = g.setTimeout(function () { applyTimer = null; consider(); }, wait);
      return;
    }
    apply();
  }

  function apply() {
    reloadGeneration();
    if (!state.pending) { badge.hidden = true; return; }
    if (applyTimer) { g.clearTimeout(applyTimer); applyTimer = null; }
    if (releaseTimer) { g.clearTimeout(releaseTimer); releaseTimer = null; }
    heldForBusy = false;
    var m = state.pending;
    state.pending = null;
    badge.hidden = true;
    show(m);
  }

  function inject() {
    var sc = doc.createElement('script');
    sc.src = DATA_URL + '?v=' + (++state.n);
    sc.onload = function () { sc.remove(); };
    sc.onerror = function () {
      sc.remove();
      if (!state.model) { state.model = EMPTY; render(); }
    };
    doc.head.appendChild(sc);
  }

  function setStatus(text) {
    if (!statusEl) return;
    statusEl.hidden = !text;
    statusEl.textContent = text || '';
  }

  function updateConnectionStatus() {
    if (!statusEl) return;
    statusEl.setAttribute('data-state', closedNotice ? 'closed' : '');
    if (closedNotice) setStatus('실시간 상황판이 닫힘 · 최신 세대 대화를 하나 재시작하면 다시 열림');
    else setStatus('');
  }

  function reloadGeneration(allowGenerationDraft) {
    if (pendingGeneration === null || busy(allowGenerationDraft)) return;
    var gen = pendingGeneration;
    pendingGeneration = null;
    if (gen < generationFloor || closedNotice) return;
    var key = 'omo-reloaded-for-' + gen;
    try {
      if (g.sessionStorage.getItem(key) !== null) return;
      var active = doc.activeElement;
      var focus = active === doc.body || (generationDraftFocus && active &&
        active.getAttribute('data-draft') === generationDraftFocus.key &&
        active.getAttribute('data-where') === generationDraftFocus.where) ? generationDraftFocus : null;
      if (!rememberForReload(focus)) return;
      generationDraftFocus = null;
      g.sessionStorage.setItem(key, '1');
      g.location.reload();
    } catch (e) { warn('generation reload flag', e); }
  }

  function connectLive() {
    initAnswers(); // the board server's page: its write token, and what a 403 reload carried over
    if (state.ui.view === 'profiles') openProfiles();
    var loc = g.location;
    var paused = false;
    g.fetch('/data.json', { cache: 'no-store' }).then(function (r) {
      if (!r.ok) throw new Error('data.json HTTP ' + r.status);
      return r.json();
    }).then(guard('data.json', receive)).catch(function (e) { fail('data.json', e); });
    var es = new g.EventSource('/events');
    state.es = es;
    if (direction) es.addEventListener('direction_hub_changed', guard('direction hub', function (ev) {
      direction.onSseChanged(JSON.parse(ev.data));
    }));
    es.addEventListener('lesson_retracted', guard('lesson retracted', function () {
      lessonsView?.refresh();
      if (cardsView) syncCardLinks(true);
    }));
    es.addEventListener('data', guard('sse data', function (ev) {
      var model = JSON.parse(ev.data);
      reconnectErrors = 0;
      paused = false;
      receive(model);
      updateConnectionStatus();
    }));
    es.addEventListener('closing', guard('sse closing', function (ev) {
      var info = JSON.parse(ev.data);
      rememberGeneration(info.installed);
      if (info.reason === 'stale') closedNotice = true;
      updateConnectionStatus();
    }));
    es.addEventListener('paused', guard('sse paused', function () {
      paused = true;
      if (closedNotice) updateConnectionStatus();
      else setStatus('브리핑 꺼짐 - /brief on 으로 켜기');
    }));
    es.onopen = guard('sse open', function () { paused = false; updateConnectionStatus(); });
    es.onerror = guard('sse error', function () {
      if (++reconnectErrors >= 5) closedNotice = true;
      if (closedNotice) updateConnectionStatus();
      else if (!paused) setStatus('실시간 연결 끊김 - 다시 연결 중');
    });
    return loc;
  }

  function copy(text, btn) {
    function done(ok) {
      var use = btn.querySelector('use'), label = btn.querySelector('[data-copy-label]');
      // A text-only button (plan-view.js) has neither child: swap its whole text, keeping the original across repeats.
      var plain = !use && !label;
      if (plain && btn.copyText == null) btn.copyText = btn.textContent;
      if (use) use.setAttribute('href', ok ? '#i-check' : '#i-x');
      if (label) label.textContent = ok ? '복사됨' : '복사 실패';
      if (plain) btn.textContent = ok ? '복사됨' : '복사 실패';
      if (btn.copyTimer) g.clearTimeout(btn.copyTimer);
      btn.copyTimer = g.setTimeout(function () {
        if (use) use.setAttribute('href', '#i-copy');
        if (label) label.textContent = '복사';
        if (plain) { btn.textContent = btn.copyText; btn.copyText = null; }
        btn.copyTimer = null;
      }, 1200);
    }
    function legacy() {
      var active = doc.activeElement;
      var ta = doc.createElement('textarea');
      ta.value = text; ta.setAttribute('readonly', ''); ta.style.position = 'fixed'; ta.style.opacity = '0';
      doc.body.appendChild(ta); ta.select();
      var ok = false;
      try { ok = doc.execCommand('copy'); } catch (e) { ok = false; }
      ta.remove();
      if (active && typeof active.focus === 'function') active.focus({ preventScroll: true });
      done(ok);
    }
    if (g.navigator && g.navigator.clipboard && g.navigator.clipboard.writeText) {
      g.navigator.clipboard.writeText(text).then(function () { done(true); }, legacy);
    } else legacy();
  }

  function goTo(id) {
    var el = doc.getElementById(id);
    if (!el) return;
    el.scrollIntoView({ block: 'start' });
    el.classList.add('flash');
    g.setTimeout(function () { el.classList.remove('flash'); }, 900);
  }

  // The write token of the page the board server serves: the meta tag only that page carries. The name is split on
  // purpose - page.js is inlined into the file page too, and that page must not carry the literal that marks a
  // server-mode page (see test/board-hooks.test.mjs).
  function boardToken() {
    var m = typeof doc.querySelector === 'function' ? doc.querySelector('meta[name="omo-board' + '-token"]') : null;
    var v = m && typeof m.getAttribute === 'function' ? m.getAttribute('content') : null;
    return typeof v === 'string' ? v : '';
  }

  // The profiles rail view keeps its own controller: GET /profiles/state when the view opens and after each apply
  // (never on a timer), plus POST /profiles preview/apply with this page's board token.
  function ensureProfiles() {
    if (!g.BriefProfiles || typeof g.BriefProfiles.createController !== 'function') return null;
    if (!profilesCtl) {
      profilesCtl = g.BriefProfiles.createController({
        fetch: function (url, opts) { return g.fetch(url, opts); },
        token: function () { return boardToken(); },
        onChange: function (snap, reason) {
          state.ui.profilesState = snap;
          if (state.ui.view === 'profiles' && profilesSaveAckPending) return;
          if (reason === 'card-save-start' && state.ui.view === 'profiles' && g.BriefProfiles.acknowledgeCardSave(main, snap)) {
            profilesSaveAckPending = true;
            // The local DOM update must not reuse an identical pre-ACK region.
            delete regionHtml.main;
            // Present the local acknowledgment before the existing full profiles render.
            g.requestAnimationFrame(function () {
              g.requestAnimationFrame(function () {
                profilesSaveAckPending = false;
                if (state.ui.view === 'profiles') {
                  render();
                  // A save refused during the acknowledgment regains focus on the re-rendered button.
                  if (typeof g.BriefProfiles.afterAckRender === 'function') g.BriefProfiles.afterAckRender();
                }
              });
            });
            return;
          }
          render();
        }
      });
    }
    return profilesCtl;
  }
  function openProfiles() {
    var c = ensureProfiles();
    if (!c) { state.ui.profilesState = null; render(); return; }
    if (!state.ui.profilesState) state.ui.profilesState = c.snapshot();
    if (state.ui.live === true) c.load();
  }

  // POST /focus {sessionId}; the result text is kept in state.ui.focus so re-renders keep it.
  function focusTab(sessionId) {
    function set(ok) { state.ui.focus[sessionId] = { ok: ok }; render(); }
    g.fetch('/focus', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Board-Token': boardToken() },
      body: JSON.stringify({ sessionId: sessionId })
    }).then(function (r) { set(!!r.ok); }, function () { set(false); });
  }

  function onClick(ev) {
    if (ev.target.closest('[inert]')) return;
    var button = direction && ev.target.closest('[data-dh-retry],[data-dh-page],[data-dh-filter],button[data-dh-tier],[data-dh-bookmarked],[data-dh-reset],[data-dh-target]');
    if (button && main.contains(button)) return directionClick(button);
    var choice = ev.target.closest('button[data-hub-decision]');
    if (choice && main.contains(choice)) {
      if (!ev.defaultPrevented && !choice.disabled && !choice.hasAttribute('disabled') && !choice.closest('[data-readonly]') &&
          privateBoard(state.model) && answerToken && boardToken() === answerToken) sendHubChoice(choice);
      return;
    }
    var link = ev.target.closest('a[data-board-path],button[data-board-path]');
    if (link) {
      if (!router || !root.contains(link) || ev.defaultPrevented || ev.button !== 0 ||
          ev.altKey || ev.metaKey || ev.ctrlKey || ev.shiftKey) return;
      if (link.tagName === 'A') ev.preventDefault();
      if (link.disabled || link.hasAttribute('disabled') || link.getAttribute('aria-disabled') === 'true') return;
      var route = g.BriefBoardRouter.parseBoardRoute(link.getAttribute('data-board-path'));
      if (route) navigate(route);
      return;
    }
    var t = ev.target.closest('[data-copy],[data-act],[data-goto]');
    if (!t || !root.contains(t)) return;
    if (t.hasAttribute('data-copy')) { copy(t.getAttribute('data-copy'), t); return; }
    if (t.hasAttribute('data-goto')) { ev.preventDefault(); goTo(t.getAttribute('data-goto')); return; }
    var act = t.getAttribute('data-act');
    if (act === 'route-retry') {
      if (retryRoute) navigate(retryRoute);
      else router.handleLocation();
      return;
    }
    if (act === 'route-home') {
      dispatch({ type: 'view', key: 'home' });
      return;
    }
    if (act === 'project-filter') {
      var criterion = t.getAttribute('data-key');
      state.ui.projectFilter = criterion;
      render();
      var selected = main.querySelector('[data-act="project-filter"][aria-pressed="true"]');
      if (selected) selected.focus({ preventScroll: true });
      return;
    }
    if (act === 'project-retry') {
      state.ui.indexError = false;
      router.applySnapshot(state.model);
      render();
      return;
    }
    if (act === 'open-triage') { openTriage(); return; }
    if (act === 'close-triage') { closeTriage(); return; }
    if (act === 'registry-reload') { refreshRegistry(); return; }
    if (act === 'rebind-triage') {
      var row = t.closest('[data-triage]'), triageId = row.getAttribute('data-triage');
      assignProject(sessionById(row.querySelector('[data-triage-field="assignee"]').value),
        row.querySelector('[data-triage-field="project"]').value, triageId);
      return;
    }
    if (act === 'hub-bind') {
      var session = currentSession();
      if (session) assignProject(session, session.projectId);
      return;
    }
    if (act === 'hub-assignee' || act === 'hub-feedback' || act === 'hub-close') {
      hubPane = act === 'hub-close' ? '' : act.slice(4);
      render();
      main.scrollTop = 0;
      var focus = main.querySelector(hubPane === 'feedback' ? '[data-empty], [data-refresh]' : '[data-act="hub-assignee"]');
      if (focus) focus.focus({ preventScroll: true });
      return;
    }
    if (act && act.indexOf('ans-') === 0) { answerClick(act, t); return; }
    if (act === 'sub') {
      open(t.getAttribute('data-sid') || shownSid(), t.getAttribute('data-sub'));
    } else if (act === 'ann-new') {
      var sid = t.getAttribute('data-sid');
      clearAnnotationRequest(sid);
      g.BriefAnnotate.status(sid, null);
      g.BriefAnnotate.decorate();
    } else if (act === 'exp') {
      var k = t.getAttribute('data-key');
      var wasOpen = !!state.ui.expanded[k];
      if (k && k.indexOf('rm-stage:') === 0) {
        // Exclusive sheet behavior for roadmap stages
        Object.keys(state.ui.expanded).forEach(function (ek) {
          if (ek.indexOf('rm-stage:') === 0) delete state.ui.expanded[ek];
        });
        if (!wasOpen) {
          state.ui.expanded[k] = true;
          state.ui.roadmapTab = 'summary';
          state.ui.roadmapSheetReturnKey = k;
        } else {
          state.ui.roadmapSheetReturnKey = null;
        }
      } else {
        state.ui.expanded[k] = !wasOpen;
      }
      render();
    } else if (act === 'rm-sheet-close') {
      var closeReturnKey = state.ui.roadmapSheetReturnKey;
      var closeVanished = state.ui.roadmapSheetVanished;
      Object.keys(state.ui.expanded).forEach(function (ek) {
        if (ek.indexOf('rm-stage:') === 0) delete state.ui.expanded[ek];
      });
      state.ui.roadmapSheetReturnKey = null;
      state.ui.roadmapSheetVanished = false;
      render();
      var cardBtn = null;
      if (closeReturnKey) {
        cardBtn = main.querySelector('[data-act="exp"][data-key="' + closeReturnKey + '"]');
        if (cardBtn && typeof cardBtn.focus === 'function') cardBtn.focus({ preventScroll: true });
      }
      if (closeVanished || !cardBtn || doc.activeElement !== cardBtn) focusRoadmapHeading();
    } else if (act === 'rm-sheet-tab') {
      var selTab = t.getAttribute('data-tab');
      if (selTab === 'summary' || selTab === 'evidence' || selTab === 'history') {
        state.ui.roadmapTab = selTab;
        render();
        var actTabEl = main.querySelector('.rm-sheet-tab[data-tab="' + selTab + '"]');
        if (actTabEl && typeof actTabEl.focus === 'function') actTabEl.focus({ preventScroll: true });
      }
      return;
    } else if (act === 'rm-filter') {
      var fk = t.getAttribute('data-key');
      if (fk === 'all' || fk === 'ready' || fk === 'decisionNeeded' || fk === 'blocked') {
        state.ui.roadmapFilter = fk;
        render();
      }
    } else if (act === 'rm-attn-jump') {
      var attnEl = doc.getElementById('rm-attention');
      if (attnEl && typeof attnEl.scrollIntoView === 'function') {
        var reducedMotion = g.matchMedia && g.matchMedia('(prefers-reduced-motion: reduce)').matches;
        attnEl.scrollIntoView({ behavior: reducedMotion ? 'auto' : 'smooth', block: 'start' });
      }
    } else if (act === 'rm-connected-plans') {
      var selKey = null;
      Object.keys(state.ui.expanded).forEach(function (ek) {
        if (ek.indexOf('rm-stage:') === 0 && state.ui.expanded[ek]) selKey = ek;
      });
      state.ui.roadmapReturnContext = {
        catalogueSelected: state.ui.catalogueSelected || null,
        roadmapSubView: state.ui.roadmapSubView || 'board',
        roadmapSearch: state.ui.roadmapSearch || '',
        roadmapTrack: state.ui.roadmapTrack || 'all',
        roadmapStatus: state.ui.roadmapStatus || 'ready',
        roadmapTab: state.ui.roadmapTab || 'summary',
        selectedStageKey: selKey,
        scrollY: main ? main.scrollTop : 0
      };
      state.ui.roadmapSubView = 'plans';
      render();
      var retBtn = main.querySelector('.rm-return-btn');
      if (retBtn && typeof retBtn.focus === 'function') retBtn.focus();
    } else if (act === 'rm-return-board') {
      var savedCtx = state.ui.roadmapReturnContext;
      state.ui.roadmapSubView = savedCtx && savedCtx.roadmapSubView || 'board';
      if (savedCtx) {
        state.ui.catalogueSelected = savedCtx.catalogueSelected;
        state.ui.roadmapSearch = savedCtx.roadmapSearch;
        state.ui.roadmapTrack = savedCtx.roadmapTrack;
        state.ui.roadmapStatus = savedCtx.roadmapStatus;
        state.ui.roadmapTab = savedCtx.roadmapTab;
        if (savedCtx.selectedStageKey) {
          state.ui.expanded[savedCtx.selectedStageKey] = true;
          state.ui.roadmapSheetReturnKey = savedCtx.selectedStageKey;
        }
      }
      render();
      if (savedCtx && typeof savedCtx.scrollY === 'number' && main) {
        main.scrollTop = savedCtx.scrollY;
      }
      var plansBtn = main.querySelector('.rm-plans-btn');
      if (plansBtn && typeof plansBtn.focus === 'function') plansBtn.focus();
    } else if (act === 'rm-mobile-filter-toggle') {
      var btn = t.closest('[data-act="rm-mobile-filter-toggle"]');
      if (btn) {
        var coll = main.querySelector('#rm-toolbar-collapsible');
        var wasOpen = coll && coll.classList.contains('is-open');
        var nextOpen = !wasOpen;
        state.ui.roadmapFiltersOpen = nextOpen;
        if (coll) coll.classList.toggle('is-open', nextOpen);
        btn.setAttribute('aria-expanded', nextOpen ? 'true' : 'false');
        btn.setAttribute('aria-label', nextOpen ? '검색 및 필터 닫기' : '검색 및 필터 열기');
      }
    } else if (act === 'rm-clear-search') {
      state.ui.roadmapSearch = '';
      render();
      var sInp = doc.getElementById('rm-search');
      if (sInp && typeof sInp.focus === 'function') sInp.focus();
    } else if (act === 'rm-clear-all-filters') {
      state.ui.roadmapSearch = '';
      state.ui.roadmapTrack = 'all';
      render();
      var sInp2 = doc.getElementById('rm-search');
      if (sInp2 && typeof sInp2.focus === 'function') sInp2.focus();
    } else if (act === 'focus') {
      focusTab(t.getAttribute('data-session'));
    } else if (act === 'fold-retry') {
      foldRetry();
    } else if (act === 'office-public') {
      state.ui.publicMode = state.ui.publicMode !== true;
      render();
    }
  }

  // ---- block modules (workers-view.js, alarm.js): FLIP motion around every apply, 1 s elapsed ticker, waiting alarm ----
  function wireBlocks() {
    var W = g.BriefWorkersView, A = g.BriefAlarm;
    if (W) {
      var before = null;
      hooks.beforeApply.push(function () { before = W.measure(root); });
      hooks.afterApply.push(function () { var b = before; before = null; if (b) W.play(root, b); });
      g.setInterval(guard('tick', function () { W.tick(root, Date.now()); }), 1000);
    }
    if (A) {
      hooks.afterApply.push(function (model) {
        // origin and storage come from the page itself (location / localStorage); the first call only marks what is already waiting
        A.update(model && Array.isArray(model.waiting) ? model.waiting : []);
      });
    }
  }

  // ---- board answers (server page only) ---------------------------------------------------------------------------
  // The page the board server serves carries its per-process write token in a meta tag (the file page, data.js and the SSE
  // model never do). With it the decision cards get A/B/C buttons and a reply box (view.js, ui.live) and every send is one
  // same-origin POST /answer {id, sessionId, option|text} with the token header. Per-decision state, kept across the full
  // re-render: state.ui.answers[id] = {open, draft, confirm: {option}|{text}|null, phase: ''|'sending'|'sent'|'closed', error,
  // sentOption: the option of the send, '' for a reply}. A report's 이걸로 고르기 (data-dec) uses the same state and confirm row,
  // in place on the report (convo-view.js).
  // The shown conversation and its sub-tab are independent of the active board key and decision classification.
  // A 200 only means the answer is stored: 전달됨 comes from the next view model (render.mjs delivery text), never from here.
  var REPLY_MAX = 500; // = view.js maxlength; <= 500 UTF-16 units is always within the server's 500 code points
  var POST_TIMEOUT_MS = 15000; // over the server's own bounds (2 s body read, 10 s write: it answers 408/504 first)
  var RELOAD_KEY = 'omo-briefing.answer403'; // sessionStorage: one automatic reload per 403, plus the reply drafts it carries
  var ANSWER_TEXT = {
    closed: '이미 답했거나 닫힌 결정',
    held: '보류한 결정이에요 - 다시 열기를 누른 뒤 답하세요',
    noText: '이 대화는 답글을 못 받아요 - 선택지로 답하세요',
    reopen: '상황판을 다시 열어 주세요',
    paused: '상황판이 꺼져 있어요',
    network: '보내지 못했어요 - 다시 눌러 주세요',
    busy: '다른 답을 처리하는 중이에요 - 잠시 뒤 다시 눌러 주세요',
    slow: '응답이 늦어요 - 잠시 뒤 카드를 확인하고 필요하면 다시 눌러 주세요',
    gone: '이 결정을 찾을 수 없어요 - 페이지를 새로 고쳐 주세요',
    empty: '답글을 먼저 써 주세요',
    failed: '보내지 못했어요'
  };
  var answerToken = '';
  var reloadedFor403 = false;
  var postBusy = null; // the board POST in flight (with any queued behind it), null when idle

  function warn(where, e) {
    if (g.console && g.console.error) g.console.error('[omo-briefing] ' + where, e);
  }

  function initAnswers() {
    answerToken = boardToken();
    state.ui.live = answerToken !== '';
    if (state.ui.live) restoreAfterReload();
  }

  function sendHubChoice(button) {
    var d = button.dataset, article = button.closest('article'), body;
    // Report answers are revision-bound writes. Never resend through the legacy session endpoint.
    if (d.endpoint === '/board/decision') {
      body = { requestId: g.crypto.randomUUID(), reportId: d.reportId, expectedReportRev: Number(d.expectedReportRev),
        decisionRef: d.decisionRef, answer: { option: d.choice } };
    } else if (d.endpoint === '/answer' && !d.reportId) {
      body = { id: Number(d.id), sessionId: d.sessionId, option: d.choice };
    } else return;
    var choices = article.querySelectorAll('[data-hub-decision]');
    choices.forEach(function (b) { b.disabled = true; });
    var status = article.querySelector('[role="status"]');
    if (!status) {
      status = doc.createElement('p');
      status.setAttribute('role', 'status');
      article.appendChild(status);
    }
    status.textContent = '답변을 보내는 중입니다.';
    postJson(d.endpoint, body).then(guard('hub decision', function (res) {
      if (!main.contains(article)) return;
      if (res.status === 200 && res.json?.ok) status.textContent = '답변을 저장했습니다.';
      else if (res.status === 409) status.textContent = '결정이 변경되었습니다. 최신 내용을 확인하세요.';
      else {
        status.textContent = res.status === 403 ? '답변할 권한이 없습니다.' : ANSWER_TEXT.network;
        choices.forEach(function (b) { b.disabled = false; });
      }
    }));
  }

  function validKey(k) { return typeof k === 'string' && /^[1-9]\d{0,14}$/.test(k); }

  function answerState(key) {
    var all = state.ui.answers || (state.ui.answers = Object.create(null));
    if (!Object.prototype.hasOwnProperty.call(all, key)) all[key] = { open: false, draft: '', confirm: null, phase: '', error: '' };
    return all[key];
  }

  function findDecision(id) {
    var list = state.model && Array.isArray(state.model.sessions) ? state.model.sessions : [];
    for (var i = 0; i < list.length; i++) {
      var s = list[i], ds = s && Array.isArray(s.decisions) ? s.decisions : [];
      for (var j = 0; j < ds.length; j++) {
        if (ds[j] && ds[j].id === id) return { d: ds[j], owner: s, sessionId: typeof ds[j].sessionId === 'string' && ds[j].sessionId ? ds[j].sessionId : String(s.id), card: String(s.id) };
      }
    }
    return null;
  }

  function answerClick(act, t) {
    var key = t.getAttribute('data-id') || t.getAttribute('data-dec');
    if (!answerToken || !validKey(key)) return;
    var a = answerState(key);
    // 보류 asks first everywhere (the same confirm row as an answer, C-HOLD 5); 보류 in the row and 다시 열기 post at once
    if (act === 'ans-hold' && a.phase === '') {
      a.confirm = { hold: true };
      a.open = false;
      a.error = '';
      render();
      return;
    }
    if (act === 'ans-send' && a.phase === '' && a.confirm && a.confirm.hold === true) act = 'ans-hold-go';
    if (act === 'ans-hold-go' || act === 'ans-reopen') {
      if (a.phase === 'sending') return;
      var found = findDecision(Number(key));
      if (!found) return;
      var action = act === 'ans-hold-go' ? 'hold' : 'reopen';
      a.phase = 'sending';
      a.error = '';
      render();
      postJson('/answer', { id: Number(key), sessionId: found.sessionId, action: action }).then(guard('decision action', function (res) {
        a.phase = '';
        if (res.status === 200 && res.json && res.json.ok) {
          found.d.held = action === 'hold' ? { at: state.now() } : null;
          found.d.closed = action === 'hold';
          a.confirm = null;
        } else {
          a.error = answerFailure(res.status, res.json && res.json.code).text;
          a.confirm = null;
        }
        render();
      }));
      return;
    }
    if (a.phase === 'sending' || a.phase === 'sent' || a.phase === 'closed') return; // one send per decision, never a second POST
    if (act === 'ans-pick') {
      var opt = t.getAttribute('data-opt');
      if (opt !== 'A' && opt !== 'B' && opt !== 'C') return;
      a.confirm = { option: opt };
      a.error = '';
    } else if (act === 'ans-reply') {
      a.open = !a.open;
      a.confirm = null;
      a.error = '';
    } else if (act === 'ans-fields') {
      var foundFields = findDecision(Number(key));
      if (!foundFields || !Array.isArray(foundFields.d.fields)) return;
      var checked = fieldValues(foundFields.d.fields, a.values || {});
      a.fieldErrors = checked.errors;
      a.confirm = Object.keys(checked.errors).length ? null : { values: checked.values,
        labels: foundFields.d.fields.map(function (f) { return { id: f.id, label: f.label }; }) };
      a.error = '';
    } else if (act === 'ans-text') {
      var text = a.draft.trim();
      if (text) { a.confirm = { text: text }; a.error = ''; } else a.error = ANSWER_TEXT.empty;
    } else if (act === 'ans-cancel') {
      a.confirm = null;
    } else if (act === 'ans-send') {
      sendAnswer(key, a);
      return;
    } else return;
    render();
    if (act === 'ans-reply' && a.open) focusDraft(key, t.getAttribute('data-where'));
  }

  // the reply box that was just opened, in the same place (decision card or plan row) as the button
  function focusDraft(key, where) {
    var list = root.querySelectorAll('textarea[data-draft="' + key + '"]');
    for (var i = 0; i < list.length; i++) {
      if (list[i].getAttribute('data-where') === where && typeof list[i].focus === 'function') { list[i].focus(); return; }
    }
  }

  // typing never re-renders (that would drop the focus): the draft goes to the state, the counter is set in place
  function onInput(ev) {
    var t = ev && ev.target;
    if (t?.hasAttribute?.('data-dh-search')) return searchDirection(t.value);
    if (t?.hasAttribute?.('data-dh-draft')) {
      var id = t.getAttribute('data-dh-draft');
      if (t.value) drafts.set(id, t.value);
      else drafts.delete(id);
      return;
    }
    if (t && t.getAttribute && t.getAttribute('data-act') === 'rm-search') {
      state.ui.roadmapSearch = String(t.value || '');
      render();
      return;
    }
    var field = t && t.getAttribute && t.getAttribute('data-field');
    if (field) {
      var fieldKey = t.getAttribute('data-id');
      if (!validKey(fieldKey)) return;
      var fieldAnswer = answerState(fieldKey);
      if (fieldAnswer.phase) return;
      var fieldDecision = findDecision(Number(fieldKey));
      if (!fieldDecision || !Array.isArray(fieldDecision.d.fields) || !fieldDecision.d.fields.some(function (f) { return f.id === field; })) return;
      var draftValues = fieldAnswer.values || (fieldAnswer.values = Object.create(null));
      draftValues[field] = String(t.value == null ? '' : t.value);
      var wasConfirmed = !!fieldAnswer.confirm;
      fieldAnswer.confirm = null;
      fieldAnswer.error = '';
      if (wasConfirmed || fieldAnswer.fieldErrors) fieldAnswer.fieldErrors = fieldValues(fieldDecision.d.fields, draftValues).errors;
      render(); // region() preserves this exact field/radio value and the text selection, never Send.
      return;
    }
    var key = t && typeof t.getAttribute === 'function' ? t.getAttribute('data-draft') : null;
    if (!validKey(key)) return;
    var a = answerState(key);
    a.draft = String(t.value == null ? '' : t.value).slice(0, REPLY_MAX);
    if (pendingGeneration !== null && generationDraftFocus && key === generationDraftFocus.key) {
      scheduleGenerationDraft();
    }
    var box = typeof t.closest === 'function' ? t.closest('.ans-reply') : null;
    var count = box ? box.querySelector('.ans-count') : null;
    if (count) count.textContent = a.draft.length + '/' + REPLY_MAX;
  }

  function fieldValues(fields, draft) {
    var values = Object.create(null), errors = Object.create(null);
    fields.forEach(function (f) {
      var raw = Object.prototype.hasOwnProperty.call(draft, f.id) ? draft[f.id] : '';
      var value = String(raw);
      if (f.kind === 'number') {
        value = value.trim() === '' ? NaN : Number(value);
        if (!isFinite(value)) errors[f.id] = '숫자를 입력해 주세요';
        else if (value < f.min || value > f.max) errors[f.id] = f.min + '..' + f.max + ' 범위로 입력해 주세요';
        else {
          var q = (value - f.min) / f.step;
          if (isFinite(q) && Math.abs(q - Math.round(q)) > Math.min(1e-7, Number.EPSILON * Math.max(1, Math.abs(q)) * 4))
            errors[f.id] = f.min + '부터 ' + f.step + ' 간격으로 입력해 주세요';
        }
      } else if (f.kind === 'text') {
        if (!value.trim() || Array.from(value).length > f.maxLen) errors[f.id] = '1..' + f.maxLen + '자로 입력해 주세요';
      } else if (f.options.indexOf(value) < 0) errors[f.id] = '선택지 중 하나를 골라 주세요';
      values[f.id] = value;
    });
    return { values: values, errors: errors };
  }

  function sendAnswer(key, a) {
    var c = a.confirm;
    if (!c) return;
    var found = findDecision(Number(key));
    if (!found || found.d.answered === true || found.d.closed === true) {
      // the current model already says it cannot be answered: no POST
      if (found) a.phase = 'closed';
      a.error = found ? ANSWER_TEXT.closed : ANSWER_TEXT.gone;
      a.confirm = null;
      render();
      return;
    }
    var body = { id: Number(key), sessionId: found.sessionId };
    if (c.values) body.values = c.values;
    else if (typeof c.option === 'string') body.option = c.option; else body.text = c.text;
    a.sentOption = typeof c.option === 'string' ? c.option : '';
    a.phase = 'sending';
    a.error = '';
    render();
    postJson('/answer', body).then(guard('answer reply', function (res) { answerReply(key, res); }));
  }

  // One board POST at a time from this page (the server runs one write at a time and answers 429 to a second one): sent at
  // once when idle, else after the one in flight. Resolves {status, json}; status 0 = no answer (network error, or none
  // within POST_TIMEOUT_MS). Never rejects.
  function postJson(path, body) {
    var next = postBusy ? postBusy.then(function () { return postOnce(path, body); }) : postOnce(path, body);
    postBusy = next;
    next.then(function () { if (postBusy === next) postBusy = null; });
    return next;
  }

  function postOnce(path, body) {
    var ctl = typeof g.AbortController === 'function' ? new g.AbortController() : null;
    var timer = ctl ? g.setTimeout(function () { ctl.abort(); }, POST_TIMEOUT_MS) : null;
    var opts = { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Board-Token': answerToken }, body: JSON.stringify(body) };
    if (ctl) opts.signal = ctl.signal;
    var sent;
    try { sent = g.fetch(path, opts); } catch (e) { sent = Promise.reject(e); }
    return sent.then(function (r) {
      return r.json().then(function (j) { return { status: r.status, json: j }; }, function () { return { status: r.status, json: null }; });
    }).then(null, function (e) {
      warn('POST ' + path, e);
      return { status: 0, json: null };
    }).then(function (res) {
      if (timer) g.clearTimeout(timer);
      return res;
    });
  }

  function answerReply(key, res) {
    var a = answerState(key);
    var code = res.json && typeof res.json.code === 'string' ? res.json.code : '';
    if (res.status === 200 && res.json && res.json.ok === true) {
      reloadedFor403 = false;
      a.phase = 'sent';
      a.confirm = null;
      a.error = '';
      a.draft = '';
      a.open = false;
    } else if (res.status === 400 && code === 'BAD_VALUES') {
      a.phase = '';
      a.confirm = null;
      a.fieldErrors = res.json.fieldErrors || {};
      a.error = '입력 값을 확인해 주세요';
    } else if (res.status === 403 && !reloadedFor403 && rememberForReload()) {
      reloadedFor403 = true;
      g.location.reload(); // the board moved to another process (new token): the reloaded page carries the new one
      return;
    } else {
      var f = res.status === 403 ? { text: ANSWER_TEXT.reopen } : answerFailure(res.status, code);
      a.phase = f.phase || '';
      a.error = f.text;
      if (!f.retry) a.confirm = null;
    }
    render();
  }

  // HTTP refusal -> card text. phase 'closed' = this decision can no longer be answered here (no buttons, no second POST);
  // retry = the confirm row stays, so one more press sends again.
  function answerFailure(status, code) {
    if (status === 409 && (code === 'ANSWERED' || code === 'CLOSED')) return { phase: 'closed', text: ANSWER_TEXT.closed };
    if (status === 409 && code === 'HELD') return { text: ANSWER_TEXT.held };
    if (status === 409 && code === 'NO_TEXT_SUPPORT') return { text: ANSWER_TEXT.noText };
    if (status === 404 || (status === 409 && code === 'SESSION_MISMATCH')) return { phase: 'closed', text: ANSWER_TEXT.gone };
    if (status === 503) return { text: ANSWER_TEXT.paused, retry: true };
    if (status === 429) return { text: ANSWER_TEXT.busy, retry: true };
    if (status === 408 || status === 504) return { text: ANSWER_TEXT.slow, retry: true };
    if (status === 0) return { text: ANSWER_TEXT.network, retry: true };
    if (status === 413) return { text: '너무 길어요 - 주석을 나눠 보내세요', retry: true };
    return { text: ANSWER_TEXT.failed + ' (' + status + (code ? ' ' + code : '') + ') - 다시 눌러 주세요', retry: true };
  }

  // An annotation request is immutable until stored successfully or explicitly replaced. Retrying uses the same
  // canonical text and UUID, including after a token/generation reload; never resend on startup.
  var annotationRequests = Object.create(null), annotationUnsupported = Object.create(null), annotationSent = Object.create(null);
  var ANN_REQUEST_KEY = 'omo-briefing.annotation.';
  function annotationContext() {
    var s = currentSession();
    if (!s) return null;
    return { session: s, sub: state.ui.sub[s.id] || 'ov', expanded: state.ui.expanded,
      mode: state.ui.live && !annotationUnsupported[s.id] && Array.isArray(s.answerKinds) && s.answerKinds.indexOf('annotation') >= 0 ? 'live' : 'file' };
  }
  function annotationRequest(sid) {
    if (Object.prototype.hasOwnProperty.call(annotationRequests, sid)) return annotationRequests[sid];
    var r = null;
    try {
      var raw = g.sessionStorage && g.sessionStorage.getItem(ANN_REQUEST_KEY + sid);
      if (raw) {
        var saved = JSON.parse(raw);
        if (saved && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(saved.requestId) && typeof saved.text === 'string') r = saved;
      }
    } catch (e) { warn('annotation reload request', e); }
    annotationRequests[sid] = r;
    return r;
  }
  function clearAnnotationRequest(sid) {
    annotationRequests[sid] = null;
    try { if (g.sessionStorage) g.sessionStorage.removeItem(ANN_REQUEST_KEY + sid); }
    catch (e) { warn('annotation reload request', e); }
  }
  function sendAnnotation(s, text, o) {
    var sid = s.id, A = g.BriefAnnotate, keep = !!o && o.keepTray === true;
    if (!state.ui.live || !Array.isArray(s.answerKinds) || s.answerKinds.indexOf('annotation') < 0) return;
    if (A.sending(sid)) return;
    var r = annotationRequest(sid);
    var conflict = '같은 묶음이 이미 다른 내용으로 보내졌어요 - 새로 보내기';
    if (r && r.text !== text) { A.status(sid, { text: conflict, conflict: true }); return; }
    if (!r) {
      r = { requestId: g.crypto.randomUUID(), text: text };
      annotationRequests[sid] = r;
    }
    try { if (g.sessionStorage) g.sessionStorage.setItem(ANN_REQUEST_KEY + sid, JSON.stringify(r)); }
    catch (e) { warn('annotation reload request', e); }
    delete annotationSent[sid];
    A.status(sid, { text: '보내는 중…', sending: true });
    postJson('/answer', { kind: 'annotation', sessionId: sid, requestId: r.requestId, text: r.text }).then(guard('annotation reply', function (res) {
      var code = res.json && res.json.code;
      if (res.status === 200 && res.json && res.json.ok === true) {
        reloadedFor403 = false;
        A.status(sid, null);
        if (!keep) A.clear(sid);
        clearAnnotationRequest(sid);
        annotationSent[sid] = res.json.key;
        A.status(sid, { text: '보냄 · 전달 상태 기다리는 중…', ok: true });
        state.ui.expanded['cv:' + sid + ':notes'] = true;
        if (!keep && shownSid() === sid) open(sid, 'ov');
      } else if (res.status === 403 && !reloadedFor403 && rememberForReload()) {
        A.status(sid, null);
        reloadedFor403 = true;
        g.location.reload();
      } else if (res.status === 409 && code === 'NO_ANNOTATION_SUPPORT') {
        annotationUnsupported[sid] = true;
        A.status(sid, { text: '이 대화는 아직 주석을 못 받아요 - Markdown 복사로 붙여넣기', copy: true });
      } else if (res.status === 409 && code === 'REQUEST_ID_CONFLICT') {
        A.status(sid, { text: conflict, conflict: true });
      } else {
        A.status(sid, { text: res.status === 403 ? ANSWER_TEXT.reopen : answerFailure(res.status, code).text });
      }
    }));
  }

  // The reload flag and every unsent reply draft ride over the reload in sessionStorage. Without storage there is no
  // automatic reload at all, since it could not be limited to one.
  function rememberForReload(focus) {
    var drafts = {};
    var all = state.ui.answers || {};
    for (var k in all) if (Object.prototype.hasOwnProperty.call(all, k) && all[k] && all[k].draft) drafts[k] = all[k].draft;
    try {
      g.sessionStorage.setItem(RELOAD_KEY, JSON.stringify({ drafts: drafts, focus: focus || null }));
      return true;
    } catch (e) {
      warn('answer reload flag', e);
      return false;
    }
  }

  function restoreAfterReload() {
    var raw;
    try {
      var store = g.sessionStorage;
      if (!store) return; // nothing can have been saved
      raw = store.getItem(RELOAD_KEY);
      if (raw !== null) store.removeItem(RELOAD_KEY);
    } catch (e) {
      warn('answer reload flag', e);
      return;
    }
    if (typeof raw !== 'string') return;
    reloadedFor403 = true;
    var saved = null;
    try { saved = JSON.parse(raw); } catch (e) { warn('answer reload drafts', e); }
    var drafts = saved && typeof saved === 'object' && saved.drafts && typeof saved.drafts === 'object' ? saved.drafts : {};
    if (saved && saved.focus && validKey(saved.focus.key) && typeof saved.focus.where === 'string' && typeof saved.focus.sessionId === 'string') {
      reloadDraftFocus = saved.focus;
      answerState(saved.focus.key).open = true;
    }
    for (var k in drafts) {
      if (Object.prototype.hasOwnProperty.call(drafts, k) && validKey(k) && typeof drafts[k] === 'string' && drafts[k]) {
        var a = answerState(k);
        a.draft = drafts[k].slice(0, REPLY_MAX);
        a.open = true;
      }
    }
  }

  g.__briefData = receive;
  g.BriefPage = {
    receive: receive, apply: apply, render: render, open: open, state: state, hooks: hooks,
    busy: busy, transport: function () { return state.transport; },
    captureAnchor: captureAnchor, restoreAnchor: restoreAnchor
  };
  g.BriefPage.answerText = ANSWER_TEXT;

  function start() {
    ensureRoot();
    installFolded();
    wireBlocks();
    var loc = g.location;
    var http = !!(loc && /^https?:$/.test(loc.protocol) && g.EventSource && g.fetch);
    state.transport = http ? 'http' : 'file';
    state.ui.live = http && !!boardToken();
    direction?.onBootstrap(bootstrapDirection);
    g.addEventListener('focus', guard('memento focus', refreshMemento));
    doc.addEventListener('visibilitychange', guard('visible', function () {
      if (doc.visibilityState === 'visible') refreshMemento();
      if (g.BriefOfficeView) g.BriefOfficeView.visibility();
    }));
    if (!state.model) render();
    if (http) { connectLive(); return; }
    inject();
    g.setInterval(function () { if (doc.visibilityState === 'visible') inject(); }, POLL_MS);
  }
  if (doc.readyState === 'loading') doc.addEventListener('DOMContentLoaded', guard('start', start));
  else guard('start', start)();
})(typeof globalThis !== 'undefined' ? globalThis : this);
