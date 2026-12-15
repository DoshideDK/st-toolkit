/**
 * 消息队列派发调度器：
 * - 后台锚定续发（同聊天 / 隐藏分支 / 跨聊天静默续发）
 * - 原生生成降级派发、草稿保留与重试兜底轮询
 */

import {
  captureCurrentChatTarget,
  computeBranchKey,
  computeChatKey,
  makeSlotKey,
  resetEmptySlot,
} from './store.js';

const LOG = '[消息队列]';
export const DISPATCH_DELAY_MS = 350;
const WATCH_INTERVAL_MS = 350;
const RETRY_INTERVAL_MS = 900;
const MAX_RETRIES = 3;

export function setTextareaValue(text) {
  const $ta = $('#send_textarea');
  if (!$ta.length) return;
  $ta.val(text);
  $ta[0].dispatchEvent(new Event('input', { bubbles: true }));
}

export function createQueueDispatcher({ store, getModCtx, onRenderBar }) {
  let dispatchTimer = null;
  let watchTimer = null;
  let retryTimer = null;
  let activeDispatch = null;
  let selfTriggeringSend = false;

  function isSendButtonReady() {
    const modCtx = getModCtx();
    if (!modCtx) return false;
    const bgService = modCtx.getService('background-generate');
    if (modCtx.st.isNativeBusy() || bgService?.isChatBusy?.()) {
      return false;
    }
    const sendBut = document.getElementById('send_but');
    if (!sendBut || sendBut.classList.contains('displayNone')) {
      return false;
    }
    const style = window.getComputedStyle(sendBut);
    return style.display !== 'none' && style.visibility !== 'hidden';
  }

  function isGenerating() {
    return !isSendButtonReady();
  }

  function clearDispatchTimer() {
    if (dispatchTimer !== null) {
      window.clearTimeout(dispatchTimer);
      dispatchTimer = null;
    }
  }

  function clearRetryTimer() {
    if (retryTimer !== null) {
      window.clearTimeout(retryTimer);
      retryTimer = null;
    }
  }

  function stopWatcher() {
    if (watchTimer !== null) {
      window.clearInterval(watchTimer);
      watchTimer = null;
    }
  }

  function clearAllTimers() {
    clearDispatchTimer();
    clearRetryTimer();
    stopWatcher();
  }

  function restoreDraftIfEmpty(draftInfo) {
    if (!draftInfo || !draftInfo.draft) return;
    const $ta = $('#send_textarea');
    if (!$ta.length) return;
    if (String($ta.val()) === '') {
      setTextareaValue(draftInfo.draft);
      try {
        if (typeof draftInfo.selStart === 'number' && typeof draftInfo.selEnd === 'number') {
          $ta[0].setSelectionRange(draftInfo.selStart, draftInfo.selEnd);
        }
      } catch (_) {
        // 忽略
      }
    }
  }

  function confirmActiveDispatch() {
    if (!activeDispatch) return;
    const finished = activeDispatch;
    activeDispatch = null;
    clearRetryTimer();

    const state = store.getStateBySlot(finished.slotKey);
    if (state) {
      const idx = state.items.findIndex(x => x.id === finished.item.id);
      if (idx !== -1) {
        state.items.splice(idx, 1);
      }
    }

    console.debug(LOG, '队首消息已确认发出', finished.item.id);
    window.setTimeout(() => {
      if (!getModCtx()) return;
      restoreDraftIfEmpty(finished.draftInfo);
      onRenderBar();
    }, 60);
    onRenderBar();
  }

  function abortActiveDispatch(restoreDraft = true) {
    if (!activeDispatch) return;
    const aborted = activeDispatch;
    activeDispatch = null;
    clearRetryTimer();
    const modCtx = getModCtx();
    if (restoreDraft && modCtx && store.getCurrentSlotKey(modCtx) === aborted.slotKey) {
      const nowText = String($('#send_textarea').val());
      if (nowText === aborted.item.text) {
        setTextareaValue(aborted.draftInfo.draft || '');
      }
    }
  }

  function syncWatcher() {
    const modCtx = getModCtx();
    if (!modCtx) {
      stopWatcher();
      return;
    }
    const state = store.getState(modCtx);
    const shouldWatch = state.items.length > 0 && !state.paused && !state.anchor;
    if (shouldWatch && watchTimer === null) {
      watchTimer = window.setInterval(() => {
        const liveCtx = getModCtx();
        if (!liveCtx) {
          stopWatcher();
          return;
        }
        const cur = store.getState(liveCtx);
        if (cur.items.length === 0 || cur.paused || cur.anchor) {
          stopWatcher();
          return;
        }
        if (activeDispatch) {
          const taVal = String($('#send_textarea').val());
          if (!isSendButtonReady() || taVal !== activeDispatch.item.text) {
            confirmActiveDispatch();
          }
          return;
        }
        if (dispatchTimer === null && isSendButtonReady() && !liveCtx.st.isPopupOpen()) {
          tryDispatchNext();
        }
      }, WATCH_INTERVAL_MS);
    } else if (!shouldWatch && watchTimer !== null) {
      stopWatcher();
    }
  }

  function advanceSlotAfterBgSubmit(state, itemId, { taskId, startedIso, refreshTargetCtx = null }) {
    const idx = state.items.findIndex(x => x.id === itemId);
    if (idx !== -1) {
      state.items.splice(idx, 1);
    }
    if (state.items.length > 0) {
      state.anchor = {
        taskId,
        startedIso: startedIso || new Date().toISOString(),
        finishedIso: '',
      };
      if (refreshTargetCtx) {
        const targetSnapshot = captureCurrentChatTarget(refreshTargetCtx);
        if (targetSnapshot) {
          state.target = targetSnapshot;
        }
      }
    } else {
      resetEmptySlot(state);
    }
  }

  async function dispatchAnchoredQueue(state) {
    const modCtx = getModCtx();
    if (!modCtx || !state) return false;
    if (state.paused || state.dispatching || state.items.length === 0) return false;

    const isSameChat = state.chatKey === computeChatKey(modCtx);
    if (!isSameChat && !state.target) return false;

    const bgService = modCtx.getService('background-generate');
    if (!bgService || typeof bgService.submitSendAfterTask !== 'function' || !state.anchor) {
      return false;
    }

    const ctx = modCtx.st.getContext();
    if (ctx.onlineStatus === 'no_connection') {
      state.paused = true;
      state.deferred = false;
      onRenderBar();
      toastr.warning('当前未连接 API，待发队列已暂停', '消息队列');
      return false;
    }

    const item = state.items[0];
    if (!item) return false;

    state.dispatching = true;
    state.deferred = false;
    onRenderBar();

    try {
      const res = await bgService.submitSendAfterTask(state.anchor, item.text, isSameChat ? null : state.target);
      if (!getModCtx()) return false;

      if (res && res.deferred) {
        state.deferred = true;
        if (res.reason === 'group') {
          toastr.info(
            `「${state.target?.chName || '后台'}」的待发队列已暂挂，切出群聊后将自动继续`,
            '消息队列',
          );
        }
        return false;
      }

      if (res && res.taskId) {
        advanceSlotAfterBgSubmit(state, item.id, {
          taskId: res.taskId,
          startedIso: res.startedIso,
        });
        return true;
      }

      state.paused = true;
      toastr.warning('原分支定位失败或无法续发，待发队列已暂停', '消息队列');
      return false;
    } catch (err) {
      console.warn(LOG, '后台拓扑续发异常:', err);
      state.paused = true;
      return false;
    } finally {
      state.dispatching = false;
      onRenderBar();
    }
  }

  function flushDeferredQueues() {
    const modCtx = getModCtx();
    if (!modCtx) return;
    const ctx = modCtx.st.getContext();
    if (ctx.groupId || modCtx.st.isNativeBusy()) return;

    for (const state of store.values()) {
      if (!state.deferred || state.paused || state.dispatching || state.items.length === 0) continue;
      if (!state.anchor) {
        state.deferred = false;
        continue;
      }
      dispatchAnchoredQueue(state);
    }
  }

  function scheduleDispatch(delayMs = DISPATCH_DELAY_MS) {
    clearDispatchTimer();
    const modCtx = getModCtx();
    if (!modCtx) return;
    const state = store.getState(modCtx);
    if (state.paused || state.items.length === 0 || state.dispatching || activeDispatch) {
      return;
    }
    if (state.anchor) {
      return;
    }
    dispatchTimer = window.setTimeout(() => {
      dispatchTimer = null;
      if (!getModCtx()) return;
      tryDispatchNext();
    }, delayMs);
  }

  function triggerSendClick() {
    const bgService = getModCtx()?.getService('background-generate');
    if (bgService?.trySendFromTextarea?.()) {
      return;
    }
    const sendBut = document.getElementById('send_but');
    if (!sendBut) return;
    selfTriggeringSend = true;
    try {
      $('#send_but').trigger('click');
    } finally {
      selfTriggeringSend = false;
    }
  }

  function scheduleRetryCheck() {
    clearRetryTimer();
    retryTimer = window.setTimeout(() => {
      retryTimer = null;
      const modCtx = getModCtx();
      if (!activeDispatch || !modCtx) return;

      const { item, slotKey } = activeDispatch;
      if (store.getCurrentSlotKey(modCtx) !== slotKey) {
        abortActiveDispatch(false);
        onRenderBar();
        return;
      }

      const nowText = String($('#send_textarea').val());
      if (!isSendButtonReady() || nowText !== item.text) {
        confirmActiveDispatch();
        return;
      }

      if (activeDispatch.attempts < MAX_RETRIES) {
        activeDispatch.attempts += 1;
        console.debug(LOG, `重试触发发送 (${activeDispatch.attempts}/${MAX_RETRIES})`, item.id);
        triggerSendClick();
        scheduleRetryCheck();
      } else {
        const state = store.getStateBySlot(slotKey);
        if (state) state.paused = true;
        abortActiveDispatch(true);
        onRenderBar();
        toastr.warning('自动发送队列消息未响应，已暂停队列，可点击继续重试', '消息队列');
      }
    }, RETRY_INTERVAL_MS);
  }

  async function tryDispatchNext() {
    const modCtx = getModCtx();
    if (!modCtx) return;
    const chatKey = computeChatKey(modCtx);
    const branchKey = computeBranchKey(modCtx);
    const slotKey = makeSlotKey(chatKey, branchKey);
    const state = store.getState(modCtx, chatKey, branchKey);

    if (state.paused || state.items.length === 0 || state.dispatching || activeDispatch) {
      return;
    }
    if (state.anchor) {
      await dispatchAnchoredQueue(state);
      return;
    }
    if (!isSendButtonReady() || modCtx.st.isPopupOpen()) {
      return;
    }

    const ctx = modCtx.st.getContext();
    if (ctx.onlineStatus === 'no_connection') {
      state.paused = true;
      onRenderBar();
      toastr.warning('当前未连接 API，待发队列已暂停', '消息队列');
      return;
    }

    const item = state.items[0];
    if (!item) return;

    const bgService = modCtx.getService('background-generate');
    if (bgService && typeof bgService.submitSend === 'function' && modCtx.st.isSingleCharChatReady()) {
      state.dispatching = true;
      onRenderBar();
      try {
        const taskId = await bgService.submitSend(item.text);
        if (taskId) {
          const active = bgService.getActiveLiveBranchTask?.();
          advanceSlotAfterBgSubmit(state, item.id, {
            taskId,
            startedIso: active?.id === taskId ? active.startedIso : new Date().toISOString(),
            refreshTargetCtx: modCtx,
          });
          return;
        }
      } finally {
        state.dispatching = false;
        onRenderBar();
      }
    }

    const $ta = $('#send_textarea');
    if (!$ta.length) return;

    const currentDraft = String($ta.val());
    const taEl = $ta[0];
    const draftInfo = {
      draft: currentDraft,
      selStart: taEl.selectionStart,
      selEnd: taEl.selectionEnd,
    };

    activeDispatch = { item, slotKey, draftInfo, attempts: 0 };
    onRenderBar();

    console.debug(LOG, '派发队首消息', item.id);
    setTextareaValue(item.text);
    triggerSendClick();
    scheduleRetryCheck();
  }

  /**
   * 解除暂停后检查并立即尝试恢复该槽位派发（供面板按钮与对外 service 共用）。
   */
  function resumeSlotIfReady(state) {
    const modCtx = getModCtx();
    if (!modCtx || !state || state.items.length === 0 || state.dispatching) return;
    state.deferred = false;
    const bgService = modCtx.getService('background-generate');
    if (state.anchor && typeof bgService?.submitSendAfterTask === 'function') {
      const stillRunning = (bgService.getActiveTasksForChat?.(state.chatKey) || []).some(
        t => t.id === state.anchor.taskId,
      );
      if (!stillRunning) {
        dispatchAnchoredQueue(state);
      }
    } else if (state.chatKey === computeChatKey(modCtx) && isSendButtonReady() && !activeDispatch) {
      scheduleDispatch(80);
    }
  }

  function resetRuntime() {
    clearAllTimers();
    activeDispatch = null;
  }

  return {
    getActiveDispatch: () => activeDispatch,
    isSelfTriggeringSend: () => selfTriggeringSend,
    hasPendingDispatchTimer: () => dispatchTimer !== null,
    isSendButtonReady,
    isGenerating,
    clearDispatchTimer,
    clearAllTimers,
    syncWatcher,
    confirmActiveDispatch,
    abortActiveDispatch,
    dispatchAnchoredQueue,
    flushDeferredQueues,
    scheduleDispatch,
    tryDispatchNext,
    resumeSlotIfReady,
    resetRuntime,
  };
}
