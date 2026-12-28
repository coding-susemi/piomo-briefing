// omo-briefing src/plan-tool.mjs - `plan_brief` tool: plan revisions, plan questions as decisions, plan-file freshness.
//
// createPlanTool({store, sessionId, cwd, isEnabled, publish, onError, onRecover, readText, sha256, ...}) ->
//   { definition, execute(params), onToolResult(event), onSettled() }
//
// Wiring contract (todo 13 connects it; this module never touches extension.mjs):
//   - isEnabled(): same meaning as extension `enabled()` (false = paused, an unreadable settings file also reads as false).
//     Paused: execute answers exactly like executeBrief (nothing validated, nothing saved); onToolResult and onSettled
//     do nothing at all (no status.json, no meta, no publish).
//   - publish(): publishes the page once (extension `refresh`); may be async; `{ok:false, error}` is shown to the agent.
//   - onError(key, err) / onRecover(key): extension `recordError` / `settle`. They record in meta.errors and publish by
//     themselves, so this module does not publish a second time for the failure itself. Keys: `plan:<planId>`
//     (`plan:boulder` / `plan:writes` when no plan is known). Only a clean run of the same key recovers it: `plan:writes`
//     is cleared by a settle pass that read the plan list and saved its meta changes (a failed save is retried first).
//   - getMeta()/saveMeta(meta): the extension's in-memory meta (REQUIRED when wired: a second writer of meta.json would
//     be overwritten by the extension's own saveMeta). Without them (unit tests) meta.json is read/replaced via the store.
//   - pageUrl: string or () => string shown in the result sentence (the extension passes its page path/URL).
// Read-only toward the project: plan files, drafts, boulder and ledger are only read, by exact path, never written.
import * as nodeFs from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import {
  validatePlanBrief, planIdOf, rootAndSlugOf, PLAN_BRIEF_PARAMETERS, PLAN_BRIEF_DESCRIPTION,
} from './plan-schema.mjs';
import { computePlanStatus, findPlanForSession, readWithPolicy } from './plan-status.mjs';
import { refreshRoadmapStatuses } from './roadmap-status.mjs';
import { BoardError } from './board-ledger.mjs';
import { readProjectPlans, savePlanBrief, writeProjectPlanStatus } from './project-registry.mjs';

export const PLAN_REV_SCHEMA = 'omo-plan/1';
export const PLAN_CHIP_NO_SUMMARY = '계획 요약 없음';
export const PLAN_CHIP_STALE = '계획 파일이 요약 뒤에 바뀜';
export const planChipMissing = (n) => `요약에 없는 할 일 ${n}개`;

const STATUS_TTL_MS = 60_000;
// tools that can write a plan file (read/grep/find/ls must not count as a write)
const WRITE_TOOL_RE = /edit|write|patch/i;
const PATCH_FILE_RE = /^\*\*\* (?:Update|Add) File: (.+?)\s*$/gm;
const PATH_FIELDS = ['path', 'file_path', 'filePath'];
const PLAN_IDS_MAX = 50;
const DISABLED_TEXT = '브리핑이 꺼져 있습니다(/brief on 으로 켤 수 있음). 이번 보고는 저장하지 않았습니다.';

const disabledResult = () => ({ content: [{ type: 'text', text: DISABLED_TEXT }], details: { disabled: true } });

const pad6 = (n) => String(n).padStart(6, '0');
const decisionRel = (id) => `decisions/${pad6(id)}.json`;
const answerRel = (id) => `answers/${pad6(id)}.json`;
const closureRel = (id) => `decision-closures/${pad6(id)}.json`;
const claimRel = (id) => `claims/${pad6(id)}.json`;
const codeOf = (err) => (err && typeof err.code === 'string' && err.code) || 'ERROR';
const isDraftPath = (p) => /[\\/]\.omo[\\/]drafts[\\/]/i.test(p);
const defaultSha256 = (text) => createHash('sha256').update(text, 'utf8').digest('hex');

/**
 * Chips of one plan. Pure. `planWritten` = this session wrote the plan/draft file (tool_result), `rev` = newest summary,
 * `status` = last computed omo-plan-status/1.
 */
export function planChips({ rev, status, planWritten } = {}) {
  const chips = [];
  if (!rev) {
    if (planWritten) chips.push(PLAN_CHIP_NO_SUMMARY);
    return chips;
  }
  const src = rev.source ?? {};
  const now = status?.files ?? {};
  const changed = (was, cur) => typeof was === 'string' && typeof cur === 'string' && was !== cur;
  if (changed(src.planSha256, now.planSha256Now) || changed(src.draftSha256, now.draftSha256Now)) chips.push(PLAN_CHIP_STALE);
  const known = new Set((rev.plan?.tasks ?? []).map((t) => t.id));
  const missing = (status?.skeleton?.tasks ?? []).filter((t) => !known.has(t.id)).length;
  if (missing > 0) chips.push(planChipMissing(missing));
  return chips;
}

export function createPlanTool(opts) {
  const {
    store, sessionId, cwd, isEnabled, publish, onError, onRecover,
  } = opts;
  const fs = opts.fs ?? nodeFs;
  const nowMs = typeof opts.now === 'function' ? opts.now : Date.now;
  const sha256 = opts.sha256 ?? defaultSha256;
  const readText = opts.readText ?? (async (p, limit) => {
    try {
      // stat first: a file over the byte limit of plan-status' read policy is refused before any of it is read
      if (limit && Number.isFinite(limit.maxBytes)) {
        const { size } = await fs.promises.stat(p);
        if (size > limit.maxBytes) throw Object.assign(new Error(`${p}: ${size} bytes exceed the ${limit.maxBytes}-byte limit`), { code: 'TOO_LARGE' });
      }
      return await fs.promises.readFile(p, 'utf8');
    } catch (err) {
      if (err.code === 'ENOENT' || err.code === 'ENOTDIR') return null; // absent is an answer; anything else is thrown
      throw err;
    }
  });
  const pageUrl = () => (typeof opts.pageUrl === 'function' ? opts.pageUrl() : opts.pageUrl ?? '(주소 없음)');

  const metaRel = `sessions/${sessionId}/meta.json`;
  let ownMeta = null;
  const getMeta = opts.getMeta ?? (() => (ownMeta ??= store.readRecord(metaRel) ?? { sessionId }));
  const saveMeta = opts.saveMeta ?? ((m) => store.replace(metaRel, m));
  const currentProject = () => getMeta().projectId ?? opts.projectId;

  const lastComputed = new Map(); // planId -> ms of the last status computation (60s cache)
  const lastStatusKey = new Map(); // planId -> status without `at` as last written
  let inflight = null;
  let metaUnsaved = false; // settle's meta save failed: the next pass saves again before `plan:writes` may clear

  const fileExists = (p) => {
    try { return fs.statSync(p).isFile(); } catch (err) { if (err.code === 'ENOENT' || err.code === 'ENOTDIR') return false; throw err; }
  };
  const exists = (rel) => store.readText(rel) !== null; // text present = exists (even if broken); throws = unreadable
  // This session's decision that nobody answered, claimed or closed. Any read failure throws (validator reports it).
  const isOwnOpenDecision = (id) => {
    const rec = store.readRecord(decisionRel(id));
    if (!rec || rec.sessionId !== sessionId || rec.projectId !== currentProject()) return false;
    return !exists(answerRel(id)) && !exists(closureRel(id)) && !exists(claimRel(id));
  };
  const boulderPathFor = (planOrDraft) => path.join(path.dirname(path.dirname(planOrDraft)), 'boulder.json'); // <root>/.omo/boulder.json

  // ---- plan_brief ----
  async function execute(params) {
    if (!isEnabled()) return disabledResult();
    const v = validatePlanBrief(params, { fileExists, isOwnOpenDecision });
    if (!v.ok) {
      throw new Error(`plan_brief 입력 거절(저장하지 않음) - 아래를 고쳐 다시 호출:\n${v.errors.map((e) => `- ${e}`).join('\n')}`);
    }
    const plan = v.normalized;
    const { planId } = v;
    const projectId = currentProject();
    const incarnationId = getMeta().incarnationId;
    const key = `plan:${planId}`;
    const files = {};
    for (const [field, kind] of [['planPath', 'plan'], ['draftPath', 'draft']]) {
      if (plan[field] === undefined) continue;
      const rs = rootAndSlugOf(plan[field]);
      if (planIdOf(rs.root, rs.slug) !== planId) {
        throw new Error(`plan_brief 입력 거절(저장하지 않음) - ${field}: planPath와 draftPath가 서로 다른 계획(폴더나 파일명이 다름)`);
      }
      files[kind] = plan[field];
    }
    const t = nowMs();
    const problems = [];

    const status = await computePlanStatus({
      planPath: files.plan, draftPath: files.draft, boulderPath: boulderPathFor(files.plan ?? files.draft),
      readText, sha256, now: t, sleep: opts.sleep,
    });
    // the files were read asynchronously: another conversation may have switched the board off meanwhile; nothing is persisted then
    if (!isEnabled()) return disabledResult(); // re-checked after the status await
    if (currentProject() !== projectId || getMeta().sessionId !== sessionId || getMeta().incarnationId !== incarnationId) {
      throw new BoardError('STALE', 409);
    }
    if (status.errors.length > 0) problems.push(`계획 파일 읽기 문제(${[...new Set(status.errors.map((e) => e.code))].join(', ')})`);

    const rs = rootAndSlugOf(files.plan ?? files.draft);
    const record = {
      schema: PLAN_REV_SCHEMA,
      planId,
      projectId,
      at: t,
      ownerSessionId: sessionId,
      source: {
        root: rs.root,
        slug: rs.slug,
        ...(files.plan !== undefined ? { planPath: files.plan } : {}),
        ...(files.draft !== undefined ? { draftPath: files.draft } : {}),
        ...(status.files.planSha256Now !== undefined ? { planSha256: status.files.planSha256Now } : {}),
        ...(status.files.draftSha256Now !== undefined ? { draftSha256: status.files.draftSha256Now } : {}),
      },
      plan,
    };
    let saved;
    try {
      saved = savePlanBrief(store, record, problems);
    } catch (err) {
      if (err instanceof BoardError) throw err;
      onError(key, new Error(`계획 저장 실패(${codeOf(err)}): ${err.message}`)); // records AND publishes the failure
      throw new Error(`계획을 저장하지 못했습니다(${codeOf(err)}). 다시 호출하세요: ${err.message}`);
    }
    if (saved.pruneError) problems.push(`오래된 계획 판 삭제 실패(${codeOf(saved.pruneError)})`);
    lastComputed.set(planId, t);

    const fullStatus = { ...status, planId, projectId, bySessionId: sessionId };
    try {
      if (saved.planInstanceId) writeProjectPlanStatus(store, saved.planInstanceId, fullStatus);
      else store.writePlanStatus(planId, fullStatus);
      lastStatusKey.set(planId, statusKey(fullStatus));
    } catch (err) {
      problems.push(`계획 상태 저장 실패(${codeOf(err)})`);
    }

    const q = saved.questions;

    const meta = getMeta();
    const ids = Array.isArray(meta.planIds) ? meta.planIds : [];
    if (!ids.includes(planId)) ids.push(planId);
    if (ids.length > PLAN_IDS_MAX) ids.splice(0, ids.length - PLAN_IDS_MAX);
    meta.planIds = ids;
    if (saved.planInstanceId) {
      meta.projectId = projectId;
      meta.planInstances = { ...meta.planInstances, [planId]: saved.planInstanceId };
    }
    setChips(meta, planId, { rev: { ...record, rev: saved.rev }, status: fullStatus, planWritten: meta.planWrites?.[planId] }, t);
    try {
      saveMeta(meta);
    } catch (err) {
      problems.push(`세션 기록 저장 실패(${codeOf(err)})`);
    }

    if (problems.length > 0) onError(key, new Error(problems.join('; ')));
    else onRecover(key);

    const res = await publish();
    const shown = (list) => (list.length > 0 ? list.map((id) => `#${id}`).join(',') : '없음');
    const head = res && res.ok === false
      ? `계획 r${saved.rev} 저장됐지만 상황판은 갱신되지 못함: ${res.error}`
      : `계획 r${saved.rev} 저장`;
    const lines = [`${head} · 결정 열림 ${shown(q.opened)} / 닫힘 ${shown(q.closed)} · 상황판 ${pageUrl()}`];
    for (const p of problems) lines.push(`경고: ${p}`);
    return {
      content: [{ type: 'text', text: lines.join('\n') }],
      details: { planId, projectId, planInstanceId: saved.planInstanceId, rev: saved.rev, ...q, problems },
    };
  }

  const statusKey = (s) => JSON.stringify({ ...s, at: undefined });

  // checkedAt = time of the last check (the board's "마지막 확인"); returns true only when the chips changed, so a check
  // that finds nothing new is not saved or published on its own
  function setChips(meta, planId, input, t) {
    const chips = planChips(input);
    const cur = meta.planChips?.[planId];
    const same = cur && JSON.stringify(cur.chips) === JSON.stringify(chips);
    meta.planChips = { ...(meta.planChips ?? {}), [planId]: { chips, checkedAt: t } };
    return !same;
  }

  // ---- tool_result: remember that this session wrote a plan/draft file ----
  function planFilesIn(input) {
    if (!input || typeof input !== 'object') return [];
    const found = [];
    for (const f of PATH_FIELDS) if (typeof input[f] === 'string') found.push(input[f]);
    for (const val of Object.values(input)) {
      if (typeof val !== 'string') continue;
      for (const m of val.matchAll(PATCH_FILE_RE)) found.push(m[1]);
    }
    const abs = found.map((p) => (path.isAbsolute(p) ? path.resolve(p) : path.resolve(cwd ?? '.', p)));
    return [...new Set(abs)].filter((p) => rootAndSlugOf(p) !== null);
  }

  function onToolResult(event) {
    let planId = null;
    try {
      if (!isEnabled()) return;
      if (!event || event.isError === true || !WRITE_TOOL_RE.test(String(event.toolName ?? ''))) return;
      const files = planFilesIn(event.input);
      if (files.length === 0) return;
      const meta = getMeta();
      const at = nowMs();
      const writes = { ...(meta.planWrites ?? {}) };
      const known = { ...(meta.planFiles ?? {}) };
      for (const f of files) {
        const rs = rootAndSlugOf(f);
        planId = planIdOf(rs.root, rs.slug);
        writes[planId] = at;
        known[planId] = { ...(known[planId] ?? {}), [isDraftPath(f) ? 'draftPath' : 'planPath']: f };
      }
      meta.planWrites = writes;
      meta.planFiles = known;
      saveMeta(meta);
    } catch (err) {
      onError(planId ? `plan:${planId}` : 'plan:writes', err);
    }
  }

  // ---- agent_settled: recompute plan status (60s cache) and the chips ----
  async function settle() {
    if (!isEnabled()) return [];
    const t = nowMs();
    try {
      const roadmaps = await refreshRoadmapStatuses(store, { now: t, sleep: opts.sleep, canWrite: isEnabled });
      if (!isEnabled()) return [];
      if (roadmaps.changed) await publish();
      onRecover('roadmap:refresh');
    } catch (err) {
      if (!isEnabled()) return [];
      onError('roadmap:refresh', err);
    }
    const meta = getMeta();
    const projectId = currentProject();
    let plans = [];
    try {
      plans = projectId === undefined ? store.readPlans() : readProjectPlans(store, projectId)
        .filter(p => p.rev.ownerSessionId === sessionId && meta.planInstances?.[p.planId] === p.planInstanceId);
    } catch (err) {
      onError('plan:writes', err);
      return [];
    }
    const targets = new Map(); // planId -> { planPath?, draftPath?, rev }
    const add = (planId, files) => {
      const cur = targets.get(planId) ?? { rev: null };
      targets.set(planId, { ...cur, ...Object.fromEntries(Object.entries(files).filter(([, v]) => v !== undefined)) });
    };
    for (const p of plans) {
      const mineRev = p.rev && p.rev.ownerSessionId === sessionId;
      if (!mineRev && !(meta.planIds ?? []).includes(p.planId)) continue;
      const s = p.rev?.source ?? {};
      add(p.planId, { planPath: s.planPath, draftPath: s.draftPath, rev: p.rev, planInstanceId: p.planInstanceId });
    }
    for (const [planId, f] of Object.entries(meta.planFiles ?? {})) {
      add(planId, { planPath: f.planPath, draftPath: f.draftPath });
    }
    let boulderRead; // {text} | {err}: held until the pause state was checked again, so a paused board records nothing
    try {
      // the same retry (EPERM/EBUSY/EACCES) and size policy as the plan, ledger and boulder reads of computePlanStatus
      boulderRead = { text: await readWithPolicy(readText, path.join(cwd ?? '.', '.omo', 'boulder.json'), 'boulder', opts.sleep) };
    } catch (err) {
      boulderRead = { err };
    }
    if (!isEnabled()) return []; // re-checked after the boulder read
    try {
      if (boulderRead.err) throw boulderRead.err;
      const text = boulderRead.text;
      const boulder = typeof text === 'string' ? JSON.parse(text) : null;
      const file = boulder ? findPlanForSession(boulder, sessionId, cwd) : null;
      const rs = file ? rootAndSlugOf(file) : null;
      if (file && rs) add(planIdOf(rs.root, rs.slug), { planPath: file });
      onRecover('plan:boulder');
    } catch (err) {
      onError('plan:boulder', err); // unreadable boulder is not "no work"
    }

    const results = [];
    let dirty = metaUnsaved;
    // paused while a plan was being read: the 60s cache entry is dropped (the pass did not happen) and unsaved meta stays owed
    const pausedMeanwhile = (planId) => {
      lastComputed.delete(planId);
      if (dirty) metaUnsaved = true;
      return [];
    };
    for (const [planId, tg] of targets) {
      if (!tg.planPath && !tg.draftPath) continue;
      if (lastComputed.has(planId) && t - lastComputed.get(planId) < STATUS_TTL_MS) continue;
      lastComputed.set(planId, t);
      const status = await computePlanStatus({
        planPath: tg.planPath, draftPath: tg.draftPath, boulderPath: boulderPathFor(tg.planPath ?? tg.draftPath),
        readText, sha256, now: t, sleep: opts.sleep,
      });
      if (!isEnabled() || currentProject() !== projectId || getMeta().sessionId !== sessionId
        || (tg.planInstanceId && tg.planInstanceId !== getMeta().planInstances?.[planId])) return pausedMeanwhile(planId);
      const full = { ...status, planId, projectId, bySessionId: sessionId };
      const key = `plan:${planId}`;
      if (statusKey(full) !== lastStatusKey.get(planId)) {
        try {
          if (tg.planInstanceId) writeProjectPlanStatus(store, tg.planInstanceId, full);
          else if (projectId === undefined) store.writePlanStatus(planId, full);
          lastStatusKey.set(planId, statusKey(full));
          dirty = true;
        } catch (err) {
          onError(key, err);
          continue;
        }
      }
      if (setChips(meta, planId, { rev: tg.rev, status: full, planWritten: meta.planWrites?.[planId] }, t)) dirty = true;
      if (status.errors.length > 0) onError(key, new Error(`계획 파일 읽기 문제(${[...new Set(status.errors.map((e) => e.code))].join(', ')})`));
      else onRecover(key);
      results.push({ planId, chips: meta.planChips[planId].chips });
    }
    if (dirty) {
      try {
        saveMeta(meta);
        metaUnsaved = false;
      } catch (err) {
        metaUnsaved = true;
        onError('plan:writes', err);
      }
    }
    // the plan list was read and every meta change of this pass is saved: the same key's success clears its error
    if (!metaUnsaved) onRecover('plan:writes');
    if (dirty) await publish();
    return results;
  }

  function onSettled() {
    if (inflight) return inflight;
    inflight = settle().catch((err) => {
      onError('plan:writes', err);
      return [];
    }).finally(() => { inflight = null; });
    return inflight;
  }

  const definition = {
    name: 'plan_brief',
    label: 'Plan Brief',
    description: PLAN_BRIEF_DESCRIPTION,
    promptSnippet: '상황판 계획 보기에 ulw-plan 계획 요약(목표·단계·할 일·질문)을 올리는 도구',
    promptGuidelines: ['Call plan_brief once when planning with ulw-plan: right before asking for approval, right after writing/editing the plan file, and right after applying review results.'],
    parameters: PLAN_BRIEF_PARAMETERS,
    execute: (_id, params) => execute(params),
  };

  return { definition, execute, onToolResult, onSettled };
}
