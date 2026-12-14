<script setup>
import { SwitchRoot, SwitchThumb } from 'reka-ui';

defineProps({
  modelValue: { type: Boolean, default: false },
  disabled: { type: Boolean, default: false },
  label: { type: String, default: '' },
});

const emit = defineEmits(['update:modelValue']);
</script>

<template>
  <label class="inline-flex items-center gap-2 select-none" :class="disabled ? 'opacity-50 cursor-not-allowed' : 'cursor-pointer'">
    <SwitchRoot
      :model-value="modelValue"
      :disabled="disabled"
      class="relative inline-flex h-5 w-9 shrink-0 items-center rounded-full border border-border bg-black/35 p-0.5 transition-colors data-[state=checked]:border-accent-border data-[state=checked]:bg-accent-strong"
      @update:model-value="v => emit('update:modelValue', v)"
    >
      <SwitchThumb
        class="block h-3.5 w-3.5 rounded-full bg-white shadow transition-transform translate-x-0 data-[state=checked]:translate-x-4"
      />
    </SwitchRoot>
    <span v-if="label || $slots.default" class="text-xs text-fg">
      <slot>{{ label }}</slot>
    </span>
  </label>
</template>
