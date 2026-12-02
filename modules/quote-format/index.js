/**
 * 引号格式 (Quote Format)
 *
 * 1. 不再把 « » 与 『 』 包裹的内容渲染为 <q> 引号高亮。
 * 2. 把魔棒菜单中的「重新生成」固定在菜单最后。
 */

const REGISTRY_KEY = '__stkQuoteFormatHooks';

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

export default {
  id: 'quote-format',
  name: '引号格式',
  description: '不再将 « » 与 『 』 高亮为引号；将魔棒菜单中的「重新生成」固定在末尾。',
  defaultSettings: {
    enabled: true,
  },

  enable({ st }) {
    installHooks(st);
    moveRegenerate();
    refreshDisplayed(st);
  },

  disable({ st }) {
    uninstallHooks();
    restoreRegenerate();
    refreshDisplayed(st);
  },
};
