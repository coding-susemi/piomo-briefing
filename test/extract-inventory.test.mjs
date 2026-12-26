// Generator guards: the plugin must be named, and its version file must sit beside plugin/.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { extractInventory, validateExtractedInventory } from '../src/profiles/extract-runtime-inventory.mjs';
import { pinnedOmoPath } from './helpers/pinned-plugin.mjs';
import { tempDir } from './helpers/temp.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const SCRIPT = join(here, '..', 'scripts', 'extract-inventory.mjs');
const PINNED_INVENTORY = JSON.parse(readFileSync(join(here, '..', 'src', 'profiles', 'inventory.json'), 'utf8'));

function envWithoutPlugin() {
  const env = { ...process.env };
  delete env.OMO_STABLE_PLUGIN;
  return env;
}

test('extract-inventory: no --plugin and no OMO_STABLE_PLUGIN exits 2 with a message', () => {
  const child = spawnSync(process.execPath, [SCRIPT], { encoding: 'utf8', env: envWithoutPlugin() });
  assert.equal(child.status, 2, child.stderr);
  assert.match(child.stderr, /OMO_STABLE_PLUGIN/);
});

test('extract-inventory: a plugin whose ../package.json is missing exits 2 naming that file', (t) => {
  const { dir } = tempDir(t, 'extract-inv-');
  const plugin = join(dir, 'package', 'plugin');
  mkdirSync(join(plugin, 'extensions'), { recursive: true });
  writeFileSync(join(plugin, 'extensions', 'omo.js'), 'omo');
  writeFileSync(join(plugin, 'extensions', 'omo-task.js'), 'omo-task');
  const child = spawnSync(process.execPath, [SCRIPT, '--plugin', plugin], { encoding: 'utf8', env: envWithoutPlugin() });
  assert.equal(child.status, 2, child.stderr);
  assert.match(child.stderr, /package\.json/);
});

test('extract-inventory: content-anchored extraction matches pinned inventory even when all minified identifiers are renamed', () => {
  const omoPath = pinnedOmoPath();
  const omoTaskPath = join(dirname(omoPath), 'omo-task.js');
  const omo = readFileSync(omoPath, 'utf8');
  const omoTask = readFileSync(omoTaskPath, 'utf8');

  const exact = extractInventory({ omo, omoTask, omoPath, omoTaskPath, version: PINNED_INVENTORY.version });
  assert.deepEqual(exact.inventory.agents, PINNED_INVENTORY.agents);
  assert.deepEqual(exact.inventory.categories, PINNED_INVENTORY.categories);
  assert.deepEqual(exact.inventory.lanes, PINNED_INVENTORY.lanes);
  assert.deepEqual(exact.inventory.schemaKeys, PINNED_INVENTORY.schemaKeys);

  const renamed = omo
    .replace('var nq=[', 'var ZZ9=[')
    .replace('...nq,...Object.keys(', '...ZZ9,...Object.keys(')
    .replace(',fC=[...[', ',QQ8=[...[')
    .replace('...dC,', '...WW5,')
    .replace(',dC=[', ',WW5=[')
    .replace('var rTe=[', 'var MM7=[')
    .replace('Yk=yg({', 'PP6=UU2({')
    .replace('Kk=yg({', 'NN4=UU2({')
    .replace('Jw=yg({description:bh().optional(),prompt:bh().optional()', 'TT3=UU2({description:VV1().optional(),prompt:VV1().optional()');
  assert.notEqual(renamed, omo, 'fixture must actually rename minified identifiers');

  const future = extractInventory({ omo: renamed, omoTask, omoPath, omoTaskPath, version: '5.9.0-future' });
  assert.deepEqual(future.inventory.agents, PINNED_INVENTORY.agents);
  assert.deepEqual(future.inventory.categories, PINNED_INVENTORY.categories);
  assert.deepEqual(future.inventory.lanes, PINNED_INVENTORY.lanes);
  assert.deepEqual(future.inventory.schemaKeys, PINNED_INVENTORY.schemaKeys);
  assert.match(future.anchors.agents, /^content:agents\(ZZ9\)$/);
  assert.equal(future.anchors.categories, 'content:categories');
  assert.equal(future.anchors.root, 'content:schema.root');

  assert.throws(
    () => extractInventory({ omo: 'const broken = 1;', omoTask: '', omoPath, omoTaskPath, version: '5.9.0-broken' }),
    /extract-inventory:/,
  );
});

test('validateExtractedInventory: enforces schema, version, element types, uniqueness, required roles/keys, and forbidden native keys', () => {
  const validSha = PINNED_INVENTORY.sources.omo.sha256;
  const clone = () => structuredClone(PINNED_INVENTORY);
  assert.equal(validateExtractedInventory(clone(), validSha).ok, true);

  const badCases = [
    ['wrong schema', (inv) => { inv.schema = 2; }],
    ['blank version', (inv) => { inv.version = '   '; }],
    ['non-string agent', (inv) => { inv.agents = [123, ...inv.agents]; }],
    ['duplicate agent', (inv) => { inv.agents = [...inv.agents, inv.agents[0]]; }],
    ['missing required agent', (inv) => { inv.agents = inv.agents.filter((a) => a !== 'explore'); }],
    ['missing required category', (inv) => { inv.categories = inv.categories.filter((c) => c !== 'visual-engineering'); }],
    ['missing required lane', (inv) => { inv.lanes = inv.lanes.filter((l) => l !== 'daily-normal'); }],
    ['missing required root schema key', (inv) => { inv.schemaKeys.root = inv.schemaKeys.root.filter((k) => k !== '$schema'); }],
    ['duplicate root schema key', (inv) => { inv.schemaKeys.root = [...inv.schemaKeys.root, 'agents']; }],
    ['forbidden native schema key', (inv) => { inv.schemaKeys.native = [...inv.schemaKeys.native, '$schema']; }],
    ['missing required agentEntry key', (inv) => { inv.schemaKeys.agentEntry = inv.schemaKeys.agentEntry.filter((k) => k !== 'model'); }],
    ['non-string schema key', (inv) => { inv.schemaKeys.agentEntry = [...inv.schemaKeys.agentEntry, null]; }],
  ];
  for (const [label, mutate] of badCases) {
    const inv = clone();
    mutate(inv);
    const res = validateExtractedInventory(inv, validSha);
    assert.equal(res.ok, false, `expected validation failure for ${label}`);
    assert.ok(res.errors.length > 0, `expected error details for ${label}`);
  }
});
