import { bus } from '../../core/bus.js';
import { st } from '../../core/st-bridge.js';
import {
  LOG,
  enqueueWrite,
  isPreppingPrompt,
  markRecentReadForChat,
  whenPrepIdle,
} from './state.js';
import { applyTaskProgressToLiveChat } from './render.js';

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
  const reasoningDuration =
    task.reasoning && task.reasoningStartedAt
      ? (task.reasoningFinishedAt || Date.now()) - task.reasoningStartedAt
      : null;

  await enqueueWrite(task.chatKey, async () => {
    if (isPreppingPrompt()) {
      await whenPrepIdle();
    }
    const ctx = st.getContext();

    // 情况 1：落盘时仍在目标聊天且目标楼层仍在内存中
    if (st.computeCurrentChatKey() === task.chatKey && ctx.chat?.[task.targetMesId]) {
      const genType = task.mode === 'swipe' ? 'swipe' : task.mode === 'regenerate' ? 'regenerate' : 'normal';
      applyTaskProgressToLiveChat(task, { isFinal: true });
      if (!wasStopped) {
        try {
          await ctx.eventSource.emit(ctx.eventTypes.MESSAGE_RECEIVED, task.targetMesId, genType);
        } catch (_) {
          // 忽略扩展回调异常
        }
        const liveMsg = ctx.chat?.[task.targetMesId];
        if (liveMsg && liveMsg.swipe_id === task.swipeIndex) {
          if (typeof liveMsg.mes === 'string' && liveMsg.mes !== task.text) {
            task.text = liveMsg.mes;
            if (Array.isArray(liveMsg.swipes)) {
              liveMsg.swipes[task.swipeIndex] = liveMsg.mes;
            }
          }
          try {
            ctx.updateMessageBlock(task.targetMesId, liveMsg, { rerenderMessage: true });
          } catch (_) {
            // 忽略
          }
        }
      }
      await ctx.saveChat();
      if (!wasStopped) {
        try {
          await ctx.eventSource.emit(ctx.eventTypes.CHARACTER_MESSAGE_RENDERED, task.targetMesId, genType);
        } catch (_) {
          // 忽略扩展回调异常
        }
      }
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

        st.ensureMessageSwipesInitialized(msg);
        while (msg.swipes.length <= task.swipeIndex) {
          msg.swipes.push('');
        }
        while (msg.swipe_info.length <= task.swipeIndex) {
          msg.swipe_info.push({ extra: {} });
        }

        msg.swipes[task.swipeIndex] = finalText;
        const swipeInfo = msg.swipe_info[task.swipeIndex] || (msg.swipe_info[task.swipeIndex] = {});
        swipeInfo.gen_finished = finishedIso;
        swipeInfo.extra = swipeInfo.extra || {};
        if (task.reasoning) {
          swipeInfo.extra.reasoning = task.reasoning;
          if (reasoningDuration !== null) {
            swipeInfo.extra.reasoning_duration = reasoningDuration;
          }
        }
        if (task.reasoningSignature) {
          swipeInfo.extra.reasoning_signature = task.reasoningSignature;
        }

        if (msg.swipe_id === task.swipeIndex) {
          msg.mes = finalText;
          msg.gen_finished = finishedIso;
          msg.extra = msg.extra || {};
          if (task.reasoning) {
            msg.extra.reasoning = task.reasoning;
            if (reasoningDuration !== null) {
              msg.extra.reasoning_duration = reasoningDuration;
            }
          }
          if (task.reasoningSignature) {
            msg.extra.reasoning_signature = task.reasoningSignature;
          }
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
