<script setup>
import { computed, reactive, watch } from 'vue';
import { ChevronDown, ChevronRight, Pause, Play, RotateCcw, X } from '@lucide/vue';

const props = defineProps({
  version: { type: String, default: '' },
  now: { type: Number, default: () => Date.now() },
  activeItems: { type: Array, default: () => [] },
  queueItems: { type: Array, default: () => [] },
  queuePausedCount: { type: Number, default: 0 },
  recentItems: { type: Array, default: () => [] },
  unreadCount: { type: Number, default: 0 },
  resetNonce: { type: Number, default: 0 },
  canResetSize: { type: Boolean, default: false },
  hasCustomSize: { type: Boolean, default: false },
  onClose: { type: Function, default: null },
  onResetSize: { type: Function, default: null },
  onStopAll: { type: Function, default: null },
  onClearRecent: { type: Function, default: null },
  onStopTask: { type: Function, default: null },
  onJumpActive: { type: Function, default: null },
  onJumpQueue: { type: Function, default: null },
  onJumpRecent: { type: Function, default: null },
  onTogglePauseQueue: { type: Function, default: null },
  onRemoveQueueItem: { type: Function, default: null },
});

const expanded = reactive({ queue: true, active: true, recent: true });

watch(
  () => props.resetNonce,
  () => {
    expanded.queue = expanded.active = expanded.recent = true;
  },
);

function formatElapsed(ms) {
  const sec = Math.max(0, Math.floor(ms / 1000));
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60);
  const rem = sec % 60;
  return `${min}m${rem < 10 ? '0' : ''}${rem}s`;
}

function formatActiveSub(t) {
  if (typeof t.startedAt === 'number' && t.subBase) {
    return `${t.subBase} · ${formatElapsed(props.now - t.startedAt)}`;
  }
  return t.sub || '';
}

function formatRecentSub(r) {
  if (typeof r.finishedAt === 'number' && r.subBase) {
    return `${r.subBase} · ${formatElapsed(props.now - r.finishedAt)}前`;
  }
  return r.sub || '';
}

function isRecentDimmed(r) {
  return Boolean(r.dimmed ?? r.missing);
}

function isRecentInteractive(r) {
  return Boolean(r.canJump ?? !r.missing) || Boolean(r.unread);
}

const headerTitle = computed(() => {
  const parts = [];
  if (props.activeItems.length > 0) parts.push(`${props.activeItems.length}进行中`);
  if (props.queueItems.length > 0) parts.push(`${props.queueItems.length}队列`);
  return `后台生成${parts.length > 0 ? ` · ${parts.join(' · ')}` : ''}`;
});

const isAllEmpty = computed(
  () => props.activeItems.length === 0 && props.queueItems.length === 0 && props.recentItems.length === 0,
);

const sections = computed(() => [
  {
    key: 'queue',
    items: props.queueItems,
    title: `待发队列 ${props.queueItems.length}${props.queuePausedCount > 0 ? ` · ${props.queuePausedCount}暂停` : ''}`,
  },
  {
    key: 'active',
    items: props.activeItems,
    title: `进行中 ${props.activeItems.length}`,
  },
  {
    key: 'recent',
    items: props.recentItems,
    title: `历史记录 ${props.recentItems.length}${props.unreadCount > 0 ? ` · ${props.unreadCount}未读` : ''}`,
  },
]);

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
  props.onClearRecent?.();
}
</script>

<template>
  <div class="flex min-h-0 flex-1 flex-col gap-1.5 text-xs text-fg">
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
          v-if="canResetSize"
          type="button"
          class="inline-flex h-[22px] w-[22px] items-center justify-center rounded outline-none transition-colors cursor-pointer hover:bg-white/10 hover:text-fg"
          :class="hasCustomSize ? 'text-accent' : 'text-fg-muted'"
          title="恢复默认大小"
          aria-label="恢复默认大小"
          @click="onResetSize?.()"
        >
          <RotateCcw class="h-3 w-3" />
        </button>
        <button
          type="button"
          class="inline-flex h-[22px] w-[22px] items-center justify-center rounded text-fg-muted outline-none transition-colors cursor-pointer hover:bg-white/10 hover:text-fg"
          title="收起"
          @click="onClose?.()"
        >
          <X class="h-3.5 w-3.5" />
        </button>
      </div>
    </div>

    <div class="flex min-h-0 flex-1 flex-col gap-1.5 overflow-y-auto overscroll-contain">
      <div v-if="isAllEmpty" class="px-1 py-2 text-[11px] leading-[1.45] text-fg-muted">
        当前无后台任务。单角色卡正常发送或末尾新建 Swipe 将自动在后台运行，可随时切分支或切卡。
      </div>

      <template v-else>
        <template v-for="sec in sections" :key="sec.key">
          <template v-if="sec.items.length > 0">
            <button
              type="button"
              class="flex shrink-0 items-center gap-1 rounded px-1 py-0.5 text-left text-[11px] text-fg-muted transition-colors cursor-pointer select-none hover:bg-white/8 hover:text-fg"
              @click="expanded[sec.key] = !expanded[sec.key]"
            >
              <ChevronDown v-if="expanded[sec.key]" class="h-3 w-3 shrink-0" />
              <ChevronRight v-else class="h-3 w-3 shrink-0" />
              <span>{{ sec.title }}</span>
            </button>

            <template v-if="expanded[sec.key]">
              <div class="flex shrink-0 flex-col gap-1.5">
                <template v-if="sec.key === 'queue'">
                  <div
                    v-for="q in sec.items"
                    :key="`${q.slotKey}_${q.itemId}`"
                    class="flex items-center gap-1.5 rounded-[6px] border-l-2 bg-white/[0.06] px-[7px] py-[5px] transition-colors cursor-pointer hover:bg-white/[0.11]"
                    :class="q.paused ? 'border-l-[#f0ad4e8c]' : 'border-l-[#6eb4ff8c]'"
                    :title="q.fullTitle"
                    @click="onJumpQueue?.(q.slotKey)"
                  >
                    <div
                      class="flex min-w-0 flex-1 flex-col gap-0.5"
                      :class="q.paused ? 'opacity-80' : ''"
                    >
                      <div class="truncate font-semibold">{{ q.title }}</div>
                      <div class="truncate text-[11px] text-fg-muted">{{ q.sub }}</div>
                    </div>
                    <div class="inline-flex shrink-0 items-center gap-0.5">
                      <button
                        v-if="q.showPause"
                        type="button"
                        class="inline-flex h-[22px] w-[22px] items-center justify-center rounded text-fg-muted opacity-80 outline-none transition-colors cursor-pointer hover:bg-white/[0.06] hover:text-fg hover:opacity-100"
                        :title="q.paused ? '继续该队列' : '暂停该队列'"
                        @click.stop="onTogglePauseQueue?.(q.slotKey)"
                      >
                        <Play v-if="q.paused" class="h-3 w-3" />
                        <Pause v-else class="h-3 w-3" />
                      </button>
                      <button
                        type="button"
                        class="inline-flex h-[22px] w-[22px] items-center justify-center rounded text-[#ff7b7b] opacity-80 outline-none transition-colors cursor-pointer hover:bg-danger-soft hover:opacity-100"
                        title="移出队列"
                        @click.stop="onRemoveQueueItem?.(q.slotKey, q.itemId)"
                      >
                        <X class="h-3.5 w-3.5" />
                      </button>
                    </div>
                  </div>
                </template>

                <template v-else-if="sec.key === 'active'">
                  <div
                    v-for="t in sec.items"
                    :key="t.id"
                    class="flex items-center gap-1.5 rounded-[6px] bg-white/[0.06] px-[7px] py-[5px] transition-colors cursor-pointer hover:bg-white/[0.11]"
                    :title="t.fileName"
                    @click="onJumpActive?.(t.id)"
                  >
                    <div class="flex min-w-0 flex-1 flex-col gap-0.5">
                      <div class="truncate font-semibold">{{ t.chName }}</div>
                      <div class="truncate text-[11px] text-fg-muted">{{ formatActiveSub(t) }}</div>
                    </div>
                    <button
                      type="button"
                      class="inline-flex h-[22px] w-[22px] shrink-0 items-center justify-center rounded text-[#ff7b7b] opacity-80 outline-none transition-colors cursor-pointer hover:bg-danger-soft hover:opacity-100"
                      title="中止该任务"
                      @click.stop="onStopTask?.(t.id)"
                    >
                      <X class="h-3.5 w-3.5" />
                    </button>
                  </div>
                </template>

                <template v-else>
                  <div
                    v-for="r in sec.items"
                    :key="r.id"
                    class="flex items-center gap-1.5 rounded-[6px] px-[7px] py-[5px] transition-colors"
                    :class="[
                      r.unread ? 'border-l-2 border-l-[#4a90e2]' : '',
                      isRecentDimmed(r) ? 'bg-white/[0.03] opacity-55' : 'bg-white/[0.06]',
                      isRecentInteractive(r)
                        ? isRecentDimmed(r)
                          ? 'cursor-pointer hover:bg-white/[0.08] hover:opacity-80'
                          : 'cursor-pointer hover:bg-white/[0.11]'
                        : 'cursor-default',
                    ]"
                    :title="r.title || r.fileName"
                    @click="isRecentInteractive(r) && onJumpRecent?.(r.id)"
                  >
                    <div class="flex min-w-0 flex-1 flex-col gap-0.5">
                      <div class="truncate font-semibold">{{ r.chName }}</div>
                      <div class="truncate text-[11px] text-fg-muted">{{ formatRecentSub(r) }}</div>
                    </div>
                    <span
                      class="shrink-0 rounded px-1.5 py-0.5 text-[10px] font-semibold"
                      :class="badgeClass(r.status)"
                    >
                      {{ badgeLabel(r.status) }}
                    </span>
                  </div>
                </template>
              </div>
            </template>
          </template>

          <div
            v-else-if="sec.key === 'active' && queueItems.length === 0"
            class="px-1 py-2 text-[11px] text-fg-muted"
          >
            当前无进行中的后台任务
          </div>
        </template>
      </template>
    </div>
  </div>
</template>
