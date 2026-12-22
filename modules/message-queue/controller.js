/**
 * 消息队列纯 JS 模块控制器工厂：
 * 组装 store + dispatcher + 宿主事件，UI 挂载器由入口注入以便原生 node:test 零 Vue 依赖直测。
 */

import { acquireKeepAlive, releaseKeepAlive } from '../../shared/keep-alive.js';
import { isInBgLifecycleEvent } from '../../shared/generation.js';
import {
  captureCurrentChatTarget,
  computeChatKey,
  createQueueStore,
} from './store.js';
import {
  DISPATCH_DELAY_MS,
  createQueueDispatcher,
  setTextareaValue,
} from './dispatcher.js';

const STYLE_URL = new URL('./style.css', import.meta.url).href;
const QUEUE_KEEPALIVE_LEASE = 'message-queue:active';

export function createMessageQueueModule({
  mountUI = () => () => {},
  renderBar: renderBarUI = () => {},
} = {}) {
  const store = createQueueStore();
  let modCtx = null;

  const dispatcher = createQueueDispatcher({
    store,
    getModCtx: () => modCtx,
    onRenderBar: () => renderBar(),
  });

  function syncKeepAliveLease() {
    if (modCtx && store.hasActiveWork(dispatcher.getActiveDispatch())) {
      acquireKeepAlive(QUEUE_KEEPALIVE_LEASE);
    } else {
      releaseKeepAlive(QUEUE_KEEPALIVE_LEASE, { notify: false });
    }
  }

  function notifyQueueState() {
    if (!modCtx?.bus) return;
    modCtx.bus.emit('mq:state', store.getSnapshot(modCtx));
  }

  function renderBar() {
    if (!modCtx) return;
    const state = store.getState(modCtx);
    dispatcher.syncWatcher();
    syncKeepAliveLease();
    renderBarUI({
      state,
      hasActiveDispatch: Boolean(dispatcher.getActiveDispatch() || state.dispatching),
      sendButtonReady: dispatcher.isSendButtonReady(),
    });
    notifyQueueState();
  }

  function togglePauseBySlot(slotKey) {
    const state = store.getStateBySlot(slotKey);
    if (!state || !modCtx) return false;
    state.paused = !state.paused;
    if (state.paused) {
      state.deferred = false;
      if (state.chatKey === computeChatKey(modCtx)) {
        dispatcher.clearDispatchTimer();
        dispatcher.abortActiveDispatch(true);
      }
    } else {
      dispatcher.resumeSlotIfReady(state);
    }
    renderBar();
    return true;
  }

  function removeItemBySlot(slotKey, itemId) {
    const state = store.getStateBySlot(slotKey);
    if (!state || !modCtx) return false;
    const removed = store.removeItemFromState(state, itemId);
    if (!removed) return false;
    renderBar();
    return true;
  }

  function clearSlotByKey(slotKey) {
    const state = store.getStateBySlot(slotKey);
    if (!state || !modCtx) return false;
    if (state.chatKey === computeChatKey(modCtx)) {
      dispatcher.clearDispatchTimer();
      dispatcher.abortActiveDispatch(true);
    }
    store.clearState(state);
    renderBar();
    return true;
  }

  function enqueueFromTextarea() {
    const $ta = $('#send_textarea');
    if (!$ta.length) return false;
    const rawText = String($ta.val());
    if (!rawText.trim()) return false;

    const state = store.getState(modCtx);
    const bgService = modCtx.getService('background-generate');
    const liveTask = bgService?.getActiveLiveBranchTask?.();
    if (liveTask && liveTask.id) {
      state.anchor = {
        taskId: liveTask.id,
        startedIso: liveTask.startedIso || '',
        finishedIso: liveTask.finishedIso || '',
      };
    }
    const targetSnapshot = captureCurrentChatTarget(modCtx);
    if (targetSnapshot) {
      state.target = targetSnapshot;
    }

    store.pushItem(state, rawText);
    setTextareaValue('');
    $ta.trigger('focus');
    renderBar();

    if (
      dispatcher.isSendButtonReady() &&
      !state.paused &&
      !state.dispatching &&
      !dispatcher.getActiveDispatch()
    ) {
      if (state.anchor && typeof bgService?.submitSendAfterTask === 'function') {
        dispatcher.dispatchAnchoredQueue(state);
      } else {
        dispatcher.scheduleDispatch(80);
      }
    }
    return true;
  }

  function shouldQueueCurrentInput() {
    if (!modCtx) return false;
    const state = store.getState(modCtx);
    return (
      dispatcher.isGenerating() ||
      Boolean(dispatcher.getActiveDispatch()) ||
      state.dispatching ||
      (!state.paused && state.items.length > 0)
    );
  }

  function onDocumentKeyDown(e) {
    if (!modCtx) return;
    if (e.key !== 'Enter' || e.isComposing || e.shiftKey || e.ctrlKey || e.altKey || e.metaKey) {
      return;
    }
    const taEl = document.getElementById('send_textarea');
    if (!taEl || document.activeElement !== taEl) {
      return;
    }
    if (modCtx.st.isPopupOpen() || !modCtx.st.shouldSendOnEnter()) {
      return;
    }

    if (!shouldQueueCurrentInput()) {
      return;
    }

    if (!String($(taEl).val()).trim()) {
      return;
    }

    e.preventDefault();
    e.stopImmediatePropagation();
    enqueueFromTextarea();
  }

  function onDocumentClickCapture(e) {
    if (!modCtx || dispatcher.isSelfTriggeringSend()) return;
    const target = e.target;
    const targetEl = typeof target?.closest === 'function' ? target : target?.parentElement;
    if (!targetEl || typeof targetEl.closest !== 'function' || !targetEl.closest('#send_but')) {
      return;
    }
    if (modCtx.st.isPopupOpen() || !shouldQueueCurrentInput()) {
      return;
    }
    if (!String($('#send_textarea').val() ?? '').trim()) {
      return;
    }

    e.preventDefault();
    e.stopImmediatePropagation();
    enqueueFromTextarea();
  }

  function handleBarAction(action, id) {
    if (!modCtx) return;
    const slotKey = store.getCurrentSlotKey(modCtx);
    const state = store.getState(modCtx);

    switch (action) {
      case 'toggle-pause':
        togglePauseBySlot(slotKey);
        break;
      case 'clear':
        clearSlotByKey(slotKey);
        break;
      case 'up':
        if (store.moveItemInState(state, id, -1)) renderBar();
        break;
      case 'down':
        if (store.moveItemInState(state, id, 1)) renderBar();
        break;
      case 'edit': {
        const removed = store.removeItemFromState(state, id);
        if (removed) {
          const $ta = $('#send_textarea');
          const cur = String($ta.val());
          const nextVal = cur.trim() ? `${cur}\n${removed.text}` : removed.text;
          setTextareaValue(nextVal);
          $ta.trigger('focus');
          renderBar();
        }
        break;
      }
      case 'remove':
        removeItemBySlot(slotKey, id);
        break;
    }
  }

  function handleGenerationEnded() {
    if (isInBgLifecycleEvent()) return;
    renderBar();
    const state = store.getState(modCtx);
    if (!state.paused && !state.anchor && state.items.length > 0 && !dispatcher.getActiveDispatch()) {
      dispatcher.scheduleDispatch(DISPATCH_DELAY_MS);
    }
    dispatcher.flushDeferredQueues();
  }

  function handleGenerationStopped() {
    dispatcher.clearAllTimers();
    dispatcher.abortActiveDispatch(true);
    const state = store.getState(modCtx);
    if (state.items.length > 0 && !state.paused) {
      state.paused = true;
      toastr.info('生成已中止，待发队列已自动暂停', '消息队列');
    }
    renderBar();
  }

  function handleBgTaskDone(detail) {
    if (!modCtx || !detail?.id) return;
    const currentChatKey = computeChatKey(modCtx);

    for (const state of store.values()) {
      if (state.anchor?.taskId !== detail.id) continue;

      state.anchor = {
        taskId: detail.id,
        startedIso: detail.startedIso || state.anchor.startedIso || '',
        finishedIso: detail.finishedIso || state.anchor.finishedIso || '',
      };

      if (!state.paused && state.items.length > 0 && (state.chatKey === currentChatKey || state.target)) {
        dispatcher.dispatchAnchoredQueue(state);
      }
    }
    renderBar();
  }

  function handleBgTaskStoppedOrError(detail, isError = false) {
    if (!modCtx || !detail?.id) return;
    let pausedAny = false;
    for (const state of store.values()) {
      if (state.anchor?.taskId !== detail.id) continue;
      if (state.items.length > 0 && !state.paused) {
        state.paused = true;
        state.deferred = false;
        pausedAny = true;
      }
    }
    if (pausedAny) {
      toastr.info(isError ? '生成出错，该分支待发队列已自动暂停' : '生成已中止，该分支待发队列已自动暂停', '消息队列');
    }
    renderBar();
  }

  function handleChatChanged() {
    dispatcher.clearAllTimers();
    dispatcher.abortActiveDispatch(false);

    const bgService = modCtx?.getService?.('background-generate');
    const canBgCrossChat = Boolean(bgService && typeof bgService.submitSendAfterTask === 'function');
    const prevChatKey = store.getLastChatKey();

    if (prevChatKey) {
      for (const state of store.values()) {
        if (state.chatKey !== prevChatKey || state.items.length === 0) continue;
        if (canBgCrossChat && state.anchor && state.target) {
          continue;
        }
        state.paused = true;
      }
    }

    store.setLastChatKey(computeChatKey(modCtx));
    renderBar();
    dispatcher.flushDeferredQueues();
  }

  function handleBranchChanged() {
    dispatcher.clearDispatchTimer();
    renderBar();
  }

  const service = {
    getQueueSnapshot: () => store.getSnapshot(modCtx),
    shouldQueueInput: () => shouldQueueCurrentInput(),
    togglePauseSlot: togglePauseBySlot,
    removeItem: removeItemBySlot,
    clearSlot: clearSlotByKey,
  };

  return {
    id: 'message-queue',
    name: '消息队列',
    description: '生成回复期间可继续输入并按分支拓扑顺序排队发送，支持同聊天切分支与跨角色卡/聊天真·后台静默续发。',
    defaultSettings: {
      enabled: true,
    },
    service,

    enable(ctx) {
      modCtx = ctx;
      ctx.loadStyle(STYLE_URL);
      store.setLastChatKey(computeChatKey(ctx));

      ctx.onCleanup(
        mountUI({
          onAction: handleBarAction,
          onEnqueue: enqueueFromTextarea,
        }),
      );

      document.addEventListener('keydown', onDocumentKeyDown, true);
      ctx.onCleanup(() => document.removeEventListener('keydown', onDocumentKeyDown, true));
      document.addEventListener('click', onDocumentClickCapture, true);
      ctx.onCleanup(() => document.removeEventListener('click', onDocumentClickCapture, true));

      const bodyObserver = new MutationObserver(() => {
        const ready = dispatcher.isSendButtonReady();
        if (!ready && dispatcher.getActiveDispatch()) {
          dispatcher.confirmActiveDispatch();
        }
        renderBar();
        if (ready) {
          const state = store.getState(ctx);
          if (
            !state.paused &&
            !state.anchor &&
            state.items.length > 0 &&
            !dispatcher.getActiveDispatch() &&
            !dispatcher.hasPendingDispatchTimer()
          ) {
            dispatcher.scheduleDispatch(DISPATCH_DELAY_MS);
          }
        }
      });
      bodyObserver.observe(document.body, {
        attributes: true,
        attributeFilter: ['data-generating', 'data-swiping', 'data-bg-generating'],
      });
      ctx.onCleanup(() => bodyObserver.disconnect());

      ctx.onCleanup(ctx.bus.on('bg:task:done', detail => handleBgTaskDone(detail)));
      ctx.onCleanup(ctx.bus.on('bg:task:stopped', detail => handleBgTaskStoppedOrError(detail, false)));
      ctx.onCleanup(ctx.bus.on('bg:task:error', detail => handleBgTaskStoppedOrError(detail, true)));
      ctx.onCleanup(
        ctx.bus.on('bg:state', () => {
          const ready = dispatcher.isSendButtonReady();
          if (!ready && dispatcher.getActiveDispatch()) {
            dispatcher.confirmActiveDispatch();
          }
          renderBar();
        }),
      );
      ctx.onCleanup(ctx.bus.on('gs:branch:changed', () => handleBranchChanged()));

      const stCtx = ctx.st.getContext();
      const ev = stCtx.eventTypes || {};
      if (ev.MESSAGE_SENT) {
        ctx.onCleanup(
          ctx.st.on(ev.MESSAGE_SENT, () => {
            if (dispatcher.getActiveDispatch()) dispatcher.confirmActiveDispatch();
          }),
        );
      }
      if (ev.MESSAGE_SWIPED) {
        ctx.onCleanup(ctx.st.on(ev.MESSAGE_SWIPED, handleBranchChanged));
      }
      if (ev.GENERATION_ENDED) {
        ctx.onCleanup(ctx.st.on(ev.GENERATION_ENDED, handleGenerationEnded));
      }
      if (ev.GENERATION_STOPPED) {
        ctx.onCleanup(ctx.st.on(ev.GENERATION_STOPPED, handleGenerationStopped));
      }
      if (ev.CHAT_CHANGED) {
        ctx.onCleanup(ctx.st.on(ev.CHAT_CHANGED, handleChatChanged));
      }

      renderBar();
      ctx.onCleanup(() => releaseKeepAlive(QUEUE_KEEPALIVE_LEASE, { notify: false }));
    },

    disable() {
      dispatcher.resetRuntime();
      const prevBus = modCtx?.bus;
      modCtx = null;
      releaseKeepAlive(QUEUE_KEEPALIVE_LEASE, { notify: false });
      prevBus?.emit('mq:state', { totalCount: 0, activeCount: 0, pausedCount: 0, slots: [] });
    },
  };
}
