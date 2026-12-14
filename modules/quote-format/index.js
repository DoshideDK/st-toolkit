/**
 * 自定义优化 (Custom Optimizations)
 *
 * 1. 不再把 « » 与 『 』 包裹的内容渲染为 <q> 引号高亮。
 * 2. 把魔棒菜单中的「重新生成」固定在菜单最后。
 * 3. 编辑框按 Enter 确认、Shift+Enter 换行；编辑用户消息按 Enter 保存为新 Swipe 并发送。
 */

import { CSS_PREFIX } from '../../core/meta.js';

const REGISTRY_KEY = '__stkQuoteFormatHooks';
const GHOST_TEXTAREA_CLASS = `${CSS_PREFIX}-ghost-textarea`;
const GHOST_CARD_SELECTOR = `.${CSS_PREFIX}-ghost-card`;
const GHOST_EDITOR_SELECTOR = `.${CSS_PREFIX}-ghost-editor`;
const GHOST_SAVE_SELECTOR = `.${CSS_PREFIX}-ghost-save`;
const EDIT_SAVE_SWIPE_CLASS = `${CSS_PREFIX}-gs-edit-save-swipe`;
const EDIT_SAVE_SWIPE_SELECTOR = `.${EDIT_SAVE_SWIPE_CLASS}`;
const EDIT_TRIGGER_SELECTOR = `.mes_edit, .${CSS_PREFIX}-gs-mes-action-btn[data-action="edit"], .mes_reasoning_edit, .${CSS_PREFIX}-ghost-edit`;
const EDIT_CLOSE_SELECTOR = `.mes_edit_done, ${EDIT_SAVE_SWIPE_SELECTOR}, .mes_edit_cancel, .mes_reasoning_edit_done, .mes_reasoning_edit_cancel, ${GHOST_SAVE_SELECTOR}, .${CSS_PREFIX}-ghost-cancel`;
const RESTORE_CHECKPOINTS_MS = [50, 140];
const RESTORE_WINDOW_MS = 220;

let activeSt = null;
let preEditState = null;
let userInteractingUntil = 0;
let activeRestoreCleanup = null;
let touchStartY = null;
let isEnterConfirming = false;

const PAIRS = [
  ['\u00AB', '\uE000'], // «
  ['\u00BB', '\uE001'], // »
  ['\u300E', '\uE002'], // 『
  ['\u300F', '\uE003'], // 』
];
const ENCODE_RE = /[\u00AB\u00BB\u300E\u300F]/g;
const DECODE_RE = /[\uE000-\uE003]/g;
const ENCODE_MAP = Object.fromEntries(PAIRS);
const DECODE_MAP = Object.fromEntries(PAIRS.map(([a, b]) => [b, a]));

const encode = mes => mes.replace(ENCODE_RE, ch => ENCODE_MAP[ch]);
const decode = mes => mes.replace(DECODE_RE, ch => DECODE_MAP[ch]);

let $regenAnchor = null;
let menuObserver = null;

function installHooks(st) {
  let registry = window[REGISTRY_KEY];
  if (!registry) {
    registry = { encode: null, decode: null };
    window[REGISTRY_KEY] = registry;
    const { messageFormatter } = st.getContext();
    if (!messageFormatter) return;
    messageFormatter.addHook(mes => (registry.encode ? registry.encode(mes) : mes), {
      stage: messageFormatter.stage.AFTER_REGEX,
      order: messageFormatter.order.LATEST,
    });
    messageFormatter.addHook(mes => (registry.decode ? registry.decode(mes) : mes), {
      stage: messageFormatter.stage.AFTER_MARKDOWN,
      order: messageFormatter.order.EARLIEST,
    });
  }
  registry.encode = encode;
  registry.decode = decode;
}

function uninstallHooks() {
  const registry = window[REGISTRY_KEY];
  if (registry) {
    registry.encode = null;
    registry.decode = null;
  }
}

function keepRegenerateLast() {
  const regen = document.getElementById('option_regenerate');
  const parent = regen?.parentElement;
  if (parent && parent.lastElementChild !== regen) {
    parent.appendChild(regen);
  }
}

function moveRegenerate() {
  const $regen = $('#option_regenerate');
  if (!$regen.length) return;
  $regenAnchor = $('<span id="stk_quote_format_regen_anchor" hidden></span>').insertBefore($regen);
  keepRegenerateLast();
  menuObserver = new MutationObserver(keepRegenerateLast);
  menuObserver.observe($regen.parent()[0], { childList: true });
}

function restoreRegenerate() {
  menuObserver?.disconnect();
  menuObserver = null;
  if (!$regenAnchor) return;
  $('#option_regenerate').insertAfter($regenAnchor);
  $regenAnchor.remove();
  $regenAnchor = null;
}

function refreshDisplayed(st) {
  const ids = $('#chat > .mes')
    .map((_, el) => Number($(el).attr('mesid')))
    .get()
    .filter(Number.isFinite);
  for (const id of ids) {
    try {
      st.refreshMessage(id);
    } catch (_) {
      // 忽略单条刷新异常
    }
  }
}

function isElementVisible(el) {
  if (!el) return false;
  if (el.hidden) return false;
  if (typeof el.closest === 'function' && el.closest('[hidden]')) return false;
  if (typeof window !== 'undefined' && typeof window.getComputedStyle === 'function') {
    let cur = el;
    while (cur && cur.nodeType === 1) {
      const style = window.getComputedStyle(cur);
      if (style.display === 'none' || style.visibility === 'hidden') return false;
      cur = cur.parentElement;
    }
  }
  return true;
}

function findFirstVisible(root, selector) {
  if (!root || typeof root.querySelectorAll !== 'function') return null;
  const list = root.querySelectorAll(selector);
  for (const el of list) {
    if (isElementVisible(el)) return el;
  }
  return null;
}

function isUserMessageElement(mes) {
  return typeof mes?.getAttribute === 'function' && mes.getAttribute('is_user') === 'true';
}

function isSaveAsSwipeButton(el) {
  if (!el) return false;
  return Boolean(
    el.classList?.contains?.(EDIT_SAVE_SWIPE_CLASS) || el.matches?.(EDIT_SAVE_SWIPE_SELECTOR),
  );
}

/**
 * 根据触发事件的编辑框节点，查找对应的可见确认按钮。
 * 编辑用户消息时优先匹配「保存为新 Swipe 并自动发送」按钮，不可用时回退原生保存按钮。
 */
export function findEditorConfirmButton(target) {
  if (!target || target.tagName !== 'TEXTAREA' || !target.classList) return null;

  if (target.classList.contains('edit_textarea')) {
    const mes = target.closest?.('.mes');
    if (isUserMessageElement(mes)) {
      const saveAsSwipeBtn = findFirstVisible(mes, EDIT_SAVE_SWIPE_SELECTOR);
      if (saveAsSwipeBtn) return saveAsSwipeBtn;
    }
    return findFirstVisible(mes, '.mes_edit_done');
  }

  if (target.classList.contains('reasoning_edit_textarea')) {
    const mes = target.closest?.('.mes');
    // 单独编辑思考链时 .mes_reasoning_edit_done 可见；与正文同时编辑时由 .mes_edit_done 统一确认
    return (
      findFirstVisible(mes, '.mes_reasoning_edit_done') ||
      findFirstVisible(mes, '.mes_edit_done')
    );
  }

  if (target.classList.contains(GHOST_TEXTAREA_CLASS)) {
    const editor = target.closest?.(GHOST_EDITOR_SELECTOR);
    return findFirstVisible(editor, GHOST_SAVE_SELECTOR);
  }

  return null;
}

function getChatElement() {
  return typeof document !== 'undefined' && typeof document.getElementById === 'function'
    ? document.getElementById('chat')
    : null;
}

function readChatScrollTop(chatEl) {
  if (!chatEl) return 0;
  const desc =
    typeof Element !== 'undefined' ? Object.getOwnPropertyDescriptor(Element.prototype, 'scrollTop') : null;
  if (desc && typeof desc.get === 'function') {
    try {
      return desc.get.call(chatEl);
    } catch (_) {
      // 非真实 DOM 节点（例如单测 mock）直接回退属性读取
    }
  }
  return Number(chatEl.scrollTop) || 0;
}

function writeChatScrollTop(chatEl, value) {
  if (!chatEl || !Number.isFinite(value)) return;
  const clamped = Math.max(0, value);
  const desc =
    typeof Element !== 'undefined' ? Object.getOwnPropertyDescriptor(Element.prototype, 'scrollTop') : null;
  if (desc && typeof desc.set === 'function') {
    try {
      desc.set.call(chatEl, clamped);
      return;
    } catch (_) {
      // 非真实 DOM 节点（例如单测 mock）直接回退属性写入
    }
  }
  chatEl.scrollTop = clamped;
}

function resolveEditingRoot(target) {
  if (!target || typeof target.closest !== 'function') return null;
  if (target.classList?.contains?.(GHOST_TEXTAREA_CLASS)) {
    return target.closest(GHOST_CARD_SELECTOR) || target.closest(GHOST_EDITOR_SELECTOR);
  }
  return target.closest('.mes') || target.closest(GHOST_CARD_SELECTOR);
}

function hasOpenEditorInside(root) {
  if (!root || typeof root.querySelector !== 'function') return false;
  return Boolean(
    root.querySelector('.edit_textarea, .reasoning_edit_textarea') ||
      (root.classList?.contains?.('is-editing') && root.querySelector(`.${GHOST_TEXTAREA_CLASS}`)),
  );
}

function cancelActiveRestore() {
  if (typeof activeRestoreCleanup === 'function') {
    const fn = activeRestoreCleanup;
    activeRestoreCleanup = null;
    fn();
  }
}

function isPointerOnScrollbar(chatEl, e) {
  if (!chatEl || typeof chatEl.getBoundingClientRect !== 'function') return false;
  if (typeof e?.clientX !== 'number') return false;
  const rect = chatEl.getBoundingClientRect();
  return e.clientX >= rect.left + (chatEl.clientWidth || 0);
}

/**
 * 捕获按 Enter 确认瞬间的视口快照：
 * 记录当前 scrollTop，并优先锁定视口内非当前编辑节点的第一个可见元素，
 * 以兼容编辑节点位于视口上方/下方时的高度变化与零位移还原。
 */
export function captureConfirmViewportSnapshot(chatEl, editingRoot) {
  const scrollTop = readChatScrollTop(chatEl);
  const chatRect = chatEl?.getBoundingClientRect?.();
  let anchorEl = null;
  let anchorOffset = 0;

  if (chatRect && chatEl?.children) {
    const children = Array.from(chatEl.children);
    for (const child of children) {
      if (!child || child === editingRoot) continue;
      if (typeof child.getBoundingClientRect !== 'function') continue;
      const rect = child.getBoundingClientRect();
      if (!(rect.height > 0)) continue;
      if (rect.bottom > chatRect.top + 1 && rect.top < chatRect.bottom - 1) {
        anchorEl = child;
        anchorOffset = rect.top - chatRect.top;
        break;
      }
    }
  }

  return {
    mode: anchorEl ? 'anchor' : 'exact',
    scrollTop,
    anchorEl,
    anchorOffset,
  };
}

/**
 * 根据恢复目标计算并应用精确的 #chat 滚动位置。
 */
export function applyScrollRestoreTarget(chatEl, target) {
  if (!chatEl || !target) return false;
  if (target.mode === 'anchor' && target.anchorEl && target.anchorEl.isConnected !== false) {
    const chatRect = chatEl.getBoundingClientRect?.();
    const anchorRect = target.anchorEl.getBoundingClientRect?.();
    if (chatRect && anchorRect && Number.isFinite(anchorRect.top) && Number.isFinite(chatRect.top)) {
      const curTop = readChatScrollTop(chatEl);
      const nextTop = curTop + (anchorRect.top - chatRect.top) - target.anchorOffset;
      writeChatScrollTop(chatEl, nextTop);
      return true;
    }
  }
  if (Number.isFinite(target.scrollTop)) {
    writeChatScrollTop(chatEl, target.scrollTop);
    return true;
  }
  return false;
}

/**
 * 决定本次 Enter 确认应恢复的滚动基准：
 * - 若编辑期间用户未手动滚动 #chat，且存在同一节点的编辑前快照 -> 精确还原至点击编辑前的 scrollTop；
 * - 否则（用户已主动滑动页面，如把编辑 UI 划出或滑到顶部）-> 锚定按 Enter 瞬间的视口位置。
 */
export function resolveEnterRestoreTarget(chatEl, editingRoot, savedPreEdit = preEditState) {
  if (!chatEl) return null;
  if (
    savedPreEdit &&
    editingRoot &&
    savedPreEdit.editingRoot === editingRoot &&
    !savedPreEdit.userScrolled &&
    Number.isFinite(savedPreEdit.scrollTop)
  ) {
    return {
      mode: 'exact',
      scrollTop: savedPreEdit.scrollTop,
    };
  }
  return captureConfirmViewportSnapshot(chatEl, editingRoot);
}

/**
 * 重置模块内部编辑滚动追踪状态（供测试与模块停用清理使用）。
 */
export function resetEditScrollState() {
  cancelActiveRestore();
  preEditState = null;
  userInteractingUntil = 0;
  touchStartY = null;
  isEnterConfirming = false;
}

/**
 * 在 Enter 确认编辑前后锁定 #chat 滚动位置，并在异步渲染稳定窗口内持续防漂移；
 * 一旦用户主动滚轮/触摸/拖拽滚动条立即放手。
 */
function beginEnterScrollRestore(chatEl, restoreTarget) {
  if (!chatEl || !restoreTarget) return () => {};
  cancelActiveRestore();

  const hasStyle = Boolean(chatEl.style && typeof chatEl.style === 'object');
  const prevOverflowAnchor = hasStyle ? chatEl.style.overflowAnchor : undefined;
  if (hasStyle) {
    chatEl.style.overflowAnchor = 'none';
  }

  let finished = false;
  const timers = [];
  const rafIds = [];
  let unsubUpdated = null;

  const apply = () => {
    if (finished) return;
    applyScrollRestoreTarget(chatEl, restoreTarget);
  };

  const cleanup = () => {
    if (finished) return;
    finished = true;
    for (const id of timers) clearTimeout(id);
    timers.length = 0;
    if (typeof window !== 'undefined' && typeof window.cancelAnimationFrame === 'function') {
      for (const id of rafIds) window.cancelAnimationFrame(id);
    }
    rafIds.length = 0;
    if (typeof unsubUpdated === 'function') {
      unsubUpdated();
      unsubUpdated = null;
    }
    if (hasStyle) {
      chatEl.style.overflowAnchor = prevOverflowAnchor || '';
    }
    if (activeRestoreCleanup === cleanup) {
      activeRestoreCleanup = null;
    }
  };

  activeRestoreCleanup = cleanup;

  const stCtx = activeSt?.getContext?.();
  const updatedEvent = stCtx?.eventTypes?.MESSAGE_UPDATED;
  if (updatedEvent && typeof activeSt?.on === 'function') {
    unsubUpdated = activeSt.on(updatedEvent, () => {
      apply();
    });
  }

  return () => {
    if (finished) return;
    apply();
    if (typeof queueMicrotask === 'function') {
      queueMicrotask(apply);
    }
    if (typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function') {
      const id1 = window.requestAnimationFrame(() => {
        apply();
        const id2 = window.requestAnimationFrame(apply);
        rafIds.push(id2);
      });
      rafIds.push(id1);
    }
    for (const delay of RESTORE_CHECKPOINTS_MS) {
      timers.push(setTimeout(apply, delay));
    }
    timers.push(setTimeout(cleanup, RESTORE_WINDOW_MS));
  };
}

function onDocumentClickCapture(e) {
  const rawTarget = e?.target;
  const target = rawTarget?.nodeType === 1 ? rawTarget : rawTarget?.parentElement;
  if (!target || typeof target.closest !== 'function') return;

  if (!isEnterConfirming && target.closest(EDIT_CLOSE_SELECTOR)) {
    preEditState = null;
    return;
  }

  const trigger = target.closest(EDIT_TRIGGER_SELECTOR);
  if (!trigger) return;

  const chatEl = getChatElement();
  if (!chatEl) return;

  const editingRoot = trigger.closest('.mes') || trigger.closest(GHOST_CARD_SELECTOR);
  if (!editingRoot) return;

  // 若该楼层已处于编辑态，或同一次点击链（如左下角编辑按钮同步触发原生 .mes_edit）刚捕获过快照，保留首次快照
  const now = Date.now();
  if (hasOpenEditorInside(editingRoot)) return;
  if (preEditState && preEditState.editingRoot === editingRoot && now - preEditState.capturedAt < 120) {
    return;
  }

  const top = readChatScrollTop(chatEl);
  userInteractingUntil = 0;
  preEditState = {
    editingRoot,
    scrollTop: top,
    capturedAt: now,
    userScrolled: false,
    lastObservedTop: top,
  };
}

function attachChatScrollTracking() {
  const chatEl = getChatElement();
  if (!chatEl || typeof chatEl.addEventListener !== 'function') {
    return () => {};
  }

  const markUserScrollIntent = (ms = 700) => {
    userInteractingUntil = Math.max(userInteractingUntil, Date.now() + ms);
    cancelActiveRestore();
  };

  const onWheel = () => {
    markUserScrollIntent(700);
  };

  const onTouchStart = e => {
    touchStartY = e?.touches?.[0]?.clientY ?? null;
  };

  const onTouchMove = e => {
    const curY = e?.touches?.[0]?.clientY;
    if (typeof touchStartY !== 'number' || typeof curY !== 'number' || Math.abs(curY - touchStartY) > 6) {
      markUserScrollIntent(800);
    }
  };

  const onTouchEnd = () => {
    touchStartY = null;
  };

  const onPointerDown = e => {
    if (isPointerOnScrollbar(chatEl, e)) {
      markUserScrollIntent(1000);
    }
  };

  const onScroll = () => {
    if (!preEditState) return;
    const curTop = readChatScrollTop(chatEl);
    if (
      !preEditState.userScrolled &&
      Date.now() <= userInteractingUntil &&
      Math.abs(curTop - preEditState.lastObservedTop) >= 2
    ) {
      preEditState.userScrolled = true;
    }
    preEditState.lastObservedTop = curTop;
  };

  chatEl.addEventListener('wheel', onWheel, { passive: true });
  chatEl.addEventListener('touchstart', onTouchStart, { passive: true });
  chatEl.addEventListener('touchmove', onTouchMove, { passive: true });
  chatEl.addEventListener('touchend', onTouchEnd, { passive: true });
  chatEl.addEventListener('pointerdown', onPointerDown, { passive: true });
  chatEl.addEventListener('scroll', onScroll, { passive: true });

  return () => {
    chatEl.removeEventListener('wheel', onWheel);
    chatEl.removeEventListener('touchstart', onTouchStart);
    chatEl.removeEventListener('touchmove', onTouchMove);
    chatEl.removeEventListener('touchend', onTouchEnd);
    chatEl.removeEventListener('pointerdown', onPointerDown);
    chatEl.removeEventListener('scroll', onScroll);
  };
}

/**
 * 编辑框按键处理：纯 Enter 确认，Shift+Enter 放行换行，输入法组合及其他修饰键放行。
 * 确认前后精准保持编辑前/确认瞬间的滚动位置，消除长消息与划出编辑区时的滚动偏移。
 */
export function handleEditorEnterKeydown(e) {
  if (!e || e.key !== 'Enter') return false;
  if (e.shiftKey || e.ctrlKey || e.altKey || e.metaKey) return false;
  if (e.isComposing || e.keyCode === 229) return false;

  const confirmBtn = findEditorConfirmButton(e.target);
  if (!confirmBtn) return false;

  e.preventDefault?.();
  e.stopPropagation?.();
  e.stopImmediatePropagation?.();

  const isSaveAsSwipe = isSaveAsSwipeButton(confirmBtn);
  const chatEl = getChatElement();
  const editingRoot = resolveEditingRoot(e.target);
  const restoreTarget = isSaveAsSwipe
    ? null
    : resolveEnterRestoreTarget(chatEl, editingRoot, preEditState);
  preEditState = null;

  // 先失焦，避免编辑框在视口外被移除时触发浏览器焦点回滚
  e.target?.blur?.();

  const armRestore = restoreTarget ? beginEnterScrollRestore(chatEl, restoreTarget) : null;
  isEnterConfirming = true;
  try {
    confirmBtn.click?.();
  } finally {
    isEnterConfirming = false;
  }
  armRestore?.();
  return true;
}

export default {
  id: 'quote-format',
  name: '自定义优化',
  description:
    '不再将 « » 与 『 』 高亮为引号；将魔棒菜单中的「重新生成」固定在末尾；编辑框按 Enter 确认、Shift+Enter 换行，编辑用户消息按 Enter 保存为新 Swipe 并发送。',
  defaultSettings: {
    enabled: true,
  },

  enable({ st, onCleanup }) {
    activeSt = st;
    installHooks(st);
    moveRegenerate();
    refreshDisplayed(st);
    document.addEventListener('keydown', handleEditorEnterKeydown, true);
    document.addEventListener('click', onDocumentClickCapture, true);
    const detachChatTracking = attachChatScrollTracking();
    onCleanup(() => {
      document.removeEventListener('keydown', handleEditorEnterKeydown, true);
      document.removeEventListener('click', onDocumentClickCapture, true);
      detachChatTracking();
      resetEditScrollState();
      activeSt = null;
    });
  },

  disable({ st }) {
    uninstallHooks();
    restoreRegenerate();
    refreshDisplayed(st);
  },
};
