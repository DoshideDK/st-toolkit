/**
 * TTS Gateway 统一设置面板（单一配置入口，100% 自绘统一暗色原语，零原生 select 混杂）。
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

function getCurrentChatCharacterName(st) {
  const ctx = st?.getContext?.();
  if (!ctx) return '';
  if (ctx.characterId !== undefined && ctx.characterId !== null) {
    const ch = ctx.characters?.[ctx.characterId];
    if (ch?.name) return String(ch.name).trim();
  }
  return '';
}

function clampSpeed(raw) {
  const num = parseFloat(raw);
  if (!Number.isFinite(num) || num <= 0) return 1;
  return Math.round(Math.min(2, Math.max(0.5, num)) * 100) / 100;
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

  container.innerHTML = `
    <div class="${P}-form">
      <div class="${P}-field">
        <div class="${P}-inline-row">
          <span class="${P}-field-label">网关连接</span>
          <button type="button" id="${ID}_refresh_gateway" class="stk-tts-icon-btn is-sm" title="重新连接并刷新后端、音色与预设">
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
        <span class="${P}-field-label">默认后端 / 格式</span>
        <div class="stk-tts-pair" id="${ID}_backend_format_pair"></div>
      </div>

      <div class="${P}-field">
        <span class="${P}-field-label">语种 / 语速</span>
        <div class="stk-tts-pair" id="${ID}_lang_speed_pair"></div>
      </div>

      <label class="${P}-row" for="${ID}_stream">
        <span class="${P}-row-text">
          <span class="${P}-row-title">WAV 流式播放</span>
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
          <span class="${P}-row-title">启用多角色听书模式</span>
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
          <span class="${P}-hint">含后台生成完成的回复，建议关闭 ST 原生 TTS 自动生成。</span>
        </span>
        <span class="${P}-switch is-sm">
          <input id="${ID}_auto_play" type="checkbox" />
          <span class="${P}-switch-track" aria-hidden="true"></span>
        </span>
      </label>

      <div class="${P}-field">
        <span class="${P}-field-label">播报队列</span>
        <div id="${ID}_queue_mode_slot"></div>
      </div>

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
        <span class="${P}-field-label">听书预设</span>
        <div class="stk-tts-pair" id="${ID}_preset_pair"></div>
      </div>

      <div class="${P}-divider"></div>

      <div class="${P}-field">
        <div class="${P}-inline-row">
          <span class="${P}-field-label">角色音色</span>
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
  const $backendFormatPair = container.querySelector(`#${ID}_backend_format_pair`);
  const $langSpeedPair = container.querySelector(`#${ID}_lang_speed_pair`);
  const $presetPair = container.querySelector(`#${ID}_preset_pair`);
  const $stream = container.querySelector(`#${ID}_stream`);
  const $listenMode = container.querySelector(`#${ID}_listen_mode`);
  const $autoPlay = container.querySelector(`#${ID}_auto_play`);
  const $queueModeSlot = container.querySelector(`#${ID}_queue_mode_slot`);
  const $narrateUser = container.querySelector(`#${ID}_narrate_user`);
  const $narration = container.querySelector(`#${ID}_narration`);
  const $dialogue = container.querySelector(`#${ID}_dialogue`);
  const $standardQuotes = container.querySelector(`#${ID}_standard_quotes`);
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

  /**
   * 统一风格自定义下拉选择器（支持静态选项或异步加载 + 可选实时搜索）。
   */
  function createStudioPicker({
    value = '',
    placeholder = '请选择',
    emptyOptionLabel = '',
    searchable = false,
    searchPlaceholder = '搜索...',
    alignRight = false,
    getOptions,
    loadOptions,
    onSelect,
  }) {
    const wrap = document.createElement('div');
    wrap.className = `stk-tts-picker${alignRight ? ' is-align-right' : ''}`;

    const trigger = document.createElement('button');
    trigger.type = 'button';
    trigger.className = 'stk-tts-picker-trigger';

    const labelSpan = document.createElement('span');
    labelSpan.className = 'stk-tts-picker-label';

    const caret = document.createElement('i');
    caret.className = 'fa-solid fa-chevron-down stk-tts-picker-caret';
    caret.setAttribute('aria-hidden', 'true');

    trigger.append(labelSpan, caret);

    const popover = document.createElement('div');
    popover.className = 'stk-tts-popover';
    popover.hidden = true;

    let searchInput = null;
    if (searchable) {
      searchInput = document.createElement('input');
      searchInput.type = 'text';
      searchInput.className = 'stk-tts-search';
      searchInput.placeholder = searchPlaceholder;
      searchInput.autocomplete = 'off';
      popover.appendChild(searchInput);
    }

    const optionsBox = document.createElement('div');
    optionsBox.className = 'stk-tts-options';
    popover.appendChild(optionsBox);

    wrap.append(trigger, popover);

    let currentVal = value;

    const updateTrigger = () => {
      const list = getOptions?.() || [];
      if (!currentVal) {
        labelSpan.textContent = emptyOptionLabel || placeholder;
        labelSpan.classList.toggle('is-placeholder', !emptyOptionLabel);
        return;
      }
      const hit = list.find(item => item.value === currentVal);
      labelSpan.textContent = hit ? hit.label : currentVal;
      labelSpan.classList.remove('is-placeholder');
    };

    const renderOptions = (list, query = '') => {
      optionsBox.innerHTML = '';
      const q = String(query || '').trim().toLowerCase();
      const filtered = q
        ? list.filter(
            item =>
              String(item.label || '').toLowerCase().includes(q) ||
              String(item.value || '').toLowerCase().includes(q),
          )
        : list;

      if (emptyOptionLabel && !q) {
        const emptyBtn = document.createElement('button');
        emptyBtn.type = 'button';
        emptyBtn.className = `stk-tts-option${!currentVal ? ' is-active' : ''}`;
        const span = document.createElement('span');
        span.className = 'stk-tts-option-name';
        span.textContent = emptyOptionLabel;
        emptyBtn.appendChild(span);
        emptyBtn.addEventListener('click', () => {
          currentVal = '';
          updateTrigger();
          onSelect?.('');
          closeActivePopover();
        });
        optionsBox.appendChild(emptyBtn);
      }

      if (filtered.length === 0) {
        const empty = document.createElement('div');
        empty.className = 'stk-tts-empty';
        empty.textContent = list.length === 0 ? '暂无可选项' : '无匹配项';
        optionsBox.appendChild(empty);
        return;
      }

      const limit = Math.min(filtered.length, 150);
      for (let i = 0; i < limit; i++) {
        const item = filtered[i];
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = `stk-tts-option${item.value === currentVal ? ' is-active' : ''}`;
        btn.title = item.title || item.value;
        const span = document.createElement('span');
        span.className = 'stk-tts-option-name';
        span.textContent = item.label;
        btn.appendChild(span);
        btn.addEventListener('click', () => {
          currentVal = item.value;
          updateTrigger();
          onSelect?.(item.value);
          closeActivePopover();
        });
        optionsBox.appendChild(btn);
      }
    };

    if (searchInput) {
      searchInput.addEventListener('input', () => {
        renderOptions(getOptions?.() || [], searchInput.value);
      });
      searchInput.addEventListener('keydown', e => {
        if (e.key === 'Escape') {
          e.stopPropagation();
          closeActivePopover();
        }
      });
    }

    trigger.addEventListener('click', async e => {
      e.stopPropagation();
      const wasOpen = !popover.hidden;
      closeActivePopover();
      if (wasOpen) return;

      popover.hidden = false;
      wrap.classList.add('is-open');
      if (searchInput) searchInput.value = '';

      const onOutside = ev => {
        if (!wrap.contains(ev.target)) closeActivePopover();
      };
      const onEsc = ev => {
        if (ev.key === 'Escape') closeActivePopover();
      };
      document.addEventListener('click', onOutside, true);
      document.addEventListener('keydown', onEsc, true);
      openPopoverCleanup = () => {
        popover.hidden = true;
        wrap.classList.remove('is-open');
        document.removeEventListener('click', onOutside, true);
        document.removeEventListener('keydown', onEsc, true);
      };

      if (typeof loadOptions === 'function') {
        optionsBox.innerHTML = '<div class="stk-tts-empty">加载中...</div>';
        try {
          const loaded = await loadOptions();
          updateTrigger();
          renderOptions(loaded, '');
        } catch (err) {
          optionsBox.innerHTML = `<div class="stk-tts-empty">加载失败: ${err?.message || err}</div>`;
        }
      } else {
        renderOptions(getOptions?.() || [], '');
      }

      if (searchInput) {
        searchInput.focus({ preventScroll: true });
      }
    });

    updateTrigger();

    return {
      el: wrap,
      setValue(nextVal) {
        currentVal = nextVal;
        updateTrigger();
      },
      refresh: updateTrigger,
    };
  }

  // 默认后端 + 音频格式
  const defaultBackendPicker = createStudioPicker({
    value: s.backend || '',
    emptyOptionLabel: '自动路由',
    searchable: true,
    searchPlaceholder: '搜索后端...',
    getOptions: () => cachedBackends.map(b => ({ value: b.id, label: b.name })),
    onSelect: async nextBackend => {
      s.backend = nextBackend;
      ctx.saveSettings();
      try {
        await ensureVoicesForBackend(s.backend, { force: true });
      } catch (_) {
        // 忽略
      }
      renderRoleBindings();
    },
  });

  const formatPicker = createStudioPicker({
    value: s.format || DEFAULT_GATEWAY_SETTINGS.format,
    alignRight: true,
    getOptions: () => AUDIO_FORMATS.map(fmt => ({ value: fmt, label: fmt.toUpperCase() })),
    onSelect: nextFmt => {
      s.format = nextFmt;
      ctx.saveSettings();
    },
  });
  $backendFormatPair.append(defaultBackendPicker.el, formatPicker.el);

  // 语种 + 语速步进器
  const langPicker = createStudioPicker({
    value: s.language || DEFAULT_GATEWAY_SETTINGS.language,
    getOptions: () => LANGUAGE_OPTIONS.map(o => ({ value: o.value, label: o.label })),
    onSelect: nextLang => {
      s.language = nextLang;
      ctx.saveSettings();
    },
  });

  const speedStepper = document.createElement('div');
  speedStepper.className = 'stk-tts-stepper';
  speedStepper.innerHTML = `
    <button type="button" class="stk-tts-step-btn" data-step="-0.05" title="减速">
      <i class="fa-solid fa-minus" aria-hidden="true"></i>
    </button>
    <input type="number" class="stk-tts-step-val" min="0.5" max="2" step="0.05" title="语速" />
    <button type="button" class="stk-tts-step-btn" data-step="0.05" title="加速">
      <i class="fa-solid fa-plus" aria-hidden="true"></i>
    </button>
  `;
  const $speedInput = speedStepper.querySelector('.stk-tts-step-val');
  const setSpeedValue = val => {
    s.speed = clampSpeed(val);
    $speedInput.value = s.speed.toFixed(2).replace(/\.?0+$/, '');
    ctx.saveSettings();
  };
  $speedInput.value = clampSpeed(s.speed ?? DEFAULT_GATEWAY_SETTINGS.speed)
    .toFixed(2)
    .replace(/\.?0+$/, '');
  $speedInput.addEventListener('change', () => setSpeedValue($speedInput.value));
  for (const btn of speedStepper.querySelectorAll('.stk-tts-step-btn')) {
    btn.addEventListener('click', () => {
      const delta = parseFloat(btn.dataset.step);
      setSpeedValue((Number(s.speed) || 1) + delta);
    });
  }
  $langSpeedPair.append(langPicker.el, speedStepper);

  const queueModePicker = createStudioPicker({
    value: s.queueMode === 'queue' ? 'queue' : 'interrupt',
    getOptions: () => [
      { value: 'interrupt', label: '插队' },
      { value: 'queue', label: '排队' },
    ],
    onSelect: nextMode => {
      s.queueMode = nextMode === 'queue' ? 'queue' : 'interrupt';
      ctx.saveSettings();
    },
  });
  $queueModeSlot.append(queueModePicker.el);

  // 全局预设 + 当前聊天预设
  const presetOptions = () => cachedPresets.map(p => ({ value: p.id, label: p.name }));

  const globalPresetPicker = createStudioPicker({
    value: s.presetId || '',
    emptyOptionLabel: '全局：不用预设',
    searchable: true,
    searchPlaceholder: '搜索预设...',
    getOptions: presetOptions,
    onSelect: nextId => {
      s.presetId = nextId;
      ctx.saveSettings();
    },
  });

  const chatPresetPicker = createStudioPicker({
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

  // 角色音色列表（每行：角色名 + 并排 [后端 picker] [说话人搜索 picker]）
  function renderRoleBindings() {
    closeActivePopover();
    const entries = Object.entries(s.roleBindings || {});
    $roleCount.textContent = String(entries.length);
    $roleList.innerHTML = '';

    const activeChar = getCurrentChatCharacterName(ctx.st);
    $roleInput.placeholder = activeChar ? `输入角色名，如 ${activeChar}` : '输入角色名回车添加';

    for (const [roleName, binding] of entries) {
      const spec = binding && typeof binding === 'object' ? binding : { backend: '', voice: '' };
      let rowBackend = spec.backend || '';

      const row = document.createElement('div');
      row.className = 'stk-tts-role-row';

      const head = document.createElement('div');
      head.className = 'stk-tts-role-head';

      const nameEl = document.createElement('span');
      nameEl.className = 'stk-tts-role-name';
      nameEl.textContent = roleName;

      const delBtn = document.createElement('button');
      delBtn.type = 'button';
      delBtn.className = 'stk-tts-icon-btn is-sm is-danger';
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

      const effectiveBackend = () => rowBackend || s.backend || '';

      const voicePicker = createStudioPicker({
        value: spec.voice || '',
        placeholder: '选择说话人',
        emptyOptionLabel: '跟随默认',
        searchable: true,
        searchPlaceholder: '搜索说话人...',
        alignRight: true,
        getOptions: () => {
          const list = voicesByBackend.get(effectiveBackend()) || [];
          return filterVoicesByQuery(list, '').map(v => ({
            value: v.voice_id,
            label: v.name,
            title: v.voice_id,
          }));
        },
        loadOptions: async () => {
          const list = await ensureVoicesForBackend(effectiveBackend());
          return list.map(v => ({ value: v.voice_id, label: v.name, title: v.voice_id }));
        },
        onSelect: nextVoice => {
          s.roleBindings[roleName] = { backend: rowBackend, voice: nextVoice };
          ctx.saveSettings();
        },
      });

      const backendPicker = createStudioPicker({
        value: rowBackend,
        emptyOptionLabel: '默认后端',
        searchable: true,
        searchPlaceholder: '搜索后端...',
        getOptions: () => cachedBackends.map(b => ({ value: b.id, label: b.name })),
        onSelect: async nextBackend => {
          rowBackend = nextBackend;
          s.roleBindings[roleName] = { backend: nextBackend, voice: '' };
          ctx.saveSettings();
          voicePicker.setValue('');
          try {
            await ensureVoicesForBackend(effectiveBackend());
            voicePicker.refresh();
          } catch (_) {
            // 打开下拉时再提示
          }
        },
      });

      pair.append(backendPicker.el, voicePicker.el);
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

  const syncAllPickers = () => {
    defaultBackendPicker.setValue(s.backend || '');
    queueModePicker.setValue(s.queueMode === 'queue' ? 'queue' : 'interrupt');
    globalPresetPicker.setValue(s.presetId || '');
    chatPresetPicker.setValue(getChatPresetId?.(ctx.st) || '');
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

      syncAllPickers();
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
  $stream.checked = s.stream !== false;
  $listenMode.checked = Boolean(s.listenMode);
  $autoPlay.checked = Boolean(s.autoPlay);
  $narrateUser.checked = Boolean(s.narrateUser);
  $narration.checked = s.narration !== false;
  $dialogue.checked = s.dialogue !== false;
  $standardQuotes.checked = Boolean(s.standardQuotesOnly);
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

  onPresetSyncRegister?.(syncAllPickers);
  void refreshGatewayData();
}
