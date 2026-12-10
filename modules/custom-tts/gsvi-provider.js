/**
 * 自定义 GSVI / Aidub Listening TTS Provider。
 * 通过 SillyTavern 原生 registerTtsProvider() 注册为独立 Provider，
 * 在同一设置面板内支持标准 GSVI（/config + /）与 Aidub Listening（/listening）无缝切换。
 */

import { filterStandardQuotes } from './parser.js';

export const CUSTOM_GSVI_PROVIDER_NAME = 'GSVI (Custom)';

export const DEFAULT_GSVI_SETTINGS = Object.freeze({
  provider_endpoint: 'http://127.0.0.1:8080',
  listening_mode: false,
  language: '多语种混合',
  cha_name: '',
  character_emotion: 'default',
  id: '',
  dialogue: false,
  narration: false,
  speed: 1,
  top_k: 15,
  top_p: 1,
  temperature: 1,
  batch_size: 10,
  stream: false,
  stream_chunk_size: 100,
});

const LANGUAGE_LABELS = Object.freeze({
  'Multilingual': '多语种混合',
  'Chinese': '中文',
  'English': '英文',
  'Japanese': '日文',
  'Chinese-English': '中英混合',
  'Japanese-English': '日英混合',
});

function trimTrailingSlash(url) {
  return String(url || '').replace(/\/+$/, '');
}

/**
 * 根据 GSVI / Aidub 配置构建音频请求 URL（纯函数，供 Provider 与 Custom Mode 复用）。
 * @param {object} rawSettings
 * @param {string} inputText
 * @param {string} voiceId
 * @returns {string}
 */
export function buildGsviRequestUrl(rawSettings, inputText, voiceId) {
  const s = { ...DEFAULT_GSVI_SETTINGS, ...(rawSettings || {}) };
  const endpoint = trimTrailingSlash(s.provider_endpoint);
  const params = new URLSearchParams();
  params.append('text', inputText);

  if (s.listening_mode) {
    params.append('id', String(s.id ?? ''));
    params.append('dialogue', String(Boolean(s.dialogue)));
    params.append('narration', String(Boolean(s.narration)));
    params.append('stream', String(Boolean(s.stream)));
    params.append('stream_chunk_size', String(s.stream_chunk_size));
    return `${endpoint}/listening?${params.toString()}`;
  }

  params.append('spk', String(voiceId ?? ''));
  params.append('text_language', String(s.language));
  params.append('batch_size', String(s.batch_size));
  params.append('speed', String(s.speed));
  params.append('top_k', String(s.top_k));
  params.append('top_p', String(s.top_p));
  params.append('temperature', String(s.temperature));
  params.append('stream', String(Boolean(s.stream)));
  params.append('parallel_infer', '1');
  params.append('split_bucket', '1');
  params.append('text_split_method', 'cut5');
  return `${endpoint}/?${params.toString()}`;
}

/**
 * 创建注册到 SillyTavern TTS 扩展的 Provider 类。
 */
export function createCustomGsviProviderClass({ saveTtsProviderSettings, getModuleSettings }) {
  return class CustomGsviTtsProvider {
    settings;
    ready = false;
    separator = '. ';
    characterList = {};
    voices = [];
    languageLabels = { ...LANGUAGE_LABELS };
    defaultSettings = { ...DEFAULT_GSVI_SETTINGS };

    processText(text) {
      let result = String(text ?? '').replaceAll('<br>', '\n');
      const modSettings = getModuleSettings?.();
      if (modSettings?.standardQuotesOnly) {
        result = filterStandardQuotes(result, this.separator);
      }
      return result;
    }

    async fetchCharacterList() {
      const endpoint = trimTrailingSlash(this.settings.provider_endpoint);
      const response = await fetch(`${endpoint}/config`);
      if (!response.ok) {
        throw new Error(`HTTP ${response.status}: ${await response.text()}`);
      }
      const characterList = await response.json();
      this.characterList = characterList;
      this.voices = characterList?.speaker ? Object.keys(characterList.speaker) : Object.keys(characterList || {});
    }

    get settingsHtml() {
      let html = `
        <label>GSVI (Custom) Settings:</label><br/>
        <label for="stk_gsvi_endpoint">Provider Endpoint:</label>
        <input id="stk_gsvi_endpoint" type="text" class="text_pole" maxlength="250" value="${this.defaultSettings.provider_endpoint}"/>

        <label for="stk_gsvi_listening_mode" class="checkbox_label">
            <input id="stk_gsvi_listening_mode" type="checkbox" ${this.settings?.listening_mode ? 'checked' : ''}/>
            <span>Aidub Listening Mode (/listening)</span>
        </label>

        <div id="stk_gsvi_listening_settings">
            <label for="stk_gsvi_id">ID:</label>
            <input id="stk_gsvi_id" type="text" class="text_pole" maxlength="250" value="${this.defaultSettings.id}"/>

            <label for="stk_gsvi_dialogue" class="checkbox_label">
                <input id="stk_gsvi_dialogue" type="checkbox" ${this.settings?.dialogue ? 'checked' : ''}/>
                <span>Dialogue</span>
            </label>

            <label for="stk_gsvi_narration" class="checkbox_label">
                <input id="stk_gsvi_narration" type="checkbox" ${this.settings?.narration ? 'checked' : ''}/>
                <span>Narration</span>
            </label>
        </div>

        <div id="stk_gsvi_standard_settings">
            <label for="stk_gsvi_language">Text Language</label>
            <select id="stk_gsvi_language">`;

      for (const language in this.languageLabels) {
        const value = this.languageLabels[language];
        const selected = value == this.settings?.language ? ' selected="selected"' : '';
        html += `<option value="${value}"${selected}>${language}</option>`;
      }

      html += `
            </select>

            <label for="stk_gsvi_speed">Speed: <span id="stk_gsvi_speed_output">${this.defaultSettings.speed}</span></label>
            <input id="stk_gsvi_speed" type="range" value="${this.defaultSettings.speed}" min="0.5" max="2" step="0.01" />

            <label for="stk_gsvi_top_k">Top K: <span id="stk_gsvi_top_k_output">${this.defaultSettings.top_k}</span></label>
            <input id="stk_gsvi_top_k" type="range" value="${this.defaultSettings.top_k}" min="0" max="100" step="1" />

            <label for="stk_gsvi_top_p">Top P: <span id="stk_gsvi_top_p_output">${this.defaultSettings.top_p}</span></label>
            <input id="stk_gsvi_top_p" type="range" value="${this.defaultSettings.top_p}" min="0" max="1" step="0.01" />

            <label for="stk_gsvi_temperature">Temperature: <span id="stk_gsvi_temperature_output">${this.defaultSettings.temperature}</span></label>
            <input id="stk_gsvi_temperature" type="range" value="${this.defaultSettings.temperature}" min="0.01" max="1" step="0.01" />

            <label for="stk_gsvi_batch_size">Batch Size: <span id="stk_gsvi_batch_size_output">${this.defaultSettings.batch_size}</span></label>
            <input id="stk_gsvi_batch_size" type="range" value="${this.defaultSettings.batch_size}" min="1" max="35" step="1" />
        </div>

        <label for="stk_gsvi_streaming" class="checkbox_label">
            <input id="stk_gsvi_streaming" type="checkbox" ${this.settings?.stream ? 'checked' : ''}/>
            <span>Streaming</span>
        </label>

        <label for="stk_gsvi_stream_chunk_size">Stream Chunk Size: <span id="stk_gsvi_stream_chunk_size_output">${this.defaultSettings.stream_chunk_size}</span></label>
        <input id="stk_gsvi_stream_chunk_size" type="range" value="${this.defaultSettings.stream_chunk_size}" min="100" max="400" step="1" />
      `;
      return html;
    }

    updateModeVisibility() {
      const isListening = Boolean(this.settings?.listening_mode);
      $('#stk_gsvi_listening_settings').toggle(isListening);
      $('#stk_gsvi_standard_settings').toggle(!isListening);
    }

    onSettingsChange() {
      this.settings.provider_endpoint = String($('#stk_gsvi_endpoint').val() ?? '').trim();
      this.settings.listening_mode = $('#stk_gsvi_listening_mode').is(':checked');
      this.settings.language = $('#stk_gsvi_language').val();

      this.settings.id = String($('#stk_gsvi_id').val() ?? '');
      this.settings.dialogue = $('#stk_gsvi_dialogue').is(':checked');
      this.settings.narration = $('#stk_gsvi_narration').is(':checked');

      this.settings.speed = parseFloat($('#stk_gsvi_speed').val());
      this.settings.temperature = parseFloat($('#stk_gsvi_temperature').val());
      this.settings.top_k = parseInt($('#stk_gsvi_top_k').val(), 10);
      this.settings.top_p = parseFloat($('#stk_gsvi_top_p').val());
      this.settings.batch_size = parseInt($('#stk_gsvi_batch_size').val(), 10);
      this.settings.stream = $('#stk_gsvi_streaming').is(':checked');
      this.settings.stream_chunk_size = parseInt($('#stk_gsvi_stream_chunk_size').val(), 10);

      this.updateModeVisibility();
      $('#stk_gsvi_speed_output').text(this.settings.speed);
      $('#stk_gsvi_temperature_output').text(this.settings.temperature);
      $('#stk_gsvi_top_k_output').text(this.settings.top_k);
      $('#stk_gsvi_top_p_output').text(this.settings.top_p);
      $('#stk_gsvi_batch_size_output').text(this.settings.batch_size);
      $('#stk_gsvi_stream_chunk_size_output').text(this.settings.stream_chunk_size);

      saveTtsProviderSettings?.();
    }

    async loadSettings(settings) {
      this.settings = { ...this.defaultSettings, ...(settings || {}) };

      $('#stk_gsvi_endpoint').val(this.settings.provider_endpoint);
      $('#stk_gsvi_listening_mode').prop('checked', this.settings.listening_mode);
      $('#stk_gsvi_language').val(this.settings.language);

      $('#stk_gsvi_id').val(this.settings.id);
      $('#stk_gsvi_dialogue').prop('checked', this.settings.dialogue);
      $('#stk_gsvi_narration').prop('checked', this.settings.narration);

      $('#stk_gsvi_speed').val(this.settings.speed);
      $('#stk_gsvi_temperature').val(this.settings.temperature);
      $('#stk_gsvi_top_k').val(this.settings.top_k);
      $('#stk_gsvi_top_p').val(this.settings.top_p);
      $('#stk_gsvi_batch_size').val(this.settings.batch_size);
      $('#stk_gsvi_streaming').prop('checked', this.settings.stream);
      $('#stk_gsvi_stream_chunk_size').val(this.settings.stream_chunk_size);

      this.updateModeVisibility();
      $('#stk_gsvi_speed_output').text(this.settings.speed);
      $('#stk_gsvi_temperature_output').text(this.settings.temperature);
      $('#stk_gsvi_top_k_output').text(this.settings.top_k);
      $('#stk_gsvi_top_p_output').text(this.settings.top_p);
      $('#stk_gsvi_batch_size_output').text(this.settings.batch_size);
      $('#stk_gsvi_stream_chunk_size_output').text(this.settings.stream_chunk_size);

      $('#stk_gsvi_endpoint').on('input', () => this.onSettingsChange());
      $('#stk_gsvi_listening_mode').on('change', () => this.onSettingsChange());
      $('#stk_gsvi_language').on('change', () => this.onSettingsChange());
      $('#stk_gsvi_id').on('input', () => this.onSettingsChange());
      $('#stk_gsvi_dialogue').on('change', () => this.onSettingsChange());
      $('#stk_gsvi_narration').on('change', () => this.onSettingsChange());
      $('#stk_gsvi_speed').on('input', () => this.onSettingsChange());
      $('#stk_gsvi_temperature').on('input', () => this.onSettingsChange());
      $('#stk_gsvi_top_k').on('input', () => this.onSettingsChange());
      $('#stk_gsvi_top_p').on('input', () => this.onSettingsChange());
      $('#stk_gsvi_batch_size').on('input', () => this.onSettingsChange());
      $('#stk_gsvi_streaming').on('change', () => this.onSettingsChange());
      $('#stk_gsvi_stream_chunk_size').on('input', () => this.onSettingsChange());

      await this.checkReady();
    }

    async checkReady() {
      await Promise.allSettled([this.fetchCharacterList()]);
    }

    async onRefreshClick() {
      await this.checkReady();
    }

    async getVoice(voiceName) {
      if (this.voices.length === 0) {
        await this.fetchCharacterList();
      }
      if (!this.voices.includes(voiceName)) {
        throw `TTS Voice name ${voiceName} not found`;
      }
      return { name: voiceName, voice_id: voiceName, preview_url: false, lang: 'zh-CN' };
    }

    async generateTts(text, voiceId) {
      return this.fetchTtsGeneration(text, voiceId);
    }

    async fetchTtsVoiceObjects() {
      if (this.voices.length === 0) {
        await this.fetchCharacterList();
      }
      return this.voices.map(x => ({ name: x, voice_id: x, preview_url: false, lang: 'zh-CN' }));
    }

    async fetchTtsGeneration(inputText, voiceId) {
      return buildGsviRequestUrl(this.settings, inputText, voiceId);
    }

    async fetchTtsFromHistory(historyItemId) {
      return Promise.resolve(historyItemId);
    }
  };
}
