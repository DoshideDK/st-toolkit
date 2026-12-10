/**
 * TTS Gateway 扩展模块
 *
 * 所有网关配置（Endpoint、API Token、默认后端、格式、语速、流式、听书预设与角色音色）
 * 统一收口在本模块管理，同时向 ST 原生 TTS 扩展注册极简「TTS Gateway」桥接 Provider。
 */

import { LOG_PREFIX, SETTINGS_KEY } from '../../core/meta.js';
import {
  DEFAULT_GATEWAY_SETTINGS,
  TTS_GATEWAY_PROVIDER_NAME,
  buildRoleVoicesMap,
  cleanStMessageText,
  requestListening,
  requestSpeechIr,
} from './gateway-client.js';
import { createGatewayTtsProviderClass } from './gateway-provider.js';
import { createGatewayPlayer } from './player.js';
import { renderGatewayTtsSettings } from './settings-ui.js';

const CHAT_PRESET_METADATA_KEY = `${SETTINGS_KEY}_tts_preset_id`;

let providerRegistered = false;
let activeSettings = null;
let activeSt = null;
let syncUiCallback = null;
const player = createGatewayPlayer();

export function getGatewaySettings(settings = activeSettings) {
  const s = settings || {};
  return {
    ...DEFAULT_GATEWAY_SETTINGS,
    endpoint: s.endpoint ?? DEFAULT_GATEWAY_SETTINGS.endpoint,
    auth_token: s.auth_token ?? DEFAULT_GATEWAY_SETTINGS.auth_token,
    backend: s.backend ?? DEFAULT_GATEWAY_SETTINGS.backend,
    format: s.format ?? DEFAULT_GATEWAY_SETTINGS.format,
    language: s.language ?? DEFAULT_GATEWAY_SETTINGS.language,
    speed: s.speed ?? DEFAULT_GATEWAY_SETTINGS.speed,
    stream: s.stream ?? DEFAULT_GATEWAY_SETTINGS.stream,
  };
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
 */
export function speakListenMessage(
  text,
  { interrupt = true, st = activeSt, settings = activeSettings, fetchImpl = fetch } = {},
) {
  if (!settings?.listenMode) return false;
  const cleaned = cleanStMessageText(text);
  if (!cleaned) return false;

  const cfg = getGatewaySettings(settings);
  const playbackRate = getPlaybackRate(st);
  const presetId = resolveEffectivePresetId(st, settings);
  const useStream = Boolean(cfg.stream) && cfg.format === 'wav';

  return player.enqueue(
    signal =>
      requestListening(
        cfg,
        {
          text: cleaned,
          presetId,
          narration: settings.narration !== false,
          dialogue: settings.dialogue !== false,
          standardQuotesOnly: Boolean(settings.standardQuotesOnly),
          roleVoices: settings.roleBindings,
          stream: useStream,
        },
        { fetchImpl, signal },
      ),
    { playbackRate, stream: useStream, interrupt },
  );
}

/**
 * 按角色音色表中的专属 { backend, voice } 走 SpeechIR（或标准引号过滤）流式播报。
 */
export function speakRoleMessage(
  text,
  roleName,
  { interrupt = true, st = activeSt, settings = activeSettings, fetchImpl = fetch } = {},
) {
  const roleMap = buildRoleVoicesMap(settings?.roleBindings);
  const spec = roleName ? roleMap[String(roleName).trim()] : null;
  if (!spec) return false;

  const cleaned = cleanStMessageText(text);
  if (!cleaned) return false;

  const cfg = getGatewaySettings(settings);
  const playbackRate = getPlaybackRate(st);
  const useStream = Boolean(cfg.stream) && cfg.format === 'wav';

  if (settings?.standardQuotesOnly) {
    return player.enqueue(
      signal =>
        requestListening(
          cfg,
          {
            text: cleaned,
            narration: false,
            dialogue: true,
            standardQuotesOnly: true,
            defaultBackend: spec.backend || cfg.backend,
            defaultVoice: spec.voice || '',
            enableCategoryFallback: false,
            stream: useStream,
          },
          { fetchImpl, signal },
        ),
      { playbackRate, stream: useStream, interrupt },
    );
  }

  return player.enqueue(
    signal =>
      requestSpeechIr(
        cfg,
        {
          text: cleaned,
          backend: spec.backend || cfg.backend,
          voice: spec.voice || '',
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
    const { registerTtsProvider } = await st.loadTtsModule();
    if (typeof registerTtsProvider !== 'function') return;
    const ProviderClass = createGatewayTtsProviderClass({
      getModuleSettings: () => activeSettings,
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
 * 捕获阶段拦截 .mes_narrate 点击：
 * - 开启 listenMode 走 /api/listening；
 * - 未开 listenMode 但该角色在角色音色表里配了专属后端/说话人时走 /api/ir/speech。
 */
export function handleNarrateButtonClickCapture(
  e,
  { st = activeSt, settings = activeSettings, fetchImpl = fetch } = {},
) {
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
  const handled = settings?.listenMode
    ? speakListenMessage(text, { interrupt: true, st, settings, fetchImpl })
    : speakRoleMessage(text, msg.name, { interrupt: true, st, settings, fetchImpl });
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
    '统一管理语音网关连接、角色后端/说话人映射与 /api/listening 多角色流式听书。',
  defaultSettings: {
    enabled: true,
    ...DEFAULT_GATEWAY_SETTINGS,
    listenMode: false,
    autoPlay: true,
    narrateUser: false,
    narration: true,
    dialogue: true,
    standardQuotesOnly: false,
    presetId: '',
    roleBindings: {},
  },

  service: {
    speak: (text, opts) => speakListenMessage(text, opts),
    speakRole: (text, roleName, opts) => speakRoleMessage(text, roleName, opts),
    stop: () => player.stop(),
    isPlaying: () => player.isPlaying(),
  },

  renderSettings(container, ctx) {
    renderGatewayTtsSettings(container, ctx, {
      getGatewaySettings,
      getChatPresetId,
      setChatPresetId,
      onPresetSyncRegister: fn => {
        syncUiCallback = fn;
      },
    });
  },

  enable({ st, settings, saveSettings, loadStyle, onCleanup }) {
    activeSt = st;
    activeSettings = settings;

    // 若用户之前在 ST 原生 TTS 面板里填过端点/Token，自动无感迁移到工具箱统一配置
    const legacyProvider = st?.getContext?.()?.extensionSettings?.tts?.[TTS_GATEWAY_PROVIDER_NAME];
    if (legacyProvider && typeof legacyProvider === 'object') {
      let migrated = false;
      if (
        settings.endpoint === DEFAULT_GATEWAY_SETTINGS.endpoint &&
        legacyProvider.endpoint &&
        legacyProvider.endpoint !== DEFAULT_GATEWAY_SETTINGS.endpoint
      ) {
        settings.endpoint = String(legacyProvider.endpoint).trim();
        migrated = true;
      }
      if (!settings.auth_token && legacyProvider.auth_token) {
        settings.auth_token = String(legacyProvider.auth_token).trim();
        migrated = true;
      }
      if (!settings.backend && legacyProvider.backend) {
        settings.backend = String(legacyProvider.backend).trim();
        migrated = true;
      }
      if (migrated) saveSettings?.();
    }

    loadStyle?.(new URL('./style.css', import.meta.url).href);
    ensureProviderRegistered(st);

    const onNarrateClick = e => handleNarrateButtonClickCapture(e, { st, settings });
    if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
      document.addEventListener('click', onNarrateClick, true);
    }

    const eventTypes = st?.getContext?.()?.eventTypes || {};
    const handleRendered = (messageId, isUser) => {
      if (!settings.autoPlay) return;
      if (isUser && !settings.narrateUser) return;
      const msg = st.getContext()?.chat?.[messageId];
      if (!msg) return;
      if (msg.is_user && !settings.narrateUser) return;
      const text = resolveMessageText(st, msg);
      if (settings.listenMode) {
        speakListenMessage(text, { interrupt: true, st, settings });
      } else {
        speakRoleMessage(text, msg.name, { interrupt: true, st, settings });
      }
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
            syncUiCallback?.();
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
      syncUiCallback = null;
      activeSettings = null;
      activeSt = null;
    });
  },

  disable() {
    player.stop();
    setProviderOptionVisible(false);
  },
};
