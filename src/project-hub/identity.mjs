// Immutable canonical project identity registry (19 canonical slugs incl. unclassified),
// deterministic prj_<uuid> compatibility IDs, non-leaking privateCwd(), and row conservation accounting.
import { createHash } from 'node:crypto';
import { posix, win32 } from 'node:path';
import { PROJECT_ID } from '../board-ledger.mjs';

export const UNCLASSIFIED_SLUG = 'unclassified';

const SHARED_WORKSPACE_MARKERS = new Set([
  '기타 작업',
  '%ea%b8%b0%ed%83%80%20%ec%9e%91%ec%97%85',
  'unclassified',
  'misc',
  'scratch',
]);

// Deterministic RFC 4122 UUIDv4-formatted compatibility ID passing PB/src/board-ledger.mjs PROJECT_ID.
export function canonicalProjectIdFor(slug) {
  if (typeof slug !== 'string' || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(slug)) {
    throw new TypeError(`Invalid canonical project slug: ${String(slug)}`);
  }
  const bytes = createHash('sha256').update(`omo-project-hub:v1:${slug}`).digest().subarray(0, 16);
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = bytes.toString('hex');
  const id = `prj_${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
  if (!PROJECT_ID.test(id)) throw new Error(`Derived projectId failed PROJECT_ID invariant: ${id}`);
  return id;
}

// Derived from the 19 unique project names observed in board-v1/registry.json (18 named + 기타 작업 -> unclassified).
const RAW_CANONICAL_SPECS = Object.freeze([
  ['delivery-copilot-android', 'Delivery Copilot Android', ['배달레이더', 'delivery-copilot', 'delivery-copilot-android-wt'], false],
  ['fanvote-174-catalog', 'Fanvote 174 Catalog', [], false],
  ['fanvote-visual-astra', 'Fanvote Visual Astra', [], false],
  ['game-tierlist-live', 'Game Tierlist Live', ['game-tierlist-live-wt'], false],
  ['game-tierlist-live-wt-data2027', 'Game Tierlist Live Data 2027', [], false],
  ['gomda-2026-madmovie', 'Gomda 2026 Madmovie', ['곰다보드', 'gomda'], false],
  ['integrate-174-deploy-20270101', 'Integrate 174 Deploy', [], false],
  ['memento-atlas', 'Memento Atlas', ['수세미 스튜디오', 'memento-atlas-wt'], false],
  ['moving-castle', 'Moving Castle', ['움직이는 성', 'moving-castle-wt'], false],
  ['obs-v043-subtitle-rootfix', 'OBS Subtitle Rootfix', ['obs-nr-v039-recovery', 'obs-nr-native-filter'], false],
  ['piomo-briefing', 'PiOMO Briefing', ['상황판', 'omo-briefing', 'piomo-briefing-wt'], false],
  ['piomo-early-compaction-mod', 'PiOMO Early Compaction Mod', [], false],
  ['piomo-game-studio', 'PiOMO Game Studio', ['3D 하네스', 'pi-game-studio-p0'], false],
  ['piomo-oracle-advisor-mod', 'PiOMO Oracle Advisor Mod', [], false],
  ['piomo-self-improvement-loop', 'PiOMO Self Improvement Loop', [], false],
  ['susemi-dori', 'Susemi Dori', ['도리', 'dori'], false],
  ['susemi-omo-harness', 'Susemi OMO Harness', [], false],
  ['voice-live-chat-android', 'Voice Live Chat Android', [], false],
  [UNCLASSIFIED_SLUG, 'Unclassified', ['기타 작업', '%EA%B8%B0%ED%83%80%20%EC%9E%91%EC%97%85', 'misc', 'scratch'], true],
]);

export const CANONICAL_PROJECTS = Object.freeze(
  RAW_CANONICAL_SPECS.map(([projectSlug, displayName, aliases, isUnclassified]) => Object.freeze({
    projectSlug,
    canonicalProjectId: canonicalProjectIdFor(projectSlug),
    displayName,
    aliases: Object.freeze([...aliases]),
    isUnclassified,
  })),
);

export const NAMED_CANONICAL_PROJECTS = Object.freeze(
  CANONICAL_PROJECTS.filter((project) => !project.isUnclassified),
);

const BY_SLUG = new Map(CANONICAL_PROJECTS.map((project) => [project.projectSlug, project]));
const BY_ID = new Map(CANONICAL_PROJECTS.map((project) => [project.canonicalProjectId, project]));
const ALIAS_TO_SLUG = new Map();

for (const project of CANONICAL_PROJECTS) {
  if (project.isUnclassified) continue;
  ALIAS_TO_SLUG.set(project.projectSlug.toLowerCase(), project.projectSlug);
  ALIAS_TO_SLUG.set(project.displayName.normalize('NFC').toLowerCase(), project.projectSlug);
  for (const alias of project.aliases) {
    ALIAS_TO_SLUG.set(alias.normalize('NFC').trim().toLowerCase(), project.projectSlug);
  }
}

export function getCanonicalProject(slug) {
  return typeof slug === 'string' ? (BY_SLUG.get(slug) ?? null) : null;
}

export function getCanonicalProjectById(projectId) {
  return typeof projectId === 'string' ? (BY_ID.get(projectId) ?? null) : null;
}

export function isCanonicalSlug(slug) {
  return typeof slug === 'string' && BY_SLUG.has(slug);
}

export function isNamedCanonicalSlug(slug) {
  const project = getCanonicalProject(slug);
  return project !== null && !project.isUnclassified;
}

function normalizeLookup(value) {
  return typeof value === 'string' ? value.normalize('NFC').trim().toLowerCase() : '';
}

function isSharedWorkspaceSegment(segment) {
  const norm = normalizeLookup(segment);
  if (!norm) return false;
  if (SHARED_WORKSPACE_MARKERS.has(norm)) return true;
  try {
    return SHARED_WORKSPACE_MARKERS.has(normalizeLookup(decodeURIComponent(norm)));
  } catch (err) {
    if (!(err instanceof URIError)) throw err;
    return false;
  }
}

function extractPathAlias(slashPath) {
  const segments = slashPath.split('/').filter(Boolean);
  if (segments.some((seg) => isSharedWorkspaceSegment(seg))) return UNCLASSIFIED_SLUG;
  const projectsIdx = segments.findIndex((seg) => seg.toLowerCase() === 'projects');
  if (projectsIdx >= 0 && segments[projectsIdx + 1]) {
    const candidate = normalizeLookup(segments[projectsIdx + 1]);
    return ALIAS_TO_SLUG.get(candidate) ?? UNCLASSIFIED_SLUG;
  }
  const leaf = segments.at(-1);
  return leaf ? (ALIAS_TO_SLUG.get(normalizeLookup(leaf)) ?? UNCLASSIFIED_SLUG) : UNCLASSIFIED_SLUG;
}

/**
 * Converts an absolute local path into a deterministic SHA-256 hash + non-leaking alias.
 * Never returns raw drive letters, usernames, or filesystem path components.
 */
export function privateCwd(rawPath) {
  if (typeof rawPath !== 'string') return null;
  const slash = rawPath.trim().normalize('NFC').replaceAll('\\', '/');
  if (!/^(?:[a-z]:\/|\/)/i.test(slash) || /[\0-\x1f]/.test(slash)) return null;
  const isWindows = /^(?:[a-z]:\/|\/\/[^/]+\/[^/]+)/i.test(slash);
  const normalized = isWindows ? win32.normalize(slash).toLowerCase() : posix.normalize(slash);
  const canonical = normalized.replace(/[\\/]$/, '');
  const hash = createHash('sha256').update(canonical).digest('hex');
  const token = `/cwd/${createHash('sha256').update(canonical).digest('base64url')}`;
  const alias = extractPathAlias(slash);
  return Object.freeze({ hash, token, alias });
}

/**
 * Classifies a project hint, name, or cwd into an immutable canonical slug or `unclassified`.
 * Shared workspaces such as `기타 작업` deterministically quarantine to `unclassified` with 0 false attribution.
 */
export function classifyProject(input) {
  const params = typeof input === 'string' ? { name: input } : (input ?? {});
  const unclassified = BY_SLUG.get(UNCLASSIFIED_SLUG);
  const rawCwd = params.cwd ?? params.path ?? null;
  const cwdInfo = typeof rawCwd === 'string' ? privateCwd(rawCwd) : null;

  for (const field of [params.projectSlug, params.name, params.hint]) {
    const norm = normalizeLookup(field);
    if (!norm) continue;
    if (isSharedWorkspaceSegment(norm) || norm.includes('기타 작업')) {
      return Object.freeze({
        projectSlug: UNCLASSIFIED_SLUG,
        canonicalProjectId: unclassified.canonicalProjectId,
        bucket: 'quarantined',
        reason: 'shared_workspace_unclassified',
        cwdHash: cwdInfo?.hash ?? null,
      });
    }
  }

  if (typeof rawCwd === 'string') {
    const slash = rawCwd.trim().normalize('NFC').replaceAll('\\', '/');
    if (slash.split('/').some((seg) => isSharedWorkspaceSegment(seg))) {
      return Object.freeze({
        projectSlug: UNCLASSIFIED_SLUG,
        canonicalProjectId: unclassified.canonicalProjectId,
        bucket: 'quarantined',
        reason: 'shared_workspace_path_unclassified',
        cwdHash: cwdInfo?.hash ?? null,
      });
    }
  }

  for (const field of [params.projectSlug, params.name, params.hint]) {
    const norm = normalizeLookup(field);
    if (!norm) continue;
    const matched = ALIAS_TO_SLUG.get(norm);
    if (matched) {
      const project = BY_SLUG.get(matched);
      return Object.freeze({
        projectSlug: project.projectSlug,
        canonicalProjectId: project.canonicalProjectId,
        bucket: 'mapped',
        reason: 'exact_match',
        cwdHash: cwdInfo?.hash ?? null,
      });
    }
  }

  if (cwdInfo && cwdInfo.alias !== UNCLASSIFIED_SLUG) {
    const project = BY_SLUG.get(cwdInfo.alias);
    return Object.freeze({
      projectSlug: project.projectSlug,
      canonicalProjectId: project.canonicalProjectId,
      bucket: 'mapped',
      reason: 'cwd_match',
      cwdHash: cwdInfo.hash,
    });
  }

  return Object.freeze({
    projectSlug: UNCLASSIFIED_SLUG,
    canonicalProjectId: unclassified.canonicalProjectId,
    bucket: 'quarantined',
    reason: 'unrecognized_or_ambiguous',
    cwdHash: cwdInfo?.hash ?? null,
  });
}

/**
 * Reconciles legacy board-v1/registry.json source rows with strict conservation accounting:
 * mapped + quarantined + excluded === total_rows_read.
 */
export function reconcileSourceRows(rows) {
  if (!Array.isArray(rows)) throw new TypeError('rows must be an array');
  let mapped = 0;
  let quarantined = 0;
  let excluded = 0;
  const bySlug = {};
  const items = [];

  for (const row of rows) {
    if (!row || typeof row !== 'object' || row.deleted === true || typeof row.name !== 'string' || !row.name.trim()) {
      excluded++;
      items.push({
        bucket: 'excluded',
        reason: row?.deleted === true ? 'deleted' : 'invalid_row',
        legacyProjectId: typeof row?.projectId === 'string' ? row.projectId : null,
        name: typeof row?.name === 'string' ? row.name : null,
      });
      continue;
    }

    const classified = classifyProject({ name: row.name, cwd: row.cwd });
    bySlug[classified.projectSlug] = (bySlug[classified.projectSlug] ?? 0) + 1;
    if (classified.bucket === 'mapped') {
      mapped++;
      items.push({
        bucket: 'mapped',
        projectSlug: classified.projectSlug,
        canonicalProjectId: classified.canonicalProjectId,
        reason: classified.reason,
        legacyProjectId: typeof row.projectId === 'string' ? row.projectId : null,
        name: row.name,
      });
    } else {
      quarantined++;
      items.push({
        bucket: 'quarantined',
        projectSlug: UNCLASSIFIED_SLUG,
        canonicalProjectId: classified.canonicalProjectId,
        reason: classified.reason,
        legacyProjectId: typeof row.projectId === 'string' ? row.projectId : null,
        name: row.name,
      });
    }
  }

  const total_rows_read = rows.length;
  if (mapped + quarantined + excluded !== total_rows_read) {
    throw new Error(`Conservation violation: ${mapped} + ${quarantined} + ${excluded} !== ${total_rows_read}`);
  }
  return { total_rows_read, mapped, quarantined, excluded, bySlug, items };
}
