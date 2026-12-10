/**
 * 注册到 SillyTavern 原生 TTS 扩展的「TTS Gateway」Provider。
 *
 * - 标准单角色合成走 SpeechIR（POST /api/ir/speech?response_mode=audio）
 * - 开启「仅朗读标准双引号」时复用听书接口（POST /api/listening，narration=false + 标准引号）
 * - 音色列表动态拉取 GET /api/voices，支持网关内所有后端
 */

import {
  AUDIO_FORMATS,
  DEFAULT_GATEWAY_SETTINGS,
  LANGUAGE_OPTIONS,
  TTS_GATEWAY_PROVIDER_NAME,
  cleanStMessageText,
  fetchGatewayBackends,
  fetchGatewayVoices,
  requestListening,
  requestSpeechIr,
} from './gateway-client.js';

/**
 * 创建最小 44 字节静音 WAV 响应（用于 ST 原生 TTS 遇到 204 静默时无报错跳过）。
 */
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

function escapeAttr(val) {
  return String(val ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('"', '&quot;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;');
}

/**
 * 创建注册到 SillyTavern TTS 扩展的 TTS Gateway Provider 类。
 */
export function createGatewayTtsProviderClass({
  saveTtsProviderSettings,
  getModuleSettings,
  onGatewayConfigChanged,
  triggerNativeVoiceRefresh,
  fetchImpl = fetch,
} = {}) {
  return class TtsGatewayProvider {
    settings;
    ready = false;
    separator = '. ';
    backends = [];
    voices = [];
    defaultSettings = { ...DEFAULT_GATEWAY_SETTINGS };
    _debounceTimer = null;
    _inNativeRefresh = false;
    _lastSyncAt = 0;

    processText(text) {
      return cleanStMessageText(String(text ?? ''));
    }

    setStatusText(text, isError = false) {
      if (typeof $ !== 'function') return;
      const $el = $('#stk_gw_status');
      if (!$el.length) return;
      $el.text(text);
      $el.css('color', isError ? '#f48787' : '');
    }

    renderBackendOptions() {
      if (typeof $ !== 'function') return;
      const $select = $('#stk_gw_backend');
      if (!$select.length) return;

      const current = String(this.settings?.backend ?? '').trim();
      let html = '<option value="">Auto</option>';
      let found = !current;
      for (const b of this.backends) {
        const selected = b.id === current ? ' selected="selected"' : '';
        if (selected) found = true;
        html += `<option value="${escapeAttr(b.id)}"${selected}>${escapeAttr(b.name)}</option>`;
      }
      if (current && !found) {
        html += `<option value="${escapeAttr(current)}" selected="selected">${escapeAttr(current)}</option>`;
      }
      $select.html(html);
      $select.val(current);
    }

    notifyNativeVoiceMapRefresh() {
      if (this._inNativeRefresh) return;
      if (typeof triggerNativeVoiceRefresh === 'function') {
        triggerNativeVoiceRefresh();
        return;
      }
      if (typeof document !== 'undefined' && typeof document.getElementById === 'function') {
        const btn = document.getElementById('tts_refresh');
        if (btn && typeof btn.click === 'function') {
          btn.click();
        }
      }
    }

    async fetchBackends() {
      const list = await fetchGatewayBackends(this.settings, { fetchImpl });
      this.backends = list;
      if (!this.settings.backend && list.length > 0) {
        const preferred = list.find(b => b.id !== 'fake_tts') || list[0];
        this.settings.backend = preferred.id;
        saveTtsProviderSettings?.();
      }
      this.renderBackendOptions();
      return list;
    }

    async fetchVoices() {
      const list = await fetchGatewayVoices(this.settings, { fetchImpl });
      this.voices = list;
      this.ready = true;
      return list;
    }

    async syncAll({ reloadBackends = true, notifyNative = false } = {}) {
      this.setStatusText('正在连接网关...');
      try {
        if (reloadBackends) {
          await this.fetchBackends();
        }
        await this.fetchVoices();
        this._lastSyncAt = Date.now();
        const backendLabel = this.settings.backend || 'Auto';
        this.setStatusText(
          `已连接：${this.backends.length} 个后端，当前 [${backendLabel}] 共 ${this.voices.length} 个音色`,
        );
        onGatewayConfigChanged?.();
        if (notifyNative) {
          this.notifyNativeVoiceMapRefresh();
        }
      } catch (err) {
        this.voices = [];
        this.setStatusText(`连接失败：${err?.message || err}`, true);
      }
    }

    scheduleSync({ reloadBackends = true, notifyNative = true } = {}) {
      if (this._debounceTimer) {
        clearTimeout(this._debounceTimer);
      }
      this._debounceTimer = setTimeout(() => {
        this._debounceTimer = null;
        void this.syncAll({ reloadBackends, notifyNative });
      }, 350);
    }

    get settingsHtml() {
      const s = { ...this.defaultSettings, ...(this.settings || {}) };
      const formatOptions = AUDIO_FORMATS.map(fmt => {
        const selected = fmt === s.format ? ' selected="selected"' : '';
        return `<option value="${fmt}"${selected}>${fmt.toUpperCase()}</option>`;
      }).join('');
      const langOptions = LANGUAGE_OPTIONS.map(opt => {
        const selected = opt.value === s.language ? ' selected="selected"' : '';
        return `<option value="${opt.value}"${selected}>${opt.label}</option>`;
      }).join('');

      return `
        <label>${TTS_GATEWAY_PROVIDER_NAME} Settings:</label><br/>
        <label for="stk_gw_endpoint">Gateway Endpoint:</label>
        <input id="stk_gw_endpoint" type="text" class="text_pole" maxlength="250" value="${escapeAttr(s.endpoint)}" placeholder="http://127.0.0.1:8000"/>

        <label for="stk_gw_token">API Token (Bearer, optional):</label>
        <input id="stk_gw_token" type="password" class="text_pole" maxlength="250" value="${escapeAttr(s.auth_token)}" autocomplete="off"/>

        <div style="display:flex;align-items:center;gap:6px;margin:4px 0;">
          <button id="stk_gw_sync_btn" type="button" class="menu_button" style="width:auto;padding:4px 10px;">
            <i class="fa-solid fa-rotate"></i>
            <span>刷新后端与音色</span>
          </button>
          <small id="stk_gw_status" style="opacity:0.75;"></small>
        </div>

        <label for="stk_gw_backend">Backend:</label>
        <select id="stk_gw_backend"><option value="">Auto</option></select>

        <label for="stk_gw_format">Audio Format:</label>
        <select id="stk_gw_format">${formatOptions}</select>

        <label for="stk_gw_language">Language:</label>
        <select id="stk_gw_language">${langOptions}</select>

        <label for="stk_gw_speed">Speed: <span id="stk_gw_speed_output">${s.speed}</span></label>
        <input id="stk_gw_speed" type="range" value="${s.speed}" min="0.5" max="2" step="0.05"/>

        <label for="stk_gw_stream" class="checkbox_label">
          <input id="stk_gw_stream" type="checkbox" ${s.stream ? 'checked' : ''}/>
          <span>Streaming (WAV)</span>
        </label>
      `;
    }

    onSettingsChange({ immediate = false } = {}) {
      const prevBackend = this.settings.backend;
      const prevEndpoint = this.settings.endpoint;
      const prevToken = this.settings.auth_token;

      this.settings.endpoint = String($('#stk_gw_endpoint').val() ?? '').trim();
      this.settings.auth_token = String($('#stk_gw_token').val() ?? '').trim();
      this.settings.backend = String($('#stk_gw_backend').val() ?? '').trim();
      this.settings.format = String($('#stk_gw_format').val() ?? 'wav');
      this.settings.language = String($('#stk_gw_language').val() ?? 'zh');
      const speed = parseFloat($('#stk_gw_speed').val());
      this.settings.speed = Number.isFinite(speed) && speed > 0 ? speed : 1;
      this.settings.stream = $('#stk_gw_stream').is(':checked');

      $('#stk_gw_speed_output').text(this.settings.speed);
      saveTtsProviderSettings?.();

      const connectionChanged =
        this.settings.endpoint !== prevEndpoint || this.settings.auth_token !== prevToken;
      if (connectionChanged) {
        if (immediate) {
          void this.syncAll({ reloadBackends: true, notifyNative: true });
        } else {
          this.scheduleSync({ reloadBackends: true, notifyNative: true });
        }
      } else if (this.settings.backend !== prevBackend) {
        this.voices = [];
        void this.syncAll({ reloadBackends: false, notifyNative: true });
      }
    }

    async loadSettings(settings) {
      this.settings = { ...this.defaultSettings, ...(settings || {}) };

      $('#stk_gw_endpoint').val(this.settings.endpoint);
      $('#stk_gw_token').val(this.settings.auth_token);
      this.renderBackendOptions();
      $('#stk_gw_format').val(this.settings.format);
      $('#stk_gw_language').val(this.settings.language);
      $('#stk_gw_speed').val(this.settings.speed);
      $('#stk_gw_speed_output').text(this.settings.speed);
      $('#stk_gw_stream').prop('checked', Boolean(this.settings.stream));

      $('#stk_gw_endpoint').on('input', () => this.onSettingsChange({ immediate: false }));
      $('#stk_gw_endpoint').on('change', () => this.onSettingsChange({ immediate: true }));
      $('#stk_gw_token').on('input', () => this.onSettingsChange({ immediate: false }));
      $('#stk_gw_token').on('change', () => this.onSettingsChange({ immediate: true }));
      $('#stk_gw_backend').on('change', () => this.onSettingsChange({ immediate: true }));
      $('#stk_gw_format').on('change', () => this.onSettingsChange({ immediate: true }));
      $('#stk_gw_language').on('change', () => this.onSettingsChange({ immediate: true }));
      $('#stk_gw_speed').on('input', () => this.onSettingsChange({ immediate: false }));
      $('#stk_gw_stream').on('change', () => this.onSettingsChange({ immediate: true }));
      $('#stk_gw_sync_btn').on('click', () => {
        void this.syncAll({ reloadBackends: true, notifyNative: true });
      });

      await this.checkReady();
    }

    async checkReady() {
      await this.syncAll({ reloadBackends: true, notifyNative: false });
    }

    async onRefreshClick() {
      this._inNativeRefresh = true;
      try {
        // 若刚在 600ms 内完成过同步（例如由本 Provider 触发的 #tts_refresh），直接复用最新结果避免重复请求
        if (Date.now() - this._lastSyncAt < 600 && this.voices.length > 0) {
          return;
        }
        await this.syncAll({ reloadBackends: true, notifyNative: false });
      } finally {
        this._inNativeRefresh = false;
      }
    }

    async fetchTtsVoiceObjects() {
      if (this.voices.length === 0) {
        await this.fetchVoices();
      }
      return this.voices;
    }

    async getVoice(voiceName) {
      if (this.voices.length === 0) {
        await this.fetchVoices();
      }
      const match = this.voices.find(
        v => v.voice_id === voiceName || v.name === voiceName,
      );
      if (match) return match;
      // 网关音色支持跨后端动态折叠 ID，即使本地缓存未命中也允许直传
      if (voiceName) {
        return { name: voiceName, voice_id: voiceName, preview_url: false, lang: 'zh-CN' };
      }
      throw new Error(`TTS Voice name ${voiceName} not found`);
    }

    async generateTts(text, voiceId) {
      return this.fetchTtsGeneration(text, voiceId);
    }

    async fetchTtsGeneration(inputText, voiceId) {
      const cleaned = cleanStMessageText(String(inputText ?? ''));
      if (!cleaned) {
        return createSilentWavResponse();
      }

      const modSettings = getModuleSettings?.();
      if (modSettings?.standardQuotesOnly) {
        const resp = await requestListening(
          this.settings,
          {
            text: cleaned,
            narration: false,
            dialogue: true,
            standardQuotesOnly: true,
            defaultVoice: voiceId,
            enableCategoryFallback: false,
            stream: false,
          },
          { fetchImpl },
        );
        return resp.status === 204 ? createSilentWavResponse() : resp;
      }

      return requestSpeechIr(
        this.settings,
        {
          text: cleaned,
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
