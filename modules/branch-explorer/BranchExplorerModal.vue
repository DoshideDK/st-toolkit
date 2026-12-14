<script setup>
import { computed, nextTick, onBeforeUnmount, reactive, ref, shallowRef, watch } from 'vue';
import { useDebounceFn, useEventListener, useWindowSize } from '@vueuse/core';
import { useVirtualizer } from '@tanstack/vue-virtual';
import {
  AlertTriangle,
  ChevronDown,
  ChevronRight,
  ChevronsDown,
  Crosshair,
  GitBranch,
  GitCommitHorizontal,
  List,
  MessageSquare,
  Network,
  RotateCw,
  Search,
  X,
} from '@lucide/vue';
import { bus } from '../../core/bus.js';
import { buildChatBranchTree } from '../../shared/swipe-branch.js';
import { copyTextToClipboard, scrollChatToMessage } from '../../shared/utils.js';
import StkDialog from '../../shared/ui/StkDialog.vue';
import { createAllChatsLoader, getActiveChatContext } from './chat-loader.js';
import { resolveEntryLocation } from './entry-meta.js';
import {
  analyzeMutationImpact,
  executeDeleteEntry,
  executeDetachAsNewChat,
  suggestDetachedChatName,
} from './mutations.js';
import { highlightFullText, passesFilters, searchEntries } from './search.js';
import BranchEntryCard from './BranchEntryCard.vue';
import BranchMutationDialog from './BranchMutationDialog.vue';
import BranchPreviewPane from './BranchPreviewPane.vue';
import BranchTreeSegment from './BranchTreeSegment.vue';

const props = defineProps({
  ctx: { type: Object, required: true },
  open: { type: Boolean, default: false },
  openNonce: { type: Number, default: 0 },
  focusSearchOnOpen: { type: Boolean, default: true },
  refreshNonce: { type: Number, default: 0 },
});

const emit = defineEmits(['close']);
const { width: viewportWidth } = useWindowSize();
const isMobile = computed(() => viewportWidth.value <= 820);

const allChatsLoader = createAllChatsLoader(props.ctx);
const treeData = shallowRef(null);

const searchInputRef = ref(null);
const listScrollRef = ref(null);
const treeScrollRef = ref(null);

const state = reactive({
  viewMode: 'list',
  query: '',
  debouncedQuery: '',
  role: 'all',
  scope: 'all',
  caseSensitive: false,
  useRegex: false,
  includeReasoning: Boolean(props.ctx.settings?.includeReasoning),
  onlyBranchPoints: false,
  selectedId: null,
  expandedSwipes: new Set(),
  collapsedSwipes: new Set(),
  expandedLinearFolds: new Set(),
  expandedChats: new Set(),
  collapsedChats: new Set(),
  allChatsLoading: false,
  allChatsLoaded: 0,
  allChatsTotal: 0,
  allChatsError: '',
  mobilePreviewOpen: false,
  confirmModal: null,
});

const SCOPE_OPTIONS = [
  { id: 'all', label: '全树', title: '' },
  { id: 'mainline', label: '当前主线', title: '' },
  { id: 'non-mainline', label: '仅非主线', title: '' },
  { id: 'all-chats', label: '全聊天记录', title: '检索当前角色/群组的所有历史聊天及其 Swipe 与隐藏分支' },
];

const ROLE_OPTIONS = [
  { id: 'all', label: '全部' },
  { id: 'assistant', label: 'AI' },
  { id: 'user', label: '用户' },
];

const OPT_OPTIONS = [
  { key: 'caseSensitive', label: 'Aa', title: '区分大小写' },
  { key: 'useRegex', label: '.*', title: '使用正则表达式' },
  { key: 'includeReasoning', label: '含思考', title: '同时搜索思考过程' },
  { key: 'onlyBranchPoints', label: '仅分叉点', title: '树视图中折叠所有无分叉普通楼层' },
];

const applyDebouncedQuery = useDebounceFn(val => {
  state.debouncedQuery = val;
}, 110);

watch(
  () => state.query,
  val => {
    if (!val) state.debouncedQuery = '';
    else applyDebouncedQuery(val);
  },
);

const searchResult = computed(() => {
  if (!treeData.value) return null;
  return searchEntries(treeData.value.flatEntries, state.debouncedQuery, {
    role: state.role,
    scope: state.scope,
    caseSensitive: state.caseSensitive,
    useRegex: state.useRegex,
    includeReasoning: state.includeReasoning,
    markClass: 'stk-mark',
  });
});

watch(searchResult, res => {
  if (res?.compiled?.active && res.matches.length > 0 && !res.matchById.has(state.selectedId)) {
    state.selectedId = res.matches[0].entry.id;
  }
});

const statsText = computed(() => {
  const td = treeData.value;
  if (!td) return '';
  const { stats } = td;
  const altTotal = stats.altSwipeEntries + stats.hiddenEntries;
  if (td.isMultiChat) {
    const progressPart = state.allChatsLoading ? ` · 加载中 ${state.allChatsLoaded}/${state.allChatsTotal}` : '';
    return (
      `共 ${stats.chatCount} 个聊天 · 总条目 ${stats.totalEntries} · 分叉点 ${stats.branchPoints}` +
      (altTotal > 0 ? ` · 非主线 ${altTotal}` : '') +
      progressPart
    );
  }
  return (
    `主线 ${stats.mainlineFloors} 层 · 总条目 ${stats.totalEntries} · 分叉点 ${stats.branchPoints}` +
    (altTotal > 0 ? ` · 非主线 ${altTotal}` : '')
  );
});

const hitSummary = computed(() => {
  const res = searchResult.value;
  if (res?.error) return { text: `正则错误: ${res.error}`, isError: true };
  if (state.allChatsError) return { text: state.allChatsError, isError: true };
  if (res?.compiled?.active) {
    const suffix = state.allChatsLoading ? ` · 扫描中 ${state.allChatsLoaded}/${state.allChatsTotal}…` : '';
    return { text: `命中 ${res.matches.length} 条消息，共 ${res.totalOccurrences} 处${suffix}`, isError: false };
  }
  if (state.allChatsLoading) {
    return { text: `正在加载全聊天记录 ${state.allChatsLoaded}/${state.allChatsTotal}…`, isError: false };
  }
  return { text: '', isError: false };
});

const listViewEntries = computed(() => {
  const td = treeData.value;
  if (!td) return [];
  if (searchResult.value?.compiled?.active) return searchResult.value.matches;
  const list = [];
  for (const entry of td.flatEntries) {
    if (!passesFilters(entry, { role: state.role, scope: state.scope })) continue;
    list.push({ entry });
  }
  return list;
});

const rowVirtualizer = useVirtualizer(
  computed(() => {
    const scrollEl = listScrollRef.value;
    return {
      count: listViewEntries.value.length,
      getScrollElement: () => scrollEl,
      estimateSize: () => 84,
      overscan: 8,
    };
  }),
);

// 用自定义指令仅在节点首次挂载或内容变更时测量，避免内联 :ref 触发 ResizeObserver 死循环卡死
const vMeasureRow = {
  mounted(el) {
    rowVirtualizer.value.measureElement(el);
  },
  updated(el, binding) {
    if (binding.value !== binding.oldValue) {
      rowVirtualizer.value.measureElement(el);
    }
  },
};

function computeSubtreeHitMap(rootItems) {
  const map = new Map();
  const res = searchResult.value;
  if (!rootItems || !res?.compiled?.active) return map;
  const visit = items => {
    let total = 0;
    for (const item of items) {
      if (item.kind === 'linear') {
        if (res.matchById.has(item.entry.id)) total += 1;
      } else {
        for (const sw of item.swipes) {
          const selfHit = res.matchById.has(sw.entry.id) ? 1 : 0;
          const childHits = visit(sw.children);
          map.set(sw.entry.id, { selfHit, childHits, total: selfHit + childHits });
          total += selfHit + childHits;
        }
      }
    }
    return total;
  };
  visit(rootItems);
  return map;
}

const singleSubtreeHitMap = computed(() =>
  treeData.value && !treeData.value.isMultiChat ? computeSubtreeHitMap(treeData.value.root) : new Map(),
);

const multiChatSections = computed(() => {
  const td = treeData.value;
  if (!td?.isMultiChat || !Array.isArray(td.chatTrees)) return [];
  const res = searchResult.value;
  const queryActive = Boolean(res?.compiled?.active);
  return td.chatTrees.map(chatTree => {
    const hitCount = queryActive
      ? chatTree.flatEntries.reduce((acc, en) => acc + (res.matchById.has(en.id) ? 1 : 0), 0)
      : 0;
    const hasSelected = Boolean(state.selectedId && chatTree.entryById.has(state.selectedId));
    let expanded = false;
    if (state.expandedChats.has(chatTree.chatFile)) expanded = true;
    else if (state.collapsedChats.has(chatTree.chatFile)) expanded = false;
    else if (queryActive) expanded = hitCount > 0;
    else expanded = chatTree.isCurrentChat || hasSelected;

    return {
      chatTree,
      hitCount,
      expanded,
      dimmed: queryActive && hitCount === 0,
      subtreeHitMap: expanded ? computeSubtreeHitMap(chatTree.root) : new Map(),
    };
  });
});

const selectedEntry = computed(() =>
  state.selectedId && treeData.value ? treeData.value.entryById.get(state.selectedId) || null : null,
);

const previewData = computed(() => {
  const entry = selectedEntry.value;
  if (!entry || !treeData.value) return null;
  const siblings = treeData.value.floorSwipesMap.get(entry.floorKey) || [entry];
  const highlightRe =
    searchResult.value?.compiled?.active && !searchResult.value?.error
      ? searchResult.value.compiled.highlightRegex
      : null;

  let totalMatches = 0;
  let reasoningHtml = '';
  let reasoningHit = false;
  if (entry.reasoning) {
    const rRes = highlightFullText(entry.reasoning, state.includeReasoning ? highlightRe : null, {
      markClass: 'stk-mark',
      startIdx: 0,
    });
    reasoningHtml = rRes.html;
    reasoningHit = rRes.count > 0;
    totalMatches += rRes.count;
  }

  const textRes = highlightFullText(entry.text, highlightRe, {
    markClass: 'stk-mark',
    startIdx: totalMatches,
  });
  totalMatches += textRes.count;

  const hasGlobalSwipe = Boolean(props.ctx.getService('global-swipe')?.revealBranchPath);
  const canJump = entry.isOnCurrentMainline || hasGlobalSwipe;
  const jumpLabel = !entry.isCurrentChat
    ? '切换聊天并跳转'
    : entry.isOnCurrentMainline
      ? '滚动定位到此处'
      : '切换分支并跳转';

  return {
    entry,
    loc: resolveEntryLocation(entry),
    siblings,
    reasoningHtml,
    reasoningHit,
    textHtml: textRes.html,
    totalMatches,
    canJump,
    jumpLabel,
    jumpTitle: canJump ? jumpLabel : '需启用「全局 Swipe」模块以切换到其他 Swipe / 隐藏分支',
  };
});

function applyTreeData(nextTreeData, { preserveSelection = true } = {}) {
  treeData.value = nextTreeData;
  if (!preserveSelection || !state.selectedId || !nextTreeData.entryById.has(state.selectedId)) {
    const res = searchResult.value;
    if (res?.matches?.length > 0) {
      state.selectedId = res.matches[0].entry.id;
    } else {
      const mainline = nextTreeData.flatEntries.filter(en => en.isCurrentChat && en.isOnCurrentMainline);
      state.selectedId = mainline[mainline.length - 1]?.id || nextTreeData.flatEntries[0]?.id || null;
    }
  }
}

function rebuildIndex({ preserveSelection = true, forceRefresh = false } = {}) {
  const stCtx = props.ctx.st.getContext();
  const chat = Array.isArray(stCtx?.chat) ? stCtx.chat : [];
  const info = getActiveChatContext(props.ctx);
  const curFile = info?.currentFile || '';

  if (state.scope !== 'all-chats') {
    allChatsLoader.abort();
    state.allChatsLoading = false;
    state.allChatsError = '';
    const singleTree = buildChatBranchTree(chat, { chatFile: curFile, isCurrentChat: true });
    applyTreeData(singleTree, { preserveSelection });
    return;
  }

  state.allChatsLoading = true;
  state.allChatsError = '';
  state.allChatsLoaded = 0;
  state.allChatsTotal = 0;

  allChatsLoader
    .loadAllChats({
      forceRefresh,
      onProgress: ({ merged, loadedFiles, totalFiles, done }) => {
        if (!props.open || state.scope !== 'all-chats') return;
        state.allChatsLoaded = loadedFiles;
        state.allChatsTotal = totalFiles;
        state.allChatsLoading = !done;
        applyTreeData(merged, { preserveSelection: true });
      },
    })
    .then(result => {
      if (!props.open || state.scope !== 'all-chats' || result.aborted) return;
      state.allChatsLoading = false;
      state.allChatsLoaded = result.loadedFiles;
      state.allChatsTotal = result.totalFiles;
      applyTreeData(result.merged, { preserveSelection });
    })
    .catch(err => {
      if (!props.open || state.scope !== 'all-chats') return;
      console.warn('[分支搜索器] 加载全聊天记录失败:', err);
      state.allChatsLoading = false;
      state.allChatsError = err?.message || '加载全聊天记录失败';
    });
}

function setScope(nextScope) {
  if (nextScope === state.scope) return;
  const prevAll = state.scope === 'all-chats';
  const nextAll = nextScope === 'all-chats';
  state.scope = nextScope;
  if (prevAll !== nextAll) rebuildIndex({ preserveSelection: false, forceRefresh: false });
}

function toggleOption(key) {
  state[key] = !state[key];
  if (key === 'includeReasoning') {
    props.ctx.settings.includeReasoning = state.includeReasoning;
    props.ctx.saveSettings();
  }
}

function expandAllTree() {
  const td = treeData.value;
  if (!td) return;
  state.collapsedSwipes.clear();
  state.collapsedChats.clear();
  if (td.isMultiChat && Array.isArray(td.chatTrees)) {
    for (const ct of td.chatTrees) state.expandedChats.add(ct.chatFile);
  }
  for (const entry of td.flatEntries) {
    if (entry.childEntryCount > 0) state.expandedSwipes.add(entry.id);
  }
}

function mainlineOnlyTree() {
  state.expandedSwipes.clear();
  state.collapsedSwipes.clear();
  state.expandedLinearFolds.clear();
  state.expandedChats.clear();
  state.collapsedChats.clear();
}

function locateTail() {
  const td = treeData.value;
  if (!td) return;
  const mainline = td.flatEntries.filter(en => en.isCurrentChat && en.isOnCurrentMainline);
  const last = mainline[mainline.length - 1];
  if (last) selectEntry(last.id, { openMobilePreview: false, scrollNav: true });
}

function toggleChatGroup(chatFile, isExpanded) {
  if (isExpanded) {
    state.expandedChats.delete(chatFile);
    state.collapsedChats.add(chatFile);
  } else {
    state.collapsedChats.delete(chatFile);
    state.expandedChats.add(chatFile);
  }
}

function toggleSwipeExpand(id, isExpanded) {
  if (isExpanded) {
    state.expandedSwipes.delete(id);
    state.collapsedSwipes.add(id);
  } else {
    state.collapsedSwipes.delete(id);
    state.expandedSwipes.add(id);
  }
}

function toggleLinearFold(foldKey) {
  if (state.expandedLinearFolds.has(foldKey)) state.expandedLinearFolds.delete(foldKey);
  else state.expandedLinearFolds.add(foldKey);
}

async function selectEntry(entryId, { openMobilePreview = false, scrollNav = false } = {}) {
  const entry = treeData.value?.entryById.get(entryId);
  if (!entry) return;
  state.selectedId = entryId;
  if (openMobilePreview && isMobile.value) {
    state.mobilePreviewOpen = true;
  }
  if (state.viewMode === 'tree') {
    if (entry.chatFile) {
      state.collapsedChats.delete(entry.chatFile);
      state.expandedChats.add(entry.chatFile);
    }
    for (const t of entry.trail) {
      state.collapsedSwipes.delete(t.nodeId);
      state.expandedSwipes.add(t.nodeId);
    }
    if (scrollNav) {
      await nextTick();
      const card = treeScrollRef.value?.querySelector(`[data-entry-id="${CSS.escape(entryId)}"]`);
      card?.scrollIntoView?.({ behavior: 'smooth', block: 'nearest' });
    }
  } else if (scrollNav) {
    const idx = listViewEntries.value.findIndex(item => item.entry.id === entryId);
    if (idx !== -1) rowVirtualizer.value.scrollToIndex(idx, { align: 'auto' });
  }
}

async function copyText(str) {
  try {
    await copyTextToClipboard(str);
    toastr.success('已复制消息正文', '分支搜索器');
  } catch (err) {
    console.warn('[分支搜索器] 复制失败:', err);
    toastr.error('复制失败，请手动选中文本复制', '分支搜索器');
  }
}

async function jumpToEntry(entry) {
  const gs = props.ctx.getService('global-swipe');
  if (!entry.isOnCurrentMainline && !gs?.revealBranchPath) {
    toastr.warning('请先启用「全局 Swipe」模块后再跳转到其他 Swipe 或隐藏分支', '分支搜索器');
    return;
  }

  emit('close');

  if (!entry.isCurrentChat && entry.chatFile) {
    const info = getActiveChatContext(props.ctx);
    const stCtx = props.ctx.st.getContext();
    try {
      if (info?.isGroup) await stCtx.openGroupChat(info.groupId, entry.chatFile);
      else await stCtx.openCharacterChat(entry.chatFile);
      await new Promise(r => window.requestAnimationFrame(() => window.requestAnimationFrame(r)));
    } catch (err) {
      console.warn('[分支搜索器] 切换聊天文件失败:', entry.chatFile, err);
      toastr.error(`切换聊天「${entry.chatFile}」失败`, '分支搜索器');
      return;
    }
  }

  if (entry.isOnCurrentMainline) {
    const ok = gs?.scrollToMessage
      ? gs.scrollToMessage(entry.mesId, { flash: true })
      : scrollChatToMessage(entry.mesId, { bus });
    if (!ok) {
      toastr.info(`目标楼层 #${entry.mesId} 当前未加载到视口，可能已被懒加载折叠`, '分支搜索器');
    }
    return;
  }

  if (!entry.swipeable) {
    if (entry.ancestorSteps.length > 0) {
      const ok = await gs.revealBranchPath(entry.ancestorSteps, { scroll: false, flash: false });
      if (!ok) {
        toastr.warning('展开目标分支失败，请检查当前是否处于生成状态', '分支搜索器');
        return;
      }
    }
    gs.scrollToMessage?.(entry.mesId, { flash: true });
    return;
  }

  const ok = await gs.revealBranchPath(entry.steps, { scroll: true, flash: true });
  if (!ok) {
    toastr.warning('切换分支失败，请确认当前未处于生成或编辑状态', '分支搜索器');
  }
}

function buildFallbackImpactForHistoryEntry(entry) {
  const ownTailEntryCount = entry.childEntryCount || 0;
  const isRootSingle = entry.mesId === 0 && entry.swipeCount === 1 && entry.trail.length === 0;
  const canNonRecursive = entry.swipeCount === 1 || ownTailEntryCount === 0;
  return {
    valid: true,
    isActiveSwipe: entry.isActiveInFloor,
    swipeCount: entry.swipeCount,
    ownTailFloorCount: ownTailEntryCount,
    ownTailEntryCount,
    recursiveDeleteCount: 1 + ownTailEntryCount,
    detachTransferCount: 1 + ownTailEntryCount,
    hasSelfTask: false,
    hasSubtreeTask: false,
    canNonRecursive,
    nonRecursiveBlockedReason: !canNonRecursive
      ? entry.isActiveInFloor
        ? '历史聊天多 Swipe 分支节点默认采用递归删除以确保分支一致性。'
        : '该非激活 Swipe 下挂有独立子分支，删去父 Swipe 后子树无法孤立挂载，仅支持递归删除。'
      : '',
    nonRecursiveDescription:
      entry.swipeCount === 1
        ? ownTailEntryCount > 0
          ? `仅删除 #${entry.mesId} 本身，后续楼层自动上移衔接。`
          : `仅删除 #${entry.mesId} 本身。`
        : `删除 #${entry.mesId} 的 Swipe ${entry.swipeIndex + 1}/${entry.swipeCount}，无后续分支。`,
    canDetach: !isRootSingle,
    detachBlockedReason: isRootSingle ? '该节点已是该聊天唯一的 #0 根节点且无其他 Swipe，无需独立为新聊天。' : '',
    affectsLiveMainline: false,
  };
}

function openConfirmDialog(type, entry) {
  const stCtx = props.ctx.st.getContext();
  const impact = entry.isCurrentChat
    ? analyzeMutationImpact(stCtx.chat, entry)
    : buildFallbackImpactForHistoryEntry(entry);

  if (!impact.valid) {
    toastr.warning(impact.reason, '分支搜索器');
    return;
  }
  if (type === 'detach' && !impact.canDetach) {
    toastr.info(impact.detachBlockedReason, '分支搜索器');
    return;
  }

  const existingNames =
    treeData.value?.isMultiChat && Array.isArray(treeData.value.chatTrees)
      ? treeData.value.chatTrees.map(t => t.chatFile)
      : [entry.chatFile || getActiveChatContext(props.ctx)?.currentFile || ''];

  state.confirmModal = {
    type,
    entry,
    impact,
    busy: false,
    recursive: true,
    newChatName:
      type === 'detach'
        ? suggestDetachedChatName(entry.chatFile || getActiveChatContext(props.ctx)?.currentFile, entry, existingNames)
        : '',
    switchToNewChat: false,
  };
}

async function submitConfirmDialog() {
  const cm = state.confirmModal;
  if (!cm || cm.busy) return;
  cm.busy = true;
  try {
    if (cm.type === 'detach') {
      const res = await executeDetachAsNewChat(props.ctx, cm.entry, {
        newChatName: cm.newChatName,
        switchToNewChat: cm.switchToNewChat,
      });
      allChatsLoader.clearCache();
      state.confirmModal = null;
      toastr.success(
        `已独立为新聊天「${res.newChatName}」，共迁移 ${res.transferredCount} 条并原地删除原节点`,
        '分支搜索器',
      );
      if (res.switchSkippedReason) toastr.info(res.switchSkippedReason, '分支搜索器');
      if (res.switched) {
        emit('close');
        return;
      }
      rebuildIndex({ preserveSelection: false, forceRefresh: state.scope === 'all-chats' });
      return;
    }

    const recursive = cm.impact.canNonRecursive ? cm.recursive : true;
    const res = await executeDeleteEntry(props.ctx, cm.entry, { recursive });
    if (!cm.entry.isCurrentChat) allChatsLoader.clearCache();
    state.confirmModal = null;
    toastr.success(`已删除 ${res.deletedCount} 条记录`, '分支搜索器');
    rebuildIndex({ preserveSelection: false, forceRefresh: state.scope === 'all-chats' });
  } catch (err) {
    console.warn('[分支搜索器] 敏感操作失败:', err);
    toastr.error(err?.message || '操作失败', '分支搜索器');
    if (state.confirmModal) state.confirmModal.busy = false;
  }
}

useEventListener(
  window,
  'keydown',
  e => {
    if (!props.open || state.confirmModal) return;
    if (state.viewMode !== 'list') return;
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp' && e.key !== 'Enter') return;
    const list = listViewEntries.value;
    if (!list.length) return;

    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      const idx = list.findIndex(item => item.entry.id === state.selectedId);
      const nextIdx = idx === -1 ? 0 : (idx + (e.key === 'ArrowDown' ? 1 : -1) + list.length) % list.length;
      selectEntry(list[nextIdx].entry.id, { openMobilePreview: false, scrollNav: true });
    } else if (e.key === 'Enter') {
      const path = typeof e.composedPath === 'function' ? e.composedPath() : [];
      if (path.includes(searchInputRef.value)) return;
      if (selectedEntry.value) {
        e.preventDefault();
        jumpToEntry(selectedEntry.value);
      }
    }
  },
  { capture: true },
);

watch(
  () => [props.open, props.openNonce],
  async ([isOpen]) => {
    if (isOpen) {
      state.mobilePreviewOpen = false;
      rebuildIndex({ preserveSelection: true });
      if (props.focusSearchOnOpen) {
        await nextTick();
        searchInputRef.value?.focus();
        searchInputRef.value?.select();
      }
    } else {
      state.confirmModal = null;
      allChatsLoader.abort();
      state.allChatsLoading = false;
    }
  },
  { immediate: true },
);

watch(
  () => props.refreshNonce,
  () => {
    if (props.open) rebuildIndex({ preserveSelection: true });
  },
);

onBeforeUnmount(() => {
  allChatsLoader.abort();
  allChatsLoader.clearCache();
});
</script>

<template>
  <StkDialog
    :open="open"
    title="分支搜索器"
    :hide-header="true"
    :close-on-outside="!state.confirmModal"
    :z-index="10030"
    :content-class="
      isMobile
        ? 'w-screen h-screen max-h-screen rounded-none border-none'
        : 'w-[min(1240px,96vw)] h-[min(860px,90vh)]'
    "
    @update:open="val => { if (!val) emit('close'); }"
  >
    <div class="flex flex-wrap items-center gap-2.5 border-b border-border-soft bg-white/[0.025] px-4 py-2.5 shrink-0">
      <div class="flex items-center gap-2 min-w-0">
        <GitBranch class="h-4 w-4 text-accent shrink-0" />
        <span class="text-sm font-bold text-fg whitespace-nowrap">分支搜索器</span>
        <span v-if="statsText" class="hidden sm:inline font-mono text-[11px] text-fg-muted truncate max-w-[340px]">
          {{ statsText }}
        </span>
      </div>

      <div class="relative flex-1 min-w-[200px]">
        <Search class="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-fg-dim" />
        <input
          ref="searchInputRef"
          v-model="state.query"
          type="text"
          class="stk-input h-[34px] pl-8 pr-7"
          :class="searchResult?.error ? 'border-danger-border' : ''"
          placeholder="搜索所有楼层、Swipe 与隐藏分支，支持空格分词…"
          autocomplete="off"
          spellcheck="false"
        />
        <button
          v-if="state.query"
          type="button"
          class="absolute right-1.5 top-1/2 -translate-y-1/2 inline-flex h-5 w-5 items-center justify-center rounded-full bg-white/10 text-fg-muted hover:bg-white/20 hover:text-fg cursor-pointer"
          title="清空搜索"
          @click="state.query = ''; searchInputRef?.focus()"
        >
          <X class="h-3 w-3" />
        </button>
      </div>

      <div class="flex items-center gap-1.5 shrink-0">
        <div class="inline-flex rounded-lg border border-border-soft bg-black/26 p-0.5" role="tablist">
          <button
            type="button"
            class="inline-flex items-center gap-1 rounded-md px-2.5 py-1 text-xs cursor-pointer transition-colors"
            :class="state.viewMode === 'list' ? 'bg-accent-strong text-fg font-semibold' : 'text-fg-muted hover:text-fg'"
            @click="state.viewMode = 'list'"
          >
            <List class="h-3.5 w-3.5" />
            <span>结果列表</span>
          </button>
          <button
            type="button"
            class="inline-flex items-center gap-1 rounded-md px-2.5 py-1 text-xs cursor-pointer transition-colors"
            :class="state.viewMode === 'tree' ? 'bg-accent-strong text-fg font-semibold' : 'text-fg-muted hover:text-fg'"
            @click="state.viewMode = 'tree'"
          >
            <Network class="h-3.5 w-3.5" />
            <span>分支树</span>
          </button>
        </div>

        <button
          type="button"
          class="stk-btn h-8 w-8 p-0"
          title="重新扫描"
          @click="rebuildIndex({ preserveSelection: true, forceRefresh: true })"
        >
          <RotateCw class="h-3.5 w-3.5" :class="state.allChatsLoading ? 'animate-spin' : ''" />
        </button>
        <button type="button" class="stk-btn h-8 w-8 p-0" title="关闭" @click="emit('close')">
          <X class="h-4 w-4" />
        </button>
      </div>
    </div>

    <div class="flex flex-wrap items-center gap-x-3 gap-y-1.5 border-b border-border-soft bg-black/14 px-4 py-2 shrink-0">
      <div class="flex items-center gap-1">
        <span class="text-[11px] text-fg-dim mr-0.5">范围</span>
        <button
          v-for="opt in SCOPE_OPTIONS"
          :key="opt.id"
          type="button"
          class="stk-chip"
          :class="state.scope === opt.id ? 'stk-chip-active' : ''"
          :title="opt.title"
          @click="setScope(opt.id)"
        >
          {{ opt.label }}
        </button>
      </div>

      <div class="flex items-center gap-1">
        <span class="text-[11px] text-fg-dim mr-0.5">角色</span>
        <button
          v-for="opt in ROLE_OPTIONS"
          :key="opt.id"
          type="button"
          class="stk-chip"
          :class="state.role === opt.id ? 'stk-chip-active' : ''"
          @click="state.role = opt.id"
        >
          {{ opt.label }}
        </button>
      </div>

      <div class="flex items-center gap-1">
        <button
          v-for="opt in OPT_OPTIONS"
          :key="opt.key"
          type="button"
          class="stk-chip"
          :class="state[opt.key] ? 'stk-chip-active' : ''"
          :title="opt.title"
          @click="toggleOption(opt.key)"
        >
          {{ opt.label }}
        </button>
      </div>

      <div
        v-if="hitSummary.text"
        class="ml-auto text-[11px] whitespace-nowrap"
        :class="hitSummary.isError ? 'text-danger' : 'text-fg-muted'"
      >
        {{ hitSummary.text }}
      </div>
    </div>

    <div class="flex flex-1 min-h-0 overflow-hidden">
      <div
        v-show="!isMobile || !state.mobilePreviewOpen"
        class="flex flex-col min-h-0 border-r border-border"
        :class="isMobile ? 'w-full border-r-0' : 'w-[42%] max-w-[460px] min-w-[300px]'"
      >
        <div class="flex items-center justify-between gap-2 border-b border-border-soft bg-white/[0.015] px-3 py-1.5 shrink-0 min-h-8">
          <div v-if="state.viewMode === 'tree'" class="flex flex-wrap items-center gap-1.5">
            <button type="button" class="be-mini-btn" @click="expandAllTree">
              <ChevronsDown class="h-3 w-3" />全部展开
            </button>
            <button type="button" class="be-mini-btn" @click="mainlineOnlyTree">
              <GitCommitHorizontal class="h-3 w-3" />仅展主线
            </button>
            <button type="button" class="be-mini-btn" @click="locateTail">
              <Crosshair class="h-3 w-3" />定位末层
            </button>
          </div>
          <span v-else class="text-[11px] opacity-65">↑ / ↓ 切换结果 · Enter 跳转</span>
          <span v-if="state.viewMode === 'list'" class="font-mono text-[11px] opacity-60">
            {{ listViewEntries.length }} 条
          </span>
        </div>

        <div
          v-if="!treeData || treeData.flatEntries.length === 0"
          class="flex flex-1 flex-col items-center justify-center gap-2 p-6 text-fg-dim"
        >
          <MessageSquare class="h-7 w-7 opacity-40" />
          <div class="text-xs">当前聊天暂无消息记录</div>
        </div>
        <div
          v-else-if="searchResult?.error"
          class="flex flex-1 flex-col items-center justify-center gap-2 p-6 text-danger"
        >
          <AlertTriangle class="h-7 w-7 opacity-75" />
          <div class="text-xs text-center">正则表达式无效：{{ searchResult.error }}</div>
        </div>

        <div
          v-else-if="state.viewMode === 'list'"
          ref="listScrollRef"
          class="flex-1 overflow-y-auto p-2.5"
        >
          <div
            v-if="listViewEntries.length === 0"
            class="flex h-full flex-col items-center justify-center gap-2 text-fg-dim"
          >
            <Search class="h-7 w-7 opacity-40" />
            <div class="text-xs">
              {{ searchResult?.compiled?.active ? '没有找到匹配的消息或 Swipe' : '当前筛选条件下暂无消息' }}
            </div>
          </div>

          <div
            v-else
            class="relative w-full"
            :style="{ height: `${rowVirtualizer.getTotalSize()}px` }"
          >
            <div
              v-for="vRow in rowVirtualizer.getVirtualItems()"
              :key="listViewEntries[vRow.index].entry.id"
              v-measure-row="`${listViewEntries[vRow.index].entry.id}:${state.debouncedQuery}`"
              :data-index="vRow.index"
              class="absolute left-0 top-0 w-full pb-1.5"
              :style="{ transform: `translateY(${vRow.start}px)` }"
            >
              <BranchEntryCard
                :entry="listViewEntries[vRow.index].entry"
                :selected="state.selectedId === listViewEntries[vRow.index].entry.id"
                :search-result="searchResult"
                :role-filter="state.role"
                :scope-filter="state.scope"
                :show-trail="true"
                :show-chat-badge="Boolean(treeData?.isMultiChat)"
                @select="id => selectEntry(id, { openMobilePreview: true, scrollNav: false })"
              />
            </div>
          </div>
        </div>

        <div v-else ref="treeScrollRef" class="flex-1 overflow-y-auto p-2.5">
          <div v-if="treeData.isMultiChat" class="flex flex-col gap-2">
            <div
              v-for="sec in multiChatSections"
              :key="sec.chatTree.chatFile"
              class="rounded-xl border border-border bg-black/15 overflow-hidden"
              :class="sec.dimmed ? 'opacity-45' : ''"
            >
              <button
                type="button"
                class="flex w-full items-center gap-1.5 px-2.5 py-2 text-left text-xs font-medium text-fg cursor-pointer hover:bg-surface-hover"
                @click="toggleChatGroup(sec.chatTree.chatFile, sec.expanded)"
              >
                <ChevronDown v-if="sec.expanded" class="h-3.5 w-3.5 shrink-0 text-fg-muted" />
                <ChevronRight v-else class="h-3.5 w-3.5 shrink-0 text-fg-muted" />
                <MessageSquare class="h-3.5 w-3.5 shrink-0 text-fg-dim" />
                <span class="truncate flex-1" :title="sec.chatTree.chatFile">
                  {{ sec.chatTree.chatFile || '未命名聊天' }}
                </span>
                <span v-if="sec.chatTree.isCurrentChat" class="stk-badge text-[10px] border-emerald-400/40 text-emerald-300">
                  当前
                </span>
                <span class="stk-badge text-[10px]">{{ sec.chatTree.stats.totalEntries }} 条</span>
                <span v-if="sec.chatTree.stats.branchPoints > 0" class="stk-badge text-[10px]">
                  {{ sec.chatTree.stats.branchPoints }} 分叉
                </span>
                <span v-if="sec.hitCount > 0" class="stk-badge text-[10px] border-amber-400/50 text-amber-200">
                  命中 {{ sec.hitCount }}
                </span>
              </button>

              <div v-if="sec.expanded" class="border-t border-border-soft p-2">
                <BranchTreeSegment
                  v-if="sec.chatTree.root.length > 0"
                  :items="sec.chatTree.root"
                  :segment-key="sec.chatTree.chatFile"
                  :subtree-hit-map="sec.subtreeHitMap"
                  :selected-id="state.selectedId"
                  :search-result="searchResult"
                  :role-filter="state.role"
                  :scope-filter="state.scope"
                  :only-branch-points="state.onlyBranchPoints"
                  :expanded-swipes="state.expandedSwipes"
                  :collapsed-swipes="state.collapsedSwipes"
                  :expanded-linear-folds="state.expandedLinearFolds"
                  @select="id => selectEntry(id, { openMobilePreview: true, scrollNav: false })"
                  @toggle-swipe="toggleSwipeExpand"
                  @toggle-fold="toggleLinearFold"
                />
                <div v-else class="py-3 text-center text-xs text-fg-dim">空聊天记录</div>
              </div>
            </div>
          </div>

          <BranchTreeSegment
            v-else
            :items="treeData.root"
            segment-key="root"
            :subtree-hit-map="singleSubtreeHitMap"
            :selected-id="state.selectedId"
            :search-result="searchResult"
            :role-filter="state.role"
            :scope-filter="state.scope"
            :only-branch-points="state.onlyBranchPoints"
            :expanded-swipes="state.expandedSwipes"
            :collapsed-swipes="state.collapsedSwipes"
            :expanded-linear-folds="state.expandedLinearFolds"
            @select="id => selectEntry(id, { openMobilePreview: true, scrollNav: false })"
            @toggle-swipe="toggleSwipeExpand"
            @toggle-fold="toggleLinearFold"
          />
        </div>
      </div>

      <BranchPreviewPane
        v-show="!isMobile || state.mobilePreviewOpen"
        :preview-data="previewData"
        :search-result="searchResult"
        :debounced-query="state.debouncedQuery"
        :is-mobile="isMobile"
        @back="state.mobilePreviewOpen = false"
        @select-entry="id => selectEntry(id, { openMobilePreview: true, scrollNav: true })"
        @copy-text="copyText"
        @jump="jumpToEntry"
        @open-confirm="openConfirmDialog"
      />
    </div>
  </StkDialog>

  <BranchMutationDialog
    :modal="state.confirmModal"
    @close="state.confirmModal = null"
    @submit="submitConfirmDialog"
  />
</template>

<style scoped>
.be-mini-btn {
  display: inline-flex;
  align-items: center;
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

:deep(mark.stk-mark) {
  background: rgba(250, 204, 21, 0.34);
  color: inherit;
  border-radius: 3px;
  padding: 0 2px;
}
</style>
