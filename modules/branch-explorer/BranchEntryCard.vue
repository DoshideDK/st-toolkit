<script setup>
import { computed } from 'vue';
import { ChevronDown, ChevronRight, EyeOff } from '@lucide/vue';
import { buildSnippetHtml, passesFilters } from './search.js';

const props = defineProps({
  entry: { type: Object, required: true },
  selected: { type: Boolean, default: false },
  searchResult: { type: Object, default: null },
  roleFilter: { type: String, default: 'all' },
  scopeFilter: { type: String, default: 'all' },
  isBranchSwipe: { type: Boolean, default: false },
  hasChildren: { type: Boolean, default: false },
  isExpanded: { type: Boolean, default: false },
  subtreeHits: { type: Object, default: null },
  showTrail: { type: Boolean, default: false },
  showChatBadge: { type: Boolean, default: false },
});

const emit = defineEmits(['select', 'toggle-swipe']);

const loc = computed(() => {
  if (props.entry.isOnCurrentMainline) {
    return { label: '当前主线', dotClass: 'bg-emerald-400', badgeClass: 'border-emerald-400/35 bg-emerald-400/12 text-emerald-300' };
  }
  if (props.entry.isSameFloorAltSwipe) {
    return { label: '同层 Swipe', dotClass: 'bg-sky-400', badgeClass: 'border-sky-400/35 bg-sky-400/12 text-sky-300' };
  }
  return { label: '隐藏分支', dotClass: 'bg-amber-400', badgeClass: 'border-amber-400/35 bg-amber-400/12 text-amber-300' };
});

const queryActive = computed(() => Boolean(props.searchResult?.compiled?.active));
const matchInfo = computed(() => props.searchResult?.matchById?.get(props.entry.id) || null);
const filterPass = computed(() => passesFilters(props.entry, { role: props.roleFilter, scope: props.scopeFilter }));
const isDimmed = computed(
  () => (queryActive.value && !matchInfo.value && !(props.subtreeHits && props.subtreeHits.childHits > 0)) || !filterPass.value,
);

const snippetHtml = computed(() => {
  if (matchInfo.value) {
    return matchInfo.value.snippetFromReasoning
      ? `<em class="text-fg-muted not-italic font-medium">[思考]</em> ${matchInfo.value.snippetHtml}`
      : matchInfo.value.snippetHtml;
  }
  return buildSnippetHtml(props.entry.text, null, { maxLen: 120 });
});

const trailText = computed(() => {
  if (!props.showTrail || !Array.isArray(props.entry.trail) || props.entry.trail.length === 0) return '';
  return props.entry.trail.map(t => `#${t.mesId}(${t.swipeIndex + 1}/${t.swipeCount})`).join(' → ');
});
</script>

<template>
  <div
    :data-entry-id="entry.id"
    class="group flex flex-col gap-1 rounded-xl border px-3 py-2 cursor-pointer transition-colors"
    :class="[
      selected
        ? 'border-accent-border bg-accent-subtle shadow-sm'
        : matchInfo
          ? 'border-amber-400/40 bg-amber-400/8 hover:bg-amber-400/14'
          : 'border-border-soft bg-surface-elevated hover:border-border-strong hover:bg-surface-hover',
      isDimmed ? 'opacity-45' : '',
    ]"
    @click="emit('select', entry.id)"
  >
    <div class="flex flex-wrap items-center gap-1.5 min-w-0">
      <button
        v-if="isBranchSwipe && hasChildren"
        type="button"
        class="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-md text-fg-muted hover:bg-surface-hover hover:text-fg"
        :title="isExpanded ? '收起子分支' : '展开子分支'"
        @click.stop="emit('toggle-swipe', entry.id, isExpanded)"
      >
        <ChevronDown v-if="isExpanded" class="h-3.5 w-3.5" />
        <ChevronRight v-else class="h-3.5 w-3.5" />
      </button>

      <span class="h-2 w-2 shrink-0 rounded-full" :class="loc.dotClass" :title="loc.label" />
      <span class="font-mono text-[11px] font-semibold text-fg-muted">#{{ entry.mesId }}</span>
      <span class="truncate text-xs font-medium text-fg max-w-[150px]">{{ entry.name }}</span>
      <EyeOff v-if="entry.isSystem" class="h-3 w-3 shrink-0 text-fg-dim" title="该楼层已被隐藏" />

      <span v-if="entry.swipeCount > 1" class="stk-badge text-[10px]" :class="loc.badgeClass">
        Swipe {{ entry.swipeIndex + 1 }}/{{ entry.swipeCount }}
      </span>
      <span v-else-if="showTrail" class="stk-badge text-[10px]" :class="loc.badgeClass">
        {{ loc.label }}
      </span>

      <span
        v-if="isBranchSwipe && entry.childEntryCount > 0"
        class="stk-badge text-[10px]"
        :title="`该分支下共有 ${entry.childEntryCount} 条后续条目`"
      >
        +{{ entry.childEntryCount }}
      </span>

      <span v-if="matchInfo" class="stk-badge text-[10px] border-amber-400/45 bg-amber-400/16 text-amber-200">
        命中 {{ matchInfo.matchCount }}
      </span>
      <span
        v-else-if="subtreeHits && subtreeHits.childHits > 0 && !isExpanded"
        class="stk-badge text-[10px] border-amber-400/35 bg-amber-400/10 text-amber-300"
      >
        子树命中 {{ subtreeHits.childHits }}
      </span>

      <span
        v-if="showChatBadge && entry.chatFile"
        class="stk-badge text-[10px] max-w-[140px] truncate"
        :class="entry.isCurrentChat ? 'border-emerald-400/40 text-emerald-300' : ''"
        :title="entry.chatFile"
      >
        {{ entry.isCurrentChat ? '当前聊天' : entry.chatFile }}
      </span>
    </div>

    <div
      v-if="snippetHtml"
      class="line-clamp-2 break-words text-xs leading-relaxed text-fg-muted"
      v-html="snippetHtml"
    />
    <div v-else class="text-xs text-fg-dim">空消息</div>

    <div v-if="trailText" class="truncate font-mono text-[10px] text-fg-dim" :title="trailText">
      路径: {{ trailText }}
    </div>
  </div>
</template>
