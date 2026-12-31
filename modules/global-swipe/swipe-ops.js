/**
 * 全局 Swipe 增删改与快捷动作：
 * - 历史/受管楼层左右切换与新建 Swipe 调度
 * - 编辑另存为新 Swipe、克隆/重试为新 Swipe 与自动续发
 * - 删除消息与删除单条 Swipe
 */

import {
  BRANCH_TAIL_KEY,
  PREFIX_GHOSTS_KEY,
  PREFIX_HIDDEN_KEY,
  savePrefixGhostsSnapshot,
  savePrefixHiddenSnapshot,
  spliceSwipeSlot,
  syncCurrentToSwipe,
} from '../../shared/swipe-branch.js';
import {
  LOG,
  canCreateHistoricalSwipe,
  captureMessageScrollAnchor,
  commitSwipeMutation,
  hasNativeBusyConflict,
  isBgPrepping,
  isBranchSwitching,
  isDependencyMode,
  isManagedSwipeMessage,
  isMessageEditing,
  isSwipeableMessage,
  openMessageEditor,
  stashBranchOnCurrentSwipe,
  switchHistoricalSwipe,
  syncAuxiliaryMessageDOM,
  syncTailDOMAfterBranchSwitch,
  waitIfBgPrepping,
  withSwitchLock,
} from './branch-tx.js';

async function createBackgroundAiSwipe(modCtx, mesId, { onAfterSwitch, onAfterBranchChange } = {}) {
  const { st } = modCtx;
  const stCtx = st.getContext();
  const bg = modCtx.getService('background-generate');
  if (!bg?.submitSwipe || !st.isSingleCharChatReady()) return false;

  const msg = stCtx.chat?.[mesId];
  if (!msg || msg.is_user) return false;
  st.ensureMessageSwipesInitialized(msg);

  const cur = typeof msg.swipe_id === 'number' ? msg.swipe_id : 0;
  syncCurrentToSwipe(stCtx, msg);

  let stashedTail = null;
  const wasSelfHidden = Boolean(msg.is_system && !msg.extra?.isSmallSys);
  if (isDependencyMode(modCtx)) {
    if (hasNativeBusyConflict(modCtx)) return false;
    stashedTail = stCtx.chat.splice(mesId + 1);
    const curInfo = msg.swipe_info[cur] || (msg.swipe_info[cur] = {});
    savePrefixHiddenSnapshot(stCtx.chat, mesId, curInfo);
    savePrefixGhostsSnapshot(stCtx.chat, mesId, curInfo);
    if (stashedTail.length > 0) {
      curInfo[BRANCH_TAIL_KEY] = structuredClone(stashedTail);
      await syncTailDOMAfterBranchSwitch(modCtx, stCtx, mesId);
    } else {
      delete curInfo[BRANCH_TAIL_KEY];
    }
    if (wasSelfHidden) {
      msg.is_system = false;
      $(`#chat > .mes[mesid="${mesId}"]`).attr('is_system', 'false');
    }
  }

  const taskId = await bg.submitSwipe(mesId, { allowNonLastSwipe: true });
  if (taskId) {
    if (stashedTail && stashedTail.length > 0) {
      onAfterBranchChange?.();
      modCtx.bus.emit('gs:branch:changed', { mesId });
    } else {
      onAfterSwitch?.(mesId);
    }
    return true;
  }

  // 启动失败时还原隐藏状态与刚刚收起的后续楼层
  const curInfo = msg.swipe_info[cur];
  if (wasSelfHidden) {
    msg.is_system = true;
    $(`#chat > .mes[mesid="${mesId}"]`).attr('is_system', 'true');
  }
  if (curInfo) {
    delete curInfo[PREFIX_HIDDEN_KEY];
    delete curInfo[PREFIX_GHOSTS_KEY];
  }
  if (stashedTail && stashedTail.length > 0) {
    if (curInfo) {
      delete curInfo[BRANCH_TAIL_KEY];
    }
    stCtx.chat.push(...stashedTail);
    await syncTailDOMAfterBranchSwitch(modCtx, stCtx, mesId);
    onAfterBranchChange?.();
  }
  return false;
}

const pendingSwipeSteps = new Map();
let isDrainingSwipeSteps = false;

export function resetPendingSwipeSteps() {
  pendingSwipeSteps.clear();
}

/**
 * 纯函数：根据当前位置、总数、累积偏移量与边界策略计算合并后的目标 Swipe 索引。
 * 向右始终钳制在 total - 1，避免快速连按或长按右键越界误触发新建 Swipe 或打开编辑框。
 */
export function resolveCoalescedSwipeTarget({ cur, total, delta, wrapLeft = false }) {
  if (!Number.isInteger(total) || total <= 1) return cur;
  const safeCur = Number.isInteger(cur) && cur >= 0 && cur < total ? cur : 0;
  if (!Number.isInteger(delta) || delta === 0) return safeCur;
  if (delta < 0) {
    return wrapLeft ? (((safeCur + delta) % total) + total) % total : Math.max(0, safeCur + delta);
  }
  return Math.min(total - 1, safeCur + delta);
}

function enqueueSwipeStep(modCtx, mesId, delta, allowLast, wrapLeft, opts) {
  const existing = pendingSwipeSteps.get(mesId);
  if (existing) {
    existing.modCtx = modCtx;
    existing.delta += delta;
    existing.allowLast = allowLast;
    existing.wrapLeft = wrapLeft;
    existing.opts = opts;
  } else {
    pendingSwipeSteps.set(mesId, { modCtx, mesId, delta, allowLast, wrapLeft, opts });
  }
}

/**
 * 按楼层独立累加合并的 Swipe 切换调度器：
 * 当前切换锁被异步分支重绘占用时，各楼层连按独立累加 delta，锁释放后按序合并直达目标，跨楼层互不覆盖。
 */
export async function stepSwipe(
  modCtx,
  mesId,
  direction,
  { allowLast = false, wrapLeft = !allowLast, onAfterSwitch, onAfterBranchChange } = {},
) {
  if (!modCtx) return false;
  const delta = direction === 'right' ? 1 : -1;
  const opts = { onAfterSwitch, onAfterBranchChange };

  if (isDrainingSwipeSteps || isBranchSwitching()) {
    enqueueSwipeStep(modCtx, mesId, delta, allowLast, wrapLeft, opts);
    return true;
  }

  isDrainingSwipeSteps = true;
  let switchedAny = false;
  let current = { modCtx, mesId, delta, allowLast, wrapLeft, opts };

  try {
    while (current) {
      const ctx = current.modCtx;
      const stCtx = ctx?.st?.getContext?.();
      const msg = stCtx?.chat?.[current.mesId];
      if (msg) {
        const total = Array.isArray(msg.swipes) && msg.swipes.length > 0 ? msg.swipes.length : 1;
        const cur = typeof msg.swipe_id === 'number' && msg.swipe_id >= 0 && msg.swipe_id < total ? msg.swipe_id : 0;
        const targetId = resolveCoalescedSwipeTarget({
          cur,
          total,
          delta: current.delta,
          wrapLeft: current.wrapLeft,
        });
        if (targetId !== cur) {
          const ok = await switchHistoricalSwipe(ctx, current.mesId, targetId, {
            allowLast: current.allowLast,
            deferSave: true,
            ...current.opts,
          });
          if (ok) switchedAny = true;
        }
      }

      const nextIter = pendingSwipeSteps.entries().next();
      if (nextIter.done) {
        current = null;
      } else {
        const [nextKey, nextVal] = nextIter.value;
        pendingSwipeSteps.delete(nextKey);
        current = nextVal;
      }
    }
  } finally {
    isDrainingSwipeSteps = false;
  }

  return switchedAny;
}

export async function handleHistoricalSwipeClick(
  modCtx,
  mesId,
  direction,
  { isRepeat = false, onAfterSwitch, onAfterBranchChange } = {},
) {
  if (!modCtx) return;

  const { st } = modCtx;
  const stCtx = st.getContext();
  if (!isManagedSwipeMessage(stCtx, mesId)) return;

  if (isMessageEditing(mesId)) {
    toastr.info('请先完成该楼层的消息编辑后再操作 Swipe', '全局 Swipe');
    return;
  }

  const msg = stCtx.chat[mesId];
  const isUser = Boolean(msg.is_user);
  const total = Array.isArray(msg.swipes) && msg.swipes.length > 0 ? msg.swipes.length : 1;
  const cur = typeof msg.swipe_id === 'number' && msg.swipe_id >= 0 && msg.swipe_id < total ? msg.swipe_id : 0;
  const isRightAtEnd = direction === 'right' && cur >= total - 1;

  // 长按键盘右键滑到末尾时停住，不误触发新建 Swipe 或打开编辑框
  if (isRightAtEnd && isRepeat) return;

  // 分支切换进行中只允许累加已有 Swipe 步数，不并发触发新建 Swipe
  if (isBranchSwitching()) {
    await stepSwipe(modCtx, mesId, direction, { allowLast: false, wrapLeft: true, onAfterSwitch, onAfterBranchChange });
    return;
  }

  // 用户消息在末条向右时直接同步映射为打开原生编辑，保持在同步手势栈内以便聚焦光标
  if (isUser && isRightAtEnd) {
    openMessageEditor(mesId);
    return;
  }

  if (isBgPrepping(modCtx)) {
    if (!(await waitIfBgPrepping(modCtx))) return;
  }

  const latestCtx = st.getContext();
  if (!isManagedSwipeMessage(latestCtx, mesId)) return;
  if (isMessageEditing(mesId)) {
    toastr.info('请先完成该楼层的消息编辑后再操作 Swipe', '全局 Swipe');
    return;
  }

  const latestMsg = latestCtx.chat[mesId];
  const latestIsUser = Boolean(latestMsg.is_user);
  const latestTotal =
    Array.isArray(latestMsg.swipes) && latestMsg.swipes.length > 0 ? latestMsg.swipes.length : 1;
  const latestCur =
    typeof latestMsg.swipe_id === 'number' && latestMsg.swipe_id >= 0 && latestMsg.swipe_id < latestTotal
      ? latestMsg.swipe_id
      : 0;

  if (direction === 'left') {
    if (latestTotal <= 1) return;
    await stepSwipe(modCtx, mesId, 'left', { allowLast: false, wrapLeft: true, onAfterSwitch, onAfterBranchChange });
    return;
  }

  if (latestCur < latestTotal - 1) {
    await stepSwipe(modCtx, mesId, 'right', { allowLast: false, wrapLeft: true, onAfterSwitch, onAfterBranchChange });
    return;
  }

  if (latestIsUser) {
    openMessageEditor(mesId);
    return;
  }

  st.ensureMessageSwipesInitialized(latestMsg);
  if (canCreateHistoricalSwipe(modCtx, mesId)) {
    await createBackgroundAiSwipe(modCtx, mesId, { onAfterSwitch, onAfterBranchChange });
    return;
  }

  if (latestTotal > 1) {
    await switchHistoricalSwipe(modCtx, mesId, 0, { deferSave: true, onAfterSwitch, onAfterBranchChange });
  }
}

export async function triggerAutoSendAfterUserSwipe(modCtx) {
  if (!modCtx) return false;
  const { st } = modCtx;
  const stCtx = st.getContext();

  const bg = modCtx.getService?.('background-generate');
  if (bg?.submitSend && st.isSingleCharChatReady()) {
    try {
      const started = await bg.submitSend('', { skipUserMessage: true });
      if (started) return true;
    } catch (err) {
      console.warn(LOG, '保存用户新 Swipe 后触发后台生成失败，尝试降级原生发送:', err);
    }
  }

  if (st.isNativeBusy()) return false;
  if (typeof stCtx?.generate !== 'function') return false;

  try {
    void Promise.resolve(stCtx.generate('normal', { automatic_trigger: true })).catch(err => {
      console.warn(LOG, '保存用户新 Swipe 后原生生成异常:', err);
    });
    return true;
  } catch (err) {
    console.warn(LOG, '保存用户新 Swipe 后触发原生生成失败:', err);
    return false;
  }
}

export async function saveEditedMessageAsNewSwipe(
  modCtx,
  mesId,
  { onAfterSwitch, onAfterBranchChange } = {},
) {
  if (!modCtx || isBranchSwitching()) return false;
  if (!(await waitIfBgPrepping(modCtx))) return false;

  const { st } = modCtx;
  const stCtx = st.getContext();
  if (!isSwipeableMessage(stCtx, mesId)) return false;

  const $mes = $(`#chat > .mes[mesid="${mesId}"]`);
  const $editDone = $mes.find('.mes_edit_done:visible').first();
  if (!$editDone.length) return false;

  const dependencyMode = isDependencyMode(modCtx);
  if (dependencyMode && hasNativeBusyConflict(modCtx)) {
    return false;
  }

  const msg = stCtx.chat[mesId];
  st.ensureMessageSwipesInitialized(msg);

  const scrollAnchor = captureMessageScrollAnchor(mesId);
  let shouldAutoSend = false;

  const ok = await withSwitchLock(async () => {
    const prevSwipeId = msg.swipe_id;
    syncCurrentToSwipe(stCtx, msg);

    const branchChanged = dependencyMode
      ? stashBranchOnCurrentSwipe(stCtx, msg, mesId, prevSwipeId).branchChanged
      : false;

    const newSwipeId = msg.swipes.length;
    const nowDate = stCtx.humanizedDateTime?.() || msg.send_date;
    msg.swipes.push(msg.mes ?? '');
    msg.swipe_info.push({
      send_date: nowDate,
      gen_started: undefined,
      gen_finished: undefined,
      extra: structuredClone(msg.extra || {}),
    });
    msg.swipe_id = newSwipeId;
    msg.send_date = nowDate;

    const updatedEvent = stCtx.eventTypes?.MESSAGE_UPDATED;
    await new Promise(resolve => {
      let settled = false;
      let unsub = () => {};
      const finish = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        unsub();
        resolve();
      };
      const timer = window.setTimeout(finish, 400);
      if (updatedEvent) {
        unsub = st.on(updatedEvent, updatedId => {
          if (Number(updatedId) === mesId) {
            finish();
          }
        });
      }
      $editDone.trigger('click');
    });

    syncCurrentToSwipe(stCtx, msg);
    syncAuxiliaryMessageDOM(mesId, msg);

    await commitSwipeMutation(modCtx, stCtx, {
      mesId,
      scrollAnchor,
      restoreAnchor: true,
      branchChanged,
      refreshLastIfNoBranch: mesId === stCtx.chat.length - 1 && !msg.is_user,
      onAfterSwitch,
      onAfterBranchChange,
      tailErrorLabel: `保存新 Swipe 后重渲染楼层 #${mesId} 后续分支失败:`,
      saveErrorLabel: '保存新 Swipe 后持久化聊天失败:',
    });

    shouldAutoSend = Boolean(msg.is_user && !msg.is_system && mesId === stCtx.chat.length - 1);
    return true;
  });

  if (ok && shouldAutoSend) {
    await triggerAutoSendAfterUserSwipe(modCtx);
  }

  return ok;
}

/**
 * 克隆当前消息为一条新 Swipe 的统一核心实现，供用户重试与通用复制为新 Swipe 共用。
 */
async function cloneMessageAsNewSwipe(
  modCtx,
  mesId,
  {
    unhideSelf = false,
    clearGenTimes = false,
    markTainted = false,
    autoSend = false,
    tailErrorLabel,
    saveErrorLabel,
    onAfterSwitch,
    onAfterBranchChange,
  },
) {
  const { st } = modCtx;
  const stCtx = st.getContext();
  const dependencyMode = isDependencyMode(modCtx);
  if (dependencyMode && hasNativeBusyConflict(modCtx)) {
    return false;
  }

  const msg = stCtx.chat[mesId];
  st.ensureMessageSwipesInitialized(msg);

  const scrollAnchor = captureMessageScrollAnchor(mesId);
  let shouldAutoSend = false;

  const ok = await withSwitchLock(async () => {
    const prevSwipeId = msg.swipe_id;
    syncCurrentToSwipe(stCtx, msg);

    let branchChanged = false;
    if (dependencyMode) {
      branchChanged = stashBranchOnCurrentSwipe(stCtx, msg, mesId, prevSwipeId).branchChanged;
      if (unhideSelf && msg.is_system && !msg.extra?.isSmallSys) {
        msg.is_system = false;
        $(`#chat > .mes[mesid="${mesId}"]`).attr('is_system', 'false');
      }
    }

    const clonedText = msg.mes ?? '';
    const clonedExtra = structuredClone(msg.extra || {});
    const nowDate = stCtx.humanizedDateTime?.() || msg.send_date;
    const newSwipeId = msg.swipes.length;

    msg.swipes.push(clonedText);
    msg.swipe_info.push({
      send_date: nowDate,
      gen_started: undefined,
      gen_finished: undefined,
      extra: clonedExtra,
    });
    msg.swipe_id = newSwipeId;
    msg.mes = clonedText;
    msg.send_date = nowDate;
    if (clearGenTimes) {
      msg.gen_started = undefined;
      msg.gen_finished = undefined;
    }
    msg.extra = structuredClone(clonedExtra);

    if (markTainted && stCtx.chatMetadata) {
      stCtx.chatMetadata.tainted = true;
    }

    syncAuxiliaryMessageDOM(mesId, msg);

    await commitSwipeMutation(modCtx, stCtx, {
      mesId,
      scrollAnchor,
      restoreAnchor: true,
      branchChanged,
      refreshLastIfNoBranch: !autoSend && mesId === stCtx.chat.length - 1 && !msg.is_user && !msg.is_system,
      onAfterSwitch,
      onAfterBranchChange,
      tailErrorLabel,
      saveErrorLabel,
    });

    shouldAutoSend = autoSend && Boolean(!msg.is_system && mesId === stCtx.chat.length - 1);
    return true;
  });

  if (ok && shouldAutoSend) {
    await triggerAutoSendAfterUserSwipe(modCtx);
  }

  return ok;
}

export async function retryMessageAsNewSwipe(
  modCtx,
  mesId,
  { onAfterSwitch, onAfterBranchChange } = {},
) {
  if (!modCtx || isBranchSwitching()) return false;
  if (!(await waitIfBgPrepping(modCtx))) return false;

  const { st } = modCtx;
  const stCtx = st.getContext();
  if (!isSwipeableMessage(stCtx, mesId)) return false;

  if (isMessageEditing(mesId)) {
    toastr.info('请先完成该楼层的消息编辑后再重试', '全局 Swipe');
    return false;
  }

  const msg = stCtx.chat[mesId];
  if (msg.is_user) {
    return cloneMessageAsNewSwipe(modCtx, mesId, {
      unhideSelf: true,
      autoSend: true,
      tailErrorLabel: '用户消息重试新 Swipe 后同步后续分支失败:',
      saveErrorLabel: '用户消息重试新建 Swipe 后持久化聊天失败:',
      onAfterSwitch,
      onAfterBranchChange,
    });
  }

  if (mesId === 0 && !stCtx.chatMetadata?.tainted) {
    toastr.info('开场白无法直接重试生成', '全局 Swipe');
    return false;
  }

  const bg = modCtx.getService?.('background-generate');
  if (bg?.submitSwipe && st.isSingleCharChatReady()) {
    return createBackgroundAiSwipe(modCtx, mesId, { onAfterSwitch, onAfterBranchChange });
  }

  const isLast = mesId === stCtx.chat.length - 1;
  if (!isLast) {
    toastr.info('历史楼层重试需要启用「后台生成」模块', '全局 Swipe');
    return false;
  }

  if (st.isNativeBusy()) {
    toastr.info('当前正在生成中，请稍后再试', '全局 Swipe');
    return false;
  }

  st.ensureMessageSwipesInitialized(msg);
  const curId = typeof msg.swipe_id === 'number' ? msg.swipe_id : 0;
  syncCurrentToSwipe(stCtx, msg);
  const curInfo = msg.swipe_info[curId] || (msg.swipe_info[curId] = { extra: {} });
  savePrefixHiddenSnapshot(stCtx.chat, mesId, curInfo);
  savePrefixGhostsSnapshot(stCtx.chat, mesId, curInfo);

  msg.swipe_id = msg.swipes.length - 1;

  if (typeof stCtx.swipe?.right !== 'function') return false;
  try {
    void Promise.resolve(stCtx.swipe.right()).catch(err => {
      console.warn(LOG, '末层 AI 重试触发原生新建 Swipe 异常:', err);
    });
    return true;
  } catch (err) {
    console.warn(LOG, '末层 AI 重试触发原生新建 Swipe 失败:', err);
    return false;
  }
}

export async function duplicateMessageAsNewSwipe(
  modCtx,
  mesId,
  { onAfterSwitch, onAfterBranchChange } = {},
) {
  if (!modCtx || isBranchSwitching()) return false;
  if (!(await waitIfBgPrepping(modCtx))) return false;

  const stCtx = modCtx.st.getContext();
  if (!isSwipeableMessage(stCtx, mesId)) return false;

  if (isMessageEditing(mesId)) {
    toastr.info('请先完成该楼层的消息编辑后再复制为新 Swipe', '全局 Swipe');
    return false;
  }

  return cloneMessageAsNewSwipe(modCtx, mesId, {
    clearGenTimes: true,
    markTainted: true,
    autoSend: false,
    tailErrorLabel: '复制为新 Swipe 后同步后续分支失败:',
    saveErrorLabel: '复制为新 Swipe 后持久化聊天失败:',
    onAfterSwitch,
    onAfterBranchChange,
  });
}

export async function deleteChatMessage(
  modCtx,
  mesId,
  { onAfterSwitch, onAfterBranchChange } = {},
) {
  if (!modCtx) return false;
  const stCtx = modCtx.st.getContext();
  if (!Array.isArray(stCtx?.chat) || !Number.isInteger(mesId) || mesId < 0 || mesId >= stCtx.chat.length) {
    return false;
  }

  const msg = stCtx.chat[mesId];
  const askConfirm = Boolean(stCtx.powerUserSettings?.confirm_message_delete);

  if (Array.isArray(msg?.swipes) && msg.swipes.length > 1) {
    if (isMessageEditing(mesId)) {
      toastr.info('请先完成该楼层的消息编辑后再删除 Swipe', '全局 Swipe');
      return false;
    }

    const curSwipeId =
      typeof msg.swipe_id === 'number' && msg.swipe_id >= 0 && msg.swipe_id < msg.swipes.length
        ? msg.swipe_id
        : 0;

    if (askConfirm && typeof stCtx.callGenericPopup === 'function') {
      const confirmRes = await stCtx.callGenericPopup(
        `确定要删除当前 Swipe #${curSwipeId + 1}/${msg.swipes.length} 吗？`,
        stCtx.POPUP_TYPE?.CONFIRM,
        null,
        { okButton: '删除本 Swipe', cancelButton: '取消' },
      );
      if (confirmRes !== stCtx.POPUP_RESULT?.AFFIRMATIVE) {
        return false;
      }
    }

    const newSwipeId = await deleteMessageSwipe(modCtx, mesId, curSwipeId, {
      onAfterSwitch,
      onAfterBranchChange,
    });
    return newSwipeId !== null;
  }

  if (typeof stCtx.deleteMessage !== 'function') return false;
  await stCtx.deleteMessage(mesId, undefined, askConfirm);
  return true;
}

export async function deleteMessageSwipe(
  modCtx,
  mesId,
  swipeId,
  { onAfterSwitch, onAfterBranchChange } = {},
) {
  if (!modCtx) return null;
  if (!(await waitIfBgPrepping(modCtx))) return null;

  const { st } = modCtx;
  const stCtx = st.getContext();
  const msg = stCtx.chat?.[mesId];
  if (!msg || !Array.isArray(msg.swipes) || msg.swipes.length <= 1) {
    toastr.warning('无法删除最后一条 Swipe', '全局 Swipe');
    return null;
  }

  const targetIdx = Number(swipeId);
  if (!Number.isInteger(targetIdx) || targetIdx < 0 || targetIdx >= msg.swipes.length) {
    return null;
  }

  const curSwipeId = Number(msg.swipe_id ?? 0);

  if (targetIdx === curSwipeId) {
    const neighborId = targetIdx > 0 ? targetIdx - 1 : 1;
    const switched = await switchHistoricalSwipe(modCtx, mesId, neighborId, {
      allowLast: true,
      onAfterSwitch,
      onAfterBranchChange,
    });
    if (!switched) return null;
  }

  spliceSwipeSlot(msg, targetIdx);

  if (stCtx.chatMetadata) {
    stCtx.chatMetadata.tainted = true;
  }

  syncAuxiliaryMessageDOM(mesId, msg);
  if (mesId === stCtx.chat.length - 1 && !msg.is_user && !msg.is_system) {
    st.refreshSwipeUI(stCtx, mesId);
  }
  onAfterSwitch?.(mesId);

  try {
    await stCtx.eventSource.emit(stCtx.eventTypes.MESSAGE_SWIPE_DELETED, {
      messageId: mesId,
      swipeId: targetIdx,
      newSwipeId: msg.swipe_id,
    });
  } catch (err) {
    console.warn(LOG, '派发 MESSAGE_SWIPE_DELETED 事件异常:', err);
  }

  try {
    await stCtx.saveChat();
  } catch (err) {
    console.warn(LOG, '删除 Swipe 后保存聊天失败:', err);
  }

  return msg.swipe_id;
}
