/**
 * 快照管理器 (Snapshot Manager)
 *
 * 全局世界书预设 + API 连接预设快照管理：
 * - 保存与一键切换全局世界书组合，可选记录每本世界书内条目的开关与触发模式（蓝/绿灯、向量化）。
 * - 复用 SillyTavern 内置「API 连接配置 (Connection Manager)」，记录连接名并可选绑定世界书组合一键切换。
 * - 浮动可拖动/缩放窗口，支持拖拽排序、双击重命名与 JSON 备份导入导出（兼容旧版酒馆助手脚本备份）。
 */
import { createSnapshotManagerUI } from './ui.js';
import { createQrButtonController } from './qr-button.js';

const STYLE_URL = new URL('./style.css', import.meta.url).href;
const LEGACY_LOCAL_KEY = 'wbm.settings.v1';
const MENU_ITEM_ID = 'wbm_menu_item';

let uiController = null;
let qrController = null;
let settingsSummaryEl = null;
let currentCtx = null;

function updateSettingsSummary() {
  if (!settingsSummaryEl || !currentCtx) return;
  const wbCount = Array.isArray(currentCtx.settings.worldbookPresets) ? currentCtx.settings.worldbookPresets.length : 0;
  const cpCount = Array.isArray(currentCtx.settings.connectionSnapshots)
    ? currentCtx.settings.connectionSnapshots.length
    : 0;
  const chCount = Array.isArray(currentCtx.settings.characterSnapshots)
    ? currentCtx.settings.characterSnapshots.length
    : 0;
  settingsSummaryEl.textContent = `已保存：全局世界书 ${wbCount} 个 · 连接预设 ${cpCount} 个 · 角色快照 ${chCount} 个`;
}

/**
 * 首次启用时，若当前原生设置尚无任何预设，自动从旧版脚本的 localStorage 迁移一次。
 */
function migrateLegacyLocalStorageIfNeeded(ctx) {
  const s = ctx.settings;
  if (s._migratedLegacyLocal) return;
  const hasExisting =
    (Array.isArray(s.worldbookPresets) && s.worldbookPresets.length > 0) ||
    (Array.isArray(s.connectionSnapshots) && s.connectionSnapshots.length > 0);
  if (hasExisting) {
    s._migratedLegacyLocal = true;
    ctx.saveSettings();
    return;
  }

  try {
    const raw = window.localStorage.getItem(LEGACY_LOCAL_KEY);
    if (!raw) return;
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return;
    const wb = Array.isArray(parsed.worldbookPresets) ? parsed.worldbookPresets : [];
    const cp = Array.isArray(parsed.connectionSnapshots) ? parsed.connectionSnapshots : [];
    if (wb.length > 0 || cp.length > 0) {
      s.worldbookPresets = structuredClone(wb);
      s.connectionSnapshots = structuredClone(cp);
      if (parsed.activeTab === 'connections' || parsed.activeTab === 'worldbooks') {
        s.activeTab = parsed.activeTab;
      }
      s._migratedLegacyLocal = true;
      ctx.saveSettings();
      console.log(`[快照管理器] 已从旧版 localStorage 迁移 ${wb.length} 个世界书预设、${cp.length} 个连接预设`);
    }
  } catch (error) {
    console.warn('[快照管理器] 迁移旧版 localStorage 失败', error);
  }
}

function mountExtensionsMenuEntry(onClick) {
  const $menu = $('#extensionsMenu');
  if (!$menu.length || $(`#${MENU_ITEM_ID}`).length) return;
  const $item = $(`
    <div id="${MENU_ITEM_ID}" class="list-group-item flex-container flexGap5 interactable wbm-menu-item" title="快照管理器">
      <i class="fa-solid fa-book-atlas"></i>
      <span>快照管理器</span>
    </div>`);
  $item.on('click', () => {
    $menu.fadeOut(150);
    onClick();
  });
  $menu.append($item);
}

function unmountExtensionsMenuEntry() {
  $(`#${MENU_ITEM_ID}`).remove();
}

export default {
  id: 'snapshot-manager',
  name: '快照管理器',
  description: '全局世界书预设、API 连接预设与角色快照管理（支持条目开关/触发灯记录、切角色聊天、导入导出）。',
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

  renderSettings(container, ctx) {
    currentCtx = ctx;
    const showQr = ctx.settings.showQrButton !== false;
    container.innerHTML = `
      <div class="wbm-settings-box">
        <div class="wbm-settings-row">
          <button type="button" id="wbm_settings_open" class="wbm-settings-open-btn">
            <i class="fa-solid fa-book-atlas"></i>
            <span>打开快照管理器</span>
          </button>
          <span class="wbm-settings-summary" id="wbm_settings_summary"></span>
        </div>
        <label class="wbm-settings-check">
          <input type="checkbox" id="wbm_settings_qr" ${showQr ? 'checked' : ''} />
          <span>在快捷回复栏 (QR) 显示入口按钮</span>
        </label>
      </div>
    `;
    settingsSummaryEl = container.querySelector('#wbm_settings_summary');
    updateSettingsSummary();

    container.querySelector('#wbm_settings_open')?.addEventListener('click', () => {
      if (!uiController) {
        toastr.warning('请先勾选启用「快照管理器」模块', '快照管理器');
        return;
      }
      uiController.toggle();
    });

    container.querySelector('#wbm_settings_qr')?.addEventListener('change', event => {
      const checked = Boolean(event.target.checked);
      ctx.settings.showQrButton = checked;
      ctx.saveSettings();
      qrController?.setVisible(checked);
    });
  },

  enable(ctx) {
    currentCtx = ctx;
    migrateLegacyLocalStorageIfNeeded(ctx);
    ctx.loadStyle(STYLE_URL);

    uiController = createSnapshotManagerUI(ctx, {
      onDataChanged: updateSettingsSummary,
    });
    updateSettingsSummary();

    qrController = createQrButtonController(ctx, () => uiController?.toggle());
    if (ctx.settings.showQrButton !== false) {
      qrController.mount();
    }
    ctx.onCleanup(() => {
      qrController?.unmount();
      qrController = null;
    });

    mountExtensionsMenuEntry(() => uiController?.toggle());
    ctx.onCleanup(unmountExtensionsMenuEntry);

    const stCtx = ctx.st.getContext();
    const ev = stCtx.eventTypes || {};

    if (ev.WORLDINFO_SETTINGS_UPDATED) {
      ctx.onCleanup(ctx.st.on(ev.WORLDINFO_SETTINGS_UPDATED, () => uiController?.syncWorldbookSummary()));
    }
    if (ev.WORLDINFO_UPDATED) {
      ctx.onCleanup(ctx.st.on(ev.WORLDINFO_UPDATED, () => uiController?.syncWorldbookSummary()));
    }
    for (const evName of [
      ev.CONNECTION_PROFILE_LOADED,
      ev.CONNECTION_PROFILE_CREATED,
      ev.CONNECTION_PROFILE_UPDATED,
      ev.CONNECTION_PROFILE_DELETED,
    ]) {
      if (evName) {
        ctx.onCleanup(ctx.st.on(evName, () => uiController?.syncConnectionProfiles()));
      }
    }
    for (const evName of [
      ev.CHAT_CHANGED,
      ev.CHARACTER_EDITED,
      ev.CHARACTER_DELETED,
      ev.CHARACTER_RENAMED,
    ]) {
      if (evName) {
        ctx.onCleanup(ctx.st.on(evName, () => uiController?.syncCharacters()));
      }
    }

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
    unmountExtensionsMenuEntry();
  },
};
