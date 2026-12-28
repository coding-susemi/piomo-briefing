import { BoardError, PROJECT_ID, UUID } from './board-ledger.mjs';

export const LOOKUP_ID = /^[0-9A-HJKMNP-TV-Z]{12}$/;
const fields = {
  projectId: PROJECT_ID, reportId: UUID, pinId: UUID, decisionRef: UUID,
  lookupId: LOOKUP_ID, rev: /^[1-9][0-9]{0,15}$/,
};

// One grammar for both directions. A legacy report slug or a session name is
// never a route segment. Decision references, like pins, are opaque UUIDs.
const routes = [
  ['project', '/p/:projectId'],
  ['report', '/p/:projectId/r/:reportId/v/:rev'],
  ['report', '/p/:projectId/r/:reportId/v/:rev/pin/:pinId'],
  ['pin', '/pin/:pinId'],
  ['decision', '/decision/:decisionRef'],
  ['decision', '/p/:projectId/decision/:decisionRef'],
  ['lookup', '/l/:lookupId'],
  ['office', '/office'],
].map(([kind, template]) => {
  const parts = template.split('/');
  const keys = parts.filter(part => part.startsWith(':')).map(part => part.slice(1));
  return { kind, parts, keys };
});

// Accept raw paths or the file:// fragment only. URL normalization or percent
// decoding before this check would erase traversal and accept noncanonical URLs.
export function parseBoardRoute(raw) {
  if (typeof raw !== 'string' || raw.length > 256) return null;
  if (raw === '#office') return { kind: 'office' };
  const path = raw.replace(/^\/?#(?=\/)/, '');
  const values = path.split('/');
  for (const { kind, parts } of routes) {
    if (parts.length !== values.length) continue;
    const route = { kind };
    const valid = parts.every((part, i) => {
      const value = values[i];
      if (!part.startsWith(':')) return part === value;
      const key = part.slice(1);
      if (!fields[key].test(value)) return false;
      route[key] = key === 'rev' ? Number(value) : value;
      return key !== 'rev' || Number.isSafeInteger(route.rev);
    });
    if (valid) return route;
  }
  return null;
}

export function formatBoardRoute(route, { hash = false } = {}) {
  for (const { kind, parts, keys } of routes) {
    if (route?.kind !== kind || !Object.hasOwn(route, 'kind') || Object.keys(route).length !== keys.length + 1) continue;
    if (!keys.every(key => Object.hasOwn(route, key) && (key === 'rev'
      ? Number.isSafeInteger(route.rev) && route.rev > 0
      : typeof route[key] === 'string' && fields[key].test(route[key])))) continue;
    const path = parts.map(part => part.startsWith(':') ? route[part.slice(1)] : part).join('/');
    return hash ? `#${path}` : path;
  }
  throw new BoardError('BAD_ROUTE');
}
