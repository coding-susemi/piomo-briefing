// Lesson candidate schema parsing, single-claim hashing, and scope-overlap checks.
import { createHash, randomUUID } from 'node:crypto';
import { BoardError, PROJECT_ID, SESSION_ID, UUID, requireId } from './board-ledger.mjs';

export const LESSON_CANDIDATE_SCHEMA = 'briefing.lesson-candidate/1';
export const CANDIDATE_STATES = Object.freeze([
  'candidate', 'conflict', 'prepared', 'card_written', 'link_written', 'verified', 'retracted', 'superseded',
]);
export const VERIFIER_KINDS = Object.freeze(['human', 'owner', 'session', 'board_verifier']);
export const HEX_64 = /^[0-9a-f]{64}$/;
export const SAFE_TOKEN_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

const STATE_SET = new Set(CANDIDATE_STATES);
const VERIFIER_KIND_SET = new Set(VERIFIER_KINDS);
const MULTI_CLAIM_RE = /\r?\n\s*(?:[-*•]|\d+[.)])\s+/;
const isObj = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const positiveInt = n => Number.isSafeInteger(n) && n > 0;
export const stripInvisible = s => s.normalize('NFKC').replace(/[\u200B-\u200D\uFEFF]/g, '');
export const cleanText = s => stripInvisible(s).trim().replace(/\s+/gu, ' ');
export const normKey = s => cleanText(s).toLowerCase();

function requireText(value, maxLen, code = 'BAD_CANDIDATE') {
  if (typeof value !== 'string' || !value.isWellFormed()) throw new BoardError(code);
  const trimmed = cleanText(value);
  if (!trimmed || [...trimmed].length > maxLen) throw new BoardError(code);
  return trimmed;
}

export function extractAllowlistedClaim(raw) {
  if (raw.claims !== undefined && (!Array.isArray(raw.claims) || raw.claims.length !== 1)) {
    throw new BoardError('SINGLE_CLAIM_REQUIRED');
  }
  if (typeof raw.conclusion !== 'string' || MULTI_CLAIM_RE.test(raw.conclusion) || /\r?\n/.test(raw.conclusion.trim())) {
    throw new BoardError('SINGLE_CLAIM_REQUIRED');
  }
  if (typeof raw.projectId !== 'string' || !PROJECT_ID.test(raw.projectId)) throw new BoardError('BAD_ID');
  if (!isObj(raw.condition) || !Array.isArray(raw.condition.platforms)
    || raw.condition.platforms.length < 1 || raw.condition.platforms.length > 16) {
    throw new BoardError('BAD_CONDITION');
  }
  const platforms = [...new Set(raw.condition.platforms.map(p => requireText(p, 64, 'BAD_CONDITION')))].sort();
  if (platforms.length !== raw.condition.platforms.length
    || new Set(platforms.map(normKey)).size !== platforms.length) throw new BoardError('BAD_CONDITION');
  return {
    projectId: raw.projectId,
    symptomKey: requireText(raw.symptomKey, 128),
    condition: {
      component: requireText(raw.condition.component, 128, 'BAD_CONDITION'),
      platforms,
      versionRange: requireText(raw.condition.versionRange, 64, 'BAD_CONDITION'),
      scenario: requireText(raw.condition.scenario, 240, 'BAD_CONDITION'),
    },
    conclusion: requireText(raw.conclusion, 500),
    exception: raw.exception == null ? null : requireText(raw.exception, 300),
  };
}

export function computeClaimHash(claim) {
  const tuple = [
    claim.projectId,
    normKey(claim.symptomKey),
    {
      component: normKey(claim.condition.component),
      platforms: [...claim.condition.platforms].map(normKey).sort(),
      versionRange: normKey(claim.condition.versionRange),
      scenario: normKey(claim.condition.scenario),
    },
    normKey(claim.conclusion),
    claim.exception === null ? null : normKey(claim.exception),
  ];
  return createHash('sha256').update(JSON.stringify(tuple)).digest('hex');
}

export function parseEvidenceRef(raw) {
  if (!isObj(raw)) return null;
  const reportId = raw.reportId == null ? null : raw.reportId;
  const pinId = raw.pinId == null ? null : raw.pinId;
  const decisionRef = raw.decisionRef == null ? null : raw.decisionRef;
  if ((reportId !== null && (typeof reportId !== 'string' || !UUID.test(reportId)))
    || (pinId !== null && (typeof pinId !== 'string' || !UUID.test(pinId)))
    || (decisionRef !== null && (typeof decisionRef !== 'string' || !UUID.test(decisionRef)))
    || typeof raw.evidenceId !== 'string' || !SAFE_TOKEN_ID.test(raw.evidenceId)
    || typeof raw.contentHash !== 'string' || !HEX_64.test(raw.contentHash)) return null;
  return { reportId, pinId, decisionRef, evidenceId: raw.evidenceId, contentHash: raw.contentHash };
}

export function parseVerifier(raw) {
  if (!isObj(raw)) return null;
  if (typeof raw.id !== 'string' || !SESSION_ID.test(raw.id)
    || !VERIFIER_KIND_SET.has(raw.kind) || !Number.isSafeInteger(raw.verifiedAt)
    || typeof raw.receiptId !== 'string' || !SAFE_TOKEN_ID.test(raw.receiptId)) return null;
  return { id: raw.id, kind: raw.kind, verifiedAt: raw.verifiedAt, receiptId: raw.receiptId };
}

export function parseCandidateEnvelope(rawEvent) {
  if (!isObj(rawEvent) || typeof rawEvent.projectId !== 'string' || !PROJECT_ID.test(rawEvent.projectId)) return null;
  const evidenceRef = parseEvidenceRef(rawEvent.evidenceRef);
  const rev = positiveInt(rawEvent.rev) ? rawEvent.rev : null;
  const hasBuildId = rawEvent.buildId !== undefined;
  const buildId = rawEvent.buildId == null ? null
    : (typeof rawEvent.buildId === 'string' && SESSION_ID.test(rawEvent.buildId) ? rawEvent.buildId : undefined);
  const expiresAt = rawEvent.expiresAt == null ? null
    : (Number.isSafeInteger(rawEvent.expiresAt) ? rawEvent.expiresAt : undefined);
  const claimedVerifier = rawEvent.verifier === undefined ? null : parseVerifier(rawEvent.verifier);
  const claimedSourceEventId = rawEvent.sourceEventId === undefined ? null
    : (typeof rawEvent.sourceEventId === 'string' && SAFE_TOKEN_ID.test(rawEvent.sourceEventId)
      ? rawEvent.sourceEventId : undefined);
  if (!evidenceRef || !rev || buildId === undefined || expiresAt === undefined
    || (rawEvent.verifier !== undefined && !claimedVerifier)
    || claimedSourceEventId === undefined) return null;
  const hasClaimInput = rawEvent.symptomKey !== undefined || rawEvent.condition !== undefined
    || rawEvent.conclusion !== undefined || rawEvent.exception !== undefined || rawEvent.claims !== undefined;
  const claimedClaim = hasClaimInput ? extractAllowlistedClaim(rawEvent) : null;
  const candidateId = rawEvent.candidateId === undefined ? randomUUID() : requireId(rawEvent.candidateId, UUID);
  const supersedesId = rawEvent.supersedesId == null ? null : requireId(rawEvent.supersedesId, UUID);
  const policyVersion = rawEvent.policyVersion === undefined ? '1' : requireId(rawEvent.policyVersion, SESSION_ID);
  return {
    projectId: rawEvent.projectId, evidenceRef, rev, buildId, hasBuildId, expiresAt,
    candidateId, supersedesId, policyVersion, claimedVerifier, claimedSourceEventId, claimedClaim,
  };
}

export function buildBaseCandidate(envelope, verified) {
  if (!isObj(envelope) || !isObj(verified) || !isObj(verified.claim)) return null;
  const evidenceRef = parseEvidenceRef(verified.evidenceRef);
  const verifier = parseVerifier(verified.verifier);
  const sourceEventId = typeof verified.sourceEventId === 'string' && SAFE_TOKEN_ID.test(verified.sourceEventId)
    ? verified.sourceEventId : null;
  const rev = positiveInt(verified.rev) ? verified.rev : null;
  const buildId = verified.buildId == null ? null
    : (typeof verified.buildId === 'string' && SESSION_ID.test(verified.buildId) ? verified.buildId : undefined);
  if (!evidenceRef || !verifier || !sourceEventId || !rev || buildId === undefined) return null;
  const claim = extractAllowlistedClaim(verified.claim);
  const claimHash = computeClaimHash(claim);
  if (claim.projectId !== envelope.projectId || verified.claimHash !== claimHash) return null;
  return {
    schema: LESSON_CANDIDATE_SCHEMA, candidateId: envelope.candidateId, revision: 1, ...claim,
    evidenceRef, rev, buildId, verifier, expiresAt: envelope.expiresAt,
    supersedesId: envelope.supersedesId, policyVersion: envelope.policyVersion,
    sourceEventId, claimHash, state: 'candidate',
  };
}

export function validateStoredCandidate(record, expectedId) {
  if (!isObj(record) || Object.keys(record).length !== 18 || record.schema !== LESSON_CANDIDATE_SCHEMA
    || record.candidateId !== expectedId || !positiveInt(record.revision) || !positiveInt(record.rev)
    || !STATE_SET.has(record.state)
    || (record.buildId !== null && (typeof record.buildId !== 'string' || !SESSION_ID.test(record.buildId)))
    || (record.expiresAt !== null && !Number.isSafeInteger(record.expiresAt))
    || (record.supersedesId !== null && (typeof record.supersedesId !== 'string' || !UUID.test(record.supersedesId)))
    || typeof record.policyVersion !== 'string' || !SESSION_ID.test(record.policyVersion)
    || typeof record.sourceEventId !== 'string' || !SAFE_TOKEN_ID.test(record.sourceEventId)
    || typeof record.claimHash !== 'string' || !HEX_64.test(record.claimHash)) throw new BoardError('IO_ERROR', 500);
  const evidenceRef = parseEvidenceRef(record.evidenceRef);
  const verifier = parseVerifier(record.verifier);
  if (!evidenceRef || !verifier || Object.keys(record.evidenceRef).length !== 5 || Object.keys(record.verifier).length !== 4
    || !isObj(record.condition) || Object.keys(record.condition).length !== 4) throw new BoardError('IO_ERROR', 500);
  try {
    if (computeClaimHash(extractAllowlistedClaim(record)) !== record.claimHash) throw new BoardError('IO_ERROR', 500);
  } catch (err) {
    if (err instanceof BoardError) throw new BoardError('IO_ERROR', 500);
    throw err;
  }
  return record;
}

const compareSemver = (a, b) => (a[0] - b[0]) || (a[1] - b[1]) || (a[2] - b[2]);
const boundsDisjoint = (hi, lo) => Boolean(hi && lo && (compareSemver(hi.v, lo.v) < 0
  || (compareSemver(hi.v, lo.v) === 0 && !(hi.inc && lo.inc))));

function parseVersionInterval(range) {
  const text = normKey(range);
  if (text === '*' || text === 'all') return { wildcard: true };
  const exact = /^v?(\d+)\.(\d+)\.(\d+)$/.exec(text);
  if (exact) { const v = exact.slice(1).map(Number); return { low: { v, inc: true }, high: { v, inc: true } }; }
  const wild = /^v?(\d+)(?:\.(\d+))?\.(?:x|\*)$/.exec(text);
  if (wild) {
    const maj = Number(wild[1]);
    return wild[2] === undefined
      ? { low: { v: [maj, 0, 0], inc: true }, high: { v: [maj + 1, 0, 0], inc: false } }
      : { low: { v: [maj, Number(wild[2]), 0], inc: true }, high: { v: [maj, Number(wild[2]) + 1, 0], inc: false } };
  }
  const shorthand = /^([~^])(\d+)\.(\d+)\.(\d+)$/.exec(text);
  if (shorthand) {
    const [, op, a, b, c] = shorthand;
    const [maj, min, pat] = [Number(a), Number(b), Number(c)];
    const upper = op === '~' ? [maj, min + 1, 0]
      : maj > 0 ? [maj + 1, 0, 0] : min > 0 ? [0, min + 1, 0] : [0, 0, pat + 1];
    return { low: { v: [maj, min, pat], inc: true }, high: { v: upper, inc: false } };
  }
  let low = null, high = null;
  for (const token of text.split(/\s+/)) {
    const m = /^(>=|<=|>|<|=)v?(\d+)\.(\d+)\.(\d+)$/.exec(token);
    if (!m) return null;
    const v = m.slice(2).map(Number);
    const op = m[1];
    if (op === '=' || op === '>=' || op === '>') {
      const bound = { v, inc: op !== '>' };
      if (!low || compareSemver(bound.v, low.v) > 0 || (compareSemver(bound.v, low.v) === 0 && !bound.inc)) low = bound;
    }
    if (op === '=' || op === '<=' || op === '<') {
      const bound = { v, inc: op !== '<' };
      if (!high || compareSemver(bound.v, high.v) < 0 || (compareSemver(bound.v, high.v) === 0 && !bound.inc)) high = bound;
    }
  }
  return boundsDisjoint(high, low) ? { empty: true } : { low, high };
}

function versionRangesOverlap(a, b) {
  const ia = parseVersionInterval(a);
  const ib = parseVersionInterval(b);
  if (ia?.empty || ib?.empty) return false;
  if (ia?.wildcard || ib?.wildcard) return true;
  if (!ia || !ib) return normKey(a) === normKey(b);
  return !boundsDisjoint(ia.high, ib.low) && !boundsDisjoint(ib.high, ia.low);
}

const wildMatch = (a, b) => {
  const [na, nb] = [normKey(a), normKey(b)];
  return na === nb || na === '*' || nb === '*' || na === 'all' || nb === 'all';
};

export function scopesOverlap(a, b) {
  if (!wildMatch(a.component, b.component) || !wildMatch(a.scenario, b.scenario)) return false;
  const pa = a.platforms.map(normKey);
  const pb = new Set(b.platforms.map(normKey));
  const platformMatch = pa.includes('*') || pa.includes('all') || pb.has('*') || pb.has('all')
    || pa.some(p => pb.has(p));
  return platformMatch && versionRangesOverlap(a.versionRange, b.versionRange);
}

export function candidatesContradict(a, b) {
  if (a.projectId !== b.projectId || normKey(a.symptomKey) !== normKey(b.symptomKey)) return false;
  if (!scopesOverlap(a.condition, b.condition)) return false;
  const sameConclusion = normKey(a.conclusion) === normKey(b.conclusion);
  const sameException = (a.exception === null ? null : normKey(a.exception))
    === (b.exception === null ? null : normKey(b.exception));
  return !(sameConclusion && sameException);
}
