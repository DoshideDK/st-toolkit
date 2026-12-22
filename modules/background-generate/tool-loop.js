/**
 * 后台生成原生 ToolManager 工具调用闭环与多轮递归引擎：
 * - 对齐 SillyTavern 原生 Generate() 的工具检测、执行、stealth 终止、tool_invocations 落盘与递归续轮；
 * - 支持当前可见分支、同聊天隐藏分支与已切离聊天的离线合并写回；
 * - 不硬编码任何第三方预设或工具名，完全遵循 SillyTavern ToolManager 公开契约。
 */

import { st } from '../../core/st-bridge.js';
import { mutateChatFileWithRetry } from '../../shared/chat-api.js';
import { clearTaskTrack, findMessageByTaskId, locateBranchEndpoint } from '../../shared/swipe-branch.js';
import { buildNativePrompt } from './prompt.js';
import { buildAiPlaceholder, renderLiveTaskDom, writeTaskResultToMessage } from './render.js';
import { LOG, enqueueWrite, isPreppingPrompt, serializePrep, whenPrepIdle } from './state.js';
import { withProjectedStreamingProcessor } from './stream-bridge.js';

function tryParseJsonDisplay(value) {
  if (typeof value !== 'string') return value;
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
}

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

/**
 * 构造与 SillyTavern ToolManager 一致的折叠展示 HTML。
 */
export function formatToolInvocationMessage(invocations) {
  const data = structuredClone(Array.isArray(invocations) ? invocations : []);
  const counts = {};
  for (const item of data) {
    item.parameters = tryParseJsonDisplay(item.parameters);
    item.result = tryParseJsonDisplay(item.result);
    const label = item.displayName || item.name || 'tool';
    counts[label] = (counts[label] || 0) + 1;
  }
  const grouped = Object.entries(counts)
    .map(([name, count]) => (count > 1 ? `${name} (${count})` : name))
    .join(', ');

  if (typeof document !== 'undefined' && typeof document.createElement === 'function') {
    const details = document.createElement('details');
    const summary = document.createElement('summary');
    const pre = document.createElement('pre');
    const code = document.createElement('code');
    code.classList.add('language-json');
    code.textContent = JSON.stringify(data, null, 2);
    summary.textContent = `Tool calls: ${grouped}`;
    pre.append(code);
    details.append(summary, pre);
    return details.outerHTML;
  }

  return `<details><summary>Tool calls: ${escapeHtml(grouped)}</summary><pre><code class="language-json">${escapeHtml(
    JSON.stringify(data, null, 2),
  )}</code></pre></details>`;
}

/**
 * 构造与 ToolManager.saveFunctionToolInvocations 一致的系统消息结构。
 */
export function buildToolInvocationSystemMessage(ctx, invocations) {
  return {
    name: ctx?.systemUserName || 'SillyTavern System',
    force_avatar: ctx?.system_avatar || 'img/five.png',
    is_system: true,
    is_user: false,
    mes: formatToolInvocationMessage(invocations),
    extra: {
      isSmallSys: true,
      tool_invocations: structuredClone(invocations),
      api: ctx?.mainApi || 'openai',
      model: ctx?.getChatCompletionModel?.() || '',
    },
  };
}

/**
 * 兜底：无法重装原生 Prompt（例如已切到其他聊天/群聊）时，直接按 OpenAI 规范追加 assistant.tool_calls 与 tool 结果消息。
 */
export function appendToolInvocationsToPromptMessages(promptMessages, invocations, intermediaryText = '') {
  const next = Array.isArray(promptMessages) ? [...promptMessages] : [];
  if (intermediaryText) {
    next.push({ role: 'assistant', content: intermediaryText });
  }
  const toolCalls = invocations.map(inv => ({
    id: inv.id,
    type: 'function',
    function: {
      name: inv.name,
      arguments: typeof inv.parameters === 'string' ? inv.parameters : JSON.stringify(inv.parameters ?? {}),
    },
    ...(inv.signature ? { signature: inv.signature } : {}),
  }));
  next.push({
    role: 'assistant',
    content: '',
    tool_calls: toolCalls,
  });
  for (const inv of invocations) {
    next.push({
      role: 'tool',
      tool_call_id: inv.id,
      name: inv.name,
      content: typeof inv.result === 'string' ? inv.result : JSON.stringify(inv.result ?? ''),
    });
  }
  return next;
}

/**
 * 判断本轮响应是否携带可执行的 SillyTavern Function Tool 调用，若存在则执行完整闭环。
 * 返回：
 * - `{ handled: false }`：无待执行工具调用，按普通文本流程落盘；
 * - `{ handled: true, done: true, persistRes }`：stealth 工具或空错误收尾，本任务直接结束；
 * - `{ handled: true, done: false, nextPromptMessages }`：已保存 tool_invocations 并准备新占位，进入下一递归轮次。
 */
export async function handleToolCallTurn({
  task,
  native,
  currentGenType,
  depth,
  toolPayload,
  turnText,
  turnReasoning,
  currentPromptMessages,
  persistOfflineFallback,
}) {
  const ctx = st.getContext();
  const ToolManager = ctx?.ToolManager;
  if (!ToolManager) {
    return { handled: false };
  }

  const recurseLimit = Number.isFinite(Number(ToolManager.RECURSE_LIMIT)) ? Number(ToolManager.RECURSE_LIMIT) : 5;
  const canPerform =
    typeof ToolManager.canPerformToolCalls === 'function'
      ? Boolean(ToolManager.canPerformToolCalls(currentGenType))
      : Boolean(ToolManager.isToolCallingSupported?.());

  if (!canPerform || depth >= recurseLimit) {
    return { handled: false };
  }

  const hasToolCalls = typeof ToolManager.hasToolCalls === 'function' && Boolean(ToolManager.hasToolCalls(toolPayload));
  if (!hasToolCalls) {
    return { handled: false };
  }

  const hasIntermediaryContent = Boolean((turnText && turnText !== '...') || turnReasoning);
  const shouldDeletePlaceholder = currentGenType !== 'swipe' && !hasIntermediaryContent;

  let removedLivePlaceholder = false;
  let isLiveAtCallStart = false;
  let finalizedIntermediary = false;

  // 阶段 1：调用工具前先按原生语义处理当前占位（单 swipe 空占位先删除，避免干扰 stealth 工具写入；含中间文本则先定稿）
  if (st.computeCurrentChatKey() === task.chatKey && Array.isArray(ctx.chat)) {
    const hit = findMessageByTaskId(ctx.chat, task.id);
    isLiveAtCallStart = Boolean(
      hit?.isLive && hit.mesId === ctx.chat.length - 1 && hit.msg?.swipe_id === hit.swipeIndex,
    );

    if (isLiveAtCallStart) {
      const msg = hit.msg;
      const singleSwipe = !Array.isArray(msg.swipes) || msg.swipes.length <= 1;

      if (shouldDeletePlaceholder && singleSwipe) {
        if (typeof ctx.deleteLastMessage === 'function') {
          await ctx.deleteLastMessage();
        } else {
          ctx.chat.pop();
        }
        removedLivePlaceholder = true;
      } else if (!shouldDeletePlaceholder) {
        task.text = turnText;
        task.reasoning = turnReasoning;
        const intermediaryFinishedIso = new Date().toISOString();
        writeTaskResultToMessage(msg, hit.swipeIndex, task, {
          isFinal: true,
          finishedIso: intermediaryFinishedIso,
        });
        renderLiveTaskDom(ctx, hit.mesId, msg, hit.swipeIndex, task, {
          isFinal: true,
          displayText: msg.mes,
        });
        try {
          await withProjectedStreamingProcessor(task.streamingProcessor, async () => {
            await ctx.eventSource?.emit?.(ctx.eventTypes?.MESSAGE_RECEIVED, hit.mesId, currentGenType);
          });
        } catch (_) {
          // 忽略扩展回调异常
        }
        try {
          await ctx.eventSource?.emit?.(ctx.eventTypes?.CHARACTER_MESSAGE_RENDERED, hit.mesId, currentGenType);
        } catch (_) {
          // 忽略扩展回调异常
        }
        finalizedIntermediary = true;
      }
    }
  }

  // 阶段 2：执行工具调用
  const invocationResult =
    (await ToolManager.invokeFunctionTools?.(toolPayload, {
      reasoningText: turnReasoning || null,
    })) || {};
  const invocations = Array.isArray(invocationResult.invocations) ? invocationResult.invocations : [];
  const errors = Array.isArray(invocationResult.errors) ? invocationResult.errors : [];
  const stealthCalls = Array.isArray(invocationResult.stealthCalls) ? invocationResult.stealthCalls : [];
  const shouldStopGeneration = (!invocations.length && shouldDeletePlaceholder) || stealthCalls.length > 0;

  // 阶段 3：stealth 工具或无有效调用且空占位 -> 直接收尾结束
  if (shouldStopGeneration) {
    if (errors.length > 0) {
      try {
        ToolManager.showToolCallError?.(errors);
      } catch (_) {
        // 忽略提示异常
      }
    }

    const finishedIso = new Date().toISOString();
    task.finishedIso = finishedIso;
    let finalResolvedText = hasIntermediaryContent ? turnText : '';
    let wasVisible = isLiveAtCallStart;
    const emittedRendered = finalizedIntermediary;

    await enqueueWrite(task.chatKey, async () => {
      if (isPreppingPrompt()) {
        await whenPrepIdle();
      }
      const nowCtx = st.getContext();
      if (st.computeCurrentChatKey() === task.chatKey && Array.isArray(nowCtx.chat)) {
        if (removedLivePlaceholder) {
          const latest = nowCtx.chat[nowCtx.chat.length - 1];
          if (latest && !latest.is_user && !latest.is_system && typeof latest.mes === 'string') {
            finalResolvedText = latest.mes;
          }
          await nowCtx.saveChat?.();
        } else {
          const stillHit = findMessageByTaskId(nowCtx.chat, task.id);
          if (stillHit) {
            task.text = turnText;
            task.reasoning = turnReasoning;
            writeTaskResultToMessage(stillHit.msg, stillHit.swipeIndex, task, { isFinal: true, finishedIso });
            if (stillHit.isLive && stillHit.msg.swipe_id === stillHit.swipeIndex) {
              wasVisible = true;
              renderLiveTaskDom(nowCtx, stillHit.mesId, stillHit.msg, stillHit.swipeIndex, task, {
                isFinal: true,
                displayText: stillHit.msg.mes,
              });
            }
          }
          await nowCtx.saveChat?.();
        }
      } else if (typeof persistOfflineFallback === 'function') {
        const offlineRes = await persistOfflineFallback(turnText, turnReasoning);
        if (typeof offlineRes?.finalText === 'string') {
          finalResolvedText = offlineRes.finalText;
        }
        wasVisible = Boolean(offlineRes?.wasVisible);
      }
    });

    task.text = finalResolvedText;
    return {
      handled: true,
      done: true,
      persistRes: {
        wasVisible,
        emittedRendered,
        finalText: finalResolvedText,
        finishedIso,
      },
    };
  }

  // 阶段 4：常规工具调用 -> 持久化 tool_invocations 系统消息并挂入下一轮 AI 占位
  await enqueueWrite(task.chatKey, async () => {
    if (isPreppingPrompt()) {
      await whenPrepIdle();
    }
    const nowCtx = st.getContext();
    const ch =
      nowCtx.characters?.find(c => c && c.avatar === task.avatarUrl) || nowCtx.characters?.[nowCtx.characterId];
    const charName = ch?.name || task.chName;

    if (st.computeCurrentChatKey() === task.chatKey && Array.isArray(nowCtx.chat)) {
      const liveHit = removedLivePlaceholder ? null : findMessageByTaskId(nowCtx.chat, task.id);
      const onLiveEnd =
        removedLivePlaceholder ||
        finalizedIntermediary ||
        Boolean(liveHit?.isLive && liveHit.mesId === nowCtx.chat.length - 1 && liveHit.msg?.swipe_id === liveHit.swipeIndex);

      if (onLiveEnd) {
        if (liveHit) {
          if (hasIntermediaryContent) {
            task.text = turnText;
            task.reasoning = turnReasoning;
            writeTaskResultToMessage(liveHit.msg, liveHit.swipeIndex, task, { isFinal: true });
          } else {
            clearTaskTrack(liveHit.msg, liveHit.swipeIndex, task.id);
          }
        }

        if (typeof ToolManager.saveFunctionToolInvocations === 'function') {
          await ToolManager.saveFunctionToolInvocations(invocations);
        } else {
          const toolMsg = buildToolInvocationSystemMessage(nowCtx, invocations);
          nowCtx.chat.push(toolMsg);
          nowCtx.addOneMessage?.(toolMsg);
          await nowCtx.saveChat?.();
        }

        const nextAiMsg = buildAiPlaceholder(nowCtx, { name: charName }, task.startedIso, task.id);
        nowCtx.chat.push(nextAiMsg);
        task.targetMesId = nowCtx.chat.length - 1;
        task.swipeIndex = 0;
        nowCtx.addOneMessage?.(nextAiMsg, { forceId: task.targetMesId, scroll: true });
        st.refreshSwipeUI(nowCtx, task.targetMesId);
        nowCtx.scrollChatToBottom?.();
        await nowCtx.saveChat?.();
      } else if (liveHit) {
        const endpoint = locateBranchEndpoint(nowCtx.chat, { taskId: task.id });
        if (endpoint && Array.isArray(endpoint.tailArray)) {
          const toolMsg = buildToolInvocationSystemMessage(nowCtx, invocations);
          const idxInTail = endpoint.tailArray.indexOf(liveHit.msg);
          const singleSwipe = !Array.isArray(liveHit.msg.swipes) || liveHit.msg.swipes.length <= 1;
          if (shouldDeletePlaceholder && singleSwipe && idxInTail !== -1) {
            endpoint.tailArray.splice(idxInTail, 1, toolMsg);
          } else {
            task.text = turnText;
            task.reasoning = turnReasoning;
            writeTaskResultToMessage(liveHit.msg, liveHit.swipeIndex, task, { isFinal: true });
            endpoint.tailArray.push(toolMsg);
          }
          const nextAiMsg = buildAiPlaceholder(nowCtx, { name: charName }, task.startedIso, task.id);
          endpoint.tailArray.push(nextAiMsg);
          await nowCtx.saveChat?.();
        }
      }
    } else {
      const toolMsg = buildToolInvocationSystemMessage(nowCtx, invocations);
      try {
        await mutateChatFileWithRetry(
          {
            chName: task.chName,
            fileName: task.fileName,
            avatarUrl: task.avatarUrl,
          },
          ({ messages }) => {
            const endpoint = locateBranchEndpoint(messages, { taskId: task.id });
            if (!endpoint || !Array.isArray(endpoint.tailArray)) {
              if (removedLivePlaceholder) {
                const nextAiMsg = buildAiPlaceholder(nowCtx, { name: charName }, task.startedIso, task.id);
                messages.push(toolMsg, nextAiMsg);
                return;
              }
              return { skipSave: true };
            }
            const idxInTail = endpoint.tailArray.indexOf(endpoint.hit.msg);
            const singleSwipe = !Array.isArray(endpoint.hit.msg.swipes) || endpoint.hit.msg.swipes.length <= 1;
            if (shouldDeletePlaceholder && singleSwipe && idxInTail !== -1) {
              endpoint.tailArray.splice(idxInTail, 1, toolMsg);
            } else {
              task.text = turnText;
              task.reasoning = turnReasoning;
              writeTaskResultToMessage(endpoint.hit.msg, endpoint.hit.swipeIndex, task, { isFinal: true });
              endpoint.tailArray.push(toolMsg);
            }
            const nextAiMsg = buildAiPlaceholder(nowCtx, { name: charName }, task.startedIso, task.id);
            endpoint.tailArray.push(nextAiMsg);
          },
          { maxAttempts: 2, force: false, cache: 'no-cache', stCtx: nowCtx },
        );
      } catch (err) {
        console.warn(LOG, '离线写入 tool_invocations 失败，继续内存续轮:', err);
      }
    }
  });

  // 阶段 5：重建下一轮原生 Prompt（若已切走或原生管线不可用，则退回 OpenAI 消息追加）
  let nextPromptMessages = null;
  if (typeof native?.prepareOpenAIMessages === 'function') {
    try {
      await serializePrep(async () => {
        const nowCtx = st.getContext();
        if (st.computeCurrentChatKey() === task.chatKey && Array.isArray(nowCtx.chat)) {
          const endpoint = locateBranchEndpoint(nowCtx.chat, { taskId: task.id });
          if (endpoint?.isLiveEndpoint && endpoint.hit.mesId >= 0 && endpoint.hit.mesId < nowCtx.chat.length) {
            const splicedTail = nowCtx.chat.splice(endpoint.hit.mesId);
            try {
              nextPromptMessages = await buildNativePrompt(nowCtx, native, 'normal', '');
            } finally {
              if (st.computeCurrentChatKey() === task.chatKey && splicedTail.length > 0) {
                nowCtx.chat.push(...splicedTail);
              }
            }
          } else if (endpoint && Array.isArray(endpoint.lineageMessages) && endpoint.lineageMessages.length > 0) {
            const branchPromptChat = endpoint.lineageMessages.slice(0, -1);
            const liveChat = nowCtx.chat;
            const savedLive = liveChat.splice(0, liveChat.length, ...branchPromptChat);
            try {
              nextPromptMessages = await buildNativePrompt(nowCtx, native, 'normal', '');
            } finally {
              if (st.computeCurrentChatKey() === task.chatKey && nowCtx.chat === liveChat) {
                liveChat.splice(0, liveChat.length, ...savedLive);
              }
            }
          }
        }
      });
    } catch (err) {
      console.warn(LOG, '工具调用续轮重装原生 Prompt 失败，改用 OpenAI 工具结果追加兜底:', err);
    }
  }

  if (!nextPromptMessages) {
    nextPromptMessages = appendToolInvocationsToPromptMessages(
      currentPromptMessages,
      invocations,
      hasIntermediaryContent ? turnText : '',
    );
  }

  return {
    handled: true,
    done: false,
    nextPromptMessages,
  };
}
