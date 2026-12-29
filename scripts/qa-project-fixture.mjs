// Deterministic publication through the same capped model, dual artifacts and HTTP API as the board.
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { buildProjectModel } from '../src/project-model.mjs';
import { projectPublication } from '../src/project-publication.mjs';
import { MAX_VM_BYTES, dataJsText, pageHtml, projectBoardModel } from '../src/render.mjs';
import { createBoardServer } from '../src/server.mjs';
import { formatBoardRoute } from '../src/board-routes.mjs';
import seed from '../test/fixtures/overhaul-6-projects.json' with { type: 'json' };

const assets = fileURLToPath(new URL('../test/fixtures/board-assets/', import.meta.url));
const images = fs.readdirSync(assets).filter(name => /\.(png|webp)$/.test(name)).sort();
const lookup = '0123ABCJKXYZ';
export const sha256 = data => createHash('sha256').update(data).digest('hex');

export function publishSeed(dir, projectCount = seed.registry.projects.length, render = pageHtml) {
  const fixture = structuredClone(seed);
  fixture.registry.projects = fixture.registry.projects.slice(0, projectCount);
  const feedback = fixture.feedback[0];
  // The JSON carries synthetic image hashes only. Use the repository's immutable test assets, including
  // their actual digest and extension, and bind the pin to the replacement r2 digest.
  fs.cpSync(assets, path.join(dir, 'assets'), { recursive: true });
  for (const report of fixture.reports.filter(r => r.projectId === feedback.projectId)) {
    const name = images[report.rev - 1], [hash, ext] = name.split('.');
    if (sha256(fs.readFileSync(path.join(assets, name))) !== hash) throw new Error('Fixture asset digest mismatch');
    const image = report.payload.images[0];
    if (feedback.image.sha256 === image.sha256) feedback.image.sha256 = hash;
    Object.assign(image, { sha256: hash, ext, w: 200, h: 125, alt: report.payload.title });
  }
  const projectModel = buildProjectModel(fixture);
  const pub = projectPublication({ gen: fixture.gen, projectModel });
  const model = projectBoardModel({
    schema: 1, seq: 1, gen: fixture.gen, generatedAt: fixture.now, server: null, waiting: [],
    flags: { projectAggregation: true, projectHub: true, projectDeepLinks: true, officeHidden: true },
    projects: pub.model.projects, projectCatalogue: pub.descriptor, sessions: fixture.sessions,
  }, fixture.now);
  for (const [name, text] of pub.artifacts) {
    fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    fs.writeFileSync(path.join(dir, name), text);
  }
  const bytes = Buffer.byteLength(dataJsText(model));
  if (bytes > MAX_VM_BYTES) throw new Error(`View-model overflow: ${bytes}`);
  const html = offlinePage(dir, model, render);
  const project = '/p/' + feedback.projectId;
  const report = fixture.reports.find(r => r.projectId === feedback.projectId);
  const pathPrefix = `${project}/r/${report.reportId}/v/`;
  const routes = { project, historical: pathPrefix + 1, pin: pathPrefix + '2/pin/' + feedback.pins[0].pinId, lookup };
  return { dir, model, fixture, routes, info: { bytes, cap: MAX_VM_BYTES, fileHtmlSha256: sha256(html), images,
    snapshot: pub.key, fixture: 'test/fixtures/overhaul-6-projects.json' } };
}

export function offlinePage(dir, model, render = pageHtml) {
  const html = render(model, model.gen, { mode: 'file' });
  fs.writeFileSync(path.join(dir, 'data.js'), dataJsText(model));
  fs.writeFileSync(path.join(dir, 'index.html'), html);
  return html;
}

export function fixtureServer(seed, injectCsp) {
  const { dir, model, routes, fixture } = seed;
  return createBoardServer({
    portBase: 0, portCount: 1, generation: model.gen, projectStateDir: dir, getViewModel: () => model,
    getPage: ({ nonce }) => pageHtml(model, model.gen, { mode: 'server', nonce }) +
      (injectCsp ? '<script>window.__qaUnauthorized=true;</script>' : ''),
    resolveBoardRoute: route => ({ status: 200, canonicalPath: formatBoardRoute(route) }),
    resolveBoardLookup: id => id === lookup ? { ok: true, lookupId: lookup, path: routes.project } : null,
    getBoardReport: ({ reportId, rev }) => {
      const report = fixture.reports.find(r => r.reportId === reportId && r.rev === rev);
      return report ? { ok: true, ...report } : null;
    },
    assetsDir: path.join(dir, 'assets'), assetAllowed: name => images.includes(name),
    onMementoState: () => ({ status: 200, json: { ok: true, cards: [] } }),
  });
}
