/* omo-briefing view: pure renderer, classic script (file:// safe, no modules).
 * globalThis.BriefView.renderOverview(viewModel, uiState) -> html string.
 * Every piece of model text goes through esc(); the model is untrusted input. */
(function (g) {
  'use strict';

  var TABS = [
    { key: 'wait', label: '나를 기다림' },
    { key: 'run', label: '진행 중' },
    { key: 'done', label: '끝남' }
  ];
  var TAB_BY_LABEL = { '나를 기다림': 'wait', '진행 중': 'run', '끝남': 'done' };
  var STATUS_LABEL = {
    blocked: '막힘',
    needs_decision: '결정 대기',
    recheck: '재확인',
    done: '끝남',
    done_no_evidence: '끝(근거 없음)',
    in_progress: '진행 중'
  };
  var TRUTH = {
    evidence: ['t-evidence', '증거 있음'],
    changed: ['t-changed', '증거 바뀜'],
    gone: ['t-gone', '증거 사라짐'],
    reported: ['t-reported', '보고만 됨'],
    unverified: ['t-unverified', '미확인']
  };
  var APPLIED = { candidate: '후보', live: '실사용 적용', none: '적용 해당 없음' };
  var EXTRA_CHIP = {
    '작업 중': 'x-busy',
    '응답 없음': 'x-dead',
    '보고 없음': 'x-norep',
    '오래됨': 'x-stale',
    '이 대화는 예전 세대라 실시간 상황판을 맡지 않음 · 대화를 재시작하면 최신 상황판이 열림': 'x-stale x-server-stale',
    '기록 읽기 실패': 'x-err',
    '질문 미러 사용 불가': 'x-err',
    '오류 있음': 'x-err',
    '자동 요약': 'x-info',
    '답 자동 줄임': 'x-info'
  };
  var FLOW_MAX = 8;

  function esc(v) {
    return str(v).replace(/[&<>"'`]/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;', '`': '&#96;' }[c];
    });
  }
  function str(v) {
    if (typeof v === 'string') return v;
    if (typeof v === 'number' && isFinite(v)) return String(v);
    return '';
  }
  // own-property lookup: model strings like 'constructor' must not hit Object.prototype
  function own(o, k) { return o && typeof k === 'string' && Object.prototype.hasOwnProperty.call(o, k) ? o[k] : undefined; }
  function arr(v) { return Array.isArray(v) ? v : []; }
  function obj(v) { return v && typeof v === 'object' && !Array.isArray(v) ? v : null; }
  function num(v) { return typeof v === 'number' && isFinite(v) ? v : null; }
  function safeId(v) { return str(v).replace(/[^A-Za-z0-9_-]/g, '_'); }
  function pad(n) { return n < 10 ? '0' + n : String(n); }
  // a Lucide icon from the page's sprite (icons.js); '' without icons.js (this file's unit tests)
  function ic(name, cls) { var m = g.BriefIcons; return m ? m.icon(name, cls) : ''; }
  // render.mjs's status text ('전달됨 <stopwatch>09:12'), escaped, with the clock icon for its stopwatch
  function timed(v) { var m = g.BriefIcons; return m ? m.timed(str(v)) : esc(v); }

  function toMs(t) {
    if (typeof t === 'number' && isFinite(t)) return t;
    if (typeof t === 'string' && t) { var p = Date.parse(t); return isFinite(p) ? p : null; }
    return null;
  }
  function hhmm(t) {
    var ms = toMs(t);
    if (ms == null) return '--:--';
    var d = new Date(ms);
    return pad(d.getHours()) + ':' + pad(d.getMinutes());
  }
  function when(t, now) {
    var ms = toMs(t);
    if (ms == null) return '-';
    var d = new Date(ms);
    var n = new Date(toMs(now) == null ? ms : toMs(now));
    var sameDay = d.getFullYear() === n.getFullYear() && d.getMonth() === n.getMonth() && d.getDate() === n.getDate();
    return (sameDay ? '' : (d.getMonth() + 1) + '/' + d.getDate() + ' ') + hhmm(ms);
  }

  function openDecisions(s) {
    return arr(s.decisions).filter(function (d) { return obj(d) && !d.answered && !d.closed; })
      .sort(function (a, b) { return (num(a.id) || 0) - (num(b.id) || 0); });
  }

  function tabOf(s) {
    if (own(TAB_BY_LABEL, s.tab)) return TAB_BY_LABEL[s.tab];
    if (s.status === 'blocked' || openDecisions(s).length || obj(s.openQuestion)) return 'wait';
    if (s.status === 'done') return 'done';
    return 'run';
  }

  // Server page: the conversation of a decision this page is sending or has sent stays in the tab whose screen showed its
  // card at 보내기 (page.js keeps that tab in ui.answers[id].tab and clears it when the owner changes tabs). Answering its last
  // open decision files it under another tab in the next model; its 보내는 중 -> 전달 대기/전달 중 -> 전달됨 line must stay
  // in front of the owner.
  function heldTab(s, ui) {
    if (ui.live !== true) return '';
    var ds = arr(s.decisions);
    for (var i = 0; i < ds.length; i++) {
      var a = obj(ds[i]) ? obj(own(obj(ui.answers), str(ds[i].id))) : null;
      if (a && (a.phase === 'sending' || a.phase === 'sent') && (a.tab === 'wait' || a.tab === 'run' || a.tab === 'done')) return a.tab;
    }
    return '';
  }

  function normSessions(vm, ui) {
    var list = arr(vm && vm.sessions);
    var out = [];
    for (var i = 0; i < list.length; i++) {
      var s = obj(list[i]);
      if (!s) continue;
      var id = str(s.id) || 'session-' + i;
      out.push({ raw: s, id: id, dom: 'c-' + safeId(id) + '-' + i, tab: heldTab(s, ui) || tabOf(s), project: str(s.project) || '(폴더 모름)' });
    }
    return out;
  }

  // Which conversation: herdr tab label and number when known, else the pane. Plain text (tooltips); callers escape it.
  // whereLabelHtml: the same on the page, a tab label behind the tab icon.
  function whereLabel(s) {
    var title = str(s.title) || '(제목 없음)';
    var label = str(s.tabLabel);
    if (label) return label + (num(s.tabNumber) == null ? '' : ' #' + s.tabNumber) + ' · ' + title;
    return '창 ' + (str(s.paneId) || '모름') + ' · ' + title;
  }
  function whereLabelHtml(s, cls) { return (str(s.tabLabel) ? ic('app-window', cls) + ' ' : '') + esc(whereLabel(s)); }

  // [그 창으로 이동]: only in server mode (ui.live) and only when the session has a herdr tab. Result text lives in ui.focus.
  function focusBtn(view, ui) {
    if (!ui.live || !str(view.tabId) || !str(view.sessionId)) return '';
    var res = obj(ui.focus) ? own(ui.focus, view.sessionId) : null;
    return '<button type="button" class="focusbtn" data-act="focus" data-session="' + esc(view.sessionId) + '">그 창으로 이동</button>' +
      (res ? ' <span class="focus-res ' + (res.ok ? 'ok' : 'err') + '">' + esc(res.ok ? '이동했어요' : '이동 실패 - herdr에서 직접 열어 주세요') + '</span>' : '');
  }

  // The button names itself: Chrome leaves the role=status label out of the button's name, and page.js rewrites that
  // label with the copy result (복사됨 / 복사 실패) - feedback, not the name.
  function copyBtn(value) {
    return '<button type="button" class="copy" data-copy="' + esc(value) + '" aria-label="복사" title="복사">' + ic('copy', 'ic-xs') + ' <span data-copy-label role="status">복사</span></button>';
  }

  function chip(cls, label) { return '<span class="chip ' + cls + '">' + esc(label) + '</span>'; }

  function truthChip(item) {
    var t = str(item.truth);
    var state = str(item.evidenceState);
    var key = t === 'evidence' ? (state === 'changed' || state === 'gone' ? state : 'evidence') : (own(TRUTH, t) && t !== 'changed' && t !== 'gone' ? t : 'unverified');
    return chip(TRUTH[key][0], TRUTH[key][1]);
  }
  function appliedChip(item) {
    var a = own(APPLIED, item.applied) ? item.applied : 'candidate';
    return chip('a-' + a, APPLIED[a]);
  }

  function row(kind, item) {
    var it = obj(item) || {};
    var sym = ic(kind === 'done' ? 'check' : 'plus', 'ic-sm');
    var html = '<li class="row ' + kind + '"><span class="sym">' + sym + '</span><span class="rt">' + esc(it.text) + '</span>' +
      truthChip(it) + appliedChip(it);
    var ev = str(it.evidence);
    if (ev) html += '<span class="path"><span class="sym">' + ic('file-text', 'ic-sm') + '</span><code>' + esc(ev) + '</code>' + copyBtn(ev) + '</span>';
    return html + '</li>';
  }

  function moreBtn(key, hidden, expanded) {
    if (!hidden) return '';
    return '<button type="button" class="more" data-act="exp" data-key="' + esc(key) + '" aria-expanded="' + (expanded ? 'true' : 'false') + '">' +
      ic(expanded ? 'chevron-down' : 'chevron-right', 'ic-xs') + ' ' + (expanded ? '접기' : '외 ' + hidden + '개') + '</button>';
  }

  // recommended option: the decision's recommend when that option exists, else A when it exists
  function recOf(d) {
    var opts = obj(d.options) || {};
    return own({ A: 1, B: 1, C: 1 }, d.recommend) && obj(own(opts, d.recommend)) ? d.recommend : (obj(own(opts, 'A')) ? 'A' : '');
  }

  // ---- answer controls: server page only (ui.live, set by page.js when the served page carries its write token) ----
  // Per-decision page state is ui.answers[id] = {open, draft, confirm: {option}|{text}|null, phase: ''|'sending'|'sent'|'closed',
  // error, tab} (page.js), so a full re-render keeps a pending confirm, the reply draft and the in-flight state. Buttons carry
  // data-act="ans-*" + data-id (decision id) + data-where (dc = decision card, plan = plan Q&A row) for page.js.
  var REPLY_MAX = 500; // page.js uses the same limit; <= 500 UTF-16 units is always within the server's 500 code points
  var ANY_CHAT = '아무 대화창에 붙여넣어도 됩니다';

  // Which conversation an answer goes to, and which window answers an open question: herdr tab label and number when
  // known, else the pane, else the title. One helper for the confirm row and the open-question line: whereOfHtml draws
  // it, a tab label behind the tab icon; whereOf is its plain text.
  function whereOf(s) {
    var label = str(s.tabLabel);
    if (label) return label + (num(s.tabNumber) == null ? '' : ' #' + s.tabNumber);
    return str(s.paneId) ? '창 ' + str(s.paneId) : (str(s.title) || '(제목 없음)');
  }
  function whereOfHtml(s) { return (str(s.tabLabel) ? ic('app-window') + ' ' : '') + esc(whereOf(s)); }
  function cut(v, n) {
    var cps = Array.from(str(v));
    return cps.length > n ? cps.slice(0, n).join('') + '…' : cps.join('');
  }
  function posId(v) { return typeof v === 'number' && isFinite(v) && v >= 1 && Math.floor(v) === v ? v : null; }

  // A/B/C buttons (the recommended one primary), the reply box when the conversation takes free text (answerKinds), the
  // confirm row naming the receiving tab, and the send state / error. '' outside the server page.
  function answerBox(d, s, ui, where) {
    var id = posId(d.id);
    if (!ui || ui.live !== true || id === null || !obj(s)) return '';
    var key = String(id);
    var a = obj(own(ui.answers, key)) || {};
    var phase = str(a.phase);
    var html = '<div class="ans-box" data-ans="' + key + '">';
    if (phase === 'sending' || phase === 'sent') {
      return html + '<p class="ans-state" role="status">' + (phase === 'sending' ? '보내는 중…' : '보냄 · 전달 상태 기다리는 중…') + '</p></div>';
    }
    if (phase === 'closed') return html + '<p class="ans-err" role="alert">' + esc(a.error) + '</p></div>';
    var opts = obj(d.options) || {};
    var rec = recOf(d);
    var conf = obj(a.confirm);
    var canReply = arr(s.answerKinds).indexOf('text') >= 0;
    var at = ' data-id="' + key + '" data-where="' + esc(where) + '"';
    if (Array.isArray(d.fields)) {
      html += fieldsBox(d, a, at, key, where);
      if (conf) html += confirmRow(key, s, conf, where);
      if (str(a.error)) html += '<p class="ans-err" role="alert">' + esc(a.error) + '</p>';
      return html + '</div>';
    }
    html += '<div class="ans-opts" role="group" aria-label="#' + key + ' 답 고르기">';
    ['A', 'B', 'C'].forEach(function (k) {
      var o = obj(own(opts, k));
      if (!o) return;
      html += '<button type="button" class="ans-opt' + (k === rec ? ' is-rec' : '') + '" data-act="ans-pick" data-opt="' + k + '"' + at +
        ' aria-pressed="' + (conf && conf.option === k ? 'true' : 'false') + '"><b>' + k + '</b> · ' + esc(o.text) +
        (k === rec ? ' <span class="ans-rec">추천</span>' : '') + '</button>';
    });
    if (canReply) html += '<button type="button" class="ans-write" data-act="ans-reply"' + at + ' aria-expanded="' + (a.open && !conf ? 'true' : 'false') + '">' + ic('pencil') + ' 답글</button>';
    html += '<button type="button" class="ans-write" data-act="ans-hold"' + at + '>보류</button>';
    html += '</div>';
    if (conf) {
      html += confirmRow(key, s, conf, where);
    } else if (canReply && a.open) {
      var draft = str(a.draft);
      html += '<div class="ans-reply"><textarea class="ans-text" data-draft="' + key + '" data-where="' + esc(where) + '" maxlength="' + REPLY_MAX +
        '" rows="3" aria-label="#' + key + ' 답글">' + esc(draft) + '</textarea><div class="ans-foot">' +
        '<span class="ans-hint">채팅에 직접 친 말과 같아요 (승인 포함)</span><span class="ans-count">' + draft.length + '/' + REPLY_MAX + '</span>' +
        '<button type="button" class="ans-go" data-act="ans-text"' + at + '>보내기</button></div></div>';
    }
    if (str(a.error)) html += '<p class="ans-err" role="alert">' + esc(a.error) + '</p>';
    return html + '</div>';
  }

  function fieldsBox(d, a, at, key, where) {
    var values = obj(a.values) || {}, errors = obj(a.fieldErrors) || {};
    var html = '<div class="ans-fields" role="group" aria-label="입력 값"><div class="ans-field-grid">';
    function feedbackText(message) {
      return esc(message).replace(/(범위로 입력해 주세요|간격으로 입력해 주세요|입력해 주세요|골라 주세요|보낼 수 없어요)/g,
        '<span class="ans-error-phrase">$1</span>');
    }
    arr(d.fields).forEach(function (f) {
      var id = 'field-' + key + '-' + where + '-' + f.id, error = str(own(errors, f.id));
      var value = own(values, f.id), text = value == null ? '' : String(value);
      var attrs = at + ' data-field="' + esc(f.id) + '" aria-describedby="' + esc(id) + '-hint' +
        (error ? ' ' + esc(id) + '-error' : '') + '" aria-invalid="' + !!error + '"';
      html += '<div class="ans-field">';
      if (f.kind === 'choice' && arr(f.options).length <= 3) {
        html += '<fieldset><legend>' + esc(f.label) + '</legend><div class="ans-choices">';
        arr(f.options).forEach(function (option, i) {
          html += '<label><input type="radio" name="' + esc(id) + '" id="' + esc(id) + '-' + i + '" value="' + esc(option) + '"' + attrs +
            (text === option ? ' checked' : '') + '><span>' + esc(option) + '</span></label>';
        });
        html += '</div></fieldset>';
      } else {
        html += '<label for="' + esc(id) + '">' + esc(f.label) + '</label>';
        if (f.kind === 'choice') {
          html += '<select id="' + esc(id) + '"' + attrs + '><option value="">선택해 주세요</option>';
          arr(f.options).forEach(function (option) { html += '<option value="' + esc(option) + '"' + (text === option ? ' selected' : '') + '>' + esc(option) + '</option>'; });
          html += '</select>';
        } else html += '<input id="' + esc(id) + '" type="' + (f.kind === 'number' ? 'number' : 'text') + '"' + attrs +
          (f.kind === 'number' ? ' inputmode="decimal" min="' + esc(String(f.min)) + '" max="' + esc(String(f.max)) + '" step="' + esc(String(f.step)) + '"'
            : ' maxlength="' + esc(f.maxLen * 2) + '"') + ' value="' + esc(text) + '" placeholder="' +
          esc(f.kind === 'number' ? String(f.min) + '..' + String(f.max) : f.label + ' 입력') + '">';
      }
      // Reserve the largest wrapped message in this field's current font and width, even before an error exists.
      // Hidden sizing text is not an announcement or a description; the visible hint/error share its grid cell.
      var messages = ['같은 입력 항목을 두 번 보낼 수 없어요'];
      if (f.kind === 'number') messages.push('숫자를 입력해 주세요', f.min + '..' + f.max + ' 범위로 입력해 주세요',
        f.min + '부터 ' + f.step + ' 간격으로 입력해 주세요');
      else messages.push(f.kind === 'text' ? '1..' + f.maxLen + '자로 입력해 주세요' : '선택지 중 하나를 골라 주세요');
      html += '<div class="ans-feedback' + (error ? ' is-invalid' : '') + '">' + messages.map(function (message) {
        return '<span class="ans-feedback-size" aria-hidden="true">' + feedbackText(message) + '</span>';
      }).join('') + '<span class="ans-hint" id="' + esc(id) + '-hint">' +
        esc(f.kind === 'number' ? String(f.min) + '..' + String(f.max) + ' · 간격 ' + String(f.step) : f.kind === 'text' ? '최대 ' + f.maxLen + '자' : '하나를 골라 주세요') + '</span>' +
        (error ? '<p class="ans-err" role="alert" id="' + esc(id) + '-error">' + feedbackText(error) + '</p>' : '') + '</div></div>';
    });
    return html + '</div><div class="ans-acts"><button type="button" class="' + (a.confirm ? 'ans-cancel' : 'ans-go') + '" data-act="ans-fields"' + at + '>입력 확인</button>' +
      '<button type="button" class="ans-write" data-act="ans-hold"' + at + '>보류</button></div></div>';
  }

  // The pending confirm: '<tab> 대화에 <b>B</b>를 보낼까요?' (or the reply's first 40 characters), with 보내기 and 취소 for decision
  // id. answerBox draws it under the A/B/C buttons; convo-view.js draws the same row in a report's picked option (이걸로 고르기).
  function confirmRow(id, s, conf, where) {
    var at = ' data-id="' + esc(id) + '" data-where="' + esc(where) + '"';
    if (conf.hold === true) { // 보류 (C-HOLD 5): the same row, 보류 / 취소
      return '<div class="ans-confirm ans-hold-confirm" role="group" aria-label="보류 확인"><span class="ans-q">' + whereOfHtml(s) + ' 대화의 #' + esc(id) +
        '를 보류할까요? 대화는 다시 묻지 않아요</span><span class="ans-acts"><button type="button" class="ans-go" data-act="ans-send"' + at + '>보류</button>' +
        '<button type="button" class="ans-cancel" data-act="ans-cancel"' + at + '>취소</button></span></div>';
    }
    var reply = typeof conf.text === 'string';
    var values = obj(conf.values);
    return '<div class="ans-confirm" role="group" aria-label="보내기 확인"><span class="ans-q">' + whereOfHtml(s) + ' 대화에 ' +
      (values ? '<span class="ans-prompt">이 값을 보낼까요?</span> <span class="ans-values">' + arr(conf.labels).map(function (f, i) {
        return '<span>' + (i ? ' · ' : '') + '<b>' + esc(f.label) + '</b> = <span class="ans-value">' + esc(String(own(values, f.id))) + '</span></span>';
      }).join('') + '</span>' : reply ? '답글을 보낼까요? <q class="ans-quote">' + esc(cut(conf.text, 40)) + '</q>' : '<b>' + esc(conf.option) + '</b>를 보낼까요?') + '</span>' +
      '<span class="ans-acts"><button type="button" class="ans-go" data-act="ans-send"' + at + '>보내기</button>' +
      '<button type="button" class="ans-cancel" data-act="ans-cancel"' + at + '>' + (values ? '고치기' : '취소') + '</button></span></div>';
  }

  // Answered decisions the server page keeps on the card: every answer without a delivery proof yet, plus the ones this page
  // is sending or has sent itself, 전달됨 included, so a board answer is followed from 보내는 중 to the delivery text of
  // render.mjs on the card (which heldTab keeps on the owner's screen meanwhile).
  function sentDecisions(s, ui) {
    return arr(s.decisions).filter(function (d) {
      if (!obj(d) || !d.answered) return false;
      var a = obj(own(ui.answers, str(d.id)));
      return !obj(d.receipt) || (!!a && (a.phase === 'sending' || a.phase === 'sent'));
    }).sort(function (a, b) { return (num(a.id) || 0) - (num(b.id) || 0); });
  }
  function sentLine(d) {
    var a = obj(d.answer) || {};
    var opt = str(a.option), reply = str(a.text);
    var o = opt ? obj(own(obj(d.options) || {}, opt)) : null;
    var what = opt ? '답 ' + esc(opt) + (o && str(o.text) ? ' · ' + esc(o.text) : '')
      : obj(a.values) ? '입력: ' + arr(d.fields).map(function (f) { return esc(f.label) + '=' + esc(String(own(a.values, f.id))); }).join(', ')
      : reply ? '답글 <q class="ans-quote">' + esc(cut(reply, 40)) + '</q>' : '답 받음';
    return '<p class="dsent"><span class="sym">' + ic('circle-check', 'ic-sm') + '</span><span>#' + esc(d.id) + ' ' + what + '</span>' +
      '<span class="chip ' + (obj(d.receipt) ? 's-done' : 'x-busy') + '">' + timed(str(d.delivery) || '전달 기다림') + '</span></p>';
  }

  // plan Q&A rows (plan-view.js) draw the same controls for their open decision, wherever that decision's conversation is
  function planAnswerBox(ui) {
    if (ui.live !== true) return null;
    return function (decisionId) {
      var hit = own(ui.decs, str(decisionId));
      return hit && !hit.d.answered && !hit.d.closed ? answerBox(hit.d, hit.s, ui, 'plan') : '';
    };
  }
  function decisionIndex(sessions) {
    var out = Object.create(null);
    sessions.forEach(function (n) {
      arr(n.raw.decisions).forEach(function (d) {
        if (obj(d) && posId(d.id) !== null) out[String(d.id)] = { d: d, s: n.raw };
      });
    });
    return out;
  }

  function decisionCard(d, s, ui, owner) {
    var id = str(d.id) || '?';
    var opts = obj(d.options) || {};
    var rec = recOf(d);
    var answer = '/decide ' + id + rec;
    var fields = Array.isArray(d.fields);
    var box = answerBox(d, owner, ui, 'dc');
    var html = '<div class="dcard' + (d.blocks ? ' blocks' : '') + (box ? ' can-answer' : '') + '" data-decision="' + esc(id) + '">' +
      '<div class="dline dq">#' + esc(id) + ' <span class="tag">[' + esc(s.workName || s.title) + ']</span> <b>' + esc(d.question) + '</b>' +
      (d.blocks ? ' <span class="chip x-block">막는 결정</span>' : '') + '</div>';
    ['A', 'B', 'C'].forEach(function (k) {
      var o = obj(own(opts, k));
      if (!o) return;
      html += '<div class="dline opt' + (k === rec ? ' rec-opt' : '') + '"><b>' + k + ':</b> ' + esc(o.text) + ' <span class="arrow">=&gt;</span> ' + esc(o.consequence) + '</div>';
    });
    html += '<div class="dline rec">' + (fields ? '입력 안내: ' : '추천: ' + esc(rec || '-') + ' - ') + esc(d.reason) + '</div>' +
      '<div class="dline from">대화: ' + whereLabelHtml(s, 'ic-xs') + '</div>' +
      '<div class="dline when">' + ic('clock', 'ic-xs') + ' ' + esc(when(d.createdAt, s.__now)) + '</div>' + box +
      (d.askLive === true ? '<p class="ask-live">터미널에도 같은 질문이 열려 있어요 - 어느 쪽에서 답해도 둘 다 닫혀요</p>' : '') +
      (fields ? '<div class="dline ans">입력 값은 실시간 상황판에서 확인\u00a0후\u00a0보내세요</div>' : box ? '<div class="dline ans">답: <code>' + esc(answer) + '</code> ' + copyBtn(answer) + ' <span class="ans-hint">· ' + ANY_CHAT + '</span></div>'
        : '<div class="dline ans">답: ' + esc(answer) + ' ' + copyBtn(answer) + '</div>') +
      '</div><!--dcard-->';
    return html;
  }

  function flowSvg(steps, narrow) {
    var n = steps.length;
    if (!n) return '';
    var maxLen = 0;
    steps.forEach(function (st) { maxLen = Math.max(maxLen, Array.from(str(st.label)).length); });
    var w = Math.max(72, Math.min(200, maxLen * 13 + 18));
    var h = 30, gap = 26, rowGap = 22;
    var perRow = narrow ? Math.ceil(n / 2) : n;
    var rows = Math.ceil(n / perRow);
    var W = perRow * w + (perRow - 1) * gap + 2;
    var H = rows * h + (rows - 1) * rowGap + 2;
    var out = '<svg class="flow ' + (narrow ? 'flow-narrow' : 'flow-wide') + '" viewBox="0 0 ' + W + ' ' + H + '" width="' + W + '" height="' + H + '" role="img" aria-label="단계 흐름">';
    for (var i = 0; i < n; i++) {
      var r = Math.floor(i / perRow), c = i % perRow;
      var x = 1 + c * (w + gap), y = 1 + r * (h + rowGap);
      var state = own({ done: 1, doing: 1, todo: 1, blocked: 1 }, steps[i].state) ? steps[i].state : 'todo';
      out += '<rect class="f-' + state + '" x="' + x + '" y="' + y + '" width="' + w + '" height="' + h + '" rx="6"></rect>';
      out += '<text x="' + (x + w / 2) + '" y="' + (y + h / 2 + 4) + '" text-anchor="middle">' + esc(steps[i].label) + '</text>';
      if (i < n - 1) {
        if (c < perRow - 1) {
          var ax = x + w + 2, ay = y + h / 2;
          out += '<path class="f-arrow" d="M' + ax + ' ' + ay + ' H' + (ax + gap - 8) + '"></path>' +
            '<path class="f-head" d="M' + (ax + gap - 9) + ' ' + (ay - 4) + ' L' + (ax + gap - 3) + ' ' + ay + ' L' + (ax + gap - 9) + ' ' + (ay + 4) + ' Z"></path>';
        } else {
          var bx = x + w / 2, by = y + h + 1, ex = 1 + w / 2, ey = y + h + rowGap - 2;
          out += '<path class="f-arrow" d="M' + bx + ' ' + by + ' V' + (by + rowGap / 2 - 1) + ' H' + ex + ' V' + (ey - 5) + '"></path>' +
            '<path class="f-head" d="M' + (ex - 4) + ' ' + (ey - 6) + ' L' + ex + ' ' + ey + ' L' + (ex + 4) + ' ' + (ey - 6) + ' Z"></path>';
        }
      }
    }
    return out + '</svg>';
  }

  function detail(s, now) {
    var html = '<div class="detail">';
    var done = arr(s.done);
    html += '<p class="lbl">' + ic('check') + ' 끝낸 일 ' + done.length + '개</p>';
    html += done.length ? '<ul class="rows">' + done.map(function (d) { return row('done', d); }).join('') + '</ul>' : '<p class="muted">' + ic('info', 'ic-sm') + ' 아직 없음</p>';
    if (str(s.next)) html += '<p class="kv"><span class="sym">' + ic('arrow-right', 'ic-sm') + '</span>다음: ' + esc(s.next) + '</p>';
    var steps = arr(s.flow).filter(obj).slice(0, FLOW_MAX);
    if (steps.length) html += '<p class="lbl">' + ic('arrow-right') + ' 단계 흐름</p><div class="flowbox">' + flowSvg(steps, false) + flowSvg(steps, true) + '</div>';
    var auto = obj(s.auto);
    if (auto) {
      var w = obj(auto.workers) || {};
      html += '<p class="lbl">' + ic('settings') + ' 자동 정보 <span class="muted">(절차 진행, 목표 달성 아님)</span></p>' +
        '<p class="kv"><span class="sym">' + ic('target', 'ic-sm') + '</span>작업: [' + esc(s.workName || '-') + '] · 단계 ' + esc(auto.stage || '-') + '</p>' +
        '<p class="kv"><span class="sym">' + ic('list-todo', 'ic-sm') + '</span>todo 현재: ' + esc(auto.todoCurrent || '-') + ' · 다음: ' + esc(auto.todoNext || '-') +
        ' · ' + esc(num(auto.todoDone) == null ? '-' : auto.todoDone) + '/' + esc(num(auto.todoTotal) == null ? '-' : auto.todoTotal) + '</p>' +
        '<p class="kv"><span class="sym">' + ic('users', 'ic-sm') + '</span>작업자 실행 ' + esc(num(w.running) || 0) + ' · 완료 ' + esc(num(w.done) || 0) + ' · 오류 ' + esc(num(w.error) || 0) + '</p>';
    }
    arr(s.decisions).filter(function (d) { return obj(d) && d.answered; }).forEach(function (d) {
      var rc = obj(d.receipt);
      html += '<p class="kv"><span class="sym">' + ic('circle-check', 'ic-sm') + '</span>#' + esc(d.id) + ' 답 받음' +
        (rc ? ' · 전달됨 ' + ic('clock', 'ic-xs') + ' ' + esc(when(rc.deliveredAt, now)) : ' · ' + timed(str(d.delivery) || '전달 기다림')) + '</p>';
    });
    if (str(s.cwd)) html += '<p class="kv path"><span class="sym">' + ic('folder', 'ic-sm') + '</span><code>' + esc(str(s.cwd).replace(/^[a-zA-Z]:[\\/]+Users[\\/]+[^\\/]+/i, '~').replace(/^\/(?:Users|home)\/[^/]+/, '~')) + '</code>' + copyBtn(s.cwd) + '</p>';
    return html + '</div>';
  }

  // Worker lines and plan block of a card. The block renderers are separate classic scripts (workers-view.js, plan-view.js);
  // a page without them (older generation, unit tests of this file) simply draws the card without these blocks.
  function liveBlocks(s, n, ui, now) {
    var html = '';
    var wv = g.BriefWorkersView, pv = g.BriefPlanView;
    var live = obj(s.live);
    if (wv && live && arr(live.workers).length) {
      // the pulse phase and elapsed text follow the wall clock, not the age of the data (workers-view.js)
      html += wv.render(live, typeof ui.wallNow === 'number' ? ui.wallNow : Date.now(), { esc: esc, expanded: ui.expanded });
    }
    if (pv) {
      var plan = obj(s.plan), link = obj(s.planLink);
      if (plan) html += '<div class="plan-slot">' + pv.render(plan, now, { esc: esc, expanded: ui.expanded, answerBox: planAnswerBox(ui) }) + '</div>';
      else if (link) {
        var owner = ui.byId ? own(ui.byId, str(link.ownerId)) : null;
        var target = owner ? { target: owner.dom, tab: owner.tab } : {};
        html += '<div class="plan-slot">' + pv.renderLink(Object.assign({}, link, target), { esc: esc }) + '</div>';
      }
    }
    return html;
  }

  function statusKeyOf(s) {
    var key = str(s.statusKey) || (s.status === 'blocked' ? 'blocked' : s.status === 'done' ? 'done' : 'in_progress');
    return own(STATUS_LABEL, key) ? key : 'in_progress';
  }

  function extraChipsOf(s) {
    var extra = arr(s.chips).filter(function (c) { return typeof c === 'string'; });
    if (s.autoSummary) extra.push('자동 요약');
    if (s.answerTrimmed) extra.push('답 자동 줄임');
    return extra;
  }

  function chipsHtmlOf(key, extra) {
    return chip('s-' + key, STATUS_LABEL[key]) + extra.map(function (c) {
      if (own(EXTRA_CHIP, c) === 'x-stale x-server-stale') return '<span class="chip x-stale x-server-stale" style="white-space:normal;word-break:keep-all;overflow-wrap:anywhere" title="설치된 상황판보다 예전 세대인 대화입니다. 대화를 재시작하면 최신 세대가 실시간 상황판을 맡습니다.">' + esc(c) + '</span>';
      return chip(own(EXTRA_CHIP, c) || 'x-info', c);
    }).join('');
  }

  function openPageBtn(sid) {
    return '<button type="button" class="more" data-sh="open" data-sid="' + esc(sid) + '">대화 페이지 열기</button>';
  }

  function workerSummaryText(s) {
    var wv = g.BriefWorkersView;
    var live = obj(s.live);
    if (wv && typeof wv.summary === 'function' && live && arr(live.workers).length) return wv.summary(live);
    var ws = live ? arr(live.workers).filter(obj) : [];
    if (!ws.length) return '';
    var run = 0, done = 0;
    ws.forEach(function (w) {
      if (w.state === 'running' && w.stale !== true) run++;
      else if (w.state === 'done') done++;
    });
    return '작업자 ' + ws.length + ' · 진행 ' + run + ' · 끝 ' + done;
  }

  function foldSummaryLabel(s, liveHtml, changes, held) {
    var parts = ['근거와 기록'];
    if (obj(s.plan) || obj(s.planLink)) parts.push('계획');
    if (changes.length) parts.push(s.changesNew ? '새로 바뀜' : '최근 변화');
    var wsum = workerSummaryText(s);
    if (wsum) parts.push(wsum);
    else if (liveHtml && !obj(s.plan) && !obj(s.planLink)) parts.push('작업자');
    if (held.length) parts.push('보류 ' + held.length);
    return parts.join(' · ');
  }

  function card(n, ui, now, opts) {
    var live = !!ui.live, focus = ui.focus;
    var s = n.raw;
    var expanded = ui.expanded;
    var o = obj(opts) || {};
    var hideTitle = o.hideTitle === true;
    var hideHeadline = o.hideHeadline === true;
    var key = statusKeyOf(s);
    var extra = extraChipsOf(s);
    var view = { title: str(s.title) || '(제목 없음)', workName: str(s.workName), paneId: str(s.paneId), tabLabel: str(s.tabLabel), tabNumber: num(s.tabNumber), tabId: str(s.tabId), sessionId: str(s.id), __now: now };
    var fview = view;

    var html = '<article class="card st-' + key + '" id="' + n.dom + '" data-card="' + esc(n.id) + '">' +
      '<div class="ch">' + chipsHtmlOf(key, extra) +
      '<span class="meta proj-tag">' + esc(n.project) + '</span>' +
      (view.workName ? '<span class="tag">[' + esc(view.workName) + ']</span>' : '') +
      (hideTitle ? '' : '<span class="title">' + whereLabelHtml(view, 'ic-sm') + '</span>') +
      focusBtn(fview, { live: live, focus: focus }) + openPageBtn(n.id) +
      '<span class="time">' + ic('clock', 'ic-xs') + ' ' + esc(when(s.lastActivityAt != null ? s.lastActivityAt : s.lastBriefAt, now)) + '</span></div>' +
      (hideHeadline ? '' : '<p class="hl"><span class="sym">' + ic('chevron-right', 'ic-sm') + '</span>' + esc(s.headline || '아직 보고 없음') + '</p>');
    var folded = obj(s.folded);
    if (folded) {
      var fr = num(folded.reports), fd = num(folded.decisions);
      html += '<p class="note cv-fold-counts">보고서 ' + esc(fr === null || fr < 0 ? 0 : Math.floor(fr)) + '개 · 결정 ' +
        esc(fd === null || fd < 0 ? 0 : Math.floor(fd)) + '개</p>';
    }

    var q = obj(s.openQuestion);
    if (q) {
      // Read-only alert: say where the question lives. Pane = the mirror's own paneId, else (older records) the session's pane.
      var qPane = str(q.paneId) || str(s.paneId);
      var tabbed = !!str(view.tabLabel);
      // the icon, then the whole sentence in span.oq-b (page.css: one line of flow on a phone, no box of its own wider)
      html += '<p class="oq"><span class="sym">' + ic('circle-question-mark', 'ic-sm') + '</span><span class="oq-b">질문 알림 열림 - ' +
        (tabbed ? '답할 창: <code>' + whereOfHtml(view) + '</code>' : qPane ? '<code>' + esc(qPane) + '</code>에서 답하기' : '질문이 뜬 창에서 답하기') + ' (읽기 전용): <span class="oq-t">' + esc(q.text) + '</span>' +
        ' <span class="time">' + ic('clock', 'ic-xs') + ' ' + esc(when(q.at, now)) + '</span> ' + focusBtn(fview, { live: live, focus: focus }) + '</span></p>' +
        (q.builtin === true ? '<p class="oq-builtin">터미널에서 답하세요 - 이 질문은 하네스 기본 질문창이라 상황판에서 닫을 수 없어요</p>' : '');
    }

    var decs = openDecisions(s);
    var sent = ui.live === true ? sentDecisions(s, ui) : [];
    if (decs.length || sent.length) {
      var kd = 'more-dc:' + n.id, od = !!own(expanded, kd);
      html += '<div class="decs">' + sent.map(sentLine).join('') +
        decs.slice(0, od ? decs.length : 2).map(function (d) { return decisionCard(d, view, ui, s); }).join('') +
        moreBtn(kd, Math.max(0, decs.length - 2), od) + '</div>';
    }
    if (arr(s.decisions).some(function (d) { return obj(d) && d.questionPrompt; })) {
      html += '<p class="muted">질문창으로 옮김 · 여기서 답할 것 없음</p>';
    }

    var liveHtml = liveBlocks(s, n, ui, now);
    var changes = arr(s.changes);
    var chgHtml = '';
    if (changes.length) {
      var kc = 'more-ch:' + n.id, oc = !!own(expanded, kc);
      chgHtml = '<div class="blk"><p class="lbl">' + (s.changesNew ? ic('plus') + ' 새로 바뀜' : ic('refresh-cw') + ' 최근 변화') + '</p><ul class="rows">' +
        changes.slice(0, oc ? changes.length : 3).map(function (c) { return row('chg', c); }).join('') + '</ul>' +
        moreBtn(kc, Math.max(0, changes.length - 3), oc) + '</div>';
    }
    var held = arr(s.decisions).filter(function (d) { return obj(d) && d.held; });
    var heldHtml = '';
    if (held.length) {
      var heldKey = 'cv:' + n.id + ':held';
      heldHtml = '<details class="held-decs"' + (ui.detailKeys ? ' data-open-key="' + esc(heldKey) + '"' + (own(expanded, heldKey) === true ? ' open' : '') : '') + '><summary>보류됨 ' + held.length + '개</summary>' +
        held.map(function (d) {
          var a = obj(own(ui.answers, str(d.id))) || {};
          return '<p>#' + esc(d.id) + ' ' + esc(d.question) +
            (live ? ' <button type="button" class="ans-write" data-act="ans-reopen" data-id="' + esc(d.id) + '">다시 열기</button>' : '') +
            (str(a.error) ? ' <span role="alert">' + esc(a.error) + '</span>' : '') + '</p>';
        }).join('') + '</details>';
    }
    var kx = 'detail:' + n.id, ox = !!own(expanded, kx);
    var detailHtml = '<button type="button" class="detail-btn" data-act="exp" data-key="' + esc(kx) + '" aria-expanded="' + (ox ? 'true' : 'false') + '">' +
      ic(ox ? 'chevron-down' : 'chevron-right', 'ic-xs') + ' ' + (ox ? '자세히 닫기' : '자세히') + '</button>' +
      (ox ? detail(s, now) : '');

    var foldKey = 'fold:' + n.id;
    var foldOpen = own(expanded, foldKey) === true;
    html += '<details class="fold"' + (ui.detailKeys ? ' data-open-key="' + esc(foldKey) + '"' + (foldOpen ? ' open' : '') : '') + '>' +
      '<summary>' + ic('chevron-right', 'ic-xs chev') + ' <span>' + esc(foldSummaryLabel(s, liveHtml, changes, held)) + '</span></summary>' +
      '<div class="fold-body">' + liveHtml + chgHtml + heldHtml + detailHtml + '</div></details>';

    return html + '</article>';
  }

  function groupByProject(list) {
    var order = [], map = new Map();
    list.forEach(function (n) {
      if (!map.has(n.project)) { map.set(n.project, []); order.push(n.project); }
      map.get(n.project).push(n);
    });
    return order.map(function (p) { return { project: p, items: map.get(p) }; });
  }

  function homeGroupOf(n, u) {
    var s = n.raw;
    var st = str(s.statusKey) || str(s.status);
    var sent = u && u.live === true ? sentDecisions(s, u) : [];
    if (openDecisions(s).length > 0 || !!obj(s.openQuestion) || st === 'needs_decision' || s.status === 'needs_decision' || n.tab === 'wait' && sent.length > 0) {
      return 'wait';
    }
    if (arr(s.chips).indexOf('오래됨') >= 0) return 'stale';
    if (st === 'blocked' || s.status === 'blocked') return 'block';
    if (st === 'done' || s.status === 'done' || st === 'done_no_evidence' || s.status === 'done_no_evidence' || st === 'recheck' || s.status === 'recheck') {
      return 'done';
    }
    return 'live';
  }

  function sessionRow(n, u, now, isStaleRow) {
    var s = n.raw;
    var key = statusKeyOf(s);
    var sk = 'sess:' + n.id, sv = own(u.expanded, sk);
    var sessIsOpen = typeof sv === 'boolean' ? sv : false;
    var rowChip = isStaleRow ? chip('x-stale', '오래됨') : chip('s-' + key, STATUS_LABEL[key]);
    var wsum = workerSummaryText(s) || '작업자 없음';
    var timeStr = when(s.lastActivityAt != null ? s.lastActivityAt : s.lastBriefAt, now);
    return '<li class="srow-li"><details class="sess"' + (sessIsOpen ? ' open' : '') + ' data-open-key="' + esc(sk) + '">' +
      '<summary class="sessh"><span class="chev-slot">' + ic('chevron-right', 'ic-xs chev') + '</span>' +
      rowChip +
      '<span class="title sessh-w">' + whereLabelHtml(s, 'ic-sm') + '</span>' +
      '<span class="rh"><span class="sym">' + ic('chevron-right', 'ic-sm') + '</span>' + esc(s.headline || '아직 보고 없음') + '</span>' +
      '<span class="rw meta num">' + esc(wsum) + '</span>' +
      '<span class="rp meta">' + esc(n.project) + '</span>' +
      '<span class="rtime time num">' + ic('clock', 'ic-xs') + ' ' + esc(timeStr) + '</span></summary>' +
      '<div class="rbody">' + card(n, u, now, { hideTitle: true, hideHeadline: true }) + '</div></details></li>';
  }

  var LEGEND = [
    ['t-evidence', '증거 있음', '적어 둔 파일이 그때와 같은 내용으로 있음(다시 실행해 확인한 것은 아님)'],
    ['t-changed', '증거 바뀜', '적어 둔 파일 내용이 그때와 다름'],
    ['t-gone', '증거 사라짐', '적어 둔 파일이 없어짐'],
    ['t-reported', '보고만 됨', '에이전트가 말했을 뿐'],
    ['t-unverified', '미확인', '확인한 사람도 증거도 없음'],
    ['a-candidate', '후보', '실사용에 안 올림'],
    ['a-none', '적용 해당 없음', '조사·문서처럼 실사용에 올릴 것이 없는 항목'],
    ['a-live', '실사용 적용', '에이전트가 실사용에 올렸다고 기록함'],
    ['x-info', '자동 요약', '보고 도구 없이 마지막 답에서 잘라온 것'],
    ['x-info', '답 자동 줄임', 'AI가 줄여 쓰지 못해 확장이 잘라 맞춘 답(나머지는 상황판)'],
    ['x-err', '오류 있음', '이 대화를 처리하다 오류가 났음(예: 다른 곳이 상황판을 쓰는 중이라 갱신을 건너뜀). 다음에 잘 처리되면 사라짐']
  ];

  var HOME_SECTIONS = [
    ['wait', 'h-wait', '나를 기다림'],
    ['block', 'h-block', '막힘'],
    ['live', 'h-live', '진행 중'],
    ['done', 'h-done', '끝남 확인']
  ];

  // Never expand an unbounded stack of decision cards ahead of blockers. The inbox retains
  // every question, including other questions for the representative conversation.
  function waitingSummary(n, now, omitted) {
    var s = n.raw, d = openDecisions(s)[0], q = obj(s.openQuestion);
    var reason = d ? (posId(d.id) ? '결정 #' + d.id + ' · ' : '') + str(d.question) : q && str(q.text);
    return '<div class="home-reason"><strong>' + esc(cut(n.project, 40)) + '</strong>' +
      '<span>' + esc(cut(reason || s.headline || s.title || '답이 필요합니다', 96)) + '</span>' +
      '<span class="time num">' + esc(when(s.lastActivityAt, now)) + '</span>' +
      '<button type="button" class="more" data-sh="view" data-key="inbox" data-box="wait">' +
      (omitted ? '외 ' + omitted + '건 · ' : '') + '수신함 열기</button></div>';
  }

  // The registry carries routing metadata, not a copy of the private feedback or note body.
  var TRIAGE_SOURCE = { feedback: '화면 피드백', annotation: '메모', option: '선택 답변', text: '직접 쓴 답변' };
  var TRIAGE_REASON = {
    LEGACY_UNRESOLVED: '원래 프로젝트를 확인할 수 없습니다.',
    UNMAPPED: '프로젝트 또는 담당자가 연결되지 않았습니다.',
    OFFLINE: '담당자가 오프라인입니다.',
    CONFLICT: '담당자 연결 정보가 서로 다릅니다.',
    STALE_INCARNATION: '기존 담당자 세션이 다시 시작되었습니다.',
    UNSUPPORTED: '담당자가 이 요청 유형을 받을 수 없습니다.'
  };
  function triageContext(item, projects) {
    var source = projects.find(function (p) { return p.projectId === item.projectId; });
    var summary = [source && source.name, item.stageId, own(TRIAGE_SOURCE, item.capability) || '요청', item.itemId];
    return '<div class="triage-context"><strong>' + esc(summary.filter(Boolean).join(' · ')) + '</strong>' +
      '<span class="meta">' + (own(TRIAGE_REASON, item.reason) || '연결하지 못한 이유를 확인할 수 없습니다.') + '</span></div>';
  }

  function triageItems(vm, ui) {
    var reg = obj(ui.registry), flags = obj(vm.flags) || {};
    if (!ui.live || ui.publicMode || vm.publicMode || flags.projectBindings === false) return null;
    return arr(reg && reg.triage).filter(function (item) { return obj(item) && item.routeState === 'triage'; });
  }
  function triageTrigger(vm, ui) {
    var items = triageItems(vm, ui);
    if (!items || (!items.length && !ui.registryMessage)) return '';
    if (!items.length) return '<p class="meta" tabindex="-1" role="status" data-registry-status>' + esc(ui.registryMessage) +
      '</p>' + (ui.registryFailed ? '<button class="sh-chip" type="button" data-act="registry-reload">다시 확인</button>' : '');
    return '<button type="button" class="triage-trigger" data-act="open-triage" aria-haspopup="dialog">' +
      ic('chevron-right', 'ic-xs') + ' 도리 분류함 · Dori Triage <b class="num">' + items.length + '</b></button>';
  }
  function renderTriage(vm, ui) {
    var items = triageItems(vm, ui);
    if (!items || !items.length) return '';
    var projects = arr(ui.registry.projects).filter(function (p) { return obj(p) && !p.deleted; });
    return '<header><h2 id="triage-title">도리 분류함 <span class="cnt num">' + items.length + '</span></h2>' +
      '<button class="sh-chip" type="button" data-act="close-triage">닫기</button></header>' +
      '<div data-triage-body><p class="meta" role="status" data-registry-status>' + esc(str(ui.registryMessage)) +
      '</p>' + items.map(function (item) {
        var choices = obj(own(ui.triageChoices, item.triageId)) || {};
        var project = choices.projectId === undefined ? item.projectId : choices.projectId;
        var eligible = arr(vm.sessions).filter(function (s) {
          return obj(s) && s.alive && s.incarnationId && s.projectId === project &&
            arr(s.answerKinds).indexOf(item.capability || 'feedback') >= 0;
        });
        function select(key, label, list, value, name, selected) {
          return '<label>' + label + '<select data-triage-field="' + key + '"><option value="">선택</option>' +
            list.map(function (o) { return '<option value="' + esc(o[value]) + '"' + (selected === o[value] ? ' selected' : '') +
              '>' + esc(o[name] || o[value]) + '</option>'; }).join('') + '</select></label>';
        }
        var ready = eligible.some(function (s) { return s.id === choices.sid; });
        return '<div class="triage-row" data-triage="' + esc(item.triageId) + '">' + triageContext(item, projects) +
          select('project', '프로젝트', projects, 'projectId', 'name', project) +
          select('assignee', '담당자', eligible, 'id', 'title', choices.sid) +
          '<button class="sh-chip" type="button" data-act="rebind-triage"' + (ready && !ui.registryPending ? '' : ' disabled') +
          '>다시 연결</button>' + (project && !eligible.length ? '<span class="meta">연결 가능한 담당자가 없습니다</span>' : '') + '</div>';
      }).join('') + '</div>';
  }

  function projectRows(vm, ui) {
    return arr(ui.projectRows || vm.projectModel?.rows || vm.projects);
  }
  function hasProjects(vm) {
    var flags = vm.flags || {};
    return flags.projectAggregation !== false && flags.projectHub !== false && flags.projectDeepLinks !== false &&
      !!(vm.projectCatalogue || vm.projectPublicationError || projectRows(vm, {}).length) && !!g.BriefBoardRouter;
  }
  var PROJECT_FILTERS = { all: '전체', needsAnswer: '답 필요', blocked: '막힘', review: '검토 대기' };
  var PROJECT_SIGNALS = { needs_answer: 's0', blocked: 's1', review_requested: 's2', in_progress: 's3', completed_archived: 's3' };
  var PROJECT_ICONS = ['message-square', 'target', 'layout-grid', 'refresh-cw'];
  // Concept A's landscape is static: even the seven trees are literal paths, never model markup.
  var LANDSCAPE = `<svg class="landscape" aria-hidden="true" focusable="false" viewBox="0 0 500 130">
    <circle cx="342" cy="49" r="34" fill="var(--mark)"/>
    <path fill="var(--b-tint)" d="M45 114Q98 68 143 76T258 58T365 66Q435 8 486 95L492 117Z"/>
    <path fill="var(--b-accent)" fill-opacity=".5" d="M20 117Q98 109 162 83T320 87T445 80Q466 85 497 117Z"/>
    <path fill="var(--b-accent)" d="M4 118Q138 62 266 103Q336 111 400 82T494 118Z"/>
    <path fill="var(--b-paper)" d="M136 119Q163 98 226 99T307 88Q318 104 230 104T176 119Z"/>
    <g fill="var(--b-accent)">
      <path transform="translate(75 102) scale(.62)" d="M0-54-9-30h4l-8 17h6L-17 1h34L7-13h6L5-30h4Z"/>
      <path transform="translate(93 102) scale(.86)" d="M0-54-9-30h4l-8 17h6L-17 1h34L7-13h6L5-30h4Z"/>
      <path transform="translate(104 102) scale(1.1)" d="M0-54-9-30h4l-8 17h6L-17 1h34L7-13h6L5-30h4Z"/>
      <path transform="translate(387 89) scale(.62)" d="M0-54-9-30h4l-8 17h6L-17 1h34L7-13h6L5-30h4Z"/>
      <path transform="translate(410 89) scale(.86)" d="M0-54-9-30h4l-8 17h6L-17 1h34L7-13h6L5-30h4Z"/>
      <path transform="translate(426 89) scale(1.1)" d="M0-54-9-30h4l-8 17h6L-17 1h34L7-13h6L5-30h4Z"/>
      <path transform="translate(464 89) scale(.62)" d="M0-54-9-30h4l-8 17h6L-17 1h34L7-13h6L5-30h4Z"/>
    </g>
    <path fill="var(--b-paper)" d="M256 68h42v23h-42z"/><path fill="var(--b-accent)" d="m249 70 15-16h30l11 16zm14 8h6v13h-6zm17 0h9v7h-9z"/>
    <path d="M178 36q7-2 12 5 3-8 11-9m9-10q5 0 8 4 2-5 8-6" fill="none" stroke="var(--b-ink)" stroke-width="2"/>
  </svg>`;

  function projectCover(at) {
    var ms = toMs(at);
    var date = ms === null ? '날짜 미확인' : new Date(ms).toLocaleDateString('ko-KR', { dateStyle: 'full' });
    return '<header class="cover"><div><h1 id="projects-heading" tabindex="-1">오늘의 작업실</h1>' +
      '<small>' + esc(date) + ' · 마지막 갱신 ' + esc(hhmm(at)) + '</small></div>' + LANDSCAPE +
      (g.BriefProjectHub?.lookup?.() || '') + '</header>';
  }
  function projectLink(row, classes, attrs) {
    var route = g.BriefBoardRouter.parseBoardRoute('/p/' + str(row.projectId));
    var path = route?.kind === 'project' ? esc(g.BriefBoardRouter.pathOf(route)) : '';
    return '<a' + (path ? ' href="' + path + '"' : ' aria-disabled="true"') + ' class="' + classes + '"' +
      attrs + (path ? ' data-board-path="' + path + '"' : '') + '>';
  }
  function projectPriority(rows, key, count) {
    var row = rows.find(function (item) { return own(item.flags, key); });
    if (!row) return '';
    var answer = key === 'needsAnswer';
    // The model orders reasons by severity. A project can need an answer AND be blocked.
    var reason = !answer && row.flags.needsAnswer ? row.secondaryReasons?.[0] : row.reason;
    return projectLink(row, answer ? 'priority s0' : 'priority s1', '') +
      '<span class="state">' + (answer ? '내 답 필요' : '막힘') +
      (count > 1 ? '<span class="priority-count">' + esc(count) + '건</span>' : '') + '</span>' +
      '<span><b>' + esc(reason || row.nextAction || row.status) + '</b><small>' + esc(row.name) + '</small></span></a>';
  }
  function projectElapsed(at, generatedAt) {
    var ms = toMs(at), now = toMs(generatedAt);
    if (ms === null || now === null) return '미확인';
    if (ms > now) return '시각 확인 필요';
    var minutes = Math.floor((now - ms) / 60000);
    if (minutes < 1) return '방금';
    if (minutes < 60) return minutes + '분 전';
    return minutes < 1440 ? Math.floor(minutes / 60) + '시간 전' : Math.floor(minutes / 1440) + '일 전';
  }
  function projectMeters(row, stages) {
    // Stage denominators are independent. Never sum them or infer counts from a display string.
    if (!stages.some(function (stage) { return stage.kind === 'counted'; })) {
      return '<span class="meter">' + esc(row.progressDisplay || '미집계') + '</span>';
    }
    return stages.map(function (stage) {
      var done = stage.doneConfirmed, total = stage.denominator;
      var label = stages.length > 1 && stage.label ? esc(stage.label) + ' · ' : '';
      if (stage.kind !== 'counted' || !Number.isInteger(total) || total < 1 || !Number.isInteger(done) || done < 0 || done > total) {
        return '<span class="meter">' + label + esc(stage.display || '미집계') + '</span>';
      }
      return '<span class="meter"><span class="between"><span>' + label + '완료 ' + esc(done) + ' / ' + esc(total) +
        '</span><b>' + esc(Math.round(done * 100 / total)) + '%</b></span><progress aria-label="' +
        esc(stage.label || row.name) + ' 완료" value="' + esc(done) + '" max="' + esc(total) + '"></progress></span>';
    }).join('');
  }
  function projectCard(row, emblem, context) {
    var sid = row.ownerSessionId || row.assigneeSessionId;
    var owner = context.byId.get(sid)?.title || sid || '미지정';
    var reasons = [row.reason].concat(arr(row.secondaryReasons)).filter(function (v) {
      return str(v) && v !== row.status && v !== row.nextAction;
    });
    var stages = arr(row.stageProgress);
    var stage = stages.length === 1 ? stages[0].label : '';
    return projectLink(row, 'panel project', ' data-project-row="' + esc(row.projectId) + '"') +
      '<span class="between"><span class="project-title"><span class="emblem e' + esc(emblem) + '" aria-hidden="true">' +
      ic(PROJECT_ICONS[emblem]) + '</span><b>' + esc(row.name) + '</b></span><span class="state ' +
      (own(PROJECT_SIGNALS, row.statusKey) || '') + '">' + esc(row.status || '미확인') + '</span></span>' +
      '<span class="project-action">' + (reasons.length ? '<span>' + esc(reasons.join(' · ')) + '</span>' : '') +
      (row.nextAction || !reasons.length ? '<span>' + esc(row.nextAction || '다음 행동 미정') + '</span>' : '') + '</span>' +
      projectMeters(row, stages) + '<small class="between">' + (stage ? '<span>' + esc(stage) + '</span>' : '') +
      '<span>' + esc(owner) + ' · <span data-label="근거" title="' + esc(when(row.evidenceAt, context.generatedAt)) + '">' +
      esc(projectElapsed(row.evidenceAt, context.generatedAt)) + '</span></span></small></a>';
  }
  function projectHome(vm, ui) {
    var rows = projectRows(vm, ui).slice().sort(function (a, b) {
      return a.statusRank - b.statusRank || Number(!!b.flags?.blocked) - Number(!!a.flags?.blocked) ||
        Number(!!b.freshness?.clockSkew) - Number(!!a.freshness?.clockSkew) ||
        (b.evidenceAt ?? -Infinity) - (a.evidenceAt ?? -Infinity);
    });
    var criterion = own(PROJECT_FILTERS, ui.projectFilter) ? ui.projectFilter : 'all';
    var context = { generatedAt: vm.generatedAt, byId: new Map(arr(vm.sessions).map(function (s) { return [s.id, s]; })) };
    function match(key, row) { return key === 'all' || !!own(row.flags, key); }
    function count(key) {
      var total = key === 'all' ? vm.projectCatalogue?.total : own(vm.projectCatalogue?.counts, key);
      return num(total) ?? rows.filter(function (row) { return match(key, row); }).length;
    }
    var cards = [], approvals = 0;
    rows.forEach(function (row, index) {
      if (match(criterion, row)) cards.push(projectCard(row, index % PROJECT_ICONS.length, context));
      else approvals += num(row.counts?.openDecisions) || 0;
    });
    var priorities = projectPriority(rows, 'needsAnswer', count('needsAnswer')) + projectPriority(rows, 'blocked', count('blocked'));
    var filters = Object.keys(PROJECT_FILTERS).map(function (key) {
      return '<button type="button" class="sh-chip" data-act="project-filter" data-key="' + esc(key) +
        '" aria-pressed="' + (criterion === key) + '">' + esc(PROJECT_FILTERS[key]) + ' <b>' + esc(count(key)) + '</b></button>';
    }).join('');
    var html = '<section class="ph project-home sheet" aria-labelledby="projects-heading">' + projectCover(vm.generatedAt) +
      (priorities ? '<div class="pair priorities">' + priorities + '</div>' : '') +
      '<div class="project-filters" role="group" aria-label="프로젝트 필터">' + filters +
      '<span class="ph-meta" role="status">' + (approvals ? '숨은 승인 대기 ' + esc(approvals) + '건' : '') + '</span></div>';
    if (vm.projectPublicationError) html += '<p role="alert">프로젝트 갱신에 실패했습니다. 마지막 저장본을 확인하세요.</p>';
    if (ui.loadingIndex) html += '<p role="status">나머지 프로젝트를 읽는 중입니다.</p>';
    if (ui.indexError) html += '<p role="alert">프로젝트 일부를 읽지 못했습니다. <button type="button" data-act="project-retry">다시 읽기</button></p>';
    html += '<h2>내 프로젝트 <small>' + esc(cards.length) + '</small></h2>';
    if (cards.length) {
      html += '<div class="pair">' + cards.join('') + '</div>';
    } else if (!ui.loadingIndex && !ui.indexError && !vm.projectPublicationError) {
      html += '<div class="project-empty"><p role="status">' + esc(PROJECT_FILTERS[criterion]) + ' 조건에 맞는 프로젝트가 없습니다.</p>' +
        '<button type="button" data-act="project-filter" data-key="all">필터 초기화</button></div>';
    }
    return html + triageTrigger(vm, ui) + '</section>';
  }
  function renderOverview(viewModel, uiState) {
    var vm = obj(viewModel) || {}, ui = obj(uiState) || {};
    if (hasProjects(vm) && (!ui.view || ui.view === 'home' || ui.view === 'settings')) return projectHome(vm, ui);
    var sessions = normSessions(vm, ui), byId = Object.create(null);
    sessions.forEach(function (n) { byId[n.id] = n; });
    var u = { expanded: obj(ui.expanded) || {}, byId: byId, wallNow: num(ui.wallNow), detailKeys: true,
      live: ui.live === true, focus: obj(ui.focus), answers: obj(ui.answers) || {}, decs: decisionIndex(sessions) };
    var open = 0, blocked = 0, stale = 0;
    var groups = { wait: [], block: [], live: [], done: [], stale: [] };
    sessions.forEach(function (n) {
      open += openDecisions(n.raw).length;
      if (n.raw.statusKey === 'blocked' || n.raw.status === 'blocked') blocked++;
      if (arr(n.raw.chips).indexOf('오래됨') >= 0) stale++;
      groups[homeGroupOf(n, u)].push(n);
    });
    var now = toMs(vm.generatedAt);
    var html = '<div class="overview"><header class="sum pagehead"><h1 class="home-h1">홈</h1><p class="sumline"><span>결정 대기 ' + open +
      '</span> · <span>막힘 ' + blocked + '</span> · <span>오래됨 ' + stale + '</span> · <span>' + ic('clock', 'ic-sm') +
      ' 마지막 갱신 ' + hhmm(vm.generatedAt) + '</span></p><p class="note">브리핑이 켜진 대화 ' +
      sessions.length + '개만 보입니다 - 설치 전부터 열려 있던 대화는 새로 열어야 나타납니다</p></header>';
    var compact = vm.flags ? vm.flags.compactHome !== false : ui.view === 'home';
    var trigger = triageTrigger(vm, ui);
    if (!sessions.length) return html + trigger + '<div class="empty">' + ic('inbox') + '<p class="big">아직 보고 없음</p><p class="muted">브리핑이 켜진 대화가 작업 턴을 끝내면 여기에 카드가 생깁니다</p></div></div>';
    if (!u.live && open) html += '<p class="note ro">이 페이지는 보기 전용입니다 - 답은 아무 대화창에 /decide 로, 또는 실시간 상황판에서</p>';
    HOME_SECTIONS.forEach(function (sec) {
      var key = sec[0], hid = sec[1], label = sec[2], list = groups[key];
      if (!list.length) return;
      html += '<section class="sec sec-' + key + '" aria-labelledby="' + hid + '"><h2 id="' + hid + '">' + label +
        ' <span class="cnt num">' + list.length + '</span></h2>';
      if (compact && key === 'wait') {
        html += waitingSummary(list[0], now, list.length - 1);
      } else if (compact && key === 'done') {
        html += '<details class="fold home-completed" data-open-key="sec:done"' + (own(u.expanded, 'sec:done') ? ' open' : '') +
          '><summary>' + ic('chevron-right', 'ic-xs chev') + ' ' + esc(cut(list[0].raw.headline || list[0].raw.title || list[0].project, 64)) +
          (list.length > 1 ? ' 외 ' + (list.length - 1) + '개' : '') + '</summary><ul class="srows">' +
          list.map(function (n) { return sessionRow(n, u, now, false); }).join('') + '</ul></details>';
      } else if (key === 'wait') {
        list.forEach(function (n) { html += card(n, u, now, {}); });
      } else {
        html += '<ul class="srows">' + list.map(function (n) { return sessionRow(n, u, now, false); }).join('') + '</ul>';
      }
      html += '</section>';
    });
    html += trigger;
    if (groups.stale.length) {
      var staleKey = 'sec:stale', staleOpen = own(u.expanded, staleKey) === true;
      html += '<section class="sec sec-stale" aria-labelledby="h-stale"><details class="stale"' +
        (staleOpen ? ' open' : '') + ' data-open-key="' + staleKey + '"><summary class="staleh"><h2 id="h-stale">' +
        ic('chevron-right', 'ic-xs chev') + ' 오래됨 <span class="cnt num">' + groups.stale.length + '</span></h2>' +
        '<span class="meta">6시간 이상 새 보고가 없는 대화 · 프로젝트별로 펼쳐 봅니다</span></summary>';
      groupByProject(groups.stale).forEach(function (grp) {
        html += '<div class="stale-proj" data-project="' + esc(grp.project) + '"><p class="projh">' + ic('folder') + ' ' + esc(grp.project) +
          ' <span class="sessh-b num">' + grp.items.length + '</span></p><ul class="srows">' +
          grp.items.map(function (n) { return sessionRow(n, u, now, true); }).join('') + '</ul></div>';
      });
      html += '</details></section>';
    }
    return html + '</div>';
  }

  g.BriefView = {
    hasProjects: hasProjects, projectRows: projectRows,
    renderOverview: renderOverview, renderTriage: renderTriage, escapeHtml: esc, TABS: TABS, legend: LEGEND,
    kit: {
      decisionCard: decisionCard, answerBox: answerBox, confirmRow: confirmRow, sentLine: sentLine, row: row, truthChip: truthChip,
      appliedChip: appliedChip, copyBtn: copyBtn, flowSvg: flowSvg, whereLabel: whereLabel, esc: esc
    }
  };
})(typeof globalThis !== 'undefined' ? globalThis : this);
