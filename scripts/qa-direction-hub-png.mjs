// Decoded PNG pixel verification, per-view DOM/matrix checks, and text-only secret scanning
// for the direction-hub BEFORE baseline harness.
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { sha256 } from './qa-direction-hub-guards.mjs';

const PNG_SIG = '89504e470d0a1a0a';
const BPP_BY_COLOR = { 0: 1, 2: 3, 4: 2, 6: 4 };

export function taggedError(code, message) {
  return Object.assign(new Error(`${code}: ${message}`), { code });
}

function unfilterRow(filterType, raw, rowOff, stride, bpp, curr, prev) {
  for (let i = 0; i < stride; i++) {
    const x = raw[rowOff + 1 + i];
    const a = i >= bpp ? curr[i - bpp] : 0;
    const b = prev[i];
    const c = i >= bpp ? prev[i - bpp] : 0;
    if (filterType === 0) curr[i] = x;
    else if (filterType === 1) curr[i] = (x + a) & 0xff;
    else if (filterType === 2) curr[i] = (x + b) & 0xff;
    else if (filterType === 3) curr[i] = (x + ((a + b) >> 1)) & 0xff;
    else if (filterType === 4) {
      const p = a + b - c;
      const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
      curr[i] = (x + (pa <= pb && pa <= pc ? a : (pb <= pc ? b : c))) & 0xff;
    } else throw taggedError('PNG_INVALID_FILTER', `filter=${filterType}`);
  }
}

export function validatePng(filePath, expected) {
  const bytes = fs.readFileSync(filePath);
  if (bytes.length < 33 || bytes.subarray(0, 8).toString('hex') !== PNG_SIG) {
    throw taggedError('PNG_INVALID_HEADER', `${filePath} (${bytes.length}B)`);
  }
  let off = 8, ihdr = null, iendSeen = false;
  const idatChunks = [];
  while (off + 12 <= bytes.length) {
    const len = bytes.readUInt32BE(off);
    const type = bytes.toString('ascii', off + 4, off + 8);
    const dataStart = off + 8, dataEnd = dataStart + len;
    if (dataEnd + 4 > bytes.length) throw taggedError('PNG_TRUNCATED_CHUNK', `${filePath} chunk=${type}`);
    const data = bytes.subarray(dataStart, dataEnd);
    if (!ihdr) {
      if (type !== 'IHDR' || len !== 13) throw taggedError('PNG_MISSING_IHDR', filePath);
      ihdr = { width: data.readUInt32BE(0), height: data.readUInt32BE(4), bitDepth: data[8], colorType: data[9], comp: data[10], filt: data[11], interlace: data[12] };
    } else if (type === 'IDAT') idatChunks.push(data);
    else if (type === 'IEND') { iendSeen = true; off = dataEnd + 4; break; }
    off = dataEnd + 4;
  }
  if (!ihdr || !iendSeen || !idatChunks.length) throw taggedError('PNG_CORRUPT_STRUCTURE', filePath);
  if (ihdr.width !== expected.width || ihdr.height !== expected.height) {
    throw taggedError('PNG_DIMENSION_MISMATCH', `${filePath}: ${ihdr.width}x${ihdr.height} != ${expected.width}x${expected.height}`);
  }
  const bpp = BPP_BY_COLOR[ihdr.colorType];
  if (ihdr.bitDepth !== 8 || !bpp || ihdr.comp !== 0 || ihdr.filt !== 0 || ihdr.interlace !== 0) {
    throw taggedError('PNG_UNSUPPORTED_FORMAT', `${filePath}: depth=${ihdr.bitDepth} color=${ihdr.colorType} interlace=${ihdr.interlace}`);
  }
  if (bytes.length < (expected.minBytes ?? 64)) throw taggedError('PNG_TOO_SMALL', `${filePath}: ${bytes.length}B`);
  const raw = zlib.inflateSync(Buffer.concat(idatChunks));
  const stride = ihdr.width * bpp;
  if (raw.length !== ihdr.height * (1 + stride)) {
    throw taggedError('PNG_INFLATE_LENGTH', `${filePath}: got ${raw.length}, want ${ihdr.height * (1 + stride)}`);
  }
  let prev = new Uint8Array(stride), curr = new Uint8Array(stride);
  const stepX = Math.max(1, Math.floor(ihdr.width / 64));
  const stepY = Math.max(1, Math.floor(ihdr.height / 64));
  const uniqueColors = new Set();
  let n = 0, sR = 0, sR2 = 0, sG = 0, sG2 = 0, sB = 0, sB2 = 0;
  for (let y = 0; y < ihdr.height; y++) {
    unfilterRow(raw[y * (1 + stride)], raw, y * (1 + stride), stride, bpp, curr, prev);
    if (y % stepY === 0) {
      for (let x = 0; x < ihdr.width; x += stepX) {
        const idx = x * bpp;
        const r = curr[idx], g = bpp >= 3 ? curr[idx + 1] : r, b = bpp >= 3 ? curr[idx + 2] : r;
        uniqueColors.add((r << 16) | (g << 8) | b);
        sR += r; sR2 += r * r; sG += g; sG2 += g * g; sB += b; sB2 += b * b; n++;
      }
    }
    const tmp = prev; prev = curr; curr = tmp;
  }
  const variance = n ? Math.max(0, ((sR2 / n - (sR / n) ** 2) + (sG2 / n - (sG / n) ** 2) + (sB2 / n - (sB / n) ** 2)) / 3) : 0;
  if (uniqueColors.size < (expected.minUniqueColors ?? 4) || !(variance > (expected.minVariance ?? 0))) {
    throw taggedError('PNG_BLANK_OR_UNIFORM', `${filePath}: uniqueSampledColors=${uniqueColors.size} variance=${variance.toFixed(2)}`);
  }
  return {
    file: path.basename(filePath), width: ihdr.width, height: ihdr.height, bitDepth: ihdr.bitDepth, colorType: ihdr.colorType,
    bytes: bytes.length, sha256: sha256(bytes),
    pixels: { sampled: n, uniqueSampledColors: uniqueColors.size, variance: Number(variance.toFixed(2)) }, valid: true,
  };
}

export function validateCaptureDom(meta, expected) {
  const label = expected.file || `${expected.view}-${expected.theme}`;
  if (!meta || typeof meta !== 'object') throw taggedError('CAPTURE_DOM_MISSING', label);
  if (meta.hasPageError) throw taggedError('CAPTURE_PAGE_ERROR', `#page-error on ${label}`);
  const htmlView = meta.htmlDataView ?? null;
  const shellView = meta.dataView ?? null;
  if ((htmlView !== null && htmlView !== expected.view) || (shellView !== null && shellView !== expected.view) || (htmlView ?? shellView) !== expected.view) {
    throw taggedError('CAPTURE_VIEW_MISMATCH', `${label}: want="${expected.view}" html="${htmlView ?? ''}" shell="${shellView ?? ''}"`);
  }
  if (!meta.viewMarkerMatched || !(meta.viewMarkerTextLen > 0) || !(meta.visibleTextLen > 0)) {
    throw taggedError('CAPTURE_CONTENT_EMPTY', `${label}: markerMatched=${meta.viewMarkerMatched} markerText=${meta.viewMarkerTextLen} visibleText=${meta.visibleTextLen}`);
  }
  if (meta.dataTheme !== expected.theme || meta.mediaTheme !== expected.theme) {
    throw taggedError('CAPTURE_THEME_MISMATCH', `${label}: want=${expected.theme} data=${meta.dataTheme} media=${meta.mediaTheme}`);
  }
  if (expected.fontScale === 1.3 && !(parseFloat(meta.bodyFontSize || '0') >= 18)) {
    throw taggedError('CAPTURE_FONTSCALE_FAILED', `${label}: bodyFontSize=${meta.bodyFontSize}`);
  }
  return true;
}

export function validateCaptureMatrix(captures, { viewports, views }) {
  const expectedKeys = new Set();
  for (const vp of viewports) for (const theme of vp.themes) for (const view of views) expectedKeys.add(`${view}|${vp.tag}|${theme}`);
  const seenKeys = new Set(), byHash = new Map();
  for (const c of captures) {
    const key = `${c.view}|${c.viewportTag}|${c.theme}`;
    if (!expectedKeys.has(key) || seenKeys.has(key)) throw taggedError('CAPTURE_MATRIX_UNEXPECTED', key);
    seenKeys.add(key);
    if (!c.valid || !(c.pixels?.uniqueSampledColors >= 4) || !(c.pixels?.variance > 0)) {
      throw taggedError('PNG_BLANK_OR_UNIFORM', `${c.file || key}: missing decoded pixel proof`);
    }
    validateCaptureDom(c.dom, { view: c.view, theme: c.theme, fontScale: c.fontScale, file: c.file });
    byHash.set(c.sha256, [...(byHash.get(c.sha256) || []), c.file || key]);
  }
  if (seenKeys.size !== expectedKeys.size) {
    const missing = [...expectedKeys].filter((k) => !seenKeys.has(k));
    throw taggedError('CAPTURE_MATRIX_INCOMPLETE', `got ${seenKeys.size}/${expectedKeys.size}, missing=${missing.slice(0, 5).join(',')}`);
  }
  const dups = [...byHash.entries()].filter(([, files]) => files.length > 1).map(([hash, files]) => ({ sha256: hash, files }));
  if (dups.length > 0) throw taggedError('CAPTURE_DUPLICATE_SHA256', JSON.stringify(dups));
  return { totalPngs: captures.length, uniquePngHashes: byHash.size, duplicateHashesWithinSlot: [], duplicateHashesAcrossMatrix: [] };
}

export function scanDirectoryForSecrets(targets, secrets = []) {
  const patterns = [
    { kind: 'board-token-header', re: /X-Board-Token/i },
    { kind: 'board-token-meta', re: /omo-board-token/i },
    { kind: 'bearer-token', re: /\bBearer\s+\S+/i },
    { kind: 'api-key', re: /\b(?:sk-[A-Za-z0-9]{16,}|ghp_[A-Za-z0-9]{20,}|AIza[A-Za-z0-9_-]{20,})\b/ },
  ];
  for (const [label, val] of secrets) {
    if (typeof val === 'string' && val.length >= 12) patterns.push({ kind: label, re: new RegExp(val.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')) });
  }
  const findings = [];
  let textFilesScanned = 0, binaryPngsExcludedFromTextScan = 0;
  const scanFile = (filePath, baseDir) => {
    if (filePath.toLowerCase().endsWith('.png')) { binaryPngsExcludedFromTextScan++; return; }
    textFilesScanned++;
    const text = fs.readFileSync(filePath, 'utf8');
    const rel = (baseDir ? path.relative(baseDir, filePath) : path.basename(filePath)).replace(/\\/g, '/');
    for (const pat of patterns) if (pat.re.test(text)) findings.push({ file: rel, kind: pat.kind });
  };
  const walk = (dir, baseDir) => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const p = path.join(dir, ent.name);
      if (ent.isDirectory()) walk(p, baseDir);
      else if (ent.isFile()) scanFile(p, baseDir);
    }
  };
  for (const t of Array.isArray(targets) ? targets : [targets]) {
    if (!t || !fs.existsSync(t)) continue;
    const st = fs.statSync(t);
    if (st.isDirectory()) walk(t, t);
    else if (st.isFile()) scanFile(t, null);
  }
  return {
    textFilesScanned, binaryPngsExcludedFromTextScan, textSecretLeaks: findings.length,
    pngPixelsTextScanned: false,
    note: 'Text-only regex scan across non-PNG files; binary PNG image pixels are excluded from text secret scanning.',
    findings,
  };
}
