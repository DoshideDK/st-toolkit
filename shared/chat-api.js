/**
 * 跨模块共享的 SillyTavern 聊天文件 HTTP 读写与头部拆分适配层。
 * 统一封装 /api/chats/* 与 /api/characters/chats，消除各模块重复手写网络请求与 ChatHeader 剥离。
 */

import { getContext, normalizeFileName } from '../core/st-bridge.js';

function resolveContext(stCtx) {
  return stCtx || getContext();
}

function buildFetchInit(stCtx, body, { signal, cache } = {}) {
  const init = {
    method: 'POST',
    headers: stCtx.getRequestHeaders(),
    body: JSON.stringify(body),
  };
  if (signal !== undefined) init.signal = signal;
  if (cache !== undefined) init.cache = cache;
  return init;
}

/**
 * 剥离 /api/chats/get 或 /api/chats/group/get 返回数组首部的 ChatHeader 元数据对象。
 * @param {any} rawArray
 * @returns {{ header: object | null, messages: Array<object> }}
 */
export function splitChatHeader(rawArray) {
  if (!Array.isArray(rawArray) || rawArray.length === 0) {
    return { header: null, messages: [] };
  }
  const first = rawArray[0];
  if (
    first &&
    typeof first === 'object' &&
    first.mes === undefined &&
    (first.chat_metadata !== undefined || first.user_name !== undefined || first.character_name !== undefined)
  ) {
    return { header: first, messages: rawArray.slice(1) };
  }
  return { header: null, messages: rawArray };
}

/**
 * 拉取指定角色的全部历史聊天列表原始数组（POST /api/characters/chats）。
 */
export async function fetchCharacterChatList(avatarUrl, { stCtx, signal } = {}) {
  const ctx = resolveContext(stCtx);
  const res = await fetch('/api/characters/chats', buildFetchInit(ctx, { avatar_url: avatarUrl }, { signal }));
  if (!res.ok) {
    throw new Error(`HTTP ${res.status}`);
  }
  const data = await res.json();
  return Array.isArray(data) ? data : [];
}

/**
 * 读取单个聊天文件并拆分 ChatHeader 与消息数组，自动适配单角色聊天与群聊。
 * @param {{ isGroup?: boolean, fileName: string, charName?: string, chName?: string, avatarUrl?: string }} target
 */
export async function fetchChatFile(target, { stCtx, signal, cache } = {}) {
  const ctx = resolveContext(stCtx);
  const isGroup = Boolean(target?.isGroup);
  const cleanFileName = normalizeFileName(target?.fileName ?? '');
  const charName = target?.charName ?? target?.chName ?? '';
  const endpoint = isGroup ? '/api/chats/group/get' : '/api/chats/get';
  const payload = isGroup
    ? { id: cleanFileName }
    : {
        ch_name: charName,
        file_name: cleanFileName,
        avatar_url: target?.avatarUrl ?? '',
      };

  const res = await fetch(endpoint, buildFetchInit(ctx, payload, { signal, cache }));
  if (!res.ok) {
    const err = new Error(`${endpoint} failed: ${res.status}`);
    err.status = res.status;
    throw err;
  }
  const raw = await res.json();
  const { header, messages } = splitChatHeader(raw);
  return { header, messages, raw };
}

/**
 * 将聊天文件写回服务端，自动适配单角色聊天与群聊。
 * @param {{ isGroup?: boolean, fileName: string, charName?: string, chName?: string, avatarUrl?: string }} target
 */
export async function saveChatFile(
  target,
  { header = null, messages = [], force = true, stCtx, signal, cache, throwOnError = true } = {},
) {
  const ctx = resolveContext(stCtx);
  const isGroup = Boolean(target?.isGroup);
  const cleanFileName = normalizeFileName(target?.fileName ?? '');
  const charName = target?.charName ?? target?.chName ?? '';
  const payloadChat = header ? [header, ...messages] : messages;
  const endpoint = isGroup ? '/api/chats/group/save' : '/api/chats/save';
  const body = isGroup
    ? { id: cleanFileName, chat: payloadChat, force }
    : {
        ch_name: charName,
        file_name: cleanFileName,
        avatar_url: target?.avatarUrl ?? '',
        chat: payloadChat,
        force,
      };

  const res = await fetch(endpoint, buildFetchInit(ctx, body, { signal, cache }));
  if (!res.ok && throwOnError) {
    const err = new Error(`${endpoint} failed: ${res.status}`);
    err.status = res.status;
    throw err;
  }
  return res;
}

/**
 * 串行拉取 -> 回调修改 -> 保存聊天文件，遇到 HTTP 400 并发冲突时自动重新拉取重试。
 * 回调可返回 `{ skipSave: true, result }` 跳过写回，或 `{ result, header?, messages? }` 继续保存。
 */
export async function mutateChatFileWithRetry(
  target,
  mutator,
  { maxAttempts = 2, force = false, cache = 'no-cache', requireNonEmpty = true, stCtx } = {},
) {
  const ctx = resolveContext(stCtx);
  const isGroup = Boolean(target?.isGroup);
  const saveEndpoint = isGroup ? '/api/chats/group/save' : '/api/chats/save';

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const { header, messages, raw } = await fetchChatFile(target, { stCtx: ctx, cache });
    if (requireNonEmpty && (!Array.isArray(raw) || raw.length === 0)) {
      throw new Error('目标聊天文件为空或格式异常');
    }

    const outcome = await mutator({ header, messages, raw, attempt });
    if (outcome?.skipSave) {
      return outcome.result;
    }

    const saveRes = await saveChatFile(target, {
      header: outcome && Object.hasOwn(outcome, 'header') ? outcome.header : header,
      messages: outcome?.messages ?? messages,
      force,
      cache,
      stCtx: ctx,
      throwOnError: false,
    });

    if (saveRes.ok) {
      return outcome?.result;
    }
    if (saveRes.status === 400 && attempt + 1 < maxAttempts) {
      continue;
    }
    const err = new Error(`${saveEndpoint} failed: ${saveRes.status}`);
    err.status = saveRes.status;
    throw err;
  }
  return undefined;
}

/**
 * 跨角色文件夹写入前，借助空 file_name 的 /api/chats/get 确保目标角色目录已初始化。
 */
export async function ensureChatFolder({ charName = '', avatarUrl = '' }, { stCtx } = {}) {
  const ctx = resolveContext(stCtx);
  const res = await fetch(
    '/api/chats/get',
    buildFetchInit(ctx, {
      ch_name: charName,
      file_name: '',
      avatar_url: avatarUrl,
    }),
  );
  if (!res.ok) {
    const err = new Error(`/api/chats/get failed: ${res.status}`);
    err.status = res.status;
    throw err;
  }
  return res;
}
