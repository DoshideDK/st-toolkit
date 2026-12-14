/**
 * TTS Gateway HTTP 客户端与 SillyTavern 消息文本清洗（纯函数，零 DOM 依赖）。
 *
 * 对接统一语音网关：
 * - 单角色合成：POST /api/ir/speech?response_mode=audio
 * - 多角色听书：POST /api/listening
 * - 音色列表：GET /api/voices
 * - 多角色预设：GET /api/novel/presets
 */

export const TTS_GATEWAY_PROVIDER_NAME = 'TTS Gateway';

export const STANDARD_QUOTE_PAIRS = Object.freeze(['""', '“”', '＂＂']);

export const DEFAULT_GATEWAY_SETTINGS = Object.freeze({
  endpoint: 'http://127.0.0.1:8000',
  auth_token: '',
  backend: '',
  format: 'wav',
  language: 'zh',
  speed: 1,
  stream: true,
});

export const AUDIO_FORMATS = Object.freeze(['wav', 'mp3', 'ogg', 'flac']);

export const LANGUAGE_OPTIONS = Object.freeze([
  { value: 'zh', label: '中文' },
  { value: 'en', label: 'English' },
  { value: 'ja', label: '日本語' },
  { value: 'auto', label: 'Auto' },
]);

const THINK_BLOCK_RE = /<(think|thinking|thought|reasoning)\b[^>]*>[\s\S]*?<\/\1>/gi;
const DETAILS_BLOCK_RE = /<details\b[^>]*>[\s\S]*?<\/details>/gi;
const BR_TAG_RE = /<br\s*\/?>/gi;
const HTML_TAG_RE = /<\/?[a-z][^>]*>/gi;

export function trimTrailingSlash(url) {
  return String(url || '').trim().replace(/\/+$/, '');
}

/**
 * 清洗 SillyTavern 消息文本：剥离思维链块、折叠块与 HTML 标记，保留正文与换行。
 * @param {string} raw
 * @returns {string}
 */
export function cleanStMessageText(raw) {
  if (!raw || typeof raw !== 'string') return '';
  return raw
    .replace(THINK_BLOCK_RE, '')
    .replace(DETAILS_BLOCK_RE, '')
    .replace(BR_TAG_RE, '\n')
    .replace(HTML_TAG_RE, '')
    .replace(/\r\n?/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * 构造网关鉴权与内容请求头。
 * @param {string} [authToken]
 * @param {Record<string, string>} [extra]
 * @returns {Record<string, string>}
 */
export function buildAuthHeaders(authToken, extra = {}) {
  const headers = { ...extra };
  const token = String(authToken ?? '').trim();
  if (token) {
    headers.Authorization = token.startsWith('Bearer ') ? token : `Bearer ${token}`;
  }
  return headers;
}

/**
 * 构造 canonical SpeechIR 请求体（POST /api/ir/speech）。
 */
export function buildSpeechIrPayload({
  text,
  voice = '',
  backend = '',
  language = 'zh',
  speed = 1,
  format = 'wav',
  stream = false,
} = {}) {
  const route = {};
  const cleanBackend = String(backend ?? '').trim();
  const cleanVoice = String(voice ?? '').trim();
  if (cleanBackend) route.backend = cleanBackend;
  if (cleanVoice) route.voice = cleanVoice;

  const numSpeed = Number(speed);
  return {
    route,
    input: {
      raw_text: String(text ?? ''),
      language: String(language || 'zh'),
    },
    prosody: {
      speed: Number.isFinite(numSpeed) && numSpeed > 0 ? numSpeed : 1,
    },
    audio_output: {
      format: String(format || 'wav'),
      stream: Boolean(stream),
    },
  };
}

/**
 * 过滤音色列表（支持按名称或 ID 大小写不敏感子串搜索）。
 * @param {Array<{ name: string, voice_id: string }>} voices
 * @param {string} query
 */
export function filterVoicesByQuery(voices, query) {
  if (!Array.isArray(voices)) return [];
  const q = String(query ?? '').trim().toLowerCase();
  if (!q) return voices;
  return voices.filter(
    v =>
      String(v?.name || '').toLowerCase().includes(q) ||
      String(v?.voice_id || '').toLowerCase().includes(q),
  );
}

/**
 * 将角色绑定对象转换为 /api/listening 的 role_voices 覆盖格式。
 * @param {Record<string, { backend?: string, voice?: string }>} roleBindings
 * @returns {Record<string, { backend?: string, voice?: string }>}
 */
export function buildRoleVoicesMap(roleBindings) {
  if (!roleBindings || typeof roleBindings !== 'object') return {};
  const out = {};
  for (const [rawRole, rawSpec] of Object.entries(roleBindings)) {
    const role = String(rawRole ?? '').trim();
    if (!role || !rawSpec || typeof rawSpec !== 'object') continue;
    const backend = String(rawSpec.backend ?? '').trim();
    const voice = String(rawSpec.voice ?? '').trim();
    if (!backend && !voice) continue;
    const entry = {};
    if (backend) entry.backend = backend;
    if (voice) entry.voice = voice;
    out[role] = entry;
  }
  return out;
}

/**
 * 构造多角色听书请求体（POST /api/listening）。
 * 指定 presetId 时严格以网关后端预设文件为准，不发送前端覆盖字段。
 */
export function buildListeningPayload({
  text,
  presetId = '',
  narration = true,
  dialogue = true,
  standardQuotesOnly = false,
  defaultVoice = '',
  defaultBackend = '',
  roleVoices,
  enableCategoryFallback,
  language = 'zh',
  speed = 1,
  format = 'wav',
  stream = false,
} = {}) {
  const cleanPreset = String(presetId ?? '').trim();
  if (cleanPreset) {
    return {
      text: String(text ?? ''),
      preset_id: cleanPreset,
      format: String(format || 'wav'),
      stream: Boolean(stream),
      response_mode: 'audio',
    };
  }

  const numSpeed = Number(speed);
  const payload = {
    text: String(text ?? ''),
    narration: Boolean(narration),
    dialogue: Boolean(dialogue),
    language: String(language || 'zh'),
    speed: Number.isFinite(numSpeed) && numSpeed > 0 ? numSpeed : 1,
    format: String(format || 'wav'),
    stream: Boolean(stream),
    response_mode: 'audio',
  };

  const cleanBackend = String(defaultBackend ?? '').trim();
  if (cleanBackend) payload.default_backend = cleanBackend;

  const cleanVoice = String(defaultVoice ?? '').trim();
  if (cleanVoice) payload.default_voice = cleanVoice;

  const normalizedRoleVoices = buildRoleVoicesMap(roleVoices);
  if (Object.keys(normalizedRoleVoices).length > 0) {
    payload.role_voices = normalizedRoleVoices;
  }

  if (standardQuotesOnly) {
    payload.quote_pairs = [...STANDARD_QUOTE_PAIRS];
  }

  if (typeof enableCategoryFallback === 'boolean') {
    payload.enable_category_fallback = enableCategoryFallback;
  }

  return payload;
}

/**
 * 拉取网关已启用的 TTS 后端列表（GET /api/plugins?kind=backend_tts）。
 */
export async function fetchGatewayBackends(rawSettings, { fetchImpl = fetch, signal } = {}) {
  const s = { ...DEFAULT_GATEWAY_SETTINGS, ...(rawSettings || {}) };
  const endpoint = trimTrailingSlash(s.endpoint);
  if (!endpoint) return [];

  const response = await fetchImpl(`${endpoint}/api/plugins?kind=backend_tts`, {
    method: 'GET',
    headers: buildAuthHeaders(s.auth_token, { Accept: 'application/json' }),
    signal,
  });
  if (!response.ok) {
    throw new Error(`HTTP ${response.status}: ${await response.text()}`);
  }

  const data = await response.json();
  const list = Array.isArray(data?.plugins) ? data.plugins : [];
  return list
    .filter(p => p && p.enabled !== false && String(p.id || '').trim())
    .map(p => ({
      id: String(p.id).trim(),
      name: String(p.display_name || p.id).trim(),
    }));
}

/**
 * 拉取指定后端的可用音色列表（GET /api/voices?backend=...）。
 * 音色 ID 与展示名均保持纯粹，不混入后端前缀或后缀。
 */
export async function fetchGatewayVoices(rawSettings, { fetchImpl = fetch, signal } = {}) {
  const s = { ...DEFAULT_GATEWAY_SETTINGS, ...(rawSettings || {}) };
  const endpoint = trimTrailingSlash(s.endpoint);
  if (!endpoint) return [];

  const backendId = String(s.backend ?? '').trim();
  const query = backendId ? `?backend=${encodeURIComponent(backendId)}` : '';
  const response = await fetchImpl(`${endpoint}/api/voices${query}`, {
    method: 'GET',
    headers: buildAuthHeaders(s.auth_token, { Accept: 'application/json' }),
    signal,
  });
  if (!response.ok) {
    throw new Error(`HTTP ${response.status}: ${await response.text()}`);
  }

  const data = await response.json();
  const list = Array.isArray(data?.voices) ? data.voices : [];
  const seen = new Set();
  const out = [];
  for (const v of list) {
    const voiceId = String(v?.id || '').trim();
    if (!voiceId || seen.has(voiceId)) continue;
    seen.add(voiceId);
    const display = String(v?.name || voiceId).trim();
    out.push({
      name: display,
      voice_id: voiceId,
      preview_url: false,
      lang: Array.isArray(v?.languages) && v.languages[0] ? String(v.languages[0]) : 'zh-CN',
    });
  }
  return out;
}

/**
 * 拉取网关多角色听书预设列表（GET /api/novel/presets）。
 */
export async function fetchListeningPresets(rawSettings, { fetchImpl = fetch, signal } = {}) {
  const s = { ...DEFAULT_GATEWAY_SETTINGS, ...(rawSettings || {}) };
  const endpoint = trimTrailingSlash(s.endpoint);
  if (!endpoint) return [];

  const response = await fetchImpl(`${endpoint}/api/novel/presets`, {
    method: 'GET',
    headers: buildAuthHeaders(s.auth_token, { Accept: 'application/json' }),
    signal,
  });
  if (!response.ok) {
    throw new Error(`HTTP ${response.status}: ${await response.text()}`);
  }

  const data = await response.json();
  const list = Array.isArray(data?.presets) ? data.presets : [];
  return list
    .map(p => ({
      id: String(p?.id || '').trim(),
      name: String(p?.name || p?.id || '').trim(),
      description: String(p?.description || '').trim(),
      roleCount: Array.isArray(p?.roles) ? p.roles.length : 0,
      groupCount: Array.isArray(p?.group_refs) ? p.group_refs.length : 0,
    }))
    .filter(p => p.id);
}

/**
 * 调用 SpeechIR 合成接口（POST /api/ir/speech?response_mode=audio）。
 */
export async function requestSpeechIr(rawSettings, params, { fetchImpl = fetch, signal } = {}) {
  const s = { ...DEFAULT_GATEWAY_SETTINGS, ...(rawSettings || {}) };
  const endpoint = trimTrailingSlash(s.endpoint);
  if (!endpoint) throw new Error('TTS Gateway endpoint is not configured');

  const body = buildSpeechIrPayload({
    backend: s.backend,
    language: s.language,
    speed: s.speed,
    format: s.format,
    stream: s.stream,
    ...(params || {}),
  });

  const response = await fetchImpl(`${endpoint}/api/ir/speech?response_mode=audio`, {
    method: 'POST',
    headers: buildAuthHeaders(s.auth_token, {
      'Content-Type': 'application/json',
      Accept: 'audio/*, application/octet-stream',
    }),
    body: JSON.stringify(body),
    signal,
  });

  if (!response.ok) {
    throw new Error(`HTTP ${response.status}: ${await response.text()}`);
  }
  return response;
}

/**
 * 调用多角色听书接口（POST /api/listening），204 视为正常静默直接返回。
 */
export async function requestListening(rawSettings, params, { fetchImpl = fetch, signal } = {}) {
  const s = { ...DEFAULT_GATEWAY_SETTINGS, ...(rawSettings || {}) };
  const endpoint = trimTrailingSlash(s.endpoint);
  if (!endpoint) throw new Error('TTS Gateway endpoint is not configured');

  const hasPreset = Boolean(String(params?.presetId ?? '').trim());
  const body = buildListeningPayload(
    hasPreset
      ? {
          format: s.format,
          stream: s.stream,
          ...(params || {}),
        }
      : {
          defaultBackend: s.backend,
          language: s.language,
          speed: s.speed,
          format: s.format,
          stream: s.stream,
          ...(params || {}),
        },
  );

  const response = await fetchImpl(`${endpoint}/api/listening`, {
    method: 'POST',
    headers: buildAuthHeaders(s.auth_token, {
      'Content-Type': 'application/json',
      Accept: 'audio/*, application/octet-stream',
    }),
    body: JSON.stringify(body),
    signal,
  });

  if (response.status === 204) {
    return response;
  }
  if (!response.ok) {
    throw new Error(`HTTP ${response.status}: ${await response.text()}`);
  }
  return response;
}
