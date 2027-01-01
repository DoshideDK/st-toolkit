/**
 * 分支搜索器 (Branch Explorer)
 *
 * - 全树检索当前聊天的所有楼层、所有历史未激活 Swipe 及嵌套在依赖分支中的隐藏子树。
 * - 重型居中工作台：支持「分支树视图（自动折叠连续无分叉段）」与「搜索结果列表」双视图联动。
 * - 就地预览完整正文与思考过程、同层 Swipe 一键对比、复制正文，以及联动「全局 Swipe」一键切换并跳转定位。
 */

import { CSS_PREFIX } from '../../core/meta.js';
import { handlePendingBranchExplorerJumpOnChatChanged } from './jump.js';
import { createBranchExplorerUI } from './ui.js';

let uiController = null;

export default {
  id: 'branch-explorer',
  name: '分支搜索器',
  description: '在当前聊天中全文搜索所有楼层、未激活 Swipe 与隐藏依赖分支，并以分支树视图展开浏览、对比与一键跳转。',
  defaultSettings: {
    enabled: true,
    showQrButton: false,
    enableShortcut: true,
    includeReasoning: false,
    sortBy: 'relevance',
  },

  service: {
    open: opts => uiController?.open(opts),
    close: () => uiController?.close(),
    toggle: () => uiController?.toggle(),
  },

  entries: [
    {
      id: `${CSS_PREFIX}_be_menu_item`,
      slot: 'wand',
      label: '分支搜索器',
      icon: 'fa-solid fa-code-branch',
      onClick: () => uiController?.open(),
    },
    {
      id: `${CSS_PREFIX}_be_qr_button`,
      slot: 'qr',
      label: '分支搜索',
      title: '打开分支与全文搜索器',
      when: s => s.showQrButton === true,
      onClick: () => uiController?.open(),
    },
  ],

  shortcuts: [
    {
      combo: 'Mod+Shift+F',
      when: s => s.enableShortcut !== false,
      onTrigger: () => uiController?.toggle(),
    },
  ],

  settingsSchema: [
    {
      type: 'switch',
      key: 'showQrButton',
      title: '在快捷回复栏显示入口',
      hint: '默认关闭；也可随时在扩展菜单中打开「分支搜索器」。',
      defaultValue: false,
    },
    {
      type: 'switch',
      key: 'enableShortcut',
      title: '启用快捷键 Ctrl/Cmd + Shift + F',
      hint: '快速打开或关闭当前聊天的分支搜索器。',
      defaultValue: true,
    },
    {
      type: 'switch',
      key: 'includeReasoning',
      title: '默认同时搜索思考过程',
      hint: '检索正文时一并匹配消息的思考过程。',
      defaultValue: false,
    },
  ],

  enable(ctx) {
    uiController = createBranchExplorerUI(ctx);

    const ev = ctx.st.getContext()?.eventTypes || {};
    if (ev.CHAT_CHANGED) {
      ctx.onCleanup(
        ctx.st.on(ev.CHAT_CHANGED, async () => {
          await handlePendingBranchExplorerJumpOnChatChanged(ctx);
          uiController?.refreshIfOpen();
        }),
      );
    }

    ctx.onCleanup(
      ctx.st.onMany(
        [
          'MESSAGE_SWIPED',
          'MESSAGE_UPDATED',
          'MESSAGE_DELETED',
          'MESSAGE_SENT',
          'MESSAGE_RECEIVED',
          'MESSAGE_SWIPE_DELETED',
        ],
        () => uiController?.refreshIfOpen(),
      ),
    );
    ctx.onCleanup(ctx.bus.on('gs:branch:changed', () => uiController?.refreshIfOpen()));

    ctx.onCleanup(() => {
      uiController?.destroy();
      uiController = null;
    });
  },
};
