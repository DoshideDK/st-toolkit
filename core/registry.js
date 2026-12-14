import { LOG_PREFIX } from './meta.js';
import { bus } from './bus.js';
import { getModuleSettings, saveSettings } from './settings.js';
import { st } from './st-bridge.js';
import { loadStyle, unloadStyle } from './styles.js';
import { mountModuleEntries } from '../shared/entry-slots.js';

/**
 * 模块注册表与热启停生命周期管理。
 * 每个模块导出标准契约：
 * {
 *   id: string,
 *   name: string,
 *   description?: string,
 *   defaultSettings?: { enabled?: boolean, ... },
 *   service?: Record<string, Function>,
 *   entries?: Array<{ slot | slots, label, icon?, title?, after?, when?, onClick }>,
 *   shortcuts?: Array<{ combo, when?, onTrigger }>,
 *   settingsSchema?: Array | ((ctx) => Array | { items, onExpand?, cleanup? }),
 *   renderSettings?: (container: HTMLElement, ctx) => void,
 *   enable?: (ctx) => void,
 *   disable?: (ctx) => void,
 * }
 */
class ModuleRegistry {
  #entries = new Map();

  register(def) {
    if (!def?.id) {
      throw new Error('模块缺少 id');
    }
    if (this.#entries.has(def.id)) {
      throw new Error(`模块 "${def.id}" 已重复注册`);
    }
    const defaults = { enabled: true, ...(def.defaultSettings || {}) };
    const settings = getModuleSettings(def.id, defaults);
    this.#entries.set(def.id, {
      def,
      settings,
      active: false,
      disposers: [],
      ctx: null,
      entryHandle: null,
    });
  }

  #createModuleContext(entry) {
    const modId = entry.def.id;
    const styleId = `mod-${modId}`;
    return {
      id: modId,
      st,
      bus,
      settings: entry.settings,
      saveSettings,
      service: entry.def.service || null,
      getService: targetId => this.getService(targetId),
      refreshSettings: () => this.notifySettingsChange(modId),
      syncEntries: () => this.syncEntries(modId),
      loadStyle: href => loadStyle(styleId, href),
      unloadStyle: () => unloadStyle(styleId),
      onCleanup: fn => {
        if (typeof fn === 'function') {
          entry.disposers.push(fn);
        }
      },
    };
  }

  enable(id) {
    const entry = this.#entries.get(id);
    if (!entry || entry.active) return;

    const ctx = this.#createModuleContext(entry);
    entry.ctx = ctx;
    entry.disposers = [];

    try {
      entry.def.enable?.(ctx);
      if (entry.def.entries?.length || entry.def.shortcuts?.length) {
        const handle = mountModuleEntries(id, entry.def, ctx);
        entry.entryHandle = handle;
        entry.disposers.push(() => {
          handle.dispose();
          if (entry.entryHandle === handle) entry.entryHandle = null;
        });
      }
      entry.active = true;
      entry.settings.enabled = true;
      bus.emit('module:enabled', { id });
      console.log(LOG_PREFIX, `模块已启用: ${entry.def.name} (${id})`);
    } catch (err) {
      console.error(LOG_PREFIX, `启用模块 "${id}" 失败:`, err);
      this.#runDisposers(entry);
      entry.ctx = null;
      entry.entryHandle = null;
      entry.active = false;
    }
  }

  disable(id) {
    const entry = this.#entries.get(id);
    if (!entry || !entry.active) return;

    try {
      entry.def.disable?.(entry.ctx);
    } catch (err) {
      console.error(LOG_PREFIX, `禁用模块 "${id}" 异常:`, err);
    }

    this.#runDisposers(entry);
    unloadStyle(`mod-${id}`);
    entry.ctx = null;
    entry.entryHandle = null;
    entry.active = false;
    entry.settings.enabled = false;
    bus.emit('module:disabled', { id });
    console.log(LOG_PREFIX, `模块已停用: ${entry.def.name} (${id})`);
  }

  #runDisposers(entry) {
    for (let i = entry.disposers.length - 1; i >= 0; i--) {
      try {
        entry.disposers[i]();
      } catch (err) {
        console.warn(LOG_PREFIX, `模块 "${entry.def.id}" 清理回调异常:`, err);
      }
    }
    entry.disposers = [];
  }

  toggle(id, enabled) {
    const entry = this.#entries.get(id);
    if (!entry) return;
    entry.settings.enabled = Boolean(enabled);
    if (enabled) {
      this.enable(id);
    } else {
      this.disable(id);
    }
    saveSettings();
  }

  syncEntries(id) {
    const entry = this.#entries.get(id);
    if (!entry || !entry.active || !entry.entryHandle) return;
    entry.entryHandle.sync();
  }

  notifySettingsChange(id) {
    bus.emit('settings:refresh', { id: id || '*' });
  }

  startEnabled() {
    for (const [id, entry] of this.#entries) {
      if (entry.settings.enabled) {
        this.enable(id);
      }
    }
  }

  isEnabled(id) {
    return Boolean(this.#entries.get(id)?.active);
  }

  /**
   * 仅当目标模块已启用时返回其 service，否则返回 null（天然支持优雅降级）。
   */
  getService(id) {
    const entry = this.#entries.get(id);
    if (!entry || !entry.active) return null;
    return entry.def.service || null;
  }

  getEntry(id) {
    return this.#entries.get(id) || null;
  }

  list() {
    return Array.from(this.#entries.values()).map(entry => ({
      id: entry.def.id,
      name: entry.def.name,
      description: entry.def.description || '',
      enabled: Boolean(entry.settings.enabled),
      active: entry.active,
      hasSettingsUI: Boolean(entry.def.settingsSchema) || typeof entry.def.renderSettings === 'function',
      def: entry.def,
      settings: entry.settings,
    }));
  }

  getReadonlyContext(id) {
    const entry = this.#entries.get(id);
    if (!entry) return null;
    return entry.ctx || this.#createModuleContext(entry);
  }
}

export const registry = new ModuleRegistry();
