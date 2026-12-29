// Canonical deep-link target resolution, non-disclosing denial shell, and report/lookup read envelopes.
import { ASSET_NAME_RE } from './assets.mjs';
import { BoardError, PROJECT_ID, UUID, boardEntries, readBoardFlags, requireId } from './board-ledger.mjs';
import { findDecisionByRef } from './board-decisions.mjs';
import { formatBoardRoute, parseBoardRoute } from './board-routes.mjs';
import { INTAKE, activeFeedback, readFeedback } from './feedback-store.mjs';
import { resolveLookup } from './lookup-store.mjs';
import { readProjectRegistry, resolveProject } from './project-registry.mjs';
import { readReportRevision } from './report-versions.mjs';

const DENIED_COPY = {
  403: ['접근할 수 없는 경로입니다', '이 대상은 현재 범위에서 열 수 없습니다.'],
  404: ['대상을 찾을 수 없습니다', '요청한 링크가 존재하지 않거나 열 수 없는 대상입니다.'],
  410: ['만료되었거나 삭제된 링크입니다', '이 링크는 더 이상 유효하지 않습니다.'],
  503: ['현재 연결할 수 없습니다', '상황판 호스트가 준비되지 않았습니다.'],
};
const NONCE_RE = /^[A-Za-z0-9+/]{22}==$/;

// Non-disclosing HTML error shell for denied /p/... and /l/... routes:
// fresh CSP nonce on <style>, zero private VM, zero board token, zero path/target echo.
export function deniedPageHtml(status, nonce) {
  const [heading, body] = DENIED_COPY[status] ?? DENIED_COPY[404];
  const nonceAttr = typeof nonce === 'string' && NONCE_RE.test(nonce) ? ` nonce="${nonce}"` : '';
  return '<!doctype html>\n<html lang="ko"><head><meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width, initial-scale=1">' +
    '<link rel="icon" href="data:,"><meta name="omo-briefing-mode" content="server">' +
    '<title>OMO 상황판</title>\n<style' + nonceAttr + '>\n' +
    'body{font-family:system-ui,sans-serif;margin:0;padding:48px 20px;background:#f8fafc;color:#0f172a}' +
    'main{max-width:460px;margin:0 auto;padding:24px;border:1px solid #cbd5e1;border-radius:12px;background:#fff}' +
    'h1{margin:0 0 8px;font-size:18px}p{margin:0 0 16px;color:#475569;font-size:14px}' +
    'a{display:inline-block;padding:8px 14px;border-radius:8px;background:#0f172a;color:#fff;text-decoration:none;font-size:14px}\n' +
    '</style></head>\n<body><main role="alert"><h1>' + heading + '</h1><p>' + body +
    '</p><a href="/">상황판 홈으로 이동</a></main></body></html>\n';
}

function findPinFeedback(store, pinId) {
  requireId(pinId, UUID);
  for (const fid of boardEntries(store, INTAKE).filter(name => UUID.test(name))) {
    const fb = readFeedback(store, fid);
    if (fb?.pins?.some(p => p.pinId === pinId)) return fb;
  }
  return null;
}

function verifyReportPin(store, report, pinId, at) {
  if (Array.isArray(report.payload?.pins)
    && report.payload.pins.some(p => (typeof p === 'string' ? p : p?.pinId) === pinId)) {
    return { ok: true };
  }
  const fb = findPinFeedback(store, pinId);
  if (!fb || fb.projectId !== report.projectId) return { ok: false, status: 404, code: 'NOT_FOUND' };
  if (fb.image?.rev != null && fb.image.rev !== report.rev) return { ok: false, status: 404, code: 'NOT_FOUND' };
  if (!activeFeedback(fb, at)) return { ok: false, status: 410, code: fb.deletedAt !== null ? 'DELETED' : 'EXPIRED' };
  return { ok: true };
}

export function resolveBoardRouteTarget(store, route, { at = Date.now(), canRead = () => true } = {}) {
  if (!route || typeof route !== 'object') return { status: 404, code: 'NOT_FOUND' };
  if (route.kind === 'office') return { status: 200, canonicalPath: '/office' };
  if (!readBoardFlags(store).projectDeepLinks) return { status: 403, code: 'UNAUTHORIZED' };
  if (route.kind === 'lookup') {
    const resolved = resolveLookup(store, route.lookupId, { authorized: true, canRead, at });
    if (resolved.status !== 200) return { status: resolved.status, code: resolved.code };
    const verified = resolveBoardRouteTarget(store, parseBoardRoute(resolved.path), { at, canRead });
    return verified.status === 200 ? { status: 200, canonicalPath: resolved.path } : verified;
  }
  if (canRead(Object.freeze(route)) !== true) return { status: 403, code: 'UNAUTHORIZED' };
  try {
    const canonicalPath = formatBoardRoute(route);
    if (route.kind === 'project') {
      resolveProject(readProjectRegistry(store), route.projectId);
      return { status: 200, canonicalPath };
    }
    if (route.kind === 'report') {
      const report = readReportRevision(store, { reportId: route.reportId, projectId: route.projectId, rev: route.rev });
      if (route.pinId) {
        const pin = verifyReportPin(store, report, route.pinId, at);
        if (!pin.ok) return { status: pin.status, code: pin.code };
      }
      return { status: 200, canonicalPath };
    }
    if (route.kind === 'pin') {
      const fb = findPinFeedback(store, route.pinId);
      if (!fb) return { status: 404, code: 'NOT_FOUND' };
      resolveProject(readProjectRegistry(store), fb.projectId);
      if (canRead(Object.freeze({ ...route, projectId: fb.projectId })) !== true) return { status: 403, code: 'UNAUTHORIZED' };
      if (!activeFeedback(fb, at)) return { status: 410, code: fb.deletedAt !== null ? 'DELETED' : 'EXPIRED' };
      return { status: 200, canonicalPath };
    }
    if (route.kind === 'decision') {
      const rec = findDecisionByRef(store, route.decisionRef);
      if (!rec) return { status: 404, code: 'NOT_FOUND' };
      if (route.projectId && rec.projectId !== route.projectId) return { status: 404, code: 'NOT_FOUND' };
      if (rec.projectId) {
        resolveProject(readProjectRegistry(store), rec.projectId);
        if (canRead(Object.freeze({ ...route, projectId: rec.projectId })) !== true) return { status: 403, code: 'UNAUTHORIZED' };
      }
      return { status: 200, canonicalPath };
    }
    return { status: 404, code: 'NOT_FOUND' };
  } catch (err) {
    if (err instanceof BoardError) return { status: err.status, code: err.code };
    throw err;
  }
}

export function resolveBoardLookupReply(store, lookupId, { at = Date.now(), forWrite = false, canRead = () => true } = {}) {
  if (!readBoardFlags(store).projectDeepLinks) return { status: 403, json: { ok: false, code: 'UNAUTHORIZED' } };
  const resolved = resolveLookup(store, lookupId, { authorized: true, canRead, at, forWrite });
  if (resolved.status !== 200) return { status: resolved.status, json: { ok: false, code: resolved.code } };
  const target = resolveBoardRouteTarget(store, parseBoardRoute(resolved.path), { at, canRead });
  if (target.status !== 200) return { status: target.status, json: { ok: false, code: target.code } };
  return { status: 200, canonicalPath: resolved.path, json: { ok: true, lookupId, path: resolved.path } };
}

function projectServerImages(payload) {
  if (!payload || !Array.isArray(payload.images)) return payload;
  return {
    ...payload,
    images: payload.images.map(img => {
      const sha = img?.sha256 ?? img?.sha;
      const ext = img?.ext ?? 'png';
      const name = `${sha}.${ext}`;
      return ASSET_NAME_RE.test(name) ? { ...img, src: `/assets/${name}` } : img;
    }),
  };
}

export function getBoardReportReply(store, { reportId, rev, projectId }, { canRead = () => true } = {}) {
  try {
    if (projectId !== undefined) {
      requireId(projectId, PROJECT_ID);
      if (typeof canRead !== 'function' || canRead(Object.freeze({ kind: 'report', projectId, reportId, rev })) !== true) {
        return { status: 403, json: { ok: false, code: 'UNAUTHORIZED' } };
      }
    }
    const report = readReportRevision(store, { reportId, rev, ...(projectId !== undefined ? { projectId } : {}) });
    const route = Object.freeze({ kind: 'report', projectId: report.projectId, reportId: report.reportId, rev: report.rev });
    if (typeof canRead !== 'function' || canRead(route) !== true) return { status: 403, json: { ok: false, code: 'UNAUTHORIZED' } };
    return {
      status: 200,
      canonicalPath: formatBoardRoute(route),
      json: { ok: true, ...report, payload: projectServerImages(report.payload) },
    };
  } catch (err) {
    if (err instanceof BoardError) return { status: err.status, json: { ok: false, code: err.code } };
    throw err;
  }
}
