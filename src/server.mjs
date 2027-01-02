// allow: SIZE_OK — existing HTTP router and shared write slot; the scoped change permits no additional module.
// Loopback-only board server: GET / (page), /data.json (view model), /events (SSE), /health, /memento/state,
// /profiles/state (profile switcher view model + target hashes) and guarded write routes
// POST /answer, /focus, /memento and /profiles. /direction-hub/ serves snapshot reads and a guarded action.
// `node:http` only. No CORS (no Access-Control-* header,
// OPTIONS stays 405), never serves data.js (a cross-site <script> could read it). Every other method/path is 405/404.
// GET / is the only HTML route: every response carries exactly one Content-Security-Policy whose fresh nonce is also
// on the page's combined <style>, every page script and the bootstrap script; other routes and refusals carry no CSP.
//
// A write route runs only when ALL of these hold, checked in this order; the first failure is answered and
// no callback runs (Host is checked first, for every route):
//   Sec-Fetch-Site === 'same-origin' (403) -> Origin === http://<Host> (403, 'null' included)
//   -> Content-Type application/json (415) -> X-Board-Token === token via timingSafeEqual (403)
//   -> at most one write in flight server-wide (429) -> bounded body read within bodyTimeoutMs (413/408)
//   -> a JSON object with exactly the allowed keys (400) -> onAnswer(body) / onFocus(body) -> {status, json}.
// The write slot stays taken until the callback itself settles: writeTimeoutMs only decides when the 504 is sent,
// it never cancels the callback or frees the slot, so at most one callback runs at any time (others get 429).
// /answer body: {id: positive integer, sessionId: string} + exactly one of option ('A'|'B'|'C') / text (string).
// /focus body: {sessionId: string}. /profiles body: {action: 'preview'|'apply', changes: [...],
// expected: {<target id>: sha256|null}, rosterRevision: integer >= 0}; the store validates the change
// kinds and resolves every target id itself, so no request value becomes a filesystem path.
// Responses are JSON {ok, code?} with the SECURE headers. Without a non-empty
// `token` and the matching callback a write route does not exist (405 like any other non-GET).
// GET /profiles/state has the Host check and the same Sec-Fetch-Site gate as /data.json; it is read-only
// and its values are redacted by the profiles store before they reach the wire.
//
// GET /assets/<64 hex>.<png|jpg|webp> (report images) has the Host and Sec-Fetch-Site gate of /data.json and is 404 unless
// assetAllowed(name) says the current model references it; the bytes come only from `assetsDir/<name>` (a regular file of
// <= 8 MiB whose sha256 is the name and whose magic bytes match the extension) with nosniff, a Content-Type from the
// extension and an immutable cache. Without assetsDir it is always 404.
// GET /convo/<sid>.json uses the same Host-first and Sec-Fetch-Site gates as assets and returns getConvo(sid)
// with SECURE headers, or 404 without a callback/card. The sid is validated, never decoded or used as a file path.
//
// createBoardServer({getPage, getViewModel, getConvo?, generation, portBase, portCount=10, preferPort?, assetsDir?, assetAllowed?,
//                    onError, onRecover, pingMs?, onClientCount?, createServer?,
//                    token?, onAnswer?, onFocus?, onProfiles?, profilesState?, bodyTimeoutMs=2000, writeTimeoutMs=10000})
//   -> {start(): Promise<{port}>, broadcast(vm), sendPaused(), close(): Promise<void>, clientCount(), address()}
//
// Error keys reported through onError(key, err) / cleared through onRecover(key):
//   'server:listen' - listen/server-level failures and NO_PORT; cleared by a successful listen
//   'server:sse'    - HTTP parser/request/response/socket failures and getPage/getViewModel/onAnswer/onFocus
//                     throwing or returning garbage; cleared by the next successful request, write or broadcast
// The only intentionally ignored errors are EADDRINUSE/EACCES while scanning ports.
//
// Project hub (opt-in: projectHubStore, a store or a function returning it; projectHubSyncBridge defaults to the
// process-wide src/project-hub/sync-bridge.mjs; getProjectHubAdcStatus is optional): GET /api/project-hub/* reads and
// /project-hub-panel.{mjs,css} assets have the Sec-Fetch-Site gate of /direction-hub/; POST /api/project-hub/actions
// and POST /api/ledger/sync are write routes with every guard above. The first successful listen calls
// triggerSync('server_startup') once; no timer is started. Without projectHubStore these routes do not exist and no
// project-hub state is opened.
import http from 'node:http';
import { open as openFile, lstat, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { timingSafeEqual, createHash, randomBytes } from 'node:crypto';
import { ASSET_NAME_RE, MIME, MAX_IMAGE_BYTES, sniffImage } from './assets.mjs';
import { readRoadmapArtifact } from './roadmap-publication.mjs';
import { readProjectArtifact } from './project-publication.mjs';
import { parseBoardRoute, formatBoardRoute } from './board-routes.mjs';
import { deniedPageHtml } from './board-deeplinks.mjs';
import { PROJECT_ID, UUID } from './board-ledger.mjs';
import { handleLessonAction, handleLessonGet, validLessonActionBody } from './board-lessons.mjs';
import { getMementoApi } from './memento-bridge.mjs';
import { createProjectHubApi, LEDGER_SYNC, PROJECT_HUB_ACTIONS, PROJECT_HUB_PREFIX } from './project-hub-api.mjs';
import * as processSyncBridge from './project-hub/sync-bridge.mjs';
import './project-hub/runtime-bootstrap.mjs';

const HOST = '127.0.0.1';
const MAX_CLIENTS = 16;
const MAX_SOCKETS = 64;
const PING_MS = 15000;
const CLOSE_BOUND_MS = 500;
const MAX_CLIENT_BACKLOG = 8 * 1024 * 1024; // >= 3 full board frames (MAX_VM_BYTES is 2 MiB in src/render.mjs); a stalled SSE reader is dropped instead of buffering forever
const GATED_PATHS = new Set(['/data.json', '/events', '/health', '/memento/state', '/profiles/state', '/projects/registry']);
const ASSET_PREFIX = '/assets/';
const CONVO_PREFIX = '/convo/';
const FEEDBACK_PREFIX = '/feedback/';
const LESSONS_PREFIX = '/lessons/';
const DIRECTION_PREFIX = '/direction-hub/';
const DIRECTION_ACTION = '/direction-hub/action';
const DIRECTION_MARKS = new Set(['ack', 'unack', 'defer', 'undefer', 'bookmark', 'unbookmark']);
const DIRECTION_KEY = /^[0-9a-f]{64}$/;
const DIRECTION_DETAIL = /^\/direction-hub\/detail\/(dh_[0-9a-f]{32})\.json$/;
const DIRECTION_READS = new Map([
  ['/direction-hub/latest.json', ['getLatest', []]],
  ['/direction-hub/inbox.json', ['queryInbox', ['key', 'page', 'limit', 'tier', 'filter']]],
  ['/direction-hub/tracks.json', ['queryTracks', ['key', 'page', 'limit', 'projectKey']]],
  ['/direction-hub/archive.json', ['queryArchive', ['key', 'page', 'limit', 'category', 'q', 'projectKey', 'dateRange', 'bookmarked']]],
]);
const DIRECTION_ENUMS = {
  tier: ['all', '1', '2', '3'],
  filter: ['all', 'unread', 'deferred', 'bookmarked'],
  category: ['all', 'implementation', 'plan', 'research', 'design', 'deferred'],
  dateRange: ['all', '7d', '30d', 'older'],
  bookmarked: ['0', '1'],
};
const MEMENTO_KEY = Symbol.for('omo.memento.api.v1');
const CONVO_SID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const FEEDBACK_JSON_RE = /^\/feedback\/([0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})\.json$/;
const FEEDBACK_IMAGE_RE = /^\/feedback\/([0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})\/image\/([0-9a-f]{64})(?:\.png)?$/;
const BOARD_RESOLVE_RE = /^\/board\/resolve\/([0-9A-HJKMNP-TV-Z]{12})\.json$/;
const BOARD_REPORT_RE = /^\/board\/report\/([0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})\/v\/([1-9][0-9]{0,15})\.json$/;
const PROJECT_DETAIL_RE = /^\/project-data\/[a-f0-9]{64}\/detail-(prj_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})\.json$/;
const PROJECT_INDEX_RE = /^\/project-data\/[a-f0-9]{64}\/index-\d+\.json$/;
const PROJECT_HUB_PANEL_ASSETS = new Map([
  ['/project-hub-panel.mjs', Object.freeze({
    path: fileURLToPath(new URL('./page/project-hub-panel.mjs', import.meta.url)),
    type: 'text/javascript; charset=utf-8',
  })],
  ['/project-hub-panel.css', Object.freeze({
    path: fileURLToPath(new URL('./page/project-hub-panel.css', import.meta.url)),
    type: 'text/css; charset=utf-8',
  })],
]);
const SITE_OK = new Set(['same-origin', 'none']);
const MAX_BODY_BYTES = 4096;
const MAX_ANSWER_BYTES = 65536;
const MAX_PROFILES_BYTES = 65536;
const MAX_FEEDBACK_BASE64 = 11_184_812;
const MAX_FEEDBACK_BYTES = 11_250_348; // 11,184,812 B base64 (8 MiB PNG) + 65,536 B metadata
const BODY_TIMEOUT_MS = 2000;
const FEEDBACK_BODY_TIMEOUT_MS = 15000;
const WRITE_TIMEOUT_MS = 10000; // after this a still-running write callback is answered 504; it keeps the write slot until it settles
const ANSWER_KEYS = new Set(['id', 'sessionId', 'option', 'text', 'values', 'action']);
const PROFILES_KEYS = new Set(['action', 'changes', 'expected', 'rosterRevision']);
const ANNOTATION_KEYS = new Set(['kind', 'sessionId', 'requestId', 'text']);
const FEEDBACK_KEYS = new Set(['projectId', 'feedbackId', 'imageBase64', 'redactionReviewed', 'redactionBoxes', 'pins', 'stageId', 'expiresAt', 'crop', 'rotation', 'buildId', 'rev']);
const FEEDBACK_ACTION_KEYS = new Set(['projectId', 'feedbackId', 'pinId', 'action', 'expectedRevision']);
const FEEDBACK_ACTIONS = new Set(['in_progress', 'review_requested', 'resolve', 'confirm_resolved', 'reopen', 'retry', 'delete']);
const TELEMETRY_KEYS = new Set(['action', 'source', 'outcome']);
const BOARD_DECISION_KEYS = new Set(['requestId', 'reportId', 'expectedReportRev', 'decisionRef', 'answer']);
const BOARD_DECISION_ANSWER_KEYS = new Set(['option', 'text', 'values', 'action']);
const REGISTRY_SPECS = {
  create: { req: ['action', 'requestId', 'expectedRevision', 'name', 'ownerSessionId'], opt: [] },
  tombstone: { req: ['action', 'requestId', 'expectedRevision', 'projectId'], opt: [] },
  bind: { req: ['action', 'requestId', 'expectedRevision', 'projectId', 'assigneeSessionId', 'incarnationId'], opt: ['stageId', 'capability'] },
  route: { req: ['action', 'requestId', 'expectedRevision', 'itemId'], opt: ['projectId', 'stageId', 'capability'] },
  rebind_triage: { req: ['action', 'requestId', 'expectedRevision', 'triageId', 'projectId', 'assigneeSessionId', 'incarnationId'], opt: [] },
};
const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const ANSWER_OPTIONS = new Set(['A', 'B', 'C']);
const WRITE_TIMED_OUT = Symbol('write timed out');
const LEGACY_TOO_LARGE = Symbol('legacy body too large');
const DUPLICATE_KEY = Symbol('duplicate JSON key');
const UTF8 = new TextDecoder('utf-8', { fatal: true });
const SECURE = {
  'Cache-Control': 'no-store',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'X-Content-Type-Options': 'nosniff',
};
const SOCKET_DISCONNECT_CODES = new Set(['ECONNRESET', 'EPIPE']);

function directionQuery(query, fields) {
  const opts = {};
  for (const [name, value] of new URLSearchParams(query)) {
    if (!fields.includes(name) || Object.hasOwn(opts, name)) return null;
    if (DIRECTION_ENUMS[name] && !DIRECTION_ENUMS[name].includes(value)) return null;
    if (name === 'key' && !DIRECTION_KEY.test(value)) return null;
    if (name === 'projectKey' && !/^[a-zA-Z0-9_-]{1,128}$/.test(value)) return null;
    if (name === 'q' && [...value].length > 100) return null;
    if (name === 'page' || name === 'limit') {
      const n = Number(value);
      if (!/^\d+$/.test(value) || !Number.isSafeInteger(n) || (name === 'limit' && (n < 1 || n > 50))) return null;
      opts[name] = n;
    } else opts[name] = name === 'bookmarked' ? value === '1' : value;
  }
  return opts;
}

// Exact Content-Security-Policy for the served HTML page: the fresh per-response nonce is the only script/style authority.
// Inline style attributes stay allowed (the page's style= sites and the data: favicon), and the page connects only to itself.
export function cspHeader(nonce) {
  return "default-src 'none'; base-uri 'none'; object-src 'none'; frame-ancestors 'none'; form-action 'none'; " +
    `script-src 'nonce-${nonce}'; script-src-attr 'none'; style-src 'nonce-${nonce}'; style-src-attr 'unsafe-inline'; ` +
    "connect-src 'self'; img-src 'self' data:; frame-src 'none'; worker-src 'none'";
}

// JSON.parse checks the grammar first. Walk its raw tokens without recursion so a repeated member cannot be
// hidden by last-wins parsing, string contents, escaped quotes, or alternate Unicode spellings of a key.
// String values are skipped via indexOf('"', i) handling escapes so 11 MiB base64 never stalls the event loop.
function duplicateAnswerKey(text, trackValues = true) {
  const stack = [];
  for (let i = 0; i < text.length; i++) {
    const c = text[i], parent = stack.at(-1);
    if (c === '{' || c === '[') {
      stack.push({ keys: c === '{' ? new Set() : null, key: null,
        inValues: trackValues && stack.length === 1 && parent.key === 'values',
        field: parent?.field ?? (parent?.inValues ? parent.key : null) });
    } else if (c === '}' || c === ']') {
      stack.pop();
    } else if (c === '"') {
      const start = i++;
      for (;;) {
        const q = text.indexOf('"', i);
        if (q < 0) { i = text.length; break; }
        let bs = 0;
        for (let k = q - 1; k >= start + 1 && text.charCodeAt(k) === 92; k--) bs++;
        if ((bs & 1) === 0) { i = q; break; }
        i = q + 1;
      }
      const end = i + 1;
      let next = end;
      while (next < text.length) {
        const cc = text.charCodeAt(next);
        if (cc !== 32 && cc !== 9 && cc !== 10 && cc !== 13) break;
        next++;
      }
      if (text[next] !== ':') continue; // a string value never contributes a member name
      const key = JSON.parse(text.slice(start, end));
      if (parent.keys.has(key)) return { field: parent.field ?? (parent.inValues ? key : null) };
      parent.keys.add(key);
      parent.key = key;
    }
  }
  return null;
}

function sanitizeReadOnlyMemento(source) {
  let value;
  try {
    value = typeof source === 'function' ? source() : source;
  } catch (err) {
    if (!(err instanceof Error)) throw err;
    return null;
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  let raw;
  if (MEMENTO_KEY in value) raw = value[MEMENTO_KEY];
  else if (value.host !== undefined) raw = value.host && typeof value.host === 'object' ? value.host[MEMENTO_KEY] : null;
  else if (value.mementoApi !== undefined) raw = value.mementoApi;
  else if (value.api !== undefined) raw = value.api;
  else raw = value;
  if (!raw || typeof raw !== 'object') return null;
  const resolved = getMementoApi({ [MEMENTO_KEY]: raw });
  if (resolved.ok) {
    return Object.freeze({
      version: resolved.value.version,
      features: Object.freeze([...resolved.value.features]),
      state: () => resolved.value.state(),
      handle: () => { throw Object.assign(new Error('FORBIDDEN_MEMENTO_WRITE'), { code: 'FORBIDDEN_MEMENTO_WRITE' }); },
    });
  }
  return resolved.code === 'API_VERSION_UNSUPPORTED' ? Object.freeze({ version: raw.version }) : null;
}

function retractionBroadcastPayload(info) {
  return {
    kind: 'lesson_retracted',
    projectId: typeof info?.projectId === 'string' ? info.projectId : null,
    candidateId: typeof info?.candidateId === 'string' ? info.candidateId : null,
    subjectId: typeof info?.subjectId === 'string' ? info.subjectId : null,
    reason: typeof info?.reason === 'string' ? info.reason : null,
    gen: Number.isSafeInteger(info?.gen) ? info.gen : null,
    flaggedCards: Array.isArray(info?.flaggedCards)
      ? info.flaggedCards.map((c) => ({
          cardId: typeof c?.cardId === 'string' ? c.cardId : null,
          cardRev: Number.isSafeInteger(c?.cardRev) ? c.cardRev : null,
          ownerActionRequired: c?.ownerActionRequired === true,
          autoSetStatus: false,
        }))
      : [],
    autoSetStatusCalled: false,
  };
}

function safeLessonError(err) {
  const code = typeof err?.code === 'string' && /^[A-Z0-9_]{1,48}$/.test(err.code) ? err.code : 'LESSON_ERROR';
  return Object.assign(new Error(`lesson route error: ${code}`), { code });
}

export function createBoardServer(options) {
  const {
    getPage,
    getViewModel,
    getConvo,
    roadmapStateDir,
    projectStateDir,
    generation,
    portBase,
    portCount = 10,
    preferPort,
    onError = () => {},
    onRecover = () => {},
    onClientCount = () => {},
    token,
    onAnswer,
    onFocus,
    onProfiles,
    profilesState,
    onMementoState,
    onMemento,
    onFeedback,
    onFeedbackAction,
    getFeedback,
    getFeedbackImage,
    privateAssetsDir,
    getProjectsRegistry,
    onProjectsRegistry,
    onOfficeTelemetry,
    resolveBoardRoute,
    resolveBoardLookup,
    getBoardReport,
    onBoardDecision,
    canReadProject,
    directionHub,
    projectHubStore,
    projectHubSyncBridge = processSyncBridge,
    getProjectHubAdcStatus,
    lessons,
    bodyTimeoutMs = BODY_TIMEOUT_MS,
    feedbackBodyTimeoutMs = FEEDBACK_BODY_TIMEOUT_MS,
    writeTimeoutMs = WRITE_TIMEOUT_MS,
    pingMs = PING_MS,
    createServer = (handler) => http.createServer(handler),
    assetsDir,
    assetAllowed,
  } = options;

  let server = null;
  let port = 0;
  let closed = false;
  let closePromise = null;
  let pingTimer = null;
  let lastVm = null;
  let lastSeq = 0;
  let broadcasts = 0;
  let pending = 0;
  const clients = new Set();
  const outstandingSse = { value: false };
  const tokenBytes = typeof token === 'string' && token !== '' ? Buffer.from(token) : null;
  const writeHandlers = new Map();
  if (tokenBytes && typeof onAnswer === 'function') writeHandlers.set('/answer', onAnswer);
  if (tokenBytes && typeof onFocus === 'function') writeHandlers.set('/focus', onFocus);
  if (tokenBytes && typeof onProfiles === 'function') writeHandlers.set('/profiles', onProfiles);
  if (tokenBytes && typeof onMemento === 'function') writeHandlers.set('/memento', onMemento);
  if (tokenBytes && typeof onFeedback === 'function') writeHandlers.set('/feedback', onFeedback);
  if (tokenBytes && typeof onFeedbackAction === 'function') writeHandlers.set('/feedback/action', onFeedbackAction);
  if (tokenBytes && typeof onProjectsRegistry === 'function') writeHandlers.set('/projects/registry', onProjectsRegistry);
  function hasLessons() {
    if (!lessons) return false;
    if (typeof lessons === 'function') return typeof lessons.enabled === 'function' ? lessons.enabled() : true;
    return typeof lessons === 'object';
  }
  function resolveLessonsCtx(op) {
    if (!hasLessons()) return null;
    const ctx = typeof lessons === 'function' ? lessons(op) : lessons;
    return ctx && typeof ctx === 'object' ? ctx : null;
  }
  function resolveVerifiedActor(ctx, authenticated) {
    if (!authenticated || !tokenBytes) return null;
    const raw = typeof ctx.actor === 'function' ? ctx.actor() : ctx.actor;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    if (raw.authorized !== true || typeof raw.sessionId !== 'string' || raw.sessionId === '') return null;
    return Object.freeze({ sessionId: raw.sessionId, authorized: true });
  }
  if (tokenBytes && typeof onOfficeTelemetry === 'function') writeHandlers.set('/telemetry/office', onOfficeTelemetry);
  if (tokenBytes && typeof onBoardDecision === 'function') writeHandlers.set('/board/decision', onBoardDecision);
  if (tokenBytes && typeof directionHub?.onAction === 'function') {
    writeHandlers.set(DIRECTION_ACTION, body => {
      if (typeof canReadProject === 'function' && canReadProject(null) !== true) {
        return { status: 403, json: { ok: false, code: 'UNAUTHORIZED' } };
      }
      return directionHub.onAction(body);
    });
  }
  const projectHub = projectHubStore ? createProjectHubApi({
    store: projectHubStore,
    syncBridge: projectHubSyncBridge,
    getAdcStatus: getProjectHubAdcStatus,
    onError: err => report('server:sse', err),
  }) : null;
  const projectHubDenied = () => typeof canReadProject === 'function' && canReadProject(null) !== true;
  if (tokenBytes && projectHub) {
    writeHandlers.set(PROJECT_HUB_ACTIONS, body => (projectHubDenied()
      ? { status: 403, json: { ok: false, code: 'UNAUTHORIZED' } } : projectHub.action(body)));
    writeHandlers.set(LEDGER_SYNC, () => (projectHubDenied()
      ? { status: 403, json: { ok: false, code: 'UNAUTHORIZED' } } : projectHub.sync()));
  }
  if (tokenBytes && lessons) {
    writeHandlers.set('/lessons/action', Object.assign(
      (body, auth) => runLessonAction(body, auth),
      { enabled: hasLessons },
    ));
  }
  let writeInFlight = false;
  const idleWaiters = new Set();

  function releaseWrite() {
    writeInFlight = false;
    for (const resolve of idleWaiters) resolve();
    idleWaiters.clear();
  }

  function idle() {
    return writeInFlight ? new Promise((resolve) => idleWaiters.add(resolve)) : Promise.resolve();
  }

  // A host callback that throws must never take the lead conversation down.
  function safe(fn, ...args) {
    try {
      fn(...args);
    } catch (e) {
      process.emitWarning(`omo-briefing server callback failed: ${e && e.message}`);
    }
  }
  function report(key, err) {
    if (key === 'server:sse') outstandingSse.value = true;
    safe(onError, key, err instanceof Error ? err : new Error(String(err)));
  }
  function recoverSse() {
    if (!outstandingSse.value) return;
    outstandingSse.value = false;
    safe(onRecover, 'server:sse');
  }
  function notifyCount() {
    safe(onClientCount, clients.size);
  }

  function send(res, status, type, body, extra) {
    res.writeHead(status, {
      'Content-Type': type,
      'Content-Length': Buffer.byteLength(body),
      ...SECURE,
      ...extra,
    });
    res.end(body);
  }
  const plain = (res, status, text, extra) => send(res, status, 'text/plain; charset=utf-8', text, extra);
  function json(res, status, body, extra) {
    if (res.destroyed || res.writableEnded) return; // the client left while a write was in progress
    send(res, status, 'application/json; charset=utf-8', JSON.stringify(body), extra);
  }

  function hostAllowed(host) {
    if (typeof host !== 'string') return false;
    const h = host.toLowerCase();
    return h === `127.0.0.1:${port}` || h === `localhost:${port}`;
  }

  const dataFrame = (vm) => `event: data\ndata: ${JSON.stringify(vm)}\n\n`;

  function track(vm) {
    lastVm = vm;
    if (vm && Number.isInteger(vm.seq)) lastSeq = vm.seq;
  }

  function dropClient(client) {
    if (clients.delete(client)) notifyCount();
  }

  function writeClient(client, text) {
    const { res } = client;
    if (res.destroyed || res.writableEnded) return false;
    res.write(text);
    if (res.writableLength > MAX_CLIENT_BACKLOG) {
      res.destroy(new Error('SSE client is not reading (backlog over limit)'));
      return false;
    }
    return true;
  }

  // The bytes of a referenced asset, or null (404). Serving is content-addressed: the bytes read must hash (sha256) to the
  // 64-hex name and sniff as the type of its extension, so whatever file a junction, link or race substitutes, only the
  // exact bytes the model references can ever be sent. Defence in depth on the OPENED handle: assetsDir must be a real
  // directory (no link/junction) with the same identity before and after the open, and the regular non-link file now at
  // assetsDir/<name> must be the very file the handle has (same dev+ino).
  const ASSET_MISSING = new Set(['ENOENT', 'ENOTDIR', 'EISDIR', 'EPERM', 'EACCES', 'ELOOP', 'EINVAL']);
  const sameFile = (a, b) => a.dev === b.dev && a.ino === b.ino;
  const realDir = async (dir) => {
    const st = await lstat(dir, { bigint: true });
    return st.isDirectory() && !st.isSymbolicLink() ? st : null;
  };
  async function readAssetFrom(dir, { name, sha, ext }) {
    const file = join(dir, name);
    let fh;
    let before;
    try {
      before = await realDir(dir);
      if (!before) return null;
      fh = await openFile(file, 'r');
    } catch (err) {
      if (err && ASSET_MISSING.has(err.code)) return null;
      throw err;
    }
    try {
      const st = await fh.stat({ bigint: true });
      if (!st.isFile() || st.size > BigInt(MAX_IMAGE_BYTES)) return null;
      const after = await realDir(dir);
      if (!after || !sameFile(before, after)) return null;
      const leaf = await lstat(file, { bigint: true });
      if (!leaf.isFile() || leaf.isSymbolicLink() || !sameFile(leaf, st)) return null;
      const buf = await fh.readFile();
      if (buf.length > MAX_IMAGE_BYTES || createHash('sha256').update(buf).digest('hex') !== sha) return null;
      return sniffImage(buf).ext === ext ? buf : null;
    } catch (err) {
      if (err && ASSET_MISSING.has(err.code)) return null;
      throw err;
    } finally {
      await fh.close();
    }
  }

  async function serveAsset(res, pathname) {
    const name = pathname.slice(ASSET_PREFIX.length);
    const m = ASSET_NAME_RE.exec(name);
    if (!m || typeof assetsDir !== 'string' || typeof assetAllowed !== 'function' || !(await assetAllowed(name))) {
      plain(res, 404, 'not found');
      return;
    }
    const body = await readAssetFrom(assetsDir, { name, sha: m[1], ext: m[2] });
    if (!body) {
      plain(res, 404, 'not found');
      return;
    }
    send(res, 200, MIME[m[2]], body, { 'Cache-Control': 'max-age=31536000, immutable' });
  }

  async function serveFeedbackImage(req, res, { fid, sha }) {
    if (req.headers['sec-fetch-site'] !== 'same-origin') {
      json(res, 403, { ok: false, code: 'FORBIDDEN_SITE' });
      return;
    }
    if (!tokenBytes || !tokenMatches(req.headers['x-board-token'])) {
      json(res, 403, { ok: false, code: 'FORBIDDEN_TOKEN' });
      return;
    }
    if (typeof privateAssetsDir !== 'string' || typeof getFeedbackImage !== 'function') {
      plain(res, 404, 'not found');
      return;
    }
    const auth = await getFeedbackImage(fid, sha);
    if (auth && Number.isInteger(auth.status) && auth.json && typeof auth.json === 'object') {
      json(res, auth.status, auth.json);
      return;
    }
    if (!auth || auth.ok !== true) {
      plain(res, 404, 'not found');
      return;
    }
    const body = await readAssetFrom(privateAssetsDir, { name: `${sha}.png`, sha, ext: 'png' });
    if (!body) {
      plain(res, 404, 'not found');
      return;
    }
    send(res, 200, MIME.png, body);
    recoverSse();
  }

  async function serveEvents(req, res) {
    if (clients.size + pending >= MAX_CLIENTS) {
      plain(res, 503, 'too many live connections', { 'Retry-After': '5' });
      return;
    }
    pending += 1;
    const seen = broadcasts;
    let vm;
    try {
      vm = await getViewModel();
    } finally {
      pending -= 1;
    }
    if (res.destroyed || (res.socket && res.socket.destroyed)) return; // client left while we were reading the model
    if (broadcasts !== seen) vm = lastVm; // a broadcast landed meanwhile: never send the stale model
    else track(vm);
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
      ...SECURE,
    });
    res.flushHeaders();
    const client = { res };
    clients.add(client);
    res.once('close', () => dropClient(client));
    notifyCount();
    writeClient(client, `retry: 1000\n\n${dataFrame(vm)}`);
    recoverSse();
  }

  function tokenMatches(given) {
    if (typeof given !== 'string') return false;
    const bytes = Buffer.from(given);
    return bytes.length === tokenBytes.length && timingSafeEqual(bytes, tokenBytes);
  }

  // First failing header guard as [status, code], or null when every one holds. The Host header was
  // already checked by route(), so it is a string equal to 127.0.0.1:<port> or localhost:<port>.
  function headerRefusal(req) {
    const h = req.headers;
    if (h['sec-fetch-site'] !== 'same-origin') return [403, 'FORBIDDEN_SITE'];
    if (h.origin !== `http://${h.host.toLowerCase()}`) return [403, 'FORBIDDEN_ORIGIN'];
    const type = String(h['content-type'] ?? '').split(';')[0].trim().toLowerCase();
    if (type !== 'application/json') return [415, 'UNSUPPORTED_TYPE'];
    if (!tokenMatches(h['x-board-token'])) return [403, 'FORBIDDEN_TOKEN'];
    return null;
  }

  // Resolves {buf}, {status, code} (413/408) or {aborted: true} (the client went away; nothing to answer).
  function readBody(req, pathname) {
    const maxBytes = pathname === '/feedback' ? MAX_FEEDBACK_BYTES
      : pathname === '/profiles' ? MAX_PROFILES_BYTES
      : pathname === '/answer' || pathname === '/board/decision' || pathname === PROJECT_HUB_ACTIONS
        ? MAX_ANSWER_BYTES : MAX_BODY_BYTES;
    const timeoutMs = pathname === '/feedback' ? feedbackBodyTimeoutMs : bodyTimeoutMs;
    return new Promise((resolve) => {
      if (Number(req.headers['content-length']) > maxBytes) {
        resolve({ status: 413, code: 'TOO_LARGE' });
        return;
      }
      const chunks = [];
      let size = 0;
      let done = false;
      const finish = (result) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve(result);
      };
      const timer = setTimeout(finish, timeoutMs, { status: 408, code: 'TIMEOUT' });
      timer.unref();
      req.on('data', (chunk) => {
        size += chunk.length;
        if (size > maxBytes) finish({ status: 413, code: 'TOO_LARGE' });
        else if (!done) chunks.push(chunk);
      });
      req.once('end', () => finish({ buf: Buffer.concat(chunks) }));
      req.once('close', () => finish({ aborted: true }));
    });
  }

  function validAnswer(b) {
    if (b.kind === 'annotation') {
      const keys = Object.keys(b);
      return keys.length === ANNOTATION_KEYS.size && keys.every((k) => ANNOTATION_KEYS.has(k))
        && typeof b.sessionId === 'string' && typeof b.requestId === 'string' && UUID_V4.test(b.requestId)
        && typeof b.text === 'string';
    }
    if (!Object.keys(b).every((k) => ANSWER_KEYS.has(k))) return false;
    if (!Number.isSafeInteger(b.id) || b.id <= 0 || typeof b.sessionId !== 'string') return false;
    const hasOption = Object.hasOwn(b, 'option');
    const hasText = Object.hasOwn(b, 'text');
    const hasValues = Object.hasOwn(b, 'values');
    if (Object.hasOwn(b, 'action')) return !hasOption && !hasText && !hasValues && (b.action === 'hold' || b.action === 'reopen');
    if (Number(hasOption) + Number(hasText) + Number(hasValues) !== 1) return false;
    // The callback validates these keys and values against the stored decision, never the client's field spec.
    if (hasValues) return b.values !== null && typeof b.values === 'object' && !Array.isArray(b.values);
    return hasOption ? ANSWER_OPTIONS.has(b.option) : typeof b.text === 'string';
  }
  function validFocus(b) {
    const keys = Object.keys(b);
    return keys.length === 1 && keys[0] === 'sessionId' && typeof b.sessionId === 'string';
  }
  // Content normalization and target authorization belong to the owner-state transaction.
  function validDirectionAction(b) {
    const keys = Object.keys(b);
    if (!['action', 'requestId', 'targetId', 'expectedVersion', 'expectedRevision'].every(k => keys.includes(k))
      || typeof b.requestId !== 'string' || !UUID.test(b.requestId)
      || typeof b.targetId !== 'string' || !/^dh_[0-9a-f]{32}$/.test(b.targetId)
      || typeof b.expectedVersion !== 'string' || !DIRECTION_KEY.test(b.expectedVersion)
      || !Number.isSafeInteger(b.expectedRevision) || b.expectedRevision < 0) return false;
    if (DIRECTION_MARKS.has(b.action)) return keys.length === 5;
    if (keys.length !== 6) return false;
    if (b.action === 'memo_add') return keys.includes('text') && typeof b.text === 'string';
    return (b.action === 'memo_complete' || b.action === 'memo_remove')
      && keys.includes('memoId') && typeof b.memoId === 'string' && UUID.test(b.memoId);
  }
  // Shape only: the profiles store validates every change kind and target id. Values in the
  // body are never used as paths.
  function validProfiles(b) {
    const keys = Object.keys(b);
    return keys.length === PROFILES_KEYS.size && keys.every((key) => PROFILES_KEYS.has(key))
      && (b.action === 'preview' || b.action === 'apply')
      && Array.isArray(b.changes)
      && typeof b.expected === 'object' && b.expected !== null && !Array.isArray(b.expected)
      && Number.isInteger(b.rosterRevision) && b.rosterRevision >= 0;
  }
  function validMemento(b) {
    const keys = Object.keys(b);
    return keys.length === 5 && ['action', 'id', 'status', 'rev', 'requestId'].every(k => keys.includes(k))
      && b.action === 'setStatus' && typeof b.id === 'string' && typeof b.status === 'string'
      && Number.isInteger(b.rev) && b.rev >= 1 && typeof b.requestId === 'string' && b.requestId !== '';
  }
  // The transport owns strict reply propagation, not card storage or API error classification.
  function validMementoReply(result) {
    const { status, json: b } = result;
    if (Array.isArray(b)) return false;
    const keys = Object.keys(b);
    if (status === 200) return keys.length === 3 && keys.includes('ok') && keys.includes('rev') && keys.includes('discord')
      && b.ok === true && Number.isInteger(b.rev) && b.rev >= 1 && ['pushed', 'pending', 'off', 'conflict'].includes(b.discord);
    const codes = { 400: ['BAD_REQUEST', 'UNKNOWN_CARD', 'BAD_STATUS'], 409: ['STALE', 'BUSY'],
      500: ['WRITE_FAILED'], 501: ['MEMENTO_UNAVAILABLE', 'API_VERSION_UNSUPPORTED'] };
    // Host lifecycle refusals are generated by server-host, before the API is called.
    if ((status === 503 && b.code === 'PAUSED') || (status === 429 && b.code === 'BUSY')) {
      return keys.length === 2 && keys.includes('ok') && b.ok === false;
    }
    if (!codes[status]?.includes(b.code) || b.ok !== false || !keys.includes('ok') || !keys.includes('code')) return false;
    return b.code === 'STALE' ? keys.length === 3 && Number.isInteger(b.rev) && b.rev >= 1 : keys.length === 2;
  }
  function validFeedback(b) {
    const keys = Object.keys(b);
    return keys.every((k) => FEEDBACK_KEYS.has(k))
      && typeof b.projectId === 'string' && typeof b.feedbackId === 'string'
      && typeof b.imageBase64 === 'string' && b.imageBase64.length > 0 && b.imageBase64.length <= MAX_FEEDBACK_BASE64
      && b.redactionReviewed === true && Array.isArray(b.redactionBoxes)
      && Array.isArray(b.pins) && b.pins.length >= 1 && b.pins.length <= 3;
  }
  function validFeedbackAction(b) {
    const keys = Object.keys(b);
    return keys.length === FEEDBACK_ACTION_KEYS.size && keys.every((k) => FEEDBACK_ACTION_KEYS.has(k))
      && typeof b.projectId === 'string' && typeof b.feedbackId === 'string' && typeof b.pinId === 'string'
      && FEEDBACK_ACTIONS.has(b.action) && Number.isSafeInteger(b.expectedRevision) && b.expectedRevision >= 1;
  }
  function validProjectsRegistry(b) {
    const spec = typeof b.action === 'string' && Object.hasOwn(REGISTRY_SPECS, b.action) ? REGISTRY_SPECS[b.action] : null;
    if (!spec) return false;
    const keys = Object.keys(b);
    if (!spec.req.every((k) => Object.hasOwn(b, k))) return false;
    if (!keys.every((k) => spec.req.includes(k) || spec.opt.includes(k))) return false;
    return typeof b.requestId === 'string' && Number.isSafeInteger(b.expectedRevision) && b.expectedRevision >= 0;
  }
  function validOfficeTelemetry(b) {
    const keys = Object.keys(b);
    return keys.length === TELEMETRY_KEYS.size && keys.every((k) => TELEMETRY_KEYS.has(k))
      && typeof b.action === 'string' && b.action !== ''
      && typeof b.source === 'string' && b.source !== ''
      && typeof b.outcome === 'string' && b.outcome !== '';
  }
  function validBoardDecision(b) {
    const keys = Object.keys(b);
    if (keys.length !== BOARD_DECISION_KEYS.size || !keys.every((k) => BOARD_DECISION_KEYS.has(k))) return false;
    if (typeof b.requestId !== 'string' || !UUID.test(b.requestId)) return false;
    if (typeof b.reportId !== 'string' || !UUID.test(b.reportId)) return false;
    if (!Number.isSafeInteger(b.expectedReportRev) || b.expectedReportRev < 1) return false;
    if (typeof b.decisionRef !== 'string' || !UUID.test(b.decisionRef)) return false;
    const ans = b.answer;
    if (ans === null || typeof ans !== 'object' || Array.isArray(ans)) return false;
    if (!Object.keys(ans).every((k) => BOARD_DECISION_ANSWER_KEYS.has(k))) return false;
    const hasOption = Object.hasOwn(ans, 'option');
    const hasText = Object.hasOwn(ans, 'text');
    const hasValues = Object.hasOwn(ans, 'values');
    if (Object.hasOwn(ans, 'action')) return !hasOption && !hasText && !hasValues && (ans.action === 'hold' || ans.action === 'reopen');
    if (Number(hasOption) + Number(hasText) + Number(hasValues) !== 1) return false;
    if (hasValues) return ans.values !== null && typeof ans.values === 'object' && !Array.isArray(ans.values);
    return hasOption ? ANSWER_OPTIONS.has(ans.option) : typeof ans.text === 'string';
  }
  // The parsed body when it is a JSON object with exactly the keys the route allows, else null.
  function parseWriteBody(buf, pathname) {
    let value, text;
    try {
      text = UTF8.decode(buf);
      value = JSON.parse(text);
    } catch {
      if (pathname === '/answer' && buf.length > MAX_BODY_BYTES) return LEGACY_TOO_LARGE;
      return null; // malformed JSON / UTF-8 is a 400 for the caller, not a server fault
    }
    if (pathname === '/answer' && value?.kind !== 'annotation' && buf.length > MAX_BODY_BYTES) return LEGACY_TOO_LARGE;
    if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
    if (pathname === '/memento') return !duplicateAnswerKey(text, false) && validMemento(value) ? value : null;
    if (pathname === '/answer' || pathname === '/profiles' || pathname === '/feedback'
      || pathname === '/feedback/action' || pathname === '/projects/registry' || pathname === '/telemetry/office'
      || pathname === '/board/decision' || pathname === '/lessons/action' || pathname === DIRECTION_ACTION
      || pathname === PROJECT_HUB_ACTIONS || pathname === LEDGER_SYNC) {
      const duplicate = duplicateAnswerKey(text, pathname === '/answer');
      if (duplicate) return { [DUPLICATE_KEY]: duplicate };
    }
    switch (pathname) {
      case '/answer': return validAnswer(value) ? value : null;
      case '/profiles': return validProfiles(value) ? value : null;
      case '/focus': return validFocus(value) ? value : null;
      case '/feedback': return validFeedback(value) ? value : null;
      case '/feedback/action': return validFeedbackAction(value) ? value : null;
      case '/projects/registry': return validProjectsRegistry(value) ? value : null;
      case '/telemetry/office': return validOfficeTelemetry(value) ? value : null;
      case '/board/decision': return validBoardDecision(value) ? value : null;
      case DIRECTION_ACTION: return validDirectionAction(value) ? value : null;
      case '/lessons/action': return validLessonActionBody(value) ? value : null;
      case PROJECT_HUB_ACTIONS: return value; // the project-hub API owns the per-action key sets and answers 400
      case LEDGER_SYNC: return Object.keys(value).length === 0 ? value : null;
      default: return null;
    }
  }

  // Runs the callback and owns the write slot until the callback settles. The deadline only picks the moment the
  // caller answers (WRITE_TIMED_OUT -> 504): Promise.race does not cancel the callback, so the slot is NOT freed
  // there. A rejection that arrives after the deadline has no response left to fail, so it is reported here.
  async function callWriteHandler(handler, body) {
    const call = Promise.resolve().then(() => handler(body));
    let timer;
    let timedOut = false;
    const deadline = new Promise((resolve) => {
      timer = setTimeout(() => {
        timedOut = true;
        resolve(WRITE_TIMED_OUT);
      }, writeTimeoutMs);
      timer.unref();
    });
    call.then(
      () => { releaseWrite(); },
      (err) => {
        releaseWrite();
        if (timedOut) report('server:sse', err);
      },
    );
    try {
      return await Promise.race([call, deadline]);
    } finally {
      clearTimeout(timer);
    }
  }

  async function serveWrite(req, res, pathname, handler) {
    const refusal = headerRefusal(req);
    if (refusal) {
      json(res, refusal[0], { ok: false, code: refusal[1] });
      return;
    }
    if ((pathname === '/lessons/action' || pathname === DIRECTION_ACTION || pathname === PROJECT_HUB_ACTIONS
      || pathname === LEDGER_SYNC) && req.url.includes('?')) {
      json(res, 400, { ok: false, code: 'BAD_QUERY' });
      return;
    }
    if (writeInFlight) {
      json(res, 429, { ok: false, code: 'BUSY' }, { 'Retry-After': '1' });
      return;
    }
    writeInFlight = true;
    let slotHandedToCallback = false; // once the callback runs it, not this function, frees the slot
    try {
      const got = await readBody(req, pathname);
      if (got.aborted) return;
      if (got.status) {
        json(res, got.status, { ok: false, code: got.code }, { Connection: 'close' });
        return;
      }
      const body = parseWriteBody(got.buf, pathname);
      if (body === LEGACY_TOO_LARGE) {
        json(res, 413, { ok: false, code: 'TOO_LARGE' });
        return;
      }
      if (body?.[DUPLICATE_KEY]) {
        const { field } = body[DUPLICATE_KEY];
        json(res, 400, { ok: false, code: 'DUPLICATE_KEY',
          ...(field === null ? {} : { fieldErrors: { [field]: '같은 입력 항목을 두 번 보낼 수 없어요' } }) });
        return;
      }
      if (!body) {
        json(res, 400, { ok: false, code: 'BAD_REQUEST' });
        return;
      }
      let result;
      try {
        slotHandedToCallback = true;
        const invoke = pathname === '/lessons/action'
          ? (b) => handler(b, { authenticated: Boolean(tokenBytes && tokenMatches(req.headers['x-board-token'])) })
          : handler;
        result = await callWriteHandler(invoke, body);
      } catch (err) {
        report('server:sse', err);
        json(res, 500, { ok: false, code: 'INTERNAL' });
        return;
      }
      if (result === WRITE_TIMED_OUT) {
        json(res, 504, { ok: false, code: 'TIMEOUT' });
        return;
      }
      if (!result || !Number.isInteger(result.status) || result.status < 200 || result.status > 599 || typeof result.json !== 'object' || result.json === null
        || (pathname === '/memento' && !validMementoReply(result))) {
        report('server:sse', new Error(`${pathname} callback returned no {status, json}`));
        json(res, 500, { ok: false, code: 'INTERNAL' });
        return;
      }
      json(res, result.status, result.json);
      recoverSse();
    } finally {
      if (!slotHandedToCallback) releaseWrite();
    }
  }

  async function serveDirectionGet(res, pathname, query) {
    const refuse = status => {
      const code = { 400: 'BAD_QUERY', 403: 'UNAUTHORIZED', 404: 'NOT_FOUND', 409: 'STALE' }[status];
      json(res, code ? status : 503, { ok: false, code: code ?? 'SOURCE_UNAVAILABLE' });
    };
    const id = DIRECTION_DETAIL.exec(pathname)?.[1];
    const route = id ? ['getDetail', ['key']] : DIRECTION_READS.get(pathname);
    if (!route) return refuse(404);
    const [method, fields] = route;
    const opts = directionQuery(query, fields);
    if (!opts) return refuse(400);
    try {
      const allowed = project => typeof canReadProject !== 'function' || canReadProject(project) === true;
      if (!allowed(null) || (opts.projectKey && !allowed(opts.projectKey))) return refuse(403);
      if (typeof directionHub?.[method] !== 'function') return refuse(404);
      let result;
      // Unpinned loopback reads use the current snapshot. Never replace an explicit stale key.
      if (opts.key === undefined) {
        const latest = await directionHub.getLatest();
        if (latest.status !== 200) return refuse(latest.status);
        if (method === 'getLatest') result = latest;
        else opts.key = latest.json.key;
      }
      result ??= id ? await directionHub.getDetail(id, opts) : await directionHub[method](opts);
      if (result.status !== 200) return refuse(result.status);
      // The controller filters before pagination; fail closed if access changed during the read.
      if (result.json.items?.some(row => !allowed(row.projectKey))) return refuse(403);
      json(res, 200, result.json);
      recoverSse();
    } catch (err) {
      if (!(err instanceof Error)) throw err;
      report('server:sse', new Error('Direction hub read failed'));
      refuse(503);
    }
  }

  async function serveLessonGet(req, res) {
    try {
      const ctx = resolveLessonsCtx('read');
      if (!ctx) {
        plain(res, 404, 'not found');
        return;
      }
      if (ctx.paused) {
        json(res, 503, { ok: false, code: 'PAUSED' });
        return;
      }
      const store = typeof ctx.store === 'function' ? ctx.store() : ctx.store;
      if (!store) {
        plain(res, 404, 'not found');
        return;
      }
      const publicMode = typeof ctx.publicMode === 'function' ? ctx.publicMode() : ctx.publicMode;
      const flags = typeof ctx.flags === 'function' ? ctx.flags() : ctx.flags;
      const memento = sanitizeReadOnlyMemento(ctx.memento);
      const result = await handleLessonGet({
        url: req.url,
        store,
        memento,
        flags,
        canRead: ctx.canRead,
        publicMode,
        now: ctx.now,
        ...(ctx.pageSize !== undefined ? { pageSize: ctx.pageSize } : {}),
      });
      json(res, result.status, result.json);
      recoverSse();
    } catch (err) {
      if (!(err instanceof Error)) throw err;
      report('server:sse', safeLessonError(err));
      json(res, 500, { ok: false, code: 'INTERNAL' });
    }
  }

  async function runLessonAction(body, auth) {
    try {
      const ctx = resolveLessonsCtx('write');
      if (!ctx) return { status: 404, json: { ok: false, code: 'NOT_FOUND' } };
      if (ctx.paused) return { status: 503, json: { ok: false, code: 'PAUSED' } };
      if (ctx.busy) return { status: 429, json: { ok: false, code: 'BUSY' } };
      const store = typeof ctx.store === 'function' ? ctx.store() : ctx.store;
      if (!store) return { status: 404, json: { ok: false, code: 'NOT_FOUND' } };
      const publicMode = typeof ctx.publicMode === 'function' ? ctx.publicMode() : ctx.publicMode;
      const flags = typeof ctx.flags === 'function' ? ctx.flags() : ctx.flags;
      const actor = resolveVerifiedActor(ctx, auth?.authenticated === true);
      const memento = sanitizeReadOnlyMemento(ctx.memento);
      const onRetracted = async (info) => {
        sendEvent('lesson_retracted', retractionBroadcastPayload(info));
        if (typeof ctx.onRetracted === 'function') {
          try {
            await ctx.onRetracted(info);
          } catch (err) {
            if (!(err instanceof Error)) throw err;
            report('server:sse', safeLessonError(err));
          }
        }
      };
      return await handleLessonAction({
        body,
        store,
        actor,
        canRead: ctx.canRead,
        publicMode,
        flags,
        memento,
        now: ctx.now,
        onRetracted,
      });
    } catch (err) {
      if (!(err instanceof Error)) throw err;
      report('server:sse', safeLessonError(err));
      return { status: 500, json: { ok: false, code: 'INTERNAL' } };
    }
  }

  async function serveBoardHtmlRoute(res, route) {
    const nonce = randomBytes(16).toString('base64');
    const headers = { 'Content-Security-Policy': cspHeader(nonce) };
    const resolved = route && typeof resolveBoardRoute === 'function' ? await resolveBoardRoute(route) : null;
    if (resolved && resolved.status === 200 && typeof resolved.canonicalPath === 'string') {
      const page = await getPage({ nonce, route, canonicalPath: resolved.canonicalPath });
      send(res, 200, 'text/html; charset=utf-8', String(page), { ...headers, 'X-Board-Route': resolved.canonicalPath });
      recoverSse();
      return;
    }
    const status = resolved && [403, 404, 410, 503].includes(resolved.status) ? resolved.status : 404;
    send(res, status, 'text/html; charset=utf-8', deniedPageHtml(status, nonce), headers);
  }

  async function serveBoardApi(res, pathname, query) {
    const resolveMatch = BOARD_RESOLVE_RE.exec(pathname);
    if (resolveMatch) {
      if (typeof resolveBoardLookup !== 'function') {
        plain(res, 404, 'not found');
        return;
      }
      const forWrite = query ? new URLSearchParams(query).get('forWrite') === '1' : false;
      const result = await resolveBoardLookup(resolveMatch[1], { forWrite });
      if (!result) plain(res, 404, 'not found');
      else if (Number.isInteger(result.status) && result.json && typeof result.json === 'object') {
        json(res, result.status, result.json,
          result.status === 200 && typeof result.canonicalPath === 'string' ? { 'X-Board-Route': result.canonicalPath } : undefined);
      } else json(res, 200, result);
      recoverSse();
      return;
    }
    const reportMatch = BOARD_REPORT_RE.exec(pathname);
    if (reportMatch) {
      const rev = Number(reportMatch[2]);
      if (!Number.isSafeInteger(rev) || typeof getBoardReport !== 'function') {
        plain(res, 404, 'not found');
        return;
      }
      const rawPid = query ? new URLSearchParams(query).get('projectId') : null;
      if (rawPid !== null && !PROJECT_ID.test(rawPid)) {
        json(res, 400, { ok: false, code: 'BAD_ID' });
        return;
      }
      const result = await getBoardReport({
        reportId: reportMatch[1],
        rev,
        ...(rawPid !== null ? { projectId: rawPid } : {}),
      });
      if (!result) plain(res, 404, 'not found');
      else if (Number.isInteger(result.status) && result.json && typeof result.json === 'object') {
        json(res, result.status, result.json,
          result.status === 200 && typeof result.canonicalPath === 'string' ? { 'X-Board-Route': result.canonicalPath } : undefined);
      } else json(res, 200, result);
      recoverSse();
      return;
    }
    plain(res, 404, 'not found');
  }

  async function route(req, res) {
    if (!hostAllowed(req.headers.host)) {
      plain(res, 403, 'forbidden host');
      return;
    }
    const q = req.url.indexOf('?');
    const pathname = q < 0 ? req.url : req.url.slice(0, q);
    const query = q < 0 ? '' : req.url.slice(q + 1);
    const rawWriteHandler = writeHandlers.get(pathname);
    const writeHandler = rawWriteHandler && (typeof rawWriteHandler.enabled !== 'function' || rawWriteHandler.enabled())
      ? rawWriteHandler : null;
    if (req.method === 'POST' && writeHandler) {
      await serveWrite(req, res, pathname, writeHandler);
      return;
    }
    if (req.method !== 'GET') {
      const allow = writeHandler
        ? (pathname === '/projects/registry' && typeof getProjectsRegistry === 'function' ? 'GET, POST' : 'POST')
        : 'GET';
      plain(res, 405, 'method not allowed', { Allow: allow });
      return;
    }
    if (pathname.startsWith(FEEDBACK_PREFIX)) {
      const imgMatch = FEEDBACK_IMAGE_RE.exec(pathname);
      if (imgMatch) {
        await serveFeedbackImage(req, res, { fid: imgMatch[1], sha: imgMatch[2] });
        return;
      }
      const jsonMatch = FEEDBACK_JSON_RE.exec(pathname);
      if (jsonMatch) {
        const site = req.headers['sec-fetch-site'];
        if (site !== undefined && !SITE_OK.has(site)) {
          plain(res, 403, 'forbidden origin');
          return;
        }
        if (typeof getFeedback !== 'function') {
          plain(res, 404, 'not found');
          return;
        }
        const record = await getFeedback(jsonMatch[1]);
        if (record === null || record === undefined) plain(res, 404, 'not found');
        else if (Number.isInteger(record.status) && record.json && typeof record.json === 'object') json(res, record.status, record.json);
        else json(res, 200, record);
        recoverSse();
        return;
      }
      plain(res, 404, 'not found');
      return;
    }
    if (pathname.startsWith(LESSONS_PREFIX) || pathname.startsWith(DIRECTION_PREFIX)) {
      const site = req.headers['sec-fetch-site'];
      if (site !== undefined && !SITE_OK.has(site)) {
        json(res, 403, { ok: false, code: 'FORBIDDEN_SITE' });
        return;
      }
      if (pathname.startsWith(DIRECTION_PREFIX)) await serveDirectionGet(res, pathname, query);
      else await serveLessonGet(req, res);
      return;
    }
    const panelAsset = projectHub ? PROJECT_HUB_PANEL_ASSETS.get(pathname) : null;
    if (projectHub?.handlesGet(pathname) || panelAsset) {
      const site = req.headers['sec-fetch-site'];
      if (site !== undefined && !SITE_OK.has(site)) {
        json(res, 403, { ok: false, code: 'FORBIDDEN_SITE' });
        return;
      }
      if (projectHubDenied()) {
        json(res, 403, { ok: false, code: 'UNAUTHORIZED' });
        return;
      }
      if (panelAsset) {
        const body = await readFile(panelAsset.path);
        send(res, 200, panelAsset.type, body);
        recoverSse();
        return;
      }
      const result = await projectHub.get(pathname, query);
      json(res, result.status, result.json);
      if (result.status < 500) recoverSse();
      return;
    }
    if (GATED_PATHS.has(pathname) || pathname.startsWith(ASSET_PREFIX) || pathname.startsWith(CONVO_PREFIX)
      || pathname.startsWith('/roadmap-data/') || pathname.startsWith('/project-data/') || pathname.startsWith('/board/')) {
      const site = req.headers['sec-fetch-site'];
      if (site !== undefined && !SITE_OK.has(site)) {
        plain(res, 403, 'forbidden origin');
        return;
      }
    }
    if (pathname.startsWith('/board/')) {
      await serveBoardApi(res, pathname, query);
      return;
    }
    switch (pathname) {
      case '/office': {
        const nonce = randomBytes(16).toString('base64');
        const page = await getPage({ nonce, route: { kind: 'office' }, canonicalPath: '/office' });
        send(res, 200, 'text/html; charset=utf-8', String(page), {
          'Content-Security-Policy': cspHeader(nonce),
          'X-Board-Route': '/office',
        });
        recoverSse();
        return;
      }
      case '/': {
        const nonce = randomBytes(16).toString('base64');
        const page = await getPage({ nonce });
        send(res, 200, 'text/html; charset=utf-8', String(page), { 'Content-Security-Policy': cspHeader(nonce) });
        recoverSse();
        return;
      }
      case '/data.json': {
        const vm = await getViewModel();
        track(vm);
        send(res, 200, 'application/json; charset=utf-8', JSON.stringify(vm));
        recoverSse();
        return;
      }
      case '/memento/state': {
        if (typeof onMementoState !== 'function') {
          json(res, 501, { ok: false, code: 'MEMENTO_UNAVAILABLE' });
          return;
        }
        const result = await onMementoState();
        json(res, result.status, result.json);
        recoverSse();
        return;
      }
      case '/health':
        send(res, 200, 'application/json; charset=utf-8', JSON.stringify({ ok: true, generation, seq: lastSeq, pid: process.pid }));
        return;
      case '/profiles/state': {
        if (typeof profilesState !== 'function') {
          plain(res, 404, 'not found');
          return;
        }
        const state = await profilesState();
        send(res, 200, 'application/json; charset=utf-8', JSON.stringify(state));
        recoverSse();
        return;
      }
      case '/projects/registry': {
        if (typeof getProjectsRegistry !== 'function') {
          plain(res, 404, 'not found');
          return;
        }
        const result = await getProjectsRegistry();
        if (result === null || result === undefined) plain(res, 404, 'not found');
        else if (Number.isInteger(result.status) && result.json && typeof result.json === 'object') json(res, result.status, result.json);
        else json(res, 200, result);
        recoverSse();
        return;
      }
      case '/events':
        await serveEvents(req, res);
        return;
      default:
        if (pathname.startsWith('/roadmap-data/')) {
          const text = roadmapStateDir ? readRoadmapArtifact(roadmapStateDir, pathname) : null;
          if (text === null) plain(res, 404, 'not found');
          else send(res, 200, 'application/json; charset=utf-8', text);
          return;
        }
        if (pathname.startsWith('/project-data/')) {
          const detailMatch = PROJECT_DETAIL_RE.exec(pathname);
          if ((detailMatch || PROJECT_INDEX_RE.test(pathname) || pathname === '/project-data/error.json')
            && typeof canReadProject === 'function'
            && canReadProject(detailMatch ? detailMatch[1] : null) !== true) {
            json(res, 403, { ok: false, code: 'UNAUTHORIZED' });
            return;
          }
          const dir = projectStateDir ?? roadmapStateDir;
          const text = dir ? readProjectArtifact(dir, pathname) : null;
          if (text === null) plain(res, 404, 'not found');
          else send(res, 200, 'application/json; charset=utf-8', text);
          return;
        }
        if (pathname.startsWith(CONVO_PREFIX)) {
          const sid = pathname.endsWith('.json') ? pathname.slice(CONVO_PREFIX.length, -5) : '';
          if (!CONVO_SID.test(sid) || typeof getConvo !== 'function') {
            plain(res, 404, 'not found');
            return;
          }
          const card = await getConvo(sid);
          if (card === null) plain(res, 404, 'not found');
          else json(res, 200, card);
          recoverSse();
          return;
        }
        if (pathname.startsWith(ASSET_PREFIX)) {
          await serveAsset(res, pathname);
          return;
        }
        const isCanonicalPrefix = pathname.startsWith('/p/') || pathname.startsWith('/l/');
        const parsedRoute = !pathname.includes('#') ? parseBoardRoute(pathname) : null;
        const canonicalRoute = parsedRoute && formatBoardRoute(parsedRoute) === pathname ? parsedRoute : null;
        if (canonicalRoute || isCanonicalPrefix) {
          await serveBoardHtmlRoute(res, canonicalRoute);
          return;
        }
        plain(res, 404, 'not found');
    }
  }

  function handler(req, res) {
    req.on('error', (err) => report('server:sse', err));
    res.on('error', (err) => report('server:sse', err));
    route(req, res).catch((err) => {
      report('server:sse', err);
      if (!res.headersSent) plain(res, 500, 'internal error');
      else res.destroy();
    });
  }

  function makeServer() {
    const s = createServer(handler);
    s.maxConnections = MAX_SOCKETS;
    if (typeof s.unref === 'function') s.unref();
    s.on('connection', (socket) => {
      socket.unref();
      socket.on('error', (err) => report('server:sse', err));
    });
    s.on('clientError', (err, socket) => {
      report('server:sse', err);
      // Report first; a disconnected socket cannot receive the 400 response.
      if (SOCKET_DISCONNECT_CODES.has(err && err.code) || !socket.writable) {
        socket.destroy();
        return;
      }
      const body = 'bad request';
      socket.end(
        'HTTP/1.1 400 Bad Request\r\nContent-Type: text/plain; charset=utf-8\r\n' +
          `Content-Length: ${Buffer.byteLength(body)}\r\nCache-Control: no-store\r\nX-Frame-Options: DENY\r\n` +
          `Referrer-Policy: no-referrer\r\nConnection: close\r\n\r\n${body}`,
      );
    });
    return s;
  }

  // Resolves with the bound server, or an error object for EADDRINUSE/EACCES (the only ignored errors).
  function tryListen(candidate, p) {
    return new Promise((resolve, reject) => {
      const onErr = (err) => {
        candidate.removeListener('listening', onUp);
        if (err && (err.code === 'EADDRINUSE' || err.code === 'EACCES')) {
          // Intentional: a taken or reserved port (Windows excludes ranges) just means "try the next one".
          resolve({ skipped: err });
        } else {
          reject(err);
        }
      };
      const onUp = () => {
        candidate.removeListener('error', onErr);
        resolve({ bound: true });
      };
      candidate.once('error', onErr);
      candidate.once('listening', onUp);
      candidate.listen(p, HOST);
    });
  }

  async function start() {
    if (closed) throw new Error('board server is closed');
    if (server) return { port };
    const candidates = [];
    if (Number.isInteger(preferPort)) candidates.push(preferPort);
    for (let i = 0; i < portCount; i++) {
      const p = portBase + i;
      if (!candidates.includes(p)) candidates.push(p);
    }
    for (const p of candidates) {
      if (closed) throw new Error('board server was closed while starting');
      const candidate = makeServer();
      let result;
      try {
        result = await tryListen(candidate, p);
      } catch (err) {
        candidate.close();
        report('server:listen', err);
        throw err;
      }
      if (result.skipped) {
        candidate.close();
        continue;
      }
      server = candidate;
      // Post-listen server errors only; attached after binding so a skipped port's error is not double-reported.
      server.on('error', (err) => report('server:listen', err));
      port = server.address().port;
      pingTimer = setInterval(() => {
        for (const c of [...clients]) {
          try {
            writeClient(c, ': ping\n\n');
          } catch (err) {
            report('server:sse', err);
            dropClient(c);
          }
        }
      }, pingMs);
      pingTimer.unref();
      safe(onRecover, 'server:listen');
      if (projectHub) {
        try {
          projectHub.triggerStartupSync().then(null, err => report('server:sse', err));
        } catch (err) {
          report('server:sse', err);
        }
      }
      return { port };
    }
    const last = candidates[candidates.length - 1];
    const err = Object.assign(
      new Error(`NO_PORT: no free port among ${candidates[0]}..${last} on ${HOST}`),
      { code: 'NO_PORT', portBase, portCount },
    );
    report('server:listen', err);
    throw err;
  }

  function broadcast(vm) {
    broadcasts += 1;
    track(vm);
    let frame;
    try {
      frame = dataFrame(vm);
    } catch (err) {
      report('server:sse', err);
      return 0;
    }
    let sent = 0;
    for (const c of [...clients]) {
      try {
        if (writeClient(c, frame)) sent += 1;
      } catch (err) {
        report('server:sse', err);
        c.res.destroy();
        dropClient(c);
      }
    }
    if (sent > 0) recoverSse();
    return sent;
  }

  function sendPaused() {
    sendEvent('paused', { paused: true });
  }

  function sendDirectionHubChanged(info) {
    const { schema, revision, snapshotKey } = info ?? {};
    if (schema !== 1 || !Number.isSafeInteger(revision) || revision < 0
      || typeof snapshotKey !== 'string' || !DIRECTION_KEY.test(snapshotKey)) return;
    sendEvent('direction_hub_changed', { schema, revision, snapshotKey });
  }

  function broadcastClosing(info) {
    sendEvent('closing', info);
  }

  function sendEvent(name, info) {
    for (const c of [...clients]) {
      try {
        writeClient(c, `event: ${name}\ndata: ${JSON.stringify(info)}\n\n`);
      } catch (err) {
        report('server:sse', err);
        c.res.destroy();
        dropClient(c);
      }
    }
  }

  function close() {
    if (closePromise) return closePromise;
    closed = true;
    clearInterval(pingTimer);
    closePromise = new Promise((resolve) => {
      if (!server) {
        resolve();
        return;
      }
      const timer = setTimeout(() => {
        report('server:listen', new Error(`board server did not close within ${CLOSE_BOUND_MS}ms`));
        resolve();
      }, CLOSE_BOUND_MS);
      server.closeAllConnections();
      server.close((err) => {
        clearTimeout(timer);
        // ERR_SERVER_NOT_RUNNING = already closed by someone else: nothing left to close.
        if (err && err.code !== 'ERR_SERVER_NOT_RUNNING') report('server:listen', err);
        resolve();
      });
    }).then(() => {
      clients.clear();
      notifyCount();
    });
    return closePromise;
  }

  return {
    start,
    broadcast,
    sendPaused,
    sendDirectionHubChanged,
    broadcastClosing,
    idle,
    close,
    clientCount: () => clients.size,
    address: () => (server ? server.address() : null),
  };
}
