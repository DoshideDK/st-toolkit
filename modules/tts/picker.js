/**
 * TTS 面板轻量下拉选择器（支持可选实时搜索、Esc 与点击外部收起）。
 */

export function createPickerManager() {
  let activeClose = null;

  function closeActive() {
    if (activeClose) {
      const fn = activeClose;
      activeClose = null;
      fn();
    }
  }

  function createPicker({
    value = '',
    placeholder = '请选择',
    emptyOptionLabel = '',
    searchable = false,
    searchPlaceholder = '搜索...',
    alignRight = false,
    getOptions,
    onSelect,
  }) {
    const wrap = document.createElement('div');
    wrap.className = `stk-tts-picker${alignRight ? ' is-align-right' : ''}`;

    const trigger = document.createElement('button');
    trigger.type = 'button';
    trigger.className = 'stk-tts-picker-trigger';

    const labelSpan = document.createElement('span');
    labelSpan.className = 'stk-tts-picker-label';

    const caret = document.createElement('i');
    caret.className = 'fa-solid fa-chevron-down stk-tts-picker-caret';
    caret.setAttribute('aria-hidden', 'true');

    trigger.append(labelSpan, caret);

    const popover = document.createElement('div');
    popover.className = 'stk-tts-popover';
    popover.hidden = true;

    let searchInput = null;
    if (searchable) {
      searchInput = document.createElement('input');
      searchInput.type = 'text';
      searchInput.className = 'stk-tts-search';
      searchInput.placeholder = searchPlaceholder;
      searchInput.autocomplete = 'off';
      popover.appendChild(searchInput);
    }

    const optionsBox = document.createElement('div');
    optionsBox.className = 'stk-tts-options';
    popover.appendChild(optionsBox);
    wrap.append(trigger, popover);

    let currentVal = value;

    const updateTrigger = () => {
      const list = getOptions?.() || [];
      if (!currentVal) {
        labelSpan.textContent = emptyOptionLabel || placeholder;
        labelSpan.classList.toggle('is-placeholder', !emptyOptionLabel);
        return;
      }
      const hit = list.find(item => item.value === currentVal);
      labelSpan.textContent = hit ? hit.label : currentVal;
      labelSpan.classList.remove('is-placeholder');
    };

    const appendOption = (val, label, titleText) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `stk-tts-option${val === currentVal ? ' is-active' : ''}`;
      if (titleText) btn.title = titleText;
      const span = document.createElement('span');
      span.className = 'stk-tts-option-name';
      span.textContent = label;
      btn.appendChild(span);
      btn.addEventListener('click', () => {
        currentVal = val;
        updateTrigger();
        onSelect?.(val);
        closeActive();
      });
      optionsBox.appendChild(btn);
    };

    const renderOptions = (list, query = '') => {
      optionsBox.innerHTML = '';
      const q = String(query || '').trim().toLowerCase();
      const filtered = q
        ? list.filter(
            item =>
              String(item.label || '').toLowerCase().includes(q) ||
              String(item.value || '').toLowerCase().includes(q),
          )
        : list;

      if (emptyOptionLabel && !q) {
        appendOption('', emptyOptionLabel, '');
      }

      if (filtered.length === 0) {
        const empty = document.createElement('div');
        empty.className = 'stk-tts-empty';
        empty.textContent = list.length === 0 ? '暂无可选项' : '无匹配项';
        optionsBox.appendChild(empty);
        return;
      }

      const limit = Math.min(filtered.length, 150);
      for (let i = 0; i < limit; i++) {
        const item = filtered[i];
        appendOption(item.value, item.label, item.title || item.value);
      }
    };

    if (searchInput) {
      searchInput.addEventListener('input', () => {
        renderOptions(getOptions?.() || [], searchInput.value);
      });
      searchInput.addEventListener('keydown', e => {
        if (e.key === 'Escape') {
          e.stopPropagation();
          closeActive();
        }
      });
    }

    trigger.addEventListener('click', e => {
      e.stopPropagation();
      const wasOpen = !popover.hidden;
      closeActive();
      if (wasOpen) return;

      popover.hidden = false;
      wrap.classList.add('is-open');
      if (searchInput) searchInput.value = '';

      const onOutside = ev => {
        if (!wrap.contains(ev.target)) closeActive();
      };
      const onEsc = ev => {
        if (ev.key === 'Escape') closeActive();
      };
      document.addEventListener('click', onOutside, true);
      document.addEventListener('keydown', onEsc, true);
      activeClose = () => {
        popover.hidden = true;
        wrap.classList.remove('is-open');
        document.removeEventListener('click', onOutside, true);
        document.removeEventListener('keydown', onEsc, true);
      };

      renderOptions(getOptions?.() || [], '');
      if (searchInput) searchInput.focus({ preventScroll: true });
    });

    updateTrigger();

    return {
      el: wrap,
      setValue(nextVal) {
        currentVal = nextVal;
        updateTrigger();
      },
      refresh: updateTrigger,
    };
  }

  return { createPicker, closeActive };
}
