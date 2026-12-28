import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { ingestImageBytes, MAX_IMAGE_BYTES } from './assets.mjs';
import { resolveAssignee } from './assignee-registry.mjs';
import {
  BoardError, PROJECT_ID, UUID, SESSION_ID, readBoardFlags, readBoardRecord,
  replaceBoardRecord, requireId, withBoardLock,
} from './board-ledger.mjs';

export const INTAKE = 'board-v1/intake';
const directory = id => `${INTAKE}/${requireId(id, UUID)}`;
const hash = data => createHash('sha256').update(data).digest('hex');
const unit = n => Number.isFinite(n) && n >= 0 && n <= 1;
const invalid = () => new BoardError('IO_ERROR', 500);
const fields = ['sha256', 'w', 'h', 'crop', 'rotation', 'buildId', 'rev'];

export function feedbackAttachment(image, current) {
  return current && fields.every(k => isDeepStrictEqual(image[k], current[k])) ? 'attached' : 'detached';
}

function rectangle(value) {
  const { x, y, w, h } = value ?? {};
  if (![x, y, w, h].every(unit) || w <= 0 || h <= 0 || x + w > 1 || y + h > 1) throw new BoardError('BAD_BOX');
  return { x, y, w, h };
}

function metadata(request) {
  const projectId = requireId(request?.projectId, PROJECT_ID);
  const feedbackId = requireId(request.feedbackId, UUID);
  const stageId = request.stageId == null ? null : requireId(request.stageId, SESSION_ID);
  const { redactionReviewed, redactionBoxes, expiresAt = null, pins } = request;
  if (redactionReviewed !== true || !Array.isArray(redactionBoxes)) throw new BoardError('REVIEW_REQUIRED');
  if (expiresAt !== null && !Number.isSafeInteger(expiresAt)) throw new BoardError('BAD_EXPIRY');
  if (!Array.isArray(pins) || pins.length < 1 || pins.length > 3
    || new Set(pins.map(p => p?.pinId)).size !== pins.length) throw new BoardError('BAD_PINS');
  return { projectId, feedbackId, stageId, redactionReviewed, redactionBoxes: redactionBoxes.map(rectangle), expiresAt };
}

function capture(request) {
  const { rotation = 0, buildId = null, rev = null } = request;
  if (buildId !== null) requireId(buildId, SESSION_ID);
  if (![0, 90, 180, 270].includes(rotation) || (rev !== null && !(Number.isSafeInteger(rev) && rev > 0))) {
    throw new BoardError('BAD_CAPTURE');
  }
  return { crop: request.crop == null ? null : rectangle(request.crop), rotation, buildId, rev };
}

function pinPayload(value, context) {
  const pinId = requireId(value?.pinId, UUID);
  const { x, y, text } = value;
  if (!unit(x) || !unit(y) || typeof text !== 'string' || !text.trim() || text.length > 2000
    || [...text].length > 1000 || !text.isWellFormed()) throw new BoardError('BAD_PIN');
  const key = JSON.stringify([context.projectId, context.feedbackId, pinId]);
  const payloadHash = hash(JSON.stringify([context, key, x, y, text]));
  return { pinId, x, y, text, key, payloadHash };
}

function acceptedReceipt(feedbackId, pin, at) {
  const deliveryId = `fb-${feedbackId}-${pin.pinId}-r${pin.reopenSeq}`;
  return { deliveryId, acceptedAt: at, dispatchedAt: null, acknowledgedAt: null, proven: false };
}

export function pendingReceipt(receipt) {
  return receipt.dispatchedAt !== null && !receipt.proven && !receipt.failed;
}

function snapshot(store, feedbackId) {
  const dir = directory(feedbackId);
  const accepted = readBoardRecord(store, `${dir}/accepted.json`);
  if (!accepted) return null;
  const state = readBoardRecord(store, `${dir}/state.json`);
  try {
    const { image, pins, sessionId, incarnationId } = accepted;
    const context = { ...metadata(accepted), ...capture(image), sha256: image.sha256 };
    requireId(sessionId, SESSION_ID);
    requireId(incarnationId, UUID);
    if (accepted.feedbackId !== feedbackId || !/^[a-f0-9]{64}$/.test(image.sha256)
      || !Number.isSafeInteger(accepted.acceptedAt) || !Number.isSafeInteger(state?.revision)
      || !Number.isSafeInteger(state.eventSeq) || !Array.isArray(state.pins) || state.pins.length !== pins.length
      || (state.deletedAt !== null && !Number.isSafeInteger(state.deletedAt))) throw invalid();
    for (const [i, pin] of pins.entries()) {
      const p = state.pins[i];
      const prior = p?.pendingRounds ?? [];
      if (!isDeepStrictEqual(pin, pinPayload(pin, context)) || pin.pinId !== p?.pinId
        || !['queued', 'in_progress', 'review_requested', 'resolved'].includes(p.status)
        || !Number.isSafeInteger(p.reopenSeq) || p.reopenSeq < 0
        || !Array.isArray(prior) || prior.length > p.reopenSeq
        || prior.some(r => !Number.isSafeInteger(r.reopenSeq) || r.reopenSeq < 0 || r.reopenSeq >= p.reopenSeq
          || r.deliveryId !== acceptedReceipt(feedbackId, { pinId: pin.pinId, reopenSeq: r.reopenSeq }, 0).deliveryId
          || !pendingReceipt(r) || !Number.isSafeInteger(r.dispatchedAt))
        || p.receipt?.deliveryId !== acceptedReceipt(feedbackId, p, 0).deliveryId
        || !Number.isSafeInteger(p.receipt.acceptedAt)
        || (p.receipt.proven && (!Number.isSafeInteger(p.receipt.dispatchedAt)
          || !Number.isSafeInteger(p.receipt.acknowledgedAt)))) throw invalid();
    }
    return { accepted, state };
  } catch (err) {
    if (!(err instanceof Error)) throw err;
    throw invalid();
  }
}

export function readFeedback(store, feedbackId) {
  const data = snapshot(store, feedbackId);
  if (!data) return null;
  const { accepted, state } = data;
  return { ...accepted, ...state, pins: accepted.pins.map((p, i) => ({ ...p, ...state.pins[i] })) };
}

function writable(store) {
  if (!readBoardFlags(store).visualFeedbackWrite) throw new BoardError('PAUSED', 503);
}

// state.json is the commit pointer. A crash before its rename leaves only an
// uncommitted event above eventSeq; the next transaction reuses that slot.
function commit(store, state, event) {
  const dir = directory(event.feedbackId);
  const eventSeq = state.eventSeq + 1;
  replaceBoardRecord(store, `${dir}/events/${eventSeq}.json`, { ...event, eventSeq });
  replaceBoardRecord(store, `${dir}/state.json`, { ...state, eventSeq });
}

// The caller supplies decoded bytes, never a client-selected file path or destination.
export function acceptFeedback(store, request, at = Date.now()) {
  const meta = metadata(request);
  const { feedbackId, expiresAt } = meta;
  const { imageBytes } = request;
  if (!(imageBytes instanceof Uint8Array)) throw new BoardError('BAD_IMAGE');
  if (imageBytes.length > MAX_IMAGE_BYTES) throw new BoardError('LIMIT', 413);
  const conditions = capture(request);
  const context = { ...meta, ...conditions, sha256: hash(imageBytes) };
  const pins = Array.from(request.pins, p => pinPayload(p, context));
  const replay = data => {
    if (!isDeepStrictEqual(data.accepted.pins, pins)) throw new BoardError('REQUEST_ID_CONFLICT', 409);
    return { status: 200, duplicate: true, feedbackId, revision: data.state.revision };
  };
  writable(store);
  const existing = snapshot(store, feedbackId);
  if (existing) return replay(existing);
  if (expiresAt !== null && expiresAt <= at) throw new BoardError('EXPIRED', 410);
  const route = resolveAssignee(store, meta);
  if (route.routeState !== 'assigned') throw new BoardError(route.reason, 409);
  // Asset publication precedes the board lock. A losing race leaves only an
  // unreferenced content-addressed file for the normal 24-hour sweep.
  const asset = ingestImageBytes(store.root, imageBytes, { now: () => at });
  if (asset.error === 'BAD_PNG') throw new BoardError('BAD_PNG');
  if (asset.sha !== context.sha256) throw invalid();
  return withBoardLock(store, () => {
    writable(store);
    const winner = snapshot(store, feedbackId);
    if (winner) return replay(winner);
    if (!isDeepStrictEqual(route, resolveAssignee(store, meta))) throw new BoardError('STALE', 409);
    const image = { sha256: asset.sha, w: asset.w, h: asset.h, ...conditions };
    const accepted = { ...meta, image, pins, acceptedAt: at, sessionId: route.assigneeSessionId, incarnationId: route.incarnationId };
    const initial = pins.map(({ pinId }) => {
      const pin = { pinId, status: 'queued', reopenSeq: 0, humanConfirmedAt: null };
      return { ...pin, receipt: acceptedReceipt(feedbackId, pin, at) };
    });
    commit(store, { revision: 1, eventSeq: 0, deletedAt: null, pins: initial }, { feedbackId, action: 'accepted', at });
    // Publish last: watchers can never dispatch an incompletely accepted batch.
    replaceBoardRecord(store, `${directory(feedbackId)}/accepted.json`, accepted);
    return { status: 202, duplicate: false, feedbackId, revision: 1 };
  });
}

export function activeFeedback(record, now) {
  return record.deletedAt === null && (record.expiresAt === null || record.expiresAt > now);
}

// Both user actions and synchronous admission run against the latest sibling
// snapshot under the same lock. Receipt changes don't invalidate user CAS.
export function updateFeedbackPin(store, target, change) {
  const { feedbackId, pinId } = target;
  requireId(pinId, UUID);
  return withBoardLock(store, () => {
    const data = snapshot(store, feedbackId);
    if (!data || data.accepted.projectId !== target.projectId) throw new BoardError('NOT_FOUND', 404);
    const { state, accepted } = data;
    const index = state.pins.findIndex(p => p.pinId === pinId);
    if (index < 0) throw new BoardError('NOT_FOUND', 404);
    const record = { ...accepted, revision: state.revision, deletedAt: state.deletedAt };
    const next = change(state.pins[index], record, accepted.pins[index]);
    if (!next) return null;
    const { pin, action, at } = next;
    const revision = state.revision + (next.receiptOnly ? 0 : 1);
    const deletedAt = action === 'delete' ? at : state.deletedAt;
    commit(store, { ...state, revision, deletedAt, pins: state.pins.with(index, pin) },
      { feedbackId, pinId, revision, action, at, pin, settledRound: next.settledRound });
    return { status: 200, revision, pin };
  });
}

export function applyFeedbackAction(store, request, at = Date.now()) {
  requireId(request?.projectId, PROJECT_ID);
  const { expectedRevision, action, feedbackId } = request;
  if (!Number.isSafeInteger(expectedRevision)) throw new BoardError('BAD_REVISION');
  return updateFeedbackPin(store, request, (pin, record) => {
    writable(store);
    if (expectedRevision !== record.revision) throw new BoardError('STALE', 409);
    if (!activeFeedback(record, at)) throw new BoardError('GONE', 410);
    const move = (from, status) => {
      if (pin.status !== from) throw new BoardError('BAD_TRANSITION', 409);
      return { ...pin, status };
    };
    switch (action) {
      case 'in_progress': return { action, at, pin: move('queued', 'in_progress') };
      case 'review_requested': return { action, at, pin: move('in_progress', 'review_requested') };
      case 'resolve': return { action, at, pin: move('review_requested', 'resolved') };
      case 'confirm_resolved':
        if (pin.status !== 'resolved' || pin.humanConfirmedAt !== null) throw new BoardError('BAD_TRANSITION', 409);
        return { action, at, pin: { ...pin, humanConfirmedAt: at } };
      case 'reopen': {
        const next = { ...move('resolved', 'queued'), reopenSeq: pin.reopenSeq + 1, humanConfirmedAt: null };
        // The UI moves to a fresh round immediately. The host may still own
        // older admissions, which need their own proof and retain the image.
        if (pendingReceipt(pin.receipt)) {
          next.pendingRounds = [...(pin.pendingRounds ?? []), { ...pin.receipt, reopenSeq: pin.reopenSeq }];
        }
        return { action, at, pin: { ...next, receipt: acceptedReceipt(feedbackId, next, at) } };
      }
      case 'retry':
        if (pin.status === 'resolved' || pin.receipt.proven || !pin.receipt.failed) throw new BoardError('BAD_TRANSITION', 409);
        return { action, at, pin: { ...pin, receipt: {
          ...pin.receipt, dispatchedAt: null, failed: false, retryRequested: true,
        } } };
      case 'delete': return { action, at, pin };
      default: throw new BoardError('BAD_ACTION');
    }
  });
}
