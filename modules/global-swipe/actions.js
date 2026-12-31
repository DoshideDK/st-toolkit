/**
 * 全局 Swipe 动作统一导出入口。
 * 具体实现按职责拆分至 branch-tx.js、swipe-ops.js 与 visibility-cmd.js，保持全部对外导出不变。
 */

export {
  BRANCH_TAIL_KEY,
  PREFIX_GHOSTS_KEY,
  PREFIX_HIDDEN_KEY,
  canCreateHistoricalSwipe,
  cancelDebouncedChatSave,
  flushDebouncedChatSave,
  flushPendingMessageSwiped,
  getLastMessageExistingTargetSwipeId,
  getSwipeBranchCount,
  handleNativeSwipeRestore,
  hasPendingDebouncedSave,
  isBranchSwitching,
  isDependencyMode,
  isHistoricalSwipeableMessage,
  isManagedSwipeMessage,
  isSwipeableAiMessage,
  isSwipeableMessage,
  isSwipeableUserMessage,
  openMessageEditor,
  revealBranchPath,
  scrollToMessage,
  switchHistoricalSwipe,
} from './branch-tx.js';

export {
  deleteChatMessage,
  deleteMessageSwipe,
  duplicateMessageAsNewSwipe,
  handleHistoricalSwipeClick,
  resetPendingSwipeSteps,
  resolveCoalescedSwipeTarget,
  retryMessageAsNewSwipe,
  saveEditedMessageAsNewSwipe,
  stepSwipe,
  triggerAutoSendAfterUserSwipe,
} from './swipe-ops.js';

export {
  hideCurrentBranchMessages,
  unhideCurrentBranchMessages,
} from './visibility-cmd.js';
