/**
 * 上下文压缩声明式设置面板。
 */

import { countHistoryTokens, countUserTurns } from './compress.js';
import { CC_SOURCES, RULE_ALL, collectModelCandidates, isRuleAll, loadProxyPresets } from './connection.js';

const SOURCE_OPTIONS = CC_SOURCES.map(([value, label]) => ({ value, label }));
const RULE_SOURCE_OPTIONS = CC_SOURCES.map(([value, label]) =>
  value ? { value, label } : { value: RULE_ALL, label: '全部' },
);

export function createSettingsSchema(ctx, { onRunCompress }) {
  let cachedPresets = [];
  let cachedProxyNames = [];
  let lastTokenCount = 0;

  function refreshCounterDisplay(knownTokens) {
    try {
      const stCtx = ctx.st.getContext();
      if (ctx.settings.autoTrigger === 'tokens') {
        if (Number.isFinite(knownTokens)) {
          lastTokenCount = knownTokens;
          ctx.refreshSettings();
        } else {
          countHistoryTokens(stCtx)
            .then(t => {
              lastTokenCount = t;
              ctx.refreshSettings();
            })
            .catch(() => {});
        }
        return;
      }
      ctx.refreshSettings();
    } catch {
      // UI 未就绪时忽略
    }
  }

  async function refreshProxies(force = false) {
    try {
      const proxies = await loadProxyPresets(ctx.st.getContext(), force);
      cachedProxyNames = proxies.filter(p => p && p.name).map(p => p.name);
      ctx.refreshSettings();
    } catch {
      // 忽略
    }
  }

  async function refreshPresetOptions(force = false) {
    try {
      const pm = ctx.st.getContext().getPresetManager?.('openai');
      cachedPresets = pm ? pm.getAllPresets() : [];
    } catch {
      cachedPresets = [];
    }
    await refreshProxies(force);
  }

  function getRuleProxyOptions(s) {
    const opts = [{ value: RULE_ALL, label: '全部' }];
    for (const name of cachedProxyNames) opts.push({ value: name, label: name });
    const cur = s.autoRule.proxyPreset;
    if (!isRuleAll(cur) && !cachedProxyNames.includes(cur)) {
      opts.push({ value: cur, label: `${cur} · 未找到` });
    }
    return opts;
  }

  function getRuleModelOptions(s) {
    const source = isRuleAll(s.autoRule.source) ? '' : s.autoRule.source;
    const candidates = collectModelCandidates(ctx.st.getContext(), source, '');
    const opts = [{ value: RULE_ALL, label: '全部 (all)' }];
    for (const name of candidates) opts.push({ value: name, label: name });
    return opts;
  }

  function getCompressPresetOptions(s) {
    const opts = [{ value: '', label: '跟随当前预设' }];
    for (const name of cachedPresets) opts.push({ value: name, label: name });
    if (s.compressPreset && !cachedPresets.includes(s.compressPreset)) {
      opts.push({ value: s.compressPreset, label: `${s.compressPreset} · 未找到` });
    }
    return opts;
  }

  function getConnProxyOptions(s) {
    const opts = [{ value: '', label: '不使用代理预设' }];
    for (const name of cachedProxyNames) opts.push({ value: name, label: name });
    const cur = s.connCompress.proxyPreset;
    if (cur && !cachedProxyNames.includes(cur)) {
      opts.push({ value: cur, label: `${cur} · 未找到` });
    }
    return opts;
  }

  function getConnModelOptions(s) {
    const stCtx = ctx.st.getContext();
    const ccSettings = stCtx.chatCompletionSettings || {};
    const conn = s.connCompress;
    const source = conn.source || ccSettings.chat_completion_source;
    const candidates = collectModelCandidates(stCtx, source, conn.model);
    const opts = [{ value: '', label: '跟随该源的当前模型' }];
    for (const name of candidates) opts.push({ value: name, label: name });
    if (conn.model && !candidates.includes(conn.model)) {
      opts.push({ value: conn.model, label: `${conn.model} · 当前已设` });
    }
    return opts;
  }

  const items = [
    {
      type: 'switch',
      key: 'menuCompress',
      title: '在左下角选项菜单显示「压缩上下文」',
      hint: '与重新生成 / AI帮答 / 续写同级；也可使用 /compress 命令。',
      defaultValue: true,
    },
    { type: 'section', title: '压缩模式与触发' },
    {
      type: 'switch',
      key: 'autoMode',
      title: '自动模式',
      hint: '达到触发条件并在回复结束后自动后台压缩；开启时仍可随时手动压缩。',
      onChange: () => refreshCounterDisplay(),
    },
    {
      type: 'segmented',
      key: 'autoTrigger',
      label: '触发方式',
      defaultValue: 'tokens',
      options: [
        { value: 'tokens', label: '按历史 Token' },
        { value: 'count', label: '按对话轮数' },
      ],
      onChange: () => refreshCounterDisplay(),
    },
    {
      type: 'number',
      key: 'autoEvery',
      label: '每 N 轮触发',
      chipLabel: '轮数',
      min: 1,
      fallback: 10,
      width: '44px',
      visible: s => s.autoTrigger !== 'tokens',
      badge: s => {
        const every = Math.max(1, Number(s.autoEvery) || 10);
        try {
          return `${countUserTurns(ctx.st.getContext())} / ${every}`;
        } catch {
          return `0 / ${every}`;
        }
      },
    },
    {
      type: 'number',
      key: 'autoTokens',
      label: 'Token 阈值',
      chipLabel: '达到',
      min: 1,
      step: 1000,
      fallback: 12000,
      width: '68px',
      visible: s => s.autoTrigger === 'tokens',
      badge: s => `${lastTokenCount} / ${Math.max(1, Number(s.autoTokens) || 12000)}`,
    },
    {
      type: 'grid',
      cols: 3,
      label: '自动压缩规则',
      hint: '主对话同时满足以上条件时自动触发，手动压缩不受限制；all 表示不限，模型按名称包含匹配且忽略大小写。',
      items: [
        {
          type: 'select',
          label: '补全源',
          searchable: false,
          options: RULE_SOURCE_OPTIONS,
          get: s => (isRuleAll(s.autoRule.source) ? RULE_ALL : s.autoRule.source),
          set: (val, s) => {
            s.autoRule.source = String(val || RULE_ALL);
            ctx.saveSettings();
          },
        },
        {
          type: 'select',
          label: '代理预设',
          searchable: 'auto',
          options: getRuleProxyOptions,
          onOpen: () => refreshProxies(true),
          get: s => (isRuleAll(s.autoRule.proxyPreset) ? RULE_ALL : s.autoRule.proxyPreset),
          set: (val, s) => {
            s.autoRule.proxyPreset = String(val || RULE_ALL);
            ctx.saveSettings();
          },
        },
        {
          type: 'select',
          label: '模型',
          allowCustom: true,
          searchPlaceholder: '搜索或输入匹配片段...',
          options: getRuleModelOptions,
          get: s => (isRuleAll(s.autoRule.model) ? RULE_ALL : String(s.autoRule.model ?? '')),
          set: (val, s) => {
            s.autoRule.model = String(val ?? '').trim() || RULE_ALL;
            ctx.saveSettings();
          },
        },
      ],
    },
    {
      type: 'actions',
      inline: true,
      label: '立即手动压缩',
      input: { type: 'number', min: 1, step: 1, placeholder: '可选条数', title: '可选：只压缩最近 N 条', width: '96px' },
      buttons: [
        {
          label: '立即压缩',
          icon: 'zipper',
          onClick: (_ctx, rawInput) => {
            const raw = Number.parseInt(String(rawInput ?? ''), 10);
            const n = Number.isFinite(raw) && raw > 0 ? raw : undefined;
            onRunCompress?.(n);
          },
        },
      ],
    },
    { type: 'section', title: '范围与保留' },
    {
      type: 'numberPair',
      label: '保留最近不压缩',
      hint: '摘要插在倒数第 N 条之前，这 N 条保持可见不隐藏；填 0 表示不保留，不影响自动触发。',
      items: [
        { key: 'compressKeepLastManual', chipLabel: '手动', min: 0, fallback: 0 },
        { key: 'compressKeepLastAuto', chipLabel: '自动', min: 0, fallback: 0 },
      ],
    },
    {
      type: 'switch',
      key: 'compressIncludeKept',
      title: '保留的消息也发送并一起总结',
      hint: '勾选时保留的 N 条也会参与总结，仅影响摘要插入位置。',
    },
    {
      type: 'switch',
      key: 'compressIncludePrevSummary',
      title: '之前的摘要也发送并合并',
      hint: '紧邻的上一条幽灵摘要会一并发送并合并为新摘要，旧摘要自动移除。',
    },
    {
      type: 'switch',
      key: 'hideOriginals',
      title: '压缩后隐藏原始消息并移出上下文',
    },
    { type: 'section', title: '压缩参数与连接' },
    {
      type: 'switch',
      key: 'compressUseMainPreset',
      title: '使用主路径预设',
      hint: '开启时带上主对话预设、世界书与上下文；关闭时仅发压缩提示词与待压缩消息。',
    },
    {
      type: 'select',
      key: 'compressPreset',
      label: '压缩用预设',
      hint: '压缩时临时切换，结束后自动切回；关闭主路径时仅复用其采样参数。',
      searchable: 'auto',
      searchPlaceholder: '搜索预设...',
      options: getCompressPresetOptions,
      onOpen: () => refreshPresetOptions(true),
    },
    {
      type: 'switch',
      key: 'connCompress.enabled',
      title: '启用自定义压缩连接',
      hint: '指定独立补全源、代理预设与模型，与主对话当前连接解耦。',
      onChange: () => void refreshProxies(false),
    },
    {
      type: 'box',
      visible: s => Boolean(s.connCompress?.enabled),
      items: [
        {
          type: 'select',
          key: 'connCompress.source',
          label: '补全源',
          searchable: false,
          options: SOURCE_OPTIONS,
        },
        {
          type: 'select',
          key: 'connCompress.proxyPreset',
          label: '代理预设',
          hint: '仅可选择 ST 现有代理预设，自动带出 URL 与密码。',
          searchable: 'auto',
          searchPlaceholder: '搜索代理预设...',
          options: getConnProxyOptions,
          onOpen: () => refreshProxies(true),
        },
        {
          type: 'select',
          key: 'connCompress.model',
          label: '模型',
          hint: '留空则使用该源当前模型；候选来自 ST 已加载列表。',
          searchable: true,
          searchPlaceholder: '搜索模型...',
          options: getConnModelOptions,
        },
      ],
    },
    {
      type: 'textarea',
      key: 'compressPrompt',
      label: '压缩提示词',
      rows: 5,
    },
    {
      type: 'grid',
      cols: 2,
      items: [
        {
          type: 'select',
          key: 'compressRole',
          label: '摘要写回角色',
          defaultValue: 'assistant',
          searchable: false,
          options: [
            { value: 'assistant', label: 'assistant' },
            { value: 'user', label: 'user' },
          ],
        },
        {
          type: 'text',
          key: 'summaryPrefix',
          label: '摘要前缀',
        },
      ],
    },
  ];

  return {
    items,
    onExpand: () => {
      refreshCounterDisplay();
      return refreshPresetOptions(false);
    },
    refreshCounterDisplay,
    refreshPresetOptions,
  };
}
