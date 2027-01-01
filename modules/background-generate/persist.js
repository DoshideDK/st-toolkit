import { bus } from '../../core/bus.js';
import { st } from '../../core/st-bridge.js';
import { mutateChatFileWithRetry } from '../../shared/chat-api.js';
import { findMessageByTaskId, findTaskPath, syncSwipeToMessage } from '../../shared/swipe-branch.js';
import { scrollChatToMessage } from '../../shared/utils.js';
import {
  LOG,
  enqueueWrite,
  isPreppingPrompt,
  markRecentReadForTask,
  runtime,
  tasks,
  whenPrepIdle,
} from './state.js';
import { applyTaskProgressToLiveChat, renderLiveTaskDom, writeTaskResultToMessage } from './render.js';
import { withProjectedStreamingProcessor } from './stream-bridge.js';

let activeCrossChatJump = null;
let jumpSeq = 0;

function scrollMesIntoViewFallback(mesId) {
  scrollChatToMessage(mesId, { bus, stabilize: true });
}

/**
 * 降级切回：未启用 global-swipe 时，在当前可见楼层切换目标 Swipe 并先定位再落盘。
 */
async function fallbackSwitchVisibleSwipe(ctx, mesId, swipeIndex, { onBeforeScroll, awaitSave = true } = {}) {
  const msg = ctx.chat?.[mesId];
  if (!msg || msg.is_user || msg.extra?.isSmallSys) return false;
  st.ensureMessageSwipesInitialized(msg);
  if (swipeIndex < 0 || swipeIndex >= msg.swipes.length) return false;

  let changed = false;
  if (msg.swipe_id !== swipeIndex) {
    syncSwipeToMessage(msg, swipeIndex, { preserveSendDate: true, preserveGenTimes: true });
    try {
      ctx.updateMessageBlock(mesId, msg, { rerenderMessage: true });
    } catch (_) {
      // 忽略
    }
    st.refreshSwipeUI(ctx, mesId);
    changed = true;
  }
  onBeforeScroll?.();
  scrollMesIntoViewFallback(mesId);

  if (changed) {
    const persist = async () => {
      try {
        await ctx.saveChat();
      } catch (_) {
        // 忽略
      }
    };
    if (awaitSave) {
      await persist();
    } else {
      void persist();
    }
  }
  return true;
}

export function resolveJumpTargetPlan(chat, task) {
  if (!task) return { kind: 'none', needsReveal: false };
  const chatLen = Array.isArray(chat) ? chat.length : 0;

  if (task.status === 'error') {
    if (chatLen === 0) return { kind: 'none', needsReveal: false };
    const anchorMesId =
      Number.isInteger(task.targetMesId) && task.targetMesId >= 0
        ? Math.min(task.targetMesId, chatLen - 1)
        : chatLen - 1;
    return { kind: 'error', mesId: anchorMesId, needsReveal: false };
  }

  const pathHit = findTaskPath(chat, {
    taskId: task.id,
    startedIso: task.startedIso || (task.startedAt ? new Date(task.startedAt).toISOString() : ''),
    finishedIso: task.finishedIso || '',
  });
  if (pathHit) {
    const needsReveal = !pathHit.isLive || pathHit.msg?.swipe_id !== pathHit.swipeIndex;
    return { kind: 'hit', pathHit, mesId: pathHit.mesId, needsReveal };
  }

  if (
    !task.id &&
    !task.startedIso &&
    Number.isInteger(task.targetMesId) &&
    task.targetMesId >= 0 &&
    task.targetMesId < chatLen
  ) {
    const swipeIndex = Number(task.swipeIndex || 0);
    const msg = chat[task.targetMesId];
    const needsReveal = !msg || msg.swipe_id !== swipeIndex;
    return {
      kind: 'fallback',
      steps: [{ mesId: task.targetMesId, swipeIndex }],
      mesId: task.targetMesId,
      swipeIndex,
      needsReveal,
    };
  }

  if (task.finishedAt) {
    return { kind: 'deleted', needsReveal: false };
  }
  return { kind: 'none', needsReveal: false };
}

async function applyJumpTargetInCurrentChat(
  task,
  { awaitSave = true, notifyMissing = true, hydratedTaskIds = null } = {},
) {
  const finalCtx = st.getContext();
  const gs = runtime.getService?.('global-swipe');
  const plan = resolveJumpTargetPlan(finalCtx?.chat, task);

  const hydrateActiveStreamingTask = () => {
    const activeTask = task.id ? tasks.get(task.id) : null;
    if (activeTask && activeTask.status === 'streaming') {
      applyTaskProgressToLiveChat(activeTask, { isFinal: false, autoScroll: false });
      hydratedTaskIds?.add?.(activeTask.id);
    }
  };

  if (plan.kind === 'error') {
    if (gs && typeof gs.scrollToMessage === 'function') {
      gs.scrollToMessage(plan.mesId, { flash: false });
    } else {
      scrollMesIntoViewFallback(plan.mesId);
    }
    return true;
  }

  if (plan.kind === 'hit') {
    if (gs && typeof gs.revealBranchPath === 'function') {
      await gs.revealBranchPath(plan.pathHit.steps, {
        scroll: true,
        flash: false,
        awaitSave,
        onBeforeScroll: hydrateActiveStreamingTask,
      });
    } else if (plan.pathHit.isLive) {
      await fallbackSwitchVisibleSwipe(finalCtx, plan.pathHit.mesId, plan.pathHit.swipeIndex, {
        onBeforeScroll: hydrateActiveStreamingTask,
        awaitSave,
      });
    } else {
      toastr.info('目标消息位于隐藏分支中，请启用「全局 Swipe」模块以自动切回', '后台生成');
    }
    return true;
  }

  if (plan.kind === 'fallback') {
    if (gs && typeof gs.revealBranchPath === 'function') {
      await gs.revealBranchPath(plan.steps, {
        scroll: true,
        flash: false,
        awaitSave,
        onBeforeScroll: hydrateActiveStreamingTask,
      });
    } else {
      await fallbackSwitchVisibleSwipe(finalCtx, plan.mesId, plan.swipeIndex, {
        onBeforeScroll: hydrateActiveStreamingTask,
        awaitSave,
      });
    }
    return true;
  }

  if (plan.kind === 'deleted' && notifyMissing) {
    toastr.info('目标消息或 Swipe 已被删除', '后台生成');
  }
  return false;
}

/**
 * 跨聊跳转命中 CHAT_CHANGED 时抢在首帧绘制前同步展开目标分支、回填流式文本并定位楼层，
 * 避免浏览器先画出目标聊天的默认分支或末条消息后再跳动。
 */
export async function handlePendingCrossChatJumpOnChatChanged(currentKey, hydratedTaskIds = null) {
  const pending = activeCrossChatJump;
  if (!pending || pending.handled) return false;
  if (pending.chatKey && currentKey && pending.chatKey !== currentKey) return false;

  pending.handled = true;
  await applyJumpTargetInCurrentChat(pending.task, { awaitSave: false, notifyMissing: true, hydratedTaskIds });
  return true;
}

export async function jumpToTask(task) {
  if (!task) return;
  const ctx = st.getContext();
  if (st.isNativeBusy()) {
    toastr.info('当前有原生生成正在进行，请稍后再跳转', '后台生成');
    return;
  }

  const charIdx = ctx.characters.findIndex(c => c && c.avatar === task.avatarUrl);
  if (charIdx === -1) {
    toastr.warning(`未找到角色「${task.chName}」`, '后台生成');
    return;
  }

  // 切聊天/切分支前立即通知按失焦策略收纳，避免面板内状态闪动后再收起
  bus.emit('bg:ui:refresh', { closePanel: true, closeOnly: true });

  const mySeq = ++jumpSeq;
  const gs = runtime.getService?.('global-swipe');
  const targetFile = st.normalizeFileName(task.fileName);
  const currentFile = st.getCurrentChatFileName(ctx);
  const needsCharSwitch = Boolean(ctx.groupId || String(ctx.characterId) !== String(charIdx));
  const needsFileSwitch = Boolean(targetFile && (needsCharSwitch || currentFile !== targetFile));
  const needsChatSwitch = needsCharSwitch || needsFileSwitch;

  if (needsChatSwitch) {
    await gs?.flushPendingSave?.();
    if (mySeq !== jumpSeq) return;

    const targetChatKey = targetFile ? st.makeChatKey(task.avatarUrl, targetFile) : '';
    const pendingState = {
      seq: mySeq,
      chatKey: targetChatKey,
      task,
      handled: false,
    };
    activeCrossChatJump = pendingState;

    bus.emit('chat:jump-pending', {
      chatKey: targetChatKey,
      resolveTarget: curCtx => {
        const plan = resolveJumpTargetPlan(curCtx?.chat, task);
        if (plan.kind === 'error') {
          return { mesId: plan.mesId };
        }
        if (plan.kind === 'hit' || plan.kind === 'fallback') {
          return plan.needsReveal ? { defer: true } : { mesId: plan.mesId };
        }
        return null;
      },
    });

    try {
      const switched = await st.selectCharacterChat(charIdx, targetFile, { switchMenu: false });
      if (mySeq !== jumpSeq || !switched) {
        return;
      }

      if (!pendingState.handled) {
        pendingState.handled = true;
        await applyJumpTargetInCurrentChat(task, { awaitSave: true, notifyMissing: true });
      }
    } finally {
      if (activeCrossChatJump?.seq === mySeq) {
        activeCrossChatJump = null;
      }
      if (jumpSeq === mySeq) {
        bus.emit('chat:jump-pending', null);
      }
    }
  } else {
    if (activeCrossChatJump) {
      activeCrossChatJump = null;
      bus.emit('chat:jump-pending', null);
    }
    await applyJumpTargetInCurrentChat(task, { awaitSave: true, notifyMissing: true });
    if (mySeq !== jumpSeq) return;
  }

  markRecentReadForTask(task.id);
  bus.emit('bg:ui:refresh', { closePanel: true });
}

function showCompletionToast(task) {
  const shortFile = task.fileName.length > 26 ? `${task.fileName.slice(0, 26)}…` : task.fileName;
  const modeLabel =
    task.mode === 'swipe' ? `Swipe #${task.swipeIndex + 1}` : task.mode === 'regenerate' ? '重生成' : '回复';
  const filePart = shortFile ? ` · ${shortFile}` : '';
  return toastr.success(
    `「${task.chName}」的后台${modeLabel}已完成，点击直达${filePart}`,
    '后台生成',
    {
      timeOut: 3000,
      onclick: () => {
        jumpToTask(task);
      },
    },
  );
}

/**
 * 后台落盘（当前聊天直接 saveChat；非当前聊天走 /api/chats/get + /api/chats/save 串行合并）
 */
export async function persistTaskResult(task, finalText, finalReasoning, { wasStopped = false } = {}) {
  task.status = 'saving';
  task.text = finalText;
  if (finalReasoning) {
    task.reasoning = finalReasoning;
    if (task.reasoningStartedAt && !task.reasoningFinishedAt) {
      task.reasoningFinishedAt = Date.now();
    }
  }

  const finishedIso = new Date().toISOString();
  task.finishedIso = finishedIso;
  let wasVisible = false;
  let emittedRendered = false;

  await enqueueWrite(task.chatKey, async () => {
    if (isPreppingPrompt()) {
      await whenPrepIdle();
    }
    const ctx = st.getContext();

    // 情况 1：落盘时仍在目标聊天（目标可能在当前可见分支，也可能在隐藏的依赖分支树中）
    if (st.computeCurrentChatKey() === task.chatKey) {
      const res = applyTaskProgressToLiveChat(task, { isFinal: true, renderDom: false });
      if (res?.found) {
        if (res.isLive) {
          const genType = task.mode === 'swipe' ? 'swipe' : task.mode === 'regenerate' ? 'regenerate' : 'normal';
          const liveMesId = res.hit.mesId;
          const liveSwipeIndex = res.hit.swipeIndex;
          const liveMsg = ctx.chat?.[liveMesId];
          const isOnTargetSwipe = Boolean(liveMsg && liveMsg.swipe_id === liveSwipeIndex);
          wasVisible = isOnTargetSwipe;
          if (!wasStopped) {
            try {
              await withProjectedStreamingProcessor(task.streamingProcessor, () =>
                ctx.eventSource.emit(ctx.eventTypes.MESSAGE_RECEIVED, liveMesId, genType),
              );
            } catch (_) {
              // 忽略扩展回调异常
            }
            if (liveMsg && liveMsg.swipe_id === liveSwipeIndex) {
              if (typeof liveMsg.mes === 'string' && liveMsg.mes !== task.text) {
                task.text = liveMsg.mes;
                if (Array.isArray(liveMsg.swipes)) {
                  liveMsg.swipes[liveSwipeIndex] = liveMsg.mes;
                }
              }
            }
          }
          if (liveMsg && st.computeCurrentChatKey() === task.chatKey) {
            renderLiveTaskDom(ctx, liveMesId, liveMsg, liveSwipeIndex, task, {
              isFinal: true,
              displayText: typeof liveMsg.mes === 'string' ? liveMsg.mes : res.displayText,
            });
          }
          await ctx.saveChat();
          if (!wasStopped) {
            try {
              await ctx.eventSource.emit(ctx.eventTypes.CHARACTER_MESSAGE_RENDERED, liveMesId, genType);
              if (isOnTargetSwipe) {
                emittedRendered = true;
              }
            } catch (_) {
              // 忽略扩展回调异常
            }
            if (!isOnTargetSwipe) {
              const modeLabel =
                task.mode === 'swipe' ? `Swipe #${liveSwipeIndex + 1}` : task.mode === 'regenerate' ? '重生成' : '回复';
              toastr.success(
                `「${task.chName}」#${liveMesId + 1}楼的后台${modeLabel}已完成，点击切换查看`,
                '后台生成',
                {
                  timeOut: 3500,
                  onclick: () => {
                    jumpToTask(task);
                  },
                },
              );
            }
          }
        } else {
          // 目标位于同聊天的隐藏分支中：内存树已更新，直接静默落盘
          wasVisible = false;
          await ctx.saveChat();
          if (!wasStopped) {
            const modeLabel =
              task.mode === 'swipe' ? `Swipe #${task.swipeIndex + 1}` : task.mode === 'regenerate' ? '重生成' : '回复';
            toastr.success(`另一分支中的「${task.chName}」后台${modeLabel}已完成，点击切回`, '后台生成', {
              timeOut: 3500,
              onclick: () => {
                jumpToTask(task);
              },
            });
          }
        }
        return;
      }
      // 仍在同一聊天中但整棵树都找不到该任务标记（通常意味着消息已被用户删除），安全结束不覆盖其他楼层
      return;
    }

    // 情况 2：已切走 -> 通过 /api/chats/get + /api/chats/save 静默合并落盘
    try {
      await mutateChatFileWithRetry(
        {
          chName: task.chName,
          fileName: task.fileName,
          avatarUrl: task.avatarUrl,
        },
        ({ messages }) => {
          const treeHit = findMessageByTaskId(messages, task.id);

          if (treeHit) {
            writeTaskResultToMessage(treeHit.msg, treeHit.swipeIndex, task, { isFinal: true, finishedIso });
          } else {
            let msg = messages[task.targetMesId];

            if (!msg) {
              msg = {
                name: task.chName,
                is_user: false,
                is_system: false,
                send_date: ctx.humanizedDateTime(),
                mes: finalText,
                gen_started: new Date(task.startedAt).toISOString(),
                gen_finished: finishedIso,
                swipe_id: 0,
                swipes: [finalText],
                swipe_info: [
                  {
                    send_date: ctx.humanizedDateTime(),
                    gen_started: new Date(task.startedAt).toISOString(),
                    gen_finished: finishedIso,
                    extra: {},
                  },
                ],
                extra: {},
              };
              messages.push(msg);
              task.swipeIndex = 0;
            }

            writeTaskResultToMessage(msg, task.swipeIndex, task, { isFinal: true, finishedIso });
          }
        },
        { maxAttempts: 2, force: false, cache: 'no-cache', stCtx: ctx },
      );

      if (st.computeCurrentChatKey() === task.chatKey) {
        const applied = applyTaskProgressToLiveChat(task, { isFinal: true });
        wasVisible = Boolean(applied?.isLive && applied.hit?.msg?.swipe_id === applied.hit?.swipeIndex);
      } else if (!wasStopped) {
        wasVisible = false;
        showCompletionToast(task);
      }
    } catch (err) {
      console.error(LOG, '后台落盘失败:', err);
      toastr.error(`后台写入 ${task.chName} 失败：${err?.message || err}`, '后台生成');
    }
  });

  return { wasVisible, emittedRendered, finalText: task.text, finishedIso };
}
