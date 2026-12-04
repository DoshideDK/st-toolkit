/**
 * 在 SillyTavern 快捷回复栏 (#qr--bar) 挂载「分支搜索」按钮。
 * 兼容 Quick Reply 启用/未启用、isCombined 合并模式以及 QR 栏动态重绘。
 */

import { CSS_PREFIX } from '../../core/meta.js';

const FALLBACK_BAR_CLASS = `${CSS_PREFIX}-be-qr-bar`;
const WRAPPER_CLASS = `${CSS_PREFIX}-be-qr-buttons`;
const BUTTON_ID = `${CSS_PREFIX}_be_qr_button`;
const EVENT_NS = `.${CSS_PREFIX}_be_qr_combined`;
const BUTTON_LABEL = '分支搜索';

export function createBranchExplorerQrButton(ctx, onClick) {
  let active = false;
  let observer = null;
  let buttonEl = null;
  let wrapperEl = null;

  function isCombinedMode() {
    return Boolean(ctx.st.getContext().extensionSettings?.quickReplyV2?.isCombined);
  }

  function ensureButtonElements() {
    if (!buttonEl) {
      buttonEl = document.createElement('div');
      buttonEl.id = BUTTON_ID;
      buttonEl.className = 'qr--button menu_button interactable';
      buttonEl.title = '打开分支与全文搜索器';
      const label = document.createElement('div');
      label.className = 'qr--button-label';
      label.textContent = BUTTON_LABEL;
      buttonEl.appendChild(label);
      buttonEl.addEventListener('click', event => {
        event.preventDefault();
        event.stopPropagation();
        onClick();
      });
    }
    if (!wrapperEl) {
      wrapperEl = document.createElement('div');
      wrapperEl.className = `qr--buttons ${WRAPPER_CLASS}`;
    }
  }

  function findOrCreateQrBar(sendForm) {
    let bars = Array.from(sendForm.querySelectorAll('div[id="qr--bar"]'));
    if (bars.length > 1) {
      for (const bar of bars) {
        if (bar.classList.contains(FALLBACK_BAR_CLASS)) {
          bar.remove();
        }
      }
      bars = Array.from(sendForm.querySelectorAll('div[id="qr--bar"]'));
    }
    if (bars.length > 0) {
      return bars[0];
    }
    const fallback = document.createElement('div');
    fallback.id = 'qr--bar';
    fallback.className = `${FALLBACK_BAR_CLASS} flex-container flexGap5`;
    sendForm.prepend(fallback);
    return fallback;
  }

  function cleanupFallbackBarIfEmpty() {
    const fallback = document.querySelector(`#send_form > div.${FALLBACK_BAR_CLASS}`);
    if (fallback && fallback.children.length === 0) {
      fallback.remove();
    }
  }

  function syncMount() {
    if (!active) return;
    const sendForm = document.getElementById('send_form');
    if (!sendForm) return;

    ensureButtonElements();
    const qrBar = findOrCreateQrBar(sendForm);

    if (isCombinedMode()) {
      let targetGroup = Array.from(qrBar.children).find(
        el => el.classList.contains('qr--buttons') && !el.classList.contains(WRAPPER_CLASS),
      );
      if (!targetGroup) {
        targetGroup = wrapperEl;
        if (targetGroup.parentElement !== qrBar) {
          qrBar.appendChild(targetGroup);
        }
      } else if (wrapperEl.parentElement) {
        wrapperEl.remove();
      }

      if (buttonEl.parentElement !== targetGroup) {
        targetGroup.appendChild(buttonEl);
      }
    } else {
      if (buttonEl.parentElement !== wrapperEl) {
        wrapperEl.appendChild(buttonEl);
      }
      if (wrapperEl.parentElement !== qrBar) {
        qrBar.appendChild(wrapperEl);
      }
    }
  }

  function unmount() {
    active = false;
    if (observer) {
      observer.disconnect();
      observer = null;
    }
    $(document).off(`change${EVENT_NS}`, '#qr--isCombined');
    if (buttonEl?.parentElement) buttonEl.remove();
    if (wrapperEl?.parentElement) wrapperEl.remove();
    cleanupFallbackBarIfEmpty();
  }

  function mount() {
    if (active) {
      syncMount();
      return;
    }
    active = true;
    syncMount();

    $(document)
      .off(`change${EVENT_NS}`, '#qr--isCombined')
      .on(`change${EVENT_NS}`, '#qr--isCombined', () => syncMount());

    const sendForm = document.getElementById('send_form');
    if (sendForm) {
      observer = new MutationObserver(() => {
        if (!active) return;
        syncMount();
      });
      observer.observe(sendForm, { childList: true, subtree: true });
    }
  }

  function setVisible(visible) {
    if (visible) mount();
    else unmount();
  }

  return {
    mount,
    unmount,
    setVisible,
    syncMount,
  };
}
