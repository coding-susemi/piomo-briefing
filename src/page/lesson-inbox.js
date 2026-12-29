/* Project Hub · 지식. The caller supplies owner authorization, not just the promotion flag.
 * render(inbox, {owner, candidates, flags, recommendations, metrics, safety}) accepts readLessonInbox
 * summaries plus optional full candidates. mount accepts the same options plus inbox or projectId/token.
 * onOpenSource(path) and onAction(request) can delegate navigation and transport to the host. */
(function (g) {
  'use strict';
  const list = v => Array.isArray(v) ? v.filter(Boolean) : [];
  const text = v => typeof v === 'string' || Number.isFinite(v) ? String(v) : '';
  const own = (o, k) => o && Object.hasOwn(o, k) ? o[k] : undefined;
  const esc = v => g.BriefView?.escapeHtml ? g.BriefView.escapeHtml(text(v))
    : text(v).replace(/[&<>"'`]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;', '`': '&#96;' }[c]));
  const states = {
    candidate: '후보', conflict: '충돌', prepared: '등록 준비됨', card_written: '등록 확인 중 · 카드 저장됨',
    link_written: '등록 확인 중 · 연결 저장됨', verified: '검증됨', retracted: '철회됨',
    recheck_required: '재확인 필요', superseded: '대체됨'
  };
  const labels = {
    prepare_capture: '등록 준비', confirm_capture: '등록 확인', review_conflict: '충돌 검토',
    recheck: '재확인', retract: '철회', 'lesson-copy': '인계 내용 복사', 'lesson-refresh': '다시 읽기'
  };
  const uuid = '[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}';
  const project = new RegExp(`^prj_${uuid}$`);
  const route = new RegExp(`^/p/(prj_${uuid})/(?:decision/${uuid}|r/${uuid}/v/([1-9][0-9]{0,15})(?:/pin/${uuid})?)$`);
  function pathOf(item) {
    const ref = item.evidenceRef || {};
    const target = ref.decisionRef ? `decision/${ref.decisionRef}`
      : `r/${ref.reportId}/v/${item.rev}${ref.pinId ? '/pin/' + ref.pinId : ''}`;
    const path = item.linkPath ?? item.path ?? item.sourcePath ?? `/p/${item.projectId}/${target}`;
    const match = typeof path === 'string' && route.exec(path);
    return match && (!item.projectId || item.projectId === match[1]) &&
      (!match[2] || Number.isSafeInteger(Number(match[2]))) ? path : '';
  }

  // Only internal elements have this marker. Model values always become escaped text or DOM text nodes.
  const element = Symbol();
  const h = (tag, props, ...children) => ({
    [element]: true, tag, props: typeof props === 'string' ? { class: props } : props,
    children: children.flat().filter(c => c != null && c !== false)
  });
  function emit(n, doc) {
    if (!n?.[element]) return doc ? doc.createTextNode(text(n)) : esc(n);
    const children = n.children.map(c => emit(c, doc));
    const attrs = Object.entries(n.props).filter(([, v]) => v != null && v !== false);
    if (!doc) {
      const fields = attrs.map(([k, v]) => v === true ? ` ${k}` : ` ${k}="${esc(v)}"`).join('');
      return `<${n.tag}${fields}>${children.join('')}</${n.tag}>`;
    }
    const node = doc.createElement(n.tag);
    for (const [k, v] of attrs) {
      if (k.startsWith('data-')) node.dataset[k.slice(5)] = text(v);
      else node[k === 'class' ? 'className' : k] = v;
    }
    node.append(...children);
    return node;
  }
  const meta = (...parts) => h('p', 'li-meta', ...parts);
  const line = (...parts) => h('div', 'li-line', ...parts);
  const button = (act, id, disabled, label) => h('button', {
    type: 'button', 'data-act': act, 'data-id': id, disabled
  }, label || labels[act]);
  function source(item) {
    const path = pathOf(item);
    return path ? h('button', { type: 'button', class: 'li-source', 'data-act': 'lesson-open-source', 'data-path': path }, '근거 열기')
      : h('span', 'li-meta', '근거 경로 미확인');
  }
  function renderCardBacklink(cardId, linksMap, context) {
    const links = linksMap?.links ?? linksMap;
    const flaggedCards = Array.isArray(context) ? context : linksMap?.flaggedCards;
    const link = typeof links?.get === 'function' ? links.get(cardId) : own(links, cardId);
    const flag = list(flaggedCards).find(c => c.cardId === cardId);
    const path = pathOf(flag || {}) || pathOf(link || {});
    const warning = flag || link?.status === 'invalidated' || link?.ownerActionRequired;
    if (!path && !warning) return '';
    return emit(h('span', 'li-backlink', path && h('a', {
      class: 'li-source', href: path, 'data-act': 'lesson-open-source', 'data-path': path
    }, '근거 열기'), warning && h('strong', 'li-warn', '철회됨 · 소유자 확인 필요')), context?.document);
  }

  function model(inbox, opts) {
    const flags = { ...opts.flags, ...inbox.flags };
    for (const key of Object.keys(flags)) if (opts.flags?.[key] === false) flags[key] = false;
    const rec = inbox.recommendations || opts.recommendations || {};
    const metrics = inbox.metrics || opts.metrics || {};
    const sources = [inbox.safety, opts.safety, metrics.safety].filter(Boolean);
    const safety = sources.find(s => s.halted !== false || s.faults?.length || (s.status && s.status !== 'ok')) || sources[0];
    const broken = /^(unreadable|corrupt|malformed)$/.test(safety?.status) ||
      [safety?.reason, inbox.code, rec.reason].some(r => /^SAFETY_STATE_/.test(r));
    const halted = broken || safety?.halted === true || inbox.safetyHalted === true || metrics.halted ||
      rec.status === 'HALTED' || /^SAFETY_/.test(inbox.code) || list(safety?.faults).length > 0;
    const offline = [inbox, rec].some(x => x.mementoAvailable === false || x.disconnected ||
      ['MEMENTO_UNAVAILABLE', 'PRE_RESPONSE_DISCONNECT'].includes(x.code));
    const promotion = (flags.lessonPromotion ?? inbox.promotionEnabled) === true && inbox.promotionEnabled !== false;
    const locked = Boolean(halted || offline || opts.readOnly || inbox.readOnly || inbox.mode === 'read_only' ||
      !(opts.owner === true || opts.isOwner === true) || !promotion || flags.lessonCandidates === false ||
      metrics.promotionAllowed === false || (safety ? safety.halted !== false : inbox.safetyHalted !== false) || inbox.error);
    const details = new Map(list(inbox.candidates || opts.candidates).map(c => [c.candidateId, c]));
    const items = list(inbox.items ?? [...details.values()]).map(row => {
      const detail = details.get(row.candidateId);
      const state = ['conflict', 'retracted', 'superseded'].includes(detail?.state) ? detail.state : row.state;
      const packet = row.packet ?? detail?.packet ?? own(opts.packets, row.candidateId);
      return { ...detail, ...row, packet, handoffId: row.handoffId ?? packet?.handoffId, state };
    });
    return { items, rec, metrics, safety, flags, halted, broken, offline, locked, promotion, flagged: list(inbox.flaggedCards) };
  }
  function recommendations(m) {
    const messages = { INDEXING: '색인 중', EMPTY: '검증된 후보가 없습니다', DISABLED: '추천 기능이 꺼져 있습니다.',
      HALTED: '안전 문제로 추천을 중단했습니다.', STALE_DROPPED: '추천 정보가 변경되었습니다. 다시 읽어 주세요.' };
    const status = m.halted ? 'HALTED' : m.offline ? 'OFFLINE' : m.flags.lessonRecommendations === false ? 'DISABLED' : m.rec.status;
    if (status !== 'OK') return meta(own(messages, status) || '추천을 확인할 수 없습니다.');
    const cards = list(m.rec.cards).filter(c => !m.flagged.some(f => f.cardId === c.cardId) &&
      !m.items.some(i => i.candidateId === c.candidateId && i.state !== 'verified')).slice(0, 3);
    if (!cards.length) return meta('추천을 확인할 수 없습니다.');
    return h('ul', 'li-strip', cards.map(c => h('li', 'li-rec', h('strong', {}, c.conclusion || c.symptomKey),
      c.exception && meta('예외 · ', c.exception), c.usage && meta('표시 ', c.usage.shown, ' · 인용 ', c.usage.cited,
        ' · 적용 ', c.usage.applied, ' · 철회 ', c.usage.reversed), source(c))));
  }
  function ledger(m) {
    const { D, N, rate } = m.metrics.cohort || m.metrics;
    const valid = Number.isSafeInteger(D) && Number.isSafeInteger(N) && N >= 0 && N <= D;
    const measured = valid && D > 0 && rate !== null;
    const pass = measured && BigInt(N) * 100n >= BigInt(D) * 95n;
    // Truncate before converting to Number: a failing cohort must never display 95%.
    const percent = measured ? Number(BigInt(N) * 100000n / BigInt(D)) / 1000 : null;
    const count = kind => m.broken || !Array.isArray(m.safety?.faults) ? '미확인'
      : m.safety.faults.filter(f => f.kind === kind).length;
    return h('section', 'li-ledger', line(h('h3', {}, '최근 7일 · 95% 기준'),
      h('strong', { 'data-ledger': measured ? pass ? 'pass' : 'below' : 'unknown' },
        measured ? `${percent}% · ${pass ? '충족' : '미달'}` : '미집계')),
    meta(valid ? `정상 접수(N) ${N} / 전체(D) ${D} · ` : '', '승인·피드백 제외'),
    meta('잘못된 등록 ', count('bad_promotion'), ' · 유출 ', count('leak'), ' · 철회 오류 ', count('retraction_fault')));
  }
  function packetText(c) {
    const p = c.packet;
    if (!p || !c.handoffId || p.tool !== 'memento_capture' || p.autoExecute !== false || p.ownerOnly !== true ||
      p.handoffId !== c.handoffId || p.candidateId !== c.candidateId || p.payload?.handoffId !== c.handoffId) return '';
    return JSON.stringify({ tool: p.tool, handoffId: p.handoffId, autoExecute: false, ownerOnly: true, payload: p.payload });
  }
  function actions(c) {
    const partial = ['card_written', 'link_written'].includes(c.state);
    if (!own(states, c.state) || ['retracted', 'superseded'].includes(c.state)) return [];
    const next = c.state === 'candidate' ? ['prepare_capture'] : c.state === 'conflict' ? ['review_conflict']
      : partial ? ['confirm_capture'] : c.state === 'prepared'
        ? [packetText(c) ? 'lesson-copy' : 'prepare_capture', 'confirm_capture'] : [];
    return [...next, 'recheck', 'retract'];
  }
  function row(c, locked) {
    const { state, candidateId, condition, verifier } = c;
    const scope = typeof condition === 'string' ? condition : [condition?.component, ...list(condition?.platforms),
      condition?.versionRange, condition?.scenario].filter(Boolean).join(' · ');
    const at = new Date(verifier?.verifiedAt ?? c.verifiedAt);
    const packet = !locked && state === 'prepared' && packetText(c);
    const controls = actions(c).map(act => button(act, candidateId, locked || (act === 'confirm_capture' && !c.handoffId),
      act === 'confirm_capture' && state !== 'prepared' ? '연결 다시 확인'
        : act === 'prepare_capture' && state === 'prepared' ? '인계 내용 받기' : null));
    return h('li', { class: 'li-row', 'data-state': state, 'data-candidate': candidateId },
      line(h('span', 'chip li-state', own(states, state) || '상태 미확인'), h('strong', {}, c.symptomKey || c.text || candidateId),
        c.rev && meta('v', c.rev), Number.isFinite(at.getTime()) && meta('검증 ', at.toISOString().slice(0, 16).replace('T', ' '), ' UTC')),
      c.text && c.symptomKey && h('p', {}, c.text), scope && meta('조건 · ', scope), c.conclusion && h('p', {}, c.conclusion),
      c.exception && meta('예외 · ', c.exception), c.cardId && meta('메멘토 ', c.cardId, ' · r', c.cardRev),
      state === 'conflict' && h('p', 'li-warn', c.conflictReason || c.conflict?.reason || '조건이 겹치지만 결론이 다릅니다. 두 근거를 비교하세요.'),
      c.paused && meta('등록이 보류되었습니다. 기존 카드와 연결을 다시 확인하세요.'),
      packet && h('details', {}, h('summary', {}, '소유자 전용 · 메멘토 인계 내용'), h('pre', {}, packet)),
      line(source(c), controls));
  }
  function view(inbox, opts) {
    if (opts.publicMode || opts.public) return meta('공개 모드에서는 교훈 후보함을 숨깁니다.');
    const m = model(inbox, opts);
    const error = inbox.error || opts.error;
    const faults = { bad_promotion: '잘못된 등록', leak: '정보 유출', retraction_fault: '철회 처리 오류' };
    const reasons = new Set(list(m.safety?.faults).map(f => own(faults, f.kind)).filter(Boolean));
    return h('section', 'lesson-inbox', line(h('h2', {}, '교훈 후보함'), opts.refreshable && button('lesson-refresh')),
      m.halted && h('p', { class: 'li-stop', role: 'alert' }, '등록 중단 · ',
        m.broken ? 'safety.json을 읽을 수 없습니다.' : [...reasons].join(' · ') || '안전 오류를 확인하세요.'),
      m.offline && h('p', 'li-warn', '메멘토에 연결할 수 없습니다. 읽기 전용으로 표시합니다.'),
      m.locked && !m.offline && meta('읽기 전용 · ', m.flags.lessonCandidates === false ? '후보 수집이 꺼져 있습니다.'
        : !m.promotion ? '교훈 등록이 꺼져 있습니다.' : '등록 권한과 안전 상태를 확인하세요.'),
      error && h('p', { role: 'alert' }, '읽지 못했습니다. ', error.message || error),
      h('p', { role: 'status' }, opts.message), h('section', {}, h('h3', {}, '추천 교훈'), recommendations(m)),
      h('section', {}, h('h3', {}, '후보 목록'), m.items.length ? h('ul', {}, m.items.map(c => row(c, m.locked)))
        : meta(error || m.offline || !Array.isArray(inbox.items) ? '후보 목록 미확인' : '등록된 후보가 없습니다.')),
      m.flagged.length > 0 && h('section', 'li-flagged', h('h3', {}, '철회됨 · 소유자 확인 필요'),
        h('p', {}, '소유자가 메멘토에서 직접 카드 상태를 변경하세요.'),
        m.flagged.map(f => line(h('code', {}, f.cardId), meta('r', f.cardRev, ' · ', f.reason), source(f)))),
      ledger(m));
  }
  const render = (inbox, opts = {}) => emit(view(inbox || {}, opts));

  const mounts = new WeakMap();
  function mount(root, options = {}) {
    mounts.get(root)?.destroy();
    const { projectId, token, onAction, onOpenSource } = options;
    const file = g.location?.protocol === 'file:' || options.protocol === 'file:';
    const live = !file && !options.publicMode && !options.public && options.live !== false;
    const remote = Boolean(live && token && project.test(projectId));
    const opts = { ...options, refreshable: remote, readOnly: options.readOnly || !live || (!remote && !onAction) };
    const life = new AbortController();
    let inbox = options.inbox || {}, epoch = 0, busy = false, pendingRefresh = false;
    function draw(message) {
      if (life.signal.aborted) return;
      root.replaceChildren(emit(view(inbox, { ...opts, message }), root.ownerDocument));
    }
    async function request(url, body) {
      const headers = { 'X-Board-Token': token };
      if (body) headers['Content-Type'] = 'application/json';
      const result = await (options.fetch || g.fetch)(url, {
        cache: 'no-store', mode: 'same-origin', redirect: 'error', headers, method: body ? 'POST' : 'GET',
        body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.any([life.signal, AbortSignal.timeout(15000)])
      });
      const data = await result.json();
      if (!result.ok && !data?.code) throw new Error('요청 실패');
      return data;
    }
    function update(next) { ++epoch; inbox = next || {}; draw(); }
    async function refresh() {
      if (!remote || life.signal.aborted) return;
      if (busy) { pendingRefresh = true; return; }
      const run = ++epoch;
      const page = Number.isSafeInteger(opts.page) && opts.page >= 0 ? opts.page : 0;
      const get = url => request(url).catch(() => null);
      const [data, recommendations, metrics, links] = await Promise.all([
        opts.flags?.lessonCandidates === false ? { code: 'DISABLED', readOnly: true }
          : get(`/lessons/candidates/${projectId}/${page}.json`),
        opts.flags?.lessonRecommendations === false ? { status: 'DISABLED' }
          : get(`/lessons/recommendations/${projectId}.json`),
        get('/lessons/metrics.json'), get('/lessons/links.json')
      ]);
      if (run !== epoch) return;
      const disabled = data?.code === 'DISABLED';
      const failed = [data, recommendations, metrics, links].some(r => !r || (r.ok === false && r.code !== 'DISABLED'));
      const fresh = data?.inbox ?? data;
      const rows = Array.isArray(fresh?.items) || Array.isArray(fresh?.candidates) ? {} : inbox;
      const next = { ...rows, ...data, ...fresh, recommendations: recommendations || {}, metrics, links };
      if (disabled) next.flags = { ...next.flags, lessonCandidates: false };
      update(failed || (!disabled && rows === inbox) ? { ...next, readOnly: true, error: '연결을 확인하고 다시 읽어 주세요.' } : next);
    }
    async function click(event) {
      const target = event.target.closest('button[data-act]');
      if (!target || target.disabled || !root.contains(target) || busy || life.signal.aborted) return;
      const { act, id, path } = target.dataset;
      if (act === 'lesson-open-source' && pathOf({ path })) {
        if (onOpenSource) onOpenSource(path);
        else g.location.assign(file ? '#' + path : path);
        return;
      }
      if (act === 'lesson-refresh') return refresh();
      const m = model(inbox, opts);
      const c = m.items.find(i => i.candidateId === id);
      if (m.locked || !c || !actions(c).includes(act) || (act === 'confirm_capture' && !c.handoffId)) return;
      if (act === 'retract' && !(options.confirmRetract || g.confirm)?.('이 교훈을 철회하시겠습니까?')) return;
      busy = true;
      const run = ++epoch;
      const controls = root.querySelectorAll('button:enabled');
      controls.forEach(b => { b.disabled = true; });
      const status = root.querySelector('[role=status]');
      status.textContent = '처리 중';
      try {
        if (act === 'lesson-copy') {
          await (options.copy ? options.copy(packetText(c)) : g.navigator.clipboard.writeText(packetText(c)));
          status.textContent = '인계 내용을 복사했습니다.';
          return;
        }
        const payload = { action: act, projectId: c.projectId || projectId, candidateId: id };
        if (act === 'confirm_capture') payload.handoffId = c.handoffId;
        if (act === 'retract') Object.assign(payload, { subjectId: id, reason: 'revocation' });
        const result = await (onAction ? onAction(payload) : request('/lessons/action', payload));
        if (run !== epoch) return;
        if (!result || typeof result.ok !== 'boolean') throw new Error('결과 미확인');
        const patch = { state: result.state || c.state, handoffId: result.handoffId ?? c.handoffId,
          cardId: result.cardId ?? c.cardId, cardRev: result.cardRev ?? c.cardRev, packet: result.packet ?? c.packet,
          paused: result.paused, linkPath: result.path ?? result.packet?.sourceRef ?? c.linkPath };
        if (act === 'retract' && result.ok) patch.state = 'retracted';
        inbox = result.inbox || { ...inbox, items: m.items.map(i => i === c ? { ...c, ...patch } : i),
          flaggedCards: result.flaggedCards || m.flagged, recommendations: act === 'retract' ? {} : inbox.recommendations };
        if (result.readOnly || result.safety?.halted || ['MEMENTO_UNAVAILABLE', 'PRE_RESPONSE_DISCONNECT',
          'PROMOTION_DISABLED', 'OWNER_REQUIRED', 'SAFETY_HALTED'].includes(result.code)) {
          inbox = { ...inbox, ...result, readOnly: true };
        }
        draw(result.ok ? '처리했습니다.' : `처리하지 못했습니다. ${text(result.code)}`);
      } catch {
        if (run === epoch) status.textContent = act === 'lesson-copy' ? '복사하지 못했습니다. 인계 내용을 직접 복사하세요.'
          : '결과를 확인할 수 없습니다. 다시 읽어 주세요.';
      } finally {
        busy = false;
        controls.forEach(b => { b.disabled = false; });
        if (pendingRefresh) { pendingRefresh = false; await refresh(); }
      }
    }
    function destroy() {
      if (life.signal.aborted) return;
      ++epoch; life.abort(); root.removeEventListener('click', click); mounts.delete(root);
    }
    root.addEventListener('click', click);
    draw(remote && !options.inbox ? '교훈 후보함을 읽는 중' : '');
    const api = { update, refresh, destroy, host: root, get snapshot() { return inbox; },
      ready: options.inbox && !options.refreshOnMount ? Promise.resolve() : refresh() };
    mounts.set(root, api);
    return api;
  }
  g.BriefLessonInbox = { render, mount, renderCardBacklink };
})(globalThis);
