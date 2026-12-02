const BAR_ID = 'mq_bar';
const ENQUEUE_BTN_ID = 'mq_enqueue_btn';

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function mountQueueUI({ onAction, onEnqueue }) {
  if (!$(`#${BAR_ID}`).length) {
    const $bar = $(`<div id="${BAR_ID}"></div>`);
    const $nonQR = $('#nonQRFormItems');
    if ($nonQR.length) {
      $bar.insertBefore($nonQR);
    } else {
      $('#send_form').prepend($bar);
    }

    $bar.on('click', '[data-mq-action]', function (e) {
      e.preventDefault();
      e.stopPropagation();
      if ($(this).hasClass('mq-disabled')) return;
      const action = $(this).attr('data-mq-action');
      const id = Number($(this).attr('data-mq-id'));
      onAction(action, id);
    });
  }

  if (!$(`#${ENQUEUE_BTN_ID}`).length && $('#mes_stop').length) {
    const $btn = $(`
      <div id="${ENQUEUE_BTN_ID}" class="interactable" title="加入待发队列（生成完后按顺序发送）" tabindex="0">
        <i class="fa-solid fa-paper-plane"></i>
        <span class="mq-badge"></span>
      </div>
    `);
    $btn.insertBefore('#mes_stop');
    $btn.on('click', e => {
      e.preventDefault();
      e.stopPropagation();
      if (!onEnqueue()) {
        toastr.info('输入框为空，请先输入内容再加入队列', '消息队列');
      }
    });
  }

  return () => {
    $(`#${BAR_ID}`).remove();
    $(`#${ENQUEUE_BTN_ID}`).remove();
  };
}

export function renderQueueBar({ state, hasActiveDispatch, sendButtonReady }) {
  const count = state.items.length;

  const $badge = $(`#${ENQUEUE_BTN_ID} .mq-badge`);
  if ($badge.length) {
    $badge.text(count > 0 ? String(count) : '');
  }

  const $bar = $(`#${BAR_ID}`);
  if (!$bar.length) return;

  if (count === 0) {
    $bar.removeClass('mq-visible').empty();
    return;
  }

  let statusText = '等待回复结束…';
  let statusClass = '';
  if (state.paused) {
    statusText = '已暂停';
    statusClass = 'mq-paused';
  } else if (hasActiveDispatch) {
    statusText = '正在发送队首…';
  } else if (sendButtonReady) {
    statusText = '准备发送下一条…';
  }

  const pauseLabel = state.paused ? '继续' : '暂停';
  const pauseIcon = state.paused ? 'fa-play' : 'fa-pause';

  const itemsHtml = state.items
    .map((item, i) => {
      const preview = item.text.replace(/\s+/g, ' ').trim();
      const escapedFull = escapeHtml(item.text);
      const escapedPreview = escapeHtml(preview);
      const upDisabled = i === 0 ? 'mq-disabled' : '';
      const downDisabled = i === count - 1 ? 'mq-disabled' : '';
      return `
        <div class="mq-item">
          <span class="mq-idx">${i + 1}</span>
          <span class="mq-text" title="${escapedFull}">${escapedPreview}</span>
          <span class="mq-item-ops">
            <span role="button" class="mq-icon-btn ${upDisabled}" data-mq-action="up" data-mq-id="${item.id}" title="上移">
              <i class="fa-solid fa-chevron-up"></i>
            </span>
            <span role="button" class="mq-icon-btn ${downDisabled}" data-mq-action="down" data-mq-id="${item.id}" title="下移">
              <i class="fa-solid fa-chevron-down"></i>
            </span>
            <span role="button" class="mq-icon-btn" data-mq-action="edit" data-mq-id="${item.id}" title="撤回输入框编辑">
              <i class="fa-solid fa-pen"></i>
            </span>
            <span role="button" class="mq-icon-btn" data-mq-action="remove" data-mq-id="${item.id}" title="删除">
              <i class="fa-solid fa-xmark"></i>
            </span>
          </span>
        </div>
      `;
    })
    .join('');

  $bar.addClass('mq-visible').html(`
    <div class="mq-header">
      <div class="mq-title">
        <i class="fa-solid fa-list-ol"></i>
        <span>待发队列 (${count})</span>
        <span class="mq-status ${statusClass}">${statusText}</span>
      </div>
      <div class="mq-actions">
        <span role="button" class="mq-action-btn" data-mq-action="toggle-pause">
          <i class="fa-solid ${pauseIcon}"></i>
          <span>${pauseLabel}</span>
        </span>
        <span role="button" class="mq-action-btn" data-mq-action="clear" title="清空当前聊天的队列">
          <i class="fa-solid fa-trash"></i>
          <span>清空</span>
        </span>
      </div>
    </div>
    <div class="mq-list">${itemsHtml}</div>
  `);
}
