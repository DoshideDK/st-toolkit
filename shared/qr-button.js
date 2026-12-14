/**
 * 通用的 SillyTavern 快捷回复栏 (#qr--bar) 入口按钮控制器。
 * 兼容 Quick Reply 启用/未启用、isCombined 合并模式以及 QR 栏动态重绘。
 */

export function createQrButton(
  ctx,
  { id, label, title = label, fallbackBarClass, wrapperClass, eventNs, onClick },
) {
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
      buttonEl.id = id;
      buttonEl.className = 'qr--button menu_button interactable';
      buttonEl.title = title;
      const labelEl = document.createElement('div');
      labelEl.className = 'qr--button-label';
      labelEl.textContent = label;
      buttonEl.appendChild(labelEl);
      buttonEl.addEventListener('click', event => {
        event.preventDefault();
        event.stopPropagation();
        onClick();
      });
    }
    if (!wrapperEl) {
      wrapperEl = document.createElement('div');
      wrapperEl.className = `qr--buttons ${wrapperClass}`;
    }
  }

  function findOrCreateQrBar(sendForm) {
    let bars = Array.from(sendForm.querySelectorAll('div[id="qr--bar"]'));
    if (bars.length > 1) {
      for (const bar of bars) {
        if (bar.classList.contains(fallbackBarClass)) bar.remove();
      }
      bars = Array.from(sendForm.querySelectorAll('div[id="qr--bar"]'));
    }
    if (bars.length > 0) return bars[0];
    const fallback = document.createElement('div');
    fallback.id = 'qr--bar';
    fallback.className = `${fallbackBarClass} flex-container flexGap5`;
    sendForm.prepend(fallback);
    return fallback;
  }

  function cleanupFallbackBarIfEmpty() {
    const fallback = document.querySelector(`#send_form > div.${fallbackBarClass}`);
    if (fallback && fallback.children.length === 0) fallback.remove();
  }

  function syncMount() {
    if (!active) return;
    const sendForm = document.getElementById('send_form');
    if (!sendForm) return;

    ensureButtonElements();
    const qrBar = findOrCreateQrBar(sendForm);

    if (isCombinedMode()) {
      let targetGroup = Array.from(qrBar.children).find(
        el => el.classList.contains('qr--buttons') && !el.classList.contains(wrapperClass),
      );
      if (!targetGroup) {
        targetGroup = wrapperEl;
        if (targetGroup.parentElement !== qrBar) qrBar.appendChild(targetGroup);
      } else if (wrapperEl.parentElement) {
        wrapperEl.remove();
      }
      if (buttonEl.parentElement !== targetGroup) targetGroup.appendChild(buttonEl);
    } else {
      if (buttonEl.parentElement !== wrapperEl) wrapperEl.appendChild(buttonEl);
      if (wrapperEl.parentElement !== qrBar) qrBar.appendChild(wrapperEl);
    }
  }

  function unmount() {
    active = false;
    if (observer) {
      observer.disconnect();
      observer = null;
    }
    $(document).off(`change.${eventNs}`, '#qr--isCombined');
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
      .off(`change.${eventNs}`, '#qr--isCombined')
      .on(`change.${eventNs}`, '#qr--isCombined', () => syncMount());

    const sendForm = document.getElementById('send_form');
    if (sendForm) {
      observer = new MutationObserver(() => {
        if (active) syncMount();
      });
      observer.observe(sendForm, { childList: true, subtree: true });
    }
  }

  function setVisible(visible) {
    if (visible) mount();
    else unmount();
  }

  return { mount, unmount, setVisible, syncMount };
}
