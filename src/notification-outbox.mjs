import { randomUUID } from 'node:crypto';
import { BoardError, readBoardFlags, readBoardRecord, replaceBoardRecord } from './board-ledger.mjs';
import {
  checkSource, deliveryFile, genericNotice, privateJob, readNotification, restrictNotice, updateIntents, verifyPublication,
} from './board-events.mjs';
import { clearError, setError } from './errors.mjs';
import { createLookup, resolveLookup } from './lookup-store.mjs';
import { isPidAlive } from './store.mjs';

const cadence = 1_000;
const quietWindow = 5_000;
const lookupLifetime = 7 * 24 * 60 * 60_000;
const errorKey = 'notificationOutbox';
const terminal = job => job?.status === 'sent' || job?.status === 'coalesced';

// Like server-host, share ownership across module reloads. A failed release
// may leave our PID on disk, but only a live scan holds the matching nonce.
const active = globalThis[Symbol.for('omo.briefing.notificationScans')] ??= new Set();
function claim(store) {
  const scan = updateIntents(store, ledger => {
    const { owner } = ledger;
    if (owner && (owner.pid === process.pid ? active.has(owner.nonce) : isPidAlive(owner.pid))) return false;
    const entries = Object.entries(ledger.events);
    if (entries.length === 0) return false;
    ledger.owner = { pid: process.pid, nonce: randomUUID() };
    return { nonce: ledger.owner.nonce, entries };
  });
  if (scan) active.add(scan.nonce);
  return scan;
}

function release(store, nonce) {
  try {
    return updateIntents(store, ledger => {
      if (ledger.owner?.nonce !== nonce) throw new BoardError('LOST_CLAIM', 409);
      ledger.owner = null;
      return { failed: Object.values(ledger.events).some(e => e.error) };
    });
  } finally {
    active.delete(nonce);
  }
}

function enqueue(store, key, sensitive) {
  const file = deliveryFile(key);
  return updateIntents(store, ({ events }) => {
    const event = events[key];
    if (sensitive) event.summary = genericNotice;
    const job = { ...event, status: 'queued', attempts: 0 };
    try {
      store.writeNew(file, job);
      return job;
    } catch (error) {
      if (!(error instanceof Error) || error.code !== 'EEXIST') throw error;
      const prior = readBoardRecord(store, file);
      if (prior?.fingerprint !== event.fingerprint || !['queued', 'retry', 'sent', 'coalesced'].includes(prior.status)
        || !Number.isSafeInteger(prior.attempts) || prior.attempts < 0) throw new BoardError('IO_ERROR', 500);
      if (prior.summary === genericNotice) event.summary = genericNotice;
      return event.summary === genericNotice ? privateJob(prior) : prior;
    }
  });
}

// Iterate progress newest first. Only a verified, durably enqueued tick can
// replace an older unsent tick. Never erase a failed transport's retry.
function superseded(progress, item) {
  const { event, key, job } = item;
  if (event.kind !== 'progress' || job.attempts !== 0) return null;
  const group = `${event.projectId}:${event.channel}`;
  const next = progress.get(group);
  const replacement = next && next.at - event.at < quietWindow ? next.key : null;
  progress.set(group, { key: replacement ?? key, at: event.at });
  return replacement;
}

function finish(store, key, job) {
  updateIntents(store, ledger => {
    const sensitive = ledger.events[key].summary === genericNotice || job.summary === genericNotice;
    if (sensitive && job.status === 'coalesced') restrictNotice(store, ledger.events, job.replacement);
    // Receipt first: a crash before the second rename leaves a harmless
    // duplicate intent, never a missing receipt for a completed dispatch.
    replaceBoardRecord(store, deliveryFile(key), { ...(sensitive ? privateJob(job) : job), publicationIntent: false });
    delete ledger.events[key];
  });
}

function retry(store, item, at) {
  const { key, job } = item;
  const failure = { retryAt: at + quietWindow, error: job ? 'DELIVERY_FAILED' : 'VERIFICATION_FAILED' };
  updateIntents(store, ledger => {
    Object.assign(ledger.events[key], failure);
    if (job) {
      const latest = ledger.events[key].summary === genericNotice ? privateJob(job) : job;
      replaceBoardRecord(store, deliveryFile(key), { ...latest, ...failure, status: 'retry' });
    }
  });
}

function message({ store, canRead }, item, at) {
  const { job, event, sensitive, link } = item;
  if (sensitive) return { text: genericNotice };
  if (!job.lookupId || job.expiresAt <= at) {
    Object.assign(job, createLookup(store, { path: event.path, expiresAt: at + lookupLifetime }, at));
  }
  const resolved = resolveLookup(store, job.lookupId, { at, authorized: true, canRead: route => canRead(route, event) });
  if (resolved.status !== 200 || resolved.path !== event.path) throw new BoardError('BAD_LOOKUP');
  return { text: `${event.summary} <${link}> 조회 ID: ${job.lookupId}`, link, lookupId: job.lookupId };
}

// Closed transport boundary: only the receipt ID comes back. Reads, emoji,
// buttons and other provider metadata cannot act on board decisions.
async function deliver(deps, item, at) {
  const { store, transport } = deps;
  const { key, event } = item;
  const job = readNotification(store, event);
  const source = checkSource(store, event, deps);
  if (source.link !== item.link) throw new BoardError('HOST_CHANGED');
  const draft = message(deps, { ...item, job, sensitive: source.sensitive || job.summary === genericNotice }, at);
  // Probes, coalescing and retries can all outlive the original snapshot.
  // Decide on the latest privacy floor in the transaction that admits dispatch.
  const body = updateIntents(store, ({ events }) => {
    const sensitive = source.sensitive || job.summary === genericNotice || events[key].summary === genericNotice;
    if (sensitive) events[key].summary = genericNotice;
    item.job = { ...(sensitive ? privateJob(job) : job), attempts: job.attempts + 1 };
    replaceBoardRecord(store, deliveryFile(key), item.job);
    return sensitive ? { text: genericNotice } : draft;
  });
  if (!readBoardFlags(store).notifications) throw new BoardError('PAUSED');
  const receipt = await transport(body, {
    channel: event.channel, idempotencyKey: key, signal: AbortSignal.timeout(10_000),
  });
  if (typeof receipt?.id !== 'string' || !/^[\w.-]{1,128}$/.test(receipt.id)) throw new BoardError('BAD_RECEIPT');
  return receipt.id;
}

function report(deps, failed, at) {
  const meta = deps.getMeta?.();
  if (!meta) return;
  const changed = failed ? setError(meta, errorKey, '알림 발송 실패: 재시도 대기', at) : clearError(meta, errorKey);
  if (changed) deps.saveMeta?.(meta);
}

export function createNotificationOutbox(deps) {
  const { store, now = Date.now, timers = globalThis } = deps;
  let timer = null;
  const enabled = () => typeof deps.transport === 'function' && readBoardFlags(store).notifications;

  async function flush() {
    const counts = { sent: 0, coalesced: 0, failed: 0 };
    if (!enabled()) return counts;
    const scan = claim(store);
    if (!scan) return counts;
    let complete = false;
    try {
      const { entries } = scan;
      const urgent = entries.filter(([, e]) => e.kind !== 'progress');
      const ticks = entries.filter(([, e]) => e.kind === 'progress').reverse();
      const progress = new Map();
      const ready = [];
      for (const [key, event] of [...urgent, ...ticks]) {
        if (!enabled()) break;
        if (event.retryAt > now()) continue;
        const prior = readBoardRecord(store, deliveryFile(key));
        if (terminal(prior)) {
          finish(store, key, prior);
          continue;
        }
        const item = { key, event };
        try {
          const source = await verifyPublication(store, event, deps);
          if (!enabled()) break;
          item.link = source.link;
          item.job = enqueue(store, key, source.sensitive);
          const replacement = superseded(progress, item);
          if (replacement) {
            finish(store, key, { ...item.job, status: 'coalesced', replacement });
            counts.coalesced++;
            continue;
          }
          if (event.kind === 'progress' && now() - event.at < quietWindow) continue;
          ready.push(item);
        } catch (error) {
          if (!(error instanceof Error)) throw error;
          retry(store, item, now());
          counts.failed++;
        }
      }
      // Fold every eligible tick before dispatch, even when the whole batch
      // is already past its quiet window on the first scan.
      for (const item of ready) {
        if (!enabled()) break;
        let receiptId;
        try {
          receiptId = await deliver(deps, item, now());
        } catch (error) {
          if (!(error instanceof Error)) throw error;
          retry(store, item, now());
          counts.failed++;
          continue;
        }
        finish(store, item.key, { ...item.job, status: 'sent', receiptId, sentAt: now(), error: null, retryAt: null });
        counts.sent++;
      }
      complete = true;
      return counts;
    } finally {
      const unresolved = release(store, scan.nonce);
      report(deps, !complete || unresolved.failed, now());
    }
  }

  function start() {
    if (timer !== null) return;
    timer = timers.setInterval(() => flush().catch(error => {
      if (!(error instanceof Error)) throw error;
      report(deps, true, now());
    }), cadence);
    timer.unref?.();
  }
  function dispose() {
    if (timer !== null) timers.clearInterval(timer);
    timer = null;
  }
  return { flush, start, dispose };
}
