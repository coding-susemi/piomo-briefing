// 5.1.44 refresh layer tests: inventory rows, absent read-only rows, registry-driven ChatGPT
// picker, guide hashes, roster rows.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  ABSENT_LABEL, AGENT_IDS, DEFAULT_LANE, INVENTORY_VERSION, agentRosterRows, buildRoster, chatGptPickerModels,
  inventoryStatus, recommendationGuide, refreshRoutingRows,
} from '../src/profiles/refresh.mjs';
import {
  BUILTIN_CATEGORY_DEFAULTS, BUILTIN_MODEL_PROFILES, BUILTIN_ROLE_CATEGORIES,
  LATEST_MODEL_BY_FAMILY, ROLE_INVENTORY, canonicalCategoryRole,
} from '../src/profiles/model.mjs';
import { pinnedOmoPath, pinnedPackageVersion, pinnedPluginDir } from './helpers/pinned-plugin.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const inventoryPath = path.join(here, '..', 'src', 'profiles', 'inventory.json');
const inventory = JSON.parse(await readFile(inventoryPath, 'utf8'));

const sha256 = (buffer) => createHash('sha256').update(buffer).digest('hex');

test('inventory sha256 values equal the current pinned bundle files', async () => {
  for (const key of ['omo', 'omoTask']) {
    const source = inventory.sources[key];
    const bytes = await readFile(source.path);
    assert.equal(sha256(bytes), source.sha256, `${key} source hash`);
  }
  assert.equal(inventory.version, pinnedPackageVersion());
});

test('ABSENT_LABEL and INVENTORY_VERSION follow inventory.json', () => {
  assert.equal(INVENTORY_VERSION, inventory.version);
  assert.equal(ABSENT_LABEL, `${inventory.version}에 없음`);
});

test('every inventory id appears as a routing row', () => {
  const layer = {
    agents: { oracle: { model: 'sol' }, ouroboros: { model: 'flash-high' } },
    categories: { 'fast-explore': { model: 'flash-high' } },
  };
  const rows = refreshRoutingRows({ inventory, layer });
  const keys = new Set(rows.map((row) => `${row.section}/${row.role}`));
  for (const section of ['agents', 'categories']) {
    for (const role of inventory[section]) assert.ok(keys.has(`${section}/${role}`), `missing row ${section}/${role}`);
  }
});

test('roles absent from 5.1.44 and not declared by the layer are read-only and labelled', () => {
  const layer = {};
  const rows = refreshRoutingRows({ inventory, layer });
  for (const [section, role] of [['agents', 'oracle'], ['agents', 'ouroboros'], ['categories', 'fast-explore']]) {
    const row = rows.find((entry) => entry.section === section && entry.role === role);
    assert.equal(row.readOnly, true, `${section}/${role} read-only`);
    assert.equal(row.absentIn, inventory.version);
    assert.equal(row.stateLabel, ABSENT_LABEL);
    assert.deepEqual(row.config, layer[section]?.[role] ?? null);
  }
  const live = refreshRoutingRows({ inventory }).find((row) => row.section === 'agents' && row.role === 'explore');
  assert.equal(live.readOnly, false);
  assert.equal(live.stateLabel, null);
});

// The engine serves an agent its profile layer declares (oracle, with its tools) or an agent file defines
// (agents/ouroboros.md) even when the bundle's builtin list omits it, and resolves its model from that layer entry.
test('a role the profile declares or an agent file defines is editable; a disabled one is not', () => {
  const layer = {
    agents: { oracle: { tools: { read: true }, model: 'sol' }, ouroboros: { model: 'flash-high' } },
    categories: { 'fast-explore': { model: 'kimi-max' } },
  };
  const rows = refreshRoutingRows({ inventory, layer });
  for (const role of ['oracle', 'ouroboros']) {
    const row = rows.find((entry) => entry.section === 'agents' && entry.role === role);
    assert.equal(row.readOnly, false, `agents/${role} editable`);
    assert.equal(row.absentIn, null);
    assert.equal(row.stateLabel, null);
    assert.deepEqual(row.config, layer.agents[role]);
  }
  const category = rows.find((entry) => entry.section === 'categories' && entry.role === 'fast-explore');
  assert.equal(category.readOnly, false, 'a declared category the bundle lacks is editable (#1562 B)');
  assert.equal(category.stateLabel, null);
  assert.deepEqual(category.config, layer.categories['fast-explore']);
  const offCategory = refreshRoutingRows({ inventory, layer: { categories: { 'fast-explore': { model: 'kimi-max', disable: true } } } })
    .find((entry) => entry.section === 'categories' && entry.role === 'fast-explore');
  assert.equal(offCategory.readOnly, true, 'a disabled declared category stays read-only');
  const disabled = refreshRoutingRows({ inventory, layer: { agents: { oracle: { model: 'sol', disable: true } } } })
    .find((entry) => entry.section === 'agents' && entry.role === 'oracle');
  assert.equal(disabled.readOnly, true);
  const fromFile = refreshRoutingRows({ inventory, agentFiles: ['ouroboros'] })
    .find((entry) => entry.section === 'agents' && entry.role === 'ouroboros');
  assert.equal(fromFile.readOnly, false);
  assert.equal(fromFile.config, null);
});

test('a role new in 5.1.44 becomes a row, group extras when no purpose group fits', () => {
  const extended = {
    ...inventory,
    agents: [...inventory.agents, 'sentinel-agent'],
    categories: [...inventory.categories, 'sentinel-category'],
  };
  const rows = refreshRoutingRows({ inventory: extended });
  const agent = rows.find((row) => row.section === 'agents' && row.role === 'sentinel-agent');
  const category = rows.find((row) => row.section === 'categories' && row.role === 'sentinel-category');
  assert.equal(agent.group, 'extras');
  assert.equal(category.group, 'extras');
  assert.equal(agent.readOnly, false);
  assert.equal(category.readOnly, false);
});

test('ChatGPT picker lists every registry-served model for the provider', () => {
  const registryModels = [
    { provider: 'chatgpt-subscription', id: 'chatgpt-subscription/gpt-6.1-sol' },
    { provider: 'chatgpt-subscription', id: 'chatgpt-subscription/gpt-6-astra' },
    { provider: 'chatgpt-subscription', id: 'chatgpt-subscription/gpt-7-nova' },
    { provider: 'anthropic-subscription', id: 'anthropic-subscription/claude-opus-5-5' },
    'chatgpt-subscription/gpt-6-sol',
    { provider: 'chatgpt-subscription', id: 'chatgpt-subscription/gpt-6.1-sol' },
  ];
  assert.deepEqual(chatGptPickerModels({ registryModels }), [
    'chatgpt-subscription/gpt-6.1-sol',
    'chatgpt-subscription/gpt-6-astra',
    'chatgpt-subscription/gpt-7-nova',
    'chatgpt-subscription/gpt-6-sol',
  ]);
  assert.deepEqual(chatGptPickerModels({ registryModels: [] }), []);
});

test('the guide pins the two plugin files by path and sha256, never 5.1.33', async () => {
  const guide = recommendationGuide({
    inventory,
    manifest: { title: 'guide', snapshotDate: '2026-10-14', sources: [{ webUrl: 'https://example', ref: 'v5.1.33' }] },
  });
  assert.equal(guide.version, inventory.version);
  assert.deepEqual(guide.sources, [
    { path: inventory.sources.omo.path, sha256: inventory.sources.omo.sha256 },
    { path: inventory.sources.omoTask.path, sha256: inventory.sources.omoTask.sha256 },
  ]);
  assert.equal(inventory.sources.omo.sha256, sha256(await readFile(pinnedOmoPath())));
  assert.equal(inventory.sources.omoTask.sha256, sha256(await readFile(path.join(pinnedPluginDir(), 'extensions', 'omo-task.js'))));
  assert.equal(JSON.stringify(guide).includes('5.1.33'), false);
  assert.throws(() => recommendationGuide({ inventory: { sources: {} } }), /path and sha256/);
});

test('the four primary agents become roster rows with lane select and optional pin', () => {
  const roster = buildRoster({ now: '2026-10-20T00:00:00.000Z' });
  assert.deepEqual(Object.keys(roster.agents), AGENT_IDS);
  assert.equal(roster.v, 1);
  assert.equal(roster.revision, 0);
  assert.equal(roster.updatedAt, '2026-10-20T00:00:00.000Z');
  for (const id of AGENT_IDS) {
    assert.deepEqual(roster.agents[id], { lane: DEFAULT_LANE[id], pin: null, rev: 0 });
  }
  const rows = agentRosterRows({ roster });
  assert.equal(rows.length, 4);
  for (const row of rows) {
    assert.ok(AGENT_IDS.includes(row.id));
    assert.equal(row.laneOptions.length, 4);
    assert.equal(row.laneOptions.find((option) => option.selected).value, DEFAULT_LANE[row.id]);
    assert.equal(row.pin, null);
    assert.equal(row.pinEditable, true);
    assert.equal(row.readOnly, false);
  }
  const pinned = buildRoster({
    now: '2026-10-20T00:00:00.000Z',
    agents: { atlas: { pin: { provider: 'chatgpt-subscription', modelId: 'gpt-6.1-sol', thinking: 'high' }, rev: 3 } },
  });
  assert.deepEqual(pinned.agents.atlas.pin, { provider: 'chatgpt-subscription', modelId: 'gpt-6.1-sol', thinking: 'high' });
  assert.equal(pinned.agents.atlas.rev, 3);
  assert.throws(() => buildRoster({ now: '2026-10-20T00:00:00.000Z', agents: { extra: {} } }), /unknown agent id/);
  assert.throws(() => buildRoster({ now: '2026-10-20T00:00:00.000Z', agents: { atlas: { lane: 'nope' } } }), /unknown lane/);
  assert.throws(() => buildRoster({ now: 'not-a-date' }), /ISO/);
});

test('inventoryStatus flags a stale bundle hash', () => {
  assert.deepEqual(inventoryStatus({ inventory }), { version: inventory.version, stale: false, staleSources: [] });
  const stale = inventoryStatus({ inventory, live: { omo: 'deadbeef' } });
  assert.equal(stale.stale, true);
  assert.deepEqual(stale.staleSources, ['omo']);
});

test('the ported RoleInventory stays the parity baseline (19 display rows)', () => {
  const rows = refreshRoutingRows({ inventory });
  assert.equal(rows.filter((row) => !row.readOnly).length, inventory.agents.length + inventory.categories.length);
  assert.equal(ROLE_INVENTORY.agents.length + ROLE_INVENTORY.categories.length, 19);
  assert.equal(rows.length, 19);
});

test('5.1.193 inventory sync, claudeOpus 5-6, deep category merge and model chains', () => {
  assert.equal(inventory.version, '5.1.193');
  assert.equal(LATEST_MODEL_BY_FAMILY.claudeOpus, 'claude-opus-5-6');
  assert.equal(BUILTIN_CATEGORY_DEFAULTS['unspecified-high'].model, 'anthropic/claude-opus-5-6');
  assert.equal(BUILTIN_MODEL_PROFILES['daily-normal'][0].model, 'claude-opus-5-6');
  assert.equal(BUILTIN_MODEL_PROFILES['daily-heavy'][0].model, 'claude-opus-5-6');
  assert.equal(BUILTIN_MODEL_PROFILES['daily-heavy'][0].variant, 'xhigh');
  assert.equal(BUILTIN_MODEL_PROFILES['daily-heavy'].length, 3);
  assert.ok(inventory.categories.includes('deep'));
  assert.equal(inventory.categories.includes('deep-low'), false);
  assert.equal(inventory.categories.includes('deep-high'), false);
  assert.deepEqual(BUILTIN_ROLE_CATEGORIES['omo-native-gate-reviewer'], ['deep', 'unspecified-high']);
  assert.deepEqual(BUILTIN_ROLE_CATEGORIES['omo-native-qa-executor'], ['deep', 'unspecified-low']);
  assert.equal(canonicalCategoryRole('deep-low'), 'deep');
  assert.equal(canonicalCategoryRole('deep-high'), 'deep');
  assert.equal(LATEST_MODEL_BY_FAMILY.gptAstra, 'gpt-6.3-astra');
  assert.equal(BUILTIN_CATEGORY_DEFAULTS.deep.model, 'chatgpt-subscription/gpt-6.3-astra');
  assert.equal(BUILTIN_CATEGORY_DEFAULTS.deep.variant, 'medium');
  assert.equal(BUILTIN_CATEGORY_DEFAULTS['visual-engineering'].model, 'anthropic-subscription/claude-fable-5-2');
  assert.equal(BUILTIN_CATEGORY_DEFAULTS['visual-engineering'].variant, 'max');
  assert.equal(BUILTIN_MODEL_PROFILES['geeky-normal'][0].model, 'gpt-6.3-astra');
  assert.equal(BUILTIN_MODEL_PROFILES['geeky-normal'].length, 7);
  assert.deepEqual(
    BUILTIN_MODEL_PROFILES['geeky-normal'].find((e) => e.model === 'gpt-6.1-sol').providers,
    ['chatgpt-subscription', 'openai', 'github-copilot', 'opencode'],
  );
  assert.equal(BUILTIN_MODEL_PROFILES['geeky-heavy'][0].model, 'gpt-6.3-astra');
  assert.equal(BUILTIN_MODEL_PROFILES['geeky-heavy'].length, 2);

  // Legacy layers that still declare deep-low or deep-high keep them editable alongside deep.
  const rows = refreshRoutingRows({
    inventory,
    layer: { categories: { deep: { model: 'sol-medium' }, 'deep-low': { model: 'sol' } } },
  });
  const deepRow = rows.find((row) => row.section === 'categories' && row.role === 'deep');
  const legacyRow = rows.find((row) => row.section === 'categories' && row.role === 'deep-low');
  assert.equal(deepRow.readOnly, false);
  assert.equal(deepRow.group, 'reasoning');
  assert.equal(legacyRow.readOnly, false);
  assert.equal(legacyRow.group, 'extras');
});

test('5.1.193 librarian and retired categories stay retired with consolidation hints even when layer declares them', () => {
  const layer = {
    agents: { librarian: { model: 'kimi' }, oracle: { model: 'sol' } },
    categories: { ultrabrain: { model: 'astra' }, artistry: { model: 'fable' }, writing: { model: 'pro' }, 'fast-explore': { model: 'kimi' } },
  };
  const rows = refreshRoutingRows({ inventory, layer });
  const librarian = rows.find((row) => row.section === 'agents' && row.role === 'librarian');
  const oracle = rows.find((row) => row.section === 'agents' && row.role === 'oracle');
  const fastExplore = rows.find((row) => row.section === 'categories' && row.role === 'fast-explore');
  assert.equal(librarian.readOnly, true);
  assert.equal(librarian.absentIn, inventory.version);
  assert.equal(librarian.stateLabel, ABSENT_LABEL);
  assert.match(librarian.replacedBy, /explore/);
  assert.deepEqual(librarian.config, { model: 'kimi' });
  assert.equal(oracle.readOnly, false);
  assert.equal(oracle.absentIn, null);
  assert.equal(oracle.replacedBy, null);
  assert.equal(fastExplore.readOnly, false);
  assert.equal(fastExplore.absentIn, null);

  for (const [section, role] of [
    ['agents', 'ouroboros'],
    ['categories', 'ultrabrain'],
    ['categories', 'artistry'],
    ['categories', 'writing'],
  ]) {
    const retired = rows.find((row) => row.section === section && row.role === role);
    assert.equal(retired.absentIn, inventory.version, `${section}/${role} absentIn`);
    assert.ok(retired.replacedBy && retired.replacedBy.length > 0, `${section}/${role} replacedBy`);
  }

  // If a runtime inventory does include librarian, it stays active and editable.
  const withLibrarian = refreshRoutingRows({
    inventory: { ...inventory, agents: [...inventory.agents, 'librarian'] },
    layer,
  }).find((row) => row.section === 'agents' && row.role === 'librarian');
  assert.equal(withLibrarian.readOnly, false);
  assert.equal(withLibrarian.absentIn, null);
  assert.equal(withLibrarian.replacedBy, null);
});
