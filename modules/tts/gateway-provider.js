/**
 * 注册到 SillyTavern 原生 TTS 扩展的「TTS Gateway」Provider（极简桥接）。
 *
 * 所有网关配置（Endpoint、API Token、后端、格式、流式、角色音色与听书预设）
 * 统一收口在扩展工具箱「TTS Gateway」面板中管理，本 Provider 直接读取同一份配置。
 */

import {
  DEFAULT_GATEWAY_SETTINGS,
  TTS_GATEWAY_PROVIDER_NAME,
  cleanStMessageText,
  fetchGatewayVoices,
  requestListening,
  requestSpeechIr,
} from './gateway-client.js';

function createSilentWavResponse() {
  const buf = new ArrayBuffer(46);
  const view = new DataView(buf);
  const writeStr = (off, str) => {
    for (let i = 0; i < str.length; i++) view.setUint8(off + i, str.charCodeAt(i));
  };
  writeStr(0, 'RIFF');
  view.setUint32(4, 38, true);
  writeStr(8, 'WAVE');
  writeStr(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, 24000, true);
  view.setUint32(28, 48000, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeStr(36, 'data');
  view.setUint32(40, 2, true);
  view.setInt16(44, 0, true);
  return new Response(buf, {
    status: 200,
    headers: { 'Content-Type': 'audio/wav' },
  });
}

const FALLBACK_VOICE = Object.freeze({
  name: 'Managed by TTS Gateway',
  voice_id: 'default',
  preview_url: false,
  lang: 'zh-CN',
});

/**
 * 创建注册到 SillyTavern TTS 扩展的极简 TTS Gateway Provider 类。
 */
export function createGatewayTtsProviderClass({
  getModuleSettings,
  fetchImpl = fetch,
} = {}) {
  return class TtsGatewayProvider {
    settings = {};
    ready = false;
    separator = '. ';
    voices = [];
    defaultSettings = {};

    getGatewayConfig() {
      const mod = getModuleSettings?.() || {};
      return {
        ...DEFAULT_GATEWAY_SETTINGS,
        endpoint: mod.endpoint ?? DEFAULT_GATEWAY_SETTINGS.endpoint,
        auth_token: mod.auth_token ?? DEFAULT_GATEWAY_SETTINGS.auth_token,
        backend: mod.backend ?? DEFAULT_GATEWAY_SETTINGS.backend,
        format: mod.format ?? DEFAULT_GATEWAY_SETTINGS.format,
        language: mod.language ?? DEFAULT_GATEWAY_SETTINGS.language,
        speed: mod.speed ?? DEFAULT_GATEWAY_SETTINGS.speed,
        stream: mod.stream ?? DEFAULT_GATEWAY_SETTINGS.stream,
      };
    }

    processText(text) {
      return cleanStMessageText(String(text ?? ''));
    }

    get settingsHtml() {
      return `
        <small style="display:block;opacity:0.75;line-height:1.45;margin:4px 0;">
          <b>${TTS_GATEWAY_PROVIDER_NAME}</b> 的网关地址、API Token、默认后端、角色音色与听书预设已统一收口至工具箱「TTS Gateway」面板管理。
        </small>
      `;
    }

    async loadSettings(settings) {
      this.settings = { ...(settings || {}) };
      await this.checkReady();
    }

    async fetchVoices() {
      try {
        const list = await fetchGatewayVoices(this.getGatewayConfig(), { fetchImpl });
        this.voices = list;
        this.ready = true;
        return list;
      } catch (_) {
        this.voices = [];
        this.ready = false;
        return [];
      }
    }

    async checkReady() {
      await this.fetchVoices();
    }

    async onRefreshClick() {
      await this.checkReady();
    }

    async fetchTtsVoiceObjects() {
      if (this.voices.length === 0) {
        await this.fetchVoices();
      }
      return this.voices.length > 0 ? this.voices : [{ ...FALLBACK_VOICE }];
    }

    async getVoice(voiceName) {
      if (this.voices.length === 0) {
        await this.fetchVoices();
      }
      const match = this.voices.find(
        v => v.voice_id === voiceName || v.name === voiceName,
      );
      if (match) return match;
      if (voiceName) {
        return { name: voiceName, voice_id: voiceName, preview_url: false, lang: 'zh-CN' };
      }
      return { ...FALLBACK_VOICE };
    }

    async generateTts(text, voiceId) {
      return this.fetchTtsGeneration(text, voiceId);
    }

    async fetchTtsGeneration(inputText, voiceId) {
      const cleaned = cleanStMessageText(String(inputText ?? ''));
      if (!cleaned) {
        return createSilentWavResponse();
      }

      const cfg = this.getGatewayConfig();
      const modSettings = getModuleSettings?.();
      if (modSettings?.standardQuotesOnly) {
        const resp = await requestListening(
          cfg,
          {
            text: cleaned,
            narration: false,
            dialogue: true,
            standardQuotesOnly: true,
            defaultBackend: cfg.backend,
            defaultVoice: voiceId,
            enableCategoryFallback: false,
            stream: false,
          },
          { fetchImpl },
        );
        return resp.status === 204 ? createSilentWavResponse() : resp;
      }

      return requestSpeechIr(
        cfg,
        {
          text: cleaned,
          backend: cfg.backend,
          voice: voiceId,
          stream: false,
        },
        { fetchImpl },
      );
    }

    async fetchTtsFromHistory(historyItemId) {
      return Promise.resolve(historyItemId);
    }
  };
}
