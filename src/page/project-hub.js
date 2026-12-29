/* Project detail -> escaped markup. The shell owns insertion; bind its persistent container once. */
(function (g) {
  'use strict';
  const tabs = { progress: '진행', decisions: '결정', compare: '화면 비교', results: '결과', knowledge: '지식' };
  const esc = value => g.BriefView?.escapeHtml ? g.BriefView.escapeHtml(value)
    : String(value ?? '').replace(/[&<>"'`]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;', '`': '&#96;' }[c]));
  const list = value => Array.isArray(value) ? value : [];
  const time = value => {
    const date = new Date(value);
    return value != null && Number.isFinite(date.getTime())
      ? `<time datetime="${date.toISOString()}">${date.toLocaleString('ko-KR')}</time>` : '확인 불가';
  };
  const historical = v => v?.readOnly === true || v?.rev < v?.latestRev;
  const path = value => {
    const route = g.BriefBoardRouter?.parseBoardRoute(value);
    return route ? ` data-board-path="${esc(g.BriefBoardRouter.pathOf(route))}"` : ' disabled';
  };
  function lookup() {
    return `<form class="ph-lookup" aria-label="조회 ID로 열기" data-lookup novalidate>
      <strong>조회 ID로 열기</strong><label for="ph-lookup">조회 ID</label>
      <input id="ph-lookup" name="lookupId" autocomplete="off" spellcheck="false" aria-describedby="ph-hint ph-result">
      <button type="submit">열기</button><small id="ph-hint">12자를 입력하세요</small>
      <span id="ph-result" role="status"></span></form>`;
  }
  function header(p) {
    const f = p.freshness;
    const freshness = f?.errors?.length ? '갱신 오류' : f?.clockSkew ? '시각 확인 필요'
      : f?.projection?.expired ? '집계 갱신 필요' : f?.report?.stale ? '보고 오래됨'
      : f?.report?.fresh && f.projection?.fresh ? '최신' : '최신 여부 미확인';
    const owner = list(p.sessions).find(s => s.id === p.ownerSessionId);
    return `<header class="ph-head"><div>
      <span class="ph-status" data-status="${esc(p.statusKey)}">${esc(p.status || '상태 미확인')}</span>
      <h1 tabindex="-1">${esc(p.name)}</h1><p>다음 행동 · ${esc(p.nextAction || '미정')}</p>
      <p class="ph-meta">담당자 ${esc(owner?.title || p.ownerSessionId || '미지정')} · 근거 ${time(p.evidenceAt)} · ${freshness}</p>
      </div>${lookup()}</header>`;
  }
  function navigation(p, rows) {
    const projects = rows.some(row => row.projectId === p.projectId) ? rows : [p, ...rows];
    return `<nav class="ph-nav" aria-label="로드맵과 프로젝트">
      <button type="button" data-sh="view" data-key="plans">로드맵</button>
      <strong>프로젝트</strong><button type="button" data-projects aria-expanded="false">프로젝트</button>
      ${projects.map(row => `<button type="button" data-project-id="${esc(row.projectId)}"
        ${row.projectId === p.projectId ? 'aria-current="page"' : ''}${path('/p/' + row.projectId)}>${esc(row.name)}</button>`).join('')}</nav>`;
  }
  function progress(p) {
    const stages = list(p.stageProgress).map(s => {
      const plans = list(p.plans).filter(plan => plan.stageId === s.stageId);
      const label = `<span>${esc(s.label)}</span><strong>${esc(s.display || '미집계')}</strong>`;
      if (!plans.length) return `<li>${label}</li>`;
      return `<li><details data-stage="${esc(s.stageId)}"><summary>${label}</summary>` +
        plans.map(plan => `<details data-plan="${esc(plan.planInstanceId)}"><summary>${esc(plan.slug || plan.planId || '계획')}</summary>
          <p>${esc(plan.path)}</p>${list(p.reports).filter(group => group.sourceSessionId === plan.ownerSessionId)
            .flatMap(group => list(group.revisions).map(v => source(p, v))).join(' ')}</details>`).join('') + '</details></li>';
    }).join('');
    return `<h2>단계별 진행</h2><div class="ph-label"><span>단계</span><span>완료/전체</span></div>
      ${stages ? `<ul class="ph-stages">${stages}</ul>` : '<p>계획 미작성</p>'}
      <details><summary>대화와 작업자 ${list(p.sessions).length}</summary>
      ${list(p.sessions).map(s => `<details><summary>${esc(s.title || s.id)} · ${s.closed ? '종료' : '대화'}</summary>
        <button type="button" data-sh="open" data-sid="${esc(s.id)}">대화 열기</button>
        ${list(s.live?.workers || s.workers).map(w => `<p>${esc(w.name || w.id)} · ${esc(w.state)}</p>`).join('')}
        <div data-assignee="${esc(s.id)}"></div></details>`).join('')}</details>`;
  }

  function source(project, version) {
    if (!version?.reportId || !version.rev) return '';
    const route = `/p/${project.projectId}/r/${version.reportId}/v/${version.rev}`;
    return `<button type="button"${path(route)}>원본 r${esc(version.rev)} 보기</button>`;
  }
  function statusChip(labels, state) {
    const known = typeof state === 'string' && Object.hasOwn(labels, state);
    return `<span class="ph-status" data-status="${known ? esc(state) : 'unknown'}">${known ? labels[state] : '미확인'}</span>`;
  }
  function decisions(p) {
    const labels = { open: '결정 대기', held: '보류', answered: '답변 완료', closed: '종료', superseded: '대체됨' };
    return '<h2>결정 기록</h2>' + (list(p.decisions).map(d => {
      const state = d.supersededBy ? 'superseded' : d.answered ? 'answered' : d.closed ? 'closed' : d.held ? 'held' : d.status || 'open';
      const ref = `/p/${p.projectId}/decision/${d.decisionRef}`;
      return `<article data-decision-ref="${esc(d.decisionRef)}" tabindex="-1">
        ${statusChip(labels, state)}
        <h3>${esc(d.question)}</h3><p>${esc(d.answer?.text || d.reason)}</p>
        <button type="button"${path(ref)}>원본 결정 보기</button>${source(p, d.sourceRevision || d)}</article>`;
    }).join('') || '<p>결정 기록이 없습니다.</p>');
  }
  function conditions(image) {
    const c = image?.conditions || image || {}, v = c.viewport;
    return { viewport: typeof v === 'object' && v ? `${v.width || v.w}×${v.height || v.h}` : v,
      theme: c.theme, fontScale: c.fontScale, dpr: c.dpr, buildId: c.buildId, state: c.state, seed: c.seed };
  }
  function mismatches(before, after) {
    const a = conditions(before), b = conditions(after);
    return Object.keys(a).filter(k => {
      if (k === 'state' || k === 'seed') return a[k] !== b[k];
      return !a[k] || a[k] !== b[k] || (k === 'viewport' && String(a[k]).includes('undefined'));
    });
  }
  function capture(version) {
    const image = version?.payload?.images?.[0];
    return image && { ...image, rev: version.rev, reportId: version.reportId };
  }
  function pinRow(pin, i, route) {
    const r = pin.receipt || {};
    const receipt = r.proven && r.acknowledgedAt ? '수신 확인됨' : r.failed ? '전송 실패'
      : r.dispatchedAt ? '전송됨' : r.acceptedAt ? '접수됨' : '접수 대기';
    const status = { queued: '접수', in_progress: '작업 중', review_requested: '검토 요청', resolved: '해결' };
    return `<li><button type="button" data-pin-id="${esc(pin.pinId)}" id="ph-pin-${i}" aria-pressed="false">
      핀 ${i + 1} · ${esc(pin.text)}</button>
      ${statusChip(status, pin.status)} ${receipt}
      <button type="button"${path(route + '/pin/' + pin.pinId)}>핀 ${i + 1} 원본 보기</button></li>`;
  }
  function compare(p, ui, ctx) {
    const pair = ctx.comparison || p.comparison, versions = p.reports?.find(r => capture(r.revisions?.[0]))?.revisions;
    const before = pair?.before || capture(versions?.[1]), after = pair?.after || capture(versions?.[0]);
    if (!after) return '<h2>화면 비교</h2><p>비교할 화면이 없습니다.</p>';
    const diff = mismatches(before, after);
    const pins = ui.publicMode || ctx.publicMode ? [] : list(pair?.pins || p.feedback?.flatMap(f =>
      !f.deletedAt && f.image?.sha256 && f.image.sha256 === after.sha256 && f.image.rev === after.rev ? list(f.pins) : []));
    function frame(image, label) {
      if (!image) return '<p>이전 화면이 없습니다.</p>';
      const c = conditions(image);
      const src = image.src || (g.location?.protocol === 'file:' ? '' : '/') + `assets/${image.sha256}.${image.ext}`;
      const img = g.BriefConvo?.reportImage({ ...image, src, alt: image.alt || label + ' 화면' }, true);
      const markers = image === after ? g.BriefFeedbackView?.markers(pins) : '';
      const info = [c.viewport, c.theme, c.fontScale, c.dpr, c.buildId].filter(Boolean);
      return `<figure><figcaption>${label} r${esc(image.rev)}${info.length ? ' · ' + esc(info.join(' · ')) : ''}</figcaption>
        <div class="ph-media fb">${img || '그림을 보여 줄 수 없음'}${markers || ''}</div>${source(p, image)}</figure>`;
    }
    return `<h2>화면 비교</h2><div class="ph-compare" data-side="after">
      ${diff.length ? `<p role="status">참고용 (조건 불일치) · ${diff.join(', ')}</p>` : '<button type="button" data-compare="diff" aria-pressed="false">차이 겹쳐 보기</button>'}
      <button type="button" data-compare="before" aria-pressed="false">이전 보기</button>
      <button type="button" data-compare="after" aria-pressed="true">현재 보기</button>
      <button type="button" data-compare="zoom" aria-pressed="false">확대</button>
      <div class="ph-frames">${frame(before, '이전')}${frame(after, '현재')}</div>
      <ol>${pins.map((pin, i) => pinRow(pin, i, `/p/${p.projectId}/r/${after.reportId}/v/${after.rev}`)).join('')}</ol></div>`;
  }
  function results(p) {
    const items = p.artifacts || list(p.reports).flatMap(group => list(group.revisions));
    return '<h2>결과 버전</h2>' + (list(items).map(item => {
      const missing = item.missing || item.readable === false || ['missing', 'unreadable'].includes(item.state);
      const status = missing ? '파일을 열 수 없음' : item.applied || item.state === 'applied' ? '적용' : '생성';
      return `<article><h3>${esc(item.name || item.payload?.title)} · r${esc(item.rev)}</h3>
        <p>${status} · 마지막 확인 ${time(item.lastCheckedAt)}</p>${missing
          ? `<p role="alert">복구 담당자 ${esc(item.recoveryOwner || p.ownerSessionId || '미지정')} · 원본 파일과 읽기 권한을 확인하세요.</p>`
          : source(p, item)}</article>`;
    }).join('') || '<p>등록한 결과가 없습니다.</p>');
  }
  function knowledge(p, ui, ctx) {
    const lessons = ctx.lessons || p.lessons;
    if (g.BriefLessonInbox) {
      return `<div data-lesson-inbox>${g.BriefLessonInbox.render(lessons, {
        readOnly: true, flags: ctx.flags, publicMode: ctx.publicMode || ui.publicMode
      })}</div>`;
    }
    const cards = list(lessons?.items).filter(item => item.verified === true);
    const status = lessons?.state === 'INDEXING' ? '색인 중' : lessons?.state === 'EMPTY' ? '검증된 후보가 없습니다'
      : cards.length ? '' : '교훈 후보를 불러올 수 없습니다.';
    return `<h2>교훈 후보함</h2><div data-lesson-inbox><p role="status">${status}</p>
      ${cards.map(card => `<article><h3>${esc(card.claim)}</h3><button type="button"${path(card.path)}>근거 열기</button></article>`).join('')}</div>`;
  }

  // The shell replaces the main region on navigation, but tab changes only toggle hidden.
  function mountLessons(root, options) {
    const host = root.querySelector('[data-lesson-inbox]');
    if (!host || !g.BriefLessonInbox) return null;
    return g.BriefLessonInbox.mount(host, {
      ...options, onOpenSource: path => options.router.navigate(path)
    });
  }

  function render(project, ui = {}, ctx = {}) {
    if (!project) return `<section class="ph" role="status">${ctx.loading ? '프로젝트를 불러오는 중' : '프로젝트를 열 수 없습니다. 다시 확인하세요.'}</section>`;
    const active = Object.hasOwn(tabs, ui.hubTab) ? ui.hubTab : 'progress';
    const v = ctx.reportVersion || ui.reportVersion;
    const banner = historical(v) ? `<p class="ph-version" role="status">과거 리비전 r${esc(v.rev)} 읽기 전용
      <button type="button" data-act="rev-latest"${path(`/p/${project.projectId}/r/${v.reportId}/v/${v.latestRev}`)}>최신 r${esc(v.latestRev)}으로 이동</button></p>` : '';
    const names = Object.keys(tabs);
    const panels = { progress, decisions, compare, results, knowledge };
    return `<div class="ph" data-hub="${esc(project.projectId)}">
      ${navigation(project, list(ctx.rows || ctx.projects?.rows))}<div class="ph-main">${header(project)}${banner}
      <div class="stabs ph-tabs" role="tablist" aria-label="프로젝트 보기">${names.map(name => `<button type="button"
        role="tab" id="ph-tab-${name}" data-hub-tab="${name}" aria-controls="ph-${name}" aria-selected="${active === name}"
        tabindex="${active === name ? 0 : -1}">${tabs[name]}</button>`).join('')}</div>
      ${names.map(name => `<section role="tabpanel" id="ph-${name}" aria-labelledby="ph-tab-${name}"
        tabindex="0"${name === active ? '' : ' hidden'}>${panels[name](project, ui, ctx)}</section>`).join('')}</div></div>`;
  }
  function bind(root, ctx) {
    const { router } = ctx;
    const ui = () => ctx.state?.ui || ctx.ui || {};
    const all = selector => Array.from(root.querySelectorAll(selector));
    let composing = false, submission = 0;
    function tab(button) {
      ui().hubTab = button.getAttribute('data-hub-tab');
      for (const item of all('[data-hub-tab]')) {
        item.ariaSelected = String(item === button);
        item.tabIndex = item === button ? 0 : -1;
        root.querySelector('#' + item.getAttribute('aria-controls')).hidden = item !== button;
      }
      button.focus();
      ctx.onTab?.(ui().hubTab);
    }
    function pin(button) {
      if (!button) return;
      const pins = all('[data-pin-id]');
      for (const item of pins) item.ariaPressed = String(item === button);
      for (const marker of all('.fb-pin')) marker.ariaPressed = String(Number(marker.getAttribute('data-pin')) === pins.indexOf(button));
      ui().focusPinId = button.getAttribute('data-pin-id');
      button.focus();
      ctx.onPin?.(ui().focusPinId);
    }
    async function submit(form) {
      if (composing) return;
      const id = ++submission, input = form.querySelector('input'), message = form.querySelector('[role="status"]');
      message.textContent = '확인 중';
      const result = await router.jump(input.value);
      if (id !== submission) return;
      message.textContent = result.ok || result.ignored ? '' : result.message;
      if (!result.ok && !result.ignored) input.focus();
    }
    function keydown(event) {
      const b = event.target, form = b.closest('[data-lookup]');
      if (!form && !b.closest('[data-hub]')) return;
      if (form && event.key === 'Enter' && b.tagName === 'INPUT') {
        if (event.isComposing || composing || event.keyCode === 229) return;
        event.preventDefault();
        return submit(form);
      }
      const isTab = b.hasAttribute('data-hub-tab'), isPin = b.hasAttribute('data-pin-id') || b.hasAttribute('data-pin');
      if (!isTab && !isPin) return;
      const items = all(isTab ? '[data-hub-tab]' : '[data-pin-id]');
      const index = b.hasAttribute('data-pin') ? Number(b.getAttribute('data-pin')) : items.indexOf(b);
      const move = { ArrowLeft: index - 1, ArrowRight: index + 1, ArrowUp: index - 1, ArrowDown: index + 1,
        Home: 0, End: items.length - 1, Enter: index, ' ': index };
      if (!Object.hasOwn(move, event.key)) return;
      event.preventDefault();
      (isTab ? tab : pin)(items[(move[event.key] + items.length) % items.length]);
    }
    function click(event) {
      const b = event.target.closest('button');
      if (!b || b.disabled) return;
      if (b.hasAttribute('data-board-path')) return router.navigate(b.getAttribute('data-board-path'));
      if (b.getAttribute('data-act') === 'rev-latest' && ui().reportVersion) {
        const { projectId, reportId, latestRev } = ui().reportVersion;
        return router.navigate({ kind: 'report', projectId, reportId, rev: latestRev });
      }
      if (!b.closest('[data-hub]')) return;
      if (b.hasAttribute('data-projects')) { b.ariaExpanded = String(b.ariaExpanded !== 'true'); return; }
      if (b.hasAttribute('data-hub-tab')) return tab(b);
      if (b.hasAttribute('data-pin-id')) return pin(b);
      const compare = b.closest('.ph-compare');
      if (!compare) return;
      if (b.hasAttribute('data-pin')) return pin(all('[data-pin-id]')[Number(b.getAttribute('data-pin'))]);
      const action = b.getAttribute('data-compare');
      if (action === 'zoom' || action === 'diff') b.ariaPressed = String(compare.classList.toggle('is-' + action));
      if (action === 'before' || action === 'after') {
        compare.classList.toggle('is-before', action === 'before');
        for (const side of ['before', 'after']) compare.querySelector(`[data-compare="${side}"]`).ariaPressed = String(side === action);
      }
    }
    function assignee(event) {
      const host = event.target.open && event.target.querySelector('[data-assignee]');
      if (!host || host.parentElement !== event.target || !g.BriefAssigneePanel) return;
      const locked = historical(ctx.reportVersion || ui().reportVersion);
      g.BriefAssigneePanel.render(host, ctx.model || ctx.state?.model || ctx.project, { ...ui(), live: !locked && ui().live },
        { ...ctx.assignee, publicMode: ctx.publicMode, source: 'hub', sid: host.getAttribute('data-assignee') });
    }
    const handlers = { click, keydown, toggle: assignee,
      compositionstart(e) { if (e.target.closest('[data-lookup]')) composing = true; },
      compositionend() { composing = false; },
      submit(e) {
        if (!e.target.hasAttribute('data-lookup')) return;
        e.preventDefault();
        if (!e.isComposing) return submit(e.target);
      } };
    for (const [name, handle] of Object.entries(handlers)) root.addEventListener(name, handle, name === 'toggle');
    return () => {
      submission++;
      for (const [name, handle] of Object.entries(handlers)) root.removeEventListener(name, handle, name === 'toggle');
    };
  }
  g.BriefProjectHub = { render, lookup, mismatches, bind, mountLessons };
})(typeof globalThis !== 'undefined' ? globalThis : this);
