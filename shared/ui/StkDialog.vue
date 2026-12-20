<script setup>
import { computed, inject, nextTick, onBeforeUnmount, ref, watch } from 'vue';
import {
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogPortal,
  DialogRoot,
  DialogTitle,
} from 'reka-ui';
import { useWindowSize } from '@vueuse/core';
import { RotateCcw, X } from '@lucide/vue';
import { PORTAL_TARGET_KEY } from '../vue-host.js';
import { getDeepActiveElement } from '../utils.js';
import { getFocusableElements, isTopModal, registerActiveModal } from '../overlay-guard.js';
import {
  applyWindowPointerDelta,
  clampWindowRect,
  clearStoredWindowRect,
  mergePreferredRect,
  readStoredWindowRect,
  startPointerDragSession,
  writeStoredWindowRect,
} from '../window-geometry.js';
import StkWindowHandles from './StkWindowHandles.vue';

const props = defineProps({
  open: { type: Boolean, default: false },
  title: { type: String, default: '' },
  description: { type: String, default: '' },
  contentClass: { type: String, default: 'w-[min(560px,94vw)] max-h-[86dvh]' },
  overlayClass: { type: String, default: '' },
  fullscreen: { type: Boolean, default: false },
  hideHeader: { type: Boolean, default: false },
  closeOnOutside: { type: Boolean, default: true },
  closeOnEscape: { type: Boolean, default: null },
  zIndex: { type: Number, default: 10040 },
  resizable: { type: Boolean, default: true },
  draggable: { type: Boolean, default: true },
  storageKey: { type: String, default: '' },
  minWidth: { type: Number, default: 280 },
  minHeight: { type: Number, default: 180 },
  gap: { type: Number, default: 12 },
});

const emit = defineEmits(['update:open', 'close']);
const portalTarget = inject(PORTAL_TARGET_KEY, undefined);
const backdropRef = ref(null);
const contentRef = ref(null);

const { width: viewportWidth, height: viewportHeight } = useWindowSize();
const preferredRect = ref(readStoredWindowRect(props.storageKey));
const displayRect = ref(null);
const dragging = ref(false);

let releaseModal = null;
let modalEntry = null;
let activePointerCleanup = null;

function resolveDomElement(refOrVal) {
  const raw = refOrVal && typeof refOrVal === 'object' && 'value' in refOrVal ? refOrVal.value : refOrVal;
  if (!raw) return null;
  if (typeof Element !== 'undefined' && raw instanceof Element) return raw;
  if (raw.$el && typeof Element !== 'undefined' && raw.$el instanceof Element) return raw.$el;
  return null;
}

function getViewport() {
  return {
    width: viewportWidth.value || (typeof window !== 'undefined' ? window.innerWidth : 0) || 1024,
    height: viewportHeight.value || (typeof window !== 'undefined' ? window.innerHeight : 0) || 768,
  };
}

function getBounds() {
  return { gap: props.gap, minWidth: props.minWidth, minHeight: props.minHeight };
}

function measureContentRect() {
  const vp = getViewport();
  const contentEl = resolveDomElement(contentRef);
  if (contentEl && typeof contentEl.getBoundingClientRect === 'function') {
    const r = contentEl.getBoundingClientRect();
    if (r.width > 0 && r.height > 0) {
      return {
        x: Math.round(r.left),
        y: Math.round(r.top),
        width: Math.round(r.width),
        height: Math.round(r.height),
      };
    }
  }
  const fallbackW = Math.min(560, Math.max(props.minWidth, vp.width - props.gap * 2));
  const fallbackH = Math.min(420, Math.max(props.minHeight, vp.height - props.gap * 2));
  return {
    x: Math.round((vp.width - fallbackW) / 2),
    y: Math.round((vp.height - fallbackH) / 2),
    width: fallbackW,
    height: fallbackH,
  };
}

function syncDisplayFromPreferred() {
  if (props.fullscreen || !preferredRect.value) {
    displayRect.value = null;
    return;
  }
  const vp = getViewport();
  const pref = preferredRect.value;
  const hasWidth = typeof pref.width === 'number';
  const hasHeight = typeof pref.height === 'number';
  const measured = !hasWidth || !hasHeight || typeof pref.x !== 'number' || typeof pref.y !== 'number'
    ? measureContentRect()
    : null;
  const raw = {
    x: typeof pref.x === 'number' ? pref.x : measured.x,
    y: typeof pref.y === 'number' ? pref.y : measured.y,
    width: hasWidth ? pref.width : measured.width,
    height: hasHeight ? pref.height : measured.height,
  };
  const clamped = clampWindowRect(raw, vp, getBounds());
  displayRect.value = {
    ...clamped,
    hasWidth,
    hasHeight,
  };
}

const canResize = computed(() => !props.fullscreen && props.resizable);
const canDrag = computed(() => !props.fullscreen && props.draggable);
const hasCustomRect = computed(() => Boolean(preferredRect.value));
const showHeaderReset = computed(() => !props.fullscreen && (hasCustomRect.value || Boolean(props.storageKey)));

const dialogClass = computed(() => {
  if (props.fullscreen) {
    return 'inset-0 h-[100dvh] max-h-[100dvh] w-[100dvw] rounded-none border-none pt-[env(safe-area-inset-top)] pb-[env(safe-area-inset-bottom)]';
  }
  const base = ['rounded-2xl border border-border shadow-2xl', props.contentClass];
  if (!displayRect.value) {
    base.unshift('left-1/2 top-1/2 -translate-x-1/2 -translate-y-1/2');
  }
  if (dragging.value) {
    base.push('select-none');
  }
  return base;
});

const dialogStyle = computed(() => {
  const style = { zIndex: props.zIndex + 1 };
  if (props.fullscreen || !displayRect.value) return style;
  const vp = getViewport();
  const r = displayRect.value;
  const maxW = Math.max(1, vp.width - props.gap * 2);
  const maxH = Math.max(1, vp.height - props.gap * 2);
  style.left = `${r.x}px`;
  style.top = `${r.y}px`;
  style.maxWidth = `${maxW}px`;
  if (r.hasWidth) {
    style.width = `${r.width}px`;
  }
  if (r.hasHeight) {
    style.height = `${r.height}px`;
    style.maxHeight = `${maxH}px`;
  } else {
    style.maxHeight = `${Math.max(120, vp.height - r.y - props.gap)}px`;
  }
  return style;
});

function startWindowPointer(event, mode) {
  if (props.fullscreen) return;
  if (mode === 'move' ? !props.draggable : !props.resizable) return;
  activePointerCleanup?.(false);

  const current = displayRect.value
    ? {
        x: displayRect.value.x,
        y: displayRect.value.y,
        width: displayRect.value.hasWidth ? displayRect.value.width : measureContentRect().width,
        height: displayRect.value.hasHeight ? displayRect.value.height : measureContentRect().height,
      }
    : measureContentRect();

  const hadWidth = Boolean(preferredRect.value?.width);
  const hadHeight = Boolean(preferredRect.value?.height);
  const touchesX = mode !== 'move' && (mode.includes('e') || mode.includes('w'));
  const touchesY = mode !== 'move' && (mode.includes('n') || mode.includes('s'));

  const cleanup = startPointerDragSession(event, {
    onMove: ({ dx, dy }) => {
      const next = applyWindowPointerDelta(current, mode, dx, dy, getViewport(), getBounds());
      displayRect.value = {
        ...next,
        hasWidth: hadWidth || touchesX,
        hasHeight: hadHeight || touchesY,
      };
    },
    onEnd: ({ commit, moved }) => {
      dragging.value = false;
      activePointerCleanup = null;
      if (commit && moved && displayRect.value) {
        preferredRect.value = mergePreferredRect(preferredRect.value, displayRect.value, mode);
        if (props.storageKey) {
          writeStoredWindowRect(props.storageKey, preferredRect.value);
        }
      }
    },
  });
  if (!cleanup) return;
  dragging.value = true;
  activePointerCleanup = cleanup;
}

function resetWindow() {
  activePointerCleanup?.(false);
  preferredRect.value = null;
  displayRect.value = null;
  if (props.storageKey) {
    clearStoredWindowRect(props.storageKey);
  }
}

function canCloseOnEscape() {
  return props.closeOnEscape === null ? props.closeOnOutside : props.closeOnEscape;
}

function handleOpenChange(val) {
  emit('update:open', val);
  if (!val) emit('close');
}

function handleBackdropClick() {
  if (props.closeOnOutside) {
    handleOpenChange(false);
  }
}

function handleInteractOutside(e) {
  e.preventDefault();
}

function containsModalNode(node) {
  if (!node) return false;
  const contentEl = resolveDomElement(contentRef);
  if (contentEl && (node === contentEl || (typeof Node !== 'undefined' && node instanceof Node && contentEl.contains(node)))) {
    return true;
  }
  const backdropEl = resolveDomElement(backdropRef);
  if (backdropEl && (node === backdropEl || (typeof Node !== 'undefined' && node instanceof Node && backdropEl.contains(node)))) {
    return true;
  }
  if (
    portalTarget &&
    typeof Element !== 'undefined' &&
    node instanceof Element &&
    node.closest?.('[data-reka-popper-content-wrapper]') &&
    portalTarget.contains(node)
  ) {
    return true;
  }
  return false;
}

function focusDialogContainer() {
  const contentEl = resolveDomElement(contentRef);
  if (!contentEl) return;
  const active = getDeepActiveElement(document);
  if (active && containsModalNode(active)) return;
  if (active && active !== document.body && typeof active.blur === 'function') {
    active.blur();
  }
  contentEl.focus?.({ preventScroll: true });
}

function handleEscapeClose() {
  if (!props.open || !canCloseOnEscape()) return;
  handleOpenChange(false);
}

function handleContentKeydown(e) {
  e.stopPropagation();
  if (e.key === 'Escape' && !e.isComposing && !e.defaultPrevented && modalEntry && isTopModal(modalEntry)) {
    e.preventDefault();
    handleEscapeClose();
  }
}

function unregisterModal() {
  if (releaseModal) {
    releaseModal();
    releaseModal = null;
  }
  modalEntry = null;
}

watch(
  [viewportWidth, viewportHeight, () => props.fullscreen],
  () => {
    if (!props.open) return;
    syncDisplayFromPreferred();
  },
);

watch(
  () => props.open,
  isOpen => {
    if (isOpen) {
      if (props.storageKey) {
        preferredRect.value = readStoredWindowRect(props.storageKey);
      } else {
        preferredRect.value = null;
      }

      if (
        !props.fullscreen &&
        preferredRect.value &&
        typeof preferredRect.value.x === 'number' &&
        typeof preferredRect.value.y === 'number' &&
        typeof preferredRect.value.width === 'number' &&
        typeof preferredRect.value.height === 'number'
      ) {
        syncDisplayFromPreferred();
      } else {
        displayRect.value = null;
      }

      if (!modalEntry) {
        modalEntry = {
          containsNode: containsModalNode,
          focusContainer: focusDialogContainer,
          getFocusableElements: () => getFocusableElements(resolveDomElement(contentRef)),
          onEscape: handleEscapeClose,
        };
        releaseModal = registerActiveModal(modalEntry);
      }
      // 等子组件（如搜索框/名称输入框）完成自动聚焦后再兜底将焦点收回弹窗，避免焦点滞留在酒馆原生 DOM
      nextTick(() => {
        if (props.open && !props.fullscreen && preferredRect.value && !displayRect.value) {
          syncDisplayFromPreferred();
        }
        nextTick(() => {
          if (props.open && modalEntry && isTopModal(modalEntry)) {
            focusDialogContainer();
          }
        });
      });
    } else {
      activePointerCleanup?.(false);
      if (!props.storageKey) {
        preferredRect.value = null;
        displayRect.value = null;
      }
      unregisterModal();
    }
  },
  { immediate: true },
);

onBeforeUnmount(() => {
  activePointerCleanup?.(false);
  unregisterModal();
});

defineExpose({
  startDrag: event => startWindowPointer(event, 'move'),
  resetWindow,
  hasCustomRect,
});
</script>

<template>
  <!-- v-if 配合 :open="true" 让 Reka UI Presence 初始即处于 mounted，跳过异步两拍与 getComputedStyle -->
  <DialogRoot v-if="open" :open="true" :modal="false" @update:open="handleOpenChange">
    <DialogPortal :to="portalTarget">
      <div
        ref="backdropRef"
        class="fixed inset-0 bg-black/65 backdrop-blur-sm"
        :class="overlayClass"
        :style="{ zIndex }"
        @mousedown.prevent.stop
        @mouseup.stop
        @touchstart.stop
        @click.stop="handleBackdropClick"
        @dblclick.stop
        @contextmenu.prevent.stop
        @wheel.prevent.stop
      />
      <DialogContent
        ref="contentRef"
        tabindex="-1"
        class="fixed flex flex-col overscroll-contain bg-surface text-fg outline-none"
        :class="dialogClass"
        :style="dialogStyle"
        @mousedown.stop
        @touchstart.stop
        @click.stop
        @dblclick.stop
        @keydown="handleContentKeydown"
        @keyup.stop
        @keypress.stop
        @interact-outside="handleInteractOutside"
        @escape-key-down.prevent
        @open-auto-focus.prevent
      >
        <div class="flex min-h-0 flex-1 flex-col overflow-hidden rounded-[inherit]">
        <div
          v-if="!hideHeader"
          class="flex items-center justify-between gap-3 border-b border-border-soft px-4 py-3 shrink-0"
          :class="canDrag ? 'cursor-grab active:cursor-grabbing select-none touch-none' : ''"
          @pointerdown="e => canDrag && startWindowPointer(e, 'move')"
          @dblclick="() => canDrag && resetWindow()"
        >
          <div class="min-w-0 flex-1">
            <DialogTitle class="m-0 truncate text-sm font-semibold text-fg">
              <slot name="title">{{ title }}</slot>
            </DialogTitle>
            <DialogDescription v-if="description || $slots.description" class="mt-0.5 text-xs text-fg-muted">
              <slot name="description">{{ description }}</slot>
            </DialogDescription>
            <DialogDescription v-else class="sr-only">{{ title }}</DialogDescription>
          </div>
          <div class="flex items-center gap-1 shrink-0 cursor-default" @pointerdown.stop @dblclick.stop>
            <slot name="header-actions" />
            <button
              v-if="showHeaderReset"
              type="button"
              class="stk-btn-ghost h-7 w-7 rounded-lg p-0 shrink-0"
              :class="hasCustomRect ? 'text-accent' : ''"
              title="恢复默认位置与大小"
              aria-label="恢复默认位置与大小"
              @click="resetWindow"
            >
              <RotateCcw class="h-3.5 w-3.5" />
            </button>
            <DialogClose as-child>
              <button
                type="button"
                class="stk-btn-ghost h-7 w-7 rounded-lg p-0 shrink-0"
                aria-label="关闭"
              >
                <X class="h-4 w-4" />
              </button>
            </DialogClose>
          </div>
        </div>
        <template v-else>
          <DialogTitle class="sr-only">{{ title || '弹窗' }}</DialogTitle>
          <DialogDescription class="sr-only">{{ description || title || '弹窗内容' }}</DialogDescription>
        </template>

        <div v-if="!hideHeader" class="min-h-0 flex-1 overflow-y-auto">
          <slot
            :start-drag="e => startWindowPointer(e, 'move')"
            :reset-window="resetWindow"
            :has-custom-rect="hasCustomRect"
          />
        </div>
        <slot
          v-else
          :start-drag="e => startWindowPointer(e, 'move')"
          :reset-window="resetWindow"
          :has-custom-rect="hasCustomRect"
        />

        <div
          v-if="$slots.footer"
          class="flex items-center justify-end gap-2 border-t border-border-soft px-4 py-2.5 shrink-0"
        >
          <slot name="footer" />
        </div>
        </div>

        <StkWindowHandles :disabled="!canResize" @start="startWindowPointer" />
      </DialogContent>
    </DialogPortal>
  </DialogRoot>
</template>
