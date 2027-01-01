/**
 * 智能自动滚动 (Smart Auto-Scroll)
 *
 * 1. 根据用户当前视口位置与滚动意图（视线所在区域）动态决定是否允许「自动滚动聊天」到底部：
 *    - 视线停留在底部区域时：正常跟随新消息与流式输出自动滚到底部；
 *    - 用户向上翻看历史消息时：即使盲发消息、消息队列自动派发或后台生成持续输出，也绝不拉回底部；
 *    - 用户重新滑回底部附近时：自动恢复吸附并重新启用自动滚动。
 * 2. 刷新重进或切换到新角色卡/新聊天时，自动定位到刚好能完整看清最后一条 AI 回复的位置
 *    （与后台面板跳转使用相同的楼层对齐公式），并抵消扩展 DOM 异步注入与媒体加载造成的偏移。
 *
 * 实现上仅在 #chat 节点包装 scrollTop 写入拦截，不修改 SillyTavern 原生设置值，
 * 避免污染 settings.json 持久化配置，禁用模块时可完全无痕还原。
 */

import { shouldBlockHostInteraction } from '../../shared/overlay-guard.js';
import { computeFocusScrollTop, isEditableElement, isInputElementFocused } from '../../shared/utils.js';

export { computeFocusScrollTop };

// 覆盖 ST 原生 printMessages -> delay(200) -> scrollOnMediaLoad(1000ms) 的完整异步滚底周期
const CHAT_ALIGN_WINDOW_MS = 1400;
const JUMP_INTENT_TTL_MS = 10000;
const SCROLL_NAV_KEYS = new Set(['PageUp', 'PageDown', 'ArrowUp', 'ArrowDown', 'Home', 'End', ' ']);

function computeThresholds(chatEl) {
  const vh = chatEl?.clientHeight || (typeof window !== 'undefined' ? window.innerHeight : 0) || 700;
  // 脱离底部阈值较小：只要用户主动往上滚一点看前文，立刻解除吸附
  const unpinThreshold = Math.max(48, Math.min(90, Math.round(vh * 0.1)));
  // 重新吸附阈值略大（滞回区间）：滚回底部约 22% 视野内自动恢复跟随
  const repinThreshold = Math.max(80, Math.min(180, Math.round(vh * 0.22)));
  return { unpinThreshold, repinThreshold };
}

function queryMessageEl(chatEl, mesId) {
  if (!chatEl || typeof chatEl.querySelector !== 'function') return null;
  try {
    const direct = chatEl.querySelector(`:scope > .mes[mesid="${mesId}"]`);
    if (direct) return direct;
  } catch (_) {
    // 兼容未实现 :scope 的轻量 DOM mock
  }
  return chatEl.querySelector(`.mes[mesid="${mesId}"]`);
}

/**
 * 查找当前聊天中应当聚焦的最后一条 AI 回复楼层 ID：
 * 1. 优先取最后一条可见的非小系统提示 AI 消息（且 DOM 存在）；
 * 2. 若全部 AI 消息均被隐藏，退而取最后一条非小系统提示 AI 消息；
 * 3. 若整个聊天无 AI 消息，兜底取 DOM 中最后一条 .mes。
 */
export function findLastAiMessageId(chat, chatEl) {
  const hasDomFor = id => Boolean(queryMessageEl(chatEl, id));

  if (Array.isArray(chat) && chat.length > 0) {
    let hiddenAiFallback = -1;
    for (let i = chat.length - 1; i >= 0; i--) {
      const msg = chat[i];
      if (!msg || msg.is_user || msg.extra?.isSmallSys) continue;
      if (chatEl && !hasDomFor(i)) continue;
      if (!msg.is_system) {
        return i;
      }
      if (hiddenAiFallback === -1) {
        hiddenAiFallback = i;
      }
    }
    if (hiddenAiFallback !== -1) {
      return hiddenAiFallback;
    }
  }

  const allMes = chatEl?.querySelectorAll?.('.mes[mesid]');
  if (allMes && allMes.length > 0) {
    const lastEl = allMes[allMes.length - 1];
    const lastId = Number(lastEl?.getAttribute?.('mesid'));
    if (Number.isInteger(lastId) && lastId >= 0) {
      return lastId;
    }
  }
  return -1;
}

export default {
  id: 'smart-auto-scroll',
  name: '智能自动滚动',
  description:
    '根据当前视线所在位置自动控制滚底，并在刷新或切换角色卡时自动定位到最后一条 AI 回复的开头。',
  defaultSettings: {
    enabled: true,
  },

  enable({ st, bus, onCleanup }) {
    const chatEl = document.getElementById('chat');
    if (!chatEl) return;

    const ownDesc = Object.getOwnPropertyDescriptor(chatEl, 'scrollTop');
    const protoDesc =
      typeof Element !== 'undefined' ? Object.getOwnPropertyDescriptor(Element.prototype, 'scrollTop') : null;
    const baseDesc =
      ownDesc && typeof ownDesc.get === 'function' && typeof ownDesc.set === 'function'
        ? ownDesc
        : protoDesc && typeof protoDesc.get === 'function' && typeof protoDesc.set === 'function'
          ? protoDesc
          : null;
    if (!baseDesc) return;

    const nativeGet = () => baseDesc.get.call(chatEl);
    const nativeSet = val => baseDesc.set.call(chatEl, val);

    const getDistanceToBottom = () => Math.max(0, (chatEl.scrollHeight || 0) - (chatEl.clientHeight || 0) - nativeGet());

    let lastScrollTop = nativeGet();
    let pinnedToBottom = getDistanceToBottom() <= computeThresholds(chatEl).repinThreshold;
    let userInteractingUntil = 0;
    let touchStartY = null;

    const hasRenderedMessages = () => (chatEl.querySelectorAll?.('.mes[mesid]')?.length || 0) > 0;

    let chatAlignActive = false;
    let chatAlignUntil = 0;
    let alignTargetMesId = null;
    let alignTargetOffset = null;
    let alignDeferred = false;
    let lastAlignedScrollTop = null;
    let pendingJumpIntent = null;
    let awaitingChatRender = !(Array.isArray(st.getContext?.()?.chat) && st.getContext().chat.length > 0 && hasRenderedMessages());
    let alignExpiryTimer = null;
    let alignRafIds = [];
    let alignResizeObserver = null;

    const disconnectAlignResizeObserver = () => {
      if (alignResizeObserver) {
        try {
          alignResizeObserver.disconnect();
        } catch (_) {}
        alignResizeObserver = null;
      }
    };

    const cancelChatAlign = () => {
      chatAlignActive = false;
      chatAlignUntil = 0;
      alignTargetMesId = null;
      alignTargetOffset = null;
      alignDeferred = false;
      lastAlignedScrollTop = null;
      awaitingChatRender = false;
      disconnectAlignResizeObserver();
      if (alignExpiryTimer !== null) {
        clearTimeout(alignExpiryTimer);
        alignExpiryTimer = null;
      }
      if (typeof window !== 'undefined' && typeof window.cancelAnimationFrame === 'function') {
        for (const id of alignRafIds) window.cancelAnimationFrame(id);
      }
      alignRafIds = [];
    };

    const isAligningChat = () => chatAlignActive && Date.now() < chatAlignUntil;

    const resolvePendingIntent = curCtx => {
      if (!pendingJumpIntent) return null;
      if (Date.now() > pendingJumpIntent.expiresAt) {
        pendingJumpIntent = null;
        return null;
      }
      const curKey = st.computeCurrentChatKey?.() || '';
      if (pendingJumpIntent.chatKey && curKey && pendingJumpIntent.chatKey !== curKey) {
        return null;
      }
      if (typeof pendingJumpIntent.resolveTarget !== 'function') {
        return null;
      }
      try {
        return pendingJumpIntent.resolveTarget(curCtx) || null;
      } catch (_) {
        return null;
      }
    };

    const computeCurrentAlignTarget = () => {
      if (alignDeferred) return null;
      const curCtx = st.getContext?.();
      const targetId =
        Number.isInteger(alignTargetMesId) && alignTargetMesId >= 0
          ? alignTargetMesId
          : findLastAiMessageId(curCtx?.chat, chatEl);
      if (targetId < 0) return null;
      const mesEl = queryMessageEl(chatEl, targetId);
      if (!mesEl) return null;
      const targetTop = computeFocusScrollTop(chatEl, mesEl, nativeGet(), { offset: alignTargetOffset });
      if (targetTop === null || !Number.isFinite(targetTop)) return null;
      return { targetId, mesEl, targetTop };
    };

    const alignToTarget = () => {
      if (alignDeferred) return true;
      const target = computeCurrentAlignTarget();
      if (!target) return false;

      nativeSet(target.targetTop);
      lastScrollTop = nativeGet();
      lastAlignedScrollTop = lastScrollTop;
      const { repinThreshold } = computeThresholds(chatEl);
      pinnedToBottom = getDistanceToBottom() <= repinThreshold;
      return true;
    };

    const scheduleChatAlign = ({ mesId = null, offset = null, usePending = false } = {}) => {
      const curCtx = st.getContext?.();
      let nextTargetMesId = null;
      let nextTargetOffset = null;
      let nextDeferred = false;

      if (Number.isInteger(mesId) && mesId >= 0) {
        if (!queryMessageEl(chatEl, mesId)) {
          cancelChatAlign();
          return false;
        }
        nextTargetMesId = mesId;
        nextTargetOffset = typeof offset === 'number' && Number.isFinite(offset) ? offset : null;
      } else if (usePending) {
        const pendingRes = resolvePendingIntent(curCtx);
        if (pendingRes?.defer) {
          nextDeferred = true;
        } else if (Number.isInteger(pendingRes?.mesId) && pendingRes.mesId >= 0) {
          nextTargetMesId = pendingRes.mesId;
          nextTargetOffset =
            typeof pendingRes.offset === 'number' && Number.isFinite(pendingRes.offset) ? pendingRes.offset : null;
        }
      }

      cancelChatAlign();
      chatAlignActive = true;
      chatAlignUntil = Date.now() + CHAT_ALIGN_WINDOW_MS;
      alignTargetMesId = nextTargetMesId;
      alignTargetOffset = nextTargetOffset;
      alignDeferred = nextDeferred;

      if (alignDeferred) {
        alignExpiryTimer = setTimeout(cancelChatAlign, CHAT_ALIGN_WINDOW_MS);
        return true;
      }

      const runIfActive = () => {
        if (!isAligningChat()) {
          cancelChatAlign();
          return;
        }
        alignToTarget();
      };

      runIfActive();

      if (typeof ResizeObserver === 'function') {
        try {
          alignResizeObserver = new ResizeObserver(() => {
            runIfActive();
          });
          alignResizeObserver.observe(chatEl);
          const targetId =
            Number.isInteger(alignTargetMesId) && alignTargetMesId >= 0
              ? alignTargetMesId
              : findLastAiMessageId(st.getContext?.()?.chat, chatEl);
          const mesEl = targetId >= 0 ? queryMessageEl(chatEl, targetId) : null;
          if (mesEl && mesEl !== chatEl) {
            alignResizeObserver.observe(mesEl);
          }
        } catch (_) {
          disconnectAlignResizeObserver();
        }
      }

      if (typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function') {
        const id1 = window.requestAnimationFrame(() => {
          runIfActive();
          const id2 = window.requestAnimationFrame(runIfActive);
          alignRafIds.push(id2);
        });
        alignRafIds.push(id1);
      }
      alignExpiryTimer = setTimeout(cancelChatAlign, CHAT_ALIGN_WINDOW_MS);
      return true;
    };

    const onMediaLoad = () => {
      if (isAligningChat() && !alignDeferred) {
        alignToTarget();
      }
    };

    const markUserInteracting = (ms = 600) => {
      userInteractingUntil = Math.max(userInteractingUntil, Date.now() + ms);
      cancelChatAlign();
    };

    const onWheel = e => {
      markUserInteracting(700);
      if (e.deltaY < 0) {
        const { unpinThreshold } = computeThresholds(chatEl);
        if (getDistanceToBottom() > unpinThreshold) {
          pinnedToBottom = false;
        }
      }
    };

    const onTouchStart = e => {
      touchStartY = e.touches?.[0]?.clientY ?? null;
      markUserInteracting(800);
    };

    const onTouchMove = e => {
      markUserInteracting(800);
      const curY = e.touches?.[0]?.clientY;
      if (typeof touchStartY === 'number' && typeof curY === 'number') {
        // 手指向下拖（curY > touchStartY）表示向历史消息方向滚动
        if (curY - touchStartY > 12) {
          const { unpinThreshold } = computeThresholds(chatEl);
          if (getDistanceToBottom() > unpinThreshold) {
            pinnedToBottom = false;
          }
        }
      }
    };

    const onTouchEnd = () => {
      touchStartY = null;
    };

    const onPointerDown = () => {
      // 兼容 PC 拖动滚动条
      markUserInteracting(1000);
    };

    const onKeyDown = e => {
      if (!e || e.defaultPrevented || e.isComposing || e.ctrlKey || e.altKey || e.metaKey) return;
      if (!SCROLL_NAV_KEYS.has(e.key)) return;
      if (shouldBlockHostInteraction(e) || st.isPopupOpen?.()) return;
      if (isEditableElement(e.target) || isInputElementFocused({ event: e })) return;
      markUserInteracting(700);
    };

    const onScroll = () => {
      const curTop = nativeGet();
      const dist = getDistanceToBottom();
      const { unpinThreshold, repinThreshold } = computeThresholds(chatEl);

      if (dist <= repinThreshold) {
        pinnedToBottom = true;
      } else if (curTop < lastScrollTop - 2 && dist > unpinThreshold) {
        // 视口确实向上移动且已离开底部安全区 -> 立刻解除吸附
        pinnedToBottom = false;
      } else if (Date.now() < userInteractingUntil && dist > repinThreshold) {
        pinnedToBottom = false;
      }

      lastScrollTop = curTop;
    };

    Object.defineProperty(chatEl, 'scrollTop', {
      configurable: true,
      enumerable: true,
      get() {
        return nativeGet();
      },
      set(value) {
        const num = Number(value);
        if (!Number.isFinite(num)) {
          nativeSet(value);
          return;
        }

        const maxScrollTop = Math.max(0, (chatEl.scrollHeight || 0) - (chatEl.clientHeight || 0));
        const isJumpToBottom = maxScrollTop > 0 && num >= maxScrollTop - 2;

        // 首屏或切卡时 printMessages() 会在 CHAT_CHANGED 之前先调 scrollChatToBottom()：
        // 同步当场拦截这第一下滚底并直接对齐目标楼层，避免首帧先画到底部再跳回开头。
        if (awaitingChatRender && isJumpToBottom) {
          scheduleChatAlign({ usePending: true });
          if (chatAlignActive) {
            return;
          }
        }

        if (isAligningChat()) {
          if (isJumpToBottom) {
            // 进卡与显式跳转稳定期内拦截 ST 原生 scrollChatToBottom / scrollOnMediaLoad 拉底
            if (alignToTarget()) {
              return;
            }
          } else {
            const expectedTop = !alignDeferred ? computeCurrentAlignTarget()?.targetTop ?? null : null;
            const matchesCurrentAlign =
              !alignDeferred &&
              ((lastAlignedScrollTop !== null && Math.abs(num - lastAlignedScrollTop) <= 2) ||
                (expectedTop !== null && Math.abs(num - expectedTop) <= 2));
            if (!matchesCurrentAlign) {
              // 外部模块执行了偏离当前目标的显式滚动，立刻交出控制权
              cancelChatAlign();
            }
          }
        }

        if (isJumpToBottom && !pinnedToBottom) {
          // 视线当前停留在历史消息区，拦截自动跳底
          return;
        }

        nativeSet(num);
        lastScrollTop = nativeGet();
        if (isJumpToBottom) {
          pinnedToBottom = true;
        } else {
          const { repinThreshold } = computeThresholds(chatEl);
          pinnedToBottom = getDistanceToBottom() <= repinThreshold;
        }
      },
    });

    chatEl.addEventListener('wheel', onWheel, { passive: true });
    chatEl.addEventListener('touchstart', onTouchStart, { passive: true });
    chatEl.addEventListener('touchmove', onTouchMove, { passive: true });
    chatEl.addEventListener('touchend', onTouchEnd, { passive: true });
    chatEl.addEventListener('pointerdown', onPointerDown, { passive: true });
    chatEl.addEventListener('scroll', onScroll, { passive: true });
    // 捕获阶段监听 #chat 内任意子孙媒体节点解码完成，零轮询修正上方历史楼层图片撑高造成的偏移
    chatEl.addEventListener('load', onMediaLoad, true);
    chatEl.addEventListener('loadedmetadata', onMediaLoad, true);
    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      window.addEventListener('keydown', onKeyDown, { passive: true });
    }

    const stCtx = st.getContext();
    const ev = stCtx.eventTypes || {};
    if (ev.CHAT_CHANGED) {
      onCleanup(
        st.on(ev.CHAT_CHANGED, () => {
          scheduleChatAlign({ usePending: true });
        }),
      );
    }

    if (bus && typeof bus.on === 'function') {
      onCleanup(
        bus.on('chat:jump-pending', detail => {
          if (!detail) {
            pendingJumpIntent = null;
            if (alignDeferred) {
              scheduleChatAlign();
            }
            return;
          }
          const ttl = Number(detail.ttlMs);
          pendingJumpIntent = {
            chatKey: typeof detail.chatKey === 'string' ? detail.chatKey : '',
            resolveTarget: typeof detail.resolveTarget === 'function' ? detail.resolveTarget : null,
            expiresAt: Date.now() + (Number.isFinite(ttl) && ttl > 0 ? ttl : JUMP_INTENT_TTL_MS),
          };
        }),
      );
      onCleanup(
        bus.on('chat:explicit-scroll', detail => {
          const mesId = Number(detail?.mesId);
          const offset =
            typeof detail?.offset === 'number' && Number.isFinite(detail.offset) ? detail.offset : null;
          if (detail?.stabilize === true && Number.isInteger(mesId) && mesId >= 0) {
            scheduleChatAlign({ mesId, offset });
            return;
          }
          cancelChatAlign();
        }),
      );
    }

    // 仅监听 #chat 直接子节点增删（不开 subtree，零性能开销），在 printMessages() 重建 DOM 时抢在首帧前对齐
    let chatChildObserver = null;
    if (typeof MutationObserver === 'function') {
      try {
        chatChildObserver = new MutationObserver(mutations => {
          let sawRemovedMes = false;
          let sawAddedMes = false;
          let sawOtherChildMutation = false;
          for (const m of mutations) {
            for (const node of m.removedNodes) {
              if (node?.classList?.contains?.('mes')) {
                sawRemovedMes = true;
              } else {
                sawOtherChildMutation = true;
              }
            }
            for (const node of m.addedNodes) {
              if (node?.classList?.contains?.('mes')) {
                sawAddedMes = true;
              } else {
                sawOtherChildMutation = true;
              }
            }
          }
          if (sawRemovedMes && !hasRenderedMessages()) {
            cancelChatAlign();
            awaitingChatRender = true;
          } else if (sawAddedMes && awaitingChatRender) {
            scheduleChatAlign({ usePending: true });
          } else if (sawOtherChildMutation && isAligningChat() && !alignDeferred) {
            alignToTarget();
          }
        });
        chatChildObserver.observe(chatEl, { childList: true });
      } catch (_) {
        chatChildObserver = null;
      }
    }

    // 刷新重进时若聊天已先于扩展完成渲染，补做一次自动对齐最后一条 AI 回复
    if (Array.isArray(stCtx?.chat) && stCtx.chat.length > 0 && hasRenderedMessages()) {
      scheduleChatAlign({ usePending: true });
    }

    onCleanup(() => {
      pendingJumpIntent = null;
      cancelChatAlign();
      if (chatChildObserver) {
        try {
          chatChildObserver.disconnect();
        } catch (_) {}
        chatChildObserver = null;
      }
      chatEl.removeEventListener('wheel', onWheel);
      chatEl.removeEventListener('touchstart', onTouchStart);
      chatEl.removeEventListener('touchmove', onTouchMove);
      chatEl.removeEventListener('touchend', onTouchEnd);
      chatEl.removeEventListener('pointerdown', onPointerDown);
      chatEl.removeEventListener('scroll', onScroll);
      chatEl.removeEventListener('load', onMediaLoad, true);
      chatEl.removeEventListener('loadedmetadata', onMediaLoad, true);
      if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
        window.removeEventListener('keydown', onKeyDown);
      }
      if (ownDesc) {
        Object.defineProperty(chatEl, 'scrollTop', ownDesc);
      } else {
        delete chatEl.scrollTop;
      }
    });
  },
};
