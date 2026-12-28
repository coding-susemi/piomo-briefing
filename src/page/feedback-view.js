/* Private feedback. Classic script: the file snapshot must not open a connection or an image. */
(function (g) {
  'use strict';

  const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
  const validId = value => typeof value === 'string' && uuid.test(value);
  const esc = value => g.BriefView && typeof g.BriefView.escapeHtml === 'function'
    ? g.BriefView.escapeHtml(value)
    : String(value ?? '').replace(/[&<>"'`]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;', '`': '&#96;' }[c]));
  const steps = {
    queued: ['접수', 'in_progress', '작업 시작'],
    in_progress: ['작업 중', 'review_requested', '검토 요청'],
    review_requested: ['검토 요청', 'resolve', '해결 처리'],
    resolved: ['해결', 'confirm_resolved', '해결 확인']
  };

  const publicMode = options => options?.publicMode === true || options?.public === true;
  function live(options) {
    return !!options && g.location.protocol !== 'file:' && !publicMode(options)
      && !!options.token && /^prj_/.test(options.projectId) && validId(options.projectId.slice(4));
  }

  function unavailable(root, options, reason) {
    root.textContent = publicMode(options) ? '공개 모드에서는 화면 피드백을 숨깁니다.' : reason;
    return { destroy() {} };
  }

  // The token never follows a redirect. Serialize once, including the image and all idempotency keys.
  function client({ token, projectId }, signal) {
    function fetchPrivate(path, body) {
      const headers = { 'X-Board-Token': token };
      if (body) headers['Content-Type'] = 'application/json';
      return g.fetch(path, {
        headers, body, method: body ? 'POST' : 'GET', cache: 'no-store', redirect: 'error', mode: 'same-origin',
        signal: AbortSignal.any([signal, AbortSignal.timeout(15000)])
      });
    }
    async function status(feedbackId) {
      if (!validId(feedbackId)) throw new Error('BAD_ID');
      const response = await fetchPrivate('/feedback/' + feedbackId + '.json');
      if (response.status === 404) return null;
      if (!response.ok) throw new Error('UNAVAILABLE');
      const record = await response.json();
      if (record.feedbackId !== feedbackId || record.projectId !== projectId || !Number.isSafeInteger(record.revision)
        || !Array.isArray(record.pins) || !record.pins.length || record.pins.length > 3
        || !record.pins.every(pin => validId(pin.pinId) && Object.hasOwn(steps, pin.status) && pin.receipt)) {
        throw new Error('BAD_RECORD');
      }
      return record;
    }
    async function post(payload) {
      const body = JSON.stringify({ ...payload, projectId });
      const path = payload.action ? '/feedback/action' : '/feedback';
      for (let attempt = 0; ; attempt++) {
        signal.throwIfAborted();
        const response = await fetchPrivate(path, body);
        const result = await response.json();
        if (response.ok && result.ok === true && Number.isSafeInteger(result.revision)) return result;
        if (response.status !== 429 || result.code !== 'BUSY' || attempt === 2) {
          throw new Error(response.status === 409 ? 'CONFLICT' : 'UNAVAILABLE');
        }
        await new Promise(resolve => g.setTimeout(resolve, 1000));
      }
    }
    async function image({ feedbackId, image }) {
      if (!validId(feedbackId) || !/^[0-9a-f]{64}$/.test(image.sha256)) throw new Error('BAD_IMAGE');
      const response = await fetchPrivate('/feedback/' + feedbackId + '/image/' + image.sha256);
      if (!response.ok) throw new Error('NO_IMAGE');
      return g.createImageBitmap(await response.blob());
    }
    return { status, post, image };
  }

  function markers(pins) {
    return pins.map(({ x, y }, i) => {
      if (![x, y].every(n => Number.isFinite(n) && n >= 0 && n <= 1)) return '';
      return `<button type="button" class="fb-pin" data-pin="${i}" aria-label="핀 ${i + 1} 메모로 이동"
        style="--x:${100 * x}%;--y:${100 * y}%"><span>${i + 1}</span></button>`;
    }).join('');
  }

  function draw(canvas, image) {
    canvas.width = image.width;
    canvas.height = image.height;
    canvas.getContext('2d').drawImage(image, 0, 0);
    canvas.parentElement.style.setProperty('--ratio', image.width / image.height);
  }

  function detached(image, current) {
    if (!current) return false;
    const crop = rect => rect && [rect.x, rect.y, rect.w, rect.h];
    return ['sha256', 'w', 'h', 'rotation', 'buildId', 'rev'].some(k => image[k] !== current.image[k])
      || JSON.stringify(crop(image.crop)) !== JSON.stringify(crop(current.image.crop));
  }

  function editor({ projectName, assignee }, accept) {
    return `<section class="fb fb-compose" aria-label="화면 피드백">
      <h2>화면 피드백</h2>
      <fieldset><div class="fb-split">
        <div class="fb-column">
          <div class="fb-line"><button type="button" data-file>파일 선택</button>
            <input type="file" hidden accept="${esc(accept)}"><span>Ctrl+V로 붙여넣기</span></div>
          <p class="fb-help">PNG, JPEG, WebP · 최대 8 MiB</p>
          <h3>가림 미리보기 <span data-count></span></h3>
          <div class="fb-stage"><p data-empty tabindex="0">화면을 붙여넣거나 파일을 선택하세요.</p>
            <div class="fb-media" hidden><canvas role="button" tabindex="0" aria-label="핀 위치 지정"></canvas>
              <span data-markers></span><span class="fb-cursor" hidden></span></div></div>
          <div class="fb-line"><button type="button" data-box>가림 영역 추가</button>
            <button type="button" data-undo>가림 취소</button><button type="button" data-add>핀 추가</button></div>
          <p class="fb-help" data-hint></p>
          <label><input type="checkbox" data-review>가림 확인</label>
        </div>
        <div class="fb-column"><h3>핀 메모</h3><p class="fb-help" data-range>핀 1~3개를 지정하세요.</p>
          <ol></ol>
          <div class="fb-summary"><p>프로젝트 <strong>${esc(projectName)}</strong> · 담당자 <strong>${esc(assignee)}</strong></p>
            <p class="fb-help">삭제 후 24시간 보관</p></div>
          <label><input type="checkbox" data-consent>보낼 때 가린 초안을 이 기기에 저장</label>
          <div class="fb-line"><button type="button" data-restore>저장한 초안 열기</button>
            <button type="button" data-send>피드백 보내기</button></div>
        </div>
      </div></fieldset>
      <p role="status"></p><button type="button" data-check hidden>상태 확인</button>
    </section>`;
  }

  function noteFields(pins) {
    return pins.map((pin, i) => `<li>
      <div class="fb-line"><strong>핀 ${i + 1}</strong>
      <button type="button" data-remove="${i}" aria-label="핀 ${i + 1} 삭제">핀 삭제</button></div>
      <textarea rows="2" data-note="${i}" aria-label="핀 ${i + 1} 메모" placeholder="수정할 내용을 적어 주세요."></textarea>
    </li>`).join('');
  }

  async function showImage(figure, record, io) {
    try {
      const image = await io.image(record);
      try {
        draw(figure.querySelector('canvas'), image);
      } finally {
        image.close();
      }
      figure.querySelector('.fb-progress').remove();
      figure.querySelector('.fb-stage').hidden = false;
    } catch {
      figure.querySelector('.fb-progress').textContent = '이미지를 열 수 없습니다';
    }
  }

  function pinRow(pin, index, writable) {
    const { receipt, humanConfirmedAt, status } = pin;
    const [label, action, next] = steps[status];
    const resolved = status === 'resolved';
    const confirmed = resolved && Number.isSafeInteger(humanConfirmedAt);
    const done = [receipt.acceptedAt, receipt.dispatchedAt, receipt.proven === true && receipt.acknowledgedAt];
    const chips = ['접수됨', '전송됨', '수신 확인됨'].map((text, i) => {
      const settled = Number.isSafeInteger(done[i]);
      return `<span class="fb-chip${settled ? ' is-done' : ''}">${settled ? text : text.slice(0, -1) + ' 대기'}</span>`;
    }).join('');
    const button = (key, text) => `<button type="button" data-action="${key}">${text}</button>`;
    const retry = !resolved && receipt.failed && !receipt.proven;
    return `<li tabindex="-1" data-row="${index}">
      <div class="fb-line"><strong>핀 ${index + 1}</strong><span class="fb-chip ${status}">${label}</span>
        ${pin.reopenSeq ? '<span class="fb-help">재개 ' + esc(pin.reopenSeq) + '회</span>' : ''}
        ${confirmed ? '<strong>해결 확인됨</strong>' : ''}</div>
      <p class="fb-note">${esc(pin.text)}</p><div class="fb-line">${chips}</div>
      ${retry ? '<p class="fb-error">전송 실패</p>' : ''}
      ${writable ? `<div class="fb-line">${confirmed ? '' : button(action, next)}
        ${resolved ? button('reopen', '재개') : ''}${retry ? button('retry', '다시 시도') : ''}</div>` : ''}
    </li>`;
  }

  // current, when present, is a second authorized {feedbackId,image} record, never a caller-selected URL.
  function mount(root, options) {
    if (!live(options)) return unavailable(root, options, '실시간 상황판에서 화면 피드백을 확인하세요.');
    const { feedbackId, current } = options;
    const life = new AbortController();
    const { signal } = life;
    const io = client(options, signal);
    let record, pending = false;
    root.innerHTML = `<section class="fb fb-view" aria-label="화면 피드백">
      <div class="fb-line"><h2>화면 피드백</h2><button type="button" data-refresh>상태 확인</button></div>
      <p role="status"></p><div class="fb-split"></div></section>`;
    const message = root.querySelector('[role=status]');
    const body = root.querySelector('.fb-split');
    const rows = () => body.querySelectorAll('[data-row]');
    function render() {
      const split = detached(record.image, current);
      const figure = (label, pins) => `<figure><figcaption>${label}</figcaption>
        <p class="fb-progress" role="status">이미지 불러오는 중</p>
        <div class="fb-stage" hidden><div class="fb-media">
          <canvas aria-label="${label}"></canvas>${markers(pins)}</div></div></figure>`;
      body.innerHTML = `<div class="${split ? 'fb-compare' : ''}">${figure(split ? '원본 · 핀 위치' : '핀 위치', record.pins)}
        ${split ? figure('현재판 · 분리됨', []) : ''}</div><ol></ol>`;
      showImage(body.querySelector('figure'), record, io);
      if (split) showImage(body.querySelector('figure:last-child'), current, io);
      renderRows();
    }
    function renderRows() {
      body.querySelector('ol').innerHTML = record.pins.map((p, i) => pinRow(p, i, options.writable !== false)).join('');
    }
    async function update(action, index) {
      if (pending || signal.aborted) return;
      pending = true;
      message.textContent = action ? '상태 변경 중' : '상태 확인 중';
      root.querySelectorAll('button').forEach(b => { b.disabled = true; });
      try {
        if (action) {
          const pin = record.pins[index];
          const result = await io.post({ feedbackId, pinId: pin.pinId, action, expectedRevision: record.revision });
          if (signal.aborted) return;
          if (result.pin?.pinId !== pin.pinId || result.revision !== record.revision + 1
            || !Object.hasOwn(steps, result.pin.status)) throw new Error('CONFLICT');
          record.revision = result.revision;
          record.pins[index] = { ...pin, ...result.pin };
          renderRows();
          rows()[index].focus();
        } else {
          const next = await io.status(feedbackId);
          if (signal.aborted) return;
          if (!next || next.deletedAt != null || (next.expiresAt != null && next.expiresAt <= Date.now())) {
            body.replaceChildren();
            message.textContent = '피드백을 열 수 없습니다.';
            return;
          }
          record = next;
          render();
        }
        message.textContent = '';
      } catch (error) {
        if (!signal.aborted) message.textContent = error.message === 'CONFLICT'
          ? '변경된 내용이 있습니다. 상태를 다시 확인하세요.' : '상태를 확인하지 못했습니다. 다시 시도하세요.';
      } finally {
        pending = false;
        if (!signal.aborted) root.querySelectorAll('button').forEach(b => { b.disabled = false; });
      }
    }
    const refresh = () => update();
    root.addEventListener('click', event => {
      const button = event.target.closest('button');
      if (!button || pending) return;
      if (button.hasAttribute('data-refresh')) refresh();
      else if (button.hasAttribute('data-pin')) rows()[button.dataset.pin].focus();
      else if (button.dataset.action && options.writable !== false) update(button.dataset.action, button.closest('li').dataset.row);
    }, { signal });
    g.addEventListener('online', refresh, { signal });
    const ready = refresh();
    return { ready, refresh, destroy: () => life.abort() };
  }

  g.BriefFeedbackView = { mount, live, unavailable, client, markers, draw, validId, detached, editor, noteFields };
})(typeof globalThis !== 'undefined' ? globalThis : this);
