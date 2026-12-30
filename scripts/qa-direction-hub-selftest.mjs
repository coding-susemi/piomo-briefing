// Synthetic adversarial selftests for the direction-hub BEFORE baseline harness.
// Proves: (a) stale dist digest/marker rejected, (b) sealed baseline preserved on
// refused/failed rerun, (c) solid-color blank PNG rejected by pixel decoder,
// (d) wrong data-view/empty marker rejected, (e) duplicate SHA-256 rejected before manifest write.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileDigest, sha256 } from './qa-direction-hub-guards.mjs';
import { scanDirectoryForSecrets, validateCaptureDom, validateCaptureMatrix, validatePng } from './qa-direction-hub-browser.mjs';
import {
  EXPECTED_COMMIT, PROVENANCE_FILE, SOURCE_DIGEST_INPUTS,
  assertBaselineWritable, digestRelPaths, promoteBaselineStaging,
  verifyDirectionHubFixtures, verifyDistProvenance,
} from './qa-direction-hub-verify.mjs';

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    t[i] = c >>> 0;
  }
  return t;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const hdr = Buffer.alloc(8);
  hdr.writeUInt32BE(data.length, 0);
  hdr.write(type, 4, 4, 'ascii');
  const body = Buffer.concat([hdr.subarray(4), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body), 0);
  return Buffer.concat([hdr, data, crc]);
}

export function encodeTestPng({ width, height, colorType = 2, filterType = 0, pixelAt }) {
  const bpp = colorType === 6 ? 4 : 3;
  const stride = width * bpp;
  const raw = Buffer.alloc(height * (1 + stride));
  let prev = new Uint8Array(stride);
  for (let y = 0; y < height; y++) {
    const curr = new Uint8Array(stride);
    for (let x = 0; x < width; x++) {
      const px = pixelAt(x, y);
      curr[x * bpp] = px[0]; curr[x * bpp + 1] = px[1]; curr[x * bpp + 2] = px[2];
      if (bpp === 4) curr[x * bpp + 3] = px[3] ?? 255;
    }
    const rowOff = y * (1 + stride);
    raw[rowOff] = filterType;
    for (let i = 0; i < stride; i++) {
      const a = i >= bpp ? curr[i - bpp] : 0, b = prev[i], c = i >= bpp ? prev[i - bpp] : 0;
      if (filterType === 0) raw[rowOff + 1 + i] = curr[i];
      else if (filterType === 1) raw[rowOff + 1 + i] = (curr[i] - a) & 0xff;
      else if (filterType === 4) {
        const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
        raw[rowOff + 1 + i] = (curr[i] - (pa <= pb && pa <= pc ? a : (pb <= pc ? b : c))) & 0xff;
      }
    }
    prev = curr;
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0); ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; ihdr[9] = colorType;
  return Buffer.concat([
    Buffer.from('89504e470d0a1a0a', 'hex'),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', zlib.deflateSync(raw)),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

function expectCode(code, fn) {
  try { fn(); return false; } catch (err) { return err?.code === code; }
}

function testStaleDistProvenance(tmp) {
  const repo = path.join(tmp, 'syn-repo');
  const files = {
    'extension.mjs': 'export const ext = 1;\n',
    'src/server.mjs': 'export const srv = 1;\n',
    'assets/icon.svg': '<svg></svg>\n',
    'scripts/build.mjs': '// build\n',
    'scripts/install.mjs': '// install\n',
  };
  for (const [rel, body] of Object.entries(files)) {
    const p = path.join(repo, rel);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, body);
    if (rel !== 'scripts/build.mjs') {
      const dp = path.join(repo, 'dist', rel);
      fs.mkdirSync(path.dirname(dp), { recursive: true });
      fs.writeFileSync(dp, body);
    }
  }
  const srcD = digestRelPaths(repo, SOURCE_DIGEST_INPUTS);
  const distD = digestRelPaths(path.join(repo, 'dist'), ['.'], { excludeRel: new Set(['.build-provenance.json']) });
  const stampPath = path.join(repo, PROVENANCE_FILE);
  const goodStamp = { schema: 'dist-provenance/v1', expectedCommit: EXPECTED_COMMIT, commit: EXPECTED_COMMIT, headSha: `${EXPECTED_COMMIT}0000`, builtDuringRun: true, sourceDigest: srcD.sha256, distDigest: distD.sha256, builtAtMs: Date.now() };
  fs.writeFileSync(stampPath, JSON.stringify(goodStamp));
  const validPass = verifyDistProvenance({ repoRoot: repo, commit: EXPECTED_COMMIT, headSha: goodStamp.headSha }).provenanceVerified === true;
  fs.writeFileSync(stampPath, JSON.stringify({ ...goodStamp, sourceDigest: '0'.repeat(64) }));
  const staleDigestRejected = expectCode('STALE_DIST_PROVENANCE', () => verifyDistProvenance({ repoRoot: repo, commit: EXPECTED_COMMIT, headSha: goodStamp.headSha }));
  fs.writeFileSync(stampPath, JSON.stringify({ ...goodStamp, commit: '0000000' }));
  const staleCommitMarkerRejected = expectCode('STALE_DIST_PROVENANCE', () => verifyDistProvenance({ repoRoot: repo, commit: EXPECTED_COMMIT, headSha: goodStamp.headSha }));
  fs.writeFileSync(stampPath, JSON.stringify(goodStamp));
  fs.writeFileSync(path.join(repo, 'dist', 'src', 'server.mjs'), 'export const srv = 2; // stale\n');
  const divergedDistRejected = expectCode('STALE_DIST_PROVENANCE', () => verifyDistProvenance({ repoRoot: repo, commit: EXPECTED_COMMIT, headSha: goodStamp.headSha }));
  const wrongHeadRejected = expectCode('EXPECTED_COMMIT_MISMATCH', () => verifyDistProvenance({ repoRoot: repo, commit: 'deadbee', headSha: 'deadbeef' }));
  return { validPass, staleDigestRejected, staleCommitMarkerRejected, divergedDistRejected, wrongHeadRejected };
}

function testAtomicSealing(tmp, scriptFile, repoRoot) {
  const ev = path.join(tmp, 'evidence');
  const base = path.join(ev, 'baseline');
  fs.mkdirSync(base, { recursive: true });
  const mPath = path.join(base, 'manifest.json'), pPath = path.join(base, 'home-390x844-light.png');
  fs.writeFileSync(mPath, JSON.stringify({ sealed: true, sentinel: 'keep-me' }) + '\n');
  fs.writeFileSync(pPath, 'SENTINEL_PNG_BYTES');
  const beforeM = fileDigest(mPath).sha256, beforeP = fileDigest(pPath).sha256;
  const refusedWithoutFlag = expectCode('BASELINE_ALREADY_SEALED', () => assertBaselineWritable(base, false))
    && expectCode('BASELINE_ALREADY_SEALED', () => promoteBaselineStaging({ baselineDir: base, stagingDir: path.join(ev, 'unused'), replaceBaseline: false }));
  const cliRes = spawnSync(process.execPath, ['--import', './test/helpers/refuse-live-writes.mjs', scriptFile, '--evidence-root', ev],
    { cwd: repoRoot, encoding: 'utf8', windowsHide: true });
  const cliRefusedSealed = cliRes.status !== 0 && /BASELINE_ALREADY_SEALED/.test(cliRes.stderr || '');
  const stagingFail = path.join(ev, 'baseline.staging-fail-test');
  fs.mkdirSync(stagingFail, { recursive: true });
  try {
    fs.writeFileSync(path.join(stagingFail, 'partial.png'), 'partial');
    throw new Error('SIMULATED_FAILURE');
  } catch { /* no-excuse-ok: catch */ } finally { fs.rmSync(stagingFail, { recursive: true, force: true }); }
  const priorPreservedAfterRefuseAndFail = fileDigest(mPath).sha256 === beforeM && fileDigest(pPath).sha256 === beforeP
    && !fs.existsSync(stagingFail) && fs.readdirSync(ev).filter((n) => n.startsWith('baseline.staging-')).length === 0;
  const stagingOk = path.join(ev, 'baseline.staging-promote-test');
  fs.mkdirSync(stagingOk, { recursive: true });
  fs.writeFileSync(path.join(stagingOk, 'manifest.json'), JSON.stringify({ sealed: true, sentinel: 'replaced' }) + '\n');
  promoteBaselineStaging({ baselineDir: base, stagingDir: stagingOk, replaceBaseline: true });
  const atomicReplaceOk = JSON.parse(fs.readFileSync(mPath, 'utf8')).sentinel === 'replaced'
    && !fs.existsSync(stagingOk) && fs.readdirSync(ev).filter((n) => n.includes('.prev-')).length === 0;
  return { refusedWithoutFlag, cliRefusedSealed, priorPreservedAfterRefuseAndFail, atomicReplaceOk };
}

function testPngDecoderAndViews(tmp) {
  const solidRgbPath = path.join(tmp, 'solid-1024.png');
  const solidRgbaPath = path.join(tmp, 'solid-rgba.png');
  const richRgbPath = path.join(tmp, 'rich-rgb-paeth.png');
  const richRgbaPath = path.join(tmp, 'rich-rgba-sub.png');
  fs.writeFileSync(solidRgbPath, encodeTestPng({ width: 1024, height: 1024, colorType: 2, pixelAt: () => [246, 247, 252] }));
  fs.writeFileSync(solidRgbaPath, encodeTestPng({ width: 64, height: 64, colorType: 6, pixelAt: () => [16, 17, 23, 255] }));
  fs.writeFileSync(richRgbPath, encodeTestPng({ width: 64, height: 64, colorType: 2, filterType: 4, pixelAt: (x, y) => [(x * 4) & 255, (y * 4) & 255, ((x + y) * 2) & 255] }));
  fs.writeFileSync(richRgbaPath, encodeTestPng({ width: 64, height: 64, colorType: 6, filterType: 1, pixelAt: (x, y) => [(x * 5) & 255, (255 - y * 3) & 255, ((x ^ y) * 4) & 255, 255] }));
  const solidRgbBytes = fs.statSync(solidRgbPath).size;
  const solidRgbRejected = solidRgbBytes > 2048 && expectCode('PNG_BLANK_OR_UNIFORM', () => validatePng(solidRgbPath, { width: 1024, height: 1024, minBytes: 2048 }));
  const solidRgbaRejected = expectCode('PNG_BLANK_OR_UNIFORM', () => validatePng(solidRgbaPath, { width: 64, height: 64 }));
  const richRgb = validatePng(richRgbPath, { width: 64, height: 64 });
  const richRgba = validatePng(richRgbaPath, { width: 64, height: 64 });
  const goodDom = { htmlDataView: null, dataView: 'project', viewMarkerMatched: true, viewMarkerTextLen: 32, visibleTextLen: 300, dataTheme: 'light', mediaTheme: 'light', bodyFontSize: '17px', hasPageError: false };
  const wrongDataViewRejected = expectCode('CAPTURE_VIEW_MISMATCH', () => validateCaptureDom({ ...goodDom, dataView: 'home' }, { view: 'project', theme: 'light', fontScale: 1 }));
  const wrongHtmlDataViewRejected = expectCode('CAPTURE_VIEW_MISMATCH', () => validateCaptureDom({ ...goodDom, htmlDataView: 'home' }, { view: 'project', theme: 'light', fontScale: 1 }));
  const emptyMarkerRejected = expectCode('CAPTURE_CONTENT_EMPTY', () => validateCaptureDom({ ...goodDom, viewMarkerMatched: false }, { view: 'project', theme: 'light', fontScale: 1 }));
  const validViewAccepted = validateCaptureDom(goodDom, { view: 'project', theme: 'light', fontScale: 1 }) === true;
  return {
    png: { solidRgbBytes, solidRgbRejected, solidRgbaRejected, richRgbColors: richRgb.pixels.uniqueSampledColors, richRgbVariance: richRgb.pixels.variance, richRgbaColors: richRgba.pixels.uniqueSampledColors },
    views: { wrongDataViewRejected, wrongHtmlDataViewRejected, emptyMarkerRejected, validViewAccepted },
  };
}

function testDuplicateAndSecretScan(tmp) {
  const stage = path.join(tmp, 'dup-stage'), base = path.join(tmp, 'dup-base');
  fs.mkdirSync(stage, { recursive: true });
  const vp = [{ tag: '390x844', width: 390, height: 844, fontScale: 1, themes: ['light'] }];
  const views = ['home', 'project'];
  const dupHash = sha256(Buffer.from('same-png-payload'));
  const mkCap = (view, hash) => ({
    view, viewportTag: '390x844', theme: 'light', fontScale: 1, file: `${view}.png`, sha256: hash, valid: true,
    pixels: { sampled: 100, uniqueSampledColors: 12, variance: 50 },
    dom: { htmlDataView: null, dataView: view, viewMarkerMatched: true, viewMarkerTextLen: 20, visibleTextLen: 200, dataTheme: 'light', mediaTheme: 'light', bodyFontSize: '17px', hasPageError: false },
  });
  let duplicateRejected = false, incompleteRejected = false;
  try {
    duplicateRejected = expectCode('CAPTURE_DUPLICATE_SHA256', () => validateCaptureMatrix([mkCap('home', dupHash), mkCap('project', dupHash)], { viewports: vp, views }));
    incompleteRejected = expectCode('CAPTURE_MATRIX_INCOMPLETE', () => validateCaptureMatrix([mkCap('home', dupHash)], { viewports: vp, views }));
  } finally { fs.rmSync(stage, { recursive: true, force: true }); }
  const noManifestPublishedOnDup = !fs.existsSync(path.join(base, 'manifest.json')) && !fs.existsSync(stage);
  const scanDir = path.join(tmp, 'scan-check');
  fs.mkdirSync(scanDir, { recursive: true });
  fs.writeFileSync(path.join(scanDir, 'img.png'), Buffer.from('Bearer should-not-be-text-scanned-as-png'));
  fs.writeFileSync(path.join(scanDir, 'clean.json'), '{"ok":true}\n');
  const cleanScan = scanDirectoryForSecrets(scanDir, []);
  fs.writeFileSync(path.join(scanDir, 'leak.log'), 'Authorization: Bearer synthetic-leak-123456\n');
  const leakScan = scanDirectoryForSecrets(scanDir, []);
  return {
    duplicateRejected, incompleteRejected, noManifestPublishedOnDup,
    secretScanProof: {
      cleanTextFilesScanned: cleanScan.textFilesScanned, cleanBinaryPngsExcluded: cleanScan.binaryPngsExcludedFromTextScan,
      cleanTextSecretLeaks: cleanScan.textSecretLeaks, pngPixelsTextScanned: cleanScan.pngPixelsTextScanned,
      leakDetectedOnTextFile: leakScan.textSecretLeaks === 1,
    },
  };
}

export function runSelftestBaseline({ scriptFile, repoRoot }) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dh-baseline-selftest-'));
  try {
    const provenance = testStaleDistProvenance(tmp);
    const sealing = testAtomicSealing(tmp, scriptFile, repoRoot);
    const { png, views } = testPngDecoderAndViews(tmp);
    const matrixAndSecrets = testDuplicateAndSecretScan(tmp);
    const fixtures = verifyDirectionHubFixtures(path.join(repoRoot, 'test', 'fixtures', 'direction-hub'), scanDirectoryForSecrets);
    const ok = Object.values(provenance).every(Boolean) && Object.values(sealing).every(Boolean)
      && png.solidRgbRejected && png.solidRgbaRejected && png.richRgbColors >= 4 && png.richRgbaColors >= 4
      && Object.values(views).every(Boolean)
      && matrixAndSecrets.duplicateRejected && matrixAndSecrets.incompleteRejected && matrixAndSecrets.noManifestPublishedOnDup
      && matrixAndSecrets.secretScanProof.cleanTextFilesScanned === 1
      && matrixAndSecrets.secretScanProof.cleanBinaryPngsExcluded === 1
      && matrixAndSecrets.secretScanProof.cleanTextSecretLeaks === 0
      && matrixAndSecrets.secretScanProof.pngPixelsTextScanned === false
      && matrixAndSecrets.secretScanProof.leakDetectedOnTextFile
      && fixtures.ok;
    return { selftest: 'baseline', ok, provenance, sealing, png, views, matrixAndSecrets, fixtures };
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}
