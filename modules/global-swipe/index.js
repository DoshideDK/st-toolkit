/**
 * 全局 Swipe (Global Swipe)
 *
 * 1. 解除 SillyTavern 原生仅末层显示/操作 Swipe 的限制，让所有历史 AI 楼层均可切换已有 Swipe。
 * 2. 若已启用后台生成模块（background-generate），在历史 AI 楼层末条点击右箭头可直接后台新建 Swipe；
 *    未启用时自然降级为仅切换/循环已有 Swipe，两模块保持完全解耦。
 * 3. 兼容增强原生 Swipe Picker，支持在历史楼层弹窗中直接选择、双击或回车原地切换。
 */

import { CSS_PREFIX } from '../../core/meta.js';
import { savePrefixGhostsSnapshot, savePrefixHiddenSnapshot } from '../../shared/swipe-branch.js';
import {
  deleteChatMessage,
  duplicateMessageAsNewSwipe,
  getLastMessageBranchTargetSwipeId,
  handleHistoricalSwipeClick,
  handleNativeSwipeRestore,
  hideCurrentBranchMessages,
  isManagedSwipeMessage,
  isSwipeableMessage,
  retryMessageAsNewSwipe,
  revealBranchPath,
  saveEditedMessageAsNewSwipe,
  scrollToMessage,
  switchHistoricalSwipe,
  unhideCurrentBranchMessages,
} from './actions.js';
import {
  cleanupAllUI,
  EDIT_SAVE_SWIPE_CLASS,
  ensureEditSaveAsSwipeButton,
  MES_ACTION_BTN_CLASS,
  observeHistoricalSwipePicker,
  openUserSwipePicker,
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

function isInputElementFocused() {
  const active = document.activeElement;
  if (!active) return false;
  // 与 ST 原生 RossAscends-mods.js 保持一致：#send_textarea 为空时允许方向键触发 Swipe
  if (active.id === 'send_textarea') return false;
  if (active instanceof HTMLVideoElement) return true;
  const tag = active.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
  return Boolean(active.isContentEditable);
}

/**
 * 判断元素与其所在楼层之间是否存在横向可滚动容器（如代码块、宽表格），
 * 避免在 iOS / 移动端横向滚动代码块时误触发楼层 Swipe。
 */
function isInsideHorizontalScrollable(el, boundaryEl) {
  let cur = el;
  while (cur && cur !== boundaryEl && cur !== document.body) {
    if (cur.scrollWidth > cur.clientWidth + 2) {
      const overflowX = window.getComputedStyle(cur).overflowX;
      if (overflowX === 'auto' || overflowX === 'scroll') {
        return true;
      }
    }
    cur = cur.parentElement;
  }
  return false;
}

/**
 * 从楼层 DOM 节点提取合法且可滑的消息 ID，失败返回 -1。
 */
function extractSwipeableMesId(stCtx, mesEl) {
  if (!mesEl) return -1;
  const mesId = Number(mesEl.getAttribute('mesid'));
  if (!Number.isInteger(mesId) || mesId < 0 || mesId >= stCtx.chat.length) return -1;
  return isSwipeableMessage(stCtx, mesId) ? mesId : -1;
}

/**
 * 根据鼠标当前坐标（优先）与 CSS :hover（兜底）解析键盘左右键的 Swipe 目标楼层：
 * - 鼠标在可滑消息（AI 或 User）内 -> 该消息楼层本身
 * - 鼠标不在消息内 -> 返回 -1（交由末层逻辑处理）
 */
function resolveHoveredSwipeTargetMesId(stCtx, clientX, clientY) {
  if (!Array.isArray(stCtx?.chat) || stCtx.chat.length === 0) return -1;

  if (clientX !== null && clientY !== null) {
    const el = document.elementFromPoint(clientX, clientY);
    const mesEl = el?.closest?.('#chat > .mes[mesid]');
    if (mesEl) {
      return extractSwipeableMesId(stCtx, mesEl);
    }
  }

  // 兜底：页面刚加载、切回窗口、关闭弹窗或尚未移动鼠标时，直接读取浏览器实时 :hover 命中
  if (window.matchMedia?.('(hover: hover)')?.matches !== false) {
    const hoveredEl = document.querySelector('#chat > .mes[mesid]:hover');
    if (hoveredEl) {
      return extractSwipeableMesId(stCtx, hoveredEl);
    }
  }

  return -1;
}

function bindHistoricalSwipeClicks(modCtx) {
  const $doc = $(document);
  $doc.off(EVENT_NS);

  const onSwipeClick = direction =>
    function (e) {
      const mesEl = this.closest('.mes');
      if (!mesEl) return;
      const mesId = Number(mesEl.getAttribute('mesid'));
      if (!Number.isInteger(mesId)) return;

      const stCtx = modCtx.st.getContext();

      // 未被全局 Swipe 接管的末层 AI 仅在切往带有后续分支/隐藏状态的 Swipe 时接管，其余放行给 ST 原生；
      // 其余受管楼层（历史 AI、被隐藏末层 AI、任意用户消息）始终由本模块接管
      if (mesEl.classList.contains('last_mes') && !isManagedSwipeMessage(stCtx, mesId)) {
        const branchTargetId = getLastMessageBranchTargetSwipeId(modCtx, mesId, direction);
        if (branchTargetId === -1) {
          // 放行原生末层新建 Swipe 前，先为原槽位快照当前前缀隐藏状态
          if (direction === 'right') {
            const curMsg = stCtx.chat?.[mesId];
            if (curMsg) {
              modCtx.st.ensureMessageSwipesInitialized(curMsg);
              const curId = typeof curMsg.swipe_id === 'number' ? curMsg.swipe_id : 0;
              const curInfo = curMsg.swipe_info?.[curId] || (curMsg.swipe_info[curId] = { extra: {} });
              savePrefixHiddenSnapshot(stCtx.chat, mesId, curInfo);
              savePrefixGhostsSnapshot(stCtx.chat, mesId, curInfo);
            }
          }
          return;
        }

        e.preventDefault();
        e.stopImmediatePropagation();

        switchHistoricalSwipe(modCtx, mesId, branchTargetId, {
          allowLast: true,
          onAfterSwitch: id => refreshMessageSwipeUI(modCtx, id),
          onAfterBranchChange: () => scheduleRefreshAll(modCtx),
        });
        return;
      }

      e.preventDefault();
      e.stopImmediatePropagation();

      handleHistoricalSwipeClick(modCtx, mesId, direction, {
        onAfterSwitch: id => refreshMessageSwipeUI(modCtx, id),
        onAfterBranchChange: () => scheduleRefreshAll(modCtx),
      });
    };

  $doc.on(`click${EVENT_NS}`, '#chat .mes .swipe_left', onSwipeClick('left'));
  $doc.on(`click${EVENT_NS}`, '#chat .mes .swipe_right', onSwipeClick('right'));

  // 用户消息点击 1/n 计数器时打开同款 Swipe Picker（ST 原生屏蔽了 is_user）
  $doc.on(`click${EVENT_NS}`, '#chat .mes[is_user="true"] .swipes-counter.swipe-picker-enabled', function (e) {
    const mesEl = this.closest('.mes');
    if (!mesEl) return;
    const mesId = Number(mesEl.getAttribute('mesid'));
    if (!Number.isInteger(mesId)) return;

    e.preventDefault();
    e.stopImmediatePropagation();
    openUserSwipePicker(modCtx, mesId);
  });

  // 移动端（含 iOS）适配：ST 原生在 isMobile() 下对 AI 消息的 1/n 计数仅绑定长按，这里补充单击直开 Swipe Picker
  $doc.on(`click${EVENT_NS}`, '#chat .mes:not([is_user="true"]) .swipes-counter.swipe-picker-enabled', function (e) {
    const stCtx = modCtx.st.getContext();
    if (!stCtx?.isMobile?.()) return;

    const mesEl = this.closest('.mes');
    if (!mesEl) return;
    const pickerBtn = mesEl.querySelector('.mes_swipe_picker');
    if (!pickerBtn) return;

    e.preventDefault();
    e.stopImmediatePropagation();
    $(pickerBtn).trigger('click');
  });

  // 编辑栏「保存为新 Swipe」按钮点击（支持用户消息与 AI 消息）
  const onSaveAsSwipe = function (e) {
    const mesEl = this.closest('.mes');
    if (!mesEl) return;
    const mesId = Number(mesEl.getAttribute('mesid'));
    if (!Number.isInteger(mesId)) return;

    e.preventDefault();
    e.stopImmediatePropagation();

    saveEditedMessageAsNewSwipe(modCtx, mesId, {
      onAfterSwitch: id => refreshMessageSwipeUI(modCtx, id),
      onAfterBranchChange: () => scheduleRefreshAll(modCtx),
    });
  };
  $doc.on(`click${EVENT_NS}`, `#chat .mes .${EDIT_SAVE_SWIPE_CLASS}`, onSaveAsSwipe);
  $doc.on(`keydown${EVENT_NS}`, `#chat .mes .${EDIT_SAVE_SWIPE_CLASS}`, function (e) {
    if (e.key === 'Enter' || e.key === ' ') {
      onSaveAsSwipe.call(this, e);
    }
  });

  // 点击原生编辑按钮时兜底确保「保存为新 Swipe」按钮已挂载
  $doc.on(`click${EVENT_NS}`, '#chat .mes .mes_edit', function () {
    const mesEl = this.closest('.mes');
    if (!mesEl) return;
    const mesId = Number(mesEl.getAttribute('mesid'));
    if (Number.isInteger(mesId) && isSwipeableMessage(modCtx.st.getContext(), mesId)) {
      ensureEditSaveAsSwipeButton(mesEl);
    }
  });

  // 底行快捷操作栏点击（编辑 / 重试 / 复制 / 删除）
  const onMesAction = function (e) {
    const mesEl = this.closest('.mes');
    if (!mesEl) return;
    const mesId = Number(mesEl.getAttribute('mesid'));
    if (!Number.isInteger(mesId)) return;

    const action = this.dataset?.action;
    if (!action) return;

    e.preventDefault();
    e.stopImmediatePropagation();

    if (action === 'edit') {
      $(mesEl).find('.mes_edit').first().trigger('click');
    } else if (action === 'copy') {
      $(mesEl).find('.mes_copy').first().trigger('pointerup');
    } else if (action === 'duplicate-swipe') {
      duplicateMessageAsNewSwipe(modCtx, mesId, {
        onAfterSwitch: id => refreshMessageSwipeUI(modCtx, id),
        onAfterBranchChange: () => scheduleRefreshAll(modCtx),
      });
    } else if (action === 'delete') {
      deleteChatMessage(modCtx, mesId, {
        onAfterSwitch: id => refreshMessageSwipeUI(modCtx, id),
        onAfterBranchChange: () => scheduleRefreshAll(modCtx),
      });
    } else if (action === 'retry') {
      retryMessageAsNewSwipe(modCtx, mesId, {
        onAfterSwitch: id => refreshMessageSwipeUI(modCtx, id),
        onAfterBranchChange: () => scheduleRefreshAll(modCtx),
      });
    }
  };
  $doc.on(`click${EVENT_NS}`, `#chat .mes .${MES_ACTION_BTN_CLASS}`, onMesAction);
  $doc.on(`keydown${EVENT_NS}`, `#chat .mes .${MES_ACTION_BTN_CLASS}`, function (e) {
    if (e.key === 'Enter' || e.key === ' ') {
      onMesAction.call(this, e);
    }
  });

  promoteSwipeHandlers();

  return () => {
    $(document).off(EVENT_NS);
  };
}

/**
 * 监听鼠标位置与键盘左右方向键：
 * 鼠标悬浮在任意可滑楼层（AI 或 User）上时按左右键直接切换对应楼层；
 * 鼠标不在消息内时保持原生最新一条行为（但目标含后续分支时同样无动画接管）。
 */
function bindHoverKeyboardSwipe(modCtx) {
  let lastPointerX = null;
  let lastPointerY = null;

  const onPointerUpdate = e => {
    if (e.pointerType === 'touch') return;
    if (typeof e.clientX === 'number' && typeof e.clientY === 'number') {
      lastPointerX = e.clientX;
      lastPointerY = e.clientY;
    }
  };
  const onPointerClear = () => {
    lastPointerX = null;
    lastPointerY = null;
  };

  const onKeyDown = e => {
    if (e.isComposing || e.shiftKey || e.ctrlKey || e.altKey || e.metaKey) return;
    if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
    if (isInputElementFocused()) return;
    if (String($('#send_textarea').val() ?? '') !== '') return;
    if (modCtx.st.isPopupOpen()) return;
    if ($('#character_popup').is(':visible')) return;
    if ($('#shadow_select_chat_popup').is(':visible')) return;
    if (document.body.classList.contains('nGY2_body_scrollbar')) return;

    const stCtx = modCtx.st.getContext();
    if (!Array.isArray(stCtx?.chat) || stCtx.chat.length === 0) return;

    const direction = e.key === 'ArrowLeft' ? 'left' : 'right';
    const lastMesId = stCtx.chat.length - 1;
    const hoveredMesId = resolveHoveredSwipeTargetMesId(stCtx, lastPointerX, lastPointerY);

    // 1. 鼠标悬浮在受管楼层（历史 AI 楼层 + 任意用户楼层，含末层用户消息）上 -> 接管切换该楼层
    if (hoveredMesId >= 0 && isManagedSwipeMessage(stCtx, hoveredMesId)) {
      e.preventDefault();
      e.stopImmediatePropagation();
      handleHistoricalSwipeClick(modCtx, hoveredMesId, direction, {
        onAfterSwitch: id => refreshMessageSwipeUI(modCtx, id),
        onAfterBranchChange: () => scheduleRefreshAll(modCtx),
      });
      return;
    }

    // 2. 鼠标不在消息内且末层为受管楼层（用户消息或被隐藏的末层 AI）-> 接管末层
    if (hoveredMesId === -1 && isManagedSwipeMessage(stCtx, lastMesId)) {
      e.preventDefault();
      e.stopImmediatePropagation();
      handleHistoricalSwipeClick(modCtx, lastMesId, direction, {
        onAfterSwitch: id => refreshMessageSwipeUI(modCtx, id),
        onAfterBranchChange: () => scheduleRefreshAll(modCtx),
      });
      return;
    }

    // 3. 鼠标在末层 AI 或不在消息内 -> 若目标为末层 AI 且将切往含后续分支的 Swipe，无动画接管；否则放行原生/后台生成
    const branchTargetId = getLastMessageBranchTargetSwipeId(modCtx, lastMesId, direction);
    if (branchTargetId !== -1) {
      e.preventDefault();
      e.stopImmediatePropagation();
      switchHistoricalSwipe(modCtx, lastMesId, branchTargetId, {
        allowLast: true,
        onAfterSwitch: id => refreshMessageSwipeUI(modCtx, id),
        onAfterBranchChange: () => scheduleRefreshAll(modCtx),
      });
    }
  };

  window.addEventListener('pointermove', onPointerUpdate, { capture: true, passive: true });
  window.addEventListener('pointerdown', onPointerUpdate, { capture: true, passive: true });
  window.addEventListener('wheel', onPointerUpdate, { capture: true, passive: true });
  document.addEventListener('mouseleave', onPointerClear, { passive: true });
  window.addEventListener('blur', onPointerClear, { passive: true });
  window.addEventListener('keydown', onKeyDown, true);

  return () => {
    window.removeEventListener('pointermove', onPointerUpdate, true);
    window.removeEventListener('pointerdown', onPointerUpdate, true);
    window.removeEventListener('wheel', onPointerUpdate, true);
    document.removeEventListener('mouseleave', onPointerClear);
    window.removeEventListener('blur', onPointerClear);
    window.removeEventListener('keydown', onKeyDown, true);
  };
}

/**
 * 适配 iOS / 移动端触摸左右滑动（拦截 ST 原生 swiped-events）：
 * 滑动哪一层消息，就切换/编辑该层的 Swipe，而非总是触发最底部楼层。
 */
function bindTouchSwipe(modCtx) {
  const onTouchSwipe = direction => e => {
    const stCtx = modCtx.st.getContext();
    if (stCtx?.powerUserSettings?.gestures === false) return;
    if (!Array.isArray(stCtx?.chat) || stCtx.chat.length === 0) return;
    if (modCtx.st.isPopupOpen()) return;
    if ($('#curEditTextarea').length > 0 || isInputElementFocused()) return;

    const targetEl = e.target instanceof Element ? e.target : e.target?.parentElement;
    if (!targetEl || !targetEl.closest('#sheld')) return;

    // 文本选区激活时忽略（iOS 拖选文字常被 swiped-events 识别为滑动）
    const sel = window.getSelection?.();
    if (sel && !sel.isCollapsed && sel.toString().trim().length > 0) {
      e.stopImmediatePropagation();
      return;
    }

    // 忽略 iOS Safari 屏幕左右边缘手势（系统返回/前进）及过短/接近纵向的误滑
    const detail = e.detail;
    if (detail && typeof detail.xStart === 'number') {
      if (detail.xStart < 20 || detail.xStart > window.innerWidth - 20) {
        e.stopImmediatePropagation();
        return;
      }
      if (
        typeof detail.xEnd === 'number' &&
        detail.xEnd >= 0 &&
        typeof detail.yStart === 'number' &&
        typeof detail.yEnd === 'number' &&
        detail.yEnd >= 0
      ) {
        const absDx = Math.abs(detail.xEnd - detail.xStart);
        const absDy = Math.abs(detail.yEnd - detail.yStart);
        if (absDx < 28 || absDx < absDy * 1.2) {
          e.stopImmediatePropagation();
          return;
        }
      }
    }

    const mesEl = targetEl.closest('#chat > .mes[mesid]');
    if (mesEl) {
      // 在代码块、宽表格等横向可滚动区域内滑动时，放行滚动并阻止误切 Swipe
      if (isInsideHorizontalScrollable(targetEl, mesEl)) {
        e.stopImmediatePropagation();
        return;
      }

      const mesId = Number(mesEl.getAttribute('mesid'));
      if (!Number.isInteger(mesId) || mesId < 0 || mesId >= stCtx.chat.length) return;

      // 1. 受管楼层（历史 AI + 任意用户楼层，含末层用户消息）-> 直接操作该楼层，绝不穿透到底部楼层
      if (isManagedSwipeMessage(stCtx, mesId)) {
        e.preventDefault();
        e.stopImmediatePropagation();
        handleHistoricalSwipeClick(modCtx, mesId, direction, {
          onAfterSwitch: id => refreshMessageSwipeUI(modCtx, id),
          onAfterBranchChange: () => scheduleRefreshAll(modCtx),
        });
        return;
      }

      // 2. 不可滑楼层（系统消息等）-> 拦截，避免误滑底部楼层
      if (!isSwipeableMessage(stCtx, mesId)) {
        e.stopImmediatePropagation();
        return;
      }
    }

    // 3. 末层 AI 或 #sheld 空白处 -> 若末层为受管楼层（用户消息或被隐藏 AI）直接接管；否则仅在目标含分支时接管
    const lastMesId = stCtx.chat.length - 1;
    if (!mesEl && isManagedSwipeMessage(stCtx, lastMesId)) {
      e.preventDefault();
      e.stopImmediatePropagation();
      handleHistoricalSwipeClick(modCtx, lastMesId, direction, {
        onAfterSwitch: id => refreshMessageSwipeUI(modCtx, id),
        onAfterBranchChange: () => scheduleRefreshAll(modCtx),
      });
      return;
    }

    const branchTargetId = getLastMessageBranchTargetSwipeId(modCtx, lastMesId, direction);
    if (branchTargetId !== -1) {
      e.preventDefault();
      e.stopImmediatePropagation();
      switchHistoricalSwipe(modCtx, lastMesId, branchTargetId, {
        allowLast: true,
        onAfterSwitch: id => refreshMessageSwipeUI(modCtx, id),
        onAfterBranchChange: () => scheduleRefreshAll(modCtx),
      });
    }
  };

  // swiped-left（手指左滑）= 下一条（right）；swiped-right（手指右滑）= 上一条（left）
  const onSwipedLeft = onTouchSwipe('right');
  const onSwipedRight = onTouchSwipe('left');

  document.addEventListener('swiped-left', onSwipedLeft, true);
  document.addEventListener('swiped-right', onSwipedRight, true);

  return () => {
    document.removeEventListener('swiped-left', onSwipedLeft, true);
    document.removeEventListener('swiped-right', onSwipedRight, true);
  };
}

function patchBranchVisibilityCommand(modCtx, { commandName, enumDescription, argDescriptionSuffix, runAll, onAfterChange }) {
  const stCtx = modCtx?.st?.getContext?.();
  const cmd = stCtx?.SlashCommandParser?.commands?.[commandName];
  if (!cmd || typeof cmd.callback !== 'function') {
    return () => {};
  }

  const origCallback = cmd.callback;
  const firstArg = Array.isArray(cmd.unnamedArgumentList) ? cmd.unnamedArgumentList[0] : null;
  const origTypeList = firstArg && Array.isArray(firstArg.typeList) ? [...firstArg.typeList] : null;
  const origEnumProvider = firstArg ? firstArg.enumProvider : null;
  const origDescription = firstArg ? firstArg.description : null;

  const EnumValueCtor = stCtx?.SlashCommandEnumValue;
  const subcommandType = stCtx?.ARGUMENT_TYPE?.SUBCOMMAND || 'subcommand';

  if (firstArg) {
    if (Array.isArray(firstArg.typeList) && !firstArg.typeList.includes(subcommandType)) {
      firstArg.typeList = [...firstArg.typeList, subcommandType];
    }
    firstArg.enumProvider = (executor, scope) => {
      const baseList = typeof origEnumProvider === 'function' ? origEnumProvider(executor, scope) || [] : [];
      const hasAll = baseList.some(item => (typeof item === 'string' ? item : item?.value) === 'all');
      if (hasAll) return baseList;
      const allItem =
        typeof EnumValueCtor === 'function'
          ? new EnumValueCtor('all', enumDescription, 'enum', '◊')
          : { value: 'all', description: enumDescription, type: 'enum', typeIcon: '◊' };
      return [allItem, ...baseList];
    };
    if (typeof origDescription === 'string' && !origDescription.includes('all')) {
      firstArg.description = `${origDescription} ${argDescriptionSuffix}`;
    }
  }

  const wrappedCallback = async (args, value) => {
    if (String(value ?? '').trim().toLowerCase() === 'all') {
      const nameFilter = String(args?.name ?? '').trim();
      const changed = await runAll(modCtx, { nameFilter });
      if (changed > 0) {
        onAfterChange?.();
      }
      return '';
    }
    return origCallback(args, value);
  };

  cmd.callback = wrappedCallback;

  return () => {
    if (cmd.callback === wrappedCallback) {
      cmd.callback = origCallback;
    }
    if (firstArg) {
      if (origTypeList !== null) {
        firstArg.typeList = origTypeList;
      }
      firstArg.enumProvider = origEnumProvider;
      if (origDescription !== null) {
        firstArg.description = origDescription;
      }
    }
  };
}

/**
 * 为原生 /hide 与 /unhide 斜杠命令对称扩展 `all` 子命令：
 * 仅操作当前可见 Swipe 分支中的楼层，不影响其他 Swipe 分支或其他聊天记录。
 * 禁用模块时无痕还原原始命令定义。
 */
export function enhanceHideUnhideSlashCommands(modCtx, { onAfterChange } = {}) {
  const restoreHide = patchBranchVisibilityCommand(modCtx, {
    commandName: 'hide',
    enumDescription: '隐藏当前 Swipe 分支的所有楼层',
    argDescriptionSuffix: '(or "all" to hide all messages in current swipe branch)',
    runAll: hideCurrentBranchMessages,
    onAfterChange,
  });
  const restoreUnhide = patchBranchVisibilityCommand(modCtx, {
    commandName: 'unhide',
    enumDescription: '取消隐藏当前 Swipe 分支的所有楼层',
    argDescriptionSuffix: '(or "all" to unhide all messages in current swipe branch)',
    runAll: unhideCurrentBranchMessages,
    onAfterChange,
  });
  return () => {
    restoreUnhide();
    restoreHide();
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
  description: '支持所有历史 AI 楼层与用户消息的 Swipe 切换、编辑另存为新 Swipe，以及在开启后台生成时直接为历史 AI 楼层新建 Swipe。',
  service,
  defaultSettings: {
    enabled: true,
    branchMode: 'dependency', // 'dependency' | 'inplace'
    displayMode: 'multi', // 'multi' | 'all' | 'hover'
    allowCreateOnRight: true,
  },

  renderSettings(container, ctx) {
    const s = ctx.settings;
    const P = CSS_PREFIX;
    const ID = `${P}_gs`;

    container.innerHTML = `
      <div class="${P}-form">
        <div class="${P}-field">
          <label class="${P}-field-label" for="${ID}_branch_mode">切换行为模式</label>
          <select id="${ID}_branch_mode" class="${P}-select">
            <option value="dependency">依赖分支模式（随 Swipe 切换后续楼层）</option>
            <option value="inplace">原地替换模式（仅替换当前楼层）</option>
          </select>
          <div class="${P}-hint">依赖分支模式下，切换 Swipe 会自动收起并还原对应的后续对话分支。</div>
        </div>
        <div class="${P}-field">
          <label class="${P}-field-label" for="${ID}_display_mode">历史楼层控件显示</label>
          <select id="${ID}_display_mode" class="${P}-select">
            <option value="multi">仅多 Swipe 楼层显示（推荐）</option>
            <option value="all">所有历史 AI 楼层始终显示</option>
            <option value="hover">鼠标悬停时显示</option>
          </select>
        </div>
        <label class="${P}-row" for="${ID}_allow_create">
          <span class="${P}-row-text">
            <span class="${P}-row-title">末条点右箭头直接后台新建 Swipe</span>
            <span class="${P}-hint">需启用「后台生成」；关闭后将循环切回第 1 条。</span>
          </span>
          <span class="${P}-switch is-sm">
            <input id="${ID}_allow_create" type="checkbox" ${s.allowCreateOnRight !== false ? 'checked' : ''} />
            <span class="${P}-switch-track" aria-hidden="true"></span>
          </span>
        </label>
      </div>
    `;

    const $c = $(container);
    $c.find(`#${ID}_branch_mode`)
      .val(s.branchMode || 'dependency')
      .on('change', function () {
        s.branchMode = this.value;
        ctx.saveSettings();
        if (activeCtx) {
          scheduleRefreshAll(activeCtx);
        }
      });

    $c.find(`#${ID}_display_mode`)
      .val(s.displayMode || 'multi')
      .on('change', function () {
        s.displayMode = this.value;
        ctx.saveSettings();
        if (activeCtx) {
          syncBodyClasses(s);
          scheduleRefreshAll(activeCtx);
        }
      });

    $c.find(`#${ID}_allow_create`).on('change', function () {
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
    ctx.onCleanup(bindHoverKeyboardSwipe(ctx));
    ctx.onCleanup(bindTouchSwipe(ctx));
    ctx.onCleanup(observeHistoricalSwipePicker(ctx));
    ctx.onCleanup(
      enhanceHideUnhideSlashCommands(ctx, {
        onAfterChange: () => scheduleRefreshAll(ctx),
      }),
    );

    // 监听楼层 is_system 属性变化（如点小眼睛隐藏/取消隐藏、/hide、/unhide），即时刷新 Swipe 控件
    const chatEl = document.getElementById('chat');
    if (chatEl) {
      const hiddenObserver = new MutationObserver(mutations => {
        for (const m of mutations) {
          if (m.type === 'attributes' && m.attributeName === 'is_system' && m.target instanceof Element) {
            const mesId = Number(m.target.getAttribute('mesid'));
            if (Number.isInteger(mesId)) {
              refreshMessageSwipeUI(ctx, mesId, $(m.target));
            }
          }
        }
      });
      hiddenObserver.observe(chatEl, {
        subtree: true,
        attributes: true,
        attributeFilter: ['is_system'],
      });
      ctx.onCleanup(() => hiddenObserver.disconnect());
    }

    ctx.onCleanup(() => {
      cleanupAllUI();
      activeCtx = null;
    });

    const stCtx = ctx.st.getContext();
    const ev = stCtx.eventTypes || {};

    // 监听 ST 聊天与消息生命周期事件，自动同步楼层 Swipe 状态
    const stRefreshEvents = [
      ev.CHAT_CHANGED,
      ev.MORE_MESSAGES_LOADED,
      ev.MESSAGE_EDITED,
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

    // 单条消息刚渲染完成时立即同步归位 < 1/n > 控件，避免等待下一帧造成左箭头闪跳
    for (const renderedEv of [ev.CHARACTER_MESSAGE_RENDERED, ev.USER_MESSAGE_RENDERED]) {
      if (renderedEv) {
        ctx.onCleanup(
          ctx.st.on(renderedEv, renderedMesId => {
            const id = Number(renderedMesId);
            if (Number.isInteger(id)) {
              refreshMessageSwipeUI(ctx, id);
            }
            scheduleRefreshAll(ctx);
          }),
        );
      }
    }

    // 单独监听 MESSAGE_SWIPED：先同步归位控件防止箭头抖动，再处理依赖分支恢复
    if (ev.MESSAGE_SWIPED) {
      ctx.onCleanup(
        ctx.st.on(ev.MESSAGE_SWIPED, async swipedMesId => {
          const id = Number(swipedMesId);
          if (Number.isInteger(id)) {
            refreshMessageSwipeUI(ctx, id);
          }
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
        ctx.bus.on(modEvent, detail => {
          if (detail?.id === 'background-generate') {
            scheduleRefreshAll(ctx);
          }
        }),
      );
    }
    for (const busEvent of ['bg:task:start', 'bg:task:done', 'bg:task:stopped', 'bg:task:error', 'bg:state']) {
      ctx.onCleanup(
        ctx.bus.on(busEvent, detail => {
          const mesId = detail?.targetMesId;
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
