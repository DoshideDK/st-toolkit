/**
 * 全聊天记录加载器：
 * 拉取当前角色或群组的所有历史聊天文件，并统一复用 shared/swipe-branch.js 的 buildChatBranchTree() 解析为同一套树索引。
 */

import { getActiveChatContext as resolveActiveChatContext, normalizeFileName } from '../../core/st-bridge.js';
import { fetchCharacterChatList, fetchChatFile } from '../../shared/chat-api.js';
import { buildChatBranchTree } from '../../shared/swipe-branch.js';

const FETCH_CONCURRENCY = 6;

/**
 * 解析当前所处的角色/群组上下文信息。
 */
export function getActiveChatContext(ctx) {
  return resolveActiveChatContext(ctx.st.getContext());
}

/**
 * 拉取当前角色或群组的全部聊天文件名列表（按最近修改降序，当前聊天置顶）。
 */
async function fetchChatFileList(ctx, info, signal) {
  const stCtx = ctx.st.getContext();
  const list = [];
  const seen = new Set();

  const pushFile = (rawName, lastMes = '') => {
    const normalized = normalizeFileName(rawName);
    if (!normalized || seen.has(normalized)) return;
    seen.add(normalized);
    list.push({ fileName: normalized, lastMes });
  };

  if (info.currentFile) {
    pushFile(info.currentFile);
  }

  if (info.isGroup) {
    const rawIds = Array.isArray(info.group?.chats) ? [...info.group.chats].reverse() : [];
    for (const id of rawIds) {
      pushFile(id);
    }
    return list;
  }

  let data;
  try {
    data = await fetchCharacterChatList(info.avatarUrl, { stCtx, signal });
  } catch (err) {
    if (err?.name === 'AbortError' || signal?.aborted) throw err;
    throw new Error(`获取聊天列表失败 (${err?.message || err})`);
  }
  for (const item of data) {
    if (!item || typeof item !== 'object') continue;
    pushFile(item.file_name, item.last_mes || '');
  }
  return list;
}

/**
 * 拉取单个聊天文件的完整消息数组。
 */
async function fetchSingleChatMessages(ctx, info, fileName, signal) {
  const stCtx = ctx.st.getContext();
  try {
    const { messages } = await fetchChatFile(
      {
        isGroup: info.isGroup,
        fileName,
        charName: info.charName,
        avatarUrl: info.avatarUrl,
      },
      { stCtx, signal },
    );
    return messages;
  } catch (err) {
    if (err?.name === 'AbortError' || signal?.aborted) throw err;
    throw new Error(`读取聊天 ${fileName} 失败${err?.status ? ` (HTTP ${err.status})` : ''}`);
  }
}

/**
 * 合并多个单聊天的 buildChatBranchTree 结果为统一的多聊天聚合数据集。
 * 保证与单聊天树结构共享同一套 entryById / floorSwipesMap / flatEntries / stats 接口。
 */
export function mergeChatTrees(chatTrees) {
  const flatEntries = [];
  const entryById = new Map();
  const floorSwipesMap = new Map();
  const stats = {
    chatCount: chatTrees.length,
    totalEntries: 0,
    mainlineFloors: 0,
    branchPoints: 0,
    hiddenEntries: 0,
    altSwipeEntries: 0,
  };

  for (const tree of chatTrees) {
    if (!tree) continue;
    for (const entry of tree.flatEntries) {
      flatEntries.push(entry);
      entryById.set(entry.id, entry);
    }
    for (const [k, v] of tree.floorSwipesMap.entries()) {
      floorSwipesMap.set(k, v);
    }
    stats.totalEntries += tree.stats.totalEntries;
    stats.mainlineFloors += tree.stats.mainlineFloors;
    stats.branchPoints += tree.stats.branchPoints;
    stats.hiddenEntries += tree.stats.hiddenEntries;
    stats.altSwipeEntries += tree.stats.altSwipeEntries;
  }

  return {
    isMultiChat: true,
    chatTrees,
    root: chatTrees.length === 1 ? chatTrees[0].root : [],
    flatEntries,
    entryById,
    floorSwipesMap,
    stats,
  };
}

/**
 * 创建全聊天记录缓存与并发加载控制器。
 */
export function createAllChatsLoader(ctx) {
  // cacheKey -> Map<fileName, chatTree>
  let cachedContextKey = '';
  const chatTreeCache = new Map();
  let activeController = null;

  function clearCache() {
    cachedContextKey = '';
    chatTreeCache.clear();
  }

  function abort() {
    if (activeController) {
      activeController.abort();
      activeController = null;
    }
  }

  /**
   * 加载当前角色/群组的所有聊天记录并构建统一分支树索引。
   * - 当前聊天始终从内存 stCtx.chat 实时构建，不走网络请求；
   * - 历史聊天优先命中内存缓存，未命中则按并发池增量拉取并回调 onProgress。
   */
  async function loadAllChats({ forceRefresh = false, onProgress } = {}) {
    abort();
    const info = getActiveChatContext(ctx);
    if (!info) {
      return { merged: mergeChatTrees([]), info: null, totalFiles: 0, loadedFiles: 0, aborted: false };
    }

    if (forceRefresh || cachedContextKey !== info.key) {
      cachedContextKey = info.key;
      chatTreeCache.clear();
    }

    const controller = new AbortController();
    activeController = controller;
    const { signal } = controller;

    // 1. 始终先用内存中最新的当前聊天构建第一棵树
    const stCtx = ctx.st.getContext();
    const liveChat = Array.isArray(stCtx?.chat) ? stCtx.chat : [];
    const currentFile = info.currentFile || '__current__';
    const currentTree = buildChatBranchTree(liveChat, {
      chatFile: currentFile,
      isCurrentChat: true,
      idPrefix: currentFile,
    });
    chatTreeCache.set(currentFile, currentTree);

    let fileList;
    try {
      fileList = await fetchChatFileList(ctx, info, signal);
    } catch (err) {
      if (err?.name === 'AbortError' || signal.aborted) {
        return { merged: mergeChatTrees([currentTree]), info, totalFiles: 1, loadedFiles: 1, aborted: true };
      }
      throw err;
    }

    if (signal.aborted) {
      return { merged: mergeChatTrees([currentTree]), info, totalFiles: fileList.length, loadedFiles: 1, aborted: true };
    }

    const orderedFiles = fileList.map(f => f.fileName);
    if (!orderedFiles.includes(currentFile)) {
      orderedFiles.unshift(currentFile);
    }

    const totalFiles = orderedFiles.length;
    const buildOrderedMerged = () => {
      const trees = [];
      for (const name of orderedFiles) {
        const t = chatTreeCache.get(name);
        if (t) trees.push(t);
      }
      return mergeChatTrees(trees);
    };

    const pendingFiles = orderedFiles.filter(name => name !== currentFile && !chatTreeCache.has(name));
    let loadedFiles = totalFiles - pendingFiles.length;

    // 立刻先回传已缓存（含当前聊天）的结果
    onProgress?.({
      merged: buildOrderedMerged(),
      loadedFiles,
      totalFiles,
      done: pendingFiles.length === 0,
    });

    if (pendingFiles.length === 0) {
      return { merged: buildOrderedMerged(), info, totalFiles, loadedFiles, aborted: false };
    }

    // 并发池增量拉取剩余聊天文件
    let cursor = 0;
    let lastNotifyAt = 0;

    async function worker() {
      while (cursor < pendingFiles.length) {
        if (signal.aborted) return;
        const fileName = pendingFiles[cursor++];
        try {
          const messages = await fetchSingleChatMessages(ctx, info, fileName, signal);
          if (signal.aborted) return;
          const tree = buildChatBranchTree(messages, {
            chatFile: fileName,
            isCurrentChat: false,
            idPrefix: fileName,
          });
          chatTreeCache.set(fileName, tree);
        } catch (err) {
          if (err?.name === 'AbortError' || signal.aborted) return;
          console.warn('[分支搜索器] 读取历史聊天失败:', fileName, err);
          // 记录空树避免重复报错请求
          chatTreeCache.set(
            fileName,
            buildChatBranchTree([], { chatFile: fileName, isCurrentChat: false, idPrefix: fileName }),
          );
        } finally {
          if (!signal.aborted) {
            loadedFiles += 1;
            const now = Date.now();
            if (loadedFiles === totalFiles || now - lastNotifyAt >= 180) {
              lastNotifyAt = now;
              onProgress?.({
                merged: buildOrderedMerged(),
                loadedFiles,
                totalFiles,
                done: loadedFiles >= totalFiles,
              });
            }
          }
        }
      }
    }

    const workers = [];
    const workerCount = Math.min(FETCH_CONCURRENCY, pendingFiles.length);
    for (let i = 0; i < workerCount; i++) {
      workers.push(worker());
    }
    await Promise.all(workers);

    if (activeController === controller) {
      activeController = null;
    }

    const finalMerged = buildOrderedMerged();
    return {
      merged: finalMerged,
      info,
      totalFiles,
      loadedFiles,
      aborted: signal.aborted,
    };
  }

  return {
    loadAllChats,
    abort,
    clearCache,
  };
}
