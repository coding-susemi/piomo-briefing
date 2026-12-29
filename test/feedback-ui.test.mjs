import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { setImmediate as settle } from 'node:timers/promises';
import assert from 'node:assert/strict';
import { createContext, runInContext, Script } from 'node:vm';
import { makeController } from './fixtures/controller-dom.mjs';

const projectId = 'prj_' + randomUUID();
const feedbackId = randomUUID();
const options = { projectId, feedbackId, token: 'fixture', projectName: 'VL-chat', assignee: '리드' };
const png = new Blob([Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10)], { type: 'image/png' });
const pin = (x, y) => ({ x, y, pinId: randomUUID(), text: '메모' });
const draft = { png, feedbackId, pins: [pin(0, 1)], redactionBoxes: [], redactionReviewed: true };

function browser(globals = {}) {
  const ctx = createContext({ AbortSignal, Blob, location: { protocol: 'http:' }, ...globals });
  for (const name of ['feedback-compose.js', 'feedback-view.js']) {
    runInContext(readFileSync(new URL('../src/page/' + name, import.meta.url), 'utf8'), ctx, { filename: name });
  }
  return { compose: ctx.BriefFeedbackCompose, view: ctx.BriefFeedbackView };
}

test('classic scripts tolerate file mode without a DOM, network, storage, or clipboard', () => {
  const { compose, view } = browser({ location: { protocol: 'file:' } });
  for (const surface of [compose, view]) {
    const root = {};
    surface.mount(root, options).destroy();
    assert.match(root.textContent, /실시간 상황판/);
  }
});

test('only PNG, JPEG and WebP with matching magic bytes and size can enter the editor', async () => {
  const { supported } = browser().compose;
  assert.equal(await supported(png), true);
  assert.equal(await supported(new Blob([Uint8Array.of(255, 216, 255)], { type: 'image/jpeg' })), true);
  assert.equal(await supported(new Blob(['RIFF1234WEBP'], { type: 'image/webp' })), true);
  for (const type of ['image/svg+xml', 'image/png', 'image/jpeg', 'image/webp']) {
    assert.equal(await supported(new Blob(['<svg/>'], { type })), false);
  }
  assert.equal(await supported(new Blob([png, new Uint8Array(8 * 1024 * 1024)], { type: 'image/png' })), false);
});

test('review cannot be inferred from a box; clean screenshots and three pins have explicit limits', () => {
  const { validDraft } = browser().compose;
  const pins = [pin(0, 0), pin(.25, .75), pin(1, 1)];
  const redactionBoxes = [{ x: 0, y: 0, w: .1, h: .5 }];
  assert.equal(validDraft(draft), true);
  assert.equal(validDraft({ ...draft, pins, redactionBoxes }), true);
  for (const change of [
    { redactionReviewed: false, redactionBoxes }, { redactionReviewed: undefined }, { redactionBoxes: null },
    { redactionBoxes: [{ x: .5, y: 0, w: .6, h: .1 }] }, { redactionBoxes: [{ x: 0, y: 0, h: .2, w: 0 }] },
    { pins: [] }, { pins: [...pins, pin(.5, .5)] }, { pins: [pin(.1, .2), pin(.1, .2)] },
    { pins: [pins[0], { ...pins[0], x: .75 }] }, { pins: [pin(-.01, .1)] }, { pins: [pin(.1, 1.01)] },
    { pins: [pin(.1, NaN)] }, { pins: [pin(Infinity, .5)] }, { pins: [pin('0', 1)] },
    { png: new Blob([], { type: 'image/png' }) }, { png: new Blob([png], { type: 'image/jpeg' }) }
  ]) assert.equal(validDraft({ ...draft, ...change }), false);
  const withNote = text => validDraft({ ...draft, pins: [{ ...pins[0], text }] });
  for (const text of ['', ' \n', '가'.repeat(1001), '𐐀'.repeat(1001), '\ud800']) assert.equal(withNote(text), false);
  assert.equal(withNote('𐐀'.repeat(1000)), true);
});

test('pin coordinates exclude both axes of letterboxing after CSS scaling and scrolling', () => {
  const { point } = browser().compose;
  const canvas = { width: 400, height: 200, getBoundingClientRect: () => ({ left: 25, top: -10, width: 200, height: 200 }) };
  const at = (clientX, clientY) => point(canvas, { clientX, clientY });
  assert.equal(at(50, 39), null);
  assert.equal(at(125, 141), null);
  assert.deepEqual({ ...at(25, 40) }, { x: 0, y: 0 });
  assert.deepEqual({ ...at(225, 140) }, { x: 1, y: 1 });
  canvas.height = 800;
  assert.equal(at(74, 0), null);
  assert.deepEqual({ ...at(100, 140) }, { x: .25, y: .75 });
  canvas.width = 0;
  assert.equal(at(125, 90), null);
});

test('compare detaches on capture changes, including same bytes but different crop, build or revision', () => {
  const { detached } = browser().view;
  const image = { sha256: 'a'.repeat(64), w: 50, h: 25, crop: { x: 0, y: 0, w: 1, h: 1 }, buildId: 'a', rotation: 0, rev: 1 };
  assert.equal(detached(image, { image: { ...image, crop: { y: 0, x: 0, h: 1, w: 1 } } }), false);
  for (const change of [{ sha256: 'b'.repeat(64) }, { w: 51 }, { h: 26 }, { crop: null },
    { rotation: 90 }, { buildId: 'b' }, { rev: 2 }]) {
    assert.equal(detached(image, { image: { ...image, ...change } }), true);
  }
});

test('BUSY retries a byte-identical body at most twice; a second interruption cannot become a new send', async () => {
  const life = new AbortController();
  const bodies = [];
  const { view } = browser({
    fetch: async (path, init) => {
      assert.equal(path, '/feedback');
      assert.equal(init.headers['X-Board-Token'], options.token);
      bodies.push(init.body);
      return Response.json({ code: 'BUSY' }, { status: 429 });
    },
    setTimeout: queueMicrotask
  });
  const io = view.client(options, life.signal);
  const payload = { feedbackId, pins: draft.pins, imageBase64: 'Zm9v' };
  await assert.rejects(io.post(payload), /UNAVAILABLE/);
  assert.equal(bodies.length, 3);
  assert.equal(new Set(bodies).size, 1);
  assert.deepEqual(JSON.parse(bodies[0]), { ...payload, projectId });
  life.abort();
  await assert.rejects(io.post(payload), { name: 'AbortError' });
  assert.equal(bodies.length, 3);
});

test('no silent retry on ambiguous errors or conflicting action revision; mismatched project status is not a receipt', async () => {
  const paths = [];
  const pinRecord = { ...draft.pins[0], status: 'queued', receipt: {
    acceptedAt: 1, dispatchedAt: null, acknowledgedAt: null, proven: false
  } };
  const record = { feedbackId, projectId: 'prj_' + randomUUID(), revision: 1, pins: [pinRecord] };
  const { view } = browser({
    fetch: async path => {
      paths.push(path);
      if (path === '/feedback/action') return Response.json({ code: 'STALE' }, { status: 409 });
      if (path === '/feedback') throw new TypeError('offline');
      return Response.json(record);
    }
  });
  const io = view.client(options, new AbortController().signal);
  await assert.rejects(io.post({ feedbackId }), /offline/);
  await assert.rejects(io.post({ feedbackId, action: 'reopen' }), /CONFLICT/);
  await assert.rejects(io.status(feedbackId), /BAD_RECORD/);
  assert.deepEqual(paths, ['/feedback', '/feedback/action', `/feedback/${feedbackId}.json`]);
  record.projectId = projectId;
  assert.deepEqual(await io.status(feedbackId), record);
});

const ticketGet = `GET /feedback/${feedbackId}.json`;
async function restoredTicket(t) {
  const { ctx, document, fetches, fire } = makeController({
    modules: ['feedback-view', 'feedback-compose'], abort: true, scriptBodies: { page: 'globalThis.BriefPage = { state: {} };' }
  });
  const events = new EventTarget();
  const read = { result: structuredClone(draft) };
  const transaction = { objectStore: () => ({ get: () => read }) };
  const open = { result: { transaction: () => transaction, close() {} } };
  Object.assign(ctx, { Blob, AbortSignal, addEventListener: events.addEventListener.bind(events),
    indexedDB: { open: () => open }, createImageBitmap: async () => ({ width: 1, height: 1, close() {} }) });
  const root = document.createElement('main');
  const q = root.querySelector.bind(root);
  const mounted = ctx.BriefFeedbackCompose.mount(root, options);
  t.after(mounted.destroy);
  q('canvas').getContext = () => ({ drawImage() {} });
  const restore = q('[data-restore]');
  restore.setAttribute('data-restore', '');
  fire(restore, 'click');
  open.onsuccess();
  read.onsuccess();
  transaction.oncomplete();
  await settle();
  const calls = () => fetches.map(r => `${r.opts.method} ${r.url}`);
  assert.deepEqual(calls(), [ticketGet]);
  return { q, calls, fetches, destroy: mounted.destroy, online: () => events.dispatchEvent(new Event('online')) };
}

for (const count of [1, 2]) {
  test(`restored ticket: ${count} online event(s) during a failed GET trigger one status-only follow-up`, async t => {
    const { q, calls, fetches, online } = await restoredTicket(t);
    for (let n = 0; n < count; n++) online();
    assert.deepEqual(calls(), [ticketGet]);
    fetches[0].reject(new TypeError('offline'));
    await settle();
    assert.deepEqual(calls(), [ticketGet, ticketGet]);
    fetches[1].resolve(new Response(null, { status: 404 }));
    await settle();
    assert.deepEqual(calls(), [ticketGet, ticketGet]);
    assert.equal(q('fieldset').disabled, false);
    assert.equal(q('[data-check]').hidden, true);
    assert.equal(q('[data-review]').checked, false);
    assert.equal(q('textarea').value, draft.pins[0].text);
  });
}

test('an interrupted status check consumes duplicate reconnects once even when the follow-up also fails', async t => {
  const { q, calls, fetches, online } = await restoredTicket(t);
  fetches[0].reject(new TypeError('offline'));
  await settle();
  online(); online(); online();
  assert.deepEqual(calls(), [ticketGet, ticketGet]);
  fetches[1].reject(new TypeError('offline'));
  await settle();
  assert.deepEqual(calls(), [ticketGet, ticketGet, ticketGet]);
  fetches[2].reject(new TypeError('offline'));
  await settle();
  assert.deepEqual(calls(), [ticketGet, ticketGet, ticketGet]);
  assert.equal(q('[data-check]').disabled, false);
  assert.equal(q('[data-check]').hidden, false);
});

for (const phase of ['in flight', 'before follow-up']) {
  test(`destroy ${phase} cancels deferred reconciliation and later online notifications`, async t => {
    const { q, calls, fetches, online, destroy } = await restoredTicket(t);
    const status = q('[role="status"]').textContent;
    online();
    if (phase === 'before follow-up') fetches[0].reject(new TypeError('offline'));
    destroy();
    online();
    await settle();
    assert.equal(fetches[0].opts.signal.aborted, true);
    assert.deepEqual(calls(), [ticketGet]);
    assert.equal(q('[role="status"]').textContent, status);
  });
}

test('image fetch uses exactly the private route, rejects redirects and refuses an unauthorized bitmap', async () => {
  const image = { sha256: 'b'.repeat(64) };
  let decoded = 0;
  const { view } = browser({
    fetch: async (path, init) => {
      assert.equal(path, `/feedback/${feedbackId}/image/${image.sha256}`);
      assert.equal(init.headers['X-Board-Token'], options.token);
      assert.equal(init.redirect, 'error');
      assert.equal(init.cache, 'no-store');
      return new Response('denied', { status: 403 });
    },
    createImageBitmap() { decoded++; }
  });
  const io = view.client(options, new AbortController().signal);
  await assert.rejects(io.image({ feedbackId, image }), /NO_IMAGE/);
  await assert.rejects(io.image({ feedbackId, image: { sha256: '../untrusted' } }), /BAD_IMAGE/);
  assert.equal(decoded, 0);
});

test('public mode hides compose and view even on http with a valid token and zero I/O', () => {
  let fetched = 0;
  const { compose, view } = browser({ fetch: () => { fetched++; throw new Error('network'); } });
  for (const flag of [{ publicMode: true }, { public: true }]) {
    for (const surface of [compose, view]) {
      const root = {};
      surface.mount(root, { ...options, ...flag }).destroy();
      assert.match(root.textContent, /공개 모드/);
    }
  }
  assert.equal(fetched, 0);
});

// Check attributes inside opening tags, not IndexedDB callbacks or escaped note text.
const inlineHandler = /<[a-z][^>]*\son[a-z]+\s*=/i;

test('classic page scripts compile without ESM or inline event attributes', () => {
  for (const name of ['feedback-compose.js', 'feedback-view.js']) {
    const src = readFileSync(new URL('../src/page/' + name, import.meta.url), 'utf8');
    assert.doesNotThrow(() => new Script(src, { filename: name }));
    assert.doesNotMatch(src, /^\s*(?:import|export)\b/m);
    assert.doesNotMatch(src, inlineHandler);
  }
});

test('feedback styles use board theme and target tokens and respect reduced motion', () => {
  const css = readFileSync(new URL('../src/page/feedback.css', import.meta.url), 'utf8');
  assert.doesNotMatch(css, /#[\da-f]{3,8}\b|(?:rgb|hsl|oklch|light-dark)a?\(|prefers-color-scheme/i);
  assert.match(css, /--fb-hit:\s*var\(--ctl-h\)/);
  assert.match(css, /@media\s*\(max-width:\s*599px\),\s*\(pointer:\s*coarse\)[\s\S]*--fb-hit:\s*var\(--hit\)/);
  assert.match(css, /@media\s*\(prefers-reduced-motion:\s*reduce\)[\s\S]*animation:\s*none;[\s\S]*transition:\s*none;/);
});

test('untrusted project and assignee names render as text, never elements or event attributes', () => {
  const { view } = browser();
  const html = view.editor({ projectName: '<img src=x onerror=alert(1)>', assignee: '"><script>x()</script>' }, 'image/png');
  assert.doesNotMatch(html, /<(?:img|script)\b/i);
  assert.doesNotMatch(html, inlineHandler);
  assert.match(html, /&lt;img src=x onerror=alert\(1\)&gt;/);
  assert.match(html, /&quot;&gt;&lt;script&gt;x\(\)&lt;\/script&gt;/);
});
