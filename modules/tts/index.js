/**
 * TTS Gateway 扩展模块（纯听书模式）
 *
 * 严格引用网关后端预设配置文件，前端仅保留网关连接、预设选择、流式传输格式与播报队列控制。
 */

import { SETTINGS_KEY } from '../../core/meta.js';
import {
  acquireKeepAlive,
  acquireKeepAliveAudioElement,
  releaseKeepAlive,
  releaseKeepAliveAudioElement,
} from '../../shared/keep-alive.js';
import {
  DEFAULT_GATEWAY_SETTINGS,
  cleanStMessageText,
  requestListening,
} from './gateway-client.js';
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
    format: s.format ?? DEFAULT_GATEWAY_SETTINGS.format,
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
 * 使用多角色听书接口（POST /api/listening）播报消息，严格按后端预设执行。
 */
export function speakListenMessage(
  text,
  { interrupt, title = '', st = activeSt, settings = activeSettings, fetchImpl = fetch } = {},
) {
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
        {
          text: cleaned,
          presetId,
          stream: useStream,
        },
        { fetchImpl, signal },
      ),
    { playbackRate, stream: useStream, interrupt: shouldInterrupt, title },
  );
}

/**
 * 捕获阶段拦截 .mes_narrate 点击，直接交由听书接口流式播报。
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
  const handled = speakListenMessage(text, { title, st, settings, fetchImpl });
  if (!handled) return false;

  e.preventDefault?.();
  e.stopPropagation?.();
  e.stopImmediatePropagation?.();
  return true;
}

export default {
  id: 'tts',
  name: 'TTS Gateway',
  description: '连接语音网关，按后端预设流式听书播报。',
  defaultSettings: {
    enabled: true,
    ...DEFAULT_GATEWAY_SETTINGS,
    autoPlay: true,
    queueMode: 'interrupt',
    narrateUser: false,
    presetId: '',
  },

  service: {
    speak: (text, opts) => speakListenMessage(text, opts),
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

  enable({ st, bus, settings, loadStyle, onCleanup }) {
    activeSt = st;
    activeSettings = settings;

    player.setStateListener(({ active, audioActive, channel }) => {
      if (active) {
        const providesAudio = Boolean(audioActive && (!isIOSDevice() || channel === 'audio'));
        acquireKeepAlive(TTS_KEEPALIVE_LEASE, { providesAudio, suppressNotify: true });
      } else {
        releaseKeepAlive(TTS_KEEPALIVE_LEASE, { notify: false });
      }
    });

    loadStyle?.(new URL('./style.css', import.meta.url).href);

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
      return speakListenMessage(cleaned, { title, st, settings });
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
      eventTypes.CHAT_CHANGED
        ? st.on(eventTypes.CHAT_CHANGED, () => {
            syncUiCallback?.();
          })
        : null,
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
      syncUiCallback = null;
      activeSettings = null;
      activeSt = null;
    });
  },

  disable() {
    player.setStateListener(null);
    player.stop();
    releaseKeepAlive(TTS_KEEPALIVE_LEASE, { notify: false });
  },
};
