/**
 * 声明式 SillyTavern 宿主入口槽位与快捷键管理器。
 *
 * 支持槽位：
 * - 'wand'    ：扩展魔棒菜单 (#extensionsMenu)
 * - 'qr'      ：快捷回复栏 (#qr--bar)，全仓共享单个 MutationObserver 与 #qr--isCombined 监听
 * - 'options' ：左下角选项菜单 (#options .options-content)
 *
 * 支持快捷键：
 * - combo 格式如 'Mod+Shift+F'（Mod 匹配 Ctrl / Cmd）
 */

import { CSS_PREFIX } from '../core/meta.js';

const QR_FALLBACK_BAR_CLASS = `${CSS_PREFIX}-qr-bar`;
const QR_WRAPPER_CLASS = `${CSS_PREFIX}-qr-buttons`;
const QR_EVENT_NS = `${CSS_PREFIX}_shared_qr_combined`;

/** @type {Map<string, { id: string, label: string, title: string, el: HTMLElement, st: any }>} */
const activeQrEntries = new Map();
let qrObserver = null;
let qrCombinedBound = false;
let qrWrapperEl = null;

function isCombinedMode(st) {
  try {
    return Boolean(st?.getContext?.()?.extensionSettings?.quickReplyV2?.isCombined);
  } catch {
    return false;
  }
}

function findOrCreateQrBar(sendForm) {
  let bars = Array.from(sendForm.querySelectorAll('div[id="qr--bar"]'));
  if (bars.length > 1) {
    for (const bar of bars) {
      if (bar.classList.contains(QR_FALLBACK_BAR_CLASS)) bar.remove();
    }
    bars = Array.from(sendForm.querySelectorAll('div[id="qr--bar"]'));
  }
  if (bars.length > 0) return bars[0];
  const fallback = document.createElement('div');
  fallback.id = 'qr--bar';
  fallback.className = `${QR_FALLBACK_BAR_CLASS} flex-container flexGap5`;
  sendForm.prepend(fallback);
  return fallback;
}

function cleanupFallbackQrBarIfEmpty() {
  const fallback = document.querySelector(`#send_form > div.${QR_FALLBACK_BAR_CLASS}`);
  if (fallback && fallback.children.length === 0) fallback.remove();
}

function syncAllQrEntries() {
  if (activeQrEntries.size === 0) {
    if (qrWrapperEl?.parentElement) qrWrapperEl.remove();
    cleanupFallbackQrBarIfEmpty();
    return;
  }
  const sendForm = document.getElementById('send_form');
  if (!sendForm) return;

  if (!qrWrapperEl) {
    qrWrapperEl = document.createElement('div');
    qrWrapperEl.className = `qr--buttons ${QR_WRAPPER_CLASS}`;
  }

  const qrBar = findOrCreateQrBar(sendForm);
  const firstEntry = activeQrEntries.values().next().value;
  const combined = isCombinedMode(firstEntry?.st);

  let targetGroup = qrWrapperEl;
  if (combined) {
    const existingGroup = Array.from(qrBar.children).find(
      el => el.classList.contains('qr--buttons') && !el.classList.contains(QR_WRAPPER_CLASS),
    );
    if (existingGroup) {
      targetGroup = existingGroup;
      if (qrWrapperEl.parentElement) qrWrapperEl.remove();
    } else if (qrWrapperEl.parentElement !== qrBar) {
      qrBar.appendChild(qrWrapperEl);
    }
  } else if (qrWrapperEl.parentElement !== qrBar) {
    qrBar.appendChild(qrWrapperEl);
  }

  for (const item of activeQrEntries.values()) {
    if (item.el.parentElement !== targetGroup) {
      targetGroup.appendChild(item.el);
    }
  }
}

function ensureQrObserver() {
  if (typeof document === 'undefined') return;
  if (!qrCombinedBound && typeof globalThis.$ === 'function') {
    qrCombinedBound = true;
    globalThis.$(document)
      .off(`change.${QR_EVENT_NS}`, '#qr--isCombined')
      .on(`change.${QR_EVENT_NS}`, '#qr--isCombined', () => syncAllQrEntries());
  }
  if (!qrObserver && typeof MutationObserver === 'function') {
    const sendForm = document.getElementById('send_form');
    if (sendForm) {
      qrObserver = new MutationObserver(() => {
        if (activeQrEntries.size > 0) syncAllQrEntries();
      });
      qrObserver.observe(sendForm, { childList: true, subtree: true });
    }
  }
}

function teardownQrObserverIfIdle() {
  if (activeQrEntries.size > 0) return;
  if (qrObserver) {
    qrObserver.disconnect();
    qrObserver = null;
  }
  if (qrCombinedBound && typeof globalThis.$ === 'function') {
    globalThis.$(document).off(`change.${QR_EVENT_NS}`, '#qr--isCombined');
    qrCombinedBound = false;
  }
  if (qrWrapperEl?.parentElement) qrWrapperEl.remove();
  cleanupFallbackQrBarIfEmpty();
}

function mountQrItem({ id, label, title, onClick, st }) {
  if (typeof document === 'undefined') return () => {};
  const existing = document.getElementById(id);
  if (existing) existing.remove();

  const btn = document.createElement('div');
  btn.id = id;
  btn.className = 'qr--button menu_button interactable';
  btn.title = title || label;
  const labelEl = document.createElement('div');
  labelEl.className = 'qr--button-label';
  labelEl.textContent = label;
  btn.appendChild(labelEl);
  btn.addEventListener('click', event => {
    event.preventDefault();
    event.stopPropagation();
    onClick();
  });

  activeQrEntries.set(id, { id, label, title: title || label, el: btn, st });
  ensureQrObserver();
  syncAllQrEntries();

  return () => {
    activeQrEntries.delete(id);
    if (btn.parentElement) btn.remove();
    syncAllQrEntries();
    teardownQrObserverIfIdle();
  };
}

function hideElement(el) {
  if (!el) return;
  if (typeof globalThis.$ === 'function') {
    const $el = globalThis.$(el);
    if (typeof $el.fadeOut === 'function' && el.id === 'extensionsMenu') {
      $el.fadeOut(150);
      return;
    }
    if (typeof $el.hide === 'function') {
      $el.hide();
      return;
    }
  }
  el.style.display = 'none';
}

function mountWandItem({ id, label, title, icon, extraClass, onClick }) {
  if (typeof document === 'undefined') return null;
  const menu = document.getElementById('extensionsMenu');
  if (!menu) return null;
  document.getElementById(id)?.remove();

  const item = document.createElement('div');
  item.id = id;
  item.className = `list-group-item flex-container flexGap5 interactable${extraClass ? ` ${extraClass}` : ''}`;
  item.title = title || label;

  if (icon) {
    const iconEl = document.createElement('i');
    iconEl.className = icon.includes(' ') ? icon : `fa-solid ${icon}`;
    item.appendChild(iconEl);
  }
  const span = document.createElement('span');
  span.textContent = label;
  item.appendChild(span);

  item.addEventListener('click', () => {
    hideElement(menu);
    onClick();
  });
  menu.appendChild(item);

  return () => {
    item.remove();
  };
}

function mountOptionsItem({ id, label, title, icon, after, extraClass, onClick }) {
  if (typeof document === 'undefined') return null;
  const content = document.querySelector('#options .options-content');
  const anchor = after ? document.querySelector(after) : null;
  if (!content && !anchor) return null;
  document.getElementById(id)?.remove();

  const item = document.createElement('a');
  item.id = id;
  item.className = `interactable${extraClass ? ` ${extraClass}` : ''}`;
  item.tabIndex = 0;
  if (title) item.title = title;

  if (icon) {
    const iconEl = document.createElement('i');
    const cls = icon.includes(' ') ? icon : `fa-solid ${icon}`;
    iconEl.className = cls.includes('fa-lg') ? cls : `fa-lg ${cls}`;
    item.appendChild(iconEl);
  }
  const span = document.createElement('span');
  span.textContent = label;
  item.appendChild(span);

  item.addEventListener('click', event => {
    event.preventDefault();
    hideElement(document.getElementById('options'));
    onClick();
  });

  if (anchor && anchor.parentElement) {
    anchor.after(item);
  } else if (content) {
    content.appendChild(item);
  }

  return () => {
    item.remove();
  };
}

function expandEntries(entries = []) {
  const expanded = [];
  for (const entry of entries) {
    if (!entry) continue;
    const slots = Array.isArray(entry.slots) ? entry.slots : entry.slot ? [entry.slot] : [];
    for (const slot of slots) {
      expanded.push({ ...entry, slot });
    }
  }
  return expanded;
}

function parseShortcutCombo(combo) {
  const parts = String(combo || '')
    .split('+')
    .map(p => p.trim())
    .filter(Boolean);
  const spec = { mod: false, ctrl: false, meta: false, shift: false, alt: false, key: '' };
  for (const part of parts) {
    const lower = part.toLowerCase();
    if (lower === 'mod') spec.mod = true;
    else if (lower === 'ctrl' || lower === 'control') spec.ctrl = true;
    else if (lower === 'meta' || lower === 'cmd' || lower === 'command') spec.meta = true;
    else if (lower === 'shift') spec.shift = true;
    else if (lower === 'alt' || lower === 'option') spec.alt = true;
    else spec.key = lower;
  }
  return spec;
}

function matchShortcut(event, spec) {
  if (!spec.key || event.isComposing) return false;
  if (spec.mod) {
    if (!(event.ctrlKey || event.metaKey)) return false;
  } else {
    if (Boolean(event.ctrlKey) !== spec.ctrl) return false;
    if (Boolean(event.metaKey) !== spec.meta) return false;
  }
  if (Boolean(event.shiftKey) !== spec.shift) return false;
  if (Boolean(event.altKey) !== spec.alt) return false;
  return String(event.key || '').toLowerCase() === spec.key;
}

/**
 * 为单个模块挂载声明式入口与全局快捷键，返回 { sync, dispose }。
 */
export function mountModuleEntries(modId, def, ctx) {
  const items = expandEntries(def?.entries || []);
  const shortcuts = Array.isArray(def?.shortcuts) ? def.shortcuts : [];
  const mountedCleanups = new Map();
  let disposed = false;

  const resolveEntryId = (entry, idx) =>
    entry.id || `${CSS_PREFIX}_${modId.replace(/[^a-z0-9]/gi, '_')}_${entry.slot}_${idx}`;

  const sync = () => {
    if (disposed) return;
    items.forEach((entry, idx) => {
      const key = `${entry.slot}:${idx}`;
      const visible = typeof entry.when === 'function' ? Boolean(entry.when(ctx.settings, ctx)) : true;
      const existingCleanup = mountedCleanups.get(key);

      if (visible && !existingCleanup) {
        const id = resolveEntryId(entry, idx);
        const onClick = () => entry.onClick?.(ctx);
        let cleanup = null;
        if (entry.slot === 'qr') {
          cleanup = mountQrItem({ id, label: entry.label, title: entry.title, onClick, st: ctx.st });
        } else if (entry.slot === 'wand') {
          cleanup = mountWandItem({
            id,
            label: entry.label,
            title: entry.title,
            icon: entry.icon,
            extraClass: entry.extraClass,
            onClick,
          });
        } else if (entry.slot === 'options') {
          cleanup = mountOptionsItem({
            id,
            label: entry.label,
            title: entry.title,
            icon: entry.icon,
            after: entry.after,
            extraClass: entry.extraClass,
            onClick,
          });
        }
        if (cleanup) mountedCleanups.set(key, cleanup);
      } else if (!visible && existingCleanup) {
        existingCleanup();
        mountedCleanups.delete(key);
      }
    });
  };

  sync();

  const shortcutCleanups = [];
  if (typeof window !== 'undefined' && shortcuts.length > 0) {
    for (const sc of shortcuts) {
      if (!sc?.combo || typeof sc.onTrigger !== 'function') continue;
      const spec = parseShortcutCombo(sc.combo);
      const handler = event => {
        if (disposed) return;
        if (typeof sc.when === 'function' && !sc.when(ctx.settings, ctx)) return;
        if (!matchShortcut(event, spec)) return;
        event.preventDefault();
        event.stopImmediatePropagation();
        sc.onTrigger(ctx, event);
      };
      window.addEventListener('keydown', handler, true);
      shortcutCleanups.push(() => window.removeEventListener('keydown', handler, true));
    }
  }

  return {
    sync,
    dispose() {
      if (disposed) return;
      disposed = true;
      for (const cleanup of mountedCleanups.values()) {
        try {
          cleanup();
        } catch {
          // ignore
        }
      }
      mountedCleanups.clear();
      for (const cleanup of shortcutCleanups) {
        try {
          cleanup();
        } catch {
          // ignore
        }
      }
      shortcutCleanups.length = 0;
    },
  };
}
