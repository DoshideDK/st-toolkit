import { st } from '../../core/st-bridge.js';
import { SWIPE_ORIGIN_KEY, TASK_TRACK_KEY, clearTaskTrack, findMessageByTaskId } from '../../shared/swipe-branch.js';
import { LOG } from './state.js';

const STREAM_RENDER_INTERVAL_MS = 60;

export function buildAiPlaceholder(ctx, ch, startedIso, taskId = null) {
  const sendDate = ctx.humanizedDateTime();
  const genStarted = typeof startedIso === 'string' ? startedIso : new Date(startedIso).toISOString();
  const swipeInfoItem = {
    send_date: sendDate,
    gen_started: genStarted,
    gen_finished: null,
    extra: {},
  };
  if (taskId) {
    swipeInfoItem[TASK_TRACK_KEY] = taskId;
    swipeInfoItem[SWIPE_ORIGIN_KEY] = taskId;
  }
  return {
    name: ch.name,
    is_user: false,
    is_system: false,
    send_date: sendDate,
    mes: '...',
    gen_started: genStarted,
    gen_finished: null,
    swipe_id: 0,
    swipes: ['...'],
    swipe_info: [swipeInfoItem],
    extra: {
      api: ctx.mainApi,
      model: ctx.getChatCompletionModel?.() || '',
    },
  };
}

/**
 * 将后台任务的当前/最终结果写入目标消息对象的指定 swipe 槽位（兼容可见楼层与隐藏分支）。
 */
export function writeTaskResultToMessage(msg, swipeIndex, task, { isFinal = false, finishedIso = null } = {}) {
  st.ensureMessageSwipesInitialized(msg);
  const rawDisplayText = !isFinal && typeof task.displayText === 'string' ? task.displayText : task.text;
  const rawReasoning = !isFinal && typeof task.displayReasoning === 'string' ? task.displayReasoning : task.reasoning;
  const displayText = rawDisplayText || (isFinal ? '' : '...');
  const finalTimeIso = isFinal ? finishedIso || task.finishedIso || new Date().toISOString() : null;
  const reasoningDuration =
    rawReasoning && task.reasoningStartedAt
      ? (task.reasoningFinishedAt || Date.now()) - task.reasoningStartedAt
      : null;

  while (msg.swipes.length <= swipeIndex) {
    msg.swipes.push('');
  }
  while (msg.swipe_info.length <= swipeIndex) {
    msg.swipe_info.push({ extra: {} });
  }

  msg.swipes[swipeIndex] = displayText;
  const swipeInfo = msg.swipe_info[swipeIndex] || (msg.swipe_info[swipeIndex] = {});
  if (task.id) {
    swipeInfo[SWIPE_ORIGIN_KEY] = task.id;
  }
  if (!swipeInfo.gen_started && task.startedIso) {
    swipeInfo.gen_started = task.startedIso;
  }
  swipeInfo.extra = swipeInfo.extra || {};
  if (rawReasoning) {
    swipeInfo.extra.reasoning = rawReasoning;
    if (reasoningDuration !== null) {
      swipeInfo.extra.reasoning_duration = reasoningDuration;
    }
  } else if (isFinal && !displayText) {
    delete swipeInfo.extra.reasoning;
    delete swipeInfo.extra.reasoning_duration;
    delete swipeInfo.extra.reasoning_signature;
  }
  if (task.reasoningSignature) {
    swipeInfo.extra.reasoning_signature = task.reasoningSignature;
  }
  if (isFinal) {
    swipeInfo.gen_finished = finalTimeIso;
    clearTaskTrack(msg, swipeIndex, task.id);
  }

  if (msg.swipe_id === swipeIndex) {
    msg.mes = displayText;
    msg.extra = msg.extra || {};
    if (rawReasoning) {
      msg.extra.reasoning = rawReasoning;
      if (reasoningDuration !== null) {
        msg.extra.reasoning_duration = reasoningDuration;
      }
    } else if (isFinal && !displayText) {
      delete msg.extra.reasoning;
      delete msg.extra.reasoning_duration;
      delete msg.extra.reasoning_signature;
    }
    if (task.reasoningSignature) {
      msg.extra.reasoning_signature = task.reasoningSignature;
    }
    if (isFinal) {
      msg.gen_finished = finalTimeIso;
    }
  }

  return displayText;
}

export function isTaskVisibleInDom(task) {
  if (st.computeCurrentChatKey() !== task.chatKey) return false;
  const ctx = st.getContext();
  const hit = findMessageByTaskId(ctx.chat, task.id);
  if (!hit || !hit.isLive) return false;
  st.ensureMessageSwipesInitialized(hit.msg);
  return hit.msg.swipe_id === hit.swipeIndex;
}

export function renderLiveTaskDom(
  ctx,
  mesId,
  msg,
  swipeIndex,
  task,
  { isFinal = false, displayText = '', autoScroll = true } = {},
) {
  // 仅当用户当前正停在该 swipe 槽位上时，刷新 DOM
  if (msg.swipe_id !== swipeIndex) {
    if (isFinal) {
      st.refreshSwipeUI(ctx, mesId);
    }
    return;
  }

  const $mes = $(`#chat .mes[mesid="${mesId}"]`);
  if (!$mes.length) {
    return;
  }

  const hasReasoning = Boolean(!isFinal && typeof task.displayReasoning === 'string' ? task.displayReasoning : task.reasoning);

  if (isFinal) {
    try {
      ctx.updateMessageBlock(mesId, msg, { rerenderMessage: true });
    } catch (err) {
      console.warn(LOG, 'updateMessageBlock 失败，回退手动渲染', err);
      $mes.find('.mes_text').html(ctx.messageFormatting(displayText, task.chName, false, false, mesId));
    }
    if (hasReasoning) {
      try {
        ctx.updateReasoningUI(mesId);
      } catch (_) {
        // 忽略
      }
    } else if (!displayText) {
      try {
        ctx.updateReasoningUI?.(mesId, { reset: true });
      } catch (_) {
        // 忽略
      }
    }
    st.refreshSwipeUI(ctx, mesId);
  } else {
    const html = ctx.messageFormatting(displayText, task.chName, false, false, mesId);
    $mes.find('.mes_text').html(html);
    if (hasReasoning) {
      try {
        ctx.updateReasoningUI?.(mesId);
      } catch (_) {
        // 忽略
      }
    }
  }

  if (autoScroll && mesId === ctx.chat.length - 1) {
    ctx.scrollChatToBottom?.({ waitForFrame: true });
  }
}

export function applyTaskProgressToLiveChat(task, { isFinal = false, renderDom = true, autoScroll = true } = {}) {
  if (st.computeCurrentChatKey() !== task.chatKey) {
    return { found: false, isLive: false };
  }
  const ctx = st.getContext();
  const hit = findMessageByTaskId(ctx.chat, task.id);
  if (!hit) {
    return { found: false, isLive: false };
  }

  if (!isFinal && typeof task.formatStreamDisplay === 'function') {
    try {
      task.formatStreamDisplay();
    } catch (_) {
      // 忽略单次流式清洗异常
    }
  }

  const { msg, swipeIndex, isLive, mesId } = hit;
  const displayText = writeTaskResultToMessage(msg, swipeIndex, task, {
    isFinal,
    finishedIso: task.finishedIso,
  });

  // 目标当前位于隐藏分支中：仅更新内存树数据，不触碰当前视图 DOM
  if (!isLive) {
    return { found: true, isLive: false, hit, displayText };
  }

  task.targetMesId = mesId;
  task.swipeIndex = swipeIndex;

  if (renderDom) {
    renderLiveTaskDom(ctx, mesId, msg, swipeIndex, task, { isFinal, displayText, autoScroll });
  }

  return { found: true, isLive: true, hit, displayText };
}

export function scheduleStreamRender(task) {
  if (!isTaskVisibleInDom(task)) return;
  const now = Date.now();
  const elapsed = now - task.lastRenderAt;
  if (elapsed >= STREAM_RENDER_INTERVAL_MS) {
    task.lastRenderAt = now;
    applyTaskProgressToLiveChat(task, { isFinal: false });
    return;
  }
  if (task.renderTimer !== null) return;
  task.renderTimer = window.setTimeout(() => {
    task.renderTimer = null;
    if (task.status !== 'streaming') return;
    task.lastRenderAt = Date.now();
    applyTaskProgressToLiveChat(task, { isFinal: false });
  }, STREAM_RENDER_INTERVAL_MS - elapsed);
}

export function clearTaskRenderTimer(task) {
  if (task.renderTimer !== null) {
    window.clearTimeout(task.renderTimer);
    task.renderTimer = null;
  }
}

export function rerenderMessageInPlace(ctx, mesId, msg, { scroll = false } = {}) {
  let rerenderedViaAddOne = false;
  try {
    ctx.addOneMessage(msg, { type: 'swipe', forceId: mesId, scroll, showSwipes: true });
    rerenderedViaAddOne = true;
  } catch (_) {
    // 回退
  }
  if (!rerenderedViaAddOne) {
    try {
      ctx.updateMessageBlock?.(mesId, msg, { rerenderMessage: true });
    } catch (_) {
      $(`#chat .mes[mesid="${mesId}"] .mes_text`).html('...');
    }
  }
  try {
    ctx.updateReasoningUI?.(mesId, { reset: true });
  } catch (_) {
    // 忽略
  }
  st.refreshSwipeUI(ctx, mesId);
}
