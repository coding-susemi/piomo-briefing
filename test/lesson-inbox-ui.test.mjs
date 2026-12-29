import './helpers/refuse-live-writes.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { scanSinks } from './helpers/sink-scan.mjs';
import { readLessonInbox, prepareCapture } from '../src/lesson-bridge.mjs';
import { admitLessonCandidate } from '../src/lesson-candidates.mjs';
import { readSafetyState, recordSafetyFault } from '../src/lesson-safety.mjs';
import { createVerifiedPin, makePinEvent, setupLessonProject, T0 } from './helpers/lesson-fixtures.mjs';
import { createFakeMemento, enableLessonFlags, ownerActor } from './helpers/lesson-bridge-fixtures.mjs';

const read = name => readFileSync(new URL(`../src/page/${name}`, import.meta.url), 'utf8');
const js = read('lesson-inbox.js');
const script = new vm.Script(js, { filename: 'lesson-inbox.js' });
const context = { AbortController, AbortSignal };
script.runInNewContext(context);
const { render, mount, renderCardBacklink } = context.BriefLessonInbox;
const id = '10000000-0000-4000-8000-000000000001';
const projectId = `prj_${id}`;
const path = `/p/${projectId}/r/${id}/v/2/pin/${id}`;
const candidate = {
  projectId, candidateId: id, state: 'candidate', symptomKey: '시작 실패', rev: 2,
  evidenceRef: { reportId: id, pinId: id }, conclusion: '설치를 확인합니다.', exception: '오프라인 제외'
};
const inbox = {
  items: [candidate], flags: { lessonPromotion: true }, safety: { halted: false, faults: [] },
  recommendations: { status: 'INDEXING', cards: [] }
};
const owner = { owner: true };
const prepared = handoffId => ({
  ...candidate, state: 'prepared', handoffId, packet: {
    tool: 'memento_capture', handoffId, autoExecute: false, ownerOnly: true, candidateId: id,
    payload: { handoffId, title: '교훈 등록' }
  }
});
const button = (html, act) => html.match(new RegExp(`<button[^>]*data-act="${act}"[^>]*>`))?.[0];

// Minimal DOM: exercises the mounted click listener and live controls, without an HTML interpreter.
function panel() {
  let listener;
  const doc = {
    createTextNode: textContent => ({ textContent }),
    createElement: tag => ({
      tag, dataset: {}, children: [], ownerDocument: doc,
      append(...nodes) { this.children.push(...nodes); },
      closest() { return this; }
    })
  };
  const all = node => [node, ...(node.children || []).flatMap(all)];
  const root = {
    ownerDocument: doc, children: [],
    addEventListener(_, fn) { listener = fn; },
    removeEventListener(_, fn) { if (listener === fn) listener = undefined; },
    replaceChildren(...nodes) { root.children = nodes; },
    contains(node) { return all(root).includes(node); },
    querySelector() { return all(root).find(n => n.role === 'status'); },
    querySelectorAll() { return all(root).filter(n => n.tag === 'button' && !n.disabled); },
    find(act) { return all(root).find(n => n.dataset?.act === act); },
    click(act) { const target = root.find(act); assert.ok(target, act); return listener?.({ target }); },
    words() { return all(root).map(n => n.textContent).join(''); }
  };
  return root;
}

test('classic script exposes a pure renderer and binder; stylesheet uses defined board tokens only', () => {
  assert.equal(typeof render, 'function');
  assert.equal(typeof mount, 'function');
  assert.equal(typeof renderCardBacklink, 'function');
  assert.deepEqual(scanSinks([{ file: 'lesson-inbox.js', text: js }]), []);
  const css = read('lesson-inbox.css'), tokens = read('tokens.css');
  assert.doesNotMatch(css, /#[\da-f]{3,8}\b|\b(?:rgba?|hsla?|oklch|color)\s*\(/i);
  for (const [, name] of css.matchAll(/var\((--[\w-]+)/g)) assert.ok(tokens.includes(`${name}:`), name);
  for (const name of ['--lh', '--ctl-edge', '--ctl-h', '--hit']) assert.ok(css.includes(`var(${name})`));
  assert.match(css, /@media \(max-width: 599px\)[\s\S]*min-height: var\(--hit\)/);
  assert.ok(parseFloat(tokens.match(/--lh:\s*([\d.]+)/)[1]) >= 1.35);
  assert.ok(parseInt(tokens.match(/--ctl-h:\s*(\d+)/)[1]) >= 24);
  assert.ok(parseInt(tokens.match(/--hit:\s*(\d+)/)[1]) >= 44);
});

test('all display and handoff fields escape hostile text; noncanonical sources cannot navigate', () => {
  const bad = '<img src=x onerror="boom">&\'`';
  const html = render({ ...inbox, items: [
    { ...prepared('handoff' + bad), symptomKey: 'name' + bad, text: 'text' + bad, conclusion: 'claim' + bad,
      exception: 'except' + bad, linkPath: 'javascript:alert(1)' },
    { ...candidate, candidateId: bad, state: 'conflict', conflictReason: 'conflict' + bad, linkPath: `${path}/..` }
  ] }, { ...owner, error: { message: 'error' + bad } });
  for (const field of ['text', 'name', 'claim', 'except', 'conflict', 'handoff', 'error']) {
    assert.ok(html.includes(`${field}&lt;img`), field);
  }
  assert.match(html, /&quot;boom&quot;&gt;&amp;&#39;&#96;/);
  assert.doesNotMatch(html, /<img|javascript:|data-path=|onerror="|<script/i);
  for (const invalid of [`${path}?q=x`, `//example.org${path}`, path.replace('/2/', '/02/'), '#'+path,
    path.replace('/2/', '/9007199254740992/'), '/p/../../bad', '<script>']) {
    assert.equal(renderCardBacklink('a', { a: { path: invalid } }), '');
  }
});

test('readLessonInbox + full rows: one explicit owner prepare, copy and confirm; no Memento command', async t => {
  const env = setupLessonProject(t), mem = createFakeMemento();
  enableLessonFlags(env.store);
  const pin = createVerifiedPin(env);
  const { candidate: detail } = admitLessonCandidate(env.store, makePinEvent(env, pin), { access: env.access, now: T0 + 100 });
  const summary = await readLessonInbox(env.store, { host: mem.host });
  const original = `/p/${env.projectId}/r/${env.report.reportId}/v/1/pin/${pin.pinId}`;
  const html = render(summary, { owner: true, candidates: [detail] });
  assert.ok(html.includes(`data-act="lesson-open-source" data-path="${original}"`));
  assert.match(html, /data-state="candidate"/);
  assert.ok(html.includes(detail.conclusion));
  assert.doesNotMatch(button(html, 'prepare_capture'), /disabled/);
  const root = panel(), requests = [], opened = [], copied = [];
  const ui = mount(root, { owner: true, inbox: summary, candidates: [detail],
    onOpenSource: p => opened.push(p), copy: value => copied.push(JSON.parse(value)),
    onAction: body => {
      requests.push(body);
      if (body.action === 'prepare_capture') return prepareCapture(env.store, {
        candidateId: body.candidateId, actor: ownerActor(env)
      }, { host: mem.host, now: T0 + 101 });
      return { ok: false, state: 'prepared', code: 'CARD_NOT_FOUND' };
    }
  });
  await ui.ready;
  await root.click('lesson-open-source');
  assert.deepEqual(opened, [original]);
  assert.equal(requests.length, 0);
  await root.click('prepare_capture');
  assert.equal(copied.length, 0);
  await root.click('lesson-copy');
  assert.equal(requests.length, 1);
  const [packet] = copied;
  assert.deepEqual([packet.tool, packet.ownerOnly, packet.autoExecute], ['memento_capture', true, false]);
  assert.equal(packet.payload.handoffId, packet.handoffId);
  assert.equal(packet.payload.sourceRef, `lesson-handoff:${packet.handoffId}`);
  assert.ok(packet.payload.notes.split('\n').includes(`route=${original}`));
  await root.click('confirm_capture');
  assert.equal(requests[1].handoffId, packet.handoffId);
  assert.deepEqual(requests.map(r => r.action), ['prepare_capture', 'confirm_capture']);
  assert.match(root.words(), /CARD_NOT_FOUND/);
  ui.destroy();
  await root.click('confirm_capture');
  assert.equal(requests.length, 2);
  assert.equal(mem.getHandleCalls(), 0);
});

test('cohort ledger distinguishes zero, exact and below-threshold rates without rounding into eligibility', () => {
  for (const [D, N, rate, band, label] of [
    [0, 0, null, 'unknown', '미집계'], [20, 19, 95, 'pass', '95% · 충족'],
    [20, 18, 90, 'below', '90% · 미달'], [100000, 94999, 94.999, 'below', '94.999% · 미달'],
    [1000000, 949999, 94.9999, 'below', '94.999% · 미달']
  ]) {
    const html = render(inbox, { metrics: { cohort: { D, N, rate } } });
    assert.ok(html.includes(`data-ledger="${band}"`));
    assert.ok(html.includes(label));
    assert.ok(html.includes(`정상 접수(N) ${N} / 전체(D) ${D}`));
    assert.match(html, /승인·피드백 제외/);
  }
});

test('backlinks use original decision or pin paths and retain the owner retraction warning without mutation', () => {
  const decision = `/p/${projectId}/decision/${id}`;
  const link = Object.freeze({ cardId: 'a', path: decision, status: 'active' });
  const links = Object.freeze({ links: Object.freeze({ a: link }) });
  const flaggedCards = [Object.freeze({ cardId: 'a', cardRev: 1, path: decision, reason: 'reopen' })];
  const html = renderCardBacklink('a', links, flaggedCards);
  assert.ok(html.includes(`href="${decision}"`));
  assert.match(html, /철회됨 · 소유자 확인 필요/);
  assert.equal(renderCardBacklink('unknown', links, flaggedCards), '');
  assert.ok(renderCardBacklink('b', { b: { path } }, []).includes(`href="${path}"`));
  assert.ok(renderCardBacklink('b', new Map([['b', { path }]]), [{ cardId: 'b' }]).includes(`href="${path}"`));
  const notice = render({ ...inbox, flaggedCards });
  assert.match(notice, /소유자가 메멘토에서 직접 카드 상태를 변경하세요/);
  assert.doesNotMatch(notice, /setStatus|자동 복구/);
  assert.equal(link.status, 'active');
});

test('real safety faults and unreadable safety.json stop promotions, not access to originals', t => {
  const env = setupLessonProject(t);
  for (const kind of ['bad_promotion', 'leak', 'retraction_fault']) {
    recordSafetyFault(env.store, { kind, projectId: env.projectId, now: T0 + 200 });
  }
  const faults = readSafetyState(env.store);
  env.store.replace('board-v1/safety.json', { halted: false, faults: 'corrupt' });
  for (const safety of [faults, readSafetyState(env.store), { status: 'unreadable' }]) {
    const html = render({ ...inbox, items: [candidate, prepared('hidden')], safety }, owner);
    assert.match(html, /role="alert"[^>]*>등록 중단/);
    if (safety === faults) {
      assert.match(html, /등록 중단 · 잘못된 등록 · 정보 유출 · 철회 처리 오류/);
      assert.match(html, /잘못된 등록 1 · 유출 1 · 철회 오류 1/);
    }
    else assert.match(html, /safety\.json을 읽을 수 없습니다/);
    for (const act of ['prepare_capture', 'confirm_capture']) assert.match(button(html, act), /disabled/);
    assert.doesNotMatch(button(html, 'lesson-open-source'), /disabled/);
    assert.doesNotMatch(html, /memento_capture|자동 복구|hidden/);
  }
});

test('no owner, rollback, disconnected and missing safety are read-only; forged clicks cannot submit', async () => {
  for (const [options, patch] of [
    [{}, {}], [{ ...owner, flags: { lessonPromotion: false } }, {}],
    [owner, { flags: {} }], [owner, { safety: null }], [owner, { flags: { lessonPromotion: false } }],
    [owner, { flags: { lessonCandidates: false, lessonPromotion: true } }], [owner, { code: 'MEMENTO_UNAVAILABLE' }],
    [owner, { recommendations: { status: 'EMPTY', mementoAvailable: false } }], [owner, { disconnected: true }]
  ]) {
    const data = { ...inbox, ...patch, items: [candidate, { ...prepared('private'), candidateId: 'another' }] };
    const html = render(data, options);
    assert.ok(html.includes(path));
    assert.match(html, /읽기 전용/);
    assert.doesNotMatch(html, /private|memento_capture|검증된 후보가 없습니다/);
    for (const act of ['prepare_capture', 'confirm_capture', 'recheck', 'retract']) assert.match(button(html, act), /disabled/);
    const root = panel();
    let calls = 0;
    const ui = mount(root, { ...options, inbox: data, onAction: () => calls++ });
    root.find('prepare_capture').disabled = false;
    await root.click('prepare_capture');
    assert.equal(calls, 0);
    ui.destroy();
  }
  assert.match(render({ code: 'MEMENTO_UNAVAILABLE', items: [] }), /메멘토에 연결할 수 없습니다/);
  assert.doesNotMatch(render({ code: 'MEMENTO_UNAVAILABLE', items: [] }), /후보가 없습니다/);
});

test('recommendation states, three-card limit, usage, and no stale or retracted recommendation', () => {
  const cards = [1, 2, 3, 4].map(n => ({ cardId: `c${n}`, candidateId: `r${n}`, path, conclusion: `rec-${n}`,
    usage: { shown: 10, cited: 3, applied: 2, reversed: 1 } }));
  const strip = (status, extra) => render({ ...inbox, recommendations: { status, cards }, ...extra });
  assert.match(strip('INDEXING'), /색인 중/);
  assert.match(strip('EMPTY'), /검증된 후보가 없습니다/);
  assert.match(strip('DISABLED'), /추천 기능이 꺼져/);
  assert.match(strip('HALTED'), /추천을 중단/);
  assert.match(strip('STALE_DROPPED'), /추천 정보가 변경/);
  assert.doesNotMatch(strip('OK', { flags: { lessonRecommendations: false } }), /rec-1/);
  assert.equal(strip('OK').match(/class="li-rec"/g).length, 3);
  assert.match(strip('OK'), /표시 10 · 인용 3 · 적용 2 · 철회 1/);
  assert.doesNotMatch(strip('OK'), /rec-4/);
  assert.doesNotMatch(strip('OK', { flaggedCards: [{ cardId: 'c1' }] }), /rec-1/);
});

test('conflicts require review, partial writes can only resume confirmation, terminal rows keep source', async () => {
  const root = panel(), actions = [];
  const data = state => ({ ...inbox, items: [{ ...candidate, state, handoffId: 'pending' }] });
  const ui = mount(root, {
    ...owner, inbox: data('conflict'), onAction: p => { actions.push(p.action); return { ok: true }; },
    confirmRetract: () => false
  });
  assert.match(root.words(), /충돌.*두 근거를 비교/);
  assert.equal(root.find('prepare_capture'), undefined);
  assert.deepEqual(actions, []);
  await root.click('review_conflict');
  for (const state of ['card_written', 'link_written']) {
    ui.update(data(state));
    assert.equal(root.find('prepare_capture'), undefined);
    await root.click('confirm_capture');
  }
  ui.update(data('recheck_required'));
  await root.click('recheck');
  await root.click('retract');
  assert.deepEqual(actions, ['review_conflict', 'confirm_capture', 'confirm_capture', 'recheck']);
  for (const state of ['retracted', 'superseded']) {
    ui.update(data(state));
    assert.deepEqual(root.querySelectorAll().map(n => n.dataset.act), ['lesson-open-source']);
  }
  ui.destroy();
});

test('partial remote reads preserve original rows read-only; a stale refresh cannot overwrite a newer halt', async () => {
  const root = panel();
  const pending = Promise.withResolvers();
  let hold = false;
  const ui = mount(root, { ...owner, projectId, token: 'fixture',
    fetch: async url => ({ ok: true, json: async () => {
      if (url.includes('/candidates/')) return hold ? pending.promise : inbox;
      if (url.includes('/recommendations/')) return { ok: false, code: 'MEMENTO_UNAVAILABLE' };
      return { ok: true };
    } })
  });
  await ui.ready;
  assert.match(root.words(), /메멘토에 연결할 수 없습니다/);
  assert.equal(root.find('lesson-open-source').dataset.path, path);
  assert.equal(root.find('prepare_capture').disabled, true);
  hold = true;
  const stale = ui.refresh();
  ui.update({ ...inbox, safety: { halted: true, faults: [{ kind: 'leak' }] } });
  pending.resolve(inbox);
  await stale;
  assert.match(root.words(), /등록 중단 · 정보 유출/);
  assert.equal(root.find('prepare_capture').disabled, true);
  ui.destroy();
});

test('a retraction during an owner action refreshes once after the POST and removes stale handoff controls', async () => {
  const root = panel(), post = Promise.withResolvers(), calls = [];
  const ui = mount(root, { ...owner, inbox, projectId, token: 'fixture',
    fetch: async (url, init) => {
      calls.push(init.method);
      return { ok: true, json: async () => {
        if (init.method === 'POST') return post.promise;
        if (url.includes('/candidates/')) return { ...inbox, items: [{ ...candidate, state: 'retracted' }] };
        return { ok: true };
      } };
    }
  });
  const preparing = root.click('prepare_capture');
  await ui.refresh();
  await ui.refresh();
  assert.deepEqual(calls, ['POST']);
  post.resolve({ ok: true, ...prepared('handoff') });
  await preparing;
  assert.deepEqual(calls, ['POST', 'GET', 'GET', 'GET', 'GET']);
  assert.match(root.words(), /철회됨/);
  assert.equal(root.find('lesson-copy'), undefined);
  assert.equal(root.find('confirm_capture'), undefined);
  ui.destroy();
});

test('mount requests only same-origin GETs then explicit POST; file and public panels never fetch', async () => {
  const root = panel(), requests = [];
  const options = { ...owner, projectId, token: 'test-board', page: 2, confirmRetract: () => true,
    fetch: async (url, init) => {
      requests.push([url, init.method, init.body && JSON.parse(init.body)]);
      assert.equal(init.headers['X-Board-Token'], 'test-board');
      assert.equal(init.mode, 'same-origin');
      assert.equal(init.cache, 'no-store');
      return { ok: true, json: async () => url.includes('/candidates/') ? inbox : { ok: true } };
    }
  };
  for (const extra of [{ protocol: 'file:' }, { publicMode: true }, { live: false }]) {
    const ui = mount(root, { ...options, ...extra, inbox });
    await ui.refresh();
    if (extra.publicMode) assert.ok(!root.words().includes(candidate.symptomKey));
    ui.destroy();
  }
  assert.deepEqual(requests, []);
  const ui = mount(root, options);
  await ui.ready;
  assert.deepEqual(requests.map(([url, method]) => `${method} ${url}`), [
    `GET /lessons/candidates/${projectId}/2.json`, `GET /lessons/recommendations/${projectId}.json`,
    'GET /lessons/metrics.json', 'GET /lessons/links.json'
  ]);
  await root.click('retract');
  assert.deepEqual(requests.at(-1), ['/lessons/action', 'POST',
    { action: 'retract', candidateId: id, projectId, subjectId: id, reason: 'revocation' }]);
  assert.equal(root.find('retract'), undefined);
  ui.destroy();
});
