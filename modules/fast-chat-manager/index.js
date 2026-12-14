/**
 * 快速聊天管理 (Fast Chat Manager)
 *
 * 优化 SillyTavern 原生「管理聊天文件」弹窗的性能与体验：
 * 1. 点击即秒开弹窗，首屏立刻渲染最近 15 条并预撑高度固定滚动条滑块。
 * 2. 内存 + localStorage SWR 缓存 + 切换角色后空闲预热。
 * 3. 0ms 本地瞬时过滤 + 后台防抖全文搜索（自动取消过时请求）。
 * 4. 联动后台生成：后台静默落盘完成后自动标记对应角色缓存过期。
 */
import { st } from '../../core/st-bridge.js';
import {
  computeSignature,
  getCached,
  markCacheStale,
  setCached,
  sortChatsDesc,
} from './cache.js';
import {
  FIRST_BATCH_SIZE,
  fetchCharacterChats,
  fetchGroupChatsProgressive,
  fetchSearchChats,
} from './api.js';

const LOG = '[快速聊天管理]';
const EVENT_NS = '.fastChatMgr';
const STYLE_URL = new URL('./style.css', import.meta.url).href;

const SYNC_BANNER_CLASS = 'fcm-sync-banner';
const SPACER_CLASS = 'fcm-spacer';
const PROGRESS_CLASS = 'fcm-load-progress';
const EMPTY_CLASS = 'fcm-empty-state';

const CHUNK_SIZE = 20;
const PRELOAD_DELAY_MS = 2000;
const SEARCH_DEBOUNCE_MS = 280;

let activeToken = 0;
let activeFetchController = null;
let searchFetchController = null;
let preloadController = null;
let preloadTimerId = null;
let searchDebounceId = null;
let pendingChunkHandle = null;
let backupsBrowserLoader = null;
let destroyed = false;

function scheduleIdle(cb) {
  if (typeof window.requestIdleCallback === 'function') {
    const id = window.requestIdleCallback(cb, { timeout: 120 });
    return { type: 'idle', id };
  }
  const id = window.requestAnimationFrame(() => cb({ timeRemaining: () => 8 }));
  return { type: 'raf', id };
}

function cancelIdle(handle) {
  if (!handle) return;
  if (handle.type === 'idle' && typeof window.cancelIdleCallback === 'function') {
    window.cancelIdleCallback(handle.id);
  } else if (handle.type === 'raf' && typeof window.cancelAnimationFrame === 'function') {
    window.cancelAnimationFrame(handle.id);
  }
}

function getChatContextInfo() {
  const ctx = st.getContext();
  const isGroup = Boolean(ctx.groupId);
  if (isGroup) {
    const group = Array.isArray(ctx.groups)
      ? ctx.groups.find(g => String(g.id) === String(ctx.groupId))
      : null;
    if (!group) return null;
    return {
      key: `group:${group.id}`,
      isGroup: true,
      groupId: group.id,
      group,
      avatarUrl: null,
      avatarImg: group.avatar_url || '',
      currentChat: group.chat_id || '',
      displayName: group.name || '',
    };
  }

  const chid = ctx.characterId;
  if (chid === undefined || chid === null) return null;
  const char = Array.isArray(ctx.characters) ? ctx.characters[chid] : null;
  if (!char || !char.avatar) return null;

  return {
    key: `char:${char.avatar}`,
    isGroup: false,
    groupId: null,
    group: null,
    avatarUrl: char.avatar,
    avatarImg: ctx.getThumbnailUrl('avatar', char.avatar),
    currentChat: char.chat || '',
    displayName: char.name || '',
  };
}

function isPopupVisible() {
  const el = document.getElementById('shadow_select_chat_popup');
  return Boolean(el && window.getComputedStyle(el).display !== 'none');
}

function cancelPendingRender() {
  cancelIdle(pendingChunkHandle);
  pendingChunkHandle = null;
}

function abortActiveRequests() {
  if (activeFetchController) {
    activeFetchController.abort();
    activeFetchController = null;
  }
  if (searchFetchController) {
    searchFetchController.abort();
    searchFetchController = null;
  }
  if (searchDebounceId !== null) {
    clearTimeout(searchDebounceId);
    searchDebounceId = null;
  }
}

function setSyncBanner(text) {
  const popup = document.getElementById('select_chat_popup');
  if (!popup) return;
  let banner = popup.querySelector(`:scope > .${SYNC_BANNER_CLASS}`);
  if (!text) {
    banner?.remove();
    return;
  }
  if (!banner) {
    banner = document.createElement('div');
    banner.className = SYNC_BANNER_CLASS;
    popup.appendChild(banner);
  }
  banner.innerHTML = `<i class="fa-solid fa-spinner fa-spin"></i><span></span>`;
  banner.querySelector('span').textContent = text;
}

function buildChatRowElement(templateSource, chat, currentChat, avatarImg, timestampToMoment) {
  const wrapper = templateSource.cloneNode(true);
  const block = wrapper.querySelector('.select_chat_block');
  if (block) {
    block.setAttribute('file_name', chat.file_name);
    if (currentChat === chat.file_name) {
      block.setAttribute('highlight', 'true');
    } else {
      block.removeAttribute('highlight');
    }
  }

  const img = wrapper.querySelector('.avatar img');
  if (img && avatarImg) {
    img.setAttribute('src', avatarImg);
  }

  const filenameEl = wrapper.querySelector('.select_chat_block_filename');
  if (filenameEl) filenameEl.textContent = chat.file_name;

  const sizeEl = wrapper.querySelector('.chat_file_size');
  if (sizeEl) sizeEl.textContent = `(${chat.file_size},`;

  const countEl = wrapper.querySelector('.chat_messages_num');
  if (countEl) countEl.textContent = `${chat.message_count} 💬)`;

  const mesEl = wrapper.querySelector('.select_chat_block_mes');
  if (mesEl) mesEl.textContent = chat.preview_message || '';

  const crossEl = wrapper.querySelector('.PastChat_cross');
  if (crossEl) crossEl.setAttribute('file_name', chat.file_name);

  const dateEl = wrapper.querySelector('.chat_messages_date');
  if (dateEl) {
    try {
      dateEl.textContent = timestampToMoment(chat.last_mes).format('lll');
    } catch {
      dateEl.textContent = '';
    }
  }

  return wrapper;
}

function renderChatsProgressive(items, ctxInfo, token, options = {}) {
  if (destroyed || token !== activeToken) return;

  cancelPendingRender();

  const container = document.getElementById('select_chat_div');
  const templateSource = document.querySelector('#past_chat_template .select_chat_block_wrapper');
  if (!container || !templateSource) return;

  const { timestampToMoment } = st.getContext();
  const { preserveScroll = false, syncText = '', expectedTotal = items?.length || 0 } = options;
  const prevScrollTop = preserveScroll ? container.scrollTop : 0;

  container.textContent = '';

  if (!items || items.length === 0) {
    setSyncBanner('');
    const empty = document.createElement('div');
    empty.className = EMPTY_CLASS;
    if (syncText) {
      empty.innerHTML = `<i class="fa-solid fa-spinner fa-spin"></i> <span></span>`;
      empty.querySelector('span').textContent = syncText;
    } else {
      empty.textContent = '暂无聊天记录';
    }
    container.appendChild(empty);
    return;
  }

  setSyncBanner(syncText);

  const firstEnd = Math.min(FIRST_BATCH_SIZE, items.length);
  const firstFrag = document.createDocumentFragment();
  for (let i = 0; i < firstEnd; i++) {
    firstFrag.appendChild(
      buildChatRowElement(templateSource, items[i], ctxInfo.currentChat, ctxInfo.avatarImg, timestampToMoment),
    );
  }
  const firstRowEl = firstFrag.firstElementChild;
  const lastRowEl = firstFrag.lastElementChild;
  container.appendChild(firstFrag);

  let avgRowHeight = 72;
  if (firstRowEl && lastRowEl) {
    if (firstEnd > 1) {
      const stride = (lastRowEl.getBoundingClientRect().top - firstRowEl.getBoundingClientRect().top) / (firstEnd - 1);
      if (stride > 10) avgRowHeight = stride;
    } else {
      const h = firstRowEl.getBoundingClientRect().height;
      if (h > 10) avgRowHeight = h;
    }
  }

  const totalForSpacer = Math.max(items.length, expectedTotal);
  const remainingTotal = totalForSpacer - firstEnd;

  let spacerEl = null;
  let progressEl = null;
  let spacerHeight = 0;
  if (remainingTotal > 0) {
    spacerHeight = Math.round(remainingTotal * avgRowHeight);
    spacerEl = document.createElement('div');
    spacerEl.className = SPACER_CLASS;
    spacerEl.style.height = `${spacerHeight}px`;

    if (firstEnd < items.length) {
      progressEl = document.createElement('div');
      progressEl.className = PROGRESS_CLASS;
      progressEl.textContent = `已加载 ${firstEnd} / ${totalForSpacer} 条，后台加载中…`;
      spacerEl.appendChild(progressEl);
    }
    container.appendChild(spacerEl);
  }

  container.scrollTop = preserveScroll ? prevScrollTop : 0;

  if (firstEnd >= items.length) {
    return;
  }

  let index = firstEnd;

  function appendNextChunk() {
    if (destroyed || token !== activeToken || !isPopupVisible()) {
      pendingChunkHandle = null;
      return;
    }

    const end = Math.min(index + CHUNK_SIZE, items.length);
    const frag = document.createDocumentFragment();
    for (; index < end; index++) {
      frag.appendChild(
        buildChatRowElement(templateSource, items[index], ctxInfo.currentChat, ctxInfo.avatarImg, timestampToMoment),
      );
    }

    const batchFirstEl = frag.firstElementChild;
    if (spacerEl && spacerEl.parentNode === container) {
      container.insertBefore(frag, spacerEl);
    } else {
      container.appendChild(frag);
    }
    const addedHeight =
      batchFirstEl && spacerEl && spacerEl.parentNode === container
        ? Math.max(0, spacerEl.getBoundingClientRect().top - batchFirstEl.getBoundingClientRect().top)
        : 0;

    if (index < items.length) {
      if (spacerEl) {
        spacerHeight = Math.max(0, spacerHeight - addedHeight);
        spacerEl.style.height = `${spacerHeight}px`;
      }
      if (progressEl) {
        progressEl.textContent = `已加载 ${index} / ${totalForSpacer} 条，后台加载中…`;
      }
      pendingChunkHandle = scheduleIdle(appendNextChunk);
    } else {
      if (spacerEl) {
        const extraRemaining = totalForSpacer - items.length;
        if (extraRemaining > 0) {
          spacerHeight = Math.max(0, spacerHeight - addedHeight);
          spacerEl.style.height = `${spacerHeight}px`;
          progressEl?.remove();
        } else {
          spacerEl.remove();
        }
      }
      pendingChunkHandle = null;
    }
  }

  pendingChunkHandle = scheduleIdle(appendNextChunk);
}

function filterItemsLocally(items, query) {
  const fragments = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (fragments.length === 0) return items;
  return items.filter(it => {
    const name = (it.file_name || '').toLowerCase();
    const preview = (it.preview_message || '').toLowerCase();
    return fragments.every(f => name.includes(f) || preview.includes(f));
  });
}

function mergeSearchResults(localItems, remoteItems) {
  const map = new Map();
  for (const it of remoteItems) {
    map.set(it.file_name, it);
  }
  for (const it of localItems) {
    if (!map.has(it.file_name)) {
      map.set(it.file_name, it);
    }
  }
  return sortChatsDesc(Array.from(map.values()));
}

function bindSearchHandler(ctxInfo, sessionToken) {
  const $search = $('#select_chat_search');
  $search.val('').off('input').off(`input${EVENT_NS}`);

  $search.on(`input${EVENT_NS}`, function () {
    if (destroyed || !isPopupVisible()) return;
    const query = String($(this).val() || '');

    if (searchDebounceId !== null) {
      clearTimeout(searchDebounceId);
      searchDebounceId = null;
    }
    if (searchFetchController) {
      searchFetchController.abort();
      searchFetchController = null;
    }

    const renderToken = ++activeToken;
    const cached = getCached(ctxInfo.key);
    const baseItems = cached ? cached.items : [];

    if (!query.trim()) {
      renderChatsProgressive(baseItems, ctxInfo, renderToken);
      return;
    }

    const localMatches = filterItemsLocally(baseItems, query);
    renderChatsProgressive(localMatches, ctxInfo, renderToken, {
      syncText: '全文搜索中…',
    });

    searchDebounceId = setTimeout(async () => {
      if (destroyed || renderToken !== activeToken || !isPopupVisible()) return;
      const controller = new AbortController();
      searchFetchController = controller;
      try {
        const remoteMatches = await fetchSearchChats(query, ctxInfo, controller.signal);
        if (destroyed || renderToken !== activeToken || !isPopupVisible()) return;
        const merged = mergeSearchResults(localMatches, remoteMatches);
        if (computeSignature(merged) !== computeSignature(localMatches)) {
          renderChatsProgressive(merged, ctxInfo, renderToken);
        } else {
          setSyncBanner('');
          if (merged.length === 0) {
            const container = document.getElementById('select_chat_div');
            if (container) {
              container.textContent = '';
              const empty = document.createElement('div');
              empty.className = EMPTY_CLASS;
              empty.textContent = '未找到匹配的聊天记录';
              container.appendChild(empty);
            }
          }
        }
      } catch (err) {
        if (err?.name === 'AbortError') return;
        console.warn(LOG, '全文搜索失败', err);
        if (renderToken === activeToken) {
          setSyncBanner('');
        }
      } finally {
        if (searchFetchController === controller) {
          searchFetchController = null;
        }
      }
    }, SEARCH_DEBOUNCE_MS);
  });

  const ctx = st.getContext();
  const isMobile = typeof ctx.isMobile === 'function' ? ctx.isMobile() : false;
  if (!isMobile) {
    setTimeout(() => {
      if (sessionToken === activeToken && isPopupVisible()) {
        $search.trigger('focus').trigger('select');
      }
    }, 60);
  }
}

function ensureBackupsBrowser() {
  if (!backupsBrowserLoader) {
    const url = new URL('./scripts/chat-backups.js', window.location.href).href;
    backupsBrowserLoader = import(/* @vite-ignore */ url).catch(err => {
      console.warn(LOG, '加载 chat-backups.js 失败，跳过备份按钮挂载', err);
      return null;
    });
  }
  backupsBrowserLoader.then(mod => {
    if (!destroyed && mod && typeof mod.addChatBackupsBrowser === 'function') {
      mod.addChatBackupsBrowser();
    }
  });
}

function hideOptionsMenu() {
  const $options = $('#options');
  if ($options.is(':visible')) {
    $('#options_button').trigger('click');
  }
}

function showPopupImmediately() {
  const $popup = $('#shadow_select_chat_popup');
  $popup.stop(true, true).css({ display: 'block', opacity: 1 });
}

async function openFastChatManager(ctxInfo) {
  cancelPendingRender();
  abortActiveRequests();
  if (preloadController) {
    preloadController.abort();
    preloadController = null;
  }

  const token = ++activeToken;
  hideOptionsMenu();
  showPopupImmediately();
  bindSearchHandler(ctxInfo, token);
  ensureBackupsBrowser();

  const cached = getCached(ctxInfo.key);
  if (cached && cached.items.length > 0) {
    renderChatsProgressive(cached.items, ctxInfo, token, {
      syncText: cached.stale ? '正在同步最新列表…' : '',
    });
  } else {
    renderChatsProgressive([], ctxInfo, token, {
      syncText: '正在加载聊天列表…',
    });
  }

  const controller = new AbortController();
  activeFetchController = controller;

  try {
    let freshItems;
    if (ctxInfo.isGroup) {
      freshItems = await fetchGroupChatsProgressive(
        ctxInfo.group,
        controller.signal,
        (firstBatch, totalCount) => {
          if (destroyed || token !== activeToken || !isPopupVisible()) return;
          if (!cached || cached.items.length === 0) {
            renderChatsProgressive(firstBatch, ctxInfo, token, {
              expectedTotal: totalCount,
              syncText: `已加载 ${firstBatch.length} / ${totalCount} 条，后台拉取剩余记录…`,
            });
          }
        },
      );
    } else {
      freshItems = await fetchCharacterChats(ctxInfo.avatarUrl, controller.signal);
    }

    if (destroyed || controller.signal.aborted) return;

    const prevSig = cached ? cached.signature : '';
    const updated = setCached(ctxInfo.key, freshItems);

    const currentQuery = String($('#select_chat_search').val() || '').trim();
    if (token !== activeToken || !isPopupVisible() || currentQuery) return;

    if (!cached || updated.signature !== prevSig) {
      renderChatsProgressive(updated.items, ctxInfo, token, {
        preserveScroll: Boolean(cached && cached.items.length > 0),
      });
    } else {
      setSyncBanner('');
    }
  } catch (err) {
    if (err?.name === 'AbortError') return;
    console.error(LOG, '加载聊天列表失败', err);
    if (token === activeToken && isPopupVisible()) {
      setSyncBanner('');
      if (!cached || cached.items.length === 0) {
        toastr.error('加载聊天列表失败，请重试。');
      }
    }
  } finally {
    if (activeFetchController === controller) {
      activeFetchController = null;
    }
  }
}

function schedulePreload(delayMs = PRELOAD_DELAY_MS) {
  if (destroyed) return;
  if (preloadTimerId !== null) {
    clearTimeout(preloadTimerId);
    preloadTimerId = null;
  }
  if (preloadController) {
    preloadController.abort();
    preloadController = null;
  }

  preloadTimerId = setTimeout(() => {
    preloadTimerId = null;
    if (destroyed || isPopupVisible()) return;

    const ctxInfo = getChatContextInfo();
    if (!ctxInfo) return;

    const cached = getCached(ctxInfo.key);
    if (cached && !cached.stale && Date.now() - cached.ts < 60_000) {
      return;
    }

    const controller = new AbortController();
    preloadController = controller;

    const runner = ctxInfo.isGroup
      ? fetchGroupChatsProgressive(ctxInfo.group, controller.signal)
      : fetchCharacterChats(ctxInfo.avatarUrl, controller.signal);

    runner
      .then(items => {
        if (!destroyed && !controller.signal.aborted) {
          setCached(ctxInfo.key, items);
        }
      })
      .catch(err => {
        if (err?.name !== 'AbortError') {
          console.debug(LOG, '后台预热跳过', err);
        }
      })
      .finally(() => {
        if (preloadController === controller) {
          preloadController = null;
        }
      });
  }, delayMs);
}

function isGeneratingNow() {
  const ctx = st.getContext();
  if (ctx.streamingProcessor) return true;
  const stopBtn = document.getElementById('mes_stop');
  return Boolean(stopBtn && window.getComputedStyle(stopBtn).display !== 'none');
}

function installClickInterceptor() {
  const $btn = $('#option_select_chat');
  if (!$btn.length) {
    console.warn(LOG, '未找到 #option_select_chat 按钮');
    return;
  }

  $btn.off(`click${EVENT_NS}`).on(`click${EVENT_NS}`, function (event, customData) {
    if (customData?.fromSlashCommand) return;
    if (isGeneratingNow()) return;

    const ctxInfo = getChatContextInfo();
    if (!ctxInfo) return;

    event.stopImmediatePropagation();
    event.preventDefault();
    openFastChatManager(ctxInfo);
  });

  const rawEl = $btn[0];
  const events = $._data && $._data(rawEl, 'events');
  if (events && Array.isArray(events.click) && events.click.length > 1) {
    const ours = events.click.pop();
    events.click.unshift(ours);
  }
}

export default {
  id: 'fast-chat-manager',
  name: '快速聊天管理',
  description: '优化「管理聊天文件」弹窗：秒开首屏、SWR 缓存与空闲预热、0ms 本地过滤 + 后台全文搜索。',
  defaultSettings: {
    enabled: true,
  },

  enable({ bus, loadStyle, onCleanup }) {
    destroyed = false;
    loadStyle(STYLE_URL);
    installClickInterceptor();

    $('#select_chat_cross')
      .off(`click${EVENT_NS}`)
      .on(`click${EVENT_NS}`, () => {
        activeToken++;
        cancelPendingRender();
        abortActiveRequests();
        setSyncBanner('');
      });

    $(document)
      .off(`click${EVENT_NS}`, '.select_chat_block')
      .on(`click${EVENT_NS}`, '.select_chat_block', e => {
        if ($(e.target).closest('.renameChatButton, .exportChatButton, .exportRawChatButton, .PastChat_cross').length) {
          return;
        }
        activeToken++;
        cancelPendingRender();
        abortActiveRequests();
        setSyncBanner('');
      });

    $(document)
      .off(`click${EVENT_NS}`, '.PastChat_cross, .renameChatButton, #newChatFromManageScreenButton')
      .on(`click${EVENT_NS}`, '.PastChat_cross, .renameChatButton, #newChatFromManageScreenButton', () => {
        const ctxInfo = getChatContextInfo();
        if (ctxInfo) markCacheStale(ctxInfo.key);
      });

    const onChatChanged = () => {
      const ctxInfo = getChatContextInfo();
      if (ctxInfo) {
        markCacheStale(ctxInfo.key);
        schedulePreload(PRELOAD_DELAY_MS);
      }
    };

    const onChatMutated = () => {
      const ctxInfo = getChatContextInfo();
      if (ctxInfo) markCacheStale(ctxInfo.key);
    };

    const ctx = st.getContext();
    const ev = ctx.eventTypes || {};
    if (ev.CHAT_CHANGED) onCleanup(st.on(ev.CHAT_CHANGED, onChatChanged));
    if (ev.MESSAGE_SENT) onCleanup(st.on(ev.MESSAGE_SENT, onChatMutated));
    if (ev.MESSAGE_RECEIVED) onCleanup(st.on(ev.MESSAGE_RECEIVED, onChatMutated));
    if (ev.MESSAGE_DELETED) onCleanup(st.on(ev.MESSAGE_DELETED, onChatMutated));
    if (ev.MESSAGE_EDITED) onCleanup(st.on(ev.MESSAGE_EDITED, onChatMutated));

    // 联动后台生成：后台静默落盘完成后标记对应角色缓存过期
    onCleanup(
      bus.on('bg:task:done', detail => {
        if (detail?.chatKey && detail.chatKey.startsWith('char:')) {
          const parts = detail.chatKey.split(':');
          if (parts[1]) {
            markCacheStale(`char:${parts[1]}`);
            return;
          }
        }
        onChatMutated();
      }),
    );

    schedulePreload(PRELOAD_DELAY_MS);
  },

  disable() {
    destroyed = true;
    activeToken++;
    cancelPendingRender();
    abortActiveRequests();

    if (preloadTimerId !== null) {
      clearTimeout(preloadTimerId);
      preloadTimerId = null;
    }
    if (preloadController) {
      preloadController.abort();
      preloadController = null;
    }

    $('#option_select_chat').off(`click${EVENT_NS}`);
    $('#select_chat_cross').off(`click${EVENT_NS}`);
    $('#select_chat_search').off(`input${EVENT_NS}`);
    $(document).off(EVENT_NS);
    setSyncBanner('');
  },
};
