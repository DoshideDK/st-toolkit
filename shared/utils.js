/**
 * 全仓共享纯工具函数（跨模块复用，零 UI / Vue 依赖）。
 */

export function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function isIOSDevice() {
  if (typeof navigator === 'undefined') return false;
  const ua = navigator.userAgent || '';
  if (/iPhone|iPad|iPod/i.test(ua)) return true;
  return navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1;
}

export function isPageInBackground() {
  if (typeof document === 'undefined') return false;
  return document.hidden === true || document.visibilityState === 'hidden';
}

/**
 * 计算将目标楼层定位到视口顶部合适阅读位置的目标 scrollTop：
 * - 短消息（高度 < 75% 视口）：顶部留 min(60, 15% 视口) 间距，处于末尾时自然贴底；
 * - 长消息（高度 >= 75% 视口）：顶部对齐到视口顶部偏下 16px，从头看清整条回复。
 * - 可通过 offset 覆盖默认间距（如固定 16px）。
 */
export function computeFocusScrollTop(chatEl, mesEl, currentScrollTop, { offset = null } = {}) {
  if (!chatEl || !mesEl) return null;
  const chatRect = chatEl.getBoundingClientRect?.();
  const mesRect = mesEl.getBoundingClientRect?.();
  if (!chatRect || !mesRect) return null;

  const vh = chatEl.clientHeight || chatRect.height || 0;
  const desiredOffset =
    typeof offset === 'number' && Number.isFinite(offset)
      ? offset
      : mesRect.height < vh * 0.75
        ? Math.min(60, vh * 0.15)
        : 16;
  const nextScrollTop = currentScrollTop + (mesRect.top - chatRect.top) - desiredOffset;
  const maxScrollTop = Math.max(0, (chatEl.scrollHeight || 0) - vh);
  return maxScrollTop > 0 ? Math.min(maxScrollTop, Math.max(0, nextScrollTop)) : Math.max(0, nextScrollTop);
}

/**
 * 将聊天视口滚动定位到指定楼层，支持显式滚动事件通知、可选闪烁高亮与次帧稳态对齐。
 */
export function scrollChatToMessage(
  mesId,
  { bus = null, offset = null, flashClass = '', flashDurationMs = 1400, stabilize = false } = {},
) {
  bus?.emit?.('chat:explicit-scroll', { mesId });

  const apply = () => {
    if (typeof document === 'undefined') return false;
    const chatEl = document.getElementById('chat');
    const mesEl = document.querySelector(`#chat > .mes[mesid="${mesId}"]`);
    if (!chatEl || !mesEl) return false;

    const target = computeFocusScrollTop(chatEl, mesEl, chatEl.scrollTop, { offset });
    if (target !== null) {
      chatEl.scrollTop = target;
    }

    if (flashClass) {
      mesEl.classList.remove(flashClass);
      void mesEl.offsetWidth;
      mesEl.classList.add(flashClass);
      window.setTimeout(() => mesEl.classList.remove(flashClass), flashDurationMs);
    }
    return true;
  };

  const ok = apply();
  if (stabilize && typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function') {
    window.requestAnimationFrame(() => apply());
  }
  return ok;
}
