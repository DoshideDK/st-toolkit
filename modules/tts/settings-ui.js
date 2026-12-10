/**
 * TTS Gateway 统一设置面板（单一配置入口，复用 styles/panel.css 原语与模块 style.css）。
 *
 * - 网关连接（Endpoint / API Token）与默认合成参数（后端 / 格式 / 语种 / 语速 / 流式）
 * - 多角色听书模式开关与全局/当前聊天预设绑定
 * - 每个角色独立并排配置「后端」与「说话人（实时搜索）」
 */

import { CSS_PREFIX } from '../../core/meta.js';
import {
  AUDIO_FORMATS,
  DEFAULT_GATEWAY_SETTINGS,
  LANGUAGE_OPTIONS,
  fetchGatewayBackends,
  fetchGatewayVoices,
  fetchListeningPresets,
  filterVoicesByQuery,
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

function populateBackendSelect($select, backends, selectedId, emptyLabel) {
  $select.innerHTML = '';

  const emptyOpt = document.createElement('option');
  emptyOpt.value = '';
  emptyOpt.textContent = emptyLabel;
  $select.appendChild(emptyOpt);

  let found = !selectedId;
  for (const b of backends) {
    const opt = document.createElement('option');
    opt.value = b.id;
    opt.textContent = b.name;
    if (b.id === selectedId) {
      opt.selected = true;
      found = true;
    }
    $select.appendChild(opt);
  }

  if (selectedId && !found) {
    const offlineOpt = document.createElement('option');
    offlineOpt.value = selectedId;
    offlineOpt.textContent = selectedId;
    offlineOpt.selected = true;
    $select.appendChild(offlineOpt);
  }

  $select.value = selectedId || '';
}

function getCurrentChatCharacterName(st) {
  const ctx = st?.getContext?.();
  if (!ctx) return '';
  if (ctx.characterId !== undefined && ctx.characterId !== null) {
    const ch = ctx.characters?.[ctx.characterId];
    if (ch?.name) return String(ch.name).trim();
  }
  return '';
}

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
  if (!s.roleBindings || typeof s.roleBindings !== 'object') {
    s.roleBindings = {};
  }

  const formatOptionsHtml = AUDIO_FORMATS.map(
    fmt => `<option value="${fmt}">${fmt.toUpperCase()}</option>`,
  ).join('');
  const langOptionsHtml = LANGUAGE_OPTIONS.map(
    opt => `<option value="${opt.value}">${opt.label}</option>`,
  ).join('');

  container.innerHTML = `
    <div class="${P}-form">
      <div class="${P}-field">
        <div class="${P}-inline-row">
          <span class="${P}-field-label">网关连接（Endpoint / API Token）</span>
          <button type="button" id="${ID}_refresh_gateway" class="stk-tts-icon-btn" title="重新连接并刷新后端、音色与预设">
            <i class="fa-solid fa-rotate" aria-hidden="true"></i>
          </button>
        </div>
        <div class="stk-tts-pair">
          <input id="${ID}_endpoint" type="text" class="${P}-input" placeholder="http://127.0.0.1:8000" />
          <input id="${ID}_token" type="password" class="${P}-input" placeholder="API Token (可选)" autocomplete="off" />
        </div>
        <p class="${P}-hint" id="${ID}_gateway_status">未连接</p>
      </div>

      <div class="${P}-field">
        <span class="${P}-field-label">默认后端 / 格式</span>
        <div class="stk-tts-pair">
          <select id="${ID}_backend" class="${P}-select" title="默认后端"></select>
          <select id="${ID}_format" class="${P}-select" title="音频格式">${formatOptionsHtml}</select>
        </div>
      </div>

      <div class="${P}-field">
        <span class="${P}-field-label">语种 / 语速</span>
        <div class="stk-tts-pair">
          <select id="${ID}_language" class="${P}-select" title="语种">${langOptionsHtml}</select>
          <input id="${ID}_speed" type="number" class="${P}-input" min="0.5" max="2" step="0.05" title="语速 (0.5 ~ 2.0)" />
        </div>
      </div>

      <label class="${P}-row" for="${ID}_stream">
        <span class="${P}-row-text">
          <span class="${P}-row-title">流式播放 (WAV)</span>
          <span class="${P}-hint">WAV 格式下边合成边播，降低首字延迟。</span>
        </span>
        <span class="${P}-switch is-sm">
          <input id="${ID}_stream" type="checkbox" />
          <span class="${P}-switch-track" aria-hidden="true"></span>
        </span>
      </label>

      <div class="${P}-divider"></div>

      <label class="${P}-row" for="${ID}_listen_mode">
        <span class="${P}-row-text">
          <span class="${P}-row-title">启用多角色听书模式 (listen)</span>
          <span class="${P}-hint">通过 /api/listening 自动分角色流式播报；点击消息朗读按钮时接管。</span>
        </span>
        <span class="${P}-switch is-sm">
          <input id="${ID}_listen_mode" type="checkbox" />
          <span class="${P}-switch-track" aria-hidden="true"></span>
        </span>
      </label>

      <label class="${P}-row" for="${ID}_auto_play">
        <span class="${P}-row-text">
          <span class="${P}-row-title">AI 回复完成时自动播报</span>
          <span class="${P}-hint">新声音到来直接顶掉旧声音；建议关闭 ST 原生 TTS 自动生成。</span>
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
          <span class="${P}-hint">仅识别 "" / “” / ＂＂，忽略 «» / 「」 / 『』。</span>
        </span>
        <span class="${P}-switch is-sm">
          <input id="${ID}_standard_quotes" type="checkbox" />
          <span class="${P}-switch-track" aria-hidden="true"></span>
        </span>
      </label>

      <div class="${P}-divider"></div>

      <div class="${P}-field">
        <span class="${P}-field-label">听书预设（全局 / 当前聊天）</span>
        <div class="stk-tts-pair">
          <select id="${ID}_global_preset" class="${P}-select" title="全局默认预设"></select>
          <select id="${ID}_chat_preset" class="${P}-select" title="当前聊天绑定预设"></select>
        </div>
      </div>

      <div class="${P}-divider"></div>

      <div class="${P}-field">
        <div class="${P}-inline-row">
          <span class="${P}-field-label">角色音色（后端 + 说话人）</span>
          <span class="${P}-badge" id="${ID}_role_count">0</span>
        </div>
        <div id="${ID}_role_list" class="stk-tts-role-list"></div>
        <div class="stk-tts-add-row">
          <input id="${ID}_role_input" type="text" class="${P}-input" placeholder="输入角色名回车添加" />
          <button type="button" id="${ID}_role_add" class="stk-tts-icon-btn" title="添加角色">
            <i class="fa-solid fa-plus" aria-hidden="true"></i>
          </button>
        </div>
      </div>
    </div>
  `;

  const $endpoint = container.querySelector(`#${ID}_endpoint`);
  const $token = container.querySelector(`#${ID}_token`);
  const $backend = container.querySelector(`#${ID}_backend`);
  const $format = container.querySelector(`#${ID}_format`);
  const $language = container.querySelector(`#${ID}_language`);
  const $speed = container.querySelector(`#${ID}_speed`);
  const $stream = container.querySelector(`#${ID}_stream`);
  const $listenMode = container.querySelector(`#${ID}_listen_mode`);
  const $autoPlay = container.querySelector(`#${ID}_auto_play`);
  const $narrateUser = container.querySelector(`#${ID}_narrate_user`);
  const $narration = container.querySelector(`#${ID}_narration`);
  const $dialogue = container.querySelector(`#${ID}_dialogue`);
  const $standardQuotes = container.querySelector(`#${ID}_standard_quotes`);
  const $globalPreset = container.querySelector(`#${ID}_global_preset`);
  const $chatPreset = container.querySelector(`#${ID}_chat_preset`);
  const $refreshBtn = container.querySelector(`#${ID}_refresh_gateway`);
  const $roleCount = container.querySelector(`#${ID}_role_count`);
  const $roleList = container.querySelector(`#${ID}_role_list`);
  const $roleInput = container.querySelector(`#${ID}_role_input`);
  const $roleAdd = container.querySelector(`#${ID}_role_add`);
  const $status = container.querySelector(`#${ID}_gateway_status`);

  let cachedPresets = [];
  let cachedBackends = [];
  /** @type {Map<string, Array<{ name: string, voice_id: string }>>} */
  const voicesByBackend = new Map();
  let openPopoverCleanup = null;
  let debounceTimer = null;

  function closeActivePopover() {
    if (openPopoverCleanup) {
      const fn = openPopoverCleanup;
      openPopoverCleanup = null;
      fn();
    }
  }

  async function ensureVoicesForBackend(backendId, { force = false } = {}) {
    const key = String(backendId ?? '').trim();
    if (!force && voicesByBackend.has(key)) {
      return voicesByBackend.get(key);
    }
    const cfg = getGatewaySettings?.(s) || DEFAULT_GATEWAY_SETTINGS;
    const list = await fetchGatewayVoices({ ...cfg, backend: key });
    voicesByBackend.set(key, list);
    return list;
  }

  function resolveVoiceLabel(backendId, voiceId) {
    if (!voiceId) return '';
    const key = String(backendId ?? '').trim();
    const list = voicesByBackend.get(key) || [];
    const hit = list.find(v => v.voice_id === voiceId);
    return hit ? hit.name : voiceId;
  }

  function createSearchableVoicePicker({ backendId, value, onSelect }) {
    const wrap = document.createElement('div');
    wrap.className = 'stk-tts-picker';

    const trigger = document.createElement('button');
    trigger.type = 'button';
    trigger.className = 'stk-tts-picker-trigger';

    const labelSpan = document.createElement('span');
    labelSpan.className = 'stk-tts-picker-label';
    const updateTriggerText = nextVal => {
      const label = resolveVoiceLabel(backendId, nextVal);
      if (label) {
        labelSpan.textContent = label;
        labelSpan.classList.remove('is-placeholder');
      } else {
        labelSpan.textContent = '选择说话人';
        labelSpan.classList.add('is-placeholder');
      }
    };
    updateTriggerText(value);

    const caret = document.createElement('i');
    caret.className = 'fa-solid fa-chevron-down stk-tts-picker-caret';
    caret.setAttribute('aria-hidden', 'true');

    trigger.append(labelSpan, caret);

    const popover = document.createElement('div');
    popover.className = 'stk-tts-popover';
    popover.hidden = true;

    const searchInput = document.createElement('input');
    searchInput.type = 'text';
    searchInput.className = 'stk-tts-search';
    searchInput.placeholder = '搜索说话人...';
    searchInput.autocomplete = 'off';

    const optionsBox = document.createElement('div');
    optionsBox.className = 'stk-tts-options';

    popover.append(searchInput, optionsBox);
    wrap.append(trigger, popover);

    let currentVal = value;
    let currentVoices = voicesByBackend.get(String(backendId ?? '').trim()) || [];

    const renderOptions = query => {
      optionsBox.innerHTML = '';
      const filtered = filterVoicesByQuery(currentVoices, query);

      if (!query.trim()) {
        const clearBtn = document.createElement('button');
        clearBtn.type = 'button';
        clearBtn.className = `stk-tts-option${!currentVal ? ' is-active' : ''}`;
        clearBtn.innerHTML = '<span class="stk-tts-option-name">跟随默认</span>';
        clearBtn.addEventListener('click', () => {
          currentVal = '';
          updateTriggerText('');
          onSelect('');
          closeActivePopover();
        });
        optionsBox.appendChild(clearBtn);
      }

      if (filtered.length === 0) {
        const empty = document.createElement('div');
        empty.className = 'stk-tts-empty';
        empty.textContent = currentVoices.length === 0 ? '暂无可用说话人' : '无匹配说话人';
        optionsBox.appendChild(empty);
        return;
      }

      const limit = Math.min(filtered.length, 120);
      for (let i = 0; i < limit; i++) {
        const v = filtered[i];
        const optBtn = document.createElement('button');
        optBtn.type = 'button';
        optBtn.className = `stk-tts-option${v.voice_id === currentVal ? ' is-active' : ''}`;
        const nameSpan = document.createElement('span');
        nameSpan.className = 'stk-tts-option-name';
        nameSpan.textContent = v.name;
        optBtn.title = v.voice_id;
        optBtn.appendChild(nameSpan);
        optBtn.addEventListener('click', () => {
          currentVal = v.voice_id;
          updateTriggerText(v.voice_id);
          onSelect(v.voice_id);
          closeActivePopover();
        });
        optionsBox.appendChild(optBtn);
      }
    };

    searchInput.addEventListener('input', () => renderOptions(searchInput.value));
    searchInput.addEventListener('keydown', e => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        closeActivePopover();
      }
    });

    trigger.addEventListener('click', async e => {
      e.stopPropagation();
      const wasOpen = !popover.hidden;
      closeActivePopover();
      if (wasOpen) return;

      popover.hidden = false;
      searchInput.value = '';
      optionsBox.innerHTML = '<div class="stk-tts-empty">加载中...</div>';

      const onOutside = ev => {
        if (!wrap.contains(ev.target)) closeActivePopover();
      };
      document.addEventListener('click', onOutside, true);
      openPopoverCleanup = () => {
        popover.hidden = true;
        document.removeEventListener('click', onOutside, true);
      };

      try {
        currentVoices = await ensureVoicesForBackend(backendId);
        updateTriggerText(currentVal);
        renderOptions('');
      } catch (err) {
        optionsBox.innerHTML = `<div class="stk-tts-empty">加载失败: ${err?.message || err}</div>`;
      }
      searchInput.focus({ preventScroll: true });
    });

    return {
      el: wrap,
      setBackend(nextBackend) {
        backendId = nextBackend;
        currentVoices = voicesByBackend.get(String(nextBackend ?? '').trim()) || [];
        updateTriggerText(currentVal);
      },
      setValue(nextVal) {
        currentVal = nextVal;
        updateTriggerText(nextVal);
      },
    };
  }

  function renderRoleBindings() {
    closeActivePopover();
    const entries = Object.entries(s.roleBindings || {});
    $roleCount.textContent = String(entries.length);
    $roleList.innerHTML = '';

    const activeChar = getCurrentChatCharacterName(ctx.st);
    $roleInput.placeholder = activeChar ? `输入角色名（如 ${activeChar}）` : '输入角色名回车添加';

    for (const [roleName, binding] of entries) {
      const spec = binding && typeof binding === 'object' ? binding : { backend: '', voice: '' };
      const row = document.createElement('div');
      row.className = 'stk-tts-role-row';

      const head = document.createElement('div');
      head.className = 'stk-tts-role-head';

      const nameEl = document.createElement('span');
      nameEl.className = 'stk-tts-role-name';
      nameEl.textContent = roleName;

      const delBtn = document.createElement('button');
      delBtn.type = 'button';
      delBtn.className = 'stk-tts-icon-btn';
      delBtn.title = '移除角色';
      delBtn.innerHTML = '<i class="fa-solid fa-xmark" aria-hidden="true"></i>';
      delBtn.addEventListener('click', () => {
        delete s.roleBindings[roleName];
        ctx.saveSettings();
        renderRoleBindings();
      });

      head.append(nameEl, delBtn);

      const pair = document.createElement('div');
      pair.className = 'stk-tts-pair';

      const backendSelect = document.createElement('select');
      backendSelect.className = `${P}-select`;
      backendSelect.title = '选择后端';
      populateBackendSelect(backendSelect, cachedBackends, spec.backend || '', '默认后端');

      const effectiveBackend = spec.backend || s.backend || '';
      const voicePicker = createSearchableVoicePicker({
        backendId: effectiveBackend,
        value: spec.voice || '',
        onSelect: nextVoice => {
          s.roleBindings[roleName] = {
            backend: backendSelect.value,
            voice: nextVoice,
          };
          ctx.saveSettings();
        },
      });

      backendSelect.addEventListener('change', async () => {
        const nextBackend = backendSelect.value;
        s.roleBindings[roleName] = {
          backend: nextBackend,
          voice: '',
        };
        ctx.saveSettings();
        const targetBackend = nextBackend || s.backend || '';
        voicePicker.setBackend(targetBackend);
        voicePicker.setValue('');
        try {
          await ensureVoicesForBackend(targetBackend);
          voicePicker.setBackend(targetBackend);
        } catch (_) {
          // 打开下拉时再提示
        }
      });

      pair.append(backendSelect, voicePicker.el);
      row.append(head, pair);
      $roleList.appendChild(row);
    }
  }

  function addRoleFromInput() {
    const raw = $roleInput.value.trim() || getCurrentChatCharacterName(ctx.st);
    if (!raw) return;
    if (!s.roleBindings[raw]) {
      s.roleBindings[raw] = { backend: s.backend || '', voice: '' };
      ctx.saveSettings();
    }
    $roleInput.value = '';
    renderRoleBindings();
  }

  const syncAllSelects = () => {
    const chatPresetId = getChatPresetId?.(ctx.st) || '';
    populateBackendSelect($backend, cachedBackends, s.backend || '', '自动路由');
    populatePresetSelect($globalPreset, cachedPresets, s.presetId || '', '全局：不用预设');
    populatePresetSelect($chatPreset, cachedPresets, chatPresetId, '本聊：跟随全局');
    renderRoleBindings();
  };

  const refreshGatewayData = async () => {
    $refreshBtn.disabled = true;
    $status.textContent = '正在连接网关...';
    voicesByBackend.clear();
    try {
      const cfg = getGatewaySettings?.(s) || DEFAULT_GATEWAY_SETTINGS;
      const [backendsRes, presetsRes] = await Promise.allSettled([
        fetchGatewayBackends(cfg),
        fetchListeningPresets(cfg),
      ]);

      const errors = [];
      if (backendsRes.status === 'fulfilled') {
        cachedBackends = backendsRes.value;
        if (!s.backend && cachedBackends.length > 0) {
          const preferred = cachedBackends.find(b => b.id !== 'fake_tts') || cachedBackends[0];
          s.backend = preferred.id;
          ctx.saveSettings();
        }
      } else {
        errors.push(backendsRes.reason?.message || String(backendsRes.reason));
      }

      if (presetsRes.status === 'fulfilled') {
        cachedPresets = presetsRes.value;
      } else {
        errors.push(presetsRes.reason?.message || String(presetsRes.reason));
      }

      const backendsToPreload = new Set();
      if (s.backend) backendsToPreload.add(s.backend);
      for (const spec of Object.values(s.roleBindings || {})) {
        if (spec?.backend) backendsToPreload.add(spec.backend);
      }
      await Promise.allSettled(
        [...backendsToPreload].map(be => ensureVoicesForBackend(be, { force: true })),
      );

      syncAllSelects();
      if (errors.length === 0) {
        $status.textContent = `已连接：${cachedBackends.length} 后端 · ${cachedPresets.length} 预设`;
      } else {
        $status.textContent = `连接异常：${errors[0]}`;
      }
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
  $format.value = s.format ?? DEFAULT_GATEWAY_SETTINGS.format;
  $language.value = s.language ?? DEFAULT_GATEWAY_SETTINGS.language;
  $speed.value = String(s.speed ?? DEFAULT_GATEWAY_SETTINGS.speed);
  $stream.checked = s.stream !== false;
  $listenMode.checked = Boolean(s.listenMode);
  $autoPlay.checked = Boolean(s.autoPlay);
  $narrateUser.checked = Boolean(s.narrateUser);
  $narration.checked = s.narration !== false;
  $dialogue.checked = s.dialogue !== false;
  $standardQuotes.checked = Boolean(s.standardQuotesOnly);
  syncAllSelects();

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

  $backend.addEventListener('change', async () => {
    s.backend = $backend.value;
    ctx.saveSettings();
    try {
      await ensureVoicesForBackend(s.backend, { force: true });
    } catch (_) {
      // 忽略
    }
    renderRoleBindings();
  });

  $format.addEventListener('change', () => {
    s.format = $format.value;
    ctx.saveSettings();
  });

  $language.addEventListener('change', () => {
    s.language = $language.value;
    ctx.saveSettings();
  });

  $speed.addEventListener('change', () => {
    const num = parseFloat($speed.value);
    s.speed = Number.isFinite(num) && num > 0 ? Math.min(2, Math.max(0.5, num)) : 1;
    $speed.value = String(s.speed);
    ctx.saveSettings();
  });

  $stream.addEventListener('change', () => {
    s.stream = $stream.checked;
    ctx.saveSettings();
  });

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

  $roleAdd.addEventListener('click', addRoleFromInput);
  $roleInput.addEventListener('keydown', e => {
    if (e.key === 'Enter') {
      e.preventDefault();
      addRoleFromInput();
    }
  });

  $refreshBtn.addEventListener('click', () => {
    void refreshGatewayData();
  });

  onPresetSyncRegister?.(syncAllSelects);
  void refreshGatewayData();
}
