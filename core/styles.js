import { CSS_PREFIX } from './meta.js';

const loadedStyles = new Map();

/**
 * 按模块动态挂载独立 CSS 文件（传 new URL('./style.css', import.meta.url).href）。
 */
export function loadStyle(styleId, href) {
  unloadStyle(styleId);
  const link = document.createElement('link');
  link.rel = 'stylesheet';
  link.href = href;
  link.dataset[`${CSS_PREFIX}Style`] = styleId;
  document.head.appendChild(link);
  loadedStyles.set(styleId, link);
  return link;
}

/**
 * 卸载指定模块样式，避免禁用模块后残留全局 CSS 影响。
 */
export function unloadStyle(styleId) {
  const existing = loadedStyles.get(styleId);
  if (existing) {
    existing.remove();
    loadedStyles.delete(styleId);
  }
}
