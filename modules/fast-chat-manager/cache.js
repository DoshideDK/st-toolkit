/**
 * 快速聊天管理：内存 + localStorage SWR 缓存与条目规范化工具。
 */

const STORAGE_PREFIX = 'fcm_chat_cache_v1:';
const STORAGE_INDEX_KEY = 'fcm_chat_cache_v1:__index__';
const STORAGE_MAX_ITEMS = 60;
const STORAGE_MAX_KEYS = 20;
const PREVIEW_MAX_LEN = 400;

/** @type {Map<string, { items: Array<object>, signature: string, ts: number, stale: boolean }>} */
const memoryCache = new Map();

export function truncatePreview(text) {
  if (!text) return '';
  const str = String(text);
  return str.length > PREVIEW_MAX_LEN
    ? '...' + str.substring(str.length - PREVIEW_MAX_LEN)
    : str;
}

export function parseTimestampMs(rawLastMes, timestampToMoment) {
  if (typeof rawLastMes === 'number' && Number.isFinite(rawLastMes)) {
    return rawLastMes;
  }
  try {
    const m = timestampToMoment(rawLastMes);
    if (m && typeof m.valueOf === 'function') {
      const val = m.valueOf();
      if (Number.isFinite(val)) return val;
    }
  } catch {
    // 回退到 Date.parse
  }
  const parsed = Date.parse(rawLastMes);
  return Number.isFinite(parsed) ? parsed : 0;
}

export function normalizeChatItem(raw, timestampToMoment) {
  if (!raw) return null;
  const rawName = raw.file_id || raw.file_name || '';
  const fileName = String(rawName).replace(/\.jsonl$/i, '');
  if (!fileName) return null;

  const lastMes = raw.last_mes ?? 0;
  const preview =
    raw.preview_message !== undefined
      ? String(raw.preview_message)
      : truncatePreview(raw.mes);

  return {
    file_name: fileName,
    file_size: raw.file_size || '0 B',
    message_count: Number(raw.message_count ?? raw.chat_items ?? 0),
    last_mes: lastMes,
    preview_message: preview,
    sortTs: parseTimestampMs(lastMes, timestampToMoment),
  };
}

export function sortChatsDesc(items) {
  return items.sort((a, b) => (b.sortTs || 0) - (a.sortTs || 0));
}

export function computeSignature(items) {
  if (!Array.isArray(items) || items.length === 0) return '0';
  let sig = `${items.length}:`;
  for (let i = 0; i < items.length; i++) {
    const it = items[i];
    sig += `${it.file_name}|${it.message_count}|${it.file_size}|${it.sortTs};`;
  }
  return sig;
}

function readStorageCache(key) {
  try {
    const raw = localStorage.getItem(STORAGE_PREFIX + key);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed || !Array.isArray(parsed.items)) return null;
    return {
      items: parsed.items,
      signature: computeSignature(parsed.items),
      ts: parsed.ts || 0,
      stale: true,
    };
  } catch {
    return null;
  }
}

function writeStorageCache(key, items) {
  try {
    const trimmed = items.slice(0, STORAGE_MAX_ITEMS);
    const payload = JSON.stringify({ ts: Date.now(), items: trimmed });
    localStorage.setItem(STORAGE_PREFIX + key, payload);

    let index = [];
    try {
      const rawIdx = localStorage.getItem(STORAGE_INDEX_KEY);
      if (rawIdx) index = JSON.parse(rawIdx);
    } catch {
      index = [];
    }
    if (!Array.isArray(index)) index = [];
    index = index.filter(k => k !== key);
    index.unshift(key);

    while (index.length > STORAGE_MAX_KEYS) {
      const evicted = index.pop();
      if (evicted) {
        localStorage.removeItem(STORAGE_PREFIX + evicted);
      }
    }
    localStorage.setItem(STORAGE_INDEX_KEY, JSON.stringify(index));
  } catch {
    // localStorage 不可用时静默跳过
  }
}

export function getCached(key) {
  const mem = memoryCache.get(key);
  if (mem) return mem;
  const stored = readStorageCache(key);
  if (stored) {
    memoryCache.set(key, stored);
    return stored;
  }
  return null;
}

export function setCached(key, items) {
  const sorted = sortChatsDesc([...items]);
  const entry = {
    items: sorted,
    signature: computeSignature(sorted),
    ts: Date.now(),
    stale: false,
  };
  memoryCache.set(key, entry);
  writeStorageCache(key, sorted);
  return entry;
}

export function markCacheStale(key) {
  if (!key) return;
  const entry = memoryCache.get(key);
  if (entry) {
    entry.stale = true;
  }
}
