/**
 * SillyTavern 原生世界书与 API 连接配置操作封装。
 * 统一经由 core/st-bridge.js 访问 ST 上下文与内部模块，不直接 import ST 源码。
 */
import { st } from '../../core/st-bridge.js';

const VALID_STRATEGY_TYPES = new Set(['constant', 'selective', 'vectorized']);

/** 每个世界书一把串行操作锁，避免并发写覆盖 */
const worldbookQueues = new Map();

function enqueueWorldbook(name, task) {
  const key = `worldbook:${name}`;
  const previous = worldbookQueues.get(key) || Promise.resolve();
  const next = previous.catch(() => undefined).then(task);
  worldbookQueues.set(
    key,
    next.catch(() => undefined),
  );
  return next;
}

function getEntryUid(entry) {
  const uid = Number(entry?.uid);
  return Number.isFinite(uid) ? uid : null;
}

function entryEnabled(entry) {
  return entry ? entry.disable !== true : true;
}

function entryStrategyType(entry) {
  if (!entry) return 'selective';
  if (entry.constant) return 'constant';
  if (entry.vectorized) return 'vectorized';
  return 'selective';
}

/**
 * 兼容旧预设（boolean）与新预设（{ enabled, strategy }）。
 * 返回 { enabled?: boolean, strategy?: 'constant' | 'selective' | 'vectorized' }。
 */
export function parseSavedEntryState(saved) {
  if (typeof saved === 'boolean') {
    return { enabled: saved };
  }
  if (saved && typeof saved === 'object') {
    const parsed = {};
    if (typeof saved.enabled === 'boolean') parsed.enabled = saved.enabled;
    if (VALID_STRATEGY_TYPES.has(saved.strategy)) parsed.strategy = saved.strategy;
    return parsed;
  }
  return {};
}

/** 获取全部世界书名称（按中文习惯排序后的副本）。 */
export function getAllWorldbookNames() {
  const ctx = st.getContext();
  const raw = typeof ctx.getWorldInfoNames === 'function' ? ctx.getWorldInfoNames() : [];
  return Array.isArray(raw)
    ? raw.slice().sort((a, b) => String(a ?? '').localeCompare(String(b ?? ''), 'zh-Hans-CN'))
    : [];
}

/** 获取当前全局启用的世界书名称列表。 */
export async function getGlobalWorldbookNames() {
  const native = await st.loadNativeModules();
  return native.getSelectedWorldInfo();
}

/**
 * 设置当前全局启用的世界书列表，并触发 ST 原生 #world_info change 流程
 * （同步 selected_world_info、Select2 选中状态、saveSettingsDebounced 与 WORLDINFO_SETTINGS_UPDATED）。
 */
export async function setGlobalWorldbookNames(names) {
  const ctx = st.getContext();
  const rawNames = typeof ctx.getWorldInfoNames === 'function' ? ctx.getWorldInfoNames() : [];
  const targetSet = new Set(Array.isArray(names) ? names : []);
  const indices = [];
  for (let i = 0; i < rawNames.length; i++) {
    if (targetSet.has(rawNames[i])) {
      indices.push(String(i));
    }
  }
  $('#world_info').val(indices).trigger('change');
}

/** 收集指定世界书内所有条目的开关与触发模式（蓝/绿灯、向量化）。 */
export async function collectWorldbookEntryStates(names, existingNames) {
  const ctx = st.getContext();
  const validSet = new Set(existingNames);
  const result = {};

  for (const name of Array.isArray(names) ? names : []) {
    if (!validSet.has(name)) continue;
    try {
      const data = await ctx.loadWorldInfo(name);
      if (!data || !data.entries || typeof data.entries !== 'object') continue;
      const stateMap = {};
      for (const entry of Object.values(data.entries)) {
        const uid = getEntryUid(entry);
        if (uid === null) continue;
        stateMap[uid] = {
          enabled: entryEnabled(entry),
          strategy: entryStrategyType(entry),
        };
      }
      result[name] = stateMap;
    } catch (error) {
      console.warn('[快照管理器] 读取条目状态失败', name, error);
    }
  }
  return result;
}

/**
 * 应用一组世界书快照（全局世界书列表 + 可选条目开关/触发模式）。
 * 使用 saveWorldInfo(book, data, true) 立即落盘，避免跨书防抖覆盖。
 * 返回 { changedEntries, missing }。
 */
export async function applyWorldbookSnapshot(snapshot, existingNames) {
  const ctx = st.getContext();
  const validSet = new Set(existingNames);
  const rawGlobal = Array.isArray(snapshot.global) ? snapshot.global : [];
  const global = rawGlobal.filter(name => validSet.has(name));
  const missing = rawGlobal.filter(name => !validSet.has(name));

  await setGlobalWorldbookNames(global);

  let changedEntries = 0;
  if (snapshot.recordEntries && snapshot.entryStates && typeof snapshot.entryStates === 'object') {
    for (const [book, stateMap] of Object.entries(snapshot.entryStates)) {
      if (!validSet.has(book) || !stateMap || typeof stateMap !== 'object') continue;

      const bookChanged = await enqueueWorldbook(book, async () => {
        const data = await ctx.loadWorldInfo(book);
        if (!data || !data.entries || typeof data.entries !== 'object') return 0;

        let count = 0;
        for (const entry of Object.values(data.entries)) {
          const uid = getEntryUid(entry);
          if (uid === null || !Object.prototype.hasOwnProperty.call(stateMap, uid)) continue;
          const saved = parseSavedEntryState(stateMap[uid]);
          let changed = false;

          if (typeof saved.enabled === 'boolean' && entryEnabled(entry) !== saved.enabled) {
            entry.disable = !saved.enabled;
            changed = true;
          }
          if (saved.strategy && entryStrategyType(entry) !== saved.strategy) {
            entry.constant = saved.strategy === 'constant';
            entry.selective = saved.strategy === 'selective';
            entry.vectorized = saved.strategy === 'vectorized';
            changed = true;
          }
          if (changed) count++;
        }

        if (count > 0) {
          await ctx.saveWorldInfo(book, data, true);
          ctx.reloadWorldInfoEditor(book, false);
        }
        return count;
      });

      changedEntries += bookChanged;
    }
  }

  return { changedEntries, missing };
}

// ==================== API 连接配置 (Connection Manager) ====================

function getConnectionManagerSettings() {
  const cm = st.getContext().extensionSettings?.connectionManager;
  if (!cm || !Array.isArray(cm.profiles)) return null;
  return cm;
}

export function isConnectionManagerAvailable() {
  const ctx = st.getContext();
  const disabled = ctx.extensionSettings?.disabledExtensions;
  if (Array.isArray(disabled) && disabled.includes('connection-manager')) return false;
  const cm = getConnectionManagerSettings();
  const commands = ctx.SlashCommandParser?.commands;
  return Boolean(cm && commands && commands.profile);
}

/** 读取当前酒馆选中的 API 连接配置名称；未选中返回空字符串。 */
export function getCurrentConnectionProfileName() {
  const cm = getConnectionManagerSettings();
  if (!cm || !cm.selectedProfile) return '';
  const profile = cm.profiles.find(p => p.id === cm.selectedProfile);
  return profile?.name ? String(profile.name) : '';
}

export function hasConnectionProfileName(name) {
  if (!name) return false;
  const cm = getConnectionManagerSettings();
  return Boolean(cm && cm.profiles.some(p => p.name === name));
}

export async function switchConnectionProfile(name) {
  const commands = st.getContext().SlashCommandParser?.commands;
  if (!commands?.profile) {
    throw new Error('未启用 API 连接配置扩展');
  }
  await commands.profile.callback({ await: 'true', timeout: '2000' }, name);
}

// ==================== 角色卡 (Character) ====================

/** 获取当前选中的单人角色卡信息；未选中或处于群聊时返回 null。 */
export function getCurrentCharacterInfo() {
  const ctx = st.getContext();
  if (ctx.groupId) return null;
  const chid = ctx.characterId;
  if (chid === undefined || chid === null) return null;
  const ch = Array.isArray(ctx.characters) ? ctx.characters[chid] : null;
  if (!ch || !ch.name) return null;
  return {
    index: Number(chid),
    name: String(ch.name),
    avatar: ch.avatar ? String(ch.avatar) : '',
  };
}

/** 按 avatar 优先、name 兜底查找角色卡在 characters 中的索引；找不到返回 -1。 */
export function findCharacterIndex(name, avatar = '') {
  const ctx = st.getContext();
  const list = Array.isArray(ctx.characters) ? ctx.characters : [];
  if (avatar) {
    const byAvatar = list.findIndex(ch => ch && ch.avatar === avatar);
    if (byAvatar !== -1) return byAvatar;
  }
  if (name) {
    return list.findIndex(ch => ch && ch.name === name);
  }
  return -1;
}

export function hasCharacter(name, avatar = '') {
  return findCharacterIndex(name, avatar) !== -1;
}

/**
 * 切换到指定角色卡（自动打开该角色当前/最近聊天，不强行切开右侧角色编辑面板）。
 * 返回 'switched' | 'already' | 'missing' | 'busy'。
 */
export async function switchCharacter(name, avatar = '') {
  const idx = findCharacterIndex(name, avatar);
  if (idx === -1) return 'missing';

  const ctx = st.getContext();
  if (!ctx.groupId && String(ctx.characterId) === String(idx)) {
    return 'already';
  }
  if (st.isNativeBusy()) {
    return 'busy';
  }
  await ctx.selectCharacterById(String(idx), { switchMenu: false });
  return 'switched';
}
