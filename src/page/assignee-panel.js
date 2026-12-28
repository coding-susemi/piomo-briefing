/* omo-briefing Project Hub assignee panel: classic script (file:// safe, strict CSP).
 * Migrates Office capabilities (open convo, lead status/step/next + memo, worker context + subtab
 * + lead-only worker memo, decision answerBox + hold/reopen + ask-bridge, public/file privacy,
 * and anonymous 3-field telemetry) into globalThis.BriefAssigneePanel.
 * allow: SIZE_OK — W2b Task 6 file fence permits one classic script (assignee-panel.js). */
(function (g) {
  'use strict';
  var doc = g.document;
  var ACTIONS = { open_convo: 1, lead_memo: 1, worker_memo: 1, answer: 1, hold: 1, reopen: 1, toggle_office: 1 };
  var SOURCES = { office: 1, hub: 1, assignee_panel: 1, settings: 1 };
  var OUTCOMES = { success: 1, error: 1, blocked: 1, cancelled: 1 };
  var WORKER_WORD = {
    running: ['일함', 'run'], waiting: ['대기', 'rest'], done: ['끝남', 'rest'],
    cancelled: ['끝남', 'rest'], error: ['오류', 'err'], lost: ['오류', 'err']
  };
  var KIT_TAGS = {
    div: 1, p: 1, span: 1, b: 1, q: 1, button: 1, textarea: 1, label: 1,
    input: 1, fieldset: 1, legend: 1, select: 1, option: 1, svg: 0, use: 0
  };
  var KIT_ATTRS = /^(?:class|role|type|id|name|value|for|rows|maxlength|min|max|step|inputmode|placeholder|checked|selected|focusable|aria-[a-z]+|data-(?:ans|act|opt|id|where|draft|field))$/;
  var ENTITY = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
  var SVG_NS = 'http://www.w3.org/2000/svg';
  var DEFAULT_MAX_TEXT = 2000;

  var views = new WeakMap();
  var mounted = [];
  var drafts = Object.create(null);
  var sent = Object.create(null);
  var panelSeq = 0;

  function obj(v) { return typeof v === 'object' && v !== null && !Array.isArray(v); }
  function arr(v) { return Array.isArray(v) ? v : []; }
  function has(o, k) { return !!o && Object.prototype.hasOwnProperty.call(o, k); }
  function str(v) { return typeof v === 'string' ? v : typeof v === 'number' && isFinite(v) ? String(v) : ''; }
  function num(v) { return typeof v === 'number' && isFinite(v); }
  function posId(v) { return num(v) && v >= 1 && Math.floor(v) === v; }
  function validKey(k) { return typeof k === 'string' && /^[1-9]\d{0,14}$/.test(k); }

  function setAttr(n, k, val) {
    if (val === null || val === undefined || val === false) { if (n.hasAttribute(k)) n.removeAttribute(k); return; }
    var s = val === true ? '' : String(val);
    if (n.getAttribute(k) !== s) n.setAttribute(k, s);
  }
  function setHidden(n, flag) {
    var on = !!flag;
    n.hidden = on;
    setAttr(n, 'hidden', on ? '' : null);
  }
  function setDisabled(n, flag) {
    var on = !!flag;
    n.disabled = on;
    setAttr(n, 'disabled', on ? '' : null);
  }
  function el(tag, attrs, parent) {
    var n = doc.createElement(tag);
    if (attrs) for (var k in attrs) if (has(attrs, k)) setAttr(n, k, attrs[k]);
    if (parent) parent.appendChild(n);
    return n;
  }
  function svgEl(tag, attrs, parent) {
    var n = doc.createElementNS(SVG_NS, tag);
    if (attrs) for (var k in attrs) if (has(attrs, k)) setAttr(n, k, attrs[k]);
    if (parent) parent.appendChild(n);
    return n;
  }
  function h(tag, cls, parent) {
    return el(tag, cls ? { class: cls } : null, parent);
  }
  function hText(tag, cls, text) {
    var n = el(tag, cls ? { class: cls } : null, null);
    n.textContent = str(text);
    return n;
  }
  function txt(n, s) { var v = str(s); if (n.textContent !== v) n.textContent = v; }
  function drop(n) { if (n && n.parentNode) n.parentNode.removeChild(n); }
  function unesc(t) {
    return t.replace(/&(?:([a-z]+)|#(\d+)|#x([0-9a-f]+));/gi, function (all, name, dec, hex) {
      return name ? (has(ENTITY, name) ? ENTITY[name] : all) : String.fromCodePoint(dec ? Number(dec) : parseInt(hex, 16));
    });
  }

  function boardToken(opts) {
    if (opts && typeof opts.token === 'string') return opts.token;
    var m = doc && typeof doc.querySelector === 'function' ? doc.querySelector('meta[name="omo-board-token"]') : null;
    return m ? str(m.getAttribute('content')).trim() : '';
  }

  function validTelemetryEvent(ev) {
    if (!obj(ev)) return false;
    var keys = typeof Reflect === 'object' && Reflect.ownKeys ? Reflect.ownKeys(ev) : Object.keys(ev);
    if (keys.length !== 3) return false;
    return has(ev, 'action') && has(ev, 'source') && has(ev, 'outcome')
      && typeof ev.action === 'string' && typeof ev.source === 'string' && typeof ev.outcome === 'string'
      && has(ACTIONS, ev.action) && has(SOURCES, ev.source) && has(OUTCOMES, ev.outcome);
  }

  function telemetry(ev, opts) {
    if (!validTelemetryEvent(ev)) return false;
    var o = obj(opts) ? opts : {};
    if (o.publicMode === true) return false;
    if ((g.location && g.location.protocol === 'file:') || o.protocol === 'file:') return false;
    var token = boardToken(o);
    var fetchFn = typeof o.fetch === 'function' ? o.fetch : (typeof g.fetch === 'function' ? g.fetch : null);
    if (!token || !fetchFn) return false;
    var payload = { action: ev.action, source: ev.source, outcome: ev.outcome };
    try {
      var req = fetchFn('/telemetry/office', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Board-Token': token },
        body: JSON.stringify(payload),
        keepalive: true
      });
      if (req && typeof req.then === 'function') req.then(null, function () {});
      return true;
    } catch (e) {
      return false;
    }
  }

  function leadWord(s) {
    var k = str(s.statusKey) || str(s.status);
    if (k === 'done' || k === 'done_no_evidence') return ['끝남', 'rest'];
    if (k === 'needs_decision' || k === 'blocked' || obj(s.openQuestion)) return ['입력 기다림', 'wait'];
    return s.alive === true ? ['일함', 'run'] : ['대기', 'rest'];
  }

  function workerRole(w) {
    return str(w.kind).replace(/^omo-native-/, '') || str(w.name) || '작업자';
  }

  function workerDisplayName(w, role) {
    var nm = str(w.name);
    return nm && nm !== role ? nm : '';
  }

  function sessionOf(vm, sid) {
    var list = arr(vm && vm.sessions).filter(obj);
    if (sid) {
      for (var i = 0; i < list.length; i++) if (str(list[i].id) === sid) return list[i];
      return null;
    }
    return list[0] || null;
  }

  function findDecision(s, id) {
    var ds = arr(s && s.decisions);
    for (var i = 0; i < ds.length; i++) if (obj(ds[i]) && ds[i].id === id) return ds[i];
    return null;
  }

  function isOpenDecision(d) {
    return !!d && !d.answered && !d.closed && !d.held;
  }

  function buildModel(vm, ui, target) {
    var t = obj(target) ? target : { sid: str(target), workerId: '' };
    var s = sessionOf(vm, str(t.sid));
    var workerId = str(t.workerId);
    if (!s) return null;
    var u = obj(ui) ? ui : {};
    var pub = u.publicMode === true || t.publicMode === true;
    var isFile = t.protocol === 'file:' || !!(g.location && g.location.protocol === 'file:');
    var live = u.live === true && !pub && !isFile;
    var auto = obj(s.auto) ? s.auto : {};
    var workers = arr(obj(s.live) && s.live.workers).filter(obj).map(function (w) {
      var role = workerRole(w);
      var wd = has(WORKER_WORD, w.state) ? WORKER_WORD[w.state] : WORKER_WORD.waiting;
      return {
        id: str(w.id), role: role, name: workerDisplayName(w, role),
        state: wd[0], tone: wd[1], step: pub ? '' : str(w.step)
      };
    });
    var chosen = null;
    if (workerId && workerId !== 'lead') {
      for (var i = 0; i < workers.length; i++) if (workers[i].id === workerId) { chosen = workers[i]; break; }
    }
    var lead = !chosen;
    var lw = leadWord(s);
    var decisions = arr(s.decisions).filter(function (x) { return obj(x) && posId(x.id); });
    var answers = obj(u.answers) ? u.answers : {};
    var asks = !lead || !live ? [] : decisions.filter(function (x) {
      var a = has(answers, String(x.id)) && obj(answers[String(x.id)]) ? answers[String(x.id)] : null;
      return isOpenDecision(x) || (!!a && (obj(a.confirm) || a.phase === 'sending' || a.phase === 'closed' || (a.phase === 'sent' && !obj(x.receipt))));
    }).map(function (x) { return x.id; }).sort(function (a, b) { return a - b; });
    var held = !lead || pub ? [] : decisions.filter(function (x) { return !!x.held && !x.answered; }).sort(function (a, b) { return a.id - b.id; });
    var oq = lead && obj(s.openQuestion) ? {
      question: pub ? '' : str(s.openQuestion.question),
      builtin: s.openQuestion.builtin === true
    } : null;
    var canNote = live && arr(s.answerKinds).indexOf('annotation') >= 0;
    return {
      sid: str(s.id), title: str(s.title), lead: lead, pub: pub, live: live,
      workerId: chosen ? chosen.id : 'lead',
      role: lead ? '리더' : chosen.role,
      name: lead ? '' : chosen.name,
      state: lead ? lw[0] : chosen.state,
      tone: lead ? lw[1] : chosen.tone,
      step: pub ? '' : (lead ? str(auto.todoCurrent) : chosen.step),
      headline: pub ? '' : (lead ? str(s.headline) : ''),
      next: pub ? '' : (lead ? str(s.next) : ''),
      todo: lead && num(auto.todoDone) && num(auto.todoTotal) ? auto.todoDone + '/' + auto.todoTotal : '',
      openCount: decisions.filter(isOpenDecision).length,
      heldCount: decisions.filter(function (x) { return !!x.held && !x.answered; }).length,
      workers: workers, asks: asks, held: held, openQuestion: oq,
      note: canNote, sub: lead ? '' : 'wk'
    };
  }

  function parseKit(html) {
    var top = { kids: [] }, stack = [top];
    var re = /<(\/?)([a-z]+)((?:\s+[a-z-]+(?:="[^"]*")?)*)\s*>|([^<]+)/g, m, end = 0;
    var bad = function (why) { throw new Error('assignee answer box: ' + why); };
    while ((m = re.exec(html))) {
      if (m.index !== end) bad('stray markup');
      end = re.lastIndex;
      var at = stack[stack.length - 1], tag = m[2];
      if (m[4] !== undefined) { at.kids.push({ text: unesc(m[4]) }); continue; }
      if (m[1]) { if (stack.length < 2 || stack.pop().tag !== tag) bad('unbalanced </' + tag + '>'); continue; }
      if (!has(KIT_TAGS, tag)) bad('<' + tag + '> is not allowed');
      var node = { tag: tag, attrs: [], kids: [] };
      m[3].replace(/([a-z-]+)(?:="([^"]*)")?/g, function (_all, k, val) {
        if (!(tag === 'use' && k === 'href') && !KIT_ATTRS.test(k)) bad(k + ' is not allowed');
        node.attrs.push([k, unesc(val || '')]);
        return '';
      });
      at.kids.push(node);
      if (tag !== 'input') stack.push(node);
    }
    if (stack.length !== 1 || end !== html.length) bad('unbalanced');
    return top.kids;
  }

  function glyph(svg, attrs) {
    var ref = attrs.length === 1 && attrs[0][0] === 'href' ? attrs[0][1] : '';
    var sym = /^#i-[a-z0-9-]+$/.test(ref) ? doc.getElementById(ref.slice(1)) : null;
    if (!sym || sym.parentNode !== doc.getElementById('icon-sprite')) return;
    setAttr(svg, 'viewBox', sym.getAttribute('viewBox'));
    Array.prototype.forEach.call(sym.childNodes, function (k) { svg.appendChild(k.cloneNode(true)); });
  }

  function kitNode(node, parent) {
    if (has(node, 'text')) { parent.appendChild(doc.createTextNode(node.text)); return; }
    if (node.tag === 'use') { glyph(parent, node.attrs); return; }
    var n = KIT_TAGS[node.tag] === 1 ? el(node.tag, null, parent) : svgEl(node.tag, null, parent);
    node.attrs.forEach(function (a) { setAttr(n, a[0], a[1]); });
    node.kids.forEach(function (k) { kitNode(k, n); });
  }

  function ctlKey(n) {
    return [n.tagName, n.getAttribute('data-act'), n.getAttribute('data-opt'),
      n.getAttribute('data-field'), n.getAttribute('type') === 'radio' ? n.getAttribute('value') : ''].join('|');
  }

  function renderKitBox(ask, html) {
    if (ask.html === html) return;
    var a = doc.activeElement;
    var key = a && a !== ask.box && ask.box.contains(a) ? ctlKey(a) : null;
    var sel = key ? [a.selectionStart, a.selectionEnd, a.selectionDirection] : null;
    var nodes = null;
    try { nodes = parseKit(html); } catch (e) { if (g.console && g.console.warn) g.console.warn('[omo-briefing] assignee answer box', e); }
    ask.html = html;
    ask.box.textContent = '';
    if (!nodes) { ask.box.appendChild(hText('p', 'ap-empty', '이 결정은 여기서 답할 수 없어요 · 대화 열기에서 답해 주세요')); return; }
    nodes.forEach(function (n) { kitNode(n, ask.box); });
    if (key === null) return;
    var all = ask.box.querySelectorAll('button,input,select,textarea'), to = null;
    for (var i = 0; i < all.length && !to; i++) if (ctlKey(all[i]) === key) to = all[i];
    to = to || ask.box.querySelector('[data-act="ans-cancel"]');
    if (!to || typeof to.focus !== 'function') return;
    to.focus({ preventScroll: true });
    if (sel && typeof sel[0] === 'number' && typeof to.setSelectionRange === 'function') {
      to.setSelectionRange(sel[0], sel[1], sel[2] || undefined);
    }
  }

  function draftKeyOf(m) { return m.sid + ':' + (m.lead ? 'lead' : 'wk:' + m.workerId); }
  function workerPrefix(m) {
    var who = m.name ? m.role + ' · ' + m.name : m.role;
    return '[작업자: ' + who + '] ';
  }
  function composeNote(m, raw) {
    var trimmed = str(raw).trim();
    if (!trimmed) return '';
    return m.lead ? trimmed : workerPrefix(m) + trimmed;
  }

  function telOptsOf(v) {
    var o = obj(v && v.opts) ? v.opts : {};
    var u = obj(v && v.ui) ? v.ui : {};
    var m = obj(v && v.m) ? v.m : null;
    return {
      publicMode: Boolean(o.publicMode || u.publicMode || (m && (m.pub || m.publicMode))),
      token: o.token,
      fetch: o.fetch,
      protocol: o.protocol
    };
  }
  function sourceOf(v) {
    var s = v.opts && v.opts.source;
    return has(SOURCES, s) ? s : 'assignee_panel';
  }
  function emit(v, action, outcome) {
    return telemetry({ action: action, source: sourceOf(v), outcome: outcome }, telOptsOf(v));
  }

  function annApi() { return obj(g.BriefAnnotate) ? g.BriefAnnotate : null; }
  function annSending(sid) { var A = annApi(); return !!(A && typeof A.sending === 'function' && A.sending(sid)); }
  function annMessage(sid) { var A = annApi(); return A && typeof A.message === 'function' ? A.message(sid) : null; }

  function updateNoteLine(v) {
    var n = v.note;
    if (!n || !v.m) return;
    var sid = v.m.sid;
    var m = annMessage(sid);
    var local = v.localStatus[sid] || null;
    var msgObj = m && typeof m === 'object' ? m : (typeof m === 'string' && m ? { text: m } : local);
    var text = msgObj ? str(msgObj.text) : '';
    var conflict = !!(msgObj && msgObj.conflict);
    var isSending = annSending(sid) || !!v.inFlight[sid];
    if (text && !n.msg) n.msg = n.acts.insertBefore(h('p', 'ap-msg', null), n.acts.firstChild);
    if (!text && n.msg) { drop(n.msg); n.msg = null; }
    if (n.msg) {
      txt(n.msg, text);
      setAttr(n.msg, 'role', msgObj && (msgObj.sending || msgObj.ok) ? 'status' : 'alert');
    }
    if (conflict && !n.renew) {
      n.renew = n.acts.insertBefore(el('button', {
        type: 'button', class: 'ap-new', 'data-act': 'ann-new', 'data-sid': sid
      }, null), n.send);
      n.renew.textContent = '새로 보내기';
    }
    if (!conflict && n.renew) {
      var wasFocused = doc.activeElement === n.renew;
      drop(n.renew);
      n.renew = null;
      if (wasFocused && typeof n.ta.focus === 'function') n.ta.focus({ preventScroll: true });
    }
    setDisabled(n.send, isSending || !n.ta.value.trim());
  }

  function handleSendMemo(v) {
    var m = v.m, n = v.note;
    if (!m || !n || !m.note || m.pub || !m.live) return;
    var sid = m.sid;
    var raw = n.ta.value;
    var composed = composeNote(m, raw);
    if (!composed || annSending(sid) || v.inFlight[sid]) return;
    var dk = draftKeyOf(m);
    var action = m.lead ? 'lead_memo' : 'worker_memo';
    drafts[dk] = raw;
    delete v.localStatus[sid];
    var sendFn = typeof v.ui.sendNote === 'function'
      ? function () { return v.ui.sendNote(sid, composed); }
      : (v.opts && typeof v.opts.sendAnnotation === 'function'
        ? function () { return v.opts.sendAnnotation(v.session, composed, { keepTray: true }); }
        : null);
    if (!sendFn) { emit(v, action, 'error'); return; }
    sent[sid] = { draftKey: dk, rawText: str(raw).trim(), composed: composed, action: action, view: v };
    var ret;
    try { ret = sendFn(); } catch (e) {
      delete sent[sid];
      v.localStatus[sid] = { text: '보내지 못했어요', ok: false };
      emit(v, action, 'error');
      updateNoteLine(v);
      return;
    }
    if (!has(sent, sid) || annSending(sid)) { updateNoteLine(v); return; }
    if (ret && typeof ret.then === 'function') {
      v.inFlight[sid] = true;
      v.localStatus[sid] = { text: '보내는 중…', sending: true };
      updateNoteLine(v);
      ret.then(function (ok) {
        delete v.inFlight[sid];
        var failed = ok === false || (obj(ok) && ok.ok === false);
        if (failed) {
          delete sent[sid];
          v.localStatus[sid] = { text: '보내지 못했어요', ok: false };
          emit(v, action, 'error');
        } else {
          if (has(drafts, dk) && str(drafts[dk]).trim() === str(raw).trim()) {
            drafts[dk] = '';
            if (v.note && v.m && draftKeyOf(v.m) === dk) v.note.ta.value = '';
          }
          delete sent[sid];
          v.localStatus[sid] = { text: '보냄 · 전달 상태 기다리는 중…', ok: true };
          emit(v, action, 'success');
        }
        updateNoteLine(v);
      }, function () {
        delete v.inFlight[sid];
        delete sent[sid];
        v.localStatus[sid] = { text: '보내지 못했어요', ok: false };
        emit(v, action, 'error');
        updateNoteLine(v);
      });
      return;
    }
    var msg = annMessage(sid);
    if (msg && msg.conflict) { delete sent[sid]; emit(v, action, 'blocked'); updateNoteLine(v); return; }
    if (msg && msg.ok === false) { delete sent[sid]; emit(v, action, 'error'); updateNoteLine(v); return; }
    if (has(drafts, dk) && str(drafts[dk]).trim() === str(raw).trim()) {
      drafts[dk] = '';
      if (v.note && v.m && draftKeyOf(v.m) === dk) v.note.ta.value = '';
    }
    delete sent[sid];
    emit(v, action, 'success');
    updateNoteLine(v);
  }

  function settlePendingDecisions(v) {
    var answers = obj(v.ui && v.ui.answers) ? v.ui.answers : {};
    for (var key in v.pendingDec) {
      if (!has(v.pendingDec, key)) continue;
      var act = v.pendingDec[key];
      var d = findDecision(v.session, Number(key));
      var a = has(answers, key) && obj(answers[key]) ? answers[key] : null;
      if (a && a.phase === 'sending') continue;
      if (act === 'hold') {
        if (d && d.held) { emit(v, 'hold', 'success'); delete v.pendingDec[key]; }
        else if (a && str(a.error) && a.phase === '') { emit(v, 'hold', 'error'); delete v.pendingDec[key]; }
      } else if (act === 'reopen') {
        if (d && !d.held && !d.closed) { emit(v, 'reopen', 'success'); delete v.pendingDec[key]; }
        else if (a && str(a.error) && a.phase === '') { emit(v, 'reopen', 'error'); delete v.pendingDec[key]; }
      } else {
        if (a && a.phase === 'closed') { emit(v, 'answer', 'blocked'); delete v.pendingDec[key]; }
        else if ((a && a.phase === 'sent') || (d && d.answered === true)) { emit(v, 'answer', 'success'); delete v.pendingDec[key]; }
        else if (a && str(a.error) && a.phase === '') { emit(v, 'answer', 'error'); delete v.pendingDec[key]; }
      }
    }
  }

  function settleStaleDecision(v, rawId, a, action) {
    delete v.pendingDec[rawId];
    if (a) {
      a.confirm = null;
      a.open = false;
      if (action === 'reopen') {
        a.phase = '';
        a.error = '이미 열렸거나 닫힌 결정이에요';
      } else {
        a.phase = 'closed';
        a.error = '이미 답했거나 닫힌 결정이에요';
      }
    }
    draw(v);
  }

  function guardDecisionClick(v, ev, btn) {
    var act = btn.getAttribute('data-act');
    var rawId = btn.getAttribute('data-id') || btn.getAttribute('data-dec');
    var block = function (action) {
      ev.preventDefault();
      ev.stopPropagation();
      emit(v, action, 'blocked');
    };
    var answers = obj(v.ui && v.ui.answers) ? v.ui.answers : {};
    var a = validKey(rawId) && has(answers, rawId) && obj(answers[rawId]) ? answers[rawId] : null;
    var defaultAction = act === 'ans-reopen'
      ? 'reopen'
      : (act === 'ans-hold' || act === 'ans-hold-go' || (act === 'ans-send' && a && obj(a.confirm) && a.confirm.hold === true) ? 'hold' : 'answer');
    if (!v.m || !v.m.live || v.m.pub || !validKey(rawId)) { block(defaultAction); return; }
    var curSession = sessionOf(v.vm, v.m.sid) || v.session;
    var d = findDecision(curSession, Number(rawId));
    if (!d) {
      if (act === 'ans-send' || act === 'ans-hold-go' || act === 'ans-reopen') settleStaleDecision(v, rawId, a, defaultAction);
      block(defaultAction);
      return;
    }
    if (act === 'ans-reopen') {
      if (!d.held || d.answered) {
        settleStaleDecision(v, rawId, a, 'reopen');
        block('reopen');
        return;
      }
      v.pendingDec[rawId] = 'reopen';
      return;
    }
    if (act === 'ans-cancel') {
      var wasHold = !!(a && obj(a.confirm) && a.confirm.hold === true);
      emit(v, wasHold ? 'hold' : 'answer', 'cancelled');
      return;
    }
    if (act === 'ans-pick') {
      var opt = btn.getAttribute('data-opt');
      if (!isOpenDecision(d) || !obj(d.options) || !obj(d.options[opt])) { block('answer'); return; }
      return;
    }
    if (act === 'ans-hold' || act === 'ans-reply' || act === 'ans-text' || act === 'ans-fields') {
      if (!isOpenDecision(d)) { block(act === 'ans-hold' ? 'hold' : 'answer'); return; }
      return;
    }
    if (act === 'ans-hold-go') {
      if (!isOpenDecision(d)) {
        settleStaleDecision(v, rawId, a, 'hold');
        block('hold');
        return;
      }
      v.pendingDec[rawId] = 'hold';
      return;
    }
    if (act === 'ans-send') {
      var c = a && obj(a.confirm) ? a.confirm : null;
      if (!c) { block('answer'); return; }
      var isHold = c.hold === true;
      var action = isHold ? 'hold' : 'answer';
      if (!isOpenDecision(d)) {
        settleStaleDecision(v, rawId, a, action);
        block(action);
        return;
      }
      if (!isHold && typeof c.option === 'string' && (!obj(d.options) || !obj(d.options[c.option]))) { block('answer'); return; }
      if (!isHold && typeof c.text === 'string' && !c.text.trim()) { block('answer'); return; }
      v.pendingDec[rawId] = action;
    }
  }

  function mountView(root) {
    panelSeq += 1;
    var idPrefix = 'ap-' + panelSeq;
    var v = {
      root: root, idPrefix: idPrefix, tabpanelId: idPrefix + '-tabpanel',
      vm: null, ui: {}, opts: {}, m: null, session: null,
      selectedWho: null, asks: Object.create(null), note: null, noteKey: null,
      inFlight: Object.create(null), localStatus: Object.create(null),
      pendingDec: Object.create(null), parts: {}
    };
    root.textContent = '';
    var panel = el('section', { class: 'ap-panel', 'aria-label': '담당자 패널' }, root);
    v.parts.panel = panel;
    v.parts.empty = panel.appendChild(hText('p', 'ap-empty', '표시할 담당자 정보가 없습니다'));
    v.parts.tabs = el('div', { class: 'ap-tabs', role: 'tablist', 'aria-label': '담당자 선택' }, panel);
    var body = el('div', { class: 'ap-body', id: v.tabpanelId }, panel);
    v.parts.body = body;
    v.parts.head = h('div', 'ap-head', body);
    var who = h('div', 'ap-who', v.parts.head);
    var titleRow = h('div', 'ap-title-row', who);
    v.parts.name = h('h3', 'ap-name', titleRow);
    v.parts.state = h('span', 'ap-state', titleRow);
    v.parts.sub = h('p', 'ap-sub', who);
    v.parts.privacy = body.appendChild(hText('p', 'ap-privacy', '공개 모드에서는 사적 내용과 입력이 숨겨집니다'));
    v.parts.info = el('dl', { class: 'ap-info' }, body);
    v.parts.oq = el('div', { class: 'ap-sec', 'data-ap-sec': 'oq' }, body);
    v.parts.asks = el('div', { class: 'ap-sec', role: 'group', 'aria-label': '답할 결정', 'data-ap-sec': 'asks' }, body);
    v.parts.held = el('div', { class: 'ap-sec', 'data-ap-sec': 'held' }, body);
    v.parts.noteWrap = el('div', { class: 'ap-sec', 'data-ap-sec': 'note' }, body);
    v.parts.foot = h('div', 'ap-foot', body);
    v.parts.open = el('button', { type: 'button', class: 'ap-open', 'data-sh': 'open' }, v.parts.foot);

    root.addEventListener('click', function (ev) {
      var t = ev && ev.target && typeof ev.target.closest === 'function' ? ev.target : null;
      if (!t || !root.contains(t)) return;
      var tab = t.closest('[data-ap-who]');
      if (tab && root.contains(tab)) {
        v.selectedWho = tab.getAttribute('data-ap-who') || 'lead';
        draw(v);
        return;
      }
      var sendBtn = t.closest('[data-ap-act="send"]');
      if (sendBtn && root.contains(sendBtn)) {
        handleSendMemo(v);
        return;
      }
      var openBtn = t.closest('[data-sh="open"]');
      if (openBtn && root.contains(openBtn)) {
        emit(v, 'open_convo', 'success');
        return;
      }
      var ansBtn = t.closest('[data-act]');
      if (ansBtn && root.contains(ansBtn)) {
        var act = ansBtn.getAttribute('data-act');
        if (act && act.indexOf('ans-') === 0) guardDecisionClick(v, ev, ansBtn);
      }
    });

    root.addEventListener('keydown', function (ev) {
      var t = ev && ev.target && typeof ev.target.closest === 'function' ? ev.target.closest('[data-ap-who]') : null;
      if (!t || !v.parts.tabs.contains(t)) return;
      var list = Array.prototype.slice.call(v.parts.tabs.querySelectorAll('[data-ap-who]'));
      var idx = list.indexOf(t);
      if (idx < 0 || list.length <= 1) return;
      var nextIdx = -1;
      if (ev.key === 'ArrowRight') nextIdx = (idx + 1) % list.length;
      else if (ev.key === 'ArrowLeft') nextIdx = (idx - 1 + list.length) % list.length;
      else if (ev.key === 'Home') nextIdx = 0;
      else if (ev.key === 'End') nextIdx = list.length - 1;
      if (nextIdx < 0) return;
      ev.preventDefault();
      var nextWho = list[nextIdx].getAttribute('data-ap-who') || 'lead';
      v.selectedWho = nextWho;
      draw(v);
      var rendered = v.parts.tabs.querySelectorAll('[data-ap-who]');
      for (var i = 0; i < rendered.length; i++) {
        if (rendered[i].getAttribute('data-ap-who') === nextWho) {
          if (typeof rendered[i].focus === 'function') rendered[i].focus({ preventScroll: true });
          break;
        }
      }
    });

    root.addEventListener('input', function (ev) {
      var t = ev && ev.target;
      if (!v.note || t !== v.note.ta || !v.m) return;
      drafts[draftKeyOf(v.m)] = t.value;
      updateNoteLine(v);
    });

    mounted.push(v);
    return v;
  }

  function drawTabs(v, m) {
    var tabs = v.parts.tabs;
    var items = [{ id: 'lead', label: '리더', tone: m.lead ? m.tone : leadWord(v.session)[1] }]
      .concat(m.workers.map(function (w) {
        return { id: w.id, label: w.name ? w.role + ' · ' + w.name : w.role, tone: w.tone };
      }));
    setHidden(tabs, items.length <= 1);
    if (tabs.hidden) {
      tabs.textContent = '';
      setAttr(v.parts.body, 'role', null);
      setAttr(v.parts.body, 'aria-labelledby', null);
      return;
    }
    var activeWho = doc.activeElement && tabs.contains(doc.activeElement)
      ? doc.activeElement.getAttribute('data-ap-who') : null;
    tabs.textContent = '';
    var selectedTabId = null;
    items.forEach(function (it, idx) {
      var sel = it.id === m.workerId;
      var tabId = v.idPrefix + '-tab-' + idx;
      if (sel) selectedTabId = tabId;
      var btn = el('button', {
        type: 'button', id: tabId, class: 'ap-tab', role: 'tab',
        tabindex: sel ? '0' : '-1',
        'aria-selected': sel ? 'true' : 'false',
        'aria-controls': v.tabpanelId,
        'data-ap-who': it.id
      }, tabs);
      h('span', 'ap-tab-dot is-' + it.tone, btn);
      btn.appendChild(doc.createTextNode(it.label));
      if (activeWho && activeWho === it.id && typeof btn.focus === 'function') btn.focus({ preventScroll: true });
    });
    setAttr(v.parts.body, 'role', 'tabpanel');
    setAttr(v.parts.body, 'aria-labelledby', selectedTabId);
  }

  function drawInfo(v, m) {
    var rows = [
      ['step', '하는 일', m.step],
      ['headline', '지금', m.headline],
      ['next', '다음', m.next],
      ['todo', '할 일', m.todo],
      ['open', '결정', m.lead ? (m.openCount ? m.openCount + '건 기다림' : '없음') : '']
    ].filter(function (r) { return r[2]; });
    setHidden(v.parts.info, rows.length === 0);
    v.parts.info.textContent = '';
    rows.forEach(function (r) {
      var row = el('div', { class: 'ap-info-row', 'data-k': r[0] }, v.parts.info);
      row.appendChild(hText('dt', '', r[1]));
      row.appendChild(hText('dd', '', r[2]));
    });
  }

  function drawOpenQuestion(v, m) {
    var box = v.parts.oq;
    box.textContent = '';
    if (!m.openQuestion) { setHidden(box, true); return; }
    setHidden(box, false);
    var oq = h('div', 'ap-oq', box);
    oq.appendChild(hText('p', 'ap-oq-q', m.pub ? '터미널 질문이 열려 있어요' : (m.openQuestion.question || '터미널 질문이 열려 있어요')));
    if (m.openQuestion.builtin) {
      oq.appendChild(hText('p', 'ap-oq-hint', '터미널에서 답하세요 - 이 질문은 하네스 기본 질문창이라 상황판에서 닫을 수 없어요'));
    }
  }

  function orderAfter(parent, offset, list) {
    for (var i = 0; i < list.length; i++) {
      var cur = parent.children[offset + i] || null;
      if (cur !== list[i]) parent.insertBefore(list[i], cur);
    }
  }

  function drawAsks(v, m) {
    var wrap = v.parts.asks, old = v.asks, next = Object.create(null);
    if (!m.asks.length || !g.BriefView || !g.BriefView.kit || typeof g.BriefView.kit.answerBox !== 'function') {
      for (var k in old) drop(old[k].row);
      v.asks = Object.create(null);
      wrap.textContent = '';
      setHidden(wrap, true);
      return;
    }
    setHidden(wrap, false);
    if (!wrap.querySelector('.ap-sec-h')) wrap.insertBefore(hText('h4', 'ap-sec-h', '답할 결정'), wrap.firstChild);
    var ordered = [];
    m.asks.forEach(function (id) {
      var key = String(id), d = findDecision(v.session, id);
      if (!d) return;
      var ask = has(old, key) ? old[key] : null;
      var q = str(d.question);
      if (!ask) {
        ask = { row: el('div', { class: 'ap-ask', 'data-ask': key }, null), q: null, liveEl: null, box: null, qt: null, html: null };
        ask.q = h('p', 'ap-ask-q', ask.row);
        ask.liveEl = ask.row.appendChild(hText('p', 'ap-ask-live', '터미널에도 같은 질문이 열려 있어요 - 어느 쪽에서 답해도 둘 다 닫혀요'));
        ask.box = h('div', 'ap-ask-kit', ask.row);
      }
      if (ask.qt !== q) {
        ask.q.textContent = '';
        ask.q.appendChild(hText('b', '', '#' + key));
        ask.q.appendChild(doc.createTextNode(' ' + q));
        ask.qt = q;
      }
      setHidden(ask.liveEl, d.askLive !== true);
      renderKitBox(ask, g.BriefView.kit.answerBox(d, v.session, v.ui, 'assignee'));
      ordered.push(ask.row);
      next[key] = ask;
    });
    for (var oldKey in old) if (!has(next, oldKey)) drop(old[oldKey].row);
    orderAfter(wrap, 1, ordered);
    v.asks = next;
  }

  function drawHeld(v, m) {
    var wrap = v.parts.held;
    wrap.textContent = '';
    if (!m.held.length) { setHidden(wrap, true); return; }
    setHidden(wrap, false);
    wrap.appendChild(hText('h4', 'ap-sec-h', '보류됨 ' + m.held.length + '건'));
    var list = el('ul', { class: 'ap-held-list' }, wrap);
    var answers = obj(v.ui && v.ui.answers) ? v.ui.answers : {};
    m.held.forEach(function (d) {
      var key = String(d.id);
      var a = has(answers, key) && obj(answers[key]) ? answers[key] : {};
      var li = h('li', 'ap-held-item', list);
      var pq = h('p', 'ap-held-q', li);
      pq.appendChild(hText('b', '', '#' + key));
      pq.appendChild(doc.createTextNode(' ' + str(d.question)));
      if (m.live) {
        var btn = el('button', {
          type: 'button', class: 'ap-reopen', 'data-act': 'ans-reopen', 'data-id': key
        }, li);
        btn.textContent = '다시 열기';
        setDisabled(btn, a.phase === 'sending');
      }
      if (str(a.error)) {
        var err = el('p', { class: 'ap-held-err', role: 'alert' }, li);
        err.textContent = str(a.error);
      }
    });
  }

  function drawNote(v, m) {
    var wrap = v.parts.noteWrap;
    if (!m.note) {
      setHidden(wrap, true);
      wrap.textContent = '';
      v.note = null;
      v.noteKey = null;
      return;
    }
    setHidden(wrap, false);
    var dk = draftKeyOf(m);
    if (!v.note) {
      wrap.textContent = '';
      var n = v.note = { lbText: null, hint: null, ta: null, acts: null, send: null, msg: null, renew: null };
      var lb = el('label', { class: 'ap-note-lb' }, wrap);
      n.lbText = h('span', '', lb);
      n.hint = h('p', 'ap-note-hint', lb);
      var A = annApi();
      var maxLen = A && obj(A.limits) && num(A.limits.text) ? A.limits.text : DEFAULT_MAX_TEXT;
      n.ta = el('textarea', { class: 'ap-ta', rows: 3, maxlength: maxLen }, lb);
      n.acts = h('div', 'ap-acts', wrap);
      n.send = el('button', { type: 'button', class: 'ap-send', 'data-ap-act': 'send' }, n.acts);
      n.send.textContent = '보내기';
    }
    txt(v.note.lbText, m.lead ? '리드에게 메모 보내기' : '이 작업자 관련 메모를 리드에게 보내기');
    if (m.lead) {
      setHidden(v.note.hint, true);
      txt(v.note.hint, '');
    } else {
      setHidden(v.note.hint, false);
      txt(v.note.hint, '작업자에게 직접 전달되지 않으며 리드 대화로 전달됩니다');
    }
    if (v.noteKey !== dk) {
      v.noteKey = dk;
      v.note.ta.value = has(drafts, dk) ? drafts[dk] : '';
    }
    updateNoteLine(v);
  }

  function clearPanelContents(v) {
    setAttr(v.parts.panel, 'aria-label', '담당자 패널');
    v.parts.tabs.textContent = '';
    setAttr(v.parts.body, 'role', null);
    setAttr(v.parts.body, 'aria-labelledby', null);
    txt(v.parts.name, '');
    txt(v.parts.sub, '');
    txt(v.parts.state, '');
    setAttr(v.parts.state, 'class', 'ap-state');
    v.parts.info.textContent = '';
    v.parts.oq.textContent = '';
    for (var k in v.asks) drop(v.asks[k].row);
    v.asks = Object.create(null);
    v.parts.asks.textContent = '';
    v.parts.held.textContent = '';
    v.parts.noteWrap.textContent = '';
    v.note = null;
    v.noteKey = null;
    setAttr(v.parts.open, 'data-sid', null);
    setAttr(v.parts.open, 'data-sub', null);
    txt(v.parts.open, '');
  }

  function draw(v) {
    var targetSid = v.opts && typeof v.opts.sid === 'string' ? v.opts.sid : '';
    var wantedWho = v.selectedWho !== null ? v.selectedWho : (v.opts && typeof v.opts.workerId === 'string' ? v.opts.workerId : 'lead');
    var m = buildModel(v.vm, v.ui, {
      sid: targetSid,
      workerId: wantedWho,
      protocol: v.opts && v.opts.protocol,
      publicMode: v.opts && v.opts.publicMode
    });
    v.m = m;
    v.session = m ? sessionOf(v.vm, m.sid) : null;
    if (!m) {
      clearPanelContents(v);
      setHidden(v.parts.empty, false);
      setHidden(v.parts.tabs, true);
      setHidden(v.parts.body, true);
      setHidden(v.parts.head, true);
      setHidden(v.parts.privacy, true);
      setHidden(v.parts.info, true);
      setHidden(v.parts.oq, true);
      setHidden(v.parts.asks, true);
      setHidden(v.parts.held, true);
      setHidden(v.parts.noteWrap, true);
      setHidden(v.parts.foot, true);
      return null;
    }
    setHidden(v.parts.empty, true);
    setHidden(v.parts.body, false);
    setHidden(v.parts.head, false);
    setHidden(v.parts.foot, false);
    setAttr(v.parts.panel, 'aria-label', ['담당자 패널', m.role, m.name].filter(Boolean).join(' · '));
    drawTabs(v, m);
    txt(v.parts.name, m.name ? m.role + ' · ' + m.name : m.role);
    txt(v.parts.sub, m.title || '(제목 없음)');
    txt(v.parts.state, m.state);
    setAttr(v.parts.state, 'class', 'ap-state is-' + m.tone);
    setHidden(v.parts.privacy, !m.pub);
    drawInfo(v, m);
    drawOpenQuestion(v, m);
    drawAsks(v, m);
    drawHeld(v, m);
    drawNote(v, m);
    setAttr(v.parts.open, 'data-sid', m.sid);
    setAttr(v.parts.open, 'data-sub', m.sub || null);
    setAttr(v.parts.open, 'class', m.note ? 'ap-open' : 'ap-open is-primary');
    txt(v.parts.open, m.lead ? '대화 열기' : '작업자 탭 열기');
    settlePendingDecisions(v);
    return m;
  }

  function render(root, vm, ui, opts) {
    if (!root) throw new Error('assignee-panel: root element required');
    var v = views.get(root);
    if (!v) { v = mountView(root); views.set(root, v); }
    var o = obj(opts) ? opts : {};
    if (has(o, 'workerId') && o.workerId !== (v.opts && v.opts.workerId)) {
      v.selectedWho = o.workerId || 'lead';
    }
    if (has(o, 'sid') && v.opts && o.sid !== v.opts.sid && !has(o, 'workerId')) {
      v.selectedWho = 'lead';
    }
    v.vm = obj(vm) ? vm : {};
    v.ui = obj(ui) ? ui : {};
    v.opts = o;
    return draw(v);
  }

  function status(sid) {
    var m = annMessage(sid);
    if (has(sent, sid) && m && !m.sending) {
      var rec = sent[sid];
      if (m.ok === true) {
        if (has(drafts, rec.draftKey) && str(drafts[rec.draftKey]).trim() === rec.rawText) {
          drafts[rec.draftKey] = '';
          if (rec.view && rec.view.note && rec.view.m && draftKeyOf(rec.view.m) === rec.draftKey) {
            rec.view.note.ta.value = '';
          }
        }
        emit(rec.view, rec.action, 'success');
      } else if (m.conflict) {
        emit(rec.view, rec.action, 'blocked');
      } else {
        emit(rec.view, rec.action, 'error');
      }
      delete sent[sid];
    }
    for (var i = mounted.length - 1; i >= 0; i--) {
      var v = mounted[i];
      if (v.root && v.root.isConnected === false) { mounted.splice(i, 1); continue; }
      if (v.m && v.m.sid === sid && v.note) updateNoteLine(v);
    }
  }

  g.BriefAssigneePanel = { render: render, status: status, telemetry: telemetry, model: buildModel };
})(typeof globalThis !== 'undefined' ? globalThis : this);
