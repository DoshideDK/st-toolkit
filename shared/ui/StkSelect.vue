<script setup>
/**
 * 统一非阻塞下拉选择器，基于 Reka UI PopoverRoot (:modal="false")。
 * 规避 Reka SelectContent 无条件触发 useHideOthers / useBodyScrollLock 及禁止空值的问题，
 * 原生支持空值项、实时搜索过滤、懒加载刷新与自由输入（combobox）模式。
 */
import { computed, inject, nextTick, ref, watch } from 'vue';
import { PopoverContent, PopoverPortal, PopoverRoot, PopoverTrigger } from 'reka-ui';
import { Check, ChevronDown, Search, X } from '@lucide/vue';
import { PORTAL_TARGET_KEY, isEventInsideElement } from '../vue-host.js';

const AUTO_SEARCH_THRESHOLD = 12;
const MAX_VISIBLE_OPTIONS = 200;

const props = defineProps({
  modelValue: { type: String, default: '' },
  options: { type: Array, default: () => [] },
  placeholder: { type: String, default: '请选择' },
  emptyLabel: { type: String, default: '' },
  searchable: { type: [Boolean, String], default: 'auto' },
  searchPlaceholder: { type: String, default: '搜索...' },
  allowCustom: { type: Boolean, default: false },
  disabled: { type: Boolean, default: false },
  align: { type: String, default: 'start' },
  triggerClass: { type: String, default: '' },
  zIndex: { type: Number, default: 10090 },
});

const emit = defineEmits(['update:modelValue', 'open']);
const portalTarget = inject(PORTAL_TARGET_KEY, undefined);

const open = ref(false);
const query = ref('');
const highlightIndex = ref(0);
const triggerRef = ref(null);
const searchInputRef = ref(null);

const normalizedOptions = computed(() => {
  const list = [];
  if (props.emptyLabel) {
    list.push({ value: '', label: props.emptyLabel, title: '' });
  }
  for (const item of props.options || []) {
    if (!item) continue;
    const value = String(item.value ?? '');
    if (props.emptyLabel && value === '') continue;
    list.push({
      value,
      label: String(item.label ?? value),
      title: String(item.title ?? ''),
      disabled: Boolean(item.disabled),
    });
  }
  return list;
});

const showSearch = computed(() => {
  if (props.allowCustom) return true;
  if (props.searchable === true) return true;
  if (props.searchable === false) return false;
  return normalizedOptions.value.length >= AUTO_SEARCH_THRESHOLD;
});

const filteredOptions = computed(() => {
  const q = query.value.trim().toLowerCase();
  const base = !q
    ? normalizedOptions.value
    : normalizedOptions.value.filter(
        item => item.label.toLowerCase().includes(q) || item.value.toLowerCase().includes(q),
      );
  return base.slice(0, MAX_VISIBLE_OPTIONS);
});

const customCandidate = computed(() => {
  if (!props.allowCustom) return '';
  const trimmed = query.value.trim();
  if (!trimmed) return '';
  const exact = normalizedOptions.value.some(opt => opt.value === trimmed);
  return exact ? '' : trimmed;
});

const displayEntries = computed(() => {
  const entries = filteredOptions.value.map(item => ({ ...item, isCustom: false }));
  if (customCandidate.value) {
    entries.unshift({
      value: customCandidate.value,
      label: `使用「${customCandidate.value}」`,
      title: customCandidate.value,
      disabled: false,
      isCustom: true,
    });
  }
  return entries;
});

const selectedDisplay = computed(() => {
  const val = String(props.modelValue ?? '');
  const hit = normalizedOptions.value.find(item => item.value === val);
  if (hit) {
    return { text: hit.label, isPlaceholder: val === '' && !props.emptyLabel };
  }
  if (val === '') {
    return { text: props.emptyLabel || props.placeholder, isPlaceholder: !props.emptyLabel };
  }
  return { text: val, isPlaceholder: false };
});

function selectValue(val) {
  emit('update:modelValue', String(val ?? ''));
  open.value = false;
}

function handleOpenChange(next) {
  open.value = next;
  if (next) {
    query.value = '';
    const idx = normalizedOptions.value.findIndex(item => item.value === String(props.modelValue ?? ''));
    highlightIndex.value = idx >= 0 ? idx : 0;
    emit('open');
  }
}

watch([open, searchInputRef], ([isOpen, el]) => {
  if (isOpen && showSearch.value && el) {
    nextTick(() => el.focus?.({ preventScroll: true }));
  }
});

watch(displayEntries, list => {
  if (highlightIndex.value >= list.length) {
    highlightIndex.value = Math.max(0, list.length - 1);
  }
});

function handleKeydown(e) {
  const list = displayEntries.value;
  if (e.key === 'ArrowDown') {
    e.preventDefault();
    e.stopPropagation();
    if (list.length > 0) highlightIndex.value = (highlightIndex.value + 1) % list.length;
  } else if (e.key === 'ArrowUp') {
    e.preventDefault();
    e.stopPropagation();
    if (list.length > 0) highlightIndex.value = (highlightIndex.value - 1 + list.length) % list.length;
  } else if (e.key === 'Enter') {
    e.preventDefault();
    e.stopPropagation();
    const target = list[highlightIndex.value];
    if (target && !target.disabled) {
      selectValue(target.value);
    } else if (props.allowCustom && query.value.trim()) {
      selectValue(query.value.trim());
    }
  } else if (e.key === 'Escape') {
    e.preventDefault();
    e.stopPropagation();
    open.value = false;
    triggerRef.value?.focus?.({ preventScroll: true });
  }
}
</script>

<template>
  <PopoverRoot :open="open" :modal="false" @update:open="handleOpenChange">
    <PopoverTrigger as-child>
      <button
        ref="triggerRef"
        type="button"
        :disabled="disabled"
        class="inline-flex h-[30px] w-full min-w-0 items-center justify-between gap-1.5 rounded-[6px] border border-border bg-black/26 px-2.5 text-left text-xs text-fg outline-none transition-colors cursor-pointer hover:border-border-strong hover:bg-black/32 focus-visible:border-accent-border disabled:opacity-45 disabled:cursor-not-allowed"
        :class="[open ? 'border-accent-border bg-black/34' : '', triggerClass]"
        :title="selectedDisplay.text"
      >
        <span class="min-w-0 flex-1 truncate" :class="selectedDisplay.isPlaceholder ? 'text-fg-dim' : ''">
          {{ selectedDisplay.text }}
        </span>
        <ChevronDown
          class="h-3.5 w-3.5 shrink-0 text-fg-muted transition-transform duration-150"
          :class="open ? 'rotate-180' : ''"
        />
      </button>
    </PopoverTrigger>

    <PopoverPortal :to="portalTarget">
      <PopoverContent
        side="bottom"
        :align="align"
        :side-offset="4"
        :collision-padding="8"
        class="stk-pop-in flex flex-col gap-1.5 min-w-[var(--reka-popover-trigger-width)] max-w-[min(320px,88vw)] rounded-[10px] border border-border-strong bg-surface p-1.5 text-fg shadow-[0_12px_32px_rgba(0,0,0,0.58)] outline-none"
        :style="{ zIndex }"
        @open-auto-focus="e => { if (showSearch) e.preventDefault(); }"
        @interact-outside="e => { if (isEventInsideElement(e, triggerRef)) e.preventDefault(); }"
        @keydown="handleKeydown"
      >
        <div v-if="showSearch" class="relative flex items-center">
          <Search class="pointer-events-none absolute left-2 h-3.5 w-3.5 text-fg-dim" />
          <input
            ref="searchInputRef"
            v-model="query"
            type="text"
            autocomplete="off"
            :placeholder="allowCustom ? searchPlaceholder || '搜索或输入自定义值...' : searchPlaceholder"
            class="h-[28px] w-full rounded-[6px] border border-border bg-black/34 pl-7 pr-6 text-xs text-fg placeholder:text-fg-dim outline-none transition-colors focus:border-accent-border"
          />
          <button
            v-if="query"
            type="button"
            class="absolute right-1.5 inline-flex h-4 w-4 items-center justify-center rounded text-fg-dim hover:text-fg cursor-pointer"
            title="清空"
            @click="query = ''"
          >
            <X class="h-3 w-3" />
          </button>
        </div>

        <div class="flex max-h-[220px] flex-col gap-0.5 overflow-y-auto" role="listbox">
          <button
            v-for="(item, idx) in displayEntries"
            :key="`${item.isCustom ? '__custom__:' : ''}${item.value}`"
            type="button"
            role="option"
            :aria-selected="item.value === String(modelValue ?? '')"
            :disabled="item.disabled"
            :title="item.title || item.label"
            class="relative flex w-full items-center gap-2 rounded-[6px] py-1.5 pl-6 pr-2 text-left text-xs leading-snug transition-colors outline-none cursor-pointer disabled:opacity-40 disabled:pointer-events-none"
            :class="[
              item.value === String(modelValue ?? '') && !item.isCustom
                ? 'bg-accent-soft text-fg font-semibold'
                : idx === highlightIndex
                  ? 'bg-surface-hover text-fg'
                  : 'text-fg hover:bg-surface-hover',
            ]"
            @mouseenter="highlightIndex = idx"
            @click="selectValue(item.value)"
          >
            <Check
              v-if="item.value === String(modelValue ?? '') && !item.isCustom"
              class="absolute left-1.5 h-3.5 w-3.5 shrink-0 text-accent"
            />
            <span class="min-w-0 flex-1 truncate">{{ item.label }}</span>
          </button>

          <div v-if="displayEntries.length === 0" class="px-2 py-2.5 text-center text-[11px] text-fg-dim">
            {{ normalizedOptions.length === 0 ? '暂无可选项' : '无匹配项' }}
          </div>
        </div>
      </PopoverContent>
    </PopoverPortal>
  </PopoverRoot>
</template>
