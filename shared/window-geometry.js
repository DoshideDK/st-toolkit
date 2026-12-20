/**
 * 浮动窗口与锚定浮层纯几何计算与持久化原语（零 DOM/Vue 依赖，可直接单测）。
 *
 * 核心设计：
 * - 将用户期望几何（preferred）与当前视口夹取后的展示几何（display）彻底分离；
 * - 浏览器视口被挤压变窄时仅临时夹取展示尺寸，不覆写 preferred，拉回宽屏后自动还原；
 * - 仅将用户显式拖动/缩放改动的轴写入 preferred，避免挤压态下顺手移动窗口污染宽高。
 */

export const RESIZE_DIRECTIONS = Object.freeze(['n', 's', 'e', 'w', 'ne', 'nw', 'se', 'sw']);

function toFiniteNumber(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function clamp(value, min, max) {
  return Math.min(Math.max(value, min), max);
}

function resolveBounds(viewport, { gap = 12, minWidth = 280, minHeight = 200 } = {}) {
  const vw = Math.max(1, toFiniteNumber(viewport?.width) ?? 1024);
  const vh = Math.max(1, toFiniteNumber(viewport?.height) ?? 768);
  const safeGap = Math.max(0, toFiniteNumber(gap) ?? 12);
  const maxW = Math.max(1, vw - safeGap * 2);
  const maxH = Math.max(1, vh - safeGap * 2);
  const minW = Math.min(Math.max(1, toFiniteNumber(minWidth) ?? 280), maxW);
  const minH = Math.min(Math.max(1, toFiniteNumber(minHeight) ?? 200), maxH);
  return { vw, vh, gap: safeGap, maxW, maxH, minW, minH };
}

/**
 * 将任意窗口矩形夹取到当前视口安全范围内。
 */
export function clampWindowRect(rect, viewport, options = {}) {
  const { vw, vh, gap, maxW, maxH, minW, minH } = resolveBounds(viewport, options);
  const rawW = toFiniteNumber(rect?.width) ?? minW;
  const rawH = toFiniteNumber(rect?.height) ?? minH;
  const width = Math.round(clamp(rawW, minW, maxW));
  const height = Math.round(clamp(rawH, minH, maxH));
  const maxX = Math.max(gap, vw - gap - width);
  const maxY = Math.max(gap, vh - gap - height);
  const rawX = toFiniteNumber(rect?.x) ?? gap;
  const rawY = toFiniteNumber(rect?.y) ?? gap;
  return {
    x: Math.round(clamp(rawX, gap, maxX)),
    y: Math.round(clamp(rawY, gap, maxY)),
    width,
    height,
  };
}

/**
 * 合并用户期望几何（可为 null 或仅含部分轴）与当前默认矩形，再按视口夹取得到最终展示矩形。
 */
export function resolveWindowDisplayRect(preferredRect, defaultRect, viewport, options = {}) {
  const base = defaultRect || { x: 0, y: 0, width: 320, height: 240 };
  const pref = preferredRect && typeof preferredRect === 'object' ? preferredRect : null;
  const merged = {
    x: toFiniteNumber(pref?.x) ?? toFiniteNumber(base.x) ?? 0,
    y: toFiniteNumber(pref?.y) ?? toFiniteNumber(base.y) ?? 0,
    width: toFiniteNumber(pref?.width) ?? toFiniteNumber(base.width) ?? 320,
    height: toFiniteNumber(pref?.height) ?? toFiniteNumber(base.height) ?? 240,
  };
  return clampWindowRect(merged, viewport, options);
}

/**
 * 根据指针位移计算拖动（move）或八向缩放（n/s/e/w/ne/nw/se/sw）后的目标矩形。
 * 缩放时严格锚定对侧边，防止拖到最小尺寸或贴近视口边缘时把窗口推着滑动。
 */
export function applyWindowPointerDelta(startRect, mode, dx, dy, viewport, options = {}) {
  const { vw, vh, gap, maxW, maxH, minW, minH } = resolveBounds(viewport, options);
  const start = clampWindowRect(startRect, viewport, options);
  const deltaX = toFiniteNumber(dx) ?? 0;
  const deltaY = toFiniteNumber(dy) ?? 0;

  if (mode === 'move') {
    return clampWindowRect(
      {
        x: start.x + deltaX,
        y: start.y + deltaY,
        width: start.width,
        height: start.height,
      },
      viewport,
      options,
    );
  }

  const dir = typeof mode === 'string' ? mode : '';
  let x = start.x;
  let y = start.y;
  let width = start.width;
  let height = start.height;

  if (dir.includes('e')) {
    const maxAvailW = Math.max(minW, Math.min(maxW, vw - gap - x));
    width = clamp(start.width + deltaX, minW, maxAvailW);
  } else if (dir.includes('w')) {
    const right = start.x + start.width;
    const minLeft = Math.max(gap, right - maxW);
    const maxLeft = Math.max(minLeft, right - minW);
    x = clamp(start.x + deltaX, minLeft, maxLeft);
    width = right - x;
  }

  if (dir.includes('s')) {
    const maxAvailH = Math.max(minH, Math.min(maxH, vh - gap - y));
    height = clamp(start.height + deltaY, minH, maxAvailH);
  } else if (dir.includes('n')) {
    const bottom = start.y + start.height;
    const minTop = Math.max(gap, bottom - maxH);
    const maxTop = Math.max(minTop, bottom - minH);
    y = clamp(start.y + deltaY, minTop, maxTop);
    height = bottom - y;
  }

  return {
    x: Math.round(x),
    y: Math.round(y),
    width: Math.round(width),
    height: Math.round(height),
  };
}

/**
 * 仅将本次交互实际修改的维度合并进 preferred，避免窄屏临时夹取污染未改动轴。
 */
export function mergePreferredRect(prevPreferred, nextDisplay, mode) {
  const prev = normalizeStoredRect(prevPreferred) || {};
  const next = { ...prev };
  const dir = typeof mode === 'string' ? mode : '';

  if (dir === 'move') {
    next.x = Math.round(nextDisplay.x);
    next.y = Math.round(nextDisplay.y);
  } else {
    if (dir.includes('e') || dir.includes('w')) {
      next.x = Math.round(nextDisplay.x);
      next.width = Math.round(nextDisplay.width);
    }
    if (dir.includes('n') || dir.includes('s')) {
      next.y = Math.round(nextDisplay.y);
      next.height = Math.round(nextDisplay.height);
    }
  }

  return normalizeStoredRect(next);
}

/**
 * 清洗并规范化持久化的窗口几何对象（兼容旧版全量 {x,y,width,height} 与新版按轴部分字段）。
 */
export function normalizeStoredRect(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const out = {};
  const x = toFiniteNumber(raw.x);
  const y = toFiniteNumber(raw.y);
  const width = toFiniteNumber(raw.width);
  const height = toFiniteNumber(raw.height);
  if (x !== null) out.x = Math.round(x);
  if (y !== null) out.y = Math.round(y);
  if (width !== null && width > 0) out.width = Math.round(width);
  if (height !== null && height > 0) out.height = Math.round(height);
  return Object.keys(out).length > 0 ? out : null;
}

export function readStoredWindowRect(storageKey, storage = null) {
  if (!storageKey) return null;
  const store = storage || (typeof window !== 'undefined' ? window.localStorage : null);
  if (!store) return null;
  try {
    const raw = store.getItem(storageKey);
    if (!raw) return null;
    return normalizeStoredRect(JSON.parse(raw));
  } catch {
    return null;
  }
}

export function writeStoredWindowRect(storageKey, rect, storage = null) {
  if (!storageKey) return;
  const store = storage || (typeof window !== 'undefined' ? window.localStorage : null);
  if (!store) return;
  const normalized = normalizeStoredRect(rect);
  try {
    if (!normalized) {
      store.removeItem(storageKey);
    } else {
      store.setItem(storageKey, JSON.stringify(normalized));
    }
  } catch {
    // ignore storage quota/privacy errors
  }
}

export function clearStoredWindowRect(storageKey, storage = null) {
  if (!storageKey) return;
  const store = storage || (typeof window !== 'undefined' ? window.localStorage : null);
  if (!store) return;
  try {
    store.removeItem(storageKey);
  } catch {
    // ignore
  }
}

/**
 * 右下角锚定浮层面板（悬浮胶囊展开窗）纯尺寸计算与边界夹取。
 * 向左（w）拉宽、向上（n）拉高、向左上（nw）同时调整宽高。
 */
export function clampAnchoredPanelSize(size, bounds = {}) {
  const maxWidth = Math.max(1, toFiniteNumber(bounds.maxWidth) ?? 640);
  const maxHeight = Math.max(1, toFiniteNumber(bounds.maxHeight) ?? 640);
  const minWidth = Math.min(Math.max(1, toFiniteNumber(bounds.minWidth) ?? 240), maxWidth);
  const minHeight = Math.min(Math.max(1, toFiniteNumber(bounds.minHeight) ?? 180), maxHeight);
  const out = {};
  const w = toFiniteNumber(size?.width);
  const h = toFiniteNumber(size?.height);
  if (w !== null && w > 0) out.width = Math.round(clamp(w, minWidth, maxWidth));
  if (h !== null && h > 0) out.height = Math.round(clamp(h, minHeight, maxHeight));
  return out;
}

export function applyAnchoredPanelDelta(startSize, dir, dx, dy, bounds = {}) {
  const mode = typeof dir === 'string' ? dir : '';
  const deltaX = toFiniteNumber(dx) ?? 0;
  const deltaY = toFiniteNumber(dy) ?? 0;
  const next = { ...startSize };
  if (mode.includes('w')) {
    next.width = (toFiniteNumber(startSize?.width) ?? 292) - deltaX;
  }
  if (mode.includes('n')) {
    next.height = (toFiniteNumber(startSize?.height) ?? 320) - deltaY;
  }
  return clampAnchoredPanelSize(next, bounds);
}

/**
 * 统一的指针拖拽会话原语：封装 2px 防抖阈值、全局 pointermove/up/cancel 监听与安全的 PointerCapture。
 * 返回 cleanup(commit) 函数供组件卸载或重置时安全中止。
 */
export function startPointerDragSession(event, { onMove, onEnd } = {}) {
  if (!event || !event.isPrimary || event.button !== 0) return null;
  event.preventDefault();
  event.stopPropagation();

  const pointerId = event.pointerId;
  const handle = event.currentTarget;
  const startX = event.clientX;
  const startY = event.clientY;
  let moved = false;
  let finished = false;

  const handleMove = move => {
    if (finished || move.pointerId !== pointerId) return;
    move.preventDefault();
    const dx = move.clientX - startX;
    const dy = move.clientY - startY;
    if (!moved && Math.abs(dx) < 2 && Math.abs(dy) < 2) return;
    moved = true;
    onMove?.({ dx, dy, event: move });
  };

  const cleanup = (commit = true) => {
    if (finished) return;
    finished = true;
    document.removeEventListener('pointermove', handleMove);
    document.removeEventListener('pointerup', handleEnd);
    document.removeEventListener('pointercancel', handleEnd);
    try {
      if (handle?.hasPointerCapture?.(pointerId)) {
        handle.releasePointerCapture(pointerId);
      }
    } catch {
      // 合成事件或指针已释放时静默忽略 NotFoundError
    }
    onEnd?.({ commit, moved });
  };

  const handleEnd = () => cleanup(true);

  document.addEventListener('pointermove', handleMove);
  document.addEventListener('pointerup', handleEnd);
  document.addEventListener('pointercancel', handleEnd);
  try {
    handle?.setPointerCapture?.(pointerId);
  } catch {
    // 合成事件或不支持指针捕获时退化为 document 级监听
  }

  return cleanup;
}

