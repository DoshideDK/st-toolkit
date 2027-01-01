import { bus } from '../../core/bus.js';
import { st } from '../../core/st-bridge.js';
import { createFloatingCapsule, isCapsuleMobileViewport } from '../../shared/floating-capsule.js';
import { mountShadowApp } from '../../shared/vue-host.js';
import BackgroundPanel from './BackgroundPanel.vue';
import {
  MOD_VERSION,
  clearRecentTasks,
  describeTaskLocation,
  ensureCapsuleSettings,
  formatCapsuleBadge,
  getActiveTasks,
  persistRecentTasks,
  recentTasks,
  reconcileQueueWithActive,
  runtime,
  tasks,
} from './state.js';
import { stopAllTasks, stopTaskById, stopTasksForChat } from './runner.js';
import { jumpToTask } from './persist.js';

export { describeTaskLocation, formatCapsuleBadge, reconcileQueueWithActive };

const STOP_BTN_ID = 'bg_stop_btn';
const CAPSULE_TICK_INTERVAL_MS = 1000;
const HANDOFF_HOLD_MS = 220;

let capsuleInstance = null;
let panelHost = null;
let panelResetNonce = 0;
let capsuleTickTimer = null;
let renderRafId = null;
let handoffHoldTimer = null;
let pendingSnapshot = null;

/**
 * 秒表定时器仅在「面板处于展开态且存在活跃任务」时运行，
 * 每秒仅向已挂载的 Vue 组件推送轻量时间戳，绝不在后台重复扫描整棵对话树。
 */
function syncCapsuleTimer(shouldRun) {
  if (shouldRun && capsuleTickTimer === null) {
    capsuleTickTimer = window.setInterval(() => {
      if (runtime.destroyed || !capsuleInstance?.isOpen()) {
        syncCapsuleTimer(false);
        return;
      }
      panelHost?.updateProps({ now: Date.now() });
    }, CAPSULE_TICK_INTERVAL_MS);
  } else if (!shouldRun && capsuleTickTimer !== null) {
    window.clearInterval(capsuleTickTimer);
    capsuleTickTimer = null;
  }
}

function getQueueSnapshotSafe() {
  const mqService = runtime.getService?.('message-queue');
  if (!mqService || typeof mqService.getQueueSnapshot !== 'function') {
    return { totalCount: 0, activeCount: 0, pausedCount: 0, slots: [] };
  }
  try {
    const snap = mqService.getQueueSnapshot();
    if (snap && Array.isArray(snap.slots)) return snap;
  } catch {
    // 忽略跨模块异常
  }
  return { totalCount: 0, activeCount: 0, pausedCount: 0, slots: [] };
}

function computeSnapshot() {
  const active = getActiveTasks();
  const currentKey = st.computeCurrentChatKey();
  const currentChat = st.getContext()?.chat;
  const activeLocations = new Map(active.map(t => [t.id, describeTaskLocation(t, currentKey, currentChat)]));

  const orderedActive = [...active].sort((a, b) => (a.startedAt || 0) - (b.startedAt || 0));
  let currentPos = 0;
  for (let i = orderedActive.length - 1; i >= 0; i--) {
    if (activeLocations.get(orderedActive[i].id)?.isVisibleHere) {
      currentPos = i + 1;
      break;
    }
  }

  const unreadCount = recentTasks.filter(t => t.unread).length;
  const rawQueueSnap = getQueueSnapshotSafe();
  const { queueSnap, hasPendingHandoff } = reconcileQueueWithActive(rawQueueSnap, active);
  return { active, currentKey, currentChat, activeLocations, currentPos, unreadCount, queueSnap, hasPendingHandoff };
}

function buildPanelViewModel(snap = computeSnapshot()) {
  const { active, currentKey, currentChat, activeLocations, unreadCount, queueSnap } = snap;
  const now = Date.now();

  const activeItems = [...active]
    .sort((a, b) => (b.startedAt || 0) - (a.startedAt || 0))
    .map(t => {
      const loc = activeLocations.get(t.id);
      const tag = t.mode === 'swipe' ? `Swipe #${t.swipeIndex + 1}` : t.mode === 'regenerate' ? '重生成' : '发送';
      return {
        id: t.id,
        chName: t.chName,
        fileName: t.fileName || '',
        subBase: `${loc?.prefix || ''}${tag} · ${t.text.length}字`,
        startedAt: t.startedAt,
      };
    });

  const queueItems = [];
  for (const slot of queueSnap.slots || []) {
    slot.items.forEach((item, idx) => {
      const isHere = slot.chatKey && slot.chatKey === currentKey;
      const statusLabel = slot.paused
        ? '已暂停'
        : slot.deferred
          ? '暂挂'
          : slot.dispatching && idx === 0
            ? '发送中'
            : '排队中';
      const preview = String(item.text ?? '')
        .replace(/\s+/g, ' ')
        .trim();
      queueItems.push({
        slotKey: slot.slotKey,
        itemId: item.id,
        title: `${slot.chName} #${idx + 1}`,
        sub: `${isHere ? '当前 · ' : ''}${statusLabel} · ${preview}`,
        paused: Boolean(slot.paused),
        showPause: idx === 0,
        fullTitle: `${slot.fileName ? `${slot.fileName}\n` : ''}${item.text}`,
      });
    });
  }

  const recentItems = recentTasks.map(t => {
    const loc = describeTaskLocation(t, currentKey, currentChat);
    const tag = t.mode === 'swipe' ? `Swipe #${t.swipeIndex + 1}` : t.mode === 'regenerate' ? '重生成' : '发送';
    const titleParts = [
      t.fileName || '',
      t.status === 'error' && t.errorMessage ? `失败原因：${t.errorMessage}` : '',
    ].filter(Boolean);
    return {
      id: t.id,
      chName: t.chName,
      fileName: t.fileName || '',
      title: titleParts.join('\n'),
      subBase: `${loc.prefix}${tag} · ${t.chars}字`,
      finishedAt: t.finishedAt,
      status: t.status,
      unread: Boolean(t.unread),
      missing: Boolean(loc.missing),
      dimmed: Boolean(loc.dimmed),
      canJump: Boolean(loc.canJump),
    };
  });

  return {
    version: MOD_VERSION,
    now,
    activeItems,
    queueItems,
    queuePausedCount: queueSnap.pausedCount || 0,
    recentItems,
    unreadCount,
    resetNonce: panelResetNonce,
  };
}

function clearScheduledRender() {
  if (renderRafId !== null && typeof window !== 'undefined' && typeof window.cancelAnimationFrame === 'function') {
    window.cancelAnimationFrame(renderRafId);
    renderRafId = null;
  }
  if (handoffHoldTimer !== null && typeof window !== 'undefined') {
    window.clearTimeout(handoffHoldTimer);
    handoffHoldTimer = null;
  }
}

function scheduleRenderCapsule() {
  if (!capsuleInstance || runtime.destroyed) return;
  const { hasPendingHandoff } = reconcileQueueWithActive(getQueueSnapshotSafe(), getActiveTasks());

  if (hasPendingHandoff) {
    if (handoffHoldTimer === null && typeof window !== 'undefined') {
      handoffHoldTimer = window.setTimeout(() => {
        handoffHoldTimer = null;
        if (!runtime.destroyed) renderCapsule();
      }, HANDOFF_HOLD_MS);
    }
    return;
  }

  if (handoffHoldTimer !== null && typeof window !== 'undefined') {
    window.clearTimeout(handoffHoldTimer);
    handoffHoldTimer = null;
  }

  if (typeof window === 'undefined' || typeof window.requestAnimationFrame !== 'function') {
    renderCapsule();
    return;
  }
  if (renderRafId !== null) return;
  renderRafId = window.requestAnimationFrame(() => {
    renderRafId = null;
    if (!runtime.destroyed) renderCapsule();
  });
}

export function applyCapsuleSettings({ resetPanelState = false } = {}) {
  if (!capsuleInstance) return;
  capsuleInstance.applySettings({ resetPanelState });
  renderCapsule();
}

export function renderCapsule() {
  if (!capsuleInstance) return;
  clearScheduledRender();
  const snap = computeSnapshot();
  const { active, currentPos, unreadCount, queueSnap } = snap;

  capsuleInstance.setBadge(
    formatCapsuleBadge({
      activeCount: active.length,
      currentPos,
      queueCount: queueSnap.totalCount,
      unreadCount,
    }),
  );
  pendingSnapshot = snap;
  try {
    capsuleInstance.render();
  } finally {
    pendingSnapshot = null;
  }
  syncCapsuleTimer(active.length > 0 && Boolean(capsuleInstance?.isOpen()));
}

export function mountUI() {
  if (!document.getElementById(STOP_BTN_ID) && $('#mes_stop').length) {
    const $stop = $(`
      <div id="${STOP_BTN_ID}" class="mes_stop interactable" title="停止当前聊天的后台生成" tabindex="0">
        <i class="fa-solid fa-circle-stop"></i>
      </div>
    `);
    $stop.insertAfter('#mes_stop');
    $stop.on('click', e => {
      e.preventDefault();
      e.stopPropagation();
      stopTasksForChat(st.computeCurrentChatKey());
    });
  }

  const closeIfCollapseOnBlur = () => {
    const cfg = ensureCapsuleSettings(runtime.settings);
    const profile = isCapsuleMobileViewport() ? cfg.mobile : cfg.desktop;
    if (profile.onBlur === 'collapsed') {
      capsuleInstance?.close();
    }
  };

  capsuleInstance = createFloatingCapsule({
    id: 'background-generate',
    tooltip: '查看后台生成任务',
    getProfile: isMobile => {
      const cfg = ensureCapsuleSettings(runtime.settings);
      return isMobile ? cfg.mobile : cfg.desktop;
    },
    onOpen: () => {
      panelResetNonce += 1;
      syncCapsuleTimer(getActiveTasks().length > 0);
    },
    onClose: () => {
      syncCapsuleTimer(false);
    },
    renderPanel: ({ panelEl, close, isMobile, hasCustomSize, resetSize }) => {
      const vm = {
        ...buildPanelViewModel(pendingSnapshot || computeSnapshot()),
        canResetSize: !isMobile,
        hasCustomSize: Boolean(hasCustomSize),
      };
      if (!panelHost) {
        panelHost = mountShadowApp(
          BackgroundPanel,
          {
            ...vm,
            onClose: close,
            onResetSize: resetSize,
            onStopAll: () => stopAllTasks(),
            onClearRecent: () => {
              clearRecentTasks();
              renderCapsule();
            },
            onStopTask: id => stopTaskById(id),
            onJumpActive: id => {
              const task = tasks.get(id);
              if (task) {
                closeIfCollapseOnBlur();
                jumpToTask(task);
              }
            },
            onJumpQueue: slotKey => {
              const snap = getQueueSnapshotSafe();
              const slot = snap.slots.find(s => s.slotKey === slotKey);
              if (slot && slot.avatarUrl) {
                closeIfCollapseOnBlur();
                jumpToTask({
                  id: slot.anchor?.taskId || '',
                  startedIso: slot.anchor?.startedIso || '',
                  finishedIso: slot.anchor?.finishedIso || '',
                  avatarUrl: slot.avatarUrl,
                  chName: slot.chName,
                  fileName: slot.fileName,
                  chatKey: slot.chatKey,
                });
              }
            },
            onJumpRecent: id => {
              const item = recentTasks.find(x => x.id === id);
              if (!item) return;
              const loc = describeTaskLocation(item, st.computeCurrentChatKey(), st.getContext()?.chat);
              if (loc.canJump) {
                closeIfCollapseOnBlur();
              }
              if (item.unread) {
                item.unread = false;
                persistRecentTasks();
                renderCapsule();
              }
              if (!loc.canJump) return;
              jumpToTask(item);
            },
            onTogglePauseQueue: slotKey => {
              runtime.getService?.('message-queue')?.togglePauseSlot?.(slotKey);
            },
            onRemoveQueueItem: (slotKey, itemId) => {
              runtime.getService?.('message-queue')?.removeItem?.(slotKey, itemId);
            },
          },
          {
            id: 'stk_bg_panel_shadow_host',
            target: panelEl,
            isolateKeyboard: 'always',
            layout: 'flex-col',
          },
        );
      } else {
        panelHost.updateProps(vm);
      }
    },
  });

  const offState = bus.on('bg:state', () => scheduleRenderCapsule());
  const offQueueState = bus.on('mq:state', () => scheduleRenderCapsule());
  const offRefresh = bus.on('bg:ui:refresh', detail => {
    if (detail?.closePanel) {
      closeIfCollapseOnBlur();
    }
    if (!detail?.closeOnly) {
      scheduleRenderCapsule();
    }
  });

  renderCapsule();

  return () => {
    offState();
    offQueueState();
    offRefresh();
    clearScheduledRender();
    if (capsuleTickTimer !== null) {
      window.clearInterval(capsuleTickTimer);
      capsuleTickTimer = null;
    }
    panelHost?.unmount();
    panelHost = null;
    capsuleInstance?.destroy();
    capsuleInstance = null;
    $(`#${STOP_BTN_ID}`).remove();
  };
}
