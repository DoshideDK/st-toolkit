import { bus } from '../../core/bus.js';
import { st } from '../../core/st-bridge.js';
import { createFloatingCapsule, isCapsuleMobileViewport } from '../../shared/floating-capsule.js';
import { findTaskPath } from '../../shared/swipe-branch.js';
import {
  MOD_VERSION,
  clearRecentTasks,
  ensureCapsuleSettings,
  getActiveTasks,
  persistRecentTasks,
  recentTasks,
  runtime,
  tasks,
} from './state.js';
import { stopAllTasks, stopTaskById, stopTasksForChat } from './runner.js';
import { jumpToTask } from './persist.js';

const STOP_BTN_ID = 'bg_stop_btn';
const CAPSULE_TICK_INTERVAL_MS = 1000;
const HANDOFF_HOLD_MS = 220;

let capsuleInstance = null;
let activeExpanded = true;
let queueExpanded = true;
let recentExpanded = true;
let activeShowAll = false;
let queueShowAll = false;
let recentShowAll = false;
let capsuleTickTimer = null;
let renderRafId = null;
let handoffHoldTimer = null;

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function formatElapsed(ms) {
  const sec = Math.max(0, Math.floor(ms / 1000));
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60);
  const rem = sec % 60;
  return `${min}m${rem < 10 ? '0' : ''}${rem}s`;
}

function syncCapsuleTimer(hasActive) {
  if (hasActive && capsuleTickTimer === null) {
    capsuleTickTimer = window.setInterval(() => {
      if (runtime.destroyed) return;
      renderCapsule();
    }, CAPSULE_TICK_INTERVAL_MS);
  } else if (!hasActive && capsuleTickTimer !== null) {
    window.clearInterval(capsuleTickTimer);
    capsuleTickTimer = null;
  }
}

function resetExpandLimits() {
  activeExpanded = true;
  queueExpanded = true;
  recentExpanded = true;
  activeShowAll = false;
  queueShowAll = false;
  recentShowAll = false;
}

function describeTaskLocation(t, currentKey, currentChat) {
  if (t.chatKey !== currentKey) {
    const floorHint = Number.isInteger(t.targetMesId) && t.targetMesId >= 0 ? `#${t.targetMesId + 1}楼` : '';
    return { isVisibleHere: false, prefix: floorHint ? `${floorHint} · ` : '' };
  }
  const hit = findTaskPath(currentChat, {
    taskId: t.id,
    startedIso: t.startedIso || (t.startedAt ? new Date(t.startedAt).toISOString() : ''),
    finishedIso: t.finishedIso || '',
  });
  if (!hit) {
    const floorHint = Number.isInteger(t.targetMesId) && t.targetMesId >= 0 ? `#${t.targetMesId + 1}楼 · ` : '';
    const isPreparingHere = t.status === 'preparing';
    return { isVisibleHere: isPreparingHere, prefix: `当前 · ${floorHint}` };
  }
  const floorTag = `#${hit.absMesId + 1}楼`;
  if (!hit.isLive) {
    return { isVisibleHere: false, prefix: `其他分支 · ${floorTag} · ` };
  }
  if (hit.msg?.swipe_id !== hit.swipeIndex) {
    return { isVisibleHere: false, prefix: `其他Swipe · ${floorTag} · ` };
  }
  return { isVisibleHere: true, prefix: `当前 · ${floorTag} · ` };
}

function getQueueSnapshotSafe() {
  const mqService = runtime.getService?.('message-queue');
  if (!mqService || typeof mqService.getQueueSnapshot !== 'function') {
    return { totalCount: 0, activeCount: 0, pausedCount: 0, slots: [] };
  }
  try {
    const snap = mqService.getQueueSnapshot();
    if (snap && Array.isArray(snap.slots)) {
      return snap;
    }
  } catch (_) {
    // 忽略跨模块异常
  }
  return { totalCount: 0, activeCount: 0, pausedCount: 0, slots: [] };
}

/**
 * 过滤掉已进入「进行中」的正在派发队首项，避免任务交接窗口内同一条消息同时出现在
 * 「待发队列」和「进行中」导致面板重复展开/收缩。
 *
 * 同时返回 `hasPendingHandoff`：当某槽位正在 dispatching、但对应的新后台任务尚未注册到
 * `active` 列表时为 true，UI 可短暂延后渲染以合并两次连续状态变更。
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
 * 计算悬浮胶囊展示文案与状态：
 * - 存在队列项时展示三个数字「当前/进行中/队列中」（例如 后台 1/2/3、后台 0/0/2）；
 * - 无队列项时保持原有「当前/进行中」或「N完成」或「后台」。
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

function computeSnapshot() {
  const active = getActiveTasks();
  const currentKey = st.computeCurrentChatKey();
  const currentChat = st.getContext()?.chat;
  const activeLocations = new Map(active.map(t => [t.id, describeTaskLocation(t, currentKey, currentChat)]));

  // 按发起时间正序排列，计算当前画面对应任务的序号（1-based；当前画面无进行中任务则为 0）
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
    // 前置任务刚结束、下一条排队消息正在向后台引擎交接中：短暂等待新任务注册后再合并渲染一次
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
  const { active, currentPos, unreadCount, queueSnap } = computeSnapshot();
  syncCapsuleTimer(active.length > 0);

  const badge = formatCapsuleBadge({
    activeCount: active.length,
    currentPos,
    queueCount: queueSnap.totalCount,
    unreadCount,
  });

  capsuleInstance.setBadge(badge);
  capsuleInstance.render();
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

  capsuleInstance = createFloatingCapsule({
    id: 'background-generate',
    title: '后台生成',
    version: MOD_VERSION,
    tooltip: '查看后台生成任务',
    getProfile: isMobile => {
      const cfg = ensureCapsuleSettings(runtime.settings);
      return isMobile ? cfg.mobile : cfg.desktop;
    },
    onOpen: resetExpandLimits,
    renderPanel: ({ titleEl, actionsEl, bodyEl, profile }) => {
      const { active, currentKey, currentChat, activeLocations, unreadCount, queueSnap } = computeSnapshot();
      const now = Date.now();
      const activeLimit = profile.activeLimit ?? 5;
      const recentLimit = profile.recentLimit ?? 5;

      const sortedActive = [...active].sort((a, b) => (b.startedAt || 0) - (a.startedAt || 0));
      const visibleActive = activeShowAll ? sortedActive : sortedActive.slice(0, activeLimit);
      const activeHtml = visibleActive
        .map(t => {
          const loc = activeLocations.get(t.id);
          const tag =
            t.mode === 'swipe' ? `Swipe #${t.swipeIndex + 1}` : t.mode === 'regenerate' ? '重生成' : '发送';
          const chars = t.text.length;
          const elapsed = formatElapsed(now - t.startedAt);
          const sub = `${loc?.prefix || ''}${tag} · ${chars}字 · ${elapsed}`;
          return `
            <div class="bg-task-item" data-bg-kind="active" data-bg-id="${escapeHtml(t.id)}" title="${escapeHtml(t.fileName)}">
              <div class="bg-task-meta">
                <div class="bg-task-name">${escapeHtml(t.chName)}</div>
                <div class="bg-task-sub">${escapeHtml(sub)}</div>
              </div>
              <span class="bg-task-stop" data-bg-id="${escapeHtml(t.id)}" title="中止该任务">
                <i class="fa-solid fa-xmark"></i>
              </span>
            </div>
          `;
        })
        .join('');

      const flatQueueItems = [];
      for (const slot of queueSnap.slots || []) {
        slot.items.forEach((item, idx) => {
          flatQueueItems.push({ slot, item, indexInSlot: idx });
        });
      }
      const visibleQueue = queueShowAll ? flatQueueItems : flatQueueItems.slice(0, activeLimit);
      const queueHtml = visibleQueue
        .map(({ slot, item, indexInSlot }) => {
          const isHere = slot.chatKey && slot.chatKey === currentKey;
          const statusLabel = slot.paused
            ? '已暂停'
            : slot.deferred
              ? '暂挂'
              : slot.dispatching && indexInSlot === 0
                ? '发送中'
                : '排队中';
          const preview = String(item.text ?? '')
            .replace(/\s+/g, ' ')
            .trim();
          const sub = `${isHere ? '当前 · ' : ''}${statusLabel} · ${preview}`;
          const pausedClass = slot.paused ? 'bg-queue-paused' : '';
          const pauseIcon = slot.paused ? 'fa-play' : 'fa-pause';
          const pauseTitle = slot.paused ? '继续该队列' : '暂停该队列';
          const pauseBtnHtml =
            indexInSlot === 0
              ? `<span class="bg-queue-btn bg-queue-pause" data-mq-slot="${escapeHtml(slot.slotKey)}" title="${pauseTitle}"><i class="fa-solid ${pauseIcon}"></i></span>`
              : '';
          const fullTitle = `${slot.fileName ? `${slot.fileName}\n` : ''}${item.text}`;
          return `
            <div class="bg-task-item bg-queue-item ${pausedClass}" data-bg-kind="queue" data-mq-slot="${escapeHtml(slot.slotKey)}" data-mq-id="${item.id}" title="${escapeHtml(fullTitle)}">
              <div class="bg-task-meta">
                <div class="bg-task-name">${escapeHtml(slot.chName)} #${indexInSlot + 1}</div>
                <div class="bg-task-sub">${escapeHtml(sub)}</div>
              </div>
              <span class="bg-queue-ops">
                ${pauseBtnHtml}
                <span class="bg-queue-btn bg-queue-remove" data-mq-slot="${escapeHtml(slot.slotKey)}" data-mq-id="${item.id}" title="移出队列">
                  <i class="fa-solid fa-xmark"></i>
                </span>
              </span>
            </div>
          `;
        })
        .join('');

      const visibleRecent = recentShowAll ? recentTasks : recentTasks.slice(0, recentLimit);
      const recentHtml = visibleRecent
        .map(t => {
          const loc = describeTaskLocation(t, currentKey, currentChat);
          const tag =
            t.mode === 'swipe' ? `Swipe #${t.swipeIndex + 1}` : t.mode === 'regenerate' ? '重生成' : '发送';
          const ago = formatElapsed(now - t.finishedAt);
          const sub = `${loc.prefix}${tag} · ${t.chars}字 · ${ago}前`;
          const badgeClass = t.status === 'done' ? 'bg-done' : t.status === 'stopped' ? 'bg-stopped' : 'bg-error';
          const badgeText = t.status === 'done' ? '完成' : t.status === 'stopped' ? '中止' : '失败';
          const unreadClass = t.unread ? 'bg-recent-unread' : '';
          return `
            <div class="bg-task-item ${unreadClass}" data-bg-kind="recent" data-bg-id="${escapeHtml(t.id)}" title="${escapeHtml(t.fileName)}">
              <div class="bg-task-meta">
                <div class="bg-task-name">${escapeHtml(t.chName)}</div>
                <div class="bg-task-sub">${escapeHtml(sub)}</div>
              </div>
              <span class="bg-task-badge ${badgeClass}">${badgeText}</span>
            </div>
          `;
        })
        .join('');

      const countParts = [];
      if (sortedActive.length > 0) countParts.push(`${sortedActive.length}进行中`);
      if (flatQueueItems.length > 0) countParts.push(`${flatQueueItems.length}队列`);
      titleEl.textContent = `后台生成${countParts.length > 0 ? ` (${countParts.join(' · ')})` : ''}`;

      const headActions = [];
      if (sortedActive.length > 0) {
        headActions.push('<span class="bg-stop-all" role="button">全部中止</span>');
      }
      if (recentTasks.length > 0) {
        headActions.push('<span class="bg-clear-recent" role="button">清空记录</span>');
      }
      actionsEl.innerHTML = headActions.join('');

      let bodyHtml = '';
      if (sortedActive.length === 0 && flatQueueItems.length === 0 && recentTasks.length === 0) {
        bodyHtml =
          '<div class="bg-empty-tip">当前无后台任务。单角色卡正常发送或末尾新建 Swipe 将自动在后台运行，可随时切分支或切卡。</div>';
      } else {
        if (flatQueueItems.length > 0) {
          const queueArrow = queueExpanded ? '▾' : '▸';
          const pausedHint = queueSnap.pausedCount > 0 ? ` · ${queueSnap.pausedCount}暂停` : '';
          bodyHtml += `<div class="bg-section-label bg-section-toggle" data-bg-section="queue" role="button" tabindex="0"><span>${queueArrow} 待发队列 (${flatQueueItems.length}${pausedHint})</span></div>`;
          if (queueExpanded) {
            bodyHtml += `<div class="bg-task-list bg-queue-list">${queueHtml}</div>`;
            if (flatQueueItems.length > activeLimit) {
              const moreLabel = queueShowAll
                ? `收起至前 ${activeLimit} 条`
                : `展开其余 ${flatQueueItems.length - activeLimit} 条`;
              bodyHtml += `<div class="bg-more-toggle" data-bg-more="queue" role="button" tabindex="0">${moreLabel}</div>`;
            }
          }
        }
        if (sortedActive.length > 0) {
          const activeArrow = activeExpanded ? '▾' : '▸';
          bodyHtml += `<div class="bg-section-label bg-section-toggle" data-bg-section="active" role="button" tabindex="0"><span>${activeArrow} 进行中 (${sortedActive.length})</span></div>`;
          if (activeExpanded) {
            bodyHtml += `<div class="bg-task-list bg-active-list">${activeHtml}</div>`;
            if (sortedActive.length > activeLimit) {
              const moreLabel = activeShowAll
                ? `收起至最新 ${activeLimit} 条`
                : `展开其余 ${sortedActive.length - activeLimit} 条`;
              bodyHtml += `<div class="bg-more-toggle" data-bg-more="active" role="button" tabindex="0">${moreLabel}</div>`;
            }
          }
        } else if (flatQueueItems.length === 0) {
          bodyHtml += '<div class="bg-empty-tip">当前无进行中的后台任务</div>';
        }
        if (recentTasks.length > 0) {
          const recentArrow = recentExpanded ? '▾' : '▸';
          const unreadHint = unreadCount > 0 ? ` · ${unreadCount}未读` : '';
          bodyHtml += `<div class="bg-section-label bg-section-toggle" data-bg-section="recent" role="button" tabindex="0"><span>${recentArrow} 历史记录 (${recentTasks.length}${unreadHint})</span></div>`;
          if (recentExpanded) {
            bodyHtml += `<div class="bg-task-list bg-recent-list">${recentHtml}</div>`;
            if (recentTasks.length > recentLimit) {
              const moreLabel = recentShowAll
                ? `收起至最新 ${recentLimit} 条`
                : `展开其余 ${recentTasks.length - recentLimit} 条`;
              bodyHtml += `<div class="bg-more-toggle" data-bg-more="recent" role="button" tabindex="0">${moreLabel}</div>`;
            }
          }
        }
      }
      bodyEl.innerHTML = bodyHtml;
    },
    onPanelClick: e => {
      const target = e.target instanceof Element ? e.target : null;
      if (!target) return;

      if (target.closest('.bg-stop-all')) {
        e.preventDefault();
        e.stopPropagation();
        stopAllTasks();
        return;
      }
      if (target.closest('.bg-clear-recent')) {
        e.preventDefault();
        e.stopPropagation();
        clearRecentTasks();
        recentShowAll = false;
        renderCapsule();
        return;
      }
      const sectionBtn = target.closest('.bg-section-toggle');
      if (sectionBtn) {
        e.preventDefault();
        e.stopPropagation();
        const section = sectionBtn.getAttribute('data-bg-section');
        if (section === 'active') {
          activeExpanded = !activeExpanded;
        } else if (section === 'queue') {
          queueExpanded = !queueExpanded;
        } else {
          recentExpanded = !recentExpanded;
        }
        renderCapsule();
        return;
      }
      const moreBtn = target.closest('.bg-more-toggle');
      if (moreBtn) {
        e.preventDefault();
        e.stopPropagation();
        const moreKind = moreBtn.getAttribute('data-bg-more');
        if (moreKind === 'active') {
          activeShowAll = !activeShowAll;
        } else if (moreKind === 'queue') {
          queueShowAll = !queueShowAll;
        } else {
          recentShowAll = !recentShowAll;
        }
        renderCapsule();
        return;
      }
      const queuePauseBtn = target.closest('.bg-queue-pause');
      if (queuePauseBtn) {
        e.preventDefault();
        e.stopPropagation();
        const slotKey = queuePauseBtn.getAttribute('data-mq-slot');
        if (slotKey) runtime.getService?.('message-queue')?.togglePauseSlot?.(slotKey);
        return;
      }
      const queueRemoveBtn = target.closest('.bg-queue-remove');
      if (queueRemoveBtn) {
        e.preventDefault();
        e.stopPropagation();
        const slotKey = queueRemoveBtn.getAttribute('data-mq-slot');
        const itemId = Number(queueRemoveBtn.getAttribute('data-mq-id'));
        if (slotKey && Number.isFinite(itemId)) {
          runtime.getService?.('message-queue')?.removeItem?.(slotKey, itemId);
        }
        return;
      }
      const stopBtn = target.closest('.bg-task-stop');
      if (stopBtn) {
        e.preventDefault();
        e.stopPropagation();
        const id = stopBtn.getAttribute('data-bg-id');
        if (id) stopTaskById(id);
        return;
      }
      const itemEl = target.closest('.bg-task-item');
      if (itemEl) {
        const id = itemEl.getAttribute('data-bg-id');
        const kind = itemEl.getAttribute('data-bg-kind');
        if (kind === 'queue') {
          const slotKey = itemEl.getAttribute('data-mq-slot');
          const snap = getQueueSnapshotSafe();
          const slot = snap.slots.find(s => s.slotKey === slotKey);
          if (slot && slot.avatarUrl) {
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
          return;
        }
        if (kind === 'recent') {
          const item = recentTasks.find(x => x.id === id);
          if (item) {
            if (item.unread) {
              item.unread = false;
              persistRecentTasks();
            }
            jumpToTask(item);
          }
          return;
        }
        const task = id ? tasks.get(id) : null;
        if (task) jumpToTask(task);
      }
    },
  });

  const offState = bus.on('bg:state', () => scheduleRenderCapsule());
  const offQueueState = bus.on('mq:state', () => scheduleRenderCapsule());
  const offRefresh = bus.on('bg:ui:refresh', detail => {
    if (detail?.closePanel) {
      const cfg = ensureCapsuleSettings(runtime.settings);
      const profile = isCapsuleMobileViewport() ? cfg.mobile : cfg.desktop;
      if (profile.onBlur === 'collapsed') {
        capsuleInstance?.close();
      }
    }
    scheduleRenderCapsule();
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
    capsuleInstance?.destroy();
    capsuleInstance = null;
    resetExpandLimits();
    $(`#${STOP_BTN_ID}`).remove();
  };
}
