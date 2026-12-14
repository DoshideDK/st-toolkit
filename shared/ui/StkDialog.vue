<script setup>
import { inject } from 'vue';
import {
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogPortal,
  DialogRoot,
  DialogTitle,
} from 'reka-ui';
import { X } from '@lucide/vue';
import { PORTAL_TARGET_KEY } from '../vue-host.js';

const props = defineProps({
  open: { type: Boolean, default: false },
  title: { type: String, default: '' },
  description: { type: String, default: '' },
  contentClass: { type: String, default: 'w-[min(560px,94vw)] max-h-[86vh]' },
  overlayClass: { type: String, default: '' },
  hideHeader: { type: Boolean, default: false },
  closeOnOutside: { type: Boolean, default: true },
  zIndex: { type: Number, default: 10040 },
});

const emit = defineEmits(['update:open', 'close']);
const portalTarget = inject(PORTAL_TARGET_KEY, undefined);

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
  // 统一由自定义遮罩处理外部点击，避免 Reka UI 跨 Shadow DOM 误判外部点击
  e.preventDefault();
}
</script>

<template>
  <!-- modal=false 禁用 aria-hidden 全页遍历与 body-scroll-lock 重排，彻底避免大聊天首开卡死 -->
  <DialogRoot :open="open" :modal="false" @update:open="handleOpenChange">
    <DialogPortal :to="portalTarget">
      <div
        v-if="open"
        class="fixed inset-0 bg-black/65 backdrop-blur-sm"
        :class="overlayClass"
        :style="{ zIndex }"
        @mousedown.stop
        @touchstart.stop
        @click="handleBackdropClick"
      />
      <DialogContent
        class="fixed left-1/2 top-1/2 -translate-x-1/2 -translate-y-1/2 flex flex-col overflow-hidden rounded-2xl border border-border bg-surface text-fg shadow-2xl outline-none"
        :class="contentClass"
        :style="{ zIndex: zIndex + 1 }"
        @mousedown.stop
        @touchstart.stop
        @interact-outside="handleInteractOutside"
        @open-auto-focus.prevent
      >
        <div
          v-if="!hideHeader"
          class="flex items-center justify-between gap-3 border-b border-border-soft px-4 py-3 shrink-0"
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
          <slot name="header-actions" />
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
        <template v-else>
          <DialogTitle class="sr-only">{{ title || '弹窗' }}</DialogTitle>
          <DialogDescription class="sr-only">{{ description || title || '弹窗内容' }}</DialogDescription>
        </template>

        <slot />

        <div
          v-if="$slots.footer"
          class="flex items-center justify-end gap-2 border-t border-border-soft px-4 py-2.5 shrink-0"
        >
          <slot name="footer" />
        </div>
      </DialogContent>
    </DialogPortal>
  </DialogRoot>
</template>
