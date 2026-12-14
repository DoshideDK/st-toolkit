<script setup>
import { SwitchRoot, SwitchThumb } from 'reka-ui';

defineProps({
  modelValue: { type: Boolean, default: false },
  disabled: { type: Boolean, default: false },
  label: { type: String, default: '' },
  title: { type: String, default: '' },
  size: { type: String, default: 'md' }, // 'md' | 'sm'
});

const emit = defineEmits(['update:modelValue']);
</script>

<template>
  <label
    class="inline-flex items-center gap-2 shrink-0 select-none"
    :class="disabled ? 'opacity-50 cursor-not-allowed' : 'cursor-pointer'"
    :title="title || undefined"
  >
    <SwitchRoot
      :model-value="modelValue"
      :disabled="disabled"
      class="relative inline-flex shrink-0 items-center rounded-full border border-white/14 bg-white/16 transition-colors outline-none focus-visible:ring-2 focus-visible:ring-sky-400/45 data-[state=checked]:border-sky-300/35 data-[state=checked]:bg-[#608ec6cc]"
      :class="size === 'sm' ? 'h-[17px] w-[30px] p-[1.5px]' : 'h-[19px] w-[34px] p-[1.5px]'"
      @update:model-value="v => emit('update:modelValue', v)"
    >
      <SwitchThumb
        class="block rounded-full bg-white/95 shadow-[0_1px_3px_rgba(0,0,0,0.35)] transition-transform translate-x-0"
        :class="
          size === 'sm'
            ? 'h-[12px] w-[12px] data-[state=checked]:translate-x-[13px]'
            : 'h-[14px] w-[14px] data-[state=checked]:translate-x-[14px]'
        "
      />
    </SwitchRoot>
    <span v-if="label || $slots.default" class="text-xs text-fg">
      <slot>{{ label }}</slot>
    </span>
  </label>
</template>
