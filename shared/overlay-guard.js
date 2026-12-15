/**
 * 统一的浮层、弹窗与 Shadow DOM 交互隔离守卫（纯 JS，零 Vue / CSS 依赖）。
 *
 * 职责：
 * 1. 维护已隔离的 ShadowRoot / 浮窗表面集合，供本扩展全局捕获监听器判断事件或焦点是否位于扩展弹窗/浮窗内。
 * 2. 维护打开中的模态弹窗 LIFO 栈：有模态弹窗打开时，自动挂接捕获阶段守卫，阻止键盘、Tab 焦点逃逸、
 *    焦点跑偏与移动端左右滑手势穿透到 SillyTavern 原生界面，并在栈空时无痕卸载全部全局监听。
 */
import { getDeepActiveElement, isEditableElement } from './utils.js';

const isolatedSurfaces = new Set();
const activeModals = [];
let modalGuardInstalled = false;

const FOCUSABLE_SELECTOR = [
  'a[href]',
  'button:not([disabled])',
  'input:not([disabled]):not([type="hidden"])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  '[tabindex]:not([tabindex="-1"])',
  '[contenteditable="true"]',
].join(', ');

function getEventPath(event) {
  if (!event) return [];
  if (typeof event.composedPath === 'function') {
    const path = event.composedPath();
    if (Array.isArray(path) && path.length > 0) return path;
  }
  return event.target ? [event.target] : [];
}

function isInsideNativeDialog(node) {
  if (!node || typeof node !== 'object') return false;
  if (typeof node.closest === 'function') {
    return Boolean(node.closest('dialog[open]'));
  }
  return false;
}

function isEventInsideNativeDialog(event) {
  return getEventPath(event).some(isInsideNativeDialog);
}

function isNodeContainedBySurface(node, surface) {
  if (!node || !surface) return false;
  if (node === surface) return true;
  if (typeof surface.contains === 'function') {
    try {
      if (surface.contains(node)) return true;
    } catch {
      // ignore cross-realm / non-Node objects
    }
  }
  return false;
}

/**
 * 判断节点是否位于任意已注册的隔离表面内（支持跨多层 Shadow DOM 向上解析）。
 */
export function isNodeInIsolatedSurface(node) {
  if (!node || isolatedSurfaces.size === 0) return false;
  let cur = node;
  const seen = new Set();
  while (cur && !seen.has(cur)) {
    seen.add(cur);
    if (isolatedSurfaces.has(cur)) return true;
    if (cur.shadowRoot && isolatedSurfaces.has(cur.shadowRoot)) return true;
    for (const surface of isolatedSurfaces) {
      if (isNodeContainedBySurface(cur, surface)) return true;
    }
    const root = typeof cur.getRootNode === 'function' ? cur.getRootNode() : null;
    if (root && root !== cur) {
      if (isolatedSurfaces.has(root)) return true;
      if (root.host) {
        cur = root.host;
        continue;
      }
    }
    cur = cur.parentNode || cur.host || null;
  }
  return false;
}

/**
 * 注册一个需要完全隔离宿主交互的 ShadowRoot 或浮窗容器，返回注销函数。
 */
export function registerIsolatedSurface(surface) {
  if (!surface) return () => {};
  isolatedSurfaces.add(surface);
  return () => {
    isolatedSurfaces.delete(surface);
  };
}

/**
 * 判断事件是否源自任意已注册的隔离表面内。
 */
export function isEventInIsolatedSurface(event) {
  if (!event || isolatedSurfaces.size === 0) return false;
  for (const node of getEventPath(event)) {
    if (isNodeInIsolatedSurface(node)) return true;
  }
  return false;
}

/**
 * 判断当前焦点是否位于任意已注册的隔离表面内。
 */
export function isFocusInIsolatedSurface() {
  if (typeof document === 'undefined' || isolatedSurfaces.size === 0) return false;
  const deep = getDeepActiveElement(document);
  if (deep && isNodeInIsolatedSurface(deep)) return true;
  const top = document.activeElement;
  if (top && top !== deep && isNodeInIsolatedSurface(top)) return true;
  return false;
}

/**
 * 判断是否存在打开中的扩展模态弹窗。
 */
export function hasActiveModal() {
  return activeModals.length > 0;
}

/**
 * 判断指定弹窗项是否位于模态栈顶。
 */
export function isTopModal(entry) {
  return activeModals.length > 0 && activeModals[activeModals.length - 1] === entry;
}

/**
 * 统一门禁：有扩展模态弹窗打开、或当前事件/焦点位于扩展隔离弹窗/浮窗内时，阻止宿主级聊天快捷键与手势触发。
 */
export function shouldBlockHostInteraction(event = null) {
  if (hasActiveModal()) return true;
  if (event && isEventInIsolatedSurface(event)) return true;
  if (isFocusInIsolatedSurface()) return true;
  return false;
}

/**
 * 查询容器内可见且可聚焦元素，供弹窗 Tab 焦点陷阱使用。
 */
export function getFocusableElements(container) {
  if (!container || typeof container.querySelectorAll !== 'function') return [];
  const list = Array.from(container.querySelectorAll(FOCUSABLE_SELECTOR));
  return list.filter(el => {
    if (el.hasAttribute('disabled') || el.getAttribute('aria-hidden') === 'true') return false;
    if (typeof window !== 'undefined' && typeof window.getComputedStyle === 'function') {
      const style = window.getComputedStyle(el);
      if (style.display === 'none' || style.visibility === 'hidden') return false;
    }
    return true;
  });
}

function isEventInsideModal(event, modal) {
  if (!modal || typeof modal.containsNode !== 'function') return false;
  const path = getEventPath(event);
  for (const node of path) {
    if (modal.containsNode(node)) return true;
  }
  return false;
}

function shouldPreventOutsideKey(event, path) {
  if (path.some(node => isEditableElement(node, { includeVideo: true }))) {
    return true;
  }
  if (event.key === 'Enter') return true;
  if (event.ctrlKey || event.metaKey || event.altKey) {
    return false;
  }
  if (/^F\d+$/.test(String(event.key || ''))) {
    return false;
  }
  return true;
}

function focusModalEntry(modal, { edge = 'first' } = {}) {
  if (!modal) return;
  const focusables = typeof modal.getFocusableElements === 'function' ? modal.getFocusableElements() : [];
  if (focusables.length > 0) {
    const target = edge === 'last' ? focusables[focusables.length - 1] : focusables[0];
    target?.focus?.({ preventScroll: true });
    return;
  }
  modal.focusContainer?.();
}

function onModalKeyCapture(e) {
  if (activeModals.length === 0) return;
  if (isEventInsideNativeDialog(e)) return;

  const topModal = activeModals[activeModals.length - 1];
  const inside = isEventInsideModal(e, topModal);

  if (inside) {
    // 弹窗内部仅做 Tab 焦点陷阱，避免 Tab 跳出到 SillyTavern 原生界面
    if (e.type === 'keydown' && e.key === 'Tab' && !e.ctrlKey && !e.altKey && !e.metaKey) {
      const focusables = typeof topModal.getFocusableElements === 'function' ? topModal.getFocusableElements() : [];
      if (focusables.length === 0) {
        e.preventDefault();
        e.stopPropagation();
        topModal.focusContainer?.();
        return;
      }
      const active = getDeepActiveElement(document);
      const first = focusables[0];
      const last = focusables[focusables.length - 1];
      const idx = focusables.indexOf(active);
      if (e.shiftKey) {
        if (idx <= 0) {
          e.preventDefault();
          e.stopPropagation();
          last?.focus?.({ preventScroll: true });
        }
      } else if (idx === -1 || idx >= focusables.length - 1) {
        e.preventDefault();
        e.stopPropagation();
        first?.focus?.({ preventScroll: true });
      }
    }
    return;
  }

  // 事件落在顶层弹窗外部（例如焦点暂留在 document.body 或酒馆原生输入框）：彻底拦截，绝不穿透到 ST
  if (e.type === 'keydown' && e.key === 'Escape' && !e.isComposing) {
    e.preventDefault();
    e.stopPropagation();
    e.stopImmediatePropagation();
    topModal.onEscape?.(e);
    return;
  }

  if (e.type === 'keydown' && e.key === 'Tab' && !e.ctrlKey && !e.altKey && !e.metaKey) {
    e.preventDefault();
    e.stopPropagation();
    e.stopImmediatePropagation();
    focusModalEntry(topModal, { edge: e.shiftKey ? 'last' : 'first' });
    return;
  }

  const path = getEventPath(e);
  if (shouldPreventOutsideKey(e, path)) {
    e.preventDefault();
  }
  e.stopPropagation();
  e.stopImmediatePropagation();
}

function onModalFocusInCapture(e) {
  if (activeModals.length === 0) return;
  if (isEventInsideNativeDialog(e)) return;

  const topModal = activeModals[activeModals.length - 1];
  if (isEventInsideModal(e, topModal)) return;

  topModal.focusContainer?.();
}

function onModalTouchSwipeCapture(e) {
  if (activeModals.length === 0) return;
  e.preventDefault();
  e.stopPropagation();
  e.stopImmediatePropagation();
}

function installModalGuard() {
  if (modalGuardInstalled || typeof document === 'undefined') return;
  modalGuardInstalled = true;
  document.addEventListener('keydown', onModalKeyCapture, true);
  document.addEventListener('keyup', onModalKeyCapture, true);
  document.addEventListener('keypress', onModalKeyCapture, true);
  document.addEventListener('focusin', onModalFocusInCapture, true);
  document.addEventListener('swiped-left', onModalTouchSwipeCapture, true);
  document.addEventListener('swiped-right', onModalTouchSwipeCapture, true);
}

function uninstallModalGuard() {
  if (!modalGuardInstalled || typeof document === 'undefined') return;
  modalGuardInstalled = false;
  document.removeEventListener('keydown', onModalKeyCapture, true);
  document.removeEventListener('keyup', onModalKeyCapture, true);
  document.removeEventListener('keypress', onModalKeyCapture, true);
  document.removeEventListener('focusin', onModalFocusInCapture, true);
  document.removeEventListener('swiped-left', onModalTouchSwipeCapture, true);
  document.removeEventListener('swiped-right', onModalTouchSwipeCapture, true);
}

/**
 * 将打开中的模态弹窗压入隔离栈，返回幂等注销函数。
 */
export function registerActiveModal(entry) {
  if (!entry || typeof entry !== 'object') return () => {};
  activeModals.push(entry);
  if (activeModals.length === 1) {
    installModalGuard();
  }

  let released = false;
  return () => {
    if (released) return;
    released = true;
    const idx = activeModals.indexOf(entry);
    if (idx !== -1) {
      activeModals.splice(idx, 1);
    }
    if (activeModals.length === 0) {
      uninstallModalGuard();
    } else {
      const nextTop = activeModals[activeModals.length - 1];
      const deep = typeof document !== 'undefined' ? getDeepActiveElement(document) : null;
      if (!deep || !nextTop.containsNode?.(deep)) {
        nextTop.focusContainer?.();
      }
    }
  };
}
