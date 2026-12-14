import { SETTINGS_KEY } from './meta.js';
import { getContext } from './st-bridge.js';

/**
 * 基于 SillyTavern extensionSettings 的分模块命名空间存储。
 * 结构：extensionSettings[SETTINGS_KEY] = { modules: { [moduleId]: { enabled: true, ... } } }
 */
function ensureRoot() {
  const ctx = getContext();
  if (!ctx.extensionSettings[SETTINGS_KEY] || typeof ctx.extensionSettings[SETTINGS_KEY] !== 'object') {
    ctx.extensionSettings[SETTINGS_KEY] = { modules: {} };
  }
  const root = ctx.extensionSettings[SETTINGS_KEY];
  if (!root.modules || typeof root.modules !== 'object') {
    root.modules = {};
  }
  return root;
}

function isPlainObject(val) {
  return Boolean(val && typeof val === 'object' && !Array.isArray(val));
}

function fillMissingDefaults(target, defaults) {
  for (const [key, val] of Object.entries(defaults)) {
    if (!(key in target) || (isPlainObject(val) && !isPlainObject(target[key]))) {
      target[key] = structuredClone(val);
    } else if (isPlainObject(val) && isPlainObject(target[key])) {
      fillMissingDefaults(target[key], val);
    }
  }
}

export function getModuleSettings(moduleId, defaults = {}) {
  const root = ensureRoot();
  const existing = root.modules[moduleId];
  if (!existing || typeof existing !== 'object') {
    root.modules[moduleId] = structuredClone(defaults);
    return root.modules[moduleId];
  }
  fillMissingDefaults(existing, defaults);
  return existing;
}

export function saveSettings() {
  try {
    getContext().saveSettingsDebounced?.();
  } catch (err) {
    console.warn('[settings] saveSettingsDebounced 失败:', err);
  }
}
