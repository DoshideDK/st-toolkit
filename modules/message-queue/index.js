/**
 * 消息队列 (Message Queue)
 *
 * 1. AI 生成回复期间（含后台生成），仍可在输入框继续打字并按 Enter 或点击按钮加入待发队列。
 * 2. 回复完成后严格按 FIFO 顺序逐条发送（不合并），并自动保护输入框草稿。
 * 3. 按角色/聊天隔离队列；手动中止生成或切换聊天时自动暂停队列，防止误发。
 */
import { mountQueueUI, renderQueueBar } from './ui.js';

const LOG = '[消息队列]';
const STYLE_URL = new URL('./style.css', import.meta.url).href;

const DISPATCH_DELAY_MS = 350;
const WATCH_INTERVAL_MS = 350;
const RETRY_INTERVAL_MS = 900;
const MAX_RETRIES = 3;

const queuesByChat = new Map();
let nextItemId = 1;
let lastChatKey = '';

let dispatchTimer = null;
let watchTimer = null;
let retryTimer = null;
let activeDispatch = null;

let modCtx = null;

function computeChatKey() {
  const ctx = modCtx.st.getContext();
  const chatId = ctx.getCurrentChatId?.() ?? ctx.chatId ?? '';
  if (ctx.groupId) {
    return `group:${ctx.groupId}:${chatId}`;
  }
  if (ctx.characterId !== undefined && ctx.characterId !== null) {
    return `char:${ctx.characterId}:${chatId}`;
  }
  return `none:${chatId}`;
}

function getState(chatKey = computeChatKey()) {
  lastChatKey = chatKey;
  if (!queuesByChat.has(chatKey)) {
    queuesByChat.set(chatKey, { items: [], paused: false });
  }
  return queuesByChat.get(chatKey);
}

function isSendButtonReady() {
  if (!modCtx) return false;
  const bgService = modCtx.getService('background-generate');
  if (
    document.body.dataset.generating === 'true' ||
    document.body.dataset.swiping === 'true' ||
    document.body.dataset.bgGenerating === 'true' ||
    bgService?.isChatBusy?.()
  ) {
    return false;
  }
  const mesStop = document.getElementById('mes_stop');
  if (mesStop && window.getComputedStyle(mesStop).display !== 'none') {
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

function setTextareaValue(text) {
  const $ta = $('#send_textarea');
  if (!$ta.length) return;
  $ta.val(text);
  $ta[0].dispatchEvent(new Event('input', { bubbles: true }));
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

function syncWatcher() {
  const state = getState();
  const shouldWatch = state.items.length > 0 && !state.paused;
  if (shouldWatch && watchTimer === null) {
    watchTimer = window.setInterval(() => {
      if (!modCtx) {
        stopWatcher();
        return;
      }
      const cur = getState();
      if (cur.items.length === 0 || cur.paused) {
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
      if (dispatchTimer === null && isSendButtonReady() && !modCtx.st.isPopupOpen()) {
        tryDispatchNext();
      }
    }, WATCH_INTERVAL_MS);
  } else if (!shouldWatch && watchTimer !== null) {
    stopWatcher();
  }
}

function renderBar() {
  if (!modCtx) return;
  const state = getState();
  syncWatcher();
  renderQueueBar({
    state,
    hasActiveDispatch: Boolean(activeDispatch),
    sendButtonReady: isSendButtonReady(),
  });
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

  const state = getState(finished.chatKey);
  const idx = state.items.findIndex(x => x.id === finished.item.id);
  if (idx !== -1) {
    state.items.splice(idx, 1);
  }

  console.debug(LOG, '队首消息已确认发出', finished.item.id);
  window.setTimeout(() => {
    if (!modCtx) return;
    restoreDraftIfEmpty(finished.draftInfo);
    renderBar();
  }, 60);
  renderBar();
}

function abortActiveDispatch(restoreDraft = true) {
  if (!activeDispatch) return;
  const aborted = activeDispatch;
  activeDispatch = null;
  clearRetryTimer();
  if (restoreDraft && modCtx && computeChatKey() === aborted.chatKey) {
    const nowText = String($('#send_textarea').val());
    if (nowText === aborted.item.text) {
      setTextareaValue(aborted.draftInfo.draft || '');
    }
  }
}

function enqueueFromTextarea() {
  const $ta = $('#send_textarea');
  if (!$ta.length) return false;
  const rawText = String($ta.val());
  if (!rawText.trim()) return false;

  const state = getState();
  state.items.push({ id: nextItemId++, text: rawText });
  setTextareaValue('');
  $ta.trigger('focus');
  renderBar();

  if (isSendButtonReady() && !state.paused && !activeDispatch) {
    scheduleDispatch(80);
  }
  return true;
}

function scheduleDispatch(delayMs = DISPATCH_DELAY_MS) {
  clearDispatchTimer();
  const state = getState();
  if (state.paused || state.items.length === 0 || activeDispatch) {
    return;
  }
  dispatchTimer = window.setTimeout(() => {
    dispatchTimer = null;
    if (!modCtx) return;
    tryDispatchNext();
  }, delayMs);
}

function triggerSendClick() {
  const bgService = modCtx?.getService('background-generate');
  if (bgService?.trySendFromTextarea?.()) {
    return;
  }
  const sendBut = document.getElementById('send_but');
  if (!sendBut) return;
  $('#send_but').trigger('click');
}

function scheduleRetryCheck() {
  clearRetryTimer();
  retryTimer = window.setTimeout(() => {
    retryTimer = null;
    if (!activeDispatch || !modCtx) return;

    const { item, chatKey } = activeDispatch;
    if (computeChatKey() !== chatKey) {
      abortActiveDispatch(false);
      renderBar();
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
      const state = getState(chatKey);
      state.paused = true;
      abortActiveDispatch(true);
      renderBar();
      toastr.warning('自动发送队列消息未响应，已暂停队列（可点击继续重试）', '消息队列');
    }
  }, RETRY_INTERVAL_MS);
}

function tryDispatchNext() {
  if (!modCtx) return;
  const targetChatKey = computeChatKey();
  const state = getState(targetChatKey);

  if (state.paused || state.items.length === 0 || activeDispatch) {
    return;
  }
  if (!isSendButtonReady() || modCtx.st.isPopupOpen()) {
    return;
  }

  const ctx = modCtx.st.getContext();
  if (ctx.onlineStatus === 'no_connection') {
    state.paused = true;
    renderBar();
    toastr.warning('当前未连接 API，待发队列已暂停', '消息队列');
    return;
  }

  const $ta = $('#send_textarea');
  if (!$ta.length) return;

  const item = state.items[0];
  if (!item) return;

  const currentDraft = String($ta.val());
  const taEl = $ta[0];
  const draftInfo = {
    draft: currentDraft,
    selStart: taEl.selectionStart,
    selEnd: taEl.selectionEnd,
  };

  activeDispatch = { item, chatKey: targetChatKey, draftInfo, attempts: 0 };
  renderBar();

  console.debug(LOG, '派发队首消息', item.id);
  setTextareaValue(item.text);
  triggerSendClick();
  scheduleRetryCheck();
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

  const state = getState();
  const shouldQueue = isGenerating() || Boolean(activeDispatch) || (!state.paused && state.items.length > 0);
  if (!shouldQueue) {
    return;
  }

  if (!String($(taEl).val()).trim()) {
    return;
  }

  e.preventDefault();
  e.stopImmediatePropagation();
  enqueueFromTextarea();
}

function handleBarAction(action, id) {
  const state = getState();
  const idx = state.items.findIndex(x => x.id === id);

  switch (action) {
    case 'toggle-pause':
      state.paused = !state.paused;
      if (state.paused) {
        clearDispatchTimer();
        abortActiveDispatch(true);
      } else if (isSendButtonReady() && state.items.length > 0 && !activeDispatch) {
        scheduleDispatch(80);
      }
      renderBar();
      break;

    case 'clear':
      clearDispatchTimer();
      abortActiveDispatch(true);
      state.items = [];
      state.paused = false;
      renderBar();
      break;

    case 'up':
      if (idx > 0) {
        [state.items[idx - 1], state.items[idx]] = [state.items[idx], state.items[idx - 1]];
        renderBar();
      }
      break;

    case 'down':
      if (idx >= 0 && idx < state.items.length - 1) {
        [state.items[idx], state.items[idx + 1]] = [state.items[idx + 1], state.items[idx]];
        renderBar();
      }
      break;

    case 'edit':
      if (idx >= 0) {
        const [removed] = state.items.splice(idx, 1);
        const $ta = $('#send_textarea');
        const cur = String($ta.val());
        const nextVal = cur.trim() ? `${cur}\n${removed.text}` : removed.text;
        setTextareaValue(nextVal);
        $ta.trigger('focus');
        if (state.items.length === 0) {
          state.paused = false;
        }
        renderBar();
      }
      break;

    case 'remove':
      if (idx >= 0) {
        state.items.splice(idx, 1);
        if (state.items.length === 0) {
          state.paused = false;
        }
        renderBar();
      }
      break;
  }
}

function handleGenerationEnded() {
  renderBar();
  const state = getState();
  if (!state.paused && state.items.length > 0 && !activeDispatch) {
    scheduleDispatch(DISPATCH_DELAY_MS);
  }
}

function handleGenerationStopped() {
  clearAllTimers();
  abortActiveDispatch(true);
  const state = getState();
  if (state.items.length > 0 && !state.paused) {
    state.paused = true;
    toastr.info('生成已中止，待发队列已自动暂停', '消息队列');
  }
  renderBar();
}

function handleChatChanged() {
  clearAllTimers();
  abortActiveDispatch(false);

  if (lastChatKey && queuesByChat.has(lastChatKey)) {
    const prev = queuesByChat.get(lastChatKey);
    if (prev.items.length > 0) {
      prev.paused = true;
    }
  }

  lastChatKey = computeChatKey();
  renderBar();
}

export default {
  id: 'message-queue',
  name: '消息队列',
  description: '生成回复期间可继续输入并按 FIFO 顺序排队逐条发送，自动保护草稿并与后台生成联动。',
  defaultSettings: {
    enabled: true,
  },

  enable(ctx) {
    modCtx = ctx;
    ctx.loadStyle(STYLE_URL);
    lastChatKey = computeChatKey();

    ctx.onCleanup(
      mountQueueUI({
        onAction: handleBarAction,
        onEnqueue: enqueueFromTextarea,
      }),
    );

    document.addEventListener('keydown', onDocumentKeyDown, true);
    ctx.onCleanup(() => document.removeEventListener('keydown', onDocumentKeyDown, true));

    const bodyObserver = new MutationObserver(() => {
      const ready = isSendButtonReady();
      if (!ready && activeDispatch) {
        confirmActiveDispatch();
      }
      renderBar();
      if (ready) {
        const state = getState();
        if (!state.paused && state.items.length > 0 && !activeDispatch && dispatchTimer === null) {
          scheduleDispatch(DISPATCH_DELAY_MS);
        }
      }
    });
    bodyObserver.observe(document.body, {
      attributes: true,
      attributeFilter: ['data-generating', 'data-swiping', 'data-bg-generating'],
    });
    ctx.onCleanup(() => bodyObserver.disconnect());

    // 直接订阅内部 bus 的后台生成事件
    ctx.onCleanup(
      ctx.bus.on('bg:state', () => {
        const ready = isSendButtonReady();
        if (!ready && activeDispatch) {
          confirmActiveDispatch();
        }
        renderBar();
        if (ready) {
          const state = getState();
          if (!state.paused && state.items.length > 0 && !activeDispatch && dispatchTimer === null) {
            scheduleDispatch(DISPATCH_DELAY_MS);
          }
        }
      }),
    );

    ctx.onCleanup(
      ctx.bus.on('bg:task:stopped', detail => {
        if (detail?.chatKey && detail.chatKey === ctx.st.computeCurrentChatKey()) {
          handleGenerationStopped();
        }
      }),
    );

    const stCtx = ctx.st.getContext();
    const ev = stCtx.eventTypes || {};
    if (ev.MESSAGE_SENT) {
      ctx.onCleanup(
        ctx.st.on(ev.MESSAGE_SENT, () => {
          if (activeDispatch) confirmActiveDispatch();
        }),
      );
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
  },

  disable() {
    clearAllTimers();
    activeDispatch = null;
    modCtx = null;
  },
};
