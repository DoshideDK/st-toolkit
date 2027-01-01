/**
 * 全局 Swipe 分支切换与事务引擎：
 * - 楼层可滑动与受管状态判定
 * - 分支收起、恢复、尾段 DOM 同步、视口锚点锁定与统一变更提交事务
 * - switchHistoricalSwipe / handleNativeSwipeRestore / revealBranchPath
 */

import { bus } from '../../core/bus.js';
import { CSS_PREFIX } from '../../core/meta.js';
import { scrollChatToMessage } from '../../shared/utils.js';
import {
  BRANCH_TAIL_KEY,
  PREFIX_GHOSTS_KEY,
  PREFIX_HIDDEN_KEY,
  restorePrefixGhosts,
  restorePrefixHidden as restorePrefixHiddenCore,
  savePrefixGhostsSnapshot,
  savePrefixHiddenSnapshot,
  syncCurrentToSwipe,
  syncSwipeToMessage,
} from '../../shared/swipe-branch.js';

export const LOG = '[全局 Swipe]';
const JUMP_FLASH_CLASS = `${CSS_PREFIX}-gs-jump-flash`;
export { BRANCH_TAIL_KEY, PREFIX_GHOSTS_KEY, PREFIX_HIDDEN_KEY };

let isSwitching = false;
let internalSwipeEmitDepth = 0;
let debouncedSaveTimer = null;
let pendingSaveState = null;
let saveInFlightPromise = null;
const saveTaskQueue = [];
let debouncedSwipedTimer = null;
let pendingSwipedModCtx = null;
let pendingSwipedOriginKey = '';
const pendingSwipedMesIds = new Set();
let anchorRafIds = [];
const DEBOUNCED_SWIPE_EVENT_MS = 120;
const DEBOUNCED_SWIPE_SAVE_MS = 350;

function cancelPendingAnchorRafs() {
  if (anchorRafIds.length === 0) return;
  if (typeof window !== 'undefined' && typeof window.cancelAnimationFrame === 'function') {
    for (const id of anchorRafIds) window.cancelAnimationFrame(id);
  }
  anchorRafIds = [];
}

export function hasPendingDebouncedSave() {
  return (
    (debouncedSaveTimer !== null && pendingSaveState !== null) ||
    saveTaskQueue.some(item => item.coalesceKey === 'debounced')
  );
}

async function runSingleChatSave(targetState) {
  if (!targetState?.modCtx?.st) return false;
  if (isBgPrepping(targetState.modCtx)) {
    const stillSame = await waitIfBgPrepping(targetState.modCtx);
    if (!stillSame) return false;
  }
  if (targetState.originChatKey && targetState.modCtx.st.computeCurrentChatKey?.() !== targetState.originChatKey) {
    return false;
  }
  const latestCtx = targetState.modCtx.st.getContext?.();
  if (typeof latestCtx?.saveChat !== 'function') return false;
  try {
    await latestCtx.saveChat();
    return true;
  } catch (err) {
    console.warn(LOG, targetState.saveErrorLabel, err);
    return false;
  }
}

function dropQueuedDebouncedSaves() {
  for (let i = saveTaskQueue.length - 1; i >= 0; i--) {
    if (saveTaskQueue[i].coalesceKey === 'debounced') {
      saveTaskQueue.splice(i, 1);
    }
  }
}

function enqueueSaveTask(task, { coalesceKey = '' } = {}) {
  if (saveInFlightPromise) {
    if (coalesceKey && saveTaskQueue.length > 0 && saveTaskQueue[saveTaskQueue.length - 1].coalesceKey === coalesceKey) {
      saveTaskQueue[saveTaskQueue.length - 1].task = task;
    } else {
      saveTaskQueue.push({ task, coalesceKey });
    }
    return saveInFlightPromise;
  }

  let chain;
  chain = (async () => {
    let savedAny = false;
    let cur = task;
    try {
      while (cur) {
        const ok = await cur();
        if (ok) savedAny = true;
        const next = saveTaskQueue.shift();
        cur = next ? next.task : null;
      }
      return savedAny;
    } finally {
      // 在 async 体内同步复位，消除外层 .finally() 微任务空窗导致的新入队任务永久悬空
      if (saveInFlightPromise === chain) {
        saveInFlightPromise = null;
      }
    }
  })();

  saveInFlightPromise = chain;
  return chain;
}

export function flushDebouncedChatSave() {
  if (debouncedSaveTimer !== null) {
    clearTimeout(debouncedSaveTimer);
    debouncedSaveTimer = null;
  }
  const state = pendingSaveState;
  pendingSaveState = null;
  if (!state?.modCtx?.st) {
    return saveInFlightPromise ? saveInFlightPromise.then(() => false) : Promise.resolve(false);
  }
  return enqueueSaveTask(() => runSingleChatSave(state), { coalesceKey: 'debounced' });
}

export async function flushPendingMessageSwiped({ excludeMesId = null } = {}) {
  if (debouncedSwipedTimer !== null) {
    clearTimeout(debouncedSwipedTimer);
    debouncedSwipedTimer = null;
  }
  if (pendingSwipedMesIds.size === 0) return;
  const modCtx = pendingSwipedModCtx;
  const originKey = pendingSwipedOriginKey;
  const ids = [...pendingSwipedMesIds];
  pendingSwipedMesIds.clear();
  pendingSwipedModCtx = null;
  pendingSwipedOriginKey = '';

  if (!modCtx?.st) return;
  if (originKey && modCtx.st.computeCurrentChatKey?.() !== originKey) return;
  const latestCtx = modCtx.st.getContext?.();
  if (!latestCtx || !Array.isArray(latestCtx.chat)) return;
  for (const id of ids) {
    if (excludeMesId !== null && id === excludeMesId) continue;
    if (!Number.isInteger(id) || id < 0 || id >= latestCtx.chat.length) continue;
    await emitInternalMessageSwiped(latestCtx, id);
  }
}

export function cancelDebouncedChatSave({ preserveQueuedSave = false } = {}) {
  cancelPendingAnchorRafs();
  if (debouncedSwipedTimer !== null) {
    clearTimeout(debouncedSwipedTimer);
    debouncedSwipedTimer = null;
  }
  pendingSwipedMesIds.clear();
  pendingSwipedModCtx = null;
  pendingSwipedOriginKey = '';
  if (debouncedSaveTimer !== null) {
    clearTimeout(debouncedSaveTimer);
    debouncedSaveTimer = null;
  }
  pendingSaveState = null;
  if (!preserveQueuedSave) {
    dropQueuedDebouncedSaves();
  }
}

export function scheduleDebouncedMessageSwiped(modCtx, mesId) {
  const originChatKey = modCtx?.st?.computeCurrentChatKey?.() ?? '';
  if (pendingSwipedOriginKey && originChatKey && pendingSwipedOriginKey !== originChatKey) {
    pendingSwipedMesIds.clear();
  }
  pendingSwipedModCtx = modCtx;
  pendingSwipedOriginKey = originChatKey;
  pendingSwipedMesIds.add(mesId);

  if (debouncedSwipedTimer !== null) {
    clearTimeout(debouncedSwipedTimer);
  }
  debouncedSwipedTimer = setTimeout(() => {
    debouncedSwipedTimer = null;
    void flushPendingMessageSwiped();
  }, DEBOUNCED_SWIPE_EVENT_MS);
}

export function scheduleDebouncedChatSave(modCtx, saveErrorLabel = '保存聊天失败:') {
  if (debouncedSaveTimer !== null) {
    clearTimeout(debouncedSaveTimer);
  }
  const originChatKey = modCtx?.st?.computeCurrentChatKey?.() ?? '';
  pendingSaveState = { modCtx, originChatKey, saveErrorLabel };
  debouncedSaveTimer = setTimeout(() => {
    debouncedSaveTimer = null;
    void flushDebouncedChatSave();
  }, DEBOUNCED_SWIPE_SAVE_MS);
}

export function isBranchSwitching() {
  return isSwitching;
}

export async function withSwitchLock(fn) {
  if (isSwitching) return false;
  isSwitching = true;
  try {
    return await fn();
  } finally {
    isSwitching = false;
  }
}

export async function emitInternalMessageSwiped(stCtx, mesId) {
  internalSwipeEmitDepth++;
  try {
    await stCtx.eventSource.emit(stCtx.eventTypes.MESSAGE_SWIPED, mesId);
  } catch (err) {
    console.warn(LOG, '派发 MESSAGE_SWIPED 事件异常:', err);
  } finally {
    internalSwipeEmitDepth--;
  }
}

export function isDependencyMode(modCtx) {
  return (modCtx?.settings?.branchMode || 'dependency') === 'dependency';
}

export function getSwipeBranchCount(msg, swipeId) {
  const tail = msg?.swipe_info?.[swipeId]?.[BRANCH_TAIL_KEY];
  return Array.isArray(tail) ? tail.length : 0;
}

export function isSwipeableAiMessage(stCtx, mesId) {
  if (!stCtx || !Array.isArray(stCtx.chat)) return false;
  if (!Number.isInteger(mesId) || mesId < 0 || mesId >= stCtx.chat.length) return false;
  const msg = stCtx.chat[mesId];
  if (!msg) return false;
  if (msg.is_user) return false;
  if (msg.extra?.isSmallSys) return false;
  if (msg.extra?.swipeable === false) return false;
  return true;
}

export function isSwipeableUserMessage(stCtx, mesId) {
  if (!stCtx || !Array.isArray(stCtx.chat)) return false;
  if (!Number.isInteger(mesId) || mesId < 0 || mesId >= stCtx.chat.length) return false;
  const msg = stCtx.chat[mesId];
  if (!msg) return false;
  if (!msg.is_user) return false;
  if (msg.extra?.isSmallSys) return false;
  if (msg.extra?.swipeable === false) return false;
  return true;
}

export function isSwipeableMessage(stCtx, mesId) {
  return isSwipeableAiMessage(stCtx, mesId) || isSwipeableUserMessage(stCtx, mesId);
}

export function isManagedSwipeMessage(stCtx, mesId) {
  if (!stCtx || !Array.isArray(stCtx.chat)) return false;
  if (!Number.isInteger(mesId) || mesId < 0 || mesId >= stCtx.chat.length) return false;
  if (isSwipeableUserMessage(stCtx, mesId)) return true;
  if (!isSwipeableAiMessage(stCtx, mesId)) return false;
  if (mesId < stCtx.chat.length - 1) return true;
  return Boolean(stCtx.chat[mesId]?.is_system);
}

export function isHistoricalSwipeableMessage(stCtx, mesId) {
  if (!stCtx || !Array.isArray(stCtx.chat)) return false;
  if (!Number.isInteger(mesId) || mesId < 0 || mesId >= stCtx.chat.length - 1) return false;
  return isSwipeableAiMessage(stCtx, mesId);
}

export function isMessageEditing(mesId) {
  return $(`#chat > .mes[mesid="${mesId}"] .mes_edit_done:visible`).length > 0;
}

export function restorePrefixHidden(chat, mesId, targetInfo, hadCurrentHidden = false) {
  return restorePrefixHiddenCore(chat, mesId, targetInfo, {
    hadCurrentHidden,
    onToggle: (i, wantHidden) => {
      const $m = $(`#chat > .mes[mesid="${i}"]`);
      if ($m.length) {
        $m.attr('is_system', String(wantHidden));
      }
    },
  });
}

function focusMessageEditorTextarea($mes) {
  const textarea = $mes.find('.edit_textarea')[0];
  if (!textarea || typeof textarea.focus !== 'function') return null;
  if (document.activeElement !== textarea) {
    textarea.focus();
  }
  const len = typeof textarea.value === 'string' ? textarea.value.length : 0;
  if (typeof textarea.setSelectionRange === 'function') {
    try {
      textarea.setSelectionRange(len, len);
    } catch (_) {
      // 忽略个别环境选区设置异常
    }
  }
  return textarea;
}

export function openMessageEditor(mesId) {
  const $mes = $(`#chat > .mes[mesid="${mesId}"]`);
  if (!$mes.length) return false;
  if ($mes.find('.mes_edit_done:visible').length > 0) {
    focusMessageEditorTextarea($mes);
    return true;
  }
  const $editBtn = $mes.find('.mes_edit').first();
  if (!$editBtn.length) return false;

  // 先派发一次冒泡 mousedown，对齐真实点击 .mes_edit 的事件序列，
  // 让 Surfingkeys 等扩展在默认 enableAutoFocus 下放行随后编辑框的自动聚焦。
  const editBtnEl = $editBtn[0];
  if (editBtnEl && typeof editBtnEl.dispatchEvent === 'function' && typeof MouseEvent === 'function') {
    editBtnEl.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));
  }

  $editBtn.trigger('click');
  focusMessageEditorTextarea($mes);
  return true;
}

export function getLastMessageExistingTargetSwipeId(modCtx, mesId, direction) {
  if (!modCtx) return -1;
  const stCtx = modCtx.st.getContext();
  if (!Array.isArray(stCtx?.chat) || mesId !== stCtx.chat.length - 1) return -1;
  if (!isSwipeableAiMessage(stCtx, mesId)) return -1;
  if (modCtx.st.isNativeBusy?.()) return -1;

  const msg = stCtx.chat[mesId];
  if (!Array.isArray(msg.swipes) || msg.swipes.length <= 1) return -1;

  const total = msg.swipes.length;
  const cur = typeof msg.swipe_id === 'number' && msg.swipe_id >= 0 && msg.swipe_id < total ? msg.swipe_id : 0;

  if (direction === 'left') {
    return cur > 0 ? cur - 1 : -1;
  }
  if (direction === 'right') {
    return cur < total - 1 ? cur + 1 : -1;
  }
  return -1;
}

export function canCreateHistoricalSwipe(modCtx, mesId) {
  if (!modCtx) return false;
  if (modCtx.settings?.allowCreateOnRight === false) return false;
  if (!Number.isInteger(mesId) || mesId <= 0) return false;

  const bg = modCtx.getService('background-generate');
  if (!bg || typeof bg.submitSwipe !== 'function') return false;

  const { st } = modCtx;
  if (!st.isSingleCharChatReady()) return false;
  if (st.isNativeBusy() || st.isPopupOpen()) return false;
  if (!st.getCurrentChatFileName()) return false;

  return true;
}

export function isBgPrepping(modCtx) {
  return Boolean(modCtx?.getService?.('background-generate')?.isPreppingPrompt?.());
}

export async function waitIfBgPrepping(modCtx) {
  if (!isBgPrepping(modCtx)) return true;
  const originChatKey = modCtx.st.computeCurrentChatKey();
  const bg = modCtx.getService('background-generate');
  try {
    await bg.whenPrepIdle();
  } catch (_) {
    // 忽略等待异常
  }
  return modCtx.st.computeCurrentChatKey() === originChatKey;
}

export function syncAuxiliaryMessageDOM(mesId, msg) {
  const $mes = $(`#chat > .mes[mesid="${mesId}"]`);
  if (!$mes.length) return;

  $mes.attr('swipeid', String(msg.swipe_id));

  if (msg.send_date) {
    $mes.find('.timestamp').first().text(msg.send_date);
  }

  const $tokenDisplay = $mes.find('.tokenCounterDisplay');
  if ($tokenDisplay.length) {
    const tc = msg.extra?.token_count;
    $tokenDisplay.text(typeof tc === 'number' && tc > 0 ? `${tc}t` : '');
  }
}

export function hasNativeBusyConflict(modCtx) {
  if (modCtx.st.isNativeBusy()) {
    toastr.info('当前正在原生生成或切换回复，请稍后再切换分支', '全局 Swipe');
    return true;
  }
  return false;
}

export function captureMessageScrollAnchor(mesId) {
  const chatEl = document.getElementById('chat');
  const mesEl = document.querySelector(`#chat > .mes[mesid="${mesId}"]`);
  if (!chatEl || !mesEl) return null;
  const chatRect = chatEl.getBoundingClientRect();
  const mesRect = mesEl.getBoundingClientRect();
  return {
    offsetTop: mesRect.top - chatRect.top,
    scrollTop: chatEl.scrollTop,
  };
}

export function restoreMessageScrollAnchor(mesId, anchor, { stabilize = false } = {}) {
  cancelPendingAnchorRafs();
  const apply = () => {
    const chatEl = document.getElementById('chat');
    const mesEl = document.querySelector(`#chat > .mes[mesid="${mesId}"]`);
    if (!chatEl || !mesEl) return;

    const chatRect = chatEl.getBoundingClientRect();
    const mesRect = mesEl.getBoundingClientRect();
    const desiredOffset =
      anchor && Number.isFinite(anchor.offsetTop) && anchor.offsetTop >= 0
        ? Math.min(anchor.offsetTop, Math.max(16, chatEl.clientHeight - 80))
        : 16;
    const nextScrollTop = chatEl.scrollTop + (mesRect.top - chatRect.top) - desiredOffset;
    chatEl.scrollTop = Math.max(0, nextScrollTop);
  };

  apply();
  if (stabilize && typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function') {
    const id1 = window.requestAnimationFrame(() => {
      apply();
      const id2 = window.requestAnimationFrame(apply);
      anchorRafIds.push(id2);
    });
    anchorRafIds.push(id1);
  }
}

export function scrollToMessage(mesId, { flash = false } = {}) {
  cancelPendingAnchorRafs();
  return scrollChatToMessage(mesId, {
    bus,
    flashClass: flash ? JUMP_FLASH_CLASS : '',
    stabilize: true,
  });
}

export async function syncTailDOMAfterBranchSwitch(modCtx, stCtx, mesId) {
  const cached = modCtx.st.getCachedNativeModules?.();
  const { redisplayChat } = cached?.redisplayChat ? cached : await modCtx.st.loadNativeModules();
  await redisplayChat({ startIndex: mesId + 1, fade: false });

  const lastId = stCtx.chat.length - 1;
  if (lastId >= 0 && lastId === mesId) {
    const $cur = $(`#chat > .mes[mesid="${mesId}"]`);
    if ($cur.length) {
      $cur.addClass('last_mes');
    }
    modCtx.st.refreshSwipeUI(stCtx, mesId, { fast: true });
  }
}

/**
 * 依赖分支模式下，将当前楼层之后的对话以及前缀隐藏/幽灵摘要快照收进原 Swipe 槽位。
 * currentTail 由 splice 从 chat 摘出，直接转移单所有权避免每次切分支深拷贝整棵子树。
 */
export function stashBranchOnCurrentSwipe(stCtx, msg, mesId, prevSwipeId) {
  const currentTail = stCtx.chat.splice(mesId + 1);
  const prevInfo = msg.swipe_info[prevSwipeId] || (msg.swipe_info[prevSwipeId] = {});
  let branchChanged = false;
  if (currentTail.length > 0) {
    prevInfo[BRANCH_TAIL_KEY] = currentTail;
    branchChanged = true;
  } else {
    delete prevInfo[BRANCH_TAIL_KEY];
  }
  const hadCurrentHidden = savePrefixHiddenSnapshot(stCtx.chat, mesId, prevInfo).length > 0;
  const hadCurrentGhosts = Object.keys(savePrefixGhostsSnapshot(stCtx.chat, mesId, prevInfo)).length > 0;
  return { branchChanged, hadCurrentHidden, hadCurrentGhosts };
}

/**
 * 依赖分支模式下，从目标 Swipe 槽位恢复前缀隐藏态、幽灵摘要与后续分支楼层。
 */
export function restoreBranchFromSwipe(
  stCtx,
  mesId,
  targetInfo,
  { hadCurrentHidden = false, hadCurrentGhosts = false } = {},
) {
  restorePrefixHidden(stCtx.chat, mesId, targetInfo, hadCurrentHidden);
  restorePrefixGhosts(stCtx.chat, mesId, targetInfo, hadCurrentGhosts);
  const savedTail = targetInfo?.[BRANCH_TAIL_KEY];
  if (Array.isArray(savedTail) && savedTail.length > 0) {
    stCtx.chat.push(...savedTail);
    delete targetInfo[BRANCH_TAIL_KEY];
    return true;
  }
  return false;
}

/**
 * Swipe / 分支变更后的统一收尾管线：
 * 尾段 DOM 重绘 -> 视口锚点锁定 -> UI 回调 -> 内部总线通知 -> 落盘前回调 -> MESSAGE_SWIPED -> saveChat。
 */
export async function commitSwipeMutation(
  modCtx,
  stCtx,
  {
    mesId,
    redrawTailFromMesId = mesId,
    scrollAnchor = null,
    restoreAnchor = false,
    branchChanged = false,
    refreshLastIfNoBranch = false,
    alwaysRefreshSwipeUI = false,
    deferSave = false,
    awaitSave = true,
    onAfterSwitch,
    onAfterBranchChange,
    onBeforePersist,
    tailErrorLabel = `重渲染楼层 #${redrawTailFromMesId} 后续分支失败:`,
    saveErrorLabel = '保存聊天失败:',
  },
) {
  if (branchChanged) {
    try {
      await syncTailDOMAfterBranchSwitch(modCtx, stCtx, redrawTailFromMesId);
    } catch (err) {
      console.warn(LOG, tailErrorLabel, err);
    }
  } else if (refreshLastIfNoBranch) {
    modCtx.st.refreshSwipeUI(stCtx, mesId, { fast: Boolean(deferSave) });
  }

  if (alwaysRefreshSwipeUI) {
    modCtx.st.refreshSwipeUI(stCtx, mesId);
  }

  if (restoreAnchor) {
    restoreMessageScrollAnchor(mesId, scrollAnchor, { stabilize: branchChanged });
  }

  if (branchChanged && onAfterBranchChange) {
    onAfterBranchChange();
  } else {
    onAfterSwitch?.(mesId);
  }

  if (branchChanged) {
    // 上游楼层切分支后，原下游楼层已被收起或替换，裁剪已失效的待通知 ID
    for (const id of [...pendingSwipedMesIds]) {
      if (id > redrawTailFromMesId) {
        pendingSwipedMesIds.delete(id);
      }
    }
    modCtx.bus.emit('gs:branch:changed', { mesId });
  }

  onBeforePersist?.();

  if (deferSave) {
    // 连续切页（无论是否携带分支尾段）均不阻塞于外部扩展的 MESSAGE_SWIPED 与 saveChat 网络 I/O，
    // 按楼层聚合待通知 ID 并在停手、切卡、发消息或离开交互区时统一落盘。
    scheduleDebouncedMessageSwiped(modCtx, mesId);
    scheduleDebouncedChatSave(modCtx, saveErrorLabel);
    return;
  }

  if (debouncedSaveTimer !== null) {
    clearTimeout(debouncedSaveTimer);
    debouncedSaveTimer = null;
  }
  pendingSaveState = null;
  dropQueuedDebouncedSaves();

  const originChatKey = modCtx?.st?.computeCurrentChatKey?.() ?? '';
  const persistPromise = enqueueSaveTask(async () => {
    await flushPendingMessageSwiped({ excludeMesId: mesId });
    await emitInternalMessageSwiped(stCtx, mesId);
    return await runSingleChatSave({ modCtx, originChatKey, saveErrorLabel });
  });

  if (awaitSave) {
    await persistPromise;
  } else {
    void persistPromise;
  }
}

export async function switchHistoricalSwipe(
  modCtx,
  mesId,
  targetSwipeId,
  { onAfterSwitch, onAfterBranchChange, allowLast = false, deferSave = false } = {},
) {
  if (!modCtx || isSwitching) return false;
  if (isBgPrepping(modCtx) && !(await waitIfBgPrepping(modCtx))) return false;

  const { st } = modCtx;
  const stCtx = st.getContext();
  const eligible = allowLast ? isSwipeableMessage(stCtx, mesId) : isManagedSwipeMessage(stCtx, mesId);
  if (!eligible) return false;

  if (isMessageEditing(mesId)) {
    toastr.info('请先完成该楼层的消息编辑后再切换 Swipe', '全局 Swipe');
    return false;
  }

  const msg = stCtx.chat[mesId];
  st.ensureMessageSwipesInitialized(msg);

  const total = msg.swipes.length;
  if (total <= 1) return false;

  const clampedTarget = ((targetSwipeId % total) + total) % total;
  if (clampedTarget === msg.swipe_id) {
    onAfterSwitch?.(mesId);
    return true;
  }

  const dependencyMode = isDependencyMode(modCtx);
  if (dependencyMode && hasNativeBusyConflict(modCtx)) {
    return false;
  }

  const scrollAnchor = captureMessageScrollAnchor(mesId);

  return withSwitchLock(async () => {
    const prevSwipeId = msg.swipe_id;
    if (typeof msg.swipes[clampedTarget] !== 'string') {
      console.warn(LOG, `切换历史楼层 #${mesId} 到 Swipe #${clampedTarget} 失败：目标槽位无效`);
      return false;
    }

    syncCurrentToSwipe(stCtx, msg);
    let branchChanged = false;
    let stash = { branchChanged: false, hadCurrentHidden: false, hadCurrentGhosts: false };
    const targetInfo = msg.swipe_info[clampedTarget];

    if (dependencyMode) {
      stash = stashBranchOnCurrentSwipe(stCtx, msg, mesId, prevSwipeId);
      branchChanged = stash.branchChanged;
    }

    syncSwipeToMessage(msg, clampedTarget);

    if (dependencyMode && restoreBranchFromSwipe(stCtx, mesId, targetInfo, stash)) {
      branchChanged = true;
    }

    try {
      stCtx.updateMessageBlock(mesId, msg, { rerenderMessage: true });
    } catch (err) {
      console.warn(LOG, `重渲染历史楼层 #${mesId} 失败:`, err);
    }
    syncAuxiliaryMessageDOM(mesId, msg);

    await commitSwipeMutation(modCtx, stCtx, {
      mesId,
      scrollAnchor,
      restoreAnchor: true,
      branchChanged,
      refreshLastIfNoBranch: mesId === stCtx.chat.length - 1 && !msg.is_user && !msg.is_system,
      deferSave,
      onAfterSwitch,
      onAfterBranchChange,
      tailErrorLabel: `重渲染楼层 #${mesId} 后续分支失败:`,
      saveErrorLabel: '保存聊天失败:',
    });

    return true;
  });
}

export async function handleNativeSwipeRestore(modCtx, rawMesId, { onAfterRestore } = {}) {
  if (!modCtx || !isDependencyMode(modCtx)) return false;
  if (internalSwipeEmitDepth > 0 || isSwitching) return false;

  const mesId = Number(rawMesId);
  const stCtx = modCtx.st.getContext();
  if (!Array.isArray(stCtx?.chat)) return false;
  if (!Number.isInteger(mesId) || mesId < 0 || mesId !== stCtx.chat.length - 1) return false;

  const msg = stCtx.chat[mesId];
  if (!msg || !Array.isArray(msg.swipes) || !Array.isArray(msg.swipe_info)) return false;

  const curSwipeId = msg.swipe_id;
  if (!Number.isInteger(curSwipeId) || curSwipeId < 0 || curSwipeId >= msg.swipes.length) {
    return false;
  }

  const targetInfo = msg.swipe_info[curSwipeId];
  const savedTail = targetInfo?.[BRANCH_TAIL_KEY];
  const hasTail = Array.isArray(savedTail) && savedTail.length > 0;
  const hasPrefixHidden = Array.isArray(targetInfo?.[PREFIX_HIDDEN_KEY]);
  const hasPrefixGhosts = Boolean(targetInfo?.[PREFIX_GHOSTS_KEY] && typeof targetInfo[PREFIX_GHOSTS_KEY] === 'object');
  if (!hasTail && !hasPrefixHidden && !hasPrefixGhosts) return false;

  const scrollAnchor = captureMessageScrollAnchor(mesId);

  return withSwitchLock(async () => {
    try {
      if (hasPrefixHidden) {
        restorePrefixHidden(stCtx.chat, mesId, targetInfo);
      }
      if (hasPrefixGhosts) {
        restorePrefixGhosts(stCtx.chat, mesId, targetInfo);
      }
      if (hasTail) {
        stCtx.chat.push(...savedTail);
        delete targetInfo[BRANCH_TAIL_KEY];

        await syncTailDOMAfterBranchSwitch(modCtx, stCtx, mesId);
        restoreMessageScrollAnchor(mesId, scrollAnchor, { stabilize: true });
      }
      onAfterRestore?.();
      if (hasTail) {
        modCtx.bus.emit('gs:branch:changed', { mesId });
      }

      try {
        await stCtx.saveChat();
      } catch (err) {
        console.warn(LOG, '恢复分支后保存聊天失败:', err);
      }
      return true;
    } catch (err) {
      console.warn(LOG, `恢复楼层 #${mesId} 分支失败:`, err);
      return false;
    }
  });
}

export async function revealBranchPath(
  modCtx,
  steps,
  { scroll = true, flash = true, awaitSave = true, onAfterSwitch, onAfterBranchChange, onBeforeScroll } = {},
) {
  if (!modCtx || !Array.isArray(steps) || steps.length === 0) return false;
  if (isSwitching) return false;
  if (isBgPrepping(modCtx) && !(await waitIfBgPrepping(modCtx))) return false;
  if (hasNativeBusyConflict(modCtx)) return false;

  const { st } = modCtx;
  const stCtx = st.getContext();
  if (!Array.isArray(stCtx?.chat)) return false;

  const dependencyMode = isDependencyMode(modCtx);
  const finalStep = steps[steps.length - 1];

  return withSwitchLock(async () => {
    let firstChangedMesId = -1;
    let branchChanged = false;
    let anyChanged = false;

    for (let i = 0; i < steps.length; i++) {
      const { mesId, swipeIndex } = steps[i];
      if (!Number.isInteger(mesId) || mesId < 0 || mesId >= stCtx.chat.length) {
        return false;
      }

      const msg = stCtx.chat[mesId];
      if (!isSwipeableMessage(stCtx, mesId)) return false;
      st.ensureMessageSwipesInitialized(msg);

      if (!Number.isInteger(swipeIndex) || swipeIndex < 0 || swipeIndex >= msg.swipes.length) {
        return false;
      }

      if (msg.swipe_id === swipeIndex) {
        continue;
      }

      const prevSwipeId = msg.swipe_id;
      syncCurrentToSwipe(stCtx, msg);

      const shouldManageBranch = i < steps.length - 1 || dependencyMode;
      const targetInfo = msg.swipe_info[swipeIndex];
      let stash = { branchChanged: false, hadCurrentHidden: false, hadCurrentGhosts: false };
      if (shouldManageBranch) {
        stash = stashBranchOnCurrentSwipe(stCtx, msg, mesId, prevSwipeId);
        if (stash.branchChanged) branchChanged = true;
      }

      syncSwipeToMessage(msg, swipeIndex);

      if (shouldManageBranch && restoreBranchFromSwipe(stCtx, mesId, targetInfo, stash)) {
        branchChanged = true;
      }

      anyChanged = true;
      if (firstChangedMesId === -1) {
        firstChangedMesId = mesId;
      }
    }

    const finalizeScroll = () => {
      onBeforeScroll?.();
      if (scroll) {
        scrollToMessage(finalStep.mesId, { flash });
      }
    };

    if (anyChanged && firstChangedMesId !== -1) {
      const firstMsg = stCtx.chat[firstChangedMesId];
      if (firstMsg) {
        try {
          stCtx.updateMessageBlock(firstChangedMesId, firstMsg, { rerenderMessage: true });
        } catch (err) {
          console.warn(LOG, `跳转重渲染楼层 #${firstChangedMesId} 失败:`, err);
        }
        syncAuxiliaryMessageDOM(firstChangedMesId, firstMsg);
      }

      await commitSwipeMutation(modCtx, stCtx, {
        mesId: finalStep.mesId,
        redrawTailFromMesId: firstChangedMesId,
        branchChanged,
        alwaysRefreshSwipeUI: true,
        awaitSave,
        onAfterSwitch,
        onAfterBranchChange,
        onBeforePersist: finalizeScroll,
        tailErrorLabel: `跳转重渲染楼层 #${firstChangedMesId} 后续分支失败:`,
        saveErrorLabel: '跳转分支后保存聊天失败:',
      });
    } else {
      finalizeScroll();
    }

    return true;
  });
}
