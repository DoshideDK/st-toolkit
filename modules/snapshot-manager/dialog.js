/**
 * 快照管理器通用轻量对话框（直接挂载在主页面 document.body）。
 */

export function escapeHtml(value) {
  return String(value === undefined || value === null ? '' : value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;');
}

export function uniqueId(prefix) {
  return `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2, 9)}`;
}

const openDialogs = new Set();

export function closeAllDialogs() {
  for (const api of Array.from(openDialogs)) {
    api.close('destroy');
  }
  openDialogs.clear();
}

export function createDialog({ title, body = '', buttons = [], onOpen = null }) {
  const dialogId = uniqueId('wbm_dialog');
  const $mask = $(
    `<div class="wbm-dialog-mask" data-dialog-id="${escapeHtml(dialogId)}">
       <div class="wbm-dialog" role="dialog" aria-modal="true">
         <div class="wbm-dialog-head">
           <h3>${escapeHtml(title)}</h3>
           <button type="button" class="wbm-icon-btn" data-dialog-close title="关闭"><i class="fa-solid fa-xmark"></i></button>
         </div>
         <div class="wbm-dialog-body">${body}</div>
         <div class="wbm-dialog-foot"></div>
       </div>
     </div>`,
  ).appendTo(document.body);

  const $dialog = $mask.find('.wbm-dialog');
  const $foot = $dialog.find('.wbm-dialog-foot');

  const api = {
    id: dialogId,
    $mask,
    $dialog,
    $body: $dialog.find('.wbm-dialog-body'),
    onClose: null,
    close(reason = 'close') {
      if (!openDialogs.has(api)) return;
      openDialogs.delete(api);
      $mask.remove();
      $(document).off(`keydown.wbm_${dialogId}`);
      if (typeof api.onClose === 'function') api.onClose(reason);
    },
    setBusy(busy) {
      $foot.find('button').prop('disabled', Boolean(busy));
    },
  };

  openDialogs.add(api);

  if (typeof onOpen === 'function') {
    try {
      onOpen(api);
    } catch (error) {
      console.error('[快照管理器] 对话框初始化失败', error);
    }
  }

  for (const button of buttons) {
    const $button = $('<button type="button"></button>')
      .addClass(button.className || 'wbm-btn')
      .html(button.html || escapeHtml(button.text || '确定'))
      .on('click', async event => {
        event.preventDefault();
        event.stopPropagation();
        if ($button.prop('disabled')) return;
        try {
          const result = await button.onClick?.(api, event);
          if (result !== false && button.close !== false) api.close('button');
        } catch (error) {
          console.error('[快照管理器] 对话框按钮失败', error);
          toastr.error(error?.message || String(error), '快照管理器');
        }
      });
    $foot.append($button);
  }

  $mask.on('mousedown touchstart', event => event.stopPropagation());
  $mask.on('click', event => {
    if (event.target === $mask.get(0)) api.close('mask');
  });
  $mask.find('[data-dialog-close]').on('click', () => api.close('close-button'));

  $(document).on(`keydown.wbm_${dialogId}`, event => {
    if (event.key === 'Escape') {
      event.preventDefault();
      api.close('escape');
    }
  });

  return api;
}

export function confirmDialog(title, message, options = {}) {
  return new Promise(resolve => {
    let settled = false;
    const done = value => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    const dialog = createDialog({
      title,
      body: `<div style="line-height:1.65;white-space:pre-wrap;word-break:break-word">${escapeHtml(message)}</div>`,
      buttons: [
        { text: options.cancelText || '取消', className: 'wbm-btn-ghost', onClick: () => done(false) },
        {
          text: options.okText || '确定',
          className: options.danger ? 'wbm-btn is-danger' : 'wbm-btn is-primary',
          onClick: () => done(true),
        },
      ],
    });
    dialog.onClose = () => done(false);
  });
}

export function inputDialog(title, label, defaultValue = '', options = {}) {
  const id = uniqueId('wbm_input');
  return new Promise(resolve => {
    let settled = false;
    const done = value => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    const dialog = createDialog({
      title,
      body: `
        <div class="wbm-field">
          ${label ? `<label for="${id}">${escapeHtml(label)}</label>` : ''}
          <input type="text" class="wbm-input" id="${id}" value="${escapeHtml(defaultValue)}" placeholder="${escapeHtml(options.placeholder || '')}" />
        </div>`,
      buttons: [
        { text: '取消', className: 'wbm-btn-ghost', onClick: () => done(null) },
        {
          text: options.okText || '确定',
          className: 'wbm-btn is-primary',
          onClick: () => done(String($(`#${id}`).val() ?? '').trim()),
        },
      ],
      onOpen(api) {
        setTimeout(() => {
          const $input = api.$body.find(`#${id}`);
          $input.trigger('focus');
          $input.trigger('select');
        }, 30);
      },
    });
    dialog.$body.find('input').on('keydown', event => {
      if (event.key === 'Enter') {
        event.preventDefault();
        done(String($(`#${id}`).val() ?? '').trim());
        dialog.close('enter');
      }
    });
    dialog.onClose = () => done(null);
  });
}

export function askImportMode(summary) {
  return new Promise(resolve => {
    let settled = false;
    const done = value => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    const dialog = createDialog({
      title: '导入预设备份',
      body: `<div style="line-height:1.7;white-space:pre-wrap;word-break:break-word">${escapeHtml(summary)}</div>`,
      buttons: [
        { text: '取消', className: 'wbm-btn-ghost', onClick: () => done('cancel') },
        { text: '合并导入', className: 'wbm-btn', onClick: () => done('merge') },
        { text: '覆盖导入', className: 'wbm-btn is-primary', onClick: () => done('replace') },
      ],
    });
    dialog.onClose = () => done('cancel');
  });
}
