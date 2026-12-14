<script setup>
import { computed, ref, watch } from 'vue';
import { ChevronDown, ChevronRight, Pause, Play, X } from '@lucide/vue';

const props = defineProps({
  version: { type: String, default: '' },
  activeItems: { type: Array, default: () => [] },
  queueItems: { type: Array, default: () => [] },
  queuePausedCount: { type: Number, default: 0 },
  recentItems: { type: Array, default: () => [] },
  unreadCount: { type: Number, default: 0 },
  activeLimit: { type: Number, default: 5 },
  recentLimit: { type: Number, default: 5 },
  resetNonce: { type: Number, default: 0 },
  onClose: { type: Function, default: null },
  onStopAll: { type: Function, default: null },
  onClearRecent: { type: Function, default: null },
  onStopTask: { type: Function, default: null },
  onJumpActive: { type: Function, default: null },
  onJumpQueue: { type: Function, default: null },
  onJumpRecent: { type: Function, default: null },
  onTogglePauseQueue: { type: Function, default: null },
  onRemoveQueueItem: { type: Function, default: null },
});

const activeExpanded = ref(true);
const queueExpanded = ref(true);
const recentExpanded = ref(true);
const activeShowAll = ref(false);
const queueShowAll = ref(false);
const recentShowAll = ref(false);

watch(
  () => props.resetNonce,
  () => {
    activeExpanded.value = true;
    queueExpanded.value = true;
    recentExpanded.value = true;
    activeShowAll.value = false;
    queueShowAll.value = false;
    recentShowAll.value = false;
  },
);

const headerTitle = computed(() => {
  const parts = [];
  if (props.activeItems.length > 0) parts.push(`${props.activeItems.length}进行中`);
  if (props.queueItems.length > 0) parts.push(`${props.queueItems.length}队列`);
  return `后台生成${parts.length > 0 ? ` · ${parts.join(' · ')}` : ''}`;
});

const visibleQueue = computed(() =>
  queueShowAll.value ? props.queueItems : props.queueItems.slice(0, props.activeLimit),
);
const visibleActive = computed(() =>
  activeShowAll.value ? props.activeItems : props.activeItems.slice(0, props.activeLimit),
);
const visibleRecent = computed(() =>
  recentShowAll.value ? props.recentItems : props.recentItems.slice(0, props.recentLimit),
);

const isAllEmpty = computed(
  () => props.activeItems.length === 0 && props.queueItems.length === 0 && props.recentItems.length === 0,
);

function badgeClass(status) {
  if (status === 'done') return 'bg-emerald-400/16 text-[#6ee787]';
  if (status === 'stopped') return 'bg-amber-400/18 text-[#f0ad4e]';
  return 'bg-red-400/18 text-[#ff7b7b]';
}

function badgeLabel(status) {
  if (status === 'done') return '完成';
  if (status === 'stopped') return '中止';
  return '失败';
}

function handleClearRecent() {
  recentShowAll.value = false;
  props.onClearRecent?.();
}
</script>

<template>
  <div class="flex min-h-0 flex-1 flex-col gap-1.5 text-xs text-fg">
    <!-- 顶部栏 -->
    <div class="flex shrink-0 items-center justify-between gap-2 border-b border-white/10 pb-1.5 font-semibold">
      <div class="inline-flex min-w-0 items-baseline gap-1.5">
        <span class="truncate">{{ headerTitle }}</span>
        <span v-if="version" class="font-mono text-[10px] font-normal text-fg-dim">v{{ version }}</span>
      </div>
      <div class="inline-flex shrink-0 items-center gap-1.5">
        <button
          v-if="activeItems.length > 0"
          type="button"
          class="rounded border border-danger-border px-1.5 py-0.5 text-[11px] font-medium text-[#ff7b7b] transition-colors cursor-pointer hover:bg-danger-soft"
          @click="onStopAll?.()"
        >
          全部中止
        </button>
        <button
          v-if="recentItems.length > 0"
          type="button"
          class="rounded border border-white/22 px-1.5 py-0.5 text-[11px] font-medium text-fg-muted transition-colors cursor-pointer hover:bg-white/10 hover:text-fg"
          @click="handleClearRecent"
        >
          清空记录
        </button>
        <button
          type="button"
          class="inline-flex h-[22px] w-[22px] items-center justify-center rounded text-fg-muted transition-colors cursor-pointer hover:bg-white/10 hover:text-fg"
          title="收起"
          @click="onClose?.()"
        >
          <X class="h-3.5 w-3.5" />
        </button>
      </div>
    </div>

    <!-- 主体内容区 -->
    <div class="flex min-h-0 flex-1 flex-col gap-1.5 overflow-y-auto">
      <div v-if="isAllEmpty" class="px-1 py-2 text-[11px] leading-[1.45] text-fg-muted">
        当前无后台任务。单角色卡正常发送或末尾新建 Swipe 将自动在后台运行，可随时切分支或切卡。
      </div>

      <template v-else>
        <!-- 待发队列 -->
        <template v-if="queueItems.length > 0">
          <button
            type="button"
            class="flex shrink-0 items-center gap-1 rounded px-1 py-0.5 text-left text-[11px] text-fg-muted transition-colors cursor-pointer select-none hover:bg-white/8 hover:text-fg"
            @click="queueExpanded = !queueExpanded"
          >
            <ChevronDown v-if="queueExpanded" class="h-3 w-3 shrink-0" />
            <ChevronRight v-else class="h-3 w-3 shrink-0" />
            <span>待发队列 {{ queueItems.length }}{{ queuePausedCount > 0 ? ` · ${queuePausedCount}暂停` : '' }}</span>
          </button>

          <template v-if="queueExpanded">
            <div class="flex shrink-0 flex-col gap-1.5">
              <div
                v-for="q in visibleQueue"
                :key="`${q.slotKey}_${q.itemId}`"
                class="flex items-center gap-1.5 rounded-[6px] border-l-2 bg-white/[0.06] px-[7px] py-[5px] transition-colors cursor-pointer hover:bg-white/[0.11]"
                :class="q.paused ? 'border-l-[#f0ad4ea6] opacity-85' : 'border-l-[#6eb4ff8c]'"
                :title="q.fullTitle"
                @click="onJumpQueue?.(q.slotKey)"
              >
                <div class="flex min-w-0 flex-1 flex-col gap-0.5">
                  <div class="truncate font-semibold">{{ q.title }}</div>
                  <div class="truncate text-[11px] text-fg-muted">{{ q.sub }}</div>
                </div>
                <div class="inline-flex shrink-0 items-center gap-0.5">
                  <button
                    v-if="q.showPause"
                    type="button"
                    class="inline-flex h-[22px] w-[22px] items-center justify-center rounded text-fg-muted transition-colors cursor-pointer hover:bg-white/12 hover:text-fg"
                    :title="q.paused ? '继续该队列' : '暂停该队列'"
                    @click.stop="onTogglePauseQueue?.(q.slotKey)"
                  >
                    <Play v-if="q.paused" class="h-3 w-3" />
                    <Pause v-else class="h-3 w-3" />
                  </button>
                  <button
                    type="button"
                    class="inline-flex h-[22px] w-[22px] items-center justify-center rounded text-[#ff7b7b] opacity-80 transition-colors cursor-pointer hover:bg-danger-soft hover:opacity-100"
                    title="移出队列"
                    @click.stop="onRemoveQueueItem?.(q.slotKey, q.itemId)"
                  >
                    <X class="h-3.5 w-3.5" />
                  </button>
                </div>
              </div>
            </div>

            <button
              v-if="queueItems.length > activeLimit"
              type="button"
              class="self-center rounded-full border border-white/14 bg-white/[0.04] px-2.5 py-0.5 text-[11px] text-fg-muted transition-colors cursor-pointer select-none hover:bg-white/10 hover:text-fg"
              @click="queueShowAll = !queueShowAll"
            >
              {{ queueShowAll ? `收起至前 ${activeLimit} 条` : `展开其余 ${queueItems.length - activeLimit} 条` }}
            </button>
          </template>
        </template>

        <!-- 进行中 -->
        <template v-if="activeItems.length > 0">
          <button
            type="button"
            class="flex shrink-0 items-center gap-1 rounded px-1 py-0.5 text-left text-[11px] text-fg-muted transition-colors cursor-pointer select-none hover:bg-white/8 hover:text-fg"
            @click="activeExpanded = !activeExpanded"
          >
            <ChevronDown v-if="activeExpanded" class="h-3 w-3 shrink-0" />
            <ChevronRight v-else class="h-3 w-3 shrink-0" />
            <span>进行中 {{ activeItems.length }}</span>
          </button>

          <template v-if="activeExpanded">
            <div class="flex shrink-0 flex-col gap-1.5">
              <div
                v-for="t in visibleActive"
                :key="t.id"
                class="flex items-center gap-1.5 rounded-[6px] bg-white/[0.06] px-[7px] py-[5px] transition-colors cursor-pointer hover:bg-white/[0.11]"
                :title="t.fileName"
                @click="onJumpActive?.(t.id)"
              >
                <div class="flex min-w-0 flex-1 flex-col gap-0.5">
                  <div class="truncate font-semibold">{{ t.chName }}</div>
                  <div class="truncate text-[11px] text-fg-muted">{{ t.sub }}</div>
                </div>
                <button
                  type="button"
                  class="inline-flex h-[22px] w-[22px] shrink-0 items-center justify-center rounded text-[#ff7b7b] opacity-80 transition-colors cursor-pointer hover:bg-danger-soft hover:opacity-100"
                  title="中止该任务"
                  @click.stop="onStopTask?.(t.id)"
                >
                  <X class="h-3.5 w-3.5" />
                </button>
              </div>
            </div>

            <button
              v-if="activeItems.length > activeLimit"
              type="button"
              class="self-center rounded-full border border-white/14 bg-white/[0.04] px-2.5 py-0.5 text-[11px] text-fg-muted transition-colors cursor-pointer select-none hover:bg-white/10 hover:text-fg"
              @click="activeShowAll = !activeShowAll"
            >
              {{ activeShowAll ? `收起至最新 ${activeLimit} 条` : `展开其余 ${activeItems.length - activeLimit} 条` }}
            </button>
          </template>
        </template>

        <div v-else-if="queueItems.length === 0" class="px-1 py-2 text-[11px] text-fg-muted">
          当前无进行中的后台任务
        </div>

        <!-- 历史记录 -->
        <template v-if="recentItems.length > 0">
          <button
            type="button"
            class="flex shrink-0 items-center gap-1 rounded px-1 py-0.5 text-left text-[11px] text-fg-muted transition-colors cursor-pointer select-none hover:bg-white/8 hover:text-fg"
            @click="recentExpanded = !recentExpanded"
          >
            <ChevronDown v-if="recentExpanded" class="h-3 w-3 shrink-0" />
            <ChevronRight v-else class="h-3 w-3 shrink-0" />
            <span>历史记录 {{ recentItems.length }}{{ unreadCount > 0 ? ` · ${unreadCount}未读` : '' }}</span>
          </button>

          <template v-if="recentExpanded">
            <div class="flex shrink-0 flex-col gap-1.5">
              <div
                v-for="r in visibleRecent"
                :key="r.id"
                class="flex items-center gap-1.5 rounded-[6px] bg-white/[0.06] px-[7px] py-[5px] transition-colors cursor-pointer hover:bg-white/[0.11]"
                :class="r.unread ? 'border-l-2 border-l-[#4a90e2]' : ''"
                :title="r.fileName"
                @click="onJumpRecent?.(r.id)"
              >
                <div class="flex min-w-0 flex-1 flex-col gap-0.5">
                  <div class="truncate font-semibold">{{ r.chName }}</div>
                  <div class="truncate text-[11px] text-fg-muted">{{ r.sub }}</div>
                </div>
                <span class="shrink-0 rounded px-1.5 py-0.5 text-[10px] font-semibold" :class="badgeClass(r.status)">
                  {{ badgeLabel(r.status) }}
                </span>
              </div>
            </div>

            <button
              v-if="recentItems.length > recentLimit"
              type="button"
              class="self-center rounded-full border border-white/14 bg-white/[0.04] px-2.5 py-0.5 text-[11px] text-fg-muted transition-colors cursor-pointer select-none hover:bg-white/10 hover:text-fg"
              @click="recentShowAll = !recentShowAll"
            >
              {{ recentShowAll ? `收起至最新 ${recentLimit} 条` : `展开其余 ${recentItems.length - recentLimit} 条` }}
            </button>
          </template>
        </template>
      </template>
    </div>
  </div>
</template>
