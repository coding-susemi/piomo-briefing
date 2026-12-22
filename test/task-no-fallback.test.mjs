import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  installBarrelGuard,
  installSessionRoleGuard,
  installSettingsGuard,
  loadDesignatedBackups,
  resetBackupCache,
  resolveTaskRecordFromSessionPath,
  stripRecordFallback,
} from '../runtime/task-no-fallback-pkg/omo-task-no-fallback.js';
import { ROLE_BACKUP_FILE } from '../src/profiles/role-backup.mjs';
import { fallbackFixture } from './helpers/fallback-fixture.mjs';

function makeOmoHome(t, { selection, omo, roleBackups, rawOmoText } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'piomo-no-fallback-'));
  t.after(() => {
    resetBackupCache();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  if (selection !== undefined) {
    fs.writeFileSync(path.join(dir, 'native-profile-selection.json'), JSON.stringify(selection, null, 2));
  }
  if (rawOmoText !== undefined) {
    fs.writeFileSync(path.join(dir, 'omo.jsonc'), rawOmoText);
  } else if (omo !== undefined) {
    fs.writeFileSync(path.join(dir, 'omo.jsonc'), JSON.stringify(omo, null, 2));
  }
  if (roleBackups !== undefined) {
    const rbPath = path.join(dir, ROLE_BACKUP_FILE);
    fs.mkdirSync(path.dirname(rbPath), { recursive: true });
    fs.writeFileSync(rbPath, JSON.stringify(roleBackups, null, 2));
  }
  return dir;
}

function makeSettingsManager(settings) {
  class FakeSettingsManager {
    getRetryFallbackSettings() {
      return structuredClone(settings);
    }
  }
  return FakeSettingsManager;
}

test('dynamically allows switcher-configured arbitrary backup models per role while enforcing strict role isolation', (t) => {
  const home = makeOmoHome(t, {
    selection: { key: 'cmd-glm-deepseek', profile: 'native-cmd-glm-deepseek', appliedAt: '2026-12-22T00:00:00Z' },
    omo: {
      '[native]': {
        models: {
          'dots-reviewer': { model: 'dots-reviewer/dots-reviewer-pro' },
          'astra-63-medium': { model: 'chatgpt-subscription/gpt-6.3-astra', variant: 'medium' },
          'dori-google-gemini-4-neon-high': { model: 'dori-google/gemini-4-neon', variant: 'high' },
          'dori-google-gemini-4-hydrogen-medium': { model: 'dori-google/gemini-4-hydrogen', variant: 'medium' },
          'dori-google-gemini-helium-low': { model: 'dori-google/gemini-4-helium', variant: 'low' },
        },
        agents: {
          'omo-native-gate-reviewer': { model: 'dots-reviewer', models: ['dots-reviewer', 'astra-63-medium'] },
          'omo-native-code-reviewer': { model: 'dots-reviewer', models: ['dots-reviewer', 'dori-google-gemini-4-neon-high'] },
          explore: { model: 'dori-google-gemini-helium-low' },
        },
        categories: {
          writing: { model: 'dori-google-gemini-4-neon-high' },
        },
      },
      profiles: {
        'native-cmd-glm-deepseek': {
          '[native]': {
            agents: {
              'omo-native-gate-reviewer': { model: 'dots-reviewer', models: ['dots-reviewer', 'astra-63-medium'] },
              'omo-native-code-reviewer': { model: 'dots-reviewer', models: ['dots-reviewer', 'dori-google-gemini-4-neon-high'] },
              explore: { model: 'dori-google-gemini-helium-low' },
            },
            categories: {
              writing: { model: 'dori-google-gemini-4-neon-high' },
            },
          },
        },
        'native-inactive-other': {
          '[native]': {
            agents: {
              'omo-native-gate-reviewer': { model: 'dots-reviewer', models: ['dots-reviewer', 'dori-google-gemini-helium-low'] },
            },
          },
        },
      },
    },
    roleBackups: {
      version: 1,
      profiles: {
        'native-cmd-glm-deepseek': {
          agents: {
            'omo-native-gate-reviewer': { provider: 'chatgpt-subscription', model: 'gpt-6.3-astra', thinking: 'medium' },
          },
          categories: {
            writing: { provider: 'dori-google', model: 'gemini-4-hydrogen', thinking: 'medium' },
          },
        },
        'native-inactive-other': {
          agents: {
            explore: { provider: 'anthropic-subscription', model: 'claude-sonnet-5-5', thinking: 'high' },
          },
        },
      },
    },
  });

  const gateRecord = JSON.stringify({
    task_id: 'st_00000001',
    agent_type: 'omo-native-gate-reviewer',
    fallback_models: [
      { provider: 'chatgpt-subscription', model_id: 'gpt-6.3-astra', reasoning_effort: 'medium' },
      { provider: 'chatgpt-subscription', model_id: 'gpt-6.3-astra', reasoning_effort: 'xhigh' },
      { provider: 'anthropic-subscription', model_id: 'claude-sonnet-5-5', reasoning_effort: 'high' },
      { provider: 'openai', model_id: 'gpt-6-sol', variant: 'high' },
    ],
  });
  const strippedGate = JSON.parse(stripRecordFallback(gateRecord, { omoHome: home }));
  assert.deepEqual(strippedGate.fallback_models, [
    { provider: 'chatgpt-subscription', model_id: 'gpt-6.3-astra', reasoning_effort: 'medium' },
  ]);

  const codeRecord = JSON.stringify({
    task_id: 'st_00000002',
    agent_type: 'omo-native-code-reviewer',
    fallback_models: [
      { provider: 'dori-google', model_id: 'gemini-4-neon', reasoning_effort: 'high' },
      { provider: 'chatgpt-subscription', model_id: 'gpt-6.3-astra', reasoning_effort: 'medium' },
    ],
  });
  const strippedCode = JSON.parse(stripRecordFallback(codeRecord, { omoHome: home }));
  assert.deepEqual(strippedCode.fallback_models, [
    { provider: 'dori-google', model_id: 'gemini-4-neon', reasoning_effort: 'high' },
  ]);

  const writingRecord = JSON.stringify({
    task_id: 'st_00000003',
    category: 'writing',
    agent_type: 'sisyphus-junior',
    fallback_models: [
      { provider: 'dori-google', model_id: 'gemini-4-hydrogen', variant: 'medium' },
      { provider: 'dori-google', model_id: 'gemini-4-helium', variant: 'low' },
    ],
  });
  const strippedWriting = JSON.parse(stripRecordFallback(writingRecord, { omoHome: home }));
  assert.deepEqual(strippedWriting.fallback_models, [
    { provider: 'dori-google', model_id: 'gemini-4-hydrogen', variant: 'medium' },
  ]);

  const exploreRecord = JSON.stringify({
    task_id: 'st_00000004',
    agent_type: 'explore',
    fallback_models: [
      { provider: 'chatgpt-subscription', model_id: 'gpt-6.3-astra', reasoning_effort: 'medium' },
      { provider: 'anthropic-subscription', model_id: 'claude-sonnet-5-5', reasoning_effort: 'high' },
    ],
  });
  const strippedExplore = JSON.parse(stripRecordFallback(exploreRecord, { omoHome: home }));
  assert.equal(Object.hasOwn(strippedExplore, 'fallback_models'), false);

  const SM = makeSettingsManager({
    modelFallback: true,
    chains: {
      'dots-reviewer/dots-reviewer-pro': [
        'chatgpt-subscription/gpt-6.3-astra:medium',
        'dori-google/gemini-4-neon:high',
        'chatgpt-subscription/gpt-6.3-astra:xhigh',
        'openai/gpt-6-sol:high',
      ],
      'dori-google/gemini-4-neon:high': [
        'dori-google/gemini-4-hydrogen:medium',
        'chatgpt-subscription/gpt-6.3-astra:medium',
      ],
      'dori-google/gemini-4-helium': [
        'chatgpt-subscription/gpt-6.3-astra:medium',
        'dori-google/gemini-4-neon:high',
      ],
      'openai/gpt-6-sol:high': [
        'chatgpt-subscription/gpt-6.3-astra:medium',
      ],
      'not-a-valid-model-key': [
        'dori-google/gemini-4-hydrogen:medium',
      ],
      '*': [
        'chatgpt-subscription/gpt-6.3-astra:medium',
        'dori-google/gemini-4-hydrogen:medium',
        'anthropic-subscription/claude-sonnet-5-5:high',
      ],
    },
  });
  assert.equal(installSettingsGuard(SM, { omoHome: home }), true);
  const guarded = new SM().getRetryFallbackSettings();
  assert.equal(guarded.modelFallback, true);
  // Shared primary with differing backups across gate-reviewer vs code-reviewer must NOT cross-allow.
  assert.deepEqual(guarded.chains['dots-reviewer/dots-reviewer-pro'], []);
  // Unique-owner primary (writing -> neon:high) allows ONLY writing's own backup.
  assert.deepEqual(guarded.chains['dori-google/gemini-4-neon:high'], [
    'dori-google/gemini-4-hydrogen:medium',
  ]);
  assert.deepEqual(guarded.chains['dori-google/gemini-4-helium'], []);
  assert.deepEqual(guarded.chains['openai/gpt-6-sol:high'], []);
  assert.deepEqual(guarded.chains['not-a-valid-model-key'], []);
  assert.deepEqual(guarded.chains['*'], []);
});

test('strict role isolation and fail-closed on unknown roles, shared primaries, and unowned chains', (t) => {
  // Case 1: two roles share a primary — one has a backup, the other has none; plus split effort primaries.
  const home = makeOmoHome(t, {
    selection: { key: 'cmd-glm-deepseek', profile: 'native-cmd-glm-deepseek' },
    omo: {
      '[native]': {
        models: {
          'dots-reviewer': { model: 'dots-reviewer/dots-reviewer-pro' },
          'astra-63-medium': { model: 'chatgpt-subscription/gpt-6.3-astra', variant: 'medium' },
          'neon-high': { model: 'dori-google/gemini-4-neon', variant: 'high' },
          'neon-xhigh': { model: 'dori-google/gemini-4-neon', variant: 'xhigh' },
          'hydro-med': { model: 'dori-google/gemini-4-hydrogen', variant: 'medium' },
        },
      },
      profiles: {
        'native-cmd-glm-deepseek': {
          '[native]': {
            agents: {
              'omo-native-gate-reviewer': { model: 'dots-reviewer', models: ['dots-reviewer', 'astra-63-medium'] },
              oracle: { model: 'neon-xhigh' },
            },
            categories: {
              architect: { model: 'dots-reviewer' },
              writing: { model: 'neon-high', models: ['neon-high', 'hydro-med'] },
            },
          },
        },
      },
    },
  });

  // Unknown role (no category / agent_type) MUST fail closed instead of using allBackups.
  const noRoleRec = JSON.parse(stripRecordFallback(JSON.stringify({
    task_id: 'st_00000101',
    fallback_models: [
      { provider: 'chatgpt-subscription', model_id: 'gpt-6.3-astra', reasoning_effort: 'medium' },
      { provider: 'dori-google', model_id: 'gemini-4-hydrogen', variant: 'medium' },
    ],
  }), { omoHome: home }));
  assert.equal(Object.hasOwn(noRoleRec, 'fallback_models'), false);

  // Unregistered role MUST fail closed.
  const unknownAgentRec = JSON.parse(stripRecordFallback(JSON.stringify({
    task_id: 'st_00000102',
    agent_type: 'unregistered-agent',
    fallback_models: [
      { provider: 'chatgpt-subscription', model_id: 'gpt-6.3-astra', reasoning_effort: 'medium' },
    ],
  }), { omoHome: home }));
  assert.equal(Object.hasOwn(unknownAgentRec, 'fallback_models'), false);

  // Non-array fallback_models MUST be removed fail-closed.
  const badShapeRec = JSON.parse(stripRecordFallback(JSON.stringify({
    task_id: 'st_00000103',
    agent_type: 'omo-native-gate-reviewer',
    fallback_models: 'chatgpt-subscription/gpt-6.3-astra:medium',
  }), { omoHome: home }));
  assert.equal(Object.hasOwn(badShapeRec, 'fallback_models'), false);

  // Task-record seam keeps gate-reviewer's backup while blocking architect (same primary, no backup).
  const gateRec = JSON.parse(stripRecordFallback(JSON.stringify({
    task_id: 'st_00000104',
    agent_type: 'omo-native-gate-reviewer',
    fallback_models: [
      { provider: 'chatgpt-subscription', model_id: 'gpt-6.3-astra', reasoning_effort: 'medium' },
      { provider: 'dori-google', model_id: 'gemini-4-hydrogen', variant: 'medium' },
    ],
  }), { omoHome: home }));
  assert.deepEqual(gateRec.fallback_models, [
    { provider: 'chatgpt-subscription', model_id: 'gpt-6.3-astra', reasoning_effort: 'medium' },
  ]);

  const architectRec = JSON.parse(stripRecordFallback(JSON.stringify({
    task_id: 'st_00000105',
    category: 'architect',
    agent_type: 'sisyphus-junior',
    fallback_models: [
      { provider: 'chatgpt-subscription', model_id: 'gpt-6.3-astra', reasoning_effort: 'medium' },
    ],
  }), { omoHome: home }));
  assert.equal(Object.hasOwn(architectRec, 'fallback_models'), false);

  // SettingsManager seam:
  // - shared primary dots-reviewer (gate-reviewer has backup, architect does not) => empty (no leak to architect)
  // - exact primary effort neon:high (unique owner writing) => allows hydro-med
  // - exact primary effort neon:xhigh (unique owner oracle, no backup) => empty
  // - unqualified base primary neon (shared by writing + oracle) => empty (no cross-effort leak)
  const SM1 = makeSettingsManager({
    modelFallback: true,
    chains: {
      'dots-reviewer/dots-reviewer-pro': ['chatgpt-subscription/gpt-6.3-astra:medium'],
      'dori-google/gemini-4-neon:high': ['dori-google/gemini-4-hydrogen:medium', 'chatgpt-subscription/gpt-6.3-astra:medium'],
      'dori-google/gemini-4-neon:xhigh': ['dori-google/gemini-4-hydrogen:medium'],
      'dori-google/gemini-4-neon': ['dori-google/gemini-4-hydrogen:medium'],
      '*': ['dori-google/gemini-4-hydrogen:medium'],
    },
  });
  installSettingsGuard(SM1, { omoHome: home });
  const g1 = new SM1().getRetryFallbackSettings();
  assert.equal(g1.modelFallback, true);
  assert.deepEqual(g1.chains['dots-reviewer/dots-reviewer-pro'], []);
  assert.deepEqual(g1.chains['dori-google/gemini-4-neon:high'], ['dori-google/gemini-4-hydrogen:medium']);
  assert.deepEqual(g1.chains['dori-google/gemini-4-neon:xhigh'], []);
  assert.deepEqual(g1.chains['dori-google/gemini-4-neon'], []);
  assert.deepEqual(g1.chains['*'], []);

  // Case 2: two roles share a primary AND every role sharing it explicitly designates the exact same backup.
  const sharedAgreeHome = makeOmoHome(t, {
    selection: { key: 'cmd-glm-deepseek', profile: 'native-cmd-glm-deepseek' },
    omo: {
      '[native]': {
        models: {
          'dots-reviewer': { model: 'dots-reviewer/dots-reviewer-pro' },
          'neon-high': { model: 'dori-google/gemini-4-neon', variant: 'high' },
          'astra-63-medium': { model: 'chatgpt-subscription/gpt-6.3-astra', variant: 'medium' },
        },
      },
      profiles: {
        'native-cmd-glm-deepseek': {
          '[native]': {
            agents: {
              'omo-native-gate-reviewer': { model: 'dots-reviewer', models: ['dots-reviewer', 'neon-high'] },
              'omo-native-code-reviewer': { model: 'dots-reviewer', models: ['dots-reviewer', 'neon-high'] },
            },
          },
        },
      },
    },
  });
  const SM2 = makeSettingsManager({
    modelFallback: true,
    chains: {
      'dots-reviewer/dots-reviewer-pro': [
        'dori-google/gemini-4-neon:high',
        'chatgpt-subscription/gpt-6.3-astra:medium',
      ],
      '*': ['dori-google/gemini-4-neon:high'],
    },
  });
  installSettingsGuard(SM2, { omoHome: sharedAgreeHome });
  const g2 = new SM2().getRetryFallbackSettings();
  assert.equal(g2.modelFallback, true);
  assert.deepEqual(g2.chains['dots-reviewer/dots-reviewer-pro'], ['dori-google/gemini-4-neon:high']);
  assert.deepEqual(g2.chains['*'], []);
});

test('explicit omo.jsonc models take precedence over drifted sidecar entries and blocks undesignated models completely', (t) => {
  const home = makeOmoHome(t, {
    selection: { key: 'cmd-glm-deepseek', profile: 'native-cmd-glm-deepseek' },
    omo: {
      '[native]': {
        models: {
          'dots-reviewer': { model: 'dots-reviewer/dots-reviewer-pro' },
          'dori-google-gemini-4-neon-high': { model: 'dori-google/gemini-4-neon', variant: 'high' },
        },
        agents: {
          'omo-native-gate-reviewer': { model: 'dots-reviewer', models: ['dots-reviewer', 'dori-google-gemini-4-neon-high'] },
        },
      },
      profiles: {
        'native-cmd-glm-deepseek': {
          '[native]': {
            agents: {
              'omo-native-gate-reviewer': { model: 'dots-reviewer', models: ['dots-reviewer', 'dori-google-gemini-4-neon-high'] },
            },
          },
        },
      },
    },
    roleBackups: {
      version: 1,
      profiles: {
        'native-cmd-glm-deepseek': {
          agents: {
            'omo-native-gate-reviewer': { provider: 'chatgpt-subscription', model: 'gpt-6.3-astra', thinking: 'medium' },
          },
        },
      },
    },
  });

  const rec = JSON.parse(stripRecordFallback(JSON.stringify({
    task_id: 'st_00000010',
    agent_type: 'omo-native-gate-reviewer',
    fallback_models: [
      { provider: 'chatgpt-subscription', model_id: 'gpt-6.3-astra', reasoning_effort: 'medium' },
      { provider: 'dori-google', model_id: 'gemini-4-neon', reasoning_effort: 'high' },
    ],
  }), { omoHome: home }));
  assert.deepEqual(rec.fallback_models, [
    { provider: 'dori-google', model_id: 'gemini-4-neon', reasoning_effort: 'high' },
  ]);

  const SM = makeSettingsManager({
    modelFallback: true,
    chains: {
      'dots-reviewer/dots-reviewer-pro': ['chatgpt-subscription/gpt-6.3-astra:medium'],
    },
  });
  installSettingsGuard(SM, { omoHome: home });
  const guarded = new SM().getRetryFallbackSettings();
  assert.equal(guarded.modelFallback, false);
  assert.deepEqual(guarded.chains['dots-reviewer/dots-reviewer-pro'], []);
});

test('restoreFallbackEffort preserves dynamic backup effort both in-memory and after cold cache reset', (t) => {
  const home = makeOmoHome(t, {
    selection: { key: 'cmd-glm-deepseek', profile: 'native-cmd-glm-deepseek' },
    omo: {
      '[native]': {
        models: {
          'dots-reviewer': { model: 'dots-reviewer/dots-reviewer-pro' },
          'astra-63-medium': { model: 'chatgpt-subscription/gpt-6.3-astra', variant: 'medium' },
        },
        agents: {
          'omo-native-gate-reviewer': { model: 'dots-reviewer', models: ['dots-reviewer', 'astra-63-medium'] },
        },
      },
      profiles: {
        'native-cmd-glm-deepseek': {
          '[native]': {
            agents: {
              'omo-native-gate-reviewer': { model: 'dots-reviewer', models: ['dots-reviewer', 'astra-63-medium'] },
            },
          },
        },
      },
    },
  });

  stripRecordFallback(JSON.stringify({
    task_id: 'st_00000021',
    agent_type: 'omo-native-gate-reviewer',
    fallback_models: [
      { provider: 'chatgpt-subscription', model_id: 'gpt-6.3-astra', reasoning_effort: 'medium' },
    ],
  }), { omoHome: home });

  const fallbackRecord = {
    task_id: 'st_00000021',
    agent_type: 'omo-native-gate-reviewer',
    resolved_model: { provider: 'chatgpt-subscription', model_id: 'gpt-6.3-astra' },
    effective_model: {
      provider: 'chatgpt-subscription',
      model_id: 'gpt-6.3-astra',
      change: { kind: 'fallback', reason: 'rate_limited' },
    },
    fallback_attempts: [
      { provider: 'chatgpt-subscription', model_id: 'gpt-6.3-astra', status: 'succeeded' },
    ],
  };

  const restoredWarm = JSON.parse(stripRecordFallback(JSON.stringify(fallbackRecord), { omoHome: home }));
  assert.equal(restoredWarm.resolved_model.reasoning_effort, 'medium');
  assert.equal(restoredWarm.resolved_model.reasoning, 'medium');
  assert.equal(restoredWarm.effective_model.reasoning_effort, 'medium');
  assert.equal(restoredWarm.fallback_attempts[0].reasoning_effort, 'medium');

  resetBackupCache();
  const restoredCold = JSON.parse(stripRecordFallback(JSON.stringify({
    ...fallbackRecord,
    task_id: 'st_00000022',
  }), { omoHome: home }));
  assert.equal(restoredCold.resolved_model.reasoning_effort, 'medium');
  assert.equal(restoredCold.effective_model.reasoning, 'medium');

  // Unknown-role fallback record must NOT inherit effort from another role.
  const unknownRoleFallback = {
    task_id: 'st_00000023',
    resolved_model: { provider: 'chatgpt-subscription', model_id: 'gpt-6.3-astra' },
    effective_model: {
      provider: 'chatgpt-subscription',
      model_id: 'gpt-6.3-astra',
      change: { kind: 'fallback', reason: 'rate_limited' },
    },
  };
  const notRestored = JSON.parse(stripRecordFallback(JSON.stringify(unknownRoleFallback), { omoHome: home }));
  assert.equal(notRestored.resolved_model.reasoning_effort, undefined);
});

test('unconfirmed active profile, missing config, and parse failures fail closed; valid JSONC parses cleanly', (t) => {
  const emptyHome = makeOmoHome(t, {});
  const rec = JSON.parse(stripRecordFallback(JSON.stringify({
    task_id: 'st_00000030',
    agent_type: 'omo-native-gate-reviewer',
    fallback_models: [{ provider: 'dori-google', model_id: 'gemini-4-neon', reasoning_effort: 'high' }],
  }), { omoHome: emptyHome }));
  assert.equal(Object.hasOwn(rec, 'fallback_models'), false);

  // Missing selection file + single-profile sidecar + top-level omo.jsonc backups MUST fail closed.
  const noSelectionHome = makeOmoHome(t, {
    omo: {
      '[native]': {
        models: {
          'dots-reviewer': { model: 'dots-reviewer/dots-reviewer-pro' },
          'neon-high': { model: 'dori-google/gemini-4-neon', variant: 'high' },
        },
        agents: {
          'omo-native-gate-reviewer': { model: 'dots-reviewer', models: ['dots-reviewer', 'neon-high'] },
        },
      },
      profiles: {
        'native-cmd-glm-deepseek': {
          '[native]': {
            agents: {
              'omo-native-gate-reviewer': { model: 'dots-reviewer', models: ['dots-reviewer', 'neon-high'] },
            },
          },
        },
      },
    },
    roleBackups: {
      version: 1,
      profiles: {
        'native-cmd-glm-deepseek': {
          agents: {
            'omo-native-gate-reviewer': { provider: 'dori-google', model: 'gemini-4-neon', thinking: 'high' },
          },
        },
      },
    },
  });
  assert.equal(loadDesignatedBackups({ omoHome: noSelectionHome }).byRole.size, 0);
  const noSelRec = JSON.parse(stripRecordFallback(JSON.stringify({
    task_id: 'st_00000031',
    agent_type: 'omo-native-gate-reviewer',
    fallback_models: [{ provider: 'dori-google', model_id: 'gemini-4-neon', reasoning_effort: 'high' }],
  }), { omoHome: noSelectionHome }));
  assert.equal(Object.hasOwn(noSelRec, 'fallback_models'), false);
  const SMNoSel = makeSettingsManager({
    modelFallback: true,
    chains: { 'dots-reviewer/dots-reviewer-pro': ['dori-google/gemini-4-neon:high'] },
  });
  installSettingsGuard(SMNoSel, { omoHome: noSelectionHome });
  assert.equal(new SMNoSel().getRetryFallbackSettings().modelFallback, false);

  // Empty active profile in primary selection file must fail closed (even if agent/ selection exists).
  const emptySelHome = makeOmoHome(t, {
    selection: { key: '', profile: '   ' },
    omo: {
      '[native]': {
        models: {
          'dots-reviewer': { model: 'dots-reviewer/dots-reviewer-pro' },
          'neon-high': { model: 'dori-google/gemini-4-neon', variant: 'high' },
        },
      },
      profiles: {
        'native-cmd-glm-deepseek': {
          '[native]': {
            agents: {
              'omo-native-gate-reviewer': { model: 'dots-reviewer', models: ['dots-reviewer', 'neon-high'] },
            },
          },
        },
      },
    },
  });
  fs.mkdirSync(path.join(emptySelHome, 'agent'), { recursive: true });
  fs.writeFileSync(
    path.join(emptySelHome, 'agent', 'native-profile-selection.json'),
    JSON.stringify({ key: 'cmd-glm-deepseek', profile: 'native-cmd-glm-deepseek' }),
  );
  assert.equal(loadDesignatedBackups({ omoHome: emptySelHome }).byRole.size, 0);

  // Malformed selection JSON must fail closed (even if agent/ selection is valid).
  const badSelHome = makeOmoHome(t, {
    omo: {
      '[native]': {
        models: {
          'dots-reviewer': { model: 'dots-reviewer/dots-reviewer-pro' },
          'neon-high': { model: 'dori-google/gemini-4-neon', variant: 'high' },
        },
      },
      profiles: {
        'native-cmd-glm-deepseek': {
          '[native]': {
            agents: {
              'omo-native-gate-reviewer': { model: 'dots-reviewer', models: ['dots-reviewer', 'neon-high'] },
            },
          },
        },
      },
    },
  });
  fs.writeFileSync(path.join(badSelHome, 'native-profile-selection.json'), '{broken-json');
  fs.mkdirSync(path.join(badSelHome, 'agent'), { recursive: true });
  fs.writeFileSync(
    path.join(badSelHome, 'agent', 'native-profile-selection.json'),
    JSON.stringify({ key: 'cmd-glm-deepseek', profile: 'native-cmd-glm-deepseek' }),
  );
  assert.equal(loadDesignatedBackups({ omoHome: badSelHome }).byRole.size, 0);

  // Selection referencing a profile absent from omo.jsonc must fail closed.
  const unknownProfHome = makeOmoHome(t, {
    selection: { key: 'ghost', profile: 'native-ghost-profile' },
    omo: {
      '[native]': {
        models: {
          'dots-reviewer': { model: 'dots-reviewer/dots-reviewer-pro' },
          'neon-high': { model: 'dori-google/gemini-4-neon', variant: 'high' },
        },
        agents: {
          'omo-native-gate-reviewer': { model: 'dots-reviewer', models: ['dots-reviewer', 'neon-high'] },
        },
      },
      profiles: {
        'native-cmd-glm-deepseek': {
          '[native]': {
            agents: {
              'omo-native-gate-reviewer': { model: 'dots-reviewer', models: ['dots-reviewer', 'neon-high'] },
            },
          },
        },
      },
    },
    roleBackups: {
      version: 1,
      profiles: {
        'native-ghost-profile': {
          agents: {
            'omo-native-gate-reviewer': { provider: 'dori-google', model: 'gemini-4-neon', thinking: 'high' },
          },
        },
      },
    },
  });
  assert.equal(loadDesignatedBackups({ omoHome: unknownProfHome }).byRole.size, 0);

  // Missing omo.jsonc MUST fail closed even when selection and sidecar exist.
  const missingOmoHome = makeOmoHome(t, {
    selection: { key: 'cmd-glm-deepseek', profile: 'native-cmd-glm-deepseek' },
    roleBackups: {
      version: 1,
      profiles: {
        'native-cmd-glm-deepseek': {
          agents: {
            'omo-native-gate-reviewer': { provider: 'dori-google', model: 'gemini-4-neon', thinking: 'high' },
          },
        },
      },
    },
  });
  assert.equal(loadDesignatedBackups({ omoHome: missingOmoHome }).byRole.size, 0);

  // Malformed omo.jsonc MUST fail closed even when selection and sidecar exist.
  const badOmoHome = makeOmoHome(t, {
    selection: { key: 'cmd-glm-deepseek', profile: 'native-cmd-glm-deepseek' },
    rawOmoText: '{ "[native]": { invalid jsonc',
    roleBackups: {
      version: 1,
      profiles: {
        'native-cmd-glm-deepseek': {
          agents: {
            'omo-native-gate-reviewer': { provider: 'dori-google', model: 'gemini-4-neon', thinking: 'high' },
          },
        },
      },
    },
  });
  assert.equal(loadDesignatedBackups({ omoHome: badOmoHome }).byRole.size, 0);

  // Malformed sidecar JSON must fail closed for roles without explicit omo.jsonc models.
  const badSidecarHome = makeOmoHome(t, {
    selection: { key: 'cmd-glm-deepseek', profile: 'native-cmd-glm-deepseek' },
    omo: {
      '[native]': {
        models: { 'dots-reviewer': { model: 'dots-reviewer/dots-reviewer-pro' } },
      },
      profiles: {
        'native-cmd-glm-deepseek': {
          '[native]': {
            agents: { 'omo-native-gate-reviewer': { model: 'dots-reviewer' } },
          },
        },
      },
    },
  });
  const badSidecarPath = path.join(badSidecarHome, ROLE_BACKUP_FILE);
  fs.mkdirSync(path.dirname(badSidecarPath), { recursive: true });
  fs.writeFileSync(badSidecarPath, '{broken-sidecar');
  assert.equal(loadDesignatedBackups({ omoHome: badSidecarHome }).byRole.size, 0);

  // Valid JSONC with URL inside string, comments, trailing commas, and confirmed active profile parses cleanly.
  const jsoncHome = makeOmoHome(t, {
    selection: { key: 'cmd-glm-deepseek', profile: 'native-cmd-glm-deepseek' },
    rawOmoText: `{
      // URL inside string must stay intact
      "[native]": {
        "models": {
          "dots-reviewer": { "model": "dots-reviewer/dots-reviewer-pro", "description": "https://example.com/dots" },
          /* block comment */
          "hydro-med": { "model": "dori-google/gemini-4-hydrogen", "variant": "medium", },
        },
      },
      "profiles": {
        "native-cmd-glm-deepseek": {
          "[native]": {
            "agents": {
              "omo-native-gate-reviewer": { "model": "dots-reviewer", "models": ["dots-reviewer", "hydro-med",], },
            },
          },
        },
      },
    }`,
  });
  const policy = loadDesignatedBackups({ omoHome: jsoncHome });
  assert.deepEqual(
    (policy.byRole.get('agents:omo-native-gate-reviewer') ?? []).map((b) => b.spec),
    ['dori-google/gemini-4-hydrogen:medium'],
  );
});

test('end-to-end switcher save immediately updates dynamic no-fallback allowlist without restart', (t) => {
  const fx = fallbackFixture();
  t.after(() => {
    resetBackupCache();
    fx.close();
  });

  const omoPath = path.join(fx.home, 'omo.jsonc');
  const omo = JSON.parse(fs.readFileSync(omoPath, 'utf8'));
  omo['[native]'].models['dots-reviewer'] = { model: 'dots-reviewer/dots-reviewer-pro' };
  omo.profiles['native-gpt-kimi-deepseek']['[native]'].agents['omo-native-gate-reviewer'] = { model: 'dots-reviewer' };
  omo['[native]'].agents['omo-native-gate-reviewer'] = { model: 'dots-reviewer' };
  fs.writeFileSync(omoPath, JSON.stringify(omo, null, 2));

  const modelsPath = path.join(fx.home, 'agent/models.json');
  const modelsDoc = JSON.parse(fs.readFileSync(modelsPath, 'utf8'));
  modelsDoc.providers['dori-google'] = {
    api: 'openai-completions',
    apiKey: 'fixture-key',
    baseUrl: 'http://127.0.0.1:10101/v1',
    models: [{ id: 'gemini-4-neon', name: 'Gemini 4 Neon', reasoning: true }],
  };
  modelsDoc.providers['dots-reviewer'] = {
    api: 'openai-completions',
    apiKey: 'fixture-key',
    baseUrl: 'http://127.0.0.1:10102/v1',
    models: [{ id: 'dots-reviewer-pro', name: 'Dots Reviewer Pro', reasoning: false }],
  };
  fs.writeFileSync(modelsPath, JSON.stringify(modelsDoc, null, 2));

  const SM = makeSettingsManager({
    modelFallback: true,
    chains: {
      'dots-reviewer/dots-reviewer-pro': [
        'chatgpt-subscription/gpt-6.3-astra:medium',
        'dori-google/gemini-4-neon:high',
        'openai/gpt-6-sol:high',
      ],
    },
  });
  const fakeGlobal = {};
  installBarrelGuard(fakeGlobal, { omoHome: fx.home });
  fakeGlobal[Symbol.for('omo.senpi-task.senpiBarrel')].module = { SettingsManager: SM };

  const sm = new SM();
  assert.equal(sm.getRetryFallbackSettings().modelFallback, false);

  const store1 = fx.reopen();
  const s1 = store1.state();
  const r1 = store1.apply({
    action: 'apply',
    changes: [{
      kind: 'setRoleBackup',
      profileKey: 'native-gpt-kimi-deepseek',
      section: 'agents',
      role: 'omo-native-gate-reviewer',
      provider: 'chatgpt-subscription',
      model: 'gpt-6.3-astra',
      thinking: 'medium',
    }],
    expected: s1.targets,
    rosterRevision: s1.roster.revision,
  });
  assert.equal(r1.ok, true, JSON.stringify(r1));
  const afterAstra = sm.getRetryFallbackSettings();
  assert.equal(afterAstra.modelFallback, true);
  assert.deepEqual(afterAstra.chains['dots-reviewer/dots-reviewer-pro'], [
    'chatgpt-subscription/gpt-6.3-astra:medium',
  ]);

  const store2 = fx.reopen();
  const s2 = store2.state();
  const r2 = store2.apply({
    action: 'apply',
    changes: [{
      kind: 'setRoleBackup',
      profileKey: 'native-gpt-kimi-deepseek',
      section: 'agents',
      role: 'omo-native-gate-reviewer',
      provider: 'dori-google',
      model: 'gemini-4-neon',
      thinking: 'high',
    }],
    expected: s2.targets,
    rosterRevision: s2.roster.revision,
  });
  assert.equal(r2.ok, true, JSON.stringify(r2));
  const afterNeon = sm.getRetryFallbackSettings();
  assert.equal(afterNeon.modelFallback, true);
  assert.deepEqual(afterNeon.chains['dots-reviewer/dots-reviewer-pro'], [
    'dori-google/gemini-4-neon:high',
  ]);

  const store3 = fx.reopen();
  const s3 = store3.state();
  const r3 = store3.apply({
    action: 'apply',
    changes: [{
      kind: 'setRoleBackup',
      profileKey: 'native-gpt-kimi-deepseek',
      section: 'agents',
      role: 'omo-native-gate-reviewer',
      alias: '',
    }],
    expected: s3.targets,
    rosterRevision: s3.roster.revision,
  });
  assert.equal(r3.ok, true, JSON.stringify(r3));
  const afterClear = sm.getRetryFallbackSettings();
  assert.equal(afterClear.modelFallback, false);
  assert.deepEqual(afterClear.chains['dots-reviewer/dots-reviewer-pro'], []);
});

test('verified child role binding allows both reviewers and blocks architect on shared dots-reviewer primary across both seams while preserving global isolation', async (t) => {
  const omoDoc = {
    '[native]': {
      models: {
        'dots-reviewer': { model: 'dots-reviewer/dots-reviewer-pro' },
        'dori-google-gemini-4-neon-high': { model: 'dori-google/gemini-4-neon', variant: 'high' },
        'astra-63-medium': { model: 'chatgpt-subscription/gpt-6.3-astra', variant: 'medium' },
      },
    },
    profiles: {
      'native-cmd-glm-deepseek': {
        '[native]': {
          agents: {
            'omo-native-gate-reviewer': { model: 'dots-reviewer', models: ['dots-reviewer', 'dori-google-gemini-4-neon-high'] },
            'omo-native-code-reviewer': { model: 'dots-reviewer', models: ['dots-reviewer', 'dori-google-gemini-4-neon-high'] },
            'plan-reviewer': { model: 'dots-reviewer', models: ['dots-reviewer', 'dori-google-gemini-4-neon-high'] },
          },
          categories: {
            architect: { model: 'dots-reviewer' },
          },
        },
      },
    },
  };
  const home = makeOmoHome(t, {
    selection: { key: 'cmd-glm-deepseek', profile: 'native-cmd-glm-deepseek' },
    omo: omoDoc,
  });

  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'piomo-task-state-'));
  t.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));
  const tasksDir = path.join(stateDir, 'tasks');
  fs.mkdirSync(tasksDir, { recursive: true });

  const writeTask = (fileId, record) => {
    fs.writeFileSync(path.join(tasksDir, `${fileId}.json`), JSON.stringify(record, null, 2));
  };
  writeTask('st_gate01', { task_id: 'st_gate01', agent_type: 'omo-native-gate-reviewer' });
  writeTask('st_code01', { task_id: 'st_code01', agent_type: 'omo-native-code-reviewer' });
  writeTask('st_arch01', { task_id: 'st_arch01', category: 'architect', agent_type: 'sisyphus-junior' });
  writeTask('st_mismatch1', { task_id: 'st_other99', agent_type: 'omo-native-gate-reviewer' });
  writeTask('st_norole1', { task_id: 'st_norole1' });

  // Seam 1: task record fallback_models allows both reviewers and blocks architect.
  const candidates = [
    { provider: 'dori-google', model_id: 'gemini-4-neon', reasoning_effort: 'high' },
    { provider: 'chatgpt-subscription', model_id: 'gpt-6.3-astra', reasoning_effort: 'medium' },
    { provider: 'openai', model_id: 'gpt-6-sol', variant: 'high' },
  ];
  const gateRec = JSON.parse(stripRecordFallback(JSON.stringify({
    task_id: 'st_gate01',
    agent_type: 'omo-native-gate-reviewer',
    fallback_models: candidates,
  }), { omoHome: home }));
  assert.deepEqual(gateRec.fallback_models, [
    { provider: 'dori-google', model_id: 'gemini-4-neon', reasoning_effort: 'high' },
  ]);

  const codeRec = JSON.parse(stripRecordFallback(JSON.stringify({
    task_id: 'st_code01',
    agent_type: 'omo-native-code-reviewer',
    fallback_models: candidates,
  }), { omoHome: home }));
  assert.deepEqual(codeRec.fallback_models, [
    { provider: 'dori-google', model_id: 'gemini-4-neon', reasoning_effort: 'high' },
  ]);

  const archRec = JSON.parse(stripRecordFallback(JSON.stringify({
    task_id: 'st_arch01',
    category: 'architect',
    agent_type: 'sisyphus-junior',
    fallback_models: candidates,
  }), { omoHome: home }));
  assert.equal(Object.hasOwn(archRec, 'fallback_models'), false);

  // Seam 2: SettingsManager via senpiBarrel (AgentSession.create + SettingsManager).
  const SM = makeSettingsManager({
    modelFallback: true,
    chains: {
      'dots-reviewer/dots-reviewer-pro': [
        'dori-google/gemini-4-neon:high',
        'chatgpt-subscription/gpt-6.3-astra:medium',
        'openai/gpt-6-sol:high',
      ],
      'openai/gpt-6-sol:high': [
        'dori-google/gemini-4-neon:high',
      ],
      '*': [
        'dori-google/gemini-4-neon:high',
      ],
    },
  });
  class FakeAgentSession {
    static async create(config) {
      return { config };
    }
  }
  const fakeGlobal = {};
  installBarrelGuard(fakeGlobal, { omoHome: home, env: {} });
  fakeGlobal[Symbol.for('omo.senpi-task.senpiBarrel')].module = {
    SettingsManager: SM,
    AgentSession: FakeAgentSession,
  };

  // Global / unbound SettingsManager keeps strict shared-primary intersection => blocked because architect has no backup.
  const globalSM = new SM();
  const globalRes = globalSM.getRetryFallbackSettings();
  assert.equal(globalRes.modelFallback, false);
  assert.deepEqual(globalRes.chains['dots-reviewer/dots-reviewer-pro'], []);
  assert.deepEqual(globalRes.chains['*'], []);

  // Verified gate-reviewer child (direct sessions/<taskId> layout) => allows Neon High only on its primary.
  const gateSM = new SM();
  await FakeAgentSession.create({
    sessionManager: { getSessionFile: () => path.join(stateDir, 'sessions', 'st_gate01', '2026-12-22.jsonl') },
    settingsManager: gateSM,
  });
  const gateRes = gateSM.getRetryFallbackSettings();
  assert.equal(gateRes.modelFallback, true);
  assert.deepEqual(gateRes.chains['dots-reviewer/dots-reviewer-pro'], ['dori-google/gemini-4-neon:high']);
  assert.deepEqual(gateRes.chains['openai/gpt-6-sol:high'], []);
  assert.deepEqual(gateRes.chains['*'], []);

  // Verified code-reviewer child (nested children/<taskId>/sessions/<taskId> layout) => allows Neon High.
  const codeSM = new SM();
  await FakeAgentSession.create({
    sessionManager: { getSessionDir: () => path.join(stateDir, 'children', 'st_code01', 'sessions', 'st_code01') },
    settingsManager: codeSM,
  });
  const codeRes = codeSM.getRetryFallbackSettings();
  assert.equal(codeRes.modelFallback, true);
  assert.deepEqual(codeRes.chains['dots-reviewer/dots-reviewer-pro'], ['dori-google/gemini-4-neon:high']);
  assert.deepEqual(codeRes.chains['*'], []);

  // Verified architect child (same primary, no backup) => blocked on SettingsManager seam too.
  const archSM = new SM();
  await FakeAgentSession.create({
    sessionManager: { getSessionFile: () => path.join(stateDir, 'sessions', 'st_arch01', '2026-12-22.jsonl') },
    settingsManager: archSM,
  });
  const archRes = archSM.getRetryFallbackSettings();
  assert.equal(archRes.modelFallback, false);
  assert.deepEqual(archRes.chains['dots-reviewer/dots-reviewer-pro'], []);

  // Invalid / tampered / missing child task records MUST fail closed.
  for (const badPath of [
    path.join(stateDir, 'sessions', 'st_missing1', '2026-12-22.jsonl'),
    path.join(stateDir, 'sessions', 'st_mismatch1', '2026-12-22.jsonl'),
    path.join(stateDir, 'sessions', 'st_norole1', '2026-12-22.jsonl'),
    path.join(stateDir, 'children', 'st_gate01', 'sessions', 'st_arch01', '2026-12-22.jsonl'),
  ]) {
    const badSM = new SM();
    await FakeAgentSession.create({
      sessionManager: { getSessionFile: () => badPath },
      settingsManager: badSM,
    });
    const badRes = badSM.getRetryFallbackSettings();
    assert.equal(badRes.modelFallback, false, badPath);
    assert.deepEqual(badRes.chains['dots-reviewer/dots-reviewer-pro'], [], badPath);
  }
  assert.equal(
    resolveTaskRecordFromSessionPath(path.join(stateDir, 'children', 'st_gate01', 'sessions', 'st_arch01')),
    null,
  );

  // Seam 2B: isolated RPC child process env (OMO_SENPI_TASK_RPC_CHILD=1).
  const SMRpcGate = makeSettingsManager({
    modelFallback: true,
    chains: {
      'dots-reviewer/dots-reviewer-pro': ['dori-google/gemini-4-neon:high', 'chatgpt-subscription/gpt-6.3-astra:medium'],
      '*': ['dori-google/gemini-4-neon:high'],
    },
  });
  installSettingsGuard(SMRpcGate, {
    omoHome: home,
    env: {
      OMO_SENPI_TASK_RPC_CHILD: '1',
      SENPI_CODING_AGENT_SESSION_DIR: path.join(stateDir, 'children', 'st_gate01', 'sessions', 'st_gate01'),
    },
  });
  const rpcGateRes = new SMRpcGate().getRetryFallbackSettings();
  assert.equal(rpcGateRes.modelFallback, true);
  assert.deepEqual(rpcGateRes.chains['dots-reviewer/dots-reviewer-pro'], ['dori-google/gemini-4-neon:high']);
  assert.deepEqual(rpcGateRes.chains['*'], []);

  const SMRpcArch = makeSettingsManager({
    modelFallback: true,
    chains: { 'dots-reviewer/dots-reviewer-pro': ['dori-google/gemini-4-neon:high'] },
  });
  installSettingsGuard(SMRpcArch, {
    omoHome: home,
    env: {
      OMO_SENPI_TASK_RPC_CHILD: '1',
      SENPI_CODING_AGENT_SESSION_DIR: path.join(stateDir, 'children', 'st_arch01', 'sessions', 'st_arch01'),
    },
  });
  const rpcArchRes = new SMRpcArch().getRetryFallbackSettings();
  assert.equal(rpcArchRes.modelFallback, false);
  assert.deepEqual(rpcArchRes.chains['dots-reviewer/dots-reviewer-pro'], []);

  const SMRpcBad = makeSettingsManager({
    modelFallback: true,
    chains: { 'dots-reviewer/dots-reviewer-pro': ['dori-google/gemini-4-neon:high'] },
  });
  installSettingsGuard(SMRpcBad, {
    omoHome: home,
    env: {
      OMO_SENPI_TASK_RPC_CHILD: '1',
      SENPI_CODING_AGENT_SESSION_DIR: path.join(stateDir, 'children', 'st_missing1', 'sessions', 'st_missing1'),
    },
  });
  assert.equal(new SMRpcBad().getRetryFallbackSettings().modelFallback, false);

  // Live per-role policy update: changing gate-reviewer to astra:medium updates ONLY gateSM,
  // while codeSM keeps neon:high, archSM stays blocked, and globalSM stays blocked.
  const updatedOmo = structuredClone(omoDoc);
  updatedOmo.profiles['native-cmd-glm-deepseek']['[native]'].agents['omo-native-gate-reviewer'].models = [
    'dots-reviewer',
    'astra-63-medium',
  ];
  fs.writeFileSync(path.join(home, 'omo.jsonc'), JSON.stringify(updatedOmo, null, 2));
  resetBackupCache();
  assert.deepEqual(gateSM.getRetryFallbackSettings().chains['dots-reviewer/dots-reviewer-pro'], [
    'chatgpt-subscription/gpt-6.3-astra:medium',
  ]);
  assert.deepEqual(codeSM.getRetryFallbackSettings().chains['dots-reviewer/dots-reviewer-pro'], [
    'dori-google/gemini-4-neon:high',
  ]);
  assert.equal(archSM.getRetryFallbackSettings().modelFallback, false);
  assert.equal(globalSM.getRetryFallbackSettings().modelFallback, false);

  // Standalone installSessionRoleGuard idempotency check.
  assert.equal(installSessionRoleGuard(FakeAgentSession, { omoHome: home }), false);
});

test('restoreFallbackEffort fails closed when policy changes, config breaks, or role is missing even with warm task cache', (t) => {
  const omoDoc = {
    '[native]': {
      models: {
        'dots-reviewer': { model: 'dots-reviewer/dots-reviewer-pro' },
        'astra-63-medium': { model: 'chatgpt-subscription/gpt-6.3-astra', variant: 'medium' },
        'astra-63-high': { model: 'chatgpt-subscription/gpt-6.3-astra', variant: 'high' },
        'neon-high': { model: 'dori-google/gemini-4-neon', variant: 'high' },
      },
    },
    profiles: {
      'native-cmd-glm-deepseek': {
        '[native]': {
          agents: {
            'omo-native-gate-reviewer': { model: 'dots-reviewer', models: ['dots-reviewer', 'astra-63-medium'] },
          },
        },
      },
    },
  };
  const home = makeOmoHome(t, {
    selection: { key: 'cmd-glm-deepseek', profile: 'native-cmd-glm-deepseek' },
    omo: omoDoc,
  });

  // Prime warm per-task cache for st_warm01 with astra:medium.
  const primed = JSON.parse(stripRecordFallback(JSON.stringify({
    task_id: 'st_warm01',
    agent_type: 'omo-native-gate-reviewer',
    fallback_models: [
      { provider: 'chatgpt-subscription', model_id: 'gpt-6.3-astra', reasoning_effort: 'medium' },
    ],
  }), { omoHome: home }));
  assert.equal(primed.fallback_models.length, 1);

  const mkFallback = (extra = {}) => ({
    task_id: 'st_warm01',
    resolved_model: { provider: 'chatgpt-subscription', model_id: 'gpt-6.3-astra' },
    effective_model: {
      provider: 'chatgpt-subscription',
      model_id: 'gpt-6.3-astra',
      change: { kind: 'fallback', reason: 'rate_limited' },
    },
    ...extra,
  });

  // 1. Missing role on the SAME warm task_id MUST fail closed (never use task cache without verified role).
  const noRole = JSON.parse(stripRecordFallback(JSON.stringify(mkFallback()), { omoHome: home }));
  assert.equal(noRole.resolved_model.reasoning_effort, undefined);

  // 2. Policy switches effort from medium -> high: warm cached 'medium' disagrees with current policy => fail closed.
  const diffEffort = structuredClone(omoDoc);
  diffEffort.profiles['native-cmd-glm-deepseek']['[native]'].agents['omo-native-gate-reviewer'].models = [
    'dots-reviewer',
    'astra-63-high',
  ];
  fs.writeFileSync(path.join(home, 'omo.jsonc'), JSON.stringify(diffEffort, null, 2));
  const afterDiffEffort = JSON.parse(stripRecordFallback(
    JSON.stringify(mkFallback({ agent_type: 'omo-native-gate-reviewer' })),
    { omoHome: home },
  ));
  assert.equal(afterDiffEffort.resolved_model.reasoning_effort, undefined);

  // 3. Policy switches backup model from astra -> neon: warm cached 'astra:medium' MUST NOT restore.
  const diffModel = structuredClone(omoDoc);
  diffModel.profiles['native-cmd-glm-deepseek']['[native]'].agents['omo-native-gate-reviewer'].models = [
    'dots-reviewer',
    'neon-high',
  ];
  fs.writeFileSync(path.join(home, 'omo.jsonc'), JSON.stringify(diffModel, null, 2));
  const afterDiffModel = JSON.parse(stripRecordFallback(
    JSON.stringify(mkFallback({ agent_type: 'omo-native-gate-reviewer' })),
    { omoHome: home },
  ));
  assert.equal(afterDiffModel.resolved_model.reasoning_effort, undefined);

  // 4. Config becomes malformed after warm cache: MUST fail closed.
  fs.writeFileSync(path.join(home, 'omo.jsonc'), '{broken-jsonc');
  const afterCorrupt = JSON.parse(stripRecordFallback(
    JSON.stringify(mkFallback({ agent_type: 'omo-native-gate-reviewer' })),
    { omoHome: home },
  ));
  assert.equal(afterCorrupt.resolved_model.reasoning_effort, undefined);

  // 4b. Valid JSON prefix followed by an unterminated block comment MUST fail closed and revoke warm effort
  // BEFORE any fallback_models call can evict the per-task cache, plus revoke record & SettingsManager allowlists.
  const SM = makeSettingsManager({
    modelFallback: true,
    chains: { 'dots-reviewer/dots-reviewer-pro': ['chatgpt-subscription/gpt-6.3-astra:medium'] },
  });
  installSettingsGuard(SM, { omoHome: home, env: {} });

  for (const [idx, trailing] of ['\n/* unterminated comment', '\n/*/'].entries()) {
    const taskId = `st_unterm0${idx}`;
    // Restore clean JSONC and prime warm effort cache for this distinct task_id.
    fs.writeFileSync(path.join(home, 'omo.jsonc'), JSON.stringify(omoDoc, null, 2));
    const primedCase = JSON.parse(stripRecordFallback(JSON.stringify({
      task_id: taskId,
      agent_type: 'omo-native-gate-reviewer',
      fallback_models: [
        { provider: 'chatgpt-subscription', model_id: 'gpt-6.3-astra', reasoning_effort: 'medium' },
      ],
    }), { omoHome: home }));
    assert.equal(primedCase.fallback_models.length, 1, trailing);

    // Positive control under valid JSONC: warm effort restores and SettingsManager allows the backup.
    const positiveEffort = JSON.parse(stripRecordFallback(
      JSON.stringify(mkFallback({ task_id: taskId, agent_type: 'omo-native-gate-reviewer' })),
      { omoHome: home },
    ));
    assert.equal(positiveEffort.resolved_model.reasoning_effort, 'medium', trailing);
    assert.equal(new SM().getRetryFallbackSettings().modelFallback, true, trailing);
    assert.deepEqual(
      new SM().getRetryFallbackSettings().chains['dots-reviewer/dots-reviewer-pro'],
      ['chatgpt-subscription/gpt-6.3-astra:medium'],
      trailing,
    );

    // Corrupt omo.jsonc with trailing unterminated block comment.
    fs.writeFileSync(path.join(home, 'omo.jsonc'), JSON.stringify(omoDoc, null, 2) + trailing);

    // Check hot-cache effort revocation FIRST, before any fallback_models call can delete the per-task cache entry.
    const revokedEffort = JSON.parse(stripRecordFallback(
      JSON.stringify(mkFallback({ task_id: taskId, agent_type: 'omo-native-gate-reviewer' })),
      { omoHome: home },
    ));
    assert.equal(revokedEffort.resolved_model.reasoning_effort, undefined, trailing);

    // Also verify policy loader, SettingsManager seam, and task-record fallback_models seam all fail closed.
    assert.equal(loadDesignatedBackups({ omoHome: home }).byRole.size, 0, trailing);
    const revokedSM = new SM().getRetryFallbackSettings();
    assert.equal(revokedSM.modelFallback, false, trailing);
    assert.deepEqual(revokedSM.chains['dots-reviewer/dots-reviewer-pro'], [], trailing);
    const revokedRec = JSON.parse(stripRecordFallback(JSON.stringify({
      task_id: taskId,
      agent_type: 'omo-native-gate-reviewer',
      fallback_models: [
        { provider: 'chatgpt-subscription', model_id: 'gpt-6.3-astra', reasoning_effort: 'medium' },
      ],
    }), { omoHome: home }));
    assert.equal(Object.hasOwn(revokedRec, 'fallback_models'), false, trailing);
  }

  // 5. Restore valid omo.jsonc but remove active-profile selection: MUST fail closed.
  fs.writeFileSync(path.join(home, 'omo.jsonc'), JSON.stringify(omoDoc, null, 2));
  fs.unlinkSync(path.join(home, 'native-profile-selection.json'));
  const afterNoSel = JSON.parse(stripRecordFallback(
    JSON.stringify(mkFallback({ agent_type: 'omo-native-gate-reviewer' })),
    { omoHome: home },
  ));
  assert.equal(afterNoSel.resolved_model.reasoning_effort, undefined);
});
