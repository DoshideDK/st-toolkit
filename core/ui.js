import { CSS_PREFIX, DISPLAY_NAME, VERSION } from './meta.js';
import { registry } from './registry.js';

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * 将扩展总面板挂载到 SillyTavern 扩展设置区域。
 */
export function mountSettingsUI() {
  const rootId = `${CSS_PREFIX}_settings_root`;
  if (document.getElementById(rootId)) return;

  const container =
    document.getElementById('extensions_settings2') ||
    document.getElementById('extensions_settings');
  if (!container) return;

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
  renderModuleList(body);
  container.appendChild(root);
}

function renderModuleList(body) {
  body.innerHTML = '';
  const modules = registry.list();

  if (modules.length === 0) {
    body.innerHTML = `<div class="${CSS_PREFIX}-empty">暂无已注册模块</div>`;
    return;
  }

  for (const mod of modules) {
    const card = document.createElement('div');
    card.className = `${CSS_PREFIX}-card`;
    card.dataset.moduleId = mod.id;

    const head = document.createElement('div');
    head.className = `${CSS_PREFIX}-card-head${mod.hasSettingsUI ? ` ${CSS_PREFIX}-expandable` : ''}`;
    head.innerHTML = `
      <input type="checkbox" class="${CSS_PREFIX}-toggle" ${mod.enabled ? 'checked' : ''} />
      <span class="${CSS_PREFIX}-card-info">
        <span class="${CSS_PREFIX}-card-name">${escapeHtml(mod.name)}</span>
        ${mod.description ? `<span class="${CSS_PREFIX}-card-desc">${escapeHtml(mod.description)}</span>` : ''}
      </span>
      ${mod.hasSettingsUI ? `<i class="${CSS_PREFIX}-chevron fa-solid fa-chevron-right"></i>` : ''}
    `;

    const checkbox = head.querySelector(`.${CSS_PREFIX}-toggle`);
    const chevron = head.querySelector(`.${CSS_PREFIX}-chevron`);
    let settingsWrap = null;
    let expanded = false;

    const setExpanded = next => {
      if (!settingsWrap) return;
      expanded = Boolean(next);
      settingsWrap.hidden = !expanded;
      if (chevron) {
        chevron.classList.toggle('fa-chevron-down', expanded);
        chevron.classList.toggle('fa-chevron-right', !expanded);
      }
    };

    checkbox.addEventListener('click', e => {
      e.stopPropagation();
    });

    checkbox.addEventListener('change', () => {
      registry.toggle(mod.id, checkbox.checked);
      if (!checkbox.checked && expanded) {
        setExpanded(false);
      }
    });

    if (mod.hasSettingsUI) {
      head.addEventListener('click', e => {
        if (e.target === checkbox || e.target.closest(`.${CSS_PREFIX}-toggle`)) return;
        setExpanded(!expanded);
      });
    }

    card.appendChild(head);

    if (mod.hasSettingsUI) {
      settingsWrap = document.createElement('div');
      settingsWrap.className = `${CSS_PREFIX}-card-settings`;
      settingsWrap.hidden = true;
      const modCtx = registry.getReadonlyContext(mod.id);
      try {
        mod.def.renderSettings(settingsWrap, modCtx);
      } catch (err) {
        console.error(`[UI] 渲染模块 "${mod.id}" 设置失败:`, err);
      }
      card.appendChild(settingsWrap);
    }

    body.appendChild(card);
  }
}
