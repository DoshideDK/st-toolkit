/**
 * 上下文压缩 (Context Compress)
 *
 * 1. 手动/自动压缩上次压缩点之后的消息为「幽灵摘要」（存于 chat_metadata.compress_ghosts，
 *    锚点楼层仅保存 ghostId 引用，不占真实楼层、完美兼容 Swipe 分支树）。
 * 2. 支持自定义独立连接（源 / 代理预设 / 模型）、Chat Completion 预设临时切换、主路径模式与自动压缩规则。
 * 3. 提供左下角选项菜单入口、/compress 斜杠命令与设置面板快捷执行。
 */

import { CSS_PREFIX, LOG_PREFIX } from '../../core/meta.js';
import { registerGenerateInterceptor } from '../../core/interceptor.js';
import { countHistoryTokens, countUserTurns, createCompressionRunner } from './compress.js';
import {
  GHOST_EXT_KEY,
  bindGhostCardHandlers,
  injectGhostSummariesIntoChat,
  migrateDeletedGhostAnchors,
  renderAllGhostSummaries,
  syncGhostAnchors,
} from './ghost.js';
import { createSettingsUI } from './settings-ui.js';

const LOG = `${LOG_PREFIX}[上下文压缩]`;
const STYLE_URL = new URL('./style.css', import.meta.url).href;
const MENU_EVENT_NS = `.${CSS_PREFIX}ContextCompressMenu`;
const MENU_ITEM_ID = 'option_compress_context';

const DEFAULT_SETTINGS = Object.freeze({
  enabled: true,
  menuCompress: true,

  // 压缩参数
  compressUseMainPreset: false,
  compressPreset: '',
  compressPrompt:
    'You are a context compressor for a roleplay chat. Faithfully compress the ' +
    'conversation below into one concise memory summary. Preserve key plot points, ' +
    'character states and relationships, locations, promises made, and unresolved ' +
    'threads. Drop greetings and repetition. Write in third person, past tense, in ' +
    'the same language as the conversation. Output only the summary text, with no ' +
    'preamble and no explanations.',
  compressRole: 'assistant',
  hideOriginals: true,
  compressKeepLastManual: 2,
  compressKeepLastAuto: 4,
  compressIncludeKept: false,
  compressIncludePrevSummary: true,
  summaryPrefix: '【压缩摘要】\n',

  // 模式与触发
  autoMode: true,
  autoEvery: 10,
  autoTrigger: 'tokens',
  autoTokens: 12000,

  // 自定义连接与自动压缩规则
  connCompress: { enabled: true, source: 'openai', proxyPreset: 'api', model: 'deepseek-flash' },
  autoRule: { source: 'claude', proxyPreset: 'all', model: 'claude' },
});

let activeCtx = null;
let runner = null;
let settingsUi = null;

/**
 * 归一化嵌套对象，并在首次启用时自动从旧版独立扩展 extensionSettings.compress_cache 迁移一次配置。
 */
function ensureAndMigrateSettings(modCtx) {
  const s = modCtx.settings;
  const stCtx = modCtx.st.getContext();
  const legacy = stCtx?.extensionSettings?.[GHOST_EXT_KEY];

  if (!s._migratedLegacyCompress && legacy && typeof legacy === 'object') {
    let migrated = false;
    for (const k of Object.keys(DEFAULT_SETTINGS)) {
      if (k === 'enabled') continue;
      if (!Object.hasOwn(legacy, k)) continue;
      if (k === 'connCompress' || k === 'autoRule') {
        if (legacy[k] && typeof legacy[k] === 'object') {
          s[k] = { ...structuredClone(DEFAULT_SETTINGS[k]), ...structuredClone(legacy[k]) };
          delete s[k].proxyUrl;
          delete s[k].proxyPassword;
          migrated = true;
        }
      } else {
        s[k] = structuredClone(legacy[k]);
        migrated = true;
      }
    }
    s._migratedLegacyCompress = true;
    modCtx.saveSettings();
    if (migrated) {
      console.log(LOG, '已自动从旧版 compress_cache 迁移配置');
    }
  }

  for (const key of ['connCompress', 'autoRule']) {
    if (!s[key] || typeof s[key] !== 'object') {
      s[key] = structuredClone(DEFAULT_SETTINGS[key]);
    }
    for (const sub of Object.keys(DEFAULT_SETTINGS[key])) {
      if (!Object.hasOwn(s[key], sub)) {
        s[key][sub] = structuredClone(DEFAULT_SETTINGS[key][sub]);
      }
    }
  }
}

function syncMenuButton(modCtx) {
  const want = Boolean(modCtx && modCtx.settings.menuCompress);
  if (want && !$(`#${MENU_ITEM_ID}`).length) {
    const html = `
      <a id="${MENU_ITEM_ID}" class="interactable" tabindex="0">
        <i class="fa-lg fa-solid fa-file-zipper"></i>
        <span>压缩上下文</span>
      </a>`;
    const $anchor = $('#option_continue');
    if ($anchor.length) $anchor.first().after(html);
    else $('#options .options-content').append(html);
  } else if (!want) {
    $(`#${MENU_ITEM_ID}`).remove();
  }
}

function registerSlashCommand(modCtx) {
  const stCtx = modCtx.st.getContext();
  try {
    const { SlashCommandParser, SlashCommand, SlashCommandArgument, ARGUMENT_TYPE } = stCtx;
    if (!SlashCommandParser || !SlashCommand) return () => {};

    const cmd = SlashCommand.fromProps({
      name: 'compress',
      helpString: '压缩上次压缩点之后的消息为一段记忆摘要。/compress 20 则只压缩最近 20 条。',
      callback: async (_named, unnamed) => {
        if (!runner) return '';
        const n = parseInt(String(unnamed || '').trim(), 10);
        runner.runCompression(Number.isFinite(n) && n > 0 ? n : undefined).catch(e => console.error(LOG, e));
        return '';
      },
      unnamedArgumentList: SlashCommandArgument
        ? [
            SlashCommandArgument.fromProps({
              description: '可选：只压缩最近 N 条消息',
              typeList: ARGUMENT_TYPE ? [ARGUMENT_TYPE.NUMBER] : undefined,
              isRequired: false,
            }),
          ]
        : [],
    });

    if (SlashCommandParser.commands && Object.hasOwn(SlashCommandParser.commands, 'compress')) {
      delete SlashCommandParser.commands.compress;
    }
    SlashCommandParser.addCommandObject(cmd);

    return () => {
      try {
        if (SlashCommandParser.commands?.compress === cmd) {
          delete SlashCommandParser.commands.compress;
        }
      } catch {
        // 忽略注销异常
      }
    };
  } catch (e) {
    console.warn(LOG, '注册斜杠命令失败（可忽略）：', e);
    return () => {};
  }
}

function checkAndTriggerAutoCompress(modCtx) {
  try {
    const s = modCtx.settings;
    if (!s.autoMode || !runner || runner.isCompressing()) return;

    if (s.autoTrigger === 'tokens') {
      setTimeout(async () => {
        try {
          if (!activeCtx || !runner || runner.isCompressing()) return;
          const stCtx = modCtx.st.getContext();
          const tokens = await countHistoryTokens(stCtx);
          settingsUi?.refreshCounterDisplay(tokens);
          const limit = Math.max(1, Number(s.autoTokens) || 12000);
          if (tokens >= limit) await runner.runAutoCompression();
        } catch (e) {
          console.warn(LOG, '按 token 自动压缩出错：', e);
        }
      }, 500);
      return;
    }

    const every = Math.max(1, Number(s.autoEvery) || 10);
    if (countUserTurns(modCtx.st.getContext()) >= every) {
      setTimeout(() => {
        if (!activeCtx || !runner) return;
        runner.runAutoCompression().catch(e => console.warn(LOG, '自动压缩出错：', e));
      }, 500);
    }
  } catch (e) {
    console.warn(LOG, '自动压缩检查出错：', e);
  }
}

const service = {
  runCompression: (countOverride, opts) => runner?.runCompression(countOverride, opts),
  isCompressing: () => Boolean(runner?.isCompressing()),
  refreshGhostSummaries: () => {
    if (!activeCtx) return;
    renderAllGhostSummaries(activeCtx.st.getContext());
    settingsUi?.refreshCounterDisplay();
  },
};

export default {
  id: 'context-compress',
  name: '上下文压缩',
  description: '手动或自动将历史对话压缩为不占楼层的幽灵摘要，支持独立连接、预设切换、规则过滤与 /compress 命令。',
  defaultSettings: structuredClone(DEFAULT_SETTINGS),
  service,

  renderSettings(container, ctx) {
    ensureAndMigrateSettings(ctx);
    settingsUi = createSettingsUI(container, ctx, {
      onMenuOptionChange: () => {
        if (activeCtx) syncMenuButton(activeCtx);
      },
      onRunCompress: count => {
        if (!runner) {
          toastr.warning('请先启用「上下文压缩」模块');
          return;
        }
        runner.runCompression(count).catch(e => console.error(LOG, e));
      },
    });
  },

  enable(ctx) {
    activeCtx = ctx;
    ensureAndMigrateSettings(ctx);
    ctx.loadStyle(STYLE_URL);

    runner = createCompressionRunner(ctx, {
      onAfterCompress: () => settingsUi?.refreshCounterDisplay(),
    });

    // 1. 注册生成拦截器（幽灵摘要注入 + 主路径任务指令注入）
    ctx.onCleanup(
      registerGenerateInterceptor(ctx.id, async (chat, _contextSize, _abort, type) => {
        if (!Array.isArray(chat)) return;
        const stCtx = ctx.st.getContext();
        injectGhostSummariesIntoChat(chat, stCtx);
        runner?.injectPendingTaskIntoChat(chat, stCtx, type);
      }),
    );

    // 2. 绑定幽灵卡片交互并首次渲染
    ctx.onCleanup(
      bindGhostCardHandlers(ctx.st, () => {
        settingsUi?.refreshCounterDisplay();
      }),
    );

    // 3. 左下角选项菜单按钮与点击委托
    syncMenuButton(ctx);
    $(document)
      .off(MENU_EVENT_NS)
      .on(`click${MENU_EVENT_NS}`, `#${MENU_ITEM_ID}`, () => {
        try {
          $('#options').hide();
        } catch {
          // 忽略
        }
        runner?.runCompression().catch(e => console.error(LOG, e));
      });
    ctx.onCleanup(() => {
      $(document).off(MENU_EVENT_NS);
      $(`#${MENU_ITEM_ID}`).remove();
    });

    // 4. 注册 /compress 斜杠命令
    ctx.onCleanup(registerSlashCommand(ctx));

    // 5. 兼容外部刷新钩子 + 内部 bus 事件（供 swipe-branch 等联动刷新）
    const refreshHook = () => {
      if (!activeCtx) return;
      renderAllGhostSummaries(activeCtx.st.getContext());
      settingsUi?.refreshCounterDisplay();
    };
    const prevHook = globalThis.__ccRefreshGhostSummaries;
    globalThis.__ccRefreshGhostSummaries = refreshHook;
    ctx.onCleanup(() => {
      if (globalThis.__ccRefreshGhostSummaries === refreshHook) {
        if (prevHook) globalThis.__ccRefreshGhostSummaries = prevHook;
        else delete globalThis.__ccRefreshGhostSummaries;
      }
    });
    ctx.onCleanup(ctx.bus.on('compress:ghosts:changed', refreshHook));

    // 6. 订阅 ST 生命周期事件与后台生成完成事件
    const stCtx = ctx.st.getContext();
    const ev = stCtx.eventTypes || stCtx.event_types || {};

    let mutateTimer = null;
    const onChatMutated = () => {
      if (mutateTimer) clearTimeout(mutateTimer);
      mutateTimer = setTimeout(() => {
        mutateTimer = null;
        if (!activeCtx) return;
        renderAllGhostSummaries(ctx.st.getContext());
        settingsUi?.refreshCounterDisplay();
      }, 100);
    };
    ctx.onCleanup(() => {
      if (mutateTimer) clearTimeout(mutateTimer);
    });

    for (const key of [
      'MESSAGE_SENT',
      'MESSAGE_RECEIVED',
      'MESSAGE_UPDATED',
      'MESSAGE_SWIPED',
      'MORE_MESSAGES_LOADED',
      'CHARACTER_MESSAGE_RENDERED',
      'USER_MESSAGE_RENDERED',
    ]) {
      if (ev[key]) ctx.onCleanup(ctx.st.on(ev[key], onChatMutated));
    }

    // 删楼时若被删除的楼层上挂有幽灵摘要，自动顺延迁移到紧邻楼层并重绘，保证 UI 与注入一致
    if (ev.MESSAGE_DELETED) {
      ctx.onCleanup(
        ctx.st.on(ev.MESSAGE_DELETED, () => {
          if (!activeCtx) return;
          const curCtx = ctx.st.getContext();
          migrateDeletedGhostAnchors(curCtx)
            .catch(e => console.warn(LOG, '删楼迁移幽灵摘要出错：', e))
            .finally(() => onChatMutated());
        }),
      );
    }

    if (ev.GENERATION_STARTED) {
      ctx.onCleanup(
        ctx.st.on(ev.GENERATION_STARTED, (type, _opts, dryRun) => {
          if (!dryRun && type !== 'quiet') runner?.setUserGenerating(true);
        }),
      );
    }
    if (ev.GENERATION_ENDED) {
      ctx.onCleanup(
        ctx.st.on(ev.GENERATION_ENDED, () => {
          runner?.setUserGenerating(false);
          checkAndTriggerAutoCompress(ctx);
        }),
      );
    }
    if (ev.GENERATION_STOPPED) {
      ctx.onCleanup(
        ctx.st.on(ev.GENERATION_STOPPED, () => {
          runner?.setUserGenerating(false);
        }),
      );
    }
    if (ev.CHAT_CHANGED) {
      ctx.onCleanup(
        ctx.st.on(ev.CHAT_CHANGED, () => {
          syncGhostAnchors(ctx.st.getContext());
          setTimeout(() => {
            if (!activeCtx) return;
            renderAllGhostSummaries(ctx.st.getContext());
            settingsUi?.refreshCounterDisplay();
          }, 80);
        }),
      );
    }

    // 后台生成完成且属于当前聊天时，同样触发自动压缩检查
    ctx.onCleanup(
      ctx.bus.on('bg:task:done', detail => {
        if (!activeCtx) return;
        if (detail?.chatKey && detail.chatKey === ctx.st.computeCurrentChatKey()) {
          checkAndTriggerAutoCompress(ctx);
        }
      }),
    );

    renderAllGhostSummaries(stCtx);
    settingsUi?.refreshCounterDisplay();
  },

  disable() {
    runner = null;
    activeCtx = null;
  },
};
