/**
 * 全局 Swipe (Global Swipe)
 *
 * 1. 解除 SillyTavern 原生仅末层显示/操作 Swipe 的限制，让所有历史 AI 楼层均可切换已有 Swipe。
 * 2. 若已启用后台生成模块（background-generate），在历史 AI 楼层末条点击右箭头可直接后台新建 Swipe；
 *    未启用时自然降级为仅切换/循环已有 Swipe，两模块保持完全解耦。
 * 3. 兼容增强原生 Swipe Picker，支持在历史楼层弹窗中直接选择、双击或回车原地切换。
 */

import { CSS_PREFIX } from '../../core/meta.js';
import {
  handleHistoricalSwipeClick,
  handleNativeSwipeRestore,
  revealBranchPath,
  scrollToMessage,
} from './actions.js';
import {
  cleanupAllUI,
  observeHistoricalSwipePicker,
  refreshAllHistoricalSwipes,
  refreshMessageSwipeUI,
  scheduleRefreshAll,
  syncBodyClasses,
} from './ui.js';

const STYLE_URL = new URL('./style.css', import.meta.url).href;
const EVENT_NS = `.${CSS_PREFIX}GlobalSwipe`;

let activeCtx = null;

/**
 * 将本模块的点击处理器提升至 jQuery document click 队列最前，
 * 确保在历史楼层上完全接管 .swipe_left / .swipe_right 而不触发 ST 原生检查。
 */
function promoteSwipeHandlers() {
  try {
    const jq = window.jQuery || $;
    const clickEvents = jq?._data?.(document, 'events')?.click;
    const nsName = EVENT_NS.slice(1);
    if (Array.isArray(clickEvents) && clickEvents.length >= 2) {
      const ours = [];
      for (let i = clickEvents.length - 1; i >= 0; i--) {
        if (clickEvents[i]?.namespace === nsName) {
          ours.unshift(clickEvents.splice(i, 1)[0]);
        }
      }
      if (ours.length > 0) {
        clickEvents.unshift(...ours);
      }
    }
  } catch (_) {
    // 忽略排序异常
  }
}

function bindHistoricalSwipeClicks(modCtx) {
  const $doc = $(document);
  $doc.off(EVENT_NS);

  const onSwipeClick = direction =>
    function (e) {
      const mesEl = this.closest('.mes');
      if (!mesEl || mesEl.classList.contains('last_mes')) return;
      const mesId = Number(mesEl.getAttribute('mesid'));
      if (!Number.isInteger(mesId)) return;

      e.preventDefault();
      e.stopImmediatePropagation();

      handleHistoricalSwipeClick(modCtx, mesId, direction, {
        onAfterSwitch: id => refreshMessageSwipeUI(modCtx, id),
        onAfterBranchChange: () => scheduleRefreshAll(modCtx),
      });
    };

  $doc.on(`click${EVENT_NS}`, '#chat .mes:not(.last_mes) .swipe_left', onSwipeClick('left'));
  $doc.on(`click${EVENT_NS}`, '#chat .mes:not(.last_mes) .swipe_right', onSwipeClick('right'));
  promoteSwipeHandlers();

  return () => {
    $(document).off(EVENT_NS);
  };
}

const service = {
  revealBranchPath: (steps, opts = {}) => {
    if (!activeCtx) return Promise.resolve(false);
    return revealBranchPath(activeCtx, steps, {
      onAfterSwitch: id => refreshMessageSwipeUI(activeCtx, id),
      onAfterBranchChange: () => scheduleRefreshAll(activeCtx),
      ...opts,
    });
  },
  scrollToMessage: (mesId, opts = {}) => scrollToMessage(mesId, opts),
};

export default {
  id: 'global-swipe',
  name: '全局 Swipe',
  description: '允许在所有历史 AI 楼层查看与切换 Swipe，并在开启后台生成时直接为历史楼层新建 Swipe。',
  service,
  defaultSettings: {
    enabled: true,
    branchMode: 'dependency', // 'dependency' | 'inplace'
    displayMode: 'multi', // 'multi' | 'all' | 'hover'
    allowCreateOnRight: true,
  },

  renderSettings(container, ctx) {
    const s = ctx.settings;
    const P = `${CSS_PREFIX}-gs`;

    container.innerHTML = `
      <div class="${P}-settings">
        <div class="${P}-field">
          <label class="${P}-label" for="${P}_branch_mode">切换行为模式</label>
          <select id="${P}_branch_mode" class="${P}-select">
            <option value="dependency">依赖分支模式（默认，记录并随 Swipe 切换后续楼层）</option>
            <option value="inplace">原地替换模式（仅替换当前楼层，保留下方楼层）</option>
          </select>
        </div>
        <div class="${P}-hint">
          依赖分支模式下，切到其他 Swipe 时会自动收起当前后续楼层并恢复目标 Swipe 对应的后续楼层；切回即可还原。
        </div>
        <div class="${P}-field">
          <label class="${P}-label" for="${P}_display_mode">历史 AI 楼层显示策略</label>
          <select id="${P}_display_mode" class="${P}-select">
            <option value="multi">仅多 Swipe 楼层显示（推荐）</option>
            <option value="all">所有历史 AI 楼层始终显示</option>
            <option value="hover">鼠标悬停时显示</option>
          </select>
        </div>
        <label class="${P}-check">
          <input id="${P}_allow_create" type="checkbox" ${s.allowCreateOnRight !== false ? 'checked' : ''} />
          <span>末条点右箭头直接后台新建 Swipe</span>
        </label>
        <div class="${P}-hint">
          需同时启用「后台生成」模块；未启用或关闭此项时，点击右箭头将循环切回第 1 条。
        </div>
      </div>
    `;

    const $c = $(container);
    $c.find(`#${P}_branch_mode`)
      .val(s.branchMode || 'dependency')
      .on('change', function () {
        s.branchMode = this.value;
        ctx.saveSettings();
        if (activeCtx) {
          scheduleRefreshAll(activeCtx);
        }
      });

    $c.find(`#${P}_display_mode`)
      .val(s.displayMode || 'multi')
      .on('change', function () {
        s.displayMode = this.value;
        ctx.saveSettings();
        if (activeCtx) {
          syncBodyClasses(s);
          scheduleRefreshAll(activeCtx);
        }
      });

    $c.find(`#${P}_allow_create`).on('change', function () {
      s.allowCreateOnRight = this.checked;
      ctx.saveSettings();
      if (activeCtx) {
        scheduleRefreshAll(activeCtx);
      }
    });
  },

  enable(ctx) {
    activeCtx = ctx;
    ctx.loadStyle(STYLE_URL);
    syncBodyClasses(ctx.settings);

    ctx.onCleanup(bindHistoricalSwipeClicks(ctx));
    ctx.onCleanup(observeHistoricalSwipePicker(ctx));
    ctx.onCleanup(() => {
      cleanupAllUI();
      activeCtx = null;
    });

    const stCtx = ctx.st.getContext();
    const ev = stCtx.eventTypes || {};

    // 监听 ST 聊天与消息生命周期事件，自动同步历史楼层 Swipe 状态
    const stRefreshEvents = [
      ev.CHAT_CHANGED,
      ev.MORE_MESSAGES_LOADED,
      ev.CHARACTER_MESSAGE_RENDERED,
      ev.MESSAGE_UPDATED,
      ev.MESSAGE_DELETED,
      ev.MESSAGE_SENT,
      ev.MESSAGE_RECEIVED,
    ];
    for (const evName of stRefreshEvents) {
      if (evName) {
        ctx.onCleanup(ctx.st.on(evName, () => scheduleRefreshAll(ctx)));
      }
    }

    // 单独监听 MESSAGE_SWIPED：末层原生切回带有依赖分支的 Swipe 时自动恢复后续楼层
    if (ev.MESSAGE_SWIPED) {
      ctx.onCleanup(
        ctx.st.on(ev.MESSAGE_SWIPED, async swipedMesId => {
          await handleNativeSwipeRestore(ctx, swipedMesId, {
            onAfterRestore: () => scheduleRefreshAll(ctx),
          });
          scheduleRefreshAll(ctx);
        }),
      );
    }

    // 监听后台生成模块启停与总线事件（通过 bus 弱耦合，后台生成未启用时无副作用）
    for (const modEvent of ['module:enabled', 'module:disabled']) {
      ctx.onCleanup(
        ctx.bus.on(modEvent, e => {
          if (e?.detail?.id === 'background-generate') {
            scheduleRefreshAll(ctx);
          }
        }),
      );
    }
    for (const busEvent of ['bg:task:start', 'bg:task:done', 'bg:task:stopped', 'bg:task:error', 'bg:state']) {
      ctx.onCleanup(
        ctx.bus.on(busEvent, e => {
          const mesId = e?.detail?.targetMesId;
          if (typeof mesId === 'number') {
            refreshMessageSwipeUI(ctx, mesId);
          } else {
            scheduleRefreshAll(ctx);
          }
        }),
      );
    }

    refreshAllHistoricalSwipes(ctx);
  },

  disable() {
    cleanupAllUI();
    activeCtx = null;
  },
};
