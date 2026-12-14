/**
 * 快照管理器 (Snapshot Manager)
 *
 * 全局世界书预设 + API 连接预设快照管理：
 * - 保存与一键切换全局世界书组合，可选记录每本世界书内条目的开关与触发模式（蓝/绿灯、向量化）。
 * - 复用 SillyTavern 内置「API 连接配置 (Connection Manager)」，记录连接名并可选绑定世界书组合一键切换。
 * - 浮动可拖动/缩放窗口，支持拖拽排序、双击重命名与 JSON 备份导入导出（兼容旧版酒馆助手脚本备份）。
 */
import { createSnapshotManagerUI } from './ui.js';

let uiController = null;
let currentCtx = null;

function formatSettingsSummary(settings) {
  const wbCount = Array.isArray(settings?.worldbookPresets) ? settings.worldbookPresets.length : 0;
  const cpCount = Array.isArray(settings?.connectionSnapshots) ? settings.connectionSnapshots.length : 0;
  const chCount = Array.isArray(settings?.characterSnapshots) ? settings.characterSnapshots.length : 0;
  return `已保存：全局世界书 ${wbCount} 个 · 连接预设 ${cpCount} 个 · 角色快照 ${chCount} 个`;
}

export default {
  id: 'snapshot-manager',
  name: '快照管理器',
  description: '全局世界书预设、API 连接预设与角色快照管理，支持条目开关、触发灯记录、切角色聊天与导入导出。',
  defaultSettings: {
    enabled: true,
    showQrButton: true,
    worldbookPresets: [],
    connectionSnapshots: [],
    characterSnapshots: [],
    activeTab: 'worldbooks',
  },

  service: {
    open: () => uiController?.open(),
    close: () => uiController?.close(),
    toggle: () => uiController?.toggle(),
  },

  entries: [
    {
      id: 'wbm_menu_item',
      slot: 'wand',
      label: '快照管理器',
      icon: 'fa-solid fa-book-atlas',
      extraClass: 'wbm-menu-item',
      onClick: () => uiController?.toggle(),
    },
    {
      id: 'wbm_qr_button',
      slot: 'qr',
      label: '快照管理器',
      when: s => s.showQrButton !== false,
      onClick: () => uiController?.toggle(),
    },
  ],

  settingsSchema: [
    {
      type: 'switch',
      key: 'showQrButton',
      title: '在快捷回复栏显示入口',
      defaultValue: true,
    },
    {
      type: 'meta',
      text: s => formatSettingsSummary(s),
    },
  ],

  enable(ctx) {
    currentCtx = ctx;

    uiController = createSnapshotManagerUI(ctx, {
      onDataChanged: () => currentCtx?.refreshSettings(),
    });
    currentCtx.refreshSettings();

    ctx.onCleanup(
      ctx.st.onMany(['WORLDINFO_SETTINGS_UPDATED', 'WORLDINFO_UPDATED'], () => uiController?.syncWorldbookSummary()),
    );
    ctx.onCleanup(
      ctx.st.onMany(
        [
          'CONNECTION_PROFILE_LOADED',
          'CONNECTION_PROFILE_CREATED',
          'CONNECTION_PROFILE_UPDATED',
          'CONNECTION_PROFILE_DELETED',
        ],
        () => uiController?.syncConnectionProfiles(),
      ),
    );
    ctx.onCleanup(
      ctx.st.onMany(['CHAT_CHANGED', 'CHARACTER_EDITED', 'CHARACTER_DELETED', 'CHARACTER_RENAMED'], () =>
        uiController?.syncCharacters(),
      ),
    );

    $('#world_info')
      .off('change.wbm_sync')
      .on('change.wbm_sync', () => uiController?.syncWorldbookSummary());
    ctx.onCleanup(() => $('#world_info').off('change.wbm_sync'));
  },

  disable() {
    if (uiController) {
      uiController.destroy();
      uiController = null;
    }
  },
};
