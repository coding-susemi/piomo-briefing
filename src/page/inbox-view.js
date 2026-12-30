/* The Direction inbox is a projection, not the shell's native wait badge or its decision ledger. */
(function (g) {
  'use strict';
  const { esc, safeHref, icon, header, filterRow, statusBadge, divider, banner, pagination, idPill } = g.BriefDirectionUI;
  const tiers = [
    { n: 1, name: '지금 결정·확인 필요', short: '결정·확인', icon: 'circle-question-mark' },
    { n: 2, name: '다음 할 일 / 이어받을 트랙 (Next Up)', short: '다음 할 일', icon: 'list-todo' },
    { n: 3, name: '방금 도착한 결과·미리보기', short: '결과', icon: 'archive' },
  ];
  const filters = [
    { value: 'all', label: '전체', match: () => true },
    { value: 'unread', label: '미확인', match: row => row.unread !== false },
    { value: 'deferred', label: '보류됨', match: row => row.deferred === true || row.kind === 'deferred' },
    { value: 'bookmarked', label: '북마크', match: row => row.bookmarked === true },
  ];
  const kinds = new Map([
    ['decision', '결정'], ['planQuestion', '계획 질문'], ['question', '질문'], ['owner', '답변 대기'],
    ['action', '확인 요청'], ['device', 'S25 확인'], ['next', '후속 작업'], ['deferred', '보류 메모'],
    ['roadmap', '저장한 로드맵'], ['step', '다음 단계'], ['restart', '재시작 후 확인'], ['memo', '후속 메모'],
    ['note', '후속 작업'], ['plan', '승인된 계획'], ['completion', '완료'], ['report', '보고서'], ['brief', '브리핑'],
  ]);
  const queueNotes = new Map([
    ['error', '작업 대기열을 읽지 못했습니다. 브리핑에서 확인한 결정은 계속 표시합니다.'],
    ['partial', '작업 대기열의 일부만 확인했습니다. 누락된 작업이 있을 수 있습니다.'],
    ['missing', '작업 대기열 자료가 없습니다. 확인 가능한 브리핑만 표시합니다.'],
    ['stale', '작업 대기열이 최신 상태가 아닙니다. 변경된 작업이 있을 수 있습니다.'],
  ]);
  const records = list => Array.isArray(list) ? list.filter(row => row && typeof row === 'object') : [];
  const blocked = row => row.blocking === true && row.resolved !== true;
  const validTarget = (id, version) => typeof id === 'string' && /^dh_[a-f0-9]{32}$/.test(id)
    && typeof version === 'string' && /^[a-f0-9]{64}$/.test(version);
  const validMemo = id => typeof id === 'string' && /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(id);
  const opaqueKey = value => /^(?:cwd_[0-9a-f]{16,}|isolated_[0-9a-f]{16,}|[0-9a-f]{24,}|(?:prj|rep|ses|snap|run|tab|dh)_[a-z0-9_-]{8,}|[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12})$/i.test(value);

  function render(hubState = {}, ui = {}, ctx = {}) {
    const { inbox, latest, loading } = hubState;
    const offline = ctx.mode === 'file' || hubState.offline === true;
    const failed = hubState.degraded || hubState.status === 'degraded' || hubState.status === 'error';
    const readOnly = offline || hubState.readOnly === true || latest?.readOnly === true || loading || failed;
    const coverage = latest?.coverage ?? hubState.coverage;
    const filter = filters.find(f => f.value === ui.filter) ?? filters[0];
    const view = { readOnly, filter, drafts: ui.drafts, projects: new Map(records(hubState.projects).map(p => [p.projectKey, p.title])) };
    const flat = records(inbox?.items);
    const groups = tiers.map(tier => {
      const rows = Array.isArray(inbox?.items) ? flat.filter(row => row.tier === tier.n) : records(inbox?.[`tier${tier.n}`]);
      if (tier.n === 1) rows.sort((a, b) => Number(blocked(b)) - Number(blocked(a)));
      return { ...tier, rows };
    });
    const paged = inbox?.totalPages > 1;
    const counts = groups.map(group => `${group.short} ${group.rows.length}건`).join(' · ');
    const description = inbox ? (paged ? '현재 페이지 · ' : '') + counts : '';
    let body = header('수신함', { description, coverage, offline });
    if (loading) body += banner('loading');
    if (failed || (!inbox && !loading)) body += banner('degraded', hubState.error);
    if (inbox) {
      if (readOnly && !offline && !loading) body += banner('status', '읽기 전용 · 이 화면에서는 작업을 변경할 수 없습니다.');
      if (queueNotes.has(coverage?.queue)) body += banner('degraded', queueNotes.get(coverage.queue));
      body += filterRow(filters, filter.value, '수신함 필터');
      body += groups.map(group => section(group, view)).join('') + divider();
      body += pagination({ ...inbox, kind: 'inbox', snapshotKey: hubState.snapshotKey ?? inbox.key });
    }
    return `<div class="dh dh-inbox">${body}</div>`;
  }

  function section(group, view) {
    const { n, name, rows } = group;
    const visible = rows.filter(row => (n === 1 && blocked(row)) || view.filter.match(row));
    const count = visible.length === rows.length ? `${rows.length}건` : `${visible.length} / ${rows.length}건`;
    const heading = `<h2 id="dh-tier-${n}">${icon(group.icon)}<span>[${name}]</span><span class="dh-in-count">${count}</span></h2>`;
    const empty = view.filter.value === 'all' ? '이 구역에 표시할 항목이 없습니다.' : '조건에 맞는 항목이 없습니다. 전체를 선택해 보세요.';
    const content = visible.length ? `<div class="${n === 3 ? 'dh-grid dh-in-results' : 'dh-in-list'}">` +
      visible.map((row, index) => item(row, { n, index }, view)).join('') + '</div>' : banner('empty', empty);
    return `${divider()}<section class="dh-in-tier" data-dh-tier="${n}" aria-labelledby="dh-tier-${n}">${heading}${content}</section>`;
  }

  function when(at) {
    if (!Number.isFinite(at)) return '시각 미확인';
    const time = new Date(at);
    if (!Number.isFinite(time.getTime())) return '시각 미확인';
    const pad = n => String(n).padStart(2, '0');
    return `<time datetime="${time.toISOString()}">${time.getMonth() + 1}월 ${time.getDate()}일 ${pad(time.getHours())}:${pad(time.getMinutes())}</time>`;
  }

  function openSession(row, primary) {
    if (!row.sessionId) return '';
    const sub = row.kind === 'planQuestion' && !row.decisionId ? 'plan' : row.decisionId || row.kind === 'decision' ? 'dec' : 'ov';
    const text = sub === 'plan' ? '계획 보기' : sub === 'dec' ? '결정 열기' : '대화 열기';
    return `<button type="button" class="dh-button${primary ? ' dh-in-primary' : ''}" data-sh="open" ` +
      `data-sid="${esc(row.sessionId)}" data-sub="${sub}"><span>${text}</span></button>`;
  }

  function item(row, position, view) {
    const { n, index } = position;
    const blocking = n === 1 && blocked(row);
    const editable = !view.readOnly && row.mutable !== false && validTarget(row.id, row.version);
    const rawProject = row.projectName || view.projects.get(row.projectKey) || row.projectKey;
    const project = typeof rawProject === 'string' && !opaqueKey(rawProject) ? rawProject : '';
    const tone = n === 1 ? (blocking ? 's1' : 's0') : n === 2 ? 's2' : 's3';
    const kind = kinds.get(row.kind) ?? tiers[n - 1].short;
    let meta = statusBadge(tone, blocking ? `막힘 · ${kind}` : kind);
    if (project) meta += `<bdi>${esc(project)}</bdi>`;
    meta += when(row.at);
    if (!editable && !view.readOnly) meta += statusBadge('s2', '읽기 전용');
    if (row.deferred) meta += statusBadge('s2', '보류됨');
    const title = `<h3><bdi>${esc(row.title || '제목 미확인')}</bdi></h3>`;
    const summary = row.summary && row.summary !== row.title ? `<p>${esc(row.summary)}</p>` : '';
    const note = blocking ? '<p class="dh-in-stop">차단 결정은 보류할 수 없습니다</p>' : '';
    const content = `<div class="dh-in-text"><div class="dh-meta">${meta}</div>${title}${summary}${note}</div>`;
    let buttons = n === 1 ? openSession(row, index === 0) : '';
    if (editable) buttons += actions(row, n);
    const tools = buttons ? `<div class="dh-in-actions">${buttons}</div>` : '';
    const extra = n === 3 ? evidence(row, index) : '';
    const memo = n === 2 && editable ? composer(row, view.drafts) : '';
    return `<article class="dh-in-item${n === 3 ? ' dh-panel' : ''}">${content}${extra}${tools}${memo}</article>`;
  }

  function action(target, name, label) {
    const memo = target.memoId ? ` data-dh-memo-id="${esc(target.memoId)}"` : '';
    const star = name === 'bookmark' || name === 'unbookmark' ? icon('star', name === 'unbookmark' ? 'ic-fill' : '') : '';
    return `<button type="button" class="dh-button" data-dh-action="${name}" data-dh-target="${esc(target.id)}" ` +
      `data-dh-version="${esc(target.version)}"${memo} title="${label}">${star}<span>${label}</span></button>`;
  }

  function actions(row, n) {
    const target = { id: row.id, version: row.version };
    let buttons = '';
    if (n === 2 && validMemo(row.memoId) && validTarget(row.targetId ?? row.id, row.targetVersion ?? row.version)) {
      const owner = { id: row.targetId ?? row.id, version: row.targetVersion ?? row.version, memoId: row.memoId };
      if (!row.completedAt) buttons += action(owner, 'memo_complete', '메모 완료');
      buttons += action(owner, 'memo_remove', '삭제');
    }
    if (n < 3 && !(n === 1 && blocked(row))) {
      buttons += row.deferred ? action(target, 'undefer', '보류 해제') : action(target, 'defer', '보류');
    }
    if (n !== 1) {
      buttons += row.unread === false ? action(target, 'unack', '다시 미확인') : action(target, 'ack', '확인 완료');
    }
    return buttons + (row.bookmarked ? action(target, 'unbookmark', '북마크 해제') : action(target, 'bookmark', '북마크'));
  }

  function composer(row, drafts) {
    const value = typeof drafts?.get === 'function' ? drafts.get(row.id) : drafts?.[row.id];
    const draft = typeof value === 'string' ? value : '';
    return `<details class="dh-in-memo"${draft ? ' open' : ''}><summary>${icon('plus')}후속 메모 추가</summary>` +
      `<div><label><span>후속 메모 · 한 줄, 최대 500자</span><textarea rows="2" maxlength="500" ` +
      `data-dh-draft="${esc(row.id)}">\n${esc(draft)}</textarea></label>` +
      action({ id: row.id, version: row.version }, 'memo_add', '메모 추가') + '</div></details>';
  }

  function publicRecord(row) {
    return !row.private && row.public !== false && row.visibility !== 'private' && !row.feedbackId;
  }

  function evidence(row, index) {
    let html = typeof row.commit === 'string' && /^[a-f0-9]{7,40}$/i.test(row.commit) ? idPill(row.commit.slice(0, 12)) : '';
    if (row.kind === 'report' && publicRecord(row)) {
      const session = row.sessionId ? ` data-sh="open" data-sid="${esc(row.sessionId)}" data-sub="rep"` : '';
      for (const [i, image] of records(row.previews).entries()) {
        if (!publicRecord(image)) continue;
        const path = safeHref(image.src);
        const block = typeof image.block === 'string' && /^rep\/[a-z0-9][a-z0-9_-]{0,63}\/img\/(\d+)$/.exec(image.block);
        if (!block || !/^assets\/[a-f0-9]{64}\.(?:png|jpg|webp)$/.test(path)) continue;
        const id = `dh-preview-${index}-${i}`;
        const label = `미리보기 ${Number(block[1]) + 1}`;
        const picture = g.BriefConvo?.reportImage({ src: path, alt: image.alt || `${row.title} · ${label}` });
        const destination = picture ? ` popovertarget="${id}"` : session;
        html += `<button type="button" role="link" class="dh-button" data-dh-preview="${esc(path)}" ` +
          `data-dh-block="${esc(image.block)}"${destination}>${icon('file-text')}<span>${label}</span></button>`;
        if (picture) html += `<figure popover id="${id}" class="dh-in-preview">${picture}` +
          `<figcaption>${esc(row.title)}<button type="button" class="dh-button" popovertarget="${id}" ` +
          `popovertargetaction="hide">${icon('x')}<span>닫기</span></button></figcaption></figure>`;
      }
    }
    return html ? `<div class="dh-meta">${html}</div>` : '';
  }

  g.BriefInbox = { render };
})(typeof globalThis !== 'undefined' ? globalThis : this);
