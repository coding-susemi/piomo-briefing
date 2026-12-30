// allow: SIZE_OK — single pure projection owner; the worktree scope permits only this module and its test.
// Pure projection of the untrimmed store snapshot and the read-only direction source snapshot.
import { createHash } from 'node:crypto';
import { posix } from 'node:path';
import { PROJECT_ID } from './board-ledger.mjs';
import { hasCompleteDenyContext, sourceSanitizer } from './direction-sources.mjs';
import { decisionValueErrors } from './schema.mjs';
import { waitingItems } from './waiting.mjs';

const day = 86400000;
const arr = value => Array.isArray(value) ? value : [];
const records = value => arr(value).filter(v => v && typeof v === 'object' && !Array.isArray(v));
const str = value => typeof value === 'string' ? value.trim() : '';
const positive = id => Number.isSafeInteger(id) && id > 0;
const lookup = (table, key) => table instanceof Map ? table.get(key) : table && Object.hasOwn(table, key) ? table[key] : undefined;
const transient = new Set(`age ageMs ageSeconds polledAt polling pollAt now generatedAt checkedAt ack acknowledged
  acknowledgedAt unread bookmarked bookmark deferred defer deferredUntil ownerState localFlags`.split(/\s+/));
function digest(seed, semantic = false) {
  const json = JSON.stringify(seed, (key, value) => {
    if (semantic && transient.has(key)) return undefined;
    if (!value || Array.isArray(value) || typeof value !== 'object') return value;
    return Object.fromEntries(Object.keys(value).sort().map(k => [k, value[k]]));
  });
  return createHash('sha256').update(json).digest('hex');
}
export const directionId = seed => `dh_${digest(seed).slice(0, 32)}`;
export const trackKey = seed => `trk_${digest(seed).slice(0, 32)}`;
export const directionVersion = fields => digest(fields, true);

export function normalizeProjectKey(cwd) {
  const path = str(cwd).normalize('NFC').replaceAll('\\', '/');
  if (!/^(?:[a-z]:\/|\/)/i.test(path) || /[\0-\x1f]/.test(path)) return null;
  const windows = /^([a-z]:|\/\/[^/]+\/[^/]+)\//i.exec(path + '/');
  const prefix = windows?.[1] ?? '';
  const root = posix.normalize(path.slice(prefix.length) || '/');
  const full = prefix + (root === '/' ? root : root.replace(/\/$/, ''));
  return windows ? full.toLowerCase() : full;
}

function projectScope(registry, sessions, canReadProject) {
  const projects = new Map(records(registry.projects).filter(p => PROJECT_ID.test(p.projectId) && !p.deleted && p.active !== false)
    .map(p => [p.projectId, p]));
  const bindings = Map.groupBy(records(registry.bindings), b => b.assigneeSessionId ?? b.sessionId);
  const authorized = key => typeof canReadProject === 'function' && canReadProject(key) === true ? key : null;
  const registered = key => projects.has(key) ? authorized(key) : null;
  const paths = new Map();
  function bind(cwd, id) {
    const path = normalizeProjectKey(cwd);
    if (path) paths.set(path, paths.has(path) && paths.get(path) !== id ? null : id);
  }
  for (const p of projects.values()) bind(p.cwd ?? p.folder, p.projectId);
  const sessionKeys = new Map();
  for (const { sid, meta } of sessions) {
    const ids = new Set((bindings.get(sid) ?? []).map(b =>
      b.active === false || b.deleted || (b.incarnationId && b.incarnationId !== meta?.incarnationId) ? null : b.projectId));
    if (meta?.projectId !== undefined) ids.add(meta.projectId);
    if (ids.size) {
      const id = ids.size === 1 ? [...ids][0] : null;
      sessionKeys.set(sid, registered(id));
      if (sessionKeys.get(sid)) bind(meta?.cwd, id);
    }
  }
  function resolve(row, fallback, lane = row.laneKey ?? row.laneId) {
    const id = row.projectId ?? row.projectKey;
    if (id !== undefined) return registered(id);
    if (projects.has(row.project) || str(row.project).startsWith('prj_')) return registered(row.project);
    const path = normalizeProjectKey(row.cwd);
    if (path && !paths.has(path)) return authorized(`cwd_${digest(path).slice(0, 32)}`);
    if (paths.get(path)) return registered(paths.get(path));
    const alias = lookup(registry.laneAliases, lane) ?? row.repo ?? row.targetRepo;
    if (alias && (projects.has(alias) || String(alias).startsWith('prj_') || lookup(registry.laneAliases, lane) !== undefined)) return registered(alias);
    return authorized(`isolated_${digest(fallback).slice(0, 32)}`);
  }
  for (const { sid, meta } of sessions) if (!sessionKeys.has(sid)) sessionKeys.set(sid, resolve(meta ?? {}, ['session', sid]));
  return { resolve, sessionKeys, projects, registered };
}

function timestamp(value) {
  if (Number.isFinite(value)) return value;
  const text = str(value).replace(/^(\d{4}-\d\d-\d\d) (\d\d:\d\d(?::\d\d)?) KST$/, '$1T$2+09:00');
  const ms = /^\d{4}-\d\d-\d\dT.*(?:Z|[+-]\d\d:\d\d)$/i.test(text) ? Date.parse(text) : NaN;
  return Number.isFinite(ms) ? ms : null;
}
function activity(row) {
  for (const field of ['completedAt', 'closedAt', 'at', 'updatedAt', 'requestedAt', 'recordedAt', 'decidedAt', 'approvedAt', 'createdAt', 'startedAt', 'openedAt']) {
    const at = timestamp(row[field]) ?? timestamp(row[`${field}Kst`]);
    if (at !== null) return at;
  }
  return null;
}
const newest = (a, b) => (b.at ?? -Infinity) - (a.at ?? -Infinity) || a.id.localeCompare(b.id);
const state = row => str(row.status || row.state).toLowerCase();
const approved = 'completed_plan_okay_awaiting_execute';
const completed = new Set(['completed', 'done', 'closed', 'complete', 'completed_and_pushed', 'completed_installed_on_device', approved]);
const stopped = new Set(['cancelled', 'canceled', 'failed', 'abandoned', 'discarded', 'deleted', 'resolved', 'installed', 'skipped']);
const terminal = row => completed.has(state(row)) || stopped.has(state(row));
const waiting = new Set(['awaiting_owner', 'waiting_for_owner', 'awaiting_owner_confirmation', 'awaiting_owner_approval',
  'needs_owner', 'owner_required', 'pending_owner', 'pending_device_test', 'pending_install', 'awaiting_device_test']);
const needsOwner = row => waiting.has(state(row)) || row.requiresOwner === true || row.ownerIntervention === true;

function classify(event) {
  const text = `${event.kind} ${event.title} ${event.summary}`.toLowerCase();
  if (event.deferred || /deferred|discarded|보류|폐기/.test(text)) return 'deferred';
  if (event.previews?.length || /design|mockup|디자인|시안/.test(text)) return 'design';
  if (/research|notebooklm|리서치|조사/.test(text)) return 'research';
  if (event.kind === 'step' || /plan|roadmap|로드맵|계획/.test(text)) return 'plan';
  return 'implementation';
}

function eventStore(ownerState, now, clean) {
  const events = new Map();
  function emit({ seed, projectKey, kind, tier, at, title, summary, ...fields }) {
    if (!projectKey) return;
    const id = directionId([projectKey, kind, seed]);
    if (events.has(id)) return;
    const clockSkew = at > now + 60000;
    const event = { id, projectKey, kind, tier, title: clean(title), summary: clean(summary), ...fields };
    const version = directionVersion({ ...event, at });
    const local = lookup(ownerState.items, id) ?? {};
    const current = local.version === version;
    const deferred = current && local.deferred === true;
    const unread = !(current && local.ack === true || local.ack === version);
    const category = classify({ ...event, deferred });
    events.set(id, { ...event, at: clockSkew ? null : at, clockSkew, version, category, deferred, unread,
      bookmarked: local.bookmarked === true });
  }
  return { events, emit };
}

function reconcileLanes(ctx, sources) {
  const { clean, label } = ctx;
  const { queue = {}, lanes, coverage } = sources;
  const known = coverage?.queue === 'ok' && Array.isArray(queue.activeLanes)
    && queue.activeLanes.every(row => str(row?.key || row?.laneKey || row?.id || row?.laneId));
  const files = [], reports = [];
  for (const [key, lane] of lanes ?? []) {
    const { report, reports: tail, ...fields } = lane;
    if (Object.keys(fields).some(k => k !== 'key')) files.push({ ...fields, key });
    const { projectId, projectKey, project, cwd, repo, targetRepo } = fields;
    const owner = { projectId, projectKey, project, cwd, repo, targetRepo };
    if (report) reports.push({ ...owner, key, text: report });
    for (const entry of records(tail)) {
      const scoped = entry.projectId || entry.projectKey || entry.project || entry.cwd || entry.repo || entry.targetRepo;
      reports.push(scoped ? { ...entry, key } : { ...owner, ...entry, key });
    }
  }
  const ranks = [known ? queue.activeLanes : [], queue.completedLanes, queue.recentCompleted,
    queue.completedRecent, files, reports, queue.queue];
  const groups = new Map(), links = new Map();
  for (const [rank, rows] of ranks.entries()) for (const row of records(rows)) {
    const key = str(row.key || row.laneKey || row.id || row.laneId);
    if (!key || key === '[REDACTED]') continue;
    const projectKey = ctx.scope.resolve(row, ['lane', key], key);
    // A bare lane link is safe only when it unambiguously names one readable project.
    if (!links.has(key)) links.set(key, projectKey);
    else if (links.get(key) !== projectKey) links.set(key, null);
    if (!projectKey) continue;
    const id = trackKey([projectKey, key]);
    if (!groups.has(id)) groups.set(id, { key, projectKey, group: [] });
    const done = !stopped.has(state(row)) && state(row) !== 'deferred'
      && ((rank >= 1 && rank <= 3) || (rank > 3 && completed.has(state(row))));
    groups.get(id).group.push({ row, rank, at: activity(row), done });
  }
  const tracks = new Map();
  for (const [id, { key, projectKey, group }] of groups) {
    group.sort((x, y) => x.rank - y.rank || (y.at ?? -Infinity) - (x.at ?? -Infinity));
    const { rank, row, at, done } = group[0];
    const status = rank === 0 ? 'active' : done ? 'completed' : needsOwner(row) ? 'awaiting_owner' : 'unverified';
    const reference = { laneKey: clean(key), trackKey: id, projectKey };
    const title = label(row) || clean(key);
    const summary = clean(row.summary || row.notes || row.text || group.find(c => c.rank === 5)?.row.text);
    tracks.set(id, { ...reference, title, summary, rank, status, at: at > ctx.now + 60000 ? null : at,
      conflict: rank === 0 && terminal(row) });
    if (needsOwner(row) && !terminal(row)) ctx.emit({ ...reference, kind: 'owner', seed: key, tier: 1, title, summary, at });
    if (['deferred', 'discarded', 'abandoned', 'cancelled', 'canceled'].includes(state(row))) {
      ctx.emit({ ...reference, kind: 'deferred', seed: [key, at], tier: null, title, summary, at });
    }
    const runs = new Map();
    const results = group.filter(c => c.done);
    const started = c => timestamp(c.row.startedAt) ?? timestamp(c.row.startedAtKst) ?? timestamp(c.row.openedAt);
    const starts = Map.groupBy(results.filter(c => started(c) !== null), c => c.at);
    for (const candidate of results) {
      const run = candidate.row;
      const knownStarts = starts.get(candidate.at) ?? [];
      const start = started(candidate) ?? (knownStarts.length === 1 ? started(knownStarts[0]) : null);
      const revision = run.revision ?? run.rev ?? null;
      const identity = JSON.stringify([candidate.at, start, revision]);
      if (!runs.has(identity)) runs.set(identity, { ...candidate, revision });
      else runs.get(identity).row = { ...run, ...runs.get(identity).row };
    }
    for (const [identity, result] of runs) {
      const run = result.row;
      const planned = state(run) === approved;
      const commit = ctx.denyComplete && /^[0-9a-f]{7,40}$/i.test(str(run.commit)) ? run.commit.slice(0, 12) : null;
      const revision = ctx.denyComplete ? (typeof result.revision === 'string' ? clean(result.revision) : result.revision) : null;
      const base = { ...reference, at: result.at, seed: [key, identity] };
      ctx.emit({ ...base, kind: planned ? 'plan' : 'completion', tier: 3, title: label(run) || title,
        summary: clean(run.summary || run.notes || run.text), commit, revision });
      const sameActiveRun = rank === 0 && at === result.at && started(group[0]) === started(result)
        && (row.revision ?? row.rev ?? null) === result.revision;
      if (sameActiveRun || run.resolved || run.followUpResolved || run.nextActionResolved) continue;
      const next = run.nextAction || run.followUp;
      if (next && terminal(next)) continue;
      const action = str(next) || (next && label(next)) || (planned && `${title} 실행`);
      if (action) ctx.emit({ ...base, kind: 'next', tier: 2, title: action, summary });
    }
  }
  function linked(row, fallback, lane = row.laneKey || row.laneId) {
    if (links.has(lane) && !row.projectId && !row.projectKey && !row.project && !row.cwd) return links.get(lane);
    return ctx.scope.resolve(row, fallback, lane);
  }
  const available = (row, key) => {
    const projectKey = linked(row, ['lane', key], key);
    return projectKey && tracks.get(trackKey([projectKey, key]))?.status !== 'completed';
  };
  return { tracks: [...tracks.values()], linked, available, active: known ? 'ok' : 'unknown' };
}

function followUps(ctx, queue, laneScope) {
  const { clean, label } = ctx;
  const add = (kind, row, tier = 2) => {
    const title = label(row);
    if (!title || terminal(row)) return;
    const summary = clean(row.summary || arr(row.items).join(' · ') || row.note);
    const seed = row.key || row.id || digest([title, summary, row.trigger, row.repo, row.targetRepo]);
    const projectKey = laneScope.linked(row, [kind, seed]);
    if (!projectKey) return;
    ctx.emit({ kind, projectKey, seed, title, summary, at: activity(row), tier });
    return true;
  };
  for (const row of records(queue.pendingActions)) {
    if (row.requiresOwner !== false && row.ownerIntervention !== false && (needsOwner(row) || !state(row) || state(row) === 'pending')) add('action', row, 1);
  }
  for (const row of records(queue.s25Installs)) {
    if (!row.installedAt && (needsOwner(row) || state(row) === 'pending')) add('device', { ...row, title: row.title || row.app || 'S25 설치 확인' }, 1);
  }
  for (const row of records(queue.deferredMemos)) if (['', 'open', 'deferred', 'pending'].includes(state(row))) add('deferred', row);
  for (const row of records(queue.savedRoadmaps)) add('roadmap', row);
  for (const step of records(queue.orderedRoadmap)) {
    if (terminal(step) || ['blocked', 'waiting'].includes(state(step))) continue;
    const lanes = arr(step.lanes);
    const laneKey = lanes.find(key => laneScope.available(step, key));
    if ((!lanes.length || laneKey) && add('step', { ...step, laneKey: laneKey ?? step.laneKey })) break;
  }
  for (const row of records(queue.pendingAfterRestart)) if (needsOwner(row)) add('restart', row);
  for (const row of records(ctx.ownerState.memos)) if (row.active !== false && ['', 'open', 'active'].includes(state(row))) add('memo', row);
  for (const row of records(queue.ownerNotes)) {
    const followups = [...arr(row.orderedFollowups), str(row.followUp)].filter(Boolean);
    for (const text of followups) add('note', { ...row, key: digest([row.key, text]), title: text });
  }
}

function reportImages(payload, slug) {
  if (!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(str(slug)) || payload.private || payload.feedbackId) return [];
  return arr(payload.images).flatMap((image, n) => {
    if (!image || image.private || image.feedbackId || image.visibility === 'private' || image.public === false) return [];
    if (image.sha && image.sha256 && image.sha !== image.sha256) return [];
    const name = `${image.sha256 ?? image.sha}.${image.ext ?? 'png'}`;
    return /^[0-9a-f]{64}\.(?:png|jpg|webp)$/.test(name) ? [{ block: `rep/${slug}/img/${n}`, src: `assets/${name}` }] : [];
  });
}

function committed(ctx, revisions) {
  const reported = new Set();
  const valid = records(revisions).filter(r => r.reportId && positive(r.rev) && ctx.scope.registered(r.projectId));
  for (const list of Map.groupBy(valid, r => r.reportId).values()) {
    const head = Math.max(...list.map(r => r.latestRev ?? r.rev));
    for (const { rev, projectId, payload = {}, reportId, at, sourceReportId, sourceSessionId } of list) {
      const current = rev === head;
      if (current) reported.add(JSON.stringify([projectId, sourceSessionId]));
      ctx.emit({ projectKey: projectId, kind: 'report', seed: [reportId, rev], reportId, rev, at: timestamp(at),
        sessionId: sourceSessionId, title: ctx.label(payload) || '보고서', summary: payload.summary || payload.headline,
        previews: ctx.denyComplete ? reportImages(payload, sourceReportId ?? payload.id) : [], tier: current ? 3 : null });
    }
  }
  return reported;
}

function superseded(decision, siblings, session) {
  if (decision.source !== 'question-timeout' || decision.blocks || decision.at === null || !session) return false;
  const at = decision.at;
  const same = other => decision.requestId && decision.requestId === other.requestId;
  const briefAt = session.reliable ? session.at : null;
  if (briefAt !== null && briefAt > at || siblings.some(d => !same(d) && d.at !== null && d.at > at)) return true;
  return session.brief.status === 'done' && !session.mirrorOpen && session.brief.statusKey !== 'blocked' && briefAt !== at
    && !siblings.some(d => !d.closed && d !== decision && (d.blocks || same(d) || d.at === at));
}

const planKey = row => [row.planInstanceId || row.planInstance || row.planId, row.qid];
const closureReasons = new Set(['held', 'withdrawn', 'superseded', 'answered']);
function validAnswer(decision, answer) {
  const { option, text, values } = answer;
  if (values !== undefined || decision.fields !== undefined) {
    return option === undefined && text === undefined && values !== null && typeof values === 'object'
      && !Array.isArray(values) && Object.keys(values).length > 0 && Object.keys(decisionValueErrors(decision.fields, values)).length === 0;
  }
  if (text !== undefined) return option === undefined && str(text).replace(/[\u0000-\u001f\u007f]/g, '').trim() !== '';
  return ['A', 'B', 'C'].includes(option) && Boolean(str(decision.options?.[option]?.text));
}

function questions(ctx, snapshot, sessions) {
  const byId = rows => new Map(records(rows).filter(x => positive(x.id) && x.kind !== 'annotation').map(x => [x.id, x]));
  const answers = byId(snapshot.answers), closures = byId(snapshot.closures), claims = byId(snapshot.claims);
  const broken = new Set(records(snapshot.readErrors).map(e =>
    Number(/^(?:answers|decision-closures|claims)[\\/](\d+)\.json$/.exec(e.rel)?.[1])).filter(positive));
  const mirror = waitingItems({ sessions: [...sessions.values()].map(s => s.entry), mirror: snapshot.mirror });
  const requests = new Map(mirror.map(item => [item.key, item]));
  for (const item of mirror) sessions.get(item.sessionId).mirrorOpen = true;
  const covered = new Set();
  const decisions = [];
  for (const d of byId(snapshot.decisions).values()) {
    const session = sessions.get(d.sessionId);
    if (!session || (d.projectId !== undefined && d.projectId !== session.projectKey)) continue;
    const answer = answers.get(d.id), closure = closures.get(d.id);
    if ((answer && !validAnswer(d, answer)) || (closure && !closureReasons.has(closure.reason))) broken.add(d.id);
    const closed = !broken.has(d.id) && Boolean(answer || closure || d.closed || d.answered || d.held);
    const chosen = answer?.text || d.options?.[answer?.option]?.text || answer?.option || (closure?.reason === 'answered' && closure.answer);
    if (closed && chosen) ctx.confirm(session.projectKey, chosen, timestamp(answer?.at ?? closure?.at));
    if (d.source === 'plan') covered.add(JSON.stringify([session.projectKey, ...planKey(d)]));
    decisions.push({ ...d, closed, at: timestamp(d.createdAt) });
  }
  const converted = new Set();
  for (const [sessionId, siblings] of Map.groupBy(decisions, d => d.sessionId)) {
    const session = sessions.get(sessionId);
    const open = new Map();
    for (const d of siblings.sort((x, y) => x.id - y.id)) {
      if (d.closed || (!broken.has(d.id) && superseded(d, siblings, session))) continue;
      const request = d.source === 'question-timeout' && d.requestId ? `q${sessionId}:${d.requestId}` : null;
      const item = requests.get(request);
      if (request) converted.add(request);
      const plan = d.source === 'plan' && d.qid && (d.planInstanceId || d.planInstance || d.planId);
      const kind = request ? 'question' : plan ? 'planQuestion' : 'decision';
      const seed = request || (plan ? planKey(d) : d.decisionRef || d.id);
      const key = JSON.stringify([kind, seed]);
      const row = open.get(key) ?? { projectKey: session.projectKey, sessionId, seed, kind, tier: 1, decisionId: d.id,
        title: item?.text || d.question, at: item?.at ?? d.at, blocking: item?.blocks === true, mutable: true };
      row.blocking ||= d.blocks === true;
      row.mutable &&= !broken.has(d.id) && !claims.has(d.id);
      if (d.at !== null && (row.at === null || d.at < row.at)) row.at = d.at;
      open.set(key, row);
    }
    for (const question of open.values()) ctx.emit(question);
  }
  for (const [seed, item] of requests) {
    if (converted.has(seed)) continue;
    ctx.emit({ seed, kind: 'question', tier: 1, sessionId: item.sessionId, projectKey: sessions.get(item.sessionId).projectKey,
      title: item.text, blocking: item.blocks, at: item.at, mutable: false });
  }
  for (const plan of records(snapshot.plans)) {
    const rev = plan.rev ?? plan;
    const sessionId = rev.ownerSessionId ?? plan.ownerSessionId;
    const projectId = rev.projectId ?? plan.projectId;
    const projectKey = projectId === undefined ? sessions.get(sessionId)?.projectKey : ctx.scope.registered(projectId);
    if (!projectKey || (ctx.scope.sessionKeys.has(sessionId) && ctx.scope.sessionKeys.get(sessionId) !== projectKey)) continue;
    for (const q of records(rev.plan?.questions ?? rev.questions)) {
      const seed = planKey({ ...plan, ...rev, qid: q.id ?? q.qid });
      if (q.state === 'answered' && q.by === 'owner') ctx.confirm(projectKey, q.answer, activity(rev));
      if (q.state !== 'open' || covered.has(JSON.stringify([projectKey, ...seed])) ||
        decisions.some(d => d.id === q.decisionId && sessions.get(d.sessionId).projectKey === projectKey)) continue;
      ctx.emit({ projectKey, seed, kind: 'planQuestion', sessionId, tier: 1, title: q.text || q.question,
        at: activity(rev), blocking: q.blocks === true, mutable: false });
    }
  }
}

const noise = /^(?:tool(?:[ _-]?(?:call|result|trace|use))?|rpc|jsonrpc|worker[ _-]?heartbeat|heartbeat)$/i;
function conversation(entry, projectKey, readError, ctx) {
  const { clean, denyComplete } = ctx;
  const meta = entry.meta ?? {};
  const briefs = records(entry.briefs);
  const last = briefs.at(-1);
  const brief = last?.data?.brief ?? last?.data ?? {};
  const at = timestamp(last?.data?.at) ?? timestamp(meta.lastBriefAt);
  const newer = Number.isFinite(meta.lastOwnerInputAt) ? briefs.filter(b => b.data?.at > meta.lastOwnerInputAt) : [];
  const changes = newer.length ? newer.toReversed().flatMap(b => records((b.data.brief ?? b.data).changes)) : records(brief.changes);
  const blocks = [];
  let count = 0;
  for (const [kind, rows] of [['change', changes], ['done', records(brief.done)]]) {
    rows.forEach((item, index) => {
      const block = positive(last?.seq) ? `${kind}/${last.seq}/${index}` : null;
      const text = clean(item.text);
      if (noise.test(item.kind || item.type || item.role) || item.jsonrpc || item.toolCallId ||
        /^(?:\{.*"(?:jsonrpc|method|tool_call)"\s*:|\[?(?:tool[_ -]?(?:call|result|trace)|rpc|worker[_ -]heartbeat)\b)/i.test(text)) {
        count++;
        return;
      }
      if (text) blocks.push({ block, text, truth: denyComplete ? clean(item.truth) || 'unverified' : 'unverified' });
    });
  }
  const view = { sessionId: entry.sid, title: clean(brief.title || meta.title || entry.sid), blocks,
    noise: { count, summary: count ? `도구 호출·상태 기록 ${count}건` : '' } };
  return { entry, projectKey, view, at, brief, reliable: !readError && !meta.readError && !meta.autoSummary && !meta.noReport };
}

function projectViews(ctx, sessions, { tracks, inbox }) {
  const { clean } = ctx;
  const groups = new Map();
  const missing = '확인된 내용 없음';
  for (const s of [...sessions.values()].sort((x, y) => (y.at ?? -Infinity) - (x.at ?? -Infinity))) {
    const { projectKey, view, brief } = s;
    const group = groups.get(projectKey) ?? { projectKey, title: clean(ctx.scope.projects.get(projectKey)?.name) || view.title,
      sessions: [], summary: { direction: ctx.confirmed.get(projectKey)?.text || missing } };
    group.sessions.push(view);
    if (!terminal(brief)) group.summary.current ||= clean(brief.headline);
    group.summary.next ||= clean(brief.next);
    groups.set(projectKey, group);
  }
  for (const track of tracks) if (track.status === 'active' && groups.has(track.projectKey)) groups.get(track.projectKey).summary.current ||= track.title;
  for (const event of inbox.tier2) if (groups.has(event.projectKey)) groups.get(event.projectKey).summary.next ||= event.title;
  for (const group of groups.values()) {
    group.summary.current ||= missing;
    group.summary.next ||= missing;
  }
  return [...groups.values()];
}

const normalized = text => str(text).normalize('NFKC').replace(/[\u200B-\u200D\uFEFF]/g, '').toLowerCase();
function grams(text) {
  const keys = new Set();
  for (const word of text.match(/[가-힣]+|[a-z]+/gu) ?? []) {
    const n = /[가-힣]/u.test(word) ? 2 : 3;
    for (let i = 0; i + n <= word.length; i++) keys.add(word.slice(i, i + n));
  }
  return keys;
}

function archiveIndex(rows, now) {
  const postings = new Map();
  const fields = rows.map((row, index) => {
    const text = normalized(`${row.title} ${row.summary} ${row.commit ?? ''}`);
    for (const gram of grams(text)) {
      if (!postings.has(gram)) postings.set(gram, new Set());
      postings.get(gram).add(index);
    }
    return text;
  });
  return { rows, now, postings, fields };
}

export function searchArchive(index, { q, query, projectKey, category, bookmarked, dateRange = 'all' } = {}) {
  const text = normalized(q ?? query);
  const terms = text.split(/\s+/).filter(Boolean);
  if ([...text].length > 100 || terms.length > 8 || !['7d', '30d', 'older', 'all'].includes(dateRange)) return [];
  const sets = [...grams(text)].map(key => index.postings.get(key));
  if (sets.some(set => !set)) return [];
  sets.sort((a, b) => a.size - b.size);
  const results = [];
  for (const i of sets[0] ?? index.rows.keys()) {
    const row = index.rows[i];
    if (projectKey && row.projectKey !== projectKey || category && category !== 'all' && row.category !== category ||
      bookmarked === true && !row.bookmarked) continue;
    if (dateRange !== 'all') {
      if (row.at === null) continue;
      const age = index.now - row.at;
      if (dateRange === 'older' ? age <= 30 * day : age > (dateRange === '7d' ? 7 : 30) * day) continue;
    }
    if (sets.every(set => set.has(i)) && terms.every(term => index.fields[i].includes(term))) results.push(row);
  }
  return results;
}

export function buildDirectionModel({ snapshot = {}, committedReports = [], registry = {}, sources = {}, ownerState = {},
  now, canReadProject = () => true }) {
  if (!Number.isFinite(now)) throw new TypeError('Missing or invalid direction clock');
  const denyComplete = hasCompleteDenyContext(sources);
  const sanitize = sourceSanitizer(sources);
  const clean = value => sanitize(str(value)).replace(/\s+/g, ' ').slice(0, 1024);
  const label = row => clean(row.title || row.name || row.task || row.summary || row.text || row.note || row.items?.[0] || row.key);
  const entries = records(snapshot.sessions).filter(s => str(s.sid));
  const scope = projectScope(registry, entries, canReadProject);
  const confirmed = new Map();
  function confirm(key, value, at) {
    const text = clean(value);
    if (key && text && (!confirmed.has(key) || (at ?? -Infinity) > (confirmed.get(key).at ?? -Infinity))) confirmed.set(key, { text, at });
  }
  const ctx = { ...eventStore(ownerState, now, clean), clean, label, denyComplete, now, ownerState, scope, confirmed, confirm };
  const queue = sources.queue ?? {};
  const lanes = reconcileLanes(ctx, sources);
  const { tracks } = lanes;
  followUps(ctx, queue, lanes);
  for (const row of records(queue.ownerDecisions)) {
    const key = lanes.linked(row, ['owner', row.key]);
    confirm(key, row.decision || row.choice || row.summary, activity(row));
  }
  const reported = committed(ctx, committedReports);
  const sessions = new Map();
  const errors = new Set(records(snapshot.readErrors).map(e => /^(?:sessions|mirror)[\\/]([^\\/]+?)(?:\.json|[\\/])/.exec(e.rel)?.[1]));
  for (const entry of entries) {
    const sessionId = entry.sid;
    const projectKey = scope.sessionKeys.get(sessionId);
    if (!projectKey) continue;
    const s = conversation(entry, projectKey, errors.has(sessionId), ctx);
    sessions.set(sessionId, s);
    if (completed.has(state(s.brief)) && !reported.has(JSON.stringify([projectKey, sessionId]))) {
      ctx.emit({ kind: 'brief', projectKey, sessionId, seed: [sessionId, entry.briefs.at(-1).seq], tier: 3,
        at: s.at, title: s.view.title, summary: s.brief.headline });
    }
  }
  questions(ctx, snapshot, sessions);
  const events = [...ctx.events.values()].sort(newest);
  const archive = events.filter(e => e.tier === 3 || e.tier === null || e.deferred || ['deferred', 'roadmap', 'step'].includes(e.kind));
  const inbox = {
    tier1: events.filter(e => e.tier === 1 && (e.blocking || !e.deferred)).sort((x, y) => Number(Boolean(y.blocking)) - Number(Boolean(x.blocking))),
    tier2: events.filter(e => e.tier === 2 && !e.deferred),
    tier3: events.filter(e => e.tier === 3 && !e.deferred && e.at !== null && now - e.at <= 7 * day).slice(0, 50),
  };
  const projects = projectViews(ctx, sessions, { tracks, inbox });
  const opaqueKey = value => /^(?:prj_[a-f0-9-]{36}|(?:cwd|isolated)_[a-f0-9]{32}|[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12})$/i.test(value);
  const projectNames = new Map(projects.map(p => [p.projectKey, p.title]));
  const sessionTitles = new Map([...sessions.values()]
    .filter(s => s.view.title && s.view.title !== s.view.sessionId && !opaqueKey(s.view.title))
    .map(s => [s.view.sessionId, s.view.title]));
  for (const row of [...events, ...tracks]) {
    const candidate = clean(scope.projects.get(row.projectKey)?.name)
      || (row.sessionId ? sessionTitles.get(row.sessionId) : '')
      || projectNames.get(row.projectKey);
    if (candidate && !opaqueKey(candidate) && candidate !== row.sessionId) row.projectName = candidate;
  }
  const counts = { projects: projects.length, tracks: tracks.length, archive: archive.length,
    tier1: inbox.tier1.length, tier2: inbox.tier2.length, tier3: inbox.tier3.length };
  return { generatedAt: now, coverage: { ...sources.coverage, active: lanes.active },
    ...(denyComplete ? {} : { readOnly: true }),
    tracks, projects, inbox, archive, counts, index: archiveIndex(archive, now) };
}
