// Read-only discovery and validation of existing roadmap projections against PB/src/roadmap-schema.mjs,
// producing and persisting roadmap-links.json inside <privateHubRoot> without modifying roadmap-schema.mjs.
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { validateRoadmapProjection } from '../roadmap-schema.mjs';
import { classifyProject, getCanonicalProject, privateCwd, UNCLASSIFIED_SLUG } from './identity.mjs';

export const ROADMAP_LINKS_FILE = 'roadmap-links.json';
const ROADMAP_ID_RE = /^rm[a-f0-9]{12}$/;

// Explicit owner mapping for the 8 registered roadmaps rooted under shared `기타 작업`.
export const DEFAULT_ROADMAP_LINK_MAP = Object.freeze({
  rm05ab2bff71c7: 'piomo-game-studio',
  rm082094573d26: 'memento-atlas',
  rm13dd4e9c6799: 'piomo-game-studio',
  rm1603668c63b4: 'piomo-game-studio',
  rm692e3e0b5831: 'memento-atlas',
  rm8193b04a1add: UNCLASSIFIED_SLUG,
  rmab98e329d8bc: 'piomo-game-studio',
  rmdce11099e02a: 'piomo-briefing',
});

export class RoadmapLinkError extends Error {
  constructor(code, message, details = null) {
    super(message);
    this.name = 'RoadmapLinkError';
    this.code = code;
    this.status = 400;
    this.details = details;
  }
}

function resolveLinkedProject(roadmapId, projectRoot, overrides) {
  if (overrides && Object.hasOwn(overrides, roadmapId)) {
    const slug = overrides[roadmapId];
    const canonical = getCanonicalProject(slug);
    if (!canonical) {
      throw new RoadmapLinkError('ERR_UNKNOWN_PROJECT', `Override slug is not canonical: ${slug}`, { roadmapId, slug });
    }
    return canonical;
  }
  const classified = classifyProject({ cwd: projectRoot });
  return getCanonicalProject(classified.projectSlug);
}

/**
 * Discovers and validates registered roadmaps from `roadmapsDir` (read-only).
 * Never modifies roadmap-schema.mjs or source roadmap definitions.
 */
export function discoverRoadmapLinks({
  roadmapsDir,
  overrides = DEFAULT_ROADMAP_LINK_MAP,
  now = () => new Date().toISOString(),
} = {}) {
  if (typeof roadmapsDir !== 'string' || !roadmapsDir.trim()) {
    throw new RoadmapLinkError('ERR_INVALID_INPUT', 'roadmapsDir is required');
  }
  let entries;
  try {
    entries = readdirSync(roadmapsDir, { withFileTypes: true });
  } catch (err) {
    if (err instanceof Error && err.code === 'ENOENT') {
      return { schemaVersion: 1, generatedAt: now(), count: 0, links: [] };
    }
    throw err;
  }

  const dirs = entries
    .filter((entry) => entry.isDirectory() && ROADMAP_ID_RE.test(entry.name))
    .map((entry) => entry.name)
    .sort();

  const links = [];
  for (const roadmapId of dirs) {
    const defPath = join(roadmapsDir, roadmapId, 'definition.json');
    if (!existsSync(defPath)) continue;
    let def;
    try {
      def = JSON.parse(readFileSync(defPath, 'utf8'));
    } catch (err) {
      if (!(err instanceof Error)) throw err;
      throw new RoadmapLinkError('ERR_ROADMAP_READ', `Failed reading roadmap ${roadmapId}: ${err.message}`, { roadmapId });
    }
    if (def?.schema !== 'omo-roadmap/1' || def.roadmapId !== roadmapId || !def.projection) {
      throw new RoadmapLinkError('ERR_ROADMAP_SCHEMA', `Invalid roadmap registry record: ${roadmapId}`, { roadmapId });
    }
    const validation = validateRoadmapProjection(def.projection);
    if (!validation.ok) {
      throw new RoadmapLinkError('ERR_ROADMAP_SCHEMA', `Roadmap projection failed schema validation: ${roadmapId}`, {
        roadmapId,
        errors: validation.errors,
      });
    }
    const canonical = resolveLinkedProject(roadmapId, def.projectRoot, overrides);
    const cwdInfo = typeof def.projectRoot === 'string' ? privateCwd(def.projectRoot) : null;
    links.push({
      roadmapId,
      projectSlug: canonical.projectSlug,
      canonicalProjectId: canonical.canonicalProjectId,
      registered: Boolean(def.registered),
      revision: Number.isSafeInteger(def.revision) ? def.revision : 0,
      projectionFile: basename(String(def.projectionPath ?? '')),
      projectRootHash: cwdInfo?.hash ?? null,
      projectionHash: typeof def.projectionHash === 'string' ? def.projectionHash : null,
      trackIds: validation.normalized.tracks.map((track) => track.id),
      stageCount: validation.normalized.stages.length,
      schemaValid: true,
    });
  }

  return {
    schemaVersion: 1,
    generatedAt: now(),
    count: links.length,
    links,
  };
}

function validateLinksDocument(doc) {
  if (!doc || typeof doc !== 'object' || doc.schemaVersion !== 1 || !Array.isArray(doc.links)) {
    throw new RoadmapLinkError('ERR_INVALID_LINKS_DOC', 'Invalid roadmap-links.json document');
  }
  const seen = new Set();
  for (const link of doc.links) {
    if (!link || typeof link !== 'object' || !ROADMAP_ID_RE.test(String(link.roadmapId ?? ''))) {
      throw new RoadmapLinkError('ERR_INVALID_LINKS_DOC', 'Invalid roadmapId in roadmap-links.json');
    }
    if (seen.has(link.roadmapId)) {
      throw new RoadmapLinkError('ERR_INVALID_LINKS_DOC', `Duplicate roadmapId: ${link.roadmapId}`);
    }
    seen.add(link.roadmapId);
    const canonical = getCanonicalProject(link.projectSlug);
    if (!canonical || canonical.canonicalProjectId !== link.canonicalProjectId) {
      throw new RoadmapLinkError('ERR_INVALID_LINKS_DOC', `Mismatched project identity for ${link.roadmapId}`);
    }
  }
  return doc;
}

/** Atomically saves roadmap-links.json inside `<privateHubRoot>` with zero `.stale-*` artifacts. */
export function saveRoadmapLinks(hubRootDir, linksDoc) {
  if (typeof hubRootDir !== 'string' || !hubRootDir.trim()) {
    throw new RoadmapLinkError('ERR_INVALID_INPUT', 'hubRootDir is required');
  }
  validateLinksDocument(linksDoc);
  mkdirSync(hubRootDir, { recursive: true });
  const targetPath = join(hubRootDir, ROADMAP_LINKS_FILE);
  const tmpPath = join(hubRootDir, `.roadmap-links.${randomBytes(6).toString('hex')}.tmp`);
  try {
    writeFileSync(tmpPath, `${JSON.stringify(linksDoc, null, 2)}\n`, 'utf8');
    renameSync(tmpPath, targetPath);
  } catch (err) {
    try { if (existsSync(tmpPath)) unlinkSync(tmpPath); }
    catch (cleanupErr) { if (!(cleanupErr instanceof Error)) throw cleanupErr; }
    throw err;
  }
  return targetPath;
}

export function loadRoadmapLinks(hubRootDir) {
  const targetPath = join(hubRootDir, ROADMAP_LINKS_FILE);
  let raw;
  try {
    raw = readFileSync(targetPath, 'utf8');
  } catch (err) {
    if (err instanceof Error && err.code === 'ENOENT') return null;
    throw err;
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    if (!(err instanceof Error)) throw err;
    throw new RoadmapLinkError('ERR_INVALID_LINKS_DOC', `Corrupt roadmap-links.json: ${err.message}`);
  }
  return validateLinksDocument(parsed);
}
