/**
 * TTS Gateway 扩展模块
 *
 * 所有网关配置（Endpoint、API Token、默认后端、格式、语速、流式、听书预设与角色音色）
 * 统一收口在本模块管理，同时向 ST 原生 TTS 扩展注册极简「TTS Gateway」桥接 Provider。
 */

import { LOG_PREFIX, SETTINGS_KEY } from '../../core/meta.js';
import {
  acquireKeepAlive,
  acquireKeepAliveAudioElement,
  releaseKeepAlive,
  releaseKeepAliveAudioElement,
} from '../../shared/keep-alive.js';
import {
  DEFAULT_GATEWAY_SETTINGS,
  TTS_GATEWAY_PROVIDER_NAME,
  buildRoleVoicesMap,
  cleanStMessageText,
  requestListening,
  requestSpeechIr,
} from './gateway-client.js';
import { createGatewayTtsProviderClass } from './gateway-provider.js';
import { createGatewayPlayer, isIOSDevice } from './player.js';
import { renderGatewayTtsSettings } from './settings-ui.js';

const CHAT_PRESET_METADATA_KEY = `${SETTINGS_KEY}_tts_preset_id`;
const TTS_KEEPALIVE_LEASE = 'tts:playback';

export const QUEUE_MODES = Object.freeze([
  { value: 'interrupt', label: '插队' },
  { value: 'queue', label: '排队' },
]);

export function resolveInterrupt(explicitInterrupt, settings = activeSettings) {
  if (typeof explicitInterrupt === 'boolean') return explicitInterrupt;
  return settings?.queueMode !== 'queue';
}

let providerRegistered = false;
let activeSettings = null;
let activeSt = null;
let syncUiCallback = null;
const player = createGatewayPlayer({
  acquireBackgroundAudio: acquireKeepAliveAudioElement,
  releaseBackgroundAudio: releaseKeepAliveAudioElement,
});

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
  { interrupt, title = '', st = activeSt, settings = activeSettings, fetchImpl = fetch } = {},
) {
  if (!settings?.listenMode) return false;
  const cleaned = cleanStMessageText(text);
  if (!cleaned) return false;

  const cfg = getGatewaySettings(settings);
  const playbackRate = getPlaybackRate(st);
  const presetId = resolveEffectivePresetId(st, settings);
  const useStream = Boolean(cfg.stream);
  const shouldInterrupt = resolveInterrupt(interrupt, settings);

  return player.enqueue(
    signal =>
      requestListening(
        cfg,
        presetId
          ? {
              text: cleaned,
              presetId,
              stream: useStream,
            }
          : {
              text: cleaned,
              narration: settings.narration !== false,
              dialogue: settings.dialogue !== false,
              standardQuotesOnly: Boolean(settings.standardQuotesOnly),
              roleVoices: settings.roleBindings,
              stream: useStream,
            },
        { fetchImpl, signal },
      ),
    { playbackRate, stream: useStream, interrupt: shouldInterrupt, title },
  );
}

/**
 * 按角色音色表中的专属 { backend, voice } 走 SpeechIR（或标准引号过滤）流式播报。
 */
export function speakRoleMessage(
  text,
  roleName,
  { interrupt, title = '', st = activeSt, settings = activeSettings, fetchImpl = fetch } = {},
) {
  const roleMap = buildRoleVoicesMap(settings?.roleBindings);
  const spec = roleName ? roleMap[String(roleName).trim()] : null;
  if (!spec) return false;

  const cleaned = cleanStMessageText(text);
  if (!cleaned) return false;

  const cfg = getGatewaySettings(settings);
  const playbackRate = getPlaybackRate(st);
  const useStream = Boolean(cfg.stream);
  const shouldInterrupt = resolveInterrupt(interrupt, settings);
  const resolvedTitle = title || String(roleName || '').trim();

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
      { playbackRate, stream: useStream, interrupt: shouldInterrupt, title: resolvedTitle },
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
    { playbackRate, stream: useStream, interrupt: shouldInterrupt, title: resolvedTitle },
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
  const title = msg.name ? `朗读：${msg.name}` : '';
  const handled = settings?.listenMode
    ? speakListenMessage(text, { title, st, settings, fetchImpl })
    : speakRoleMessage(text, msg.name, { title, st, settings, fetchImpl });
  if (!handled) return false;

  e.preventDefault?.();
  e.stopPropagation?.();
  e.stopImmediatePropagation?.();
  return true;
}

export default {
  id: 'tts',
  name: 'TTS Gateway',
  description: '连接语音网关，支持多角色听书与流式播报。',
  defaultSettings: {
    enabled: true,
    ...DEFAULT_GATEWAY_SETTINGS,
    listenMode: false,
    autoPlay: true,
    queueMode: 'interrupt',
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
    skip: () => player.skip(),
    pause: () => player.pause(),
    resume: () => player.resume(),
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

  enable({ st, bus, settings, saveSettings, loadStyle, onCleanup }) {
    activeSt = st;
    activeSettings = settings;

    // 同步播放器活动状态至通用后台保活租约：
    // - 请求网关等待期间声明 suppressNotify: true，抑制后台叮咚提示音（把完成提醒让给 TTS）；
    // - iOS 走 <audio> 通道时由真实音频无缝接管；iOS 前台走 Web Audio 流式时保留静音保活托底，防止中途锁屏断音。
    player.setStateListener(({ active, audioActive, channel }) => {
      if (active) {
        const providesAudio = Boolean(audioActive && (!isIOSDevice() || channel === 'audio'));
        acquireKeepAlive(TTS_KEEPALIVE_LEASE, { providesAudio, suppressNotify: true });
      } else {
        releaseKeepAlive(TTS_KEEPALIVE_LEASE, { notify: false });
      }
    });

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
    const removeUnlockListeners = () => {
      if (typeof document === 'undefined' || typeof document.removeEventListener !== 'function') return;
      document.removeEventListener('touchend', onUnlockGesture, true);
      document.removeEventListener('click', onUnlockGesture, true);
      document.removeEventListener('keydown', onUnlockGesture, true);
    };
    const onUnlockGesture = () => {
      if (player.unlockAudio()) {
        removeUnlockListeners();
      }
    };
    if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
      document.addEventListener('touchend', onUnlockGesture, true);
      document.addEventListener('click', onUnlockGesture, true);
      document.addEventListener('keydown', onUnlockGesture, true);
      document.addEventListener('click', onNarrateClick, true);
    }

    const speakAutoText = (text, roleName) => {
      const cleaned = cleanStMessageText(String(text || ''));
      if (!cleaned) return false;
      const title = roleName ? `朗读：${roleName}` : '';
      if (settings.listenMode) {
        return speakListenMessage(cleaned, { title, st, settings });
      }
      return speakRoleMessage(cleaned, roleName, { title, st, settings });
    };

    const eventTypes = st?.getContext?.()?.eventTypes || {};
    const handleRendered = (messageId, isUser) => {
      if (!settings.autoPlay) return;
      if (isUser && !settings.narrateUser) return;
      const msg = st.getContext()?.chat?.[messageId];
      if (!msg) return;
      if (msg.is_user && !settings.narrateUser) return;
      const text = resolveMessageText(st, msg);
      speakAutoText(text, msg.name);
    };

    const unsubs = [
      eventTypes.CHARACTER_MESSAGE_RENDERED
        ? st.on(eventTypes.CHARACTER_MESSAGE_RENDERED, id => handleRendered(id, false))
        : null,
      eventTypes.USER_MESSAGE_RENDERED
        ? st.on(eventTypes.USER_MESSAGE_RENDERED, id => handleRendered(id, true))
        : null,
      // 切换聊天仅同步面板预设显示，不中断正在进行的朗读
      eventTypes.CHAT_CHANGED
        ? st.on(eventTypes.CHAT_CHANGED, () => {
            syncUiCallback?.();
          })
        : null,
      // 后台生成完成时自动朗读（若已在当前可见分支触发过 CHARACTER_MESSAGE_RENDERED 则去重跳过）
      bus?.on
        ? bus.on('bg:task:done', detail => {
            if (!settings.autoPlay) return;
            if (detail?.emittedRendered) return;
            if (!detail?.text) return;
            speakAutoText(detail.text, detail.chName || '');
          })
        : null,
    ].filter(Boolean);

    onCleanup(() => {
      if (typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
        document.removeEventListener('click', onNarrateClick, true);
      }
      removeUnlockListeners();
      for (const unsub of unsubs) unsub();
      player.setStateListener(null);
      player.stop();
      releaseKeepAlive(TTS_KEEPALIVE_LEASE, { notify: false });
      setProviderOptionVisible(false);
      syncUiCallback = null;
      activeSettings = null;
      activeSt = null;
    });
  },

  disable() {
    player.setStateListener(null);
    player.stop();
    releaseKeepAlive(TTS_KEEPALIVE_LEASE, { notify: false });
    setProviderOptionVisible(false);
  },
};
