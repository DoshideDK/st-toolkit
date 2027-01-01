/**
 * 分支搜索器跳转编排：
 * - 严格校验跨聊切换结果，切换失败时绝不污染原聊天分支；
 * - 跨聊跳隐藏分支时通过 CHAT_CHANGED 在首帧绘制前同步展开目标分支并定位楼层，避免先画一帧默认主线。
 */

import { bus } from '../../core/bus.js';
import { scrollChatToMessage } from '../../shared/utils.js';
import { getActiveChatContext } from './chat-loader.js';

let activePendingJump = null;
let jumpSeq = 0;

function normalizeFileName(ctx, name) {
  if (typeof ctx?.st?.normalizeFileName === 'function') {
    return ctx.st.normalizeFileName(name);
  }
  return String(name ?? '').replace(/\.jsonl$/i, '');
}

async function applyEntryJumpInCurrentChat(ctx, entry, { awaitSave = true } = {}) {
  const gs = ctx.getService?.('global-swipe');

  if (entry.isOnCurrentMainline) {
    const ok = gs?.scrollToMessage
      ? gs.scrollToMessage(entry.mesId, { flash: true })
      : scrollChatToMessage(entry.mesId, { bus, stabilize: true });
    if (!ok) {
      toastr.info(`目标楼层 #${entry.mesId} 当前未加载到视口，可能已被懒加载折叠`, '分支搜索器');
    }
    return Boolean(ok);
  }

  if (!entry.swipeable) {
    if (Array.isArray(entry.ancestorSteps) && entry.ancestorSteps.length > 0) {
      const ok = await gs.revealBranchPath(entry.ancestorSteps, {
        scroll: false,
        flash: false,
        awaitSave,
        onBeforeScroll: () => gs.scrollToMessage?.(entry.mesId, { flash: true }),
      });
      if (!ok) {
        toastr.warning('展开目标分支失败，请检查当前是否处于生成状态', '分支搜索器');
        return false;
      }
      return true;
    }
    gs.scrollToMessage?.(entry.mesId, { flash: true });
    return true;
  }

  const ok = await gs.revealBranchPath(entry.steps, { scroll: true, flash: true, awaitSave });
  if (!ok) {
    toastr.warning('切换分支失败，请确认当前未处于生成或编辑状态', '分支搜索器');
    return false;
  }
  return true;
}

/**
 * 跨聊跳转命中 CHAT_CHANGED 时抢在首帧绘制前展开隐藏分支并定位楼层，避免先渲染一帧默认主线。
 */
export async function handlePendingBranchExplorerJumpOnChatChanged(ctx) {
  const pending = activePendingJump;
  if (!pending || pending.handled) return false;

  if (pending.isGroup) {
    const curInfo = getActiveChatContext(ctx);
    if (
      !curInfo?.isGroup ||
      String(curInfo.groupId) !== String(pending.groupId) ||
      curInfo.currentFile !== pending.targetFile
    ) {
      return false;
    }
  } else if (pending.chatKey) {
    const curKey = ctx?.st?.computeCurrentChatKey?.() || '';
    if (curKey && curKey !== pending.chatKey) {
      return false;
    }
  }

  pending.handled = true;
  await applyEntryJumpInCurrentChat(ctx, pending.entry, { awaitSave: false });
  return true;
}

export async function jumpToBranchEntry(ctx, entry, { onBeforeSwitch } = {}) {
  if (!ctx || !entry) return false;
  const gs = ctx.getService?.('global-swipe');
  if (!entry.isOnCurrentMainline && !gs?.revealBranchPath) {
    toastr.warning('请先启用「全局 Swipe」模块后再跳转到其他 Swipe 或隐藏分支', '分支搜索器');
    return false;
  }

  onBeforeSwitch?.();

  const mySeq = ++jumpSeq;
  const needsChatSwitch = Boolean(!entry.isCurrentChat && entry.chatFile);

  if (!needsChatSwitch) {
    if (activePendingJump) {
      activePendingJump = null;
      bus.emit('chat:jump-pending', null);
    }
    return await applyEntryJumpInCurrentChat(ctx, entry, { awaitSave: true });
  }

  await gs?.flushPendingSave?.();
  if (mySeq !== jumpSeq) return false;

  const info = getActiveChatContext(ctx);
  const stCtx = ctx.st.getContext();
  const targetFile = normalizeFileName(ctx, entry.chatFile);
  const targetChatKey =
    !info?.isGroup && info?.avatarUrl ? ctx.st.makeChatKey(info.avatarUrl, targetFile) : '';

  const pendingState = {
    seq: mySeq,
    isGroup: Boolean(info?.isGroup),
    groupId: info?.isGroup ? info.groupId : null,
    chatKey: targetChatKey,
    targetFile,
    entry,
    handled: false,
  };
  activePendingJump = pendingState;

  bus.emit('chat:jump-pending', {
    chatKey: targetChatKey,
    resolveTarget: () => (entry.isOnCurrentMainline ? { mesId: entry.mesId } : { defer: true }),
  });

  try {
    let switched = false;
    if (info?.isGroup) {
      await stCtx.openGroupChat(info.groupId, entry.chatFile);
      const curInfo = getActiveChatContext(ctx);
      switched = Boolean(
        curInfo?.isGroup &&
          String(curInfo.groupId) === String(info.groupId) &&
          curInfo.currentFile === targetFile,
      );
    } else if (
      typeof ctx.st.selectCharacterChat === 'function' &&
      info?.characterId !== null &&
      info?.characterId !== undefined
    ) {
      switched = Boolean(
        await ctx.st.selectCharacterChat(info.characterId, entry.chatFile, { switchMenu: false }),
      );
    } else {
      await stCtx.openCharacterChat(entry.chatFile);
      switched = ctx.st.getCurrentChatFileName?.(ctx.st.getContext()) === targetFile;
    }

    if (mySeq !== jumpSeq) return false;
    if (!switched) {
      toastr.error(`切换聊天「${entry.chatFile}」失败`, '分支搜索器');
      return false;
    }

    if (!pendingState.handled) {
      pendingState.handled = true;
      return await applyEntryJumpInCurrentChat(ctx, entry, { awaitSave: true });
    }
    return true;
  } catch (err) {
    console.warn('[分支搜索器] 切换聊天文件失败:', entry.chatFile, err);
    toastr.error(`切换聊天「${entry.chatFile}」失败`, '分支搜索器');
    return false;
  } finally {
    if (activePendingJump?.seq === mySeq) {
      activePendingJump = null;
    }
    if (jumpSeq === mySeq) {
      bus.emit('chat:jump-pending', null);
    }
  }
}
