<script setup>
import { computed } from 'vue';
import { ChevronDown, ChevronRight, EyeOff } from '@lucide/vue';
import { resolveEntryLocation } from './entry-meta.js';
import { buildSnippetHtml, formatEntryTime, passesFilters } from './search.js';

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

const loc = computed(() => resolveEntryLocation(props.entry));

const queryActive = computed(() => Boolean(props.searchResult?.compiled?.active));
const matchInfo = computed(() => props.searchResult?.matchById?.get(props.entry.id) || null);
const contextHit = computed(() =>
  !matchInfo.value ? props.searchResult?.contextHitById?.get(props.entry.id) || null : null,
);
const filterPass = computed(() => passesFilters(props.entry, { role: props.roleFilter, scope: props.scopeFilter }));
const isDimmed = computed(
  () =>
    (queryActive.value &&
      !matchInfo.value &&
      !contextHit.value &&
      !(props.subtreeHits && props.subtreeHits.childHits > 0)) ||
    !filterPass.value,
);

const snippetHtml = computed(() => {
  if (matchInfo.value) {
    return matchInfo.value.snippetFromReasoning
      ? `<em class="text-fg-muted not-italic font-medium">[思考]</em> ${matchInfo.value.snippetHtml}`
      : matchInfo.value.snippetHtml;
  }
  if (contextHit.value) {
    return contextHit.value.snippetFromReasoning
      ? `<em class="text-fg-muted not-italic font-medium">[思考]</em> ${contextHit.value.snippetHtml}`
      : contextHit.value.snippetHtml;
  }
  return buildSnippetHtml(props.entry.text, null, { maxLen: 120 });
});

const visibleContextMatches = computed(() => {
  const list = matchInfo.value?.contextMatches;
  if (!Array.isArray(list) || list.length === 0) return [];
  return list.slice(0, 2);
});

const extraContextCount = computed(() => {
  const len = matchInfo.value?.contextMatches?.length || 0;
  return len > 2 ? len - 2 : 0;
});

const formattedTime = computed(() => formatEntryTime(props.entry));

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
          : contextHit
            ? 'border-[rgba(56,189,248,0.42)] bg-white/[0.03] hover:bg-white/[0.07]'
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
      <span class="font-mono text-[11px] font-semibold opacity-85 shrink-0 tabular-nums">#{{ entry.mesId }}</span>
      <span class="truncate text-xs font-semibold text-fg max-w-[150px]">{{ entry.name }}</span>
      <EyeOff v-if="entry.isSystem" class="h-3 w-3 shrink-0 opacity-55" title="该楼层已被隐藏" />

      <span v-if="entry.swipeCount > 1" class="be-pill tabular-nums" :class="loc.badgeClass">
        Swipe {{ entry.swipeIndex + 1 }}/{{ entry.swipeCount }}
      </span>
      <span v-else-if="showTrail" class="be-pill" :class="loc.badgeClass">
        {{ loc.label }}
      </span>

      <span
        v-if="isBranchSwipe && entry.childEntryCount > 0"
        class="be-pill bg-white/[0.08] text-fg-muted"
        :title="`该分支下共有 ${entry.childEntryCount} 条后续 Swipe`"
      >
        +{{ entry.childEntryCount }}
      </span>

      <span
        v-if="matchInfo && matchInfo.matchCount > 0"
        class="be-pill bg-[rgba(250,204,21,0.22)] text-[#fde047]"
      >
        命中 {{ matchInfo.matchCount }}
      </span>
      <span
        v-else-if="matchInfo && matchInfo.filterOnly"
        class="be-pill bg-[rgba(250,204,21,0.18)] text-[#fde047]"
      >
        已匹配
      </span>
      <span
        v-if="matchInfo?.isCrossFloor"
        class="be-pill bg-[rgba(56,189,248,0.18)] text-[#7dd3fc]"
        :title="`同时间线跨 ${matchInfo.span} 层拼齐关键词`"
      >
        跨 {{ matchInfo.span }} 层
      </span>
      <span
        v-else-if="contextHit"
        class="be-pill bg-[rgba(56,189,248,0.16)] text-[#7dd3fc]"
      >
        关联上文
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

      <span
        v-if="formattedTime"
        class="ml-auto font-mono text-[10px] text-fg-dim tabular-nums shrink-0"
        :title="entry.sendDate || ''"
      >
        {{ formattedTime }}
      </span>
    </div>

    <div
      v-if="visibleContextMatches.length > 0"
      class="flex flex-col gap-0.5 border-l-2 border-[rgba(56,189,248,0.48)] pl-2 text-[11px] leading-[1.38] text-fg-muted"
    >
      <div
        v-for="cm in visibleContextMatches"
        :key="cm.entry.id"
        class="truncate"
      >
        <span class="font-mono text-[10px] text-[#7dd3fc] mr-1">↑ #{{ cm.entry.mesId }} {{ cm.entry.name }}:</span>
        <em v-if="cm.snippetFromReasoning" class="not-italic font-medium opacity-75 mr-1">[思考]</em>
        <span v-html="cm.snippetHtml" />
      </div>
      <div v-if="extraContextCount > 0" class="text-[10px] opacity-65">
        另有 {{ extraContextCount }} 条同时间线关联上文
      </div>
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
