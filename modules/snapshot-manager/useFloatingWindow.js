/**
 * 浮动可拖动/可缩放窗口几何组合式函数（带视口夹取与 localStorage 坐标记忆）。
 */
import { onBeforeUnmount, reactive, ref, watch } from 'vue';
import { useWindowSize } from '@vueuse/core';

export function useFloatingWindow({
  storageKey,
  openRef,
  gap = 12,
  minWidth = 320,
  minHeight = 280,
}) {
  const { width: viewportWidth, height: viewportHeight } = useWindowSize();
  const draggingWindow = ref(false);

  function clampRect(rect) {
    const vw = viewportWidth.value || 1024;
    const vh = viewportHeight.value || 768;
    const maxW = Math.max(1, vw - gap * 2);
    const maxH = Math.max(1, vh - gap * 2);
    const minW = Math.min(minWidth, maxW);
    const minH = Math.min(minHeight, maxH);
    const width = Math.min(Math.max(rect.width, minW), maxW);
    const height = Math.min(Math.max(rect.height, minH), maxH);
    const maxX = Math.max(gap, vw - gap - width);
    const maxY = Math.max(gap, vh - gap - height);
    return {
      x: Math.min(Math.max(rect.x, gap), maxX),
      y: Math.min(Math.max(rect.y, gap), maxY),
      width,
      height,
    };
  }

  function defaultRect() {
    const vw = viewportWidth.value || 1024;
    const vh = viewportHeight.value || 768;
    const mobile = vw <= 720;
    const maxW = Math.max(1, vw - gap * 2);
    const maxH = Math.max(1, vh - gap * 2);
    const width = mobile ? maxW : Math.min(700, maxW);
    const height = mobile ? Math.min(620, maxH) : Math.min(maxH, Math.max(520, Math.round(vh * 0.8)));
    const x = mobile ? gap : Math.max(gap, vw - width - 28);
    const y = mobile ? gap : Math.max(gap, Math.round((vh - height) / 2));
    return clampRect({ x, y, width, height });
  }

  function loadSavedRect() {
    try {
      const saved = JSON.parse(window.localStorage.getItem(storageKey) || 'null');
      if (saved && [saved.x, saved.y, saved.width, saved.height].every(v => Number.isFinite(Number(v)))) {
        return clampRect({
          x: Number(saved.x),
          y: Number(saved.y),
          width: Number(saved.width),
          height: Number(saved.height),
        });
      }
    } catch {
      // ignore
    }
    return defaultRect();
  }

  const winRect = reactive(loadSavedRect());

  function saveWinRect() {
    try {
      window.localStorage.setItem(storageKey, JSON.stringify({ ...winRect }));
    } catch {
      // ignore
    }
  }

  function clampCurrentRect() {
    Object.assign(winRect, clampRect(winRect));
  }

  watch([viewportWidth, viewportHeight], () => {
    if (!openRef.value) return;
    clampCurrentRect();
  });

  let activePointerCleanup = null;

  function startWindowPointer(event, mode) {
    if (!event.isPrimary || event.button !== 0) return;
    event.preventDefault();
    activePointerCleanup?.(false);
    const pointerId = event.pointerId;
    const handle = event.currentTarget;
    const start = { ...winRect, cx: event.clientX, cy: event.clientY };
    draggingWindow.value = true;

    const onMove = move => {
      if (move.pointerId !== pointerId) return;
      move.preventDefault();
      const dx = move.clientX - start.cx;
      const dy = move.clientY - start.cy;
      Object.assign(
        winRect,
        clampRect(
          mode === 'resize'
            ? { ...start, width: start.width + dx, height: start.height + dy }
            : { ...start, x: start.x + dx, y: start.y + dy },
        ),
      );
    };

    const cleanup = (persist = true) => {
      document.removeEventListener('pointermove', onMove);
      document.removeEventListener('pointerup', onEnd);
      document.removeEventListener('pointercancel', onEnd);
      if (handle?.hasPointerCapture?.(pointerId)) handle.releasePointerCapture(pointerId);
      draggingWindow.value = false;
      activePointerCleanup = null;
      if (persist) saveWinRect();
    };

    const onEnd = () => cleanup(true);
    activePointerCleanup = cleanup;

    document.addEventListener('pointermove', onMove);
    document.addEventListener('pointerup', onEnd);
    document.addEventListener('pointercancel', onEnd);
    handle?.setPointerCapture?.(pointerId);
  }

  onBeforeUnmount(() => {
    activePointerCleanup?.(false);
  });

  return {
    winRect,
    draggingWindow,
    clampCurrentRect,
    startWindowPointer,
  };
}
