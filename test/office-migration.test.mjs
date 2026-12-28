// Office -> Project Hub migration parity & safety suite for src/page/assignee-panel.{js,css} (W2b Task 6).
import './helpers/refuse-live-writes.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { makeController, memoryStorage } from './fixtures/controller-dom.mjs';
import { decisionFields, decisionValues } from './fixtures/decision-fields.mjs';
import { openStore } from '../src/store.mjs';
import { recordOfficeTelemetry, readOfficeTelemetry } from '../src/office-telemetry.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const fixture = (name) => JSON.parse(read('test/fixtures/' + name));
const clone = (v) => JSON.parse(JSON.stringify(v));
const MODULES = ['icons', 'view', 'plan-view', 'workers-view', 'blocks', 'convo-view', 'shell', 'annotate', 'assignee-panel'];
const HOSTILE = fixture('hostile-strings.json');
const SID = 'o-r3';
const DEC = 516;
const settle = () => new Promise((resolve) => setImmediate(resolve));
const reply = (status, json) => ({ status, ok: status >= 200 && status < 300, json: () => Promise.resolve(json) });

function mountPanel({ protocol = 'http:', vm = fixture('view-model-office.json'), sid = SID, workerId, source, configure } = {}) {
  const e = makeController({
    protocol,
    modules: MODULES,
    sessionStorage: memoryStorage(),
    configure: (ctx) => {
      ctx.document.createElementNS = (ns, tag) => Object.assign(ctx.document.createElement(tag), { namespaceURI: ns });
      const sprite = Object.assign(ctx.document.createElement('svg'), { namespaceURI: 'http://www.w3.org/2000/svg' });
      sprite.id = 'icon-sprite';
      ctx.document.body.appendChild(sprite);
      configure?.(ctx);
    },
  });
  e.page.receive(vm);
  const host = e.document.createElement('div');
  host.id = 'hub-assignee-slot';
  e.byId.main.appendChild(host);

  const opts = { sid, ...(workerId ? { workerId } : {}), ...(source ? { source } : {}) };
  const rerender = (extra = {}) => {
    if (!e.byId.main.contains(host)) e.byId.main.appendChild(host);
    return e.ctx.BriefAssigneePanel.render(host, e.page.state.model, e.page.state.ui, { ...opts, ...extra });
  };

  // Mirror Task 7 wiring: forward BriefAnnotate.status(sid) and re-render panel on updates.
  const origStatus = e.ctx.BriefAnnotate.status;
  e.ctx.BriefAnnotate.status = (s, msg) => {
    const out = origStatus(s, msg);
    e.ctx.BriefAssigneePanel.status(s);
    return out;
  };
  const origReceive = e.page.receive;
  e.page.receive = (nextVm) => {
    const out = origReceive(nextVm);
    rerender();
    return out;
  };
  const rerenderAfter = async () => { await settle(); await settle(); rerender(); };

  rerender();
  return { e, vm, host, rerender, rerenderAfter };
}

const infoOf = (host, k) => {
  const el = host.querySelector('.ap-info [data-k="' + k + '"] dd');
  return el ? el.textContent : null;
};
const firstWorkerTab = (host) => host.querySelectorAll('[data-ap-who]').find((t) => t.getAttribute('data-ap-who') !== 'lead');
const answerPosts = (e) => e.fetches.filter((f) => f.url === '/answer');
const telemetryPosts = (e) => e.fetches.filter((f) => f.url === '/telemetry/office');
const postBody = (f) => JSON.parse(f.opts.body);

test('open convo uses data-sh="open"/data-sid for lead and data-sub="wk" for worker with window-follow and 3-field telemetry', () => {
  const vm = clone(fixture('view-model-office.json'));
  const s0 = vm.sessions.find((s) => s.id === SID);
  if ((s0.live?.workers || []).length < 2) {
    s0.live = s0.live || {};
    s0.live.workers = (s0.live.workers || []).concat([{ id: 'wk-extra-2', kind: 'omo-native-reviewer', name: '보조검토', state: 'waiting', step: '대기 중' }]);
  }
  const { e, host } = mountPanel({ vm });
  const leadOpen = host.querySelector('.ap-open');
  assert.equal(leadOpen.getAttribute('data-sh'), 'open');
  assert.equal(leadOpen.getAttribute('data-sid'), SID);
  assert.equal(leadOpen.getAttribute('data-sub'), null);
  assert.equal(leadOpen.textContent, '대화 열기');

  const checkAriaTabs = (expectedIdx) => {
    const tabs = host.querySelectorAll('.ap-tabs [role="tab"]');
    const panel = host.querySelector('[role="tabpanel"]');
    assert.ok(tabs.length >= 3, 'at least 3 tabs (lead + 2 workers) for full keyboard navigation');
    assert.ok(panel && panel.id, 'tabpanel has non-empty id');
    tabs.forEach((tab, i) => {
      assert.equal(tab.getAttribute('aria-selected'), i === expectedIdx ? 'true' : 'false');
      assert.equal(tab.getAttribute('tabindex'), i === expectedIdx ? '0' : '-1');
      assert.equal(tab.getAttribute('aria-controls'), panel.id);
    });
    assert.equal(panel.getAttribute('aria-labelledby'), tabs[expectedIdx].id);
    return tabs;
  };

  // Initial state: lead (index 0) selected with roving tabindex and tabpanel linkage.
  let tabs = checkAriaTabs(0);
  const lastIdx = tabs.length - 1;

  // ArrowRight: 0 -> 1 (first worker).
  e.fire(tabs[0], 'keydown', { key: 'ArrowRight' });
  tabs = checkAriaTabs(1);

  // End: jump to last tab.
  e.fire(tabs[1], 'keydown', { key: 'End' });
  tabs = checkAriaTabs(lastIdx);

  // ArrowRight from last wraps to 0 (lead).
  e.fire(tabs[lastIdx], 'keydown', { key: 'ArrowRight' });
  tabs = checkAriaTabs(0);

  // ArrowLeft from 0 wraps to last tab.
  e.fire(tabs[0], 'keydown', { key: 'ArrowLeft' });
  tabs = checkAriaTabs(lastIdx);

  // Home: jump back to 0 (lead), then ArrowRight to first worker for open-convo check.
  e.fire(tabs[lastIdx], 'keydown', { key: 'Home' });
  tabs = checkAriaTabs(0);
  e.fire(tabs[0], 'keydown', { key: 'ArrowRight' });
  tabs = checkAriaTabs(1);

  const wkOpen = host.querySelector('.ap-open');
  assert.equal(wkOpen.getAttribute('data-sh'), 'open');
  assert.equal(wkOpen.getAttribute('data-sid'), SID);
  assert.equal(wkOpen.getAttribute('data-sub'), 'wk');

  // Clicking data-sh="open" with data-sub="wk" routes through shell.js window-follow to the wk subtab.
  e.fire(wkOpen, 'click');
  assert.equal(e.page.state.ui.view, 'conv');
  assert.equal(e.page.state.ui.active, 'w:w5:to-r3', 'window-follow resolves session to its window tab key');
  assert.equal(e.page.state.ui.sub[SID], 'wk');

  const tel = telemetryPosts(e);
  assert.equal(tel.length, 1);
  assert.deepEqual(postBody(tel[0]), { action: 'open_convo', source: 'assignee_panel', outcome: 'success' });
  assert.equal(tel[0].opts.headers['X-Board-Token'], 'tok-1');
});

test('lead status/step/next and lead memo send exact text via ui.sendNote(keepTray:true), lock while sending, and handle conflict/retry', async () => {
  const { e, host } = mountPanel();

  assert.equal(host.querySelector('.ap-state').textContent, '일함');
  assert.equal(infoOf(host, 'step'), '설치기 시험 3개 추가');
  assert.equal(infoOf(host, 'headline'), '2단계: 설치기 시험과 되돌리기 키트를 나눠 만드는 중');
  assert.equal(infoOf(host, 'next'), '3단계: 실사용 폴더 설치를 확인받고 되돌리기 키트 묶기');
  assert.equal(infoOf(host, 'todo'), '3/7');
  assert.equal(infoOf(host, 'open'), '1건 기다림');

  // Seed existing tray note to prove keepTray:true preserves tray items.
  const A = e.ctx.BriefAnnotate;
  assert.equal(A.add(SID, { blocks: ['now'], sub: 'ov', text: '', snip: '지금', intent: '고쳐줘', comment: '기존 트레이 메모', paths: [] }).ok, true);
  assert.equal(A.list(SID).length, 1);

  const ta = host.querySelector('.ap-ta');
  const send = host.querySelector('.ap-send');
  assert.equal(send.disabled, true, 'empty memo disables send');

  // Whitespace-only input must not send even if clicked.
  ta.value = '   \n\t  ';
  e.fire(ta, 'input');
  assert.equal(send.disabled, true);
  e.fire(send, 'click');
  assert.equal(answerPosts(e).length, 0);

  // Send exact text; duplicate click while in-flight must not double-send.
  ta.value = '  시험 케이스 1개 더 확인해 주세요  ';
  e.fire(ta, 'input');
  assert.equal(send.disabled, false);
  e.fire(send, 'click');
  e.fire(send, 'click');
  assert.equal(answerPosts(e).length, 1);
  const firstPost = answerPosts(e)[0];
  assert.equal(postBody(firstPost).kind, 'annotation');
  assert.equal(postBody(firstPost).sessionId, SID);
  assert.equal(postBody(firstPost).text, '시험 케이스 1개 더 확인해 주세요');
  assert.equal(send.disabled, true, 'send disabled while in-flight');
  assert.equal(host.querySelector('.ap-msg').textContent, '보내는 중…');

  // Failure preserves draft and allows retry.
  firstPost.resolve(reply(500, { ok: false, code: 'IO_ERROR' }));
  await settle();
  await settle();
  assert.equal(ta.value, '  시험 케이스 1개 더 확인해 주세요  ', 'draft preserved on failure');
  assert.equal(host.querySelector('.ap-msg').getAttribute('role'), 'alert');
  assert.equal(A.list(SID).length, 1, 'tray preserved on failure');
  assert.deepEqual(postBody(telemetryPosts(e).at(-1)), { action: 'lead_memo', source: 'assignee_panel', outcome: 'error' });

  // Different text against pending requestId triggers conflict + 새로 보내기 (ann-new).
  ta.value = '완전히 다른 메모 내용';
  e.fire(ta, 'input');
  e.fire(send, 'click');
  assert.equal(answerPosts(e).length, 1, 'conflict blocks duplicate POST');
  const renew = host.querySelector('[data-act="ann-new"]');
  assert.ok(renew, 'conflict renders 새로 보내기');
  assert.equal(ta.value, '완전히 다른 메모 내용', 'draft preserved on conflict');
  assert.deepEqual(postBody(telemetryPosts(e).at(-1)), { action: 'lead_memo', source: 'assignee_panel', outcome: 'blocked' });

  // Click 새로 보내기, then retry and succeed.
  e.fire(renew, 'click');
  assert.equal(host.querySelector('[data-act="ann-new"]'), null);
  e.fire(send, 'click');
  assert.equal(answerPosts(e).length, 2);
  const secondPost = answerPosts(e)[1];
  assert.equal(postBody(secondPost).text, '완전히 다른 메모 내용');
  secondPost.resolve(reply(200, { ok: true, key: 'k-lead' }));
  await settle();
  await settle();
  assert.equal(ta.value, '', 'draft cleared after matching success');
  assert.equal(A.list(SID).length, 1, 'keepTray preserved tray notes on success');
  assert.equal(host.querySelector('.ap-msg').textContent, '보냄 · 전달 상태 기다리는 중…');
  assert.deepEqual(postBody(telemetryPosts(e).at(-1)), { action: 'lead_memo', source: 'assignee_panel', outcome: 'success' });
});

test('worker context shows explicit lead-only label and routes memo strictly to lead sessionId without losing lead draft', async () => {
  const sentNotes = [];
  const { e, host } = mountPanel();
  const leadTa = host.querySelector('.ap-ta');
  leadTa.value = '리드 초안 유지';
  e.fire(leadTa, 'input');

  let settleNote;
  e.page.state.ui.sendNote = (sid, text) => {
    sentNotes.push({ sid, text });
    return new Promise((r) => { settleNote = r; });
  };

  const workerTab = firstWorkerTab(host);
  const workerId = workerTab.getAttribute('data-ap-who');
  assert.notEqual(workerId, SID);
  e.fire(workerTab, 'click');

  const labelText = host.querySelector('.ap-note-lb span').textContent;
  const hintText = host.querySelector('.ap-note-hint').textContent;
  assert.equal(labelText, '이 작업자 관련 메모를 리드에게 보내기');
  assert.ok(hintText.includes('직접 전달되지 않으며') && hintText.includes('리드'), 'explicitly states lead-only delivery');

  const ta = host.querySelector('.ap-ta');
  assert.equal(ta.value, '', 'worker has separate draft from lead');
  ta.value = '이 작업자 타임아웃 확인 부탁해요';
  e.fire(ta, 'input');
  e.fire(host.querySelector('.ap-send'), 'click');
  assert.equal(sentNotes.length, 1);
  assert.equal(sentNotes[0].sid, SID, 'must send to lead sessionId, never workerId');
  assert.notEqual(sentNotes[0].sid, workerId);
  assert.ok(sentNotes[0].text.startsWith('[작업자: ') && sentNotes[0].text.endsWith('이 작업자 타임아웃 확인 부탁해요'));
  assert.equal(host.querySelector('.ap-send').disabled, true, 'locked while async sendNote pending');

  // Duplicate click ignored while pending.
  e.fire(host.querySelector('.ap-send'), 'click');
  assert.equal(sentNotes.length, 1);

  settleNote({ ok: true });
  await settle();
  assert.equal(ta.value, '', 'worker draft cleared on resolve');
  assert.deepEqual(postBody(telemetryPosts(e).at(-1)), { action: 'worker_memo', source: 'assignee_panel', outcome: 'success' });

  // Switch back to lead: lead draft was preserved.
  e.fire(host.querySelector('[data-ap-who="lead"]'), 'click');
  assert.equal(host.querySelector('.ap-ta').value, '리드 초안 유지');
});

test('decision answerBox parity: option pick/cancel/send, typed fields, hold + reopen, ask-bridge, and stale/malformed rejection', async () => {
  const vm = clone(fixture('view-model-office.json'));
  const s0 = vm.sessions.find((s) => s.id === SID);
  s0.decisions[0].askLive = true;
  s0.openQuestion = { question: '터미널 확인 질문', builtin: true };
  s0.decisions.push({
    id: 520, sessionId: SID, question: '포트와 모드 입력',
    fields: decisionFields(), answered: false, closed: false, held: null,
  });

  const { e, host, rerender, rerenderAfter } = mountPanel({ vm });

  // ask-bridge live notice + builtin openQuestion notice rendered.
  const askRow = host.querySelector('[data-ask="' + DEC + '"]');
  assert.ok(askRow);
  assert.equal(askRow.querySelector('.ap-ask-live').hidden, false);
  assert.ok(askRow.querySelector('.ap-ask-live').textContent.includes('터미널에도 같은 질문이 열려 있어요'));
  assert.ok(host.querySelector('.ap-oq-hint').textContent.includes('하네스 기본 질문창'));

  // Pick A -> cancel emits cancelled without POST.
  e.fire(askRow.querySelector('[data-act="ans-pick"][data-opt="A"]'), 'click');
  rerender();
  assert.ok(askRow.querySelector('[data-act="ans-send"]'), 'confirm row rendered');
  e.fire(askRow.querySelector('[data-act="ans-cancel"]'), 'click');
  rerender();
  assert.equal(answerPosts(e).length, 0);
  assert.deepEqual(postBody(telemetryPosts(e).at(-1)), { action: 'answer', source: 'assignee_panel', outcome: 'cancelled' });

  // Hold flow: 보류 -> confirm -> 보류 posts {id, sessionId, action:'hold'} and moves decision to 보류됨 with 다시 열기.
  e.fire(askRow.querySelector('[data-act="ans-hold"]'), 'click');
  rerender();
  e.fire(askRow.querySelector('[data-act="ans-send"]'), 'click');
  assert.equal(answerPosts(e).length, 1);
  assert.deepEqual(postBody(answerPosts(e)[0]), { id: DEC, sessionId: SID, action: 'hold' });
  answerPosts(e)[0].resolve(reply(200, { ok: true, id: DEC }));
  await rerenderAfter();
  assert.equal(host.querySelector('[data-ask="' + DEC + '"]'), null, 'held decision leaves open asks');
  const reopenBtn = host.querySelector('[data-act="ans-reopen"][data-id="' + DEC + '"]');
  assert.ok(reopenBtn, 'held decision shows 다시 열기');
  assert.deepEqual(postBody(telemetryPosts(e).at(-1)), { action: 'hold', source: 'assignee_panel', outcome: 'success' });

  // Reopen flow: 다시 열기 posts {id, sessionId, action:'reopen'} and restores answerBox.
  e.fire(reopenBtn, 'click');
  assert.equal(answerPosts(e).length, 2);
  assert.deepEqual(postBody(answerPosts(e)[1]), { id: DEC, sessionId: SID, action: 'reopen' });
  answerPosts(e)[1].resolve(reply(200, { ok: true, id: DEC }));
  await rerenderAfter();
  assert.ok(host.querySelector('[data-ask="' + DEC + '"] [data-act="ans-pick"][data-opt="A"]'), 'reopened decision restores answerBox');
  assert.deepEqual(postBody(telemetryPosts(e).at(-1)), { action: 'reopen', source: 'assignee_panel', outcome: 'success' });

  // Malformed input guard: unknown decision id & unknown option are blocked with zero POST.
  const badIdBtn = e.document.createElement('button');
  badIdBtn.setAttribute('data-act', 'ans-pick');
  badIdBtn.setAttribute('data-id', '999999');
  badIdBtn.setAttribute('data-opt', 'A');
  host.appendChild(badIdBtn);
  e.fire(badIdBtn, 'click');
  const badOptBtn = e.document.createElement('button');
  badOptBtn.setAttribute('data-act', 'ans-pick');
  badOptBtn.setAttribute('data-id', String(DEC));
  badOptBtn.setAttribute('data-opt', 'Z');
  host.appendChild(badOptBtn);
  e.fire(badOptBtn, 'click');
  assert.equal(answerPosts(e).length, 2, 'malformed decision clicks send no POST');
  assert.deepEqual(postBody(telemetryPosts(e).at(-1)), { action: 'answer', source: 'assignee_panel', outcome: 'blocked' });

  // Stale state: pick A, then decision is answered elsewhere -> clicking 보내기 rejects without POST.
  e.fire(host.querySelector('[data-ask="' + DEC + '"] [data-act="ans-pick"][data-opt="A"]'), 'click');
  rerender();
  const nextVm = clone(e.page.state.model);
  nextVm.seq = (nextVm.seq || 0) + 1;
  const staleDec = nextVm.sessions.find((s) => s.id === SID).decisions.find((d) => d.id === DEC);
  staleDec.answered = true;
  staleDec.closed = true;
  e.page.receive(nextVm);
  e.advance(600);
  rerender();
  e.fire(host.querySelector('[data-ask="' + DEC + '"] [data-act="ans-send"]'), 'click');
  await rerenderAfter();
  assert.equal(answerPosts(e).length, 2, 'stale answered decision sends no POST');
  assert.ok(host.querySelector('[data-ask="' + DEC + '"] .ans-err').textContent.includes('이미 답했거나 닫힌 결정'));
  assert.deepEqual(postBody(telemetryPosts(e).at(-1)), { action: 'answer', source: 'assignee_panel', outcome: 'blocked' });

  // Typed fields decision (520): fill values, confirm, send once.
  const fieldsRow = host.querySelector('[data-ask="520"]');
  const vals = decisionValues();
  for (const [fid, val] of Object.entries(vals)) {
    const inp = fieldsRow.querySelector('[data-field="' + fid + '"]');
    assert.ok(inp, 'field input rendered: ' + fid);
    inp.value = String(val);
    e.fire(inp, 'input');
    rerender();
  }
  e.fire(fieldsRow.querySelector('[data-act="ans-fields"]'), 'click');
  rerender();
  e.fire(fieldsRow.querySelector('[data-act="ans-send"]'), 'click');
  assert.equal(answerPosts(e).length, 3);
  assert.deepEqual(postBody(answerPosts(e)[2]), { id: 520, sessionId: SID, values: vals });
  answerPosts(e)[2].resolve(reply(200, { ok: true, id: 520 }));
  await rerenderAfter();
  assert.deepEqual(postBody(telemetryPosts(e).at(-1)), { action: 'answer', source: 'assignee_panel', outcome: 'success' });
});

test('stale decision guards block with zero POST after intervening model updates for answer, hold confirm, and reopen', async () => {
  const vm = clone(fixture('view-model-office.json'));
  const s0 = vm.sessions.find((s) => s.id === SID);
  s0.decisions.push(
    {
      id: 521, sessionId: SID, question: '보류 확인 직전 닫힘',
      options: { A: { text: '안 A' }, B: { text: '안 B' } },
      answered: false, closed: false, held: null,
    },
    {
      id: 522, sessionId: SID, question: '보류 확인 직전 다른 곳에서 보류됨',
      options: { A: { text: '안 A' }, B: { text: '안 B' } },
      answered: false, closed: false, held: null,
    },
    {
      id: 523, sessionId: SID, question: '다시 열기 직전 상태 변경됨',
      options: { A: { text: '안 A' }, B: { text: '안 B' } },
      answered: false, closed: true, held: { at: 1700000000000 },
    }
  );
  const { e, host, rerender } = mountPanel({ vm });

  // (a) Ordinary answer: pick A -> model updates so decision becomes held elsewhere -> confirm blocked with zero POST.
  e.fire(host.querySelector('[data-ask="' + DEC + '"] [data-act="ans-pick"][data-opt="A"]'), 'click');
  rerender();
  let nextVm = clone(e.page.state.model);
  nextVm.seq = (nextVm.seq || 0) + 1;
  const dAnswer = nextVm.sessions.find((s) => s.id === SID).decisions.find((d) => d.id === DEC);
  dAnswer.held = { at: 1700000000100 };
  dAnswer.closed = true;
  e.page.receive(nextVm);
  e.advance(600);
  rerender();
  e.fire(host.querySelector('[data-ask="' + DEC + '"] [data-act="ans-send"]'), 'click');
  assert.equal(answerPosts(e).length, 0, 'stale ordinary answer sends zero POST');
  assert.ok(host.querySelector('[data-ask="' + DEC + '"] .ans-err').textContent.includes('이미 답했거나 닫힌 결정'));
  assert.deepEqual(postBody(telemetryPosts(e).at(-1)), { action: 'answer', source: 'assignee_panel', outcome: 'blocked' });

  // (b1) Hold confirm after decision is answered/closed elsewhere -> zero POST, local stale settlement, hold:blocked telemetry.
  e.fire(host.querySelector('[data-ask="521"] [data-act="ans-hold"]'), 'click');
  rerender();
  nextVm = clone(e.page.state.model);
  nextVm.seq = (nextVm.seq || 0) + 1;
  const dHoldClosed = nextVm.sessions.find((s) => s.id === SID).decisions.find((d) => d.id === 521);
  dHoldClosed.answered = true;
  dHoldClosed.closed = true;
  e.page.receive(nextVm);
  e.advance(600);
  rerender();
  e.fire(host.querySelector('[data-ask="521"] [data-act="ans-send"]'), 'click');
  assert.equal(answerPosts(e).length, 0, 'stale hold confirm (answered/closed) sends zero POST');
  assert.equal(e.page.state.ui.answers['521'].confirm, null, 'stale hold confirm cleared locally');
  assert.equal(e.page.state.ui.answers['521'].phase, 'closed');
  assert.deepEqual(postBody(telemetryPosts(e).at(-1)), { action: 'hold', source: 'assignee_panel', outcome: 'blocked' });

  // (b2) Hold confirm after decision is already held elsewhere -> zero POST, local stale settlement, hold:blocked telemetry.
  e.fire(host.querySelector('[data-ask="522"] [data-act="ans-hold"]'), 'click');
  rerender();
  nextVm = clone(e.page.state.model);
  nextVm.seq = (nextVm.seq || 0) + 1;
  const dHoldHeld = nextVm.sessions.find((s) => s.id === SID).decisions.find((d) => d.id === 522);
  dHoldHeld.held = { at: 1700000000200 };
  dHoldHeld.closed = true;
  e.page.receive(nextVm);
  e.advance(600);
  rerender();
  e.fire(host.querySelector('[data-ask="522"] [data-act="ans-send"]'), 'click');
  assert.equal(answerPosts(e).length, 0, 'stale hold confirm (already held) sends zero POST');
  assert.equal(e.page.state.ui.answers['522'].confirm, null);
  assert.deepEqual(postBody(telemetryPosts(e).at(-1)), { action: 'hold', source: 'assignee_panel', outcome: 'blocked' });

  // (c) Reopen after decision state changes elsewhere (no longer held / answered) -> zero POST, reopen:blocked telemetry.
  const staleReopenBtn = host.querySelector('[data-act="ans-reopen"][data-id="523"]');
  assert.ok(staleReopenBtn, 'held decision 523 renders reopen button');
  // Intervening model mutation before click (e.g., decision reopened or answered elsewhere).
  const liveDec523 = e.page.state.model.sessions.find((s) => s.id === SID).decisions.find((d) => d.id === 523);
  liveDec523.held = null;
  liveDec523.answered = true;
  liveDec523.closed = true;
  e.fire(staleReopenBtn, 'click');
  assert.equal(answerPosts(e).length, 0, 'stale reopen sends zero POST');
  assert.equal(host.querySelector('[data-act="ans-reopen"][data-id="523"]'), null, 'stale reopen control removed after local settlement');
  assert.deepEqual(postBody(telemetryPosts(e).at(-1)), { action: 'reopen', source: 'assignee_panel', outcome: 'blocked' });
});

test('hostile strings render as plain text and malformed answerBox markup degrades cleanly', () => {
  const vm = clone(fixture('view-model-office.json'));
  const s0 = vm.sessions.find((s) => s.id === SID);
  s0.title = HOSTILE[0];
  s0.headline = HOSTILE[1];
  s0.decisions[0].question = HOSTILE[2];
  const { e, host, rerender } = mountPanel({ vm });
  assert.equal(host.querySelector('script, img, iframe, a[href^="javascript:"]'), null);
  assert.equal(infoOf(host, 'headline'), HOSTILE[1]);
  assert.ok(host.querySelector('[data-ask="' + DEC + '"] .ap-ask-q').textContent.includes(HOSTILE[2]));

  // Malformed kit HTML throws inside parser -> graceful fallback pointing to 대화 열기.
  e.ctx.BriefView.kit.answerBox = () => '<script>alert(1)</script>';
  rerender();
  assert.equal(host.querySelector('script'), null);
  assert.ok(host.querySelector('[data-ask="' + DEC + '"] .ap-empty').textContent.includes('대화 열기'));
});

test('public mode and file:// privacy hide private text and write controls and emit zero writes or telemetry', async () => {
  // Public mode over http:
  const pubVm = clone(fixture('view-model-office.json'));
  pubVm.sessions.find((s) => s.id === SID).openQuestion = { question: '비밀 터미널 질문', builtin: false };
  const pub = mountPanel({ vm: pubVm });
  pub.host.querySelector('.ap-ta').value = '비밀 메모 초안';
  pub.e.fire(pub.host.querySelector('.ap-ta'), 'input');
  pub.e.page.state.ui.publicMode = true;
  pub.rerender();
  assert.equal(infoOf(pub.host, 'step'), null, 'public mode blanks lead step');
  assert.equal(infoOf(pub.host, 'headline'), null, 'public mode blanks lead headline');
  assert.equal(infoOf(pub.host, 'next'), null, 'public mode blanks lead next');
  assert.equal(pub.host.querySelector('.ap-ta'), null, 'public mode hides memo box');
  assert.equal(pub.host.querySelector('[data-ask]'), null, 'public mode hides answerBox');
  assert.equal(pub.host.querySelector('.ap-privacy').hidden, false);
  assert.equal(pub.host.textContent.includes('비밀 터미널 질문'), false, 'public mode clears openQuestion private text');
  assert.equal(pub.host.textContent.includes('비밀 메모 초안'), false, 'public mode clears memo textarea');
  // Switch to worker in public mode: worker step is also blanked and no memo box.
  pub.e.fire(firstWorkerTab(pub.host), 'click');
  assert.equal(infoOf(pub.host, 'step'), null, 'public mode blanks worker step');
  assert.equal(pub.host.querySelector('.ap-ta'), null);
  // Clicking open convo in public mode must emit zero /answer or /telemetry/office fetches.
  pub.e.fire(pub.host.querySelector('.ap-open'), 'click');
  assert.equal(answerPosts(pub.e).length, 0, 'public mode sends zero /answer POSTs');
  assert.equal(telemetryPosts(pub.e).length, 0, 'public mode sends zero /telemetry/office POSTs');

  // Missing target session must clear all previously rendered private DOM text, asks, and note controls.
  const goneVm = clone(fixture('view-model-office.json'));
  goneVm.sessions.find((s) => s.id === SID).openQuestion = { question: '사라질 사적 질문', builtin: false };
  const gone = mountPanel({ vm: goneVm });
  gone.host.querySelector('.ap-ta').value = '사라질 비밀 메모';
  gone.e.fire(gone.host.querySelector('.ap-ta'), 'input');
  assert.ok(gone.host.textContent.includes('설치기 시험 3개 추가'));
  assert.ok(gone.host.querySelector('[data-ask="' + DEC + '"]'));
  gone.e.page.receive({ ...clone(gone.e.page.state.model), seq: (gone.e.page.state.model.seq || 0) + 1, sessions: [] });
  gone.e.advance(600);
  gone.rerender();
  assert.equal(gone.host.querySelector('.ap-empty').hidden, false);
  assert.equal(gone.host.querySelector('.ap-ta'), null, 'missing target removes note textarea');
  assert.equal(gone.host.querySelector('[data-ask]'), null, 'missing target removes ask controls');
  assert.equal(gone.host.textContent.includes('설치기 시험 3개 추가'), false, 'missing target clears old private step');
  assert.equal(gone.host.textContent.includes('사라질 사적 질문'), false, 'missing target clears old openQuestion');
  assert.equal(gone.host.textContent.includes('사라질 비밀 메모'), false, 'missing target clears old memo');
  assert.equal(gone.host.querySelector('.ap-sub').textContent, '', 'missing target clears old session title');

  // Late memo completion via status(sid) while v.m is null AND ui.publicMode === true must emit zero telemetry.
  const late = mountPanel();
  const lateTa = late.host.querySelector('.ap-ta');
  lateTa.value = '지연 완료 메모';
  late.e.fire(lateTa, 'input');
  late.e.fire(late.host.querySelector('.ap-send'), 'click');
  assert.equal(answerPosts(late.e).length, 1);
  const inFlightMemo = answerPosts(late.e)[0];
  late.e.page.state.ui.publicMode = true;
  late.e.page.receive({ ...clone(late.e.page.state.model), seq: (late.e.page.state.model.seq || 0) + 1, sessions: [] });
  late.e.advance(600);
  const lateModel = late.rerender();
  assert.equal(lateModel, null, 'v.m is null before late status(sid) completion');
  const telBefore = telemetryPosts(late.e).length;
  inFlightMemo.resolve(reply(200, { ok: true, key: 'k-late' }));
  await settle();
  await settle();
  assert.equal(telemetryPosts(late.e).length, telBefore, 'late status(sid) with v.m === null and ui.publicMode === true emits zero telemetry');

  // file:// mode (including contradictory opts.protocol === 'http:'): must fail closed with zero telemetry/POSTs.
  const file = mountPanel({ protocol: 'file:' });
  file.rerender({ protocol: 'http:' });
  assert.equal(file.host.querySelector('.ap-ta'), null, 'file:// hides memo box even if opts.protocol says http:');
  assert.equal(file.host.querySelector('[data-ask]'), null, 'file:// hides answerBox even if opts.protocol says http:');
  assert.equal(file.host.querySelector('[data-act="ans-reopen"]'), null, 'file:// hides reopen');
  assert.equal(file.host.querySelector('.ap-open').getAttribute('data-sh'), 'open');
  file.e.fire(file.host.querySelector('.ap-open'), 'click');
  assert.equal(
    file.e.ctx.BriefAssigneePanel.telemetry(
      { action: 'open_convo', source: 'assignee_panel', outcome: 'success' },
      { protocol: 'http:', token: 'tok-1' }
    ),
    false,
    'actual location.protocol === file: fails closed even when opts.protocol is http:'
  );
  assert.equal(answerPosts(file.e).length, 0);
  assert.equal(telemetryPosts(file.e).length, 0, 'file:// telemetry is a silent no-op');
});

test('telemetry allowlist rejects extra fields/invalid values and accepted events satisfy server recordOfficeTelemetry', () => {
  const { e } = mountPanel();
  const P = e.ctx.BriefAssigneePanel;
  const badEvents = [
    null,
    'open_convo',
    { action: 'open_convo', source: 'assignee_panel' },
    { action: 'open_convo', source: 'assignee_panel', outcome: 'success', sessionId: SID },
    { action: 'open_convo', source: 'assignee_panel', outcome: 'success', workerId: 'w1' },
    { action: 'open_convo', source: 'assignee_panel', outcome: 'success', path: 'C:/secret' },
    { action: 'open_convo', source: 'assignee_panel', outcome: 'success', text: 'private' },
    { action: 'delete_all', source: 'assignee_panel', outcome: 'success' },
    { action: 'open_convo', source: 'unknown_src', outcome: 'success' },
    { action: 'open_convo', source: 'assignee_panel', outcome: 'maybe' },
    { action: ['open_convo'], source: 'assignee_panel', outcome: 'success' },
  ];
  for (const ev of badEvents) {
    assert.equal(P.telemetry(ev), false, 'must reject ' + JSON.stringify(ev));
  }
  assert.equal(telemetryPosts(e).length, 0);

  // Valid event sends exact 3 keys and is accepted by real src/office-telemetry.mjs.
  assert.equal(P.telemetry({ action: 'toggle_office', source: 'settings', outcome: 'success' }), true);
  assert.equal(telemetryPosts(e).length, 1);
  const body = postBody(telemetryPosts(e)[0]);
  assert.deepEqual(Object.keys(body).sort(), ['action', 'outcome', 'source']);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'omo-office-tel-'));
  try {
    const store = openStore(tmpDir);
    const res = recordOfficeTelemetry(store, body);
    assert.equal(res.count, 1);
    assert.deepEqual(readOfficeTelemetry(store), { 'toggle_office:settings:success': 1 });
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  // Best-effort: fetch throwing or rejecting never throws out of telemetry().
  assert.equal(P.telemetry(
    { action: 'open_convo', source: 'hub', outcome: 'success' },
    { fetch: () => { throw new Error('offline'); }, token: 'tok-1', protocol: 'http:' }
  ), false);
  assert.equal(P.telemetry(
    { action: 'open_convo', source: 'hub', outcome: 'success' },
    { fetch: () => Promise.reject(new Error('network down')), token: 'tok-1', protocol: 'http:' }
  ), true);
});

test('assignee-panel.css uses tokens.css light-dark variables only (zero color literals) and classic script has no ESM/inline handlers', () => {
  const css = read('src/page/assignee-panel.css');
  const tokensCss = read('src/page/tokens.css');
  const cleanCss = css.replace(/\/\*[\s\S]*?\*\//g, '');

  // Binding owner requirement: zero hardcoded color literals outside tokens.css.
  assert.equal(
    cleanCss.match(/(#[0-9a-fA-F]{3,8}\b|\b(?:rgb|rgba|hsl|hsla|oklch|oklab|lab|lch)\s*\()/g),
    null,
    'assignee-panel.css must contain zero hardcoded color literals'
  );

  // Every referenced CSS custom property must exist in tokens.css.
  const defined = new Set([...tokensCss.matchAll(/(--[a-zA-Z0-9_-]+)\s*:/g)].map((m) => m[1]));
  const used = [...new Set([...cleanCss.matchAll(/var\((--[a-zA-Z0-9_-]+)/g)].map((m) => m[1]))];
  assert.ok(used.length >= 10, 'must reference design tokens from tokens.css');
  for (const name of used) assert.ok(defined.has(name), 'undefined CSS token in assignee-panel.css: ' + name);

  // Target-size tokens: desktop >= 28px (--ctl-h), phone/touch >= 44px (--hit).
  const ctlH = Number((tokensCss.match(/--ctl-h:\s*(\d+)px/) || [])[1]);
  const hitH = Number((tokensCss.match(/--hit:\s*(\d+)px/) || [])[1]);
  assert.ok(ctlH >= 28, 'desktop control height token must be >= 28px');
  assert.ok(hitH >= 44, 'touch hit target token must be >= 44px');
  assert.ok(cleanCss.includes('min-height: var(--ctl-h)'), 'desktop controls must enforce --ctl-h');
  assert.ok(/@media\s*\(max-width:\s*599px\),\s*\(pointer:\s*coarse\)[\s\S]*min-height:\s*var\(--hit\)/.test(cleanCss),
    'touch/phone media query must enforce --hit (>=44px)');

  // Classic script syntax guard: parses as classic script (vm.Script) with no ESM or inline handlers.
  const js = read('src/page/assignee-panel.js');
  assert.doesNotThrow(() => new vm.Script(js, { filename: 'src/page/assignee-panel.js' }), 'must parse as classic script');
  assert.equal(/^\s*(import|export)\s/m.test(js), false, 'classic script must have no import/export');
  assert.equal(/\bon[a-z]+\s*=/i.test(js), false, 'must have no inline event handler strings');
});
