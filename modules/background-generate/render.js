import { st } from '../../core/st-bridge.js';
import { LOG } from './state.js';

const STREAM_RENDER_INTERVAL_MS = 60;

export function buildAiPlaceholder(ctx, ch, startedAt) {
  const sendDate = ctx.humanizedDateTime();
  const genStarted = new Date(startedAt).toISOString();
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
    swipe_info: [
      {
        send_date: sendDate,
        gen_started: genStarted,
        gen_finished: null,
        extra: {},
      },
    ],
    extra: {
      api: ctx.mainApi,
      model: ctx.getChatCompletionModel?.() || '',
    },
  };
}

export function isTaskVisibleInDom(task) {
  if (st.computeCurrentChatKey() !== task.chatKey) return false;
  const ctx = st.getContext();
  const msg = ctx.chat?.[task.targetMesId];
  if (!msg) return false;
  st.ensureMessageSwipesInitialized(msg);
  return msg.swipe_id === task.swipeIndex;
}

export function applyTaskProgressToLiveChat(task, { isFinal = false } = {}) {
  if (st.computeCurrentChatKey() !== task.chatKey) return;
  const ctx = st.getContext();
  const msg = ctx.chat?.[task.targetMesId];
  if (!msg) return;

  st.ensureMessageSwipesInitialized(msg);
  const displayText = task.text || (isFinal ? '' : '...');
  const reasoningDuration =
    task.reasoning && task.reasoningStartedAt
      ? (task.reasoningFinishedAt || Date.now()) - task.reasoningStartedAt
      : null;

  while (msg.swipes.length <= task.swipeIndex) {
    msg.swipes.push('');
  }
  while (msg.swipe_info.length <= task.swipeIndex) {
    msg.swipe_info.push({ extra: {} });
  }

  msg.swipes[task.swipeIndex] = displayText;
  const swipeInfo = msg.swipe_info[task.swipeIndex] || (msg.swipe_info[task.swipeIndex] = {});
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
  if (isFinal) {
    swipeInfo.gen_finished = new Date().toISOString();
  }

  // 仅当用户当前正停在该 swipe 槽位上时，同步顶层字段并刷新 DOM
  if (msg.swipe_id !== task.swipeIndex) {
    if (isFinal) {
      st.refreshSwipeUI(ctx, task.targetMesId);
    }
    return;
  }

  msg.mes = displayText;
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
  if (isFinal) {
    msg.gen_finished = new Date().toISOString();
  }

  const $mes = $(`#chat .mes[mesid="${task.targetMesId}"]`);
  if (!$mes.length) return;

  if (isFinal) {
    try {
      ctx.updateMessageBlock(task.targetMesId, msg, { rerenderMessage: true });
    } catch (err) {
      console.warn(LOG, 'updateMessageBlock 失败，回退手动渲染', err);
      $mes.find('.mes_text').html(ctx.messageFormatting(displayText, task.chName, false, false, task.targetMesId));
    }
    if (task.reasoning) {
      try {
        ctx.updateReasoningUI(task.targetMesId);
      } catch (_) {
        // 忽略
      }
    }
    st.refreshSwipeUI(ctx, task.targetMesId);
  } else {
    const html = ctx.messageFormatting(displayText, task.chName, false, false, task.targetMesId);
    $mes.find('.mes_text').html(html);
    if (task.reasoning) {
      try {
        ctx.updateReasoningUI?.(task.targetMesId);
      } catch (_) {
        // 忽略
      }
    }
  }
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
