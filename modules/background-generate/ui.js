import { bus } from '../../core/bus.js';
import { st } from '../../core/st-bridge.js';
import { findTaskPath } from '../../shared/swipe-branch.js';
import {
  MOD_VERSION,
  ensureCapsuleSettings,
  getActiveTasks,
  recentTasks,
  runtime,
  tasks,
} from './state.js';
import { stopAllTasks, stopTaskById, stopTasksForChat } from './runner.js';
import { jumpToTask } from './persist.js';

const STOP_BTN_ID = 'bg_stop_btn';
const CAPSULE_ID = 'bg_gen_capsule';
const MOBILE_CAPSULE_ID = 'bg_gen_capsule_mobile';
const PANEL_ID = 'bg_gen_panel';
const CAPSULE_TICK_INTERVAL_MS = 1000;
const MOBILE_MEDIA_QUERY = '(max-width: 1000px)';

let panelExpanded = false;
let activeExpanded = true;
let recentExpanded = true;
let activeShowAll = false;
let recentShowAll = false;
let capsuleTickTimer = null;
let lastPanelOpenAt = 0;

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

export function isMobileViewport() {
  return window.matchMedia(MOBILE_MEDIA_QUERY).matches;
}

function getCurrentCapsuleProfile() {
  const cfg = ensureCapsuleSettings(runtime.settings);
  return isMobileViewport() ? cfg.mobile : cfg.desktop;
}

function getViewportSize() {
  return {
    width: Math.max(window.innerWidth || 0, document.documentElement.clientWidth || 0, 320),
    height: Math.max(window.innerHeight || 0, document.documentElement.clientHeight || 0, 320),
  };
}

function positionPanel() {
  const $panel = $(`#${PANEL_ID}`);
  if (!$panel.length) return;

  if (!panelExpanded) return;

  if (isMobileViewport()) {
    const viewport = getViewportSize();
    const gap = 12;
    const width = Math.max(240, Math.min(360, viewport.width - gap * 2));
    const maxHeight = Math.max(220, Math.min(520, viewport.height - 140));
    const left = Math.max(gap, Math.round((viewport.width - width) / 2));
    const top = Math.max(56, Math.round((viewport.height - maxHeight) * 0.35));
    $panel.css({
      left: `${left}px`,
      top: `${top}px`,
      right: 'auto',
      bottom: 'auto',
      width: `${width}px`,
      maxHeight: `${maxHeight}px`,
    });
  } else {
    $panel.css({
      left: 'auto',
      top: 'auto',
      right: '14px',
      bottom: '108px',
      width: '292px',
      maxHeight: 'min(70vh, 520px)',
    });
  }
}

function resetExpandLimits() {
  activeExpanded = true;
  recentExpanded = true;
  activeShowAll = false;
  recentShowAll = false;
}

function togglePanel() {
  if (getCurrentCapsuleProfile().defaultState === 'disabled') return;
  panelExpanded = !panelExpanded;
  if (panelExpanded) {
    lastPanelOpenAt = Date.now();
    resetExpandLimits();
  }
  renderCapsule();
}

export function applyCapsuleSettings({ resetPanelState = false } = {}) {
  const profile = getCurrentCapsuleProfile();
  if (profile.defaultState === 'disabled') {
    panelExpanded = false;
  } else if (resetPanelState) {
    panelExpanded = profile.defaultState === 'expanded';
    if (panelExpanded) {
      lastPanelOpenAt = Date.now();
      resetExpandLimits();
    }
  }
  renderCapsule();
}

export function renderCapsule() {
  const profile = getCurrentCapsuleProfile();
  const isDisabled = profile.defaultState === 'disabled';

  const $capsule = $(`#${CAPSULE_ID}`);
  const $mobileCapsule = $(`#${MOBILE_CAPSULE_ID}`);
  const $panel = $(`#${PANEL_ID}`);
  if (!$capsule.length) return;

  const $allCapsules = $capsule.add($mobileCapsule);
  $allCapsules.toggleClass('bg-hidden', isDisabled);

  if (isDisabled) {
    panelExpanded = false;
    $panel.removeClass('bg-open');
    positionPanel();
    syncCapsuleTimer(false);
    return;
  }

  const active = getActiveTasks();
  syncCapsuleTimer(active.length > 0);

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

  $allCapsules.toggleClass('bg-active', active.length > 0);
  $allCapsules.toggleClass('bg-has-unread', unreadCount > 0);

  let pillLabel = '后台';
  if (active.length > 0) {
    pillLabel = otherCount > 0 ? `后台 ${otherCount}/${active.length}` : `后台 ${active.length}`;
  } else if (unreadCount > 0) {
    pillLabel = `后台 · ${unreadCount}完成`;
  }
  $allCapsules.find('.bg-pill-text').text(pillLabel);

  if (!panelExpanded) {
    $panel.removeClass('bg-open');
    positionPanel();
    return;
  }

  const now = Date.now();
  const activeLimit = profile.activeLimit;
  const recentLimit = profile.recentLimit;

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
  headActions.push('<button type="button" class="bg-panel-close" title="收起"><i class="fa-solid fa-xmark"></i></button>');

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

  $panel.addClass('bg-open').html(`
    <div class="bg-panel-head">
      <span class="bg-panel-title">
        <span>后台生成${sortedActive.length > 0 ? ` (${sortedActive.length})` : ''}</span>
        <span class="bg-ver-tag">v${escapeHtml(MOD_VERSION)}</span>
      </span>
      <span class="bg-head-actions">${headActions.join('')}</span>
    </div>
    <div class="bg-panel-body">${bodyHtml}</div>
  `);
  positionPanel();
}

function createPillElement() {
  const pill = document.createElement('div');
  pill.className = 'bg-pill';
  pill.setAttribute('role', 'button');
  pill.tabIndex = 0;
  pill.title = '查看后台生成任务';
  pill.innerHTML = '<span class="bg-dot"></span><span class="bg-pill-text"></span>';
  pill.addEventListener('click', e => {
    e.preventDefault();
    e.stopPropagation();
    togglePanel();
  });
  return pill;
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

  const sendForm = document.getElementById('send_form');
  if (!document.getElementById(MOBILE_CAPSULE_ID) && sendForm) {
    const mobileEl = document.createElement('div');
    mobileEl.id = MOBILE_CAPSULE_ID;
    mobileEl.appendChild(createPillElement());

    const nonQR = document.getElementById('nonQRFormItems');
    if (nonQR && nonQR.parentElement === sendForm) {
      sendForm.insertBefore(mobileEl, nonQR);
    } else {
      sendForm.prepend(mobileEl);
    }
  }

  if (!document.getElementById(CAPSULE_ID)) {
    const capsuleEl = document.createElement('div');
    capsuleEl.id = CAPSULE_ID;
    capsuleEl.appendChild(createPillElement());
    document.body.appendChild(capsuleEl);
  }

  if (!document.getElementById(PANEL_ID)) {
    const $panel = $(`<section id="${PANEL_ID}"></section>`).appendTo(document.body);
    $panel.on('mousedown touchstart', event => event.stopPropagation());

    $panel.on('click', '.bg-panel-close', e => {
      e.preventDefault();
      e.stopPropagation();
      panelExpanded = false;
      renderCapsule();
    });

    $panel.on('click', '.bg-stop-all', e => {
      e.preventDefault();
      e.stopPropagation();
      stopAllTasks();
    });

    $panel.on('click', '.bg-clear-recent', e => {
      e.preventDefault();
      e.stopPropagation();
      recentTasks.length = 0;
      recentShowAll = false;
      renderCapsule();
    });

    $panel.on('click', '.bg-section-toggle', function (e) {
      e.preventDefault();
      e.stopPropagation();
      const section = $(this).attr('data-bg-section');
      if (section === 'active') {
        activeExpanded = !activeExpanded;
      } else {
        recentExpanded = !recentExpanded;
      }
      renderCapsule();
    });

    $panel.on('click', '.bg-more-toggle', function (e) {
      e.preventDefault();
      e.stopPropagation();
      const target = $(this).attr('data-bg-more');
      if (target === 'active') {
        activeShowAll = !activeShowAll;
      } else {
        recentShowAll = !recentShowAll;
      }
      renderCapsule();
    });

    $panel.on('click', '.bg-task-stop', function (e) {
      e.preventDefault();
      e.stopPropagation();
      const id = $(this).attr('data-bg-id');
      if (id) stopTaskById(id);
    });

    $panel.on('click', '.bg-task-item', function (e) {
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

  const onOutsideClick = e => {
    if (!panelExpanded) return;
    if (Date.now() - lastPanelOpenAt < 180) return;
    if (getCurrentCapsuleProfile().onBlur !== 'collapsed') return;

    const capsuleEl = document.getElementById(CAPSULE_ID);
    const panelEl = document.getElementById(PANEL_ID);
    const mobileEl = document.getElementById(MOBILE_CAPSULE_ID);
    const path = typeof e.composedPath === 'function' ? e.composedPath() : null;
    if (path) {
      if (
        (capsuleEl && path.includes(capsuleEl)) ||
        (panelEl && path.includes(panelEl)) ||
        (mobileEl && path.includes(mobileEl))
      ) {
        return;
      }
    } else if (e.target instanceof Element && e.target.closest(`#${CAPSULE_ID}, #${PANEL_ID}, #${MOBILE_CAPSULE_ID}`)) {
      return;
    }

    if (e.target instanceof Element && e.target.closest('#top-settings-holder, #top-bar')) {
      return;
    }

    panelExpanded = false;
    renderCapsule();
  };
  document.addEventListener('click', onOutsideClick, false);

  const onViewportResize = () => {
    if (panelExpanded) positionPanel();
  };
  window.addEventListener('resize', onViewportResize);

  const mq = window.matchMedia(MOBILE_MEDIA_QUERY);
  const onMediaChange = () => applyCapsuleSettings({ resetPanelState: true });
  mq.addEventListener?.('change', onMediaChange);

  const offState = bus.on('bg:state', () => renderCapsule());
  const offRefresh = bus.on('bg:ui:refresh', detail => {
    if (detail?.closePanel && getCurrentCapsuleProfile().onBlur === 'collapsed') {
      panelExpanded = false;
    }
    renderCapsule();
  });

  applyCapsuleSettings({ resetPanelState: true });

  return () => {
    offState();
    offRefresh();
    document.removeEventListener('click', onOutsideClick, false);
    window.removeEventListener('resize', onViewportResize);
    mq.removeEventListener?.('change', onMediaChange);
    if (capsuleTickTimer !== null) {
      window.clearInterval(capsuleTickTimer);
      capsuleTickTimer = null;
    }
    panelExpanded = false;
    resetExpandLimits();
    $(`#${STOP_BTN_ID}`).remove();
    $(`#${MOBILE_CAPSULE_ID}`).remove();
    $(`#${CAPSULE_ID}`).remove();
    $(`#${PANEL_ID}`).remove();
  };
}
