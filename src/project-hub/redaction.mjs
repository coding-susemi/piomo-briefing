// Two-tier privacy and secret boundary for project-hub:
// Tier 1 fails closed on local secret writes while preserving 40-char git SHAs.
// Tier 2 strips local paths, PII, internal IDs, and secrets, then runs fail-closed leak scanning.
import { createHash } from 'node:crypto';
import { hostname, userInfo } from 'node:os';
import { matchSensitiveKinds } from '../redact-patterns.mjs';

const TIER1_SECRET_KINDS = new Set([
  'private-key', 'api-key', 'aws', 'jwt', 'discord',
  'authorization', 'webhook', 'query-token', 'secret', 'credentials',
]);

// Mirror MA/portal/guard/leak-scanner.mjs rules without introducing external dependencies to PB.
const EXTERNAL_RULES = Object.freeze([
  ['private-key', /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----/i],
  ['provider', /\b(?:github_pat_|gh[pousr]_|hf_|npm_|pypi-|xox[baprs]-|sk[-_]|glpat-|gsk_|dck_|sentrya[ikt]_)\w[-\w]{15,}/i],
  ['google-key', /\bAIza\w[-\w]{15,}/i],
  ['aws-key', /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/],
  ['jwt', /\beyJ[\w-]{6,}\.eyJ[\w-]{6,}\.[\w-]{8,}\b/],
  ['signed-token', /(?:^|[^\w-])[\w-]{20,}\.[\w-]{6}\.[\w-]{24,}(?![\w-])/],
  ['auth-header', /\b(?:Bearer|Basic|Bot)[ \t]+[A-Za-z0-9._~+/-]{12,}={0,2}/i],
  ['url-userinfo', /(?<![a-z])[a-z][a-z0-9+.-]*:\/\/[^/\s:@]+:[^/\s@]+@/i],
  ['endpoint', /(?:\/mcp-|\/api\/webhooks\/\d+\/)[\w-]{10,}/i],
  ['query-credential', /[?&](?:access_token|api_key|token|secret|sig|signature)=[\w%.-]{8,}/i],
  ['internal-id', /(?:discord_\w+|source_ref|discord:\d+|session:[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12})/i],
  ['notebook-id', /[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}/i],
  ['notebook-link', /notebook(?:lm)?\.google\.com\b/i],
  ['snowflake', /(?<!\d)\d{17,20}(?!\d)/],
  ['local-path', /(?:\b[a-z]:[\\/](?!\/)|\\\\[^\\/\s]+\\[^\\/\s]+|\/(?:Users|home|mnt)\/|file:\/\/)/i],
  ['email', /[a-z\d.!#$%&'*+/=?^_`{|}~-]{1,64}@[a-z\d-]+(?:\.[a-z\d-]+)+/i],
  ['phone', /(?<![\w\d])(?:\+\d{1,3}[ .-]?)?(?:\(\d{2,4}\)[ .-]?|\d{2,4}[ .-])\d{3,4}[ .-]\d{4}(?!\w)|(?<![\w\d])(?:\+\d{10,15}|\d{10,11})(?!\w)/],
  ['opaque-hex', /\b[a-f\d]{32,}\b/i],
]);

const KEY_SOURCE = String.raw`(?:[\w.-]*?(?:token|secret|password|passwd|passphrase|api[_-]?key|access[_-]?key|private[_-]?key|client[_-]?key|cookie|authorization|credential)|비밀번호|비밀값|인증\s*토큰)`;
const SECRET_KEY_RE = new RegExp(`^${KEY_SOURCE}$`, 'iu');
const ASSIGNMENT_RE = new RegExp(String.raw`(?:^|[^\p{L}\d])(${KEY_SOURCE})["'\x60]?[ \t]*(?:=(?!=|>)|:)\s*`, 'giu');
const ASSIGNMENT_STRIP_RE = new RegExp(
  String.raw`(^|[^\p{L}\d])(?:${KEY_SOURCE})["'\x60]?[ \t]*(?:=(?!=|>)|:)\s*(?:"([^"\r\n]+)"|'([^'\r\n]+)'|\x60([^\x60\r\n]+)\x60|([^\s"',\x60<>]+))`,
  'giu',
);
const RHS_RE = /(?:"([^"\r\n]+)"|'([^'\r\n]+)'|`([^`\r\n]+)`|([^\s"',`<>]+))/y;
const PLACEHOLDER_RE = /^(?:0|1|true|false|null|none|undefined|empty|unset|redacted|removed|masked|placeholder|changeme|example|dummy|todo|n\/a|[x*•…-]+|[$][{(\w].*|%)$/i;
const FORBIDDEN_EXTERNAL_KEYS = new Set([
  'source_ref', 'sourceRef', 'private_cwd', 'privateCwd', 'private_cwd_hash', 'privateCwdHash',
  'content_fingerprint', 'contentFingerprint', 'canonical_project_id', 'canonicalProjectId',
  'owner_session_id', 'ownerSessionId',
]);

export class RedactionError extends Error {
  constructor(code, message, details = null) {
    super(message);
    this.name = 'RedactionError';
    this.code = code;
    this.status = 400;
    this.details = details;
  }
}

const normalizeText = (text) => text.normalize('NFKC').replace(/[\u200B-\u200D\u2060\uFEFF]/g, '');
const shortHash = (text) => createHash('sha256').update(String(text)).digest('hex').slice(0, 12);

function* textViews(raw) {
  let text = normalizeText(raw);
  if (text !== raw) yield raw;
  yield text;
  for (let i = 0; i < 2; i++) {
    const next = normalizeText(text.replace(/(?:%[\da-f]{2})+/gi, (run) => {
      try { return decodeURIComponent(run); }
      catch (err) {
        if (!(err instanceof URIError)) throw err;
        return Buffer.from(run.replaceAll('%', ''), 'hex').toString('utf8');
      }
    }));
    if (next === text) break;
    text = next;
    yield text;
  }
}

function escapeRegex(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function findLocalSecretHits(value, path = '$', hits = []) {
  if (typeof value === 'string') {
    for (const view of textViews(value)) {
      for (const kind of matchSensitiveKinds(view)) {
        if (TIER1_SECRET_KINDS.has(kind)) hits.push({ kind, path });
      }
    }
    return hits;
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) findLocalSecretHits(value[i], `${path}[${i}]`, hits);
    return hits;
  }
  if (value && typeof value === 'object') {
    for (const [key, entry] of Object.entries(value)) {
      const nextPath = `${path}.#${shortHash(key)}`;
      findLocalSecretHits(key, `${nextPath}[key]`, hits);
      if ([...textViews(key)].some((view) => SECRET_KEY_RE.test(view))) {
        const scalar = entry === null || ['string', 'number', 'boolean'].includes(typeof entry);
        if (!scalar || (String(entry) && !PLACEHOLDER_RE.test(String(entry)))) {
          hits.push({ kind: 'secret-key', path: nextPath });
        }
      }
      findLocalSecretHits(entry, nextPath, hits);
    }
  }
  return hits;
}

/** Tier 1 local write gate: fails closed on secrets while preserving 40-char git SHAs. */
export function validateLocalPayload(payload) {
  const hits = findLocalSecretHits(payload);
  if (hits.length > 0) {
    const kinds = [...new Set(hits.map((h) => h.kind))];
    throw new RedactionError('ERR_SECRET_REDACTION', `Secret detected in local payload: ${kinds.join(', ')}`, { kinds, count: hits.length });
  }
  return payload;
}

function inspectExternalText(raw, where) {
  const hits = [];
  for (const view of textViews(raw)) {
    for (const [rule, re] of EXTERNAL_RULES) {
      const match = re.exec(view);
      if (match) hits.push({ rule, path: where, redacted: `len:${match[0].length} hash:${shortHash(match[0])}` });
    }
    for (const prefix of view.matchAll(ASSIGNMENT_RE)) {
      RHS_RE.lastIndex = prefix.index + prefix[0].length;
      const m = RHS_RE.exec(view);
      if (!m) continue;
      const rawVal = m[1] ?? m[2] ?? m[3] ?? m[4];
      const val = rawVal.replace(/[;}\])]+$/, '');
      if (!val || PLACEHOLDER_RE.test(val) || (m[4] && !/^[\x21-\x7e]+$/.test(val))) continue;
      hits.push({ rule: 'assigned-secret', path: where, redacted: `len:${val.length} hash:${shortHash(val)}` });
    }
  }
  return hits;
}

/** Scans a projected JSON value against MA/portal/guard/leak-scanner.mjs rules. */
export function scanExternalPayload(value) {
  const hits = [];
  function walk(node, where, key) {
    if (typeof key === 'string' && [...textViews(key)].some((k) => SECRET_KEY_RE.test(k))) {
      const scalar = node === null || ['string', 'number', 'boolean'].includes(typeof node);
      if (!scalar || (String(node) && !PLACEHOLDER_RE.test(String(node)))) {
        hits.push({ rule: 'assigned-secret', path: where, redacted: `len:${scalar ? String(node).length : 0}` });
      }
    }
    if (typeof node === 'string' || (typeof node === 'number' && Number.isFinite(node))) {
      hits.push(...inspectExternalText(String(node), where));
    } else if (Array.isArray(node)) {
      for (let i = 0; i < node.length; i++) walk(node[i], `${where}[${i}]`, i);
    } else if (node && typeof node === 'object') {
      for (const [field, entry] of Object.entries(node)) {
        const nextWhere = `${where}.#${shortHash(field)}`;
        hits.push(...inspectExternalText(field, nextWhere));
        walk(entry, nextWhere, field);
      }
    } else if (node !== null && typeof node !== 'boolean') {
      hits.push({ rule: 'invalid-json', path: where, redacted: 'non-json' });
    }
  }
  walk(value, '$', null);
  return { ok: hits.length === 0, hits };
}

export function assertExternalClean(payload) {
  const verdict = scanExternalPayload(payload);
  if (!verdict.ok) {
    const rules = [...new Set(verdict.hits.map((h) => h.rule))];
    throw new RedactionError('ERR_EXTERNAL_LEAK', `External payload failed leak scan: ${rules.join(', ')}`, { rules, hits: verdict.hits });
  }
  return payload;
}

function buildHostPatterns() {
  const host = hostname();
  const user = (() => {
    try { return userInfo().username; }
    catch (err) {
      if (!(err instanceof Error)) throw err;
      return '';
    }
  })();
  const out = [];
  if (host && host.length >= 3) {
    const h = escapeRegex(host);
    out.push(new RegExp(`(?:https?|wss?):\\/\\/${h}(?::\\d+)?(?:\\/[^\\s"'<>]*)?`, 'gi'));
    out.push(new RegExp(`\\\\${h}\\\\[^\\s"'<>]+`, 'gi'));
    out.push(new RegExp(`\\b[\\w.-]+@${h}\\b`, 'gi'));
  }
  if (user && user.length >= 3) {
    const u = escapeRegex(user);
    out.push(new RegExp(`\\b${u}[\\\\@][\\w.-]+`, 'gi'));
  }
  return out;
}

const HOST_PATTERNS = Object.freeze(buildHostPatterns());

function redactExternalString(raw) {
  let out = normalizeText(raw);
  out = out.replace(/-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----[\s\S]*?(?:-----END (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----|$)/gi, '[REDACTED]');
  out = out.replace(/\b(?:github_pat_|gh[pousr]_|hf_|npm_|pypi-|AIza|xox[baprs]-|sk[-_]|glpat-|gsk_|dck_|sentrya[ikt]_)[\w-]{12,}/gi, '[REDACTED]');
  out = out.replace(/\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g, '[REDACTED]');
  out = out.replace(/\beyJ[\w-]{6,}\.eyJ[\w-]{6,}\.[\w-]{8,}\b/g, '[REDACTED]');
  out = out.replace(/(?:^|[^\w-])(?:mfa\.[\w-]{20,}|[\w-]{20,}\.[\w-]{6}\.[\w-]{20,})/g, ' [REDACTED]');
  out = out.replace(/\b(?:Bearer|Basic|Bot)[ \t]+[A-Za-z0-9._~+/-]{6,}={0,2}/gi, '[REDACTED]');
  out = out.replace(/(?<![a-z])[a-z][a-z0-9+.-]*:\/\/[^/\s@]+@[^\s"'`<>]*/gi, '[REDACTED_URL]');
  out = out.replace(/(?:\/mcp-|\/api(?:\/v\d+)?\/webhooks\/\d+\/|hooks\.slack\.com\/services\/)[\w-]+/gi, '[REDACTED]');
  out = out.replace(/[?&](?:access_token|api_key|key|token|secret|sig|signature|auth|code)=[^\s&#"'`<>]+/gi, '[REDACTED]');
  out = out.replace(ASSIGNMENT_STRIP_RE, (full, lead, q1, q2, q3, bare) => {
    const val = (q1 ?? q2 ?? q3 ?? bare ?? '').replace(/[;}\])]+$/, '');
    return PLACEHOLDER_RE.test(val) ? full : `${lead}[REDACTED]`;
  });
  out = out.replace(/(?:https?|wss?):\/\/(?:localhost\b|[\w.-]+\.(?:local|internal|lan|corp)\b)(?::\d+)?(?:\/[^\s"'`<>]*)?/gi, '[REDACTED_URL]');
  for (const re of HOST_PATTERNS) out = out.replace(re, '[REDACTED_HOST]');
  out = out.replace(/(?:file:\/\/[^\s"'`<>]+|\b[A-Za-z]:[\\/][^\s"'`<>]*|\\\\[^\\/\s]+\\[^\s"'`<>]+|\/(?:Users|home|mnt)\/[^\s"'`<>]+)/gi, '[REDACTED_PATH]');
  out = out.replace(/[a-z\d.!#$%&'*+/=?^_`{|}~-]{1,64}@[a-z\d-]+(?:\.[a-z\d-]+)+/gi, '[REDACTED_EMAIL]');
  out = out.replace(/(?:\b(?:\d{1,3}\.){3}\d{1,3}\b|(?<![\w:])(?:[\da-f]{1,4}:){7}[\da-f]{1,4}\b)/gi, '[REDACTED_IP]');
  out = out.replace(/(?:discord_\w+|source_ref|discord:\d+|session:[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12})/gi, '[REDACTED_ID]');
  out = out.replace(/notebook(?:lm)?\.google\.com[^\s"'`<>]*/gi, '[REDACTED_URL]');
  out = out.replace(/[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}/gi, '[REDACTED_ID]');
  out = out.replace(/(?<!\d)\d{17,20}(?!\d)/g, '[REDACTED_ID]');
  out = out.replace(/(?<![\w\d])(?:\+\d{1,3}[ .-]?)?(?:\(\d{2,4}\)[ .-]?|\d{2,4}[ .-])\d{3,4}[ .-]\d{4}(?!\w)|(?<![\w\d])(?:\+\d{10,15}|\d{10,11})(?!\w)/g, '[REDACTED_PHONE]');
  out = out.replace(/\b[a-f\d]{32,}\b/gi, '[REDACTED_HASH]');
  return out;
}

function sanitizeExternalNode(node) {
  if (node === null || typeof node === 'boolean') return node;
  if (typeof node === 'number') {
    if (!Number.isFinite(node)) return null;
    const text = String(node);
    return inspectExternalText(text, '$').length > 0 ? '[REDACTED_ID]' : node;
  }
  if (typeof node === 'string') return redactExternalString(node);
  if (Array.isArray(node)) return node.map((entry) => sanitizeExternalNode(entry));
  if (typeof node === 'object') {
    const out = {};
    for (const [key, value] of Object.entries(node)) {
      if (FORBIDDEN_EXTERNAL_KEYS.has(key)) continue;
      if ([...textViews(key)].some((view) => SECRET_KEY_RE.test(view))) continue;
      if (inspectExternalText(key, '$').length > 0) continue;
      out[key] = sanitizeExternalNode(value);
    }
    return out;
  }
  return null;
}

/** Tier 2 external projection sanitizer: strips paths/PII/secrets and fails closed on residual leaks. */
export function sanitizeExternalPayload(payload) {
  const sanitized = sanitizeExternalNode(payload);
  assertExternalClean(sanitized);
  return sanitized;
}
