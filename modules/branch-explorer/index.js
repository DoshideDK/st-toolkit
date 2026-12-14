/**
 * 分支搜索器 (Branch Explorer)
 *
 * - 全树检索当前聊天的所有楼层、所有历史未激活 Swipe 及嵌套在依赖分支中的隐藏子树。
 * - 重型居中工作台：支持「分支树视图（自动折叠连续无分叉段）」与「搜索结果列表」双视图联动。
 * - 就地预览完整正文与思考过程、同层 Swipe 一键对比、复制正文，以及联动「全局 Swipe」一键切换并跳转定位。
 */

import { CSS_PREFIX } from '../../core/meta.js';
import { createQrButton } from '../../shared/qr-button.js';
import { createBranchExplorerUI } from './ui.js';

const MENU_ITEM_ID = `${CSS_PREFIX}_be_menu_item`;

let uiController = null;
let qrController = null;

function mountExtensionsMenuEntry(onClick) {
  const $menu = $('#extensionsMenu');
  if (!$menu.length || $(`#${MENU_ITEM_ID}`).length) return;
  const $item = $(`
    <div id="${MENU_ITEM_ID}" class="list-group-item flex-container flexGap5 interactable" title="分支搜索器">
      <i class="fa-solid fa-code-branch"></i>
      <span>分支搜索器</span>
    </div>
  `);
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
  id: 'branch-explorer',
  name: '分支搜索器',
  description: '在当前聊天中全文搜索所有楼层、未激活 Swipe 与隐藏依赖分支，并以分支树视图展开浏览、对比与一键跳转。',
  defaultSettings: {
    enabled: true,
    showQrButton: false,
    enableShortcut: true,
    includeReasoning: false,
  },

  service: {
    open: opts => uiController?.open(opts),
    close: () => uiController?.close(),
    toggle: () => uiController?.toggle(),
  },

  renderSettings(container, ctx) {
    const P = CSS_PREFIX;
    const ID = `${P}_be`;
    const s = ctx.settings;

    container.innerHTML = `
      <div class="${P}-form">
        <label class="${P}-row" for="${ID}_show_qr">
          <span class="${P}-row-text">
            <span class="${P}-row-title">在快捷回复栏显示入口</span>
            <span class="${P}-hint">默认关闭；也可随时在扩展菜单中打开「分支搜索器」。</span>
          </span>
          <span class="${P}-switch is-sm">
            <input id="${ID}_show_qr" type="checkbox" ${s.showQrButton === true ? 'checked' : ''} />
            <span class="${P}-switch-track" aria-hidden="true"></span>
          </span>
        </label>

        <label class="${P}-row" for="${ID}_shortcut">
          <span class="${P}-row-text">
            <span class="${P}-row-title">启用快捷键 Ctrl/Cmd + Shift + F</span>
            <span class="${P}-hint">快速打开或关闭当前聊天的分支搜索器。</span>
          </span>
          <span class="${P}-switch is-sm">
            <input id="${ID}_shortcut" type="checkbox" ${s.enableShortcut !== false ? 'checked' : ''} />
            <span class="${P}-switch-track" aria-hidden="true"></span>
          </span>
        </label>

        <label class="${P}-row" for="${ID}_reasoning">
          <span class="${P}-row-text">
            <span class="${P}-row-title">默认同时搜索思考过程</span>
            <span class="${P}-hint">检索正文时一并匹配消息的思考过程。</span>
          </span>
          <span class="${P}-switch is-sm">
            <input id="${ID}_reasoning" type="checkbox" ${s.includeReasoning ? 'checked' : ''} />
            <span class="${P}-switch-track" aria-hidden="true"></span>
          </span>
        </label>
      </div>
    `;

    const $c = $(container);
    $c.find(`#${ID}_show_qr`).on('change', function () {
      s.showQrButton = this.checked;
      ctx.saveSettings();
      qrController?.setVisible(this.checked);
    });

    $c.find(`#${ID}_shortcut`).on('change', function () {
      s.enableShortcut = this.checked;
      ctx.saveSettings();
    });

    $c.find(`#${ID}_reasoning`).on('change', function () {
      s.includeReasoning = this.checked;
      ctx.saveSettings();
    });
  },

  enable(ctx) {
    uiController = createBranchExplorerUI(ctx);

    mountExtensionsMenuEntry(() => uiController?.open());
    ctx.onCleanup(() => unmountExtensionsMenuEntry());

    qrController = createQrButton(ctx, {
      id: `${CSS_PREFIX}_be_qr_button`,
      label: '分支搜索',
      title: '打开分支与全文搜索器',
      fallbackBarClass: `${CSS_PREFIX}-be-qr-bar`,
      wrapperClass: `${CSS_PREFIX}-be-qr-buttons`,
      eventNs: `${CSS_PREFIX}_be_qr_combined`,
      onClick: () => uiController?.open(),
    });
    if (ctx.settings.showQrButton === true) {
      qrController.mount();
    }
    ctx.onCleanup(() => {
      qrController?.unmount();
      qrController = null;
    });

    // 全局快捷键 Ctrl+Shift+F / Cmd+Shift+F
    const onShortcut = e => {
      if (ctx.settings.enableShortcut === false) return;
      if (e.isComposing || e.altKey) return;
      if (!(e.ctrlKey || e.metaKey) || !e.shiftKey) return;
      if (e.key !== 'F' && e.key !== 'f') return;
      e.preventDefault();
      e.stopImmediatePropagation();
      uiController?.toggle();
    };
    window.addEventListener('keydown', onShortcut, true);
    ctx.onCleanup(() => window.removeEventListener('keydown', onShortcut, true));

    // 当面板打开时，监听聊天内容变化自动刷新索引
    const stCtx = ctx.st.getContext();
    const ev = stCtx.eventTypes || {};
    const refreshEvents = [
      ev.CHAT_CHANGED,
      ev.MESSAGE_SWIPED,
      ev.MESSAGE_UPDATED,
      ev.MESSAGE_DELETED,
      ev.MESSAGE_SENT,
      ev.MESSAGE_RECEIVED,
      ev.MESSAGE_SWIPE_DELETED,
    ];
    for (const evName of refreshEvents) {
      if (evName) {
        ctx.onCleanup(ctx.st.on(evName, () => uiController?.refreshIfOpen()));
      }
    }
    ctx.onCleanup(ctx.bus.on('gs:branch:changed', () => uiController?.refreshIfOpen()));

    ctx.onCleanup(() => {
      uiController?.destroy();
      uiController = null;
    });
  },

  disable() {
    unmountExtensionsMenuEntry();
    qrController?.unmount();
    qrController = null;
    uiController?.destroy();
    uiController = null;
  },
};
