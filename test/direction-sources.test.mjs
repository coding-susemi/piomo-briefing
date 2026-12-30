// allow: SIZE_OK — the assigned reader suite exercises both adapters against the same fixtures.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { buildDirectionModel } from '../src/direction-model.mjs';
import {
  createSourceCache, hasCompleteDenyContext, readDirectionSources, readDirectionSourcesSync, sameDirectionSources,
  sanitizeHubText, sourceSanitizer,
} from '../src/direction-sources.mjs';

const fixture = join(import.meta.dirname, 'fixtures', 'direction-hub');
const serialize = ({ queue, lanes, coverage }) => JSON.stringify({ queue, lanes: [...lanes], coverage });

function sandbox(t) {
  const root = fs.mkdtempSync(join(tmpdir(), 'direction-sources-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(join(root, 'lanes'));
  return root;
}

function writeQueue(root, queue) {
  fs.writeFileSync(join(root, 'work-queue.json'), JSON.stringify(queue));
}

test('sanitization checks the full field and normalized home paths', () => {
  const deny = new Set(['private-id']);
  for (const field of ['private-id', 'mon_echo', 'bash_42', 'C:\\Users\\TESTUSER\\project', '/Users/me/a', '/home/me/b', 'password=private']) {
    assert.equal(sanitizeHubText('safe '.repeat(1000) + field, deny), '[REDACTED]');
  }
  assert.equal(sanitizeHubText('확인 완료', deny), '확인 완료');
});

for (const read of [readDirectionSources, readDirectionSourcesSync]) {
  const prefix = read.name;

  test(`${prefix}: private-only changes invalidate polling without exposing tokens on the snapshot`, async t => {
    const doriStateDir = sandbox(t);
    writeQueue(doriStateDir, { serial: 'synthetic-unit' });
    const first = await read({ doriStateDir });
    assert.ok(Object.isFrozen(first));
    assert.deepEqual(Reflect.ownKeys(first), ['queue', 'lanes', 'coverage']);
    assert.doesNotMatch(serialize(first), /synthetic-unit/);
    assert.ok(sameDirectionSources(first, await read({ doriStateDir })));
    writeQueue(doriStateDir, { serial: 'different-unit' });
    const second = await read({ doriStateDir });
    assert.deepEqual(first, second);
    assert.equal(sameDirectionSources(first, second), false);
    const snapshot = { sessions: [{ sid: 's', meta: { title: 'synthetic-unit' } }] };
    const title = sources => buildDirectionModel({ sources, snapshot, now: 100 }).projects[0].title;
    assert.deepEqual([title(first), title(second)], ['[REDACTED]', 'synthetic-unit']);
  });

  for (const activeLanes of [undefined, null, {}, [null], [{}], [{ key: '' }], [{ id: 'ok' }, { laneKey: ' ' }], [{ key: 'mon_private' }], []]) {
    test(`${prefix}: active coverage requires an explicit valid list (input: ${JSON.stringify(activeLanes)})`, async t => {
      const doriStateDir = sandbox(t);
      writeQueue(doriStateDir, { activeLanes });
      const sources = await read({ doriStateDir });
      const empty = Array.isArray(activeLanes) && activeLanes.length === 0;
      assert.equal(buildDirectionModel({ sources, now: 100 }).coverage.active, empty ? 'ok' : 'unknown');
      assert.deepEqual(sources.queue.activeLanes, empty ? [] : null);
    });
  }

  test(`${prefix}: model lane identifier aliases all establish active coverage`, async t => {
    const doriStateDir = sandbox(t);
    writeQueue(doriStateDir, { activeLanes: [{ key: 'a' }, { laneKey: 'b' }, { id: 'c' }, { laneId: 'd' }] });
    const sources = await read({ doriStateDir });
    const model = buildDirectionModel({ sources, now: 100 });
    assert.equal(model.coverage.active, 'ok');
    assert.deepEqual(model.tracks.map(row => row.laneKey).sort(), ['a', 'b', 'c', 'd']);
  });

  test(`${prefix}: case-folded private echoes never reach the source or device inbox`, async t => {
    const doriStateDir = sandbox(t);
    writeQueue(doriStateDir, {
      s25Installs: [{ status: 'pending', apkSha256Short: 'feedcafe', title: 'QA FEEDCAFE' }],
      serial: 'ＭiXeD-42', monitorId: 'Runner-XYZ', digest: '1E+21',
      queue: [{ nextAction: 'mixed-42', followUp: 'RUNNER-xyz', count: 1e21 }],
    });
    const sources = await read({ doriStateDir });
    const { inbox } = buildDirectionModel({ sources, now: 100 });
    assert.deepEqual([sources.queue.s25Installs[0].title, inbox.tier1[0].title], ['[REDACTED]', '[REDACTED]']);
    assert.deepEqual(sources.queue.queue, [{ nextAction: '[REDACTED]', followUp: '[REDACTED]', count: '[REDACTED]' }]);
  });

  test(`${prefix}: completed queue and lane actions reach Tier 2 under a shared private project`, async t => {
    const doriStateDir = sandbox(t);
    writeQueue(doriStateDir, { completedLanes: [
      { key: 'build', cwd: 'C:\\Users\\TESTUSER\\projects\\demo', nextAction: 'QA' },
      { key: 'elsewhere', cwd: 'D:/projects/demo', followUp: 'old', followUpResolved: true },
    ] });
    fs.writeFileSync(join(doriStateDir, 'lanes', 'review.json'), JSON.stringify({
      cwd: 'c:/users/testuser/projects/./demo/', status: 'done', followUp: 'release',
    }));
    const sources = await read({ doriStateDir });
    const { coverage, tracks, inbox } = buildDirectionModel({ sources, now: 100 });
    assert.equal(coverage.active, 'unknown');
    assert.deepEqual(inbox.tier2.map(row => row.title).sort(), ['QA', 'release']);
    const projects = Object.fromEntries(tracks.map(row => [row.laneKey, row.projectKey]));
    assert.match(projects.build, /^cwd_/);
    assert.equal(projects.build, projects.review);
    assert.notEqual(projects.build, projects.elsewhere);
    assert.doesNotMatch(serialize(sources), /testuser/i);
  });

  test(`${prefix}: only pending S25 requests expose safe metadata and reach Tier 1`, async t => {
    const doriStateDir = sandbox(t);
    const pending = { app: 'Demo', status: 'pending_device_test', targetRepo: 'demo', requestedAt: 90 };
    writeQueue(doriStateDir, { s25Installs: [
      { ...pending, serial: 'SERIAL_TEST_0001', apkSha256Short: 'feedcafe', device: 'private', note: 'private' },
      { title: 'finished', status: 'installed' }, { title: 'stale', status: 'pending', installedAt: 80 },
      { title: 'stale KST', status: 'pending_install', installedAtKst: '2026-12-30 09:00 KST' },
    ], queue: [{ cwd: '/home/me/SERIAL_TEST_0001', nextAction: 'ok '.repeat(1000) + 'feedcafe', followUp: 'SERIAL_TEST_0001' }] });
    const sources = await read({ doriStateDir });
    assert.deepEqual(sources.queue.s25Installs, [pending]);
    assert.deepEqual(buildDirectionModel({ sources, now: 100 }).inbox.tier1.map(r => [r.kind, r.title, r.at]), [['device', 'Demo', 90]]);
    assert.equal(sources.queue.queue[0].nextAction, '[REDACTED]');
    assert.equal(sources.queue.queue[0].followUp, '[REDACTED]');
    assert.doesNotMatch(serialize(sources), /SERIAL_TEST_0001|feedcafe|private/);
  });

  test(`${prefix}: explicit device owner requests survive malformed and automated siblings`, async t => {
    const doriStateDir = sandbox(t);
    writeQueue(doriStateDir, { s25Installs: [
      { title: 'bad', status: { toString: null } }, { title: 'auto', status: 'pending', requiresOwner: false },
      { title: 'Review', requiresOwner: true }, { title: 'old', requiresOwner: true, status: 'installed' },
    ] });
    const sources = await read({ doriStateDir });
    assert.deepEqual(buildDirectionModel({ sources, now: 100 }).inbox.tier1.map(r => r.title), ['Review']);
  });

  test(`${prefix}: disabled Dori never touches fs`, async () => {
    for (const doriStateDir of [null, undefined, '']) {
      const result = await read({ doriStateDir, fs: new Proxy({}, { get: () => assert.fail('unexpected fs access') }) });
      assert.deepEqual(result.coverage, { queue: 'missing', lanes: 'missing' });
      assert.equal(result.lanes.size, 0);
      const { activeLanes, ...groups } = result.queue;
      assert.equal(activeLanes, null);
      assert.deepEqual(Object.values(groups), Array.from({ length: 12 }, () => []));
    }
  });

  test(`${prefix}: fixture retains each queue family, including keyed decisions and ordered steps`, async () => {
    const { queue, coverage } = await read({ doriStateDir: fixture });
    assert.deepEqual(coverage, { queue: 'ok', lanes: 'partial' });
    assert.deepEqual(Object.fromEntries(Object.entries(queue).map(([name, rows]) => [name, rows.length])), {
      activeLanes: 2, completedLanes: 2, recentCompleted: 2, completedRecent: 1, deferredMemos: 3,
      pendingActions: 2, pendingAfterRestart: 1, savedRoadmaps: 1, orderedRoadmap: 2,
      ownerDecisions: 2, ownerNotes: 2, queue: 4, s25Installs: 0,
    });
    assert.equal(queue.ownerDecisions[1].autoExecuteAfterPlanOkay, false);
    assert.deepEqual(queue.orderedRoadmap[0].lanes, ['demo-active-build-20261230']);
    assert.equal(queue.deferredMemos[1].items[2], '알림 권한 거부 재진입 확인');
    assert.equal(queue.queue[1].status, 'completed_plan_okay_awaiting_execute');
  });

  test(`${prefix}: merges records by filename and keeps complete reports alongside broken siblings`, async () => {
    const result = await read({ doriStateDir: fixture });
    const lane = result.lanes.get('demo-active-build-20261230');
    assert.equal(result.lanes.size, 5);
    assert.equal(lane.status, 'running');
    assert.equal(lane.report, '[REDACTED]');
    assert.equal(lane.reports.at(-1).text, '최신 테일 보고: 단위 테스트 12/12 통과, UI 스냅샷 대기');
    assert.equal(result.lanes.get('demo-plan-approved-awaiting-exec-20261230').status, 'completed_plan_okay_awaiting_execute');
    assert.deepEqual(result.lanes.get('edge-truncated-utf8').reports.map(r => r.text), ['정상 첫 번째 보고 줄', '정상 두 번째 보고 줄']);
    assert.equal(result.lanes.has('edge-malformed-json'), false);
    assert.doesNotMatch(serialize(result), /TESTUSER|SERIAL_TEST_0001|mon_TEST|bash_99|SHOULD_BE_IGNORED|ENOTDIR|�|apkSha|reportPath|memoPath/);
    assert.throws(() => result.lanes.clear(), TypeError);
    assert.throws(() => { lane.reports[0].text = 'changed'; }, TypeError);
    assert.throws(() => { result.queue.activeLanes[0].title = 'changed'; }, TypeError);
  });

  test(`${prefix}: suppresses echoes across files before publishing any record`, async t => {
    const doriStateDir = sandbox(t);
    writeQueue(doriStateDir, {
      activeLanes: [{ key: 'ok', title: 'serial SERIAL_TEST_0001', unknown: 'not-public', notes: 'digest aabb1234' }],
      ownerNotes: { note1: { note: 'arbitrary-id' } }, otherMonitorId: 'arbitrary-id',
      s25Installs: [{ serial: 'SERIAL_TEST_0001', apkSha256Short: 'aabb1234', apk: { digest: 'cafe5678' } }],
      pendingActions: [{ title: 'digest cafe5678' }],
      deferredMemos: [{ summary: 'elsewhere device-21', memoPath: '../sensitive' }],
    });
    fs.writeFileSync(join(doriStateDir, 'lanes', 'ok.json'), JSON.stringify({
      title: 'serial SERIAL_TEST_0001', nested: [{ serial: 'device-21' }], key: 'imposter', arbitraryBashId: 'worker-17',
    }));
    fs.mkdirSync(join(doriStateDir, 'lanes', 'ok'));
    fs.writeFileSync(join(doriStateDir, 'lanes', 'ok', 'report.md'), 'worker-17');
    const result = await read({ doriStateDir });
    assert.deepEqual(result.coverage, { queue: 'ok', lanes: 'ok' });
    assert.equal(result.queue.activeLanes[0].title, '[REDACTED]');
    assert.equal(result.lanes.get('ok').key, 'ok');
    assert.doesNotMatch(serialize(result), /SERIAL_TEST_0001|device-21|worker-17|not-public|arbitrary-id|aabb1234|cafe5678|sensitive|imposter/);
  });

  for (const serial of ['7654321', 7654321, 0]) {
    test(`${prefix}: redacts numeric echoes of ${typeof serial} serial ${serial} in text and typed fields`, async t => {
      const doriStateDir = sandbox(t);
      const value = Number(serial);
      writeQueue(doriStateDir, {
        s25Installs: [{ serial }],
        activeLanes: [{ key: 'live', title: value, summary: String(serial) }],
        queue: [{ key: value, summary: value, count: value, nextAction: value, followUp: value }],
      });
      const { queue } = await read({ doriStateDir });
      assert.deepEqual(queue.activeLanes, [{ key: 'live', title: '[REDACTED]', summary: '[REDACTED]' }]);
      assert.deepEqual(queue.queue, [
        { key: '[REDACTED]', summary: '[REDACTED]', count: '[REDACTED]', nextAction: '[REDACTED]', followUp: '[REDACTED]' },
      ]);
    });
  }

  test(`${prefix}: preserves typed timestamps, ordering and counts but sanitizes numeric text`, async t => {
    const doriStateDir = sandbox(t);
    const typed = { at: 1798588800000, updatedAt: 1798588800001, count: 0, seq: 3, total: 8, order: 4, step: 2 };
    writeQueue(doriStateDir, { queue: [{ ...typed, title: 1234, notes: 2125550123 }] });
    const { queue } = await read({ doriStateDir });
    assert.deepEqual(queue.queue, [{ ...typed, title: '1234', notes: '[REDACTED]' }]);
  });

  test(`${prefix}: cuts a multibyte report head and takes only the final 32 complete JSONL lines`, async t => {
    const doriStateDir = sandbox(t);
    const dir = join(doriStateDir, 'lanes', 'ok');
    fs.mkdirSync(dir);
    const head = '가'.repeat(5461);
    fs.writeFileSync(join(dir, 'report.md'), head + '끝'.repeat(100));
    const rows = Array.from({ length: 40 }, (_, i) => JSON.stringify({ text: `row${i}` }) + '\n');
    fs.writeFileSync(join(dir, 'reports.jsonl'), Buffer.concat([
      Buffer.from('가'.repeat(25000) + '\n' + rows.join('')), Buffer.from([0xe1, 0x81]),
    ]));
    const { lanes, coverage } = await read({ doriStateDir });
    assert.equal(coverage.lanes, 'partial');
    assert.equal(lanes.get('ok').report, head);
    assert.deepEqual(lanes.get('ok').reports.map(r => r.text), Array.from({ length: 32 }, (_, i) => `row${i + 8}`));
  });

  test(`${prefix}: refuses oversized queue and lane JSON even if valid`, async t => {
    const doriStateDir = sandbox(t);
    fs.writeFileSync(join(doriStateDir, 'work-queue.json'), '{}'.padEnd(8 * 1024 * 1024 + 1));
    fs.writeFileSync(join(doriStateDir, 'lanes', 'big.json'), '{}'.padEnd(256 * 1024 + 1));
    const result = await read({ doriStateDir });
    assert.deepEqual(result.coverage, { queue: 'error', lanes: 'partial' });
    assert.equal(result.lanes.size, 0);
  });

  test(`${prefix}: malformed queue is scoped and never exposes OS paths`, async t => {
    const doriStateDir = sandbox(t);
    fs.writeFileSync(join(doriStateDir, 'work-queue.json'), '{"secret":"broken"');
    fs.writeFileSync(join(doriStateDir, 'lanes', 'ok.json'), '{"title":"alive"}');
    const result = await read({ doriStateDir });
    assert.deepEqual(result.coverage, { queue: 'error', lanes: 'ok' });
    assert.equal(result.lanes.get('ok').title, 'alive');
    assert.doesNotMatch(serialize(result), /direction-sources-|SyntaxError|broken|ENOENT|ENOTDIR/);
  });

  test(`${prefix}: rejects a junction or symlink before reading its reports`, async t => {
    const doriStateDir = sandbox(t);
    const outside = sandbox(t);
    fs.writeFileSync(join(outside, 'report.md'), 'outside');
    try {
      fs.symlinkSync(outside, join(doriStateDir, 'lanes', 'linked'), 'junction');
    } catch (err) {
      if (err.code === 'EPERM' || err.code === 'EACCES') return t.skip(err.code);
      throw err;
    }
    const result = await read({ doriStateDir });
    assert.equal(result.coverage.lanes, 'partial');
    assert.equal(result.lanes.size, 0);
  });

  test(`${prefix}: invalid lane names never reach file operations`, async t => {
    const doriStateDir = sandbox(t);
    const names = ['../bad', 'nested/a', 'x\\a', 'x:ads', 'CON', 'Lpt9.txt', 'PRN', 'AUX', 'nul', 'com1', 'end.', 'end '];
    const entries = names.map(name => ({ name: name + '.json', isDirectory: () => false, isFile: () => true }));
    const unexpected = [];
    const safe = path => {
      if (![doriStateDir, join(doriStateDir, 'work-queue.json'), join(doriStateDir, 'lanes')].includes(path)) unexpected.push(path);
      return fs.lstatSync(path);
    };
    const injected = { ...fs, readdirSync: () => entries, lstatSync: safe,
      promises: { ...fs.promises, readdir: async () => entries, lstat: async path => safe(path) } };
    const result = await read({ doriStateDir, fs: injected });
    assert.deepEqual(unexpected, []);
    assert.equal(result.coverage.lanes, 'partial');
    assert.equal(result.lanes.size, 0);
  });

  for (const field of ['dev', 'ino', 'size', 'mtimeMs']) {
    test(`${prefix}: rejects a torn queue when ${field} changes on the open descriptor`, async t => {
      const doriStateDir = sandbox(t);
      writeQueue(doriStateDir, { queue: [{ title: 'torn' }] });
      let first = true;
      function changed(stat) {
        if (!first) stat[field] += Math.max(10, Math.abs(stat[field]));
        first = false;
        return stat;
      }
      const injected = { ...fs, fstatSync: fd => changed(fs.fstatSync(fd)),
        promises: { ...fs.promises, async open(path, flags) {
          const handle = await fs.promises.open(path, flags);
          const stat = handle.stat.bind(handle);
          handle.stat = async () => changed(await stat());
          return handle;
        } } };
      const result = await read({ doriStateDir, fs: injected });
      assert.equal(result.coverage.queue, 'error');
      assert.deepEqual(result.queue.queue, []);
    });
  }

  test(`${prefix}: deny context fails closed unless authoritative queue and lane metadata are complete`, async t => {
    const forged = { coverage: { queue: 'ok', lanes: 'ok' }, queue: { activeLanes: [] }, lanes: new Map() };
    assert.equal(hasCompleteDenyContext(forged), false);
    assert.equal(hasCompleteDenyContext(undefined), false);
    assert.equal(sourceSanitizer(forged)('plain text'), '[REDACTED]');
    assert.equal(sourceSanitizer(forged)('  '), '');

    const disabled = await read({ doriStateDir: null });
    assert.equal(hasCompleteDenyContext(disabled), false);
    assert.equal(sourceSanitizer(disabled)('plain text'), '[REDACTED]');

    const dir = sandbox(t);
    writeQueue(dir, { serial: 'SYNTH_DENY_01', activeLanes: [] });
    const healthy = await read({ doriStateDir: dir });
    assert.equal(hasCompleteDenyContext(healthy), true);
    assert.equal(sourceSanitizer(healthy)('ok'), 'ok');
    assert.equal(sourceSanitizer(healthy)('SYNTH_DENY_01'), '[REDACTED]');

    const queueOnlyDir = fs.mkdtempSync(join(tmpdir(), 'direction-sources-qonly-'));
    t.after(() => fs.rmSync(queueOnlyDir, { recursive: true, force: true }));
    writeQueue(queueOnlyDir, { serial: 'SYNTH_DENY_02', activeLanes: [] });
    const queueOnly = await read({ doriStateDir: queueOnlyDir });
    assert.deepEqual(queueOnly.coverage, { queue: 'ok', lanes: 'missing' });
    assert.equal(hasCompleteDenyContext(queueOnly), true);
    assert.equal(sourceSanitizer(queueOnly)('SYNTH_DENY_02'), '[REDACTED]');

    fs.mkdirSync(join(dir, 'lanes', 'long'));
    fs.writeFileSync(join(dir, 'lanes', 'long', 'report.md'), 'x'.repeat(20 * 1024));
    const clippedReport = await read({ doriStateDir: dir });
    assert.deepEqual(clippedReport.coverage, { queue: 'ok', lanes: 'partial' });
    assert.equal(hasCompleteDenyContext(clippedReport), true);

    fs.writeFileSync(join(dir, 'lanes', 'corrupt.json'), '{"broken":');
    const corruptLane = await read({ doriStateDir: dir });
    assert.deepEqual(corruptLane.coverage, { queue: 'ok', lanes: 'partial' });
    assert.equal(hasCompleteDenyContext(corruptLane), false);
    assert.equal(sourceSanitizer(corruptLane)('plain text'), '[REDACTED]');
    fs.unlinkSync(join(dir, 'lanes', 'corrupt.json'));

    writeQueue(dir, { activeLanes: 'not-a-list' });
    const partialQueue = await read({ doriStateDir: dir });
    assert.equal(partialQueue.coverage.queue, 'partial');
    assert.equal(hasCompleteDenyContext(partialQueue), false);
    assert.equal(sourceSanitizer(partialQueue)('plain text'), '[REDACTED]');

    fs.writeFileSync(join(dir, 'work-queue.json'), '{"broken":');
    const brokenQueue = await read({ doriStateDir: dir });
    assert.equal(brokenQueue.coverage.queue, 'error');
    assert.equal(hasCompleteDenyContext(brokenQueue), false);
    assert.equal(sameDirectionSources(healthy, brokenQueue), false);
  });

  test(`${prefix}: reports.jsonl deny scanning covers lines >32 and fails closed on clipped, malformed, or unterminated lines`, async t => {
    const dir = sandbox(t);
    writeQueue(dir, { activeLanes: [] });
    const laneDir = join(dir, 'lanes', 'r1');
    fs.mkdirSync(laneDir);
    const reportsFile = join(laneDir, 'reports.jsonl');

    // (1) Line 1 of a 33-line <64KB file carries a secret: denySet must include it while keeping only 32 display rows.
    const headSecret = 'SYNTH_HEAD_33';
    const tailRows = Array.from({ length: 32 }, (_, i) => JSON.stringify({ status: 'done', text: `row-${i}` }));
    fs.writeFileSync(reportsFile, [JSON.stringify({ serial: headSecret, status: 'done' }), ...tailRows].join('\n') + '\n');
    const over32 = await read({ doriStateDir: dir });
    assert.deepEqual(over32.coverage, { queue: 'ok', lanes: 'partial' });
    assert.equal(hasCompleteDenyContext(over32), true);
    assert.equal(over32.lanes.get('r1').reports.length, 32);
    assert.equal(sourceSanitizer(over32)(`echo ${headSecret}`), '[REDACTED]');
    assert.equal(sourceSanitizer(over32)('clean text'), 'clean text');
    assert.doesNotMatch(serialize(over32), new RegExp(headSecret));

    // (2) Secret before the last 64KB tail (clipped = true): must fail closed.
    const clippedSecret = 'SYNTH_CLIP_64K';
    fs.writeFileSync(reportsFile, JSON.stringify({ serial: clippedSecret, status: 'done' }) + '\n' + 'x'.repeat(70 * 1024) + '\n');
    const clipped = await read({ doriStateDir: dir });
    assert.deepEqual(clipped.coverage, { queue: 'ok', lanes: 'partial' });
    assert.equal(hasCompleteDenyContext(clipped), false);
    assert.equal(sourceSanitizer(clipped)('clean text'), '[REDACTED]');

    // (3) Malformed JSONL line: must fail closed.
    fs.writeFileSync(reportsFile, '{"serial":"SYNTH_BAD_JSON"\n' + JSON.stringify({ status: 'done' }) + '\n');
    const malformed = await read({ doriStateDir: dir });
    assert.deepEqual(malformed.coverage, { queue: 'ok', lanes: 'partial' });
    assert.equal(hasCompleteDenyContext(malformed), false);
    assert.equal(sourceSanitizer(malformed)('clean text'), '[REDACTED]');

    // (4) Unterminated trailing line without '\\n': must fail closed.
    fs.writeFileSync(reportsFile, JSON.stringify({ status: 'done' }) + '\n' + JSON.stringify({ serial: 'SYNTH_NO_NL' }));
    const unterminated = await read({ doriStateDir: dir });
    assert.deepEqual(unterminated.coverage, { queue: 'ok', lanes: 'partial' });
    assert.equal(hasCompleteDenyContext(unterminated), false);
    assert.equal(sourceSanitizer(unterminated)('clean text'), '[REDACTED]');
  });

  for (const stage of ['realpath', 'readdir']) {
    test(`${prefix}: TOCTOU ENOENT during lanes/ ${stage} fails closed`, async t => {
      const dir = sandbox(t);
      writeQueue(dir, { activeLanes: [{ key: 'lane1' }] });
      const lanesPath = join(dir, 'lanes');
      const enoent = () => Object.assign(new Error('gone'), { code: 'ENOENT' });
      const injected = {
        ...fs,
        realpathSync: p => { if (stage === 'realpath' && p === lanesPath) throw enoent(); return fs.realpathSync(p); },
        readdirSync: (p, opts) => { if (stage === 'readdir' && p === lanesPath) throw enoent(); return fs.readdirSync(p, opts); },
        promises: {
          ...fs.promises,
          realpath: async p => { if (stage === 'realpath' && p === lanesPath) throw enoent(); return fs.promises.realpath(p); },
          readdir: async (p, opts) => { if (stage === 'readdir' && p === lanesPath) throw enoent(); return fs.promises.readdir(p, opts); },
        },
      };
      const result = await read({ doriStateDir: dir, fs: injected });
      assert.deepEqual(result.coverage, { queue: 'ok', lanes: 'missing' });
      assert.equal(hasCompleteDenyContext(result), false);
      assert.equal(sourceSanitizer(result)('clean text'), '[REDACTED]');
    });
  }

  test(`${prefix}: settled cached data expires even for same-size same-mtime rewrites`, async t => {
    const doriStateDir = sandbox(t);
    const cache = createSourceCache();
    const stamp = new Date('2026-01-01T00:00:00Z');
    const load = async delta => (await read({ doriStateDir, cache, now: +stamp + delta })).queue.queue[0].title;
    function replace(title) {
      writeQueue(doriStateDir, { queue: [{ title }] });
      fs.utimesSync(join(doriStateDir, 'work-queue.json'), stamp, stamp);
    }
    replace('old');
    assert.equal(await load(3000), 'old');
    replace('new');
    assert.equal(await load(4000), 'old');
    assert.equal(await load(5001), 'new');
  });
}

test('async reads never have more than eight open descriptors across mixed entries', async t => {
  const doriStateDir = sandbox(t);
  for (let i = 0; i < 17; i++) fs.writeFileSync(join(doriStateDir, 'lanes', `${i}.json`), '{}');
  let open = 0;
  let peak = 0;
  const files = { ...fs.promises, async open(path, flags) {
    const handle = await fs.promises.open(path, flags);
    peak = Math.max(peak, ++open);
    const close = handle.close.bind(handle);
    handle.close = async () => { await close(); open--; };
    return handle;
  } };
  const result = await readDirectionSources({ doriStateDir, fs: files });
  assert.equal(result.lanes.size, 17);
  assert.ok(peak > 0 && peak <= 8);
  assert.equal(open, 0);
});

test('a shared byte-limited cache evicts the least recently used settled file', async t => {
  const roots = Array.from({ length: 3 }, () => sandbox(t));
  const stamp = new Date('2026-02-03T00:00:00Z');
  function write(root, title) {
    writeQueue(root, { queue: [{ title }], pad: 'x'.repeat(2000) });
    fs.utimesSync(join(root, 'work-queue.json'), stamp, stamp);
  }
  const cache = createSourceCache({ maxBytes: 5200 });
  const options = index => ({ cache, doriStateDir: roots[index], now: +stamp + 5000 });
  for (const root of roots) write(root, 'old');
  for (const index of [0, 1, 0, 2]) await readDirectionSources(options(index));
  for (const root of roots) write(root, 'new');
  assert.equal(readDirectionSourcesSync(options(0)).queue.queue[0].title, 'old');
  assert.equal(readDirectionSourcesSync(options(1)).queue.queue[0].title, 'new');
});
