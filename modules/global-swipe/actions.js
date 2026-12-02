/**
 * 全局 Swipe 核心操作：
 * - 历史 AI 楼层判定
 * - 原地切换已有 Swipe（同步 swipe_info、局部重渲染、触发 MESSAGE_SWIPED 并持久化）
 * - 历史楼层末条新建 Swipe（自然通过 ctx.getService('background-generate') 委派，无服务时自然降级为循环）
 */

const LOG = '[全局 Swipe]';

/**
 * 判断某楼层是否为可操作的历史 AI 楼层（严格排除末层、用户消息、系统消息等）。
 */
export function isHistoricalSwipeableMessage(stCtx, mesId) {
  if (!stCtx || !Array.isArray(stCtx.chat)) return false;
  if (!Number.isInteger(mesId) || mesId < 0 || mesId >= stCtx.chat.length - 1) return false;
  const msg = stCtx.chat[mesId];
  if (!msg) return false;
  if (msg.is_user || msg.is_system) return false;
  if (msg.extra?.isSmallSys) return false;
  if (msg.extra?.swipeable === false) return false;
  return true;
}

/**
 * 判断当前是否允许对指定历史 AI 楼层发起后台新建 Swipe。
 * 完全基于 service 能力发现，未启用 background-generate 时自然返回 false。
 */
export function canCreateHistoricalSwipe(modCtx, mesId) {
  if (!modCtx) return false;
  if (modCtx.settings?.allowCreateOnRight === false) return false;
  // 开场白（mesId === 0）前面没有用户消息上下文，仅允许切换已有开场白，不触发新建
  if (!Number.isInteger(mesId) || mesId <= 0) return false;

  const bg = modCtx.getService('background-generate');
  if (!bg || typeof bg.submitSwipe !== 'function') return false;

  const { st } = modCtx;
  if (!st.isSingleCharChatReady()) return false;
  if (st.isNativeBusy() || st.isPopupOpen()) return false;
  if (!st.getCurrentChatFileName()) return false;

  return true;
}

/**
 * 将当前消息状态回写到 swipe_info[swipe_id]（与 ST 原生 syncMesToSwipe 保持一致）。
 */
function syncCurrentToSwipe(stCtx, msg) {
  const curId = msg.swipe_id;
  if (typeof curId !== 'number' || !Array.isArray(msg.swipes) || !Array.isArray(msg.swipe_info)) {
    return;
  }
  if (typeof msg.swipes[curId] !== 'string') return;

  if (stCtx.chatMetadata?.tainted || (Array.isArray(stCtx.chat) && stCtx.chat.length > 1)) {
    msg.swipes[curId] = msg.mes;
  }

  const info = msg.swipe_info[curId] || (msg.swipe_info[curId] = {});
  info.send_date = msg.send_date;
  info.gen_started = msg.gen_started;
  info.gen_finished = msg.gen_finished;
  info.extra = structuredClone(msg.extra || {});
}

/**
 * 将目标 swipe_id 的内容与元数据同步到消息主字段（与 ST 原生 syncSwipeToMes 保持一致）。
 */
function syncSwipeToMessage(msg, targetSwipeId) {
  if (!Array.isArray(msg.swipes) || typeof msg.swipes[targetSwipeId] !== 'string') {
    return false;
  }
  const info = msg.swipe_info?.[targetSwipeId];
  msg.swipe_id = targetSwipeId;
  msg.mes = msg.swipes[targetSwipeId];
  msg.send_date = info?.send_date;
  msg.gen_started = info?.gen_started;
  msg.gen_finished = info?.gen_finished;
  msg.extra = structuredClone(info?.extra || {});
  return true;
}

/**
 * 若 background-generate 正处于约 30ms 的 prompt 组装窗口，等待其还原 chat[] 后再操作。
 * 返回 false 表示等待后聊天已切换，应放弃本次操作。
 */
async function waitIfBgPrepping(modCtx) {
  const originChatKey = modCtx.st.computeCurrentChatKey();
  const bg = modCtx.getService('background-generate');
  if (bg?.isPreppingPrompt?.()) {
    try {
      await bg.whenPrepIdle();
    } catch (_) {
      // 忽略等待异常
    }
    if (modCtx.st.computeCurrentChatKey() !== originChatKey) {
      return false;
    }
  }
  return true;
}

/**
 * 同步历史楼层切换后的附属 DOM 信息（时间戳、Token 计数、耗时等）。
 */
function syncAuxiliaryMessageDOM(mesId, msg) {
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

/**
 * 原地切换到指定历史 AI 楼层的目标 Swipe。
 */
export async function switchHistoricalSwipe(modCtx, mesId, targetSwipeId, { onAfterSwitch } = {}) {
  if (!modCtx) return false;
  if (!(await waitIfBgPrepping(modCtx))) return false;

  const { st } = modCtx;
  const stCtx = st.getContext();
  if (!isHistoricalSwipeableMessage(stCtx, mesId)) return false;

  // 若该楼层正在被用户手动编辑，不打断编辑
  if ($(`#chat > .mes[mesid="${mesId}"] .mes_edit_done:visible`).length > 0) {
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

  // 1. 回写当前槽位，再切到目标槽位
  syncCurrentToSwipe(stCtx, msg);
  if (!syncSwipeToMessage(msg, clampedTarget)) {
    console.warn(LOG, `切换历史楼层 #${mesId} 到 Swipe #${clampedTarget} 失败`);
    return false;
  }

  // 2. 局部重渲染该楼层（含正文、思考过程 UI、代码块复制按钮、媒体）
  try {
    stCtx.updateMessageBlock(mesId, msg, { rerenderMessage: true });
  } catch (err) {
    console.warn(LOG, `重渲染历史楼层 #${mesId} 失败:`, err);
  }
  syncAuxiliaryMessageDOM(mesId, msg);

  // 3. 刷新 UI 状态并触发原生 MESSAGE_SWIPED 事件（兼容 cache-usage-log、background-generate 等）
  onAfterSwitch?.(mesId);
  try {
    await stCtx.eventSource.emit(stCtx.eventTypes.MESSAGE_SWIPED, mesId);
  } catch (err) {
    console.warn(LOG, '派发 MESSAGE_SWIPED 事件异常:', err);
  }

  // 4. 持久化聊天记录
  try {
    await stCtx.saveChat();
  } catch (err) {
    console.warn(LOG, '保存聊天失败:', err);
  }

  return true;
}

/**
 * 响应历史 AI 楼层的左/右箭头点击。
 * @param {object} modCtx 模块上下文
 * @param {number} mesId 楼层 ID
 * @param {'left'|'right'} direction 方向
 * @param {object} [hooks] 回调
 */
export async function handleHistoricalSwipeClick(modCtx, mesId, direction, { onAfterSwitch } = {}) {
  if (!modCtx) return;
  if (!(await waitIfBgPrepping(modCtx))) return;

  const { st } = modCtx;
  const stCtx = st.getContext();
  if (!isHistoricalSwipeableMessage(stCtx, mesId)) return;

  if ($(`#chat > .mes[mesid="${mesId}"] .mes_edit_done:visible`).length > 0) {
    toastr.info('请先完成该楼层的消息编辑后再操作 Swipe', '全局 Swipe');
    return;
  }

  const msg = stCtx.chat[mesId];
  st.ensureMessageSwipesInitialized(msg);

  const total = msg.swipes.length;
  const cur = msg.swipe_id;

  if (direction === 'left') {
    if (total <= 1) return;
    const prevId = cur > 0 ? cur - 1 : total - 1;
    await switchHistoricalSwipe(modCtx, mesId, prevId, { onAfterSwitch });
    return;
  }

  // direction === 'right'
  if (cur < total - 1) {
    await switchHistoricalSwipe(modCtx, mesId, cur + 1, { onAfterSwitch });
    return;
  }

  // 已在最后一条 Swipe：若后台生成可用且允许新建，直接发起后台新建 Swipe
  if (canCreateHistoricalSwipe(modCtx, mesId)) {
    const bg = modCtx.getService('background-generate');
    // 新建前先把当前槽位的潜在修改同步回 swipe_info
    syncCurrentToSwipe(stCtx, msg);
    const taskId = await bg.submitSwipe(mesId, { allowNonLastSwipe: true });
    if (taskId) {
      onAfterSwitch?.(mesId);
    }
    return;
  }

  // 未启用后台生成或不允许新建时，自然降级为循环切回第 1 条
  if (total > 1) {
    await switchHistoricalSwipe(modCtx, mesId, 0, { onAfterSwitch });
  }
}
