/**
 * TTS Gateway 设置面板（纯听书模式：仅管理网关连接、后端预设选择与客户端播报偏好）。
 */

import { CSS_PREFIX } from '../../core/meta.js';
import {
  AUDIO_FORMATS,
  DEFAULT_GATEWAY_SETTINGS,
  fetchListeningPresets,
} from './gateway-client.js';
import { createPickerManager } from './picker.js';

export function renderGatewayTtsSettings(
  container,
  ctx,
  {
    getGatewaySettings,
    getChatPresetId,
    setChatPresetId,
    onPresetSyncRegister,
  } = {},
) {
  const P = CSS_PREFIX;
  const ID = `${P}_gwtts`;
  const s = ctx.settings;

  container.innerHTML = `
    <div class="${P}-form">
      <div class="${P}-field">
        <div class="${P}-inline-row">
          <span class="${P}-field-label">网关连接</span>
          <button type="button" id="${ID}_refresh_gateway" class="stk-tts-icon-btn is-sm" title="刷新预设列表">
            <i class="fa-solid fa-rotate" aria-hidden="true"></i>
          </button>
        </div>
        <div class="stk-tts-pair">
          <input id="${ID}_endpoint" type="text" class="${P}-input" placeholder="http://127.0.0.1:8000" />
          <input id="${ID}_token" type="password" class="${P}-input" placeholder="API Token，可选" autocomplete="off" />
        </div>
        <p class="${P}-hint" id="${ID}_gateway_status">未连接</p>
      </div>

      <div class="${P}-field">
        <span class="${P}-field-label">听书预设</span>
        <div class="stk-tts-pair" id="${ID}_preset_pair"></div>
      </div>

      <div class="${P}-divider"></div>

      <div class="${P}-field">
        <span class="${P}-field-label">格式 / 播报队列</span>
        <div class="stk-tts-pair" id="${ID}_format_queue_pair"></div>
      </div>

      <label class="${P}-row" for="${ID}_stream">
        <span class="${P}-row-text">
          <span class="${P}-row-title">流式播放</span>
        </span>
        <span class="${P}-switch is-sm">
          <input id="${ID}_stream" type="checkbox" />
          <span class="${P}-switch-track" aria-hidden="true"></span>
        </span>
      </label>

      <label class="${P}-row" for="${ID}_auto_play">
        <span class="${P}-row-text">
          <span class="${P}-row-title">自动播报</span>
        </span>
        <span class="${P}-switch is-sm">
          <input id="${ID}_auto_play" type="checkbox" />
          <span class="${P}-switch-track" aria-hidden="true"></span>
        </span>
      </label>

      <label class="${P}-row" for="${ID}_narrate_user">
        <span class="${P}-row-text">
          <span class="${P}-row-title">播报用户消息</span>
        </span>
        <span class="${P}-switch is-sm">
          <input id="${ID}_narrate_user" type="checkbox" />
          <span class="${P}-switch-track" aria-hidden="true"></span>
        </span>
      </label>
    </div>
  `;

  const $endpoint = container.querySelector(`#${ID}_endpoint`);
  const $token = container.querySelector(`#${ID}_token`);
  const $presetPair = container.querySelector(`#${ID}_preset_pair`);
  const $formatQueuePair = container.querySelector(`#${ID}_format_queue_pair`);
  const $stream = container.querySelector(`#${ID}_stream`);
  const $autoPlay = container.querySelector(`#${ID}_auto_play`);
  const $narrateUser = container.querySelector(`#${ID}_narrate_user`);
  const $refreshBtn = container.querySelector(`#${ID}_refresh_gateway`);
  const $status = container.querySelector(`#${ID}_gateway_status`);

  let cachedPresets = [];
  let debounceTimer = null;
  const pickers = createPickerManager();

  const presetOptions = () => cachedPresets.map(p => ({ value: p.id, label: p.name }));

  const globalPresetPicker = pickers.createPicker({
    value: s.presetId || '',
    emptyOptionLabel: '全局：未选预设',
    searchable: true,
    searchPlaceholder: '搜索预设...',
    getOptions: presetOptions,
    onSelect: nextId => {
      s.presetId = nextId;
      ctx.saveSettings();
    },
  });

  const chatPresetPicker = pickers.createPicker({
    value: getChatPresetId?.(ctx.st) || '',
    emptyOptionLabel: '本聊：跟随全局',
    searchable: true,
    searchPlaceholder: '搜索预设...',
    alignRight: true,
    getOptions: presetOptions,
    onSelect: nextId => {
      setChatPresetId?.(ctx.st, nextId);
    },
  });
  $presetPair.append(globalPresetPicker.el, chatPresetPicker.el);

  const formatPicker = pickers.createPicker({
    value: s.format || DEFAULT_GATEWAY_SETTINGS.format,
    getOptions: () => AUDIO_FORMATS.map(fmt => ({ value: fmt, label: fmt.toUpperCase() })),
    onSelect: nextFmt => {
      s.format = nextFmt;
      ctx.saveSettings();
    },
  });

  const queueModePicker = pickers.createPicker({
    value: s.queueMode === 'queue' ? 'queue' : 'interrupt',
    alignRight: true,
    getOptions: () => [
      { value: 'interrupt', label: '插队' },
      { value: 'queue', label: '排队' },
    ],
    onSelect: nextMode => {
      s.queueMode = nextMode === 'queue' ? 'queue' : 'interrupt';
      ctx.saveSettings();
    },
  });
  $formatQueuePair.append(formatPicker.el, queueModePicker.el);

  const syncAllPickers = () => {
    formatPicker.setValue(s.format || DEFAULT_GATEWAY_SETTINGS.format);
    queueModePicker.setValue(s.queueMode === 'queue' ? 'queue' : 'interrupt');
    globalPresetPicker.setValue(s.presetId || '');
    chatPresetPicker.setValue(getChatPresetId?.(ctx.st) || '');
  };

  const refreshGatewayData = async () => {
    $refreshBtn.disabled = true;
    $status.textContent = '正在连接网关...';
    try {
      const cfg = getGatewaySettings?.(s) || DEFAULT_GATEWAY_SETTINGS;
      cachedPresets = await fetchListeningPresets(cfg);
      syncAllPickers();
      $status.textContent = `已连接：${cachedPresets.length} 个听书预设`;
    } catch (err) {
      $status.textContent = `连接异常：${err?.message || err}`;
    } finally {
      $refreshBtn.disabled = false;
    }
  };

  const scheduleRefresh = () => {
    if (debounceTimer) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => {
      debounceTimer = null;
      void refreshGatewayData();
    }, 350);
  };

  $endpoint.value = s.endpoint ?? DEFAULT_GATEWAY_SETTINGS.endpoint;
  $token.value = s.auth_token ?? '';
  $stream.checked = s.stream !== false;
  $autoPlay.checked = Boolean(s.autoPlay);
  $narrateUser.checked = Boolean(s.narrateUser);
  syncAllPickers();

  $endpoint.addEventListener('input', () => {
    s.endpoint = $endpoint.value.trim();
    ctx.saveSettings();
    scheduleRefresh();
  });

  $token.addEventListener('input', () => {
    s.auth_token = $token.value.trim();
    ctx.saveSettings();
    scheduleRefresh();
  });

  $stream.addEventListener('change', () => {
    s.stream = $stream.checked;
    ctx.saveSettings();
  });

  $autoPlay.addEventListener('change', () => {
    s.autoPlay = $autoPlay.checked;
    ctx.saveSettings();
  });

  $narrateUser.addEventListener('change', () => {
    s.narrateUser = $narrateUser.checked;
    ctx.saveSettings();
  });

  $refreshBtn.addEventListener('click', () => {
    void refreshGatewayData();
  });

  onPresetSyncRegister?.(syncAllPickers);
  void refreshGatewayData();
}
