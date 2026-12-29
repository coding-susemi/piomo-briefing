// Opaque decisionRef indexing and report-revision-guarded POST /board/decision commits
// backed by board-v1/write.lock and src/decide.mjs claims/<pad6(id)>.json.
import { createHash } from 'node:crypto';
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import {
  BoardError, PROJECT_ID, UUID, readBoardRecord, replaceBoardRecord, requireId, withBoardLock,
} from './board-ledger.mjs';
import { applyBoardAnswer } from './decide.mjs';
import { readReportHeadById, reportDecisionIds } from './report-versions.mjs';

const DECISION_REFS = 'board-v1/decision-refs';
const DECISION_REQUESTS = 'board-v1/decision-requests';
const ANSWER_STATUS = {
  NOT_FOUND: 404, SESSION_MISMATCH: 409, CLOSED: 409, HELD: 409, ANSWERED: 409,
  BAD_OPTION: 400, BAD_TEXT: 400, BAD_VALUES: 400, BAD_REQUEST: 400, IO_ERROR: 500,
};
const pad6 = id => `${String(id).padStart(6, '0')}.json`;
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');

function decisionFile(store, id) {
  if (!Number.isSafeInteger(id) || id <= 0) return null;
  return store.readRecord(`decisions/${pad6(id)}`);
}

export function findDecisionByRef(store, decisionRef) {
  requireId(decisionRef, UUID);
  const indexed = readBoardRecord(store, `${DECISION_REFS}/${decisionRef}.json`, 4096);
  if (indexed && Number.isSafeInteger(indexed.id) && indexed.id > 0) {
    const rec = decisionFile(store, indexed.id);
    if (rec && rec.id === indexed.id && (!rec.decisionRef || rec.decisionRef === decisionRef)) {
      return { ...rec, decisionRef, ...(indexed.projectId && !rec.projectId ? { projectId: indexed.projectId } : {}) };
    }
  }
  let names = [];
  try { names = readdirSync(join(store.root, 'decisions')); }
  catch (err) {
    if (err && (err.code === 'ENOENT' || err.code === 'ENOTDIR')) return null;
    throw new BoardError('IO_ERROR', 500);
  }
  for (const name of names) {
    if (!/^\d+\.json$/.test(name)) continue;
    const rec = store.readRecord(`decisions/${name}`);
    if (rec?.decisionRef === decisionRef) return rec;
  }
  return null;
}

export function recordDecisionRef(store, { decisionRef, id, sessionId, projectId }) {
  requireId(decisionRef, UUID);
  if (!Number.isSafeInteger(id) || id <= 0) throw new BoardError('BAD_ID');
  if (projectId !== undefined) requireId(projectId, PROJECT_ID);
  replaceBoardRecord(store, `${DECISION_REFS}/${decisionRef}.json`, {
    decisionRef, id, sessionId, ...(projectId ? { projectId } : {}),
  });
}

function resolveReportDecision(store, head, decisionRef) {
  const attached = reportDecisionIds(head.payload);
  for (const id of attached) {
    const rec = decisionFile(store, id);
    if (!rec || rec.sessionId !== head.sourceSessionId) continue;
    if (rec.projectId && rec.projectId !== head.projectId) continue;
    const matched = rec.decisionRef === decisionRef
      || (head.payload?.decisionId === id && head.payload?.decisionRef === decisionRef)
      || (Array.isArray(head.payload?.decisions)
        && head.payload.decisions.some(d => d?.id === id && d?.decisionRef === decisionRef));
    if (matched) return rec;
  }
  const indexed = readBoardRecord(store, `${DECISION_REFS}/${decisionRef}.json`, 4096);
  if (indexed && attached.has(indexed.id)) {
    const rec = decisionFile(store, indexed.id);
    if (rec && rec.sessionId === head.sourceSessionId && (!rec.projectId || rec.projectId === head.projectId)) return rec;
  }
  return null;
}

export function applyBoardReportDecision(store, body, at = Date.now(), { checkTextSupport, decideOpts, canRead = () => true } = {}) {
  const { requestId, reportId, expectedReportRev, decisionRef, answer } = body ?? {};
  if (!UUID.test(String(requestId ?? '')) || !UUID.test(String(reportId ?? ''))
    || !UUID.test(String(decisionRef ?? '')) || !Number.isSafeInteger(expectedReportRev) || expectedReportRev < 1
    || !answer || typeof answer !== 'object' || Array.isArray(answer)) {
    return { status: 400, json: { ok: false, code: 'BAD_REQUEST' } };
  }
  const fingerprint = digest([reportId, expectedReportRev, decisionRef, answer]);
  try {
    return withBoardLock(store, () => {
      const head = readReportHeadById(store, reportId);
      if (!head) return { status: 404, json: { ok: false, code: 'NOT_FOUND' } };
      if (typeof canRead !== 'function'
        || canRead(Object.freeze({ kind: 'report', projectId: head.projectId, reportId: head.reportId, rev: head.rev })) !== true
        || canRead(Object.freeze({ kind: 'decision', projectId: head.projectId, decisionRef })) !== true) {
        return { status: 403, json: { ok: false, code: 'UNAUTHORIZED' } };
      }
      const reqFile = `${DECISION_REQUESTS}/${requestId}.json`;
      const prior = readBoardRecord(store, reqFile, 16384);
      if (prior) {
        if (prior.fingerprint === fingerprint) return { status: 200, json: { ...prior.reply, duplicate: true } };
        return { status: 409, json: { ok: false, code: 'REQUEST_ID_CONFLICT' } };
      }
      if (head.rev !== expectedReportRev) {
        return { status: 409, json: { ok: false, code: 'STALE', latestRev: head.rev } };
      }
      const decision = resolveReportDecision(store, head, decisionRef);
      if (!decision) return { status: 404, json: { ok: false, code: 'NOT_FOUND' } };
      if (answer.text !== undefined && typeof checkTextSupport === 'function' && !checkTextSupport(decision.sessionId)) {
        return { status: 409, json: { ok: false, code: 'NO_TEXT_SUPPORT' } };
      }
      const res = applyBoardAnswer(store, { id: decision.id, sessionId: decision.sessionId, ...answer }, at, decideOpts);
      if (!res.ok) {
        if (res.code === 'BAD_VALUES') return { status: 400, json: { ok: false, code: res.code, fieldErrors: res.fieldErrors } };
        const status = ANSWER_STATUS[res.code] ?? 500;
        return { status, json: { ok: false, code: ANSWER_STATUS[res.code] ? res.code : 'IO_ERROR' } };
      }
      const reply = {
        ok: true, id: decision.id, decisionRef, reportId, rev: head.rev,
        ...(answer.action ? { action: answer.action } : {}),
      };
      replaceBoardRecord(store, reqFile, { requestId, fingerprint, reply, at });
      return { status: 200, json: reply };
    });
  } catch (err) {
    if (err instanceof BoardError) return { status: err.status, json: { ok: false, code: err.code } };
    throw err;
  }
}
