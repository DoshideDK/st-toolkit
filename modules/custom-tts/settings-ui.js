/**
 * 自定义 TTS 设置面板（复用 styles/panel.css 中的 ${CSS_PREFIX}-* 原语）。
 */

import { CSS_PREFIX } from '../../core/meta.js';
import { DEFAULT_CHAR_MAP, formatCharMapText, parseCharMapText } from './parser.js';
import { CUSTOM_GSVI_PROVIDER_NAME } from './gsvi-provider.js';

export function renderCustomTtsSettings(container, ctx) {
  const P = CSS_PREFIX;
  const ID = `${P}_ctts`;
  const s = ctx.settings;

  container.innerHTML = `
    <div class="${P}-form">
      <label class="${P}-row" for="${ID}_custom_mode">
        <span class="${P}-row-text">
          <span class="${P}-row-title">启用多角色 Custom Mode</span>
          <span class="${P}-hint">按段落提取引号对话，根据旁白中最先出现的角色名自动匹配音色播放；点击消息朗读按钮时也会接管播报。</span>
        </span>
        <span class="${P}-switch is-sm">
          <input id="${ID}_custom_mode" type="checkbox" />
          <span class="${P}-switch-track" aria-hidden="true"></span>
        </span>
      </label>

      <label class="${P}-row" for="${ID}_auto_play">
        <span class="${P}-row-text">
          <span class="${P}-row-title">AI 回复完成时自动播报</span>
          <span class="${P}-hint">仅在开启 Custom Mode 时生效；如同时开启 ST 原生 TTS 自动生成，建议关闭原生自动生成避免重复播放。</span>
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

      <label class="${P}-row" for="${ID}_standard_quotes">
        <span class="${P}-row-text">
          <span class="${P}-row-title">GSVI 仅朗读中英文双引号</span>
          <span class="${P}-hint">使用 ${CUSTOM_GSVI_PROVIDER_NAME} 时，仅保留 "" / “” / ＂＂，忽略 «» / 「」 / 『』。</span>
        </span>
        <span class="${P}-switch is-sm">
          <input id="${ID}_standard_quotes" type="checkbox" />
          <span class="${P}-switch-track" aria-hidden="true"></span>
        </span>
      </label>

      <div class="${P}-divider"></div>

      <div class="${P}-field">
        <div class="${P}-inline-row">
          <label class="${P}-field-label" for="${ID}_char_map">角色音色映射表（每行：角色名=音色ID）</label>
          <span class="${P}-badge" id="${ID}_char_count">0 项</span>
        </div>
        <textarea id="${ID}_char_map" class="${P}-textarea" rows="6" spellcheck="false" placeholder="角色名=音色ID"></textarea>
        <div class="${P}-actions">
          <button type="button" id="${ID}_reset_map" class="${P}-btn">
            <i class="fa-solid fa-trash-can" aria-hidden="true"></i>
            <span>清空映射</span>
          </button>
        </div>
        <p class="${P}-hint">支持每行 <code>角色名=音色ID</code> 或 JSON 格式；在 ST 原生 TTS 扩展中选择 <b>${CUSTOM_GSVI_PROVIDER_NAME}</b> 可配置端点及切换标准 GSVI / Aidub Listening 模式。</p>
      </div>
    </div>
  `;

  const $customMode = container.querySelector(`#${ID}_custom_mode`);
  const $autoPlay = container.querySelector(`#${ID}_auto_play`);
  const $narrateUser = container.querySelector(`#${ID}_narrate_user`);
  const $standardQuotes = container.querySelector(`#${ID}_standard_quotes`);
  const $charMap = container.querySelector(`#${ID}_char_map`);
  const $charCount = container.querySelector(`#${ID}_char_count`);
  const $resetMap = container.querySelector(`#${ID}_reset_map`);

  const updateCount = () => {
    const count = Object.keys(s.charMap || {}).length;
    $charCount.textContent = `${count} 项`;
  };

  $customMode.checked = Boolean(s.customMode);
  $autoPlay.checked = Boolean(s.autoPlay);
  $narrateUser.checked = Boolean(s.narrateUser);
  $standardQuotes.checked = Boolean(s.standardQuotesOnly);
  $charMap.value = formatCharMapText(s.charMap);
  updateCount();

  $customMode.addEventListener('change', () => {
    s.customMode = $customMode.checked;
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

  $standardQuotes.addEventListener('change', () => {
    s.standardQuotesOnly = $standardQuotes.checked;
    ctx.saveSettings();
  });

  $charMap.addEventListener('input', () => {
    s.charMap = parseCharMapText($charMap.value);
    updateCount();
    ctx.saveSettings();
  });

  $resetMap.addEventListener('click', () => {
    s.charMap = { ...DEFAULT_CHAR_MAP };
    $charMap.value = formatCharMapText(s.charMap);
    updateCount();
    ctx.saveSettings();
  });
}
