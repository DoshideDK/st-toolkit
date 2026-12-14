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

export const CAPSULE_MOBILE_QUERY = '(max-width: 1000px)';

const STYLE_ID = 'shared:floating-capsule';
const STYLE_URL = new URL('./floating-capsule.css', import.meta.url).href;
const DESKTOP_DOCK_ID = `${CSS_PREFIX}_capsule_dock_desktop`;
const MOBILE_DOCK_ID = `${CSS_PREFIX}_capsule_dock_mobile`;
const MOBILE_ACTIVE_FORM_CLASS = `${CSS_PREFIX}-has-mobile-capsule`;
const MOBILE_CAP_WIDTH_VAR = `--${CSS_PREFIX}-mobile-cap-w`;

let activeInstances = 0;
let mobileDockResizeObserver = null;
let mobileDockMeasureRaf = null;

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

function clearMobileDockMeasureRaf() {
  if (mobileDockMeasureRaf !== null && typeof window !== 'undefined') {
    window.cancelAnimationFrame?.(mobileDockMeasureRaf);
    mobileDockMeasureRaf = null;
  }
}

function disconnectMobileDockObserver() {
  clearMobileDockMeasureRaf();
  if (mobileDockResizeObserver) {
    mobileDockResizeObserver.disconnect();
    mobileDockResizeObserver = null;
  }
}

function updateMobileDockWidthVar(sendForm, mobileDock) {
  if (!sendForm || !mobileDock) return;
  if (!mobileDock.classList.contains('is-active')) {
    sendForm.style.removeProperty(MOBILE_CAP_WIDTH_VAR);
    return;
  }
  const computedDisplay = typeof window !== 'undefined' ? window.getComputedStyle?.(mobileDock)?.display : '';
  if (computedDisplay && computedDisplay !== 'inline-flex' && computedDisplay !== 'flex') {
    return;
  }
  const dockWidth = mobileDock.getBoundingClientRect?.().width || 0;
  if (!(dockWidth > 0)) return;
  const formWidth = sendForm.getBoundingClientRect?.().width || 0;
  const maxAllowed = formWidth > 0 ? Math.floor(formWidth * 0.6) : Math.ceil(dockWidth) + 2;
  const clamped = Math.max(0, Math.min(Math.ceil(dockWidth) + 2, maxAllowed));
  sendForm.style.setProperty(MOBILE_CAP_WIDTH_VAR, `${clamped}px`);
}

function syncMobileDockState() {
  if (typeof document === 'undefined') return;
  const sendForm = document.getElementById('send_form');
  const mobileDock = document.getElementById(MOBILE_DOCK_ID);
  const hasVisible = Boolean(mobileDock?.querySelector(`.${CSS_PREFIX}-cap-pill:not(.is-hidden)`));
  if (mobileDock) {
    mobileDock.classList.toggle('is-active', hasVisible);
  }
  if (!sendForm) return;
  sendForm.classList.toggle(MOBILE_ACTIVE_FORM_CLASS, hasVisible);
  if (!hasVisible) {
    clearMobileDockMeasureRaf();
    sendForm.style.removeProperty(MOBILE_CAP_WIDTH_VAR);
    return;
  }
  updateMobileDockWidthVar(sendForm, mobileDock);
  if (typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function') {
    clearMobileDockMeasureRaf();
    mobileDockMeasureRaf = window.requestAnimationFrame(() => {
      mobileDockMeasureRaf = null;
      const liveForm = document.getElementById('send_form');
      const liveDock = document.getElementById(MOBILE_DOCK_ID);
      if (liveForm && liveDock) updateMobileDockWidthVar(liveForm, liveDock);
    });
  }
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
  if (!mobileDockResizeObserver && typeof ResizeObserver === 'function') {
    mobileDockResizeObserver = new ResizeObserver(() => {
      const liveForm = document.getElementById('send_form');
      const liveDock = document.getElementById(MOBILE_DOCK_ID);
      if (liveForm && liveDock) updateMobileDockWidthVar(liveForm, liveDock);
    });
    mobileDockResizeObserver.observe(el);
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
    disconnectMobileDockObserver();
    mobile.remove();
  }
  syncMobileDockState();
}

function retainSharedResources() {
  if (activeInstances === 0) {
    const link = loadStyle(STYLE_ID, STYLE_URL);
    link?.addEventListener?.('load', () => syncMobileDockState(), { once: true });
  }
  activeInstances += 1;
}

function releaseSharedResources() {
  activeInstances = Math.max(0, activeInstances - 1);
  cleanupDocksIfEmpty();
  if (activeInstances === 0) {
    disconnectMobileDockObserver();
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
  let lastOpenAt = 0;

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
  document.body.appendChild(panelEl);

  const stopBubble = e => e.stopPropagation();
  panelEl.addEventListener('mousedown', stopBubble);
  panelEl.addEventListener('touchstart', stopBubble, { passive: true });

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
        maxHeight: `${maxHeight}px`,
      });
    } else {
      const dockRect = desktopDock.getBoundingClientRect();
      const bottomPx =
        dockRect.height > 0 ? Math.max(108, Math.round(window.innerHeight - dockRect.top + 8)) : 108;
      Object.assign(panelEl.style, {
        left: 'auto',
        top: 'auto',
        right: '14px',
        bottom: `${bottomPx}px`,
        width: `${panelWidth}px`,
        maxHeight: 'min(70vh, 520px)',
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
      panelEl.classList.remove('is-open');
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
    syncMobileDockState();
  }

  function render() {
    if (destroyed) return;
    const profile = resolveProfile();
    if (syncVisibility(profile)) return;

    if (!opened) {
      panelEl.classList.remove('is-open');
      return;
    }

    if (typeof renderPanel === 'function') {
      renderPanel({
        panelEl,
        close,
        isMobile: isCapsuleMobileViewport(),
        profile,
      });
    }
    panelEl.classList.add('is-open');
    positionPanel();
  }

  function open() {
    if (destroyed) return;
    if (resolveProfile().defaultState === 'disabled') return;
    if (!opened) {
      opened = true;
      lastOpenAt = Date.now();
      onOpen?.();
    }
    render();
  }

  function close() {
    if (destroyed || !opened) return;
    opened = false;
    panelEl.classList.remove('is-open');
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
        lastOpenAt = Date.now();
        onOpen?.();
      }
    }
    render();
  }

  const onOutsideClick = e => {
    if (!opened || destroyed) return;
    if (Date.now() - lastOpenAt < 180) return;
    if (resolveProfile().onBlur !== 'collapsed') return;

    const path = typeof e.composedPath === 'function' ? e.composedPath() : null;
    if (path) {
      if (path.includes(panelEl) || path.includes(desktopPill) || (mobilePill && path.includes(mobilePill))) {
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
  document.addEventListener('click', onOutsideClick, false);

  const onResize = () => {
    syncMobileDockState();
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
    document.removeEventListener('click', onOutsideClick, false);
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
