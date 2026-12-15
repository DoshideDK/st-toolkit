/**
 * 统一的 Shadow DOM + Vue 3 挂载宿主。
 * - 将编译后的 UnoCSS 与组件样式通过 adoptedStyleSheets 同步注入，零网络往返、零无样式闪烁（FOUC）
 * - 为 Reka UI Portal 提供位于 ShadowRoot 内部的挂载目标
 * - 拦截冒泡出 ShadowRoot 的键盘事件，防止 SillyTavern 全局快捷键误触发
 */
import './shadow-base.css';
import 'virtual:uno.css';

import { createApp, h, shallowReactive } from 'vue';
import { CSS_PREFIX } from '../core/meta.js';
import { registerIsolatedSurface } from './overlay-guard.js';
import { isEditableElement } from './utils.js';

export const PORTAL_TARGET_KEY = Symbol('stk-portal-target');

// 在事件离开 ShadowRoot 之前快照原始 composedPath，确保异步延迟触发（如移动端 touch）也能准确穿透事件重定向
const SHADOW_EVENT_PATHS = new WeakMap();

/**
 * 判断 Reka UI 的 interactOutside / pointerDownOutside 事件原始落点是否在指定元素内。
 * 兼容 Shadow DOM 与移动端异步触摸事件，避免再次点击 Trigger 时先被 DismissableLayer 误关又被 click 立刻重开。
 */
export function isEventInsideElement(interactEvent, el) {
  if (!el || !interactEvent) return false;
  const orig = interactEvent.detail?.originalEvent || interactEvent;
  const cachedPath = SHADOW_EVENT_PATHS.get(orig);
  if (cachedPath && cachedPath.includes(el)) return true;
  if (typeof orig.composedPath === 'function') {
    const livePath = orig.composedPath();
    if (livePath.includes(el)) return true;
  }
  const target = orig.target || interactEvent.target;
  return Boolean(target && typeof el.contains === 'function' && el.contains(target));
}

// 生产构建时由 vite.config.mjs 在 generateBundle 阶段替换为压缩后的完整 Shadow CSS 字符串
const SHADOW_CSS_BOX = { text: '__STK_INLINE_SHADOW_CSS_PLACEHOLDER__' };

function readInlinedCss() {
  const css = SHADOW_CSS_BOX.text;
  if (!css || css.startsWith('__STK_INLINE_')) return '';
  return css;
}

let sharedStyleSheet = null;

function getSharedStyleSheet() {
  const css = readInlinedCss();
  if (!css) return null;
  if (sharedStyleSheet) return sharedStyleSheet;
  if (typeof CSSStyleSheet === 'function' && typeof CSSStyleSheet.prototype.replaceSync === 'function') {
    try {
      const sheet = new CSSStyleSheet();
      sheet.replaceSync(css);
      sharedStyleSheet = sheet;
      return sheet;
    } catch {
      return null;
    }
  }
  return null;
}

// 扩展加载后利用空闲帧预先解析 CSSStyleSheet，首次点击打开弹窗时 0ms 样式开销
if (typeof window !== 'undefined') {
  const prewarm = () => {
    try {
      getSharedStyleSheet();
    } catch {
      // ignore
    }
  };
  if (typeof window.requestIdleCallback === 'function') {
    window.requestIdleCallback(prewarm, { timeout: 1500 });
  } else {
    window.setTimeout(prewarm, 0);
  }
}

function attachShadowStyles(shadowRoot, overrideCss = null) {
  const css = typeof overrideCss === 'string' ? overrideCss : readInlinedCss();
  if (!css) return;
  if (overrideCss === null) {
    const sheet = getSharedStyleSheet();
    if (sheet && 'adoptedStyleSheets' in shadowRoot) {
      shadowRoot.adoptedStyleSheets = [sheet];
      return;
    }
  } else if (
    'adoptedStyleSheets' in shadowRoot &&
    typeof CSSStyleSheet === 'function' &&
    typeof CSSStyleSheet.prototype.replaceSync === 'function'
  ) {
    try {
      const sheet = new CSSStyleSheet();
      sheet.replaceSync(css);
      shadowRoot.adoptedStyleSheets = [sheet];
      return;
    } catch {
      // 回退至同步 <style>
    }
  }
  const style = document.createElement('style');
  style.textContent = css;
  shadowRoot.appendChild(style);
}

/**
 * 在独立 Shadow DOM 中挂载 Vue 3 组件，返回可热更新 props 与彻底卸载的句柄。
 * 当组件嵌套在滚动容器（如 ST 扩展抽屉）内时，传入 bodyPortal: true 可将
 * Reka UI Portal 挂载到 document.body 顶层的独立 ShadowRoot，避免弹层被裁切。
 */
export function mountShadowApp(Component, initialProps = {}, options = {}) {
  const {
    id = '',
    target = document.body,
    injectCss = true,
    cssText = null,
    isolateKeyboard = 'editable',
    hostVars = null,
    bodyPortal = false,
    layout = 'contents',
  } = options;

  const applyHostVars = el => {
    if (hostVars && typeof hostVars === 'object') {
      for (const [key, val] of Object.entries(hostVars)) {
        el.style.setProperty(key, val);
      }
    }
  };

  const host = document.createElement('div');
  if (id) host.id = id;
  host.className = `${CSS_PREFIX}-shadow-host`;
  if (layout === 'flex-col') {
    Object.assign(host.style, {
      display: 'flex',
      flexDirection: 'column',
      flex: '1 1 auto',
      minHeight: '0',
      width: '100%',
    });
  } else {
    host.style.setProperty('display', 'contents', 'important');
  }
  applyHostVars(host);

  const shadowRoot = host.attachShadow({ mode: 'open' });

  // 在挂入文档与挂载 Vue 之前同步应用样式表，彻底杜绝首帧 FOUC
  if (injectCss) {
    attachShadowStyles(shadowRoot, cssText);
  }

  const appRoot = document.createElement('div');
  appRoot.className = `${CSS_PREFIX}-app-root`;
  if (layout === 'flex-col') {
    Object.assign(appRoot.style, {
      display: 'flex',
      flexDirection: 'column',
      flex: '1 1 auto',
      minHeight: '0',
      width: '100%',
    });
  }
  shadowRoot.appendChild(appRoot);

  let portalHost = null;
  let portalShadowRoot = null;
  const portalRoot = document.createElement('div');
  portalRoot.className = `${CSS_PREFIX}-portal-root`;
  portalRoot.style.setProperty('display', 'contents', 'important');

  if (bodyPortal && target !== document.body && document.body) {
    portalHost = document.createElement('div');
    if (id) portalHost.id = `${id}_portal`;
    portalHost.className = `${CSS_PREFIX}-shadow-portal-host`;
    portalHost.style.setProperty('display', 'contents', 'important');
    applyHostVars(portalHost);
    portalShadowRoot = portalHost.attachShadow({ mode: 'open' });
    if (injectCss) {
      attachShadowStyles(portalShadowRoot, cssText);
    }
    portalShadowRoot.appendChild(portalRoot);
    document.body.appendChild(portalHost);
  } else {
    shadowRoot.appendChild(portalRoot);
  }

  const onKeyEvent = e => {
    if (isolateKeyboard === 'none') return;
    if (isolateKeyboard === 'always') {
      e.stopPropagation();
      return;
    }
    const path = typeof e.composedPath === 'function' ? e.composedPath() : [];
    if (path.some(isEditableElement)) {
      e.stopPropagation();
    }
  };

  const stopTouchSwipeBubble = e => {
    e.stopPropagation();
  };

  const recordShadowPath = e => {
    if (typeof e.composedPath === 'function') {
      SHADOW_EVENT_PATHS.set(e, e.composedPath());
    }
  };

  const keyRoots = portalShadowRoot ? [shadowRoot, portalShadowRoot] : [shadowRoot];
  const unregisterSurfaces = [];
  for (const root of keyRoots) {
    root.addEventListener('pointerdown', recordShadowPath, { capture: true, passive: true });
    root.addEventListener('focusin', recordShadowPath, { capture: true, passive: true });
    root.addEventListener('swiped-left', stopTouchSwipeBubble);
    root.addEventListener('swiped-right', stopTouchSwipeBubble);
    if (isolateKeyboard === 'always') {
      unregisterSurfaces.push(registerIsolatedSurface(root));
    }
  }
  if (isolateKeyboard !== 'none') {
    for (const root of keyRoots) {
      root.addEventListener('keydown', onKeyEvent);
      root.addEventListener('keyup', onKeyEvent);
      root.addEventListener('keypress', onKeyEvent);
    }
  }

  const propsState = shallowReactive({ ...(initialProps || {}) });
  const app = createApp({
    name: 'StkShadowHostWrapper',
    render() {
      return h(Component, propsState);
    },
  });

  app.provide(PORTAL_TARGET_KEY, portalRoot);
  target.appendChild(host);
  app.mount(appRoot);

  let unmounted = false;
  return {
    app,
    host,
    shadowRoot,
    portalRoot,
    portalHost,
    portalShadowRoot,
    updateProps(nextProps = {}) {
      if (unmounted) return;
      Object.assign(propsState, nextProps);
    },
    unmount() {
      if (unmounted) return;
      unmounted = true;
      try {
        for (const unregister of unregisterSurfaces) {
          unregister();
        }
        unregisterSurfaces.length = 0;
        for (const root of keyRoots) {
          root.removeEventListener('pointerdown', recordShadowPath, { capture: true });
          root.removeEventListener('focusin', recordShadowPath, { capture: true });
          root.removeEventListener('swiped-left', stopTouchSwipeBubble);
          root.removeEventListener('swiped-right', stopTouchSwipeBubble);
        }
        if (isolateKeyboard !== 'none') {
          for (const root of keyRoots) {
            root.removeEventListener('keydown', onKeyEvent);
            root.removeEventListener('keyup', onKeyEvent);
            root.removeEventListener('keypress', onKeyEvent);
          }
        }
        app.unmount();
      } finally {
        host.remove();
        portalHost?.remove();
      }
    },
  };
}

/**
 * 通用懒挂载 Shadow DOM 弹窗/窗口控制器工厂：
 * 首次 open 时挂载组件，后续热更新 props，统一托管 open / close / toggle / updateProps / destroy。
 */
export function createLazyShadowController(Component, { baseProps = {}, mountOptions = {} } = {}) {
  let hostHandle = null;
  let opened = false;
  let openNonce = 0;

  function open(extraProps = {}) {
    opened = true;
    openNonce += 1;
    const nextProps = {
      open: true,
      openNonce,
      ...extraProps,
    };
    if (!hostHandle) {
      hostHandle = mountShadowApp(
        Component,
        {
          ...baseProps,
          ...nextProps,
          onClose: () => close(),
        },
        mountOptions,
      );
      return;
    }
    hostHandle.updateProps(nextProps);
  }

  function close() {
    if (!opened) return;
    opened = false;
    hostHandle?.updateProps({ open: false });
  }

  function toggle(extraProps = {}) {
    if (opened) close();
    else open(extraProps);
  }

  function updateProps(nextProps = {}) {
    hostHandle?.updateProps(nextProps);
  }

  function destroy() {
    opened = false;
    hostHandle?.unmount();
    hostHandle = null;
  }

  return {
    open,
    close,
    toggle,
    updateProps,
    destroy,
    isOpen: () => opened,
  };
}
