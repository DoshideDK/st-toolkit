/**
 * 统一的 Shadow DOM + Vue 3 挂载宿主。
 * - 将编译后的 UnoCSS 与组件样式通过 adoptedStyleSheets 同步注入，零网络往返、零无样式闪烁（FOUC）
 * - 为 Reka UI Portal 提供位于 ShadowRoot 内部的挂载目标
 * - 拦截冒泡出 ShadowRoot 的键盘事件，防止 SillyTavern 全局快捷键误触发
 */
import 'virtual:uno.css';
import './shadow-base.css';

import { createApp, h, shallowReactive } from 'vue';
import { CSS_PREFIX } from '../core/meta.js';

export const PORTAL_TARGET_KEY = Symbol('stk-portal-target');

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

function isEditableElement(node) {
  if (!node || typeof node !== 'object') return false;
  const tag = node.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
  return Boolean(node.isContentEditable);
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
    displayContents = false,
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
  host.style.setProperty('display', 'contents', 'important');
  applyHostVars(host);

  const shadowRoot = host.attachShadow({ mode: 'open' });

  // 在挂入文档与挂载 Vue 之前同步应用样式表，彻底杜绝首帧 FOUC
  if (injectCss) {
    attachShadowStyles(shadowRoot, cssText);
  }

  const appRoot = document.createElement('div');
  appRoot.className = `${CSS_PREFIX}-app-root`;
  if (displayContents) {
    appRoot.style.setProperty('display', 'contents', 'important');
  }
  shadowRoot.appendChild(appRoot);

  let portalHost = null;
  let portalShadowRoot = null;
  const portalRoot = document.createElement('div');
  portalRoot.className = `${CSS_PREFIX}-portal-root`;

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

  const keyRoots = portalShadowRoot ? [shadowRoot, portalShadowRoot] : [shadowRoot];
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
      if (isolateKeyboard !== 'none') {
        for (const root of keyRoots) {
          root.removeEventListener('keydown', onKeyEvent);
          root.removeEventListener('keyup', onKeyEvent);
          root.removeEventListener('keypress', onKeyEvent);
        }
      }
      try {
        app.unmount();
      } finally {
        host.remove();
        portalHost?.remove();
      }
    },
  };
}
