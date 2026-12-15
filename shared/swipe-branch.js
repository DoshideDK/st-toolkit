/**
 * 跨模块共享的 Swipe 分支树结构与后台任务追踪工具。
 * 供 global-swipe 与 background-generate 共同使用，避免模块间直接相互 import。
 */

import { bus } from '../core/bus.js';
import { CSS_PREFIX } from '../core/meta.js';

/** 存于 msg.swipe_info[swipeId] 上，保存该 swipe 对应的后续楼层数组 */
export const BRANCH_TAIL_KEY = `${CSS_PREFIX}_branch_tail`;

/** 存于 msg.swipe_info[swipeId] 上，记录该分支下 0..mesId 中被隐藏（is_system=true）的楼层索引数组 */
export const PREFIX_HIDDEN_KEY = `${CSS_PREFIX}_prefix_hidden`;

/** 存于 msg.swipe_info[swipeId] 上，记录该分支下 0..mesId 上挂载的幽灵摘要引用映射 { [mesId]: ghostId } */
export const PREFIX_GHOSTS_KEY = `${CSS_PREFIX}_prefix_ghosts`;

/** 存于 msg.swipe_info[swipeId] 上，标记正在执行的后台生成任务 ID（落盘完成后清除） */
export const TASK_TRACK_KEY = `${CSS_PREFIX}_bg_task_id`;

/** 存于 msg.swipe_info[swipeId] 上，永久标识生成该 Swipe 的后台任务 ID（落盘后保留，使每条 Swipe 作为独立单位可精确追踪） */
export const SWIPE_ORIGIN_KEY = `${CSS_PREFIX}_bg_origin_id`;

export const GHOST_EXT_KEY = 'compress_cache';

export function getGhostId(msg) {
  const id = msg?.extra?.[GHOST_EXT_KEY]?.ghostId;
  return typeof id === 'string' && id.trim() ? id.trim() : null;
}

/**
 * 将当前消息内容与元数据回写到 swipe_info[swipe_id]（与 ST 原生 syncMesToSwipe 保持一致）。
 */
export function syncCurrentToSwipe(stCtx, msg) {
  const curId = msg?.swipe_id;
  if (typeof curId !== 'number' || !Array.isArray(msg.swipes) || !Array.isArray(msg.swipe_info)) {
    return;
  }
  if (typeof msg.swipes[curId] !== 'string') return;

  if (stCtx?.chatMetadata?.tainted || (Array.isArray(stCtx?.chat) && stCtx.chat.length > 1)) {
    msg.swipes[curId] = msg.mes;
  }

  const info = msg.swipe_info[curId] || (msg.swipe_info[curId] = {});
  info.send_date = msg.send_date;
  info.gen_started = msg.gen_started;
  info.gen_finished = msg.gen_finished;
  info.extra = structuredClone(msg.extra || {});
}

/**
 * 将目标 swipe_id 的内容与元数据同步到消息主字段。
 */
export function syncSwipeToMessage(
  msg,
  targetSwipeId,
  { preserveSendDate = false, preserveGenTimes = false } = {},
) {
  if (!msg || !Array.isArray(msg.swipes) || typeof msg.swipes[targetSwipeId] !== 'string') {
    return false;
  }
  const info = msg.swipe_info?.[targetSwipeId];
  msg.swipe_id = targetSwipeId;
  msg.mes = msg.swipes[targetSwipeId];
  msg.send_date = preserveSendDate ? (info?.send_date ?? msg.send_date) : info?.send_date;
  msg.gen_started = preserveGenTimes ? (info?.gen_started ?? msg.gen_started) : info?.gen_started;
  msg.gen_finished = preserveGenTimes ? (info?.gen_finished ?? msg.gen_finished) : info?.gen_finished;
  msg.extra = structuredClone(info?.extra || {});
  return true;
}

/**
 * 从消息的 swipes / swipe_info 中移除指定槽位，并修正与夹取 swipe_id。
 */
export function spliceSwipeSlot(msg, removeIdx) {
  if (!msg || !Array.isArray(msg.swipes) || removeIdx < 0 || removeIdx >= msg.swipes.length) {
    return false;
  }
  msg.swipes.splice(removeIdx, 1);
  if (Array.isArray(msg.swipe_info) && removeIdx < msg.swipe_info.length) {
    msg.swipe_info.splice(removeIdx, 1);
  }
  if (typeof msg.swipe_id === 'number' && removeIdx < msg.swipe_id) {
    msg.swipe_id -= 1;
  }
  msg.swipe_id = Math.max(0, Math.min(msg.swipe_id ?? 0, msg.swipes.length - 1));
  return true;
}

/**
 * 收集 0..mesId 中被 /hide 隐藏（is_system === true 且非 isSmallSys）的楼层索引数组。
 */
export function collectPrefixHidden(chat, mesId) {
  const hidden = [];
  if (!Array.isArray(chat)) return hidden;
  const limit = Math.min(mesId, chat.length - 1);
  for (let i = 0; i <= limit; i++) {
    const m = chat[i];
    if (m && m.is_system === true && !m.extra?.isSmallSys) {
      hidden.push(i);
    }
  }
  return hidden;
}

/**
 * 将当前 0..mesId 的隐藏楼层索引快照写入目标 swipeInfo（无隐藏时清除该键，缺省即代表全可见）。
 */
export function savePrefixHiddenSnapshot(chat, mesId, swipeInfo) {
  if (!swipeInfo) return [];
  const hidden = collectPrefixHidden(chat, mesId);
  if (hidden.length > 0) {
    swipeInfo[PREFIX_HIDDEN_KEY] = hidden;
  } else {
    delete swipeInfo[PREFIX_HIDDEN_KEY];
  }
  return hidden;
}

/**
 * 按「缺省即全可见」语义恢复 0..mesId 的 is_system 状态，可通过 onToggle 回调同步 DOM。
 */
export function restorePrefixHidden(chat, mesId, targetInfo, { hadCurrentHidden = false, onToggle = null } = {}) {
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
      onToggle?.(i, wantHidden);
      changed = true;
    }
  }
  return changed;
}

/**
 * 收集 0..mesId 上挂载的幽灵摘要引用映射 { [String(i)]: ghostId }。
 */
export function collectPrefixGhosts(chat, mesId) {
  const ghosts = {};
  if (!Array.isArray(chat)) return ghosts;
  const limit = Math.min(mesId, chat.length - 1);
  for (let i = 0; i <= limit; i++) {
    const gid = getGhostId(chat[i]);
    if (gid) {
      ghosts[String(i)] = gid;
    }
  }
  return ghosts;
}

/**
 * 将当前 0..mesId 的幽灵摘要引用快照写入目标 swipeInfo（无引用时清除该键，缺省即无摘要）。
 */
export function savePrefixGhostsSnapshot(chat, mesId, swipeInfo) {
  if (!swipeInfo) return {};
  const ghosts = collectPrefixGhosts(chat, mesId);
  if (Object.keys(ghosts).length > 0) {
    swipeInfo[PREFIX_GHOSTS_KEY] = ghosts;
  } else {
    delete swipeInfo[PREFIX_GHOSTS_KEY];
  }
  return ghosts;
}

export function writeGhostIdOnMessage(msg, ghostId) {
  if (!msg || typeof msg !== 'object') return;
  const applyToExtra = ex => {
    if (ghostId) {
      if (!ex[GHOST_EXT_KEY] || typeof ex[GHOST_EXT_KEY] !== 'object') {
        ex[GHOST_EXT_KEY] = {};
      }
      ex[GHOST_EXT_KEY].ghostId = ghostId;
    } else if (ex[GHOST_EXT_KEY]) {
      delete ex[GHOST_EXT_KEY].ghostId;
      delete ex[GHOST_EXT_KEY].ghostSummary;
      if (Object.keys(ex[GHOST_EXT_KEY]).length === 0) {
        delete ex[GHOST_EXT_KEY];
      }
    }
  };
  if (ghostId && (!msg.extra || typeof msg.extra !== 'object')) {
    msg.extra = {};
  }
  if (msg.extra && typeof msg.extra === 'object') {
    applyToExtra(msg.extra);
  }
  const sw = Array.isArray(msg.swipe_info) ? msg.swipe_info[msg.swipe_id] : null;
  if (sw && typeof sw === 'object') {
    if (ghostId && (!sw.extra || typeof sw.extra !== 'object')) {
      sw.extra = {};
    }
    if (sw.extra && typeof sw.extra === 'object') {
      applyToExtra(sw.extra);
    }
  }
}

/**
 * 按「缺省即无摘要」语义恢复 0..mesId 上每层的幽灵摘要引用，并通知幽灵卡片 UI 刷新。
 */
export function restorePrefixGhosts(chat, mesId, targetInfo, hadCurrentGhosts = false) {
  const raw = targetInfo?.[PREFIX_GHOSTS_KEY];
  const hasTargetKey = Boolean(raw && typeof raw === 'object' && !Array.isArray(raw));
  if (!hasTargetKey && !hadCurrentGhosts) return false;

  const targetMap = hasTargetKey ? raw : {};
  if (hasTargetKey) {
    delete targetInfo[PREFIX_GHOSTS_KEY];
  }

  let changed = false;
  const limit = Math.min(mesId, (chat?.length || 0) - 1);
  for (let i = 0; i <= limit; i++) {
    const m = chat[i];
    if (!m) continue;
    const curId = m.extra?.[GHOST_EXT_KEY]?.ghostId || null;
    const rawNext = targetMap[String(i)];
    const nextId = typeof rawNext === 'string' && rawNext.trim() ? rawNext.trim() : null;
    if (curId !== nextId) {
      writeGhostIdOnMessage(m, nextId);
      changed = true;
    }
  }

  if (changed) {
    bus.emit('compress:ghosts:changed');
  }
  return changed;
}

/**
 * 判断某条消息的任意 swipe_info 槽位上是否挂有指定任务 ID。
 */
export function hasTaskOnMessage(msg, taskId) {
  if (!msg || !taskId || !Array.isArray(msg.swipe_info)) return false;
  for (let i = 0; i < msg.swipe_info.length; i++) {
    if (msg.swipe_info[i]?.[TASK_TRACK_KEY] === taskId) {
      return true;
    }
  }
  return false;
}

/**
 * 递归搜索隐藏分支数组中的目标任务槽位，并返回从顶层开始的分支切换路径。
 */
function findPathInBranchArray(messages, matcher, baseMesId, prefixSteps) {
  if (!Array.isArray(messages)) return null;
  for (let idx = 0; idx < messages.length; idx++) {
    const msg = messages[idx];
    if (!msg || !Array.isArray(msg.swipe_info)) continue;
    const absMesId = baseMesId + idx;

    for (let s = 0; s < msg.swipe_info.length; s++) {
      const info = msg.swipe_info[s];
      if (!info) continue;
      if (matchSwipeInfo(info, matcher)) {
        return {
          msg,
          swipeIndex: s,
          isLive: false,
          mesId: -1,
          absMesId,
          steps: [...prefixSteps, { mesId: absMesId, swipeIndex: s }],
        };
      }
      const tail = info[BRANCH_TAIL_KEY];
      if (Array.isArray(tail) && tail.length > 0) {
        const nested = findPathInBranchArray(
          tail,
          matcher,
          absMesId + 1,
          [...prefixSteps, { mesId: absMesId, swipeIndex: s }],
        );
        if (nested) return nested;
      }
    }
  }
  return null;
}

function matchSwipeInfo(info, { taskId, startedIso, finishedIso, includeOrigin = true }) {
  if (!info) return false;
  if (taskId) {
    if (info[TASK_TRACK_KEY] === taskId) return true;
    if (includeOrigin && info[SWIPE_ORIGIN_KEY] === taskId) return true;
  }
  if (!taskId && startedIso && info.gen_started === startedIso) {
    if (!finishedIso || !info.gen_finished || info.gen_finished === finishedIso) {
      return true;
    }
  }
  return false;
}

/**
 * 在整棵聊天消息树（含当前可见 chat[] 与所有隐藏分支）中查找目标任务对应的完整分支切换路径。
 * 优先按 taskId（进行中 TASK_TRACK_KEY 或落盘后永久保留的 SWIPE_ORIGIN_KEY）匹配；
 * 仅对旧历史记录回退按 startedIso（gen_started）+ finishedIso 匹配。
 *
 * @param {Array<object>} chatArray 顶层可见消息数组
 * @param {{ taskId?: string, startedIso?: string, finishedIso?: string, includeOrigin?: boolean }} matcher
 * @returns {{
 *   msg: object,
 *   swipeIndex: number,
 *   isLive: boolean,
 *   mesId: number,
 *   absMesId: number,
 *   steps: Array<{ mesId: number, swipeIndex: number }>,
 * } | null}
 */
export function findTaskPath(chatArray, { taskId = '', startedIso = '', finishedIso = '', includeOrigin = true } = {}) {
  if (!Array.isArray(chatArray)) return null;

  const trySearch = matcher => {
    // 1. 优先搜索当前可见层
    for (let idx = 0; idx < chatArray.length; idx++) {
      const msg = chatArray[idx];
      if (!msg || !Array.isArray(msg.swipe_info)) continue;
      for (let s = 0; s < msg.swipe_info.length; s++) {
        if (matchSwipeInfo(msg.swipe_info[s], matcher)) {
          return {
            msg,
            swipeIndex: s,
            isLive: true,
            mesId: idx,
            absMesId: idx,
            steps: [{ mesId: idx, swipeIndex: s }],
          };
        }
      }
    }

    // 2. 递归搜索隐藏在 swipe_info[s][BRANCH_TAIL_KEY] 中的所有分支
    for (let idx = 0; idx < chatArray.length; idx++) {
      const msg = chatArray[idx];
      if (!msg || !Array.isArray(msg.swipe_info)) continue;
      for (let s = 0; s < msg.swipe_info.length; s++) {
        const tail = msg.swipe_info[s]?.[BRANCH_TAIL_KEY];
        if (Array.isArray(tail) && tail.length > 0) {
          const hit = findPathInBranchArray(tail, matcher, idx + 1, [{ mesId: idx, swipeIndex: s }]);
          if (hit) return hit;
        }
      }
    }

    return null;
  };

  if (taskId) {
    const byId = trySearch({ taskId, includeOrigin });
    if (byId) return byId;
  }
  if (startedIso) {
    const byExactTime = trySearch({ startedIso, finishedIso });
    if (byExactTime) return byExactTime;
    // 兜底：若第三方插件修改了 gen_finished 或存在微小时间差，仅凭 gen_started 精准匹配
    if (finishedIso) {
      const byStartOnly = trySearch({ startedIso, finishedIso: '' });
      if (byStartOnly) return byStartOnly;
    }
  }
  return null;
}

/**
 * 在整棵聊天消息树（含当前可见 chat[] 与所有隐藏分支）中按进行中的 taskId（TASK_TRACK_KEY）精准定位目标消息与 swipe 槽位。
 * @param {Array<object>} chatArray 顶层可见消息数组
 * @param {string} taskId 后台任务 ID
 * @returns {{ msg: object, swipeIndex: number, isLive: boolean, mesId: number } | null}
 */
export function findMessageByTaskId(chatArray, taskId) {
  if (!taskId) return null;
  return findTaskPath(chatArray, { taskId, includeOrigin: false });
}

/**
 * 从目标消息的指定 swipe_info 上清除后台任务追踪标记。
 */
export function clearTaskTrack(msg, swipeIndex, taskId) {
  const info = msg?.swipe_info?.[swipeIndex];
  if (info && (!taskId || info[TASK_TRACK_KEY] === taskId)) {
    delete info[TASK_TRACK_KEY];
  }
}

/**
 * 计算当前可见消息数组的分支拓扑路径签名：
 * 仅记录具有多 Swipe（或 swipe_id > 0）的楼层索引与当前 swipe_id，
 * 同一分支末尾追加新消息（单 Swipe）时签名保持不变，切分支时签名立刻变化。
 * @param {Array<object>} chatArray
 * @returns {string}
 */
export function computeBranchPath(chatArray) {
  if (!Array.isArray(chatArray) || chatArray.length === 0) return '';
  const parts = [];
  for (let i = 0; i < chatArray.length; i++) {
    const msg = chatArray[i];
    if (!msg) continue;
    const total = Array.isArray(msg.swipes) ? msg.swipes.length : 1;
    const cur = typeof msg.swipe_id === 'number' ? msg.swipe_id : 0;
    if (total > 1 || cur > 0) {
      parts.push(`${i}:${cur}`);
    }
  }
  return parts.join('/');
}

/**
 * 构造某个分叉节点在指定 swipeIndex 下的浅层消息快照（不修改原消息对象），
 * 用于在不切换当前视图的情况下为隐藏分支组装完整上下文。
 */
function buildMessageSnapshotAtSwipe(msg, swipeIndex) {
  if (!msg) return msg;
  const swipes = Array.isArray(msg.swipes) ? msg.swipes : null;
  const info = Array.isArray(msg.swipe_info) ? msg.swipe_info[swipeIndex] : null;
  if (!swipes || typeof swipes[swipeIndex] !== 'string') {
    return { ...msg };
  }
  return {
    ...msg,
    swipe_id: swipeIndex,
    mes: swipes[swipeIndex],
    send_date: info?.send_date ?? msg.send_date,
    gen_started: info?.gen_started ?? msg.gen_started,
    gen_finished: info?.gen_finished ?? msg.gen_finished,
    extra: info?.extra ? structuredClone(info.extra) : structuredClone(msg.extra || {}),
  };
}

/**
 * 根据任务匹配条件在整棵会话树中精确定位目标分支末端，并重建从根节点到该分支末端的完整线性历史。
 * - 支持目标位于当前可见分支、隐藏在多层 BRANCH_TAIL_KEY 中、或位于可见楼层的非当前激活 Swipe 上；
 * - 返回的 tailArray 为可直接 push 新消息的目标数组引用（不会破坏当前视图）。
 *
 * @param {Array<object>} chatArray 顶层可见消息数组
 * @param {{ taskId?: string, startedIso?: string, finishedIso?: string }} matcher
 * @returns {{
 *   hit: object,
 *   isLiveEndpoint: boolean,
 *   tailArray: Array<object>,
 *   lineageMessages: Array<object>,
 *   branchKey: string,
 * } | null}
 */
export function locateBranchEndpoint(chatArray, matcher) {
  if (!Array.isArray(chatArray) || chatArray.length === 0) return null;
  const hit = findTaskPath(chatArray, matcher);
  if (!hit || !Array.isArray(hit.steps) || hit.steps.length === 0) return null;

  const steps = hit.steps;
  const lineageMessages = [];
  let curArray = chatArray;
  let curBaseMesId = 0;
  let isAllOnActiveSwipe = true;

  for (let sIdx = 0; sIdx < steps.length; sIdx++) {
    const { mesId, swipeIndex } = steps[sIdx];
    const localIdx = mesId - curBaseMesId;
    if (localIdx < 0 || localIdx >= curArray.length) return null;

    // 收集本段中目标节点之前的消息
    for (let i = 0; i < localIdx; i++) {
      lineageMessages.push(curArray[i]);
    }

    const node = curArray[localIdx];
    const isLastStep = sIdx === steps.length - 1;
    const onActiveSwipe = (node?.swipe_id ?? 0) === swipeIndex;

    if (!onActiveSwipe) {
      isAllOnActiveSwipe = false;
    }

    // 收集当前节点在 swipeIndex 下的快照
    lineageMessages.push(onActiveSwipe ? node : buildMessageSnapshotAtSwipe(node, swipeIndex));

    if (isLastStep) {
      let tailArray;
      let isLiveEndpoint = false;

      if (isAllOnActiveSwipe && hit.isLive && localIdx === curArray.length - 1) {
        // 目标正是当前可见分支的末层
        tailArray = curArray;
        isLiveEndpoint = true;
      } else if (onActiveSwipe) {
        // 目标在某个隐藏分支数组里且处于该节点激活 swipe（可能后面已有继续消息）
        for (let i = localIdx + 1; i < curArray.length; i++) {
          lineageMessages.push(curArray[i]);
        }
        tailArray = curArray;
        isLiveEndpoint = isAllOnActiveSwipe && hit.isLive;
      } else {
        // 目标在某个节点的非当前激活 swipe 上，后续对话存于 swipe_info[swipeIndex][BRANCH_TAIL_KEY]
        if (!Array.isArray(node.swipe_info)) {
          node.swipe_info = [];
        }
        while (node.swipe_info.length <= swipeIndex) {
          node.swipe_info.push({ extra: {} });
        }
        const slotInfo = node.swipe_info[swipeIndex] || (node.swipe_info[swipeIndex] = { extra: {} });
        if (!Array.isArray(slotInfo[BRANCH_TAIL_KEY])) {
          slotInfo[BRANCH_TAIL_KEY] = [];
        }
        tailArray = slotInfo[BRANCH_TAIL_KEY];
        for (let i = 0; i < tailArray.length; i++) {
          lineageMessages.push(tailArray[i]);
        }
        isLiveEndpoint = false;
      }

      return {
        hit,
        isLiveEndpoint,
        tailArray,
        lineageMessages,
        branchKey: computeBranchPath(lineageMessages),
      };
    }

    // 非最后一步：必须沿着 swipe_info[swipeIndex][BRANCH_TAIL_KEY] 向下进入子树
    const nextTail = node?.swipe_info?.[swipeIndex]?.[BRANCH_TAIL_KEY];
    if (!Array.isArray(nextTail)) return null;
    curArray = nextTail;
    curBaseMesId = mesId + 1;
  }

  return null;
}

/**
 * 判断消息对象本身是否属于可切换 Swipe 的消息（与 global-swipe 判定规则对齐）。
 */
function isSwipeableMsgObject(msg) {
  if (!msg || typeof msg !== 'object') return false;
  if (msg.extra?.isSmallSys) return false;
  if (msg.extra?.swipeable === false) return false;
  return true;
}

/**
 * 将 SillyTavern 消息时间戳（ISO 字符串、毫秒/秒数或旧版英文日期）解析为毫秒数。
 */
export function parseMessageTimestamp(raw) {
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    return raw > 1e12 ? raw : raw * 1000;
  }
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (/^\d+$/.test(trimmed)) {
    const num = Number(trimmed);
    return Number.isFinite(num) ? (num > 1e12 ? num : num * 1000) : null;
  }
  const direct = Date.parse(trimmed);
  if (Number.isFinite(direct)) return direct;

  // 兼容旧版 ST 人类可读日期如 "March 15, 2024 10:30pm"
  const spacedAmPm = trimmed.replace(/(\d)(am|pm)\b/i, '$1 $2');
  const parsedAmPm = Date.parse(spacedAmPm);
  if (Number.isFinite(parsedAmPm)) return parsedAmPm;

  // 兼容旧版 ST 文件时间格式 "YYYY-MM-DD @HHh MMm SSs"
  const legacyMatch = trimmed.match(/^(\d{4})-(\d{1,2})-(\d{1,2})\s*@(\d{1,2})h\s*(\d{1,2})m\s*(\d{1,2})s/i);
  if (legacyMatch) {
    const [, y, mo, d, h, mi, s] = legacyMatch;
    const ms = new Date(Number(y), Number(mo) - 1, Number(d), Number(h), Number(mi), Number(s)).getTime();
    return Number.isFinite(ms) ? ms : null;
  }
  return null;
}

/**
 * 提取某条消息在指定 swipeIndex 下的正文、思考过程、时间戳与模型信息。
 */
function readSwipeContent(msg, swipeIndex, isActiveInFloor) {
  const hasSwipes = Array.isArray(msg?.swipes) && msg.swipes.length > 0;
  const text = hasSwipes && typeof msg.swipes[swipeIndex] === 'string'
    ? msg.swipes[swipeIndex]
    : (isActiveInFloor ? String(msg?.mes ?? '') : '');
  const info = Array.isArray(msg?.swipe_info) ? msg.swipe_info[swipeIndex] : null;
  const reasoning =
    (typeof info?.extra?.reasoning === 'string' && info.extra.reasoning) ||
    (isActiveInFloor && typeof msg?.extra?.reasoning === 'string' ? msg.extra.reasoning : '');
  const sendDate =
    info?.send_date ||
    (isActiveInFloor ? msg?.send_date : '') ||
    '';
  const genFinished =
    info?.gen_finished ||
    (isActiveInFloor ? msg?.gen_finished : '') ||
    '';
  const model =
    (typeof info?.extra?.model === 'string' && info.extra.model.trim()) ||
    (isActiveInFloor && typeof msg?.extra?.model === 'string' ? msg.extra.model.trim() : '');
  const api =
    (typeof info?.extra?.api === 'string' && info.extra.api.trim()) ||
    (isActiveInFloor && typeof msg?.extra?.api === 'string' ? msg.extra.api.trim() : '');
  const timestamp = parseMessageTimestamp(sendDate) ?? parseMessageTimestamp(genFinished);
  return { text, reasoning, sendDate, timestamp, model, api, info };
}

/**
 * 将整个聊天记录（含当前可见 chat[]、每层所有 swipes[] 及嵌套在 BRANCH_TAIL_KEY 中的隐藏子树）
 * 解析为结构对称的分支树与全量扁平索引，供分支浏览器与全树搜索使用。
 *
 * 树结构说明：
 * - SegmentItem 为以下两种之一：
 *   1. `{ kind: 'linear', entry }`：无分叉的单 Swipe 普通楼层
 *   2. `{ kind: 'branch', mesId, name, isUser, isSystem, isSmallSys, isLiveFloor, activeSwipeId, swipes: SwipeBranchItem[] }`
 *      其中每个 SwipeBranchItem 包含 `{ entry, children: SegmentItem[], subtreeEntryCount, subtreeBranchCount }`。
 *
 * @param {Array<object>} chatArray 顶层可见消息数组
 * @returns {{
 *   root: Array<object>,
 *   flatEntries: Array<object>,
 *   entryById: Map<string, object>,
 *   floorSwipesMap: Map<string, Array<object>>,
 *   stats: {
 *     totalEntries: number,
 *     mainlineFloors: number,
 *     branchPoints: number,
 *     hiddenEntries: number,
 *     altSwipeEntries: number,
 *   },
 * }}
 */
export function buildChatBranchTree(chatArray, { chatFile = '', isCurrentChat = true, idPrefix = '' } = {}) {
  const flatEntries = [];
  const entryById = new Map();
  const floorSwipesMap = new Map();
  const stats = {
    totalEntries: 0,
    mainlineFloors: Array.isArray(chatArray) ? chatArray.length : 0,
    branchPoints: 0,
    hiddenEntries: 0,
    altSwipeEntries: 0,
  };

  if (!Array.isArray(chatArray) || chatArray.length === 0) {
    return { chatFile, isCurrentChat, root: [], flatEntries, entryById, floorSwipesMap, stats };
  }

  const keyPrefix = idPrefix ? `${idPrefix}::` : '';

  function makeNodeId(ancestorSteps, mesId, swipeIndex) {
    if (!ancestorSteps.length) return `${keyPrefix}${mesId}:${swipeIndex}`;
    const prefix = ancestorSteps.map(s => `${s.mesId}:${s.swipeIndex}`).join('/');
    return `${keyPrefix}${prefix}/${mesId}:${swipeIndex}`;
  }

  function makeFloorKey(ancestorSteps, mesId) {
    if (!ancestorSteps.length) return `${keyPrefix}root#${mesId}`;
    const prefix = ancestorSteps.map(s => `${s.mesId}:${s.swipeIndex}`).join('/');
    return `${keyPrefix}${prefix}#${mesId}`;
  }

  function walkSegment(messages, baseMesId, ancestorSteps, ancestorTrail, isLiveBranch, initialParentId = null) {
    const items = [];
    if (!Array.isArray(messages) || messages.length === 0) {
      return { items, entryCount: 0, branchCount: 0 };
    }

    let entryCount = 0;
    let branchCount = 0;
    let prevEntryId = initialParentId;

    for (let idx = 0; idx < messages.length; idx++) {
      const msg = messages[idx];
      if (!msg || typeof msg !== 'object') continue;

      const mesId = baseMesId + idx;
      const isUser = Boolean(msg.is_user);
      const isSmallSys = Boolean(msg.extra?.isSmallSys);
      const isSystem = Boolean(msg.is_system && !isSmallSys);
      const swipeable = isSwipeableMsgObject(msg);
      const hasSwipesArray = Array.isArray(msg.swipes) && msg.swipes.length > 0;
      const swipeCount = hasSwipesArray ? msg.swipes.length : 1;
      const rawSwipeId = typeof msg.swipe_id === 'number' ? msg.swipe_id : 0;
      const activeSwipeId = Math.max(0, Math.min(rawSwipeId, swipeCount - 1));

      // 检查该楼层是否包含任意隐藏子分支或多余 1 个 swipe
      let hasAnyBranchTail = false;
      if (Array.isArray(msg.swipe_info)) {
        for (let s = 0; s < swipeCount; s++) {
          const tail = msg.swipe_info[s]?.[BRANCH_TAIL_KEY];
          if (Array.isArray(tail) && tail.length > 0) {
            hasAnyBranchTail = true;
            break;
          }
        }
      }

      const isBranchPoint = swipeCount > 1 || hasAnyBranchTail;
      const floorKey = makeFloorKey(ancestorSteps, mesId);

      if (!isBranchPoint) {
        const { text, reasoning, sendDate, timestamp, model, api } = readSwipeContent(msg, activeSwipeId, true);
        const id = makeNodeId(ancestorSteps, mesId, activeSwipeId);
        const entry = {
          id,
          parentId: prevEntryId,
          floorKey,
          chatFile,
          isCurrentChat,
          mesId,
          swipeIndex: activeSwipeId,
          swipeCount: 1,
          isBranchPoint: false,
          name: msg.name || (isUser ? 'User' : 'Assistant'),
          isUser,
          isSystem,
          isSmallSys,
          swipeable,
          isActiveInFloor: true,
          isLiveFloor: isLiveBranch,
          isOnCurrentMainline: isLiveBranch,
          isSameFloorAltSwipe: false,
          isHiddenBranch: !isLiveBranch,
          text,
          reasoning,
          sendDate,
          timestamp,
          model,
          api,
          ancestorSteps,
          steps: swipeable ? [...ancestorSteps, { mesId, swipeIndex: activeSwipeId }] : ancestorSteps,
          trail: ancestorTrail,
          childEntryCount: 0,
        };

        flatEntries.push(entry);
        entryById.set(id, entry);
        floorSwipesMap.set(floorKey, [entry]);
        stats.totalEntries += 1;
        if (!isLiveBranch) stats.hiddenEntries += 1;

        items.push({ kind: 'linear', entry });
        entryCount += 1;
        prevEntryId = id;
        continue;
      }

      // 分叉点：展开该楼层的所有 Swipe，激活 Swipe 承接当前数组剩余楼层，非激活 Swipe 承接各自 BRANCH_TAIL_KEY
      stats.branchPoints += 1;
      branchCount += 1;

      const remainingAfter = messages.slice(idx + 1);
      const swipeBranches = [];
      const siblingEntries = [];

      for (let s = 0; s < swipeCount; s++) {
        const isActiveInFloor = s === activeSwipeId;
        const isOnCurrentMainline = isLiveBranch && isActiveInFloor;
        const isSameFloorAltSwipe = isLiveBranch && !isActiveInFloor;
        const isHiddenBranch = !isLiveBranch;
        const { text, reasoning, sendDate, timestamp, model, api, info } = readSwipeContent(msg, s, isActiveInFloor);
        const id = makeNodeId(ancestorSteps, mesId, s);
        const nextSteps = [...ancestorSteps, { mesId, swipeIndex: s }];
        const selfTrailItem = {
          nodeId: id,
          mesId,
          swipeIndex: s,
          swipeCount,
          name: msg.name || (isUser ? 'User' : 'Assistant'),
          isUser,
          isOnCurrentMainline,
        };
        const nextTrail = [...ancestorTrail, selfTrailItem];

        const entry = {
          id,
          parentId: prevEntryId,
          floorKey,
          chatFile,
          isCurrentChat,
          mesId,
          swipeIndex: s,
          swipeCount,
          isBranchPoint: true,
          name: msg.name || (isUser ? 'User' : 'Assistant'),
          isUser,
          isSystem,
          isSmallSys,
          swipeable,
          isActiveInFloor,
          isLiveFloor: isLiveBranch,
          isOnCurrentMainline,
          isSameFloorAltSwipe,
          isHiddenBranch,
          text,
          reasoning,
          sendDate,
          timestamp,
          model,
          api,
          ancestorSteps,
          steps: swipeable ? nextSteps : ancestorSteps,
          trail: ancestorTrail,
          childEntryCount: 0,
        };

        flatEntries.push(entry);
        entryById.set(id, entry);
        siblingEntries.push(entry);
        stats.totalEntries += 1;
        if (isHiddenBranch) {
          stats.hiddenEntries += 1;
        } else if (isSameFloorAltSwipe) {
          stats.altSwipeEntries += 1;
        }

        let childResult = { items: [], entryCount: 0, branchCount: 0 };
        if (isActiveInFloor) {
          if (remainingAfter.length > 0) {
            childResult = walkSegment(remainingAfter, mesId + 1, nextSteps, nextTrail, isLiveBranch, id);
          }
        } else {
          const tail = info?.[BRANCH_TAIL_KEY];
          if (Array.isArray(tail) && tail.length > 0) {
            childResult = walkSegment(tail, mesId + 1, nextSteps, nextTrail, false, id);
          }
        }

        entry.childEntryCount = childResult.entryCount;
        entryCount += 1 + childResult.entryCount;
        branchCount += childResult.branchCount;

        swipeBranches.push({
          entry,
          children: childResult.items,
          subtreeEntryCount: childResult.entryCount,
          subtreeBranchCount: childResult.branchCount,
        });
      }

      floorSwipesMap.set(floorKey, siblingEntries);

      items.push({
        kind: 'branch',
        floorKey,
        mesId,
        name: msg.name || (isUser ? 'User' : 'Assistant'),
        isUser,
        isSystem,
        isSmallSys,
        isLiveFloor: isLiveBranch,
        activeSwipeId,
        swipes: swipeBranches,
      });

      // 当前数组在分叉点之后的楼层已挂入激活 Swipe 的子树，结束本段循环
      break;
    }

    return { items, entryCount, branchCount };
  }

  const { items: root } = walkSegment(chatArray, 0, [], [], true);
  return { chatFile, isCurrentChat, root, flatEntries, entryById, floorSwipesMap, stats };
}
