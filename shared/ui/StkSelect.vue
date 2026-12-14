<script setup>
import { inject } from 'vue';
import {
  SelectContent,
  SelectItem,
  SelectItemIndicator,
  SelectItemText,
  SelectPortal,
  SelectRoot,
  SelectTrigger,
  SelectValue,
  SelectViewport,
} from 'reka-ui';
import { Check, ChevronDown } from '@lucide/vue';
import { PORTAL_TARGET_KEY } from '../vue-host.js';

defineProps({
  modelValue: { type: String, default: '' },
  options: { type: Array, default: () => [] },
  placeholder: { type: String, default: '请选择' },
  disabled: { type: Boolean, default: false },
  triggerClass: { type: String, default: '' },
  zIndex: { type: Number, default: 10080 },
});

const emit = defineEmits(['update:modelValue']);
const portalTarget = inject(PORTAL_TARGET_KEY, undefined);
</script>

<template>
  <SelectRoot
    :model-value="modelValue"
    :disabled="disabled"
    @update:model-value="v => emit('update:modelValue', v)"
  >
    <SelectTrigger
      class="inline-flex items-center justify-between gap-2 rounded-lg border border-border bg-black/25 px-2.5 py-1.5 text-xs text-fg outline-none transition-colors hover:border-border-strong focus:border-accent-border disabled:opacity-45 disabled:cursor-not-allowed"
      :class="triggerClass"
    >
      <SelectValue :placeholder="placeholder" class="truncate" />
      <ChevronDown class="h-3.5 w-3.5 shrink-0 opacity-70" />
    </SelectTrigger>

    <SelectPortal :to="portalTarget">
      <SelectContent
        position="popper"
        :side-offset="4"
        class="min-w-[var(--reka-select-trigger-width)] max-h-64 overflow-hidden rounded-xl border border-border bg-surface text-fg shadow-xl"
        :style="{ zIndex }"
      >
        <SelectViewport class="p-1">
          <SelectItem
            v-for="opt in options"
            :key="opt.value"
            :value="opt.value"
            :disabled="opt.disabled"
            class="relative flex cursor-pointer select-none items-center gap-2 rounded-lg py-1.5 pl-7 pr-2.5 text-xs text-fg outline-none data-[highlighted]:bg-surface-hover data-[disabled]:opacity-40 data-[disabled]:pointer-events-none"
          >
            <SelectItemIndicator class="absolute left-2 inline-flex items-center">
              <Check class="h-3.5 w-3.5 text-accent" />
            </SelectItemIndicator>
            <SelectItemText>{{ opt.label }}</SelectItemText>
          </SelectItem>
        </SelectViewport>
      </SelectContent>
    </SelectPortal>
  </SelectRoot>
</template>
