/**
 * 跨角色卡 / 跨聊天文件真·后台续发引擎：
 * - 纯内存瞬时切换上下文组装原生 Prompt 并无条件还原，零 DOM 改动、零 CHAT_CHANGED 事件
 * - 串行读写目标聊天文件并在启动失败时精准回滚占位
 */

import { bus } from '../../core/bus.js';
import { st } from '../../core/st-bridge.js';
import { fetchChatFile, mutateChatFileWithRetry, saveChatFile } from '../../shared/chat-api.js';
import { locateBranchEndpoint } from '../../shared/swipe-branch.js';
import { LOG, enqueueWrite, notifyState, serializePrep } from './state.js';
import { buildNativePrompt } from './prompt.js';
import { buildAiPlaceholder } from './render.js';
import {
  buildOfflineUserMessage,
  createAndRegisterTask,
  runNativeBackgroundRequest,
  taskSummary,
  unregisterFailedTask,
} from './task-helpers.js';

/**
 * 在 serializePrep 临界区内纯内存切换 SillyTavern 上下文到目标单角色卡聊天，
 * 执行 fn(ctx) 组装 Prompt 后在 finally 中无条件原样还原，零 DOM 改动、零 CHAT_CHANGED 事件。
 */
export async function withCrossChatMemoryContext(
  native,
  { targetChid, targetChar, targetFileName, targetMetadata, branchPromptChat, extensionPromptsSnapshot = null },
  fn,
) {
  const nowCtx = st.getContext();
  if (nowCtx.groupId) {
    const err = new Error('当前处于群聊，暂挂跨聊天后台组装');
    err.deferred = true;
    err.reason = 'group';
    throw err;
  }
  if (st.isNativeBusy()) {
    const err = new Error('当前有原生生成进行中，暂挂跨聊天后台组装');
    err.deferred = true;
    err.reason = 'native_busy';
    throw err;
  }

  const prevChid = nowCtx.characterId;
  const prevName2 = nowCtx.name2;
  const prevMetadata = nowCtx.chatMetadata;
  const prevTargetCharChat = targetChar.chat;
  const liveChat = nowCtx.chat;
  const extPromptsObj = nowCtx.extensionPrompts;
  const prevExtPrompts = extPromptsObj && typeof extPromptsObj === 'object' ? { ...extPromptsObj } : null;
  const savedLiveChat = Array.isArray(liveChat) ? liveChat.splice(0, liveChat.length, ...branchPromptChat) : null;

  try {
    native.setCharacterId(targetChid);
    native.setCharacterName(targetChar.name);
    native.updateChatMetadata(structuredClone(targetMetadata || {}), true);
    targetChar.chat = targetFileName;

    if (extPromptsObj && typeof extPromptsObj === 'object') {
      for (const k of Object.keys(extPromptsObj)) {
        delete extPromptsObj[k];
      }
      if (extensionPromptsSnapshot && typeof extensionPromptsSnapshot === 'object') {
        for (const [k, v] of Object.entries(extensionPromptsSnapshot)) {
          extPromptsObj[k] = structuredClone(v);
        }
      }
    }

    return await fn(st.getContext());
  } finally {
    if (extPromptsObj && prevExtPrompts) {
      for (const k of Object.keys(extPromptsObj)) {
        delete extPromptsObj[k];
      }
      Object.assign(extPromptsObj, prevExtPrompts);
    }
    targetChar.chat = prevTargetCharChat;
    if (Array.isArray(liveChat) && savedLiveChat !== null) {
      liveChat.splice(0, liveChat.length, ...savedLiveChat);
    }
    native.updateChatMetadata(prevMetadata || {}, true);
    native.setCharacterName(prevName2);
    native.setCharacterId(prevChid);
  }
}

async function rollbackCrossChatMessages(ctx, { chatKey, chName, avatarUrl, fileName, generationId }) {
  const target = { chName, avatarUrl, fileName };
  await enqueueWrite(chatKey, async () => {
    try {
      const { header, messages, raw } = await fetchChatFile(target, { stCtx: ctx, cache: 'no-cache' });
      if (!Array.isArray(raw) || raw.length < 2) return;

      const endpoint = locateBranchEndpoint(messages, { taskId: generationId });
      if (!endpoint || !Array.isArray(endpoint.tailArray)) return;

      const arr = endpoint.tailArray;
      const aiIdx = arr.indexOf(endpoint.hit.msg);
      if (aiIdx === -1) return;
      arr.splice(aiIdx, 1);
      if (aiIdx - 1 >= 0 && arr[aiIdx - 1]?.is_user && arr[aiIdx - 1]?.extra?.__bgQueueGenId === generationId) {
        arr.splice(aiIdx - 1, 1);
      }

      await saveChatFile(target, { header, messages, force: false, cache: 'no-cache', stCtx: ctx, throwOnError: false });
    } catch (err) {
      console.warn(LOG, '跨聊天回滚占位失败:', err);
    }
  });
}

export async function launchCrossChatSendAfterTask(anchor, rawUserText, target) {
  const ctx = st.getContext();
  if (ctx.mainApi !== 'openai' || ctx.onlineStatus === 'no_connection') return null;
  if (ctx.groupId) return { deferred: true, reason: 'group' };
  if (st.isNativeBusy()) return { deferred: true, reason: 'native_busy' };

  const targetChid = Array.isArray(ctx.characters)
    ? ctx.characters.findIndex(c => c && c.avatar === target.avatarUrl)
    : -1;
  if (targetChid === -1) return null;

  let targetChar = ctx.characters[targetChid];
  if (targetChar?.shallow && typeof ctx.unshallowCharacter === 'function') {
    await ctx.unshallowCharacter(targetChid);
    targetChar = st.getContext().characters?.[targetChid];
  }
  if (!targetChar) return null;

  const cleanFileName = st.normalizeFileName(target.fileName);
  if (!cleanFileName) return null;

  let native;
  try {
    native = await st.loadNativeModules();
  } catch (err) {
    console.error(LOG, '加载 SillyTavern 原生模块失败:', err);
    return null;
  }

  const chatKey = st.makeChatKey(targetChar.avatar, cleanFileName);
  const startedAt = Date.now();
  const startedIso = new Date(startedAt).toISOString();
  const generationId = `bg_send_${ctx.uuidv4()}`;

  // 阶段 1：串行读写目标聊天文件，在准确分支末端追加用户消息与 AI 占位
  let fetchResult = null;
  await enqueueWrite(chatKey, async () => {
    if (st.computeCurrentChatKey() === chatKey) {
      fetchResult = { switchedBackToLive: true };
      return;
    }

    fetchResult = await mutateChatFileWithRetry(
      {
        chName: targetChar.name,
        fileName: cleanFileName,
        avatarUrl: targetChar.avatar,
      },
      ({ header, messages }) => {
        const endpoint = locateBranchEndpoint(messages, anchor || {});
        if (!endpoint) {
          return { skipSave: true, result: { notFound: true } };
        }

        const { userMsg, promptUserMsg } = buildOfflineUserMessage(ctx, native, rawUserText, {
          userName: target.name1 || ctx.name1,
          charName: targetChar.name,
          extraFields: { __bgQueueGenId: generationId },
        });
        const aiMsg = buildAiPlaceholder(ctx, targetChar, startedIso, generationId);
        endpoint.tailArray.push(userMsg, aiMsg);

        return {
          result: {
            targetMesId: endpoint.lineageMessages.length + 1,
            targetMetadata: header?.chat_metadata ? structuredClone(header.chat_metadata) : {},
            branchPromptChat: [...endpoint.lineageMessages.map(m => ({ ...m })), promptUserMsg],
          },
        };
      },
      { maxAttempts: 2, force: false, cache: 'no-cache', stCtx: ctx },
    );
  });

  if (fetchResult?.switchedBackToLive) {
    return { switchedBackToLive: true };
  }
  if (!fetchResult || fetchResult.notFound) {
    return null;
  }

  // 阶段 2：注册任务并通知状态
  const task = createAndRegisterTask({
    id: generationId,
    mode: 'send',
    genType: 'normal',
    chatKey,
    avatarUrl: targetChar.avatar,
    chName: targetChar.name,
    fileName: cleanFileName,
    targetMesId: fetchResult.targetMesId,
    swipeIndex: 0,
    startedAt,
    startedIso,
    userText: rawUserText,
  });

  // 阶段 3：在 serializePrep 临界区内纯内存切换上下文组装原生 Prompt
  let promptMessages = null;
  try {
    await serializePrep(async () => {
      const currentKey = st.computeCurrentChatKey();
      if (currentKey === chatKey) {
        const nowCtx = st.getContext();
        const liveChat = nowCtx.chat;
        const savedLive = liveChat.splice(0, liveChat.length, ...fetchResult.branchPromptChat);
        try {
          promptMessages = await buildNativePrompt(nowCtx, native, 'normal', rawUserText);
        } finally {
          if (st.computeCurrentChatKey() === chatKey && nowCtx.chat === liveChat) {
            liveChat.splice(0, liveChat.length, ...savedLive);
          }
        }
      } else {
        promptMessages = await withCrossChatMemoryContext(
          native,
          {
            targetChid,
            targetChar,
            targetFileName: cleanFileName,
            targetMetadata: fetchResult.targetMetadata,
            branchPromptChat: fetchResult.branchPromptChat,
            extensionPromptsSnapshot: target.extensionPromptsSnapshot || null,
          },
          swappedCtx =>
            buildNativePrompt(swappedCtx, native, 'normal', rawUserText, {
              crossChat: true,
              personaOverride: target.personaSnapshot || null,
            }),
        );
      }

      if (task.status === 'preparing') {
        task.status = 'streaming';
      }
    });
  } catch (err) {
    unregisterFailedTask(task);
    await rollbackCrossChatMessages(ctx, {
      chatKey,
      chName: targetChar.name,
      avatarUrl: targetChar.avatar,
      fileName: cleanFileName,
      generationId,
    });
    notifyState(chatKey);

    if (err?.deferred) {
      return { deferred: true, reason: err.reason };
    }
    console.error(LOG, '跨聊天真·后台续发启动失败:', err);
    bus.emit('bg:task:error', taskSummary(task, { error: String(err?.message || err) }));
    return null;
  }

  notifyState(chatKey);
  runNativeBackgroundRequest(task, native, 'normal', promptMessages);
  return { taskId: generationId, startedIso };
}
