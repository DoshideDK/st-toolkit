/**
 * 缓存用量记录 (Cache Usage Log)
 *
 * 记录每次生成返回的 usage（缓存写入 / 缓存读取 / 未缓存输入 / 输出 / 推理 / 费用），
 * 写入该条 AI 消息的 extra.cache_usage（随聊天存档持久化），常驻显示在消息旁。
 */

import { CSS_PREFIX } from '../../core/meta.js';

const LOG = '[缓存用量记录]';
const TARGET_PATH = '/api/backends/chat-completions/generate';
const STYLE_URL = new URL('./style.css', import.meta.url).href;
const LEGACY_SETTINGS_KEY = 'cache_usage_log';

const MODE_SEPARATE = 'separate_from_input';
const MODE_INCLUDED = 'included_in_input';
const MODE_READ_INCLUDED = 'read_included_creation_separate';

let modCtx = null;
let isActive = false;

const pending = { usage: null, messageId: null };

// ==================== usage 解析 ====================

function num(v) {
  const n = Number(v);
  return Number.isFinite(n) ? n : undefined;
}

function mergeUsage(acc, u) {
  if (!u || typeof u !== 'object') return acc;
  const set = (key, val) => {
    const n = num(val);
    if (n === undefined) return;
    if (n === 0 && acc[key]) return;
    acc[key] = n;
  };

  // Claude
  set('input', u.input_tokens);
  set('cacheWrite', u.cache_creation_input_tokens ?? u.cache_creation_tokens ?? u.cache_write_tokens);
  set('cacheRead', u.cache_read_input_tokens ?? u.cache_read_tokens);
  set('output', u.output_tokens);
  set('reasoning', u.output_tokens_details?.thinking_tokens);
  if (u.cache_creation) {
    set('cacheWrite5m', u.cache_creation.ephemeral_5m_input_tokens);
    set('cacheWrite1h', u.cache_creation.ephemeral_1h_input_tokens);
  }

  // OpenAI 兼容
  if (u.prompt_tokens !== undefined) {
    acc.format = acc.format || 'openai';
    const d = u.prompt_tokens_details || {};
    set('cacheRead', d.cached_tokens ?? d.cache_read_tokens);
    set('cacheWrite', d.cache_write_tokens ?? d.cache_creation_tokens);
    set('input', u.prompt_tokens);
  }
  set('output', u.completion_tokens);
  set('reasoning', u.completion_tokens_details?.reasoning_tokens);

  set('cost', u.cost);
  acc.found = true;
  return acc;
}

function handlePayload(acc, obj) {
  if (!obj || typeof obj !== 'object') return;
  if (obj.type === 'message_start' && obj.message) {
    acc.format = 'claude';
    if (obj.message.model) acc.model = obj.message.model;
    mergeUsage(acc, obj.message.usage);
  }
  if (obj.type === 'message_delta') {
    acc.format = 'claude';
    mergeUsage(acc, obj.usage);
  }
  if (obj.type !== 'message_start' && obj.type !== 'message_delta' && obj.usage) {
    if (obj.type === 'message') acc.format = 'claude';
    mergeUsage(acc, obj.usage);
  }
  if (obj.model && !acc.model) acc.model = obj.model;
  if (obj.provider) acc.provider = obj.provider;
}

async function parseStream(response, acc) {
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  const flushLine = line => {
    line = line.trim();
    if (!line.startsWith('data:')) return;
    const data = line.slice(5).trim();
    if (!data || data === '[DONE]') return;
    try {
      handlePayload(acc, JSON.parse(data));
    } catch {
      // 忽略非 JSON 行
    }
  };
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    let idx;
    while ((idx = buf.indexOf('\n')) >= 0) {
      flushLine(buf.slice(0, idx));
      buf = buf.slice(idx + 1);
    }
  }
  if (buf) flushLine(buf);
}

async function parseJson(response, acc) {
  const text = await response.text();
  try {
    handlePayload(acc, JSON.parse(text));
  } catch {
    // ignore
  }
}

function inferMode(acc, rawInput, cacheRead, cacheWrite) {
  const setting = modCtx?.settings?.cacheInputMode;
  if (setting && setting !== 'auto') return setting;
  if (acc.format === 'openai') return MODE_INCLUDED;
  const cached = cacheRead + cacheWrite;
  if (cached > 0 && rawInput >= cached) return MODE_INCLUDED;
  return MODE_SEPARATE;
}

function normalizeCache(mode, rawInput, cacheRead, cacheWrite) {
  switch (mode) {
    case MODE_INCLUDED:
      return { input: Math.max(0, rawInput - cacheRead - cacheWrite), totalInput: rawInput };
    case MODE_READ_INCLUDED:
      return { input: Math.max(0, rawInput - cacheRead), totalInput: rawInput + cacheWrite };
    default:
      return { input: rawInput, totalInput: rawInput + cacheRead + cacheWrite };
  }
}

function finalize(acc, reqInfo) {
  const cacheWrite = acc.cacheWrite ?? 0;
  const cacheRead = acc.cacheRead ?? 0;
  const rawInput = acc.input ?? 0;
  const cacheInputMode = inferMode(acc, rawInput, cacheRead, cacheWrite);
  const { input, totalInput } = normalizeCache(cacheInputMode, rawInput, cacheRead, cacheWrite);
  return {
    time: Date.now(),
    model: acc.model || reqInfo.model || '',
    source: reqInfo.source || '',
    provider: acc.provider || '',
    format: acc.format || '',
    stream: reqInfo.stream,
    found: !!acc.found,
    cacheInputMode,
    rawInput,
    totalInput,
    cacheWrite,
    cacheWrite5m: acc.cacheWrite5m,
    cacheWrite1h: acc.cacheWrite1h,
    input,
    cacheRead,
    hitRate: totalInput > 0 ? cacheRead / totalInput : 0,
    reasoning: acc.reasoning,
    output: acc.output ?? 0,
    cost: acc.cost,
  };
}

function addRecord(rec) {
  if (!modCtx) return;
  const s = modCtx.settings;
  if (!Array.isArray(s.records)) s.records = [];
  s.records.unshift(rec);
  if (s.records.length > (s.maxRecords || 200)) {
    s.records.length = s.maxRecords || 200;
  }
  modCtx.saveSettings();
  console.log(LOG, rec);
  if (rec.found) {
    pending.usage = rec;
    tryAttach();
  }
}

// ==================== 挂到消息上 ====================

function tryAttach() {
  if (!modCtx || !pending.usage || pending.messageId === null) return;
  const { chat, saveChat } = modCtx.st.getContext();
  const id = pending.messageId;
  const msg = chat[id];
  const usage = pending.usage;
  pending.usage = null;
  pending.messageId = null;
  if (!msg || msg.is_user) return;

  msg.extra = msg.extra || {};
  msg.extra.cache_usage = usage;
  const sw = msg.swipe_info?.[msg.swipe_id];
  if (sw) {
    sw.extra = sw.extra || {};
    sw.extra.cache_usage = usage;
  }
  saveChat();
  renderBadge(id);
}

// ==================== fetch 钩子（全局只包装一次，按模块启停状态开关） ====================

function installFetchHook() {
  if (window.__cacheUsageLogHooked) return;
  window.__cacheUsageLogHooked = true;
  const origFetch = window.fetch.bind(window);

  window.fetch = async function (input, init) {
    const url = typeof input === 'string' ? input : input?.url || String(input);
    const response = await origFetch(input, init);
    try {
      if (!isActive || !url.includes(TARGET_PATH) || !response.ok) return response;

      let reqInfo = {};
      try {
        const body = JSON.parse(init?.body || '{}');
        reqInfo = { model: body.model, source: body.chat_completion_source, stream: !!body.stream };
      } catch {
        // ignore
      }

      const copy = response.clone();
      const acc = {};
      const isSse = (response.headers.get('content-type') || '').includes('text/event-stream') || reqInfo.stream;
      (isSse ? parseStream(copy, acc) : parseJson(copy, acc))
        .then(() => addRecord(finalize(acc, reqInfo)))
        .catch(e => console.warn(LOG, '解析失败', e));
    } catch (e) {
      console.warn(LOG, e);
    }
    return response;
  };
}

// ==================== 徽章渲染 ====================

function short(n) {
  n = Number(n) || 0;
  const f = (v, u) => `${v < 10 ? +v.toFixed(1) : Math.round(v)}${u}`;
  if (n >= 1e6) return f(n / 1e6, 'M');
  if (n >= 1e3) return f(n / 1e3, 'k');
  return String(n);
}

function money(c) {
  if (c === undefined || !Number.isFinite(c)) return null;
  return `$${c >= 1 ? c.toFixed(2) : c >= 0.01 ? c.toFixed(3) : c.toFixed(4)}`;
}

function renderBadge(id) {
  const el = $(`#chat .mes[mesid="${id}"]`);
  if (!el.length) return;
  el.find('.cul-badge').remove();
  if (!isActive || !modCtx?.settings?.showBadge) return;
  const rec = modCtx.st.getContext().chat[id]?.extra?.cache_usage;
  if (!rec) return;

  const rate = rec.hitRate || 0;
  const chCls = rate >= 0.8 ? 'good' : rate >= 0.3 ? 'mid' : 'bad';
  const seg = (cls, text) => `<span class="cul-${cls}">${text}</span>`;
  const total = rec.totalInput ?? (rec.input || 0) + (rec.cacheRead || 0) + (rec.cacheWrite || 0);
  const parts = [
    seg('total', `Σ${short(total)}`),
    seg('in', `↑${short(rec.input)}`),
    seg('out', `↓${short(rec.output)}`),
    seg('r', `R${short(rec.cacheRead)}`),
    seg('w', `W${short(rec.cacheWrite)}`),
    seg(`ch ${chCls}`, `CH${(rate * 100).toFixed(1)}%`),
  ];
  const cost = rec.cost !== undefined ? money(Number(rec.cost)) : null;
  if (cost) parts.push(seg('cost', cost));
  const badge = $(`<div class="cul-badge">${parts.join('')}</div>`);
  const buttons = el.find('.mes_buttons').first();
  if (buttons.length) buttons.before(badge);
  else el.find('.ch_name').first().append(badge);
}

function renderAllBadges() {
  $('#chat .mes').each(function () {
    renderBadge($(this).attr('mesid'));
  });
}

function removeAllBadges() {
  $('#chat .mes .cul-badge').remove();
}

function migrateLegacySettingsIfNeeded(ctx) {
  const legacy = ctx.st.getContext().extensionSettings?.[LEGACY_SETTINGS_KEY];
  if (!legacy || typeof legacy !== 'object' || ctx.settings._migratedLegacy) return;
  if (typeof legacy.showBadge === 'boolean') ctx.settings.showBadge = legacy.showBadge;
  if (typeof legacy.cacheInputMode === 'string') ctx.settings.cacheInputMode = legacy.cacheInputMode;
  if (Array.isArray(legacy.records) && legacy.records.length > 0 && ctx.settings.records.length === 0) {
    ctx.settings.records = structuredClone(legacy.records);
  }
  ctx.settings._migratedLegacy = true;
  ctx.saveSettings();
}

export default {
  id: 'cache-usage-log',
  name: '缓存用量记录',
  description: '记录每次生成的缓存写入/读取、Token 用量与费用（支持 Claude / OpenAI），常驻显示在消息旁。',
  defaultSettings: {
    enabled: true,
    showBadge: true,
    cacheInputMode: 'auto',
    maxRecords: 200,
    records: [],
  },

  renderSettings(container, ctx) {
    const s = ctx.settings;
    const P = CSS_PREFIX;
    container.innerHTML = `
      <div class="${P}-form">
        <label class="${P}-row" for="cul_badge">
          <span class="${P}-row-text">
            <span class="${P}-row-title">在消息旁显示用量条</span>
          </span>
          <span class="${P}-switch is-sm">
            <input id="cul_badge" type="checkbox" ${s.showBadge ? 'checked' : ''} />
            <span class="${P}-switch-track" aria-hidden="true"></span>
          </span>
        </label>
        <div class="${P}-field">
          <label class="${P}-field-label" for="cul_mode">缓存统计口径</label>
          <select id="cul_mode" class="${P}-select">
            <option value="auto">自动识别（推荐）</option>
            <option value="separate_from_input">不含缓存：↑ = input（原生 Claude）</option>
            <option value="included_in_input">含缓存：↑ = input − R − W（OpenAI 等）</option>
            <option value="read_included_creation_separate">含读取不含写入：↑ = input − R</option>
          </select>
        </div>
        <div class="${P}-actions">
          <button type="button" id="cul_export" class="${P}-btn">
            <i class="fa-solid fa-download"></i>
            <span>导出 JSON</span>
          </button>
          <button type="button" id="cul_clear" class="${P}-btn ${P}-btn-danger">
            <i class="fa-solid fa-trash-can"></i>
            <span>清空记录</span>
          </button>
        </div>
      </div>
    `;

    const $c = $(container);
    $c.find('#cul_badge').on('change', function () {
      s.showBadge = this.checked;
      ctx.saveSettings();
      renderAllBadges();
    });
    $c.find('#cul_mode')
      .val(s.cacheInputMode || 'auto')
      .on('change', function () {
        s.cacheInputMode = this.value;
        ctx.saveSettings();
      });
    $c.find('#cul_clear').on('click', () => {
      s.records = [];
      ctx.saveSettings();
      toastr.info('已清空缓存用量记录', '缓存用量记录');
    });
    $c.find('#cul_export').on('click', () => {
      const blob = new Blob([JSON.stringify(s.records || [], null, 2)], { type: 'application/json' });
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = `cache-usage-${Date.now()}.json`;
      a.click();
      URL.revokeObjectURL(a.href);
    });
  },

  enable(ctx) {
    modCtx = ctx;
    isActive = true;
    migrateLegacySettingsIfNeeded(ctx);
    ctx.loadStyle(STYLE_URL);
    installFetchHook();

    const stCtx = ctx.st.getContext();
    const ev = stCtx.eventTypes || {};

    if (ev.GENERATION_STARTED) {
      ctx.onCleanup(
        ctx.st.on(ev.GENERATION_STARTED, (_type, _opts, dryRun) => {
          if (dryRun) return;
          pending.usage = null;
          pending.messageId = null;
        }),
      );
    }
    if (ev.MESSAGE_RECEIVED) {
      ctx.onCleanup(
        ctx.st.on(ev.MESSAGE_RECEIVED, id => {
          pending.messageId = Number(id);
          tryAttach();
        }),
      );
    }
    if (ev.CHARACTER_MESSAGE_RENDERED) {
      ctx.onCleanup(ctx.st.on(ev.CHARACTER_MESSAGE_RENDERED, id => renderBadge(id)));
    }
    for (const evName of [
      ev.CHAT_CHANGED,
      ev.MORE_MESSAGES_LOADED,
      ev.MESSAGE_SWIPED,
      ev.MESSAGE_UPDATED,
      ev.MESSAGE_DELETED,
    ]) {
      if (evName) {
        ctx.onCleanup(ctx.st.on(evName, () => setTimeout(renderAllBadges, 0)));
      }
    }

    renderAllBadges();
  },

  disable() {
    isActive = false;
    pending.usage = null;
    pending.messageId = null;
    removeAllBadges();
    modCtx = null;
  },
};
