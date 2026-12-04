/**
 * 分支搜索器敏感操作事务引擎：
 * 1. 删除节点（支持递归/非递归，处理多 Swipe 切换、分支还原、前缀隐藏/幽灵索引重算）
 * 2. 独立为分支（将目标节点作为新聊天的开场白 #0，完整迁移其后续分支树并重算所有嵌套前缀索引，
 *    先原子写入新聊天文件，成功后原地删除原节点并同步 UI 与持久化）
 *
 * 同时兼容当前聊天（直接操作内存 stCtx.chat + 同步 DOM）与历史聊天文件（拉取 -> 变更 -> 写回服务端）。
 */

import {
  BRANCH_TAIL_KEY,
  PREFIX_GHOSTS_KEY,
  PREFIX_HIDDEN_KEY,
  TASK_TRACK_KEY,
  restorePrefixGhosts,
} from '../../shared/swipe-branch.js';
import { getActiveChatContext } from './chat-loader.js';

const LOG = '[分支搜索器]';

/**
 * 依据 ancestorSteps + mesId 在指定 chatArray 中精确定位目标节点所在的容器数组、本地索引与消息对象。
 * @returns {{ container: Array<object>, localIdx: number, msg: object, swipeIndex: number, isLiveContainer: boolean } | null}
 */
export function resolveTargetLocation(chatArray, entry) {
  if (!Array.isArray(chatArray) || !entry) return null;

  const ancestorSteps = Array.isArray(entry.ancestorSteps) ? entry.ancestorSteps : [];
  let curArray = chatArray;
  let curBaseMesId = 0;
  let isLiveContainer = true;

  for (const step of ancestorSteps) {
    const localIdx = step.mesId - curBaseMesId;
    if (localIdx < 0 || localIdx >= curArray.length) return null;
    const node = curArray[localIdx];
    if (!node) return null;

    const activeSwipeId = typeof node.swipe_id === 'number' ? node.swipe_id : 0;
    if (activeSwipeId === step.swipeIndex) {
      // 沿激活分支继续留在当前数组（实际上 buildChatBranchTree 只会在分叉点向后切片，这里兼容两种形态）
      const nextSliceStart = localIdx + 1;
      if (nextSliceStart > curArray.length) return null;
      // 仍在同一数组，只需继续向下匹配（不改变 curArray 引用）
      continue;
    }

    const tail = node.swipe_info?.[step.swipeIndex]?.[BRANCH_TAIL_KEY];
    if (!Array.isArray(tail)) return null;
    curArray = tail;
    curBaseMesId = step.mesId + 1;
    isLiveContainer = false;
  }

  const localIdx = entry.mesId - curBaseMesId;
  if (localIdx < 0 || localIdx >= curArray.length) return null;
  const msg = curArray[localIdx];
  if (!msg) return null;

  const swipeCount = Array.isArray(msg.swipes) && msg.swipes.length > 0 ? msg.swipes.length : 1;
  const swipeIndex = Math.max(0, Math.min(entry.swipeIndex ?? 0, swipeCount - 1));

  return {
    container: curArray,
    localIdx,
    msg,
    swipeIndex,
    swipeCount,
    isLiveContainer,
    baseMesId: curBaseMesId,
  };
}

/**
 * 检查消息或子树中是否挂有正在进行的后台生成任务追踪键。
 */
function hasActiveBgTaskInSubtree(messages) {
  if (!Array.isArray(messages)) return false;
  for (const msg of messages) {
    if (!msg || !Array.isArray(msg.swipe_info)) continue;
    for (const info of msg.swipe_info) {
      if (!info) continue;
      if (info[TASK_TRACK_KEY]) return true;
      if (Array.isArray(info[BRANCH_TAIL_KEY]) && hasActiveBgTaskInSubtree(info[BRANCH_TAIL_KEY])) {
        return true;
      }
    }
  }
  return false;
}

/**
 * 递归统计某个消息数组包含的条目总数（含所有 Swipe 与嵌套隐藏分支）。
 */
function countEntriesInArray(messages) {
  if (!Array.isArray(messages) || messages.length === 0) return 0;
  let total = 0;
  for (const msg of messages) {
    if (!msg) continue;
    const swipesLen = Array.isArray(msg.swipes) && msg.swipes.length > 0 ? msg.swipes.length : 1;
    total += swipesLen;
    if (Array.isArray(msg.swipe_info)) {
      const activeId = typeof msg.swipe_id === 'number' ? msg.swipe_id : 0;
      for (let s = 0; s < swipesLen; s++) {
        if (s === activeId) continue;
        const tail = msg.swipe_info[s]?.[BRANCH_TAIL_KEY];
        if (Array.isArray(tail) && tail.length > 0) {
          total += countEntriesInArray(tail);
        }
      }
    }
  }
  return total;
}

/**
 * 递归修正消息数组及所有嵌套隐藏分支中的 PREFIX_HIDDEN_KEY 与 PREFIX_GHOSTS_KEY：
 * - mode === 'shiftFrom': 用于独立为新聊天（移除 < minIndex 的索引，其余减去 offset，并清除 TASK_TRACK_KEY）
 * - mode === 'removeOne': 用于非递归删除单层（移除 === removedMesId 的索引，> removedMesId 的索引减 1）
 */
function remapPrefixIndicesInTree(messages, { mode, minIndex = 0, offset = 0, removedMesId = -1 }) {
  if (!Array.isArray(messages)) return;
  for (const msg of messages) {
    if (!msg || !Array.isArray(msg.swipe_info)) continue;
    for (const info of msg.swipe_info) {
      if (!info || typeof info !== 'object') continue;

      if (mode === 'shiftFrom' && info[TASK_TRACK_KEY]) {
        delete info[TASK_TRACK_KEY];
      }

      if (Array.isArray(info[PREFIX_HIDDEN_KEY])) {
        const nextHidden = [];
        for (const rawIdx of info[PREFIX_HIDDEN_KEY]) {
          const idx = Number(rawIdx);
          if (!Number.isInteger(idx)) continue;
          if (mode === 'shiftFrom') {
            if (idx >= minIndex) nextHidden.push(idx - offset);
          } else if (mode === 'removeOne') {
            if (idx < removedMesId) nextHidden.push(idx);
            else if (idx > removedMesId) nextHidden.push(idx - 1);
          }
        }
        if (nextHidden.length > 0) {
          info[PREFIX_HIDDEN_KEY] = nextHidden;
        } else {
          delete info[PREFIX_HIDDEN_KEY];
        }
      }

      const rawGhosts = info[PREFIX_GHOSTS_KEY];
      if (rawGhosts && typeof rawGhosts === 'object' && !Array.isArray(rawGhosts)) {
        const nextGhosts = {};
        for (const [k, v] of Object.entries(rawGhosts)) {
          const idx = Number(k);
          if (!Number.isInteger(idx)) continue;
          if (mode === 'shiftFrom') {
            if (idx >= minIndex) nextGhosts[String(idx - offset)] = v;
          } else if (mode === 'removeOne') {
            if (idx < removedMesId) nextGhosts[String(idx)] = v;
            else if (idx > removedMesId) nextGhosts[String(idx - 1)] = v;
          }
        }
        if (Object.keys(nextGhosts).length > 0) {
          info[PREFIX_GHOSTS_KEY] = nextGhosts;
        } else {
          delete info[PREFIX_GHOSTS_KEY];
        }
      }

      if (Array.isArray(info[BRANCH_TAIL_KEY]) && info[BRANCH_TAIL_KEY].length > 0) {
        remapPrefixIndicesInTree(info[BRANCH_TAIL_KEY], { mode, minIndex, offset, removedMesId });
      }
    }
  }
}

/**
 * 同步目标 swipe 槽位内容与元数据到消息主字段。
 */
function syncSwipeToMessageLocal(msg, targetSwipeId) {
  if (!Array.isArray(msg.swipes) || typeof msg.swipes[targetSwipeId] !== 'string') {
    return false;
  }
  const info = msg.swipe_info?.[targetSwipeId];
  msg.swipe_id = targetSwipeId;
  msg.mes = msg.swipes[targetSwipeId];
  msg.send_date = info?.send_date ?? msg.send_date;
  msg.gen_started = info?.gen_started;
  msg.gen_finished = info?.gen_finished;
  msg.extra = structuredClone(info?.extra || {});
  return true;
}

/**
 * 在内存中恢复前缀隐藏态（仅针对顶层可见 chatArray）。
 */
function applyPrefixHiddenToChat(chat, mesId, targetInfo) {
  if (!targetInfo || !Array.isArray(targetInfo[PREFIX_HIDDEN_KEY])) return false;
  const hiddenSet = new Set(targetInfo[PREFIX_HIDDEN_KEY]);
  delete targetInfo[PREFIX_HIDDEN_KEY];

  let changed = false;
  const limit = Math.min(mesId, (chat?.length || 0) - 1);
  for (let i = 0; i <= limit; i++) {
    const m = chat[i];
    if (!m || m.extra?.isSmallSys) continue;
    const wantHidden = hiddenSet.has(i);
    if (Boolean(m.is_system) !== wantHidden) {
      m.is_system = wantHidden;
      changed = true;
    }
  }
  return changed;
}

/**
 * 评估针对某条 entry 执行「删除」或「独立为分支」的可行性与影响范围，供二次确认弹窗展示。
 */
export function analyzeMutationImpact(chatArray, entry) {
  const loc = resolveTargetLocation(chatArray, entry);
  if (!loc) {
    return {
      valid: false,
      reason: '未在聊天树中定位到该节点，可能已被修改，请刷新后重试。',
    };
  }

  const { container, localIdx, msg, swipeIndex, swipeCount, isLiveContainer } = loc;
  const activeSwipeId = typeof msg.swipe_id === 'number' ? msg.swipe_id : 0;
  const isActiveSwipe = swipeIndex === activeSwipeId;

  const ownTail = isActiveSwipe
    ? container.slice(localIdx + 1)
    : (Array.isArray(msg.swipe_info?.[swipeIndex]?.[BRANCH_TAIL_KEY])
      ? msg.swipe_info[swipeIndex][BRANCH_TAIL_KEY]
      : []);

  const ownTailEntryCount = countEntriesInArray(ownTail);
  const ownTailFloorCount = ownTail.length;

  // 检查是否存在进行中的后台生成任务
  const hasSelfTask = Boolean(msg.swipe_info?.[swipeIndex]?.[TASK_TRACK_KEY]);
  const hasSubtreeTask = hasActiveBgTaskInSubtree(ownTail);

  // 判断是否允许「非递归删除」
  let canNonRecursive = true;
  let nonRecursiveBlockedReason = '';
  let nonRecursiveDescription = '';

  if (swipeCount === 1) {
    nonRecursiveDescription = ownTailFloorCount > 0
      ? `仅删除 #${entry.mesId} 本身，其后 ${ownTailFloorCount} 层对话将自动上移衔接。`
      : `仅删除 #${entry.mesId} 本身。`;
  } else if (ownTailFloorCount === 0) {
    nonRecursiveDescription = `删除 #${entry.mesId} 的 Swipe ${swipeIndex + 1}/${swipeCount}（该槽位无后续分支）。`;
  } else if (isActiveSwipe) {
    const neighborId = swipeIndex > 0 ? swipeIndex - 1 : 1;
    const neighborTail = msg.swipe_info?.[neighborId]?.[BRANCH_TAIL_KEY];
    if (Array.isArray(neighborTail) && neighborTail.length > 0) {
      canNonRecursive = false;
      nonRecursiveBlockedReason = `相邻 Swipe ${neighborId + 1}/${swipeCount} 已有独立后续分支，无法在不冲突的情况下承接当前后续楼层，仅支持递归删除。`;
    } else {
      nonRecursiveDescription = `删除 Swipe ${swipeIndex + 1}/${swipeCount}，切换至相邻 Swipe ${neighborId + 1}/${swipeCount} 并保留下方 ${ownTailFloorCount} 层后续对话。`;
    }
  } else {
    canNonRecursive = false;
    nonRecursiveBlockedReason = `该非激活 Swipe 下挂有 ${ownTailFloorCount} 层独立子分支，删去父 Swipe 后子树无法孤立挂载，仅支持递归删除。`;
  }

  // 判断是否允许「独立为分支」
  const isSoleRootMessage = isLiveContainer && container.length === 1 && localIdx === 0 && swipeCount === 1;
  const isRootSingleSwipeWithAll = isLiveContainer && localIdx === 0 && swipeCount === 1;
  let canDetach = true;
  let detachBlockedReason = '';
  if (isSoleRootMessage || isRootSingleSwipeWithAll) {
    canDetach = false;
    detachBlockedReason = '该节点已是当前聊天唯一的根节点（#0 且无其他 Swipe），无需独立为新聊天。';
  }

  const recursiveDeleteCount = 1 + ownTailEntryCount;
  const detachTransferCount = 1 + ownTailEntryCount;

  return {
    valid: true,
    loc,
    isActiveSwipe,
    swipeCount,
    ownTailFloorCount,
    ownTailEntryCount,
    recursiveDeleteCount,
    detachTransferCount,
    hasSelfTask,
    hasSubtreeTask,
    canNonRecursive,
    nonRecursiveBlockedReason,
    nonRecursiveDescription,
    canDetach,
    detachBlockedReason,
    affectsLiveMainline: isLiveContainer && (swipeCount === 1 || isActiveSwipe),
  };
}

/**
 * 纯数据：根据目标节点构造独立新聊天的完整消息树 [rootMsg, ...remappedTail]。
 */
export function buildDetachedChatMessages(chatArray, entry) {
  const loc = resolveTargetLocation(chatArray, entry);
  if (!loc) throw new Error('无法定位目标节点');

  const { container, localIdx, msg, swipeIndex, swipeCount } = loc;
  const activeSwipeId = typeof msg.swipe_id === 'number' ? msg.swipe_id : 0;
  const isActiveSwipe = swipeIndex === activeSwipeId;

  const hasSwipes = Array.isArray(msg.swipes) && msg.swipes.length > 0;
  const text = hasSwipes && typeof msg.swipes[swipeIndex] === 'string'
    ? msg.swipes[swipeIndex]
    : String(msg.mes ?? '');
  const rawInfo = Array.isArray(msg.swipe_info) ? msg.swipe_info[swipeIndex] : null;
  const extra = structuredClone(rawInfo?.extra || (isActiveSwipe ? msg.extra : {}) || {});
  const sendDate = rawInfo?.send_date ?? (isActiveSwipe ? msg.send_date : undefined);
  const genStarted = rawInfo?.gen_started ?? (isActiveSwipe ? msg.gen_started : undefined);
  const genFinished = rawInfo?.gen_finished ?? (isActiveSwipe ? msg.gen_finished : undefined);

  // 构造新聊天的开场白 #0（仅保留当前选中 Swipe，剥离原分支挂载键）
  const rootMsg = {
    ...structuredClone(msg),
    mes: text,
    swipe_id: 0,
    swipes: [text],
    send_date: sendDate,
    gen_started: genStarted,
    gen_finished: genFinished,
    extra,
    swipe_info: [
      {
        send_date: sendDate,
        gen_started: genStarted,
        gen_finished: genFinished,
        extra: structuredClone(extra),
      },
    ],
  };
  // 清理新开场白上可能残留的隐藏态（新开场白默认可见）
  if (rootMsg.is_system && !rootMsg.extra?.isSmallSys) {
    rootMsg.is_system = false;
  }

  // 提取后续分支子树
  const rawTail = isActiveSwipe
    ? container.slice(localIdx + 1)
    : (Array.isArray(rawInfo?.[BRANCH_TAIL_KEY]) ? rawInfo[BRANCH_TAIL_KEY] : []);
  const tailMessages = structuredClone(rawTail);

  // 重算子树内部所有嵌套分支的 PREFIX_HIDDEN_KEY / PREFIX_GHOSTS_KEY 索引偏移
  if (tailMessages.length > 0 && entry.mesId > 0) {
    remapPrefixIndicesInTree(tailMessages, {
      mode: 'shiftFrom',
      minIndex: entry.mesId,
      offset: entry.mesId,
    });
  } else if (tailMessages.length > 0) {
    // 即使 mesId === 0，也清理可能残留的 TASK_TRACK_KEY
    remapPrefixIndicesInTree(tailMessages, {
      mode: 'shiftFrom',
      minIndex: 0,
      offset: 0,
    });
  }

  return {
    messages: [rootMsg, ...tailMessages],
    transferredCount: 1 + countEntriesInArray(tailMessages),
    swipeCount,
  };
}

/**
 * 纯数据：在 chatArray 上原地删除目标节点（支持递归 / 非递归），返回 DOM 同步提示信息。
 * @returns {{
 *   deletedCount: number,
 *   affectsLiveDOM: boolean,
 *   redrawFromMesId: number,
 *   switchedSwipeOnMesId: number,
 *   deletedSwipeOnMesId: number,
 * }}
 */
export function applyDeleteInChatArray(chatArray, entry, { recursive = true } = {}) {
  const impact = analyzeMutationImpact(chatArray, entry);
  if (!impact.valid) {
    throw new Error(impact.reason);
  }
  if (!recursive && !impact.canNonRecursive) {
    throw new Error(impact.nonRecursiveBlockedReason || '当前节点不支持非递归删除');
  }

  const { container, localIdx, msg, swipeIndex, swipeCount, isLiveContainer } = impact.loc;
  const activeSwipeId = typeof msg.swipe_id === 'number' ? msg.swipe_id : 0;
  const isActiveSwipe = swipeIndex === activeSwipeId;

  // 情况 1：单 Swipe 楼层
  if (swipeCount === 1) {
    if (recursive) {
      const removed = container.splice(localIdx);
      return {
        deletedCount: countEntriesInArray(removed),
        affectsLiveDOM: isLiveContainer,
        redrawFromMesId: isLiveContainer ? entry.mesId : -1,
        switchedSwipeOnMesId: -1,
        deletedSwipeOnMesId: -1,
      };
    }

    // 非递归：仅删本层，后续楼层上移衔接，并重算后续嵌套前缀索引
    container.splice(localIdx, 1);
    const remaining = container.slice(localIdx);
    if (remaining.length > 0) {
      remapPrefixIndicesInTree(remaining, {
        mode: 'removeOne',
        removedMesId: entry.mesId,
      });
    }
    return {
      deletedCount: 1,
      affectsLiveDOM: isLiveContainer,
      redrawFromMesId: isLiveContainer ? entry.mesId : -1,
      switchedSwipeOnMesId: -1,
      deletedSwipeOnMesId: -1,
    };
  }

  // 情况 2：多 Swipe 楼层中的非激活 Swipe
  if (!isActiveSwipe) {
    const tail = msg.swipe_info?.[swipeIndex]?.[BRANCH_TAIL_KEY];
    const deletedCount = 1 + (Array.isArray(tail) ? countEntriesInArray(tail) : 0);

    msg.swipes.splice(swipeIndex, 1);
    if (Array.isArray(msg.swipe_info) && swipeIndex < msg.swipe_info.length) {
      msg.swipe_info.splice(swipeIndex, 1);
    }
    if (swipeIndex < msg.swipe_id) {
      msg.swipe_id -= 1;
    }
    msg.swipe_id = Math.max(0, Math.min(msg.swipe_id, msg.swipes.length - 1));

    return {
      deletedCount,
      affectsLiveDOM: false,
      redrawFromMesId: -1,
      switchedSwipeOnMesId: -1,
      deletedSwipeOnMesId: isLiveContainer ? entry.mesId : -1,
    };
  }

  // 情况 3：多 Swipe 楼层中的激活 Swipe
  const neighborId = swipeIndex > 0 ? swipeIndex - 1 : 1;
  const neighborInfo = msg.swipe_info?.[neighborId];

  if (recursive) {
    // 丢弃当前激活 Swipe 的后续楼层
    const droppedTail = container.splice(localIdx + 1);
    const deletedCount = 1 + countEntriesInArray(droppedTail);

    // 切到相邻存活 Swipe，并恢复其保存的分支与前缀状态
    syncSwipeToMessageLocal(msg, neighborId);

    if (isLiveContainer) {
      applyPrefixHiddenToChat(chatArray, entry.mesId, neighborInfo);
      restorePrefixGhosts(chatArray, entry.mesId, neighborInfo, true);
    }

    const savedTail = neighborInfo?.[BRANCH_TAIL_KEY];
    if (Array.isArray(savedTail) && savedTail.length > 0) {
      container.push(...structuredClone(savedTail));
      delete neighborInfo[BRANCH_TAIL_KEY];
    }

    // 移除原激活 Swipe 槽位并修正 swipe_id
    msg.swipes.splice(swipeIndex, 1);
    if (Array.isArray(msg.swipe_info) && swipeIndex < msg.swipe_info.length) {
      msg.swipe_info.splice(swipeIndex, 1);
    }
    if (swipeIndex < msg.swipe_id) {
      msg.swipe_id -= 1;
    }
    msg.swipe_id = Math.max(0, Math.min(msg.swipe_id, msg.swipes.length - 1));

    return {
      deletedCount,
      affectsLiveDOM: isLiveContainer,
      redrawFromMesId: isLiveContainer ? entry.mesId : -1,
      switchedSwipeOnMesId: isLiveContainer ? entry.mesId : -1,
      deletedSwipeOnMesId: -1,
    };
  }

  // 非递归（仅当相邻 Swipe 无独立子分支时允许）：原地切换到相邻 Swipe，保留下方楼层不动
  syncSwipeToMessageLocal(msg, neighborId);
  msg.swipes.splice(swipeIndex, 1);
  if (Array.isArray(msg.swipe_info) && swipeIndex < msg.swipe_info.length) {
    msg.swipe_info.splice(swipeIndex, 1);
  }
  if (swipeIndex < msg.swipe_id) {
    msg.swipe_id -= 1;
  }
  msg.swipe_id = Math.max(0, Math.min(msg.swipe_id, msg.swipes.length - 1));

  return {
    deletedCount: 1,
    affectsLiveDOM: isLiveContainer,
    redrawFromMesId: -1,
    switchedSwipeOnMesId: isLiveContainer ? entry.mesId : -1,
    deletedSwipeOnMesId: -1,
  };
}

/**
 * 同步当前聊天的 DOM 与持久化状态（修改内存 stCtx.chat 后调用）。
 */
async function syncLiveChatAfterMutation(ctx, result) {
  const stCtx = ctx.st.getContext();
  if (stCtx.chatMetadata) {
    stCtx.chatMetadata.tainted = true;
  }

  if (result.affectsLiveDOM) {
    const { redisplayChat } = await ctx.st.loadNativeModules();
    const startIndex = result.redrawFromMesId >= 0 ? result.redrawFromMesId : 0;
    await redisplayChat({ startIndex, fade: false });
    if (stCtx.chat.length > 0) {
      ctx.st.refreshSwipeUI(stCtx, stCtx.chat.length - 1);
    }
    ctx.bus.emit('gs:branch:changed', { mesId: startIndex });
  } else if (result.switchedSwipeOnMesId >= 0) {
    const id = result.switchedSwipeOnMesId;
    if (stCtx.chat[id]) {
      stCtx.updateMessageBlock(id, stCtx.chat[id], { rerenderMessage: true });
      ctx.st.refreshSwipeUI(stCtx, id);
    }
    ctx.bus.emit('gs:branch:changed', { mesId: id });
  } else if (result.deletedSwipeOnMesId >= 0) {
    const id = result.deletedSwipeOnMesId;
    ctx.st.refreshSwipeUI(stCtx, id);
    ctx.bus.emit('gs:branch:changed', { mesId: id });
  }

  try {
    await stCtx.saveChat();
  } catch (err) {
    console.warn(LOG, '变更后保存当前聊天失败:', err);
    throw new Error('保存聊天记录失败，请检查服务端连接');
  }
}

/**
 * 读取某个历史聊天文件的完整原始数组（保留 header 以便无损写回）。
 */
async function fetchRawHistoryChat(ctx, info, fileName) {
  const stCtx = ctx.st.getContext();
  const endpoint = info.isGroup ? '/api/chats/group/get' : '/api/chats/get';
  const payload = info.isGroup
    ? { id: fileName }
    : { ch_name: info.charName, file_name: fileName, avatar_url: info.avatarUrl };

  const res = await fetch(endpoint, {
    method: 'POST',
    headers: stCtx.getRequestHeaders(),
    body: JSON.stringify(payload),
  });
  if (!res.ok) {
    throw new Error(`读取历史聊天「${fileName}」失败 (HTTP ${res.status})`);
  }
  const raw = await res.json();
  if (!Array.isArray(raw) || raw.length === 0) {
    return { header: null, messages: [] };
  }
  const first = raw[0];
  if (first && typeof first === 'object' && first.mes === undefined && (first.chat_metadata !== undefined || first.user_name !== undefined)) {
    return { header: first, messages: raw.slice(1) };
  }
  return { header: null, messages: raw };
}

/**
 * 将历史聊天文件写回服务端。
 */
async function saveRawHistoryChat(ctx, info, fileName, header, messages) {
  const stCtx = ctx.st.getContext();
  const payloadChat = header ? [header, ...messages] : messages;
  const endpoint = info.isGroup ? '/api/chats/group/save' : '/api/chats/save';
  const body = info.isGroup
    ? { id: fileName, chat: payloadChat, force: true }
    : {
        ch_name: info.charName,
        file_name: fileName,
        avatar_url: info.avatarUrl,
        chat: payloadChat,
        force: true,
      };

  const res = await fetch(endpoint, {
    method: 'POST',
    headers: stCtx.getRequestHeaders(),
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    throw new Error(`保存历史聊天「${fileName}」失败 (HTTP ${res.status})`);
  }
}

/**
 * 解析独立分支的目标输入：
 * - 不含 `/`：保持在当前角色/群组目录；
 * - 含 `/`（如 `Alice/新聊天` 或 `Alice/`）：解析为目标角色文件夹 `data/<user>/chats/<folder>/`。
 */
export function parseDetachedTargetInput(rawInput, { fallbackChatName = '', characters = [] } = {}) {
  const trimmed = String(rawInput ?? '').trim();
  if (!trimmed) {
    throw new Error('请输入有效的新聊天名称');
  }

  const slashIdx = trimmed.indexOf('/');
  if (slashIdx === -1) {
    const fileName = trimmed.replace(/\.jsonl$/i, '').replace(/[\\:*?"<>|]/g, '_').trim();
    if (!fileName) {
      throw new Error('请输入有效的新聊天名称');
    }
    return {
      isCrossFolder: false,
      targetFolder: '',
      targetAvatarUrl: '',
      targetCharName: '',
      targetCharIndex: -1,
      fileName,
    };
  }

  if (trimmed.indexOf('/', slashIdx + 1) !== -1) {
    throw new Error('不支持多级子目录，请使用「角色文件夹/新聊天名」格式');
  }

  const rawFolder = trimmed.slice(0, slashIdx).trim();
  const rawFile = trimmed.slice(slashIdx + 1).trim();

  if (!rawFolder || rawFolder === '.' || rawFolder === '..' || /[\\:*?"<>|]/.test(rawFolder)) {
    throw new Error('目标文件夹名称无效，请使用「角色文件夹/新聊天名」格式');
  }

  const folderClean = rawFolder.replace(/\.png$/i, '');
  const fallbackClean = String(fallbackChatName ?? '').replace(/\.jsonl$/i, '').replace(/[\\/:*?"<>|]/g, '_').trim();
  const fileName = (rawFile || fallbackClean)
    .replace(/\.jsonl$/i, '')
    .replace(/[\\:*?"<>|]/g, '_')
    .trim();

  if (!fileName) {
    throw new Error('请输入有效的新聊天名称');
  }

  // 在当前角色列表中按目录名（avatar 去 .png）或角色名匹配（精确优先，忽略大小写兜底）
  const list = Array.isArray(characters) ? characters : [];
  let matchedIdx = -1;
  const lowerFolder = folderClean.toLowerCase();

  for (let i = 0; i < list.length; i++) {
    const ch = list[i];
    if (!ch) continue;
    const avatarBase = String(ch.avatar ?? '').replace(/\.png$/i, '');
    if (avatarBase === folderClean || ch.name === folderClean) {
      matchedIdx = i;
      break;
    }
  }
  if (matchedIdx === -1) {
    for (let i = 0; i < list.length; i++) {
      const ch = list[i];
      if (!ch) continue;
      const avatarBase = String(ch.avatar ?? '').replace(/\.png$/i, '').toLowerCase();
      if (avatarBase === lowerFolder || String(ch.name ?? '').toLowerCase() === lowerFolder) {
        matchedIdx = i;
        break;
      }
    }
  }

  if (matchedIdx >= 0) {
    const ch = list[matchedIdx];
    const avatarBase = String(ch.avatar ?? '').replace(/\.png$/i, '') || folderClean;
    return {
      isCrossFolder: true,
      targetFolder: avatarBase,
      targetAvatarUrl: ch.avatar || `${avatarBase}.png`,
      targetCharName: ch.name || avatarBase,
      targetCharIndex: matchedIdx,
      fileName,
    };
  }

  return {
    isCrossFolder: true,
    targetFolder: folderClean,
    targetAvatarUrl: `${folderClean}.png`,
    targetCharName: folderClean,
    targetCharIndex: -1,
    fileName,
  };
}

/**
 * 将独立出来的新聊天写入服务端（单角色/跨角色文件夹走 /api/chats/save，当前群组走原生 saveGroupBookmarkChat）。
 */
async function saveNewDetachedChat(ctx, info, target, messages, sourceEntry) {
  const stCtx = ctx.st.getContext();
  const integrity = typeof crypto?.randomUUID === 'function'
    ? crypto.randomUUID()
    : `${Date.now()}-${Math.random().toString(36).slice(2)}`;

  const newMetadata = {
    integrity,
    detached_from: sourceEntry.chatFile || info.currentFile || '',
    detached_mes_id: sourceEntry.mesId,
    detached_swipe_id: sourceEntry.swipeIndex,
  };

  if (!target.isCrossFolder && info.isGroup) {
    const { saveGroupBookmarkChat } = await ctx.st.loadNativeModules();
    if (typeof saveGroupBookmarkChat !== 'function') {
      throw new Error('未找到群组聊天保存接口 saveGroupBookmarkChat');
    }
    await saveGroupBookmarkChat(info.groupId, target.fileName, newMetadata, undefined, messages);
    return;
  }

  const avatarUrl = target.isCrossFolder ? target.targetAvatarUrl : info.avatarUrl;
  const charName = target.isCrossFolder ? target.targetCharName : (info.charName || '');

  // 跨文件夹保存前，借助 /api/chats/get 空 file_name 确保目标文件夹存在（不存在时由 ST 自动 mkdirSync）
  if (target.isCrossFolder) {
    const ensureRes = await fetch('/api/chats/get', {
      method: 'POST',
      headers: stCtx.getRequestHeaders(),
      body: JSON.stringify({
        ch_name: charName,
        file_name: '',
        avatar_url: avatarUrl,
      }),
    });
    if (!ensureRes.ok) {
      throw new Error(`无法访问目标文件夹「${target.targetFolder}/」 (HTTP ${ensureRes.status})`);
    }
  }

  const header = {
    user_name: stCtx.name1 || 'User',
    character_name: charName,
    create_date: stCtx.humanizedDateTime?.() || new Date().toISOString(),
    chat_metadata: newMetadata,
  };

  const res = await fetch('/api/chats/save', {
    method: 'POST',
    headers: stCtx.getRequestHeaders(),
    body: JSON.stringify({
      ch_name: charName,
      file_name: target.fileName,
      avatar_url: avatarUrl,
      chat: [header, ...messages],
      force: true,
    }),
  });
  if (!res.ok) {
    const label = target.isCrossFolder ? `${target.targetFolder}/${target.fileName}` : target.fileName;
    throw new Error(`创建新聊天「${label}」失败 (HTTP ${res.status})`);
  }
}

/**
 * 生成建议的独立新聊天文件名（自动避开已有重名）。
 */
export function suggestDetachedChatName(sourceChatFile, entry, existingNames = []) {
  const base = String(sourceChatFile || 'Chat')
    .replace(/\.jsonl$/i, '')
    .replace(/\s*-\s*独立分支\s*#.*$/, '')
    .trim() || 'Chat';
  const suffix = entry.swipeCount > 1
    ? `#${entry.mesId}-${entry.swipeIndex + 1}`
    : `#${entry.mesId}`;
  const existingSet = new Set(existingNames.map(n => String(n).replace(/\.jsonl$/i, '')));

  let candidate = `${base} - 独立分支 ${suffix}`;
  if (!existingSet.has(candidate)) return candidate;
  let i = 2;
  while (existingSet.has(`${candidate} (${i})`)) {
    i += 1;
  }
  return `${candidate} (${i})`;
}

/**
 * 事务入口 1：执行删除操作（自动区分当前聊天与历史聊天文件）。
 */
export async function executeDeleteEntry(ctx, entry, { recursive = true } = {}) {
  if (ctx.st.isNativeBusy()) {
    throw new Error('当前正在生成或切换回复，请稍后再执行删除操作');
  }

  const bg = ctx.getService('background-generate');
  if (bg?.isPreppingPrompt?.()) {
    await bg.whenPrepIdle();
  }

  const stCtx = ctx.st.getContext();

  if (entry.isCurrentChat) {
    const impact = analyzeMutationImpact(stCtx.chat, entry);
    if (!impact.valid) throw new Error(impact.reason);
    if (impact.hasSelfTask || (recursive && impact.hasSubtreeTask)) {
      throw new Error('该节点或其子分支包含正在进行的后台生成任务，请先停止任务后再删除');
    }

    const result = applyDeleteInChatArray(stCtx.chat, entry, { recursive });
    await syncLiveChatAfterMutation(ctx, result);
    return result;
  }

  // 历史聊天文件
  const info = getActiveChatContext(ctx);
  if (!info || !entry.chatFile) {
    throw new Error('无法识别目标历史聊天上下文');
  }
  const { header, messages } = await fetchRawHistoryChat(ctx, info, entry.chatFile);
  const result = applyDeleteInChatArray(messages, entry, { recursive });
  await saveRawHistoryChat(ctx, info, entry.chatFile, header, messages);
  return result;
}

/**
 * 事务入口 2：执行「独立为分支（独立为新聊天并原地删除）」。
 * 严格遵循：先保存新聊天文件到服务端 -> 成功后原地删除 -> 同步 UI 与持久化。
 */
export async function executeDetachAsNewChat(ctx, entry, { newChatName, switchToNewChat = false } = {}) {
  if (ctx.st.isNativeBusy()) {
    throw new Error('当前正在生成或切换回复，请稍后再执行独立分支操作');
  }

  const bg = ctx.getService('background-generate');
  if (bg?.isPreppingPrompt?.()) {
    await bg.whenPrepIdle();
  }

  const info = getActiveChatContext(ctx);
  if (!info) {
    throw new Error('当前未打开有效角色或群组聊天');
  }

  const stCtx = ctx.st.getContext();
  const fallbackChatName = suggestDetachedChatName(entry.chatFile || info.currentFile, entry);
  const target = parseDetachedTargetInput(newChatName, {
    fallbackChatName,
    characters: stCtx.characters,
  });
  const displayName = target.isCrossFolder ? `${target.targetFolder}/${target.fileName}` : target.fileName;

  async function maybeSwitchToDetached() {
    if (!switchToNewChat) return { switched: false };
    if (target.isCrossFolder) {
      if (target.targetCharIndex >= 0 && typeof stCtx.selectCharacterById === 'function') {
        await stCtx.selectCharacterById(target.targetCharIndex);
        await stCtx.openCharacterChat(target.fileName);
        return { switched: true };
      }
      return { switched: false, switchSkippedReason: `已保存到文件夹「${target.targetFolder}/」，未找到对应角色卡，未自动切换` };
    }
    if (info.isGroup) {
      await stCtx.openGroupChat(info.groupId, target.fileName);
    } else {
      await stCtx.openCharacterChat(target.fileName);
    }
    return { switched: true };
  }

  if (entry.isCurrentChat) {
    const impact = analyzeMutationImpact(stCtx.chat, entry);
    if (!impact.valid) throw new Error(impact.reason);
    if (!impact.canDetach) throw new Error(impact.detachBlockedReason);
    if (impact.hasSelfTask || impact.hasSubtreeTask) {
      throw new Error('该节点或其子分支包含正在进行的后台生成任务，请先停止任务后再独立分支');
    }

    // 1. 先构造新聊天消息树并原子写入服务端
    const { messages: detachedMessages, transferredCount } = buildDetachedChatMessages(stCtx.chat, entry);
    await saveNewDetachedChat(ctx, info, target, detachedMessages, entry);

    // 2. 新聊天保存成功后，原地递归删除原节点及其子树
    const delResult = applyDeleteInChatArray(stCtx.chat, entry, { recursive: true });
    await syncLiveChatAfterMutation(ctx, delResult);

    ctx.bus.emit('be:chats:changed', { newChatName: displayName });

    const sw = await maybeSwitchToDetached();
    return {
      newChatName: displayName,
      transferredCount,
      deletedCount: delResult.deletedCount,
      ...sw,
    };
  }

  // 历史聊天文件
  if (!entry.chatFile) {
    throw new Error('无法识别目标历史聊天文件名');
  }
  const { header, messages } = await fetchRawHistoryChat(ctx, info, entry.chatFile);
  const impact = analyzeMutationImpact(messages, entry);
  if (!impact.valid) throw new Error(impact.reason);
  if (!impact.canDetach) throw new Error(impact.detachBlockedReason);

  const { messages: detachedMessages, transferredCount } = buildDetachedChatMessages(messages, entry);
  await saveNewDetachedChat(ctx, info, target, detachedMessages, entry);

  const delResult = applyDeleteInChatArray(messages, entry, { recursive: true });
  await saveRawHistoryChat(ctx, info, entry.chatFile, header, messages);

  ctx.bus.emit('be:chats:changed', { newChatName: displayName });

  const sw = await maybeSwitchToDetached();
  return {
    newChatName: displayName,
    transferredCount,
    deletedCount: delResult.deletedCount,
    ...sw,
  };
}
