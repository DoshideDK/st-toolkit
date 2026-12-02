import { bus } from '../../core/bus.js';
import { st } from '../../core/st-bridge.js';
import { findTaskPath } from '../../shared/swipe-branch.js';
import {
  MOD_VERSION,
  getActiveTasks,
  recentTasks,
  runtime,
  tasks,
} from './state.js';
import { stopAllTasks, stopTaskById, stopTasksForChat } from './runner.js';
import { jumpToTask } from './persist.js';

const STOP_BTN_ID = 'bg_stop_btn';
const CAPSULE_ID = 'bg_gen_capsule';
const PANEL_ID = 'bg_gen_panel';
const CAPSULE_TICK_INTERVAL_MS = 1000;

let panelExpanded = false;
let recentExpanded = false;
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

export function renderCapsule() {
  const active = getActiveTasks();
  syncCapsuleTimer(active.length > 0);

  const $capsule = $(`#${CAPSULE_ID}`);
  const $panel = $(`#${PANEL_ID}`);
  if (!$capsule.length) return;

  const currentKey = st.computeCurrentChatKey();
  const currentChat = st.getContext()?.chat;

  const describeTaskLocation = t => {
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
      return { isVisibleHere: false, prefix: `当前 · ${floorHint}` };
    }
    const floorTag = `#${hit.absMesId + 1}楼`;
    if (!hit.isLive) {
      return { isVisibleHere: false, prefix: `其他分支 · ${floorTag} · ` };
    }
    if (hit.msg?.swipe_id !== hit.swipeIndex) {
      return { isVisibleHere: false, prefix: `其他Swipe · ${floorTag} · ` };
    }
    return { isVisibleHere: true, prefix: `当前 · ${floorTag} · ` };
  };

  const activeLocations = new Map(active.map(t => [t.id, describeTaskLocation(t)]));
  const otherCount = active.filter(t => !activeLocations.get(t.id)?.isVisibleHere).length;
  const unreadCount = recentTasks.filter(t => t.unread).length;

  $capsule.toggleClass('bg-active', active.length > 0);
  $capsule.toggleClass('bg-has-unread', unreadCount > 0);

  let pillLabel = '后台';
  if (active.length > 0) {
    pillLabel = otherCount > 0 ? `后台 ${otherCount}/${active.length}` : `后台 ${active.length}`;
  } else if (unreadCount > 0) {
    pillLabel = `后台 · ${unreadCount}完成`;
  }
  $capsule.find('.bg-pill-text').text(pillLabel);

  if (!panelExpanded) {
    $panel.removeClass('bg-open');
    return;
  }

  const now = Date.now();
  const activeHtml = active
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

  const recentHtml = recentTasks
    .map(t => {
      const loc = describeTaskLocation(t);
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

  const headActions = [];
  if (active.length > 0) {
    headActions.push('<span class="bg-stop-all" role="button">全部中止</span>');
  }
  if (recentTasks.length > 0) {
    headActions.push('<span class="bg-clear-recent" role="button">清空记录</span>');
  }

  let bodyHtml = '';
  if (active.length === 0 && recentTasks.length === 0) {
    bodyHtml =
      '<div class="bg-empty-tip">当前无后台任务。单角色卡正常发送或末尾新建 Swipe 将自动在后台运行，可随时切分支或切卡。</div>';
  } else {
    if (active.length > 0) {
      bodyHtml += `<div class="bg-section-label"><span>进行中 (${active.length})</span></div><div class="bg-task-list bg-active-list">${activeHtml}</div>`;
    } else {
      bodyHtml += '<div class="bg-empty-tip">当前无进行中的后台任务</div>';
    }
    if (recentTasks.length > 0) {
      const arrow = recentExpanded ? '▾' : '▸';
      const unreadHint = unreadCount > 0 ? ` · ${unreadCount}未读` : '';
      bodyHtml += `<div class="bg-section-label bg-section-toggle" role="button" tabindex="0"><span>${arrow} 历史记录 (${recentTasks.length}${unreadHint})</span></div>`;
      if (recentExpanded) {
        bodyHtml += `<div class="bg-task-list bg-recent-list">${recentHtml}</div>`;
      }
    }
  }

  $panel.addClass('bg-open').html(`
    <div class="bg-panel-head">
      <span class="bg-panel-title">
        <span>后台生成${active.length > 0 ? ` (${active.length})` : ''}</span>
        <span class="bg-ver-tag">v${escapeHtml(MOD_VERSION)}</span>
      </span>
      <span class="bg-head-actions">${headActions.join('')}</span>
    </div>
    ${bodyHtml}
  `);
}

export function mountUI() {
  if (!$(`#${STOP_BTN_ID}`).length && $('#mes_stop').length) {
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

  if (!$(`#${CAPSULE_ID}`).length) {
    const $capsule = $(`
      <div id="${CAPSULE_ID}">
        <div id="${PANEL_ID}"></div>
        <div class="bg-pill" role="button" tabindex="0" title="查看后台生成任务">
          <span class="bg-dot"></span>
          <span class="bg-pill-text"></span>
        </div>
      </div>
    `);
    $(document.body).append($capsule);

    $capsule.on('click', '.bg-pill', e => {
      e.preventDefault();
      e.stopPropagation();
      panelExpanded = !panelExpanded;
      renderCapsule();
    });

    $capsule.on('click', '.bg-stop-all', e => {
      e.preventDefault();
      e.stopPropagation();
      stopAllTasks();
    });

    $capsule.on('click', '.bg-clear-recent', e => {
      e.preventDefault();
      e.stopPropagation();
      recentTasks.length = 0;
      recentExpanded = false;
      renderCapsule();
    });

    $capsule.on('click', '.bg-section-toggle', e => {
      e.preventDefault();
      e.stopPropagation();
      recentExpanded = !recentExpanded;
      renderCapsule();
    });

    $capsule.on('click', '.bg-task-stop', function (e) {
      e.preventDefault();
      e.stopPropagation();
      const id = $(this).attr('data-bg-id');
      if (id) stopTaskById(id);
    });

    $capsule.on('click', '.bg-task-item', function (e) {
      if ($(e.target).closest('.bg-task-stop').length) return;
      const id = $(this).attr('data-bg-id');
      const kind = $(this).attr('data-bg-kind');
      if (kind === 'recent') {
        const item = recentTasks.find(x => x.id === id);
        if (item) {
          item.unread = false;
          jumpToTask(item);
        }
        return;
      }
      const task = id ? tasks.get(id) : null;
      if (task) jumpToTask(task);
    });
  }

  const offState = bus.on('bg:state', () => renderCapsule());
  const offRefresh = bus.on('bg:ui:refresh', detail => {
    if (detail?.closePanel) {
      panelExpanded = false;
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
    panelExpanded = false;
    $(`#${STOP_BTN_ID}`).remove();
    $(`#${CAPSULE_ID}`).remove();
  };
}
