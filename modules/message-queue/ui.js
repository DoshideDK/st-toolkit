const BAR_ID = 'mq_bar';
const ENQUEUE_BTN_ID = 'mq_enqueue_btn';

let barHost = null;
let barMountToken = 0;
let lastBarProps = null;

function ensureBarContainer() {
  if (typeof document === 'undefined' || typeof document.createElement !== 'function') return null;
  let bar = document.getElementById(BAR_ID);
  if (bar) return bar;
  const sendForm = document.getElementById('send_form');
  const nonQR = document.getElementById('nonQRFormItems');
  if (!sendForm && !nonQR) return null;

  bar = document.createElement('div');
  bar.id = BAR_ID;
  bar.style.width = '100%';
  if (nonQR && nonQR.parentElement) {
    nonQR.before(bar);
  } else if (sendForm) {
    sendForm.prepend(bar);
  }
  return bar;
}

export function mountQueueUI({ onAction, onEnqueue }) {
  barMountToken += 1;
  const token = barMountToken;
  lastBarProps = { items: [], paused: false, hasActiveDispatch: false, sendButtonReady: false, onAction };

  const bar = ensureBarContainer();
  if (bar) {
    Promise.all([import('../../shared/vue-host.js'), import('./QueueBar.vue')])
      .then(([{ mountShadowApp }, { default: QueueBar }]) => {
        if (token !== barMountToken || !bar.isConnected) return;
        barHost?.unmount();
        barHost = mountShadowApp(QueueBar, lastBarProps, {
          id: 'stk_mq_bar_shadow_host',
          target: bar,
          isolateKeyboard: 'none',
        });
      })
      .catch(() => {});
  }

  if (typeof globalThis.$ === 'function' && !$(`#${ENQUEUE_BTN_ID}`).length && $('#mes_stop').length) {
    const $btn = $(`
      <div id="${ENQUEUE_BTN_ID}" class="interactable" title="加入待发队列，生成完成后按顺序发送" tabindex="0">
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
    barMountToken += 1;
    lastBarProps = null;
    barHost?.unmount();
    barHost = null;
    if (typeof document !== 'undefined') {
      document.getElementById(BAR_ID)?.remove();
      document.getElementById(ENQUEUE_BTN_ID)?.remove();
    }
  };
}

export function renderQueueBar({ state, hasActiveDispatch, sendButtonReady }) {
  const count = state.items.length;

  if (typeof globalThis.$ === 'function') {
    const $badge = $(`#${ENQUEUE_BTN_ID} .mq-badge`);
    if ($badge.length) {
      $badge.text(count > 0 ? String(count) : '');
    }
  }

  if (!lastBarProps) return;
  const nextProps = {
    items: state.items.map(item => ({ id: item.id, text: item.text })),
    paused: Boolean(state.paused),
    hasActiveDispatch: Boolean(hasActiveDispatch),
    sendButtonReady: Boolean(sendButtonReady),
  };
  Object.assign(lastBarProps, nextProps);
  barHost?.updateProps(nextProps);
}
