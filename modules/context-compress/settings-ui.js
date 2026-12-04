/**
 * 上下文压缩设置面板（复用 styles/panel.css 中的 ${CSS_PREFIX}-* 原语）。
 */

import { CSS_PREFIX } from '../../core/meta.js';
import { countHistoryTokens, countUserTurns } from './compress.js';
import { CC_SOURCES, RULE_ALL, collectModelCandidates, isRuleAll, loadProxyPresets } from './connection.js';

export function createSettingsUI(container, ctx, { onMenuOptionChange, onRunCompress }) {
  const P = CSS_PREFIX;
  const ID = `${P}_cc`;
  const s = ctx.settings;

  const sourceOptions = CC_SOURCES.map(([v, label]) => `<option value="${v}">${label}</option>`).join('');
  const ruleSourceOptions = CC_SOURCES.map(([v, label]) =>
    v ? `<option value="${v}">${label}</option>` : `<option value="${RULE_ALL}">全部 (all)</option>`,
  ).join('');

  container.innerHTML = `
    <div class="${P}-form">
      <label class="${P}-row" for="${ID}_menu_compress">
        <span class="${P}-row-text">
          <span class="${P}-row-title">在左下角选项菜单显示「压缩上下文」</span>
          <span class="${P}-hint">与重新生成 / AI帮答 / 续写同级；也可使用 /compress 命令。</span>
        </span>
        <span class="${P}-switch is-sm">
          <input id="${ID}_menu_compress" type="checkbox" />
          <span class="${P}-switch-track" aria-hidden="true"></span>
        </span>
      </label>

      <div class="${P}-divider"></div>
      <div class="${P}-section-title">压缩模式与触发</div>

      <label class="${P}-row" for="${ID}_auto">
        <span class="${P}-row-text">
          <span class="${P}-row-title">自动模式</span>
          <span class="${P}-hint">达到触发条件并在回复结束后自动后台压缩；开启时仍可随时手动压缩。</span>
        </span>
        <span class="${P}-switch is-sm">
          <input id="${ID}_auto" type="checkbox" />
          <span class="${P}-switch-track" aria-hidden="true"></span>
        </span>
      </label>

      <div class="${P}-inline-row">
        <span class="${P}-inline-label">触发方式</span>
        <div class="${P}-seg" id="${ID}_trigger_seg">
          <button type="button" class="${P}-seg-btn" data-trigger="tokens">按历史 Token</button>
          <button type="button" class="${P}-seg-btn" data-trigger="count">按对话轮数</button>
        </div>
      </div>

      <div id="${ID}_trigger_count" class="${P}-inline-row">
        <span class="${P}-inline-label">每 N 轮触发</span>
        <div class="${P}-inline-group">
          <label class="${P}-num-chip">
            <span>轮数</span>
            <input id="${ID}_auto_every" type="number" min="1" step="1" class="${P}-num-input ${P}-cc-num-sm" />
          </label>
          <span class="${P}-badge" id="${ID}_counter">0 / 10</span>
        </div>
      </div>

      <div id="${ID}_trigger_tokens" class="${P}-inline-row">
        <span class="${P}-inline-label">Token 阈值</span>
        <div class="${P}-inline-group">
          <label class="${P}-num-chip">
            <span>达到</span>
            <input id="${ID}_auto_tokens" type="number" min="1" step="1000" class="${P}-num-input ${P}-cc-num-lg" />
          </label>
          <span class="${P}-badge" id="${ID}_token_counter">0 / 12000</span>
        </div>
      </div>

      <div class="${P}-field">
        <span class="${P}-field-label">自动压缩规则（主对话同时满足以下条件才自动触发）</span>
        <div class="${P}-grid-3">
          <div class="${P}-field">
            <label class="${P}-field-label" for="${ID}_rule_source">补全源</label>
            <select id="${ID}_rule_source" class="${P}-select">${ruleSourceOptions}</select>
          </div>
          <div class="${P}-field">
            <label class="${P}-field-label" for="${ID}_rule_proxy">代理预设</label>
            <select id="${ID}_rule_proxy" class="${P}-select"></select>
          </div>
          <div class="${P}-field">
            <label class="${P}-field-label" for="${ID}_rule_model">模型（包含匹配）</label>
            <input id="${ID}_rule_model" type="text" class="${P}-input" list="${ID}_rule_model_list" placeholder="all" />
            <datalist id="${ID}_rule_model_list"></datalist>
          </div>
        </div>
        <div class="${P}-hint">手动压缩不受此规则限制；all 表示不限，模型名称包含即匹配（忽略大小写）。</div>
      </div>

      <div class="${P}-inline-row">
        <span class="${P}-inline-label">立即手动压缩</span>
        <div class="${P}-inline-group">
          <input id="${ID}_run_input" type="number" min="1" step="1" class="${P}-input ${P}-cc-run-count" placeholder="条数(可选)" title="可选：只压缩最近 N 条" />
          <button type="button" id="${ID}_run" class="${P}-btn">
            <i class="fa-solid fa-file-zipper" aria-hidden="true"></i>
            <span>立即压缩</span>
          </button>
        </div>
      </div>

      <div class="${P}-divider"></div>
      <div class="${P}-section-title">范围与保留</div>

      <div class="${P}-inline-row">
        <span class="${P}-inline-label">保留最近不压缩</span>
        <div class="${P}-num-pair">
          <label class="${P}-num-chip">
            <span>手动</span>
            <input id="${ID}_keep_last_manual" type="number" min="0" step="1" class="${P}-num-input" />
          </label>
          <label class="${P}-num-chip">
            <span>自动</span>
            <input id="${ID}_keep_last_auto" type="number" min="0" step="1" class="${P}-num-input" />
          </label>
        </div>
      </div>
      <div class="${P}-hint">摘要插在倒数第 N 条之前，这 N 条保持可见不隐藏（0 表示不保留，不影响自动触发）。</div>

      <label class="${P}-row" for="${ID}_include_kept">
        <span class="${P}-row-text">
          <span class="${P}-row-title">保留的消息也发送并一起总结</span>
          <span class="${P}-hint">勾选时保留的 N 条也会参与总结，仅影响摘要插入位置。</span>
        </span>
        <span class="${P}-switch is-sm">
          <input id="${ID}_include_kept" type="checkbox" />
          <span class="${P}-switch-track" aria-hidden="true"></span>
        </span>
      </label>

      <label class="${P}-row" for="${ID}_include_prev_summary">
        <span class="${P}-row-text">
          <span class="${P}-row-title">之前的摘要也发送并合并</span>
          <span class="${P}-hint">紧邻的上一条幽灵摘要会一并发送并合并为新摘要，旧摘要自动移除。</span>
        </span>
        <span class="${P}-switch is-sm">
          <input id="${ID}_include_prev_summary" type="checkbox" />
          <span class="${P}-switch-track" aria-hidden="true"></span>
        </span>
      </label>

      <label class="${P}-row" for="${ID}_hide">
        <span class="${P}-row-text">
          <span class="${P}-row-title">压缩后隐藏原始消息（移出上下文）</span>
        </span>
        <span class="${P}-switch is-sm">
          <input id="${ID}_hide" type="checkbox" />
          <span class="${P}-switch-track" aria-hidden="true"></span>
        </span>
      </label>

      <div class="${P}-divider"></div>
      <div class="${P}-section-title">压缩参数与连接</div>

      <label class="${P}-row" for="${ID}_main_preset">
        <span class="${P}-row-text">
          <span class="${P}-row-title">使用主路径预设</span>
          <span class="${P}-hint">开启时带上主对话预设、世界书与上下文；关闭时仅发压缩提示词与待压缩消息。</span>
        </span>
        <span class="${P}-switch is-sm">
          <input id="${ID}_main_preset" type="checkbox" />
          <span class="${P}-switch-track" aria-hidden="true"></span>
        </span>
      </label>

      <div class="${P}-field">
        <label class="${P}-field-label" for="${ID}_compress_preset">压缩用预设（Chat Completion）</label>
        <select id="${ID}_compress_preset" class="${P}-select"></select>
        <div class="${P}-hint">压缩时临时切换，结束后自动切回；关闭主路径时仅复用其采样参数。</div>
      </div>

      <label class="${P}-row" for="${ID}_conn_enabled">
        <span class="${P}-row-text">
          <span class="${P}-row-title">启用自定义压缩连接</span>
          <span class="${P}-hint">指定独立补全源、代理预设与模型，与主对话当前连接解耦。</span>
        </span>
        <span class="${P}-switch is-sm">
          <input id="${ID}_conn_enabled" type="checkbox" />
          <span class="${P}-switch-track" aria-hidden="true"></span>
        </span>
      </label>

      <div id="${ID}_conn_body" class="${P}-cc-conn-box" hidden>
        <div class="${P}-field">
          <label class="${P}-field-label" for="${ID}_conn_source">补全源</label>
          <select id="${ID}_conn_source" class="${P}-select">${sourceOptions}</select>
        </div>
        <div class="${P}-field">
          <label class="${P}-field-label" for="${ID}_conn_proxy">代理预设</label>
          <select id="${ID}_conn_proxy" class="${P}-select"></select>
          <div class="${P}-hint">仅可选择 ST 现有代理预设（自动带出 URL 与密码）。</div>
        </div>
        <div class="${P}-field">
          <label class="${P}-field-label" for="${ID}_conn_model">模型</label>
          <select id="${ID}_conn_model" class="${P}-select"></select>
          <div class="${P}-hint">留空则使用该源当前模型；候选来自 ST 已加载列表。</div>
        </div>
      </div>

      <div class="${P}-field">
        <label class="${P}-field-label" for="${ID}_prompt">压缩提示词</label>
        <textarea id="${ID}_prompt" class="${P}-textarea" rows="5"></textarea>
      </div>

      <div class="${P}-grid-2">
        <div class="${P}-field">
          <label class="${P}-field-label" for="${ID}_role">摘要写回角色</label>
          <select id="${ID}_role" class="${P}-select">
            <option value="assistant">assistant</option>
            <option value="user">user</option>
          </select>
        </div>
        <div class="${P}-field">
          <label class="${P}-field-label" for="${ID}_prefix">摘要前缀</label>
          <input id="${ID}_prefix" type="text" class="${P}-input" />
        </div>
      </div>
    </div>
  `;

  const $c = $(container);
  let lastPresetKey = null;

  function syncTriggerView() {
    const isTokens = s.autoTrigger === 'tokens';
    $c.find(`#${ID}_trigger_seg .${P}-seg-btn`).each(function () {
      $(this).toggleClass('is-active', this.dataset.trigger === (isTokens ? 'tokens' : 'count'));
    });
    $c.find(`#${ID}_trigger_count`).prop('hidden', isTokens);
    $c.find(`#${ID}_trigger_tokens`).prop('hidden', !isTokens);
  }

  function refreshCounterDisplay(knownTokens) {
    try {
      const stCtx = ctx.st.getContext();
      syncTriggerView();
      if (s.autoTrigger === 'tokens') {
        const limit = Math.max(1, Number(s.autoTokens) || 12000);
        if (Number.isFinite(knownTokens)) {
          $c.find(`#${ID}_token_counter`).text(`${knownTokens} / ${limit}`);
        } else {
          countHistoryTokens(stCtx)
            .then(t => $c.find(`#${ID}_token_counter`).text(`${t} / ${limit}`))
            .catch(() => {});
        }
        return;
      }
      const every = Math.max(1, Number(s.autoEvery) || 10);
      $c.find(`#${ID}_counter`).text(`${countUserTurns(stCtx)} / ${every}`);
    } catch {
      // UI 未就绪时忽略
    }
  }

  function refreshModelOptions() {
    const stCtx = ctx.st.getContext();
    const ccSettings = stCtx.chatCompletionSettings || {};
    const conn = s.connCompress;
    const source = conn.source || ccSettings.chat_completion_source;
    const candidates = collectModelCandidates(stCtx, source, conn.model);

    const $model = $c.find(`#${ID}_conn_model`).empty();
    $model.append($('<option>').val('').text('跟随该源的当前模型'));
    for (const name of candidates) {
      $model.append($('<option>').val(name).text(name));
    }
    if (conn.model && !candidates.includes(conn.model)) {
      $model.append($('<option>').val(conn.model).text(`${conn.model}（当前已设）`));
    }
    $model.val(conn.model || '');
  }

  function refreshRuleModelList() {
    const stCtx = ctx.st.getContext();
    const source = isRuleAll(s.autoRule.source) ? '' : s.autoRule.source;
    const $list = $c.find(`#${ID}_rule_model_list`).empty();
    $list.append($('<option>').val(RULE_ALL));
    for (const name of collectModelCandidates(stCtx, source, '')) {
      $list.append($('<option>').val(name));
    }
  }

  async function refreshConnectionUI(force = false) {
    const stCtx = ctx.st.getContext();
    const proxies = await loadProxyPresets(stCtx, force);

    // 自动规则：代理预设下拉
    const rule = s.autoRule;
    const $ruleProxy = $c
      .find(`#${ID}_rule_proxy`)
      .empty()
      .append($('<option>').val(RULE_ALL).text('全部 (all)'));
    const proxyNames = proxies.filter(p => p && p.name).map(p => p.name);
    for (const name of proxyNames) {
      $ruleProxy.append($('<option>').val(name).text(name));
    }
    if (!isRuleAll(rule.proxyPreset) && !proxyNames.includes(rule.proxyPreset)) {
      $ruleProxy.append($('<option>').val(rule.proxyPreset).text(`${rule.proxyPreset}（未找到）`));
    }
    $ruleProxy.val(isRuleAll(rule.proxyPreset) ? RULE_ALL : rule.proxyPreset);
    refreshRuleModelList();

    // 自定义连接：代理预设 + 模型
    const conn = s.connCompress;
    const $proxy = $c.find(`#${ID}_conn_proxy`).empty();
    $proxy.append($('<option>').val('').text('不使用代理预设'));
    for (const name of proxyNames) {
      $proxy.append($('<option>').val(name).text(name));
    }
    if (conn.proxyPreset && !proxyNames.includes(conn.proxyPreset)) {
      $proxy.append($('<option>').val(conn.proxyPreset).text(`${conn.proxyPreset}（未找到）`));
    }
    $proxy.val(conn.proxyPreset || '');

    refreshModelOptions();
    $c.find(`#${ID}_conn_body`).prop('hidden', !conn.enabled);
  }

  async function refreshPresetOptions(force = false) {
    const stCtx = ctx.st.getContext();
    let names = [];
    try {
      const pm = stCtx.getPresetManager?.('openai');
      if (pm) names = pm.getAllPresets();
    } catch {
      // 忽略
    }

    const proxies = await loadProxyPresets(stCtx, force);
    const key = JSON.stringify([names, s.compressPreset, s.connCompress, proxies.map(p => p?.name)]);
    if (key === lastPresetKey) return;
    lastPresetKey = key;

    const selected = s.compressPreset;
    const list = selected && !names.includes(selected) ? [...names, selected] : names;
    const $sel = $c
      .find(`#${ID}_compress_preset`)
      .empty()
      .append($('<option>').val('').text('跟随当前预设'));
    for (const name of list) {
      $sel.append($('<option>').val(name).text(names.includes(name) ? name : `${name}（未找到）`));
    }
    $sel.val(selected || '');

    await refreshConnectionUI(false);
  }

  // 初始化表单值
  $c.find(`#${ID}_menu_compress`).prop('checked', Boolean(s.menuCompress));
  $c.find(`#${ID}_auto`).prop('checked', Boolean(s.autoMode));
  $c.find(`#${ID}_auto_every`).val(s.autoEvery);
  $c.find(`#${ID}_auto_tokens`).val(s.autoTokens);
  $c.find(`#${ID}_rule_source`).val(isRuleAll(s.autoRule.source) ? RULE_ALL : s.autoRule.source);
  $c.find(`#${ID}_rule_model`).val(s.autoRule.model ?? '');
  $c.find(`#${ID}_keep_last_manual`).val(s.compressKeepLastManual);
  $c.find(`#${ID}_keep_last_auto`).val(s.compressKeepLastAuto);
  $c.find(`#${ID}_include_kept`).prop('checked', Boolean(s.compressIncludeKept));
  $c.find(`#${ID}_include_prev_summary`).prop('checked', Boolean(s.compressIncludePrevSummary));
  $c.find(`#${ID}_hide`).prop('checked', Boolean(s.hideOriginals));
  $c.find(`#${ID}_main_preset`).prop('checked', Boolean(s.compressUseMainPreset));
  $c.find(`#${ID}_conn_enabled`).prop('checked', Boolean(s.connCompress.enabled));
  $c.find(`#${ID}_conn_source`).val(s.connCompress.source || '');
  $c.find(`#${ID}_prompt`).val(s.compressPrompt);
  $c.find(`#${ID}_role`).val(s.compressRole);
  $c.find(`#${ID}_prefix`).val(s.summaryPrefix);

  refreshCounterDisplay();
  refreshPresetOptions(false).catch(() => {});

  // 绑定事件
  $c.find(`#${ID}_menu_compress`).on('change', function () {
    s.menuCompress = this.checked;
    ctx.saveSettings();
    onMenuOptionChange?.();
  });

  $c.find(`#${ID}_auto`).on('change', function () {
    s.autoMode = this.checked;
    ctx.saveSettings();
    refreshCounterDisplay();
  });

  $c.find(`#${ID}_trigger_seg .${P}-seg-btn`).on('click', function () {
    const next = this.dataset.trigger === 'count' ? 'count' : 'tokens';
    if (s.autoTrigger === next) return;
    s.autoTrigger = next;
    ctx.saveSettings();
    refreshCounterDisplay();
  });

  $c.find(`#${ID}_auto_every`).on('input', function () {
    s.autoEvery = Math.max(1, parseInt(this.value, 10) || 10);
    ctx.saveSettings();
    refreshCounterDisplay();
  });

  $c.find(`#${ID}_auto_tokens`).on('input', function () {
    s.autoTokens = Math.max(1, parseInt(this.value, 10) || 12000);
    ctx.saveSettings();
    refreshCounterDisplay();
  });

  $c.find(`#${ID}_rule_source`).on('change', function () {
    s.autoRule.source = String(this.value || RULE_ALL);
    ctx.saveSettings();
    refreshRuleModelList();
  });

  $c.find(`#${ID}_rule_proxy`)
    .on('change', function () {
      s.autoRule.proxyPreset = String(this.value || RULE_ALL);
      ctx.saveSettings();
    })
    .on('mousedown focus', () => {
      refreshConnectionUI(true).catch(() => {});
    });

  $c.find(`#${ID}_rule_model`)
    .on('input', function () {
      s.autoRule.model = String(this.value ?? '').trim() || RULE_ALL;
      ctx.saveSettings();
    })
    .on('focus', () => refreshRuleModelList());

  $c.find(`#${ID}_run`).on('click', () => {
    const raw = parseInt(String($c.find(`#${ID}_run_input`).val() ?? ''), 10);
    const n = Number.isFinite(raw) && raw > 0 ? raw : undefined;
    onRunCompress?.(n);
  });

  $c.find(`#${ID}_keep_last_manual`).on('input', function () {
    s.compressKeepLastManual = Math.max(0, parseInt(this.value, 10) || 0);
    ctx.saveSettings();
  });

  $c.find(`#${ID}_keep_last_auto`).on('input', function () {
    s.compressKeepLastAuto = Math.max(0, parseInt(this.value, 10) || 0);
    ctx.saveSettings();
  });

  $c.find(`#${ID}_include_kept`).on('change', function () {
    s.compressIncludeKept = this.checked;
    ctx.saveSettings();
  });

  $c.find(`#${ID}_include_prev_summary`).on('change', function () {
    s.compressIncludePrevSummary = this.checked;
    ctx.saveSettings();
  });

  $c.find(`#${ID}_hide`).on('change', function () {
    s.hideOriginals = this.checked;
    ctx.saveSettings();
  });

  $c.find(`#${ID}_main_preset`).on('change', function () {
    s.compressUseMainPreset = this.checked;
    ctx.saveSettings();
  });

  $c.find(`#${ID}_compress_preset`)
    .on('change', function () {
      s.compressPreset = String(this.value ?? '');
      ctx.saveSettings();
    })
    .on('mousedown focus', () => {
      refreshPresetOptions(true).catch(() => {});
    });

  $c.find(`#${ID}_conn_enabled`).on('change', function () {
    s.connCompress.enabled = this.checked;
    ctx.saveSettings();
    refreshConnectionUI(false).catch(() => {});
  });

  $c.find(`#${ID}_conn_source`).on('change', function () {
    s.connCompress.source = String(this.value ?? '');
    ctx.saveSettings();
    refreshConnectionUI(false).catch(() => {});
  });

  $c.find(`#${ID}_conn_proxy`)
    .on('change', function () {
      s.connCompress.proxyPreset = String(this.value ?? '');
      ctx.saveSettings();
    })
    .on('mousedown focus', () => {
      refreshConnectionUI(true).catch(() => {});
    });

  $c.find(`#${ID}_conn_model`)
    .on('change', function () {
      s.connCompress.model = String(this.value ?? '');
      ctx.saveSettings();
    })
    .on('mousedown focus', () => refreshModelOptions());

  $c.find(`#${ID}_prompt`).on('input', function () {
    s.compressPrompt = String(this.value);
    ctx.saveSettings();
  });

  $c.find(`#${ID}_role`).on('change', function () {
    s.compressRole = String(this.value);
    ctx.saveSettings();
  });

  $c.find(`#${ID}_prefix`).on('input', function () {
    s.summaryPrefix = String(this.value);
    ctx.saveSettings();
  });

  return {
    refreshCounterDisplay,
    refreshPresetOptions,
  };
}
