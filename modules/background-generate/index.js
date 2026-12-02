/**
 * 后台生成 (Background Generate)
 *
 * 1. 白名单接管单角色卡正常发送、重新生成与末尾新建 Swipe，不触碰原生 is_send_press 锁。
 * 2. 支持并发刷 Swipe、自由切分支/切角色卡，后台静默合并落盘并弹窗直达。
 * 3. 对其他模块（如 global-swipe / message-queue / ios-keep-alive）暴露 service 与 bus 事件。
 */
import { st } from '../../core/st-bridge.js';
import {
  LOG,
  clearGlobalBridge,
  getActiveTasks,
  getActiveLiveBranchTask,
  getActiveTasksByMesId,
  getActiveTasksForChat,
  isChatBusy,
  isLiveBranchBusy,
  isPreppingPrompt,
  markRecentReadForChat,
  notifyState,
  runtime,
  whenPrepIdle,
} from './state.js';
import { applyTaskProgressToLiveChat } from './render.js';
import {
  launchBackgroundRegenerate,
  launchBackgroundSend,
  launchBackgroundSendAfterTask,
  launchBackgroundSwipe,
  stopAllTasks,
  stopTaskById,
  stopTasksForChat,
} from './runner.js';
import { installInterceptors, shouldInterceptSend } from './intercept.js';
import { mountUI, renderCapsule } from './ui.js';

const STYLE_URL = new URL('./style.css', import.meta.url).href;

/**
 * 对外协作服务（其他模块通过 ctx.getService('background-generate') 获取）。
 */
const service = {
  isChatBusy: key => isLiveBranchBusy(key || st.computeCurrentChatKey()),
  isLiveBranchBusy: key => isLiveBranchBusy(key || st.computeCurrentChatKey()),
  hasAnyChatTask: key => isChatBusy(key || st.computeCurrentChatKey()),
  getActiveLiveBranchTask: key => getActiveLiveBranchTask(key || st.computeCurrentChatKey()),
  getActiveCount: () => getActiveTasks().length,
  getActiveTasks: () => getActiveTasks(),
  getActiveTasksForChat: key => getActiveTasksForChat(key || st.computeCurrentChatKey()),
  getTasksByMesId: (mesId, chatKey) => getActiveTasksByMesId(mesId, chatKey),
  isPreppingPrompt,
  whenPrepIdle,
  submitSend: userText => launchBackgroundSend(userText),
  submitSendAfterTask: (anchor, userText) => launchBackgroundSendAfterTask(anchor, userText),
  submitRegenerate: () => launchBackgroundRegenerate(),
  submitSwipe: (mesId, opts = {}) => launchBackgroundSwipe(mesId, { allowNonLastSwipe: true, ...opts }),
  stopTask: id => stopTaskById(id),
  stopCurrentChat: () => stopTasksForChat(st.computeCurrentChatKey()),
  stopChat: chatKey => stopTasksForChat(chatKey),
  stopAll: () => stopAllTasks(),
  trySendFromTextarea: () => {
    if (!shouldInterceptSend({ allowEmpty: false })) return false;
    const text = String($('#send_textarea').val() ?? '');
    launchBackgroundSend(text);
    return true;
  },
};

export default {
  id: 'background-generate',
  name: '后台生成',
  description: '单角色卡后台非阻塞发送、重生成与并发刷 Swipe，支持随时切分支/切角色卡并自动落盘。',
  defaultSettings: {
    enabled: true,
  },
  service,

  enable({ bus: modBus, getService, loadStyle, onCleanup }) {
    runtime.destroyed = false;
    runtime.getService = getService;
    onCleanup(() => {
      runtime.getService = null;
    });
    loadStyle(STYLE_URL);

    // 兼容尚未迁移的旧版酒馆助手脚本（如 message-queue）
    window.__stBgGen = {
      isChatBusy: service.isChatBusy,
      getActiveCount: service.getActiveCount,
      stopCurrentChat: service.stopCurrentChat,
      stopAll: service.stopAll,
      trySendFromTextarea: service.trySendFromTextarea,
    };
    onCleanup(() => clearGlobalBridge());

    onCleanup(mountUI());
    onCleanup(installInterceptors());

    const syncStreamingTasksInCurrentChat = () => {
      const currentKey = st.computeCurrentChatKey();
      const activeHere = getActiveTasksForChat(currentKey);
      for (const task of activeHere) {
        if (task.status === 'streaming') {
          applyTaskProgressToLiveChat(task, { isFinal: false });
        }
      }
      markRecentReadForChat(currentKey);
      notifyState(currentKey);
      renderCapsule();
    };

    const ctx = st.getContext();
    const ev = ctx.eventTypes || {};

    if (ev.MESSAGE_SWIPED) {
      onCleanup(st.on(ev.MESSAGE_SWIPED, () => syncStreamingTasksInCurrentChat()));
    }

    if (modBus) {
      onCleanup(modBus.on('gs:branch:changed', () => syncStreamingTasksInCurrentChat()));
    }

    if (ev.CHAT_CHANGED) {
      onCleanup(
        st.on(ev.CHAT_CHANGED, () => {
          const currentKey = st.computeCurrentChatKey();
          markRecentReadForChat(currentKey);
          notifyState(currentKey);

          const activeHere = getActiveTasksForChat(currentKey);
          if (activeHere.length > 0) {
            window.setTimeout(() => {
              for (const task of activeHere) {
                if (task.status === 'streaming') {
                  applyTaskProgressToLiveChat(task, { isFinal: false });
                }
              }
              st.refreshSwipeUI(st.getContext());
            }, 80);
          }
        }),
      );
    }

    notifyState(st.computeCurrentChatKey());
    renderCapsule();
    st.loadNativeModules().catch(err => console.warn(LOG, '预热原生模块失败:', err));
  },

  disable() {
    runtime.destroyed = true;
    stopAllTasks();
  },
};
