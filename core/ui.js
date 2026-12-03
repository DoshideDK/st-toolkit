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
  const P = CSS_PREFIX;
  const modules = registry.list();

  if (modules.length === 0) {
    body.innerHTML = `<div class="${P}-empty">暂无已注册模块</div>`;
    return;
  }

  const summary = document.createElement('div');
  summary.className = `${P}-summary`;
  const updateSummary = () => {
    const enabledCount = registry.list().filter(m => m.enabled).length;
    summary.innerHTML = `
      <span class="${P}-summary-text">模块管理</span>
      <span class="${P}-summary-count">已启用 ${enabledCount} / ${modules.length}</span>
    `;
  };
  updateSummary();
  body.appendChild(summary);

  const list = document.createElement('div');
  list.className = `${P}-list`;

  for (const mod of modules) {
    const item = document.createElement('div');
    item.className = `${P}-item${mod.enabled ? '' : ' is-disabled'}`;
    item.dataset.moduleId = mod.id;

    const head = document.createElement('div');
    head.className = `${P}-item-head${mod.hasSettingsUI ? ` ${P}-expandable` : ''}`;
    head.innerHTML = `
      <div class="${P}-item-main">
        <div class="${P}-item-title-row">
          <span class="${P}-item-name">${escapeHtml(mod.name)}</span>
          ${mod.hasSettingsUI ? `<i class="${P}-chevron fa-solid fa-chevron-right" aria-hidden="true"></i>` : ''}
        </div>
        ${mod.description ? `<div class="${P}-item-desc">${escapeHtml(mod.description)}</div>` : ''}
      </div>
      <label class="${P}-switch" title="${mod.enabled ? '点击禁用' : '点击启用'}">
        <input type="checkbox" class="${P}-toggle" ${mod.enabled ? 'checked' : ''} />
        <span class="${P}-switch-track" aria-hidden="true"></span>
      </label>
    `;

    const switchLabel = head.querySelector(`.${P}-switch`);
    const checkbox = head.querySelector(`.${P}-toggle`);
    let settingsWrap = null;
    let expanded = false;

    const setExpanded = next => {
      if (!settingsWrap) return;
      expanded = Boolean(next);
      settingsWrap.hidden = !expanded;
      item.classList.toggle('is-expanded', expanded);
    };

    switchLabel.addEventListener('click', e => {
      e.stopPropagation();
    });

    checkbox.addEventListener('change', () => {
      const checked = checkbox.checked;
      registry.toggle(mod.id, checked);
      item.classList.toggle('is-disabled', !checked);
      switchLabel.title = checked ? '点击禁用' : '点击启用';
      if (!checked && expanded) {
        setExpanded(false);
      }
      updateSummary();
    });

    if (mod.hasSettingsUI) {
      head.addEventListener('click', e => {
        if (e.target.closest(`.${P}-switch`)) return;
        setExpanded(!expanded);
      });
    }

    item.appendChild(head);

    if (mod.hasSettingsUI) {
      settingsWrap = document.createElement('div');
      settingsWrap.className = `${P}-item-settings`;
      settingsWrap.hidden = true;
      const modCtx = registry.getReadonlyContext(mod.id);
      try {
        mod.def.renderSettings(settingsWrap, modCtx);
      } catch (err) {
        console.error(`[UI] 渲染模块 "${mod.id}" 设置失败:`, err);
      }
      item.appendChild(settingsWrap);
    }

    list.appendChild(item);
  }

  body.appendChild(list);
}
