// Loaded only from the private board rail. The project detail router and owner.json stay independent.
const api = '/api/project-hub/';
const kinds = { roadmap: '로드맵', direction: '지시', idea: '아이디어', decision: '결정' };
const labels = { draft: ['s2', '초안'], active: ['s3', '진행 중'], held: ['s0', '보류'], discarded: ['s1', '폐기'] };
const syncLabels = { disabled: '이 기기에만 저장', syncing: '동기화 중', error: '동기화 실패', adc_expired: '인증 만료', idle: '동기화 대기' };

export async function request(path, body) {
  const options = { mode: 'same-origin', redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(15000) };
  if (body) {
    const token = document.querySelector('meta[name="omo-board-token"]').content;
    Object.assign(options, {
      method: 'POST', body: JSON.stringify(body),
      headers: { 'Content-Type': 'application/json', 'X-Board-Token': token }
    });
  }
  const response = await fetch(path, options);
  if (!response.ok) throw Object.assign(new Error('Hub request failed'), { status: response.status });
  const data = await response.json();
  if (!data.ok) throw new Error('Invalid hub response');
  return data;
}

// Read and write one displayed page at a time. A write always uses the version from that exact page.
export function mountPanel(dialog, { esc, icon, statusBadge }, send = request) {
  let summary, projects, selected, page, sync, busy = false, drawer = false;
  let cursors = [''], notice = '', failed = false;
  const button = (key, text, image = '', disabled = false) =>
    `<button type="button" class="dh-button" data-hub="${key}"${disabled ? ' disabled' : ''}>` +
    `${image ? icon(image) : ''}${esc(text)}</button>`;

  function options(current) {
    return projects.map(p => `<option value="${esc(p.projectSlug)}"${current === p.projectSlug ? ' selected' : ''}>` +
      `${esc(p.displayName)} (${p.total})</option>`).join('');
  }

  function entry(item, index) {
    const label = labels[item.status];
    let controls = '';
    if (item.status !== 'discarded') {
      if (drawer) {
        controls = `<select aria-label="연결할 프로젝트"><option value="">프로젝트 선택</option>${options()}</select>` +
          button('relink', '연결', '', true);
      } else {
        controls = (item.status === 'active' ? '' : button('promote', '승격')) +
          (item.status === 'held' ? '' : button('hold', '보류')) + button('discard', '폐기');
      }
    }
    return `<article data-row="${index}" aria-labelledby="hub-title-${index}"><div class="hub-copy">` +
      `<h3 id="hub-title-${index}">${esc(item.title)}</h3>${item.body ? `<p>${esc(item.body)}</p>` : ''}` +
      `<div class="dh-meta">${statusBadge(...label)}${esc(kinds[item.kind])} · 버전 ${item.version}</div></div>` +
      (controls ? `<div class="hub-actions">${controls}</div>` : '') + '</article>';
  }

  function status() {
    const expired = sync?.adcStatus?.expired || sync?.state === 'adc_expired' || summary.syncStatus?.adcExpired;
    const gaps = sync?.gapHolds?.length || summary.gapHolds?.length;
    const warning = [
      expired && '클라우드 인증이 만료됐습니다 (adc_expired).',
      gaps && `기록이 누락돼 ${gaps}개 출처의 수집을 보류했습니다 (GAP_HOLD).`
    ].filter(Boolean);
    const last = sync?.lastSync;
    const state = sync?.state === 'idle' && last?.at && last.ledgerVersion >= summary.ledgerRev
      ? '최신 상태' : syncLabels[sync?.state] || '상태 확인 실패';
    return (warning.length ? `<div role="alert" class="dh-banner"><p>${esc(warning.join(' '))} ` +
      '이 기기에서는 계속 승격하거나 저장할 수 있습니다.</p></div>' : '') +
      `<div class="hub-sync"><div><strong>클라우드 동기화</strong><p>${state}` +
      `${last?.at ? ' · ' + esc(new Date(last.at).toLocaleString('ko-KR')) : ''}</p></div>` +
      `${button('sync', '지금 동기화', 'refresh-cw')}</div>`;
  }

  function content() {
    const p = projects.find(row => row.projectSlug === selected);
    const head = drawer ?
      '<p>기타 작업에서 들어온 항목을 확인하고 해당 프로젝트에 연결하세요.</p>' :
      `<div class="hub-overview"><p>전체 ${summary.totalItems}개 · 초안 ${summary.byStatus.draft}개 · 보류 ${summary.byStatus.held}개</p>` +
      `${button('unclassified', `미분류 ${summary.unclassifiedCount}개`, 'inbox')}</div>${status()}`;
    const section = drawer ? `<h2>기타 작업 · ${summary.unclassifiedCount}개</h2>` :
      `<h2>프로젝트 항목</h2><select data-project aria-label="프로젝트 선택">${options(p.projectSlug)}</select>`;
    const pager = cursors.length > 1 || page.hasMore ?
      `<nav class="dh-pages" aria-label="항목 페이지">${button('prev', '이전', '', cursors.length === 1)}` +
      `${cursors.length}페이지${button('next', '다음', '', !page.hasMore)}</nav>` : '';
    return head + `<section class="hub-list"><div class="dh-header">${section}</div>` +
      (page.items.map(entry).join('') || `<p>${drawer ? '연결할 항목이 없습니다.' : '이 프로젝트에 등록된 항목이 없습니다.'}</p>`) +
      `</section>${pager}`;
  }

  function render() {
    dialog.classList.toggle('hub-drawer', drawer);
    dialog.innerHTML = `<div class="dh"><header class="dh-header"><h1 tabindex="-1">${drawer ? '미분류 연결함' : '프로젝트 허브'}</h1>` +
      `${drawer ? button('back', '뒤로', 'arrow-left') : button('close', '닫기', 'x')}</header>` +
      `<div role="status">${esc(notice)}</div>` +
      (failed ? button('retry', '다시 불러오기') : page ? content() : '') + '</div>';
    dialog.querySelector('h1').focus();
    dialog.scrollTop = 0;
  }

  async function reload(message = '') {
    busy = true;
    failed = false;
    notice = '항목을 불러오는 중입니다.';
    page = null;
    render();
    try {
      [summary, sync] = await Promise.all([send(api + 'summary'), send(api + 'sync-status').catch(() => null)]);
      projects = summary.projects.filter(p => p.projectSlug !== 'unclassified').sort((a, b) => b.total - a.total);
      selected ??= projects[0].projectSlug;
      const resource = drawer ? 'unclassified' : `projects/${encodeURIComponent(selected)}/items`;
      page = await send(`${api}${resource}?cursor=${encodeURIComponent(cursors.at(-1))}&limit=10`);
      notice = message === 'conflict' ? '항목이 변경되어 덮어쓰지 않았습니다. 최신 목록을 다시 불러왔습니다.' : message;
    } catch {
      failed = true;
      const reason = message === 'conflict' ? '항목이 변경되어 덮어쓰지 않았습니다.' : message;
      notice = `${reason} 항목을 확인하지 못했습니다. 연결 상태를 확인하고 다시 불러오세요.`.trim();
    } finally {
      busy = false;
      render();
    }
  }

  async function write(action, row) {
    const manual = action === 'sync';
    let payload = {}, message;
    if (!manual) {
      const item = page.items[Number(row.dataset.row)];
      if (action === 'discard' && !window.confirm(`‘${item.title}’ 항목을 폐기할까요? 되돌릴 수 없습니다.`)) return;
      payload = { action, id: item.id, expectedVersion: item.version };
      if (action === 'relink') payload.targetProjectSlug = row.querySelector('select').value;
    }
    busy = true;
    dialog.querySelector('[role=status]').textContent = manual ? '동기화를 요청하는 중입니다.' : '항목을 저장하는 중입니다.';
    for (const node of dialog.querySelectorAll('button:not([data-hub=close]),select')) node.disabled = true;
    try {
      const result = await send(manual ? '/api/ledger/sync' : api + 'actions', payload);
      if (manual) {
        message = result.status === 'synced' ? '동기화했습니다.' :
          result.status === 'no-op' ? '클라우드 연결이 설정되지 않아 동기화하지 않았습니다.' : '동기화를 요청했습니다.';
      } else {
        message = { promote: '승격했습니다.', hold: '보류했습니다.', discard: '폐기했습니다.', relink: '프로젝트에 연결했습니다.' }[action];
        cursors = [''];
      }
    } catch (error) {
      if (!manual && error.status === 409) {
        message = 'conflict';
        cursors = [''];
      } else {
        message = manual ? '동기화 결과를 확인하지 못했습니다.' : '저장 결과를 확인하지 못했습니다. 최신 목록을 확인하세요.';
      }
    }
    return reload(message);
  }

  function back() {
    drawer = false;
    cursors = [''];
    return reload();
  }
  dialog.oncancel = event => {
    if (drawer) {
      event.preventDefault();
      if (!busy) return back();
    }
  };
  dialog.onchange = event => {
    if (busy) return;
    const select = event.target;
    if (select.matches('[data-project]')) {
      selected = select.value;
      cursors = [''];
      return reload();
    }
    select.closest('article').querySelector('button').disabled = !select.value;
  };
  dialog.onclick = event => {
    const control = event.target.closest('button');
    const action = control?.dataset.hub;
    if (!action || control.disabled) return;
    if (action === 'close') return dialog.close();
    if (busy) return;
    switch (action) {
      case 'unclassified': drawer = true; cursors = ['']; break;
      case 'back': return back();
      case 'next': cursors.push(page.nextCursor); break;
      case 'prev': cursors.pop(); break;
      case 'retry': cursors = ['']; break;
      default: return write(action, control.closest('article'));
    }
    return reload();
  };
  return reload();
}

if (typeof window !== 'undefined') {
  window.openProjectHub = () => {
    const dialog = document.createElement('dialog');
    dialog.className = 'hub-panel';
    dialog.setAttribute('aria-label', '프로젝트 허브');
    dialog.onclose = () => dialog.remove();
    dialog.onkeydown = event => event.stopPropagation();
    document.body.append(dialog);
    dialog.showModal();
    mountPanel(dialog, window.BriefDirectionUI);
  };
}
