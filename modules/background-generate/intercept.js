import { st } from '../../core/st-bridge.js';
import {
  LOG,
  isLiveBranchBusy,
  isPreppingPrompt,
  runtime,
  whenPrepIdle,
} from './state.js';
import {
  getInterceptableLastSwipeMesId,
  launchBackgroundRegenerate,
  launchBackgroundSend,
  launchBackgroundSwipe,
} from './runner.js';

function isContinueOnSendCondition(ctx, text) {
  if (!ctx.powerUserSettings?.continue_on_send) return false;
  if (st.hasPendingFileAttachment()) return false;
  if (String(text ?? '') !== '') return false;
  if (ctx.groupId) return false;
  if (!Array.isArray(ctx.chat) || ctx.chat.length === 0) return false;
  const lastMsg = ctx.chat[ctx.chat.length - 1];
  return Boolean(lastMsg && !lastMsg.is_user && !lastMsg.is_system);
}

export function shouldInterceptSend({ allowEmpty = false } = {}) {
  if (runtime.isSendStarting) return false;
  if (!st.isSingleCharChatReady()) return false;
  if (st.isPopupOpen()) return false;
  if (st.isNativeBusy()) return false;
  const ctx = st.getContext();
  if (!st.getCurrentChatFileName(ctx)) return false;
  if (st.hasPendingFileAttachment()) return false;
  if (isLiveBranchBusy(st.computeCurrentChatKey())) return false;

  const text = String($('#send_textarea').val() ?? '');
  if (isContinueOnSendCondition(ctx, text)) return false;
  if (!allowEmpty && !text.trim()) return false;
  if (text.trimStart().startsWith('/')) return false;
  return true;
}

function shouldInterceptRegenerate() {
  if (runtime.isSendStarting) return false;
  if (!st.isSingleCharChatReady()) return false;
  if (st.isPopupOpen()) return false;
  if (st.isNativeBusy()) return false;
  const ctx = st.getContext();
  if (!st.getCurrentChatFileName(ctx)) return false;
  return true;
}

async function handleCtrlEnterRegenerate() {
  const ctx = st.getContext();
  const skipConfirm = ctx.accountStorage?.getItem?.('RegenerateWithCtrlEnter') === 'true';
  if (!skipConfirm && ctx.Popup?.show?.confirm) {
    let dontAskAgain = false;
    const confirmed = await ctx.Popup.show.confirm(
      'Regenerate Message',
      'Are you sure you want to regenerate the latest message?',
      {
        customInputs: [{ id: 'regenerateWithCtrlEnter', label: "Don't ask again" }],
        onClose: popup => {
          dontAskAgain = Boolean(popup?.inputResults?.get?.('regenerateWithCtrlEnter') ?? false);
        },
      },
    );
    if (!confirmed) return;
    if (dontAskAgain) {
      ctx.accountStorage?.setItem?.('RegenerateWithCtrlEnter', 'true');
    }
  }
  launchBackgroundRegenerate();
}

function hasExistingNextSwipe() {
  const ctx = st.getContext();
  if (!Array.isArray(ctx.chat) || ctx.chat.length === 0) return false;
  const msg = ctx.chat[ctx.chat.length - 1];
  if (!msg || msg.is_user || msg.is_system) return false;
  const swipesLen = Array.isArray(msg.swipes) && msg.swipes.length > 0 ? msg.swipes.length : 1;
  const curSwipeId = typeof msg.swipe_id === 'number' ? msg.swipe_id : 0;
  return curSwipeId < swipesLen - 1;
}

function isInputElementFocused() {
  const active = document.activeElement;
  if (!active) return false;
  const tag = active.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
  return Boolean(active.isContentEditable);
}

function onDocumentKeyDown(e) {
  if (e.isComposing) return;

  // 1. Enter / Ctrl+Enter 发送与重生成
  if (e.key === 'Enter' && !e.shiftKey && !e.altKey && !e.metaKey) {
    if (e.ctrlKey) {
      if ($('.mes_edit_done:visible, .mes_reasoning_edit_done:visible').length > 0) return;

      const text = String($('#send_textarea').val() ?? '');
      if (text.trim() !== '') {
        if (!shouldInterceptSend({ allowEmpty: false })) return;
        e.preventDefault();
        e.stopImmediatePropagation();
        launchBackgroundSend(text);
        return;
      }

      if (st.isSingleCharChatReady() && !st.isPopupOpen() && !st.isNativeBusy()) {
        if (isLiveBranchBusy(st.computeCurrentChatKey())) {
          e.preventDefault();
          e.stopImmediatePropagation();
          return;
        }
        if (shouldInterceptRegenerate()) {
          e.preventDefault();
          e.stopImmediatePropagation();
          handleCtrlEnterRegenerate();
          return;
        }
      }
      return;
    }

    if (!st.shouldSendOnEnter()) return;

    const taEl = document.getElementById('send_textarea');
    if (!taEl || document.activeElement !== taEl) return;

    const text = String($(taEl).val() ?? '');
    if (runtime.isSendStarting || (isLiveBranchBusy(st.computeCurrentChatKey()) && !text.trim())) {
      e.preventDefault();
      e.stopImmediatePropagation();
      return;
    }

    if (!shouldInterceptSend({ allowEmpty: true })) return;

    e.preventDefault();
    e.stopImmediatePropagation();
    launchBackgroundSend(text);
    return;
  }

  // 1.5 当前聊天正在后台生成时，屏蔽 Alt+Enter（原生 Continue）
  if (e.key === 'Enter' && e.altKey && !e.shiftKey && !e.metaKey) {
    if (runtime.isSendStarting || isLiveBranchBusy(st.computeCurrentChatKey())) {
      e.preventDefault();
      e.stopImmediatePropagation();
      return;
    }
  }

  // 2. 键盘左右箭头
  if ((e.key === 'ArrowRight' || e.key === 'ArrowLeft') && !e.shiftKey && !e.ctrlKey && !e.altKey && !e.metaKey) {
    if (isInputElementFocused()) return;
    if (String($('#send_textarea').val() ?? '') !== '') return;
    if ($('#character_popup').is(':visible')) return;
    if ($('#shadow_select_chat_popup').is(':visible')) return;
    if (document.body.classList.contains('nGY2_body_scrollbar')) return;

    if (isPreppingPrompt()) {
      const key = e.key;
      const originChatKey = st.computeCurrentChatKey();
      e.preventDefault();
      e.stopImmediatePropagation();
      whenPrepIdle().finally(() => {
        if (runtime.destroyed || st.computeCurrentChatKey() !== originChatKey) return;
        if (key === 'ArrowRight') {
          const mesId = getInterceptableLastSwipeMesId();
          if (mesId !== -1) {
            launchBackgroundSwipe(mesId);
          } else if (hasExistingNextSwipe()) {
            runtime.ignoreSyntheticSwipeRightUntil = Date.now() + 200;
            $('.swipe_right:last').trigger('click');
          }
        } else {
          $('.swipe_left:last').trigger('click');
        }
      });
      return;
    }

    if (e.key === 'ArrowRight') {
      const mesId = getInterceptableLastSwipeMesId();
      if (mesId === -1) {
        if (hasExistingNextSwipe()) {
          runtime.ignoreSyntheticSwipeRightUntil = Date.now() + 200;
        }
        return;
      }

      e.preventDefault();
      e.stopImmediatePropagation();
      launchBackgroundSwipe(mesId);
    }
  }
}

function onDocumentClickCapture(e) {
  const target = e.target;
  const targetEl = target instanceof Element ? target : target?.parentElement;
  if (!targetEl) return;

  // 1. 拦截正常发送按钮（#send_but）
  const sendBtn = targetEl.closest('#send_but');
  if (sendBtn) {
    const text = String($('#send_textarea').val() ?? '');
    if (runtime.isSendStarting || (isLiveBranchBusy(st.computeCurrentChatKey()) && !text.trim())) {
      e.preventDefault();
      e.stopImmediatePropagation();
      return;
    }
    if (!shouldInterceptSend({ allowEmpty: true })) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    launchBackgroundSend(text);
    return;
  }

  // 2. 拦截选项菜单的「重新生成」（#option_regenerate）
  const regenBtn = targetEl.closest('#option_regenerate');
  if (regenBtn) {
    if (st.isSingleCharChatReady() && !st.isPopupOpen() && !st.isNativeBusy()) {
      if (isLiveBranchBusy(st.computeCurrentChatKey())) {
        e.preventDefault();
        e.stopImmediatePropagation();
        $('#options').hide();
        return;
      }
      if (shouldInterceptRegenerate()) {
        e.preventDefault();
        e.stopImmediatePropagation();
        $('#options').hide();
        launchBackgroundRegenerate();
        return;
      }
    }
  }
}

function bindPrioritySwipeHandlers() {
  const $doc = $(document);
  $doc.off('.bgGenSwipe');

  const handleSwipeRight = function (e) {
    if (!e.isTrusted && Date.now() < runtime.ignoreSyntheticSwipeRightUntil) {
      return;
    }
    if (isPreppingPrompt()) {
      const originChatKey = st.computeCurrentChatKey();
      e.preventDefault();
      e.stopImmediatePropagation();
      whenPrepIdle().finally(() => {
        if (runtime.destroyed || st.computeCurrentChatKey() !== originChatKey) return;
        const mesId = getInterceptableLastSwipeMesId();
        if (mesId !== -1) {
          launchBackgroundSwipe(mesId);
        } else if (hasExistingNextSwipe()) {
          runtime.ignoreSyntheticSwipeRightUntil = Date.now() + 250;
          $('.swipe_right:last').trigger('click');
        }
      });
      return;
    }

    const mesEl = this.closest('.mes');
    if (!mesEl) return;
    const mesId = Number(mesEl.getAttribute('mesid'));
    const interceptableId = getInterceptableLastSwipeMesId();

    if (interceptableId !== -1 && mesId === interceptableId) {
      e.preventDefault();
      e.stopImmediatePropagation();
      launchBackgroundSwipe(mesId);
      return;
    }

    if (hasExistingNextSwipe()) {
      runtime.ignoreSyntheticSwipeRightUntil = Date.now() + 250;
    }
  };

  const handleSwipeLeft = function (e) {
    if (!isPreppingPrompt()) return;
    const originChatKey = st.computeCurrentChatKey();
    e.preventDefault();
    e.stopImmediatePropagation();
    whenPrepIdle().finally(() => {
      if (runtime.destroyed || st.computeCurrentChatKey() !== originChatKey) return;
      $('.swipe_left:last').trigger('click');
    });
  };

  $doc.on('click.bgGenSwipe', '.last_mes .swipe_right', handleSwipeRight);
  $doc.on('click.bgGenSwipe', '.last_mes .swipe_left', handleSwipeLeft);

  try {
    const jq = window.jQuery || $;
    const clickEvents = jq?._data?.(document, 'events')?.click;
    if (Array.isArray(clickEvents) && clickEvents.length >= 2) {
      const ours = [];
      for (let i = clickEvents.length - 1; i >= 0; i--) {
        if (clickEvents[i]?.namespace === 'bgGenSwipe') {
          ours.unshift(clickEvents.splice(i, 1)[0]);
        }
      }
      if (ours.length > 0) {
        clickEvents.unshift(...ours);
      }
    }
  } catch (err) {
    console.warn(LOG, '提升 swipe 处理器优先级失败:', err);
  }
}

export function installInterceptors() {
  document.addEventListener('keydown', onDocumentKeyDown, true);
  document.addEventListener('click', onDocumentClickCapture, true);
  bindPrioritySwipeHandlers();

  return () => {
    document.removeEventListener('keydown', onDocumentKeyDown, true);
    document.removeEventListener('click', onDocumentClickCapture, true);
    $(document).off('.bgGenSwipe');
  };
}
