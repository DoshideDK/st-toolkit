import { LOG_PREFIX, VERSION } from './core/meta.js';
import { registry } from './core/registry.js';
import { mountSettingsUI } from './core/ui.js';
import { initGenerationTracker } from './shared/generation.js';
import { initKeepAliveTracker } from './shared/keep-alive.js';
import backgroundGenerate from './modules/background-generate/index.js';
import globalSwipe from './modules/global-swipe/index.js';
import messageQueue from './modules/message-queue/index.js';
import fastChatManager from './modules/fast-chat-manager/index.js';
import cacheUsageLog from './modules/cache-usage-log/index.js';
import iosKeepAlive from './modules/ios-keep-alive/index.js';
import quoteFormat from './modules/quote-format/index.js';
import snapshotManager from './modules/snapshot-manager/index.js';
import smartAutoScroll from './modules/smart-auto-scroll/index.js';
import contextCompress from './modules/context-compress/index.js';
import branchExplorer from './modules/branch-explorer/index.js';
import customTts from './modules/custom-tts/index.js';

const MODULES = [
  backgroundGenerate,
  globalSwipe,
  branchExplorer,
  messageQueue,
  fastChatManager,
  cacheUsageLog,
  iosKeepAlive,
  quoteFormat,
  customTts,
  snapshotManager,
  smartAutoScroll,
  contextCompress,
];

jQuery(() => {
  initGenerationTracker();
  initKeepAliveTracker();
  for (const mod of MODULES) {
    registry.register(mod);
  }
  registry.startEnabled();
  mountSettingsUI();
  console.log(LOG_PREFIX, `已初始化 (v${VERSION})`);
});
