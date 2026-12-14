/**
 * TTS Gateway HTTP 客户端（纯听书预设模式，零 DOM 依赖）。
 *
 * 对接统一语音网关：
 * - 多角色听书：POST /api/listening（严格以后端预设文件为准，不发送覆盖字段）
 * - 听书预设列表：GET /api/novel/presets
 */

export const DEFAULT_GATEWAY_SETTINGS = Object.freeze({
  endpoint: 'http://127.0.0.1:8000',
  auth_token: '',
  format: 'wav',
  stream: true,
});

export const AUDIO_FORMATS = Object.freeze(['wav', 'mp3', 'ogg', 'flac']);

const THINK_BLOCK_RE = /<(think|thinking|thought|reasoning)\b[^>]*>[\s\S]*?<\/\1>/gi;
const DETAILS_BLOCK_RE = /<details\b[^>]*>[\s\S]*?<\/details>/gi;
const BR_TAG_RE = /<br\s*\/?>/gi;
const HTML_TAG_RE = /<\/?[a-z][^>]*>/gi;

export function trimTrailingSlash(url) {
  return String(url || '').trim().replace(/\/+$/, '');
}

/**
 * 清洗 SillyTavern 消息文本：剥离思维链块、折叠块与 HTML 标记，避免空正文无效请求。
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
 * 构造多角色听书请求体（POST /api/listening）。
 * 严格引用网关后端预设，不传后端、语种、语速、引号或角色覆盖字段。
 */
export function buildListeningPayload({
  text,
  presetId = '',
  format = 'wav',
  stream = false,
} = {}) {
  const payload = {
    text: String(text ?? ''),
    format: String(format || 'wav'),
    stream: Boolean(stream),
    response_mode: 'audio',
  };

  const cleanPreset = String(presetId ?? '').trim();
  if (cleanPreset) {
    payload.preset_id = cleanPreset;
  }

  return payload;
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
 * 调用多角色听书接口（POST /api/listening），204 视为正常静默直接返回。
 */
export async function requestListening(rawSettings, params, { fetchImpl = fetch, signal } = {}) {
  const s = { ...DEFAULT_GATEWAY_SETTINGS, ...(rawSettings || {}) };
  const endpoint = trimTrailingSlash(s.endpoint);
  if (!endpoint) throw new Error('TTS Gateway endpoint is not configured');

  const body = buildListeningPayload({
    format: s.format,
    stream: s.stream,
    ...(params || {}),
  });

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
