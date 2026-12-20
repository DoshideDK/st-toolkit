<script setup>
defineProps({
  disabled: { type: Boolean, default: false },
  accentColor: { type: String, default: '' },
});

const emit = defineEmits(['start']);

function onPointerDown(event, dir) {
  emit('start', event, dir);
}
</script>

<template>
  <template v-if="!disabled">
    <!-- 四条边框热区 -->
    <div
      class="stk-win-edge absolute left-2.5 right-2.5 top-0 z-40 h-[5px] cursor-ns-resize touch-none"
      data-resize-dir="n"
      @pointerdown="e => onPointerDown(e, 'n')"
    />
    <div
      class="stk-win-edge absolute bottom-0 left-2.5 right-2.5 z-40 h-[5px] cursor-ns-resize touch-none"
      data-resize-dir="s"
      @pointerdown="e => onPointerDown(e, 's')"
    />
    <div
      class="stk-win-edge absolute bottom-2.5 left-0 top-2.5 z-40 w-[5px] cursor-ew-resize touch-none"
      data-resize-dir="w"
      @pointerdown="e => onPointerDown(e, 'w')"
    />
    <div
      class="stk-win-edge absolute bottom-2.5 right-0 top-2.5 z-40 w-[5px] cursor-ew-resize touch-none"
      data-resize-dir="e"
      @pointerdown="e => onPointerDown(e, 'e')"
    />

    <!-- 四个角热区 -->
    <div
      class="stk-win-corner absolute left-0 top-0 z-50 h-3 w-3 cursor-nwse-resize touch-none"
      data-resize-dir="nw"
      @pointerdown="e => onPointerDown(e, 'nw')"
    />
    <div
      class="stk-win-corner absolute right-0 top-0 z-50 h-3 w-3 cursor-nesw-resize touch-none"
      data-resize-dir="ne"
      @pointerdown="e => onPointerDown(e, 'ne')"
    />
    <div
      class="stk-win-corner absolute bottom-0 left-0 z-50 h-3 w-3 cursor-nesw-resize touch-none"
      data-resize-dir="sw"
      @pointerdown="e => onPointerDown(e, 'sw')"
    />
    <div
      class="stk-win-corner stk-win-corner-se absolute bottom-0 right-0 z-50 h-4 w-4 cursor-nwse-resize touch-none"
      :style="accentColor ? { '--stk-resize-accent': accentColor } : undefined"
      data-resize-dir="se"
      title="拖动边框或角落调整大小"
      @pointerdown="e => onPointerDown(e, 'se')"
    />
  </template>
</template>

<style scoped>
.stk-win-corner-se::after {
  content: '';
  position: absolute;
  right: 4px;
  bottom: 4px;
  width: 7px;
  height: 7px;
  border-right: 1.5px solid var(--stk-fg-dim, rgba(255, 255, 255, 0.35));
  border-bottom: 1.5px solid var(--stk-fg-dim, rgba(255, 255, 255, 0.35));
  opacity: 0.7;
  pointer-events: none;
  transition: border-color 0.15s ease, opacity 0.15s ease;
}

.stk-win-corner-se:hover::after {
  border-color: var(--stk-resize-accent, var(--stk-accent, #6ea8fe));
  opacity: 1;
}
</style>
