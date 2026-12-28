import { BoardError, readBoardRecord, replaceBoardRecord, withBoardLock } from './board-ledger.mjs';

const FILE = 'board-v1/office-telemetry.json';
// A field name allowlist alone would let arbitrary private text become a key.
const actions = new Set(['open_convo', 'lead_memo', 'worker_memo', 'answer', 'hold', 'reopen', 'toggle_office']);
const sources = new Set(['office', 'hub', 'assignee_panel', 'settings']);
const outcomes = new Set(['success', 'error', 'blocked', 'cancelled']);
const valid = (action, source, outcome) => actions.has(action) && sources.has(source) && outcomes.has(outcome);

export function readOfficeTelemetry(store) {
  const counts = readBoardRecord(store, FILE) ?? {};
  for (const [key, count] of Object.entries(counts)) {
    const parts = key.split(':');
    if (parts.length !== 3 || !valid(...parts) || !Number.isSafeInteger(count) || count < 1) {
      throw new BoardError('IO_ERROR', 500);
    }
  }
  return counts;
}

export function recordOfficeTelemetry(store, event) {
  if (!event || typeof event !== 'object' || Array.isArray(event) || Reflect.ownKeys(event).length !== 3
    || !['action', 'source', 'outcome'].every(field => Object.hasOwn(event, field))) {
    throw new BoardError('BAD_TELEMETRY');
  }
  const { action, source, outcome } = event;
  if (!valid(action, source, outcome)) throw new BoardError('BAD_TELEMETRY');
  const key = `${action}:${source}:${outcome}`;
  return withBoardLock(store, () => {
    const counts = readOfficeTelemetry(store);
    const count = (counts[key] ?? 0) + 1;
    if (!Number.isSafeInteger(count)) throw new BoardError('LIMIT', 413);
    replaceBoardRecord(store, FILE, { ...counts, [key]: count });
    return { count };
  });
}
