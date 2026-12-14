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
    return {
      label: '当前主线',
      dotClass: 'bg-[#4ade80] shadow-[0_0_6px_rgba(74,222,128,0.55)]',
      badgeClass: 'bg-[rgba(74,222,128,0.16)] text-[#86efac]',
    };
  }
  if (props.entry.isSameFloorAltSwipe) {
    return {
      label: '同层 Swipe',
      dotClass: 'bg-[#60a5fa]',
      badgeClass: 'bg-[rgba(96,165,250,0.18)] text-[#93c5fd]',
    };
  }
  return {
    label: '隐藏分支',
    dotClass: 'bg-[#c084fc]',
    badgeClass: 'bg-[rgba(192,132,252,0.18)] text-[#d8b4fe]',
  };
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
    class="be-card flex flex-col gap-1 rounded-lg border px-2.5 py-2 cursor-pointer transition-colors"
    :class="[
      selected
        ? 'be-card-selected'
        : matchInfo
          ? 'border-[rgba(250,204,21,0.52)] bg-white/[0.035] hover:bg-white/[0.075]'
          : 'border-border-soft bg-white/[0.03] hover:bg-white/[0.07]',
      isDimmed ? 'opacity-45' : '',
    ]"
    @click="emit('select', entry.id)"
  >
    <div class="flex flex-wrap items-center gap-1.5 min-w-0">
      <button
        v-if="isBranchSwipe && hasChildren"
        type="button"
        class="inline-flex h-[18px] w-[18px] shrink-0 items-center justify-center rounded bg-white/[0.06] text-fg-muted hover:bg-white/[0.16] hover:text-fg cursor-pointer"
        :title="isExpanded ? '收起子分支' : '展开子分支'"
        @click.stop="emit('toggle-swipe', entry.id, isExpanded)"
      >
        <ChevronDown v-if="isExpanded" class="h-3 w-3" />
        <ChevronRight v-else class="h-3 w-3" />
      </button>

      <span class="h-[7px] w-[7px] shrink-0 rounded-full" :class="loc.dotClass" :title="loc.label" />
      <span class="font-mono text-[11px] font-semibold opacity-85 shrink-0">#{{ entry.mesId }}</span>
      <span class="truncate text-xs font-semibold text-fg max-w-[150px]">{{ entry.name }}</span>
      <EyeOff v-if="entry.isSystem" class="h-3 w-3 shrink-0 opacity-55" title="该楼层已被隐藏" />

      <span v-if="entry.swipeCount > 1" class="be-pill" :class="loc.badgeClass">
        Swipe {{ entry.swipeIndex + 1 }}/{{ entry.swipeCount }}
      </span>
      <span v-else-if="showTrail" class="be-pill" :class="loc.badgeClass">
        {{ loc.label }}
      </span>

      <span
        v-if="isBranchSwipe && entry.childEntryCount > 0"
        class="be-pill bg-white/[0.08] text-fg-muted"
        :title="`该分支下共有 ${entry.childEntryCount} 条后续条目`"
      >
        +{{ entry.childEntryCount }}
      </span>

      <span v-if="matchInfo" class="be-pill bg-[rgba(250,204,21,0.22)] text-[#fde047]">
        命中 {{ matchInfo.matchCount }}
      </span>
      <span
        v-else-if="subtreeHits && subtreeHits.childHits > 0 && !isExpanded"
        class="be-pill bg-[rgba(250,204,21,0.12)] text-[#fef08a]"
      >
        子树命中 {{ subtreeHits.childHits }}
      </span>

      <span
        v-if="showChatBadge && entry.chatFile"
        class="be-pill max-w-[150px] truncate"
        :class="entry.isCurrentChat ? 'bg-[rgba(74,222,128,0.14)] text-[#86efac]' : 'bg-white/[0.1] text-fg-muted'"
        :title="entry.chatFile"
      >
        {{ entry.isCurrentChat ? '当前聊天' : entry.chatFile }}
      </span>
    </div>

    <div
      v-if="snippetHtml"
      class="line-clamp-2 break-words text-xs leading-[1.45] opacity-82"
      v-html="snippetHtml"
    />
    <div v-else class="text-xs opacity-50">空消息</div>

    <div v-if="trailText" class="truncate font-mono text-[10.5px] opacity-58" :title="trailText">
      路径: {{ trailText }}
    </div>
  </div>
</template>

<style scoped>
.be-card-selected {
  border-color: var(--stk-accent);
  background: color-mix(in srgb, var(--stk-accent) 16%, rgba(255, 255, 255, 0.04));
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
</style>
