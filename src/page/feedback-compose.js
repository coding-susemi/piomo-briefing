// allow: SIZE_OK — the editor state machine owns the bitmap, user consent and pending ticket for one mount.
// The original exists only as an in-memory bitmap. Only the reviewed, re-decoded PNG leaves this editor.
(function (g) {
  'use strict';
  const accept = 'image/png,image/jpeg,image/webp';
  const limit = 8 * 1024 * 1024;
  const unit = n => Number.isFinite(n) && n >= 0 && n <= 1;
  const validText = text => typeof text === 'string' && text.trim() && text.isWellFormed() && [...text].length <= 1000;
  const unique = (pins, point) => !pins.some(p => p.x === point.x && p.y === point.y);

  function validDraft(draft) {
    const { pins, redactionBoxes, redactionReviewed, feedbackId, png } = draft;
    const { validId } = g.BriefFeedbackView;
    return redactionReviewed === true && validId(feedbackId) && png instanceof Blob
      && png.type === 'image/png' && png.size > 0 && png.size <= limit
      && Array.isArray(redactionBoxes) && redactionBoxes.every(b => b && [b.x, b.y, b.w, b.h].every(unit)
        && b.w > 0 && b.h > 0 && b.x + b.w <= 1 && b.y + b.h <= 1)
      && Array.isArray(pins) && pins.length >= 1 && pins.length <= 3
      && pins.every((p, i) => p && validId(p.pinId) && unit(p.x) && unit(p.y)
        && unique(pins.slice(0, i), p) && !!validText(p.text))
      && new Set(pins.map(p => p.pinId)).size === pins.length;
  }

  function point(canvas, event) {
    const r = canvas.getBoundingClientRect();
    const scale = Math.min(r.width / canvas.width, r.height / canvas.height);
    const w = canvas.width * scale, h = canvas.height * scale;
    const x = (event.clientX - r.left - (r.width - w) / 2) / w;
    const y = (event.clientY - r.top - (r.height - h) / 2) / h;
    return unit(x) && unit(y) ? { x, y } : null;
  }

  async function supported(file) {
    if (!file || !accept.split(',').includes(file.type) || file.size > limit || !file.size) return false;
    const head = String.fromCharCode(...new Uint8Array(await file.slice(0, 12).arrayBuffer()));
    switch (file.type) {
      case 'image/png': return head.startsWith('\x89PNG\r\n\x1a\n');
      case 'image/jpeg': return head.startsWith('\xff\xd8\xff');
      case 'image/webp': return head.startsWith('RIFF') && head.endsWith('WEBP');
    }
  }

  // Keep only the critical chunks emitted by the canvas encoder. Never retain EXIF, text or ancillary chunks.
  async function pixels(blob) {
    if (!blob || blob.type !== 'image/png' || blob.size > limit) throw new Error('SIZE');
    const bytes = new DataView(await blob.arrayBuffer());
    const parts = [blob.slice(0, 8)];
    for (let pos = 8; pos < blob.size;) {
      if (pos + 12 > blob.size) throw new Error('SIZE');
      const end = pos + 12 + bytes.getUint32(pos);
      if (end > blob.size) throw new Error('SIZE');
      const type = bytes.getUint32(pos + 4);
      if (type === 0x49484452 || type === 0x49444154 || type === 0x49454e44) parts.push(blob.slice(pos, end));
      pos = end;
    }
    return new Blob(parts, { type: 'image/png' });
  }

  async function bake(source, boxes) {
    const canvas = document.createElement('canvas');
    const { width, height } = source;
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d');
    ctx.drawImage(source, 0, 0);
    ctx.fillStyle = getComputedStyle(document.documentElement).getPropertyValue('--ink').trim();
    for (const box of boxes) {
      const x = Math.floor(box.x * width), y = Math.floor(box.y * height);
      ctx.fillRect(x, y, Math.ceil((box.x + box.w) * width) - x, Math.ceil((box.y + box.h) * height) - y);
    }
    return pixels(await new Promise(resolve => canvas.toBlob(resolve, 'image/png')));
  }

  // Only explicit restore or consented send opens the database. A stale completion must not delete a newer ticket.
  function storage(key, operation, draft) {
    return new Promise((resolve, reject) => {
      const open = g.indexedDB.open('omo-briefing.feedback', 1);
      let transaction, result, expired = false;
      const fail = () => { clearTimeout(timer); reject(new Error('STORAGE')); };
      const timer = setTimeout(() => {
        expired = true;
        fail();
        transaction?.abort();
      }, 4000);
      open.onupgradeneeded = () => open.result.createObjectStore('drafts');
      open.onerror = fail;
      open.onsuccess = () => {
        const db = open.result;
        if (expired) { db.close(); return; }
        try {
          transaction = db.transaction('drafts', operation === 'read' ? 'readonly' : 'readwrite');
          transaction.onabort = fail;
          transaction.oncomplete = () => { clearTimeout(timer); resolve(result); };
          const store = transaction.objectStore('drafts');
          if (operation === 'save') store.put(draft, key);
          else {
            const read = store.get(key);
            read.onsuccess = () => {
              result = read.result;
              if (operation === 'clear' && result?.feedbackId === draft.feedbackId) store.delete(key);
            };
          }
        } catch { fail(); }
        finally { db.close(); }
      };
    });
  }

  function mount(root, options) {
    const view = g.BriefFeedbackView;
    if (!view.live(options) || options.writable === false || !options.assignee || !options.projectName) {
      return view.unavailable(root, options, '실시간 상황판에서 프로젝트와 담당자를 확인한 후 피드백을 보낼 수 있습니다.');
    }
    const life = new AbortController(), { signal } = life;
    const io = view.client(options, signal);
    const key = [options.projectId, options.stageId || ''];
    root.innerHTML = view.editor(options, accept);
    const q = sel => root.querySelector(sel);
    const canvas = q('canvas'), review = q('[data-review]'), consent = q('[data-consent]');
    const file = q('input[type="file"]'), message = q('[role="status"]'), cursor = q('.fb-cursor');
    let source, png, feedbackId, saved, receipt, pending = false, uncertain = false, reconnected = false;
    let pins = [], boxes = [], lockedBoxes = 0, redact = false, corner, press, pos = { x: .5, y: .5 };
    const draft = () => ({ feedbackId, png, pins, redactionBoxes: boxes, redactionReviewed: review.checked });
    function controls() {
      q('fieldset').disabled = pending || uncertain;
      q('[data-check]').hidden = !uncertain;
      q('[data-check]').disabled = pending;
      q('[data-restore]').hidden = !!source;
      q('[data-box]').disabled = q('[data-add]').disabled = !png;
      q('[data-box]').setAttribute('aria-pressed', String(redact));
      q('[data-add]').setAttribute('aria-pressed', String(!!png && !redact));
      q('[data-undo]').disabled = boxes.length <= lockedBoxes;
      q('[data-count]').textContent = png ? `· ${boxes.length}개` : '';
      q('[data-range]').hidden = !!pins.length;
      review.disabled = !png || redact;
      q('[data-send]').disabled = redact || !validDraft(draft());
      canvas.tabIndex = pending || uncertain ? -1 : 0;
      canvas.setAttribute('aria-label', redact ? '가림 위치 지정' : '핀 위치 지정');
      q('[data-hint]').textContent = png ? (redact
        ? (corner ? '반대쪽 모서리를 지정하세요.' : '가릴 영역의 두 모서리를 지정하세요.')
        : '핀을 찍을 위치를 누르거나 방향키와 Enter로 지정하세요.') : '';
    }
    function notes() {
      q('[data-markers]').innerHTML = view.markers(pins);
      q('ol').innerHTML = view.noteFields(pins);
      root.querySelectorAll('textarea').forEach((area, i) => { area.value = pins[i].text; });
      controls();
    }
    async function run(job) {
      if (pending || signal.aborted) return;
      pending = true;
      controls();
      try { await job(); }
      catch (error) {
        if (signal.aborted || reconnected) return;
        message.textContent = uncertain ? '접수 여부를 알 수 없습니다. 상태를 확인하세요.'
          : error.message === 'STORAGE' ? '기기에 저장할 수 없습니다. 초안은 이 화면에 남아 있습니다.'
            : 'PNG, JPEG, WebP 형식의 8 MiB 이하 이미지를 선택하세요.';
      } finally {
        pending = false;
        // Consume this flight's online events before the next lookup, even if it too fails.
        const reconcile = uncertain && reconnected;
        reconnected = false;
        if (!signal.aborted && reconcile) run(check);
        else if (!signal.aborted) {
          controls();
          if (uncertain) q('[data-check]').focus();
        }
      }
    }
    async function preview(next, nextBoxes, savedDraft) {
      review.checked = false;
      message.textContent = '가림 미리보기를 준비하고 있습니다.';
      const input = next || source;
      const output = savedDraft ? await pixels(savedDraft.png) : await bake(input, nextBoxes);
      const decoded = await g.createImageBitmap(output);
      try {
        if (signal.aborted) return;
        view.draw(canvas, decoded);
      } finally { decoded.close(); }
      if (next) {
        source?.close();
        source = next;
        feedbackId = savedDraft?.feedbackId || crypto.randomUUID();
        pins = savedDraft?.pins || [];
        lockedBoxes = nextBoxes.length;
        saved = !!savedDraft;
        consent.checked = saved;
        q('[data-send]').textContent = '피드백 보내기';
      }
      boxes = nextBoxes;
      png = output;
      canvas.parentElement.hidden = false;
      q('[data-empty]').hidden = true;
      corner = press = null;
      redact = false;
      cursor.hidden = true;
      message.textContent = '';
      notes();
    }
    function attach(item) {
      if (uncertain) return;
      run(async () => {
        review.checked = false;
        if (!await supported(item)) throw new Error('FORMAT');
        const input = await g.createImageBitmap(item, { imageOrientation: 'from-image' });
        try {
          if (input.width > 8192 || input.height > 8192) throw new Error('SIZE');
          await preview(input, []);
        } finally { if (source !== input) input.close(); }
      });
    }
    function changeBoxes(next) {
      run(() => preview(null, next));
    }
    function place(p) {
      if (!p || !png || pending || uncertain) return;
      message.textContent = '';
      if (redact) {
        if (!corner) { corner = p; controls(); return; }
        const x = Math.min(corner.x, p.x), y = Math.min(corner.y, p.y);
        const w = Math.abs(corner.x - p.x), h = Math.abs(corner.y - p.y);
        if (w && h) changeBoxes([...boxes, { x, y, w, h }]);
        else message.textContent = '가로와 세로가 있는 영역을 지정하세요.';
        return;
      }
      if (pins.length >= 3 || !unique(pins, p)) {
        message.textContent = '서로 다른 위치에 핀 1~3개를 지정하세요.';
        return;
      }
      pins.push({ ...p, pinId: crypto.randomUUID(), text: '' });
      notes();
      q(`[data-note="${pins.length - 1}"]`).focus();
    }
    async function accepted(result) {
      let warning = '';
      if (saved) {
        try { await storage(key, 'clear', result); }
        catch { warning = '접수됐지만 기기의 초안을 삭제하지 못했습니다.'; }
      }
      if (signal.aborted) return;
      life.abort();
      source.close();
      receipt = view.mount(root, { ...options, feedbackId });
      if (warning) root.prepend(document.createTextNode(warning));
      options.onAccepted?.({ feedbackId, revision: result.revision });
    }
    async function check() {
      message.textContent = '접수 상태를 확인하고 있습니다.';
      const result = await io.status(feedbackId);
      if (signal.aborted) return;
      if (result) return accepted(result);
      uncertain = false;
      q('[data-send]').textContent = '다시 시도';
      message.textContent = '아직 접수되지 않았습니다. 초안을 확인하고 다시 시도하세요.';
    }
    async function restore() {
      let data;
      try { data = await storage(key, 'read'); }
      catch { throw new Error('STORAGE'); }
      if (!data) { message.textContent = '저장된 초안이 없습니다.'; return; }
      if (!validDraft(data)) { message.textContent = '저장된 초안을 열 수 없습니다.'; return; }
      const image = await g.createImageBitmap(data.png);
      try { await preview(image, data.redactionBoxes, data); }
      finally { if (source !== image) image.close(); }
      if (signal.aborted) return;
      uncertain = true;
      await check();
    }
    async function send() {
      if (redact || uncertain || !validDraft(draft())) return;
      message.textContent = '피드백을 보내고 있습니다.';
      if (consent.checked || saved) {
        try { await storage(key, consent.checked ? 'save' : 'clear', draft()); }
        catch { throw new Error('STORAGE'); }
        saved = consent.checked;
      }
      const bytes = new Uint8Array(await png.arrayBuffer());
      const parts = [];
      for (let i = 0; i < bytes.length; i += 24576) parts.push(btoa(String.fromCharCode(...bytes.subarray(i, i + 24576))));
      uncertain = true;
      const result = await io.post({ feedbackId, stageId: options.stageId || undefined, redactionReviewed: true,
        redactionBoxes: boxes, pins, imageBase64: parts.join('') });
      if (result.feedbackId !== feedbackId) throw new Error('CONFLICT');
      await accepted(result);
    }
    root.addEventListener('paste', event => {
      const item = Array.from(event.clipboardData?.items || []).find(i => i.kind === 'file');
      if (item) { event.preventDefault(); attach(item.getAsFile()); }
    }, { signal });
    file.addEventListener('change', () => { if (file.files.length) attach(file.files[0]); file.value = ''; }, { signal });
    root.addEventListener('input', event => {
      const area = event.target;
      if (area.matches('textarea')) {
        pins[area.dataset.note].text = area.value;
        area.setAttribute('aria-invalid', String(!validText(area.value)));
        message.textContent = validText(area.value) ? '' : '핀 메모는 1~1000자로 입력하세요.';
      }
      controls();
    }, { signal });
    canvas.addEventListener('pointerdown', event => { press = redact && !corner && point(canvas, event); }, { signal });
    canvas.addEventListener('click', event => {
      const p = point(canvas, event);
      if (press && p && Math.abs(press.x - p.x) > .005 && Math.abs(press.y - p.y) > .005) corner = press;
      press = null;
      place(p);
    }, { signal });
    canvas.addEventListener('keydown', event => {
      if (pending || uncertain) return;
      const delta = event.shiftKey ? .1 : .01;
      const clamp = n => Math.min(1, Math.max(0, n));
      switch (event.key) {
        case 'ArrowLeft': pos.x = clamp(pos.x - delta); break;
        case 'ArrowRight': pos.x = clamp(pos.x + delta); break;
        case 'ArrowUp': pos.y = clamp(pos.y - delta); break;
        case 'ArrowDown': pos.y = clamp(pos.y + delta); break;
        case 'Enter': case ' ': place({ ...pos }); break;
        case 'Escape': corner = null; redact = false; controls(); break;
        default: return;
      }
      event.preventDefault();
      cursor.hidden = event.key === 'Escape' || document.activeElement !== canvas;
      cursor.style.left = `${pos.x * 100}%`;
      cursor.style.top = `${pos.y * 100}%`;
    }, { signal });
    root.addEventListener('click', event => {
      const button = event.target.closest('button');
      if (!button || pending) return;
      if (button.hasAttribute('data-check')) { run(check); return; }
      if (uncertain) return;
      const data = button.dataset;
      if ('file' in data) file.click();
      if ('restore' in data) run(restore);
      if ('send' in data) run(send);
      if ('undo' in data && boxes.length > lockedBoxes) changeBoxes(boxes.slice(0, -1));
      if ('box' in data || 'add' in data) {
        redact = 'box' in data && !redact;
        if (redact) review.checked = false;
        corner = press = null;
        controls();
        canvas.focus();
      }
      if ('pin' in data) q(`[data-note="${data.pin}"]`).focus();
      if ('remove' in data) {
        pins.splice(Number(data.remove), 1);
        notes();
        q('[data-add]').focus();
      }
    }, { signal });
    g.addEventListener('online', () => {
      if (!uncertain) return;
      if (pending) reconnected = true;
      else run(check);
    }, { signal });
    controls();
    return { destroy() { life.abort(); receipt?.destroy(); if (!receipt) source?.close(); } };
  }
  g.BriefFeedbackCompose = { mount, point, supported, validDraft };
})(typeof globalThis !== 'undefined' ? globalThis : this);
