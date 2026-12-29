import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, linkSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import vm from 'node:vm';
import { buildProjectModel } from '../src/project-model.mjs';
import {
  PROJECT_DESCRIPTOR_PATH, PROJECT_DESCRIPTOR_SCRIPT, PROJECT_DETAIL_BYTES, PROJECT_ERROR_PATH, PROJECT_INDEX_BYTES,
  projectPublication, publishProjects, readProjectArtifact, readProjectDescriptor, readProjectPublicationError,
} from '../src/project-publication.mjs';
import { openStore } from '../src/store.mjs';
import { tempDir } from './helpers/temp.mjs';

const FIXTURE = JSON.parse(readFileSync(new URL('./fixtures/overhaul-6-projects.json', import.meta.url), 'utf8'));
const NOW = FIXTURE.now;
const pid = (n) => `prj_${String(n).padStart(8, '0')}-0000-4000-8000-000000000000`;

function evalProjectScript(text) {
  let received = null;
  vm.runInNewContext(text, { window: { __briefProject: (body) => { received = body; } } });
  return JSON.parse(JSON.stringify(received));
}

function makeLargeModel(count, rowPad = 6000) {
  const projects = Array.from({ length: count }, (_, i) => ({
    projectId: pid(i + 1),
    name: `Project-${i}-${'n'.repeat(rowPad)}`,
    ownerSessionId: `lead-${i}`,
    deleted: false,
    projectionCheckedAt: NOW - 5_000,
    nextAction: `Action-${i}`,
  }));
  const sessions = projects.map((p, i) => ({
    id: `lead-${i}`, projectId: p.projectId, alive: true, closed: false, status: 'in_progress', lastActivityAt: NOW - (i + 1) * 1000,
  }));
  return buildProjectModel({ now: NOW, registry: { projects }, sessions }, NOW);
}

test('t+5000 retains the 64-hex key and identical ageMs-free bytes; t+61000 rotates on projection expiry', () => {
  const project = { projectId: pid(1), name: 'Clock', ownerSessionId: 'lead', lastActivityAt: NOW, projectionCheckedAt: NOW };
  const snapshot = (now) => projectPublication({ gen: 10, projectModel: buildProjectModel({ registry: { projects: [project] } }, now) });
  const first = snapshot(NOW);
  const refreshed = snapshot(NOW + 5_000);
  const expired = snapshot(NOW + 61_000);

  assert.match(first.key, /^[a-f0-9]{64}$/);
  assert.equal(refreshed.key, first.key);
  assert.deepEqual(refreshed.artifacts, first.artifacts);
  for (const [rel, text] of first.artifacts) assert.doesNotMatch(text, /"(ageMs|generatedAt)":/, rel);
  assert.equal(JSON.parse(refreshed.descriptorJson).generatedAt, NOW + 5_000);
  assert.equal(evalProjectScript(refreshed.descriptorScript).generatedAt, NOW + 5_000);
  assert.equal(refreshed.model.projects[0].freshness.projection.expired, false);
  assert.equal(expired.model.projects[0].freshness.projection.expired, true);
  assert.notEqual(expired.key, first.key);
});

test('overhaul-6-projects publishes matching .json and window.__briefProject .js artifacts within byte budgets', (t) => {
  const { dir } = tempDir(t, 'project-pub-happy-');
  const store = openStore(dir);
  const projectModel = buildProjectModel({ ...FIXTURE, decisions: FIXTURE.decisions.map((d) => ({ ...d, ageMs: 123 })) }, NOW);
  const expected = structuredClone(projectModel);
  const res = publishProjects({ gen: 10, projectModel }, store, { now: NOW });
  assert.deepEqual(projectModel, expected, 'publication must not change in-memory freshness');
  for (const row of [...expected.rows, ...Object.values(expected.details)]) {
    delete row.freshness.report.ageMs;
    delete row.freshness.projection.ageMs;
  }

  assert.equal(res.ok, true);
  assert.equal(res.retained, false);
  assert.equal(res.error, null);
  assert.equal(res.descriptor.total, 6);
  assert.equal(res.descriptor.indexPages, 1);
  assert.equal(readProjectPublicationError(store), null);

  // Descriptor emitted in both .json and .js formats.
  const descJson = readProjectDescriptor(store);
  const descJs = evalProjectScript(store.readText(PROJECT_DESCRIPTOR_SCRIPT));
  assert.deepEqual(descJs, descJson);
  assert.ok(Buffer.byteLength(store.readText(PROJECT_DESCRIPTOR_SCRIPT)) <= PROJECT_INDEX_BYTES);

  // Index and every detail emitted in both .json and .js with exact parity and budget compliance.
  const indexRel = `project-data/${res.key}/index-0`;
  const indexJson = JSON.parse(store.readText(`${indexRel}.json`));
  const indexJs = evalProjectScript(store.readText(`${indexRel}.js`));
  assert.deepEqual(indexJs, indexJson);
  assert.deepEqual(indexJson.items, expected.rows);
  assert.ok(Buffer.byteLength(store.readText(`${indexRel}.js`)) <= PROJECT_INDEX_BYTES);

  for (const row of projectModel.rows) {
    const detailRel = `project-data/${res.key}/detail-${row.projectId}`;
    const detailText = store.readText(`${detailRel}.json`);
    const scriptText = store.readText(`${detailRel}.js`);
    assert.ok(Buffer.byteLength(scriptText) <= PROJECT_DETAIL_BYTES);
    assert.deepEqual(evalProjectScript(scriptText), JSON.parse(detailText));
    assert.deepEqual(JSON.parse(detailText).items[0], expected.details[row.projectId]);
    assert.equal(readProjectArtifact(dir, `/${detailRel}.json`), detailText);
    assert.equal(readProjectArtifact(dir, `/${detailRel}.js`), null);
  }
  assert.equal(readProjectArtifact(dir, `/project-data/${res.key}/../latest.json`), null);
  assert.equal(readProjectArtifact(dir, `/project-data/${'0'.repeat(64)}/index-0.json`), null);
});

test('same-key republish repairs corrupt, oversized and missing .js and .json artifacts byte for byte', (t) => {
  const { dir } = tempDir(t, 'project-pub-reuse-');
  const store = openStore(dir);
  const input = { gen: 10, projectModel: makeLargeModel(4, 0) };
  input.projectModel.details[pid(1)].name = '\ufffd';
  const first = publishProjects(input, store);
  assert.equal(first.ok, true);
  const base = `project-data/${first.key}`;
  const originals = projectPublication(input).artifacts;
  store.replace(`${base}/index-0.json`, 'x'.repeat(PROJECT_INDEX_BYTES + 1));
  store.replace(`${base}/index-0.js`, 'corrupt');
  // A broken UTF-8 byte also decodes to U+FFFD, but must not pass as the original bytes.
  const detailJs = `${base}/detail-${pid(1)}.js`;
  const [before, after] = store.readText(detailJs).split(/\\ufffd|\ufffd/);
  store.replace(detailJs, Buffer.concat([Buffer.from(before), Buffer.from([0xff]), Buffer.from(after)]));
  store.replace(`${base}/detail-${pid(2)}.json`, 'corrupt');
  unlinkSync(join(dir, base, `detail-${pid(3)}.js`));
  unlinkSync(join(dir, base, `detail-${pid(4)}.json`));

  const repaired = publishProjects(input, store);
  assert.equal(repaired.ok, true);
  assert.equal(repaired.key, first.key);
  for (const [rel, text] of originals) assert.deepEqual(readFileSync(join(dir, rel)), Buffer.from(text), rel);
});

test('index payloads above 128 KiB paginate across bounded pages and preserve ranked row order', (t) => {
  const { dir } = tempDir(t, 'project-pub-page-');
  const store = openStore(dir);
  const projectModel = makeLargeModel(35, 6000);
  const res = publishProjects({ gen: 11, projectModel }, store, { now: NOW });

  assert.equal(res.ok, true);
  assert.ok(res.descriptor.indexPages > 1, 'fixture must cross the 128 KiB index page budget');
  const collected = [];
  for (let page = 0; page < res.descriptor.indexPages; page++) {
    const rel = `project-data/${res.key}/index-${page}`;
    const jsText = store.readText(`${rel}.js`);
    assert.ok(Buffer.byteLength(jsText) <= PROJECT_INDEX_BYTES, rel);
    const body = evalProjectScript(jsText);
    assert.deepEqual(body, JSON.parse(store.readText(`${rel}.json`)));
    assert.equal(body.page, page);
    assert.equal(body.totalPages, res.descriptor.indexPages);
    collected.push(...body.items.map((r) => r.projectId));
  }
  assert.deepEqual(collected, projectModel.rows.map((r) => r.projectId));
});

test('publishProjects writes every artifact before descriptors', (t) => {
  const { dir } = tempDir(t, 'project-pub-order-');
  const rawStore = openStore(dir);
  const writes = [];
  const store = {
    ...rawStore,
    replace(rel, data) {
      writes.push(rel);
      return rawStore.replace(rel, data);
    },
  };
  const projectModel = buildProjectModel(FIXTURE, NOW);
  const res = publishProjects({ gen: 10, projectModel }, store, { now: NOW });
  assert.equal(res.ok, true);
  const scriptIdx = writes.indexOf(PROJECT_DESCRIPTOR_SCRIPT);
  const jsonIdx = writes.indexOf(PROJECT_DESCRIPTOR_PATH);
  const artifactIndices = writes.map((rel, i) => (rel.startsWith(`project-data/${res.key}/`) ? i : -1)).filter((i) => i >= 0);
  assert.equal(artifactIndices.length, (1 + 6) * 2);
  assert.ok(Math.max(...artifactIndices) < scriptIdx && scriptIdx < jsonIdx);
});

test('detail (>2 MiB) and single-row (>128 KiB) overflows retain prior valid snapshot and record explicit LIMIT error', (t) => {
  const { dir } = tempDir(t, 'project-pub-overflow-');
  const store = openStore(dir);
  const validModel = buildProjectModel(FIXTURE, NOW);
  const first = publishProjects({ gen: 10, projectModel: validModel }, store, { now: NOW });
  assert.equal(first.ok, true);
  const priorJson = store.readText(PROJECT_DESCRIPTOR_PATH);
  const priorJs = store.readText(PROJECT_DESCRIPTOR_SCRIPT);

  // Detail overflow (> 2 MiB after '<' escaping in offline .js wrapper).
  const detailOverflow = structuredClone(validModel);
  const targetId = validModel.rows[0].projectId;
  detailOverflow.details[targetId].oversizedNote = '<'.repeat(Math.ceil(PROJECT_DETAIL_BYTES / 6));
  assert.throws(() => projectPublication({ gen: 11, projectModel: detailOverflow }), { code: 'LIMIT', target: targetId });
  const failedDetail = publishProjects({ gen: 11, projectModel: detailOverflow }, store, { now: NOW + 1_000 });
  assert.equal(failedDetail.ok, false);
  assert.equal(failedDetail.retained, true);
  assert.equal(failedDetail.key, first.key);
  assert.equal(failedDetail.error.code, 'LIMIT');
  assert.equal(failedDetail.error.target, targetId);
  assert.equal(failedDetail.error.at, NOW + 1_000);
  assert.equal(failedDetail.model.projects.length, 6);
  assert.equal(store.readText(PROJECT_DESCRIPTOR_PATH), priorJson);
  assert.equal(store.readText(PROJECT_DESCRIPTOR_SCRIPT), priorJs);
  assert.deepEqual(readProjectPublicationError(store), failedDetail.error);

  // Single-row index overflow (> 128 KiB).
  const rowOverflow = structuredClone(validModel);
  rowOverflow.rows[0].reason = 'x'.repeat(PROJECT_INDEX_BYTES);
  const failedRow = publishProjects({ gen: 12, projectModel: rowOverflow }, store, { now: NOW + 2_000 });
  assert.equal(failedRow.ok, false);
  assert.equal(failedRow.retained, true);
  assert.equal(failedRow.error.code, 'LIMIT');
  assert.equal(store.readText(PROJECT_DESCRIPTOR_PATH), priorJson);
  assert.equal(store.readText(PROJECT_DESCRIPTOR_SCRIPT), priorJs);
  assert.equal(readProjectPublicationError(store).at, NOW + 2_000);

  // Subsequent valid publish succeeds and clears the recorded error.
  const recovered = publishProjects({ gen: 13, projectModel: validModel }, store, { now: NOW + 3_000 });
  assert.equal(recovered.ok, true);
  assert.notEqual(recovered.key, first.key);
  assert.equal(readProjectPublicationError(store), null);
});

test('mid-publish IO failure on artifacts or descriptor retains prior valid snapshot and records error', (t) => {
  const { dir } = tempDir(t, 'project-pub-ioerr-');
  const rawStore = openStore(dir);
  const validModel = buildProjectModel(FIXTURE, NOW);
  const first = publishProjects({ gen: 10, projectModel: validModel }, rawStore, { now: NOW });
  const priorJson = rawStore.readText(PROJECT_DESCRIPTOR_PATH);
  const priorJs = rawStore.readText(PROJECT_DESCRIPTOR_SCRIPT);

  // Case 1: IO failure mid-artifact write never updates descriptors.
  let count = 0;
  const flakyArtifactStore = {
    ...rawStore,
    replace(rel, data) {
      if (rel.startsWith('project-data/') && !rel.endsWith('error.json') && ++count === 3) {
        throw Object.assign(new Error('disk full'), { code: 'EIO' });
      }
      return rawStore.replace(rel, data);
    },
  };
  const failedArt = publishProjects({ gen: 11, projectModel: validModel }, flakyArtifactStore, { now: NOW + 5_000 });
  assert.equal(failedArt.ok, false);
  assert.equal(failedArt.retained, true);
  assert.equal(failedArt.error.code, 'EIO');
  assert.equal(rawStore.readText(PROJECT_DESCRIPTOR_PATH), priorJson);
  assert.equal(rawStore.readText(PROJECT_DESCRIPTOR_SCRIPT), priorJs);
  assert.equal(readProjectPublicationError(rawStore).code, 'EIO');

  // Case 2: IO failure on latest.json rolls back latest.js to prior snapshot.
  const flakyDescStore = {
    ...rawStore,
    replace(rel, data) {
      if (rel === PROJECT_DESCRIPTOR_PATH) throw Object.assign(new Error('rename blocked'), { code: 'EACCES' });
      return rawStore.replace(rel, data);
    },
  };
  const failedDesc = publishProjects({ gen: 12, projectModel: validModel }, flakyDescStore, { now: NOW + 6_000 });
  assert.equal(failedDesc.ok, false);
  assert.equal(failedDesc.retained, true);
  assert.equal(failedDesc.error.code, 'EACCES');
  assert.equal(rawStore.readText(PROJECT_DESCRIPTOR_PATH), priorJson);
  assert.equal(rawStore.readText(PROJECT_DESCRIPTOR_SCRIPT), priorJs);
  assert.equal(existsSync(`${dir}/project-data/${first.key}/index-0.json`), true);
  assert.equal(readProjectPublicationError(rawStore).code, 'EACCES');
});

test('post-commit error.json cleanup failure never splits dual descriptors and reports exact committed state', (t) => {
  const { dir } = tempDir(t, 'project-pub-cleanup-');
  const rawStore = openStore(dir);
  const validModel = buildProjectModel(FIXTURE, NOW);
  const first = publishProjects({ gen: 10, projectModel: validModel }, rawStore, { now: NOW });
  assert.equal(first.ok, true);

  // Seed a preexisting error.json via a real LIMIT failure.
  const overflow = structuredClone(validModel);
  overflow.rows[0].reason = 'x'.repeat(PROJECT_INDEX_BYTES);
  const failed = publishProjects({ gen: 11, projectModel: overflow }, rawStore, { now: NOW + 1_000 });
  assert.equal(failed.ok, false);
  assert.equal(readProjectPublicationError(rawStore)?.code, 'LIMIT');

  // (a1) Failure replacing preexisting error.json AFTER dual descriptor publication keeps both pointers on the new snapshot.
  const failClearReplaceStore = {
    ...rawStore,
    replace(rel, data) {
      if (rel === PROJECT_ERROR_PATH) throw Object.assign(new Error('error.json locked'), { code: 'EIO' });
      return rawStore.replace(rel, data);
    },
  };
  const committed = publishProjects({ gen: 12, projectModel: validModel }, failClearReplaceStore, { now: NOW + 2_000 });
  assert.equal(committed.ok, true);
  assert.equal(committed.retained, false);
  assert.equal(committed.error, null);
  assert.notEqual(committed.key, first.key);
  assert.equal(committed.cleanupError?.code, 'EIO');
  assert.equal(committed.cleanupError?.target, PROJECT_ERROR_PATH);
  const descJson = readProjectDescriptor(rawStore);
  const descJs = evalProjectScript(rawStore.readText(PROJECT_DESCRIPTOR_SCRIPT));
  assert.equal(descJson.key, committed.key);
  assert.equal(descJs.key, committed.key);

  // (a2) Failure reading preexisting error.json AFTER dual descriptor publication also keeps both pointers unified.
  const failClearReadStore = {
    ...rawStore,
    readText(rel, opts) {
      if (rel === PROJECT_ERROR_PATH) throw Object.assign(new Error('error.json unreadable'), { code: 'EACCES' });
      return rawStore.readText(rel, opts);
    },
  };
  const committed2 = publishProjects({ gen: 13, projectModel: validModel }, failClearReadStore, { now: NOW + 3_000 });
  assert.equal(committed2.ok, true);
  assert.equal(committed2.retained, false);
  assert.equal(committed2.error, null);
  assert.notEqual(committed2.key, committed.key);
  assert.equal(committed2.cleanupError?.code, 'EACCES');
  assert.equal(readProjectDescriptor(rawStore).key, committed2.key);
  assert.equal(evalProjectScript(rawStore.readText(PROJECT_DESCRIPTOR_SCRIPT)).key, committed2.key);
});

test('mid-pair descriptor write failure rolls back BOTH latest.js and latest.json and reports rollback failure truthfully', (t) => {
  const { dir } = tempDir(t, 'project-pub-rollback-');
  const rawStore = openStore(dir);
  const validModel = buildProjectModel(FIXTURE, NOW);
  const first = publishProjects({ gen: 10, projectModel: validModel }, rawStore, { now: NOW });
  assert.equal(first.ok, true);
  const priorJson = rawStore.readText(PROJECT_DESCRIPTOR_PATH);
  const priorJs = rawStore.readText(PROJECT_DESCRIPTOR_SCRIPT);

  // (b1) latest.js succeeds then latest.json fails after mutating latest.json -> BOTH latest.js and latest.json roll back.
  let jsonAttempts = 0;
  let sawMutatedJson = false;
  const dirtyJsonFailStore = {
    ...rawStore,
    replace(rel, data) {
      if (rel === PROJECT_DESCRIPTOR_PATH && ++jsonAttempts === 1) {
        rawStore.replace(rel, data);
        sawMutatedJson = readProjectDescriptor(rawStore).key !== first.key;
        throw Object.assign(new Error('post-write fsync failed'), { code: 'EIO' });
      }
      return rawStore.replace(rel, data);
    },
  };
  const rolledBack = publishProjects({ gen: 11, projectModel: validModel }, dirtyJsonFailStore, { now: NOW + 1_000 });
  assert.equal(sawMutatedJson, true);
  assert.equal(jsonAttempts, 2);
  assert.equal(rolledBack.ok, false);
  assert.equal(rolledBack.retained, true);
  assert.equal(rolledBack.key, first.key);
  assert.equal(rolledBack.error.code, 'EIO');
  assert.equal(rolledBack.error.restoreFailed, undefined);
  assert.equal(rawStore.readText(PROJECT_DESCRIPTOR_PATH), priorJson);
  assert.equal(rawStore.readText(PROJECT_DESCRIPTOR_SCRIPT), priorJs);
  assert.equal(readProjectDescriptor(rawStore).key, first.key);
  assert.equal(evalProjectScript(rawStore.readText(PROJECT_DESCRIPTOR_SCRIPT)).key, first.key);

  // (b2) Rollback failure itself is reported truthfully (retained: false, key: null, restoreFailed: true).
  let scriptAttempts = 0;
  const rollbackFailStore = {
    ...rawStore,
    replace(rel, data) {
      if (rel === PROJECT_DESCRIPTOR_SCRIPT && ++scriptAttempts === 2) {
        throw Object.assign(new Error('rollback write denied'), { code: 'EACCES' });
      }
      if (rel === PROJECT_DESCRIPTOR_PATH) {
        throw Object.assign(new Error('latest.json failed'), { code: 'EIO' });
      }
      return rawStore.replace(rel, data);
    },
  };
  const failedRollback = publishProjects({ gen: 12, projectModel: validModel }, rollbackFailStore, { now: NOW + 2_000 });
  assert.equal(failedRollback.ok, false);
  assert.equal(failedRollback.retained, false);
  assert.equal(failedRollback.key, null);
  assert.equal(failedRollback.descriptor, null);
  assert.equal(failedRollback.error.restoreFailed, true);
  assert.equal(readProjectPublicationError(rawStore)?.restoreFailed, true);
});

for (const level of ['project-data', 'key', 'artifact']) {
  test(`same-key repair refuses a redirected ${level} and leaves the outside directory untouched`, (t) => {
    const { dir } = tempDir(t, 'project-repair-');
    const { dir: outside } = tempDir(t, 'project-canary-');
    const store = openStore(dir);
    const input = { gen: 10, projectModel: makeLargeModel(1, 0) };
    const first = publishProjects(input, store);
    assert.equal(first.ok, true);
    const data = join(dir, 'project-data');
    const key = join(data, first.key);
    const target = { 'project-data': data, key, artifact: join(key, 'index-0.json') }[level];
    renameSync(target, `${target}.original`);
    const canary = join(outside, 'index-0.json');
    writeFileSync(canary, 'untouched');
    symlinkSync(outside, target, process.platform === 'win32' ? 'junction' : 'dir');

    const rejected = publishProjects(input, store);
    assert.equal(readFileSync(canary, 'utf8'), 'untouched');
    assert.deepEqual(readdirSync(outside), ['index-0.json']);
    assert.equal(rejected.ok, false);
    assert.equal(rejected.error.code, 'UNSAFE_PATH');
    assert.equal(readProjectArtifact(dir, `/project-data/${first.key}/index-0.json`), null);
  });
}

test('same-key repair refuses a hardlinked script without reading or replacing the outside file', (t) => {
  const { dir } = tempDir(t, 'project-hardlink-');
  const store = openStore(join(dir, 'state'));
  const input = { gen: 10, projectModel: makeLargeModel(1, 0) };
  const first = publishProjects(input, store);
  assert.equal(first.ok, true);
  const rel = `project-data/${first.key}/detail-${pid(1)}.js`;
  const outside = join(dir, 'sentinel');
  writeFileSync(outside, 'private canary');
  unlinkSync(join(store.root, rel));
  linkSync(outside, join(store.root, rel));

  let readLinkedFile = false;
  const rejected = publishProjects(input, {
    ...store,
    readText(path, limits) {
      if (path === rel) readLinkedFile = true;
      return store.readText(path, limits);
    },
  });
  assert.equal(readLinkedFile, false, 'must reject the hardlink before reading its contents');
  assert.equal(rejected.ok, false);
  assert.equal(rejected.error.code, 'UNSAFE_PATH');
  assert.equal(rejected.error.target, rel);
  assert.equal(statSync(outside).nlink, 2);
  assert.equal(readFileSync(outside, 'utf8'), 'private canary');
  assert.doesNotMatch(JSON.stringify(rejected), /private canary/);
});

test('readProjectArtifact rejects escaping symlinks/junctions and non-regular files', (t) => {
  const { dir: stateDir } = tempDir(t, 'project-art-state-');
  const { dir: outsideDir } = tempDir(t, 'project-art-outside-');
  const store = openStore(stateDir);
  const validModel = buildProjectModel(FIXTURE, NOW);
  const pub = publishProjects({ gen: 10, projectModel: validModel }, store, { now: NOW });
  assert.equal(pub.ok, true);

  // Valid regular artifact reads cleanly.
  assert.ok(readProjectArtifact(stateDir, `/project-data/${pub.key}/index-0.json`));

  // Escaping directory symlink/junction under project-data/<hash> is rejected.
  const outsideFile = join(outsideDir, 'index-0.json');
  writeFileSync(outsideFile, '{"escaped":true}', 'utf8');
  const escapeHash = 'a'.repeat(64);
  const escapeLink = join(stateDir, 'project-data', escapeHash);
  symlinkSync(outsideDir, escapeLink, process.platform === 'win32' ? 'junction' : 'dir');
  assert.equal(readProjectArtifact(stateDir, `/project-data/${escapeHash}/index-0.json`), null);

  // Non-regular entry (directory where a regular file is expected) is rejected.
  const dirHash = 'b'.repeat(64);
  mkdirSync(join(stateDir, 'project-data', dirHash, 'index-0.json'), { recursive: true });
  assert.equal(readProjectArtifact(stateDir, `/project-data/${dirHash}/index-0.json`), null);

  // Escaping file symlink (when permitted by OS policy) is also rejected.
  const fileSymHash = 'c'.repeat(64);
  mkdirSync(join(stateDir, 'project-data', fileSymHash), { recursive: true });
  let createdFileSymlink = false;
  try {
    symlinkSync(outsideFile, join(stateDir, 'project-data', fileSymHash, 'index-0.json'), 'file');
    createdFileSymlink = true;
  } catch (err) {
    if (err.code !== 'EPERM' && err.code !== 'ENOTSUP') throw err;
  }
  if (createdFileSymlink) {
    assert.equal(readProjectArtifact(stateDir, `/project-data/${fileSymHash}/index-0.json`), null);
    const artifact = join(stateDir, 'project-data', pub.key, 'index-0.js');
    unlinkSync(artifact);
    symlinkSync(outsideFile, artifact, 'file');
    const rejected = publishProjects({ gen: 10, projectModel: validModel }, store);
    assert.equal(rejected.ok, false);
    assert.equal(rejected.error.code, 'UNSAFE_PATH');
    assert.equal(readFileSync(outsideFile, 'utf8'), '{"escaped":true}');
  }
});
