/**
 * 消息队列状态存储与跨聊天上下文快照：
 * - 按 chatKey::branchKey 隔离待发槽位
 * - 提供统一的槽位重置、增删移动、快照汇总与跨聊天上下文捕获
 */

import { getActiveChatContext, getCurrentChatId } from '../../core/st-bridge.js';
import { computeBranchPath } from '../../shared/swipe-branch.js';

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

export function captureCurrentChatTarget(modCtx) {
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

export function computeChatKey(modCtx) {
  const singleKey = modCtx?.st?.computeCurrentChatKey?.();
  if (singleKey) return singleKey;
  const ctx = modCtx.st.getContext();
  const chatId = getCurrentChatId(ctx) ?? '';
  if (ctx.groupId) {
    return `group:${ctx.groupId}:${chatId}`;
  }
  if (ctx.characterId !== undefined && ctx.characterId !== null) {
    return `char:${ctx.characterId}:${chatId}`;
  }
  return `none:${chatId}`;
}

export function computeBranchKey(modCtx) {
  const chat = modCtx?.st?.getContext?.()?.chat;
  return computeBranchPath(chat);
}

export function makeSlotKey(chatKey, branchKey) {
  return `${chatKey}::${branchKey}`;
}

export function resetEmptySlot(state) {
  state.paused = false;
  state.deferred = false;
  state.anchor = null;
  state.target = null;
}

export function createQueueStore() {
  const queuesBySlot = new Map();
  let nextItemId = 1;
  let lastChatKey = '';

  function getState(modCtx, chatKey = computeChatKey(modCtx), branchKey = computeBranchKey(modCtx)) {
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

  function getCurrentSlotKey(modCtx) {
    return makeSlotKey(computeChatKey(modCtx), computeBranchKey(modCtx));
  }

  function pushItem(state, text) {
    const item = { id: nextItemId++, text };
    state.items.push(item);
    return item;
  }

  function removeItemFromState(state, itemId) {
    if (!state) return null;
    const idx = state.items.findIndex(x => x.id === Number(itemId));
    if (idx === -1) return null;
    const [removed] = state.items.splice(idx, 1);
    if (state.items.length === 0) {
      resetEmptySlot(state);
    }
    return removed;
  }

  function moveItemInState(state, itemId, delta) {
    if (!state) return false;
    const idx = state.items.findIndex(x => x.id === Number(itemId));
    const targetIdx = idx + delta;
    if (idx < 0 || targetIdx < 0 || targetIdx >= state.items.length) return false;
    [state.items[idx], state.items[targetIdx]] = [state.items[targetIdx], state.items[idx]];
    return true;
  }

  function clearState(state) {
    if (!state) return;
    state.items = [];
    resetEmptySlot(state);
  }

  function hasActiveWork(activeDispatch) {
    if (activeDispatch) return true;
    for (const state of queuesBySlot.values()) {
      if (state.dispatching) return true;
      if (!state.paused && state.items.length > 0) return true;
    }
    return false;
  }

  function resolveSlotMeta(modCtx, state) {
    if (state.target) {
      return {
        chName: state.target.chName || '',
        avatarUrl: state.target.avatarUrl || '',
        fileName: state.target.fileName || '',
      };
    }
    const ctx = modCtx?.st?.getContext?.();
    if (ctx && state.chatKey === computeChatKey(modCtx)) {
      const info = getActiveChatContext(ctx);
      if (info) {
        return {
          chName: info.charName || (info.isGroup ? '群聊' : ''),
          avatarUrl: info.avatarUrl,
          fileName: info.isGroup ? (getCurrentChatId(ctx) ?? '') : info.currentFile,
        };
      }
    }
    return { chName: '', avatarUrl: '', fileName: '' };
  }

  function getSnapshot(modCtx) {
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
      const meta = resolveSlotMeta(modCtx, state);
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

  return {
    values: () => queuesBySlot.values(),
    getState,
    getStateBySlot,
    getCurrentSlotKey,
    getLastChatKey: () => lastChatKey,
    setLastChatKey: key => {
      lastChatKey = key;
    },
    pushItem,
    removeItemFromState,
    moveItemInState,
    clearState,
    hasActiveWork,
    getSnapshot,
  };
}
