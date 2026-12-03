import { bus } from '../../core/bus.js';
import { st } from '../../core/st-bridge.js';
import { findMessageByTaskId, findTaskPath, hasTaskOnMessage } from '../../shared/swipe-branch.js';

export const LOG = '[后台生成]';
export const MOD_VERSION = '0.4.0';
export const MAX_RECENT_TASKS = 50;

export const CAPSULE_DEFAULT_SETTINGS = Object.freeze({
  desktop: Object.freeze({
    defaultState: 'collapsed', // 'disabled' | 'collapsed' | 'expanded'
    activeLimit: 5,
    recentLimit: 5,
    onBlur: 'expanded', // 'collapsed' | 'expanded'
  }),
  mobile: Object.freeze({
    defaultState: 'collapsed',
    activeLimit: 5,
    recentLimit: 5,
    onBlur: 'collapsed',
  }),
});

function normalizeLimit(val, fallback = 5) {
  const n = Number.parseInt(val, 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(50, Math.max(1, n));
}

function normalizeProfile(raw, fallback) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const defaultState =
    src.defaultState === 'disabled' || src.defaultState === 'collapsed' || src.defaultState === 'expanded'
      ? src.defaultState
      : fallback.defaultState;
  const onBlur =
    src.onBlur === 'collapsed' || src.onBlur === 'expanded' ? src.onBlur : fallback.onBlur;
  return {
    defaultState,
    activeLimit: normalizeLimit(src.activeLimit, fallback.activeLimit),
    recentLimit: normalizeLimit(src.recentLimit, fallback.recentLimit),
    onBlur,
  };
}

export function ensureCapsuleSettings(settings) {
  const root = settings && typeof settings === 'object' ? settings : {};
  if (!root.capsule || typeof root.capsule !== 'object') {
    root.capsule = {};
  }
  root.capsule.desktop = normalizeProfile(root.capsule.desktop, CAPSULE_DEFAULT_SETTINGS.desktop);
  root.capsule.mobile = normalizeProfile(root.capsule.mobile, CAPSULE_DEFAULT_SETTINGS.mobile);
  return root.capsule;
}

/** 活跃后台任务表: Map<generationId, Task> */
export const tasks = new Map();

/** 最近结束的后台任务记录 */
export const recentTasks = [];

/** 按 chatKey 串行化后台落盘，避免同文件并发写覆盖 */
const writeQueues = new Map();

/** 串行化 prompt 组装阶段（几十毫秒），防止连点并发 Swipe 时临时修改 chat[] 冲突 */
let prepChain = Promise.resolve();
let prepActiveCount = 0;

/** 模块内部运行时标志 */
export const runtime = {
  isSendStarting: false,
  destroyed: false,
  ignoreSyntheticSwipeRightUntil: 0,
  getService: null,
  settings: null,
};

export function isPreppingPrompt() {
  return prepActiveCount > 0;
}

export function whenPrepIdle() {
  return prepChain;
}

export function serializePrep(fn) {
  prepActiveCount += 1;
  const next = prepChain.then(fn, fn);
  const done = next.finally(() => {
    prepActiveCount = Math.max(0, prepActiveCount - 1);
  });
  prepChain = done.catch(() => {});
  return done;
}

export function enqueueWrite(chatKey, fn) {
  const prev = writeQueues.get(chatKey) || Promise.resolve();
  const next = prev.then(fn, fn);
  writeQueues.set(
    chatKey,
    next.finally(() => {
      if (writeQueues.get(chatKey) === next) {
        writeQueues.delete(chatKey);
      }
    }),
  );
  return next;
}

export function getActiveTasks() {
  const list = [];
  for (const task of tasks.values()) {
    if (task.status === 'preparing' || task.status === 'streaming' || task.status === 'saving') {
      list.push(task);
    }
  }
  return list;
}

export function getActiveTasksForChat(chatKey) {
  if (!chatKey) return [];
  const list = [];
  for (const task of tasks.values()) {
    if (
      task.chatKey === chatKey &&
      (task.status === 'preparing' || task.status === 'streaming' || task.status === 'saving')
    ) {
      list.push(task);
    }
  }
  return list;
}

export function getActiveTasksByMesId(mesId, chatKey = st.computeCurrentChatKey()) {
  const targetId = Number(mesId);
  const active = getActiveTasksForChat(chatKey);
  if (active.length === 0) return [];

  if (chatKey && chatKey === st.computeCurrentChatKey()) {
    const msg = st.getContext().chat?.[targetId];
    if (msg) {
      return active.filter(t => hasTaskOnMessage(msg, t.id));
    }
    return [];
  }
  return active.filter(t => t.targetMesId === targetId);
}

export function isChatBusy(chatKey) {
  return getActiveTasksForChat(chatKey).length > 0;
}

/**
 * 判断当前可见分支是否存在正在活跃生成的任务：
 * - 隐藏在旧分支（BRANCH_TAIL_KEY）或非当前激活 Swipe 上的后台任务不阻塞当前分支继续发送/重生成；
 * - 仅当活跃任务位于当前可见 chat[] 且处于当前激活 swipe_id（或正处于极短的 prompt 组装阶段）时返回 true。
 */
/**
 * 查找当前可见分支（当前激活 Swipe）上正在运行的活跃后台任务。
 * 若存在返回 { id, startedIso, finishedIso, targetMesId, swipeIndex }，否则返回 null。
 */
export function getActiveLiveBranchTask(chatKey) {
  const active = getActiveTasksForChat(chatKey);
  if (active.length === 0) return null;
  if (!chatKey || chatKey !== st.computeCurrentChatKey()) {
    const t = active[active.length - 1];
    return t ? { id: t.id, startedIso: t.startedIso, finishedIso: t.finishedIso } : null;
  }

  const chat = st.getContext()?.chat;
  if (!Array.isArray(chat)) return null;

  for (let i = active.length - 1; i >= 0; i--) {
    const task = active[i];
    if (task.status === 'preparing') {
      return { id: task.id, startedIso: task.startedIso, finishedIso: task.finishedIso };
    }
    const hit = findMessageByTaskId(chat, task.id);
    if (hit && hit.isLive && hit.msg?.swipe_id === hit.swipeIndex) {
      return {
        id: task.id,
        startedIso: task.startedIso,
        finishedIso: task.finishedIso,
        targetMesId: hit.mesId,
        swipeIndex: hit.swipeIndex,
      };
    }
  }
  return null;
}

export function isLiveBranchBusy(chatKey) {
  return Boolean(getActiveLiveBranchTask(chatKey));
}

export function recordRecentTask(task, finalStatus, errorMessage = '', { wasVisible = null } = {}) {
  const visible =
    typeof wasVisible === 'boolean' ? wasVisible : st.computeCurrentChatKey() === task.chatKey;
  const isUnread = finalStatus === 'done' && !visible;
  recentTasks.unshift({
    id: task.id,
    mode: task.mode,
    chatKey: task.chatKey,
    avatarUrl: task.avatarUrl,
    chName: task.chName,
    fileName: task.fileName,
    targetMesId: task.targetMesId,
    swipeIndex: task.swipeIndex,
    startedIso: task.startedIso || new Date(task.startedAt).toISOString(),
    finishedIso: task.finishedIso || null,
    chars: task.text.length,
    finishedAt: Date.now(),
    status: finalStatus,
    errorMessage,
    unread: isUnread,
  });
  if (recentTasks.length > MAX_RECENT_TASKS) {
    recentTasks.length = MAX_RECENT_TASKS;
  }
}

export function markRecentReadForTask(taskId) {
  if (!taskId) return;
  for (const item of recentTasks) {
    if (item.id === taskId) {
      item.unread = false;
    }
  }
}

export function markRecentReadForChat(chatKey) {
  if (!chatKey) return;
  const isCurrent = st.computeCurrentChatKey() === chatKey;
  const chat = isCurrent ? st.getContext()?.chat : null;
  for (const item of recentTasks) {
    if (item.chatKey !== chatKey || !item.unread) continue;
    if (!chat) {
      item.unread = false;
      continue;
    }
    const hit = findTaskPath(chat, {
      taskId: item.id,
      startedIso: item.startedIso,
      finishedIso: item.finishedIso,
    });
    // 仅当目标确实位于当前可见楼层且当前正停在该 Swipe 上时标为已读；隐藏分支/其他 Swipe 保持未读以便一键切回
    if (!hit || (hit.isLive && hit.msg?.swipe_id === hit.swipeIndex)) {
      item.unread = false;
    }
  }
}

/**
 * 同步内部事件总线 + 兼容尚未迁移的旧版 message-queue 桥接事件与 body data 属性。
 */
export function notifyState(chatKey) {
  const currentKey = st.computeCurrentChatKey();
  const targetKey = chatKey || currentKey;
  const chatActiveCount = getActiveTasksForChat(targetKey).length;
  const currentBusy = isLiveBranchBusy(currentKey);
  const totalActive = getActiveTasks().length;

  if (currentBusy) {
    document.body.dataset.bgGenerating = 'true';
  } else {
    delete document.body.dataset.bgGenerating;
  }

  bus.emit('bg:state', {
    chatKey: targetKey,
    busy: chatActiveCount > 0,
    chatActiveCount,
    currentChatKey: currentKey,
    currentBusy,
    totalActive,
  });

  // 兼容旧版酒馆助手脚本（如尚未迁移的 message-queue）
  try {
    window.dispatchEvent(
      new CustomEvent('st-bg-gen-state', {
        detail: {
          chatKey: targetKey,
          busy: chatActiveCount > 0,
          currentChatKey: currentKey,
          currentBusy,
        },
      }),
    );
  } catch (_) {
    // 忽略
  }
}

export function clearGlobalBridge() {
  delete document.body.dataset.bgGenerating;
  if (window.__stBgGen) {
    delete window.__stBgGen;
  }
}
