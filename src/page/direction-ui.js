/* Shared Direction Hub fragments. Callers supply data, never pre-rendered HTML. */
(function (g) {
  'use strict';
  const icons = new Set([
    'app-window', 'archive', 'arrow-left', 'arrow-right', 'bell', 'bell-off', 'check', 'chevron-down', 'chevron-right',
    'circle-check', 'circle-question-mark', 'clock', 'copy', 'file-text', 'folder', 'house', 'inbox', 'info',
    'layout-grid', 'lightbulb', 'list-todo', 'map-pin', 'message-square', 'panel-left-close', 'panel-left-open',
    'paperclip', 'pencil', 'pin', 'plus', 'refresh-cw', 'rotate-ccw-clock', 'search', 'send', 'settings', 'star',
    'target', 'users', 'x',
  ]);
  const coverage = new Map([
    ['ok', '정상'], ['partial', '일부만 확인'], ['missing', '자료 없음'], ['stale', '갱신 필요'], ['error', '확인 실패'],
    ['unknown', '미확인'],
  ]);
  const sourcesKo = new Map([['queue', '대기열'], ['lanes', '작업 기록'], ['active', '진행 상태']]);
  const statuses = new Map([['s0', '내 답 필요'], ['s1', '막힘'], ['s2', '확인 필요'], ['s3', '진행 중']]);
  const entities = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;', '`': '&#96;' };
  function esc(value) {
    if (g.BriefView?.escapeHtml) return g.BriefView.escapeHtml(value);
    return String(value ?? '').replace(/[&<>"'`]/g, c => entities[c]);
  }
  // Returns a URL, not markup. Use esc(safeHref(url)) when interpolating an attribute.
  function safeHref(url) {
    if (typeof url !== 'string' || !url || /[\s\p{Cc}\\<>"'`]/u.test(url) || url.startsWith('//')) return '';
    if (/^https?:\/\/[^/?#]+/i.test(url)) return url;
    return /^[^/?#]*:|&(?:#|colon;)/i.test(url) ? '' : url;
  }
  function icon(name, cls) {
    return icons.has(name) && g.BriefIcons ? g.BriefIcons.icon(name, cls) : '';
  }
  function coveragePill(level, label = '자료') {
    const key = coverage.has(level) ? level : 'error';
    return `<span class="dh-coverage dh-${key}">${esc(sourcesKo.get(label) ?? label)} · ${coverage.get(key)}</span>`;
  }
  function header(title, { description, coverage: sources, offline } = {}) {
    const pills = Object.entries(sources ?? {}).map(([label, level]) => coveragePill(level, label)).join('');
    return `<header class="dh-header"><div><h1>${esc(title)}</h1>${description ? `<p>${esc(description)}</p>` : ''}</div>` +
      `<div class="dh-meta">${offline ? '<span>오프라인 · 읽기 전용</span>' : ''}${pills}</div></header>`;
  }
  function filterRow(filters, selected, label = '보기') {
    const buttons = filters.map(({ value, label: text, count, disabled }) =>
      `<button type="button" class="sh-chip dh-button" data-dh-filter="${esc(value)}" aria-pressed="${value === selected}"` +
      ` title="${esc(text)}"${disabled ? ' disabled' : ''}><span>${esc(text)}${Number.isSafeInteger(count) ? ` ${count}` : ''}</span></button>`);
    return `<div class="dh-filters" role="group" aria-label="${esc(label)}">${buttons.join('')}</div>`;
  }
  function statusBadge(status, label) {
    const key = statuses.has(status) ? status : 's2';
    return `<span class="dh-status ${key}">${esc(label ?? statuses.get(key))}</span>`;
  }
  function projectDot(emblem) {
    const key = ['e0', 'e1', 'e2', 'e3'].includes(emblem) ? emblem : 'e0';
    return `<span class="dh-dot ${key}" aria-hidden="true"></span>`;
  }
  function divider() { return '<hr class="dh-divider">'; }
  function banner(status, message) {
    const error = status === 'degraded' || status === 'error';
    const text = error ? '작업 자료를 확인하지 못했습니다.' :
      status === 'loading' ? '작업을 불러오는 중입니다.' : '표시할 작업이 없습니다.';
    const retry = error ? `<button type="button" class="dh-button" data-dh-retry>${icon('refresh-cw')}<span>다시 시도</span></button>` : '';
    return `<div class="dh-banner" role="${error ? 'alert' : 'status'}"><p>${esc(message || text)}</p>${retry}</div>`;
  }
  function pagination({ key, snapshotKey = key, page, totalPages, kind }) {
    if (typeof snapshotKey !== 'string' || !/^[0-9a-f]{64}$/.test(snapshotKey) || (key && key !== snapshotKey) ||
        !['inbox', 'archive', 'tracks'].includes(kind) || !Number.isSafeInteger(page) || page < 0 ||
        !Number.isSafeInteger(totalPages) || totalPages <= 1 || page >= totalPages) return '';
    const button = (target, label) =>
      `<button type="button" class="dh-button" data-dh-page="${target}" data-dh-kind="${kind}" ` +
      `data-snapshot-key="${snapshotKey}"${target < 0 || target >= totalPages ? ' disabled' : ''}>${label}</button>`;
    return `<nav class="dh-pages" aria-label="페이지 이동">${button(page - 1, icon('arrow-left') + '<span>이전</span>')}` +
      `<span>${page + 1} / ${totalPages}</span>${button(page + 1, '<span>다음</span>' + icon('arrow-right'))}</nav>`;
  }
  function idPill(value) { return `<code class="dh-id"><bdi>${esc(value)}</bdi></code>`; }

  g.BriefDirectionUI = {
    esc, safeHref, icon, header, coveragePill, filterRow, statusBadge, projectDot, divider, banner, pagination, idPill,
  };
})(typeof globalThis !== 'undefined' ? globalThis : this);
