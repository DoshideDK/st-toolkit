/**
 * 跨模块共享悬浮胶囊与顶层浮层面板能力（shared/floating-capsule.js）。
 *
 * 特性：
 * - 桌面端右下角统一槽位堆叠、移动端 #send_form 顶部右侧统一槽位（独立于 QR 栏），多模块共存不重叠。
 * - 浮层面板直接挂载于 document.body（z-index: 2147482000），移动端使用显式像素 left/top/width 定位，
 *   规避 iOS Safari 下 bottom 锚定与 0x0 嵌套容器的渲染坑。
 * - 内置 PC/移动分端配置归一化与统一紧凑设置面板渲染器（默认形态 / 失焦行为 / 业务自定义扩展行）。
 * - 引用计数管理共享 CSS 与槽位容器，所有实例销毁后无痕清理。
 */

import { CSS_PREFIX } from '../core/meta.js';
import { loadStyle, unloadStyle } from '../core/styles.js';
import {
  applyAnchoredPanelDelta,
  clampAnchoredPanelSize,
  clearStoredWindowRect,
  readStoredWindowRect,
  startPointerDragSession,
  writeStoredWindowRect,
} from './window-geometry.js';

export const CAPSULE_MOBILE_QUERY = '(max-width: 1000px)';

const STYLE_ID = 'shared:floating-capsule';
const STYLE_URL = new URL('./floating-capsule.css', import.meta.url).href;
const DESKTOP_DOCK_ID = `${CSS_PREFIX}_capsule_dock_desktop`;
const MOBILE_DOCK_ID = `${CSS_PREFIX}_capsule_dock_mobile`;
const MOBILE_ACTIVE_FORM_CLASS = `${CSS_PREFIX}-has-mobile-capsule`;

let activeInstances = 0;

export const DEFAULT_CAPSULE_CONFIG = Object.freeze({
  desktop: Object.freeze({
    defaultState: 'collapsed', // 'disabled' | 'collapsed' | 'expanded'
    onBlur: 'expanded', // 'collapsed' | 'expanded'
  }),
  mobile: Object.freeze({
    defaultState: 'collapsed',
    onBlur: 'collapsed',
  }),
});

export function isCapsuleMobileViewport() {
  return window.matchMedia(CAPSULE_MOBILE_QUERY).matches;
}

function normalizeBaseProfile(raw, fallback) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const defaultState =
    src.defaultState === 'disabled' || src.defaultState === 'collapsed' || src.defaultState === 'expanded'
      ? src.defaultState
      : fallback.defaultState;
  const onBlur =
    src.onBlur === 'collapsed' || src.onBlur === 'expanded' ? src.onBlur : fallback.onBlur;
  return { defaultState, onBlur };
}

/**
 * 归一化模块设置中的 capsule.{desktop, mobile} 配置，支持附带业务扩展字段。
 */
export function ensureCapsuleConfig(settings, { extraDefaults = null, normalizeExtra = null } = {}) {
  const root = settings && typeof settings === 'object' ? settings : {};
  if (!root.capsule || typeof root.capsule !== 'object') {
    root.capsule = {};
  }

  for (const device of ['desktop', 'mobile']) {
    const raw = root.capsule[device];
    const base = normalizeBaseProfile(raw, DEFAULT_CAPSULE_CONFIG[device]);
    const extraFallback =
      extraDefaults && typeof extraDefaults === 'object'
        ? extraDefaults[device] && typeof extraDefaults[device] === 'object'
          ? extraDefaults[device]
          : extraDefaults
        : null;
    const extra =
      typeof normalizeExtra === 'function'
        ? normalizeExtra(raw, extraFallback || {}, device)
        : extraFallback
          ? { ...extraFallback, ...(raw && typeof raw === 'object' ? raw : {}) }
          : {};
    root.capsule[device] = { ...extra, ...base };
  }

  return root.capsule;
}

function getViewportSize() {
  return {
    width: Math.max(window.innerWidth || 0, document.documentElement.clientWidth || 0, 320),
    height: Math.max(window.innerHeight || 0, document.documentElement.clientHeight || 0, 320),
  };
}

function ensureDesktopDock() {
  let el = document.getElementById(DESKTOP_DOCK_ID);
  if (!el) {
    el = document.createElement('div');
    el.id = DESKTOP_DOCK_ID;
    document.body.appendChild(el);
  }
  return el;
}

function syncMobileDockState() {
  if (typeof document === 'undefined') return;
  const sendForm = document.getElementById('send_form');
  const mobileDock = document.getElementById(MOBILE_DOCK_ID);
  const hasVisible = Boolean(mobileDock?.querySelector(`.${CSS_PREFIX}-cap-pill:not(.is-hidden)`));
  mobileDock?.classList.toggle('is-active', hasVisible);
  sendForm?.classList.toggle(MOBILE_ACTIVE_FORM_CLASS, hasVisible);
}

function ensureMobileDock() {
  const sendForm = document.getElementById('send_form');
  if (!sendForm) return null;
  let el = document.getElementById(MOBILE_DOCK_ID);
  if (!el) {
    el = document.createElement('div');
    el.id = MOBILE_DOCK_ID;
    const nonQR = document.getElementById('nonQRFormItems');
    if (nonQR && nonQR.parentElement === sendForm) {
      sendForm.insertBefore(el, nonQR);
    } else {
      sendForm.prepend(el);
    }
  }
  return el;
}

function cleanupDocksIfEmpty() {
  const desktop = document.getElementById(DESKTOP_DOCK_ID);
  if (desktop && desktop.children.length === 0) {
    desktop.remove();
  }
  const mobile = document.getElementById(MOBILE_DOCK_ID);
  if (mobile && mobile.children.length === 0) {
    mobile.remove();
  }
  syncMobileDockState();
}

function retainSharedResources() {
  if (activeInstances === 0) {
    loadStyle(STYLE_ID, STYLE_URL);
  }
  activeInstances += 1;
}

function releaseSharedResources() {
  activeInstances = Math.max(0, activeInstances - 1);
  cleanupDocksIfEmpty();
  if (activeInstances === 0) {
    unloadStyle(STYLE_ID);
  }
}

/**
 * 创建一个双端胶囊 + 顶层浮层面板实例。
 */
export function createFloatingCapsule({
  id,
  tooltip = '查看面板',
  panelWidth = 292,
  getProfile = null,
  onOpen = null,
  renderPanel = null,
}) {
  if (!id) {
    throw new Error('[floating-capsule] 必须提供唯一的 id');
  }

  retainSharedResources();

  let opened = false;
  let destroyed = false;
  let resizing = false;
  let suppressOutsideClickTimer = null;
  let activeResizeCleanup = null;

  const sizeStorageKey = `${CSS_PREFIX}.capsule.panel.${id}.v1`;
  const savedRaw = readStoredWindowRect(sizeStorageKey);
  let preferredSize =
    savedRaw && (typeof savedRaw.width === 'number' || typeof savedRaw.height === 'number')
      ? {
          ...(typeof savedRaw.width === 'number' ? { width: savedRaw.width } : {}),
          ...(typeof savedRaw.height === 'number' ? { height: savedRaw.height } : {}),
        }
      : null;

  const hasCustomSize = () => Boolean(preferredSize && (preferredSize.width || preferredSize.height));

  const resolveProfile = () => {
    const custom = typeof getProfile === 'function' ? getProfile(isCapsuleMobileViewport()) : null;
    const fallback = isCapsuleMobileViewport() ? DEFAULT_CAPSULE_CONFIG.mobile : DEFAULT_CAPSULE_CONFIG.desktop;
    return custom && typeof custom === 'object' ? { ...fallback, ...custom } : fallback;
  };

  const makePill = () => {
    const pill = document.createElement('div');
    pill.className = `${CSS_PREFIX}-cap-pill`;
    pill.dataset.capId = id;
    pill.setAttribute('role', 'button');
    pill.tabIndex = 0;
    pill.title = tooltip;
    pill.innerHTML = `<span class="${CSS_PREFIX}-cap-dot"></span><span class="${CSS_PREFIX}-cap-text"></span>`;
    pill.addEventListener('click', e => {
      e.preventDefault();
      e.stopPropagation();
      toggle();
    });
    return pill;
  };

  const desktopDock = ensureDesktopDock();
  const desktopPill = makePill();
  desktopDock.appendChild(desktopPill);

  const mobileDock = ensureMobileDock();
  const mobilePill = mobileDock ? makePill() : null;
  if (mobileDock && mobilePill) {
    mobileDock.appendChild(mobilePill);
  }

  const panelEl = document.createElement('section');
  panelEl.className = `${CSS_PREFIX}-cap-panel`;
  panelEl.dataset.capId = id;
  panelEl.tabIndex = -1;
  panelEl.style.overscrollBehavior = 'contain';
  const supportsPopover =
    typeof panelEl.showPopover === 'function' && typeof panelEl.hidePopover === 'function';
  if (supportsPopover) {
    panelEl.setAttribute('popover', 'manual');
  }
  document.body.appendChild(panelEl);

  function setPanelVisible(visible) {
    panelEl.classList.toggle('is-open', visible);
    if (!supportsPopover) return;
    try {
      const isPopoverOpen = typeof panelEl.matches === 'function' && panelEl.matches(':popover-open');
      if (visible && !isPopoverOpen && panelEl.isConnected) {
        panelEl.showPopover();
      } else if (!visible && isPopoverOpen) {
        panelEl.hidePopover();
      }
    } catch {
      // 忽略节点未连接或环境不支持 Top Layer 状态切换时的异常
    }
  }

  const stopBubble = e => e.stopPropagation();
  panelEl.addEventListener('mousedown', stopBubble);
  panelEl.addEventListener('touchstart', stopBubble, { passive: true });
  panelEl.addEventListener('swiped-left', stopBubble);
  panelEl.addEventListener('swiped-right', stopBubble);

  function getDesktopPanelBounds() {
    const viewport = getViewportSize();
    const dockRect = desktopDock.getBoundingClientRect();
    const bottomPx =
      dockRect.height > 0 ? Math.max(108, Math.round(window.innerHeight - dockRect.top + 8)) : 108;
    const gap = 14;
    return {
      bottomPx,
      minWidth: 240,
      minHeight: 160,
      maxWidth: Math.max(240, viewport.width - gap * 2),
      maxHeight: Math.max(180, viewport.height - bottomPx - gap),
    };
  }

  function startPanelResize(event, dir) {
    if (destroyed || isCapsuleMobileViewport()) return;
    activeResizeCleanup?.(false);

    const rect = panelEl.getBoundingClientRect();
    const startSize = {
      width: Math.round(rect.width) || preferredSize?.width || panelWidth,
      height: Math.round(rect.height) || preferredSize?.height || 260,
    };
    let latestSize = { ...startSize };

    const cleanup = startPointerDragSession(event, {
      onMove: ({ dx, dy }) => {
        const bounds = getDesktopPanelBounds();
        latestSize = applyAnchoredPanelDelta(startSize, dir, dx, dy, bounds);
        if (dir.includes('w') && typeof latestSize.width === 'number') {
          panelEl.style.width = `${latestSize.width}px`;
        }
        if (dir.includes('n') && typeof latestSize.height === 'number') {
          panelEl.style.height = `${latestSize.height}px`;
          panelEl.style.maxHeight = `${bounds.maxHeight}px`;
        }
      },
      onEnd: ({ commit, moved }) => {
        panelEl.classList.remove('is-resizing');
        resizing = false;
        activeResizeCleanup = null;
        if (commit && moved) {
          const nextPref = preferredSize ? { ...preferredSize } : {};
          if (dir.includes('w') && typeof latestSize.width === 'number') nextPref.width = latestSize.width;
          if (dir.includes('n') && typeof latestSize.height === 'number') nextPref.height = latestSize.height;
          preferredSize = Object.keys(nextPref).length > 0 ? nextPref : null;
          writeStoredWindowRect(sizeStorageKey, preferredSize);
          if (suppressOutsideClickTimer !== null) window.clearTimeout(suppressOutsideClickTimer);
          suppressOutsideClickTimer = window.setTimeout(() => {
            suppressOutsideClickTimer = null;
          }, 0);
          render();
        }
      },
    });
    if (!cleanup) return;
    resizing = true;
    panelEl.classList.add('is-resizing');
    activeResizeCleanup = cleanup;
  }

  for (const dir of ['w', 'n', 'nw']) {
    const handle = document.createElement('div');
    handle.className = `${CSS_PREFIX}-cap-resize ${CSS_PREFIX}-cap-resize-${dir}`;
    handle.dataset.resizeDir = dir;
    if (dir === 'nw') handle.title = '拖动边框调整大小';
    handle.addEventListener('pointerdown', e => startPanelResize(e, dir));
    panelEl.appendChild(handle);
  }

  function resetPanelSize() {
    if (destroyed) return;
    activeResizeCleanup?.(false);
    preferredSize = null;
    clearStoredWindowRect(sizeStorageKey);
    panelEl.style.width = '';
    panelEl.style.height = '';
    render();
  }

  function positionPanel() {
    if (!opened || destroyed) return;
    if (isCapsuleMobileViewport()) {
      const viewport = getViewportSize();
      const gap = 12;
      const width = Math.max(240, Math.min(360, viewport.width - gap * 2));
      const maxHeight = Math.max(220, Math.min(520, viewport.height - 140));
      const left = Math.max(gap, Math.round((viewport.width - width) / 2));
      const top = Math.max(56, Math.round((viewport.height - maxHeight) * 0.35));
      Object.assign(panelEl.style, {
        left: `${left}px`,
        top: `${top}px`,
        right: 'auto',
        bottom: 'auto',
        width: `${width}px`,
        height: '',
        maxHeight: `${maxHeight}px`,
      });
    } else {
      const viewport = getViewportSize();
      const bounds = getDesktopPanelBounds();
      const clamped = preferredSize ? clampAnchoredPanelSize(preferredSize, bounds) : {};
      const width = typeof clamped.width === 'number' ? clamped.width : Math.min(panelWidth, bounds.maxWidth);
      const hasCustomHeight = typeof clamped.height === 'number';
      const defaultMaxHeight = Math.max(
        bounds.minHeight,
        Math.min(520, Math.floor(viewport.height * 0.7), bounds.maxHeight),
      );
      Object.assign(panelEl.style, {
        left: 'auto',
        top: 'auto',
        right: '14px',
        bottom: `${bounds.bottomPx}px`,
        width: `${width}px`,
        height: hasCustomHeight ? `${clamped.height}px` : '',
        maxHeight: `${hasCustomHeight ? bounds.maxHeight : defaultMaxHeight}px`,
      });
    }
  }

  function syncVisibility(profile) {
    const disabled = profile.defaultState === 'disabled';
    desktopPill.classList.toggle('is-hidden', disabled);
    if (mobilePill) {
      mobilePill.classList.toggle('is-hidden', disabled);
    }
    syncMobileDockState();
    if (disabled) {
      opened = false;
      setPanelVisible(false);
    }
    return disabled;
  }

  function setBadge({ label = '', state = 'idle' } = {}) {
    if (destroyed) return;
    const isActive = state === 'active';
    const isUnread = state === 'unread';
    for (const pill of [desktopPill, mobilePill]) {
      if (!pill) continue;
      pill.classList.toggle('is-active', isActive);
      pill.classList.toggle('is-unread', isUnread);
      const textEl = pill.querySelector(`.${CSS_PREFIX}-cap-text`);
      if (textEl) textEl.textContent = label;
    }
  }

  function render() {
    if (destroyed) return;
    const profile = resolveProfile();
    if (syncVisibility(profile)) return;

    if (!opened) {
      setPanelVisible(false);
      return;
    }

    if (typeof renderPanel === 'function') {
      renderPanel({
        panelEl,
        close,
        isMobile: isCapsuleMobileViewport(),
        profile,
        hasCustomSize: hasCustomSize(),
        resetSize: resetPanelSize,
      });
    }
    positionPanel();
    setPanelVisible(true);
  }

  function open() {
    if (destroyed) return;
    if (resolveProfile().defaultState === 'disabled') return;
    if (!opened) {
      opened = true;
      onOpen?.();
    }
    render();
  }

  function close() {
    if (destroyed || !opened) return;
    opened = false;
    setPanelVisible(false);
  }

  function toggle() {
    if (opened) close();
    else open();
  }

  function applySettings({ resetPanelState = false } = {}) {
    if (destroyed) return;
    const profile = resolveProfile();
    if (profile.defaultState === 'disabled') {
      opened = false;
    } else if (resetPanelState) {
      opened = profile.defaultState === 'expanded';
      if (opened) {
        onOpen?.();
      }
    }
    render();
  }

  const onOutsideInteract = e => {
    if (!opened || destroyed || resizing || suppressOutsideClickTimer !== null) return;
    if (resolveProfile().onBlur !== 'collapsed') return;

    const path = typeof e.composedPath === 'function' ? e.composedPath() : null;
    if (path) {
      if (path.includes(panelEl) || path.includes(desktopPill) || (mobilePill && path.includes(mobilePill))) {
        return;
      }
      if (
        path.some(
          n =>
            n instanceof Element &&
            (n.id === 'top-settings-holder' || n.id === 'top-bar'),
        )
      ) {
        return;
      }
    } else if (
      e.target instanceof Node &&
      (panelEl.contains(e.target) || desktopPill.contains(e.target) || mobilePill?.contains(e.target))
    ) {
      return;
    }

    if (e.target instanceof Element && e.target.closest('#top-settings-holder, #top-bar')) {
      return;
    }

    close();
  };
  document.addEventListener('pointerdown', onOutsideInteract, true);
  document.addEventListener('click', onOutsideInteract, true);

  const onResize = () => {
    if (opened) {
      positionPanel();
    }
  };
  window.addEventListener('resize', onResize);

  const mq = window.matchMedia(CAPSULE_MOBILE_QUERY);
  const onMediaChange = () => applySettings({ resetPanelState: true });
  mq.addEventListener?.('change', onMediaChange);

  applySettings({ resetPanelState: true });

  function destroy() {
    if (destroyed) return;
    destroyed = true;
    opened = false;
    setPanelVisible(false);
    activeResizeCleanup?.(false);
    if (suppressOutsideClickTimer !== null) {
      window.clearTimeout(suppressOutsideClickTimer);
      suppressOutsideClickTimer = null;
    }
    document.removeEventListener('pointerdown', onOutsideInteract, true);
    document.removeEventListener('click', onOutsideInteract, true);
    window.removeEventListener('resize', onResize);
    mq.removeEventListener?.('change', onMediaChange);
    desktopPill.remove();
    mobilePill?.remove();
    panelEl.remove();
    releaseSharedResources();
  }

  return {
    setBadge,
    isOpen: () => opened,
    open,
    close,
    toggle,
    render,
    applySettings,
    resetPanelSize,
    hasCustomSize,
    destroy,
  };
}

/**
 * 生成 PC/移动分端悬浮胶囊的声明式 settingsSchema 字段片段。
 * 支持通过 extraItems({ device, profile, save }) 在「默认形态」与「失焦时」之间插入业务字段。
 */
export function capsuleSettingsSchema({
  settings,
  saveSettings,
  onChange = null,
  extraDefaults = null,
  normalizeExtra = null,
  extraItems = null,
}) {
  const capsuleCfg = ensureCapsuleConfig(settings, { extraDefaults, normalizeExtra });
  const currentDevice = isCapsuleMobileViewport() ? 'mobile' : 'desktop';
  let editingDevice = currentDevice;

  const notifyChange = resetPanelState => {
    saveSettings?.();
    if (typeof onChange === 'function') {
      const liveDevice = isCapsuleMobileViewport() ? 'mobile' : 'desktop';
      onChange({ editingDevice, isCurrentDevice: liveDevice === editingDevice, resetPanelState });
    }
  };

  const getProfile = () => capsuleCfg[editingDevice];
  const saveExtra = (resetPanelState = false) => notifyChange(resetPanelState);

  const items = [
    {
      type: 'segmented',
      full: true,
      get: () => editingDevice,
      set: next => {
        if (next === 'desktop' || next === 'mobile') editingDevice = next;
      },
      options: () => [
        { value: 'desktop', label: 'PC 端', dot: currentDevice === 'desktop' },
        { value: 'mobile', label: '移动端', dot: currentDevice === 'mobile' },
      ],
    },
    {
      type: 'segmented',
      label: '默认形态',
      get: () => getProfile().defaultState,
      set: val => {
        getProfile().defaultState = val;
        notifyChange(true);
      },
      options: [
        { value: 'disabled', label: '不启用' },
        { value: 'collapsed', label: '收纳' },
        { value: 'expanded', label: '展开' },
      ],
    },
  ];

  if (typeof extraItems === 'function') {
    const extras = extraItems({
      getDevice: () => editingDevice,
      getProfile,
      save: saveExtra,
    });
    if (Array.isArray(extras)) items.push(...extras);
  }

  items.push({
    type: 'segmented',
    label: '失焦时',
    get: () => getProfile().onBlur,
    set: val => {
      getProfile().onBlur = val;
      notifyChange(false);
    },
    options: [
      { value: 'collapsed', label: '收纳' },
      { value: 'expanded', label: '展开' },
    ],
  });

  return items;
}
