// omo custom layer: task child model fallback guard (single standalone .js on purpose).
// The extension loader resolves the bare `@code-yeongyu/senpi` import to the running engine's own module only for
// files it loads itself; a re-exported .mjs is imported natively and cannot resolve it.
//
// Policy:
//  - Default no-fallback invariant: arbitrary / built-in fallback models are 100% blocked on both seams
//    (task record `fallback_models` and in-session `SettingsManager.prototype.getRetryFallbackSettings`).
//  - Explicit active-profile confirmation: fail-closed unless an active profile is explicitly confirmed
//    (options.activeProfile or native-profile-selection.json) AND omo.jsonc parses cleanly with that
//    profile defined. Never guess a profile from a single-entry sidecar or missing/malformed config.
//  - Strict per-role isolation: backups explicitly configured for a role in the active profile (`omo.jsonc`
//    `agents`/`categories` `models[1..]`/`fallback_models`, or switcher sidecar when `omo.jsonc` does not
//    explicitly pin `models`) are allowed ONLY for that owning role.
//    * Task-record seam (`stripRecordFallback` & `restoreFallbackEffort`): requires confirmed active profile
//      and a verified role on the record; unknown/missing roles and policy-disallowed cached efforts fail closed.
//    * In-session seam (`SettingsManager.prototype.getRetryFallbackSettings`): when a child SettingsManager is
//      bound to a verified task record (via `AgentSession.create` sessionManager path or isolated RPC child env),
//      applies ONLY that verified role's own primary+backup allowlist (and fails closed if verification fails).
//      Unbound/global SettingsManager instances keep strict intersection across all roles sharing that primary,
//      and wildcard `*` / unowned chains always fail closed.
//  - Same-model retries (retry.enabled / maxRetries) are untouched.
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const MARK = Symbol.for("omo.custom.taskNoFallback.v1");
const RECORD_RE = /[\\/]tasks[\\/]st_[0-9a-z]+\.json(?:\.\d+\.[0-9a-f]{8}\.tmp)?$/i;
const EFFORT_LEVELS = new Set(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);
const SERVICE_TIERS = new Set(["auto", "default", "flex", "priority", "fast"]);
const LEGACY_AGENT_MAP = {
  metis: "plan-consultant",
  momus: "plan-reviewer",
  "omo-senpi-code-reviewer": "omo-native-code-reviewer",
  "omo-senpi-gate-reviewer": "omo-native-gate-reviewer",
  "omo-senpi-qa-executor": "omo-native-qa-executor",
};
const MAX_REMEMBERED_TASKS = 512;

const fallbackEffortsByTask = new Map();
const policyCache = new Map();
const taskRoleCache = new Map();
const settingsRoleBindings = new WeakMap();

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function normalizeEffort(value) {
  if (typeof value !== "string") return "";
  const trimmed = value.trim().toLowerCase();
  return EFFORT_LEVELS.has(trimmed) ? trimmed : "";
}

function canonicalAgent(name) {
  const trimmed = typeof name === "string" ? name.trim() : "";
  return LEGACY_AGENT_MAP[trimmed] ?? trimmed;
}

function stripJsonc(text) {
  const src = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  let noComments = "";
  let inString = false;
  let escaped = false;
  for (let i = 0; i < src.length; i += 1) {
    const ch = src[i];
    if (inString) {
      noComments += ch;
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      noComments += ch;
      continue;
    }
    if (ch === "/" && src[i + 1] === "/") {
      i += 2;
      while (i < src.length && src[i] !== "\n" && src[i] !== "\r") i += 1;
      if (i < src.length) noComments += src[i];
      continue;
    }
    if (ch === "/" && src[i + 1] === "*") {
      i += 2;
      let closed = false;
      while (i < src.length) {
        if (src[i] === "*" && src[i + 1] === "/") {
          closed = true;
          i += 1;
          break;
        }
        i += 1;
      }
      if (!closed) throw new SyntaxError("Unterminated block comment in JSONC");
      noComments += " ";
      continue;
    }
    noComments += ch;
  }

  let out = "";
  inString = false;
  escaped = false;
  for (let i = 0; i < noComments.length; i += 1) {
    const ch = noComments[i];
    if (inString) {
      out += ch;
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      continue;
    }
    if (ch === ",") {
      let j = i + 1;
      while (j < noComments.length && /\s/.test(noComments[j])) j += 1;
      if (noComments[j] === "}" || noComments[j] === "]") continue;
    }
    out += ch;
  }
  return out;
}

function readJsonFileSafe(file, jsonc = false) {
  try {
    const text = fs.readFileSync(file, "utf8");
    const body = jsonc ? stripJsonc(text) : (text.charCodeAt(0) === 0xfeff ? text.slice(1) : text);
    return JSON.parse(body);
  } catch {
    return null;
  }
}

function statSignature(file) {
  try {
    const st = fs.statSync(file);
    return `${st.mtimeMs}:${st.size}`;
  } catch {
    return "missing";
  }
}

export function resolveOmoHome(explicitHome) {
  if (typeof explicitHome === "string" && explicitHome.trim()) {
    return path.resolve(explicitHome.trim());
  }
  const override = process.env.OMO_NO_FALLBACK_HOME;
  if (typeof override === "string" && override.trim()) {
    return path.resolve(override.trim());
  }
  const agentDir = process.env.OMO_CODING_AGENT_DIR
    || process.env.SENPI_CODING_AGENT_DIR
    || process.env.PI_CODING_AGENT_DIR;
  if (typeof agentDir === "string" && agentDir.trim()) {
    return path.dirname(path.resolve(agentDir.trim()));
  }
  try {
    const candidate = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
    if (fs.existsSync(path.join(candidate, "omo.jsonc"))
      || fs.existsSync(path.join(candidate, "runtime", "native-profile-switcher-role-backups.json"))) {
      return candidate;
    }
  } catch {}
  return "";
}

function parseModelSpec(rawSpec, explicitEffort = "") {
  if (typeof rawSpec !== "string") return null;
  let rest = rawSpec.trim();
  if (!rest) return null;
  let effort = normalizeEffort(explicitEffort);
  for (let pass = 0; pass < 2; pass += 1) {
    const colon = rest.lastIndexOf(":");
    if (colon <= 0) break;
    const tail = rest.slice(colon + 1).trim().toLowerCase();
    if (!effort && EFFORT_LEVELS.has(tail)) {
      effort = tail;
      rest = rest.slice(0, colon);
      continue;
    }
    if (SERVICE_TIERS.has(tail)) {
      rest = rest.slice(0, colon);
      continue;
    }
    break;
  }
  const slash = rest.indexOf("/");
  if (slash <= 0 || slash === rest.length - 1) return null;
  const provider = rest.slice(0, slash).trim();
  const model_id = rest.slice(slash + 1).trim();
  if (!provider || !model_id) return null;
  const fullModel = `${provider}/${model_id}`;
  const spec = effort ? `${fullModel}:${effort}` : fullModel;
  return { provider, model_id, fullModel, effort, spec };
}

function resolveCatalogItem(item, catalog) {
  if (typeof item === "string") {
    const trimmed = item.trim();
    if (!trimmed) return null;
    const def = isPlainObject(catalog?.[trimmed]) ? catalog[trimmed] : null;
    if (def && typeof def.model === "string") {
      return parseModelSpec(def.model, def.reasoning ?? def.reasoningEffort ?? def.variant ?? "");
    }
    return parseModelSpec(trimmed);
  }
  if (isPlainObject(item)) {
    if (typeof item.provider === "string" && typeof item.model === "string") {
      const bare = item.model.startsWith(`${item.provider}/`)
        ? item.model.slice(item.provider.length + 1)
        : item.model;
      return parseModelSpec(`${item.provider}/${bare}`, item.thinking ?? item.reasoning ?? item.reasoningEffort ?? item.variant ?? "");
    }
    if (typeof item.model === "string") {
      const trimmed = item.model.trim();
      const def = isPlainObject(catalog?.[trimmed]) ? catalog[trimmed] : null;
      const modelStr = def && typeof def.model === "string" ? def.model : trimmed;
      const eff = item.reasoning ?? item.reasoningEffort ?? item.variant ?? item.thinking
        ?? def?.reasoning ?? def?.reasoningEffort ?? def?.variant ?? "";
      return parseModelSpec(modelStr, eff);
    }
  }
  return null;
}

function emptyPolicy() {
  return {
    activeProfile: "",
    byRole: new Map(),
    rolePrimaries: new Map(),
    knownRoles: new Set(),
  };
}

function readSelectionProfile(selPath1, selPath2) {
  for (const file of [selPath1, selPath2]) {
    let text;
    try {
      text = fs.readFileSync(file, "utf8");
    } catch (err) {
      if (err && err.code === "ENOENT") continue;
      return "";
    }
    try {
      const body = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
      const parsed = JSON.parse(body);
      if (!isPlainObject(parsed)) return "";
      return typeof parsed.profile === "string" ? parsed.profile.trim() : "";
    } catch {
      return "";
    }
  }
  return "";
}

function addUniqueBackup(list, seen, backup) {
  if (!backup) return;
  if (seen.has(backup.spec)) return;
  seen.add(backup.spec);
  list.push(backup);
}

function mergeCatalog(target, source) {
  if (!isPlainObject(source)) return;
  for (const [alias, entry] of Object.entries(source)) {
    if (isPlainObject(entry) && typeof entry.model === "string" && entry.model.trim()) {
      target[alias] = entry;
    }
  }
}

function mergeRoleScope(roleEntries, scope) {
  if (!isPlainObject(scope)) return;
  for (const section of ["agents", "categories"]) {
    const rows = scope[section];
    if (!isPlainObject(rows)) continue;
    for (const [rawRole, entry] of Object.entries(rows)) {
      if (!isPlainObject(entry)) continue;
      const role = section === "agents" ? canonicalAgent(rawRole) : rawRole.trim();
      if (!role) continue;
      roleEntries.set(`${section}:${role}`, entry);
    }
  }
}

export function loadDesignatedBackups(options = {}) {
  const omoHome = resolveOmoHome(options?.omoHome);
  if (!omoHome) return emptyPolicy();

  const omoPath = path.join(omoHome, "omo.jsonc");
  const backupsPath = path.join(omoHome, "runtime", "native-profile-switcher-role-backups.json");
  const selPath1 = path.join(omoHome, "native-profile-selection.json");
  const selPath2 = path.join(omoHome, "agent", "native-profile-selection.json");

  const explicitProfile = typeof options?.activeProfile === "string" ? options.activeProfile.trim() : "";
  const sig = [
    omoHome,
    explicitProfile,
    statSignature(omoPath),
    statSignature(backupsPath),
    statSignature(selPath1),
    statSignature(selPath2),
  ].join("|");

  const cached = policyCache.get(omoHome);
  if (cached && cached.sig === sig) return cached.policy;

  const policy = emptyPolicy();

  // Fail-closed: require an explicitly confirmed active profile.
  const activeProfile = explicitProfile || readSelectionProfile(selPath1, selPath2);
  if (!activeProfile) {
    policyCache.set(omoHome, { sig, policy });
    return policy;
  }

  // Fail-closed: require readable, valid omo.jsonc that defines the confirmed active profile.
  const omo = readJsonFileSafe(omoPath, true);
  if (!isPlainObject(omo) || !isPlainObject(omo.profiles?.[activeProfile])) {
    policyCache.set(omoHome, { sig, policy });
    return policy;
  }

  policy.activeProfile = activeProfile;

  const catalog = {};
  const roleEntries = new Map();

  mergeCatalog(catalog, omo.models);
  mergeCatalog(catalog, omo["[native]"]?.models);
  mergeCatalog(catalog, omo["[senpi]"]?.models);

  mergeRoleScope(roleEntries, omo);
  mergeRoleScope(roleEntries, omo["[native]"]);
  mergeRoleScope(roleEntries, omo["[senpi]"]);

  const overlay = omo.profiles[activeProfile];
  mergeCatalog(catalog, overlay.models);
  mergeCatalog(catalog, overlay["[native]"]?.models);
  mergeCatalog(catalog, overlay["[senpi]"]?.models);

  mergeRoleScope(roleEntries, overlay);
  mergeRoleScope(roleEntries, overlay["[native]"]);
  mergeRoleScope(roleEntries, overlay["[senpi]"]);

  const explicitConfigRoles = new Set();

  for (const [roleKey, entry] of roleEntries) {
    policy.knownRoles.add(roleKey);
    const primaryItem = typeof entry.model === "string" && entry.model.trim()
      ? entry.model.trim()
      : (Array.isArray(entry.models) && entry.models.length > 0 ? entry.models[0] : null);
    const primary = resolveCatalogItem(primaryItem, catalog);
    if (primary) policy.rolePrimaries.set(roleKey, primary);

    const roleList = [];
    const roleSeen = new Set();
    const hasExplicitModels = Array.isArray(entry.models) && entry.models.length > 0;

    if (Array.isArray(entry.models) && entry.models.length > 1) {
      for (const item of entry.models.slice(1)) {
        const resolved = resolveCatalogItem(item, catalog);
        if (!resolved) continue;
        if (primary && resolved.spec === primary.spec) continue;
        addUniqueBackup(roleList, roleSeen, resolved);
      }
    }
    if (entry.fallback_models !== undefined) {
      const fbItems = Array.isArray(entry.fallback_models) ? entry.fallback_models : [entry.fallback_models];
      for (const item of fbItems) {
        const resolved = resolveCatalogItem(item, catalog);
        if (!resolved) continue;
        if (primary && resolved.spec === primary.spec) continue;
        addUniqueBackup(roleList, roleSeen, resolved);
      }
    }

    if (hasExplicitModels || roleList.length > 0) {
      explicitConfigRoles.add(roleKey);
      if (roleList.length > 0) policy.byRole.set(roleKey, roleList);
    }
  }

  // Only consult sidecar entries matching the explicitly confirmed active profile.
  const sidecar = readJsonFileSafe(backupsPath);
  if (isPlainObject(sidecar) && sidecar.version === 1 && isPlainObject(sidecar.profiles)
    && isPlainObject(sidecar.profiles[activeProfile])) {
    const profileBackups = sidecar.profiles[activeProfile];
    for (const section of ["agents", "categories"]) {
      const rows = profileBackups[section];
      if (!isPlainObject(rows)) continue;
      for (const [rawRole, choice] of Object.entries(rows)) {
        const role = section === "agents" ? canonicalAgent(rawRole) : rawRole.trim();
        if (!role) continue;
        const roleKey = `${section}:${role}`;
        policy.knownRoles.add(roleKey);
        if (explicitConfigRoles.has(roleKey)) continue;
        const resolved = resolveCatalogItem(choice, catalog);
        if (!resolved) continue;
        const primary = policy.rolePrimaries.get(roleKey);
        if (primary && resolved.spec === primary.spec) continue;
        const existing = policy.byRole.get(roleKey) ?? [];
        const seen = new Set(existing.map((b) => b.spec));
        addUniqueBackup(existing, seen, resolved);
        policy.byRole.set(roleKey, existing);
      }
    }
  }

  policyCache.set(omoHome, { sig, policy });
  return policy;
}

export function resetBackupCache() {
  policyCache.clear();
  fallbackEffortsByTask.clear();
  taskRoleCache.clear();
}

function recordRoleKey(record) {
  if (typeof record.category === "string" && record.category.trim()) {
    return `categories:${record.category.trim()}`;
  }
  const agent = record.agent_type ?? record.subagent_type ?? record.agent;
  if (typeof agent === "string" && agent.trim()) {
    return `agents:${canonicalAgent(agent)}`;
  }
  return null;
}

function candidateBackupSpec(model) {
  if (!isPlainObject(model)) return null;
  let fullModel = "";
  if (typeof model.provider === "string" && model.provider.trim()
    && typeof model.model_id === "string" && model.model_id.trim()) {
    fullModel = `${model.provider.trim()}/${model.model_id.trim()}`;
  } else if (typeof model.display === "string" && model.display.includes("/")) {
    fullModel = model.display.trim();
  } else if (typeof model.model === "string" && model.model.includes("/")) {
    fullModel = model.model.trim();
  }
  if (!fullModel) return null;
  const rawEffort = model.reasoning ?? model.reasoning_effort ?? model.variant ?? "";
  return parseModelSpec(fullModel, typeof rawEffort === "string" ? rawEffort : "");
}

function rememberFallbackEfforts(taskId, models) {
  if (typeof taskId !== "string" || !taskId || !Array.isArray(models) || models.length === 0) return;
  let map = fallbackEffortsByTask.get(taskId);
  if (!map) {
    if (fallbackEffortsByTask.size >= MAX_REMEMBERED_TASKS) {
      const oldest = fallbackEffortsByTask.keys().next().value;
      if (oldest !== undefined) fallbackEffortsByTask.delete(oldest);
    }
    map = new Map();
    fallbackEffortsByTask.set(taskId, map);
  }
  for (const model of models) {
    const parsed = candidateBackupSpec(model);
    if (parsed && parsed.effort) {
      map.set(parsed.fullModel, parsed.effort);
    }
  }
}

function lookupEffortForRecord(record, key, policy) {
  if (!policy.activeProfile) return "";
  const roleKey = recordRoleKey(record);
  if (!roleKey) return "";
  const roleBackups = policy.byRole.get(roleKey) ?? [];
  const matching = roleBackups.filter((backup) => backup.fullModel === key && backup.effort);
  if (matching.length === 0) return "";
  const fromTask = fallbackEffortsByTask.get(record.task_id)?.get(key);
  if (fromTask) {
    return matching.some((backup) => backup.effort === fromTask) ? fromTask : "";
  }
  const uniqueEfforts = new Set(matching.map((backup) => backup.effort));
  return uniqueEfforts.size === 1 ? matching[0].effort : "";
}

function restoreFallbackEffort(record, policy) {
  if (record.effective_model?.change?.kind !== "fallback") return false;
  const resolved = record.resolved_model;
  if (!isPlainObject(resolved)) return false;
  const existing = resolved.reasoning_effort ?? resolved.reasoning ?? resolved.variant;
  if (typeof existing === "string" && existing.trim().length > 0) return false;
  if (typeof resolved.provider !== "string" || typeof resolved.model_id !== "string") return false;
  const key = `${resolved.provider}/${resolved.model_id}`;
  const effort = lookupEffortForRecord(record, key, policy);
  if (!effort) return false;
  resolved.reasoning_effort = effort;
  resolved.reasoning = effort;
  if (isPlainObject(record.effective_model)) {
    record.effective_model.reasoning_effort = effort;
    record.effective_model.reasoning = effort;
  }
  if (Array.isArray(record.fallback_attempts)) {
    for (const attempt of record.fallback_attempts) {
      if (isPlainObject(attempt) && attempt.provider === resolved.provider && attempt.model_id === resolved.model_id
        && !(attempt.reasoning_effort ?? attempt.reasoning)) {
        attempt.reasoning_effort = effort;
        attempt.reasoning = effort;
      }
    }
  }
  return true;
}

export function isTaskRecordPath(file) {
  return typeof file === "string" && RECORD_RE.test(file);
}

export function stripRecordFallback(text, options = {}) {
  if (typeof text !== "string" || (!text.includes('"fallback_models"') && !text.includes('"effective_model"'))) {
    return text;
  }
  let record;
  try {
    record = JSON.parse(text);
  } catch {
    return text;
  }
  if (!isPlainObject(record) || typeof record.task_id !== "string") return text;

  const policy = loadDesignatedBackups(options);
  let changed = false;

  if (Object.hasOwn(record, "fallback_models")) {
    if (!Array.isArray(record.fallback_models)) {
      delete record.fallback_models;
      changed = true;
    } else {
      const roleKey = recordRoleKey(record);
      const allowedList = roleKey !== null
        ? (policy.byRole.get(roleKey) ?? [])
        : [];
      const allowedSpecs = new Set(allowedList.map((b) => b.spec));

      const designated = record.fallback_models.filter((model) => {
        const parsed = candidateBackupSpec(model);
        return parsed !== null && allowedSpecs.has(parsed.spec);
      });
      if (designated.length === 0) {
        fallbackEffortsByTask.delete(record.task_id);
        delete record.fallback_models;
      } else {
        rememberFallbackEfforts(record.task_id, designated);
        record.fallback_models = designated;
      }
      changed = true;
    }
  }

  if (restoreFallbackEffort(record, policy)) changed = true;
  return changed ? JSON.stringify(record) : text;
}

export function installRecordGuard(options = {}) {
  if (fs.writeFileSync[MARK] === true) return false;
  const original = fs.writeFileSync;
  const wrapped = function writeFileSync(file, data, writeOptions) {
    if (isTaskRecordPath(file) && typeof data === "string") data = stripRecordFallback(data, options);
    return original.call(fs, file, data, writeOptions);
  };
  Object.defineProperty(wrapped, MARK, { value: true });
  fs.writeFileSync = wrapped;
  syncBuiltinESMExports();
  return true;
}

export function resolveTaskRecordFromSessionPath(sessionPath) {
  if (typeof sessionPath !== "string" || !sessionPath.trim()) return null;
  const normalized = path.resolve(sessionPath.trim()).replace(/\\/g, "/").replace(/\/+$/, "");
  const mismatchedChild = /\/children\/(st_[0-9a-z]+)\/sessions\/(st_[0-9a-z]+)(?:\/.*)?$/i.exec(normalized);
  if (mismatchedChild && mismatchedChild[1].toLowerCase() !== mismatchedChild[2].toLowerCase()) {
    return null;
  }
  const childMatch = /^(.*)\/children\/(st_[0-9a-z]+)\/sessions\/\2(?:\/.*)?$/i.exec(normalized);
  if (childMatch) {
    const stateDir = childMatch[1] || "/";
    const taskId = childMatch[2];
    return { taskId, taskRecordPath: path.join(stateDir, "tasks", `${taskId}.json`) };
  }
  const directMatch = /^(.*)\/sessions\/(st_[0-9a-z]+)(?:\/.*)?$/i.exec(normalized);
  if (directMatch) {
    const stateDir = directMatch[1] || "/";
    const taskId = directMatch[2];
    return { taskId, taskRecordPath: path.join(stateDir, "tasks", `${taskId}.json`) };
  }
  return null;
}

function readVerifiedTaskRole(binding) {
  if (!binding || typeof binding.taskId !== "string" || typeof binding.taskRecordPath !== "string") {
    return null;
  }
  const sig = `${binding.taskId.toLowerCase()}|${statSignature(binding.taskRecordPath)}`;
  const cached = taskRoleCache.get(binding.taskRecordPath);
  if (cached && cached.sig === sig) return cached.roleKey;

  const record = readJsonFileSafe(binding.taskRecordPath, false);
  let roleKey = null;
  if (isPlainObject(record)
    && typeof record.task_id === "string"
    && record.task_id.toLowerCase() === binding.taskId.toLowerCase()) {
    roleKey = recordRoleKey(record);
  }
  if (taskRoleCache.size >= MAX_REMEMBERED_TASKS) {
    const oldest = taskRoleCache.keys().next().value;
    if (oldest !== undefined) taskRoleCache.delete(oldest);
  }
  taskRoleCache.set(binding.taskRecordPath, { sig, roleKey });
  return roleKey;
}

export function bindSettingsManagerToSession(settingsManager, sessionManagerOrPath, options = {}) {
  if (settingsManager === null || typeof settingsManager !== "object") return false;
  let sessionPath = "";
  if (typeof sessionManagerOrPath === "string") {
    sessionPath = sessionManagerOrPath;
  } else if (sessionManagerOrPath !== null && typeof sessionManagerOrPath === "object") {
    const file = typeof sessionManagerOrPath.getSessionFile === "function"
      ? sessionManagerOrPath.getSessionFile()
      : "";
    const dir = typeof sessionManagerOrPath.getSessionDir === "function"
      ? sessionManagerOrPath.getSessionDir()
      : "";
    sessionPath = (typeof file === "string" && file.trim())
      ? file
      : (typeof dir === "string" ? dir : "");
  }

  if (sessionPath && sessionPath.trim()) {
    const resolved = resolveTaskRecordFromSessionPath(sessionPath);
    if (resolved) {
      settingsRoleBindings.set(settingsManager, resolved);
      return true;
    }
    if (/[\\/]children[\\/]st_[0-9a-z]+[\\/]sessions[\\/]/i.test(sessionPath)
      || /[\\/]sessions[\\/]st_[0-9a-z]+(?:[\\/]|$)/i.test(sessionPath)) {
      settingsRoleBindings.set(settingsManager, { invalidChild: true });
      return false;
    }
  }

  const env = options?.env ?? process.env;
  if (env?.OMO_SENPI_TASK_RPC_CHILD === "1") {
    const resolved = resolveTaskRecordFromSessionPath(env.SENPI_CODING_AGENT_SESSION_DIR ?? "");
    settingsRoleBindings.set(settingsManager, resolved ?? { invalidChild: true });
    return Boolean(resolved);
  }
  return false;
}

export function installSessionRoleGuard(AgentSession, options = {}) {
  if (!AgentSession || typeof AgentSession.create !== "function") return false;
  if (AgentSession.create[MARK] === true) return false;
  const original = AgentSession.create;
  const wrapped = function create(config, ...rest) {
    if (config !== null && typeof config === "object"
      && config.settingsManager !== null && typeof config.settingsManager === "object") {
      bindSettingsManagerToSession(config.settingsManager, config.sessionManager, options);
    }
    return original.call(this, config, ...rest);
  };
  Object.defineProperty(wrapped, MARK, { value: true });
  AgentSession.create = wrapped;
  return true;
}

function resolveBoundSettingsRole(settingsManager, options) {
  if (settingsManager !== null && typeof settingsManager === "object") {
    const binding = settingsRoleBindings.get(settingsManager);
    if (binding) {
      if (binding.invalidChild) return { scoped: true, roleKey: null };
      return { scoped: true, roleKey: readVerifiedTaskRole(binding) };
    }
  }
  const env = options?.env ?? process.env;
  if (env?.OMO_SENPI_TASK_RPC_CHILD === "1") {
    const resolved = resolveTaskRecordFromSessionPath(env.SENPI_CODING_AGENT_SESSION_DIR ?? "");
    if (!resolved) return { scoped: true, roleKey: null };
    return { scoped: true, roleKey: readVerifiedTaskRole(resolved) };
  }
  return { scoped: false, roleKey: null };
}

function allowedSpecsForRoleChainKey(roleKey, chainKey, policy) {
  if (!policy.activeProfile || !roleKey) return new Set();
  if (chainKey === "*") return new Set();
  const parsedKey = parseModelSpec(chainKey);
  if (!parsedKey) return new Set();
  const primary = policy.rolePrimaries.get(roleKey);
  if (!primary) return new Set();
  const matchesPrimary = primary.effort
    ? parsedKey.spec === primary.spec
    : parsedKey.fullModel === primary.fullModel;
  if (!matchesPrimary) return new Set();
  return new Set((policy.byRole.get(roleKey) ?? []).map((b) => b.spec));
}

function allowedSpecsForChainKey(chainKey, policy) {
  if (!policy.activeProfile) return new Set();
  if (chainKey === "*") return new Set();
  const parsedKey = parseModelSpec(chainKey);
  if (!parsedKey) return new Set();

  const matchingRoles = [];
  for (const [roleKey, primary] of policy.rolePrimaries) {
    if (parsedKey.effort) {
      if (primary.spec === parsedKey.spec || (primary.fullModel === parsedKey.fullModel && !primary.effort)) {
        matchingRoles.push(roleKey);
      }
    } else if (primary.fullModel === parsedKey.fullModel) {
      matchingRoles.push(roleKey);
    }
  }

  if (matchingRoles.length === 0) return new Set();

  // Strict intersection across every role sharing this primary: a backup configured for one role
  // never becomes permission for a different role sharing the same primary.
  let allowed = new Set((policy.byRole.get(matchingRoles[0]) ?? []).map((b) => b.spec));
  for (let i = 1; i < matchingRoles.length && allowed.size > 0; i += 1) {
    const roleSpecs = new Set((policy.byRole.get(matchingRoles[i]) ?? []).map((b) => b.spec));
    allowed = new Set([...allowed].filter((spec) => roleSpecs.has(spec)));
  }
  return allowed;
}

export function installSettingsGuard(SettingsManager, options = {}) {
  const proto = SettingsManager?.prototype;
  if (proto === undefined || typeof proto.getRetryFallbackSettings !== "function") return false;
  if (proto.getRetryFallbackSettings[MARK] === true) return false;
  const original = proto.getRetryFallbackSettings;
  const wrapped = function getRetryFallbackSettings() {
    const settings = original.call(this);
    if (!isPlainObject(settings)) return settings;
    const policy = loadDesignatedBackups(options);
    const roleCtx = resolveBoundSettingsRole(this, options);
    const rawChains = isPlainObject(settings.chains) ? settings.chains : {};
    const chains = Object.fromEntries(Object.entries(rawChains).map(([key, models]) => {
      if (!Array.isArray(models)) return [key, []];
      const allowed = roleCtx.scoped
        ? allowedSpecsForRoleChainKey(roleCtx.roleKey, key, policy)
        : allowedSpecsForChainKey(key, policy);
      return [key, models.filter((entry) => {
        const parsed = parseModelSpec(entry);
        return parsed !== null && allowed.has(parsed.spec);
      })];
    }));
    return {
      ...settings,
      chains,
      modelFallback: Boolean(settings.modelFallback)
        && Object.values(chains).some((models) => models.length > 0),
    };
  };
  Object.defineProperty(wrapped, MARK, { value: true });
  proto.getRetryFallbackSettings = wrapped;
  return true;
}

// omo-task does not use the loader's senpi module: it imports its own copy lazily, at the first task spawn, and keeps
// it in a global holder (Symbol.for("omo.senpi-task.senpiBarrel"), created with `??=`). Child sessions get their
// SettingsManager and AgentSession from that copy, so both guards must land there. Pre-creating the holder with a
// `module` setter patches the copy the moment omo-task stores it, before any child session exists; an already-loaded
// copy is patched at once.
const BARREL = Symbol.for("omo.senpi-task.senpiBarrel");

function patchSenpiModule(mod, options) {
  if (mod === undefined || mod === null) return;
  installSettingsGuard(mod?.SettingsManager, options);
  installSessionRoleGuard(mod?.AgentSession, options);
}

export function installBarrelGuard(root = globalThis, options = {}) {
  const holder = root[BARREL];
  if (holder !== undefined && holder !== null) {
    if (holder[MARK] === true) return false;
    if (holder.module !== undefined) patchSenpiModule(holder.module, options);
    let current = holder.module;
    Object.defineProperty(holder, "module", {
      configurable: true,
      enumerable: true,
      get: () => current,
      set: (value) => {
        if (value !== undefined) patchSenpiModule(value, options);
        current = value;
      },
    });
    Object.defineProperty(holder, MARK, { value: true });
    return true;
  }
  let current;
  const created = { promise: undefined, exports: undefined };
  Object.defineProperty(created, "module", {
    configurable: true,
    enumerable: true,
    get: () => current,
    set: (value) => {
      if (value !== undefined) patchSenpiModule(value, options);
      current = value;
    },
  });
  Object.defineProperty(created, MARK, { value: true });
  root[BARREL] = created;
  return true;
}

export default async function omoTaskNoFallback() {
  installRecordGuard();
  installBarrelGuard();
  const senpi = await import("@code-yeongyu/senpi");
  installSessionRoleGuard(senpi.AgentSession);
  if (!installSettingsGuard(senpi.SettingsManager) && senpi.SettingsManager?.prototype?.getRetryFallbackSettings?.[MARK] !== true) {
    throw new Error("task-no-fallback: SettingsManager.getRetryFallbackSettings not found; in-session fallback is NOT blocked");
  }
}
