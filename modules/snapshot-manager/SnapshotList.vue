<script setup>
import { nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import Sortable from 'sortablejs';
import { Copy, GripVertical, Play, RotateCw, Trash2 } from '@lucide/vue';

const props = defineProps({
  items: { type: Array, default: () => [] },
  badgesFor: { type: Function, required: true },
  busy: { type: Boolean, default: false },
  emptyText: { type: String, default: '暂无项目' },
  applyTitle: { type: String, default: '一键应用' },
  updateTitle: { type: String, default: '用当前状态更新' },
});

const emit = defineEmits(['apply', 'update', 'duplicate', 'delete', 'rename', 'reorder']);

const listRef = ref(null);
const renamingId = ref(null);
const renameDraft = ref('');
const renameInputRef = ref(null);
let sortable = null;

function destroySortable() {
  sortable?.destroy();
  sortable = null;
}

function initSortable(el = listRef.value) {
  destroySortable();
  if (!el) return;
  sortable = Sortable.create(el, {
    handle: '.stk-drag-handle',
    animation: 180,
    ghostClass: 'wbm-drag-ghost',
    chosenClass: 'wbm-drag-chosen',
    onEnd(evt) {
      const { oldIndex, newIndex, from, item } = evt;
      if (oldIndex == null || newIndex == null || oldIndex === newIndex) return;
      item.remove();
      from.insertBefore(item, from.children[oldIndex] || null);
      const next = props.items.slice();
      const [moved] = next.splice(oldIndex, 1);
      if (!moved) return;
      next.splice(newIndex, 0, moved);
      emit('reorder', next);
    },
  });
}

onMounted(() => initSortable(listRef.value));
watch(
  listRef,
  el => {
    if (el) initSortable(el);
    else destroySortable();
  },
  { flush: 'post' },
);
onBeforeUnmount(destroySortable);

async function startRename(item) {
  if (props.busy) return;
  renamingId.value = item.id;
  renameDraft.value = String(item.name ?? '');
  await nextTick();
  const input = Array.isArray(renameInputRef.value) ? renameInputRef.value[0] : renameInputRef.value;
  input?.focus();
  input?.select();
}

function finishRename(item, commit) {
  if (renamingId.value !== item.id) return;
  const nextName = renameDraft.value.trim();
  renamingId.value = null;
  if (commit && nextName && nextName !== String(item.name ?? '')) {
    emit('rename', item.id, nextName);
  }
}
</script>

<template>
  <div
    v-if="items.length === 0"
    class="wbm-empty flex flex-col items-center justify-center gap-2 rounded-lg border border-dashed px-5 py-7 text-center text-xs"
  >
    <slot name="empty-icon" />
    <span>{{ emptyText }}</span>
  </div>

  <div v-else ref="listRef" class="flex flex-col gap-[7px]">
    <div
      v-for="item in items"
      :key="item.id"
      :data-preset-id="item.id"
      class="wbm-card group relative flex items-center gap-2.5 rounded-lg py-2.5 pl-2.5 pr-2.5"
    >
      <span
        class="stk-drag-handle wbm-handle inline-flex h-7 w-[18px] shrink-0 cursor-grab items-center justify-center active:cursor-grabbing touch-none"
        title="按住拖动排序"
      >
        <GripVertical class="h-3.5 w-3.5" />
      </span>

      <div class="min-w-0 flex-1">
        <input
          v-if="renamingId === item.id"
          ref="renameInputRef"
          v-model="renameDraft"
          type="text"
          class="wbm-inline-input w-full rounded-md px-2 py-1 text-[13px] font-semibold"
          @keydown.enter.prevent="finishRename(item, true)"
          @keydown.esc.prevent="finishRename(item, false)"
          @blur="finishRename(item, true)"
        />
        <div
          v-else
          class="truncate text-[13.5px] font-semibold tracking-[0.01em] text-[#ebe4d8] cursor-text"
          title="双击重命名"
          @dblclick="startRename(item)"
        >
          {{ item.name }}
        </div>

        <div class="mt-1 flex flex-wrap items-center gap-1.5">
          <span
            v-for="(badge, idx) in badgesFor(item)"
            :key="idx"
            class="wbm-badge"
            :class="badge.variant ? `is-${badge.variant}` : ''"
            :title="badge.title"
          >
            {{ badge.label }}
          </span>
        </div>
      </div>

      <div class="flex items-center gap-1 shrink-0">
        <button
          type="button"
          class="wbm-act-btn is-apply"
          :disabled="busy"
          :title="applyTitle"
          @click="emit('apply', item.id)"
        >
          <Play class="h-3.5 w-3.5" />
        </button>
        <button
          type="button"
          class="wbm-act-btn"
          :disabled="busy"
          :title="updateTitle"
          @click="emit('update', item.id)"
        >
          <RotateCw class="h-3.5 w-3.5" />
        </button>
        <button
          type="button"
          class="wbm-act-btn"
          :disabled="busy"
          title="复制"
          @click="emit('duplicate', item.id)"
        >
          <Copy class="h-3.5 w-3.5" />
        </button>
        <button
          type="button"
          class="wbm-act-btn is-del"
          :disabled="busy"
          title="删除"
          @click="emit('delete', item.id)"
        >
          <Trash2 class="h-3.5 w-3.5" />
        </button>
      </div>
    </div>
  </div>
</template>

<style scoped>
.wbm-empty {
  min-height: 96px;
  color: #6e6559;
  border-color: rgba(214, 188, 148, 0.2);
  background: rgba(255, 248, 235, 0.012);
}

.wbm-card {
  border: 1px solid rgba(214, 188, 148, 0.1);
  background: #211d19;
  box-shadow: 0 2px 5px rgba(0, 0, 0, 0.22);
  transition: background 0.16s ease, border-color 0.16s ease, box-shadow 0.2s ease;
}

.wbm-card::before {
  content: '';
  position: absolute;
  left: 0;
  top: 8px;
  bottom: 8px;
  width: 2.5px;
  border-radius: 0 2px 2px 0;
  background: rgba(201, 162, 94, 0.35);
  transition: background 0.16s ease, top 0.16s ease, bottom 0.16s ease;
}

.wbm-card:hover {
  background: #28231e;
  border-color: rgba(214, 188, 148, 0.22);
}

.wbm-card:hover::before {
  background: #c9a25e;
  top: 6px;
  bottom: 6px;
}

.wbm-drag-chosen {
  background: #2b251f;
  border-color: #c9a25e;
  box-shadow: 0 14px 34px rgba(0, 0, 0, 0.65), 0 0 0 1px rgba(201, 162, 94, 0.25);
}

.wbm-drag-ghost {
  opacity: 0.4;
}

.wbm-handle {
  color: #6e6559;
  opacity: 0.65;
  transition: color 0.15s ease, opacity 0.15s ease;
}

.wbm-card:hover .wbm-handle {
  opacity: 1;
}

.wbm-handle:hover {
  color: #dfc082;
}

.wbm-inline-input {
  border: 1px solid #c9a25e;
  background: #100e0c;
  color: #ebe4d8;
  outline: none;
  box-shadow: 0 0 0 3px rgba(201, 162, 94, 0.14);
}

.wbm-badge {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 1px 7px;
  border-radius: 4px;
  font-size: 11px;
  line-height: 1.45;
  background: rgba(255, 248, 235, 0.04);
  border: 1px solid rgba(214, 188, 148, 0.1);
  color: #a69b8a;
  max-width: 240px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.wbm-badge.is-gold {
  background: rgba(201, 162, 94, 0.1);
  border-color: rgba(201, 162, 94, 0.24);
  color: #dfc082;
}

.wbm-badge.is-conn {
  background: rgba(130, 170, 220, 0.08);
  border-color: rgba(130, 170, 220, 0.22);
  color: #b8cde8;
}

.wbm-badge.is-char {
  background: rgba(120, 196, 158, 0.1);
  border-color: rgba(120, 196, 158, 0.26);
  color: #a9dfc2;
}

.wbm-badge.is-faint {
  color: #6e6559;
  border-style: dashed;
}

.wbm-act-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 28px;
  height: 28px;
  border-radius: 6px;
  border: 1px solid transparent;
  background: transparent;
  color: #6e6559;
  cursor: pointer;
  transition: background 0.15s ease, border-color 0.15s ease, color 0.15s ease, transform 0.1s ease;
}

.wbm-act-btn:active {
  transform: translateY(1px);
}

.wbm-act-btn:disabled {
  opacity: 0.4;
  cursor: not-allowed;
}

.wbm-card:hover .wbm-act-btn {
  color: #a69b8a;
}

.wbm-act-btn:hover:not(:disabled) {
  background: rgba(255, 248, 235, 0.07);
  border-color: rgba(214, 188, 148, 0.22);
  color: #ebe4d8;
}

.wbm-act-btn.is-apply {
  color: #dfc082;
  background: rgba(201, 162, 94, 0.14);
  border-color: rgba(201, 162, 94, 0.28);
}

.wbm-card:hover .wbm-act-btn.is-apply {
  color: #dfc082;
}

.wbm-act-btn.is-apply:hover:not(:disabled) {
  background: rgba(201, 162, 94, 0.24);
  border-color: #c9a25e;
  color: #fff4df;
}

.wbm-act-btn.is-del:hover:not(:disabled) {
  color: #d46a6a;
  border-color: rgba(212, 106, 106, 0.38);
  background: rgba(212, 106, 106, 0.1);
}
</style>
