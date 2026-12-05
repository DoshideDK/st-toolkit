/**
 * 消息队列 (Message Queue)
 *
 * 1. AI 生成回复期间（含后台生成），仍可在输入框继续打字并按 Enter 或点击按钮加入待发队列。
 * 2. 按「聊天 + 会话树分支拓扑路径」隔离队列：
 *    - 后台生成模式下，队列直接锚定前置任务 ID，监听 bg:task:done 零延迟事件驱动续发；
 *      不仅同聊天切任意 AI/User Swipe 分支不中断，切换其他角色卡 / 聊天文件 / 主页后也继续真·后台静默续发
 *      （不切 UI、不碰 DOM、不抢输入框）；仅当进入群聊或原生生成占用时自动暂挂，空闲/切出后自动恢复。
 * 3. 原生生成（群聊/非 OpenAI/未启用后台生成）保留按钮与事件降级兜底，切聊天自动暂停。
 */
import { acquireKeepAlive, releaseKeepAlive } from '../../shared/keep-alive.js';
import { computeBranchPath } from '../../shared/swipe-branch.js';
import { mountQueueUI, renderQueueBar } from './ui.js';

const LOG = '[消息队列]';
const STYLE_URL = new URL('./style.css', import.meta.url).href;
const QUEUE_KEEPALIVE_LEASE = 'message-queue:active';

const DISPATCH_DELAY_MS = 350;
const WATCH_INTERVAL_MS = 350;
const RETRY_INTERVAL_MS = 900;
const MAX_RETRIES = 3;

/** @type {Map<string, { chatKey: string, branchKey: string, items: Array<{ id: number, text: string }>, paused: boolean, deferred: boolean, anchor: { taskId: string, startedIso: string, finishedIso: string } | null, target: { chatKey: string, avatarUrl: string, chName: string, fileName: string, name1: string, personaSnapshot: object | null, extensionPromptsSnapshot: object | null } | null, dispatching: boolean }>} */
const queuesBySlot = new Map();
let nextItemId = 1;
let lastChatKey = '';

let dispatchTimer = null;
let watchTimer = null;
let retryTimer = null;
let activeDispatch = null;

let modCtx = null;

function isTransientExtensionPromptKey(key) {
  return (
    key === 'DEPTH_PROMPT' ||
    key === 'PERSONA_DESCRIPTION' ||
    key === '1_floating_prompt' ||
    key === '2_floating_prompt' ||
    key.startsWith('3_wi_') ||
    key.startsWith('4_wi_') ||
    key.startsWith('wi_')
  );
}

/**
 * 捕获当前单角色卡聊天的上下文快照（供切走角色卡/聊天后真·后台续发使用）。
 */
function captureCurrentChatTarget() {
  if (!modCtx?.st?.isSingleCharChatReady?.()) return null;
  const ctx = modCtx.st.getContext();
  const ch = ctx.characters?.[ctx.characterId];
  const fileName = modCtx.st.getCurrentChatFileName(ctx);
  if (!ch || !fileName) return null;

  const powerUser = ctx.powerUserSettings;
  const personaSnapshot = powerUser
    ? {
        description: String(powerUser.persona_description ?? ''),
        position: powerUser.persona_description_position,
        depth: powerUser.persona_description_depth,
        role: powerUser.persona_description_role,
      }
    : null;

  let extensionPromptsSnapshot = null;
  if (ctx.extensionPrompts && typeof ctx.extensionPrompts === 'object') {
    const snap = {};
    for (const [k, v] of Object.entries(ctx.extensionPrompts)) {
      if (isTransientExtensionPromptKey(k)) continue;
      if (v && typeof v === 'object') {
        try {
          snap[k] = structuredClone(v);
        } catch (_) {
          // 忽略不可克隆字段
        }
      }
    }
    extensionPromptsSnapshot = snap;
  }

  return {
    chatKey: modCtx.st.makeChatKey(ch.avatar, fileName),
    avatarUrl: ch.avatar,
    chName: ch.name,
    fileName,
    name1: String(ctx.name1 ?? ''),
    personaSnapshot,
    extensionPromptsSnapshot,
  };
}

function computeChatKey() {
  const singleKey = modCtx?.st?.computeCurrentChatKey?.();
  if (singleKey) return singleKey;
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

function computeBranchKey() {
  const chat = modCtx?.st?.getContext?.()?.chat;
  return computeBranchPath(chat);
}

function makeSlotKey(chatKey, branchKey) {
  return `${chatKey}::${branchKey}`;
}

function getState(chatKey = computeChatKey(), branchKey = computeBranchKey()) {
  lastChatKey = chatKey;
  const slotKey = makeSlotKey(chatKey, branchKey);
  if (!queuesBySlot.has(slotKey)) {
    queuesBySlot.set(slotKey, {
      chatKey,
      branchKey,
      items: [],
      paused: false,
      deferred: false,
      anchor: null,
      target: null,
      dispatching: false,
    });
  }
  return queuesBySlot.get(slotKey);
}

function getStateBySlot(slotKey) {
  return queuesBySlot.get(slotKey) || null;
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

/**
 * 原生生成降级兜底轮询：仅当当前分支队列未锚定后台任务（无 anchor）时启用。
 * 后台生成任务链完全由 bg:task:done 事件驱动，不依赖轮询。
 */
function syncWatcher() {
  const state = getState();
  const shouldWatch = state.items.length > 0 && !state.paused && !state.anchor;
  if (shouldWatch && watchTimer === null) {
    watchTimer = window.setInterval(() => {
      if (!modCtx) {
        stopWatcher();
        return;
      }
      const cur = getState();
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
      if (dispatchTimer === null && isSendButtonReady() && !modCtx.st.isPopupOpen()) {
        tryDispatchNext();
      }
    }, WATCH_INTERVAL_MS);
  } else if (!shouldWatch && watchTimer !== null) {
    stopWatcher();
  }
}

function hasActiveQueueWork() {
  if (activeDispatch) return true;
  for (const state of queuesBySlot.values()) {
    if (state.dispatching) return true;
    if (!state.paused && state.items.length > 0) return true;
  }
  return false;
}

function syncKeepAliveLease() {
  if (modCtx && hasActiveQueueWork()) {
    acquireKeepAlive(QUEUE_KEEPALIVE_LEASE);
  } else {
    releaseKeepAlive(QUEUE_KEEPALIVE_LEASE, { notify: false });
  }
}

function resolveSlotMeta(state) {
  if (state.target) {
    return {
      chName: state.target.chName || '',
      avatarUrl: state.target.avatarUrl || '',
      fileName: state.target.fileName || '',
    };
  }
  const ctx = modCtx?.st?.getContext?.();
  if (ctx && state.chatKey === computeChatKey()) {
    const ch = !ctx.groupId && ctx.characterId !== undefined ? ctx.characters?.[ctx.characterId] : null;
    if (ch) {
      return {
        chName: ch.name || '',
        avatarUrl: ch.avatar || '',
        fileName: modCtx.st.getCurrentChatFileName?.(ctx) || '',
      };
    }
    if (ctx.groupId) {
      const grp = ctx.groups?.find(g => String(g.id) === String(ctx.groupId));
      return {
        chName: grp?.name || '群聊',
        avatarUrl: '',
        fileName: ctx.getCurrentChatId?.() ?? ctx.chatId ?? '',
      };
    }
  }
  return { chName: '', avatarUrl: '', fileName: '' };
}

function getQueueSnapshot() {
  const slots = [];
  let totalCount = 0;
  let activeCount = 0;
  let pausedCount = 0;

  for (const [slotKey, state] of queuesBySlot.entries()) {
    if (!state.items || state.items.length === 0) continue;
    const count = state.items.length;
    totalCount += count;
    if (state.paused) {
      pausedCount += count;
    } else {
      activeCount += count;
    }
    const meta = resolveSlotMeta(state);
    slots.push({
      slotKey,
      chatKey: state.chatKey,
      branchKey: state.branchKey,
      chName: meta.chName || '当前聊天',
      avatarUrl: meta.avatarUrl,
      fileName: meta.fileName,
      paused: Boolean(state.paused),
      deferred: Boolean(state.deferred),
      dispatching: Boolean(state.dispatching),
      anchor: state.anchor ? { ...state.anchor } : null,
      items: state.items.map(it => ({ id: it.id, text: it.text })),
    });
  }

  return { totalCount, activeCount, pausedCount, slots };
}

function notifyQueueState() {
  if (!modCtx?.bus) return;
  modCtx.bus.emit('mq:state', getQueueSnapshot());
}

function togglePauseBySlot(slotKey) {
  const state = getStateBySlot(slotKey);
  if (!state || !modCtx) return false;
  state.paused = !state.paused;
  if (state.paused) {
    state.deferred = false;
    if (state.chatKey === computeChatKey()) {
      clearDispatchTimer();
      abortActiveDispatch(true);
    }
  } else if (state.items.length > 0 && !state.dispatching) {
    state.deferred = false;
    const bgService = modCtx.getService('background-generate');
    if (state.anchor && typeof bgService?.submitSendAfterTask === 'function') {
      const stillRunning = (bgService.getActiveTasksForChat?.(state.chatKey) || []).some(
        t => t.id === state.anchor.taskId,
      );
      if (!stillRunning) {
        dispatchAnchoredQueue(state);
      }
    } else if (state.chatKey === computeChatKey() && isSendButtonReady() && !activeDispatch) {
      scheduleDispatch(80);
    }
  }
  renderBar();
  return true;
}

function removeItemBySlot(slotKey, itemId) {
  const state = getStateBySlot(slotKey);
  if (!state || !modCtx) return false;
  const idx = state.items.findIndex(x => x.id === Number(itemId));
  if (idx === -1) return false;
  state.items.splice(idx, 1);
  if (state.items.length === 0) {
    state.paused = false;
    state.deferred = false;
    state.anchor = null;
    state.target = null;
  }
  renderBar();
  return true;
}

function clearSlotByKey(slotKey) {
  const state = getStateBySlot(slotKey);
  if (!state || !modCtx) return false;
  if (state.chatKey === computeChatKey()) {
    clearDispatchTimer();
    abortActiveDispatch(true);
  }
  state.items = [];
  state.paused = false;
  state.deferred = false;
  state.anchor = null;
  state.target = null;
  renderBar();
  return true;
}

const service = {
  getQueueSnapshot,
  togglePauseSlot: togglePauseBySlot,
  removeItem: removeItemBySlot,
  clearSlot: clearSlotByKey,
};

function renderBar() {
  if (!modCtx) return;
  const state = getState();
  syncWatcher();
  syncKeepAliveLease();
  renderQueueBar({
    state,
    hasActiveDispatch: Boolean(activeDispatch || state.dispatching),
    sendButtonReady: isSendButtonReady(),
  });
  notifyQueueState();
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

  const state = getStateBySlot(finished.slotKey);
  if (state) {
    const idx = state.items.findIndex(x => x.id === finished.item.id);
    if (idx !== -1) {
      state.items.splice(idx, 1);
    }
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
  if (restoreDraft && modCtx && makeSlotKey(computeChatKey(), computeBranchKey()) === aborted.slotKey) {
    const nowText = String($('#send_textarea').val());
    if (nowText === aborted.item.text) {
      setTextareaValue(aborted.draftInfo.draft || '');
    }
  }
}

/**
 * 基于会话树拓扑锚点，直接通过后台生成引擎向原分支末端静默续发队首消息（不抢占输入框、不切屏）。
 * 当用户已切到其他单角色卡/聊天/主页时，自动透传 state.target 走跨聊天真·后台路径。
 */
async function dispatchAnchoredQueue(state) {
  if (!modCtx || !state) return false;
  if (state.paused || state.dispatching || state.items.length === 0) return false;

  const isSameChat = state.chatKey === computeChatKey();
  if (!isSameChat && !state.target) return false;

  const bgService = modCtx.getService('background-generate');
  if (!bgService || typeof bgService.submitSendAfterTask !== 'function' || !state.anchor) {
    return false;
  }

  const ctx = modCtx.st.getContext();
  if (ctx.onlineStatus === 'no_connection') {
    state.paused = true;
    state.deferred = false;
    renderBar();
    toastr.warning('当前未连接 API，待发队列已暂停', '消息队列');
    return false;
  }

  const item = state.items[0];
  if (!item) return false;

  state.dispatching = true;
  state.deferred = false;
  renderBar();

  try {
    const res = await bgService.submitSendAfterTask(state.anchor, item.text, isSameChat ? null : state.target);
    if (!modCtx) return false;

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
      const idx = state.items.findIndex(x => x.id === item.id);
      if (idx !== -1) {
        state.items.splice(idx, 1);
      }
      if (state.items.length > 0) {
        state.anchor = {
          taskId: res.taskId,
          startedIso: res.startedIso || new Date().toISOString(),
          finishedIso: '',
        };
      } else {
        state.anchor = null;
        state.target = null;
        state.paused = false;
        state.deferred = false;
      }
      return true;
    }

    // 锚点定位失败或前置分支已不存在，安全暂停
    state.paused = true;
    toastr.warning('原分支定位失败或无法续发，待发队列已暂停', '消息队列');
    return false;
  } catch (err) {
    console.warn(LOG, '后台拓扑续发异常:', err);
    state.paused = true;
    return false;
  } finally {
    state.dispatching = false;
    renderBar();
  }
}

/**
 * 尝试恢复因群聊或原生生成占用而暂挂的跨聊天后台队列。
 */
function flushDeferredQueues() {
  if (!modCtx) return;
  const ctx = modCtx.st.getContext();
  if (ctx.groupId || modCtx.st.isNativeBusy()) return;

  for (const state of queuesBySlot.values()) {
    if (!state.deferred || state.paused || state.dispatching || state.items.length === 0) continue;
    if (!state.anchor) {
      state.deferred = false;
      continue;
    }
    dispatchAnchoredQueue(state);
  }
}

function enqueueFromTextarea() {
  const $ta = $('#send_textarea');
  if (!$ta.length) return false;
  const rawText = String($ta.val());
  if (!rawText.trim()) return false;

  const state = getState();
  const bgService = modCtx.getService('background-generate');
  const liveTask = bgService?.getActiveLiveBranchTask?.();
  if (liveTask && liveTask.id) {
    state.anchor = {
      taskId: liveTask.id,
      startedIso: liveTask.startedIso || '',
      finishedIso: liveTask.finishedIso || '',
    };
  }
  const targetSnapshot = captureCurrentChatTarget();
  if (targetSnapshot) {
    state.target = targetSnapshot;
  }

  state.items.push({ id: nextItemId++, text: rawText });
  setTextareaValue('');
  $ta.trigger('focus');
  renderBar();

  if (isSendButtonReady() && !state.paused && !state.dispatching && !activeDispatch) {
    if (state.anchor && typeof bgService?.submitSendAfterTask === 'function') {
      dispatchAnchoredQueue(state);
    } else {
      scheduleDispatch(80);
    }
  }
  return true;
}

function scheduleDispatch(delayMs = DISPATCH_DELAY_MS) {
  clearDispatchTimer();
  const state = getState();
  if (state.paused || state.items.length === 0 || state.dispatching || activeDispatch) {
    return;
  }
  if (state.anchor) {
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

    const { item, slotKey } = activeDispatch;
    if (makeSlotKey(computeChatKey(), computeBranchKey()) !== slotKey) {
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
      const state = getStateBySlot(slotKey);
      if (state) state.paused = true;
      abortActiveDispatch(true);
      renderBar();
      toastr.warning('自动发送队列消息未响应，已暂停队列（可点击继续重试）', '消息队列');
    }
  }, RETRY_INTERVAL_MS);
}

/**
 * 原生生成降级派发（未锚定后台任务时使用，或通过后台生成直接发送当前分支）。
 */
async function tryDispatchNext() {
  if (!modCtx) return;
  const chatKey = computeChatKey();
  const branchKey = computeBranchKey();
  const slotKey = makeSlotKey(chatKey, branchKey);
  const state = getState(chatKey, branchKey);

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
    renderBar();
    toastr.warning('当前未连接 API，待发队列已暂停', '消息队列');
    return;
  }

  const item = state.items[0];
  if (!item) return;

  // 若后台生成可用且当前是单角色卡就绪状态，直接免输入框直发并锚定新任务链
  const bgService = modCtx.getService('background-generate');
  if (bgService && typeof bgService.submitSend === 'function' && modCtx.st.isSingleCharChatReady()) {
    state.dispatching = true;
    renderBar();
    try {
      const taskId = await bgService.submitSend(item.text);
      if (taskId) {
        const idx = state.items.findIndex(x => x.id === item.id);
        if (idx !== -1) state.items.splice(idx, 1);
        if (state.items.length > 0) {
          const active = bgService.getActiveLiveBranchTask?.();
          state.anchor = {
            taskId,
            startedIso: active?.id === taskId ? active.startedIso : new Date().toISOString(),
            finishedIso: '',
          };
          const targetSnapshot = captureCurrentChatTarget();
          if (targetSnapshot) {
            state.target = targetSnapshot;
          }
        } else {
          state.anchor = null;
          state.target = null;
          state.paused = false;
          state.deferred = false;
        }
        return;
      }
    } finally {
      state.dispatching = false;
      renderBar();
    }
  }

  // 原生 ST 降级路径（群聊 / 非 OpenAI / 未启用后台生成）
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
  const shouldQueue =
    isGenerating() || Boolean(activeDispatch) || state.dispatching || (!state.paused && state.items.length > 0);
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
        state.deferred = false;
        clearDispatchTimer();
        abortActiveDispatch(true);
      } else if (state.items.length > 0 && !state.dispatching && !activeDispatch) {
        state.deferred = false;
        const bgService = modCtx.getService('background-generate');
        if (state.anchor && typeof bgService?.submitSendAfterTask === 'function') {
          // 若前置任务仍在跑，继续等待其 bg:task:done；若前置任务已结束，立即按拓扑续发
          const stillRunning = (bgService.getActiveTasksForChat?.() || []).some(t => t.id === state.anchor.taskId);
          if (!stillRunning) {
            dispatchAnchoredQueue(state);
          }
        } else if (isSendButtonReady()) {
          scheduleDispatch(80);
        }
      }
      renderBar();
      break;

    case 'clear':
      clearDispatchTimer();
      abortActiveDispatch(true);
      state.items = [];
      state.paused = false;
      state.deferred = false;
      state.anchor = null;
      state.target = null;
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
          state.deferred = false;
          state.anchor = null;
          state.target = null;
        }
        renderBar();
      }
      break;

    case 'remove':
      if (idx >= 0) {
        state.items.splice(idx, 1);
        if (state.items.length === 0) {
          state.paused = false;
          state.deferred = false;
          state.anchor = null;
          state.target = null;
        }
        renderBar();
      }
      break;
  }
}

function handleGenerationEnded() {
  renderBar();
  const state = getState();
  if (!state.paused && !state.anchor && state.items.length > 0 && !activeDispatch) {
    scheduleDispatch(DISPATCH_DELAY_MS);
  }
  flushDeferredQueues();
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

/**
 * 响应后台任务完成事件（纯事件驱动，零轮询）：
 * 无论用户当前停在哪个分支，还是已切到其他角色卡/聊天/主页，
 * 只要该队列未暂停且具备后台续发条件，立即自动沿原分支拓扑末端真·后台静默续发。
 */
function handleBgTaskDone(detail) {
  if (!modCtx || !detail?.id) return;
  const currentChatKey = computeChatKey();

  for (const state of queuesBySlot.values()) {
    if (state.anchor?.taskId !== detail.id) continue;

    // 同步落盘时间戳，确保后续即使 TASK_TRACK_KEY 已清除也能通过 findTaskPath 精确定位
    state.anchor = {
      taskId: detail.id,
      startedIso: detail.startedIso || state.anchor.startedIso || '',
      finishedIso: detail.finishedIso || state.anchor.finishedIso || '',
    };

    // 同聊天或具备跨聊天 target 快照且未暂停 -> 立刻后台静默续发
    if (!state.paused && state.items.length > 0 && (state.chatKey === currentChatKey || state.target)) {
      dispatchAnchoredQueue(state);
    }
  }
  renderBar();
}

/**
 * 响应后台任务中止或出错：仅精确暂停挂在该任务后面的那条分支队列，不误伤其他分支。
 */
function handleBgTaskStoppedOrError(detail, isError = false) {
  if (!modCtx || !detail?.id) return;
  let pausedAny = false;
  for (const state of queuesBySlot.values()) {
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

/**
 * 切换角色卡 / 聊天文件时：
 * - 已锚定后台生成且具备 target 快照的单角色卡队列保持激活，继续真·后台续发；
 * - 未锚定后台任务的原生降级队列自动暂停，等待切回后继续；
 * - 切出群聊时自动恢复之前因群聊而暂挂的跨聊天队列。
 */
function handleChatChanged() {
  clearAllTimers();
  abortActiveDispatch(false);

  const bgService = modCtx?.getService?.('background-generate');
  const canBgCrossChat = Boolean(bgService && typeof bgService.submitSendAfterTask === 'function');

  if (lastChatKey) {
    for (const state of queuesBySlot.values()) {
      if (state.chatKey !== lastChatKey || state.items.length === 0) continue;
      if (canBgCrossChat && state.anchor && state.target) {
        continue;
      }
      state.paused = true;
    }
  }

  lastChatKey = computeChatKey();
  renderBar();
  flushDeferredQueues();
}

/**
 * 同聊天内切换分支 / Swipe：不暂停任何队列，仅将队列栏切换到当前分支对应的视图。
 */
function handleBranchChanged() {
  clearDispatchTimer();
  renderBar();
}

export default {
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
    lastChatKey = computeChatKey();

    ctx.onCleanup(
      mountQueueUI({
        onAction: handleBarAction,
        onEnqueue: enqueueFromTextarea,
      }),
    );

    document.addEventListener('keydown', onDocumentKeyDown, true);
    ctx.onCleanup(() => document.removeEventListener('keydown', onDocumentKeyDown, true));

    // 原生生成（非后台锚定）时的 DOM 状态监听兜底
    const bodyObserver = new MutationObserver(() => {
      const ready = isSendButtonReady();
      if (!ready && activeDispatch) {
        confirmActiveDispatch();
      }
      renderBar();
      if (ready) {
        const state = getState();
        if (!state.paused && !state.anchor && state.items.length > 0 && !activeDispatch && dispatchTimer === null) {
          scheduleDispatch(DISPATCH_DELAY_MS);
        }
      }
    });
    bodyObserver.observe(document.body, {
      attributes: true,
      attributeFilter: ['data-generating', 'data-swiping', 'data-bg-generating'],
    });
    ctx.onCleanup(() => bodyObserver.disconnect());

    // 纯事件驱动订阅后台生成生命周期（bus.on 已自动解包 event.detail 作为第一参数）
    ctx.onCleanup(
      ctx.bus.on('bg:task:done', detail => {
        handleBgTaskDone(detail);
      }),
    );
    ctx.onCleanup(
      ctx.bus.on('bg:task:stopped', detail => {
        handleBgTaskStoppedOrError(detail, false);
      }),
    );
    ctx.onCleanup(
      ctx.bus.on('bg:task:error', detail => {
        handleBgTaskStoppedOrError(detail, true);
      }),
    );
    ctx.onCleanup(
      ctx.bus.on('bg:state', () => {
        const ready = isSendButtonReady();
        if (!ready && activeDispatch) {
          confirmActiveDispatch();
        }
        renderBar();
      }),
    );
    ctx.onCleanup(
      ctx.bus.on('gs:branch:changed', () => {
        handleBranchChanged();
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
    clearAllTimers();
    activeDispatch = null;
    const prevBus = modCtx?.bus;
    modCtx = null;
    releaseKeepAlive(QUEUE_KEEPALIVE_LEASE, { notify: false });
    prevBus?.emit('mq:state', { totalCount: 0, activeCount: 0, pausedCount: 0, slots: [] });
  },
};
