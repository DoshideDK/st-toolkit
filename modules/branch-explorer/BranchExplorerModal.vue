<script setup>
import { computed, inject, nextTick, onBeforeUnmount, reactive, ref, shallowRef, watch } from 'vue';
import { useDebounceFn, useEventListener, useWindowSize } from '@vueuse/core';
import { useVirtualizer } from '@tanstack/vue-virtual';
import {
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuPortal,
  DropdownMenuRoot,
  DropdownMenuTrigger,
} from 'reka-ui';
import {
  AlertTriangle,
  ArrowLeft,
  Brain,
  ChevronDown,
  ChevronRight,
  ChevronUp,
  ChevronsDown,
  Copy,
  Crosshair,
  ExternalLink,
  EyeOff,
  FileText,
  GitBranch,
  GitCommitHorizontal,
  GitFork,
  List,
  Loader2,
  MessageSquare,
  MoreHorizontal,
  Network,
  RotateCw,
  Search,
  Trash2,
  X,
} from '@lucide/vue';
import { bus } from '../../core/bus.js';
import { buildChatBranchTree } from '../../shared/swipe-branch.js';
import { PORTAL_TARGET_KEY } from '../../shared/vue-host.js';
import StkDialog from '../../shared/ui/StkDialog.vue';
import StkSwitch from '../../shared/ui/StkSwitch.vue';
import { createAllChatsLoader, getActiveChatContext } from './chat-loader.js';
import {
  analyzeMutationImpact,
  executeDeleteEntry,
  executeDetachAsNewChat,
  suggestDetachedChatName,
} from './mutations.js';
import { highlightFullText, passesFilters, searchEntries } from './search.js';
import BranchEntryCard from './BranchEntryCard.vue';
import BranchTreeSegment from './BranchTreeSegment.vue';

const props = defineProps({
  ctx: { type: Object, required: true },
  open: { type: Boolean, default: false },
  openNonce: { type: Number, default: 0 },
  focusSearchOnOpen: { type: Boolean, default: true },
  refreshNonce: { type: Number, default: 0 },
});

const emit = defineEmits(['close']);
const portalTarget = inject(PORTAL_TARGET_KEY, undefined);
const { width: viewportWidth } = useWindowSize();
const isMobile = computed(() => viewportWidth.value <= 820);

const allChatsLoader = createAllChatsLoader(props.ctx);
const treeData = shallowRef(null);

const searchInputRef = ref(null);
const listScrollRef = ref(null);
const treeScrollRef = ref(null);
const previewBodyRef = ref(null);
const detachInputRef = ref(null);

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
  currentMatchIdx: -1,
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
    // 追踪滚动容器挂载时机，确保弹窗首次打开后立刻挂上滚动监听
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

  const loc = entry.isOnCurrentMainline
    ? { label: '当前主线', badgeClass: 'bg-[rgba(74,222,128,0.16)] text-[#86efac]' }
    : entry.isSameFloorAltSwipe
      ? { label: '同层 Swipe', badgeClass: 'bg-[rgba(96,165,250,0.18)] text-[#93c5fd]' }
      : { label: '隐藏分支', badgeClass: 'bg-[rgba(192,132,252,0.18)] text-[#d8b4fe]' };

  const hasGlobalSwipe = Boolean(props.ctx.getService('global-swipe')?.revealBranchPath);
  const canJump = entry.isOnCurrentMainline || hasGlobalSwipe;
  const jumpLabel = !entry.isCurrentChat
    ? '切换聊天并跳转'
    : entry.isOnCurrentMainline
      ? '滚动定位到此处'
      : '切换分支并跳转';

  return {
    entry,
    loc,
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

function focusPreviewMatch(idx, { smooth = true } = {}) {
  const container = previewBodyRef.value;
  if (!container) return;
  const marks = container.querySelectorAll('mark.stk-mark[data-match-idx]');
  if (!marks.length) {
    state.currentMatchIdx = -1;
    return;
  }
  const clamped = ((idx % marks.length) + marks.length) % marks.length;
  state.currentMatchIdx = clamped;
  marks.forEach((m, i) => m.classList.toggle('is-current-match', i === clamped));
  marks[clamped]?.scrollIntoView?.({ behavior: smooth ? 'smooth' : 'auto', block: 'center' });
}

watch(
  () => [previewData.value?.entry?.id, previewData.value?.totalMatches, state.debouncedQuery],
  async () => {
    const total = previewData.value?.totalMatches || 0;
    state.currentMatchIdx = total > 0 ? 0 : -1;
    if (total > 0) {
      await nextTick();
      focusPreviewMatch(0, { smooth: false });
    }
  },
);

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
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(str);
    } else {
      const ta = document.createElement('textarea');
      ta.value = str;
      ta.style.cssText = 'position:fixed;opacity:0';
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      ta.remove();
    }
    toastr.success('已复制消息正文', '分支搜索器');
  } catch (err) {
    console.warn('[分支搜索器] 复制失败:', err);
    toastr.error('复制失败，请手动选中文本复制', '分支搜索器');
  }
}

function fallbackScrollToMessage(mesId) {
  bus.emit('chat:explicit-scroll', { mesId });
  const chatEl = document.getElementById('chat');
  const mesEl = document.querySelector(`#chat > .mes[mesid="${mesId}"]`);
  if (!chatEl || !mesEl) return false;
  const chatRect = chatEl.getBoundingClientRect();
  const mesRect = mesEl.getBoundingClientRect();
  const offset = mesRect.height < chatEl.clientHeight * 0.75 ? Math.min(60, chatEl.clientHeight * 0.15) : 16;
  chatEl.scrollTop = Math.max(0, chatEl.scrollTop + (mesRect.top - chatRect.top) - offset);
  return true;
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
      : fallbackScrollToMessage(entry.mesId);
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

async function openConfirmDialog(type, entry) {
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

  if (type === 'detach') {
    await nextTick();
    detachInputRef.value?.focus();
    detachInputRef.value?.select();
  }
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
    <!-- 顶栏 -->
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

    <!-- 过滤工具栏 -->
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

    <!-- 双栏工作区 -->
    <div class="flex flex-1 min-h-0 overflow-hidden">
      <!-- 左侧导航栏 -->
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

        <!-- 空态 / 正则错误 -->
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

        <!-- 列表视图（虚拟滚动） -->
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

        <!-- 树视图 -->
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

      <!-- 右侧预览栏 -->
      <div
        v-show="!isMobile || state.mobilePreviewOpen"
        class="flex flex-1 flex-col min-w-0 min-h-0 bg-black/[0.08]"
      >
        <div
          v-if="!previewData"
          class="flex flex-1 flex-col items-center justify-center gap-2 p-6 text-fg-dim"
        >
          <FileText class="h-8 w-8 opacity-35" />
          <div class="text-xs">在左侧选择一条消息或 Swipe 分支以查看完整内容</div>
        </div>

        <template v-else>
          <div class="flex flex-col gap-2 border-b border-border-soft bg-white/[0.02] px-4 py-3 shrink-0">
            <button
              v-if="isMobile"
              type="button"
              class="be-mini-btn self-start"
              @click="state.mobilePreviewOpen = false"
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
              <span class="font-mono text-xs font-semibold opacity-85">#{{ previewData.entry.mesId }}</span>
              <span class="text-[14.5px] font-bold text-fg">{{ previewData.entry.name }}</span>
              <span class="be-pill" :class="previewData.loc.badgeClass">{{ previewData.loc.label }}</span>
              <span v-if="previewData.entry.swipeCount > 1" class="be-pill bg-white/[0.08] text-fg-muted">
                Swipe {{ previewData.entry.swipeIndex + 1 }}/{{ previewData.entry.swipeCount }}
              </span>
              <span v-if="previewData.entry.isSystem" class="be-pill bg-white/[0.08] text-fg-muted" title="该楼层已被 /hide 隐藏">
                <EyeOff class="h-3 w-3 mr-1" />已隐藏
              </span>
              <span class="ml-auto font-mono text-[11.5px] opacity-65">
                {{ previewData.entry.text.length }} 字{{ previewData.entry.sendDate ? ` · ${previewData.entry.sendDate}` : '' }}
              </span>
            </div>

            <!-- 面包屑路径 -->
            <div v-if="previewData.entry.trail.length > 0" class="flex flex-wrap items-center gap-1 text-[11.5px]">
              <span class="opacity-55 text-[11px]">分叉路径:</span>
              <template v-for="t in previewData.entry.trail" :key="t.nodeId">
                <button
                  type="button"
                  class="rounded-[5px] border border-border-soft bg-white/[0.04] px-1.5 py-0.5 font-mono text-[11px] hover:bg-white/[0.12] cursor-pointer"
                  @click="selectEntry(t.nodeId, { openMobilePreview: true, scrollNav: true })"
                >
                  #{{ t.mesId }} ({{ t.swipeIndex + 1 }}/{{ t.swipeCount }})
                </button>
                <ChevronRight class="h-3 w-3 opacity-45" />
              </template>
              <span class="font-mono text-[11px] opacity-85">
                #{{ previewData.entry.mesId }} ({{ previewData.entry.swipeIndex + 1 }}/{{ previewData.entry.swipeCount }})
              </span>
            </div>

            <!-- 同层 Swipe 对比条 -->
            <div v-if="previewData.siblings.length > 1" class="flex flex-wrap items-center gap-1.5">
              <span class="text-[11px] opacity-60 mr-0.5">同层 Swipe:</span>
              <button
                v-for="sib in previewData.siblings"
                :key="sib.id"
                type="button"
                class="be-swipe-tab"
                :class="[
                  sib.id === previewData.entry.id ? 'is-selected' : '',
                  searchResult?.matchById?.has(sib.id) ? 'is-hit' : '',
                ]"
                :title="`查看 Swipe ${sib.swipeIndex + 1}/${sib.swipeCount}${sib.isOnCurrentMainline ? ' · 当前激活' : ''}`"
                @click="selectEntry(sib.id, { openMobilePreview: true, scrollNav: true })"
              >
                <span
                  class="h-[7px] w-[7px] rounded-full shrink-0"
                  :class="
                    sib.isOnCurrentMainline
                      ? 'bg-[#4ade80] shadow-[0_0_5px_rgba(74,222,128,0.55)]'
                      : sib.isSameFloorAltSwipe
                        ? 'bg-[#60a5fa]'
                        : 'bg-[#c084fc]'
                  "
                />
                <span>{{ sib.swipeIndex + 1 }}{{ sib.childEntryCount > 0 ? ` +${sib.childEntryCount}` : '' }}</span>
              </button>
            </div>
          </div>

          <!-- 正文与思考过程 -->
          <div ref="previewBodyRef" class="flex-1 overflow-y-auto px-[18px] py-3.5 pb-5 flex flex-col gap-3">
            <details
              v-if="previewData.entry.reasoning"
              :open="previewData.reasoningHit"
              class="rounded-lg border border-border-soft bg-white/[0.025] overflow-hidden"
            >
              <summary class="flex items-center gap-1.5 px-2.5 py-2 cursor-pointer text-xs font-semibold opacity-80 select-none">
                <Brain class="h-3.5 w-3.5 opacity-70" />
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

          <!-- 底部操作栏 -->
          <div class="flex items-center justify-between gap-2.5 border-t border-border-soft bg-white/[0.02] px-4 py-2.5 shrink-0">
            <div class="flex items-center gap-2.5">
              <DropdownMenuRoot :modal="false">
                <DropdownMenuTrigger as-child>
                  <button
                    type="button"
                    class="inline-flex h-[30px] w-[30px] items-center justify-center rounded-[7px] border border-transparent bg-transparent opacity-48 cursor-pointer transition-all hover:opacity-92 hover:bg-white/[0.08] hover:border-border-soft"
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
                    class="min-w-[172px] rounded-[9px] border border-border bg-surface p-1.5 text-fg shadow-xl z-[10050]"
                  >
                    <DropdownMenuLabel class="px-2 py-1 text-[10.5px] tracking-[0.03em] opacity-48 select-none">
                      节点管理
                    </DropdownMenuLabel>
                    <DropdownMenuItem
                      class="flex items-center gap-2 rounded-md px-2.5 py-1.5 text-[12.5px] opacity-85 outline-none cursor-pointer data-[highlighted]:opacity-100 data-[highlighted]:bg-[rgba(251,191,36,0.12)] data-[highlighted]:text-[#fde68a]"
                      @select="openConfirmDialog('detach', previewData.entry)"
                    >
                      <GitFork class="h-3.5 w-3.5 opacity-75" />
                      <span>独立为新聊天…</span>
                    </DropdownMenuItem>
                    <DropdownMenuItem
                      class="flex items-center gap-2 rounded-md px-2.5 py-1.5 text-[12.5px] opacity-85 outline-none cursor-pointer data-[highlighted]:opacity-100 data-[highlighted]:bg-[rgba(239,68,68,0.14)] data-[highlighted]:text-[#fecaca]"
                      @select="openConfirmDialog('delete', previewData.entry)"
                    >
                      <Trash2 class="h-3.5 w-3.5 opacity-75" />
                      <span>删除节点…</span>
                    </DropdownMenuItem>
                  </DropdownMenuContent>
                </DropdownMenuPortal>
              </DropdownMenuRoot>

              <div v-if="previewData.totalMatches > 0" class="flex items-center gap-1.5 font-mono text-xs">
                <span>{{ Math.max(1, state.currentMatchIdx + 1) }} / {{ previewData.totalMatches }}</span>
                <button
                  type="button"
                  class="be-mini-btn px-1.5"
                  title="上一个匹配"
                  @click="focusPreviewMatch(state.currentMatchIdx - 1)"
                >
                  <ChevronUp class="h-3.5 w-3.5" />
                </button>
                <button
                  type="button"
                  class="be-mini-btn px-1.5"
                  title="下一个匹配"
                  @click="focusPreviewMatch(state.currentMatchIdx + 1)"
                >
                  <ChevronDown class="h-3.5 w-3.5" />
                </button>
              </div>
            </div>

            <div class="flex items-center gap-2">
              <button type="button" class="be-btn" @click="copyText(previewData.entry.text)">
                <Copy class="h-3.5 w-3.5" />
                <span>复制正文</span>
              </button>
              <button
                type="button"
                class="be-btn is-primary"
                :disabled="!previewData.canJump"
                :title="previewData.jumpTitle"
                @click="jumpToEntry(previewData.entry)"
              >
                <ExternalLink class="h-3.5 w-3.5" />
                <span>{{ previewData.jumpLabel }}</span>
              </button>
            </div>
          </div>
        </template>
      </div>
    </div>
  </StkDialog>

  <!-- 敏感节点操作二次确认弹窗 -->
  <StkDialog
    :open="Boolean(state.confirmModal)"
    :title="state.confirmModal?.type === 'detach' ? '独立为新聊天并原地删除' : '确认删除节点'"
    :close-on-outside="!state.confirmModal?.busy"
    :z-index="10060"
    content-class="w-[min(480px,92vw)]"
    @update:open="val => { if (!val && !state.confirmModal?.busy) state.confirmModal = null; }"
  >
    <div v-if="state.confirmModal" class="flex flex-col gap-3 px-4 py-3.5 text-xs text-fg">
      <div class="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-black/20 px-3 py-2">
        <span>
          目标节点：
          <strong>
            #{{ state.confirmModal.entry.mesId }}
            <template v-if="state.confirmModal.entry.swipeCount > 1">
              · Swipe {{ state.confirmModal.entry.swipeIndex + 1 }}/{{ state.confirmModal.entry.swipeCount }}
            </template>
            · {{ state.confirmModal.entry.name }}
          </strong>
        </span>
        <span class="stk-badge">
          {{ state.confirmModal.entry.isCurrentChat ? '当前聊天' : `历史聊天「${state.confirmModal.entry.chatFile}」` }}
        </span>
      </div>

      <template v-if="state.confirmModal.type === 'detach'">
        <div class="flex flex-col gap-1">
          <label class="text-[11px] font-medium text-fg-muted">新聊天名称</label>
          <input
            ref="detachInputRef"
            v-model="state.confirmModal.newChatName"
            type="text"
            class="stk-input"
            :disabled="state.confirmModal.busy"
            placeholder="输入新聊天名，或用 角色文件夹/新聊天名 存到其他角色目录"
          />
          <div class="text-[11px] text-fg-dim">
            默认保存在当前角色目录；使用 <code>角色名/新聊天名</code> 或 <code>角色名/</code> 可独立到其他角色目录。
          </div>
        </div>

        <ul class="m-0 flex flex-col gap-1.5 pl-4 text-[11px] leading-relaxed text-fg-muted">
          <li>
            <strong>新聊天树</strong>：本节点作为新聊天的 <code>#0</code> 开场白，连同
            <strong>{{ state.confirmModal.impact.ownTailEntryCount }}</strong> 条后续条目，共
            <strong>{{ state.confirmModal.impact.detachTransferCount }}</strong> 条一并迁移并重算索引。
          </li>
          <li>
            <strong>原地删除</strong>：新聊天保存成功后，才会原地递归删除原节点及子树；保存失败不影响原聊天。
          </li>
          <li>
            <strong>连锁影响</strong>：{{
              state.confirmModal.entry.swipeCount > 1 && state.confirmModal.impact.isActiveSwipe
                ? '原楼层将自动切换至相邻存活 Swipe 并还原其分支与前缀状态。'
                : state.confirmModal.entry.swipeCount > 1
                  ? '将从原楼层移除该非激活 Swipe 槽位及其子树，不影响原主线。'
                  : '原聊天将从本楼层起截断，该节点及后续分支会完整迁移至新聊天。'
            }}
          </li>
        </ul>

        <StkSwitch
          v-model="state.confirmModal.switchToNewChat"
          :disabled="state.confirmModal.busy"
          label="独立完成后立即切换到新聊天"
        />
      </template>

      <template v-else>
        <StkSwitch
          :model-value="state.confirmModal.impact.canNonRecursive ? state.confirmModal.recursive : true"
          :disabled="state.confirmModal.busy || !state.confirmModal.impact.canNonRecursive"
          label="递归删除后续分支"
          @update:model-value="v => { state.confirmModal.recursive = v; }"
        />

        <div
          v-if="!state.confirmModal.impact.canNonRecursive"
          class="rounded-lg border border-amber-400/35 bg-amber-400/10 px-3 py-2 text-[11px] text-amber-200"
        >
          {{ state.confirmModal.impact.nonRecursiveBlockedReason }}
        </div>

        <div class="rounded-lg border border-danger-border bg-danger-soft px-3 py-2.5 text-[11px] leading-relaxed text-fg">
          <div v-if="!state.confirmModal.impact.canNonRecursive || state.confirmModal.recursive">
            将永久删除本节点及其名下
            <strong>{{ state.confirmModal.impact.ownTailEntryCount }}</strong> 条后续分支条目，共
            <strong>{{ state.confirmModal.impact.recursiveDeleteCount }}</strong> 条。{{
              state.confirmModal.entry.swipeCount > 1 && state.confirmModal.impact.isActiveSwipe
                ? '原楼层将自动切换至相邻存活 Swipe 并还原其分支。'
                : ''
            }}
          </div>
          <div v-else>{{ state.confirmModal.impact.nonRecursiveDescription }}</div>
          <div class="mt-1 text-fg-muted">此操作将直接写入聊天记录文件且无法撤销。</div>
        </div>
      </template>
    </div>

    <template #footer>
      <button
        type="button"
        class="stk-btn-ghost"
        :disabled="state.confirmModal?.busy"
        @click="state.confirmModal = null"
      >
        取消
      </button>
      <button
        type="button"
        class="stk-btn-danger"
        :disabled="state.confirmModal?.busy"
        @click="submitConfirmDialog"
      >
        <Loader2 v-if="state.confirmModal?.busy" class="h-3.5 w-3.5 animate-spin" />
        <GitFork v-else-if="state.confirmModal?.type === 'detach'" class="h-3.5 w-3.5" />
        <Trash2 v-else class="h-3.5 w-3.5" />
        <span>
          {{
            state.confirmModal?.type === 'detach'
              ? state.confirmModal.busy
                ? '正在独立并保存…'
                : '确认独立并原地删除'
              : state.confirmModal?.busy
                ? '正在删除…'
                : '确认删除'
          }}
        </span>
      </button>
    </template>
  </StkDialog>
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
  gap: 4px;
  padding: 2px 8px;
  border-radius: 6px;
  border: 1px solid var(--stk-border-soft);
  background: rgba(255, 255, 255, 0.04);
  color: inherit;
  font-size: 11.5px;
  font-family: ui-monospace, 'SF Mono', Menlo, Consolas, monospace;
  cursor: pointer;
  transition: background 0.14s ease, border-color 0.14s ease;
}

.be-swipe-tab:hover {
  background: rgba(255, 255, 255, 0.11);
}

.be-swipe-tab.is-selected {
  border-color: var(--stk-accent);
  background: color-mix(in srgb, var(--stk-accent) 24%, transparent);
  font-weight: 700;
}

.be-swipe-tab.is-hit::after {
  content: '';
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: #facc15;
}

.be-btn {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 6px 12px;
  border-radius: 8px;
  border: 1px solid var(--stk-border);
  background: rgba(255, 255, 255, 0.06);
  color: inherit;
  font-size: 12.5px;
  cursor: pointer;
  transition: background 0.14s ease, border-color 0.14s ease;
}

.be-btn:hover:not(:disabled) {
  background: rgba(255, 255, 255, 0.14);
}

.be-btn:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}

.be-btn.is-primary {
  border-color: color-mix(in srgb, var(--stk-accent) 85%, transparent);
  background: color-mix(in srgb, var(--stk-accent) 30%, rgba(59, 130, 246, 0.25));
  font-weight: 600;
}

.be-btn.is-primary:hover:not(:disabled) {
  background: color-mix(in srgb, var(--stk-accent) 44%, rgba(59, 130, 246, 0.35));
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
