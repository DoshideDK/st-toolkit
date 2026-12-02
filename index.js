import { LOG_PREFIX, VERSION } from './core/meta.js';
import { registry } from './core/registry.js';
import { mountSettingsUI } from './core/ui.js';
import quoteFormat from './modules/quote-format/index.js';

const MODULES = [
  quoteFormat,
];

jQuery(() => {
  for (const mod of MODULES) {
    registry.register(mod);
  }
  registry.startEnabled();
  mountSettingsUI();
  console.log(LOG_PREFIX, `已初始化 (v${VERSION})`);
});
