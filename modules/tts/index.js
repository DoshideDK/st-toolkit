/**
 * TTS Gateway 扩展模块
 *
 * 1. 注册「TTS Gateway」TTS Provider，对接统一语音网关 SpeechIR（/api/ir/speech）与音色库（/api/voices）。
 * 2. 提供多角色听书模式（listen）：直接调用网关 /api/listening（支持流式 WAV 边下边播、204 静默与按聊天绑定预设）。
 */

import { LOG_PREFIX, SETTINGS_KEY } from '../../core/meta.js';
import {
  DEFAULT_GATEWAY_SETTINGS,
  TTS_GATEWAY_PROVIDER_NAME,
  cleanStMessageText,
  requestListening,
} from './gateway-client.js';
import { createGatewayTtsProviderClass } from './gateway-provider.js';
import { createGatewayPlayer } from './player.js';
import { renderGatewayTtsSettings } from './settings-ui.js';

const CHAT_PRESET_METADATA_KEY = `${SETTINGS_KEY}_tts_preset_id`;

let providerRegistered = false;
let activeSettings = null;
let activeSt = null;
let syncPresetUiCallback = null;
let refreshPresetUiCallback = null;
const player = createGatewayPlayer();

export function getProviderSettings(st) {
  const extTts = st?.getContext?.()?.extensionSettings?.tts;
  const saved = extTts?.[TTS_GATEWAY_PROVIDER_NAME] || {};
  return { ...DEFAULT_GATEWAY_SETTINGS, ...saved };
}

function getPlaybackRate(st) {
  const rate = Number(st?.getContext?.()?.extensionSettings?.tts?.playback_rate);
  return Number.isFinite(rate) && rate > 0 ? rate : 1;
}

export function getChatPresetId(st) {
  const meta = st?.getContext?.()?.chatMetadata;
  const val = meta?.[CHAT_PRESET_METADATA_KEY];
  return typeof val === 'string' ? val.trim() : '';
}

export function setChatPresetId(st, presetId) {
  const ctx = st?.getContext?.();
  if (!ctx?.chatMetadata) return;
  const cleaned = String(presetId ?? '').trim();
  if (cleaned) {
    ctx.chatMetadata[CHAT_PRESET_METADATA_KEY] = cleaned;
  } else {
    delete ctx.chatMetadata[CHAT_PRESET_METADATA_KEY];
  }
  ctx.saveChat?.();
}

export function resolveEffectivePresetId(st, settings) {
  return getChatPresetId(st) || String(settings?.presetId ?? '').trim();
}

function resolveMessageText(st, message) {
  if (!message) return '';
  const narrateTranslatedOnly = Boolean(
    st?.getContext?.()?.extensionSettings?.tts?.narrate_translated_only,
  );
  const raw = narrateTranslatedOnly
    ? message?.extra?.display_text || message.mes || ''
    : message.mes || '';
  return cleanStMessageText(String(raw));
}

/**
 * 使用多角色听书模式（/api/listening）播报一条消息文本。
 * @param {string} text
 * @param {{ interrupt?: boolean, st?: object, settings?: object, fetchImpl?: typeof fetch }} [opts]
 * @returns {boolean} 是否成功入队
 */
export function speakListenMessage(
  text,
  { interrupt = true, st = activeSt, settings = activeSettings, fetchImpl = fetch } = {},
) {
  if (!settings?.listenMode) return false;
  const cleaned = cleanStMessageText(text);
  if (!cleaned) return false;

  const providerSettings = getProviderSettings(st);
  const playbackRate = getPlaybackRate(st);
  const presetId = resolveEffectivePresetId(st, settings);
  const useStream = Boolean(providerSettings.stream) && providerSettings.format === 'wav';

  return player.enqueue(
    signal =>
      requestListening(
        providerSettings,
        {
          text: cleaned,
          presetId,
          narration: settings.narration !== false,
          dialogue: settings.dialogue !== false,
          standardQuotesOnly: Boolean(settings.standardQuotesOnly),
          stream: useStream,
        },
        { fetchImpl, signal },
      ),
    { playbackRate, stream: useStream, interrupt },
  );
}

function setProviderOptionVisible(visible) {
  if (typeof document === 'undefined' || typeof document.querySelector !== 'function') return;
  const opt = document.querySelector(`#tts_provider option[value="${TTS_GATEWAY_PROVIDER_NAME}"]`);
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
    const ProviderClass = createGatewayTtsProviderClass({
      saveTtsProviderSettings,
      getModuleSettings: () => activeSettings,
      onGatewayConfigChanged: () => {
        void refreshPresetUiCallback?.();
      },
    });
    registerTtsProvider(TTS_GATEWAY_PROVIDER_NAME, ProviderClass);
    providerRegistered = true;
    setProviderOptionVisible(true);
  } catch (err) {
    if (String(err?.message || err).includes('already registered')) {
      providerRegistered = true;
      setProviderOptionVisible(true);
      return;
    }
    console.warn(LOG_PREFIX, `[tts] 注册 ${TTS_GATEWAY_PROVIDER_NAME} 失败:`, err);
  }
}

/**
 * 捕获阶段拦截 .mes_narrate 点击，开启多角色听书模式时接管朗读避免重复播报。
 */
export function handleNarrateButtonClickCapture(
  e,
  { st = activeSt, settings = activeSettings, fetchImpl = fetch } = {},
) {
  if (!settings?.listenMode) return false;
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
  const handled = speakListenMessage(text, { interrupt: true, st, settings, fetchImpl });
  if (!handled) return false;

  e.preventDefault?.();
  e.stopPropagation?.();
  e.stopImmediatePropagation?.();
  return true;
}

export default {
  id: 'tts',
  name: 'TTS Gateway',
  description:
    '注册 TTS Gateway（对接 SpeechIR 与统一音色库），并提供基于 /api/listening 的多角色流式听书模式。',
  defaultSettings: {
    enabled: true,
    listenMode: false,
    autoPlay: true,
    narrateUser: false,
    narration: true,
    dialogue: true,
    standardQuotesOnly: false,
    presetId: '',
  },

  service: {
    speak: (text, opts) => speakListenMessage(text, opts),
    stop: () => player.stop(),
    isPlaying: () => player.isPlaying(),
  },

  renderSettings(container, ctx) {
    renderGatewayTtsSettings(container, ctx, {
      getProviderSettings,
      getChatPresetId,
      setChatPresetId,
      onPresetSyncRegister: fn => {
        syncPresetUiCallback = fn;
      },
      onPresetRefreshRegister: fn => {
        refreshPresetUiCallback = fn;
      },
    });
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
      if (!settings.listenMode || !settings.autoPlay) return;
      if (isUser && !settings.narrateUser) return;
      const msg = st.getContext()?.chat?.[messageId];
      if (!msg) return;
      if (msg.is_user && !settings.narrateUser) return;
      const text = resolveMessageText(st, msg);
      speakListenMessage(text, { interrupt: true, st, settings });
    };

    const unsubs = [
      eventTypes.CHARACTER_MESSAGE_RENDERED
        ? st.on(eventTypes.CHARACTER_MESSAGE_RENDERED, id => handleRendered(id, false))
        : null,
      eventTypes.USER_MESSAGE_RENDERED
        ? st.on(eventTypes.USER_MESSAGE_RENDERED, id => handleRendered(id, true))
        : null,
      eventTypes.CHAT_CHANGED
        ? st.on(eventTypes.CHAT_CHANGED, () => {
            player.stop();
            syncPresetUiCallback?.();
          })
        : null,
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
      syncPresetUiCallback = null;
      refreshPresetUiCallback = null;
      activeSettings = null;
      activeSt = null;
    });
  },

  disable() {
    player.stop();
    setProviderOptionVisible(false);
  },
};
