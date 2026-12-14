/**
 * 统一的 Shadow DOM + Vue 3 挂载宿主。
 * - 自动注入 UnoCSS 与 SillyTavern 主题变量桥接样式（零全局样式污染）
 * - 为 Reka UI Portal 提供位于 ShadowRoot 内部的挂载目标
 * - 拦截冒泡出 ShadowRoot 的键盘事件，防止 SillyTavern 全局快捷键误触发
 */
import 'virtual:uno.css';
import './shadow-base.css';

import { createApp, h, reactive } from 'vue';
import { CSS_PREFIX } from '../core/meta.js';

export const PORTAL_TARGET_KEY = Symbol('stk-portal-target');

const BUILD_TAG = typeof __STK_BUILD__ === 'string' && __STK_BUILD__ ? `?v=${__STK_BUILD__}` : '';

function resolveShadowCssUrl() {
  try {
    // 通过变量间接构造 URL，避免 Vite 静态资源分析把运行期生成的 shadow.css 误判为动态 glob
    const rel = `./shadow.css${BUILD_TAG}`;
    const base = import.meta.url;
    return new URL(rel, base).href;
  } catch {
    return '';
  }
}

function isEditableElement(node) {
  if (!node || typeof node !== 'object') return false;
  const tag = node.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
  return Boolean(node.isContentEditable);
}

/**
 * 在独立 Shadow DOM 中挂载 Vue 3 组件，返回可热更新 props 与彻底卸载的句柄。
 * @param {object} Component Vue 组件
 * @param {object} [initialProps] 初始 props
 * @param {{
 *   id?: string,
 *   target?: HTMLElement,
 *   injectCss?: boolean,
 *   isolateKeyboard?: 'always' | 'editable' | 'none',
 * }} [options]
 */
export function mountShadowApp(Component, initialProps = {}, options = {}) {
  const {
    id = '',
    target = document.body,
    injectCss = true,
    isolateKeyboard = 'editable',
    hostVars = null,
  } = options;

  const host = document.createElement('div');
  if (id) host.id = id;
  host.className = `${CSS_PREFIX}-shadow-host`;
  host.style.setProperty('display', 'contents', 'important');
  if (hostVars && typeof hostVars === 'object') {
    for (const [key, val] of Object.entries(hostVars)) {
      host.style.setProperty(key, val);
    }
  }
  target.appendChild(host);

  const shadowRoot = host.attachShadow({ mode: 'open' });

  if (injectCss) {
    const cssUrl = resolveShadowCssUrl();
    if (cssUrl) {
      const link = document.createElement('link');
      link.rel = 'stylesheet';
      link.href = cssUrl;
      shadowRoot.appendChild(link);
    }
  }

  const appRoot = document.createElement('div');
  appRoot.className = `${CSS_PREFIX}-app-root`;
  shadowRoot.appendChild(appRoot);

  const portalRoot = document.createElement('div');
  portalRoot.className = `${CSS_PREFIX}-portal-root`;
  shadowRoot.appendChild(portalRoot);

  // 防止 Shadow DOM 内输入法/方向键冒泡后被 retarget 为 host 触发 ST 全局快捷键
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

  if (isolateKeyboard !== 'none') {
    shadowRoot.addEventListener('keydown', onKeyEvent);
    shadowRoot.addEventListener('keyup', onKeyEvent);
    shadowRoot.addEventListener('keypress', onKeyEvent);
  }

  const propsState = reactive({ ...(initialProps || {}) });
  const app = createApp({
    name: 'StkShadowHostWrapper',
    render() {
      return h(Component, propsState);
    },
  });

  app.provide(PORTAL_TARGET_KEY, portalRoot);
  app.mount(appRoot);

  let unmounted = false;
  return {
    app,
    host,
    shadowRoot,
    portalRoot,
    updateProps(nextProps = {}) {
      if (unmounted) return;
      Object.assign(propsState, nextProps);
    },
    unmount() {
      if (unmounted) return;
      unmounted = true;
      if (isolateKeyboard !== 'none') {
        shadowRoot.removeEventListener('keydown', onKeyEvent);
        shadowRoot.removeEventListener('keyup', onKeyEvent);
        shadowRoot.removeEventListener('keypress', onKeyEvent);
      }
      try {
        app.unmount();
      } finally {
        host.remove();
      }
    },
  };
}
