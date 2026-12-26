// Content-anchored inventory extractor shared by scripts/extract-inventory.mjs and
// src/profiles/store.mjs. Locates builtin role lists and strict schema key sets by
// invariant literal signatures so minified identifier renames across OMO releases
// do not lock the profile switcher. Legacy release anchors remain as per-field fallbacks.
import * as nodeFs from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname, join } from 'node:path';

const ID_RE = /^[a-z0-9-]+$/;
const SCHEMA_KEY_RE = /^[A-Za-z0-9_$\[\]-]+$/;
const AGENT_SEEDS = ['explore', 'plan-consultant', 'plan-reviewer'];
const CATEGORY_SEEDS = ['visual-engineering'];
const LANE_SEEDS = ['daily-normal', 'daily-heavy', 'geeky-normal', 'geeky-heavy'];
const ROOT_REQUIRED = ['$schema', '[native]', 'profiles', 'categories', 'agents', 'models', 'model_profiles'];
const NATIVE_REQUIRED = ['provenance', 'categories', 'agents', 'models', 'model_profiles', 'exclude_models'];
const NATIVE_FORBIDDEN = ['$schema', '[native]', '[senpi]', 'profiles'];
const AGENT_ENTRY_REQUIRED = ['description', 'prompt', 'model', 'reasoning', 'variant', 'tools', 'temperature', 'disable'];

const LEGACY = {
  agents: ['var nq=[', 'var NE=[', 'var PE=[', 'var aE=[', 'var F$=[', 'var B$=[', 'var s$=[', 'var iE=[', 'var dC=[', 'var _T=['],
  categories: [',fC=[...[', ',tw=[...[', ',Zy=[...[', ',Hy=[...[', ',py=[...[', ',oy=[...[', 'Z_=[...D_,...J_,...M_,...L_]', 'F_=[...[', ',Gb=[', ',yb=[', ',mb=['],
  lanes: ['var rTe=[', 'var ape=[', 'var Qfe=[', 'var eue=[', 'var lfe=[', 'var xae=[', 'var Xse=[', 'var Qoe=[', 'var mce=[', 'var noe=[', 'var Rde=['],
  root: ['Yk=yg({', 'Ul=Co({', 'zl=Po({', 'Nl=Po({', 'Tl=To({', 'hf=gd({', 'yf=bd({', 'qu=Jl({', 'Ru=Kl({', 'Mu=Kl({'],
  native: ['Kk=yg({', 'ql=Co({', 'Ll=Po({', 'Rl=Po({', 'Ol=To({', 'ff=gd({', 'mf=bd({', 'zu=Jl({', 'Nu=Kl({', 'Cu=Kl({'],
  agentEntry: ['yg({description:bh().optional(),prompt:bh().optional()', 'Co({description:Gi().optional(),prompt:Gi().optional()', 'Po({description:Gi().optional(),prompt:Gi().optional()', 'To({description:Bi().optional(),prompt:Bi().optional()', 'Hd=_d(', 'bd({description:jl().optional(),prompt:jl().optional()', 'gd({description:Cl().optional(),prompt:Cl().optional()'],
};

const sha256Utf8 = (text) => createHash('sha256').update(text, 'utf8').digest('hex');
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const fail = (message) => { throw new Error(`extract-inventory: ${message}`); };

export function extractBalanced(source, openIndex, open = '[', close = ']') {
  if (openIndex < 0 || source[openIndex] !== open) fail(`missing ${open} at ${openIndex}`);
  let depth = 0, inString = false, quote = '';
  for (let i = openIndex; i < source.length; i += 1) {
    const char = source[i];
    if (inString) {
      if (char === '\\') { i += 1; continue; }
      if (char === quote) inString = false;
      continue;
    }
    if (char === '"' || char === "'" || char === '`') { inString = true; quote = char; continue; }
    if (char === open) depth += 1;
    else if (char === close && --depth === 0) return source.slice(openIndex, i + 1);
  }
  fail(`unbalanced ${open}${close} at ${openIndex}`);
}

export function objectKeys(body) {
  const inner = body.slice(1, -1);
  const keys = [];
  let depth = 0, inString = false, quote = '', current = '';
  const flush = () => { if (current.trim()) keys.push(current.trim().split(':')[0].replace(/^"|"$/g, '')); current = ''; };
  for (let i = 0; i < inner.length; i += 1) {
    const char = inner[i];
    if (inString) {
      if (char === '\\') { current += char + inner[i + 1]; i += 1; continue; }
      if (char === quote) inString = false;
      current += char;
      continue;
    }
    if (char === '"' || char === "'" || char === '`') { inString = true; quote = char; current += char; continue; }
    if ('{[('.includes(char)) depth += 1;
    else if ('}])'.includes(char)) depth -= 1;
    else if (char === ',' && depth === 0) { flush(); continue; }
    current += char;
  }
  flush();
  return keys.filter(Boolean);
}

function findLegacy(source, anchors) {
  for (const anchor of anchors) {
    const index = source.indexOf(anchor);
    if (index >= 0) return { index, anchor };
  }
  fail(`anchor not found in omo.js: ${anchors.join(' OR ')}`);
}

function parseStringArray(text) {
  try {
    const parsed = JSON.parse(text);
    if (Array.isArray(parsed) && parsed.length > 0 && parsed.every((v) => typeof v === 'string' && ID_RE.test(v))) return parsed;
  } catch { /* ignore non-JSON arrays */ }
  return null;
}

function extractAgentsByContent(omo) {
  const re = /(?:(var|let|const)\s+|[;,]\s*)([A-Za-z_$][\w$]*)\s*=\s*(\["(?:[^"\\]|\\.)*"(?:\s*,\s*"(?:[^"\\]|\\.)*")*\])/g;
  const candidates = [];
  for (const m of omo.matchAll(re)) {
    const values = parseStringArray(m[3]);
    if (!values || !AGENT_SEEDS.every((seed) => values.includes(seed))) continue;
    const tail = omo.slice(m.index + m[0].length, m.index + m[0].length + 280);
    const spreadWithKeys = new RegExp(`\\.\\.\\.${escapeRe(m[2])}\\s*,\\s*\\.\\.\\.Object\\.keys\\(`).test(tail);
    candidates.push({ values, spreadWithKeys, isVar: Boolean(m[1]), id: m[2] });
  }
  const best = candidates.find((c) => c.spreadWithKeys) ?? candidates.find((c) => c.isVar) ?? candidates[0];
  return best ? { values: best.values, anchor: `content:agents(${best.id})` } : null;
}

function extractLanesByContent(omo) {
  for (const m of omo.matchAll(/\["(?:[^"\\]|\\.)*"(?:\s*,\s*"(?:[^"\\]|\\.)*")*\]/g)) {
    const values = parseStringArray(m[0]);
    if (values && LANE_SEEDS.every((seed) => values.includes(seed))) return { values, anchor: 'content:lanes' };
  }
  return null;
}

function findEnclosingBracket(source, pos) {
  let depth = 0;
  for (let i = pos - 1; i >= 0 && i >= pos - 20000; i -= 1) {
    if (source[i] === ']') depth += 1;
    else if (source[i] === '[' && depth-- === 0) return i;
  }
  return -1;
}

function expandArraySpreads(omo, arrayBody, visited = new Set(), depth = 0) {
  if (depth > 4) return arrayBody;
  return arrayBody.replace(/\.\.\.([A-Za-z_$][\w$]*)(?=[,\]\s])/g, (full, ident) => {
    if (visited.has(ident)) return full;
    const decl = new RegExp(`(?:^|[;,\\n]|\\b(?:var|let|const)\\s+)${escapeRe(ident)}\\s*=\\s*\\[`).exec(omo);
    if (!decl) return full;
    const body = extractBalanced(omo, decl.index + decl[0].length - 1, '[', ']');
    const nextVisited = new Set(visited);
    nextVisited.add(ident);
    return expandArraySpreads(omo, body, nextVisited, depth + 1).slice(1, -1);
  });
}

function extractCategoriesByContent(omo) {
  const seedIdx = omo.indexOf('{name:"visual-engineering",config:');
  if (seedIdx < 0) return null;
  let open = findEnclosingBracket(omo, seedIdx);
  if (open < 0) return null;
  const before = omo.slice(Math.max(0, open - 40), open);
  if (/\.\.\.\s*$/.test(before)) {
    const outer = findEnclosingBracket(omo, open);
    if (outer >= 0) open = outer;
  } else {
    const bind = /(?:^|[;,\n]|\b(?:var|let|const)\s+)([A-Za-z_$][\w$]*)\s*=\s*$/.exec(before);
    if (bind) {
      const comp = new RegExp(`(?:^|[;,\\n]|\\b(?:var|let|const)\\s+)([A-Za-z_$][\\w$]*)\\s*=\\s*\\[[^\\]]*\\.\\.\\.${escapeRe(bind[1])}\\b`).exec(omo);
      if (comp) open = comp.index + comp[0].indexOf('[');
    }
  }
  const expanded = expandArraySpreads(omo, extractBalanced(omo, open, '[', ']'));
  const seen = new Set();
  const values = [];
  for (const m of expanded.matchAll(/\{name:"([a-z0-9-]+)",config:/g)) {
    if (!seen.has(m[1])) { seen.add(m[1]); values.push(m[1]); }
  }
  return values.includes('visual-engineering') ? { values, anchor: 'content:categories' } : null;
}

function extractSchemaKeys(omo, leadPattern, requireKeys, forbidKeys = []) {
  const matches = [];
  for (const m of omo.matchAll(leadPattern)) {
    const open = omo.indexOf('{', m.index);
    if (open < 0) continue;
    let body;
    try { body = extractBalanced(omo, open, '{', '}'); } catch { continue; }
    const keys = objectKeys(body);
    const keySet = new Set(keys);
    if (!requireKeys.every((k) => keySet.has(k)) || forbidKeys.some((k) => keySet.has(k))) continue;
    matches.push({ keys, strict: omo.slice(open + body.length, open + body.length + 12).startsWith(').strict()') });
  }
  return matches.find((c) => c.strict) ?? matches[0] ?? null;
}

function legacyField(omo, kind) {
  const hit = findLegacy(omo, LEGACY[kind]);
  if (kind === 'agents' || kind === 'lanes') {
    return { values: JSON.parse(extractBalanced(omo, omo.indexOf('[', hit.index))), anchor: hit.anchor };
  }
  if (kind === 'categories') {
    const raw = hit.anchor.startsWith('Z_=')
      ? ['D_=[', 'J_=[', 'M_=[', 'L_=['].map((a) => extractBalanced(omo, omo.indexOf('[', findLegacy(omo, [a]).index))).join('')
      : expandArraySpreads(omo, extractBalanced(omo, omo.indexOf('[', hit.index)));
    return { values: [...raw.matchAll(/\{name:"([a-z0-9-]+)",config:/g)].map((m) => m[1]), anchor: hit.anchor };
  }
  const open = kind === 'agentEntry' && hit.anchor === 'Hd=_d('
    ? omo.indexOf('{', omo.indexOf('Jl({', hit.index) >= 0 ? omo.indexOf('Jl({', hit.index) : omo.indexOf('Kl({', hit.index))
    : omo.indexOf('{', hit.index);
  return { keys: objectKeys(extractBalanced(omo, open, '{', '}')), anchor: hit.anchor };
}

function validateStringArray(values, label, { pattern, required = [], forbidden = [] }) {
  const errors = [];
  if (!Array.isArray(values) || values.length === 0) {
    errors.push(`${label} must be a non-empty array`);
    return errors;
  }
  const seen = new Set();
  for (let i = 0; i < values.length; i += 1) {
    const item = values[i];
    if (typeof item !== 'string' || item.trim() !== item || item.length === 0) {
      errors.push(`${label}[${i}] must be a non-empty string`);
      continue;
    }
    if (pattern && !pattern.test(item)) {
      errors.push(`${label}[${i}] has invalid token "${item}"`);
      continue;
    }
    if (seen.has(item)) {
      errors.push(`${label} contains duplicate "${item}"`);
      continue;
    }
    seen.add(item);
  }
  for (const key of required) {
    if (!seen.has(key)) errors.push(`${label} missing required "${key}"`);
  }
  for (const key of forbidden) {
    if (seen.has(key)) errors.push(`${label} contains forbidden "${key}"`);
  }
  return errors;
}

export function validateExtractedInventory(inventory, expectedOmoSha256 = null) {
  const errors = [];
  if (!inventory || typeof inventory !== 'object' || Array.isArray(inventory)) {
    return { ok: false, errors: ['inventory is not an object'] };
  }
  if (inventory.schema !== 1) errors.push('schema must equal 1');
  if (typeof inventory.version !== 'string' || inventory.version.trim().length === 0) {
    errors.push('version must be a non-empty string');
  }
  errors.push(...validateStringArray(inventory.agents, 'agents', { pattern: ID_RE, required: AGENT_SEEDS }));
  errors.push(...validateStringArray(inventory.categories, 'categories', { pattern: ID_RE, required: CATEGORY_SEEDS }));
  errors.push(...validateStringArray(inventory.lanes, 'lanes', { pattern: ID_RE, required: LANE_SEEDS }));
  const schemaKeys = inventory.schemaKeys;
  if (!schemaKeys || typeof schemaKeys !== 'object' || Array.isArray(schemaKeys)) {
    errors.push('schemaKeys is not an object');
  } else {
    errors.push(...validateStringArray(schemaKeys.root, 'schemaKeys.root', {
      pattern: SCHEMA_KEY_RE, required: ROOT_REQUIRED,
    }));
    errors.push(...validateStringArray(schemaKeys.native, 'schemaKeys.native', {
      pattern: SCHEMA_KEY_RE, required: NATIVE_REQUIRED, forbidden: NATIVE_FORBIDDEN,
    }));
    errors.push(...validateStringArray(schemaKeys.agentEntry, 'schemaKeys.agentEntry', {
      pattern: SCHEMA_KEY_RE, required: AGENT_ENTRY_REQUIRED,
    }));
  }
  const actualSha = inventory.sources?.omo?.sha256;
  if (typeof actualSha !== 'string' || !/^[0-9a-f]{64}$/.test(actualSha)) errors.push('sources.omo.sha256 is invalid');
  else if (expectedOmoSha256 && actualSha !== expectedOmoSha256) errors.push('sources.omo.sha256 mismatch');
  return { ok: errors.length === 0, errors };
}

export function extractInventory({ omo, omoTask = null, omoPath, omoTaskPath = null, version, fallbackOmoTask = null }) {
  if (typeof omo !== 'string' || omo.length === 0) fail('omo.js source is empty');
  const agentsHit = extractAgentsByContent(omo) ?? legacyField(omo, 'agents');
  const categoriesHit = extractCategoriesByContent(omo) ?? legacyField(omo, 'categories');
  const lanesHit = extractLanesByContent(omo) ?? legacyField(omo, 'lanes');
  const rootMatch = extractSchemaKeys(omo, /[A-Za-z_$][\w$]*\(\{provenance:/g, ROOT_REQUIRED);
  const rootHit = rootMatch ? { keys: rootMatch.keys, anchor: 'content:schema.root' } : legacyField(omo, 'root');
  const nativeMatch = extractSchemaKeys(omo, /[A-Za-z_$][\w$]*\(\{provenance:/g, NATIVE_REQUIRED, NATIVE_FORBIDDEN);
  const nativeHit = nativeMatch ? { keys: nativeMatch.keys, anchor: 'content:schema.native' } : legacyField(omo, 'native');
  const entryMatch = extractSchemaKeys(omo, /[A-Za-z_$][\w$]*\(\{description:/g, AGENT_ENTRY_REQUIRED);
  const entryHit = entryMatch ? { keys: entryMatch.keys, anchor: 'content:schema.agentEntry' } : legacyField(omo, 'agentEntry');

  const omoSha = sha256Utf8(omo);
  const omoTaskSource = typeof omoTask === 'string'
    ? { path: omoTaskPath, sha256: sha256Utf8(omoTask), bytes: Buffer.byteLength(omoTask) }
    : fallbackOmoTask ?? { path: omoTaskPath, sha256: null, bytes: 0 };
  const inventory = {
    schema: 1,
    version,
    sources: { omoTask: omoTaskSource, omo: { path: omoPath, sha256: omoSha, bytes: Buffer.byteLength(omo) } },
    agents: agentsHit.values,
    categories: categoriesHit.values,
    lanes: lanesHit.values,
    schemaKeys: { root: rootHit.keys, native: nativeHit.keys, agentEntry: entryHit.keys },
  };
  const check = validateExtractedInventory(inventory, omoSha);
  if (!check.ok) fail(check.errors.join('; '));
  return {
    inventory,
    anchors: {
      agents: agentsHit.anchor, categories: categoriesHit.anchor, lanes: lanesHit.anchor,
      root: rootHit.anchor, native: nativeHit.anchor, agentEntry: entryHit.anchor,
    },
  };
}

export function extractRuntimeInventoryFromPlugin({ pluginPath, omoBytes = null, fs = nodeFs, fallbackInventory = null }) {
  try {
    const raw = omoBytes ?? fs.readFileSync(pluginPath);
    const omo = Buffer.isBuffer(raw) ? raw.toString('utf8') : String(raw);
    const extDir = dirname(pluginPath);
    const omoTaskPath = join(extDir, 'omo-task.js');
    let omoTask = null;
    try { omoTask = fs.readFileSync(omoTaskPath, 'utf8'); } catch { omoTask = null; }
    let version = fallbackInventory?.version ?? 'unknown';
    try {
      const pkg = JSON.parse(fs.readFileSync(join(extDir, '..', '..', 'package.json'), 'utf8'));
      if (typeof pkg?.version === 'string' && pkg.version.trim()) version = pkg.version.trim();
    } catch { /* fallback version stands when package.json is absent */ }
    const result = extractInventory({
      omo, omoTask, omoPath: pluginPath, omoTaskPath, version,
      fallbackOmoTask: fallbackInventory?.sources?.omoTask ?? null,
    });
    return { ok: true, ...result, error: null };
  } catch (error) {
    return { ok: false, inventory: null, anchors: null, error: error?.message ?? String(error) };
  }
}
