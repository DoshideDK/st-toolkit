/**
 * 后台生成 (Background Generate)
 *
 * 1. 白名单接管单角色卡正常发送、重新生成与末尾新建 Swipe，不触碰原生 is_send_press 锁。
 * 2. 支持并发刷 Swipe、自由切分支/切角色卡，后台静默合并落盘并弹窗直达。
 * 3. 对其他模块（如 global-swipe / message-queue / ios-keep-alive）暴露 service 与 bus 事件。
 */
import { CSS_PREFIX } from '../../core/meta.js';
import { st } from '../../core/st-bridge.js';
import {
  CAPSULE_DEFAULT_SETTINGS,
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
import { applyCapsuleSettings, isMobileViewport, mountUI, renderCapsule } from './ui.js';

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
    capsule: {
      desktop: { ...CAPSULE_DEFAULT_SETTINGS.desktop },
      mobile: { ...CAPSULE_DEFAULT_SETTINGS.mobile },
    },
  },
  service,

  renderSettings(container, ctx) {
    const P = CSS_PREFIX;
    const capsuleCfg = ensureCapsuleSettings(ctx.settings);
    const currentDevice = isMobileViewport() ? 'mobile' : 'desktop';
    let editingDevice = currentDevice;

    const renderForm = () => {
      const profile = capsuleCfg[editingDevice];
      const segBtn = (group, value, label, currentVal) =>
        `<button type="button" class="${P}-seg-btn${currentVal === value ? ' is-active' : ''}" data-bg-group="${group}" data-bg-val="${value}">${label}</button>`;

      container.innerHTML = `
        <div class="${P}-form">
          <div class="${P}-seg is-full" role="tablist" aria-label="胶囊端切换">
            <button type="button" class="${P}-seg-btn${editingDevice === 'desktop' ? ' is-active' : ''}" data-bg-tab="desktop">
              ${currentDevice === 'desktop' ? `<span class="${P}-seg-dot" title="当前设备"></span>` : ''}
              <span>PC 端</span>
            </button>
            <button type="button" class="${P}-seg-btn${editingDevice === 'mobile' ? ' is-active' : ''}" data-bg-tab="mobile">
              ${currentDevice === 'mobile' ? `<span class="${P}-seg-dot" title="当前设备"></span>` : ''}
              <span>移动端</span>
            </button>
          </div>
          <div class="${P}-inline-row">
            <span class="${P}-inline-label">默认形态</span>
            <div class="${P}-seg">
              ${segBtn('defaultState', 'disabled', '不启用', profile.defaultState)}
              ${segBtn('defaultState', 'collapsed', '收纳', profile.defaultState)}
              ${segBtn('defaultState', 'expanded', '展开', profile.defaultState)}
            </div>
          </div>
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
          <div class="${P}-inline-row">
            <span class="${P}-inline-label">失焦时</span>
            <div class="${P}-seg">
              ${segBtn('onBlur', 'collapsed', '收纳', profile.onBlur)}
              ${segBtn('onBlur', 'expanded', '展开', profile.onBlur)}
            </div>
          </div>
        </div>
      `;

      const syncLiveUI = resetPanelState => {
        if (!runtime.destroyed && runtime.settings) {
          const liveDevice = isMobileViewport() ? 'mobile' : 'desktop';
          if (liveDevice === editingDevice) {
            applyCapsuleSettings({ resetPanelState });
          }
        }
      };

      container.querySelectorAll('[data-bg-tab]').forEach(btn => {
        btn.addEventListener('click', () => {
          const next = btn.getAttribute('data-bg-tab');
          if (next === 'desktop' || next === 'mobile') {
            editingDevice = next;
            renderForm();
          }
        });
      });

      container.querySelectorAll('[data-bg-group]').forEach(btn => {
        btn.addEventListener('click', e => {
          e.stopPropagation();
          const group = btn.getAttribute('data-bg-group');
          const val = btn.getAttribute('data-bg-val');
          if (!group || !val) return;
          capsuleCfg[editingDevice][group] = val;
          ctx.saveSettings();
          renderForm();
          syncLiveUI(group === 'defaultState');
        });
      });

      container.querySelectorAll('[data-bg-limit]').forEach(input => {
        const applyValue = () => {
          const field = input.getAttribute('data-bg-limit');
          const parsed = Number.parseInt(input.value, 10);
          const clamped = Number.isFinite(parsed) ? Math.min(50, Math.max(1, parsed)) : 5;
          input.value = String(clamped);
          if (capsuleCfg[editingDevice][field] !== clamped) {
            capsuleCfg[editingDevice][field] = clamped;
            ctx.saveSettings();
            syncLiveUI(false);
          }
        };
        input.addEventListener('change', applyValue);
        input.addEventListener('blur', applyValue);
      });
    };

    renderForm();
  },

  enable({ bus: modBus, settings, getService, loadStyle, onCleanup }) {
    runtime.destroyed = false;
    runtime.getService = getService;
    ensureCapsuleSettings(settings);
    runtime.settings = settings;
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
