import { join } from 'node:path';
import { readDirectionSourcesSync } from '../../src/direction-sources.mjs';

function enoent(path) {
  return Object.assign(new Error(`ENOENT: ${path}`), { code: 'ENOENT' });
}

function makeStat(entry, ino) {
  return {
    dev: 1, ino, size: entry.buf ? entry.buf.length : 0, mtimeMs: 1,
    isSymbolicLink: () => false,
    isFile: () => Boolean(entry.buf),
    isDirectory: () => Boolean(entry.children),
  };
}

export function makeDirectionSources(queue = {}, lanes = []) {
  const root = join('/', 'direction-fixture');
  const lanesDir = join(root, 'lanes');
  const nodes = new Map();
  let nextIno = 1;
  const dir = path => {
    if (!nodes.has(path)) nodes.set(path, { children: new Map(), ino: nextIno++ });
    return nodes.get(path);
  };
  const file = (parent, name, content) => {
    const path = join(parent, name);
    const entry = { buf: Buffer.from(content, 'utf8'), ino: nextIno++ };
    nodes.set(path, entry);
    dir(parent).children.set(name, entry);
  };

  dir(root);
  file(root, 'work-queue.json', JSON.stringify({ activeLanes: [], ...queue }));
  dir(lanesDir);
  dir(root).children.set('lanes', nodes.get(lanesDir));

  for (const lane of lanes) {
    const { key, report, reports, ...data } = lane;
    if (Object.keys(data).length) file(lanesDir, `${key}.json`, JSON.stringify(data));
    if (typeof report === 'string' && report || Array.isArray(reports) && reports.length) {
      const sub = join(lanesDir, key);
      dir(sub);
      dir(lanesDir).children.set(key, nodes.get(sub));
      if (typeof report === 'string' && report) file(sub, 'report.md', report);
      if (Array.isArray(reports) && reports.length) {
        file(sub, 'reports.jsonl', reports.map(row => JSON.stringify(row)).join('\n') + '\n');
      }
    }
  }

  const open = new Map();
  let nextFd = 10;
  const fs = {
    lstatSync(path) {
      const entry = nodes.get(path);
      if (!entry) throw enoent(path);
      return makeStat(entry, entry.ino);
    },
    realpathSync(path) {
      if (!nodes.has(path)) throw enoent(path);
      return path;
    },
    readdirSync(path) {
      const entry = nodes.get(path);
      if (!entry?.children) throw enoent(path);
      return [...entry.children.entries()].map(([name, child]) => ({
        name, isFile: () => Boolean(child.buf), isDirectory: () => Boolean(child.children),
      }));
    },
    openSync(path) {
      const entry = nodes.get(path);
      if (!entry?.buf) throw enoent(path);
      const fd = nextFd++;
      open.set(fd, entry);
      return fd;
    },
    fstatSync(fd) {
      const entry = open.get(fd);
      return makeStat(entry, entry.ino);
    },
    readSync(fd, buffer, offset, length, position) {
      const { buf } = open.get(fd);
      const slice = buf.subarray(position, position + length);
      slice.copy(buffer, offset);
      return slice.length;
    },
    closeSync(fd) { open.delete(fd); },
  };
  return readDirectionSourcesSync({ doriStateDir: root, fs, now: 1000 });
}
