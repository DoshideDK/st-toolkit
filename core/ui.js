import { CSS_PREFIX, DISPLAY_NAME, VERSION } from './meta.js';
import { registry } from './registry.js';
import { mountShadowApp } from '../shared/vue-host.js';
import StkSettingsPanel from '../shared/ui/StkSettingsPanel.vue';

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

let panelHostHandle = null;

/**
 * 将扩展总面板挂载到 SillyTavern 扩展设置区域。
 * 外层保留 ST 原生 .inline-drawer 折叠外壳，内部整体由统一 Shadow DOM Vue 3 引擎渲染。
 */
export function mountSettingsUI() {
  const rootId = `${CSS_PREFIX}_settings_root`;
  if (document.getElementById(rootId)) return panelHostHandle;

  const container =
    document.getElementById('extensions_settings2') ||
    document.getElementById('extensions_settings');
  if (!container) return null;

  const root = document.createElement('div');
  root.id = rootId;
  root.className = `${CSS_PREFIX}-root`;
  root.innerHTML = `
    <div class="inline-drawer">
      <div class="inline-drawer-toggle inline-drawer-header">
        <b>${escapeHtml(DISPLAY_NAME)} <span class="${CSS_PREFIX}-version">v${escapeHtml(VERSION)}</span></b>
        <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div>
      </div>
      <div class="inline-drawer-content ${CSS_PREFIX}-body"></div>
    </div>
  `;

  const body = root.querySelector(`.${CSS_PREFIX}-body`);
  container.appendChild(root);

  panelHostHandle = mountShadowApp(
    StkSettingsPanel,
    { registry },
    {
      id: `${CSS_PREFIX}_settings_shadow_host`,
      target: body,
      isolateKeyboard: 'editable',
      bodyPortal: true,
    },
  );

  return panelHostHandle;
}
