// Vendored from the signature classes in memento-atlas/scripts/build-index.mjs.
// No global regex state: both publication and Lesson admission scan the same text.
const patterns = [
  ['private-key', /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----/i],
  ['api-key', /\b(?:github_pat_|gh[pousr]_|hf_|npm_|pypi-|AIza|xox[baprs]-|sk[-_]|glpat-|gsk_|dck_|sentrya[ikt]_)[\w-]{12,}/i],
  ['aws', /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/],
  ['jwt', /\beyJ[\w-]+\.eyJ[\w-]+\.[\w-]+/],
  ['discord', /(?:^|[^\w-])(?:mfa\.[\w-]{20,}|[\w-]{20,}\.[\w-]{6}\.[\w-]{20,})/],
  ['authorization', /\b(?:(?i:authorization)\s*:\s*(?i:bearer|basic|bot)\s+\S+|(?i:bearer|basic|bot)[ \t]+(?=[\w.~+/=-]{6,})(?:[A-Za-z]*(?:[\d_~+/=-]|\.[\w.])|(?=[A-Za-z]{10,})[A-Za-z]*[a-z][A-Z]))/],
  ['webhook', /(?:\/mcp-|\/api(?:\/v\d+)?\/webhooks\/\d+\/|hooks\.slack\.com\/services\/)[\w-]+/i],
  ['query-token', /[?&](?:access_token|api_key|key|token|secret|sig|signature|auth|code)=[^\s&#]+/i],
  ['secret', /(?:^|[^\w.-])(?:[\w.-]{0,96}(?:token|secret|password|passwd|passphrase|(?:api|access|private|client)[_-]?key|cookie|authorization|credential)|비밀번호|비밀값|인증\s*토큰)["'`]?\s*(?:=(?!=|>)|:)\s*["'`]?[^\s"'`]/i],
  ['opaque-token', /\b[a-f0-9]{32,}\b/i],
  ['email', /[\w.+%-]{1,128}@[\w.-]+\.[a-z]{2,}/i],
  ['phone', /(?<![\w-])(?:\+?\d{1,3}[-. ]?)?\(?\d{2,4}\)?[-. ]?\d{3,4}[-. ]?\d{4}(?![\w-])/],
  ['path', /(?:file:\/\/|\b[A-Za-z]:[\\/]|\\\\[^\\\s]+\\|(?:^|[\s"'`(=:[>])(?:\/|(?:~|\.\.?)[\\/])[^\s/])/i],
  ['ip', /(?:\b(?:\d{1,3}\.){3}\d{1,3}\b|(?<![\w:])(?:[\da-f]{1,4}:){7}[\da-f]{1,4}\b|(?<![\w:])(?=[\da-f]|::[\da-f])[\da-f:]{0,35}::[\da-f:]{0,35}(?![\w:]))/i],
  ['credentials', /\b[a-z][a-z0-9+.-]{0,31}:\/\/[^/\s@]+@/i],
  ['internal-url', /(?:https?|wss?):\/\/(?:localhost\b|[\w.-]+\.(?:local|internal|lan|corp)\b|[\w-]+(?=[:/?#\s]|$))/i],
];

const normalize = text => text.normalize('NFKC').replace(/[\u200B-\u200D\uFEFF]/g, '');

export function matchSensitiveKinds(text) {
  const value = normalize(text);
  return patterns.filter(([, pattern]) => pattern.test(value)).map(([kind]) => kind);
}

export function containsSensitive(text) {
  const value = normalize(text);
  return patterns.some(([, pattern]) => pattern.test(value));
}

// Redact the whole input, not just the matched prefix (e.g. multiline PEM,
// quoted paths with spaces or an overlapping credential and assigned secret).
export function redactText(text) {
  return containsSensitive(text) ? '[REDACTED]' : text;
}
