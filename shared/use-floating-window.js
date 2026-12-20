/**
 * 跨模块通用浮动窗口几何组合式函数（拖动 + 八向缩放 + 视口无损夹取 + 持久化与恢复默认）。
 */
import { computed, onBeforeUnmount, reactive, ref, watch } from 'vue';
import { useWindowSize } from '@vueuse/core';
import {
  applyWindowPointerDelta,
  clearStoredWindowRect,
  mergePreferredRect,
  readStoredWindowRect,
  resolveWindowDisplayRect,
  startPointerDragSession,
  writeStoredWindowRect,
} from './window-geometry.js';

export function useFloatingWindow({
  storageKey = '',
  openRef = null,
  enabledRef = null,
  defaultRect,
  gap = 12,
  minWidth = 320,
  minHeight = 240,
} = {}) {
  const { width: viewportWidth, height: viewportHeight } = useWindowSize();
  const draggingWindow = ref(false);
  const preferredRect = ref(readStoredWindowRect(storageKey));

  function getViewport() {
    return {
      width: viewportWidth.value || 1024,
      height: viewportHeight.value || 768,
    };
  }

  function getBounds() {
    return { gap, minWidth, minHeight };
  }

  function computeDisplayRect() {
    const vp = getViewport();
    const base = typeof defaultRect === 'function' ? defaultRect(vp) : defaultRect;
    return resolveWindowDisplayRect(preferredRect.value, base, vp, getBounds());
  }

  const winRect = reactive(computeDisplayRect());
  const hasCustomRect = computed(() => Boolean(preferredRect.value));

  function syncRect() {
    Object.assign(winRect, computeDisplayRect());
  }

  function resetRect() {
    activePointerCleanup?.(false);
    preferredRect.value = null;
    clearStoredWindowRect(storageKey);
    syncRect();
  }

  watch([viewportWidth, viewportHeight], () => {
    if (openRef && !openRef.value) return;
    if (enabledRef && !enabledRef.value) return;
    syncRect();
  });

  let activePointerCleanup = null;

  function startWindowPointer(event, mode) {
    if (enabledRef && !enabledRef.value) return;
    activePointerCleanup?.(false);

    const startRect = { ...winRect };
    const cleanup = startPointerDragSession(event, {
      onMove: ({ dx, dy }) => {
        const next = applyWindowPointerDelta(startRect, mode, dx, dy, getViewport(), getBounds());
        Object.assign(winRect, next);
      },
      onEnd: ({ commit, moved }) => {
        draggingWindow.value = false;
        activePointerCleanup = null;
        if (commit && moved) {
          preferredRect.value = mergePreferredRect(preferredRect.value, winRect, mode);
          writeStoredWindowRect(storageKey, preferredRect.value);
        }
      },
    });
    if (!cleanup) return;
    draggingWindow.value = true;
    activePointerCleanup = cleanup;
  }

  onBeforeUnmount(() => {
    activePointerCleanup?.(false);
  });

  return {
    winRect,
    preferredRect,
    hasCustomRect,
    draggingWindow,
    syncRect,
    resetRect,
    startWindowPointer,
  };
}
