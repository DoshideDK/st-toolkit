/**
 * 快照管理器浮动窗口 UI 与交互逻辑：
 * - 浮动窗口拖动/缩放（记忆尺寸与位置）
 * - 分段标签页（全局世界书 / 连接预设）
 * - 预设保存 / 更新 / 一键应用 / 复制 / 删除 / 双击就地重命名 / 手柄拖动排序（FLIP 动画）
 * - JSON 预设备份导出与合并/覆盖导入（完全兼容旧版 worldbook-presets-backup 格式）
 */
import { DISPLAY_NAME, VERSION } from '../../core/meta.js';
import {
  askImportMode,
  closeAllDialogs,
  confirmDialog,
  createDialog,
  escapeHtml,
  inputDialog,
  uniqueId,
} from './dialog.js';
import {
  applyWorldbookSnapshot,
  collectWorldbookEntryStates,
  getAllWorldbookNames,
  getCurrentCharacterInfo,
  getCurrentConnectionProfileName,
  getGlobalWorldbookNames,
  hasCharacter,
  hasConnectionProfileName,
  isConnectionManagerAvailable,
  switchCharacter,
  switchConnectionProfile,
} from './worldbook.js';

const MODULE_TITLE = '快照管理器';
const PRESET_BACKUP_TYPE = 'worldbook-presets-backup';
const WINDOW_GAP = 12;
const WINDOW_MIN_WIDTH = 320;
const WINDOW_MIN_HEIGHT = 280;
const WINDOW_STATE_KEY = 'wbm.window.v1';

export function debounce(fn, wait = 100) {
  let timer = null;
  const wrapped = (...args) => {
    if (timer !== null) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      fn(...args);
    }, wait);
  };
  wrapped.cancel = () => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  };
  return wrapped;
}

function text(value) {
  return value === undefined || value === null ? '' : String(value);
}

function safeArray(value) {
  return Array.isArray(value) ? value : [];
}

function safeJsonParse(str) {
  try {
    return JSON.parse(str);
  } catch {
    return null;
  }
}

function notify(message, type = 'info', title = MODULE_TITLE) {
  toastr[type](message, title);
}

function formatError(error) {
  if (!error) return '未知错误';
  if (typeof error === 'string') return error;
  if (error.message) return error.message;
  return String(error);
}

function makeTimestamp() {
  const date = new Date();
  const pad = value => String(value).padStart(2, '0');
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}`;
}

function downloadFile(filename, content, mime = 'application/json') {
  try {
    const blob = new Blob([content], { type: `${mime};charset=utf-8` });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 3000);
  } catch (error) {
    notify(`下载失败：${formatError(error)}`, 'error');
  }
}

export function createSnapshotManagerUI(ctx, { onDataChanged } = {}) {
  const state = {
    opened: false,
    domReady: false,
    $overlay: null,
    names: [],
    globalNames: new Set(),
    busy: false,
    busyText: '',
  };

  function getPrefs() {
    const s = ctx.settings;
    if (!Array.isArray(s.worldbookPresets)) s.worldbookPresets = [];
    if (!Array.isArray(s.connectionSnapshots)) s.connectionSnapshots = [];
    if (!Array.isArray(s.characterSnapshots)) s.characterSnapshots = [];
    if (s.activeTab !== 'connections' && s.activeTab !== 'worldbooks' && s.activeTab !== 'characters') {
      s.activeTab = 'worldbooks';
    }
    return s;
  }

  function savePrefs() {
    ctx.saveSettings();
    onDataChanged?.();
  }

  async function refreshWorldbookState() {
    state.names = getAllWorldbookNames();
    try {
      const globals = await getGlobalWorldbookNames();
      state.globalNames = new Set(safeArray(globals));
    } catch (error) {
      console.warn('[快照管理器] 读取全局世界书失败', error);
      state.globalNames = new Set();
    }
    return state.names;
  }

  // ==================== 徽章描述 ====================

  function describeWorldbookPresetBadges(preset) {
    const globalCount = safeArray(preset.global).length;
    const stateBooks =
      preset.entryStates && typeof preset.entryStates === 'object' ? Object.keys(preset.entryStates).length : 0;
    const globalBadge = `<span class="wbm-badge is-gold">全局 ${globalCount} 本</span>`;
    const entryBadge = preset.recordEntries
      ? `<span class="wbm-badge">含条目状态 · ${stateBooks} 本</span>`
      : `<span class="wbm-badge">仅切换世界书</span>`;
    return `${globalBadge}${entryBadge}`;
  }

  function describeConnectionSnapshotBadges(snapshot) {
    const connName = text(snapshot.connectionProfileName).trim();
    const exists = hasConnectionProfileName(connName);
    const connBadge = connName
      ? exists
        ? `<span class="wbm-badge is-conn" title="API 连接配置：${escapeHtml(connName)}"><i class="fa-solid fa-plug"></i> ${escapeHtml(connName)}</span>`
        : `<span class="wbm-badge is-faint" title="酒馆中未找到此连接配置"><i class="fa-solid fa-plug-circle-xmark"></i> ${escapeHtml(connName)}（不存在）</span>`
      : `<span class="wbm-badge is-faint">未记录连接</span>`;
    if (snapshot.recordWorldbooks === false) {
      return `${connBadge}<span class="wbm-badge">仅切换预设</span>`;
    }
    const globalCount = safeArray(snapshot.global).length;
    const stateBooks =
      snapshot.entryStates && typeof snapshot.entryStates === 'object' ? Object.keys(snapshot.entryStates).length : 0;
    const globalBadge = `<span class="wbm-badge is-gold">全局 ${globalCount} 本</span>`;
    const entryBadge = snapshot.recordEntries
      ? `<span class="wbm-badge">含条目状态 · ${stateBooks} 本</span>`
      : `<span class="wbm-badge">不含条目状态</span>`;
    return `${connBadge}${globalBadge}${entryBadge}`;
  }

  function describeCharacterSnapshotBadges(snapshot) {
    const charName = text(snapshot.characterName).trim();
    const charAvatar = text(snapshot.characterAvatar).trim();
    const exists = hasCharacter(charName, charAvatar);
    const charBadge = charName
      ? exists
        ? `<span class="wbm-badge is-char" title="角色卡：${escapeHtml(charName)}"><i class="fa-solid fa-user"></i> ${escapeHtml(charName)}</span>`
        : `<span class="wbm-badge is-faint" title="酒馆中未找到此角色卡"><i class="fa-solid fa-user-slash"></i> ${escapeHtml(charName)}（不存在）</span>`
      : `<span class="wbm-badge is-faint">未记录角色</span>`;

    const parts = [charBadge];

    if (snapshot.recordConnection && text(snapshot.connectionProfileName).trim()) {
      const connName = text(snapshot.connectionProfileName).trim();
      const connExists = hasConnectionProfileName(connName);
      parts.push(
        connExists
          ? `<span class="wbm-badge is-conn" title="API 连接配置：${escapeHtml(connName)}"><i class="fa-solid fa-plug"></i> ${escapeHtml(connName)}</span>`
          : `<span class="wbm-badge is-faint" title="酒馆中未找到此连接配置"><i class="fa-solid fa-plug-circle-xmark"></i> ${escapeHtml(connName)}（不存在）</span>`,
      );
    }

    if (snapshot.recordWorldbooks) {
      const globalCount = safeArray(snapshot.global).length;
      const stateBooks =
        snapshot.entryStates && typeof snapshot.entryStates === 'object' ? Object.keys(snapshot.entryStates).length : 0;
      parts.push(`<span class="wbm-badge is-gold">全局 ${globalCount} 本</span>`);
      parts.push(
        snapshot.recordEntries
          ? `<span class="wbm-badge">含条目状态 · ${stateBooks} 本</span>`
          : `<span class="wbm-badge">不含条目状态</span>`,
      );
    }

    if (parts.length === 1) {
      parts.push('<span class="wbm-badge">仅切换角色</span>');
    }

    return parts.join('');
  }

  // ==================== 全局世界书预设操作 ====================

  async function openWorldbookPresetDialog(existingPreset = null) {
    const isUpdate = Boolean(existingPreset);
    try {
      await refreshWorldbookState();
    } catch (error) {
      console.warn('[快照管理器] 刷新世界书列表失败', error);
    }

    const currentGlobal = Array.from(state.globalNames).filter(name => state.names.includes(name));
    const recordKey = uniqueId('wbp_record');
    const nameKey = uniqueId('wbp_name');
    const defaultName = existingPreset ? existingPreset.name : `世界书组合 ${new Date().toLocaleDateString()}`;
    const defaultRecord = existingPreset ? existingPreset.recordEntries !== false : true;

    return new Promise(resolve => {
      let settled = false;
      const done = value => {
        if (settled) return;
        settled = true;
        resolve(value);
      };

      const dialog = createDialog({
        title: isUpdate ? `更新全局世界书预设：${existingPreset.name}` : '保存全局世界书预设',
        body: `
          <div class="wbm-field">
            <label for="${nameKey}">预设名称</label>
            <input type="text" class="wbm-input" id="${nameKey}" value="${escapeHtml(defaultName)}" placeholder="例如：主线剧情、副本模式、日常设定" />
          </div>
          <div class="wbm-help" style="margin-top:8px">
            将保存当前全局启用的 ${currentGlobal.length} 本世界书${currentGlobal.length ? `：${escapeHtml(currentGlobal.join('、'))}` : '（当前没有全局启用的世界书）'}。
          </div>
          <label class="wbm-check" style="margin-top:11px">
            <input type="checkbox" id="${recordKey}" ${defaultRecord ? 'checked' : ''} />
            记录并恢复每本世界书内条目的开关与触发模式（蓝/绿灯、向量化）
          </label>
          <div class="wbm-help" style="margin-left:23px;margin-top:3px">
            适合“同一批世界书，不同条目开关或触发灯”的预设。不勾选则只快速切换全局世界书列表。
          </div>`,
        buttons: [
          { text: '取消', className: 'wbm-btn-ghost', onClick: () => done(null) },
          {
            text: isUpdate ? '保存更新' : '保存预设',
            className: 'wbm-btn is-primary',
            onClick: async () => {
              const name = text($(`#${nameKey}`).val()).trim() || defaultName;
              const recordEntries = $(`#${recordKey}`).prop('checked');
              const entryStates = recordEntries ? await collectWorldbookEntryStates(currentGlobal, state.names) : {};
              const preset = {
                id: existingPreset ? existingPreset.id : uniqueId('wbp'),
                name,
                global: currentGlobal.slice(),
                entryStates,
                recordEntries,
                source: 'global',
                createdAt: existingPreset ? existingPreset.createdAt : Date.now(),
                updatedAt: Date.now(),
              };
              const prefs = getPrefs();
              if (isUpdate) {
                const index = prefs.worldbookPresets.findIndex(item => item.id === existingPreset.id);
                if (index !== -1) prefs.worldbookPresets[index] = preset;
              } else {
                prefs.worldbookPresets.push(preset);
              }
              savePrefs();
              renderPresets();
              notify(`${isUpdate ? '已更新' : '已保存'}全局世界书预设：${name}`, 'success');
              done(preset);
            },
          },
        ],
        onOpen(api) {
          setTimeout(() => {
            const $input = api.$body.find(`#${nameKey}`);
            $input.trigger('focus').trigger('select');
          }, 30);
        },
      });
      dialog.onClose = () => done(null);
    });
  }

  async function applyWorldbookPreset(presetId) {
    const preset = getPrefs().worldbookPresets.find(item => item.id === presetId);
    if (!preset) return;
    try {
      await refreshWorldbookState();
    } catch (error) {
      console.warn('[快照管理器] 刷新世界书列表失败', error);
    }

    state.busy = true;
    state.busyText = '正在应用世界书预设…';
    updateFooterStatus();
    try {
      const { changedEntries, missing } = await applyWorldbookSnapshot(preset, state.names);
      await refreshWorldbookState();
      renderAll();
      const extra = missing.length ? `；${missing.length} 本已不存在` : '';
      notify(
        `已应用世界书预设：${preset.name}${preset.recordEntries ? `（更新 ${changedEntries} 条目状态）` : ''}${extra}`,
        'success',
      );
    } catch (error) {
      notify(formatError(error), 'error');
    } finally {
      state.busy = false;
      state.busyText = '';
      updateFooterStatus();
    }
  }

  async function updateWorldbookPreset(presetId) {
    const preset = getPrefs().worldbookPresets.find(item => item.id === presetId);
    if (!preset) return;
    await openWorldbookPresetDialog(preset);
  }

  async function duplicateWorldbookPreset(presetId) {
    const prefs = getPrefs();
    const preset = prefs.worldbookPresets.find(item => item.id === presetId);
    if (!preset) return;
    const name = await inputDialog('复制全局世界书预设', '新预设名称', `${preset.name} 副本`, { okText: '复制' });
    if (!name) return;
    prefs.worldbookPresets.push({
      ...structuredClone(preset),
      id: uniqueId('wbp'),
      name,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    });
    savePrefs();
    renderPresets();
    notify(`已复制预设：${name}`, 'success');
  }

  async function deleteWorldbookPreset(presetId) {
    const prefs = getPrefs();
    const preset = prefs.worldbookPresets.find(item => item.id === presetId);
    if (!preset) return;
    const ok = await confirmDialog('删除全局世界书预设', `确定删除预设「${preset.name}」吗？`, {
      okText: '删除',
      danger: true,
    });
    if (!ok) return;
    prefs.worldbookPresets = prefs.worldbookPresets.filter(item => item.id !== presetId);
    savePrefs();
    renderPresets();
    notify('预设已删除', 'success');
  }

  // ==================== 连接预设快照操作 ====================

  async function openConnectionSnapshotDialog(existing = null) {
    if (!isConnectionManagerAvailable()) {
      notify('未检测到 SillyTavern「API 连接配置 (Connection Manager)」扩展，请先启用该内置扩展。', 'error');
      return null;
    }
    const isUpdate = Boolean(existing);
    const currentConnName = getCurrentConnectionProfileName();
    const targetConnName = currentConnName || (isUpdate ? text(existing.connectionProfileName).trim() : '');
    if (!targetConnName) {
      notify('当前未选中 API 连接配置，请先在酒馆的「API 连接配置」中选择一个预设后再保存。', 'warning');
      return null;
    }

    try {
      await refreshWorldbookState();
    } catch (error) {
      console.warn('[快照管理器] 刷新世界书列表失败', error);
    }

    const currentGlobal = Array.from(state.globalNames).filter(name => state.names.includes(name));
    const nameKey = uniqueId('cps_name');
    const recordWbKey = uniqueId('cps_record_wb');
    const recordKey = uniqueId('cps_record');
    const defaultName = isUpdate ? existing.name : targetConnName;
    const defaultRecordWb = isUpdate ? existing.recordWorldbooks !== false : true;
    const defaultRecord = isUpdate ? existing.recordEntries !== false : true;
    const connHint = currentConnName
      ? `API 连接配置「${escapeHtml(currentConnName)}」`
      : `原记录的 API 连接配置「${escapeHtml(targetConnName)}」（当前酒馆未选中连接，保持不变）`;

    return new Promise(resolve => {
      let settled = false;
      const done = value => {
        if (settled) return;
        settled = true;
        resolve(value);
      };

      const dialog = createDialog({
        title: isUpdate ? `更新连接预设：${existing.name}` : '保存连接预设',
        body: `
          <div class="wbm-field">
            <label for="${nameKey}">预设名称</label>
            <input type="text" class="wbm-input" id="${nameKey}" value="${escapeHtml(defaultName)}" placeholder="例如：Claude 主线、DeepSeek 日常" />
          </div>
          <div class="wbm-help" style="margin-top:8px">
            将记录 ${connHint}。
          </div>
          <label class="wbm-check" style="margin-top:11px">
            <input type="checkbox" id="${recordWbKey}" ${defaultRecordWb ? 'checked' : ''} />
            同时记录当前全局启用的世界书（${currentGlobal.length} 本）
          </label>
          <div class="wbm-help" style="margin-left:23px;margin-top:3px">
            ${currentGlobal.length ? escapeHtml(currentGlobal.join('、')) : '当前没有全局启用的世界书；不勾选则应用时仅切换连接预设。'}
          </div>
          <div id="${recordKey}_wrap" style="margin-top:9px;margin-left:23px">
            <label class="wbm-check">
              <input type="checkbox" id="${recordKey}" ${defaultRecord ? 'checked' : ''} />
              记录并恢复每本世界书内条目的开关与触发模式（蓝/绿灯、向量化）
            </label>
          </div>`,
        buttons: [
          { text: '取消', className: 'wbm-btn-ghost', onClick: () => done(null) },
          {
            text: isUpdate ? '保存更新' : '保存预设',
            className: 'wbm-btn is-primary',
            onClick: async () => {
              const name = text($(`#${nameKey}`).val()).trim() || defaultName;
              const recordWorldbooks = $(`#${recordWbKey}`).prop('checked');
              const recordEntries = recordWorldbooks && $(`#${recordKey}`).prop('checked');
              const entryStates = recordEntries ? await collectWorldbookEntryStates(currentGlobal, state.names) : {};
              const snapshot = {
                id: isUpdate ? existing.id : uniqueId('cps'),
                name,
                connectionProfileName: targetConnName,
                recordWorldbooks,
                global: recordWorldbooks ? currentGlobal.slice() : [],
                entryStates,
                recordEntries,
                createdAt: isUpdate ? existing.createdAt : Date.now(),
                updatedAt: Date.now(),
              };
              const prefs = getPrefs();
              if (isUpdate) {
                const index = prefs.connectionSnapshots.findIndex(item => item.id === existing.id);
                if (index !== -1) prefs.connectionSnapshots[index] = snapshot;
              } else {
                prefs.connectionSnapshots.push(snapshot);
              }
              savePrefs();
              renderAll();
              notify(`${isUpdate ? '已更新' : '已保存'}连接预设：${name}`, 'success');
              done(snapshot);
            },
          },
        ],
        onOpen(api) {
          const syncRecordWrap = () => {
            const checked = api.$body.find(`#${recordWbKey}`).prop('checked');
            api.$body.find(`#${recordKey}_wrap`).toggleClass('wbm-hidden', !checked);
          };
          api.$body.find(`#${recordWbKey}`).on('change', syncRecordWrap);
          syncRecordWrap();
          setTimeout(() => {
            const $input = api.$body.find(`#${nameKey}`);
            $input.trigger('focus').trigger('select');
          }, 30);
        },
      });
      dialog.onClose = () => done(null);
    });
  }

  async function applyConnectionSnapshot(snapshotId) {
    const snapshot = getPrefs().connectionSnapshots.find(item => item.id === snapshotId);
    if (!snapshot) return;

    state.busy = true;
    state.busyText = `正在应用连接预设：${snapshot.name}…`;
    updateFooterStatus();
    try {
      const connName = text(snapshot.connectionProfileName).trim();
      let connNote = '';
      if (connName) {
        if (!isConnectionManagerAvailable()) {
          connNote = '；未启用 API 连接配置扩展';
        } else if (!hasConnectionProfileName(connName)) {
          connNote = `；连接配置「${connName}」已不存在`;
        } else {
          state.busyText = `正在切换连接配置：${connName}…`;
          updateFooterStatus();
          await switchConnectionProfile(connName);
        }
      }

      if (snapshot.recordWorldbooks !== false) {
        state.busyText = '正在应用全局世界书…';
        updateFooterStatus();
        try {
          await refreshWorldbookState();
        } catch (error) {
          console.warn('[快照管理器] 刷新世界书列表失败', error);
        }
        const { changedEntries, missing } = await applyWorldbookSnapshot(snapshot, state.names);
        await refreshWorldbookState();
        renderAll();
        const missingWbNote = missing.length ? `；${missing.length} 本世界书已不存在` : '';
        notify(
          `已应用连接预设：${snapshot.name}${snapshot.recordEntries ? `（更新 ${changedEntries} 条目状态）` : ''}${connNote}${missingWbNote}`,
          connNote ? 'warning' : 'success',
        );
      } else {
        renderAll();
        notify(`已应用连接预设：${snapshot.name}${connNote}`, connNote ? 'warning' : 'success');
      }
    } catch (error) {
      notify(`应用失败：${formatError(error)}`, 'error');
    } finally {
      state.busy = false;
      state.busyText = '';
      updateFooterStatus();
    }
  }

  async function updateConnectionSnapshot(snapshotId) {
    const snapshot = getPrefs().connectionSnapshots.find(item => item.id === snapshotId);
    if (!snapshot) return;
    await openConnectionSnapshotDialog(snapshot);
  }

  async function duplicateConnectionSnapshot(snapshotId) {
    const prefs = getPrefs();
    const snapshot = prefs.connectionSnapshots.find(item => item.id === snapshotId);
    if (!snapshot) return;
    const name = await inputDialog('复制连接预设', '新预设名称', `${snapshot.name} 副本`, { okText: '复制' });
    if (!name) return;
    prefs.connectionSnapshots.push({
      ...structuredClone(snapshot),
      id: uniqueId('cps'),
      name,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    });
    savePrefs();
    renderAll();
    notify(`已复制连接预设：${name}`, 'success');
  }

  async function deleteConnectionSnapshot(snapshotId) {
    const prefs = getPrefs();
    const snapshot = prefs.connectionSnapshots.find(item => item.id === snapshotId);
    if (!snapshot) return;
    const ok = await confirmDialog(
      '删除连接预设',
      `确定删除连接预设「${snapshot.name}」吗？（不会影响酒馆的 API 连接配置）`,
      { okText: '删除', danger: true },
    );
    if (!ok) return;
    prefs.connectionSnapshots = prefs.connectionSnapshots.filter(item => item.id !== snapshotId);
    savePrefs();
    renderAll();
    notify('连接预设已删除', 'success');
  }

  // ==================== 角色快照操作 ====================

  async function openCharacterSnapshotDialog(existing = null) {
    const isUpdate = Boolean(existing);
    const currentChar = getCurrentCharacterInfo();
    const targetCharName = currentChar ? currentChar.name : isUpdate ? text(existing.characterName).trim() : '';
    const targetCharAvatar = currentChar
      ? currentChar.avatar
      : isUpdate
        ? text(existing.characterAvatar).trim()
        : '';

    if (!targetCharName) {
      notify('当前未选中角色卡（或处于群聊中），请先打开一个角色聊天后再保存。', 'warning');
      return null;
    }

    try {
      await refreshWorldbookState();
    } catch (error) {
      console.warn('[快照管理器] 刷新世界书列表失败', error);
    }

    const currentGlobal = Array.from(state.globalNames).filter(name => state.names.includes(name));
    const connAvailable = isConnectionManagerAvailable();
    const currentConnName = connAvailable ? getCurrentConnectionProfileName() : '';
    const targetConnName = currentConnName || (isUpdate ? text(existing.connectionProfileName).trim() : '');
    const canRecordConn = Boolean(connAvailable && targetConnName);

    const nameKey = uniqueId('chs_name');
    const recordConnKey = uniqueId('chs_record_conn');
    const recordWbKey = uniqueId('chs_record_wb');
    const recordEntryKey = uniqueId('chs_record_entry');

    const defaultName = isUpdate ? existing.name : targetCharName;
    const defaultRecordConn = canRecordConn && (isUpdate ? Boolean(existing.recordConnection) : false);
    const defaultRecordWb = isUpdate ? Boolean(existing.recordWorldbooks) : false;
    const defaultRecordEntry = isUpdate ? existing.recordEntries !== false : true;

    const charHint = currentChar
      ? `角色卡「${escapeHtml(targetCharName)}」（不含角色卡绑定的世界书）`
      : `原记录的角色卡「${escapeHtml(targetCharName)}」（当前未在单人角色聊天中，保持不变）`;
    const connLabelHint = canRecordConn
      ? `同时记录当前 API 连接配置（${escapeHtml(targetConnName)}）`
      : connAvailable
        ? '同时记录当前 API 连接配置（当前未选中连接预设）'
        : '同时记录当前 API 连接配置（未启用 API 连接配置扩展）';

    return new Promise(resolve => {
      let settled = false;
      const done = value => {
        if (settled) return;
        settled = true;
        resolve(value);
      };

      const dialog = createDialog({
        title: isUpdate ? `更新角色快照：${existing.name}` : '保存角色快照',
        body: `
          <div class="wbm-field">
            <label for="${nameKey}">快照名称</label>
            <input type="text" class="wbm-input" id="${nameKey}" value="${escapeHtml(defaultName)}" placeholder="例如：角色日常、角色主线配置" />
          </div>
          <div class="wbm-help" style="margin-top:8px">
            将记录 ${charHint}，应用时自动切到该角色聊天。
          </div>
          <label class="wbm-check" style="margin-top:11px;${canRecordConn ? '' : 'opacity:0.55;'}">
            <input type="checkbox" id="${recordConnKey}" ${defaultRecordConn ? 'checked' : ''} ${canRecordConn ? '' : 'disabled'} />
            ${connLabelHint}
          </label>
          <label class="wbm-check" style="margin-top:10px">
            <input type="checkbox" id="${recordWbKey}" ${defaultRecordWb ? 'checked' : ''} />
            同时记录当前全局启用的世界书（${currentGlobal.length} 本）
          </label>
          <div class="wbm-help" style="margin-left:23px;margin-top:3px">
            ${currentGlobal.length ? escapeHtml(currentGlobal.join('、')) : '当前没有全局启用的世界书；不勾选则应用时不改动全局世界书。'}
          </div>
          <div id="${recordEntryKey}_wrap" style="margin-top:9px;margin-left:23px">
            <label class="wbm-check">
              <input type="checkbox" id="${recordEntryKey}" ${defaultRecordEntry ? 'checked' : ''} />
              记录并恢复每本世界书内条目的开关与触发模式（蓝/绿灯、向量化）
            </label>
          </div>`,
        buttons: [
          { text: '取消', className: 'wbm-btn-ghost', onClick: () => done(null) },
          {
            text: isUpdate ? '保存更新' : '保存快照',
            className: 'wbm-btn is-primary',
            onClick: async () => {
              const name = text($(`#${nameKey}`).val()).trim() || defaultName;
              const recordConnection = canRecordConn && Boolean($(`#${recordConnKey}`).prop('checked'));
              const recordWorldbooks = Boolean($(`#${recordWbKey}`).prop('checked'));
              const recordEntries = recordWorldbooks && Boolean($(`#${recordEntryKey}`).prop('checked'));
              const entryStates = recordEntries ? await collectWorldbookEntryStates(currentGlobal, state.names) : {};
              const snapshot = {
                id: isUpdate ? existing.id : uniqueId('chs'),
                name,
                characterName: targetCharName,
                characterAvatar: targetCharAvatar,
                recordConnection,
                connectionProfileName: recordConnection ? targetConnName : '',
                recordWorldbooks,
                global: recordWorldbooks ? currentGlobal.slice() : [],
                entryStates,
                recordEntries,
                createdAt: isUpdate ? existing.createdAt : Date.now(),
                updatedAt: Date.now(),
              };
              const prefs = getPrefs();
              if (isUpdate) {
                const index = prefs.characterSnapshots.findIndex(item => item.id === existing.id);
                if (index !== -1) prefs.characterSnapshots[index] = snapshot;
              } else {
                prefs.characterSnapshots.push(snapshot);
              }
              savePrefs();
              renderAll();
              notify(`${isUpdate ? '已更新' : '已保存'}角色快照：${name}`, 'success');
              done(snapshot);
            },
          },
        ],
        onOpen(api) {
          const syncRecordWrap = () => {
            const checked = api.$body.find(`#${recordWbKey}`).prop('checked');
            api.$body.find(`#${recordEntryKey}_wrap`).toggleClass('wbm-hidden', !checked);
          };
          api.$body.find(`#${recordWbKey}`).on('change', syncRecordWrap);
          syncRecordWrap();
          setTimeout(() => {
            const $input = api.$body.find(`#${nameKey}`);
            $input.trigger('focus').trigger('select');
          }, 30);
        },
      });
      dialog.onClose = () => done(null);
    });
  }

  async function applyCharacterSnapshot(snapshotId) {
    const snapshot = getPrefs().characterSnapshots.find(item => item.id === snapshotId);
    if (!snapshot) return;

    state.busy = true;
    state.busyText = `正在应用角色快照：${snapshot.name}…`;
    updateFooterStatus();
    try {
      const notes = [];
      let hasWarn = false;

      const charName = text(snapshot.characterName).trim();
      const charAvatar = text(snapshot.characterAvatar).trim();
      if (charName) {
        state.busyText = `正在切换角色卡：${charName}…`;
        updateFooterStatus();
        const charResult = await switchCharacter(charName, charAvatar);
        if (charResult === 'missing') {
          notes.push(`角色卡「${charName}」已不存在`);
          hasWarn = true;
        } else if (charResult === 'busy') {
          notes.push('当前正在生成中，未能切换角色卡');
          hasWarn = true;
        }
      }

      if (snapshot.recordConnection && text(snapshot.connectionProfileName).trim()) {
        const connName = text(snapshot.connectionProfileName).trim();
        if (!isConnectionManagerAvailable()) {
          notes.push('未启用 API 连接配置扩展');
          hasWarn = true;
        } else if (!hasConnectionProfileName(connName)) {
          notes.push(`连接配置「${connName}」已不存在`);
          hasWarn = true;
        } else {
          state.busyText = `正在切换连接配置：${connName}…`;
          updateFooterStatus();
          await switchConnectionProfile(connName);
        }
      }

      let entrySuffix = '';
      if (snapshot.recordWorldbooks) {
        state.busyText = '正在应用全局世界书…';
        updateFooterStatus();
        try {
          await refreshWorldbookState();
        } catch (error) {
          console.warn('[快照管理器] 刷新世界书列表失败', error);
        }
        const { changedEntries, missing } = await applyWorldbookSnapshot(snapshot, state.names);
        await refreshWorldbookState();
        if (snapshot.recordEntries) entrySuffix = `（更新 ${changedEntries} 条目状态）`;
        if (missing.length) notes.push(`${missing.length} 本世界书已不存在`);
      }

      renderAll();
      const extra = notes.length ? `；${notes.join('；')}` : '';
      notify(`已应用角色快照：${snapshot.name}${entrySuffix}${extra}`, hasWarn ? 'warning' : 'success');
    } catch (error) {
      notify(`应用失败：${formatError(error)}`, 'error');
    } finally {
      state.busy = false;
      state.busyText = '';
      updateFooterStatus();
    }
  }

  async function updateCharacterSnapshot(snapshotId) {
    const snapshot = getPrefs().characterSnapshots.find(item => item.id === snapshotId);
    if (!snapshot) return;
    await openCharacterSnapshotDialog(snapshot);
  }

  async function duplicateCharacterSnapshot(snapshotId) {
    const prefs = getPrefs();
    const snapshot = prefs.characterSnapshots.find(item => item.id === snapshotId);
    if (!snapshot) return;
    const name = await inputDialog('复制角色快照', '新快照名称', `${snapshot.name} 副本`, { okText: '复制' });
    if (!name) return;
    prefs.characterSnapshots.push({
      ...structuredClone(snapshot),
      id: uniqueId('chs'),
      name,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    });
    savePrefs();
    renderAll();
    notify(`已复制角色快照：${name}`, 'success');
  }

  async function deleteCharacterSnapshot(snapshotId) {
    const prefs = getPrefs();
    const snapshot = prefs.characterSnapshots.find(item => item.id === snapshotId);
    if (!snapshot) return;
    const ok = await confirmDialog(
      '删除角色快照',
      `确定删除角色快照「${snapshot.name}」吗？（不会影响角色卡本身与聊天记录）`,
      { okText: '删除', danger: true },
    );
    if (!ok) return;
    prefs.characterSnapshots = prefs.characterSnapshots.filter(item => item.id !== snapshotId);
    savePrefs();
    renderAll();
    notify('角色快照已删除', 'success');
  }

  // ==================== 备份：导出 / 导入 ====================

  function exportPresets() {
    try {
      const prefs = getPrefs();
      const backup = {
        type: PRESET_BACKUP_TYPE,
        version: 3,
        script: MODULE_TITLE,
        exportedAt: new Date().toISOString(),
        worldbookPresets: structuredClone(prefs.worldbookPresets),
        connectionSnapshots: structuredClone(prefs.connectionSnapshots),
        characterSnapshots: structuredClone(prefs.characterSnapshots),
      };
      downloadFile(`快照备份-${makeTimestamp()}.json`, JSON.stringify(backup, null, 2));
      notify(
        `已导出：全局世界书 ${backup.worldbookPresets.length} 个、连接预设 ${backup.connectionSnapshots.length} 个、角色快照 ${backup.characterSnapshots.length} 个`,
        'success',
      );
    } catch (error) {
      notify(formatError(error), 'error');
    }
  }

  function normalisePresetBackup(raw) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new Error('文件内容不是有效的预设备份');
    }
    const ensureId = item => (item && typeof item === 'object' ? { ...item, id: item.id || uniqueId('imported') } : null);
    const worldbookPresets = (Array.isArray(raw.worldbookPresets) ? raw.worldbookPresets : []).map(ensureId).filter(Boolean);
    const connectionSnapshots = (Array.isArray(raw.connectionSnapshots) ? raw.connectionSnapshots : [])
      .map(ensureId)
      .filter(Boolean);
    const characterSnapshots = (Array.isArray(raw.characterSnapshots) ? raw.characterSnapshots : [])
      .map(ensureId)
      .filter(Boolean);
    if (!worldbookPresets.length && !connectionSnapshots.length && !characterSnapshots.length) {
      throw new Error('文件里没有可导入的预设');
    }
    return { worldbookPresets, connectionSnapshots, characterSnapshots };
  }

  function mergePresets(current, incoming) {
    const map = new Map();
    for (const item of current) {
      if (item && item.id) map.set(item.id, item);
    }
    for (const item of incoming) {
      if (item && item.id) map.set(item.id, item);
    }
    return Array.from(map.values());
  }

  async function importPresetsFromFile(file) {
    if (!file) return;
    let raw;
    try {
      raw = JSON.parse(await file.text());
    } catch {
      notify('导入失败：文件不是有效的 JSON', 'error');
      return;
    }
    let backup;
    try {
      backup = normalisePresetBackup(raw);
    } catch (error) {
      notify(formatError(error), 'error');
      return;
    }

    const prefs = getPrefs();
    const currentWb = prefs.worldbookPresets;
    const currentConn = prefs.connectionSnapshots;
    const currentChar = prefs.characterSnapshots;
    const wbNew = backup.worldbookPresets.filter(item => !currentWb.some(existing => existing.id === item.id)).length;
    const connNew = backup.connectionSnapshots.filter(item => !currentConn.some(existing => existing.id === item.id)).length;
    const charNew = backup.characterSnapshots.filter(item => !currentChar.some(existing => existing.id === item.id)).length;
    const summary =
      `文件包含：全局世界书 ${backup.worldbookPresets.length} 个` +
      (backup.connectionSnapshots.length ? `，连接预设 ${backup.connectionSnapshots.length} 个` : '') +
      (backup.characterSnapshots.length ? `，角色快照 ${backup.characterSnapshots.length} 个` : '') +
      `。\n\n` +
      `合并导入：保留现有项，按 id 覆盖同名项（新增全局世界书 ${wbNew} 个、连接预设 ${connNew} 个、角色快照 ${charNew} 个）。\n` +
      `覆盖导入：清空当前预设库，只保留文件内容。`;
    const mode = await askImportMode(summary);
    if (mode === 'cancel') return;

    if (mode === 'replace') {
      prefs.worldbookPresets = backup.worldbookPresets;
      prefs.connectionSnapshots = backup.connectionSnapshots;
      prefs.characterSnapshots = backup.characterSnapshots;
    } else {
      prefs.worldbookPresets = mergePresets(currentWb, backup.worldbookPresets);
      prefs.connectionSnapshots = mergePresets(currentConn, backup.connectionSnapshots);
      prefs.characterSnapshots = mergePresets(currentChar, backup.characterSnapshots);
    }
    savePrefs();
    renderAll();
    notify(
      `导入完成：全局世界书 ${prefs.worldbookPresets.length} 个、连接预设 ${prefs.connectionSnapshots.length} 个、角色快照 ${prefs.characterSnapshots.length} 个`,
      'success',
    );
  }

  // ==================== 浮动窗口拖动与缩放 ====================

  function loadSavedWindowRect() {
    const saved = safeJsonParse(window.localStorage.getItem(WINDOW_STATE_KEY));
    if (!saved || typeof saved !== 'object') return null;
    const rect = {
      x: Number(saved.x),
      y: Number(saved.y),
      width: Number(saved.width),
      height: Number(saved.height),
    };
    return [rect.x, rect.y, rect.width, rect.height].every(Number.isFinite) ? rect : null;
  }

  function saveWindowRect(rect) {
    try {
      window.localStorage.setItem(WINDOW_STATE_KEY, JSON.stringify(rect));
    } catch {
      // ignore
    }
  }

  function getViewportSize() {
    return {
      width: window.innerWidth || 1024,
      height: window.innerHeight || 768,
    };
  }

  function clampWindowRect(rect) {
    const viewport = getViewportSize();
    const maxWidth = Math.max(1, viewport.width - WINDOW_GAP * 2);
    const maxHeight = Math.max(1, viewport.height - WINDOW_GAP * 2);
    const minWidth = Math.min(WINDOW_MIN_WIDTH, maxWidth);
    const minHeight = Math.min(WINDOW_MIN_HEIGHT, maxHeight);
    const width = Math.min(Math.max(rect.width, minWidth), maxWidth);
    const height = Math.min(Math.max(rect.height, minHeight), maxHeight);
    const maxX = Math.max(WINDOW_GAP, viewport.width - WINDOW_GAP - width);
    const maxY = Math.max(WINDOW_GAP, viewport.height - WINDOW_GAP - height);
    return {
      x: Math.min(Math.max(rect.x, WINDOW_GAP), maxX),
      y: Math.min(Math.max(rect.y, WINDOW_GAP), maxY),
      width,
      height,
    };
  }

  function defaultWindowRect() {
    const viewport = getViewportSize();
    const mobile = viewport.width <= 720;
    const maxWidth = Math.max(1, viewport.width - WINDOW_GAP * 2);
    const maxHeight = Math.max(1, viewport.height - WINDOW_GAP * 2);
    const width = mobile ? maxWidth : Math.min(720, maxWidth);
    const height = mobile
      ? Math.min(620, maxHeight)
      : Math.min(maxHeight, Math.max(520, Math.round(viewport.height * 0.82)));
    const x = mobile ? WINDOW_GAP : Math.max(WINDOW_GAP, viewport.width - width - 28);
    const y = mobile ? WINDOW_GAP : Math.max(WINDOW_GAP, Math.round((viewport.height - height) / 2));
    return clampWindowRect({ x, y, width, height });
  }

  function readWindowRect($window) {
    return {
      width: $window.outerWidth() || 420,
      height: $window.outerHeight() || 560,
      x: Number.parseFloat($window.css('left')) || WINDOW_GAP,
      y: Number.parseFloat($window.css('top')) || WINDOW_GAP,
    };
  }

  function applyWindowRect($window, rect) {
    const next = clampWindowRect(rect);
    $window.css({
      left: `${next.x}px`,
      top: `${next.y}px`,
      width: `${next.width}px`,
      height: `${next.height}px`,
    });
  }

  function enableWindowDrag($window) {
    const $titlebar = $window.find('.wbm-header');
    const $resize = $window.find('.wbm-resize');

    const begin = (event, mode) => {
      const native = event.originalEvent || event;
      if (!native.isPrimary || native.button !== 0) return;
      native.preventDefault();
      const pointerId = native.pointerId;
      const handle = mode === 'resize' ? $resize.get(0) : $titlebar.get(0);
      const startRect = readWindowRect($window);
      const startX = native.clientX;
      const startY = native.clientY;
      $window.addClass('is-window-dragging');

      const onMove = move => {
        if (move.pointerId !== pointerId) return;
        move.preventDefault();
        const dx = move.clientX - startX;
        const dy = move.clientY - startY;
        applyWindowRect(
          $window,
          mode === 'resize'
            ? { ...startRect, width: startRect.width + dx, height: startRect.height + dy }
            : { ...startRect, x: startRect.x + dx, y: startRect.y + dy },
        );
      };
      const onEnd = () => {
        document.removeEventListener('pointermove', onMove);
        document.removeEventListener('pointerup', onEnd);
        document.removeEventListener('pointercancel', onEnd);
        if (handle?.hasPointerCapture?.(pointerId)) {
          handle.releasePointerCapture(pointerId);
        }
        $window.removeClass('is-window-dragging');
        saveWindowRect(readWindowRect($window));
      };
      document.addEventListener('pointermove', onMove);
      document.addEventListener('pointerup', onEnd);
      document.addEventListener('pointercancel', onEnd);
      handle?.setPointerCapture?.(pointerId);
    };

    $titlebar.on('pointerdown', event => begin(event, 'move'));
    $resize.on('pointerdown', event => begin(event, 'resize'));
  }

  // ==================== 列表重命名与拖动排序 ====================

  function findPreset(collectionKey, presetId) {
    return (getPrefs()[collectionKey] || []).find(item => item.id === presetId) || null;
  }

  function persistPresetOrder($list, collectionKey) {
    const ids = $list
      .children('.wbm-preset-item')
      .map(function () {
        return $(this).attr('data-preset-id');
      })
      .get();
    const prefs = getPrefs();
    const current = prefs[collectionKey] || [];
    const map = new Map(current.map(item => [item.id, item]));
    const ordered = [];
    for (const id of ids) {
      const item = map.get(id);
      if (item) {
        ordered.push(item);
        map.delete(id);
      }
    }
    for (const item of map.values()) ordered.push(item);
    prefs[collectionKey] = ordered;
    savePrefs();
  }

  function startInlineRename($nameEl, collectionKey, presetId) {
    if ($nameEl.data('renaming')) return;
    const preset = findPreset(collectionKey, presetId);
    if (!preset) return;
    const original = text(preset.name);
    const $input = $('<input type="text" class="wbm-input wbm-preset-name-input" />').val(original);
    $nameEl.data('renaming', true).addClass('is-renaming').after($input);
    let settled = false;
    const finish = commit => {
      if (settled) return;
      settled = true;
      const next = text($input.val()).trim();
      $input.remove();
      $nameEl.removeClass('is-renaming').removeData('renaming');
      if (commit && next && next !== original) {
        preset.name = next;
        savePrefs();
        notify(`已重命名为：${next}`, 'success');
        if (collectionKey === 'connectionSnapshots') renderConnectionSnapshots();
        else if (collectionKey === 'characterSnapshots') renderCharacterSnapshots();
        else renderPresets();
      }
    };
    $input.on('keydown', event => {
      if (event.key === 'Enter') {
        event.preventDefault();
        finish(true);
      } else if (event.key === 'Escape') {
        event.preventDefault();
        finish(false);
      }
    });
    $input.on('blur', () => finish(true));
    setTimeout(() => {
      $input.trigger('focus').trigger('select');
    }, 20);
  }

  function setupPresetListInteractions($list, collectionKey) {
    $list.on('dblclick', '.wbm-preset-name', function () {
      const $item = $(this).closest('.wbm-preset-item');
      startInlineRename($(this), collectionKey, $item.attr('data-preset-id'));
    });

    $list.on('pointerdown', '.wbm-preset-handle', function (event) {
      const native = event.originalEvent || event;
      if (!native.isPrimary || native.button !== 0) return;
      native.preventDefault();
      const pointerId = native.pointerId;
      const handleEl = this;
      const $item = $(this).closest('.wbm-preset-item');
      const itemEl = $item.get(0);
      const startY = native.clientY;
      let anchorTop = 0;
      let lastClientY = startY;
      let dragging = false;

      const updateDraggedTransform = () => {
        const dy = lastClientY - startY;
        const currentTop = itemEl.offsetTop;
        const shiftY = dy - (currentTop - anchorTop);
        itemEl.style.transform = `translate3d(0, ${shiftY}px, 0) scale(1.015)`;
      };

      const animateSiblings = (beforeTops, excludeEl) => {
        const children = $list.children('.wbm-preset-item').toArray();
        for (const el of children) {
          if (el === excludeEl) continue;
          const prevTop = beforeTops.get(el);
          if (prevTop === undefined) continue;
          const newTop = el.offsetTop;
          const deltaY = prevTop - newTop;
          if (Math.abs(deltaY) < 1) continue;
          el.style.transition = 'none';
          el.style.transform = `translate3d(0, ${deltaY}px, 0)`;
          void el.offsetHeight;
          el.style.transition = 'transform 220ms cubic-bezier(0.22, 1, 0.36, 1)';
          el.style.transform = '';
        }
      };

      const onMove = move => {
        if (move.pointerId !== pointerId) return;
        lastClientY = move.clientY;
        if (!dragging) {
          if (Math.abs(move.clientY - startY) < 4) return;
          dragging = true;
          anchorTop = itemEl.offsetTop;
          $item.removeClass('is-settling').addClass('is-dragging');
        }
        move.preventDefault();

        const siblings = $list.children('.wbm-preset-item').toArray();
        const draggedRect = itemEl.getBoundingClientRect();
        const draggedCenterY = draggedRect.top + draggedRect.height / 2;

        let targetEl = null;
        let insertBefore = true;
        for (const el of siblings) {
          if (el === itemEl) continue;
          const rect = el.getBoundingClientRect();
          const centerY = rect.top + rect.height / 2;
          if (draggedCenterY < centerY) {
            targetEl = el;
            insertBefore = true;
            break;
          }
          targetEl = el;
          insertBefore = false;
        }

        const shouldMove =
          targetEl &&
          ((insertBefore && itemEl.nextElementSibling !== targetEl) ||
            (!insertBefore && itemEl.previousElementSibling !== targetEl));

        if (shouldMove) {
          const beforeTops = new Map();
          for (const el of siblings) {
            if (el !== itemEl) beforeTops.set(el, el.offsetTop);
          }
          if (insertBefore) $item.insertBefore(targetEl);
          else $item.insertAfter(targetEl);
          animateSiblings(beforeTops, itemEl);
        }

        updateDraggedTransform();
      };

      const onEnd = endEvent => {
        if (endEvent && endEvent.pointerId !== undefined && endEvent.pointerId !== pointerId) return;
        document.removeEventListener('pointermove', onMove);
        document.removeEventListener('pointerup', onEnd);
        document.removeEventListener('pointercancel', onEnd);
        if (handleEl?.hasPointerCapture?.(pointerId)) {
          handleEl.releasePointerCapture(pointerId);
        }
        if (!dragging) return;
        $item.removeClass('is-dragging').addClass('is-settling');
        itemEl.style.transform = '';
        setTimeout(() => {
          $item.removeClass('is-settling');
          $list.children('.wbm-preset-item').each(function () {
            this.style.transition = '';
            this.style.transform = '';
          });
        }, 230);
        persistPresetOrder($list, collectionKey);
      };

      document.addEventListener('pointermove', onMove);
      document.addEventListener('pointerup', onEnd);
      document.addEventListener('pointercancel', onEnd);
      handleEl?.setPointerCapture?.(pointerId);
    });
  }

  // ==================== DOM 构建与渲染 ====================

  const onWindowResize = debounce(() => {
    if (!state.$overlay || !state.opened) return;
    applyWindowRect(state.$overlay, readWindowRect(state.$overlay));
    saveWindowRect(readWindowRect(state.$overlay));
  }, 150);

  function buildManagerDom() {
    if (state.domReady) return;

    const html = `
      <header class="wbm-header">
        <div class="wbm-brand">
          <div class="wbm-brand-icon"><i class="fa-solid fa-book-atlas"></i></div>
          <div>
            <h2>${escapeHtml(MODULE_TITLE)}</h2>
            <p id="wbm_stats">正在读取世界书状态…</p>
          </div>
        </div>
        <div class="wbm-header-spacer"></div>
        <div class="wbm-header-actions">
          <button type="button" class="wbm-btn" id="wbm_export_presets" title="把全部预设导出为备份文件"><i class="fa-solid fa-file-export"></i><span class="wbm-btn-label"> 导出</span></button>
          <button type="button" class="wbm-btn" id="wbm_import_presets" title="从备份文件导入预设"><i class="fa-solid fa-file-import"></i><span class="wbm-btn-label"> 导入</span></button>
          <button type="button" class="wbm-icon-btn" id="wbm_close" title="关闭"><i class="fa-solid fa-xmark"></i></button>
          <input type="file" id="wbm_import_file" class="wbm-hidden" accept=".json,application/json" />
        </div>
      </header>

      <div class="wbm-tabs" role="tablist">
        <button type="button" class="wbm-tab" data-wbm-tab="worldbooks" role="tab">
          <i class="fa-solid fa-book-bookmark"></i>
          <span>全局世界书</span>
          <span class="wbm-tab-count" id="wbm_tab_count_worldbooks">0</span>
        </button>
        <button type="button" class="wbm-tab" data-wbm-tab="connections" role="tab">
          <i class="fa-solid fa-plug"></i>
          <span>连接预设</span>
          <span class="wbm-tab-count" id="wbm_tab_count_connections">0</span>
        </button>
        <button type="button" class="wbm-tab" data-wbm-tab="characters" role="tab">
          <i class="fa-solid fa-user"></i>
          <span>角色快照</span>
          <span class="wbm-tab-count" id="wbm_tab_count_characters">0</span>
        </button>
      </div>

      <div class="wbm-right-panels">
        <section id="wbm_panel_presets">
          <div class="wbm-section-head">
            <div>
              <h3 class="wbm-section-title">全局世界书</h3>
              <div class="wbm-section-hint">
                快速切换全局启用的世界书组合；可选记录每本世界书内条目的开关与触发模式（蓝/绿灯、向量化）。
              </div>
            </div>
            <button type="button" class="wbm-btn is-primary" id="wbm_wbp_save"><i class="fa-solid fa-plus"></i> 保存当前</button>
          </div>
          <div class="wbm-preset-list" id="wbm_worldbook_preset_list"></div>
        </section>

        <section id="wbm_panel_connections" class="wbm-hidden">
          <div class="wbm-section-head">
            <div>
              <h3 class="wbm-section-title">连接预设</h3>
              <div class="wbm-section-hint">
                记录当前选中的 API 连接配置名称（可选附带全局世界书组合与条目状态），一键切换；连接配置本身由酒馆「API 连接配置」维护。
              </div>
            </div>
            <button type="button" class="wbm-btn is-primary" id="wbm_cp_save"><i class="fa-solid fa-plus"></i> 保存当前</button>
          </div>
          <div class="wbm-preset-list" id="wbm_connection_preset_list"></div>
        </section>

        <section id="wbm_panel_characters" class="wbm-hidden">
          <div class="wbm-section-head">
            <div>
              <h3 class="wbm-section-title">角色快照</h3>
              <div class="wbm-section-hint">
                记录当前角色卡名称（不记录角色自身绑定的世界书），可选附带连接预设与全局世界书，应用时自动切换至该角色聊天。
              </div>
            </div>
            <button type="button" class="wbm-btn is-primary" id="wbm_char_save"><i class="fa-solid fa-plus"></i> 保存当前</button>
          </div>
          <div class="wbm-preset-list" id="wbm_character_preset_list"></div>
        </section>
      </div>

      <footer class="wbm-footer">
        <span><span class="wbm-status-dot"></span><span id="wbm_status">就绪</span></span>
        <span class="wbm-footer-right">${escapeHtml(DISPLAY_NAME)} · v${escapeHtml(VERSION)}</span>
      </footer>

      <div class="wbm-resize" title="调整大小"></div>`;

    const $overlay = $('<section id="wbm_overlay"></section>').html(html).appendTo(document.body);
    // 阻止 mousedown/touchstart 冒泡到 <html>，避免触发 SillyTavern 的“点击外部自动收起顶栏抽屉”
    $overlay.on('mousedown touchstart', event => event.stopPropagation());
    state.$overlay = $overlay;
    state.domReady = true;

    applyWindowRect($overlay, loadSavedWindowRect() || defaultWindowRect());
    enableWindowDrag($overlay);
    $(window).on('resize.wbm_window', onWindowResize);

    setupPresetListInteractions($overlay.find('#wbm_worldbook_preset_list'), 'worldbookPresets');
    setupPresetListInteractions($overlay.find('#wbm_connection_preset_list'), 'connectionSnapshots');
    setupPresetListInteractions($overlay.find('#wbm_character_preset_list'), 'characterSnapshots');

    $overlay.find('.wbm-header-actions').on('pointerdown', event => event.stopPropagation());
    $overlay.find('[data-wbm-tab]').on('click', function () {
      const tab = $(this).attr('data-wbm-tab');
      if (tab !== 'connections' && tab !== 'worldbooks' && tab !== 'characters') return;
      getPrefs().activeTab = tab;
      savePrefs();
      renderTabs();
    });
    $overlay.find('#wbm_close').on('click', close);
    $overlay.find('#wbm_wbp_save').on('click', () => openWorldbookPresetDialog(null));
    $overlay.find('#wbm_cp_save').on('click', () => openConnectionSnapshotDialog(null));
    $overlay.find('#wbm_char_save').on('click', () => openCharacterSnapshotDialog(null));
    $overlay.find('#wbm_export_presets').on('click', exportPresets);
    $overlay.find('#wbm_import_presets').on('click', () => $overlay.find('#wbm_import_file').trigger('click'));
    $overlay.find('#wbm_import_file').on('change', async function () {
      const file = this.files && this.files[0];
      this.value = '';
      await importPresetsFromFile(file);
    });
  }

  function renderTabs() {
    if (!state.$overlay) return;
    const prefs = getPrefs();
    const activeTab =
      prefs.activeTab === 'connections' || prefs.activeTab === 'characters' ? prefs.activeTab : 'worldbooks';
    state.$overlay.find('#wbm_tab_count_worldbooks').text(String(prefs.worldbookPresets.length));
    state.$overlay.find('#wbm_tab_count_connections').text(String(prefs.connectionSnapshots.length));
    state.$overlay.find('#wbm_tab_count_characters').text(String(prefs.characterSnapshots.length));
    state.$overlay.find('[data-wbm-tab]').each(function () {
      const isCurrent = $(this).attr('data-wbm-tab') === activeTab;
      $(this).toggleClass('is-active', isCurrent).attr('aria-selected', isCurrent ? 'true' : 'false');
    });
    state.$overlay.find('#wbm_panel_presets').toggleClass('wbm-hidden', activeTab !== 'worldbooks');
    state.$overlay.find('#wbm_panel_connections').toggleClass('wbm-hidden', activeTab !== 'connections');
    state.$overlay.find('#wbm_panel_characters').toggleClass('wbm-hidden', activeTab !== 'characters');
  }

  function renderStats() {
    if (!state.$overlay) return;
    const wbCount = state.names.length;
    const globalCount = state.globalNames.size;
    const currentConn = getCurrentConnectionProfileName();
    const currentChar = getCurrentCharacterInfo();
    const connPart = currentConn ? ` · 当前连接：${currentConn}` : '';
    const charPart = currentChar ? ` · 当前角色：${currentChar.name}` : '';
    state.$overlay.find('#wbm_stats').text(`${wbCount} 本世界书 · 全局启用 ${globalCount} 本${connPart}${charPart}`);
  }

  function renderPresets() {
    if (!state.$overlay) return;
    const worldbookPresets = getPrefs().worldbookPresets;
    state.$overlay.find('#wbm_tab_count_worldbooks').text(String(worldbookPresets.length));

    const html = worldbookPresets.length
      ? worldbookPresets
          .map(
            preset => `
              <div class="wbm-preset-item" data-worldbook-preset="${escapeHtml(preset.id)}" data-preset-id="${escapeHtml(preset.id)}">
                <span class="wbm-preset-handle" title="按住拖动排序"><i class="fa-solid fa-grip-vertical"></i></span>
                <div class="wbm-preset-main">
                  <div class="wbm-preset-name" data-preset-name title="双击重命名">${escapeHtml(preset.name)}</div>
                  <div class="wbm-preset-meta">${describeWorldbookPresetBadges(preset)}</div>
                </div>
                <div class="wbm-preset-actions">
                  <button type="button" class="wbm-icon-btn" data-wbp-preset-action="apply" data-preset-id="${escapeHtml(preset.id)}" title="一键应用此世界书预设"><i class="fa-solid fa-play"></i></button>
                  <button type="button" class="wbm-icon-btn" data-wbp-preset-action="update" data-preset-id="${escapeHtml(preset.id)}" title="用当前状态更新此预设"><i class="fa-solid fa-rotate"></i></button>
                  <button type="button" class="wbm-icon-btn" data-wbp-preset-action="copy" data-preset-id="${escapeHtml(preset.id)}" title="复制预设"><i class="fa-solid fa-clone"></i></button>
                  <button type="button" class="wbm-icon-btn" data-wbp-preset-action="delete" data-preset-id="${escapeHtml(preset.id)}" title="删除预设"><i class="fa-solid fa-trash-can"></i></button>
                </div>
              </div>`,
          )
          .join('')
      : `<div class="wbm-empty"><i class="fa-solid fa-book-bookmark"></i><span>暂无全局世界书预设，点击右上角「保存当前」创建</span></div>`;

    const $list = state.$overlay.find('#wbm_worldbook_preset_list');
    $list.html(html);
    $list
      .find('[data-wbp-preset-action]')
      .off('click')
      .on('click', function () {
        if (state.busy) return;
        const action = $(this).data('wbp-preset-action');
        const id = $(this).data('preset-id');
        if (action === 'apply') applyWorldbookPreset(id);
        else if (action === 'update') updateWorldbookPreset(id);
        else if (action === 'copy') duplicateWorldbookPreset(id);
        else if (action === 'delete') deleteWorldbookPreset(id);
      });
  }

  function renderConnectionSnapshots() {
    if (!state.$overlay) return;
    const $list = state.$overlay.find('#wbm_connection_preset_list');
    const available = isConnectionManagerAvailable();
    state.$overlay.find('#wbm_cp_save').prop('disabled', !available);

    if (!available) {
      $list.html(
        `<div class="wbm-empty"><i class="fa-solid fa-plug-circle-exclamation"></i><span>未启用 SillyTavern 内置「API 连接配置 (Connection Manager)」扩展，请先在酒馆扩展中启用</span></div>`,
      );
      return;
    }

    const snapshots = getPrefs().connectionSnapshots;
    state.$overlay.find('#wbm_tab_count_connections').text(String(snapshots.length));

    const html = snapshots.length
      ? snapshots
          .map(
            snapshot => `
              <div class="wbm-preset-item" data-connection-snapshot="${escapeHtml(snapshot.id)}" data-preset-id="${escapeHtml(snapshot.id)}">
                <span class="wbm-preset-handle" title="按住拖动排序"><i class="fa-solid fa-grip-vertical"></i></span>
                <div class="wbm-preset-main">
                  <div class="wbm-preset-name" data-preset-name title="双击重命名">${escapeHtml(snapshot.name)}</div>
                  <div class="wbm-preset-meta">${describeConnectionSnapshotBadges(snapshot)}</div>
                </div>
                <div class="wbm-preset-actions">
                  <button type="button" class="wbm-icon-btn" data-cp-action="apply" data-preset-id="${escapeHtml(snapshot.id)}" title="一键应用此连接预设"><i class="fa-solid fa-play"></i></button>
                  <button type="button" class="wbm-icon-btn" data-cp-action="update" data-preset-id="${escapeHtml(snapshot.id)}" title="用当前状态更新此连接预设"><i class="fa-solid fa-rotate"></i></button>
                  <button type="button" class="wbm-icon-btn" data-cp-action="copy" data-preset-id="${escapeHtml(snapshot.id)}" title="复制预设"><i class="fa-solid fa-clone"></i></button>
                  <button type="button" class="wbm-icon-btn" data-cp-action="delete" data-preset-id="${escapeHtml(snapshot.id)}" title="删除预设"><i class="fa-solid fa-trash-can"></i></button>
                </div>
              </div>`,
          )
          .join('')
      : `<div class="wbm-empty"><i class="fa-solid fa-plug"></i><span>暂无连接预设，先在酒馆选择 API 连接配置后点击「保存当前」</span></div>`;

    $list.html(html);
    $list
      .find('[data-cp-action]')
      .off('click')
      .on('click', function () {
        if (state.busy) return;
        const action = $(this).data('cp-action');
        const id = $(this).data('preset-id');
        if (action === 'apply') applyConnectionSnapshot(id);
        else if (action === 'update') updateConnectionSnapshot(id);
        else if (action === 'copy') duplicateConnectionSnapshot(id);
        else if (action === 'delete') deleteConnectionSnapshot(id);
      });
  }

  function renderCharacterSnapshots() {
    if (!state.$overlay) return;
    const $list = state.$overlay.find('#wbm_character_preset_list');
    const snapshots = getPrefs().characterSnapshots;
    state.$overlay.find('#wbm_tab_count_characters').text(String(snapshots.length));

    const html = snapshots.length
      ? snapshots
          .map(
            snapshot => `
              <div class="wbm-preset-item" data-character-snapshot="${escapeHtml(snapshot.id)}" data-preset-id="${escapeHtml(snapshot.id)}">
                <span class="wbm-preset-handle" title="按住拖动排序"><i class="fa-solid fa-grip-vertical"></i></span>
                <div class="wbm-preset-main">
                  <div class="wbm-preset-name" data-preset-name title="双击重命名">${escapeHtml(snapshot.name)}</div>
                  <div class="wbm-preset-meta">${describeCharacterSnapshotBadges(snapshot)}</div>
                </div>
                <div class="wbm-preset-actions">
                  <button type="button" class="wbm-icon-btn" data-char-action="apply" data-preset-id="${escapeHtml(snapshot.id)}" title="一键应用并切到该角色聊天"><i class="fa-solid fa-play"></i></button>
                  <button type="button" class="wbm-icon-btn" data-char-action="update" data-preset-id="${escapeHtml(snapshot.id)}" title="用当前状态更新此角色快照"><i class="fa-solid fa-rotate"></i></button>
                  <button type="button" class="wbm-icon-btn" data-char-action="copy" data-preset-id="${escapeHtml(snapshot.id)}" title="复制快照"><i class="fa-solid fa-clone"></i></button>
                  <button type="button" class="wbm-icon-btn" data-char-action="delete" data-preset-id="${escapeHtml(snapshot.id)}" title="删除快照"><i class="fa-solid fa-trash-can"></i></button>
                </div>
              </div>`,
          )
          .join('')
      : `<div class="wbm-empty"><i class="fa-solid fa-user"></i><span>暂无角色快照，打开任意角色聊天后点击右上角「保存当前」</span></div>`;

    $list.html(html);
    $list
      .find('[data-char-action]')
      .off('click')
      .on('click', function () {
        if (state.busy) return;
        const action = $(this).data('char-action');
        const id = $(this).data('preset-id');
        if (action === 'apply') applyCharacterSnapshot(id);
        else if (action === 'update') updateCharacterSnapshot(id);
        else if (action === 'copy') duplicateCharacterSnapshot(id);
        else if (action === 'delete') deleteCharacterSnapshot(id);
      });
  }

  function updateFooterStatus() {
    if (!state.$overlay) return;
    state.$overlay.find('#wbm_status').text(state.busy ? state.busyText || '操作中…' : '就绪');
  }

  function renderAll() {
    if (!state.domReady || !state.opened) return;
    if (!state.$overlay || !document.body.contains(state.$overlay.get(0))) return;
    renderStats();
    renderTabs();
    renderPresets();
    renderConnectionSnapshots();
    renderCharacterSnapshots();
    updateFooterStatus();
  }

  // ==================== 生命周期控制 ====================

  async function open() {
    buildManagerDom();
    state.opened = true;
    state.$overlay.addClass('wbm-visible');
    $('body').addClass('wbm-opened');
    try {
      await refreshWorldbookState();
      renderAll();
    } catch (error) {
      console.error('[快照管理器] 初始化失败', error);
      notify(formatError(error), 'error');
      renderAll();
    }
  }

  function close() {
    if (!state.$overlay) return;
    state.opened = false;
    state.$overlay.removeClass('wbm-visible');
    $('body').removeClass('wbm-opened');
  }

  function toggle() {
    if (state.opened) close();
    else open();
  }

  const syncWorldbookSummary = debounce(() => {
    if (!state.opened || !state.domReady) return;
    refreshWorldbookState().then(renderStats).catch(() => undefined);
  }, 120);

  const syncConnectionProfiles = debounce(() => {
    if (!state.opened || !state.domReady) return;
    renderStats();
    renderConnectionSnapshots();
    renderCharacterSnapshots();
  }, 100);

  const syncCharacters = debounce(() => {
    if (!state.opened || !state.domReady) return;
    renderStats();
    renderCharacterSnapshots();
  }, 100);

  function destroy() {
    onWindowResize.cancel();
    syncWorldbookSummary.cancel();
    syncConnectionProfiles.cancel();
    syncCharacters.cancel();
    $(window).off('.wbm_window');
    closeAllDialogs();
    if (state.$overlay) {
      state.$overlay.remove();
      state.$overlay = null;
      state.domReady = false;
    }
    state.opened = false;
    $('body').removeClass('wbm-opened');
  }

  return {
    open,
    close,
    toggle,
    destroy,
    syncWorldbookSummary,
    syncConnectionProfiles,
    syncCharacters,
  };
}
