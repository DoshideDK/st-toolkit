/**
 * 自定义连接、代理预设、预设临时切换与自动压缩规则匹配。
 */

import { LOG_PREFIX } from '../../core/meta.js';

const LOG = `${LOG_PREFIX}[上下文压缩]`;

export const RULE_ALL = 'all';

export const CC_SOURCES = Object.freeze([
  ['', '跟随当前连接'],
  ['claude', 'Claude'],
  ['openai', 'OpenAI'],
  ['openrouter', 'OpenRouter'],
  ['makersuite', 'Google AI Studio'],
  ['vertexai', 'Vertex AI'],
  ['mistralai', 'MistralAI'],
  ['custom', 'Custom (OpenAI 兼容)'],
  ['cohere', 'Cohere'],
  ['perplexity', 'Perplexity'],
  ['groq', 'Groq'],
  ['electronhub', 'ElectronHub'],
  ['chutes', 'Chutes'],
  ['nanogpt', 'NanoGPT'],
  ['deepseek', 'DeepSeek'],
  ['aimlapi', 'AIMLAPI'],
  ['xai', 'xAI'],
  ['pollinations', 'Pollinations'],
  ['moonshot', 'Moonshot'],
  ['fireworks', 'Fireworks'],
  ['cometapi', 'CometAPI'],
  ['azure_openai', 'Azure OpenAI'],
  ['zai', 'Z.AI'],
  ['siliconflow', 'SiliconFlow'],
  ['workers_ai', 'Cloudflare Workers AI'],
  ['minimax', 'MiniMax'],
]);

const MODEL_FIELDS_BY_SOURCE = Object.freeze({
  claude: 'claude_model',
  openai: 'openai_model',
  custom: 'custom_model',
  makersuite: 'google_model',
  google: 'google_model',
  vertexai: 'vertexai_model',
  openrouter: 'openrouter_model',
  ai21: 'ai21_model',
  mistralai: 'mistralai_model',
  cohere: 'cohere_model',
  perplexity: 'perplexity_model',
  groq: 'groq_model',
  electronhub: 'electronhub_model',
  chutes: 'chutes_model',
  nanogpt: 'nanogpt_model',
  deepseek: 'deepseek_model',
  aimlapi: 'aimlapi_model',
  xai: 'xai_model',
  pollinations: 'pollinations_model',
  moonshot: 'moonshot_model',
  fireworks: 'fireworks_model',
  cometapi: 'cometapi_model',
  azure_openai: 'azure_openai_model',
  zai: 'zai_model',
  siliconflow: 'siliconflow_model',
  workers_ai: 'workers_ai_model',
  minimax: 'minimax_model',
});

const API_URL_FIELD_BY_SOURCE = Object.freeze({
  custom: 'custom_url',
  vertexai: 'vertexai_region',
  zai: 'zai_endpoint',
  siliconflow: 'siliconflow_endpoint',
  minimax: 'minimax_endpoint',
  pollinations: 'pollinations_endpoint',
});

const MODEL_SELECT_BY_SOURCE = Object.freeze({
  openai: '#model_openai_select',
  claude: '#model_claude_select',
  openrouter: '#model_openrouter_select',
  ai21: '#model_ai21_select',
  makersuite: '#model_google_select',
  vertexai: '#model_vertexai_select',
  mistralai: '#model_mistralai_select',
  groq: '#model_groq_select',
  siliconflow: '#model_siliconflow_select',
  minimax: '#model_minimax_select',
  electronhub: '#model_electronhub_select',
  chutes: '#model_chutes_select',
  nanogpt: '#model_nanogpt_select',
  workers_ai: '#model_workers_ai_select',
  deepseek: '#model_deepseek_select',
  fireworks: '#model_fireworks_select',
  cometapi: '#model_cometapi_select',
  perplexity: '#model_perplexity_select',
  cohere: '#model_cohere_select',
  custom: '#model_custom_select',
});

const CONN_SETTING_KEYS = Object.freeze(['chat_completion_source', 'reverse_proxy', 'proxy_password', 'model']);

let proxyListCache = null;

export const isRuleAll = v => !String(v ?? '').trim() || String(v).trim().toLowerCase() === RULE_ALL;

export function currentModelForSource(settings, source) {
  const field = MODEL_FIELDS_BY_SOURCE[String(source ?? '').toLowerCase()];
  return (field && settings?.[field]) || settings?.model || '';
}

function apiUrlFieldsForSource(settings, source) {
  const field = API_URL_FIELD_BY_SOURCE[String(source ?? '').toLowerCase()];
  const value = field ? settings?.[field] : '';
  return field && value ? { [field]: value } : {};
}

export async function loadProxyPresets(stCtx, force = false) {
  if (!force && proxyListCache) return proxyListCache;

  const live = stCtx?.proxies;
  if (Array.isArray(live) && live.length) {
    proxyListCache = live;
    return proxyListCache;
  }

  try {
    const headers = typeof stCtx?.getRequestHeaders === 'function'
      ? stCtx.getRequestHeaders()
      : { 'Content-Type': 'application/json' };
    const response = await fetch('/api/settings/get', {
      method: 'POST',
      headers,
      body: JSON.stringify({}),
      cache: 'no-cache',
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const data = await response.json();
    const settings = typeof data?.settings === 'string' ? JSON.parse(data.settings) : (data?.settings ?? {});
    const list = settings?.proxies ?? settings?.oai_settings?.proxies;
    proxyListCache = Array.isArray(list) ? list : [];
  } catch (e) {
    console.warn(LOG, '读取代理预设失败，代理下拉将为空：', e);
    proxyListCache = proxyListCache || [];
  }
  return proxyListCache;
}

export async function findProxyPreset(stCtx, name) {
  if (!name) return null;
  const list = await loadProxyPresets(stCtx);
  return list.find(p => p && p.name === name) || null;
}

export function collectModelCandidates(stCtx, source, currentModel) {
  const seen = new Set();
  const out = [];
  const push = v => {
    const value = String(v ?? '').trim();
    if (!value || value === 'None' || seen.has(value)) return;
    seen.add(value);
    out.push(value);
  };

  const readOptions = selector => {
    try {
      $(selector)
        .find('option')
        .each(function () {
          push($(this).attr('value'));
        });
    } catch {
      // 选择器取不到就跳过
    }
  };

  const currentSource = String(stCtx?.chatCompletionSettings?.chat_completion_source ?? '').toLowerCase();
  const want = String(source ?? '').trim().toLowerCase() || currentSource;

  const primary = MODEL_SELECT_BY_SOURCE[want];
  if (primary) readOptions(primary);
  if (want === 'openai') readOptions('#openai_external_category');

  if (want === currentSource) {
    readOptions('#model_custom_select');
    readOptions('#model_custom_select_fill');
  }

  push(currentModel);
  return out;
}

export async function resolveConnection(stCtx, s, key) {
  const c = s?.[key];
  if (!c || !c.enabled) return null;

  const ctxSettings = stCtx?.chatCompletionSettings || {};
  const preset = await findProxyPreset(stCtx, c.proxyPreset);

  const reverseProxy = String(preset?.url || '').trim();
  const proxyPassword = String(preset?.password || '');

  const warnings = [];
  if (!String(c.source || '').trim()) warnings.push('未选择源，将沿用当前连接的源');

  return {
    key,
    source: String(c.source || '').trim() || String(ctxSettings.chat_completion_source || '').trim(),
    model: String(c.model || '').trim(),
    proxyPreset: c.proxyPreset || '',
    reverseProxy,
    proxyPassword,
    missingProxyPreset: Boolean(c.proxyPreset && !preset),
    warnings,
  };
}

function connectionFields(conn) {
  const fields = {};
  if (conn?.source) fields.chat_completion_source = conn.source;
  if (conn?.model) fields.model = conn.model;
  if (conn?.reverseProxy) fields.reverse_proxy = conn.reverseProxy;
  if (conn?.proxyPassword) fields.proxy_password = conn.proxyPassword;
  return fields;
}

export function warnConnection(conn, tag) {
  if (!conn) return;
  if (conn.missingProxyPreset) {
    console.warn(LOG, `${tag}：找不到代理预设「${conn.proxyPreset}」，已按其余设置继续`);
  }
  for (const w of conn.warnings) console.warn(LOG, `${tag}：${w}`);
}

export async function withPreset(stCtx, presetName, fn) {
  if (!presetName || stCtx.mainApi !== 'openai') return await fn();
  const pm = typeof stCtx.getPresetManager === 'function' ? stCtx.getPresetManager('openai') : null;
  if (!pm) return await fn();
  if (pm.getSelectedPresetName() === presetName) return await fn();

  const target = pm.findPreset(presetName);
  if (target === undefined) {
    toastr.warning(`找不到预设「${presetName}」，改用当前预设`);
    return await fn();
  }
  const original = pm.getSelectedPreset();
  await pm.selectPreset(target);
  try {
    return await fn();
  } finally {
    try {
      await pm.selectPreset(original);
    } catch (e) {
      console.error(LOG, '切回原预设失败：', e);
      toastr.error('切回原预设失败，请手动检查当前预设');
    }
  }
}

async function withConnection(stCtx, conn, fn) {
  if (!conn || stCtx.mainApi !== 'openai') return await fn();
  const settings = stCtx.chatCompletionSettings;
  if (!settings) return await fn();

  const saved = {};
  for (const k of CONN_SETTING_KEYS) saved[k] = settings[k];

  try {
    if (conn.source) settings.chat_completion_source = conn.source;
    settings.reverse_proxy = conn.reverseProxy || '';
    settings.proxy_password = conn.proxyPassword || '';
    if (conn.model) settings.model = conn.model;
    return await fn();
  } finally {
    for (const k of CONN_SETTING_KEYS) settings[k] = saved[k];
  }
}

export async function runDirectTask(
  stCtx,
  { conn, presetName, systemPrompt, userPrompt, messages: presetMessages, maxTokens },
) {
  const service = stCtx?.ChatCompletionService;
  if (!service || typeof service.processRequest !== 'function') {
    throw new Error('当前 SillyTavern 版本未提供 ChatCompletionService');
  }

  const settings = stCtx.chatCompletionSettings || {};
  const messages = [];
  if (Array.isArray(presetMessages)) {
    messages.push(...presetMessages);
  } else {
    if (systemPrompt) messages.push({ role: 'system', content: String(systemPrompt) });
    messages.push({ role: 'user', content: String(userPrompt) });
  }

  const payload = {
    stream: false,
    messages,
    ...connectionFields(conn),
    ...apiUrlFieldsForSource(settings, conn?.source),
    max_tokens: Number(maxTokens) || Number(settings.openai_max_tokens) || undefined,
  };

  if (!conn?.model) {
    const source = conn?.source || settings.chat_completion_source;
    const model = currentModelForSource(settings, source);
    if (model) payload.model = model;
  }

  const data = await service.processRequest(payload, { presetName: presetName || undefined }, true);
  const content = data?.content;
  return content === undefined || content === null ? '' : String(content);
}

export async function runMainPathTask(stCtx, { conn, tag }) {
  if (!conn) return await stCtx.generateQuietPrompt({ quietPrompt: '' });
  return await withConnection(stCtx, conn, async () => {
    console.debug(LOG, `${tag}：主路径临时切换到自定义连接`, {
      source: conn.source,
      model: conn.model,
      proxy: conn.reverseProxy ? '已设置' : '未设置',
    });
    return await stCtx.generateQuietPrompt({ quietPrompt: '' });
  });
}

async function currentProxyPresetName(stCtx, settings) {
  const fromDom = String($('#openai_proxy_preset').val() ?? '').trim();
  if (fromDom) return fromDom;
  const url = String(settings?.reverse_proxy ?? '').trim();
  const list = await loadProxyPresets(stCtx);
  const hit = list.find(p => p && String(p.url ?? '').trim() === url);
  return hit?.name || '';
}

export async function checkAutoRule(stCtx, s) {
  const r = s.autoRule || {};
  if (isRuleAll(r.source) && isRuleAll(r.proxyPreset) && isRuleAll(r.model)) return { ok: true };

  if (stCtx.mainApi !== 'openai') {
    return { ok: false, reason: `当前 API 不是 Chat Completion（${stCtx.mainApi}）` };
  }
  const settings = stCtx.chatCompletionSettings || {};
  const source = String(settings.chat_completion_source ?? '').trim();

  if (!isRuleAll(r.source) && source.toLowerCase() !== String(r.source).trim().toLowerCase()) {
    return { ok: false, reason: `补全源 ${source} 不匹配规则 ${r.source}` };
  }
  if (!isRuleAll(r.proxyPreset)) {
    const proxy = await currentProxyPresetName(stCtx, settings);
    if (proxy !== String(r.proxyPreset).trim()) {
      return { ok: false, reason: `代理预设 ${proxy || '(无)'} 不匹配规则 ${r.proxyPreset}` };
    }
  }
  if (!isRuleAll(r.model)) {
    const model = String(currentModelForSource(settings, source) ?? '');
    if (!model.toLowerCase().includes(String(r.model).trim().toLowerCase())) {
      return { ok: false, reason: `模型 ${model || '(无)'} 不包含 ${r.model}` };
    }
  }
  return { ok: true };
}
