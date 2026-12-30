/* Project detail -> escaped markup. The shell owns insertion; bind its persistent container once. */
(function (g) {
  'use strict';
  // One order, including persisted IDs written by the standalone router.
  const tabs = [
    ['progress', 'roadmap', '진행', '로드맵'],
    ['decisions', 'decisions', '결정', '진척·결정'],
    ['compare', 'compare', '화면 비교', '결과물 비교'],
    ['results', 'feedback', '결과', '핀 피드백'],
    ['knowledge', 'memento', '지식', '메멘토']
  ];
  const tabId = (id, hybrid) => (tabs.find(([a, b]) => a === id || b === id) || tabs[0])[hybrid ? 1 : 0];
  const esc = value => g.BriefView?.escapeHtml ? g.BriefView.escapeHtml(value)
    : String(value ?? '').replace(/[&<>"'`]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;', '`': '&#96;' }[c]));
  const list = value => Array.isArray(value) ? value : [];
  const time = value => {
    const date = new Date(value);
    return value != null && Number.isFinite(date.getTime())
      ? `<time datetime="${esc(date.toISOString())}">${esc(date.toLocaleString('ko-KR'))}</time>` : '확인 불가';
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
      <button type="submit"><span>열기</span></button><small id="ph-hint">12자를 입력하세요</small>
      <span id="ph-result" role="status"></span></form>`;
  }
  function elapsed(at, generatedAt, fallback) {
    const millis = value => typeof value === 'string' ? Date.parse(value) : Number.isFinite(value) ? value : NaN;
    const ms = at == null ? fallback : millis(generatedAt) - millis(at);
    if (!Number.isFinite(ms)) return '미확인';
    if (ms < 0) return '시각 확인 필요';
    const minutes = Math.floor(ms / 60000);
    return minutes < 1 ? '방금' : minutes < 60 ? `${minutes}분 전` :
      minutes < 1440 ? `${Math.floor(minutes / 60)}시간 전` : `${Math.floor(minutes / 1440)}일 전`;
  }
  function header(p, rows, { hybrid, generatedAt }) {
    const f = p.freshness;
    const at = p.evidenceAt ?? p.lastActivityAt ?? f?.report?.lastActivityAt ?? f?.report?.at;
    const age = elapsed(at, generatedAt ?? p.generatedAt ?? Date.now(), f?.report?.ageMs);
    const freshness = f?.clockSkew ? '시각 확인 필요'
      : f?.projection?.expired ? '집계 갱신 필요' : f?.report?.stale ? '보고 오래됨'
      : f?.report?.fresh && f.projection?.fresh ? '보고 최신' : '최신 여부 미확인';
    const owner = list(p.sessions).find(s => s.id === p.ownerSessionId);
    const icons = ['message-square', 'target', 'layout-grid', 'refresh-cw'];
    const index = Math.max(0, rows.findIndex(row => row.projectId === p.projectId)) % icons.length;
    const emblem = `<span class="emblem e${index}" aria-hidden="true">${g.BriefIcons?.icon(icons[index]) || ''}</span>`;
    const stage = list(p.stageProgress).find(s => s.stageId === p.activeStageId) ||
      list(p.stageProgress).find(s => s.kind === 'counted' && s.doneConfirmed < s.denominator);
    const step = p.activeStep || stage?.label;
    const errors = list(f?.errors).map(e => esc(e.message || e.code || '갱신 오류'));
    return `<header class="ph-head${hybrid ? ' detail' : ''}"><div>
      <div class="ph-line">${hybrid ? emblem : ''}<h1 tabindex="-1">${esc(p.name)}</h1></div>
      <div class="ph-line"><span class="${hybrid ? 'state' : 'ph-status'}" data-status="${esc(p.statusKey)}">${esc(p.status || '상태 미확인')}</span>
      <p>${hybrid && step ? esc(step) + ' · ' : '다음 행동 · '}${esc(p.nextAction || p.summary || p.reason || '미정')}</p></div>
      <p class="ph-meta">담당자 ${esc(owner?.title || p.ownerSessionId || '미지정')} · 근거 ${time(at)}
      ${age === freshness ? '' : esc(age) + ' · '}${freshness}${errors.length ? ' · 갱신 오류: ' + errors.join(' · ') : ''}</p>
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
  function progress(p, hybrid) {
    const stages = list(p.stageProgress).map((s, i) => {
      const plans = list(p.plans).filter(plan => plan.stageId === s.stageId);
      const meter = hybrid && s.kind === 'counted' && s.denominator > 0
        ? `<progress aria-label="${esc(s.label)} 완료/전체" value="${esc(s.doneConfirmed)}" max="${esc(s.denominator)}"></progress>` : '';
      const count = `<strong>${esc(s.display || '미집계')}</strong>`;
      const label = hybrid ? `<span class="phase"><span>${String(i + 1).padStart(2, '0')}</span>
        <b>${esc(s.label)}</b><span class="meter">${count}${meter}</span></span>` : `<span>${esc(s.label)}</span>${count}`;
      if (!plans.length) return `<li>${label}</li>`;
      return `<li><details data-stage="${esc(s.stageId)}"><summary>${label}</summary>` +
        plans.map(plan => `<details data-plan="${esc(plan.planInstanceId)}"><summary>${esc(plan.slug || plan.planId || '계획')}</summary>
          <p>${esc(plan.path)}</p>${list(p.reports).filter(group => group.sourceSessionId === plan.ownerSessionId)
            .flatMap(group => list(group.revisions).map(v => source(p, v))).join(' ')}</details>`).join('') + '</details></li>';
    }).join('');
    return `<div class="ph-line"><h2>${hybrid ? '프로젝트 로드맵' : '단계별 진행'}</h2>
      ${hybrid ? '<button type="button" class="control" data-sh="view" data-key="plans">전체 로드맵</button>' : ''}</div>
      <div class="ph-label"><span>단계</span><span>완료/전체</span></div>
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
  // Mirror reportDecisionIds in report-versions.mjs. Never downgrade a stale report choice to /answer.
  function decisionOptions(p, d, locked) {
    const group = list(p.reports).find(r => {
      const head = r.revisions?.[0], data = head?.payload;
      if (r.reportId === (d.reportId || d.sourceRevision?.reportId)) return true;
      if (!data || (head.sourceSessionId && d.sessionId && head.sourceSessionId !== d.sessionId)) return false;
      const match = entry => (d.id > 0 && (entry === d.id || entry?.id === d.id)) ||
        (d.decisionRef && entry?.decisionRef === d.decisionRef);
      return match({ id: data.decisionId, decisionRef: data.decisionRef }) || list(data.decisions).some(match) ||
        list(data.blocks).some(block => block.kind === 'compare' && match(block.decision));
    });
    const head = group?.revisions?.[0], reportId = group?.reportId || d.reportId || d.sourceRevision?.reportId;
    const disabled = locked || d.readOnly || historical(d.sourceRevision) ||
      (reportId ? !head || !d.decisionRef || historical(head) || head.rev !== (group.latestRev ?? head.rev) : !d.id);
    const target = reportId ? `data-endpoint="/board/decision" data-report-id="${esc(reportId)}" data-expected-report-rev="${esc(head?.rev)}"`
      : 'data-endpoint="/answer"';
    const choices = ['A', 'B', 'C'].filter(key => d.options?.[key]);
    return choices.map(key => `<button type="button" class="${key === (d.recommend || choices[0]) ? 'primary' : 'control'}"
      data-hub-decision ${target} data-id="${esc(d.id)}" data-session-id="${esc(d.sessionId)}" data-choice="${key}"
      data-decision-ref="${esc(d.decisionRef)}" data-request-id="${esc(d.requestId)}"${disabled ? ' disabled' : ''}>
      ${key} · ${esc(d.options[key].text ?? d.options[key])}</button>`).join('');
  }
  function decisions(p, { hybrid, locked }) {
    const labels = { open: '결정 대기', held: '보류', answered: '답변 완료', closed: '종료',
      expired: '만료·대체됨', superseded: '만료·대체됨' };
    const blockers = hybrid ? [...new Set(list(p.blockers).map(b => b.text || b.reason || b))]
      .map(text => `<p><strong>막힘</strong> · ${esc(text)}</p>`).join('') : '';
    const records = list(p.decisions).map(d => ({
      d, state: d.supersededBy ? 'superseded' : d.answered ? 'answered' : d.held ? 'held' :
        d.expired ? 'expired' : d.closed ? 'closed' : d.status || 'open'
    })).sort((a, b) => Number(b.state === 'open') - Number(a.state === 'open') ||
      new Date(b.d.createdAt || 0) - new Date(a.d.createdAt || 0));
    return `<h2>${hybrid ? '진척·결정' : '결정 기록'}</h2>${blockers}` + (records.map(({ d, state }) => {
      const ref = `/p/${p.projectId}/decision/${d.decisionRef}`;
      return `<article data-decision-ref="${esc(d.decisionRef)}" tabindex="-1">
        ${statusChip(labels, state)} ${d.createdAt ? time(d.createdAt) : ''}
        <h3>${esc(d.question)}</h3><p>${esc(d.answer?.text || d.answer?.option || d.reason)}</p>
        ${hybrid && state === 'open' ? decisionOptions(p, d, locked) : ''}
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
  function canonicalReport(projectId, reportId, rev) {
    if (typeof projectId !== 'string' || typeof reportId !== 'string' || !Number.isSafeInteger(rev) || rev <= 0) return false;
    const route = g.BriefBoardRouter?.parseBoardRoute(`/p/${projectId}/r/${reportId}/v/${rev}`);
    return !!route && route.kind === 'report' && route.projectId === projectId && route.reportId === reportId && route.rev === rev;
  }
  function uniqueLegacyReport(project, after, record) {
    const sha = record?.image?.sha256, rev = record?.image?.rev ?? record?.image?.revision;
    if (typeof sha !== 'string' || !/^[a-f0-9]{64}$/.test(sha) || !Number.isSafeInteger(rev) || rev <= 0) return false;
    const matches = [];
    for (const group of list(project?.reports)) {
      for (const version of list(group?.revisions)) {
        if (version?.rev !== rev || capture(version)?.sha256 !== sha) continue;
        if (record.sessionId && version.sourceSessionId && record.sessionId !== version.sourceSessionId) continue;
        matches.push({ reportId: group.reportId, rev: version.rev });
      }
    }
    return matches.length === 1 && matches[0].reportId === after.reportId && matches[0].rev === after.rev;
  }
  function matchesCapture(after, pin, record, projectId, project) {
    if (after?.bound === false) return false;
    // reportImage prefers an explicit asset path to the declared digest.
    if (typeof after?.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(after.sha256) ||
      (after.src && /^\/?assets\/([a-f0-9]{64})\./.exec(after.src)?.[1] !== after.sha256)) return false;
    if (!canonicalReport(projectId, after.reportId, after.rev)) return false;
    const image = record ? record.image : pin.image;
    if (image?.sha256 !== after.sha256 || (pin.image && pin.image.sha256 !== after.sha256)) return false;
    const ids = [record?.reportId, record?.image?.reportId, pin.reportId, pin.image?.reportId];
    const presentIds = ids.filter(id => id != null);
    // Stored legacy feedback records never carried reportId; allow them only on a unique exact revision match.
    const reportBound = presentIds.length > 0
      ? presentIds.every(id => id === after.reportId)
      : !!record && uniqueLegacyReport(project, after, record);
    if (!reportBound) return false;
    // A stored feedback record's revision tracks edits, not the report version.
    const revisions = [record?.rev, record?.image?.rev, record?.image?.revision, pin.rev, pin.revision, pin.image?.rev, pin.image?.revision]
      .filter(rev => rev != null);
    return revisions.length > 0 && revisions.every(rev => rev === after.rev);
  }
  function pinRow(pin, i, route) {
    const r = pin.receipt || {};
    const receipt = r.proven && r.acknowledgedAt ? '수신 확인됨' : r.failed ? '전송 실패'
      : r.dispatchedAt ? '전송됨' : r.acceptedAt ? '접수됨' : '접수 대기';
    const status = { queued: '접수', in_progress: '작업 중', review_requested: '검토 요청', resolved: '해결' };
    if (!route) return `<li><span role="status">현재판 · 분리됨</span> ${esc(pin.text)} ${statusChip(status, pin.status)} ${receipt}</li>`;
    return `<li><button type="button" data-pin-id="${esc(pin.pinId)}" id="ph-pin-${i}" aria-pressed="false">
      핀 ${i + 1} · ${esc(pin.text)}</button>
      ${statusChip(status, pin.status)} ${receipt}
      <button type="button"${path(route + '/pin/' + pin.pinId)}>핀 ${i + 1} 원본 보기</button></li>`;
  }
  function comparison(p, ctx) {
    const pair = ctx.comparison || p.comparison;
    const selectedId = ctx.reportVersion?.reportId;
    const reportId = selectedId != null ? selectedId : pair?.after?.reportId;
    const group = list(p.reports).find(r => reportId != null ? r.reportId === reportId : capture(r.revisions?.[0]));
    const versions = list(group?.revisions);
    const frame = (image, fallback) => {
      if (!image) return capture(fallback);
      // Never let a supplied frame replace the selected reportId or invent report membership.
      if (!group?.reportId || (image.reportId != null && image.reportId !== group.reportId)) {
        return { ...image, reportId: null, rev: null, bound: false };
      }
      const version = image.rev != null ? versions.find(v => v.rev === image.rev) : fallback;
      const ref = capture(version);
      if (!ref || (ref.sha256 && image.sha256 !== ref.sha256) || (ref.src && image.src && image.src !== ref.src)) {
        return { ...image, reportId: group.reportId, rev: version?.rev ?? image.rev, bound: false };
      }
      return { ...image, reportId: group.reportId, rev: version.rev, bound: true };
    };
    const after = frame(pair?.after, versions[0]);
    const previous = historical(ctx.reportVersion) ? ctx.reportVersion : versions[1];
    const before = frame(pair?.before, previous);
    const sameReport = after?.bound !== false && before?.bound !== false &&
      !!after?.reportId && before?.reportId === after?.reportId;
    return { after, before: sameReport ? before : null, pins: pair?.pins };
  }
  function compare(p, ctx) {
    const { before, after, pins: supplied } = comparison(p, ctx);
    const title = `<h2>${ctx.hybrid ? '결과물 비교' : '화면 비교'}</h2>`;
    if (!after) return title + '<p>비교할 화면이 없습니다.</p>';
    const diff = mismatches(before, after);
    const pins = [], detached = [];
    if (!ctx.publicMode && supplied) {
      for (const pin of list(supplied)) (matchesCapture(after, pin, undefined, p.projectId, p) ? pins : detached).push(pin);
    } else {
      for (const record of ctx.feedback) {
        if (!after.sha256 || record.image?.sha256 !== after.sha256) continue;
        for (const pin of list(record.pins)) (matchesCapture(after, pin, record, p.projectId, p) ? pins : detached).push(pin);
      }
    }
    function frame(image, label) {
      if (!image) return '<p>이전 화면이 없습니다.</p>';
      const c = conditions(image);
      const img = g.BriefConvo?.reportImage({ ...image, alt: image.alt || label + ' 화면' }, true);
      const markers = image !== after ? '' : pins.map(({ x, y }, i) =>
        [x, y].every(n => Number.isFinite(n) && n >= 0 && n <= 1)
          ? `<button type="button" class="fb-pin" data-pin="${i}" data-x="${esc(x * 100)}%" data-y="${esc(y * 100)}%"
            aria-label="핀 ${i + 1} 메모로 이동"><span>${i + 1}</span></button>` : '').join('');
      const info = [c.viewport, c.theme, c.fontScale, c.dpr, c.buildId].filter(Boolean);
      return `<figure><figcaption>${label} r${esc(image.rev)}${info.length ? ' · ' + esc(info.join(' · ')) : ''}</figcaption>
        <div class="ph-media fb">${img || '그림을 보여 줄 수 없음'}${markers || ''}</div>${source(p, image)}</figure>`;
    }
    return `${title}<div class="ph-compare">
      ${!before ? '' : diff.length ? `<p role="status">참고용 (조건 불일치) · ${esc(diff.join(', '))}</p>` : '<button type="button" data-compare="diff" aria-pressed="false">차이 겹쳐 보기</button>'}
      <button type="button" data-compare="before" aria-pressed="false"${before ? '' : ' disabled'}>이전 보기</button>
      <button type="button" data-compare="after" aria-pressed="true">현재 보기</button>
      <button type="button" data-compare="zoom" aria-pressed="false">확대</button>
      <div class="ph-frames">${frame(before, '이전')}${frame(after, '현재')}</div>
      <ol>${pins.map((pin, i) => pinRow(pin, i, `/p/${p.projectId}/r/${after.reportId}/v/${after.rev}`)).join('')}
        ${detached.map(pin => pinRow(pin)).join('')}</ol>
      ${ctx.hybrid ? `<button type="button" class="primary" data-hub-go="feedback"${ctx.locked ? ' disabled' : ''}>수정본에 의견 남기기</button>` : ''}</div>`;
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
  function currentRecord(p, ctx) {
    const current = ctx.current || ctx.currentImageMeta;
    if (current?.image && (!current.projectId || current.projectId === p.projectId)) return current;
    const image = comparison(p, ctx).after;
    return image?.sha256 && list(p.feedback).find(f => !f.deletedAt && f.projectId === p.projectId &&
      matchesCapture(image, {}, f, p.projectId, p));
  }
  function feedbackPanel(p, ctx) {
    if (ctx.publicMode) return '<p>공개 모드에서는 화면 피드백을 숨깁니다.</p>';
    const current = currentRecord(p, ctx), after = comparison(p, ctx).after;
    const receipts = ctx.feedback.map(f => {
      const detached = f.image && (current ? g.BriefFeedbackView?.detached(f.image, current)
        : after?.sha256 && after.sha256 !== f.image.sha256);
      return `${detached && !current ? '<p role="status">현재판 · 분리됨 — 핀은 원본에만 표시됩니다.</p>' : ''}
        <div data-feedback-view="${esc(f.feedbackId)}">${detached && current ? '<p role="status">현재판 · 분리됨</p>' : ''}
          ${list(f.pins).map((pin, i) => `<p>핀 ${i + 1} · ${esc(pin.text)}</p>`).join('')}</div>`;
    }).join('');
    return `<div data-hub-feedback>
      ${ctx.locked ? '<p>읽기 전용 · 피드백을 보낼 수 없습니다.</p>' :
        '<div data-feedback-compose><h2>핀 피드백</h2><p>실시간 상황판에서 화면에 핀 1~3개를 지정할 수 있습니다.</p></div>'}
      ${receipts}</div><button type="button" class="control" data-hub-go="memento">메멘토 보기</button>`;
  }

  // The controller owns lifetime across SSE and tab changes. Only the live modules handle uploads and writes.
  function mountFeedback(root, options) {
    const host = root.querySelector('[data-hub-feedback]'), p = options.project;
    const view = g.BriefFeedbackView;
    if (!host || !p || !view || host.closest('[data-hub]')?.dataset.hub !== p.projectId || options.live === false) return null;
    const assignee = p.assigneeSessionId || p.ownerSessionId;
    const writable = options.writable === true && !options.readOnly && !historical(options.reportVersion) &&
      !host.closest('[data-readonly]') && !!assignee;
    const access = { ...options, projectId: p.projectId, writable };
    if (!view.live(access)) return null;
    const editor = host.querySelector('[data-feedback-compose]');
    const mounts = [];
    if (editor && writable && g.BriefFeedbackCompose) mounts.push(g.BriefFeedbackCompose.mount(editor, {
      ...access, projectName: p.name, assignee: list(p.sessions).find(s => s.id === assignee)?.title || assignee
    }));
    const current = currentRecord(p, options);
    for (const slot of host.querySelectorAll('[data-feedback-view]')) {
      mounts.push(view.mount(slot, { ...access, feedbackId: slot.dataset.feedbackView, current }));
    }
    return { host, ready: Promise.all(mounts.map(m => m.ready)), destroy() { mounts.forEach(m => m.destroy()); } };
  }
  function backlinks(p, lessons) {
    const links = list(lessons?.items).map(item => {
      if (!(item.state === 'verified' || (!item.state && item.verified === true)) || item.ownerActionRequired ||
        item.paused || item.linkStatus === 'invalidated' || (item.projectId && item.projectId !== p.projectId)) return '';
      const ref = item.evidenceRef;
      const target = item.linkPath || item.path || item.sourcePath ||
        `/p/${p.projectId}/r/${ref?.reportId}/v/${item.rev}/pin/${ref?.pinId}`;
      const route = g.BriefBoardRouter?.parseBoardRoute(target);
      if (!route?.pinId || route.projectId !== p.projectId) return '';
      const record = list(p.feedback).find(f => !f.deletedAt && (!f.projectId || f.projectId === p.projectId) &&
        list(f.pins).some(pin => pin.pinId === route.pinId));
      const number = record ? record.pins.findIndex(pin => pin.pinId === route.pinId) + 1 : item.pinNumber;
      if (!Number.isInteger(number) || number < 1 || number > 3) return '';
      return `<p class="ph-line">${esc(item.claim || item.symptomKey || item.cardId)}
        <button type="button" class="control"${path(target)}>원본 r${esc(route.rev)} · 핀 ${esc(number)}</button></p>`;
    }).join('');
    return links ? `<h2>검증된 메멘토</h2>${links}` : '';
  }
  function knowledge(p, ctx) {
    if (ctx.publicMode) return '<p>공개 모드에서는 교훈 후보함을 숨깁니다.</p>';
    const lessons = ctx.lessons || p.lessons;
    const links = ctx.hybrid ? `<div data-hub-backlinks>${backlinks(p, lessons)}</div>` : '';
    const items = list(lessons?.items).filter(item => !item.projectId || item.projectId === p.projectId);
    if (g.BriefLessonInbox) {
      const scoped = lessons?.items ? { ...lessons, items } : lessons;
      return `${links}<div data-lesson-inbox>${g.BriefLessonInbox.render(scoped, { readOnly: true, flags: ctx.flags })}</div>`;
    }
    const cards = items.filter(item => item.verified === true);
    const status = lessons?.state === 'INDEXING' ? '색인 중' : lessons?.state === 'EMPTY' ? '검증된 후보가 없습니다'
      : cards.length ? '' : '교훈 후보를 불러올 수 없습니다.';
    return `${links}<h2>교훈 후보함</h2><div data-lesson-inbox><p role="status">${status}</p>
      ${cards.map(card => `<article><h3>${esc(card.claim)}</h3><button type="button"${path(card.path)}>근거 열기</button></article>`).join('')}</div>`;
  }

  // The shell replaces the main region on navigation, but tab changes only toggle hidden.
  function mountLessons(root, options) {
    const host = root.querySelector('[data-lesson-inbox]');
    if (!host || !g.BriefLessonInbox) return null;
    const inbox = g.BriefLessonInbox.mount(host, {
      ...options, readOnly: options.readOnly || !!host.closest('[data-readonly]'),
      onOpenSource: path => options.router.navigate(path)
    });
    const links = root.querySelector('[data-hub-backlinks]');
    if (!links || !options.project || !g.MutationObserver || options.publicMode) return inbox;
    // The inbox replaces its own children on refresh, action and retraction. Keep the Hub's sibling in sync.
    const update = () => { links.innerHTML = backlinks(options.project, inbox.snapshot); };
    const observer = new g.MutationObserver(update);
    observer.observe(host, { childList: true });
    update();
    const destroy = inbox.destroy;
    inbox.destroy = () => { observer.disconnect(); destroy(); };
    return inbox;
  }

  function render(project, ui = {}, ctx = {}) {
    if (!project) return `<section class="ph" role="status">${ctx.loading ? '프로젝트를 불러오는 중' : '프로젝트를 열 수 없습니다. 다시 확인하세요.'}</section>`;
    const hybrid = ctx.hybrid === true, active = tabId(ui.hubTab, hybrid);
    const rows = list(ctx.rows || ctx.projects?.rows);
    const v = ctx.reportVersion || ui.reportVersion;
    const readOnly = historical(v) || ctx.readOnly || ui.readOnly || project.readOnly;
    const publicMode = ctx.publicMode || ui.publicMode;
    const locked = readOnly || publicMode || ui.live === false || ctx.writable === false;
    const feedback = publicMode ? [] : list(project.feedback).filter(f => !f.deletedAt && (!f.projectId || f.projectId === project.projectId));
    const context = { ...ctx, hybrid, reportVersion: v, publicMode, locked, feedback, generatedAt: ctx.generatedAt ?? ui.generatedAt };
    const banner = historical(v) ? `<p class="ph-version" role="status">과거 리비전 r${esc(v.rev)} 읽기 전용
      <button type="button"${hybrid ? '' : ' data-act="rev-latest"'}${path(`/p/${project.projectId}/r/${v.reportId}/v/${v.latestRev}`)}>최신 r${esc(v.latestRev)}으로 이동</button></p>` : '';
    const names = tabs.map(row => row[hybrid ? 1 : 0]);
    const artifacts = hybrid ? `<details><summary>결과 버전 보기</summary>${results(project)}</details>` : '';
    const panels = [progress(project, hybrid), decisions(project, context), compare(project, context) + artifacts,
      hybrid ? feedbackPanel(project, context) : results(project), knowledge(project, context)];
    return `<div class="ph${hybrid ? ' project-home sheet' : ''}" data-hub="${esc(project.projectId)}"${locked ? ' data-readonly' : ''}>
      ${hybrid ? '' : navigation(project, rows)}<div class="ph-main">${header(project, rows, context)}${banner}
      <div class="${hybrid ? 'tabs' : 'stabs'} ph-tabs" role="tablist" aria-label="프로젝트 보기">${names.map((name, i) => `<button type="button"
        role="tab" id="ph-tab-${name}" data-hub-tab="${name}" aria-controls="ph-${name}" aria-selected="${active === name}"
        tabindex="${active === name ? 0 : -1}">${tabs[i][hybrid ? 3 : 2]}</button>`).join('')}</div>
      ${names.map((name, i) => `<section role="tabpanel" id="ph-${name}" aria-labelledby="ph-tab-${name}"
        tabindex="0"${name === active ? '' : ' hidden'}>${panels[i]}</section>`).join('')}</div></div>`;
  }
  function bind(root, ctx) {
    const { router } = ctx;
    const ui = () => ctx.state?.ui || ctx.ui || {};
    const all = selector => Array.from(root.querySelectorAll(selector));
    let composing = false, submission = 0;
    function tab(button) {
      ui().hubTab = button.getAttribute('data-hub-tab');
      for (const item of all('[data-hub-tab]')) {
        item.setAttribute('aria-selected', String(item === button));
        item.setAttribute('tabindex', item === button ? '0' : '-1');
        root.querySelector('#' + item.getAttribute('aria-controls')).hidden = item !== button;
      }
      button.focus();
      ctx.onTab?.(ui().hubTab);
    }
    function pin(button) {
      if (!button) return;
      const pins = all('[data-pin-id]');
      for (const item of pins) item.ariaPressed = String(item === button);
      for (const marker of all('.ph-compare .fb-pin')) marker.ariaPressed = String(Number(marker.getAttribute('data-pin')) === pins.indexOf(button));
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
      const isTab = b.hasAttribute('data-hub-tab'), isPin = b.closest('.ph-compare') && (b.hasAttribute('data-pin-id') || b.hasAttribute('data-pin'));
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
      if (!b || b.disabled || b.hasAttribute('disabled')) return;
      if (b.hasAttribute('data-board-path')) {
        if (ctx.delegateRoutes !== false) router.navigate(b.getAttribute('data-board-path'));
        return;
      }
      if (b.getAttribute('data-act') === 'rev-latest' && ui().reportVersion) {
        const { projectId, reportId, latestRev } = ui().reportVersion;
        return router.navigate({ kind: 'report', projectId, reportId, rev: latestRev });
      }
      if (!b.closest('[data-hub]')) return;
      if (b.hasAttribute('data-projects')) { b.ariaExpanded = String(b.ariaExpanded !== 'true'); return; }
      if (b.hasAttribute('data-hub-tab')) return tab(b);
      if (b.hasAttribute('data-hub-go')) return tab(root.querySelector('#ph-tab-' + b.dataset.hubGo));
      if (b.hasAttribute('data-pin-id')) return pin(b);
      const compare = b.closest('.ph-compare');
      if (!compare) return;
      if (b.hasAttribute('data-pin')) return pin(all('[data-pin-id]')[Number(b.getAttribute('data-pin'))]);
      const action = b.getAttribute('data-compare');
      if (action === 'zoom' || action === 'diff') b.ariaPressed = String(compare.classList.toggle('is-' + action));
      if (action === 'before' || action === 'after') {
        compare.classList.remove('is-diff');
        compare.querySelector('[data-compare="diff"]')?.setAttribute('aria-pressed', 'false');
        compare.classList.toggle('is-before', action === 'before');
        for (const side of ['before', 'after']) compare.querySelector(`[data-compare="${side}"]`).ariaPressed = String(side === action);
      }
    }
    function assignee(event) {
      const host = event.target.open && event.target.querySelector('[data-assignee]');
      if (!host || host.parentElement !== event.target || !g.BriefAssigneePanel) return;
      const locked = !!host.closest('[data-readonly]') || historical(ctx.reportVersion || ui().reportVersion);
      g.BriefAssigneePanel.render(host, ctx.model || ctx.state?.model || ctx.project, { ...ui(), live: !locked && ui().live },
        { ...ctx.assignee, publicMode: ctx.publicMode, source: 'hub', sid: host.getAttribute('data-assignee') });
    }
    const handlers = { click, keydown, toggle: assignee,
      paste(event) {
        if (event.defaultPrevented || event.target.closest('[data-feedback-compose], input, textarea, [contenteditable]')) return;
        const editor = root.querySelector('[data-feedback-compose]');
        if (!editor || editor.closest('[role="tabpanel"]').hidden || !editor.querySelector('[data-file]')) return;
        const paste = new g.ClipboardEvent('paste', { clipboardData: event.clipboardData, cancelable: true });
        if (!editor.dispatchEvent(paste)) event.preventDefault();
      },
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
  g.BriefProjectHub = { render, lookup, mismatches, bind, mountLessons, mountFeedback };
})(typeof globalThis !== 'undefined' ? globalThis : this);
