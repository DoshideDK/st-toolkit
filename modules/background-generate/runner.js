import { bus } from '../../core/bus.js';
import { st } from '../../core/st-bridge.js';
import {
  PREFIX_GHOSTS_KEY,
  PREFIX_HIDDEN_KEY,
  SWIPE_ORIGIN_KEY,
  TASK_TRACK_KEY,
  clearTaskTrack,
  locateBranchEndpoint,
  savePrefixGhostsSnapshot,
  savePrefixHiddenSnapshot,
} from '../../shared/swipe-branch.js';
import {
  LOG,
  getActiveTasks,
  getActiveTasksForChat,
  isLiveBranchBusy,
  isPreppingPrompt,
  notifyState,
  runtime,
  serializePrep,
  tasks,
  whenPrepIdle,
} from './state.js';
import { buildNativePrompt } from './prompt.js';
import { buildAiPlaceholder, clearTaskRenderTimer, rerenderMessageInPlace } from './render.js';
import {
  buildOfflineUserMessage,
  createAndRegisterTask,
  enqueueLiveChatSave,
  runNativeBackgroundRequest,
  taskSummary,
  unregisterFailedTask,
} from './task-helpers.js';
import { launchCrossChatSendAfterTask, withCrossChatMemoryContext } from './cross-chat.js';

export { withCrossChatMemoryContext };

export function stopTaskById(generationId) {
  const task = tasks.get(generationId);
  if (!task) return;
  task.status = 'stopped';
  clearTaskRenderTimer(task);
  if (task.streamingProcessor) {
    task.streamingProcessor.isStopped = true;
    task.streamingProcessor.isFinished = true;
  }
  try {
    task.abortController?.abort('用户中止后台生成');
  } catch (err) {
    console.warn(LOG, '中止任务失败:', err);
  }
  notifyState(task.chatKey);
}

export function stopTasksForChat(chatKey) {
  for (const task of getActiveTasksForChat(chatKey)) {
    stopTaskById(task.id);
  }
}

export function stopAllTasks() {
  for (const task of getActiveTasks()) {
    stopTaskById(task.id);
  }
}

export function getInterceptableLastSwipeMesId() {
  if (!st.isSingleCharChatReady() || st.isPopupOpen() || st.isNativeBusy()) return -1;
  const ctx = st.getContext();
  if (!Array.isArray(ctx.chat) || ctx.chat.length === 0) return -1;
  const mesId = ctx.chat.length - 1;
  const msg = ctx.chat[mesId];
  if (!msg || msg.is_user || msg.is_system) return -1;
  if (mesId === 0 && !ctx.chatMetadata?.tainted) return -1;

  const swipesLen = Array.isArray(msg.swipes) && msg.swipes.length > 0 ? msg.swipes.length : 1;
  const curSwipeId = typeof msg.swipe_id === 'number' ? msg.swipe_id : 0;
  if (curSwipeId < swipesLen - 1) return -1;
  return mesId;
}

/**
 * 统一后台生成引擎：
 * - mode: 'send' | 'regenerate' | 'swipe'
 * - swipe 模式支持传入指定 mesId，非末层在组装 prompt 时临时截断后续楼层并在 finally 中原样还原。
 */
export async function startBackgroundTask({
  mode,
  userText = '',
  mesId = -1,
  allowNonLastSwipe = false,
  skipUserMessage = false,
}) {
  if (isPreppingPrompt()) {
    await whenPrepIdle();
  }
  await runtime.getService?.('global-swipe')?.flushPendingSave?.();
  if (!st.isSingleCharChatReady()) return null;

  let native;
  try {
    native = await st.loadNativeModules();
  } catch (err) {
    console.error(LOG, '加载 SillyTavern 原生模块失败:', err);
    toastr.error(`后台生成初始化失败：${err?.message || err}`, '后台生成');
    return null;
  }

  const ctx = st.getContext();
  const ch = ctx.characters[ctx.characterId];
  const fileName = st.getCurrentChatFileName(ctx);
  if (!fileName) {
    if (mode === 'send') {
      toastr.warning('当前聊天尚未初始化文件，无法后台发送', '后台生成');
    }
    return null;
  }

  const chatKey = st.makeChatKey(ch.avatar, fileName);
  const chatArr = ctx.chat;
  if (!Array.isArray(chatArr)) return null;

  if (mode === 'regenerate') {
    if (isLiveBranchBusy(chatKey) || st.isNativeBusy() || runtime.isSendStarting) return null;
    const lastIdx = chatArr.length - 1;
    const lastMsg = lastIdx >= 0 ? chatArr[lastIdx] : null;
    if (lastMsg && !lastMsg.is_user && $(`.mes[mesid="${lastIdx}"] .mes_edit_done:visible`).length > 0) {
      toastr.warning('请先完成消息编辑再重新生成。', '后台生成');
      return null;
    }
    if (!lastMsg || lastMsg.is_user || lastMsg.is_system) {
      mode = 'send';
      userText = '';
    } else {
      mesId = lastIdx;
    }
  } else if (mode === 'swipe') {
    if (allowNonLastSwipe && Number.isInteger(mesId) && mesId >= 0 && mesId < chatArr.length) {
      const targetMsg = chatArr[mesId];
      if (!targetMsg || targetMsg.is_user || targetMsg.extra?.isSmallSys) return null;
      if (mesId === 0 && !ctx.chatMetadata?.tainted) return null;
    } else {
      const latestMesId = getInterceptableLastSwipeMesId();
      if (latestMesId === -1) return null;
      mesId = latestMesId;
    }
  }

  const genType = mode === 'swipe' ? 'swipe' : mode === 'regenerate' ? 'regenerate' : 'normal';
  const rawUserText = mode === 'send' && !skipUserMessage ? String(userText ?? '') : '';
  const hasUserText = mode === 'send' && !skipUserMessage && Boolean(rawUserText.trim());
  const startedAt = Date.now();
  const startedIso = new Date(startedAt).toISOString();
  const generationId = `bg_${mode}_${ctx.uuidv4()}`;
  const $ta = $('#send_textarea');

  let targetMesId = -1;
  let swipeIndex = 0;
  let prevRegenSnapshot = null;

  // 阶段 1：写入用户消息与 AI 占位楼层 / 替换当前空闲 Swipe 槽位 / 新建 Swipe 槽位
  if (mode === 'send') {
    if (runtime.isSendStarting) return null;
    runtime.isSendStarting = true;

    try {
      if (!skipUserMessage) {
        const sendIfEmpty = String(ctx.chatCompletionSettings?.send_if_empty ?? '').trim();
        const { messageBias } = native.getBiasStrings(rawUserText, 'normal');

        if (hasUserText) {
          $ta.val('');
          $ta[0]?.dispatchEvent(new Event('input', { bubbles: true }));
          await native.sendMessageAsUser(rawUserText, messageBias);
        } else if (sendIfEmpty) {
          await native.sendMessageAsUser(sendIfEmpty, messageBias);
        }
      }

      if (st.computeCurrentChatKey() !== chatKey) {
        return null;
      }

      const aiMsg = buildAiPlaceholder(ctx, ch, startedIso, generationId);
      chatArr.push(aiMsg);
      targetMesId = chatArr.length - 1;
      swipeIndex = 0;
      ctx.addOneMessage(aiMsg, { forceId: targetMesId, scroll: true });
      st.refreshSwipeUI(ctx, targetMesId);
      ctx.scrollChatToBottom?.();
    } catch (err) {
      console.error(LOG, '发送用户消息失败:', err);
      toastr.error(`发送失败：${err?.message || err}`, '后台生成');
      return null;
    } finally {
      runtime.isSendStarting = false;
    }
  } else if (mode === 'regenerate') {
    const msg = chatArr[mesId];
    if (!msg || msg.is_user || msg.is_system) return null;
    st.ensureMessageSwipesInitialized(msg);

    const curSwipeId = typeof msg.swipe_id === 'number' ? msg.swipe_id : 0;
    const existingTaskId = msg.swipe_info?.[curSwipeId]?.[TASK_TRACK_KEY];
    if (existingTaskId && tasks.has(existingTaskId)) {
      return null;
    }

    prevRegenSnapshot = {
      swipeId: curSwipeId,
      text: msg.swipes[curSwipeId],
      swipeInfo: structuredClone(msg.swipe_info[curSwipeId] || {}),
      send_date: msg.send_date,
      gen_started: msg.gen_started,
      gen_finished: msg.gen_finished,
      extra: structuredClone(msg.extra || {}),
    };

    const sendDate = ctx.humanizedDateTime();
    const freshExtra = {
      api: ctx.mainApi,
      model: ctx.getChatCompletionModel?.() || '',
    };

    msg.swipes[curSwipeId] = '...';
    msg.swipe_info[curSwipeId] = {
      send_date: sendDate,
      gen_started: startedIso,
      gen_finished: null,
      [TASK_TRACK_KEY]: generationId,
      [SWIPE_ORIGIN_KEY]: generationId,
      extra: structuredClone(freshExtra),
    };
    msg.swipe_id = curSwipeId;
    msg.mes = '...';
    msg.send_date = sendDate;
    msg.gen_started = startedIso;
    msg.gen_finished = null;
    msg.extra = freshExtra;

    targetMesId = mesId;
    swipeIndex = curSwipeId;
    rerenderMessageInPlace(ctx, targetMesId, msg, { scroll: true });
  } else if (mode === 'swipe') {
    const msg = chatArr[mesId];
    if (!msg || msg.is_user || msg.extra?.isSmallSys) return null;
    st.ensureMessageSwipesInitialized(msg);

    const prevSwipeId = typeof msg.swipe_id === 'number' ? msg.swipe_id : 0;
    const prevInfo = msg.swipe_info[prevSwipeId] || (msg.swipe_info[prevSwipeId] = { extra: {} });
    if (!Array.isArray(prevInfo[PREFIX_HIDDEN_KEY])) {
      savePrefixHiddenSnapshot(chatArr, mesId, prevInfo);
    }
    if (!prevInfo[PREFIX_GHOSTS_KEY] || typeof prevInfo[PREFIX_GHOSTS_KEY] !== 'object') {
      savePrefixGhostsSnapshot(chatArr, mesId, prevInfo);
    }

    const newSwipeIndex = msg.swipes.length;
    const sendDate = ctx.humanizedDateTime();
    const freshExtra = {
      api: ctx.mainApi,
      model: ctx.getChatCompletionModel?.() || '',
    };
    msg.swipes.push('...');
    msg.swipe_info.push({
      send_date: sendDate,
      gen_started: startedIso,
      gen_finished: null,
      [TASK_TRACK_KEY]: generationId,
      [SWIPE_ORIGIN_KEY]: generationId,
      extra: structuredClone(freshExtra),
    });
    msg.swipe_id = newSwipeIndex;
    msg.mes = '...';
    msg.gen_started = startedIso;
    msg.gen_finished = null;
    msg.extra = freshExtra;

    targetMesId = mesId;
    swipeIndex = newSwipeIndex;
    rerenderMessageInPlace(ctx, targetMesId, msg, { scroll: false });
  }

  // 阶段 2：同步注册任务并通知状态
  const task = createAndRegisterTask({
    id: generationId,
    mode,
    genType,
    chatKey,
    avatarUrl: ch.avatar,
    chName: ch.name,
    fileName,
    targetMesId,
    swipeIndex,
    startedAt,
    startedIso,
    userText: hasUserText ? rawUserText : '',
  });

  // 阶段 3：串行组装原生 Prompt
  let promptMessages = null;
  try {
    await serializePrep(async () => {
      const nowCtx = st.getContext();
      const liveChat = nowCtx.chat;

      if (
        st.computeCurrentChatKey() !== chatKey ||
        !Array.isArray(liveChat) ||
        targetMesId < 0 ||
        targetMesId >= liveChat.length
      ) {
        throw new Error('聊天已切换或楼层变化，取消本次生成');
      }

      const splicedTail = liveChat.splice(targetMesId);
      try {
        promptMessages = await buildNativePrompt(nowCtx, native, genType, rawUserText);
      } finally {
        if (st.computeCurrentChatKey() === chatKey && nowCtx.chat === liveChat && splicedTail.length > 0) {
          liveChat.push(...splicedTail);
        }
      }

      if (task.status === 'preparing') {
        task.status = 'streaming';
      }
    });
  } catch (err) {
    console.error(LOG, `后台 ${mode} 启动失败:`, err);
    unregisterFailedTask(task);
    if (mode === 'swipe' && st.computeCurrentChatKey() === chatKey) {
      const curMsg = st.getContext().chat?.[targetMesId];
      if (curMsg && Array.isArray(curMsg.swipes) && curMsg.swipes.length > 1 && curMsg.swipes[swipeIndex] === '...') {
        curMsg.swipes.splice(swipeIndex, 1);
        if (Array.isArray(curMsg.swipe_info)) curMsg.swipe_info.splice(swipeIndex, 1);
        curMsg.swipe_id = Math.min(curMsg.swipe_id, curMsg.swipes.length - 1);
        curMsg.mes = curMsg.swipes[curMsg.swipe_id] ?? '';
        rerenderMessageInPlace(st.getContext(), targetMesId, curMsg, { scroll: false });
      }
    } else if (mode === 'regenerate' && prevRegenSnapshot && st.computeCurrentChatKey() === chatKey) {
      const curMsg = st.getContext().chat?.[targetMesId];
      const snap = prevRegenSnapshot;
      if (
        curMsg &&
        Array.isArray(curMsg.swipes) &&
        curMsg.swipe_info?.[snap.swipeId]?.[TASK_TRACK_KEY] === generationId
      ) {
        curMsg.swipes[snap.swipeId] = snap.text;
        curMsg.swipe_info[snap.swipeId] = snap.swipeInfo;
        if (curMsg.swipe_id === snap.swipeId) {
          curMsg.mes = snap.text ?? '';
          curMsg.send_date = snap.send_date;
          curMsg.gen_started = snap.gen_started;
          curMsg.gen_finished = snap.gen_finished;
          curMsg.extra = snap.extra;
          rerenderMessageInPlace(st.getContext(), targetMesId, curMsg, { scroll: false });
        }
      }
    } else if (mode === 'send' && st.computeCurrentChatKey() === chatKey) {
      const curMsg = st.getContext().chat?.[targetMesId];
      if (curMsg && curMsg.swipe_info?.[swipeIndex]?.[TASK_TRACK_KEY] === generationId) {
        curMsg.mes = '';
        if (Array.isArray(curMsg.swipes)) curMsg.swipes[swipeIndex] = '';
        clearTaskTrack(curMsg, swipeIndex, generationId);
        rerenderMessageInPlace(st.getContext(), targetMesId, curMsg, { scroll: false });
      }
    }
    notifyState(chatKey);
    bus.emit('bg:task:error', taskSummary(task, { error: String(err?.message || err) }));
    toastr.error(`后台生成启动失败：${err?.message || err}`, '后台生成');
    return null;
  }

  notifyState(chatKey);

  // 阶段 4：异步落盘占位，并发起原生 OpenAI 后台请求
  enqueueLiveChatSave(chatKey);
  runNativeBackgroundRequest(task, native, genType, promptMessages);
  return generationId;
}

export function launchBackgroundSend(userText, { skipUserMessage = false } = {}) {
  return startBackgroundTask({ mode: 'send', userText, skipUserMessage });
}

export function launchBackgroundSwipe(mesId, { allowNonLastSwipe = false } = {}) {
  return startBackgroundTask({ mode: 'swipe', mesId, allowNonLastSwipe });
}

export function launchBackgroundRegenerate() {
  return startBackgroundTask({ mode: 'regenerate' });
}

/**
 * 沿指定前置任务所在的会话树分支末端静默追加用户消息并继续后台生成。
 */
export async function launchBackgroundSendAfterTask(anchor, userText, target = null) {
  const rawUserText = String(userText ?? '');
  if (!rawUserText.trim()) return null;

  if (isPreppingPrompt()) {
    await whenPrepIdle();
  }

  // 跨聊天真·后台分支：当前聊天与目标聊天不一致时，不切 UI 直接走内存上下文切换
  if (target && target.chatKey && st.computeCurrentChatKey() !== target.chatKey) {
    const crossRes = await launchCrossChatSendAfterTask(anchor, rawUserText, target);
    if (!crossRes?.switchedBackToLive) {
      return crossRes;
    }
  }

  if (!st.isSingleCharChatReady()) return null;

  const ctx = st.getContext();
  const ch = ctx.characters[ctx.characterId];
  const fileName = st.getCurrentChatFileName(ctx);
  if (!fileName || !Array.isArray(ctx.chat)) return null;

  const endpoint = locateBranchEndpoint(ctx.chat, anchor || {});
  if (!endpoint) return null;

  // 情况 1：目标分支正是当前可见分支末端 -> 直接走标准后台发送
  if (endpoint.isLiveEndpoint) {
    const taskId = await startBackgroundTask({ mode: 'send', userText: rawUserText });
    if (!taskId) return null;
    const t = tasks.get(taskId);
    return { taskId, startedIso: t?.startedIso || new Date().toISOString() };
  }

  // 情况 2：目标分支位于隐藏分支 / 非当前激活 Swipe -> 全静默向目标分支末端追加并后台生成
  let native;
  try {
    native = await st.loadNativeModules();
  } catch (err) {
    console.error(LOG, '加载 SillyTavern 原生模块失败:', err);
    return null;
  }

  const chatKey = st.makeChatKey(ch.avatar, fileName);
  const startedAt = Date.now();
  const startedIso = new Date(startedAt).toISOString();
  const generationId = `bg_send_${ctx.uuidv4()}`;

  const { userMsg } = buildOfflineUserMessage(ctx, native, rawUserText);
  const aiMsg = buildAiPlaceholder(ctx, ch, startedIso, generationId);
  const targetMesId = endpoint.lineageMessages.length + 1;
  endpoint.tailArray.push(userMsg, aiMsg);

  const task = createAndRegisterTask({
    id: generationId,
    mode: 'send',
    genType: 'normal',
    chatKey,
    avatarUrl: ch.avatar,
    chName: ch.name,
    fileName,
    targetMesId,
    swipeIndex: 0,
    startedAt,
    startedIso,
    userText: rawUserText,
  });

  let promptMessages = null;
  try {
    await serializePrep(async () => {
      const nowCtx = st.getContext();
      const liveChat = nowCtx.chat;
      if (st.computeCurrentChatKey() !== chatKey || !Array.isArray(liveChat)) {
        throw new Error('聊天已切换，取消后台队列续发');
      }

      const branchPromptChat = [...endpoint.lineageMessages, userMsg];
      const savedLive = liveChat.splice(0, liveChat.length, ...branchPromptChat);
      try {
        promptMessages = await buildNativePrompt(nowCtx, native, 'normal', rawUserText);
      } finally {
        if (st.computeCurrentChatKey() === chatKey && nowCtx.chat === liveChat) {
          liveChat.splice(0, liveChat.length, ...savedLive);
        }
      }

      if (task.status === 'preparing') {
        task.status = 'streaming';
      }
    });
  } catch (err) {
    console.error(LOG, '隐藏分支后台续发启动失败:', err);
    unregisterFailedTask(task);
    const aiIdx = endpoint.tailArray.indexOf(aiMsg);
    if (aiIdx !== -1) endpoint.tailArray.splice(aiIdx, 1);
    const userIdx = endpoint.tailArray.indexOf(userMsg);
    if (userIdx !== -1) endpoint.tailArray.splice(userIdx, 1);
    notifyState(chatKey);
    bus.emit('bg:task:error', taskSummary(task, { error: String(err?.message || err) }));
    return null;
  }

  notifyState(chatKey);
  enqueueLiveChatSave(chatKey);
  runNativeBackgroundRequest(task, native, 'normal', promptMessages);
  return { taskId: generationId, startedIso };
}
