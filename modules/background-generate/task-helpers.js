/**
 * 后台生成任务共享原语与请求执行器：
 * - 任务对象创建、保活注册与摘要构造
 * - 离屏用户消息正则/宏清洗构建
 * - 流式/非流式响应消费、输出清洗与收尾落盘
 */

import { bus } from '../../core/bus.js';
import { st } from '../../core/st-bridge.js';
import { runWithBgLifecycleEvent } from '../../shared/generation.js';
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
import { clearTaskRenderTimer, isTaskVisibleInDom, scheduleStreamRender } from './render.js';
import { persistTaskResult } from './persist.js';
import {
  createBackgroundStreamingProcessor,
  invokeOpenAIRequestWithHandshake,
  isChatCompletionStreamingEnabled,
} from './stream-bridge.js';
import { handleToolCallTurn } from './tool-loop.js';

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
    streamingProcessor: null,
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

async function emitBackgroundGenerationEnded() {
  const ctx = st.getContext();
  const endedEvent = ctx?.eventTypes?.GENERATION_ENDED || ctx?.event_types?.GENERATION_ENDED;
  if (!endedEvent || typeof ctx?.eventSource?.emit !== 'function') return;
  try {
    await runWithBgLifecycleEvent(() => ctx.eventSource.emit(endedEvent, Array.isArray(ctx.chat) ? ctx.chat.length : 0));
  } catch (_) {
    // 忽略扩展回调异常
  }
}

export function runNativeBackgroundRequest(task, native, genType, promptMessages) {
  return (async () => {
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
      await emitBackgroundGenerationEnded();
      return;
    }

    let currentGenType = genType;
    let currentPromptMessages = promptMessages;
    let depth = 0;
    let persistRes = null;
    let finalText = '';
    let finalReasoning = '';
    let wasStopped = false;

    while (true) {
      const ctx = st.getContext();
      const useStreamingFacade = isChatCompletionStreamingEnabled(ctx);
      let hasStructuredReasoning = false;
      const stoppingStrings = useStreamingFacade ? native.getStoppingStrings?.(false, false, 'openai') : undefined;

      const buildProcessor = () =>
        createBackgroundStreamingProcessor(task, currentGenType, {
          onChunk: async (chunk, activeProc) => {
            let rawText = typeof chunk?.text === 'string' ? chunk.text : '';
            let rawReasoning = typeof chunk?.state?.reasoning === 'string' ? chunk.state.reasoning : '';

            if (rawReasoning) {
              hasStructuredReasoning = true;
            }
            if (chunk?.state?.signature) {
              task.reasoningSignature = chunk.state.signature;
            }

            if (!rawReasoning && !hasStructuredReasoning && rawText) {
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
              activeProc.reasoningHandler.updateReasoning(activeProc.messageId, rawReasoning);
            }
            if (task.reasoningStartedAt && !task.reasoningFinishedAt && rawText) {
              task.reasoningFinishedAt = Date.now();
            }

            task.text = rawText;
            activeProc.result = rawText;

            const curCtx = st.getContext();
            const streamEvent =
              curCtx?.eventTypes?.STREAM_TOKEN_RECEIVED || curCtx?.event_types?.STREAM_TOKEN_RECEIVED;
            if (streamEvent && isTaskVisibleInDom(task)) {
              try {
                await curCtx.eventSource?.emit?.(streamEvent, rawText);
              } catch (_) {
                // 忽略扩展回调异常
              }
            }

            scheduleStreamRender(task);
          },
        });

      const proc = useStreamingFacade ? buildProcessor() : null;
      const response = await invokeOpenAIRequestWithHandshake(
        ctx,
        native,
        currentGenType,
        currentPromptMessages,
        task.abortController.signal,
        proc,
      );

      let toolPayload = null;

      if (typeof response === 'function') {
        const activeProc = proc || buildProcessor();
        activeProc.generator = response;
        task.streamingProcessor = activeProc;

        const streamStoppingStrings = stoppingStrings ?? native.getStoppingStrings?.(false, false, 'openai');
        task.formatStreamDisplay = () => {
          const cleaned = cleanTaskOutput(native, task.text, task.reasoning, {
            displayIncompleteSentences: true,
            stoppingStrings: streamStoppingStrings,
          });
          task.displayText = cleaned.text;
          task.displayReasoning = cleaned.reasoning;
        };

        const generatedResult = await activeProc.generate();
        if (typeof generatedResult === 'string' && generatedResult !== activeProc._baseFinalResult) {
          task.text = generatedResult;
          activeProc.result = generatedResult;
        }
        toolPayload = activeProc.toolCalls;
      } else {
        // 非流式返回严格不保留 streamingProcessor 标记，确保非流式 MESSAGE_RECEIVED 预处理钩子照常执行
        task.streamingProcessor = null;
        const nowCtx = st.getContext();
        let rawText = nowCtx.extractMessageFromData(response) || '';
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
        toolPayload = response;
      }

      clearTaskRenderTimer(task);
      wasStopped = task.status === 'stopped' || Boolean(task.streamingProcessor?.isStopped);
      const cleanedTurn = cleanTaskOutput(native, task.text, task.reasoning);
      finalText = cleanedTurn.text;
      finalReasoning = cleanedTurn.reasoning;

      if (!wasStopped) {
        const toolTurn = await handleToolCallTurn({
          task,
          native,
          currentGenType,
          depth,
          toolPayload,
          turnText: finalText,
          turnReasoning: finalReasoning,
          currentPromptMessages,
          persistOfflineFallback: (txt, rsn) => persistTaskResult(task, txt, rsn, { wasStopped: false }),
        });

        if (toolTurn.handled) {
          if (toolTurn.done) {
            persistRes = toolTurn.persistRes;
            break;
          }
          // 常规工具调用续轮：重置本轮流式状态并进入下一轮生成
          task.text = '';
          task.reasoning = '';
          task.reasoningSignature = null;
          task.reasoningStartedAt = null;
          task.reasoningFinishedAt = null;
          task.displayText = undefined;
          task.displayReasoning = undefined;
          task.streamingProcessor = null;
          task.formatStreamDisplay = null;
          currentGenType = 'normal';
          currentPromptMessages = toolTurn.nextPromptMessages;
          depth += 1;
          continue;
        }
      }

      persistRes = await persistTaskResult(task, finalText, finalReasoning, { wasStopped });
      break;
    }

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
    await emitBackgroundGenerationEnded();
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
        await emitBackgroundGenerationEnded();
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
      await emitBackgroundGenerationEnded();
      console.error(LOG, `任务 ${task.id} 失败:`, err);
      toastr.error(`「${task.chName}」后台生成出错：${err?.message || err}`, '后台生成');
    })
    .finally(() => {
      task.formatStreamDisplay = null;
      task.streamingProcessor = null;
      tasks.delete(task.id);
      releaseKeepAlive(`bg:${task.id}`, { notify: false });
      notifyState(task.chatKey);
    });
}
