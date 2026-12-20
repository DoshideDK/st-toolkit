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
    <!-- 四条边框热区（跨边框内外共 8px，外扩 5px + 内吃 3px，兼顾手感且不遮挡内部滚动条与按钮） -->
    <div
      class="stk-win-edge absolute -top-[5px] left-3 right-3 z-40 h-[8px] cursor-ns-resize touch-none"
      data-resize-dir="n"
      @pointerdown="e => onPointerDown(e, 'n')"
    />
    <div
      class="stk-win-edge absolute -bottom-[5px] left-3 right-3 z-40 h-[8px] cursor-ns-resize touch-none"
      data-resize-dir="s"
      @pointerdown="e => onPointerDown(e, 's')"
    />
    <div
      class="stk-win-edge absolute -left-[5px] bottom-3 top-3 z-40 w-[8px] cursor-ew-resize touch-none"
      data-resize-dir="w"
      @pointerdown="e => onPointerDown(e, 'w')"
    />
    <div
      class="stk-win-edge absolute -right-[5px] bottom-3 top-3 z-40 w-[8px] cursor-ew-resize touch-none"
      data-resize-dir="e"
      @pointerdown="e => onPointerDown(e, 'e')"
    />

    <!-- 四个角热区 -->
    <div
      class="stk-win-corner absolute -left-[5px] -top-[5px] z-50 h-4 w-4 cursor-nwse-resize touch-none"
      data-resize-dir="nw"
      @pointerdown="e => onPointerDown(e, 'nw')"
    />
    <div
      class="stk-win-corner absolute -right-[5px] -top-[5px] z-50 h-4 w-4 cursor-nesw-resize touch-none"
      data-resize-dir="ne"
      @pointerdown="e => onPointerDown(e, 'ne')"
    />
    <div
      class="stk-win-corner absolute -bottom-[5px] -left-[5px] z-50 h-4 w-4 cursor-nesw-resize touch-none"
      data-resize-dir="sw"
      @pointerdown="e => onPointerDown(e, 'sw')"
    />
    <div
      class="stk-win-corner stk-win-corner-se absolute -bottom-[5px] -right-[5px] z-50 h-[18px] w-[18px] cursor-nwse-resize touch-none"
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
  right: 9px;
  bottom: 9px;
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
