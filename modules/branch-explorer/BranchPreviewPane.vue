<script setup>
import { computed, inject, nextTick, ref, watch } from 'vue';
import {
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuPortal,
  DropdownMenuRoot,
  DropdownMenuTrigger,
} from 'reka-ui';
import {
  ArrowLeft,
  Brain,
  ChevronDown,
  ChevronRight,
  ChevronUp,
  Copy,
  ExternalLink,
  EyeOff,
  FileText,
  GitFork,
  MessageSquare,
  MoreHorizontal,
  Trash2,
} from '@lucide/vue';
import { PORTAL_TARGET_KEY, isEventInsideElement } from '../../shared/vue-host.js';
import { resolveEntryLocation } from './entry-meta.js';
import { formatEntryTime } from './search.js';

const props = defineProps({
  previewData: { type: Object, default: null },
  searchResult: { type: Object, default: null },
  debouncedQuery: { type: String, default: '' },
  isMobile: { type: Boolean, default: false },
});

const emit = defineEmits(['back', 'select-entry', 'copy-text', 'jump', 'open-confirm']);

const portalTarget = inject(PORTAL_TARGET_KEY, undefined);
const previewBodyRef = ref(null);
const menuTriggerRef = ref(null);
const menuOpen = ref(false);
const currentMatchIdx = ref(-1);

const formattedTime = computed(() => (props.previewData?.entry ? formatEntryTime(props.previewData.entry) : ''));

function focusPreviewMatch(idx, { smooth = true } = {}) {
  const container = previewBodyRef.value;
  if (!container) return;
  const marks = container.querySelectorAll('mark.stk-mark[data-match-idx]');
  if (!marks.length) {
    currentMatchIdx.value = -1;
    return;
  }
  const clamped = ((idx % marks.length) + marks.length) % marks.length;
  currentMatchIdx.value = clamped;
  marks.forEach((m, i) => m.classList.toggle('is-current-match', i === clamped));
  marks[clamped]?.scrollIntoView?.({ behavior: smooth ? 'smooth' : 'auto', block: 'center' });
}

watch(
  () => props.previewData?.entry?.id,
  () => {
    menuOpen.value = false;
  },
);

watch(
  () => [props.previewData?.entry?.id, props.previewData?.totalMatches, props.debouncedQuery],
  async () => {
    const total = props.previewData?.totalMatches || 0;
    currentMatchIdx.value = total > 0 ? 0 : -1;
    await nextTick();
    if (total > 0) {
      focusPreviewMatch(0, { smooth: false });
    } else if (previewBodyRef.value) {
      previewBodyRef.value.scrollTop = 0;
    }
  },
  { immediate: true },
);
</script>

<template>
  <div class="flex flex-1 flex-col min-w-0 min-h-0 bg-black/[0.08]">
    <div
      v-if="!previewData"
      class="flex flex-1 flex-col items-center justify-center gap-2 p-6 text-fg-dim"
    >
      <FileText class="h-8 w-8 opacity-35" />
      <div class="text-xs">在左侧选择一条 Swipe 或分支以查看完整内容</div>
    </div>

    <template v-else>
      <div class="flex flex-col gap-2 border-b border-border-soft bg-white/[0.02] px-4 py-3 shrink-0">
        <button
          v-if="isMobile"
          type="button"
          class="be-mini-btn self-start"
          @click="emit('back')"
        >
          <ArrowLeft class="h-3.5 w-3.5" />
          <span>返回列表</span>
        </button>

        <div class="flex flex-wrap items-center gap-1.5">
          <span
            v-if="!previewData.entry.isCurrentChat && previewData.entry.chatFile"
            class="be-pill bg-white/[0.1] text-fg-muted max-w-[200px] truncate"
            :title="previewData.entry.chatFile"
          >
            <MessageSquare class="h-3 w-3 mr-1 shrink-0" />
            {{ previewData.entry.chatFile }}
          </span>
          <span class="font-mono text-xs font-semibold opacity-85 tabular-nums">#{{ previewData.entry.mesId }}</span>
          <span class="text-[14.5px] font-bold text-fg">{{ previewData.entry.name }}</span>
          <span class="be-pill" :class="previewData.loc.badgeClass">{{ previewData.loc.label }}</span>
          <span v-if="previewData.entry.swipeCount > 1" class="be-pill bg-white/[0.08] text-fg-muted tabular-nums">
            Swipe {{ previewData.entry.swipeIndex + 1 }}/{{ previewData.entry.swipeCount }}
          </span>
          <span v-if="previewData.entry.isSystem" class="be-pill bg-white/[0.08] text-fg-muted" title="该楼层已被 /hide 隐藏">
            <EyeOff class="h-3 w-3 mr-1" />已隐藏
          </span>
          <span
            v-if="previewData.entry.model"
            class="be-pill bg-white/[0.08] text-fg-muted max-w-[180px] truncate"
            :title="previewData.entry.model"
          >
            {{ previewData.entry.model }}
          </span>
          <span
            class="ml-auto font-mono text-[11px] opacity-60 tabular-nums"
            :title="previewData.entry.sendDate || ''"
          >
            {{ previewData.entry.text.length }} 字{{ formattedTime ? ` · ${formattedTime}` : '' }}
          </span>
        </div>

        <div v-if="previewData.entry.trail.length > 0" class="flex flex-wrap items-center gap-1 text-[11.5px]">
          <span class="opacity-55 text-[11px]">分叉路径:</span>
          <template v-for="t in previewData.entry.trail" :key="t.nodeId">
            <button
              type="button"
              class="rounded-[5px] border border-border-soft bg-white/[0.04] px-1.5 py-0.5 font-mono text-[11px] tabular-nums hover:bg-white/[0.12] cursor-pointer"
              @click="emit('select-entry', t.nodeId)"
            >
              #{{ t.mesId }} ({{ t.swipeIndex + 1 }}/{{ t.swipeCount }})
            </button>
            <ChevronRight class="h-3 w-3 opacity-45" />
          </template>
          <span class="font-mono text-[11px] opacity-85 tabular-nums">
            #{{ previewData.entry.mesId }} ({{ previewData.entry.swipeIndex + 1 }}/{{ previewData.entry.swipeCount }})
          </span>
        </div>

        <div v-if="previewData.siblings.length > 1" class="flex flex-wrap items-center gap-1.5">
          <span class="text-[11px] opacity-60 mr-0.5 shrink-0">同层 Swipe:</span>
          <button
            v-for="sib in previewData.siblings"
            :key="sib.id"
            type="button"
            class="be-swipe-tab"
            :class="[
              sib.id === previewData.entry.id ? 'is-selected' : '',
              searchResult?.matchById?.has(sib.id) ? 'is-hit' : '',
            ]"
            :title="`查看 Swipe ${sib.swipeIndex + 1}/${sib.swipeCount}${sib.isOnCurrentMainline ? ' · 当前主线' : ''}${sib.childEntryCount > 0 ? ` · 下挂 ${sib.childEntryCount} 条后续` : ''}`"
            @click="emit('select-entry', sib.id)"
          >
            <span class="h-[6px] w-[6px] rounded-full shrink-0" :class="resolveEntryLocation(sib).dotClass" />
            <span class="inline-flex items-baseline gap-1 leading-none">
              <span>{{ sib.swipeIndex + 1 }}</span>
              <span v-if="sib.childEntryCount > 0" class="text-[10px] font-normal opacity-65">+{{ sib.childEntryCount }}</span>
            </span>
          </button>
        </div>
      </div>

      <div ref="previewBodyRef" class="flex-1 overflow-y-auto px-[18px] py-3.5 pb-5 flex flex-col gap-3">
        <div
          v-if="previewData.contextMatches && previewData.contextMatches.length > 0"
          class="rounded-lg border border-[rgba(56,189,248,0.34)] bg-[rgba(56,189,248,0.06)] p-2.5 flex flex-col gap-1.5"
        >
          <div class="flex items-center justify-between gap-2 text-[11px] font-semibold text-[#7dd3fc]">
            <span>同时间线关联上文 · 跨 {{ previewData.span }} 层</span>
            <span class="font-normal opacity-75">点击跳看对应 Swipe</span>
          </div>
          <button
            v-for="cm in previewData.contextMatches"
            :key="cm.entry.id"
            type="button"
            class="flex flex-col gap-0.5 rounded-md border border-border-soft bg-black/20 px-2.5 py-1.5 text-left transition-colors hover:bg-white/[0.08] cursor-pointer"
            @click="emit('select-entry', cm.entry.id)"
          >
            <div class="flex items-center gap-1.5 text-[11px]">
              <span class="font-mono font-semibold text-[#7dd3fc] tabular-nums">#{{ cm.entry.mesId }}</span>
              <span class="font-semibold text-fg truncate">{{ cm.entry.name }}</span>
              <span v-if="cm.entry.swipeCount > 1" class="font-mono text-[10px] opacity-70 tabular-nums">
                Swipe {{ cm.entry.swipeIndex + 1 }}/{{ cm.entry.swipeCount }}
              </span>
              <span class="ml-auto font-mono text-[10px] opacity-60 tabular-nums">上 {{ cm.floorDelta }} 层</span>
            </div>
            <div class="line-clamp-2 break-words text-xs leading-[1.45] opacity-85">
              <em v-if="cm.snippetFromReasoning" class="not-italic font-medium text-fg-muted mr-1">[思考]</em>
              <span v-html="cm.snippetHtml" />
            </div>
          </button>
        </div>

        <details
          v-if="previewData.entry.reasoning"
          :open="previewData.reasoningHit"
          class="group rounded-lg border border-border-soft bg-white/[0.025] overflow-hidden"
        >
          <summary class="flex items-center gap-1.5 px-2.5 py-2 cursor-pointer text-xs font-semibold opacity-80 select-none list-none [&::-webkit-details-marker]:hidden hover:bg-white/[0.03]">
            <ChevronRight class="h-3.5 w-3.5 opacity-60 shrink-0 transition-transform duration-150 group-open:rotate-90" />
            <Brain class="h-3.5 w-3.5 opacity-70 shrink-0" />
            <span>
              思考过程 · {{ previewData.entry.reasoning.length }} 字{{ previewData.reasoningHit ? ' · 含搜索命中' : '' }}
            </span>
          </summary>
          <div
            class="border-t border-border-soft px-3 py-2.5 whitespace-pre-wrap break-words text-[12.5px] leading-[1.6] opacity-78"
            v-html="previewData.reasoningHtml"
          />
        </details>

        <div
          v-if="previewData.textHtml"
          class="whitespace-pre-wrap break-words text-[13.5px] leading-[1.72] text-fg select-text"
          v-html="previewData.textHtml"
        />
        <div v-else class="text-xs opacity-50">空消息</div>
      </div>

      <div class="flex items-center justify-between gap-2.5 border-t border-border-soft bg-white/[0.02] px-4 py-2.5 shrink-0">
        <div class="flex items-center gap-2.5">
          <DropdownMenuRoot v-model:open="menuOpen" :modal="false">
            <DropdownMenuTrigger as-child>
              <button
                ref="menuTriggerRef"
                type="button"
                class="inline-flex h-[30px] w-[30px] items-center justify-center rounded-[7px] border cursor-pointer transition-all"
                :class="
                  menuOpen
                    ? 'border-border-soft bg-white/[0.1] opacity-100'
                    : 'border-transparent bg-transparent opacity-55 hover:opacity-95 hover:bg-white/[0.08] hover:border-border-soft'
                "
                title="更多节点操作"
              >
                <MoreHorizontal class="h-4 w-4" />
              </button>
            </DropdownMenuTrigger>
            <DropdownMenuPortal :to="portalTarget">
              <DropdownMenuContent
                side="top"
                align="start"
                :side-offset="6"
                class="stk-pop-in min-w-[172px] rounded-[9px] border border-border-strong bg-surface p-1.5 text-fg shadow-[0_12px_30px_rgba(0,0,0,0.52)] z-[10050] outline-none"
                @interact-outside="e => { if (isEventInsideElement(e, menuTriggerRef)) e.preventDefault(); }"
              >
                <DropdownMenuLabel class="px-2 py-1 text-[10.5px] tracking-[0.03em] opacity-48 select-none">
                  节点管理
                </DropdownMenuLabel>
                <DropdownMenuItem
                  class="flex items-center gap-2 rounded-md px-2.5 py-1.5 text-[12.5px] opacity-85 outline-none cursor-pointer data-[highlighted]:opacity-100 data-[highlighted]:bg-[rgba(251,191,36,0.12)] data-[highlighted]:text-[#fde68a]"
                  @select="emit('open-confirm', 'detach', previewData.entry)"
                >
                  <GitFork class="h-3.5 w-3.5 opacity-75" />
                  <span>独立为新聊天…</span>
                </DropdownMenuItem>
                <DropdownMenuItem
                  class="flex items-center gap-2 rounded-md px-2.5 py-1.5 text-[12.5px] opacity-85 outline-none cursor-pointer data-[highlighted]:opacity-100 data-[highlighted]:bg-[rgba(239,68,68,0.14)] data-[highlighted]:text-[#fecaca]"
                  @select="emit('open-confirm', 'delete', previewData.entry)"
                >
                  <Trash2 class="h-3.5 w-3.5 opacity-75" />
                  <span>删除节点…</span>
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenuPortal>
          </DropdownMenuRoot>

          <div v-if="previewData.totalMatches > 0" class="flex items-center gap-1.5 font-mono text-xs tabular-nums">
            <span>{{ Math.max(1, currentMatchIdx + 1) }} / {{ previewData.totalMatches }}</span>
            <button
              type="button"
              class="be-mini-btn px-1.5"
              title="上一个匹配"
              @click="focusPreviewMatch(currentMatchIdx - 1)"
            >
              <ChevronUp class="h-3.5 w-3.5" />
            </button>
            <button
              type="button"
              class="be-mini-btn px-1.5"
              title="下一个匹配"
              @click="focusPreviewMatch(currentMatchIdx + 1)"
            >
              <ChevronDown class="h-3.5 w-3.5" />
            </button>
          </div>
        </div>

        <div class="flex items-center gap-2">
          <button type="button" class="be-btn" @click="emit('copy-text', previewData.entry.text)">
            <Copy class="h-3.5 w-3.5" />
            <span>复制正文</span>
          </button>
          <button
            type="button"
            class="be-btn is-action"
            :disabled="!previewData.canJump"
            :title="previewData.jumpTitle"
            @click="emit('jump', previewData.entry)"
          >
            <ExternalLink class="h-3.5 w-3.5" />
            <span>{{ previewData.jumpLabel }}</span>
          </button>
        </div>
      </div>
    </template>
  </div>
</template>

<style scoped>
.be-mini-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 4px;
  padding: 2px 8px;
  border-radius: 6px;
  border: 1px solid var(--stk-border-soft);
  background: rgba(255, 255, 255, 0.04);
  color: inherit;
  font-size: 11px;
  opacity: 0.82;
  cursor: pointer;
  transition: background 0.14s ease, opacity 0.14s ease;
}

.be-mini-btn:hover {
  opacity: 1;
  background: rgba(255, 255, 255, 0.1);
}

.be-pill {
  display: inline-flex;
  align-items: center;
  padding: 1px 6px;
  border-radius: 999px;
  font-size: 10.5px;
  line-height: 1.4;
  white-space: nowrap;
  flex-shrink: 0;
  font-family: ui-monospace, 'SF Mono', Menlo, Consolas, monospace;
}

.be-swipe-tab {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 5px;
  min-width: 34px;
  min-height: 24px;
  padding: 2px 8px 2px 7px;
  border-radius: 6px;
  border: 1px solid var(--stk-border-soft);
  background: rgba(255, 255, 255, 0.04);
  color: inherit;
  font-size: 11.5px;
  line-height: 1;
  font-variant-numeric: tabular-nums;
  font-family: ui-monospace, 'SF Mono', Menlo, Consolas, monospace;
  cursor: pointer;
  transition: background 0.14s ease, border-color 0.14s ease;
}

.be-swipe-tab:hover {
  background: rgba(255, 255, 255, 0.1);
  border-color: var(--stk-border);
}

.be-swipe-tab.is-selected {
  border-color: var(--stk-accent-border);
  background: var(--stk-accent-soft);
  font-weight: 700;
}

.be-swipe-tab.is-hit {
  border-color: rgba(250, 204, 21, 0.55);
  box-shadow: inset 0 -1.5px 0 rgba(250, 204, 21, 0.72);
}

.be-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  padding: 6px 12px;
  border-radius: 8px;
  border: 1px solid var(--stk-border-soft);
  background: rgba(255, 255, 255, 0.04);
  color: var(--stk-fg-muted);
  font-size: 12.5px;
  line-height: 1.25;
  cursor: pointer;
  transition: background 0.14s ease, border-color 0.14s ease, color 0.14s ease;
}

.be-btn:hover:not(:disabled) {
  background: rgba(255, 255, 255, 0.1);
  border-color: var(--stk-border);
  color: var(--stk-fg);
}

.be-btn:disabled {
  opacity: 0.42;
  cursor: not-allowed;
}

.be-btn.is-action {
  border-color: var(--stk-border-strong);
  background: rgba(255, 255, 255, 0.1);
  color: var(--stk-fg);
  font-weight: 500;
}

.be-btn.is-action:hover:not(:disabled) {
  background: rgba(255, 255, 255, 0.17);
  border-color: var(--stk-border-strong);
}

:deep(mark.stk-mark) {
  background: rgba(250, 204, 21, 0.34);
  color: inherit;
  border-radius: 3px;
  padding: 0 2px;
}

:deep(mark.stk-mark.is-current-match) {
  background: #f59e0b;
  color: #111827;
  box-shadow: 0 0 0 2px rgba(245, 158, 11, 0.45);
}
</style>
