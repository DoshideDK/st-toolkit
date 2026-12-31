import { bus } from '../../core/bus.js';
import { CSS_PREFIX } from '../../core/meta.js';
import { saveSettings } from '../../core/settings.js';
import { st } from '../../core/st-bridge.js';
import { DEFAULT_CAPSULE_CONFIG, ensureCapsuleConfig } from '../../shared/floating-capsule.js';
import { findMessageByTaskId, findTaskPath, hasTaskOnMessage } from '../../shared/swipe-branch.js';
import { createKeyedQueue } from '../../shared/utils.js';

export const LOG = '[后台生成]';
export const MOD_VERSION = '0.4.0';
export const DEFAULT_MAX_RECENT_TASKS = 50;
const LEGACY_LOCAL_RECENT_KEY = `${CSS_PREFIX}_bg_recent_tasks_v1`;

export const CAPSULE_DEFAULT_SETTINGS = DEFAULT_CAPSULE_CONFIG;

export function ensureCapsuleSettings(settings) {
  return ensureCapsuleConfig(settings);
}

/** 活跃后台任务表: Map<generationId, Task> */
export const tasks = new Map();

/** 最近结束的后台任务记录 */
export const recentTasks = [];

/** 按 chatKey 串行化后台落盘，避免同文件并发写覆盖 */
export const enqueueWrite = createKeyedQueue();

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

export function normalizeMaxRecent(val, fallback = DEFAULT_MAX_RECENT_TASKS) {
  const n = Number.parseInt(val, 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(200, Math.max(1, n));
}

export function isPersistRecentEnabled() {
  return runtime.settings?.persistRecent !== false;
}

export function getMaxRecentTasks() {
  return normalizeMaxRecent(runtime.settings?.maxRecent, DEFAULT_MAX_RECENT_TASKS);
}

function sanitizeRecentItem(item) {
  if (!item || typeof item !== 'object' || !item.id) return null;
  return {
    id: String(item.id),
    mode: item.mode || 'send',
    chatKey: String(item.chatKey || ''),
    avatarUrl: String(item.avatarUrl || ''),
    chName: String(item.chName || ''),
    fileName: String(item.fileName || ''),
    targetMesId: Number.isInteger(item.targetMesId) ? item.targetMesId : -1,
    swipeIndex: Number.isInteger(item.swipeIndex) ? item.swipeIndex : 0,
    startedIso: item.startedIso ? String(item.startedIso) : '',
    finishedIso: item.finishedIso ? String(item.finishedIso) : null,
    chars: Number(item.chars) || 0,
    finishedAt: Number(item.finishedAt) || Date.now(),
    status: item.status || 'done',
    errorMessage: String(item.errorMessage || ''),
    unread: Boolean(item.unread),
  };
}

export function persistRecentTasks() {
  const s = runtime.settings;
  if (!s) return;
  if (!isPersistRecentEnabled()) {
    if (Array.isArray(s.recentTasks) && s.recentTasks.length > 0) {
      s.recentTasks = [];
      saveSettings();
    }
    return;
  }
  const max = getMaxRecentTasks();
  if (recentTasks.length > max) {
    recentTasks.length = max;
  }
  s.recentTasks = recentTasks.map(item => ({ ...item }));
  saveSettings();
}

export function loadPersistedRecentTasks() {
  recentTasks.length = 0;
  const s = runtime.settings;
  if (!s || !isPersistRecentEnabled()) return;

  const max = getMaxRecentTasks();
  let source = Array.isArray(s.recentTasks) ? s.recentTasks : [];
  let migratedFromLocal = false;

  // 若服务端尚无记录，顺带从旧 localStorage 一次性迁移并清理
  if (source.length === 0) {
    try {
      const raw = window.localStorage.getItem(LEGACY_LOCAL_RECENT_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed) && parsed.length > 0) {
          source = parsed;
          migratedFromLocal = true;
        }
        window.localStorage.removeItem(LEGACY_LOCAL_RECENT_KEY);
      }
    } catch {
      // 忽略本地迁移异常
    }
  }

  for (const rawItem of source) {
    const clean = sanitizeRecentItem(rawItem);
    if (!clean) continue;
    recentTasks.push(clean);
    if (recentTasks.length >= max) break;
  }

  if (migratedFromLocal && recentTasks.length > 0) {
    persistRecentTasks();
  }
}

export function clearRecentTasks() {
  recentTasks.length = 0;
  persistRecentTasks();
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
  const max = getMaxRecentTasks();
  if (recentTasks.length > max) {
    recentTasks.length = max;
  }
  persistRecentTasks();
}

export function markRecentReadForTask(taskId) {
  if (!taskId) return;
  let changed = false;
  for (const item of recentTasks) {
    if (item.id === taskId && item.unread) {
      item.unread = false;
      changed = true;
    }
  }
  if (changed) persistRecentTasks();
}

/**
 * 以单条 Swipe 为独立单位将当前正被展示的未读记录标为已读：
 * - 必须先确认当前正处于目标 chatKey 且 chat[] 已就绪；
 * - 必须精确命中目标 Swipe（优先凭永久 SWIPE_ORIGIN_KEY / 活跃 TASK_TRACK_KEY），找不到时绝不误清未读；
 * - 仅当命中且该 Swipe 位于当前可见分支并正处于激活态（hit.isLive && hit.msg.swipe_id === hit.swipeIndex）时才标为已读；
 * - 若指定了 mesId（如 MESSAGE_SWIPED 事件），则只检查该楼层当前激活的 Swipe，绝不连带影响其他楼层或其他 Swipe。
 */
export function markRecentReadForChat(chatKey, { mesId = null } = {}) {
  if (!chatKey) return;
  if (st.computeCurrentChatKey() !== chatKey) return;
  const chat = st.getContext()?.chat;
  if (!Array.isArray(chat) || chat.length === 0) return;

  const filterMesId = Number.isInteger(mesId) && mesId >= 0 ? mesId : null;
  let changed = false;

  for (const item of recentTasks) {
    if (item.chatKey !== chatKey || !item.unread) continue;
    const hit = findTaskPath(chat, {
      taskId: item.id,
      startedIso: item.startedIso,
      finishedIso: item.finishedIso,
    });
    if (!hit || !hit.isLive) continue;
    if (filterMesId !== null && hit.mesId !== filterMesId) continue;
    if (hit.msg?.swipe_id === hit.swipeIndex) {
      item.unread = false;
      changed = true;
    }
  }
  if (changed) persistRecentTasks();
}

/**
 * 同步 body[data-bg-generating] 宿主状态属性并通过内部事件总线广播后台生成状态。
 */
export function notifyState(chatKey) {
  const currentKey = st.computeCurrentChatKey();
  const targetKey = chatKey || currentKey;
  const chatActiveCount = getActiveTasksForChat(targetKey).length;
  const currentBusy = isLiveBranchBusy(currentKey);
  const totalActive = getActiveTasks().length;

  if (typeof document !== 'undefined' && document.body) {
    if (currentBusy) {
      document.body.dataset.bgGenerating = 'true';
    } else {
      delete document.body.dataset.bgGenerating;
    }
  }

  bus.emit('bg:state', {
    chatKey: targetKey,
    busy: chatActiveCount > 0,
    chatActiveCount,
    currentChatKey: currentKey,
    currentBusy,
    totalActive,
  });
}

/**
 * 过滤掉已进入「进行中」的正在派发队首项，避免任务交接窗口内同一条消息同时出现在
 * 「待发队列」和「进行中」导致面板重复展开/收缩。
 */
export function reconcileQueueWithActive(queueSnap, activeTasks) {
  const slots = Array.isArray(queueSnap?.slots) ? queueSnap.slots : [];
  const activeList = Array.isArray(activeTasks) ? activeTasks : [];
  const reconciledSlots = [];
  let totalCount = 0;
  let activeCount = 0;
  let pausedCount = 0;
  let hasPendingHandoff = false;

  for (const slot of slots) {
    let items = Array.isArray(slot.items) ? slot.items : [];
    if (slot.dispatching && items.length > 0) {
      const head = items[0];
      const headText = String(head?.text ?? '');
      const alreadyInActive = activeList.some(
        t =>
          t.chatKey === slot.chatKey &&
          t.mode === 'send' &&
          (t.status === 'preparing' || t.status === 'streaming') &&
          String(t.userText ?? '') === headText,
      );
      if (alreadyInActive) {
        items = items.slice(1);
      } else {
        hasPendingHandoff = true;
      }
    }
    if (items.length === 0) continue;
    totalCount += items.length;
    if (slot.paused) {
      pausedCount += items.length;
    } else {
      activeCount += items.length;
    }
    reconciledSlots.push({ ...slot, items });
  }

  return {
    queueSnap: { totalCount, activeCount, pausedCount, slots: reconciledSlots },
    hasPendingHandoff,
  };
}

/**
 * 计算悬浮胶囊展示文案与状态。
 */
export function formatCapsuleBadge({ activeCount = 0, currentPos = 0, queueCount = 0, unreadCount = 0 } = {}) {
  if (activeCount > 0) {
    const label = queueCount > 0 ? `后台 ${currentPos}/${activeCount}/${queueCount}` : `后台 ${currentPos}/${activeCount}`;
    return { label, state: 'active' };
  }
  if (queueCount > 0) {
    return { label: `后台 0/0/${queueCount}`, state: 'active' };
  }
  if (unreadCount > 0) {
    return { label: `后台 · ${unreadCount}完成`, state: 'unread' };
  }
  return { label: '后台', state: 'idle' };
}

/**
 * 解析任务或历史记录相对于当前打开聊天的位置、置灰态与可跳转态：
 * - error：生成失败无目标 Swipe，视觉置灰；跨聊天时仍允许点击切回对应聊天重试，当前聊天内静默不可点
 * - 当前聊天已找不到对应节点：标记 missing + dimmed 且不再跳转
 */
export function describeTaskLocation(t, currentKey, currentChat) {
  if (t.status === 'error') {
    const floorHint = Number.isInteger(t.targetMesId) && t.targetMesId >= 0 ? `#${t.targetMesId + 1}楼 · ` : '';
    const isOtherChat = Boolean(t.chatKey && t.chatKey !== currentKey);
    return {
      isVisibleHere: false,
      missing: false,
      dimmed: true,
      canJump: isOtherChat,
      prefix: floorHint,
    };
  }
  if (t.chatKey !== currentKey) {
    const floorHint = Number.isInteger(t.targetMesId) && t.targetMesId >= 0 ? `#${t.targetMesId + 1}楼` : '';
    return {
      isVisibleHere: false,
      missing: false,
      dimmed: false,
      canJump: true,
      prefix: floorHint ? `${floorHint} · ` : '',
    };
  }
  const hit = findTaskPath(currentChat, {
    taskId: t.id,
    startedIso: t.startedIso || (t.startedAt ? new Date(t.startedAt).toISOString() : ''),
    finishedIso: t.finishedIso || '',
  });
  if (!hit) {
    const floorHint = Number.isInteger(t.targetMesId) && t.targetMesId >= 0 ? `#${t.targetMesId + 1}楼 · ` : '';
    if (t.status === 'preparing') {
      return { isVisibleHere: true, missing: false, dimmed: false, canJump: true, prefix: `当前 · ${floorHint}` };
    }
    return { isVisibleHere: false, missing: true, dimmed: true, canJump: false, prefix: `已不存在 · ${floorHint}` };
  }
  const floorTag = `#${hit.absMesId + 1}楼`;
  if (!hit.isLive) {
    return { isVisibleHere: false, missing: false, dimmed: false, canJump: true, prefix: `其他分支 · ${floorTag} · ` };
  }
  if (hit.msg?.swipe_id !== hit.swipeIndex) {
    return { isVisibleHere: false, missing: false, dimmed: false, canJump: true, prefix: `其他Swipe · ${floorTag} · ` };
  }
  return { isVisibleHere: true, missing: false, dimmed: false, canJump: true, prefix: `当前 · ${floorTag} · ` };
}
