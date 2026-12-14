<script setup>
import StkDialog from './StkDialog.vue';

defineProps({
  open: { type: Boolean, default: false },
  title: { type: String, default: '确认操作' },
  message: { type: String, default: '' },
  detail: { type: String, default: '' },
  confirmText: { type: String, default: '确认' },
  cancelText: { type: String, default: '取消' },
  danger: { type: Boolean, default: false },
  busy: { type: Boolean, default: false },
  zIndex: { type: Number, default: 10060 },
});

const emit = defineEmits(['update:open', 'confirm', 'cancel']);

function handleClose() {
  emit('update:open', false);
  emit('cancel');
}
</script>

<template>
  <StkDialog
    :open="open"
    :title="title"
    :z-index="zIndex"
    :close-on-outside="!busy"
    content-class="w-[min(440px,92vw)]"
    @update:open="val => { if (!val) handleClose(); }"
  >
    <div class="flex flex-col gap-2.5 px-4 py-3.5 text-xs leading-relaxed text-fg">
      <div v-if="message" class="whitespace-pre-wrap">{{ message }}</div>
      <div v-if="detail" class="rounded-lg border border-border bg-black/20 px-3 py-2 text-[11px] text-fg-muted whitespace-pre-wrap">
        {{ detail }}
      </div>
      <slot />
    </div>
    <template #footer>
      <button type="button" class="stk-btn-ghost" :disabled="busy" @click="handleClose">
        {{ cancelText }}
      </button>
      <slot name="extra-actions" />
      <button
        type="button"
        :class="danger ? 'stk-btn-danger' : 'stk-btn-primary'"
        :disabled="busy"
        @click="emit('confirm')"
      >
        {{ confirmText }}
      </button>
    </template>
  </StkDialog>
</template>
