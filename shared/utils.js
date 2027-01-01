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

let pendingScrollStabilizeRafId = null;

/**
 * 将聊天视口滚动定位到指定楼层，支持显式滚动事件通知、可选闪烁高亮与次帧稳态对齐。
 */
export function scrollChatToMessage(
  mesId,
  { bus = null, offset = null, flashClass = '', flashDurationMs = 1400, stabilize = false } = {},
) {
  if (
    pendingScrollStabilizeRafId !== null &&
    typeof window !== 'undefined' &&
    typeof window.cancelAnimationFrame === 'function'
  ) {
    window.cancelAnimationFrame(pendingScrollStabilizeRafId);
    pendingScrollStabilizeRafId = null;
  }

  bus?.emit?.('chat:explicit-scroll', { mesId, offset, stabilize });

  let appliedScrollTop = null;
  const applyScroll = () => {
    if (typeof document === 'undefined') return null;
    const chatEl = document.getElementById('chat');
    const mesEl = document.querySelector(`#chat > .mes[mesid="${mesId}"]`);
    if (!chatEl || !mesEl) return null;

    const target = computeFocusScrollTop(chatEl, mesEl, chatEl.scrollTop, { offset });
    if (target !== null) {
      chatEl.scrollTop = target;
      appliedScrollTop = chatEl.scrollTop;
    }
    return { chatEl, mesEl };
  };

  const first = applyScroll();
  if (!first) return false;

  if (flashClass) {
    const { mesEl } = first;
    mesEl.classList.remove(flashClass);
    void mesEl.offsetWidth;
    mesEl.classList.add(flashClass);
    window.setTimeout(() => mesEl.classList.remove(flashClass), flashDurationMs);
  }

  if (stabilize && typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function') {
    pendingScrollStabilizeRafId = window.requestAnimationFrame(() => {
      pendingScrollStabilizeRafId = null;
      if (typeof document === 'undefined') return;
      const chatEl = document.getElementById('chat');
      if (!chatEl) return;
      // 若用户在首帧与次帧之间已手动滑离目标位置，次帧不再强拉回原楼层
      if (appliedScrollTop !== null && Math.abs(chatEl.scrollTop - appliedScrollTop) > 2) {
        return;
      }
      applyScroll();
    });
  }
  return true;
}

/**
 * 获取当前文档最深层聚焦元素，穿透任意层数的开放 Shadow DOM。
 */
export function getDeepActiveElement(root = typeof document !== 'undefined' ? document : null) {
  let cur = root?.activeElement ?? null;
  const seen = new Set();
  while (cur && cur.shadowRoot && cur.shadowRoot.activeElement && !seen.has(cur)) {
    seen.add(cur);
    cur = cur.shadowRoot.activeElement;
  }
  return cur;
}

/**
 * 判断节点是否为表单输入或可编辑元素。
 */
export function isEditableElement(node, { includeVideo = false } = {}) {
  if (!node || typeof node !== 'object') return false;
  if (includeVideo && typeof HTMLVideoElement !== 'undefined' && node instanceof HTMLVideoElement) {
    return true;
  }
  const tag = node.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
  return Boolean(node.isContentEditable);
}

/**
 * 判断当前文档焦点或事件原始目标是否位于输入/可编辑元素中（穿透 Shadow DOM）。
 */
export function isInputElementFocused({ allowIds = [], includeVideo = false, event = null } = {}) {
  if (event && typeof event.composedPath === 'function') {
    const path = event.composedPath();
    for (const node of path) {
      if (isEditableElement(node, { includeVideo })) {
        return !(allowIds.length > 0 && allowIds.includes(node.id));
      }
    }
  }
  if (typeof document === 'undefined') return false;
  const active = getDeepActiveElement(document);
  if (!active) return false;
  if (allowIds.length > 0 && allowIds.includes(active.id)) return false;
  return isEditableElement(active, { includeVideo });
}

/**
 * 创建按 key 串行化的异步任务队列，空闲后自动清理 key 避免 Map 泄漏。
 */
export function createKeyedQueue() {
  const queues = new Map();
  return function enqueue(key, fn) {
    const prev = queues.get(key) || Promise.resolve();
    const next = prev.then(fn, fn);
    const settled = next
      .catch(() => {})
      .finally(() => {
        if (queues.get(key) === settled) {
          queues.delete(key);
        }
      });
    queues.set(key, settled);
    return next;
  };
}

/**
 * 有限并发池：按序从 items 取任务交给 workerFn 执行，支持 AbortSignal 中断。
 */
export async function runConcurrencyPool(items, workerFn, { concurrency = 6, signal } = {}) {
  if (!Array.isArray(items) || items.length === 0) return [];
  const results = [];
  let cursor = 0;

  async function worker() {
    while (cursor < items.length) {
      if (signal?.aborted) return;
      const idx = cursor++;
      try {
        const val = await workerFn(items[idx], idx);
        if (val !== undefined) results.push(val);
      } catch (err) {
        if (err?.name === 'AbortError' || signal?.aborted) return;
      }
    }
  }

  const count = Math.max(1, Math.min(concurrency, items.length));
  const workers = [];
  for (let i = 0; i < count; i++) {
    workers.push(worker());
  }
  await Promise.all(workers);
  return results;
}

/**
 * 将指定命名空间的 jQuery 事件处理器提升至队列最前，用于抢占 ST 原生处理器。
 */
export function promoteJQueryEventHandlers(target, eventType, namespace = '') {
  try {
    const jq = typeof window !== 'undefined' ? window.jQuery || globalThis.$ : globalThis.$;
    const list = jq?._data?.(target, 'events')?.[eventType];
    if (!Array.isArray(list) || list.length < 2) return false;
    const ns = String(namespace || '').replace(/^\./, '');
    const ours = [];
    for (let i = list.length - 1; i >= 0; i--) {
      if (ns ? list[i]?.namespace === ns : i === list.length - 1) {
        ours.unshift(list.splice(i, 1)[0]);
      }
    }
    if (ours.length === 0) return false;
    list.unshift(...ours);
    return true;
  } catch {
    return false;
  }
}

/**
 * 触发浏览器下载文本/JSON 文件。
 */
export function downloadTextFile(filename, content, mime = 'application/json') {
  const type = mime.includes(';') ? mime : `${mime};charset=utf-8`;
  const blob = new Blob([content], { type });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 3000);
}

/**
 * 复制文本到剪贴板，在非安全上下文下自动回退 textarea + execCommand。
 */
export async function copyTextToClipboard(text) {
  const str = String(text ?? '');
  if (navigator?.clipboard?.writeText) {
    await navigator.clipboard.writeText(str);
    return;
  }
  const ta = document.createElement('textarea');
  ta.value = str;
  ta.style.cssText = 'position:fixed;opacity:0';
  document.body.appendChild(ta);
  ta.select();
  document.execCommand('copy');
  ta.remove();
}

/**
 * 深拷贝 JSON 可序列化数据并彻底剥离 Vue 响应式 Proxy，
 * 避免对响应式对象调用 structuredClone 抛出 DataCloneError 或把 Proxy 写入宿主设置。
 */
export function clonePlainData(value) {
  if (value === null || value === undefined || typeof value !== 'object') {
    return value;
  }
  return JSON.parse(JSON.stringify(value));
}
