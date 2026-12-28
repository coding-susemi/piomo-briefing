import * as nodeFs from 'node:fs';
import { join } from 'node:path';
import { resolveAssignee } from './assignee-registry.mjs';
import { BoardError, UUID, boardEntries, readBoardFlags } from './board-ledger.mjs';
import { INTAKE, activeFeedback, pendingReceipt, readFeedback, updateFeedbackPin } from './feedback-store.mjs';

const admissions = new Set(['started', 'queued', 'steered', 'already_admitted']);

// Only the runtime ledger and the persisted session branch can establish proof.
// Admission may have succeeded just before a crash prevented a receipt write.
function transition(receipt, view, live) {
  const id = receipt.deliveryId;
  if (receipt.proven) return null;
  if (view.proven(id)) return 'acknowledged';
  if (view.pending(id)) return receipt.dispatchedAt === null ? 'dispatched' : null;
  if (receipt.failed) return null;
  // Retries reuse the delivery ID. The previous attempt remains visible in
  // the host's failed set until settlement and cannot consume a new request.
  if (view.failed(id)) return receipt.retryRequested ? null : 'failed';
  if ((receipt.dispatchedAt !== null || receipt.retryRequested) && !view.recoverable) return null;
  if (!live) return receipt.dispatchedAt !== null ? 'failed' : null;
  return 'admit';
}

export function createFeedbackDelivery(deps, cleanInline) {
  const { store, pi, getMeta, getSessionId } = deps;
  const now = deps.now ?? Date.now;
  const fs = deps.fs ?? nodeFs;
  const dir = join(store.root, INTAKE);
  let watcher = null;
  let poll = null;
  let pending = [];

  function belongs(record) {
    const meta = getMeta();
    return record.sessionId === getSessionId() && record.projectId === meta?.projectId
      && record.incarnationId === meta.incarnationId;
  }

  function dispatch(record, payload, deliveryId) {
    if (!readBoardFlags(store).visualFeedbackWrite) return null;
    const route = resolveAssignee(store, record);
    if (route.routeState !== 'assigned' || route.assigneeSessionId !== record.sessionId
      || route.incarnationId !== record.incarnationId) return null;
    if (typeof pi?.session?.admitExternalMessage !== 'function') return 'failed';
    const text = `[화면 피드백] ${deliveryId} (${payload.x}, ${payload.y})\n${cleanInline(payload.text, 1000)}`;
    try {
      const result = pi.session.admitExternalMessage({
        delivery_id: deliveryId, sender: { kind: 'command_line' }, text, deliverAs: 'followUp',
      });
      if (result?.kind === 'held_draft' || result?.kind === 'turn_conflict') return null;
      return admissions.has(result?.kind) ? 'dispatched' : 'failed';
    } catch (err) {
      if (!(err instanceof Error)) throw err;
      return 'failed';
    }
  }

  // A stale scan must never admit a replaced or resolved round. Re-evaluate
  // both the ledger and the host while holding the synchronous pin transaction.
  function advance(target, scan) {
    return updateFeedbackPin(store, target, (pin, record, payload) => {
      const current = pin.receipt.deliveryId === target.deliveryId;
      const receipt = current ? pin.receipt : pin.pendingRounds?.find(r => r.deliveryId === target.deliveryId);
      if (!belongs(record) || !receipt) return null;
      const at = now();
      const view = scan.proofs();
      let action = transition(receipt, view, current && pin.status !== 'resolved' && activeFeedback(record, at));
      if (action === 'admit') {
        if (!scan.idle()) return null;
        action = dispatch(record, payload, receipt.deliveryId);
      }
      if (!action) return null;
      const next = { ...receipt, failed: action === 'failed', retryRequested: false };
      if (!next.failed) next.dispatchedAt = receipt.dispatchedAt ?? at;
      if (action === 'acknowledged') {
        next.acknowledgedAt = at;
        next.proven = true;
        next.source = view.source(receipt.deliveryId);
      }
      if (current) return { action, at, pin: { ...pin, receipt: next }, receiptOnly: true };
      const pendingRounds = pin.pendingRounds.filter(r => r.deliveryId !== target.deliveryId);
      return { action, at, pin: { ...pin, pendingRounds }, settledRound: next, receiptOnly: true };
    });
  }

  function scan(proofs, idle) {
    let changed = false;
    const inFlight = [];
    let view;
    const errors = [];
    for (const feedbackId of boardEntries(store, INTAKE).filter(id => UUID.test(id))) {
      try {
        const record = readFeedback(store, feedbackId);
        if (!record || !belongs(record)) continue;
        for (const pin of record.pins) {
          for (const round of [...(pin.pendingRounds ?? []), pin.receipt]) {
            if (round.proven) continue;
            view ??= proofs();
            const { deliveryId } = round;
            const live = round === pin.receipt && pin.status !== 'resolved' && activeFeedback(record, now());
            const action = transition(round, view, live);
            const target = { feedbackId, projectId: record.projectId, pinId: pin.pinId, deliveryId };
            const result = action && (action !== 'admit' || idle()) ? advance(target, { proofs, idle }) : null;
            if (result) changed = true;
            const pending = result ? result.pin.receipt.deliveryId === deliveryId && pendingReceipt(result.pin.receipt)
              : pendingReceipt(round);
            if (pending) inFlight.push(deliveryId);
          }
        }
      } catch (err) {
        if (!(err instanceof BoardError)) throw err;
        errors.push(`feedback: ${err.code}`);
      }
    }
    pending = inFlight;
    return { changed, errors };
  }

  const closeWatch = () => {
    watcher?.close();
    watcher = null;
  };
  function watch(wake) {
    if (poll || deps.watch === false) return;
    const arm = () => {
      if (!fs.existsSync(dir)) { closeWatch(); return; }
      if (watcher) return;
      try {
        watcher = fs.watch(dir, { recursive: true, persistent: false }, () => {
          if (!fs.existsSync(dir)) closeWatch();
          else wake();
        });
        watcher.on('error', closeWatch);
      } catch (err) {
        if (!(err instanceof Error)) throw err;
        closeWatch(); // poll remains authoritative on unsupported file systems
      }
    };
    arm();
    poll = setInterval(() => {
      arm();
      if (watcher || fs.existsSync(dir)) wake();
    }, 2000);
    poll.unref?.();
  }
  function dispose() {
    closeWatch();
    clearInterval(poll);
    poll = null;
    pending = [];
  }
  return { scan, watch, dispose, pendingIds: () => pending };
}
