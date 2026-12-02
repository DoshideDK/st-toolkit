import { bus } from '../../core/bus.js';
import { st } from '../../core/st-bridge.js';
import { findMessageByTaskId } from '../../shared/swipe-branch.js';
import {
  LOG,
  enqueueWrite,
  isPreppingPrompt,
  markRecentReadForChat,
  whenPrepIdle,
} from './state.js';
import { applyTaskProgressToLiveChat, writeTaskResultToMessage } from './render.js';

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

  if (ctx.groupId || String(ctx.characterId) !== String(charIdx)) {
    await ctx.selectCharacterById(charIdx, { switchMenu: false });
  }

  const nowCtx = st.getContext();
  const nowFile = st.getCurrentChatFileName(nowCtx);
  const targetFile = st.normalizeFileName(task.fileName);
  if (targetFile && nowFile !== targetFile) {
    await nowCtx.openCharacterChat(targetFile);
  }

  markRecentReadForChat(task.chatKey);
  bus.emit('bg:ui:refresh', { closePanel: true });
}

function showCompletionToast(task) {
  const shortFile = task.fileName.length > 26 ? `${task.fileName.slice(0, 26)}…` : task.fileName;
  const modeLabel =
    task.mode === 'swipe' ? `Swipe #${task.swipeIndex + 1}` : task.mode === 'regenerate' ? '重生成' : '回复';
  const filePart = shortFile ? ` · ${shortFile}` : '';
  return toastr.success(
    `「${task.chName}」的后台${modeLabel}已完成（点击直达）${filePart}`,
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

  await enqueueWrite(task.chatKey, async () => {
    if (isPreppingPrompt()) {
      await whenPrepIdle();
    }
    const ctx = st.getContext();

    // 情况 1：落盘时仍在目标聊天（目标可能在当前可见分支，也可能在隐藏的依赖分支树中）
    if (st.computeCurrentChatKey() === task.chatKey) {
      const res = applyTaskProgressToLiveChat(task, { isFinal: true });
      if (res?.found) {
        if (res.isLive) {
          const genType = task.mode === 'swipe' ? 'swipe' : task.mode === 'regenerate' ? 'regenerate' : 'normal';
          const liveMesId = res.hit.mesId;
          const liveSwipeIndex = res.hit.swipeIndex;
          if (!wasStopped) {
            try {
              await ctx.eventSource.emit(ctx.eventTypes.MESSAGE_RECEIVED, liveMesId, genType);
            } catch (_) {
              // 忽略扩展回调异常
            }
            const liveMsg = ctx.chat?.[liveMesId];
            if (liveMsg && liveMsg.swipe_id === liveSwipeIndex) {
              if (typeof liveMsg.mes === 'string' && liveMsg.mes !== task.text) {
                task.text = liveMsg.mes;
                if (Array.isArray(liveMsg.swipes)) {
                  liveMsg.swipes[liveSwipeIndex] = liveMsg.mes;
                }
              }
              try {
                ctx.updateMessageBlock(liveMesId, liveMsg, { rerenderMessage: true });
              } catch (_) {
                // 忽略
              }
            }
          }
          await ctx.saveChat();
          if (!wasStopped) {
            try {
              await ctx.eventSource.emit(ctx.eventTypes.CHARACTER_MESSAGE_RENDERED, liveMesId, genType);
            } catch (_) {
              // 忽略扩展回调异常
            }
          }
        } else {
          // 目标位于同聊天的隐藏分支中：内存树已更新，直接静默落盘
          await ctx.saveChat();
          if (!wasStopped) {
            const modeLabel =
              task.mode === 'swipe' ? `Swipe #${task.swipeIndex + 1}` : task.mode === 'regenerate' ? '重生成' : '回复';
            toastr.success(`另一分支中的「${task.chName}」后台${modeLabel}已完成，切回即可查看`, '后台生成', {
              timeOut: 3000,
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
      const cleanFileName = st.normalizeFileName(task.fileName);
      let saved = false;

      for (let attempt = 0; attempt < 2 && !saved; attempt++) {
        const getRes = await fetch('/api/chats/get', {
          method: 'POST',
          headers: ctx.getRequestHeaders(),
          body: JSON.stringify({
            ch_name: task.chName,
            file_name: cleanFileName,
            avatar_url: task.avatarUrl,
          }),
          cache: 'no-cache',
        });

        if (!getRes.ok) {
          throw new Error(`/api/chats/get failed: ${getRes.status}`);
        }

        const rawChat = await getRes.json();
        if (!Array.isArray(rawChat) || rawChat.length === 0) {
          throw new Error('目标聊天文件为空或格式异常');
        }

        const header = rawChat[0];
        const messages = rawChat.slice(1);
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

        const saveRes = await fetch('/api/chats/save', {
          method: 'POST',
          headers: ctx.getRequestHeaders(),
          body: JSON.stringify({
            ch_name: task.chName,
            file_name: cleanFileName,
            avatar_url: task.avatarUrl,
            chat: [header, ...messages],
            force: false,
          }),
          cache: 'no-cache',
        });

        if (saveRes.ok) {
          saved = true;
        } else if (saveRes.status === 400 && attempt === 0) {
          continue;
        } else {
          throw new Error(`/api/chats/save failed: ${saveRes.status}`);
        }
      }

      if (st.computeCurrentChatKey() === task.chatKey) {
        applyTaskProgressToLiveChat(task, { isFinal: true });
      } else if (!wasStopped) {
        showCompletionToast(task);
      }
    } catch (err) {
      console.error(LOG, '后台落盘失败:', err);
      toastr.error(`后台写入 ${task.chName} 失败：${err?.message || err}`, '后台生成');
    }
  });
}
