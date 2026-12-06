/**
 * 分支搜索器重型工作台面板 (Branch Explorer Workbench UI)
 *
 * - 双栏大弹窗：左侧「分支树 / 搜索列表」联动导航，右侧「完整预览 / 同层 Swipe 对比 / 匹配跳转 / 复制与跨分支定位」
 * - 移动端自动切换为全屏单栏 + 预览返回模式
 */

import { bus } from '../../core/bus.js';
import { CSS_PREFIX } from '../../core/meta.js';
import { buildChatBranchTree } from '../../shared/swipe-branch.js';
import { createAllChatsLoader, getActiveChatContext } from './chat-loader.js';
import {
  analyzeMutationImpact,
  executeDeleteEntry,
  executeDetachAsNewChat,
  suggestDetachedChatName,
} from './mutations.js';
import {
  buildSnippetHtml,
  escapeHtml,
  highlightFullText,
  passesFilters,
  searchEntries,
} from './search.js';

const P = CSS_PREFIX;
const CLS = `${P}-be`;

function fallbackScrollToMessage(mesId) {
  bus.emit('chat:explicit-scroll', { mesId });
  const chatEl = document.getElementById('chat');
  const mesEl = document.querySelector(`#chat > .mes[mesid="${mesId}"]`);
  if (!chatEl || !mesEl) return false;
  const chatRect = chatEl.getBoundingClientRect();
  const mesRect = mesEl.getBoundingClientRect();
  const desiredOffset = mesRect.height < chatEl.clientHeight * 0.75 ? Math.min(60, chatEl.clientHeight * 0.15) : 16;
  chatEl.scrollTop = Math.max(0, chatEl.scrollTop + (mesRect.top - chatRect.top) - desiredOffset);
  return true;
}

function getLocationMeta(entry) {
  if (entry.isOnCurrentMainline) {
    return { label: '当前主线', cls: 'is-mainline' };
  }
  if (entry.isSameFloorAltSwipe) {
    return { label: '同层 Swipe', cls: 'is-alt' };
  }
  return { label: '隐藏分支', cls: 'is-hidden-branch' };
}

function formatTrailText(trail) {
  if (!Array.isArray(trail) || trail.length === 0) return '';
  return trail.map(t => `#${t.mesId}(${t.swipeIndex + 1}/${t.swipeCount})`).join(' → ');
}

export function createBranchExplorerUI(ctx) {
  let backdropEl = null;
  let modalEl = null;
  let isOpen = false;
  let searchDebounceTimer = null;

  // 数据快照
  let treeData = null;
  let searchResult = null;
  const allChatsLoader = createAllChatsLoader(ctx);

  // UI 状态
  const state = {
    viewMode: 'list', // 'list' | 'tree'
    query: '',
    role: 'all', // 'all' | 'assistant' | 'user'
    scope: 'all', // 'all' | 'mainline' | 'non-mainline' | 'all-chats'
    caseSensitive: false,
    useRegex: false,
    includeReasoning: Boolean(ctx.settings?.includeReasoning),
    onlyBranchPoints: false,
    selectedId: null,
    expandedSwipes: new Set(), // 手动展开的非主线 Swipe nodeId
    collapsedSwipes: new Set(), // 手动折叠的主线 Swipe nodeId
    expandedLinearFolds: new Set(), // 手动展开的线性段 foldKey
    expandedChats: new Set(), // 全聊天记录模式下手动展开的历史聊天文件名
    collapsedChats: new Set(), // 全聊天记录模式下手动收起的聊天文件名
    allChatsLoading: false,
    allChatsLoaded: 0,
    allChatsTotal: 0,
    allChatsError: '',
    currentMatchIdx: 0,
    totalPreviewMatches: 0,
    mobilePreviewOpen: false,
    moreMenuOpen: false,
    confirmModal: null, // { type: 'delete' | 'detach', entry, impact, busy, ... }
  };

  // DOM 引用
  let refs = {};

  function buildModalDOM() {
    if (backdropEl) return;

    backdropEl = document.createElement('div');
    backdropEl.className = `${CLS}-backdrop`;
    backdropEl.hidden = true;

    backdropEl.innerHTML = `
      <div class="${CLS}-modal" role="dialog" aria-modal="true" aria-label="分支与全文搜索器">
        <div class="${CLS}-header">
          <div class="${CLS}-title-group">
            <div class="${CLS}-title">
              <i class="fa-solid fa-code-branch"></i>
              <span>分支搜索器</span>
            </div>
            <span class="${CLS}-stats" data-ref="stats"></span>
          </div>

          <div class="${CLS}-search-box">
            <i class="fa-solid fa-magnifying-glass ${CLS}-search-icon"></i>
            <input
              type="text"
              class="${CLS}-search-input"
              data-ref="searchInput"
              placeholder="搜索当前聊天所有楼层、Swipe 与隐藏分支（空格分词 AND）…"
              autocomplete="off"
              spellcheck="false"
            />
            <button type="button" class="${CLS}-search-clear" data-ref="clearBtn" title="清空搜索" hidden>
              <i class="fa-solid fa-xmark"></i>
            </button>
          </div>

          <div class="${CLS}-header-actions">
            <div class="${CLS}-segmented" role="tablist">
              <button type="button" class="${CLS}-seg-btn is-active" data-view="list" title="按结果列表浏览与搜索">
                <i class="fa-solid fa-list-ul"></i><span>结果列表</span>
              </button>
              <button type="button" class="${CLS}-seg-btn" data-view="tree" title="按时间线分叉拓扑浏览与搜索">
                <i class="fa-solid fa-sitemap"></i><span>分支树</span>
              </button>
            </div>
            <button type="button" class="${CLS}-icon-btn" data-ref="refreshBtn" title="重新扫描当前聊天">
              <i class="fa-solid fa-rotate-right"></i>
            </button>
            <button type="button" class="${CLS}-icon-btn" data-ref="closeBtn" title="关闭 (Esc)">
              <i class="fa-solid fa-xmark"></i>
            </button>
          </div>
        </div>

        <div class="${CLS}-toolbar">
          <div class="${CLS}-filter-group" data-group="scope">
            <span class="${CLS}-filter-label">范围</span>
            <button type="button" class="${CLS}-chip is-active" data-scope="all">全树</button>
            <button type="button" class="${CLS}-chip" data-scope="mainline">当前主线</button>
            <button type="button" class="${CLS}-chip" data-scope="non-mainline">仅非主线</button>
            <button type="button" class="${CLS}-chip" data-scope="all-chats" title="检索当前角色/群组的所有历史聊天及其 Swipe 与隐藏分支">全聊天记录</button>
          </div>

          <div class="${CLS}-filter-group" data-group="role">
            <span class="${CLS}-filter-label">角色</span>
            <button type="button" class="${CLS}-chip is-active" data-role="all">全部</button>
            <button type="button" class="${CLS}-chip" data-role="assistant">AI</button>
            <button type="button" class="${CLS}-chip" data-role="user">用户</button>
          </div>

          <div class="${CLS}-filter-group" data-group="opts">
            <button type="button" class="${CLS}-chip" data-opt="caseSensitive" title="区分大小写">Aa</button>
            <button type="button" class="${CLS}-chip" data-opt="useRegex" title="使用正则表达式">.*</button>
            <button type="button" class="${CLS}-chip" data-opt="includeReasoning" title="同时搜索思考过程 (reasoning)">含思考</button>
            <button type="button" class="${CLS}-chip" data-opt="onlyBranchPoints" title="树视图中折叠所有无分叉普通楼层">仅分叉点</button>
          </div>

          <div class="${CLS}-toolbar-spacer"></div>
          <div class="${CLS}-hit-summary" data-ref="hitSummary"></div>
        </div>

        <div class="${CLS}-workspace">
          <div class="${CLS}-left">
            <div class="${CLS}-left-subbar" data-ref="leftSubbar">
              <div class="${CLS}-left-subbar-actions" data-ref="treeTools">
                <button type="button" class="${CLS}-mini-btn" data-action="expandAll">
                  <i class="fa-solid fa-angles-down"></i>全部展开
                </button>
                <button type="button" class="${CLS}-mini-btn" data-action="mainlineOnly">
                  <i class="fa-solid fa-code-commit"></i>仅展主线
                </button>
                <button type="button" class="${CLS}-mini-btn" data-action="locateTail">
                  <i class="fa-solid fa-location-crosshairs"></i>定位末层
                </button>
              </div>
              <div class="${CLS}-left-subbar-actions" data-ref="listHint" hidden>
                <span style="font-size:11px;opacity:0.65;">↑ / ↓ 切换结果 · Enter 跳转</span>
              </div>
            </div>
            <div class="${CLS}-nav-scroll" data-ref="navScroll"></div>
          </div>

          <div class="${CLS}-right" data-ref="previewPane"></div>
        </div>

        <div class="${CLS}-confirm-overlay" data-ref="confirmOverlay" hidden></div>
      </div>
    `;

    modalEl = backdropEl.querySelector(`.${CLS}-modal`);
    refs = {
      stats: modalEl.querySelector('[data-ref="stats"]'),
      searchInput: modalEl.querySelector('[data-ref="searchInput"]'),
      clearBtn: modalEl.querySelector('[data-ref="clearBtn"]'),
      refreshBtn: modalEl.querySelector('[data-ref="refreshBtn"]'),
      closeBtn: modalEl.querySelector('[data-ref="closeBtn"]'),
      hitSummary: modalEl.querySelector('[data-ref="hitSummary"]'),
      treeTools: modalEl.querySelector('[data-ref="treeTools"]'),
      listHint: modalEl.querySelector('[data-ref="listHint"]'),
      navScroll: modalEl.querySelector('[data-ref="navScroll"]'),
      previewPane: modalEl.querySelector('[data-ref="previewPane"]'),
      confirmOverlay: modalEl.querySelector('[data-ref="confirmOverlay"]'),
    };

    bindEvents();
    document.body.appendChild(backdropEl);
  }

  function bindEvents() {
    backdropEl.addEventListener('click', e => {
      if (e.target === backdropEl) close();
    });

    refs.closeBtn.addEventListener('click', close);
    refs.refreshBtn.addEventListener('click', () => {
      rebuildIndex({ preserveSelection: true, forceRefresh: true });
      renderAll();
    });

    refs.searchInput.addEventListener('input', () => {
      const nextVal = refs.searchInput.value;
      state.query = nextVal;
      refs.clearBtn.hidden = !nextVal;
      clearTimeout(searchDebounceTimer);
      searchDebounceTimer = window.setTimeout(() => {
        runSearch();
        renderAll();
      }, 110);
    });

    refs.clearBtn.addEventListener('click', () => {
      state.query = '';
      refs.searchInput.value = '';
      refs.clearBtn.hidden = true;
      runSearch();
      renderAll();
      refs.searchInput.focus();
    });

    // 视图切换
    modalEl.querySelectorAll('[data-view]').forEach(btn => {
      btn.addEventListener('click', () => {
        const mode = btn.getAttribute('data-view');
        if (!mode || mode === state.viewMode) return;
        state.viewMode = mode;
        syncToolbarUI();
        renderNav();
      });
    });

    // 范围过滤
    modalEl.querySelectorAll('[data-scope]').forEach(btn => {
      btn.addEventListener('click', () => {
        const nextScope = btn.getAttribute('data-scope') || 'all';
        if (nextScope === state.scope) return;
        const prevIsAllChats = state.scope === 'all-chats';
        const nextIsAllChats = nextScope === 'all-chats';
        state.scope = nextScope;
        syncToolbarUI();
        if (prevIsAllChats !== nextIsAllChats) {
          rebuildIndex({ preserveSelection: false, forceRefresh: false });
        } else {
          runSearch();
        }
        renderAll();
      });
    });

    // 角色过滤
    modalEl.querySelectorAll('[data-role]').forEach(btn => {
      btn.addEventListener('click', () => {
        state.role = btn.getAttribute('data-role') || 'all';
        syncToolbarUI();
        runSearch();
        renderAll();
      });
    });

    // 布尔开关
    modalEl.querySelectorAll('[data-opt]').forEach(btn => {
      btn.addEventListener('click', () => {
        const key = btn.getAttribute('data-opt');
        if (!key) return;
        state[key] = !state[key];
        if (key === 'includeReasoning') {
          ctx.settings.includeReasoning = state.includeReasoning;
          ctx.saveSettings();
        }
        syncToolbarUI();
        runSearch();
        renderAll();
      });
    });

    // 树工具按钮
    refs.treeTools.addEventListener('click', e => {
      const btn = e.target.closest('[data-action]');
      if (!btn || !treeData) return;
      const action = btn.getAttribute('data-action');
      if (action === 'expandAll') {
        state.collapsedSwipes.clear();
        state.collapsedChats.clear();
        if (treeData.isMultiChat && Array.isArray(treeData.chatTrees)) {
          for (const ct of treeData.chatTrees) {
            state.expandedChats.add(ct.chatFile);
          }
        }
        for (const entry of treeData.flatEntries) {
          if (entry.childEntryCount > 0) {
            state.expandedSwipes.add(entry.id);
          }
        }
        renderNav();
      } else if (action === 'mainlineOnly') {
        state.expandedSwipes.clear();
        state.collapsedSwipes.clear();
        state.expandedLinearFolds.clear();
        state.expandedChats.clear();
        state.collapsedChats.clear();
        renderNav();
      } else if (action === 'locateTail') {
        const mainline = treeData.flatEntries.filter(en => en.isCurrentChat && en.isOnCurrentMainline);
        const last = mainline[mainline.length - 1];
        if (last) {
          selectEntry(last.id, { openMobilePreview: false, scrollNav: true });
        }
      }
    });

    // 左侧导航事件委托
    refs.navScroll.addEventListener('click', e => {
      const chatToggle = e.target.closest('[data-toggle-chat]');
      if (chatToggle) {
        e.stopPropagation();
        const chatFile = chatToggle.getAttribute('data-toggle-chat');
        const isCurrentlyExpanded = chatToggle.getAttribute('data-expanded') === 'true';
        if (isCurrentlyExpanded) {
          state.expandedChats.delete(chatFile);
          state.collapsedChats.add(chatFile);
        } else {
          state.collapsedChats.delete(chatFile);
          state.expandedChats.add(chatFile);
        }
        renderNav();
        return;
      }

      const toggleBtn = e.target.closest('[data-toggle-swipe]');
      if (toggleBtn) {
        e.stopPropagation();
        const id = toggleBtn.getAttribute('data-toggle-swipe');
        const isCurrentlyExpanded = toggleBtn.getAttribute('data-expanded') === 'true';
        if (isCurrentlyExpanded) {
          state.expandedSwipes.delete(id);
          state.collapsedSwipes.add(id);
        } else {
          state.collapsedSwipes.delete(id);
          state.expandedSwipes.add(id);
        }
        renderNav();
        return;
      }

      const foldBtn = e.target.closest('[data-toggle-fold]');
      if (foldBtn) {
        e.stopPropagation();
        const foldKey = foldBtn.getAttribute('data-toggle-fold');
        if (state.expandedLinearFolds.has(foldKey)) {
          state.expandedLinearFolds.delete(foldKey);
        } else {
          state.expandedLinearFolds.add(foldKey);
        }
        renderNav();
        return;
      }

      const card = e.target.closest('[data-entry-id]');
      if (card) {
        const entryId = card.getAttribute('data-entry-id');
        if (entryId) {
          selectEntry(entryId, { openMobilePreview: true, scrollNav: false });
        }
      }
    });

    // 点击弹窗空白或非菜单区域时自动收起「更多操作」浮层
    modalEl.addEventListener('click', e => {
      if (state.moreMenuOpen && !e.target.closest(`.${CLS}-more-wrap`)) {
        setMoreMenuOpen(false);
      }
    });

    // 右侧预览区事件委托
    refs.previewPane.addEventListener('click', e => {
      const target = e.target.closest('[data-preview-action]');
      if (!target) return;
      const action = target.getAttribute('data-preview-action');

      if (action === 'toggleMoreMenu') {
        e.stopPropagation();
        setMoreMenuOpen(!state.moreMenuOpen);
        return;
      }

      if (action === 'mobileBack') {
        setMoreMenuOpen(false);
        state.mobilePreviewOpen = false;
        modalEl.classList.remove('is-mobile-preview');
        return;
      }

      if (action === 'selectEntry') {
        setMoreMenuOpen(false);
        const entryId = target.getAttribute('data-entry-id');
        if (entryId) {
          selectEntry(entryId, { openMobilePreview: true, scrollNav: true });
        }
        return;
      }

      if (action === 'prevMatch') {
        stepPreviewMatch(-1);
        return;
      }

      if (action === 'nextMatch') {
        stepPreviewMatch(1);
        return;
      }

      if (action === 'copyText') {
        setMoreMenuOpen(false);
        const entry = treeData?.entryById.get(state.selectedId);
        if (entry) copyToClipboard(entry.text);
        return;
      }

      if (action === 'jumpToBranch') {
        setMoreMenuOpen(false);
        const entry = treeData?.entryById.get(state.selectedId);
        if (entry) jumpToEntry(entry);
        return;
      }

      if (action === 'openDetachConfirm') {
        setMoreMenuOpen(false);
        const entry = treeData?.entryById.get(state.selectedId);
        if (entry) openConfirmDialog('detach', entry);
        return;
      }

      if (action === 'openDeleteConfirm') {
        setMoreMenuOpen(false);
        const entry = treeData?.entryById.get(state.selectedId);
        if (entry) openConfirmDialog('delete', entry);
      }
    });

    // 二次确认层事件委托
    refs.confirmOverlay.addEventListener('click', e => {
      if (e.target === refs.confirmOverlay && !state.confirmModal?.busy) {
        closeConfirmDialog();
        return;
      }
      const btn = e.target.closest('[data-confirm-action]');
      if (!btn) return;
      const action = btn.getAttribute('data-confirm-action');
      if (action === 'cancel' && !state.confirmModal?.busy) {
        closeConfirmDialog();
      } else if (action === 'submit') {
        submitConfirmDialog();
      }
    });

    refs.confirmOverlay.addEventListener('change', e => {
      const target = e.target;
      if (!state.confirmModal || !(target instanceof HTMLInputElement)) return;
      if (target.dataset.confirmField === 'recursive') {
        state.confirmModal.recursive = target.checked;
        renderConfirmDialog();
      } else if (target.dataset.confirmField === 'switchToNewChat') {
        state.confirmModal.switchToNewChat = target.checked;
      }
    });

    refs.confirmOverlay.addEventListener('input', e => {
      const target = e.target;
      if (!state.confirmModal || !(target instanceof HTMLInputElement)) return;
      if (target.dataset.confirmField === 'newChatName') {
        state.confirmModal.newChatName = target.value;
      }
    });
  }

  function setMoreMenuOpen(open) {
    state.moreMenuOpen = Boolean(open);
    const wrap = refs.previewPane?.querySelector(`.${CLS}-more-wrap`);
    if (!wrap) return;
    wrap.classList.toggle('is-open', state.moreMenuOpen);
    const trigger = wrap.querySelector('[data-preview-action="toggleMoreMenu"]');
    if (trigger) trigger.setAttribute('aria-expanded', String(state.moreMenuOpen));
    const menu = wrap.querySelector(`.${CLS}-more-menu`);
    if (menu) menu.hidden = !state.moreMenuOpen;
  }

  function onGlobalKeyDown(e) {
    if (!isOpen) return;
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      if (state.confirmModal) {
        if (!state.confirmModal.busy) closeConfirmDialog();
        return;
      }
      if (state.moreMenuOpen) {
        setMoreMenuOpen(false);
        return;
      }
      if (state.mobilePreviewOpen && window.innerWidth <= 820) {
        state.mobilePreviewOpen = false;
        modalEl.classList.remove('is-mobile-preview');
      } else {
        close();
      }
      return;
    }

    if (state.confirmModal) return;

    // 列表模式支持上下键切换与回车跳转
    if (state.viewMode === 'list' && (e.key === 'ArrowDown' || e.key === 'ArrowUp' || e.key === 'Enter')) {
      const list = getListViewEntries();
      if (list.length === 0) return;

      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        const idx = list.findIndex(item => item.entry.id === state.selectedId);
        const delta = e.key === 'ArrowDown' ? 1 : -1;
        const nextIdx = idx === -1 ? 0 : (idx + delta + list.length) % list.length;
        selectEntry(list[nextIdx].entry.id, { openMobilePreview: false, scrollNav: true });
      } else if (e.key === 'Enter' && document.activeElement !== refs.searchInput) {
        const entry = treeData?.entryById.get(state.selectedId);
        if (entry) {
          e.preventDefault();
          jumpToEntry(entry);
        }
      }
    }
  }

  function syncToolbarUI() {
    modalEl.querySelectorAll('[data-view]').forEach(btn => {
      btn.classList.toggle('is-active', btn.getAttribute('data-view') === state.viewMode);
    });
    modalEl.querySelectorAll('[data-scope]').forEach(btn => {
      btn.classList.toggle('is-active', btn.getAttribute('data-scope') === state.scope);
    });
    modalEl.querySelectorAll('[data-role]').forEach(btn => {
      btn.classList.toggle('is-active', btn.getAttribute('data-role') === state.role);
    });
    modalEl.querySelectorAll('[data-opt]').forEach(btn => {
      const key = btn.getAttribute('data-opt');
      btn.classList.toggle('is-active', Boolean(state[key]));
    });
    refs.treeTools.hidden = state.viewMode !== 'tree';
    refs.listHint.hidden = state.viewMode !== 'list';
  }

  function updateStatsText() {
    if (!treeData || !refs.stats) return;
    const { stats } = treeData;
    const altTotal = stats.altSwipeEntries + stats.hiddenEntries;
    if (treeData.isMultiChat) {
      const progressPart = state.allChatsLoading
        ? ` · 加载中 ${state.allChatsLoaded}/${state.allChatsTotal}`
        : '';
      refs.stats.textContent =
        `共 ${stats.chatCount} 个聊天 · 总条目 ${stats.totalEntries} · 分叉点 ${stats.branchPoints}` +
        (altTotal > 0 ? ` · 非主线 ${altTotal}` : '') +
        progressPart;
      return;
    }
    refs.stats.textContent =
      `主线 ${stats.mainlineFloors} 层 · 总条目 ${stats.totalEntries} · 分叉点 ${stats.branchPoints}` +
      (altTotal > 0 ? ` · 非主线 ${altTotal}` : '');
  }

  function applyTreeData(nextTreeData, { preserveSelection = true } = {}) {
    treeData = nextTreeData;
    updateStatsText();
    runSearch();

    if (!preserveSelection || !state.selectedId || !treeData.entryById.has(state.selectedId)) {
      if (searchResult?.matches?.length > 0) {
        state.selectedId = searchResult.matches[0].entry.id;
      } else {
        const mainline = treeData.flatEntries.filter(en => en.isCurrentChat && en.isOnCurrentMainline);
        state.selectedId = mainline[mainline.length - 1]?.id || treeData.flatEntries[0]?.id || null;
      }
    }
  }

  function rebuildIndex({ preserveSelection = true, forceRefresh = false } = {}) {
    const stCtx = ctx.st.getContext();
    const chat = Array.isArray(stCtx?.chat) ? stCtx.chat : [];
    const info = getActiveChatContext(ctx);
    const curFile = info?.currentFile || '';

    if (state.scope !== 'all-chats') {
      allChatsLoader.abort();
      state.allChatsLoading = false;
      state.allChatsError = '';
      const singleTree = buildChatBranchTree(chat, { chatFile: curFile, isCurrentChat: true });
      applyTreeData(singleTree, { preserveSelection });
      return;
    }

    // 全聊天记录模式：先立即呈现当前聊天，同时按并发池增量拉取其余聊天并复用 buildChatBranchTree
    state.allChatsLoading = true;
    state.allChatsError = '';
    state.allChatsLoaded = 0;
    state.allChatsTotal = 0;

    allChatsLoader
      .loadAllChats({
        forceRefresh,
        onProgress: ({ merged, loadedFiles, totalFiles, done }) => {
          if (!isOpen || state.scope !== 'all-chats') return;
          state.allChatsLoaded = loadedFiles;
          state.allChatsTotal = totalFiles;
          state.allChatsLoading = !done;
          applyTreeData(merged, { preserveSelection: true });
          renderAll();
        },
      })
      .then(result => {
        if (!isOpen || state.scope !== 'all-chats' || result.aborted) return;
        state.allChatsLoading = false;
        state.allChatsLoaded = result.loadedFiles;
        state.allChatsTotal = result.totalFiles;
        applyTreeData(result.merged, { preserveSelection });
        renderAll();
      })
      .catch(err => {
        if (!isOpen || state.scope !== 'all-chats') return;
        console.warn('[分支搜索器] 加载全聊天记录失败:', err);
        state.allChatsLoading = false;
        state.allChatsError = err?.message || '加载全聊天记录失败';
        updateStatsText();
        renderAll();
      });
  }

  function runSearch() {
    if (!treeData) return;
    searchResult = searchEntries(treeData.flatEntries, state.query, {
      role: state.role,
      scope: state.scope,
      caseSensitive: state.caseSensitive,
      useRegex: state.useRegex,
      includeReasoning: state.includeReasoning,
      markClass: `${CLS}-mark`,
    });

    refs.searchInput.classList.toggle('has-error', Boolean(searchResult.error));
    refs.hitSummary.classList.toggle('is-error', Boolean(searchResult.error || state.allChatsError));

    if (searchResult.error) {
      refs.hitSummary.textContent = `正则错误: ${searchResult.error}`;
    } else if (state.allChatsError) {
      refs.hitSummary.textContent = state.allChatsError;
    } else if (searchResult.compiled.active) {
      const loadingSuffix = state.allChatsLoading
        ? `（扫描中 ${state.allChatsLoaded}/${state.allChatsTotal}…）`
        : '';
      refs.hitSummary.textContent = `命中 ${searchResult.matches.length} 条消息（共 ${searchResult.totalOccurrences} 处）${loadingSuffix}`;
      // 若当前选中项不在命中列表中，自动切到第一条命中结果方便即时预览
      if (searchResult.matches.length > 0 && !searchResult.matchById.has(state.selectedId)) {
        state.selectedId = searchResult.matches[0].entry.id;
      }
    } else if (state.allChatsLoading) {
      refs.hitSummary.textContent = `正在加载全聊天记录 ${state.allChatsLoaded}/${state.allChatsTotal}…`;
    } else {
      refs.hitSummary.textContent = '';
    }
  }

  function getListViewEntries() {
    if (!treeData) return [];
    if (searchResult?.compiled?.active) {
      return searchResult.matches;
    }
    // 无搜索词时展示满足角色/范围过滤的条目
    const list = [];
    for (const entry of treeData.flatEntries) {
      if (!passesFilters(entry, { role: state.role, scope: state.scope })) continue;
      list.push({
        entry,
        matchCount: 0,
        snippetHtml: buildSnippetHtml(entry.text, null, { maxLen: 140 }),
        snippetFromReasoning: false,
      });
    }
    return list;
  }

  /**
   * 预计算每个分支节点子树内的命中数，以便树视图自动展开含命中的隐藏子树并显示提示徽章。
   */
  function computeSubtreeHitMap(rootItems) {
    const map = new Map();
    if (!rootItems || !searchResult?.compiled?.active) return map;

    const visitSegment = items => {
      let total = 0;
      for (const item of items) {
        if (item.kind === 'linear') {
          if (searchResult.matchById.has(item.entry.id)) total += 1;
        } else {
          for (const sw of item.swipes) {
            const selfHit = searchResult.matchById.has(sw.entry.id) ? 1 : 0;
            const childHits = visitSegment(sw.children);
            map.set(sw.entry.id, { selfHit, childHits, total: selfHit + childHits });
            total += selfHit + childHits;
          }
        }
      }
      return total;
    };

    visitSegment(rootItems);
    return map;
  }

  function renderEntryCardHtml(entry, { isBranchSwipe = false, hasChildren = false, isExpanded = false, subtreeHits = null, showTrail = false, showChatBadge = false } = {}) {
    const queryActive = Boolean(searchResult?.compiled?.active);
    const matchInfo = searchResult?.matchById.get(entry.id) || null;
    const isSelected = state.selectedId === entry.id;
    const loc = getLocationMeta(entry);
    const filterPass = passesFilters(entry, { role: state.role, scope: state.scope });
    const isDimmed = (queryActive && !matchInfo && !(subtreeHits && subtreeHits.childHits > 0)) || !filterPass;

    const snippetHtml = matchInfo
      ? (matchInfo.snippetFromReasoning ? `<em>[思考]</em> ${matchInfo.snippetHtml}` : matchInfo.snippetHtml)
      : buildSnippetHtml(entry.text, null, { maxLen: 120 });

    const expandBtnHtml = isBranchSwipe && hasChildren
      ? `<button type="button" class="${CLS}-expand-toggle" data-toggle-swipe="${escapeHtml(entry.id)}" data-expanded="${isExpanded}" title="${isExpanded ? '收起子分支' : '展开子分支'}">
           <i class="fa-solid fa-chevron-${isExpanded ? 'down' : 'right'}"></i>
         </button>`
      : '';

    const swipeBadge = entry.swipeCount > 1
      ? `<span class="${CLS}-badge ${loc.cls}">Swipe ${entry.swipeIndex + 1}/${entry.swipeCount}</span>`
      : (showTrail ? `<span class="${CLS}-badge ${loc.cls}">${loc.label}</span>` : '');

    const childBadge = isBranchSwipe && entry.childEntryCount > 0
      ? `<span class="${CLS}-badge" title="该分支下共有 ${entry.childEntryCount} 条后续条目">+${entry.childEntryCount}</span>`
      : '';

    const hitBadge = matchInfo
      ? `<span class="${CLS}-badge is-hit">命中 ${matchInfo.matchCount}</span>`
      : (subtreeHits && subtreeHits.childHits > 0 && !isExpanded
        ? `<span class="${CLS}-badge is-subhit">子树命中 ${subtreeHits.childHits}</span>`
        : '');

    const hiddenEye = entry.isSystem
      ? `<i class="fa-regular fa-eye-slash ${CLS}-hidden-eye" title="该楼层已被隐藏 (is_system)"></i>`
      : '';

    const chatBadge = showChatBadge && entry.chatFile
      ? `<span class="${CLS}-badge ${CLS}-chat-badge${entry.isCurrentChat ? ' is-current-chat' : ''}" title="${escapeHtml(entry.chatFile)}">${entry.isCurrentChat ? '当前聊天' : escapeHtml(entry.chatFile)}</span>`
      : '';

    const trailText = showTrail ? formatTrailText(entry.trail) : '';
    const trailHtml = trailText ? `<div class="${CLS}-node-trail" title="${escapeHtml(trailText)}">路径: ${escapeHtml(trailText)}</div>` : '';

    return `
      <div
        class="${CLS}-node-card${isSelected ? ' is-selected' : ''}${matchInfo ? ' is-hit' : ''}${isDimmed ? ' is-dimmed' : ''}"
        data-entry-id="${escapeHtml(entry.id)}"
      >
        <div class="${CLS}-node-top">
          ${expandBtnHtml}
          <span class="${CLS}-dot ${loc.cls}" title="${loc.label}"></span>
          <span class="${CLS}-floor-id">#${entry.mesId}</span>
          <span class="${CLS}-role-name">${escapeHtml(entry.name)}</span>
          ${hiddenEye}
          ${swipeBadge}
          ${childBadge}
          ${hitBadge}
          ${chatBadge}
        </div>
        <div class="${CLS}-node-snippet">${snippetHtml || '<span style="opacity:0.5">（空消息）</span>'}</div>
        ${trailHtml}
      </div>
    `;
  }

  function renderTreeSegmentHtml(items, segmentKey, subtreeHitMap) {
    if (!Array.isArray(items) || items.length === 0) return '';

    const queryActive = Boolean(searchResult?.compiled?.active);
    let html = '';
    let linearRun = [];

    const flushLinearRun = runIdx => {
      if (linearRun.length === 0) return;

      const first = linearRun[0].entry;
      const last = linearRun[linearRun.length - 1].entry;
      const foldKey = `${segmentKey}:L:${first.mesId}-${last.mesId}:${runIdx}`;
      const hitEntries = queryActive
        ? linearRun.filter(it => searchResult.matchById.has(it.entry.id))
        : [];
      const hasSelected = linearRun.some(it => it.entry.id === state.selectedId);
      const shouldFold = (linearRun.length >= 2 || state.onlyBranchPoints) && !state.expandedLinearFolds.has(foldKey) && hitEntries.length === 0 && !hasSelected;

      if (shouldFold) {
        const rangeLabel = first.mesId === last.mesId
          ? `#${first.mesId}（1 条无分叉消息）`
          : `#${first.mesId} ~ #${last.mesId}（${linearRun.length} 条连续消息）`;
        html += `
          <button type="button" class="${CLS}-linear-fold${hitEntries.length > 0 ? ' has-hit' : ''}" data-toggle-fold="${escapeHtml(foldKey)}">
            <i class="fa-solid fa-ellipsis"></i>
            <span>展开 ${rangeLabel}</span>
          </button>
        `;
      } else {
        const canCollapse = linearRun.length >= 2 || state.onlyBranchPoints;
        html += `<div class="${CLS}-linear-group">`;
        if (canCollapse && hitEntries.length === 0) {
          html += `
            <button type="button" class="${CLS}-linear-collapse-bar" data-toggle-fold="${escapeHtml(foldKey)}">
              <i class="fa-solid fa-chevron-up"></i>
              <span>收起 #${first.mesId} ~ #${last.mesId}（${linearRun.length} 条）</span>
            </button>
          `;
        }
        for (const it of linearRun) {
          html += renderEntryCardHtml(it.entry);
        }
        html += `</div>`;
      }

      linearRun = [];
    };

    items.forEach((item, idx) => {
      if (item.kind === 'linear') {
        linearRun.push(item);
        return;
      }

      flushLinearRun(idx);

      const branchEye = item.isSystem
        ? `<i class="fa-regular fa-eye-slash ${CLS}-hidden-eye" title="该楼层已被隐藏 (is_system)"></i>`
        : '';

      html += `
        <div class="${CLS}-branch-group">
          <div class="${CLS}-branch-header">
            <i class="fa-solid fa-code-branch" style="opacity:0.65"></i>
            <span>#${item.mesId} · ${escapeHtml(item.name)}</span>
            ${branchEye}
            <span class="${CLS}-branch-header-badge">${item.swipes.length} Swipes</span>
          </div>
          <div class="${CLS}-branch-swipes">
      `;

      for (const sw of item.swipes) {
        const hasChildren = sw.children.length > 0;
        const hits = subtreeHitMap.get(sw.entry.id) || null;
        // 展开规则：手动展开优先；搜索命中子树自动展开；默认仅展开当前主线分支
        let isExpanded = false;
        if (hasChildren) {
          if (state.expandedSwipes.has(sw.entry.id)) {
            isExpanded = true;
          } else if (state.collapsedSwipes.has(sw.entry.id)) {
            isExpanded = false;
          } else if (hits && hits.childHits > 0) {
            isExpanded = true;
          } else if (sw.entry.isOnCurrentMainline) {
            isExpanded = true;
          }
        }

        html += renderEntryCardHtml(sw.entry, {
          isBranchSwipe: true,
          hasChildren,
          isExpanded,
          subtreeHits: hits,
        });

        if (hasChildren && isExpanded) {
          html += `<div class="${CLS}-subtree">${renderTreeSegmentHtml(sw.children, sw.entry.id, subtreeHitMap)}</div>`;
        }
      }

      html += `</div></div>`;
    });

    flushLinearRun(items.length);
    return html;
  }

  function renderNav() {
    if (!treeData || treeData.flatEntries.length === 0) {
      refs.navScroll.innerHTML = `
        <div class="${CLS}-empty">
          <i class="fa-regular fa-comments"></i>
          <div>当前聊天暂无消息记录</div>
        </div>
      `;
      return;
    }

    if (searchResult?.error) {
      refs.navScroll.innerHTML = `
        <div class="${CLS}-empty">
          <i class="fa-solid fa-triangle-exclamation"></i>
          <div>正则表达式无效：${escapeHtml(searchResult.error)}</div>
        </div>
      `;
      return;
    }

    if (state.viewMode === 'tree') {
      if (treeData.isMultiChat && Array.isArray(treeData.chatTrees)) {
        const queryActive = Boolean(searchResult?.compiled?.active);
        const sections = treeData.chatTrees.map(chatTree => {
          const hitCount = queryActive
            ? chatTree.flatEntries.reduce((acc, en) => acc + (searchResult.matchById.has(en.id) ? 1 : 0), 0)
            : 0;
          const hasSelected = Boolean(state.selectedId && chatTree.entryById.has(state.selectedId));
          let isExpanded = false;
          if (state.expandedChats.has(chatTree.chatFile)) {
            isExpanded = true;
          } else if (state.collapsedChats.has(chatTree.chatFile)) {
            isExpanded = false;
          } else if (queryActive) {
            isExpanded = hitCount > 0;
          } else {
            isExpanded = chatTree.isCurrentChat || hasSelected;
          }

          const isDimmed = queryActive && hitCount === 0;
          const bodyHtml = isExpanded
            ? `<div class="${CLS}-chat-group-body">${
                chatTree.root.length > 0
                  ? renderTreeSegmentHtml(chatTree.root, chatTree.chatFile, computeSubtreeHitMap(chatTree.root))
                  : `<div class="${CLS}-chat-empty">（空聊天记录）</div>`
              }</div>`
            : '';

          return `
            <div class="${CLS}-chat-group${isDimmed ? ' is-dimmed' : ''}">
              <button
                type="button"
                class="${CLS}-chat-group-header${hitCount > 0 ? ' has-hit' : ''}"
                data-toggle-chat="${escapeHtml(chatTree.chatFile)}"
                data-expanded="${isExpanded}"
              >
                <i class="fa-solid fa-chevron-${isExpanded ? 'down' : 'right'} ${CLS}-chat-chevron"></i>
                <i class="fa-regular fa-comments" style="opacity:0.65"></i>
                <span class="${CLS}-chat-name" title="${escapeHtml(chatTree.chatFile)}">${escapeHtml(chatTree.chatFile || '未命名聊天')}</span>
                ${chatTree.isCurrentChat ? `<span class="${CLS}-badge is-mainline">当前</span>` : ''}
                <span class="${CLS}-badge">${chatTree.stats.totalEntries} 条</span>
                ${chatTree.stats.branchPoints > 0 ? `<span class="${CLS}-badge">${chatTree.stats.branchPoints} 分叉</span>` : ''}
                ${hitCount > 0 ? `<span class="${CLS}-badge is-hit">命中 ${hitCount}</span>` : ''}
              </button>
              ${bodyHtml}
            </div>
          `;
        });
        refs.navScroll.innerHTML = `<div class="${CLS}-tree-root">${sections.join('')}</div>`;
        return;
      }

      const subtreeHitMap = computeSubtreeHitMap(treeData.root);
      const treeHtml = renderTreeSegmentHtml(treeData.root, 'root', subtreeHitMap);
      refs.navScroll.innerHTML = `<div class="${CLS}-tree-root">${treeHtml}</div>`;
      return;
    }

    // 列表模式
    const list = getListViewEntries();
    if (list.length === 0) {
      refs.navScroll.innerHTML = `
        <div class="${CLS}-empty">
          <i class="fa-solid fa-magnifying-glass"></i>
          <div>${searchResult?.compiled?.active ? '没有找到匹配的消息或 Swipe' : '当前筛选条件下暂无消息'}</div>
        </div>
      `;
      return;
    }

    const showChatBadge = Boolean(treeData.isMultiChat);
    const cards = list.map(item => renderEntryCardHtml(item.entry, { showTrail: true, showChatBadge })).join('');
    refs.navScroll.innerHTML = `<div class="${CLS}-list">${cards}</div>`;
  }

  function renderPreview() {
    state.moreMenuOpen = false;
    const entry = state.selectedId ? treeData?.entryById.get(state.selectedId) : null;
    if (!entry) {
      refs.previewPane.innerHTML = `
        <div class="${CLS}-empty">
          <i class="fa-regular fa-file-lines"></i>
          <div>在左侧选择一条消息或 Swipe 分支以查看完整内容</div>
        </div>
      `;
      return;
    }

    const loc = getLocationMeta(entry);
    const siblings = treeData.floorSwipesMap.get(entry.floorKey) || [entry];
    const highlightRe = searchResult?.compiled?.active && !searchResult?.error
      ? searchResult.compiled.highlightRegex
      : null;

    // 思考过程与正文高亮
    let totalMatches = 0;
    let reasoningHtml = '';
    let reasoningHit = false;
    if (entry.reasoning) {
      const rRes = highlightFullText(entry.reasoning, state.includeReasoning ? highlightRe : null, {
        markClass: `${CLS}-mark`,
        startIdx: 0,
      });
      reasoningHtml = rRes.html;
      reasoningHit = rRes.count > 0;
      totalMatches += rRes.count;
    }

    const textRes = highlightFullText(entry.text, highlightRe, {
      markClass: `${CLS}-mark`,
      startIdx: totalMatches,
    });
    totalMatches += textRes.count;
    state.totalPreviewMatches = totalMatches;
    state.currentMatchIdx = totalMatches > 0 ? 0 : -1;

    // 面包屑路径
    let breadcrumbsHtml = '';
    if (entry.trail.length > 0) {
      const crumbs = entry.trail
        .map(
          t => `<button type="button" class="${CLS}-crumb-btn" data-preview-action="selectEntry" data-entry-id="${escapeHtml(t.nodeId)}">#${t.mesId} (${t.swipeIndex + 1}/${t.swipeCount})</button>`,
        )
        .join(`<span class="${CLS}-crumb-sep"><i class="fa-solid fa-angle-right"></i></span>`);
      breadcrumbsHtml = `
        <div class="${CLS}-breadcrumbs">
          <span style="opacity:0.55;font-size:11px;">分叉路径:</span>
          ${crumbs}
          <span class="${CLS}-crumb-sep"><i class="fa-solid fa-angle-right"></i></span>
          <span style="font-family:ui-monospace,monospace;font-size:11px;opacity:0.85;">#${entry.mesId} (${entry.swipeIndex + 1}/${entry.swipeCount})</span>
        </div>
      `;
    }

    // 同层 Swipe 对比切换条
    let swipeTabsHtml = '';
    if (siblings.length > 1) {
      const tabs = siblings
        .map(sib => {
          const isSel = sib.id === entry.id;
          const isHit = Boolean(searchResult?.matchById.has(sib.id));
          const dotCls = sib.isOnCurrentMainline ? 'is-mainline' : (sib.isSameFloorAltSwipe ? 'is-alt' : 'is-hidden-branch');
          const subTag = sib.childEntryCount > 0 ? ` +${sib.childEntryCount}` : '';
          return `
            <button
              type="button"
              class="${CLS}-swipe-tab${isSel ? ' is-selected' : ''}${isHit ? ' is-hit' : ''}"
              data-preview-action="selectEntry"
              data-entry-id="${escapeHtml(sib.id)}"
              title="查看 Swipe ${sib.swipeIndex + 1}/${sib.swipeCount}${sib.isOnCurrentMainline ? '（当前激活）' : ''}"
            >
              <span class="${CLS}-dot ${dotCls}"></span>
              <span>${sib.swipeIndex + 1}${subTag}</span>
            </button>
          `;
        })
        .join('');
      swipeTabsHtml = `
        <div class="${CLS}-swipe-tabs">
          <span class="${CLS}-swipe-tabs-label">同层 Swipe:</span>
          ${tabs}
        </div>
      `;
    }

    // 跳转按钮状态
    const hasGlobalSwipe = Boolean(ctx.getService('global-swipe')?.revealBranchPath);
    const canJump = entry.isOnCurrentMainline || hasGlobalSwipe;
    const jumpLabel = !entry.isCurrentChat
      ? '切换聊天并跳转'
      : (entry.isOnCurrentMainline ? '滚动定位到此处' : '切换分支并跳转');
    const jumpTitle = canJump ? jumpLabel : '需启用「全局 Swipe」模块以切换到其他 Swipe / 隐藏分支';

    const reasoningBlockHtml = entry.reasoning
      ? `
        <details class="${CLS}-reasoning-box"${reasoningHit ? ' open' : ''}>
          <summary><i class="fa-solid fa-brain" style="margin-right:5px;opacity:0.7"></i>思考过程 (${entry.reasoning.length} 字)${reasoningHit ? ' · 含搜索命中' : ''}</summary>
          <div class="${CLS}-reasoning-content">${reasoningHtml}</div>
        </details>
      `
      : '';

    const matchNavHtml = totalMatches > 0
      ? `
        <div class="${CLS}-match-nav">
          <span data-ref="matchCounter">1 / ${totalMatches}</span>
          <button type="button" class="${CLS}-mini-btn" data-preview-action="prevMatch" title="上一个匹配">
            <i class="fa-solid fa-chevron-up"></i>
          </button>
          <button type="button" class="${CLS}-mini-btn" data-preview-action="nextMatch" title="下一个匹配">
            <i class="fa-solid fa-chevron-down"></i>
          </button>
        </div>
      `
      : '';

    refs.previewPane.innerHTML = `
      <div class="${CLS}-preview-header">
        <button type="button" class="${CLS}-mobile-back" data-preview-action="mobileBack">
          <i class="fa-solid fa-arrow-left"></i><span>返回列表</span>
        </button>
        <div class="${CLS}-preview-meta">
          ${!entry.isCurrentChat && entry.chatFile ? `<span class="${CLS}-badge ${CLS}-chat-badge" title="${escapeHtml(entry.chatFile)}"><i class="fa-regular fa-comments"></i> ${escapeHtml(entry.chatFile)}</span>` : ''}
          <span class="${CLS}-floor-id">#${entry.mesId}</span>
          <span class="${CLS}-preview-name">${escapeHtml(entry.name)}</span>
          <span class="${CLS}-badge ${loc.cls}">${loc.label}</span>
          ${entry.swipeCount > 1 ? `<span class="${CLS}-badge">Swipe ${entry.swipeIndex + 1}/${entry.swipeCount}</span>` : ''}
          ${entry.isSystem ? `<span class="${CLS}-badge" title="该楼层已被 /hide 隐藏"><i class="fa-regular fa-eye-slash"></i> 已隐藏</span>` : ''}
          <span class="${CLS}-preview-submeta">${entry.text.length} 字${entry.sendDate ? ` · ${escapeHtml(entry.sendDate)}` : ''}</span>
        </div>
        ${breadcrumbsHtml}
        ${swipeTabsHtml}
      </div>

      <div class="${CLS}-preview-body" data-ref="previewBody">
        ${reasoningBlockHtml}
        <div class="${CLS}-preview-text">${textRes.html || '<span style="opacity:0.5">（空消息）</span>'}</div>
      </div>

      <div class="${CLS}-preview-footer">
        <div class="${CLS}-footer-left">
          <div class="${CLS}-more-wrap">
            <button
              type="button"
              class="${CLS}-more-trigger"
              data-preview-action="toggleMoreMenu"
              aria-haspopup="menu"
              aria-expanded="false"
              title="更多节点操作"
            >
              <i class="fa-solid fa-ellipsis"></i>
            </button>
            <div class="${CLS}-more-menu" role="menu" hidden>
              <div class="${CLS}-more-menu-title">节点管理</div>
              <button
                type="button"
                class="${CLS}-more-item is-warn-item"
                role="menuitem"
                data-preview-action="openDetachConfirm"
                title="将此节点作为新聊天的开场白并迁移其完整分支树，然后原地删除（需二次确认）"
              >
                <i class="fa-solid fa-code-fork"></i>
                <span>独立为新聊天…</span>
              </button>
              <button
                type="button"
                class="${CLS}-more-item is-danger-item"
                role="menuitem"
                data-preview-action="openDeleteConfirm"
                title="删除此节点（可选择是否递归删除后续分支，需二次确认）"
              >
                <i class="fa-regular fa-trash-can"></i>
                <span>删除节点…</span>
              </button>
            </div>
          </div>
          ${matchNavHtml}
        </div>
        <div class="${CLS}-footer-actions">
          <button type="button" class="${CLS}-btn" data-preview-action="copyText">
            <i class="fa-regular fa-copy"></i><span>复制正文</span>
          </button>
          <button
            type="button"
            class="${CLS}-btn is-primary"
            data-preview-action="jumpToBranch"
            ${canJump ? '' : 'disabled'}
            title="${escapeHtml(jumpTitle)}"
          >
            <i class="fa-solid fa-arrow-up-right-from-square"></i><span>${jumpLabel}</span>
          </button>
        </div>
      </div>
    `;

    if (totalMatches > 0) {
      focusPreviewMatch(0, { smooth: false });
    }
  }

  function focusPreviewMatch(idx, { smooth = true } = {}) {
    const marks = refs.previewPane.querySelectorAll(`.${CLS}-mark[data-match-idx]`);
    if (!marks.length) return;
    const clamped = ((idx % marks.length) + marks.length) % marks.length;
    state.currentMatchIdx = clamped;

    marks.forEach((m, i) => m.classList.toggle('is-current-match', i === clamped));
    const target = marks[clamped];
    if (target) {
      target.scrollIntoView({ behavior: smooth ? 'smooth' : 'auto', block: 'center' });
    }
    const counter = refs.previewPane.querySelector('[data-ref="matchCounter"]');
    if (counter) {
      counter.textContent = `${clamped + 1} / ${marks.length}`;
    }
  }

  function stepPreviewMatch(delta) {
    if (state.totalPreviewMatches <= 0) return;
    focusPreviewMatch(state.currentMatchIdx + delta, { smooth: true });
  }

  function selectEntry(entryId, { openMobilePreview = false, scrollNav = false } = {}) {
    if (!treeData?.entryById.has(entryId)) return;
    state.selectedId = entryId;
    if (openMobilePreview && window.innerWidth <= 820) {
      state.mobilePreviewOpen = true;
      modalEl.classList.add('is-mobile-preview');
    }

    // 同步左侧选中高亮，不整体重建导航 DOM（除非目标节点当前不在 DOM 中）
    let card = refs.navScroll.querySelector(`[data-entry-id="${CSS.escape(entryId)}"]`);
    if (!card && state.viewMode === 'tree') {
      // 目标可能在折叠的祖先分支或聊天分组中：展开其所属聊天与祖先并重绘树
      const entry = treeData.entryById.get(entryId);
      if (entry) {
        if (entry.chatFile) {
          state.collapsedChats.delete(entry.chatFile);
          state.expandedChats.add(entry.chatFile);
        }
        for (const t of entry.trail) {
          state.collapsedSwipes.delete(t.nodeId);
          state.expandedSwipes.add(t.nodeId);
        }
      }
      renderNav();
      card = refs.navScroll.querySelector(`[data-entry-id="${CSS.escape(entryId)}"]`);
    }

    refs.navScroll.querySelectorAll(`.${CLS}-node-card.is-selected`).forEach(el => {
      el.classList.remove('is-selected');
    });
    if (card) {
      card.classList.add('is-selected');
      if (scrollNav) {
        card.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
      }
    }

    renderPreview();
  }

  async function copyToClipboard(text) {
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(text);
      } else {
        const ta = document.createElement('textarea');
        ta.value = text;
        ta.style.position = 'fixed';
        ta.style.opacity = '0';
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

  async function jumpToEntry(entry) {
    const gs = ctx.getService('global-swipe');

    if (!entry.isOnCurrentMainline && !gs?.revealBranchPath) {
      toastr.warning('请先启用「全局 Swipe」模块后再跳转到其他 Swipe 或隐藏分支', '分支搜索器');
      return;
    }

    close();

    // 若目标位于其他历史聊天文件，先切换到该聊天
    if (!entry.isCurrentChat && entry.chatFile) {
      const info = getActiveChatContext(ctx);
      const stCtx = ctx.st.getContext();
      try {
        if (info?.isGroup) {
          await stCtx.openGroupChat(info.groupId, entry.chatFile);
        } else {
          await stCtx.openCharacterChat(entry.chatFile);
        }
        // 等待新聊天 DOM 稳定一帧
        await new Promise(resolve => window.requestAnimationFrame(() => window.requestAnimationFrame(resolve)));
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
        toastr.info(`目标楼层 #${entry.mesId} 当前未加载到视口（可能被消息懒加载折叠）`, '分支搜索器');
      }
      return;
    }

    // 若本节点自身不可滑（如隐藏分支中的系统提示），先按祖先路径展开分支，再滚动定位到目标楼层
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

  /**
   * 为历史聊天节点构造近似影响评估（无需阻塞等待网络；最终提交时仍会在真实文件上复检）。
   */
  function buildFallbackImpactForHistoryEntry(entry) {
    const ownTailEntryCount = entry.childEntryCount || 0;
    const isRootSingle = entry.mesId === 0 && entry.swipeCount === 1 && entry.trail.length === 0;
    const canNonRecursive = entry.swipeCount === 1 || ownTailEntryCount === 0;
    const nonRecursiveBlockedReason = !canNonRecursive
      ? (entry.isActiveInFloor
        ? '历史聊天多 Swipe 分支节点默认采用递归删除以确保分支一致性。'
        : '该非激活 Swipe 下挂有独立子分支，删去父 Swipe 后子树无法孤立挂载，仅支持递归删除。')
      : '';
    const nonRecursiveDescription = entry.swipeCount === 1
      ? (ownTailEntryCount > 0 ? `仅删除 #${entry.mesId} 本身，后续楼层自动上移衔接。` : `仅删除 #${entry.mesId} 本身。`)
      : `删除 #${entry.mesId} 的 Swipe ${entry.swipeIndex + 1}/${entry.swipeCount}（无后续分支）。`;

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
      nonRecursiveBlockedReason,
      nonRecursiveDescription,
      canDetach: !isRootSingle,
      detachBlockedReason: isRootSingle ? '该节点已是该聊天唯一的根节点（#0 且无其他 Swipe），无需独立为新聊天。' : '',
      affectsLiveMainline: false,
    };
  }

  function openConfirmDialog(type, entry) {
    const stCtx = ctx.st.getContext();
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

    const existingNames = treeData?.isMultiChat && Array.isArray(treeData.chatTrees)
      ? treeData.chatTrees.map(t => t.chatFile)
      : [entry.chatFile || getActiveChatContext(ctx)?.currentFile || ''];

    state.confirmModal = {
      type,
      entry,
      impact,
      busy: false,
      recursive: true,
      newChatName: type === 'detach' ? suggestDetachedChatName(entry.chatFile || getActiveChatContext(ctx)?.currentFile, entry, existingNames) : '',
      switchToNewChat: false,
    };

    renderConfirmDialog();
    refs.confirmOverlay.hidden = false;

    if (type === 'detach') {
      window.requestAnimationFrame(() => {
        const input = refs.confirmOverlay.querySelector('[data-confirm-field="newChatName"]');
        if (input) {
          input.focus();
          input.select();
        }
      });
    }
  }

  function closeConfirmDialog() {
    state.confirmModal = null;
    if (refs.confirmOverlay) {
      refs.confirmOverlay.hidden = true;
      refs.confirmOverlay.innerHTML = '';
    }
  }

  function renderConfirmDialog() {
    const cm = state.confirmModal;
    if (!cm || !refs.confirmOverlay) return;

    const { type, entry, impact, busy } = cm;
    const targetDesc = `#${entry.mesId}${entry.swipeCount > 1 ? ` (Swipe ${entry.swipeIndex + 1}/${entry.swipeCount})` : ''} · ${entry.name}`;
    const sourceChatLabel = entry.isCurrentChat ? '当前聊天' : `历史聊天「${entry.chatFile}」`;

    if (type === 'detach') {
      const originChainTip = entry.swipeCount > 1 && impact.isActiveSwipe
        ? '原楼层将自动切换至相邻存活 Swipe 并还原其分支与前缀状态。'
        : (entry.swipeCount > 1
          ? '将从原楼层移除该非激活 Swipe 槽位及其子树，不影响原主线。'
          : '原聊天将从本楼层起截断（该节点及后续分支已完整迁移至新聊天）。');

      refs.confirmOverlay.innerHTML = `
        <div class="${CLS}-confirm-dialog" role="alertdialog" aria-modal="true">
          <div class="${CLS}-confirm-header">
            <i class="fa-solid fa-code-fork ${CLS}-confirm-icon is-warn"></i>
            <div class="${CLS}-confirm-title">独立为新聊天（并原地删除）</div>
          </div>

          <div class="${CLS}-confirm-body">
            <div class="${CLS}-confirm-target">
              <span>目标节点：<strong>${escapeHtml(targetDesc)}</strong></span>
              <span class="${CLS}-badge">${escapeHtml(sourceChatLabel)}</span>
            </div>

            <div class="${CLS}-confirm-field">
              <label class="${CLS}-confirm-label">新聊天名称</label>
              <input
                type="text"
                class="${CLS}-confirm-input"
                data-confirm-field="newChatName"
                value="${escapeHtml(cm.newChatName)}"
                placeholder="输入新聊天名，或用 角色文件夹/新聊天名 存到其他角色目录"
                ${busy ? 'disabled' : ''}
              />
              <div class="${CLS}-confirm-hint">默认保存在当前角色目录；使用 <code>角色名/新聊天名</code>（或 <code>角色名/</code>）可独立到其他角色聊天目录。</div>
            </div>

            <ul class="${CLS}-confirm-impacts">
              <li><strong>新聊天树</strong>：本节点将作为新聊天的开场白 <code>#0</code>，连同其下 <strong>${impact.ownTailEntryCount}</strong> 条后续分支条目（共 <strong>${impact.detachTransferCount}</strong> 条）完整迁移，并自动重算嵌套分支的前缀隐藏与幽灵摘要索引。</li>
              <li><strong>原地删除</strong>：新聊天保存成功后，才会从${escapeHtml(sourceChatLabel)}中原地递归删除本节点及其后续子树；若保存失败，原聊天不受任何影响。</li>
              <li><strong>连锁影响</strong>：${escapeHtml(originChainTip)}</li>
            </ul>

            <label class="${CLS}-confirm-check">
              <input type="checkbox" data-confirm-field="switchToNewChat" ${cm.switchToNewChat ? 'checked' : ''} ${busy ? 'disabled' : ''} />
              <span>独立完成后立即切换到新聊天</span>
            </label>
          </div>

          <div class="${CLS}-confirm-footer">
            <button type="button" class="${CLS}-btn" data-confirm-action="cancel" ${busy ? 'disabled' : ''}>取消</button>
            <button type="button" class="${CLS}-btn is-danger" data-confirm-action="submit" ${busy ? 'disabled' : ''}>
              <i class="fa-solid ${busy ? 'fa-spinner fa-spin' : 'fa-code-fork'}"></i>
              <span>${busy ? '正在独立并保存…' : '确认独立并原地删除'}</span>
            </button>
          </div>
        </div>
      `;
      return;
    }

    // 删除确认弹窗
    const recursiveChecked = impact.canNonRecursive ? cm.recursive : true;
    const impactDesc = recursiveChecked
      ? `将永久删除本节点及其名下 <strong>${impact.ownTailEntryCount}</strong> 条后续分支条目（共 <strong>${impact.recursiveDeleteCount}</strong> 条）。` +
        (entry.swipeCount > 1 && impact.isActiveSwipe
          ? '原楼层将自动切换至相邻存活 Swipe 并还原其分支。'
          : '')
      : escapeHtml(impact.nonRecursiveDescription);

    refs.confirmOverlay.innerHTML = `
      <div class="${CLS}-confirm-dialog" role="alertdialog" aria-modal="true">
        <div class="${CLS}-confirm-header">
          <i class="fa-solid fa-triangle-exclamation ${CLS}-confirm-icon is-danger"></i>
          <div class="${CLS}-confirm-title">确认删除节点</div>
        </div>

        <div class="${CLS}-confirm-body">
          <div class="${CLS}-confirm-target">
            <span>目标节点：<strong>${escapeHtml(targetDesc)}</strong></span>
            <span class="${CLS}-badge">${escapeHtml(sourceChatLabel)}</span>
          </div>

          <label class="${CLS}-confirm-check${impact.canNonRecursive ? '' : ' is-disabled'}">
            <input
              type="checkbox"
              data-confirm-field="recursive"
              ${recursiveChecked ? 'checked' : ''}
              ${busy || !impact.canNonRecursive ? 'disabled' : ''}
            />
            <span>递归删除后续分支（默认开启）</span>
          </label>

          ${!impact.canNonRecursive ? `<div class="${CLS}-confirm-note">${escapeHtml(impact.nonRecursiveBlockedReason)}</div>` : ''}

          <div class="${CLS}-confirm-impact-box">
            <div>${impactDesc}</div>
            <div style="margin-top:4px;opacity:0.72;">此操作将直接写入聊天记录文件且无法撤销，请确认后再执行。</div>
          </div>
        </div>

        <div class="${CLS}-confirm-footer">
          <button type="button" class="${CLS}-btn" data-confirm-action="cancel" ${busy ? 'disabled' : ''}>取消</button>
          <button type="button" class="${CLS}-btn is-danger" data-confirm-action="submit" ${busy ? 'disabled' : ''}>
            <i class="fa-solid ${busy ? 'fa-spinner fa-spin' : 'fa-trash-can'}"></i>
            <span>${busy ? '正在删除…' : '确认删除'}</span>
          </button>
        </div>
      </div>
    `;
  }

  async function submitConfirmDialog() {
    const cm = state.confirmModal;
    if (!cm || cm.busy) return;

    cm.busy = true;
    renderConfirmDialog();

    try {
      if (cm.type === 'detach') {
        const res = await executeDetachAsNewChat(ctx, cm.entry, {
          newChatName: cm.newChatName,
          switchToNewChat: cm.switchToNewChat,
        });
        allChatsLoader.clearCache();
        closeConfirmDialog();
        toastr.success(
          `已独立为新聊天「${res.newChatName}」（迁移 ${res.transferredCount} 条），并已原地删除原节点`,
          '分支搜索器',
        );
        if (res.switchSkippedReason) {
          toastr.info(res.switchSkippedReason, '分支搜索器');
        }
        if (res.switched) {
          close();
          return;
        }
        rebuildIndex({ preserveSelection: false, forceRefresh: state.scope === 'all-chats' });
        renderAll();
        return;
      }

      // delete
      const recursive = cm.impact.canNonRecursive ? cm.recursive : true;
      const res = await executeDeleteEntry(ctx, cm.entry, { recursive });
      if (!cm.entry.isCurrentChat) {
        allChatsLoader.clearCache();
      }
      closeConfirmDialog();
      toastr.success(`已删除 ${res.deletedCount} 条记录`, '分支搜索器');
      rebuildIndex({ preserveSelection: false, forceRefresh: state.scope === 'all-chats' });
      renderAll();
    } catch (err) {
      console.warn('[分支搜索器] 敏感操作失败:', err);
      toastr.error(err?.message || '操作失败', '分支搜索器');
      if (state.confirmModal) {
        state.confirmModal.busy = false;
        renderConfirmDialog();
      }
    }
  }

  function renderAll() {
    syncToolbarUI();
    renderNav();
    renderPreview();
  }

  function open({ focusSearch = true } = {}) {
    buildModalDOM();
    isOpen = true;
    state.mobilePreviewOpen = false;
    modalEl.classList.remove('is-mobile-preview');
    backdropEl.hidden = false;

    rebuildIndex({ preserveSelection: true });
    renderAll();

    window.addEventListener('keydown', onGlobalKeyDown, true);

    if (focusSearch) {
      window.requestAnimationFrame(() => {
        refs.searchInput.focus();
        refs.searchInput.select();
      });
    }
  }

  function close() {
    if (!isOpen) return;
    isOpen = false;
    closeConfirmDialog();
    clearTimeout(searchDebounceTimer);
    allChatsLoader.abort();
    state.allChatsLoading = false;
    window.removeEventListener('keydown', onGlobalKeyDown, true);
    if (backdropEl) {
      backdropEl.hidden = true;
    }
  }

  function toggle() {
    if (isOpen) close();
    else open();
  }

  function refreshIfOpen() {
    if (!isOpen) return;
    rebuildIndex({ preserveSelection: true });
    renderAll();
  }

  function destroy() {
    close();
    allChatsLoader.clearCache();
    if (backdropEl) {
      backdropEl.remove();
      backdropEl = null;
      modalEl = null;
      refs = {};
    }
    treeData = null;
    searchResult = null;
  }

  return {
    open,
    close,
    toggle,
    refreshIfOpen,
    destroy,
    isOpen: () => isOpen,
  };
}
