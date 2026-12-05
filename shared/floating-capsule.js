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
  title = '',
  version = '',
  tooltip = '查看面板',
  panelWidth = 292,
  getProfile = null,
  onOpen = null,
  renderPanel = null,
  onPanelClick = null,
}) {
  if (!id) {
    throw new Error('[floating-capsule] 必须提供唯一的 id');
  }

  retainSharedResources();

  let opened = false;
  let destroyed = false;
  let lastOpenAt = 0;
  let heightAnimTimer = null;

  function clearHeightAnimation() {
    if (heightAnimTimer !== null) {
      window.clearTimeout(heightAnimTimer);
      heightAnimTimer = null;
    }
    panelEl.style.height = '';
    panelEl.style.transition = '';
  }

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
  panelEl.innerHTML = `
    <div class="${CSS_PREFIX}-cap-panel-head">
      <span class="${CSS_PREFIX}-cap-panel-title-wrap">
        <span class="${CSS_PREFIX}-cap-panel-title"></span>
        <span class="${CSS_PREFIX}-cap-panel-ver"></span>
      </span>
      <span class="${CSS_PREFIX}-cap-panel-actions">
        <span class="${CSS_PREFIX}-cap-panel-extra-actions"></span>
        <button type="button" class="${CSS_PREFIX}-cap-panel-close" title="收起">
          <i class="fa-solid fa-xmark"></i>
        </button>
      </span>
    </div>
    <div class="${CSS_PREFIX}-cap-panel-body"></div>
  `;
  document.body.appendChild(panelEl);

  const titleEl = panelEl.querySelector(`.${CSS_PREFIX}-cap-panel-title`);
  const verEl = panelEl.querySelector(`.${CSS_PREFIX}-cap-panel-ver`);
  const actionsEl = panelEl.querySelector(`.${CSS_PREFIX}-cap-panel-extra-actions`);
  const closeBtn = panelEl.querySelector(`.${CSS_PREFIX}-cap-panel-close`);
  const bodyEl = panelEl.querySelector(`.${CSS_PREFIX}-cap-panel-body`);

  titleEl.textContent = title;
  if (version) {
    verEl.textContent = `v${version}`;
  } else {
    verEl.style.display = 'none';
  }

  const stopBubble = e => e.stopPropagation();
  panelEl.addEventListener('mousedown', stopBubble);
  panelEl.addEventListener('touchstart', stopBubble, { passive: true });

  closeBtn.addEventListener('click', e => {
    e.preventDefault();
    e.stopPropagation();
    close();
  });

  if (typeof onPanelClick === 'function') {
    panelEl.addEventListener('click', e => {
      onPanelClick(e, { panelEl, bodyEl, actionsEl, close });
    });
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
  }

  function render() {
    if (destroyed) return;
    const profile = resolveProfile();
    if (syncVisibility(profile)) {
      clearHeightAnimation();
      return;
    }

    if (!opened) {
      clearHeightAnimation();
      panelEl.classList.remove('is-open');
      return;
    }

    const wasVisible = panelEl.classList.contains('is-open');
    const prevHeight = wasVisible ? panelEl.getBoundingClientRect().height : 0;
    const prevScrollTop = wasVisible ? bodyEl.scrollTop : 0;

    if (typeof renderPanel === 'function') {
      renderPanel({
        titleEl,
        actionsEl,
        bodyEl,
        panelEl,
        isMobile: isCapsuleMobileViewport(),
        profile,
      });
    }
    panelEl.classList.add('is-open');
    positionPanel();

    if (wasVisible) {
      bodyEl.scrollTop = prevScrollTop;
    }

    const reduceMotion =
      typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    if (wasVisible && prevHeight > 0 && !reduceMotion) {
      if (heightAnimTimer !== null) {
        window.clearTimeout(heightAnimTimer);
        heightAnimTimer = null;
      }
      panelEl.style.transition = 'none';
      panelEl.style.height = '';
      const nextHeight = panelEl.getBoundingClientRect().height;
      if (nextHeight > 0 && Math.abs(nextHeight - prevHeight) >= 2) {
        panelEl.style.height = `${prevHeight}px`;
        void panelEl.offsetHeight;
        panelEl.style.transition = 'height 180ms cubic-bezier(0.22, 1, 0.36, 1)';
        panelEl.style.height = `${nextHeight}px`;
        heightAnimTimer = window.setTimeout(() => {
          heightAnimTimer = null;
          if (destroyed) return;
          panelEl.style.height = '';
          panelEl.style.transition = '';
        }, 200);
      } else {
        panelEl.style.transition = '';
      }
    }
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
    clearHeightAnimation();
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
    if (opened) {
      clearHeightAnimation();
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
    clearHeightAnimation();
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
 * 在模块 renderSettings 中渲染统一的 PC/移动分端胶囊配置表单。
 * 支持通过 renderExtra(extraHost, { device, profile, save }) 插入业务自定义行。
 */
export function renderCapsuleSettings(
  container,
  { settings, saveSettings, onChange = null, extraDefaults = null, normalizeExtra = null, renderExtra = null },
) {
  const P = CSS_PREFIX;
  const capsuleCfg = ensureCapsuleConfig(settings, { extraDefaults, normalizeExtra });
  const currentDevice = isCapsuleMobileViewport() ? 'mobile' : 'desktop';
  let editingDevice = currentDevice;

  const renderForm = () => {
    const profile = capsuleCfg[editingDevice];
    const segBtn = (group, value, label, currentVal) =>
      `<button type="button" class="${P}-seg-btn${currentVal === value ? ' is-active' : ''}" data-cap-group="${group}" data-cap-val="${value}">${label}</button>`;

    container.innerHTML = `
      <div class="${P}-form">
        <div class="${P}-seg is-full" role="tablist" aria-label="胶囊端切换">
          <button type="button" class="${P}-seg-btn${editingDevice === 'desktop' ? ' is-active' : ''}" data-cap-tab="desktop">
            ${currentDevice === 'desktop' ? `<span class="${P}-seg-dot" title="当前设备"></span>` : ''}
            <span>PC 端</span>
          </button>
          <button type="button" class="${P}-seg-btn${editingDevice === 'mobile' ? ' is-active' : ''}" data-cap-tab="mobile">
            ${currentDevice === 'mobile' ? `<span class="${P}-seg-dot" title="当前设备"></span>` : ''}
            <span>移动端</span>
          </button>
        </div>
        <div class="${P}-inline-row">
          <span class="${P}-inline-label">默认形态</span>
          <div class="${P}-seg">
            ${segBtn('defaultState', 'disabled', '不启用', profile.defaultState)}
            ${segBtn('defaultState', 'collapsed', '收纳', profile.defaultState)}
            ${segBtn('defaultState', 'expanded', '展开', profile.defaultState)}
          </div>
        </div>
        <div class="${P}-cap-extra-slot"></div>
        <div class="${P}-inline-row">
          <span class="${P}-inline-label">失焦时</span>
          <div class="${P}-seg">
            ${segBtn('onBlur', 'collapsed', '收纳', profile.onBlur)}
            ${segBtn('onBlur', 'expanded', '展开', profile.onBlur)}
          </div>
        </div>
      </div>
    `;

    const notifyChange = resetPanelState => {
      saveSettings?.();
      if (typeof onChange === 'function') {
        const liveDevice = isCapsuleMobileViewport() ? 'mobile' : 'desktop';
        onChange({ editingDevice, isCurrentDevice: liveDevice === editingDevice, resetPanelState });
      }
    };

    const extraSlot = container.querySelector(`.${P}-cap-extra-slot`);
    if (typeof renderExtra === 'function' && extraSlot) {
      renderExtra(extraSlot, {
        device: editingDevice,
        profile,
        save: (resetPanelState = false) => notifyChange(resetPanelState),
      });
      if (!extraSlot.childElementCount) {
        extraSlot.remove();
      }
    } else if (extraSlot) {
      extraSlot.remove();
    }

    container.querySelectorAll('[data-cap-tab]').forEach(btn => {
      btn.addEventListener('click', e => {
        e.stopPropagation();
        const next = btn.getAttribute('data-cap-tab');
        if (next === 'desktop' || next === 'mobile') {
          editingDevice = next;
          renderForm();
        }
      });
    });

    container.querySelectorAll('[data-cap-group]').forEach(btn => {
      btn.addEventListener('click', e => {
        e.stopPropagation();
        const group = btn.getAttribute('data-cap-group');
        const val = btn.getAttribute('data-cap-val');
        if (!group || !val) return;
        capsuleCfg[editingDevice][group] = val;
        renderForm();
        notifyChange(group === 'defaultState');
      });
    });
  };

  renderForm();
}
