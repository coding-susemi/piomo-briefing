// User choices for role backups. Agents/categories sync with omo.jsonc `models`; primary stays selection-only.
export const ROLE_BACKUP_FILE = 'runtime/native-profile-switcher-role-backups.json';
const EFFORT_SUFFIXES = new Set(['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);

function splitModelEffort(spec) {
  const raw = String(spec ?? '').trim();
  if (!raw) return { model: '', thinking: '' };
  const colon = raw.lastIndexOf(':');
  if (colon > 0) {
    const suffix = raw.slice(colon + 1).trim();
    if (EFFORT_SUFFIXES.has(suffix)) return { model: raw.slice(0, colon).trim(), thinking: suffix };
  }
  return { model: raw, thinking: '' };
}

function configEntryBackup(configEntry, catalog) {
  if (!configEntry || typeof configEntry !== 'object' || !Array.isArray(configEntry.models) || configEntry.models.length < 2) {
    return null;
  }
  const primary = typeof configEntry.model === 'string' && configEntry.model.trim()
    ? configEntry.model.trim()
    : (typeof configEntry.models[0] === 'string' ? configEntry.models[0].trim() : '');
  for (const item of configEntry.models.slice(1)) {
    if (typeof item === 'string') {
      const raw = item.trim();
      if (!raw || raw === primary) continue;
      const definition = catalog?.[raw];
      if (definition && typeof definition === 'object' && typeof definition.model === 'string' && definition.model.trim()) {
        return {
          alias: raw,
          model: definition.model,
          thinking: definition.reasoning ?? definition.variant ?? '',
          runtimeEffect: 'config-models',
        };
      }
      if (raw.includes('/')) {
        const parsed = splitModelEffort(raw);
        const slash = parsed.model.indexOf('/');
        return {
          alias: '',
          provider: slash > 0 ? parsed.model.slice(0, slash) : '',
          model: parsed.model,
          thinking: parsed.thinking,
          runtimeEffect: 'config-models',
        };
      }
      return { alias: raw, model: raw, thinking: '', runtimeEffect: 'config-models' };
    }
    if (item && typeof item === 'object' && typeof item.model === 'string' && item.model.trim()) {
      const raw = item.model.trim();
      if (raw === primary) continue;
      const definition = catalog?.[raw];
      const model = definition?.model ?? raw;
      const thinking = item.reasoning ?? item.reasoningEffort ?? item.variant ?? definition?.reasoning ?? definition?.variant ?? '';
      const slash = model.indexOf('/');
      return {
        alias: definition ? raw : '',
        ...(definition ? {} : { provider: slash > 0 ? model.slice(0, slash) : '' }),
        model,
        thinking,
        runtimeEffect: 'config-models',
      };
    }
  }
  return null;
}

export function readRoleBackups(value) {
  if (value === null || value === undefined) return { version: 1, profiles: {} };
  if (value.version !== 1 || !value.profiles || typeof value.profiles !== 'object' || Array.isArray(value.profiles)) {
    throw new TypeError('Invalid role backup selections file.');
  }
  for (const profile of Object.values(value.profiles)) {
    if (!profile || typeof profile !== 'object' || Array.isArray(profile)) throw new TypeError('Invalid backup profile.');
    for (const [section, rows] of Object.entries(profile)) {
      if (!['primary', 'agents', 'categories'].includes(section) || !rows || typeof rows !== 'object' || Array.isArray(rows)
        || Object.values(rows).some(choice => typeof choice === 'string' ? !choice.trim()
          : !choice || Array.isArray(choice) || typeof choice !== 'object'
            || Object.keys(choice).length !== 3
            || ['provider', 'model', 'thinking'].some(key => typeof choice[key] !== 'string' || !choice[key].trim()))) {
        throw new TypeError('Invalid backup role selections.');
      }
    }
  }
  return structuredClone(value);
}

export function roleBackup(selections, profileKey, section, role, catalog, configEntry = null) {
  const choice = selections?.profiles?.[profileKey]?.[section]?.[role] ?? '';
  const runtimeEffect = section === 'primary' ? 'selection-only' : 'config-models';
  let sidecar = null;
  if (choice && typeof choice === 'object') {
    sidecar = {
      alias: '', provider: choice.provider, model: choice.provider + '/' + choice.model,
      thinking: choice.thinking, runtimeEffect,
    };
  } else if (typeof choice === 'string' && choice) {
    const definition = catalog?.[choice];
    sidecar = {
      alias: choice, model: definition?.model ?? choice,
      thinking: definition?.reasoning ?? definition?.variant ?? '',
      runtimeEffect,
    };
  }
  if (section !== 'primary') {
    const fromConfig = configEntryBackup(configEntry, catalog);
    if (fromConfig) {
      if (sidecar && sidecar.model === fromConfig.model && sidecar.thinking === fromConfig.thinking) {
        return sidecar;
      }
      return fromConfig;
    }
  }
  return sidecar ?? { alias: '', model: '', thinking: '', runtimeEffect };
}

export function setRoleBackup({ selections, profileKey, section, role, alias, selection }) {
  const choice = selection ?? alias;
  if (choice === '') {
    const profile = selections.profiles[profileKey];
    if (!profile?.[section]) return;
    delete profile[section][role];
    if (Object.keys(profile[section]).length === 0) delete profile[section];
    if (Object.keys(profile).length === 0) delete selections.profiles[profileKey];
    return;
  }
  if (!Object.hasOwn(selections.profiles, profileKey)) selections.profiles[profileKey] = {};
  const profile = selections.profiles[profileKey];
  if (!Object.hasOwn(profile, section)) profile[section] = {};
  profile[section][role] = structuredClone(choice);
}
