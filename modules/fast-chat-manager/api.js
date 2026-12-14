import { st } from '../../core/st-bridge.js';
import { fetchCharacterChatList } from '../../shared/chat-api.js';
import { runConcurrencyPool } from '../../shared/utils.js';
import { normalizeChatItem, sortChatsDesc } from './cache.js';

export const FIRST_BATCH_SIZE = 15;
const GROUP_CONCURRENCY = 8;

export async function fetchCharacterChats(avatarUrl, signal) {
  const ctx = st.getContext();
  const data = await fetchCharacterChatList(avatarUrl, { stCtx: ctx, signal });
  const items = [];
  for (const raw of data) {
    const normalized = normalizeChatItem(raw, ctx.timestampToMoment);
    if (normalized) items.push(normalized);
  }
  return sortChatsDesc(items);
}

async function fetchOneGroupChatInfo(chatId, headers, timestampToMoment, signal) {
  const res = await fetch('/api/chats/group/info', {
    method: 'POST',
    headers,
    body: JSON.stringify({ id: chatId }),
    signal,
  });
  if (!res.ok) return null;
  const raw = await res.json();
  return normalizeChatItem(raw, timestampToMoment);
}

export async function fetchGroupChatsProgressive(group, signal, onFirstBatch) {
  const ctx = st.getContext();
  const rawChatIds = Array.isArray(group?.chats) ? group.chats : [];
  if (rawChatIds.length === 0) return [];

  const reversed = [...rawChatIds].reverse();
  const uniqueIds = [];
  const seen = new Set();
  if (group.chat_id && rawChatIds.includes(group.chat_id)) {
    uniqueIds.push(group.chat_id);
    seen.add(group.chat_id);
  }
  for (const id of reversed) {
    if (!seen.has(id)) {
      seen.add(id);
      uniqueIds.push(id);
    }
  }

  const headers = ctx.getRequestHeaders();
  const firstIds = uniqueIds.slice(0, FIRST_BATCH_SIZE);
  const restIds = uniqueIds.slice(FIRST_BATCH_SIZE);

  const fetchItem = async id => (await fetchOneGroupChatInfo(id, headers, ctx.timestampToMoment, signal)) || undefined;
  const firstItems = sortChatsDesc(
    await runConcurrencyPool(firstIds, fetchItem, { concurrency: GROUP_CONCURRENCY, signal }),
  );

  if (signal?.aborted) return firstItems;
  if (typeof onFirstBatch === 'function' && restIds.length > 0) {
    onFirstBatch(firstItems, uniqueIds.length);
  }

  if (restIds.length === 0) {
    return firstItems;
  }

  const restItems = await runConcurrencyPool(restIds, fetchItem, { concurrency: GROUP_CONCURRENCY, signal });
  if (signal?.aborted) return firstItems;

  return sortChatsDesc([...firstItems, ...restItems]);
}

export async function fetchSearchChats(query, ctxInfo, signal) {
  const ctx = st.getContext();
  const res = await fetch('/api/chats/search', {
    method: 'POST',
    headers: ctx.getRequestHeaders(),
    body: JSON.stringify({
      query,
      avatar_url: ctxInfo.isGroup ? null : ctxInfo.avatarUrl,
      group_id: ctxInfo.isGroup ? ctxInfo.groupId : null,
    }),
    signal,
  });
  if (!res.ok) {
    throw new Error(`HTTP ${res.status}`);
  }
  const data = await res.json();
  if (!Array.isArray(data)) return [];
  const items = [];
  for (const raw of data) {
    const normalized = normalizeChatItem(raw, ctx.timestampToMoment);
    if (normalized) items.push(normalized);
  }
  return sortChatsDesc(items);
}
