// Read-only Memento board observation, handoffId card correlation, and owner capture packet builder.
// Never invokes api.handle(), cards.setStatus, or memento_capture.
import { BoardError } from './board-ledger.mjs';
import { isSafeCardId, requireSafeCardId } from './lesson-ledger-guard.mjs';
import { HANDOFF_ID_RE } from './lesson-links.mjs';
import { getMementoApi } from './memento-bridge.mjs';

export const HANDOFF_PACKET_SCHEMA = 'briefing.memento-capture-handoff/1';
const MEMENTO_KEY = Symbol.for('omo.memento.api.v1');
const HANDOFF_INLINE_RE = /(?<![A-Za-z0-9_-])lho_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}(?![A-Za-z0-9_-])/;
const isObj = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const positiveInt = n => Number.isSafeInteger(n) && n > 0;

function resolveMemento(deps) {
  if (deps?.mementoApi !== undefined) return getMementoApi({ [MEMENTO_KEY]: deps.mementoApi });
  return getMementoApi(deps?.host);
}

export async function observeMementoState(deps = {}) {
  const resolved = resolveMemento(deps);
  if (!resolved.ok) {
    return Object.freeze({
      ok: false, available: false, disconnected: false, code: resolved.code, state: null, cards: Object.freeze([]),
    });
  }
  try {
    const state = await resolved.value.state();
    if (!isObj(state) || state.schema !== 'memento.board-state.v1' || state.ok === false || !Array.isArray(state.cards)) {
      return Object.freeze({
        ok: false, available: false, disconnected: true, code: 'MEMENTO_UNAVAILABLE', state: null, cards: Object.freeze([]),
      });
    }
    return Object.freeze({ ok: true, available: true, disconnected: false, code: 'OK', state, cards: state.cards });
  } catch (err) {
    if (!(err instanceof Error)) throw err;
    return Object.freeze({
      ok: false, available: false, disconnected: true, code: 'MEMENTO_UNAVAILABLE', state: null, cards: Object.freeze([]),
    });
  }
}

export function cardHandoffToken(card) {
  if (!isObj(card) || card.unreadable) return null;
  if (typeof card.handoffId === 'string' && HANDOFF_ID_RE.test(card.handoffId)) return card.handoffId;
  if (isObj(card.meta) && typeof card.meta.handoffId === 'string' && HANDOFF_ID_RE.test(card.meta.handoffId)) {
    return card.meta.handoffId;
  }
  if (typeof card.sourceRef === 'string') {
    const stripped = card.sourceRef.startsWith('lesson-handoff:') ? card.sourceRef.slice(15) : card.sourceRef;
    if (HANDOFF_ID_RE.test(stripped)) return stripped;
  }
  const notes = typeof card.notes === 'string' ? card.notes : '';
  const original = typeof card.original === 'string' ? card.original : '';
  const match = HANDOFF_INLINE_RE.exec(`${notes}\n${original}`);
  return match ? match[0] : null;
}

export function correlateObservedCard(cards, target) {
  const { handoffId, cardId, cardRev } = target;
  if (cardRev !== undefined && !positiveInt(cardRev)) throw new BoardError('BAD_REVISION');
  if (cardId !== undefined) {
    const id = requireSafeCardId(cardId);
    const card = cards.find(c => isObj(c) && !c.unreadable && c.id === id);
    if (!card || !positiveInt(card.rev)) return { ok: false, code: 'CARD_NOT_OBSERVED' };
    if (cardRev !== undefined && card.rev !== cardRev) {
      return { ok: false, code: 'CARD_REV_MISMATCH', expectedRev: cardRev, observedRev: card.rev };
    }
    const token = cardHandoffToken(card);
    if (token !== null && token !== handoffId) return { ok: false, code: 'HANDOFF_MISMATCH' };
    return { ok: true, card };
  }
  const hits = cards.filter(c => isObj(c) && !c.unreadable && isSafeCardId(c.id)
    && positiveInt(c.rev) && cardHandoffToken(c) === handoffId);
  if (hits.length === 0) return { ok: false, code: 'PRE_RESPONSE_DISCONNECT' };
  if (hits.length > 1) return { ok: false, code: 'AMBIGUOUS_HANDOFF_MATCH' };
  if (cardRev !== undefined && hits[0].rev !== cardRev) {
    return { ok: false, code: 'CARD_REV_MISMATCH', expectedRev: cardRev, observedRev: hits[0].rev };
  }
  return { ok: true, card: hits[0] };
}

export function buildCapturePacket(candidate, handoff) {
  const { handoffId, path, ownerSessionId } = handoff;
  const payload = Object.freeze({
    title: `[Lesson] ${candidate.symptomKey}`,
    description: candidate.conclusion,
    source: 'briefing-lesson',
    sourceRef: `lesson-handoff:${handoffId}`,
    handoffId,
    notes: [
      `handoffId=${handoffId}`,
      `route=${path}`,
      `projectId=${candidate.projectId}`,
      `symptomKey=${candidate.symptomKey}`,
      `condition=${JSON.stringify(candidate.condition)}`,
      `exception=${candidate.exception ?? 'none'}`,
    ].join('\n'),
  });
  return Object.freeze({
    schema: HANDOFF_PACKET_SCHEMA,
    tool: 'memento_capture',
    autoExecute: false,
    ownerOnly: true,
    ownerSessionId,
    handoffId,
    candidateId: candidate.candidateId,
    projectId: candidate.projectId,
    sourceRef: path,
    payload,
    copyText: JSON.stringify({ tool: 'memento_capture', handoffId, payload }),
  });
}
