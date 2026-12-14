/**
 * 后台生成任务共享原语与请求执行器：
 * - 任务对象创建、保活注册与摘要构造
 * - 离屏用户消息正则/宏清洗构建
 * - 流式/非流式响应消费、输出清洗与收尾落盘
 */

import { bus } from '../../core/bus.js';
import { st } from '../../core/st-bridge.js';
import { acquireKeepAlive, releaseKeepAlive } from '../../shared/keep-alive.js';
import { clearTaskTrack, findMessageByTaskId } from '../../shared/swipe-branch.js';
import {
  LOG,
  enqueueWrite,
  isPreppingPrompt,
  notifyState,
  recordRecentTask,
  tasks,
  whenPrepIdle,
} from './state.js';
import { clearTaskRenderTimer, scheduleStreamRender } from './render.js';
import { persistTaskResult } from './persist.js';

export function taskSummary(task, extra = {}) {
  return {
    id: task.id,
    mode: task.mode,
    chatKey: task.chatKey,
    chName: task.chName,
    fileName: task.fileName,
    targetMesId: task.targetMesId,
    swipeIndex: task.swipeIndex,
    startedIso: task.startedIso,
    finishedIso: task.finishedIso,
    status: task.status,
    ...extra,
  };
}

export function createAndRegisterTask({
  id,
  mode,
  genType,
  chatKey,
  avatarUrl,
  chName,
  fileName,
  targetMesId,
  swipeIndex = 0,
  startedAt,
  startedIso,
  userText = '',
}) {
  const task = {
    id,
    mode,
    genType,
    chatKey,
    avatarUrl,
    chName,
    fileName,
    targetMesId,
    swipeIndex,
    startedAt,
    startedIso,
    finishedIso: null,
    text: '',
    reasoning: '',
    reasoningSignature: null,
    reasoningStartedAt: null,
    reasoningFinishedAt: null,
    abortController: new AbortController(),
    status: 'preparing',
    lastRenderAt: 0,
    renderTimer: null,
    userText,
  };

  tasks.set(id, task);
  acquireKeepAlive(`bg:${id}`);
  notifyState(chatKey);
  bus.emit('bg:task:start', taskSummary(task));
  return task;
}

export function unregisterFailedTask(task) {
  tasks.delete(task.id);
  releaseKeepAlive(`bg:${task.id}`, { notify: false });
}

export function enqueueLiveChatSave(chatKey) {
  return enqueueWrite(chatKey, async () => {
    if (isPreppingPrompt()) {
      await whenPrepIdle();
    }
    if (st.computeCurrentChatKey() === chatKey) {
      await st.getContext().saveChat();
    }
  });
}

/**
 * 构造离屏用户消息对象，语义与原生 sendMessageAsUser 一致但不触碰当前视图 DOM。
 */
export function buildOfflineUserMessage(
  ctx,
  native,
  rawUserText,
  { userName = ctx.name1, charName = undefined, extraFields = null } = {},
) {
  let formattedUserText = rawUserText;
  try {
    formattedUserText = native.getRegexedString(formattedUserText, native.regex_placement.USER_INPUT, {});
  } catch (_) {
    // 忽略
  }
  if (ctx.powerUserSettings?.trim_spaces) {
    formattedUserText = formattedUserText.trim();
  }
  const { messageBias } = native.getBiasStrings(formattedUserText, 'normal');
  const substitutedText =
    typeof ctx.substituteParams === 'function'
      ? charName !== undefined
        ? ctx.substituteParams(formattedUserText, userName, charName)
        : ctx.substituteParams(formattedUserText)
      : formattedUserText;

  const baseExtra = messageBias ? { bias: messageBias } : {};
  const userMsg = {
    name: userName,
    is_user: true,
    is_system: false,
    send_date: ctx.humanizedDateTime(),
    mes: substitutedText,
    extra: extraFields ? { ...baseExtra, ...extraFields } : baseExtra,
  };
  const promptUserMsg = extraFields ? { ...userMsg, extra: { ...baseExtra } } : userMsg;
  return { userMsg, promptUserMsg };
}

export function cleanTaskOutput(
  native,
  text,
  reasoning,
  { displayIncompleteSentences = false, stoppingStrings = undefined } = {},
) {
  const cleanOpts = {
    getMessage: text,
    isImpersonate: false,
    isContinue: false,
    displayIncompleteSentences,
  };
  if (stoppingStrings !== undefined) {
    cleanOpts.stoppingStrings = stoppingStrings;
  }
  return {
    text: text ? native.cleanUpMessage(cleanOpts) : '',
    reasoning: reasoning ? native.getRegexedString(reasoning, native.regex_placement.REASONING) : '',
  };
}

export function runNativeBackgroundRequest(task, native, genType, promptMessages) {
  (async () => {
    if (task.status === 'stopped') {
      task.reasoning = '';
      task.reasoningSignature = null;
      try {
        await persistTaskResult(task, '', '', { wasStopped: true });
      } catch (_) {
        // 忽略落盘异常
      }
      task.status = 'stopped';
      recordRecentTask(task, 'stopped');
      bus.emit('bg:task:stopped', taskSummary(task));
      return;
    }

    const response = await native.sendOpenAIRequest(genType, promptMessages, task.abortController.signal);

    if (typeof response === 'function') {
      const stoppingStrings = native.getStoppingStrings(false, false, 'openai');
      task.formatStreamDisplay = () => {
        const cleaned = cleanTaskOutput(native, task.text, task.reasoning, {
          displayIncompleteSentences: true,
          stoppingStrings,
        });
        task.displayText = cleaned.text;
        task.displayReasoning = cleaned.reasoning;
      };

      for await (const chunk of response()) {
        if (task.status === 'stopped') break;
        let rawText = typeof chunk?.text === 'string' ? chunk.text : '';
        let rawReasoning = typeof chunk?.state?.reasoning === 'string' ? chunk.state.reasoning : '';

        if (chunk?.state?.signature) {
          task.reasoningSignature = chunk.state.signature;
        }

        if (!rawReasoning && rawText) {
          try {
            const parsed = native.parseReasoningFromString(rawText, { strict: false });
            if (parsed && parsed.reasoning) {
              rawReasoning = parsed.reasoning;
              rawText = parsed.content ?? '';
            }
          } catch (_) {
            // 忽略
          }
        }

        if (rawReasoning) {
          if (!task.reasoningStartedAt) {
            task.reasoningStartedAt = Date.now();
          }
          task.reasoning = rawReasoning;
        }
        if (task.reasoningStartedAt && !task.reasoningFinishedAt && rawText) {
          task.reasoningFinishedAt = Date.now();
        }

        task.text = rawText;
        scheduleStreamRender(task);
      }
    } else {
      const ctx = st.getContext();
      let rawText = ctx.extractMessageFromData(response) || '';
      let rawReasoning = native.extractReasoningFromData(response, { mainApi: 'openai' }) || '';
      const sig = native.extractReasoningSignatureFromData(response, { mainApi: 'openai' });
      if (sig) {
        task.reasoningSignature = sig;
      }
      if (!rawReasoning && rawText) {
        try {
          const parsed = native.parseReasoningFromString(rawText, { strict: true });
          if (parsed && parsed.reasoning) {
            rawReasoning = parsed.reasoning;
            rawText = parsed.content ?? '';
          }
        } catch (_) {
          // 忽略
        }
      }
      if (rawReasoning) {
        task.reasoningStartedAt = task.startedAt;
        task.reasoningFinishedAt = Date.now();
        task.reasoning = rawReasoning;
      }
      task.text = rawText;
    }

    clearTaskRenderTimer(task);
    const wasStopped = task.status === 'stopped';
    const { text: finalText, reasoning: finalReasoning } = cleanTaskOutput(native, task.text, task.reasoning);

    const persistRes = await persistTaskResult(task, finalText, finalReasoning, { wasStopped });
    const resolvedText = typeof persistRes?.finalText === 'string' ? persistRes.finalText : finalText;
    task.status = wasStopped ? 'stopped' : 'done';
    recordRecentTask(task, task.status, '', { wasVisible: persistRes?.wasVisible });
    bus.emit(
      wasStopped ? 'bg:task:stopped' : 'bg:task:done',
      taskSummary(task, {
        chars: resolvedText.length,
        text: resolvedText,
        wasVisible: Boolean(persistRes?.wasVisible),
        emittedRendered: Boolean(persistRes?.emittedRendered),
      }),
    );
    releaseKeepAlive(`bg:${task.id}`, {
      notify: !wasStopped,
      body: task.chName ? `「${task.chName}」回复已完成` : 'AI 回复已完成',
    });
  })()
    .catch(async err => {
      clearTaskRenderTimer(task);
      const wasStopped = task.status === 'stopped' || err?.name === 'AbortError';
      if (wasStopped) {
        const { text: cleanedPartial, reasoning: cleanedReasoning } = cleanTaskOutput(native, task.text, task.reasoning);
        if (!cleanedPartial) {
          task.reasoning = '';
          task.reasoningSignature = null;
        }
        try {
          await persistTaskResult(task, cleanedPartial, cleanedPartial ? cleanedReasoning : '', { wasStopped: true });
        } catch (_) {
          // 忽略落盘异常
        }
        task.status = 'stopped';
        recordRecentTask(task, 'stopped');
        bus.emit('bg:task:stopped', taskSummary(task));
        return;
      }
      task.reasoning = '';
      task.reasoningSignature = null;
      try {
        await persistTaskResult(task, '', '', { wasStopped: true });
      } catch (_) {
        if (st.computeCurrentChatKey() === task.chatKey) {
          const hit = findMessageByTaskId(st.getContext().chat, task.id);
          if (hit) {
            clearTaskTrack(hit.msg, hit.swipeIndex, task.id);
          }
        }
      }
      task.status = 'error';
      recordRecentTask(task, 'error', String(err?.message || err));
      bus.emit('bg:task:error', taskSummary(task, { error: String(err?.message || err) }));
      console.error(LOG, `任务 ${task.id} 失败:`, err);
      toastr.error(`「${task.chName}」后台生成出错：${err?.message || err}`, '后台生成');
    })
    .finally(() => {
      task.formatStreamDisplay = null;
      tasks.delete(task.id);
      releaseKeepAlive(`bg:${task.id}`, { notify: false });
      notifyState(task.chatKey);
    });
}
