/**
 * 全局 Swipe 核心操作：
 * - 历史 AI 楼层判定
 * - 支持两种切换模式：
 *   1. 依赖分支模式（默认）：将当前楼层之后的对话存入当前 swipe_info 的自定义字段，
 *      切到目标 Swipe 后自动还原其对应的后续楼层（无后续楼层则该层成为末层）；
 *      在末层通过原生 Swipe 切回时，自动监听 MESSAGE_SWIPED 恢复对应分支。
 *   2. 原地替换模式：仅替换当前楼层内容，保留下方已有楼层不变。
 * - 历史楼层末条新建 Swipe（自然通过 ctx.getService('background-generate') 委派，无服务时自然降级为循环）
 */

import { bus } from '../../core/bus.js';
import { CSS_PREFIX } from '../../core/meta.js';
import {
  BRANCH_TAIL_KEY,
  PREFIX_GHOSTS_KEY,
  PREFIX_HIDDEN_KEY,
  collectPrefixGhosts,
  collectPrefixHidden,
  restorePrefixGhosts,
  savePrefixGhostsSnapshot,
  savePrefixHiddenSnapshot,
} from '../../shared/swipe-branch.js';

const LOG = '[全局 Swipe]';
const JUMP_FLASH_CLASS = `${CSS_PREFIX}-gs-jump-flash`;
export { BRANCH_TAIL_KEY, PREFIX_GHOSTS_KEY, PREFIX_HIDDEN_KEY };

let isSwitching = false;
let internalSwipeEmitDepth = 0;

/**
 * 当前是否处于「依赖分支模式」（默认开启）。
 */
export function isDependencyMode(modCtx) {
  return (modCtx?.settings?.branchMode || 'dependency') === 'dependency';
}

/**
 * 获取某条消息的指定 swipe 下保存的隐藏分支楼层数量。
 */
export function getSwipeBranchCount(msg, swipeId) {
  const tail = msg?.swipe_info?.[swipeId]?.[BRANCH_TAIL_KEY];
  return Array.isArray(tail) ? tail.length : 0;
}

/**
 * 判断某楼层是否为可切换 Swipe 的 AI 楼层（包含末层及被 /hide 隐藏的普通 AI 楼层，排除小系统提示与不可滑消息）。
 */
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

/**
 * 判断某楼层是否为可切换 Swipe 的用户楼层（包含末层及被 /hide 隐藏的普通用户楼层，排除小系统提示与不可滑消息）。
 */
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

/**
 * 判断某楼层是否为可切换 Swipe 的消息（AI 或用户，包含末层）。
 */
export function isSwipeableMessage(stCtx, mesId) {
  return isSwipeableAiMessage(stCtx, mesId) || isSwipeableUserMessage(stCtx, mesId);
}

/**
 * 判断某楼层是否应由全局 Swipe 接管 UI 与点击：
 * - 历史 AI 楼层（未隐藏的末层 AI 仍走原生逻辑；被 /hide 隐藏的末层 AI 由全局 Swipe 接管）
 * - 任意用户楼层（含末层，因 ST 原生完全屏蔽用户消息的 Swipe 控件与交互）
 */
export function isManagedSwipeMessage(stCtx, mesId) {
  if (!stCtx || !Array.isArray(stCtx.chat)) return false;
  if (!Number.isInteger(mesId) || mesId < 0 || mesId >= stCtx.chat.length) return false;
  if (isSwipeableUserMessage(stCtx, mesId)) return true;
  if (!isSwipeableAiMessage(stCtx, mesId)) return false;
  if (mesId < stCtx.chat.length - 1) return true;
  return Boolean(stCtx.chat[mesId]?.is_system);
}

/**
 * 判断某楼层是否为可操作的历史 AI 楼层（严格排除末层、用户消息、系统小提示等）。
 * 开场白（mesId === 0）视作普通楼层一并纳入。
 */
export function isHistoricalSwipeableMessage(stCtx, mesId) {
  if (!stCtx || !Array.isArray(stCtx.chat)) return false;
  if (!Number.isInteger(mesId) || mesId < 0 || mesId >= stCtx.chat.length - 1) return false;
  return isSwipeableAiMessage(stCtx, mesId);
}

/**
 * 切入目标槽位时，按「缺省即全可见」语义恢复 0..mesId 的 is_system 状态并同步 DOM。
 * 只要目标槽位带有 PREFIX_HIDDEN_KEY，或离开前的原分支存在隐藏楼层（hadCurrentHidden），均执行精确同步。
 */
function restorePrefixHidden(chat, mesId, targetInfo, hadCurrentHidden = false) {
  const hasTargetKey = Boolean(targetInfo && Array.isArray(targetInfo[PREFIX_HIDDEN_KEY]));
  if (!hasTargetKey && !hadCurrentHidden) return false;
  const hiddenSet = new Set(hasTargetKey ? targetInfo[PREFIX_HIDDEN_KEY] : []);
  if (hasTargetKey) {
    delete targetInfo[PREFIX_HIDDEN_KEY];
  }

  let changed = false;
  const limit = Math.min(mesId, (chat?.length || 0) - 1);
  for (let i = 0; i <= limit; i++) {
    const m = chat[i];
    if (!m || m.extra?.isSmallSys) continue;
    const wantHidden = hiddenSet.has(i);
    if (Boolean(m.is_system) !== wantHidden) {
      m.is_system = wantHidden;
      const $m = $(`#chat > .mes[mesid="${i}"]`);
      if ($m.length) {
        $m.attr('is_system', String(wantHidden));
      }
      changed = true;
    }
  }
  return changed;
}

/**
 * 打开指定楼层的原生编辑界面（用于用户消息末条点右箭头/按右键时进入编辑）。
 */
export function openMessageEditor(mesId) {
  const $mes = $(`#chat > .mes[mesid="${mesId}"]`);
  if (!$mes.length) return false;
  if ($mes.find('.mes_edit_done:visible').length > 0) {
    $mes.find('.edit_textarea').trigger('focus');
    return true;
  }
  const $editBtn = $mes.find('.mes_edit').first();
  if (!$editBtn.length) return false;
  $editBtn.trigger('click');
  return true;
}

/**
 * 计算末层点击/按键切换 Swipe 时，目标 Swipe 是否带有隐藏后续分支。
 * 若带有后续分支，返回目标 swipeId（>= 0），供上层直接无动画接管，避免 ST 原生 swipe 动画重复刷新。
 */
export function getLastMessageBranchTargetSwipeId(modCtx, mesId, direction) {
  if (!modCtx || !isDependencyMode(modCtx)) return -1;
  const stCtx = modCtx.st.getContext();
  if (!Array.isArray(stCtx?.chat) || mesId !== stCtx.chat.length - 1) return -1;
  if (!isSwipeableAiMessage(stCtx, mesId)) return -1;

  const msg = stCtx.chat[mesId];
  if (!Array.isArray(msg.swipes) || msg.swipes.length <= 1) return -1;

  const total = msg.swipes.length;
  const cur = typeof msg.swipe_id === 'number' ? msg.swipe_id : 0;
  let targetId = -1;

  if (direction === 'left') {
    if (cur <= 0) return -1;
    targetId = cur - 1;
  } else if (direction === 'right') {
    // 末层已在最后一条时按右会触发新建 Swipe，不接管
    if (cur >= total - 1) return -1;
    targetId = cur + 1;
  }

  if (targetId < 0 || targetId >= total) return -1;
  const targetInfo = msg.swipe_info?.[targetId];
  const hasBranch = getSwipeBranchCount(msg, targetId) > 0;
  const hasTargetPrefixHidden = Array.isArray(targetInfo?.[PREFIX_HIDDEN_KEY]);
  const hasCurrentPrefixHidden = collectPrefixHidden(stCtx.chat, mesId).length > 0;
  const hasTargetPrefixGhosts = Boolean(targetInfo?.[PREFIX_GHOSTS_KEY] && typeof targetInfo[PREFIX_GHOSTS_KEY] === 'object');
  const hasCurrentPrefixGhosts = Object.keys(collectPrefixGhosts(stCtx.chat, mesId)).length > 0;
  return hasBranch || hasTargetPrefixHidden || hasCurrentPrefixHidden || hasTargetPrefixGhosts || hasCurrentPrefixGhosts
    ? targetId
    : -1;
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
 * 检查当前是否处于原生生成/切换中。
 * 后台生成（background-generate）已支持通过任务追踪键跨分支实时同步与落盘，不再拦截。
 */
function hasNativeBusyConflict(modCtx) {
  if (modCtx.st.isNativeBusy()) {
    toastr.info('当前正在原生生成或切换回复，请稍后再切换分支', '全局 Swipe');
    return true;
  }
  return false;
}

/**
 * 记录切换前目标楼层在 #chat 视口中的相对位置，用于切换后锁定视口停留在当前楼层。
 */
function captureMessageScrollAnchor(mesId) {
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

/**
 * 恢复 #chat 滚动位置，使其停留在目标楼层，不因下方恢复新楼层或高度变化而跳到底部。
 */
function restoreMessageScrollAnchor(mesId, anchor, { stabilize = false } = {}) {
  const apply = () => {
    const chatEl = document.getElementById('chat');
    const mesEl = document.querySelector(`#chat > .mes[mesid="${mesId}"]`);
    if (!chatEl || !mesEl) return;

    const chatRect = chatEl.getBoundingClientRect();
    const mesRect = mesEl.getBoundingClientRect();
    // 若切换前该楼层顶部在视口内，保持原相对偏移；若楼层过长导致顶部已滚出视口上方，则对齐到视口顶部偏下 16px
    const desiredOffset =
      anchor && Number.isFinite(anchor.offsetTop) && anchor.offsetTop >= 0
        ? Math.min(anchor.offsetTop, Math.max(16, chatEl.clientHeight - 80))
        : 16;
    const nextScrollTop = chatEl.scrollTop + (mesRect.top - chatRect.top) - desiredOffset;
    chatEl.scrollTop = Math.max(0, nextScrollTop);
  };

  apply();
  if (stabilize) {
    window.requestAnimationFrame(() => {
      apply();
      window.requestAnimationFrame(apply);
    });
  }
}

/**
 * 将聊天视图滚动到指定楼层，并可选高亮提示。
 */
export function scrollToMessage(mesId, { flash = false } = {}) {
  bus.emit('chat:explicit-scroll', { mesId });
  const apply = () => {
    const chatEl = document.getElementById('chat');
    const mesEl = document.querySelector(`#chat > .mes[mesid="${mesId}"]`);
    if (!chatEl || !mesEl) return false;

    const chatRect = chatEl.getBoundingClientRect();
    const mesRect = mesEl.getBoundingClientRect();
    const desiredOffset = mesRect.height < chatEl.clientHeight * 0.75 ? Math.min(60, chatEl.clientHeight * 0.15) : 16;
    const nextScrollTop = chatEl.scrollTop + (mesRect.top - chatRect.top) - desiredOffset;
    chatEl.scrollTop = Math.max(0, nextScrollTop);

    if (flash) {
      mesEl.classList.remove(JUMP_FLASH_CLASS);
      void mesEl.offsetWidth;
      mesEl.classList.add(JUMP_FLASH_CLASS);
      window.setTimeout(() => mesEl.classList.remove(JUMP_FLASH_CLASS), 1400);
    }
    return true;
  };

  const ok = apply();
  window.requestAnimationFrame(() => apply());
  return ok;
}

/**
 * 同步分支切换后 mesId 之后的 DOM 节点。
 * 若切到空分支（mesId 成为新末层），补齐 last_mes 类并交还原生末层 Swipe 控件。
 */
async function syncTailDOMAfterBranchSwitch(modCtx, stCtx, mesId) {
  const { redisplayChat } = await modCtx.st.loadNativeModules();
  await redisplayChat({ startIndex: mesId + 1, fade: false });

  const lastId = stCtx.chat.length - 1;
  if (lastId >= 0 && lastId === mesId) {
    const $cur = $(`#chat > .mes[mesid="${mesId}"]`);
    if ($cur.length) {
      $cur.addClass('last_mes');
    }
    modCtx.st.refreshSwipeUI(stCtx, mesId);
  }
}

/**
 * 切换到指定历史 AI 楼层的目标 Swipe。
 * 依赖分支模式下会同步收起当前后续楼层并恢复目标 Swipe 对应的分支；
 * 原地替换模式下仅替换当前楼层内容。
 */
export async function switchHistoricalSwipe(
  modCtx,
  mesId,
  targetSwipeId,
  { onAfterSwitch, onAfterBranchChange, allowLast = false } = {},
) {
  if (!modCtx || isSwitching) return false;
  if (!(await waitIfBgPrepping(modCtx))) return false;

  const { st } = modCtx;
  const stCtx = st.getContext();
  const eligible = allowLast ? isSwipeableMessage(stCtx, mesId) : isManagedSwipeMessage(stCtx, mesId);
  if (!eligible) return false;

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

  const dependencyMode = isDependencyMode(modCtx);
  if (dependencyMode && hasNativeBusyConflict(modCtx)) {
    return false;
  }

  const scrollAnchor = captureMessageScrollAnchor(mesId);

  isSwitching = true;
  try {
    const prevSwipeId = msg.swipe_id;
    if (typeof msg.swipes[clampedTarget] !== 'string') {
      console.warn(LOG, `切换历史楼层 #${mesId} 到 Swipe #${clampedTarget} 失败：目标槽位无效`);
      return false;
    }

    // 1. 回写当前槽位，依赖模式下同时收起当前后续楼层与前缀状态（隐藏态 + 幽灵摘要）到原槽位
    syncCurrentToSwipe(stCtx, msg);
    let branchChanged = false;
    let hadCurrentHidden = false;
    let hadCurrentGhosts = false;
    const targetInfo = msg.swipe_info[clampedTarget];
    if (dependencyMode) {
      const currentTail = stCtx.chat.splice(mesId + 1);
      const prevInfo = msg.swipe_info[prevSwipeId] || (msg.swipe_info[prevSwipeId] = {});
      if (currentTail.length > 0) {
        prevInfo[BRANCH_TAIL_KEY] = structuredClone(currentTail);
        branchChanged = true;
      } else {
        delete prevInfo[BRANCH_TAIL_KEY];
      }
      hadCurrentHidden = savePrefixHiddenSnapshot(stCtx.chat, mesId, prevInfo).length > 0;
      hadCurrentGhosts = Object.keys(savePrefixGhostsSnapshot(stCtx.chat, mesId, prevInfo)).length > 0;
    }

    // 2. 切到目标槽位，依赖模式下恢复目标槽位保存的后续楼层与前缀状态
    syncSwipeToMessage(msg, clampedTarget);

    if (dependencyMode) {
      restorePrefixHidden(stCtx.chat, mesId, targetInfo, hadCurrentHidden);
      restorePrefixGhosts(stCtx.chat, mesId, targetInfo, hadCurrentGhosts);
      const savedTail = targetInfo?.[BRANCH_TAIL_KEY];
      if (Array.isArray(savedTail) && savedTail.length > 0) {
        stCtx.chat.push(...structuredClone(savedTail));
        delete targetInfo[BRANCH_TAIL_KEY];
        branchChanged = true;
      }
    }

    // 3. 局部重渲染当前楼层（含正文、思考过程 UI、代码块复制按钮、媒体）
    try {
      stCtx.updateMessageBlock(mesId, msg, { rerenderMessage: true });
    } catch (err) {
      console.warn(LOG, `重渲染历史楼层 #${mesId} 失败:`, err);
    }
    syncAuxiliaryMessageDOM(mesId, msg);

    // 4. 若后续楼层发生变化，增量重渲染 mesId 之后的 DOM；
    //    若仍是未隐藏末层 AI 且无后续楼层变动，同步调用原生 refreshSwipeUI 刷新末层计数与左右箭头状态
    if (branchChanged) {
      try {
        await syncTailDOMAfterBranchSwitch(modCtx, stCtx, mesId);
      } catch (err) {
        console.warn(LOG, `重渲染楼层 #${mesId} 后续分支失败:`, err);
      }
    } else if (mesId === stCtx.chat.length - 1 && !msg.is_user && !msg.is_system) {
      st.refreshSwipeUI(stCtx, mesId);
    }

    // 4.5 锁定视口停留在当前切换的楼层，不因下方恢复新楼层而跳到底部
    restoreMessageScrollAnchor(mesId, scrollAnchor, { stabilize: branchChanged });

    // 5. 刷新 UI 状态、通知后台生成同步流式可见性并触发原生 MESSAGE_SWIPED 事件
    if (branchChanged && onAfterBranchChange) {
      onAfterBranchChange();
    } else {
      onAfterSwitch?.(mesId);
    }

    if (branchChanged) {
      modCtx.bus.emit('gs:branch:changed', { mesId });
    }

    internalSwipeEmitDepth++;
    try {
      await stCtx.eventSource.emit(stCtx.eventTypes.MESSAGE_SWIPED, mesId);
    } catch (err) {
      console.warn(LOG, '派发 MESSAGE_SWIPED 事件异常:', err);
    } finally {
      internalSwipeEmitDepth--;
    }

    // 6. 持久化聊天记录
    try {
      await stCtx.saveChat();
    } catch (err) {
      console.warn(LOG, '保存聊天失败:', err);
    }

    return true;
  } finally {
    isSwitching = false;
  }
}

/**
 * 响应 ST 原生末层 Swipe（如切到空分支成为末层后，再切回带有后续楼层的 Swipe）：
 * 自动将目标 Swipe 下保存的后续楼层恢复到 chat[] 并增量重绘 DOM。
 */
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

  isSwitching = true;
  try {
    if (hasPrefixHidden) {
      restorePrefixHidden(stCtx.chat, mesId, targetInfo);
    }
    if (hasPrefixGhosts) {
      restorePrefixGhosts(stCtx.chat, mesId, targetInfo);
    }
    if (hasTail) {
      stCtx.chat.push(...structuredClone(savedTail));
      delete targetInfo[BRANCH_TAIL_KEY];

      await syncTailDOMAfterBranchSwitch(modCtx, stCtx, mesId);
      // 末层原生 swipe 切回有后续楼层的分支时，强力锁定在当前楼层，防止原生动画或新楼层把视口带到底部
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
  } finally {
    isSwitching = false;
  }
}

/**
 * 为 AI 楼层发起后台新建 Swipe（兼容历史楼层与末层，无论当前处于第几条 Swipe）：
 * 依赖分支模式下自动将当前后续楼层与前缀隐藏/幽灵快照收进当前 Swipe，
 * 启动失败时自动完整回滚。
 */
async function createBackgroundAiSwipe(modCtx, mesId, { onAfterSwitch, onAfterBranchChange } = {}) {
  const { st } = modCtx;
  const stCtx = st.getContext();
  const bg = modCtx.getService('background-generate');
  if (!bg?.submitSwipe || !st.isSingleCharChatReady()) return false;

  const msg = stCtx.chat?.[mesId];
  if (!msg || msg.is_user) return false;
  st.ensureMessageSwipesInitialized(msg);

  const cur = typeof msg.swipe_id === 'number' ? msg.swipe_id : 0;

  // 新建前先把当前槽位的潜在修改同步回 swipe_info
  syncCurrentToSwipe(stCtx, msg);

  // 依赖分支模式下：先将当前后续楼层与前缀隐藏状态收进当前 Swipe，再在干净的新 Swipe 分支上后台生成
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

/**
 * 响应受管楼层（历史 AI 楼层 + 任意用户楼层）的左/右箭头或方向键操作。
 * @param {object} modCtx 模块上下文
 * @param {number} mesId 楼层 ID
 * @param {'left'|'right'} direction 方向
 * @param {object} [hooks] 回调
 */
export async function handleHistoricalSwipeClick(
  modCtx,
  mesId,
  direction,
  { onAfterSwitch, onAfterBranchChange } = {},
) {
  if (!modCtx) return;
  if (!(await waitIfBgPrepping(modCtx))) return;

  const { st } = modCtx;
  const stCtx = st.getContext();
  if (!isManagedSwipeMessage(stCtx, mesId)) return;

  if ($(`#chat > .mes[mesid="${mesId}"] .mes_edit_done:visible`).length > 0) {
    toastr.info('请先完成该楼层的消息编辑后再操作 Swipe', '全局 Swipe');
    return;
  }

  const msg = stCtx.chat[mesId];
  const isUser = Boolean(msg.is_user);
  const total = Array.isArray(msg.swipes) && msg.swipes.length > 0 ? msg.swipes.length : 1;
  const cur = typeof msg.swipe_id === 'number' && msg.swipe_id >= 0 && msg.swipe_id < total ? msg.swipe_id : 0;

  if (direction === 'left') {
    if (total <= 1) return;
    const prevId = cur > 0 ? cur - 1 : total - 1;
    await switchHistoricalSwipe(modCtx, mesId, prevId, { onAfterSwitch, onAfterBranchChange });
    return;
  }

  // direction === 'right'
  if (cur < total - 1) {
    await switchHistoricalSwipe(modCtx, mesId, cur + 1, { onAfterSwitch, onAfterBranchChange });
    return;
  }

  // 用户消息已在最后一条 Swipe 时：点右箭头 / 按右键直接打开编辑态（确认即原地修改，点保存为 Swipe 即新增槽位）
  if (isUser) {
    openMessageEditor(mesId);
    return;
  }

  // AI 历史楼层已在最后一条 Swipe：若后台生成可用且允许新建，直接发起后台新建 Swipe
  st.ensureMessageSwipesInitialized(msg);
  if (canCreateHistoricalSwipe(modCtx, mesId)) {
    await createBackgroundAiSwipe(modCtx, mesId, { onAfterSwitch, onAfterBranchChange });
    return;
  }

  // 未启用后台生成或不允许新建时，自然降级为循环切回第 1 条
  if (total > 1) {
    await switchHistoricalSwipe(modCtx, mesId, 0, { onAfterSwitch, onAfterBranchChange });
  }
}

/**
 * 按分支路径 steps = [{ mesId, swipeIndex }, ...] 依次展开依赖分支并切换到目标楼层的目标 Swipe。
 * 兼容隐藏分支与末层楼层，供后台生成跳转等跨模块协作使用。
 */
export async function revealBranchPath(
  modCtx,
  steps,
  { scroll = true, flash = true, onAfterSwitch, onAfterBranchChange } = {},
) {
  if (!modCtx || !Array.isArray(steps) || steps.length === 0) return false;
  if (isSwitching) return false;
  if (!(await waitIfBgPrepping(modCtx))) return false;
  if (hasNativeBusyConflict(modCtx)) return false;

  const { st } = modCtx;
  const stCtx = st.getContext();
  if (!Array.isArray(stCtx?.chat)) return false;

  const dependencyMode = isDependencyMode(modCtx);
  const finalStep = steps[steps.length - 1];

  isSwitching = true;
  try {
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

      // 中间祖先节点强制走依赖分支展开；最后一个目标节点遵循当前模式
      const shouldManageBranch = i < steps.length - 1 || dependencyMode;
      const targetInfo = msg.swipe_info[swipeIndex];
      let hadCurrentHidden = false;
      let hadCurrentGhosts = false;
      if (shouldManageBranch) {
        const currentTail = stCtx.chat.splice(mesId + 1);
        const prevInfo = msg.swipe_info[prevSwipeId] || (msg.swipe_info[prevSwipeId] = {});
        if (currentTail.length > 0) {
          prevInfo[BRANCH_TAIL_KEY] = structuredClone(currentTail);
          branchChanged = true;
        } else {
          delete prevInfo[BRANCH_TAIL_KEY];
        }
        hadCurrentHidden = savePrefixHiddenSnapshot(stCtx.chat, mesId, prevInfo).length > 0;
        hadCurrentGhosts = Object.keys(savePrefixGhostsSnapshot(stCtx.chat, mesId, prevInfo)).length > 0;
      }

      syncSwipeToMessage(msg, swipeIndex);

      if (shouldManageBranch) {
        restorePrefixHidden(stCtx.chat, mesId, targetInfo, hadCurrentHidden);
        restorePrefixGhosts(stCtx.chat, mesId, targetInfo, hadCurrentGhosts);
        const savedTail = targetInfo?.[BRANCH_TAIL_KEY];
        if (Array.isArray(savedTail) && savedTail.length > 0) {
          stCtx.chat.push(...structuredClone(savedTail));
          delete targetInfo[BRANCH_TAIL_KEY];
          branchChanged = true;
        }
      }

      anyChanged = true;
      if (firstChangedMesId === -1) {
        firstChangedMesId = mesId;
      }
    }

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

      if (branchChanged) {
        try {
          await syncTailDOMAfterBranchSwitch(modCtx, stCtx, firstChangedMesId);
        } catch (err) {
          console.warn(LOG, `跳转重渲染楼层 #${firstChangedMesId} 后续分支失败:`, err);
        }
      }

      st.refreshSwipeUI(stCtx, finalStep.mesId);

      if (branchChanged && onAfterBranchChange) {
        onAfterBranchChange();
      } else {
        onAfterSwitch?.(finalStep.mesId);
      }

      if (branchChanged) {
        modCtx.bus.emit('gs:branch:changed', { mesId: finalStep.mesId });
      }

      internalSwipeEmitDepth++;
      try {
        await stCtx.eventSource.emit(stCtx.eventTypes.MESSAGE_SWIPED, finalStep.mesId);
      } catch (err) {
        console.warn(LOG, '派发 MESSAGE_SWIPED 事件异常:', err);
      } finally {
        internalSwipeEmitDepth--;
      }

      try {
        await stCtx.saveChat();
      } catch (err) {
        console.warn(LOG, '跳转分支后保存聊天失败:', err);
      }
    }

    if (scroll) {
      scrollToMessage(finalStep.mesId, { flash });
    }
    return true;
  } finally {
    isSwitching = false;
  }
}

/**
 * 用户消息保存为新 Swipe 后自动触发一次 AI 回复生成：
 * - 优先通过后台生成模块（background-generate）以 skipUserMessage 模式发起；
 * - 未启用后台生成或不满足单角色卡后台生成条件（如群聊）时，降级调用原生 generate('normal', { automatic_trigger: true })。
 */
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

/**
 * 将当前处于编辑态的消息保存为一条新的 Swipe（同时支持用户消息与 AI 消息）：
 * - 原版本与元数据保留在原 Swipe 槽位；
 * - 依赖分支模式下自动将当前后续楼层收进原 Swipe 槽位，新 Swipe 成为干净分支；
 * - 原地替换模式下保留下方楼层；
 * - 复用原生 .mes_edit_done 完成正则、宏、Bias 渲染与内部编辑状态清理；
 * - 用户消息保存为新 Swipe 且位于聊天末尾时，自动触发一次回复生成（优先后台生成）。
 */
export async function saveEditedMessageAsNewSwipe(
  modCtx,
  mesId,
  { onAfterSwitch, onAfterBranchChange } = {},
) {
  if (!modCtx || isSwitching) return false;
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

  isSwitching = true;
  try {
    const prevSwipeId = msg.swipe_id;

    // 1. 回写编辑前的原版本与元数据到原槽位
    syncCurrentToSwipe(stCtx, msg);

    // 2. 依赖分支模式下，将原后续楼层与前缀隐藏状态收进原槽位
    let branchChanged = false;
    if (dependencyMode) {
      const currentTail = stCtx.chat.splice(mesId + 1);
      const prevInfo = msg.swipe_info[prevSwipeId] || (msg.swipe_info[prevSwipeId] = {});
      if (currentTail.length > 0) {
        prevInfo[BRANCH_TAIL_KEY] = structuredClone(currentTail);
        branchChanged = true;
      } else {
        delete prevInfo[BRANCH_TAIL_KEY];
      }
      savePrefixHiddenSnapshot(stCtx.chat, mesId, prevInfo);
      savePrefixGhostsSnapshot(stCtx.chat, mesId, prevInfo);
    }

    // 3. 在末尾创建新 Swipe 槽位并指向它，交由原生 .mes_edit_done 写入编辑后文本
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

    // 4. 触发原生确认按钮，等待 MESSAGE_UPDATED 完成正则、渲染及内部 this_edit_mes_id 清理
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

    // 5. 将编辑完成后的最新文本与元数据同步回新槽位
    syncCurrentToSwipe(stCtx, msg);
    syncAuxiliaryMessageDOM(mesId, msg);

    // 6. 依赖分支模式下同步清理下方 DOM
    if (branchChanged) {
      try {
        await syncTailDOMAfterBranchSwitch(modCtx, stCtx, mesId);
      } catch (err) {
        console.warn(LOG, `保存新 Swipe 后重渲染楼层 #${mesId} 后续分支失败:`, err);
      }
    } else if (mesId === stCtx.chat.length - 1 && !msg.is_user) {
      st.refreshSwipeUI(stCtx, mesId);
    }

    restoreMessageScrollAnchor(mesId, scrollAnchor, { stabilize: branchChanged });

    if (branchChanged && onAfterBranchChange) {
      onAfterBranchChange();
    } else {
      onAfterSwitch?.(mesId);
    }

    if (branchChanged) {
      modCtx.bus.emit('gs:branch:changed', { mesId });
    }

    internalSwipeEmitDepth++;
    try {
      await stCtx.eventSource.emit(stCtx.eventTypes.MESSAGE_SWIPED, mesId);
    } catch (err) {
      console.warn(LOG, '派发 MESSAGE_SWIPED 事件异常:', err);
    } finally {
      internalSwipeEmitDepth--;
    }

    try {
      await stCtx.saveChat();
    } catch (err) {
      console.warn(LOG, '保存新 Swipe 后持久化聊天失败:', err);
    }

    shouldAutoSend = Boolean(msg.is_user && !msg.is_system && mesId === stCtx.chat.length - 1);
  } finally {
    isSwitching = false;
  }

  if (shouldAutoSend) {
    await triggerAutoSendAfterUserSwipe(modCtx);
  }

  return true;
}

/**
 * 克隆当前用户消息为一条新的 Swipe（保留原 Swipe 与其分支），并在位于聊天末尾时自动触发回复。
 */
async function cloneUserMessageAsNewSwipeAndSend(
  modCtx,
  mesId,
  { onAfterSwitch, onAfterBranchChange } = {},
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

  isSwitching = true;
  try {
    const prevSwipeId = msg.swipe_id;

    // 1. 回写原槽位数据
    syncCurrentToSwipe(stCtx, msg);

    // 2. 依赖分支模式下收起后续楼层与前缀隐藏/幽灵快照到原槽位
    let branchChanged = false;
    if (dependencyMode) {
      const currentTail = stCtx.chat.splice(mesId + 1);
      const prevInfo = msg.swipe_info[prevSwipeId] || (msg.swipe_info[prevSwipeId] = {});
      if (currentTail.length > 0) {
        prevInfo[BRANCH_TAIL_KEY] = structuredClone(currentTail);
        branchChanged = true;
      } else {
        delete prevInfo[BRANCH_TAIL_KEY];
      }
      savePrefixHiddenSnapshot(stCtx.chat, mesId, prevInfo);
      savePrefixGhostsSnapshot(stCtx.chat, mesId, prevInfo);
      if (msg.is_system && !msg.extra?.isSmallSys) {
        msg.is_system = false;
        $(`#chat > .mes[mesid="${mesId}"]`).attr('is_system', 'false');
      }
    }

    // 3. 克隆当前用户消息内容与元数据到末尾新 Swipe 槽位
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
    msg.extra = structuredClone(clonedExtra);

    syncAuxiliaryMessageDOM(mesId, msg);

    if (branchChanged) {
      try {
        await syncTailDOMAfterBranchSwitch(modCtx, stCtx, mesId);
      } catch (err) {
        console.warn(LOG, `用户消息重试新 Swipe 后同步后续分支失败:`, err);
      }
    }

    restoreMessageScrollAnchor(mesId, scrollAnchor, { stabilize: branchChanged });

    if (branchChanged && onAfterBranchChange) {
      onAfterBranchChange();
    } else {
      onAfterSwitch?.(mesId);
    }

    if (branchChanged) {
      modCtx.bus.emit('gs:branch:changed', { mesId });
    }

    internalSwipeEmitDepth++;
    try {
      await stCtx.eventSource.emit(stCtx.eventTypes.MESSAGE_SWIPED, mesId);
    } catch (err) {
      console.warn(LOG, '派发 MESSAGE_SWIPED 事件异常:', err);
    } finally {
      internalSwipeEmitDepth--;
    }

    try {
      await stCtx.saveChat();
    } catch (err) {
      console.warn(LOG, '用户消息重试新建 Swipe 后持久化聊天失败:', err);
    }

    shouldAutoSend = Boolean(!msg.is_system && mesId === stCtx.chat.length - 1);
  } finally {
    isSwitching = false;
  }

  if (shouldAutoSend) {
    await triggerAutoSendAfterUserSwipe(modCtx);
  }

  return true;
}

/**
 * 快捷按钮「重试」：无条件新建 Swipe 并发送生成（不要求先滑到最右侧）。
 * - 用户消息：克隆当前用户消息开新 Swipe（依赖分支模式自动收起旧分支），然后自动回复；
 * - AI 消息：优先走后台生成新建 Swipe（支持历史楼层与末层）；未启用后台生成时末层降级走 ST 原生新建 Swipe。
 */
export async function retryMessageAsNewSwipe(
  modCtx,
  mesId,
  { onAfterSwitch, onAfterBranchChange } = {},
) {
  if (!modCtx || isSwitching) return false;
  if (!(await waitIfBgPrepping(modCtx))) return false;

  const { st } = modCtx;
  const stCtx = st.getContext();
  if (!isSwipeableMessage(stCtx, mesId)) return false;

  if ($(`#chat > .mes[mesid="${mesId}"] .mes_edit_done:visible`).length > 0) {
    toastr.info('请先完成该楼层的消息编辑后再重试', '全局 Swipe');
    return false;
  }

  const msg = stCtx.chat[mesId];
  if (msg.is_user) {
    return cloneUserMessageAsNewSwipeAndSend(modCtx, mesId, { onAfterSwitch, onAfterBranchChange });
  }

  // 开场白保护：全新聊天未互动前的第 0 楼不能由 LLM 重试生成
  if (mesId === 0 && !stCtx.chatMetadata?.tainted) {
    toastr.info('开场白无法直接重试生成', '全局 Swipe');
    return false;
  }

  // AI 消息优先走后台生成（无论历史楼层还是末层、无论当前在第几条 Swipe）
  const bg = modCtx.getService?.('background-generate');
  if (bg?.submitSwipe && st.isSingleCharChatReady()) {
    return createBackgroundAiSwipe(modCtx, mesId, { onAfterSwitch, onAfterBranchChange });
  }

  // 降级：未启用后台生成或非单角色卡（如群聊）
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

  // 将 swipe_id 指向当前最后一条，确保原生 swipe.right() 无条件新建一条 Swipe 而不是切到下一条已有 Swipe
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

/**
 * 克隆当前消息为一条新的 Swipe（同时支持用户消息与 AI 消息，保留原 Swipe 与其分支）：
 * - 依赖分支模式下自动将当前后续楼层与前缀隐藏/幽灵快照收进原 Swipe 槽位；
 * - 原地替换模式下保留下方楼层；
 * - 仅复制为新 Swipe，不自动触发回复生成。
 */
export async function duplicateMessageAsNewSwipe(
  modCtx,
  mesId,
  { onAfterSwitch, onAfterBranchChange } = {},
) {
  if (!modCtx || isSwitching) return false;
  if (!(await waitIfBgPrepping(modCtx))) return false;

  const { st } = modCtx;
  const stCtx = st.getContext();
  if (!isSwipeableMessage(stCtx, mesId)) return false;

  if ($(`#chat > .mes[mesid="${mesId}"] .mes_edit_done:visible`).length > 0) {
    toastr.info('请先完成该楼层的消息编辑后再复制为新 Swipe', '全局 Swipe');
    return false;
  }

  const dependencyMode = isDependencyMode(modCtx);
  if (dependencyMode && hasNativeBusyConflict(modCtx)) {
    return false;
  }

  const msg = stCtx.chat[mesId];
  st.ensureMessageSwipesInitialized(msg);

  const scrollAnchor = captureMessageScrollAnchor(mesId);

  isSwitching = true;
  try {
    const prevSwipeId = msg.swipe_id;

    // 1. 回写原槽位数据
    syncCurrentToSwipe(stCtx, msg);

    // 2. 依赖分支模式下收起后续楼层与前缀隐藏/幽灵快照到原槽位
    let branchChanged = false;
    if (dependencyMode) {
      const currentTail = stCtx.chat.splice(mesId + 1);
      const prevInfo = msg.swipe_info[prevSwipeId] || (msg.swipe_info[prevSwipeId] = {});
      if (currentTail.length > 0) {
        prevInfo[BRANCH_TAIL_KEY] = structuredClone(currentTail);
        branchChanged = true;
      } else {
        delete prevInfo[BRANCH_TAIL_KEY];
      }
      savePrefixHiddenSnapshot(stCtx.chat, mesId, prevInfo);
      savePrefixGhostsSnapshot(stCtx.chat, mesId, prevInfo);
    }

    // 3. 克隆当前消息内容与元数据到末尾新 Swipe 槽位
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
    msg.gen_started = undefined;
    msg.gen_finished = undefined;
    msg.extra = structuredClone(clonedExtra);

    if (stCtx.chatMetadata) {
      stCtx.chatMetadata.tainted = true;
    }

    syncAuxiliaryMessageDOM(mesId, msg);

    if (branchChanged) {
      try {
        await syncTailDOMAfterBranchSwitch(modCtx, stCtx, mesId);
      } catch (err) {
        console.warn(LOG, `复制为新 Swipe 后同步后续分支失败:`, err);
      }
    } else if (mesId === stCtx.chat.length - 1 && !msg.is_user && !msg.is_system) {
      st.refreshSwipeUI(stCtx, mesId);
    }

    restoreMessageScrollAnchor(mesId, scrollAnchor, { stabilize: branchChanged });

    if (branchChanged && onAfterBranchChange) {
      onAfterBranchChange();
    } else {
      onAfterSwitch?.(mesId);
    }

    if (branchChanged) {
      modCtx.bus.emit('gs:branch:changed', { mesId });
    }

    internalSwipeEmitDepth++;
    try {
      await stCtx.eventSource.emit(stCtx.eventTypes.MESSAGE_SWIPED, mesId);
    } catch (err) {
      console.warn(LOG, '派发 MESSAGE_SWIPED 事件异常:', err);
    } finally {
      internalSwipeEmitDepth--;
    }

    try {
      await stCtx.saveChat();
    } catch (err) {
      console.warn(LOG, '复制为新 Swipe 后持久化聊天失败:', err);
    }

    return true;
  } finally {
    isSwitching = false;
  }
}

/**
 * 快捷按钮「删除」：
 * - 当本层存在多条 Swipe 时，仅删除当前激活的 Swipe（兼容依赖分支模式并遵循删除确认设置）；
 * - 当本层仅剩 1 条 Swipe 时，退化为调用 ST 原生 deleteMessage 删除本层消息。
 */
export async function deleteChatMessage(
  modCtx,
  mesId,
  { onAfterSwitch, onAfterBranchChange } = {},
) {
  if (!modCtx) return false;
  const { st } = modCtx;
  const stCtx = st.getContext();
  if (!Array.isArray(stCtx?.chat) || !Number.isInteger(mesId) || mesId < 0 || mesId >= stCtx.chat.length) {
    return false;
  }

  const msg = stCtx.chat[mesId];
  const askConfirm = Boolean(stCtx.powerUserSettings?.confirm_message_delete);

  if (Array.isArray(msg?.swipes) && msg.swipes.length > 1) {
    if ($(`#chat > .mes[mesid="${mesId}"] .mes_edit_done:visible`).length > 0) {
      toastr.info('请先完成该楼层的消息编辑后再删除 Swipe', '全局 Swipe');
      return false;
    }

    const curSwipeId =
      typeof msg.swipe_id === 'number' && msg.swipe_id >= 0 && msg.swipe_id < msg.swipes.length
        ? msg.swipe_id
        : 0;

    if (askConfirm && typeof stCtx.callGenericPopup === 'function') {
      const confirmRes = await stCtx.callGenericPopup(
        `确定要删除当前 Swipe（#${curSwipeId + 1}/${msg.swipes.length}）吗？`,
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

/**
 * 删除指定消息的一条 Swipe（兼容用户/AI 消息与依赖分支模式）。
 * @returns {Promise<number|null>} 删除后的当前 swipe_id，失败返回 null
 */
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

  // 若删除的是当前正在展示的 Swipe，先通过统一分支引擎切到相邻 Swipe，再移除旧槽位
  if (targetIdx === curSwipeId) {
    const neighborId = targetIdx > 0 ? targetIdx - 1 : 1;
    const switched = await switchHistoricalSwipe(modCtx, mesId, neighborId, {
      allowLast: true,
      onAfterSwitch,
      onAfterBranchChange,
    });
    if (!switched) return null;
  }

  // 此时 targetIdx 一定不再是当前激活的 swipe_id，安全移除
  msg.swipes.splice(targetIdx, 1);
  if (Array.isArray(msg.swipe_info) && targetIdx < msg.swipe_info.length) {
    msg.swipe_info.splice(targetIdx, 1);
  }
  if (targetIdx < msg.swipe_id) {
    msg.swipe_id -= 1;
  }
  msg.swipe_id = Math.max(0, Math.min(msg.swipe_id, msg.swipes.length - 1));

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

/**
 * 批量设置当前可见 Swipe 分支中所有非 isSmallSys 楼层的隐藏状态（严格仅操作当前 chat[]，不影响其他 Swipe 分支或其他聊天记录）。
 * @returns {Promise<number>} 实际发生状态变更的楼层数量
 */
async function setCurrentBranchHiddenState(modCtx, hidden, { nameFilter = '' } = {}) {
  if (!modCtx) return 0;
  if (!(await waitIfBgPrepping(modCtx))) return 0;

  const { st } = modCtx;
  const stCtx = st.getContext();
  const chat = stCtx?.chat;
  if (!Array.isArray(chat) || chat.length === 0) return 0;

  const targetHidden = Boolean(hidden);
  const normalizedName = String(nameFilter ?? '').trim();
  let changedCount = 0;

  for (let i = 0; i < chat.length; i++) {
    const msg = chat[i];
    if (!msg || msg.extra?.isSmallSys) continue;
    if (Boolean(msg.is_system) === targetHidden) continue;
    if (normalizedName && msg.name !== normalizedName) continue;

    msg.is_system = targetHidden;
    const $mes = $(`#chat > .mes[mesid="${i}"]`);
    if ($mes.length) {
      $mes.attr('is_system', String(targetHidden));
    }
    changedCount++;
  }

  if (changedCount > 0) {
    st.refreshSwipeUI(stCtx);
    try {
      await stCtx.saveChat();
    } catch (err) {
      console.warn(LOG, `${targetHidden ? '批量隐藏' : '批量取消隐藏'}后保存聊天失败:`, err);
    }
  }

  return changedCount;
}

/**
 * 隐藏当前可见 Swipe 分支中的所有楼层（严格仅操作当前 chat[]，跳过 isSmallSys，不影响其他 Swipe 分支或其他聊天记录）。
 * @returns {Promise<number>} 实际隐藏的楼层数量
 */
export function hideCurrentBranchMessages(modCtx, { nameFilter = '' } = {}) {
  return setCurrentBranchHiddenState(modCtx, true, { nameFilter });
}

/**
 * 取消隐藏当前可见 Swipe 分支中的所有隐藏楼层（严格仅操作当前 chat[]，跳过 isSmallSys，不影响其他 Swipe 分支或其他聊天记录）。
 * @returns {Promise<number>} 实际取消隐藏的楼层数量
 */
export function unhideCurrentBranchMessages(modCtx, { nameFilter = '' } = {}) {
  return setCurrentBranchHiddenState(modCtx, false, { nameFilter });
}
