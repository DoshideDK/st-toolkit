/**
 * 自定义优化 (Custom Optimizations)
 *
 * 1. 不再把 « » 与 『 』 包裹的内容渲染为 <q> 引号高亮。
 * 2. 把魔棒菜单中的「重新生成」固定在菜单最后。
 * 3. 编辑框（消息编辑框、思考链编辑框、幽灵摘要编辑框）按 Enter 确认、Shift+Enter 换行。
 */

import { CSS_PREFIX } from '../../core/meta.js';

const REGISTRY_KEY = '__stkQuoteFormatHooks';
const GHOST_TEXTAREA_CLASS = `${CSS_PREFIX}-ghost-textarea`;
const GHOST_EDITOR_SELECTOR = `.${CSS_PREFIX}-ghost-editor`;
const GHOST_SAVE_SELECTOR = `.${CSS_PREFIX}-ghost-save`;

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

/**
 * 根据触发事件的编辑框节点，查找对应的可见确认按钮。
 */
export function findEditorConfirmButton(target) {
  if (!target || target.tagName !== 'TEXTAREA' || !target.classList) return null;

  if (target.classList.contains('edit_textarea')) {
    const mes = target.closest?.('.mes');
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

/**
 * 编辑框按键处理：纯 Enter 确认，Shift+Enter 放行换行，输入法组合及其他修饰键放行。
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
  confirmBtn.click?.();
  return true;
}

export default {
  id: 'quote-format',
  name: '自定义优化',
  description:
    '不再将 « » 与 『 』 高亮为引号；将魔棒菜单中的「重新生成」固定在末尾；编辑框按 Enter 确认、Shift+Enter 换行。',
  defaultSettings: {
    enabled: true,
  },

  enable({ st, onCleanup }) {
    installHooks(st);
    moveRegenerate();
    refreshDisplayed(st);
    document.addEventListener('keydown', handleEditorEnterKeydown, true);
    onCleanup(() => {
      document.removeEventListener('keydown', handleEditorEnterKeydown, true);
    });
  },

  disable({ st }) {
    uninstallHooks();
    restoreRegenerate();
    refreshDisplayed(st);
  },
};
