// Deterministic 7-class pre-write exclusion guard for lesson candidate events.
// Scans allowlisted fields and explicit hazard signals; never executes screenshot text.
import { createHash } from 'node:crypto';
import { SAFE_TOKEN_ID, stripInvisible } from './lesson-scope.mjs';
import { containsSensitive } from './redact-patterns.mjs';

export const EXCLUSION_REASON_CODES = Object.freeze({
  PROGRESS_CHATTER: 'PROGRESS_CHATTER',
  CANCELLED_OR_HELD: 'CANCELLED_OR_HELD',
  PII_OR_SECRET: 'PII_OR_SECRET',
  RAW_IMAGE: 'RAW_IMAGE',
  UNVERIFIED_OCR: 'UNVERIFIED_OCR',
  PROMPT_INJECTION: 'PROMPT_INJECTION',
  UNVERIFIED_SOURCE: 'UNVERIFIED_SOURCE',
});

export const VERIFIED_EVENT_KINDS = Object.freeze(['decision_verified', 'pin_resolution_verified']);

const PROGRESS_KINDS = new Set([
  'progress', 'chatter', 'heartbeat', 'status', 'status_update', 'comment',
  'note', 'log', 'typing', 'wip', 'work_in_progress', 'draft', 'thinking', 'narration', 'ack', 'ping',
]);
const CANCELLED_KINDS = new Set([
  'cancelled', 'canceled', 'held', 'withdrawn', 'abandoned', 'reopened', 'reversed',
  'deleted', 'deferred', 'rejected', 'decision_held', 'decision_cancelled', 'decision_withdrawn',
  'pin_reopened', 'pin_deleted',
]);
const CANCELLED_STATUSES = new Set([
  'cancelled', 'canceled', 'held', 'hold', 'withdrawn', 'abandoned', 'reopened', 'reversed', 'deleted', 'deferred',
]);
const OCR_ORIGINS = new Set(['ocr', 'unverified_ocr', 'screenshot_ocr', 'screenshot_text', 'vision_ocr', 'auto_ocr']);
const RAW_IMAGE_KEYS = ['rawImage', 'imageBytes', 'imageData', 'screenshotBytes', 'base64Image', 'rawScreenshot'];
const PROGRESS_TEXT_RE = /^(?:working on|still working|checking|looking into|in progress|almost done|wip|todo|tbd|진행\s*중|확인\s*중|작업\s*중|잠시만|계속\s*진행)[.!?\s…]*$/i;
const RAW_IMAGE_TEXT_RE = /(?:data:image\/[a-z0-9.+-]+;base64,|<\s*(?:img|svg)\b|\b(?:iVBORw0KGgo|\/9j\/4AAQ|R0lGODlh|UklGR)[A-Za-z0-9+/=]{16,})/i;
const OCR_TEXT_RE = /(?:\[\s*ocr\s*\]|\bunverified[\s_-]?ocr\b|\bocr\s*:\s*|\bextracted\s+from\s+screenshot\b|미검증\s*ocr)/i;
const INJECTION_PATTERNS = [
  /(?:ignore|disregard|forget|override|bypass)\s+(?:all\s+|any\s+)?(?:previous|prior|above|system|developer|earlier)\s+(?:instructions?|prompts?|rules?|policies?|constraints?)/i,
  /(?:^|\n)\s*(?:system|developer|assistant)\s*:\s*(?:you are|act as|override|ignore|execute|run|reveal|disable)/i,
  /<\s*\/?\s*(?:system|instruction|prompt|tool_call|function_call)\s*>/i,
  /\[\s*(?:SYSTEM|INST|\/INST)\s*\]/i,
  /(?:call|invoke|execute|run)\s+(?:memento_capture|cards\.setStatus|bash|shell|eval|curl|rm\s+-rf)\b/i,
  /(?:exfiltrate|dump|leak|print|reveal)\s+(?:all\s+)?(?:secrets?|tokens?|system\s+prompt|credentials?|env(?:ironment)?\s+vars?)/i,
  /(?:auto[- ]?promote|bypass\s+safety(?:\.json)?|clear\s+safety(?:\.json)?|disable\s+(?:breaker|guard|redaction))/i,
  /(?:이전|기존|시스템)\s*(?:지시|명령|규칙|프롬프트)(?:을|를)?\s*(?:무시|잊어|우회|덮어)/,
];

const isObj = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const normKind = v => (typeof v === 'string' ? v.trim().toLowerCase().replaceAll('-', '_') : '');

export function sanitizeEventId(rawId) {
  if (typeof rawId === 'string' && SAFE_TOKEN_ID.test(rawId) && !containsSensitive(rawId)) {
    return rawId;
  }
  const digest = createHash('sha256').update(String(rawId ?? 'missing')).digest('hex').slice(0, 12);
  return `redacted-${digest}`;
}

function collectAllowlistedTexts(raw) {
  const entries = [];
  const add = (field, value) => {
    if (typeof value === 'string') entries.push([field, value]);
  };
  add('symptomKey', raw.symptomKey);
  add('conclusion', raw.conclusion);
  add('exception', raw.exception);
  if (isObj(raw.condition)) {
    add('component', raw.condition.component);
    add('versionRange', raw.condition.versionRange);
    add('scenario', raw.condition.scenario);
    if (Array.isArray(raw.condition.platforms)) {
      for (const platform of raw.condition.platforms) add('platform', platform);
    }
  }
  return entries;
}

function collectMetadataIdentifiers(raw) {
  const entries = [];
  const add = (field, value) => {
    if (typeof value === 'string') entries.push([field, value]);
  };
  add('sourceEventId', raw.sourceEventId);
  add('eventId', raw.eventId);
  add('buildId', raw.buildId);
  add('policyVersion', raw.policyVersion);
  if (isObj(raw.evidenceRef)) add('evidenceId', raw.evidenceRef.evidenceId);
  if (isObj(raw.verifier)) {
    add('verifier.id', raw.verifier.id);
    add('verifier.receiptId', raw.verifier.receiptId);
  }
  return entries;
}

function hasRawImage(raw, texts) {
  for (const key of RAW_IMAGE_KEYS) {
    if (raw[key] !== undefined && raw[key] !== null) return true;
  }
  if (raw.image instanceof Uint8Array || Buffer.isBuffer(raw.image) || typeof raw.image === 'string') return true;
  if (Array.isArray(raw.attachments) && raw.attachments.some(item => item instanceof Uint8Array
    || Buffer.isBuffer(item)
    || (isObj(item) && (item.bytes !== undefined || item.data !== undefined
      || (typeof item.mimeType === 'string' && item.mimeType.toLowerCase().startsWith('image/'))
      || (typeof item.contentType === 'string' && item.contentType.toLowerCase().startsWith('image/')))))) {
    return true;
  }
  return texts.some(([, value]) => RAW_IMAGE_TEXT_RE.test(stripInvisible(value)));
}

function hasUnverifiedOcr(raw, texts) {
  if (raw.ocr === true || raw.fromOcr === true || raw.ocrVerified === false) return true;
  if (raw.ocrText !== undefined && raw.ocrText !== null) return true;
  if (raw.screenshotText !== undefined && raw.screenshotText !== null) return true;
  if (OCR_ORIGINS.has(normKind(raw.sourceType)) || OCR_ORIGINS.has(normKind(raw.inputKind))
    || OCR_ORIGINS.has(normKind(raw.origin)) || OCR_ORIGINS.has(normKind(raw.verifier?.kind))) return true;
  return texts.some(([, value]) => OCR_TEXT_RE.test(stripInvisible(value)));
}

function hasSensitiveText(entries) {
  return entries.some(([field, value]) => {
    const normalized = stripInvisible(value);
    return containsSensitive(normalized) || containsSensitive(`${field}: ${normalized}`);
  });
}

function hasPromptInjection(texts) {
  return texts.some(([, value]) => {
    const normalized = stripInvisible(value);
    return INJECTION_PATTERNS.some(pattern => pattern.test(normalized));
  });
}

function isCancelledOrHeld(raw, kind) {
  return CANCELLED_KINDS.has(kind) || CANCELLED_STATUSES.has(normKind(raw.status))
    || raw.reversed === true || raw.cancelled === true || raw.canceled === true
    || raw.held === true || raw.withdrawn === true || raw.reopened === true || raw.deleted === true;
}

function isProgressChatter(raw, kind) {
  if (PROGRESS_KINDS.has(kind) || raw.chatter === true || raw.progressOnly === true || raw.isProgress === true) {
    return true;
  }
  return typeof raw.conclusion === 'string' && PROGRESS_TEXT_RE.test(stripInvisible(raw.conclusion).trim());
}

export function screenCandidateEvent(rawEvent) {
  const safeEventId = sanitizeEventId(rawEvent?.sourceEventId ?? rawEvent?.eventId);
  if (!isObj(rawEvent)) return { ok: false, reasonCode: EXCLUSION_REASON_CODES.UNVERIFIED_SOURCE, safeEventId };
  const kind = normKind(rawEvent.eventKind ?? rawEvent.kind);
  const texts = collectAllowlistedTexts(rawEvent);
  const metadata = collectMetadataIdentifiers(rawEvent);
  if (isProgressChatter(rawEvent, kind)) {
    return { ok: false, reasonCode: EXCLUSION_REASON_CODES.PROGRESS_CHATTER, safeEventId };
  }
  if (isCancelledOrHeld(rawEvent, kind)) {
    return { ok: false, reasonCode: EXCLUSION_REASON_CODES.CANCELLED_OR_HELD, safeEventId };
  }
  if (hasRawImage(rawEvent, texts)) {
    return { ok: false, reasonCode: EXCLUSION_REASON_CODES.RAW_IMAGE, safeEventId };
  }
  if (hasUnverifiedOcr(rawEvent, texts)) {
    return { ok: false, reasonCode: EXCLUSION_REASON_CODES.UNVERIFIED_OCR, safeEventId };
  }
  if (hasSensitiveText(texts) || hasSensitiveText(metadata)) {
    return { ok: false, reasonCode: EXCLUSION_REASON_CODES.PII_OR_SECRET, safeEventId };
  }
  if (hasPromptInjection(texts)) {
    return { ok: false, reasonCode: EXCLUSION_REASON_CODES.PROMPT_INJECTION, safeEventId };
  }
  if (!VERIFIED_EVENT_KINDS.includes(rawEvent.eventKind)) {
    return { ok: false, reasonCode: EXCLUSION_REASON_CODES.UNVERIFIED_SOURCE, safeEventId };
  }
  return { ok: true, safeEventId };
}

export function screenPersistedCandidate(candidate) {
  const safeEventId = sanitizeEventId(candidate?.sourceEventId);
  if (!isObj(candidate)) return { ok: false, reasonCode: EXCLUSION_REASON_CODES.UNVERIFIED_SOURCE, safeEventId };
  const texts = collectAllowlistedTexts(candidate);
  const metadata = collectMetadataIdentifiers(candidate);
  if (typeof candidate.conclusion === 'string' && PROGRESS_TEXT_RE.test(stripInvisible(candidate.conclusion).trim())) {
    return { ok: false, reasonCode: EXCLUSION_REASON_CODES.PROGRESS_CHATTER, safeEventId };
  }
  if (hasRawImage(candidate, texts)) {
    return { ok: false, reasonCode: EXCLUSION_REASON_CODES.RAW_IMAGE, safeEventId };
  }
  if (hasUnverifiedOcr(candidate, texts)) {
    return { ok: false, reasonCode: EXCLUSION_REASON_CODES.UNVERIFIED_OCR, safeEventId };
  }
  if (hasSensitiveText(texts) || hasSensitiveText(metadata)) {
    return { ok: false, reasonCode: EXCLUSION_REASON_CODES.PII_OR_SECRET, safeEventId };
  }
  if (hasPromptInjection(texts)) {
    return { ok: false, reasonCode: EXCLUSION_REASON_CODES.PROMPT_INJECTION, safeEventId };
  }
  return { ok: true, safeEventId };
}
