/**
 * TTS Gateway 设置面板（复用 styles/panel.css 中的 ${CSS_PREFIX}-* 原语）。
 */

import { CSS_PREFIX } from '../../core/meta.js';
import {
  TTS_GATEWAY_PROVIDER_NAME,
  fetchListeningPresets,
} from './gateway-client.js';

function populatePresetSelect($select, presets, selectedId, emptyLabel) {
  $select.innerHTML = '';

  const emptyOpt = document.createElement('option');
  emptyOpt.value = '';
  emptyOpt.textContent = emptyLabel;
  $select.appendChild(emptyOpt);

  let foundSelected = !selectedId;
  for (const preset of presets) {
    const opt = document.createElement('option');
    opt.value = preset.id;
    opt.textContent = preset.roleCount > 0 ? `${preset.name} (${preset.roleCount})` : preset.name;
    if (preset.id === selectedId) {
      opt.selected = true;
      foundSelected = true;
    }
    $select.appendChild(opt);
  }

  if (selectedId && !foundSelected) {
    const fallbackOpt = document.createElement('option');
    fallbackOpt.value = selectedId;
    fallbackOpt.textContent = `${selectedId} (离线)`;
    fallbackOpt.selected = true;
    $select.appendChild(fallbackOpt);
  }

  $select.value = selectedId || '';
}

export function renderGatewayTtsSettings(
  container,
  ctx,
  {
    getProviderSettings,
    getChatPresetId,
    setChatPresetId,
    onPresetSyncRegister,
    onPresetRefreshRegister,
  } = {},
) {
  const P = CSS_PREFIX;
  const ID = `${P}_gwtts`;
  const s = ctx.settings;

  container.innerHTML = `
    <div class="${P}-form">
      <label class="${P}-row" for="${ID}_listen_mode">
        <span class="${P}-row-text">
          <span class="${P}-row-title">启用多角色听书模式 (listen)</span>
          <span class="${P}-hint">通过网关 /api/listening 自动分角色流式播报；点击消息朗读按钮时也会接管。</span>
        </span>
        <span class="${P}-switch is-sm">
          <input id="${ID}_listen_mode" type="checkbox" />
          <span class="${P}-switch-track" aria-hidden="true"></span>
        </span>
      </label>

      <label class="${P}-row" for="${ID}_auto_play">
        <span class="${P}-row-text">
          <span class="${P}-row-title">AI 回复完成时自动播报</span>
          <span class="${P}-hint">开启听书模式时生效；建议关闭 ST 原生 TTS 自动生成避免重复播放。</span>
        </span>
        <span class="${P}-switch is-sm">
          <input id="${ID}_auto_play" type="checkbox" />
          <span class="${P}-switch-track" aria-hidden="true"></span>
        </span>
      </label>

      <label class="${P}-row" for="${ID}_narrate_user">
        <span class="${P}-row-text">
          <span class="${P}-row-title">同时播报用户消息</span>
        </span>
        <span class="${P}-switch is-sm">
          <input id="${ID}_narrate_user" type="checkbox" />
          <span class="${P}-switch-track" aria-hidden="true"></span>
        </span>
      </label>

      <div class="${P}-divider"></div>

      <label class="${P}-row" for="${ID}_narration">
        <span class="${P}-row-text">
          <span class="${P}-row-title">朗读旁白</span>
        </span>
        <span class="${P}-switch is-sm">
          <input id="${ID}_narration" type="checkbox" />
          <span class="${P}-switch-track" aria-hidden="true"></span>
        </span>
      </label>

      <label class="${P}-row" for="${ID}_dialogue">
        <span class="${P}-row-text">
          <span class="${P}-row-title">朗读对话</span>
        </span>
        <span class="${P}-switch is-sm">
          <input id="${ID}_dialogue" type="checkbox" />
          <span class="${P}-switch-track" aria-hidden="true"></span>
        </span>
      </label>

      <label class="${P}-row" for="${ID}_standard_quotes">
        <span class="${P}-row-text">
          <span class="${P}-row-title">仅朗读标准双引号</span>
          <span class="${P}-hint">仅识别 "" / “” / ＂＂，忽略 «» / 「」 / 『』；对听书模式与单角色模式均生效。</span>
        </span>
        <span class="${P}-switch is-sm">
          <input id="${ID}_standard_quotes" type="checkbox" />
          <span class="${P}-switch-track" aria-hidden="true"></span>
        </span>
      </label>

      <div class="${P}-divider"></div>

      <div class="${P}-field">
        <div class="${P}-inline-row">
          <label class="${P}-field-label" for="${ID}_global_preset">全局默认听书预设</label>
          <button type="button" id="${ID}_refresh_presets" class="${P}-btn">
            <i class="fa-solid fa-rotate" aria-hidden="true"></i>
            <span>刷新预设</span>
          </button>
        </div>
        <select id="${ID}_global_preset" class="${P}-select"></select>
      </div>

      <div class="${P}-field">
        <label class="${P}-field-label" for="${ID}_chat_preset">当前聊天绑定预设</label>
        <select id="${ID}_chat_preset" class="${P}-select"></select>
        <p class="${P}-hint" id="${ID}_preset_status">网关地址、API Token、格式与流式开关请在 ST 原生 TTS 扩展中选择 <b>${TTS_GATEWAY_PROVIDER_NAME}</b> 配置。</p>
      </div>
    </div>
  `;

  const $listenMode = container.querySelector(`#${ID}_listen_mode`);
  const $autoPlay = container.querySelector(`#${ID}_auto_play`);
  const $narrateUser = container.querySelector(`#${ID}_narrate_user`);
  const $narration = container.querySelector(`#${ID}_narration`);
  const $dialogue = container.querySelector(`#${ID}_dialogue`);
  const $standardQuotes = container.querySelector(`#${ID}_standard_quotes`);
  const $globalPreset = container.querySelector(`#${ID}_global_preset`);
  const $chatPreset = container.querySelector(`#${ID}_chat_preset`);
  const $refreshPresets = container.querySelector(`#${ID}_refresh_presets`);
  const $status = container.querySelector(`#${ID}_preset_status`);

  let cachedPresets = [];

  const syncPresetSelects = () => {
    const chatPresetId = getChatPresetId?.(ctx.st) || '';
    populatePresetSelect($globalPreset, cachedPresets, s.presetId || '', '不使用预设');
    populatePresetSelect($chatPreset, cachedPresets, chatPresetId, '跟随全局默认');
  };

  const refreshPresets = async () => {
    $refreshPresets.disabled = true;
    try {
      const providerSettings = getProviderSettings?.(ctx.st);
      cachedPresets = await fetchListeningPresets(providerSettings);
      syncPresetSelects();
      $status.textContent = `已加载 ${cachedPresets.length} 个听书预设；网关连接配置在 ST 原生 TTS 扩展「${TTS_GATEWAY_PROVIDER_NAME}」中修改。`;
    } catch (err) {
      syncPresetSelects();
      $status.textContent = `无法加载网关预设 (${err?.message || err})，请检查 ${TTS_GATEWAY_PROVIDER_NAME} 端点配置。`;
    } finally {
      $refreshPresets.disabled = false;
    }
  };

  $listenMode.checked = Boolean(s.listenMode);
  $autoPlay.checked = Boolean(s.autoPlay);
  $narrateUser.checked = Boolean(s.narrateUser);
  $narration.checked = s.narration !== false;
  $dialogue.checked = s.dialogue !== false;
  $standardQuotes.checked = Boolean(s.standardQuotesOnly);
  syncPresetSelects();

  $listenMode.addEventListener('change', () => {
    s.listenMode = $listenMode.checked;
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

  $narration.addEventListener('change', () => {
    s.narration = $narration.checked;
    ctx.saveSettings();
  });

  $dialogue.addEventListener('change', () => {
    s.dialogue = $dialogue.checked;
    ctx.saveSettings();
  });

  $standardQuotes.addEventListener('change', () => {
    s.standardQuotesOnly = $standardQuotes.checked;
    ctx.saveSettings();
  });

  $globalPreset.addEventListener('change', () => {
    s.presetId = $globalPreset.value;
    ctx.saveSettings();
  });

  $chatPreset.addEventListener('change', () => {
    setChatPresetId?.(ctx.st, $chatPreset.value);
  });

  $refreshPresets.addEventListener('click', () => {
    void refreshPresets();
  });

  onPresetSyncRegister?.(syncPresetSelects);
  onPresetRefreshRegister?.(refreshPresets);
  void refreshPresets();
}
