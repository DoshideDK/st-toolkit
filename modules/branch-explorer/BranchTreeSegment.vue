<script setup>
import { computed } from 'vue';
import { ChevronUp, EyeOff, GitBranch, MoreHorizontal } from '@lucide/vue';
import BranchEntryCard from './BranchEntryCard.vue';

const props = defineProps({
  items: { type: Array, default: () => [] },
  segmentKey: { type: String, required: true },
  subtreeHitMap: { type: Object, required: true },
  selectedId: { type: String, default: null },
  searchResult: { type: Object, default: null },
  roleFilter: { type: String, default: 'all' },
  scopeFilter: { type: String, default: 'all' },
  onlyBranchPoints: { type: Boolean, default: false },
  expandedSwipes: { type: Object, required: true },
  collapsedSwipes: { type: Object, required: true },
  expandedLinearFolds: { type: Object, required: true },
});

const emit = defineEmits(['select', 'toggle-swipe', 'toggle-fold']);

const blocks = computed(() => {
  const queryActive = Boolean(props.searchResult?.compiled?.active);
  const out = [];
  let linearRun = [];

  const flushLinear = runIdx => {
    if (!linearRun.length) return;
    const first = linearRun[0].entry;
    const last = linearRun[linearRun.length - 1].entry;
    const foldKey = `${props.segmentKey}:L:${first.mesId}-${last.mesId}:${runIdx}`;
    const hitCount = queryActive
      ? linearRun.filter(
          it =>
            props.searchResult.matchById.has(it.entry.id) ||
            props.searchResult.contextHitById?.has(it.entry.id),
        ).length
      : 0;
    const hasSelected = linearRun.some(it => it.entry.id === props.selectedId);
    const canCollapse = linearRun.length >= 2 || props.onlyBranchPoints;
    const folded =
      canCollapse && !props.expandedLinearFolds.has(foldKey) && hitCount === 0 && !hasSelected;
    const rangeLabel =
      first.mesId === last.mesId
        ? `#${first.mesId} · 1 条无分叉消息`
        : `#${first.mesId} ~ #${last.mesId} · ${linearRun.length} 条连续消息`;

    out.push({
      type: 'linear-run',
      key: foldKey,
      foldKey,
      first,
      last,
      items: linearRun,
      canCollapse,
      folded,
      hitCount,
      rangeLabel,
    });
    linearRun = [];
  };

  props.items.forEach((item, idx) => {
    if (item.kind === 'linear') {
      linearRun.push(item);
      return;
    }
    flushLinear(idx);
    out.push({
      type: 'branch',
      key: `${props.segmentKey}:B:${item.mesId}:${idx}`,
      item,
    });
  });

  flushLinear(props.items.length);
  return out;
});

function isSwipeExpanded(sw) {
  if (!sw.children.length) return false;
  if (props.expandedSwipes.has(sw.entry.id)) return true;
  if (props.collapsedSwipes.has(sw.entry.id)) return false;
  const hits = props.subtreeHitMap.get(sw.entry.id);
  if (hits && hits.childHits > 0) return true;
  return Boolean(sw.entry.isOnCurrentMainline);
}
</script>

<template>
  <div class="flex flex-col gap-1.5">
    <template v-for="block in blocks" :key="block.key">
      <template v-if="block.type === 'linear-run'">
        <button
          v-if="block.folded"
          type="button"
          class="flex w-full items-center gap-2 rounded-[7px] border border-dashed border-border-soft bg-white/[0.025] px-2.5 py-1.5 text-left text-[11.5px] opacity-78 cursor-pointer transition-all hover:opacity-100 hover:bg-white/[0.06]"
          @click="emit('toggle-fold', block.foldKey)"
        >
          <MoreHorizontal class="h-3.5 w-3.5 opacity-75 shrink-0" />
          <span>展开 {{ block.rangeLabel }}</span>
        </button>

        <div v-else class="flex flex-col gap-1">
          <button
            v-if="block.canCollapse && block.hitCount === 0"
            type="button"
            class="inline-flex self-start items-center gap-1.5 px-1.5 py-0.5 text-[11px] opacity-65 cursor-pointer hover:opacity-100"
            @click="emit('toggle-fold', block.foldKey)"
          >
            <ChevronUp class="h-3 w-3" />
            <span>收起 #{{ block.first.mesId }} ~ #{{ block.last.mesId }} · {{ block.items.length }} 条</span>
          </button>

          <BranchEntryCard
            v-for="it in block.items"
            :key="it.entry.id"
            :entry="it.entry"
            :selected="selectedId === it.entry.id"
            :search-result="searchResult"
            :role-filter="roleFilter"
            :scope-filter="scopeFilter"
            @select="id => emit('select', id)"
          />
        </div>
      </template>

      <!-- 轻盈导引线结构，不套厚重外框 -->
      <div v-else class="flex flex-col gap-1.5 mt-0.5">
        <div class="flex items-center gap-1.5 px-1.5 py-0.5 text-[11.5px] font-semibold opacity-82">
          <GitBranch class="h-3.5 w-3.5 opacity-65 shrink-0" />
          <span class="truncate">#{{ block.item.mesId }} · {{ block.item.name }}</span>
          <EyeOff v-if="block.item.isSystem" class="h-3 w-3 opacity-55 shrink-0" title="该楼层已被隐藏" />
          <span class="rounded-full bg-white/[0.08] px-1.5 py-0.5 font-mono text-[10.5px] font-medium">
            {{ block.item.swipes.length }} Swipes
          </span>
        </div>

        <div class="ml-1.5 flex flex-col gap-1.5 border-l-2 border-border-soft pl-2.5">
          <template v-for="sw in block.item.swipes" :key="sw.entry.id">
            <BranchEntryCard
              :entry="sw.entry"
              :selected="selectedId === sw.entry.id"
              :search-result="searchResult"
              :role-filter="roleFilter"
              :scope-filter="scopeFilter"
              :is-branch-swipe="true"
              :has-children="sw.children.length > 0"
              :is-expanded="isSwipeExpanded(sw)"
              :subtree-hits="subtreeHitMap.get(sw.entry.id) || null"
              @select="id => emit('select', id)"
              @toggle-swipe="(id, exp) => emit('toggle-swipe', id, exp)"
            />

            <div
              v-if="sw.children.length > 0 && isSwipeExpanded(sw)"
              class="ml-2 mt-1 flex flex-col gap-1.5 border-l-[1.5px] border-dashed border-border-soft pl-3.5"
            >
              <BranchTreeSegment
                :items="sw.children"
                :segment-key="sw.entry.id"
                :subtree-hit-map="subtreeHitMap"
                :selected-id="selectedId"
                :search-result="searchResult"
                :role-filter="roleFilter"
                :scope-filter="scopeFilter"
                :only-branch-points="onlyBranchPoints"
                :expanded-swipes="expandedSwipes"
                :collapsed-swipes="collapsedSwipes"
                :expanded-linear-folds="expandedLinearFolds"
                @select="id => emit('select', id)"
                @toggle-swipe="(id, exp) => emit('toggle-swipe', id, exp)"
                @toggle-fold="key => emit('toggle-fold', key)"
              />
            </div>
          </template>
        </div>
      </div>
    </template>
  </div>
</template>
