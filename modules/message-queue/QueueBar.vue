<script setup>
import { computed } from 'vue';
import { ChevronDown, ChevronUp, ListOrdered, Pause, Pencil, Play, Trash2, X } from '@lucide/vue';

const props = defineProps({
  items: { type: Array, default: () => [] },
  paused: { type: Boolean, default: false },
  hasActiveDispatch: { type: Boolean, default: false },
  sendButtonReady: { type: Boolean, default: false },
  onAction: { type: Function, default: null },
});

const statusText = computed(() => {
  if (props.paused) return '已暂停';
  if (props.hasActiveDispatch) return '正在发送队首…';
  if (props.sendButtonReady) return '准备发送下一条…';
  return '等待回复结束…';
});

function previewText(text) {
  return String(text ?? '')
    .replace(/\s+/g, ' ')
    .trim();
}
</script>

<template>
  <div
    v-if="items.length > 0"
    class="mb-1 flex w-full flex-col gap-1 rounded-[8px] border border-border bg-surface px-2 py-[5px] text-xs leading-[1.3] text-fg"
  >
    <div class="flex min-h-[20px] items-center justify-between gap-2">
      <div class="flex min-w-0 items-center gap-1.5 font-semibold">
        <ListOrdered class="h-3.5 w-3.5 shrink-0 opacity-80" />
        <span>待发队列 {{ items.length }}</span>
        <span class="text-[11px] font-normal" :class="paused ? 'text-[#f0ad4e]' : 'text-fg-muted'">
          {{ statusText }}
        </span>
      </div>
      <div class="flex shrink-0 items-center gap-1.5">
        <button
          type="button"
          class="inline-flex h-[20px] items-center justify-center gap-1 rounded border border-border bg-transparent px-1.5 text-[11px] leading-none text-fg-muted outline-none transition-colors cursor-pointer select-none hover:bg-white/10 hover:text-fg"
          @click="onAction?.('toggle-pause')"
        >
          <Play v-if="paused" class="h-2.5 w-2.5" />
          <Pause v-else class="h-2.5 w-2.5" />
          <span>{{ paused ? '继续' : '暂停' }}</span>
        </button>
        <button
          type="button"
          class="inline-flex h-[20px] items-center justify-center gap-1 rounded border border-border bg-transparent px-1.5 text-[11px] leading-none text-fg-muted outline-none transition-colors cursor-pointer select-none hover:bg-white/10 hover:text-fg"
          title="清空当前聊天的队列"
          @click="onAction?.('clear')"
        >
          <Trash2 class="h-2.5 w-2.5" />
          <span>清空</span>
        </button>
      </div>
    </div>

    <div class="flex max-h-[132px] flex-col gap-[3px] overflow-y-auto">
      <div
        v-for="(item, idx) in items"
        :key="item.id"
        class="flex min-h-[24px] items-center gap-1.5 rounded-[5px] bg-white/[0.05] px-1.5 py-0.5"
      >
        <span
          class="inline-flex h-4 w-4 shrink-0 items-center justify-center rounded bg-white/12 text-[10px] font-semibold"
        >
          {{ idx + 1 }}
        </span>
        <span class="min-w-0 flex-1 truncate text-xs text-fg opacity-92" :title="item.text">
          {{ previewText(item.text) }}
        </span>
        <div class="flex shrink-0 items-center gap-0.5">
          <button
            type="button"
            :disabled="idx === 0"
            class="inline-flex h-5 w-5 items-center justify-center rounded text-fg-muted outline-none transition-colors cursor-pointer hover:bg-white/12 hover:text-fg disabled:opacity-25 disabled:pointer-events-none"
            title="上移"
            @click="onAction?.('up', item.id)"
          >
            <ChevronUp class="h-3 w-3" />
          </button>
          <button
            type="button"
            :disabled="idx === items.length - 1"
            class="inline-flex h-5 w-5 items-center justify-center rounded text-fg-muted outline-none transition-colors cursor-pointer hover:bg-white/12 hover:text-fg disabled:opacity-25 disabled:pointer-events-none"
            title="下移"
            @click="onAction?.('down', item.id)"
          >
            <ChevronDown class="h-3 w-3" />
          </button>
          <button
            type="button"
            class="inline-flex h-5 w-5 items-center justify-center rounded text-fg-muted outline-none transition-colors cursor-pointer hover:bg-white/12 hover:text-fg"
            title="撤回输入框编辑"
            @click="onAction?.('edit', item.id)"
          >
            <Pencil class="h-3 w-3" />
          </button>
          <button
            type="button"
            class="inline-flex h-5 w-5 items-center justify-center rounded text-fg-muted outline-none transition-colors cursor-pointer hover:bg-white/12 hover:text-fg"
            title="删除"
            @click="onAction?.('remove', item.id)"
          >
            <X class="h-3 w-3" />
          </button>
        </div>
      </div>
    </div>
  </div>
</template>
