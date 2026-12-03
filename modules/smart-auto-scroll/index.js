/**
 * 智能自动滚动 (Smart Auto-Scroll)
 *
 * 根据用户当前视口位置与滚动意图（视线所在区域）动态决定是否允许「自动滚动聊天」到底部：
 * - 视线停留在底部区域时：正常跟随新消息与流式输出自动滚到底部；
 * - 用户向上翻看历史消息时：即使盲发消息、消息队列自动派发或后台生成持续输出，也绝不拉回底部；
 * - 用户重新滑回底部附近时：自动恢复吸附并重新启用自动滚动。
 *
 * 实现上仅在 #chat 节点包装 scrollTop 写入拦截，不修改 SillyTavern 原生设置值，
 * 避免污染 settings.json 持久化配置，禁用模块时可完全无痕还原。
 */

const CHAT_CHANGE_ALLOW_MS = 900;

function computeThresholds(chatEl) {
  const vh = chatEl?.clientHeight || window.innerHeight || 700;
  // 脱离底部阈值较小：只要用户主动往上滚一点看前文，立刻解除吸附
  const unpinThreshold = Math.max(48, Math.min(90, Math.round(vh * 0.1)));
  // 重新吸附阈值略大（滞回区间）：滚回底部约 22% 视野内自动恢复跟随
  const repinThreshold = Math.max(80, Math.min(180, Math.round(vh * 0.22)));
  return { unpinThreshold, repinThreshold };
}

export default {
  id: 'smart-auto-scroll',
  name: '智能自动滚动',
  description: '根据当前视线所在位置自动控制滚底：停在底部时跟随滚动，翻看历史消息时盲发/排队/后台回复均不跳底。',
  defaultSettings: {
    enabled: true,
  },

  enable({ st, onCleanup }) {
    const chatEl = document.getElementById('chat');
    if (!chatEl) return;

    const protoDesc = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollTop');
    if (!protoDesc || typeof protoDesc.get !== 'function' || typeof protoDesc.set !== 'function') {
      return;
    }

    const nativeGet = () => protoDesc.get.call(chatEl);
    const nativeSet = val => protoDesc.set.call(chatEl, val);

    const getDistanceToBottom = () => Math.max(0, chatEl.scrollHeight - chatEl.clientHeight - nativeGet());

    let lastScrollTop = nativeGet();
    let pinnedToBottom = getDistanceToBottom() <= computeThresholds(chatEl).repinThreshold;
    let allowAutoScrollUntil = 0;
    let userInteractingUntil = 0;
    let touchStartY = null;

    const markUserInteracting = (ms = 600) => {
      userInteractingUntil = Math.max(userInteractingUntil, Date.now() + ms);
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

        const maxScrollTop = Math.max(0, chatEl.scrollHeight - chatEl.clientHeight);
        const isJumpToBottom = maxScrollTop > 0 && num >= maxScrollTop - 2;

        if (isJumpToBottom && !pinnedToBottom && Date.now() >= allowAutoScrollUntil) {
          // 视线当前停留在历史消息区，拦截自动跳底
          return;
        }

        nativeSet(num);
        lastScrollTop = nativeGet();
        if (isJumpToBottom) {
          pinnedToBottom = true;
        }
      },
    });

    chatEl.addEventListener('wheel', onWheel, { passive: true });
    chatEl.addEventListener('touchstart', onTouchStart, { passive: true });
    chatEl.addEventListener('touchmove', onTouchMove, { passive: true });
    chatEl.addEventListener('touchend', onTouchEnd, { passive: true });
    chatEl.addEventListener('pointerdown', onPointerDown, { passive: true });
    chatEl.addEventListener('scroll', onScroll, { passive: true });

    const stCtx = st.getContext();
    const ev = stCtx.eventTypes || {};
    if (ev.CHAT_CHANGED) {
      onCleanup(
        st.on(ev.CHAT_CHANGED, () => {
          pinnedToBottom = true;
          allowAutoScrollUntil = Date.now() + CHAT_CHANGE_ALLOW_MS;
        }),
      );
    }

    onCleanup(() => {
      chatEl.removeEventListener('wheel', onWheel);
      chatEl.removeEventListener('touchstart', onTouchStart);
      chatEl.removeEventListener('touchmove', onTouchMove);
      chatEl.removeEventListener('touchend', onTouchEnd);
      chatEl.removeEventListener('pointerdown', onPointerDown);
      chatEl.removeEventListener('scroll', onScroll);
      delete chatEl.scrollTop;
    });
  },
};
