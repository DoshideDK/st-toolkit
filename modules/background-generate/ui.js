import { bus } from '../../core/bus.js';
import { st } from '../../core/st-bridge.js';
import { createFloatingCapsule, isCapsuleMobileViewport } from '../../shared/floating-capsule.js';
import { findTaskPath } from '../../shared/swipe-branch.js';
import {
  MOD_VERSION,
  clearRecentTasks,
  ensureCapsuleSettings,
  getActiveTasks,
  recentTasks,
  runtime,
  saveRecentTasksToStorage,
  tasks,
} from './state.js';
import { stopAllTasks, stopTaskById, stopTasksForChat } from './runner.js';
import { jumpToTask } from './persist.js';

const STOP_BTN_ID = 'bg_stop_btn';
const CAPSULE_TICK_INTERVAL_MS = 1000;

let capsuleInstance = null;
let activeExpanded = true;
let recentExpanded = true;
let activeShowAll = false;
let recentShowAll = false;
let capsuleTickTimer = null;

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
  recentExpanded = true;
  activeShowAll = false;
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
  return { active, currentKey, currentChat, activeLocations, currentPos, unreadCount };
}

export function applyCapsuleSettings({ resetPanelState = false } = {}) {
  if (!capsuleInstance) return;
  capsuleInstance.applySettings({ resetPanelState });
  renderCapsule();
}

export function renderCapsule() {
  if (!capsuleInstance) return;
  const { active, currentPos, unreadCount } = computeSnapshot();
  syncCapsuleTimer(active.length > 0);

  let label = '后台';
  let state = 'idle';
  if (active.length > 0) {
    label = `后台 ${currentPos}/${active.length}`;
    state = 'active';
  } else if (unreadCount > 0) {
    label = `后台 · ${unreadCount}完成`;
    state = 'unread';
  }

  capsuleInstance.setBadge({ label, state });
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
      const { active, currentKey, currentChat, activeLocations, unreadCount } = computeSnapshot();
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

      titleEl.textContent = `后台生成${sortedActive.length > 0 ? ` (${sortedActive.length})` : ''}`;

      const headActions = [];
      if (sortedActive.length > 0) {
        headActions.push('<span class="bg-stop-all" role="button">全部中止</span>');
      }
      if (recentTasks.length > 0) {
        headActions.push('<span class="bg-clear-recent" role="button">清空记录</span>');
      }
      actionsEl.innerHTML = headActions.join('');

      let bodyHtml = '';
      if (sortedActive.length === 0 && recentTasks.length === 0) {
        bodyHtml =
          '<div class="bg-empty-tip">当前无后台任务。单角色卡正常发送或末尾新建 Swipe 将自动在后台运行，可随时切分支或切卡。</div>';
      } else {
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
        } else {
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
        if (sectionBtn.getAttribute('data-bg-section') === 'active') {
          activeExpanded = !activeExpanded;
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
        if (moreBtn.getAttribute('data-bg-more') === 'active') {
          activeShowAll = !activeShowAll;
        } else {
          recentShowAll = !recentShowAll;
        }
        renderCapsule();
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
        if (kind === 'recent') {
          const item = recentTasks.find(x => x.id === id);
          if (item) {
            if (item.unread) {
              item.unread = false;
              saveRecentTasksToStorage();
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

  const offState = bus.on('bg:state', () => renderCapsule());
  const offRefresh = bus.on('bg:ui:refresh', detail => {
    if (detail?.closePanel) {
      const cfg = ensureCapsuleSettings(runtime.settings);
      const profile = isCapsuleMobileViewport() ? cfg.mobile : cfg.desktop;
      if (profile.onBlur === 'collapsed') {
        capsuleInstance?.close();
      }
    }
    renderCapsule();
  });

  renderCapsule();

  return () => {
    offState();
    offRefresh();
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
