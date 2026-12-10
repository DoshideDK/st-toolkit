/**
 * 自定义 TTS (Custom TTS)
 *
 * 1. 注册「GSVI (Custom)」TTS Provider，集成新版 GSVI 接口（/config + /）与 Aidub Listening 接口（/listening）。
 * 2. 提供多角色 Custom Mode：按段落提取引号对话并根据旁白角色名自动匹配音色顺序播报。
 * 3. 可选过滤日文/法文引号，仅朗读标准中英文双引号。
 */

import { LOG_PREFIX } from '../../core/meta.js';
import { DEFAULT_CHAR_MAP, parseCustomModeSegments } from './parser.js';
import {
  CUSTOM_GSVI_PROVIDER_NAME,
  DEFAULT_GSVI_SETTINGS,
  buildGsviRequestUrl,
  createCustomGsviProviderClass,
} from './gsvi-provider.js';
import { createCustomTtsPlayer } from './player.js';
import { renderCustomTtsSettings } from './settings-ui.js';

let providerRegistered = false;
let activeSettings = null;
let activeSt = null;
const player = createCustomTtsPlayer();

function getProviderSettings(st) {
  const extTts = st?.getContext?.()?.extensionSettings?.tts;
  const saved = extTts?.[CUSTOM_GSVI_PROVIDER_NAME] || extTts?.GSVI || {};
  return { ...DEFAULT_GSVI_SETTINGS, ...saved };
}

function getPlaybackRate(st) {
  const rate = Number(st?.getContext?.()?.extensionSettings?.tts?.playback_rate);
  return Number.isFinite(rate) && rate > 0 ? rate : 1;
}

function resolveMessageText(st, message) {
  if (!message) return '';
  const narrateTranslatedOnly = Boolean(st?.getContext?.()?.extensionSettings?.tts?.narrate_translated_only);
  return String(narrateTranslatedOnly ? (message?.extra?.display_text || message.mes || '') : (message.mes || ''));
}

/**
 * 使用 Custom Mode 播报一条消息文本。
 * @param {string} text
 * @param {{ interrupt?: boolean, st?: object, settings?: object }} [opts]
 * @returns {boolean} 是否成功匹配并入队播放
 */
export function speakCustomModeMessage(text, { interrupt = false, st = activeSt, settings = activeSettings } = {}) {
  if (!settings?.customMode) return false;
  const segments = parseCustomModeSegments(text, settings.charMap);
  if (segments.length === 0) return false;

  const providerSettings = getProviderSettings(st);
  const playbackRate = getPlaybackRate(st);
  return player.enqueue(segments, {
    playbackRate,
    interrupt,
    buildUrl: seg => buildGsviRequestUrl(providerSettings, seg.text, seg.voiceId),
  });
}

function setProviderOptionVisible(visible) {
  if (typeof document === 'undefined' || typeof document.querySelector !== 'function') return;
  const opt = document.querySelector(`#tts_provider option[value="${CUSTOM_GSVI_PROVIDER_NAME}"]`);
  if (opt) {
    opt.hidden = !visible;
    opt.disabled = !visible;
  }
}

async function ensureProviderRegistered(st) {
  if (providerRegistered) {
    setProviderOptionVisible(true);
    return;
  }
  if (typeof st?.loadTtsModule !== 'function') return;
  try {
    const { registerTtsProvider, saveTtsProviderSettings } = await st.loadTtsModule();
    if (typeof registerTtsProvider !== 'function') return;
    const ProviderClass = createCustomGsviProviderClass({
      saveTtsProviderSettings,
      getModuleSettings: () => activeSettings,
    });
    registerTtsProvider(CUSTOM_GSVI_PROVIDER_NAME, ProviderClass);
    providerRegistered = true;
    setProviderOptionVisible(true);
  } catch (err) {
    if (String(err?.message || err).includes('already registered')) {
      providerRegistered = true;
      setProviderOptionVisible(true);
      return;
    }
    console.warn(LOG_PREFIX, '[custom-tts] 注册 GSVI (Custom) 失败:', err);
  }
}

/**
 * 捕获阶段拦截 .mes_narrate 点击，Custom Mode 开启时接管朗读避免重复播报。
 */
export function handleNarrateButtonClickCapture(e, { st = activeSt, settings = activeSettings } = {}) {
  if (!settings?.customMode) return false;
  const rawTarget = e?.target;
  const target = rawTarget?.nodeType === 1 ? rawTarget : rawTarget?.parentElement;
  if (!target || typeof target.closest !== 'function') return false;

  const btn = target.closest('.mes_narrate');
  if (!btn) return false;

  const mesEl = btn.closest('.mes');
  const mesId = Number(mesEl?.getAttribute?.('mesid'));
  if (!Number.isFinite(mesId)) return false;

  const msg = st?.getContext?.()?.chat?.[mesId];
  if (!msg) return false;

  const text = resolveMessageText(st, msg);
  const handled = speakCustomModeMessage(text, { interrupt: true, st, settings });
  if (!handled) return false;

  e.preventDefault?.();
  e.stopPropagation?.();
  e.stopImmediatePropagation?.();
  return true;
}

export default {
  id: 'custom-tts',
  name: '自定义 TTS',
  description:
    '注册 GSVI (Custom)（支持标准 GSVI 与 Aidub /listening 双模式），并提供多角色自动匹配音色的 Custom Mode。',
  defaultSettings: {
    enabled: true,
    customMode: false,
    autoPlay: true,
    narrateUser: false,
    standardQuotesOnly: false,
    charMap: { ...DEFAULT_CHAR_MAP },
  },

  service: {
    speak: (text, opts) => speakCustomModeMessage(text, opts),
    stop: () => player.stop(),
    isPlaying: () => player.isPlaying(),
  },

  renderSettings(container, ctx) {
    renderCustomTtsSettings(container, ctx);
  },

  enable({ st, settings, onCleanup }) {
    activeSt = st;
    activeSettings = settings;

    ensureProviderRegistered(st);

    const onNarrateClick = e => handleNarrateButtonClickCapture(e, { st, settings });
    if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
      document.addEventListener('click', onNarrateClick, true);
    }

    const eventTypes = st?.getContext?.()?.eventTypes || {};
    const handleRendered = (messageId, isUser) => {
      if (!settings.customMode || !settings.autoPlay) return;
      if (isUser && !settings.narrateUser) return;
      const msg = st.getContext()?.chat?.[messageId];
      if (!msg) return;
      if (msg.is_user && !settings.narrateUser) return;
      const text = resolveMessageText(st, msg);
      speakCustomModeMessage(text, { interrupt: false, st, settings });
    };

    const unsubs = [
      eventTypes.CHARACTER_MESSAGE_RENDERED
        ? st.on(eventTypes.CHARACTER_MESSAGE_RENDERED, id => handleRendered(id, false))
        : null,
      eventTypes.USER_MESSAGE_RENDERED
        ? st.on(eventTypes.USER_MESSAGE_RENDERED, id => handleRendered(id, true))
        : null,
      eventTypes.CHAT_CHANGED ? st.on(eventTypes.CHAT_CHANGED, () => player.stop()) : null,
      eventTypes.MESSAGE_SWIPED ? st.on(eventTypes.MESSAGE_SWIPED, () => player.stop()) : null,
      eventTypes.MESSAGE_DELETED ? st.on(eventTypes.MESSAGE_DELETED, () => player.stop()) : null,
    ].filter(Boolean);

    onCleanup(() => {
      if (typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
        document.removeEventListener('click', onNarrateClick, true);
      }
      for (const unsub of unsubs) unsub();
      player.stop();
      setProviderOptionVisible(false);
      activeSettings = null;
      activeSt = null;
    });
  },

  disable() {
    player.stop();
    setProviderOptionVisible(false);
  },
};
