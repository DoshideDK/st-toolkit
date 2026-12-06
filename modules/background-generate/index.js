/**
 * 后台生成 (Background Generate)
 *
 * 1. 白名单接管单角色卡正常发送、重新生成与末尾新建 Swipe，不触碰原生 is_send_press 锁。
 * 2. 支持并发刷 Swipe、自由切分支/切角色卡，后台静默合并落盘并弹窗直达。
 * 3. 对其他模块（如 global-swipe / message-queue / ios-keep-alive）暴露 service 与 bus 事件。
 */
import { CSS_PREFIX } from '../../core/meta.js';
import { st } from '../../core/st-bridge.js';
import { renderCapsuleSettings } from '../../shared/floating-capsule.js';
import {
  CAPSULE_DEFAULT_SETTINGS,
  CAPSULE_EXTRA_DEFAULTS,
  DEFAULT_MAX_RECENT_TASKS,
  LOG,
  clearGlobalBridge,
  ensureCapsuleSettings,
  getActiveTasks,
  getActiveLiveBranchTask,
  getActiveTasksByMesId,
  getActiveTasksForChat,
  isChatBusy,
  isLiveBranchBusy,
  isPreppingPrompt,
  loadPersistedRecentTasks,
  markRecentReadForChat,
  normalizeCapsuleExtra,
  normalizeMaxRecent,
  notifyState,
  persistRecentTasks,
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
import { applyCapsuleSettings, mountUI, renderCapsule } from './ui.js';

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
  submitSend: (userText, opts = {}) => launchBackgroundSend(userText, opts),
  submitSendAfterTask: (anchor, userText, target = null) => launchBackgroundSendAfterTask(anchor, userText, target),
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
    persistRecent: true,
    maxRecent: DEFAULT_MAX_RECENT_TASKS,
    recentTasks: [],
    capsule: {
      desktop: { ...CAPSULE_DEFAULT_SETTINGS.desktop },
      mobile: { ...CAPSULE_DEFAULT_SETTINGS.mobile },
    },
  },
  service,

  renderSettings(container, ctx) {
    const P = CSS_PREFIX;
    const ID = `${P}_bg`;
    const s = ctx.settings;
    if (typeof s.persistRecent !== 'boolean') s.persistRecent = true;
    s.maxRecent = normalizeMaxRecent(s.maxRecent, DEFAULT_MAX_RECENT_TASKS);

    const capsuleSlot = document.createElement('div');
    const historySlot = document.createElement('div');
    historySlot.className = `${P}-form`;
    historySlot.style.marginTop = '10px';
    container.innerHTML = '';
    container.appendChild(capsuleSlot);
    container.appendChild(historySlot);

    renderCapsuleSettings(capsuleSlot, {
      settings: ctx.settings,
      saveSettings: ctx.saveSettings,
      extraDefaults: CAPSULE_EXTRA_DEFAULTS,
      normalizeExtra: normalizeCapsuleExtra,
      onChange: ({ isCurrentDevice, resetPanelState }) => {
        if (!runtime.destroyed && runtime.settings && isCurrentDevice) {
          applyCapsuleSettings({ resetPanelState });
        }
      },
      renderExtra: (slot, { profile, save }) => {
        slot.innerHTML = `
          <div class="${P}-inline-row">
            <span class="${P}-inline-label">展开条数</span>
            <div class="${P}-num-pair">
              <label class="${P}-num-chip">
                <span>进行中</span>
                <input type="number" class="${P}-num-input" data-bg-limit="activeLimit" min="1" max="50" step="1" value="${profile.activeLimit}" />
              </label>
              <label class="${P}-num-chip">
                <span>历史</span>
                <input type="number" class="${P}-num-input" data-bg-limit="recentLimit" min="1" max="50" step="1" value="${profile.recentLimit}" />
              </label>
            </div>
          </div>
        `;
        slot.querySelectorAll('[data-bg-limit]').forEach(input => {
          const applyValue = () => {
            const field = input.getAttribute('data-bg-limit');
            const parsed = Number.parseInt(input.value, 10);
            const clamped = Number.isFinite(parsed) ? Math.min(50, Math.max(1, parsed)) : 5;
            input.value = String(clamped);
            if (profile[field] !== clamped) {
              profile[field] = clamped;
              save(false);
            }
          };
          input.addEventListener('change', applyValue);
          input.addEventListener('blur', applyValue);
        });
      },
    });

    historySlot.innerHTML = `
      <div class="${P}-divider"></div>
      <label class="${P}-row" for="${ID}_persist_recent">
        <span class="${P}-row-text">
          <span class="${P}-row-title">保留最近任务记录</span>
          <span class="${P}-hint">保存到服务端设置，刷新或切换设备后仍保留历史记录并支持回跳。</span>
        </span>
        <span class="${P}-switch is-sm">
          <input id="${ID}_persist_recent" type="checkbox" ${s.persistRecent ? 'checked' : ''} />
          <span class="${P}-switch-track" aria-hidden="true"></span>
        </span>
      </label>
      <div class="${P}-inline-row">
        <span class="${P}-inline-label">最多保留条数</span>
        <label class="${P}-num-chip">
          <span>条数</span>
          <input id="${ID}_max_recent" type="number" class="${P}-num-input" min="1" max="200" step="1" value="${s.maxRecent}" />
        </label>
      </div>
    `;

    historySlot.querySelector(`#${ID}_persist_recent`)?.addEventListener('change', e => {
      s.persistRecent = Boolean(e.target.checked);
      if (!s.persistRecent) {
        s.recentTasks = [];
      }
      ctx.saveSettings();
      if (!runtime.destroyed && runtime.settings) {
        persistRecentTasks();
      }
    });

    const maxInput = historySlot.querySelector(`#${ID}_max_recent`);
    if (maxInput) {
      const applyMax = () => {
        const clamped = normalizeMaxRecent(maxInput.value, DEFAULT_MAX_RECENT_TASKS);
        maxInput.value = String(clamped);
        if (s.maxRecent !== clamped) {
          s.maxRecent = clamped;
          ctx.saveSettings();
          if (!runtime.destroyed && runtime.settings) {
            persistRecentTasks();
            renderCapsule();
          }
        }
      };
      maxInput.addEventListener('change', applyMax);
      maxInput.addEventListener('blur', applyMax);
    }
  },

  enable({ bus: modBus, settings, getService, loadStyle, onCleanup }) {
    runtime.destroyed = false;
    runtime.getService = getService;
    ensureCapsuleSettings(settings);
    if (typeof settings.persistRecent !== 'boolean') settings.persistRecent = true;
    settings.maxRecent = normalizeMaxRecent(settings.maxRecent, DEFAULT_MAX_RECENT_TASKS);
    if (!Array.isArray(settings.recentTasks)) settings.recentTasks = [];
    runtime.settings = settings;
    loadPersistedRecentTasks();
    onCleanup(() => {
      runtime.getService = null;
      runtime.settings = null;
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

    const syncStreamingTasksInCurrentChat = ({ mesId = null } = {}) => {
      const currentKey = st.computeCurrentChatKey();
      const activeHere = getActiveTasksForChat(currentKey);
      for (const task of activeHere) {
        if (task.status === 'streaming') {
          applyTaskProgressToLiveChat(task, { isFinal: false });
        }
      }
      markRecentReadForChat(currentKey, { mesId });
      notifyState(currentKey);
      renderCapsule();
    };

    const ctx = st.getContext();
    const ev = ctx.eventTypes || {};

    if (ev.MESSAGE_SWIPED) {
      onCleanup(
        st.on(ev.MESSAGE_SWIPED, swipedMesId => {
          const parsedId = Number(swipedMesId);
          syncStreamingTasksInCurrentChat({
            mesId: Number.isInteger(parsedId) && parsedId >= 0 ? parsedId : null,
          });
        }),
      );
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
