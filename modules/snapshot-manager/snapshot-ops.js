/**
 * 快照管理器纯业务逻辑：
 * - 三类快照徽章生成、数据结构构造与集合合并
 * - JSON 备份导入解析与导出构造
 * - 复用的连接切换与世界书应用步骤
 */

import { clonePlainData } from '../../shared/utils.js';
import {
  applyWorldbookSnapshot,
  hasCharacter,
  hasConnectionProfileName,
  isConnectionManagerAvailable,
  switchConnectionProfile,
} from './worldbook.js';

export const MODULE_TITLE = '快照管理器';
export const PRESET_BACKUP_TYPE = 'worldbook-presets-backup';

export const COLLECTION_META = Object.freeze({
  worldbookPresets: Object.freeze({ prefix: 'wbp', label: '全局世界书预设', deleteNote: '' }),
  connectionSnapshots: Object.freeze({ prefix: 'cps', label: '连接预设', deleteNote: '不会影响酒馆的 API 连接配置。' }),
  characterSnapshots: Object.freeze({ prefix: 'chs', label: '角色快照', deleteNote: '不会影响角色卡本身与聊天记录。' }),
});

export function uniqueId(prefix) {
  return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
}

export function text(val) {
  return val === undefined || val === null ? '' : String(val);
}

export function safeArray(val) {
  return Array.isArray(val) ? val : [];
}

export function formatError(err) {
  if (!err) return '未知错误';
  return typeof err === 'string' ? err : err.message || String(err);
}

export function makeTimestamp(date = new Date()) {
  const pad = n => String(n).padStart(2, '0');
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}`;
}

function appendWorldbookBadges(badges, snapshot, { noEntriesLabel = '不含条目状态' } = {}) {
  const globalCount = safeArray(snapshot.global).length;
  const stateBooks =
    snapshot.entryStates && typeof snapshot.entryStates === 'object' ? Object.keys(snapshot.entryStates).length : 0;
  badges.push({ label: `全局 ${globalCount} 本`, variant: 'gold' });
  badges.push({ label: snapshot.recordEntries ? `含条目状态 · ${stateBooks} 本` : noEntriesLabel });
}

export function worldbookBadges(preset) {
  const badges = [];
  appendWorldbookBadges(badges, preset, { noEntriesLabel: '仅切换世界书' });
  return badges;
}

export function connectionBadges(snapshot, { checkConnection = hasConnectionProfileName } = {}) {
  const connName = text(snapshot.connectionProfileName).trim();
  const exists = checkConnection(connName);
  const badges = [
    connName
      ? exists
        ? { label: `连接: ${connName}`, variant: 'conn', title: `API 连接配置：${connName}` }
        : { label: `${connName} · 不存在`, variant: 'faint', title: '酒馆中未找到此连接配置' }
      : { label: '未记录连接', variant: 'faint' },
  ];
  if (snapshot.recordWorldbooks === false) {
    badges.push({ label: '仅切换预设' });
  } else {
    appendWorldbookBadges(badges, snapshot);
  }
  return badges;
}

export function characterBadges(
  snapshot,
  { checkCharacter = hasCharacter, checkConnection = hasConnectionProfileName } = {},
) {
  const charName = text(snapshot.characterName).trim();
  const charAvatar = text(snapshot.characterAvatar).trim();
  const exists = checkCharacter(charName, charAvatar);
  const badges = [
    charName
      ? exists
        ? { label: `角色: ${charName}`, variant: 'char', title: `角色卡：${charName}` }
        : { label: `${charName} · 不存在`, variant: 'faint', title: '酒馆中未找到此角色卡' }
      : { label: '未记录角色', variant: 'faint' },
  ];
  if (snapshot.recordConnection && text(snapshot.connectionProfileName).trim()) {
    const connName = text(snapshot.connectionProfileName).trim();
    const connExists = checkConnection(connName);
    badges.push(
      connExists
        ? { label: `连接: ${connName}`, variant: 'conn' }
        : { label: `${connName} · 不存在`, variant: 'faint' },
    );
  }
  if (snapshot.recordWorldbooks) {
    appendWorldbookBadges(badges, snapshot);
  }
  if (badges.length === 1) badges.push({ label: '仅切换角色' });
  return badges;
}

export function buildSavedSnapshot(modal, entryStates = {}, now = Date.now()) {
  const name = modal.name.trim() || modal.defaultName;
  const createdAt = modal.isUpdate ? modal.existing.createdAt : now;

  if (modal.kind === 'worldbook') {
    return {
      collectionKey: 'worldbookPresets',
      label: '全局世界书预设',
      item: {
        id: modal.isUpdate ? modal.existing.id : uniqueId('wbp'),
        name,
        global: modal.currentGlobal.slice(),
        entryStates,
        recordEntries: Boolean(modal.recordEntries),
        source: 'global',
        createdAt,
        updatedAt: now,
      },
    };
  }

  if (modal.kind === 'connection') {
    const recWb = Boolean(modal.recordWorldbooks);
    const recEntries = Boolean(recWb && modal.recordEntries);
    return {
      collectionKey: 'connectionSnapshots',
      label: '连接预设',
      item: {
        id: modal.isUpdate ? modal.existing.id : uniqueId('cps'),
        name,
        connectionProfileName: modal.targetConn,
        recordWorldbooks: recWb,
        global: recWb ? modal.currentGlobal.slice() : [],
        entryStates,
        recordEntries: recEntries,
        createdAt,
        updatedAt: now,
      },
    };
  }

  const recConn = Boolean(modal.canRecordConn && modal.recordConnection);
  const recWb = Boolean(modal.recordWorldbooks);
  const recEntries = Boolean(recWb && modal.recordEntries);
  return {
    collectionKey: 'characterSnapshots',
    label: '角色快照',
    item: {
      id: modal.isUpdate ? modal.existing.id : uniqueId('chs'),
      name,
      characterName: modal.targetCharName,
      characterAvatar: modal.targetCharAvatar,
      recordConnection: recConn,
      connectionProfileName: recConn ? modal.targetConn : '',
      recordWorldbooks: recWb,
      global: recWb ? modal.currentGlobal.slice() : [],
      entryStates,
      recordEntries: recEntries,
      createdAt,
      updatedAt: now,
    },
  };
}

export function upsertById(list, item, isUpdate) {
  if (isUpdate) {
    const idx = list.findIndex(x => x.id === item.id);
    if (idx !== -1) {
      list[idx] = item;
      return;
    }
  }
  list.push(item);
}

export function mergeById(current, incoming) {
  const map = new Map();
  for (const item of current) if (item?.id) map.set(item.id, item);
  for (const item of incoming) if (item?.id) map.set(item.id, item);
  return Array.from(map.values());
}

export function buildBackupPayload({ worldbookPresets, connectionSnapshots, characterSnapshots }) {
  return {
    type: PRESET_BACKUP_TYPE,
    version: 3,
    script: MODULE_TITLE,
    exportedAt: new Date().toISOString(),
    worldbookPresets: clonePlainData(worldbookPresets),
    connectionSnapshots: clonePlainData(connectionSnapshots),
    characterSnapshots: clonePlainData(characterSnapshots),
  };
}

export function parseImportBackup(rawText, currentCollections) {
  let raw;
  try {
    raw = JSON.parse(rawText);
  } catch {
    return { ok: false, error: '导入失败：文件不是有效的 JSON' };
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, error: '文件内容不是有效的预设备份' };
  }
  const ensureId = item => (item && typeof item === 'object' ? { ...item, id: item.id || uniqueId('imported') } : null);
  const worldbookPresets = safeArray(raw.worldbookPresets).map(ensureId).filter(Boolean);
  const connectionSnapshots = safeArray(raw.connectionSnapshots).map(ensureId).filter(Boolean);
  const characterSnapshots = safeArray(raw.characterSnapshots).map(ensureId).filter(Boolean);
  if (!worldbookPresets.length && !connectionSnapshots.length && !characterSnapshots.length) {
    return { ok: false, error: '文件里没有可导入的预设' };
  }

  const wbNew = worldbookPresets.filter(it => !currentCollections.worldbookPresets.some(ex => ex.id === it.id)).length;
  const connNew = connectionSnapshots.filter(
    it => !currentCollections.connectionSnapshots.some(ex => ex.id === it.id),
  ).length;
  const charNew = characterSnapshots.filter(
    it => !currentCollections.characterSnapshots.some(ex => ex.id === it.id),
  ).length;

  const summary =
    `文件包含：全局世界书 ${worldbookPresets.length} 个` +
    (connectionSnapshots.length ? `，连接预设 ${connectionSnapshots.length} 个` : '') +
    (characterSnapshots.length ? `，角色快照 ${characterSnapshots.length} 个` : '') +
    `。\n\n` +
    `合并导入：保留现有项，按 id 覆盖同名项；预计新增全局世界书 ${wbNew} 个、连接预设 ${connNew} 个、角色快照 ${charNew} 个。\n` +
    `覆盖导入：清空当前预设库，只保留文件内容。`;

  return {
    ok: true,
    backup: { worldbookPresets, connectionSnapshots, characterSnapshots },
    summary,
  };
}

/**
 * 尝试切换 API 连接配置，返回告警文案或空字符串。
 */
export async function applyConnectionStep(connName, { setBusyText } = {}) {
  const clean = text(connName).trim();
  if (!clean) return '';
  if (!isConnectionManagerAvailable()) return '未启用 API 连接配置扩展';
  if (!hasConnectionProfileName(clean)) return `连接配置「${clean}」已不存在`;
  setBusyText?.(`正在切换连接配置：${clean}…`);
  await switchConnectionProfile(clean);
  return '';
}

/**
 * 刷新世界书列表、应用快照并再次同步。
 */
export async function applyWorldbookStep(snapshot, { refreshWorldbookState, getNames, setBusyText }) {
  if (setBusyText) setBusyText('正在应用全局世界书…');
  await refreshWorldbookState().catch(() => {});
  const result = await applyWorldbookSnapshot(snapshot, getNames());
  await refreshWorldbookState();
  return result;
}
