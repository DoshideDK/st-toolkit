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

function initSortable() {
  sortable?.destroy();
  sortable = null;
  if (!listRef.value) return;
  sortable = Sortable.create(listRef.value, {
    handle: '.stk-drag-handle',
    animation: 180,
    ghostClass: 'opacity-40',
    onEnd(evt) {
      const { oldIndex, newIndex, from, item } = evt;
      if (oldIndex == null || newIndex == null || oldIndex === newIndex) return;
      // 还原 DOM 交由 Vue 响应式列表统一重排，避免与 keyed v-for 产生偏差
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

onMounted(initSortable);
watch(
  () => props.items.length,
  async len => {
    if (len > 0) {
      await nextTick();
      if (!sortable) initSortable();
    }
  },
);
onBeforeUnmount(() => {
  sortable?.destroy();
  sortable = null;
});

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
  <div v-if="items.length === 0" class="flex flex-col items-center justify-center gap-2 rounded-xl border border-dashed border-border py-10 px-4 text-center text-xs text-fg-dim">
    <slot name="empty-icon" />
    <span>{{ emptyText }}</span>
  </div>

  <div v-else ref="listRef" class="flex flex-col gap-2">
    <div
      v-for="item in items"
      :key="item.id"
      :data-preset-id="item.id"
      class="group flex items-center gap-2 rounded-xl border border-border/80 bg-surface-elevated px-2.5 py-2 transition-colors hover:border-border-strong hover:bg-surface-hover"
    >
      <span
        class="stk-drag-handle inline-flex h-7 w-5 shrink-0 cursor-grab items-center justify-center text-fg-dim hover:text-fg active:cursor-grabbing touch-none"
        title="按住拖动排序"
      >
        <GripVertical class="h-3.5 w-3.5" />
      </span>

      <div class="min-w-0 flex-1 flex flex-col gap-1">
        <input
          v-if="renamingId === item.id"
          ref="renameInputRef"
          v-model="renameDraft"
          type="text"
          class="stk-input py-0.5 text-xs"
          @keydown.enter.prevent="finishRename(item, true)"
          @keydown.esc.prevent="finishRename(item, false)"
          @blur="finishRename(item, true)"
        />
        <div
          v-else
          class="truncate text-xs font-medium text-fg cursor-text"
          title="双击重命名"
          @dblclick="startRename(item)"
        >
          {{ item.name }}
        </div>

        <div class="flex flex-wrap items-center gap-1">
          <span
            v-for="(badge, idx) in badgesFor(item)"
            :key="idx"
            class="stk-badge text-[10px]"
            :class="badge.cls"
            :title="badge.title"
          >
            {{ badge.label }}
          </span>
        </div>
      </div>

      <div class="flex items-center gap-1 shrink-0">
        <button
          type="button"
          class="stk-btn-ghost h-7 w-7 p-0 text-emerald-300 hover:bg-emerald-400/15 hover:text-emerald-200"
          :disabled="busy"
          :title="applyTitle"
          @click="emit('apply', item.id)"
        >
          <Play class="h-3.5 w-3.5" />
        </button>
        <button
          type="button"
          class="stk-btn-ghost h-7 w-7 p-0"
          :disabled="busy"
          :title="updateTitle"
          @click="emit('update', item.id)"
        >
          <RotateCw class="h-3.5 w-3.5" />
        </button>
        <button
          type="button"
          class="stk-btn-ghost h-7 w-7 p-0"
          :disabled="busy"
          title="复制"
          @click="emit('duplicate', item.id)"
        >
          <Copy class="h-3.5 w-3.5" />
        </button>
        <button
          type="button"
          class="stk-btn-ghost h-7 w-7 p-0 hover:bg-danger/15 hover:text-danger"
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
