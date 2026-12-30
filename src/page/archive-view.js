/* Archive renders one immutable Direction page. The shell owns the current query and drafts. */
(function (g) {
  'use strict';
  const { esc, safeHref, icon, header, filterRow, statusBadge, projectDot, banner, pagination, idPill } = g.BriefDirectionUI;
  const categories = [
    { value: 'all', label: '전체' },
    { value: 'implementation', label: '완료 구현', tone: 's3' },
    { value: 'plan', label: '로드맵·계획', tone: 's2' },
    { value: 'research', label: '리서치·NotebookLM', tone: 's0' },
    { value: 'design', label: '디자인 시안', tone: 's2' },
    { value: 'deferred', label: '보류·폐기', tone: 's1' },
  ];
  const periods = new Map([['all', '전체'], ['7d', '최근 7일'], ['30d', '최근 30일'], ['older', '30일 이전']]);
  const rows = list => Array.isArray(list) ? list.filter(item => item && typeof item === 'object') : [];
  const normalize = text => String(text ?? '').trim().normalize('NFKC').replace(/[\u200B-\u200D\uFEFF]/g, '').toLowerCase();
  const offline = (state, ctx) => state.offline === true || ctx.mode === 'file';
  const validQuery = q => [...q].length <= 100 && q.split(/\s+/).length <= 8;
  const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  const OPAQUE_ID_RE = /^(?:[0-9a-f]{24,}|(?:prj|rep|ses|snap|run|tab|dh)_[a-z0-9_-]{8,})$/i;
  const OPAQUE_PROJECT_RE = /^(?:cwd|isolated)_[0-9a-f]{16,}$/i;
  const isOpaqueId = value => typeof value === 'string' &&
    (UUID_RE.test(value.trim()) || OPAQUE_ID_RE.test(value.trim()) || OPAQUE_PROJECT_RE.test(value.trim()));
  const projectLabel = (...values) => {
    for (const value of values) {
      if (typeof value === 'string' && value.trim() && !isOpaqueId(value)) return value;
    }
    return '프로젝트 미확인';
  };
  const visibleCommit = item => typeof item.commit === 'string' &&
    /^[a-f0-9]{7,40}$/i.test(item.commit.trim()) ? item.commit.trim() : '';
  const visibleDeliverable = item => {
    for (const value of [item.deliverable, item.reportId]) {
      if (typeof value !== 'string') continue;
      const label = value.trim();
      if (label && !isOpaqueId(label)) return label;
    }
    return '';
  };
  function conditions(ui) {
    return {
      q: normalize(ui.q ?? ui.query),
      projectKey: ui.projectKey === 'all' ? '' : ui.projectKey || '',
      dateRange: periods.has(ui.dateRange) ? ui.dateRange : 'all',
      category: categories.find(c => c.value === ui.category)?.value ?? 'all',
      bookmarked: [true, 1, '1'].includes(ui.bookmarked) ? 1 : 0,
    };
  }

  // One scheduler per mounted archive. Cancel on leaving the route or before an explicit page request.
  function createSearch(onPage, onError) {
    let timer, ticket = 0;
    function cancel() {
      ticket++;
      g.clearTimeout(timer);
    }
    function search(state, ui, ctx = {}) {
      cancel();
      const params = conditions(ui);
      const snapshotKey = state.snapshotKey ?? state.archive?.key ?? state.key;
      if (offline(state, ctx) || !validQuery(params.q) || !snapshotKey) return;
      const current = ticket;
      timer = g.setTimeout(async () => {
        let page;
        try {
          page = await g.BriefDirectionData.loadArchive({ ...params, page: 0, snapshotKey });
        } catch (error) {
          if (current === ticket && error.code !== 'SUPERSEDED') onError(error);
          return;
        }
        if (current === ticket) onPage(page);
      }, 200);
    }
    return { search, cancel };
  }

  function projectsFor(state, items, selected) {
    const projects = new Map(rows(state.projects).map(p => [p.projectKey, p.title || p.projectKey]));
    for (const row of items) {
      if (row.projectKey && !projects.has(row.projectKey)) projects.set(row.projectKey, row.projectName || row.projectKey);
    }
    if (selected && !projects.has(selected)) projects.set(selected, selected);
    return projects;
  }

  function options(choices, selected) {
    return Array.from(choices, ([key, title]) =>
      `<option value="${esc(key)}"${key === selected ? ' selected' : ''}>${esc(isOpaqueId(title) ? '프로젝트 미확인' : title)}</option>`).join('');
  }

  function filters(view, ui) {
    const { params, projects } = view;
    return `<section class="dh-ar-facets" aria-label="보관함 검색 조건"><div class="dh-ar-fields">` +
      `<label class="dh-ar-search">${icon('search')}<input type="search" data-dh-search maxlength="100" ` +
      `aria-label="보관함 검색" placeholder="프로젝트·결정·결과 검색" value="${esc(ui.q ?? ui.query ?? '')}"></label>` +
      `<label>프로젝트<select data-dh-project>${options([['', '전체 프로젝트'], ...projects], params.projectKey)}</select></label>` +
      `<label>날짜 범위<select data-dh-date-range>${options(periods, params.dateRange)}</select></label></div>` +
      `<div class="dh-ar-filters">${filterRow(categories, params.category, '기록 분류')}` +
      `<button type="button" class="dh-button" data-dh-bookmarked="${params.bookmarked}" aria-pressed="${!!params.bookmarked}">` +
      `${icon('star', params.bookmarked ? 'ic-fill' : '')}<span>북마크만 보기</span></button></div></section>`;
  }

  function matches(item, view, terms) {
    const { projectKey, category, dateRange, bookmarked } = view.params;
    if (projectKey && item.projectKey !== projectKey || category !== 'all' && item.category !== category ||
        bookmarked && !item.bookmarked) return false;
    if (dateRange !== 'all') {
      if (!Number.isFinite(item.at)) return false;
      const age = (view.now - item.at) / 86400000;
      if (dateRange === 'older' ? age <= 30 : age > (dateRange === '7d' ? 7 : 30)) return false;
    }
    const text = normalize([view.projects.get(item.projectKey), item.title, item.summary, item.commit, item.deliverable].join(' '));
    return terms.every(term => text.includes(term));
  }

  function liveSessionsFor(model) {
    const live = new Set();
    for (const s of rows(model?.sessions)) {
      if (s && s.alive === true && typeof s.tabId === 'string' && s.tabId && typeof s.id === 'string' && s.id) {
        live.add(s.id);
      }
    }
    return live;
  }

  function render(archiveState = {}, ui = {}, ctx = {}) {
    const { latest, status, error } = archiveState;
    const page = Array.isArray(archiveState.archive) ? { items: archiveState.archive } : archiveState.archive ?? archiveState;
    const key = archiveState.snapshotKey ?? latest?.key ?? page.key;
    const local = offline(archiveState, ctx);
    const params = conditions(ui);
    // Publication caps each file page at 50 rows. Never collect previous pages into an offline index.
    const items = rows(local && Array.isArray(page.items) ? page.items.slice(0, 50) : page.items);
    const view = {
      params, projects: projectsFor(archiveState, items, params.projectKey), drafts: ui.drafts, focus: ui.focus,
      liveSessions: liveSessionsFor(ctx.model),
      now: ctx.now ?? archiveState.generatedAt ?? latest?.generatedAt ?? latest?.sourceCapturedAt,
      readOnly: local || archiveState.readOnly === true || latest?.readOnly === true || ctx.readOnly === true,
      http: ctx.mode === 'http' || ctx.mode === 'https' || archiveState.offline === false,
    };
    const stale = error?.code === 'STALE' || error === 'STALE' || status === 'stale' ||
      (page.key && page.key !== key) || (latest?.key && latest.key !== key);
    let body = header('보관함', { offline: local, coverage: latest?.coverage ?? archiveState.coverage });
    body += filters(view, ui);
    if (local) body += banner('status', '오프라인에서는 보관함 일부만 검색합니다. 현재 페이지에서 찾지 못한 기록은 다른 페이지에서 확인하세요.');
    else if (view.readOnly) body += banner('status', '읽기 전용 · 보관함 기록을 검색하거나 이어갈 내용을 복사할 수 있습니다.');
    let result, count = '기록 건수 미확인', empty = false;
    if (stale) result = banner('error', '보관함이 갱신되었습니다. 최신 기록을 다시 불러와 주세요.');
    else if (archiveState.loading || status === 'loading') result = banner('loading', '보관함을 불러오는 중입니다.');
    else if (error || archiveState.degraded || status === 'error' || status === 'degraded' || !Array.isArray(page.items)) {
      result = banner('error', '보관함 기록을 불러오지 못했습니다.');
    } else if (!validQuery(params.q)) result = banner('status', '검색어는 100자, 8단어 이내로 입력하세요.');
    else if (local && params.dateRange !== 'all' && !Number.isFinite(view.now)) {
      result = banner('error', '보관함 기준 날짜를 확인할 수 없습니다. 날짜 범위를 전체로 바꿔 주세요.');
    } else {
      const terms = params.q.split(/\s+/).filter(Boolean);
      const visible = items.filter(item => matches(item, view, terms));
      empty = visible.length === 0;
      count = `${page.totalPages > 1 ? '현재 페이지 · ' : ''}기록 ${visible.length}건`;
      result = visible.length ? `<div class="dh-grid dh-ar-grid">${visible.map(item => card(item, view)).join('')}</div>` :
        banner('empty', local ? '현재 보관함 페이지에 조건과 일치하는 기록이 없습니다.' : '보관함에 일치하는 기록이 없습니다. 검색어나 조건을 바꿔 보세요.');
      result += pagination({ ...page, kind: 'archive', snapshotKey: key });
    }
    body += `<div class="dh-ar-count"><p role="status">${count}</p>` +
      `<button type="button" class="dh-button${empty ? ' dh-ar-primary' : ''}" data-dh-reset>` +
      `<span>조건 초기화</span></button></div>`;
    return `<div class="dh dh-archive">${body}${result}</div>`;
  }

  function dateLabel(item) {
    const date = new Date(item.at);
    if (!Number.isFinite(item.at) || !Number.isFinite(date.getTime())) return '날짜 미확인';
    const label = item.category === 'deferred' ? '보류' : '완료';
    const pad = n => String(n).padStart(2, '0');
    return `<time datetime="${date.toISOString()}">${label} ${date.getFullYear()}.${pad(date.getMonth() + 1)}.${pad(date.getDate())}</time>`;
  }

  function publicRecord(item) {
    return !item.private && item.public !== false && !item.feedbackId && item.visibility !== 'private';
  }

  function evidence(item) {
    if (!publicRecord(item)) return '';
    const commit = visibleCommit(item);
    const deliverable = commit ? commit.slice(0, 12) : visibleDeliverable(item);
    let html = deliverable ? idPill(deliverable) : '';
    for (const image of rows(item.kind === 'report' ? item.previews : [])) {
      if (!publicRecord(image) || !/^rep\/[a-z0-9][a-z0-9_-]{0,63}\/img\/\d+$/.test(image.block)) continue;
      const src = safeHref(image.src);
      if (!/^assets\/[a-f0-9]{64}\.(?:png|jpg|webp)$/.test(src)) continue;
      const picture = g.BriefConvo?.reportImage({ src, alt: image.alt || item.title || '미리보기' });
      if (picture) html += `<details class="dh-ar-preview"><summary>${icon('file-text')}미리보기</summary>${picture}</details>`;
    }
    return html ? `<div class="dh-meta">${html}</div>` : '';
  }

  function card(item, view) {
    const category = categories.find(c => c.tone && c.value === item.category);
    const project = projectLabel(view.projects.get(item.projectKey), item.projectName);
    const title = item.title || '제목 미확인';
    const badge = statusBadge(category?.tone, category?.label ?? '분류 미확인');
    const summary = item.summary && item.summary !== title ? `<p>${esc(item.summary)}</p>` : '';
    const context = [`프로젝트: ${project}`, `작업: ${title}`, `결과: ${item.summary || '미확인'}`];
    if (publicRecord(item)) {
      const commit = visibleCommit(item);
      if (commit) context.push(`커밋: ${commit}`);
      const deliverable = visibleDeliverable(item);
      if (deliverable) context.push(`결과물: ${deliverable}`);
      const url = safeHref(item.href ?? item.url);
      if (/^https?:\/\//i.test(url)) context.push(`원본: ${url}`);
    }
    return `<article class="dh-panel"><div class="dh-ar-body"><div class="dh-meta">${badge}` +
      `${projectDot(item.emblem)}<bdi>${esc(project)}</bdi>${dateLabel(item)}</div>` +
      `<h2><bdi>${esc(title)}</bdi></h2>${summary}${evidence(item)}</div>${resume(item, view, context.join('\n'))}</article>`;
  }

  function resume(item, view, context) {
    const editable = !view.readOnly && item.mutable !== false && typeof item.id === 'string' && /^dh_[a-f0-9]{32}$/.test(item.id)
      && typeof item.version === 'string' && /^[a-f0-9]{64}$/.test(item.version);
    const draft = typeof view.drafts?.get === 'function' ? view.drafts.get(item.id) : view.drafts?.[item.id];
    const value = editable && typeof draft === 'string' ? draft : '';
    const copy = `<button type="button" class="dh-button" data-copy="${esc(context)}" aria-label="이어갈 내용 복사">` +
      `${icon('copy')}<span>이어갈 내용 <span data-copy-label role="status">복사</span></span></button>`;
    let tools = copy, memo = '';
    if (editable) {
      const target = `data-dh-target="${esc(item.id)}" data-dh-version="${esc(item.version)}"`;
      tools += `<button type="button" class="dh-button" data-dh-action="${item.bookmarked ? 'unbookmark' : 'bookmark'}" ${target}>` +
        `${icon('star', item.bookmarked ? 'ic-fill' : '')}<span>${item.bookmarked ? '북마크 해제' : '북마크'}</span></button>`;
      memo = `<p>후속 메모는 수신함의 다음 할 일에 추가됩니다. 작업을 다시 실행하지 않습니다.</p>` +
        `<label>후속 메모 · 한 줄, 최대 500자<textarea rows="2" maxlength="500" data-dh-draft="${esc(item.id)}">\n` +
        `${esc(value)}</textarea></label><button type="button" class="dh-button" data-dh-action="memo_add" ${target}>` +
        `${icon('plus')}<span>메모 추가</span></button>`;
    }
    const sid = item.liveTab?.sessionId ?? item.sessionId;
    const live = item.liveTab === true || Boolean(item.liveTab?.tabId && item.liveTab.alive !== false && !item.liveTab.closed)
      || Boolean(typeof sid === 'string' && view.liveSessions?.has(sid));
    const closed = item.closed || item.archived || item.alive === false || ['closed', 'archived'].includes(item.status);
    if (!view.readOnly && view.http && live && !closed && typeof sid === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(sid)) {
      tools += `<button type="button" class="dh-button" data-act="focus" data-session="${esc(sid)}">` +
        `${icon('app-window')}<span>열린 작업창으로 이동</span></button>`;
      const result = view.focus && Object.hasOwn(view.focus, sid) && view.focus[sid];
      if (result) tools += `<span role="status">${result.ok ? '이동했어요' : '작업창으로 이동하지 못했습니다.'}</span>`;
    }
    const label = editable ? '이 지점에서 다시 이어하기' : '이어갈 내용 보기';
    return `<details class="dh-ar-resume"${value ? ' open' : ''}><summary>${icon('chevron-down')}${label}</summary>` +
      `<div><div class="dh-ar-tools">${tools}</div>${memo}</div></details>`;
  }

  g.BriefArchive = { render, createSearch };
})(typeof globalThis !== 'undefined' ? globalThis : this);
