/**
 * 全局 Swipe UI 管理：
 * 1. 维护 body 级模式 class 与每个历史 AI 楼层的状态 class、计数文本及 tooltip
 * 2. 展示历史楼层后台生成中指示状态
 * 3. 增强原生 Swipe Picker：让历史楼层也能在弹窗内直接选择/双击/回车原地切换
 */

import { CSS_PREFIX } from '../../core/meta.js';
import {
  canCreateHistoricalSwipe,
  getSwipeBranchCount,
  isDependencyMode,
  isHistoricalSwipeableMessage,
  switchHistoricalSwipe,
} from './actions.js';

const P = `${CSS_PREFIX}-gs`;

const BODY_ENABLED_CLASS = `${P}-enabled`;
const BODY_MODE_CLASSES = [`${P}-mode-multi`, `${P}-mode-all`, `${P}-mode-hover`];

const MES_CLASSES = [
  `${P}-eligible`,
  `${P}-multi`,
  `${P}-can-create`,
  `${P}-at-last`,
  `${P}-generating`,
];

const PICKER_ENHANCED_ATTR = `data-${P}-enhanced`;
const GROUPED_LEFT_ATTR = `data-${P}-grouped`;

/**
 * 将 .swipe_left 归位到 .swipeRightBlock 内，使左右箭头与计数器合并为右侧的 < 1/n >。
 */
function ensureGroupedSwipeControls(mesEl) {
  if (!(mesEl instanceof HTMLElement)) return;
  const rightBlock = mesEl.querySelector(':scope > .swipeRightBlock');
  const swipeLeft = mesEl.querySelector('.swipe_left');
  if (!rightBlock || !swipeLeft) return;
  if (swipeLeft.parentElement !== rightBlock) {
    rightBlock.prepend(swipeLeft);
    swipeLeft.setAttribute(GROUPED_LEFT_ATTR, '1');
  }
}

/**
 * 卸载时将 .swipe_left 还原回 .mes_block 之前的原生位置。
 */
function restoreGroupedSwipeControls(mesEl) {
  if (!(mesEl instanceof HTMLElement)) return;
  const swipeLeft = mesEl.querySelector(`.swipe_left[${GROUPED_LEFT_ATTR}="1"]`);
  if (!swipeLeft) return;
  const mesBlock = mesEl.querySelector(':scope > .mes_block');
  if (mesBlock) {
    mesBlock.before(swipeLeft);
  }
  swipeLeft.removeAttribute(GROUPED_LEFT_ATTR);
}

let rafId = 0;

/**
 * 同步 body 上的启用态与显示模式 class。
 */
export function syncBodyClasses(settings) {
  const mode = settings?.displayMode || 'multi';
  document.body.classList.add(BODY_ENABLED_CLASS);
  for (const cls of BODY_MODE_CLASSES) {
    document.body.classList.toggle(cls, cls === `${P}-mode-${mode}`);
  }
}

/**
 * 卸载时彻底清理 body 与所有消息节点上的模块 class / 属性。
 */
export function cleanupAllUI() {
  if (rafId) {
    window.cancelAnimationFrame(rafId);
    rafId = 0;
  }
  document.body.classList.remove(BODY_ENABLED_CLASS, ...BODY_MODE_CLASSES);
  $('#chat > .mes').each(function () {
    this.classList.remove(...MES_CLASSES);
    restoreGroupedSwipeControls(this);
    const $mes = $(this);
    $mes.find(`.${P}-gen-dot`).remove();
    $mes.find('.swipe_right').removeAttr(`data-${P}-tip`);
  });
}

/**
 * 刷新单个消息节点的历史 Swipe UI 状态。
 */
export function refreshMessageSwipeUI(modCtx, mesId, $mesOverride = null) {
  if (!modCtx) return;
  const { st } = modCtx;
  const stCtx = st.getContext();
  const $mes = $mesOverride || $(`#chat > .mes[mesid="${mesId}"]`);
  if (!$mes.length) return;

  const el = $mes[0];

  // 末层或非历史可滑 AI 楼层：清除模块 class，末层 AI 同样归位为右侧 < 1/n > 保持视觉统一
  if (!isHistoricalSwipeableMessage(stCtx, mesId)) {
    el.classList.remove(...MES_CLASSES);
    $mes.find(`.${P}-gen-dot`).remove();
    const lastMsg = stCtx.chat?.[mesId];
    if (el.classList.contains('last_mes') && lastMsg && !lastMsg.is_user && !lastMsg.is_system) {
      ensureGroupedSwipeControls(el);
    }
    return;
  }

  ensureGroupedSwipeControls(el);
  const msg = stCtx.chat[mesId];
  st.ensureMessageSwipesInitialized(msg);

  const total = msg.swipes.length;
  const cur = msg.swipe_id;
  const isMulti = total > 1;
  const isAtLast = cur >= total - 1;
  const canCreate = canCreateHistoricalSwipe(modCtx, mesId);

  const bg = modCtx.getService('background-generate');
  const activeTasks = bg?.getTasksByMesId?.(mesId, st.computeCurrentChatKey()) || [];
  const isGenerating = activeTasks.length > 0;

  el.classList.add(`${P}-eligible`);
  el.classList.toggle(`${P}-multi`, isMulti);
  el.classList.toggle(`${P}-can-create`, canCreate);
  el.classList.toggle(`${P}-at-last`, isAtLast);
  el.classList.toggle(`${P}-generating`, isGenerating);

  $mes.attr('swipeid', String(cur));

  // 更新计数器文本与交互属性（多 Swipe 时允许点击打开 Swipe Picker）
  const $counter = $mes.find('.swipes-counter').first();
  if ($counter.length) {
    $counter.prop('hidden', false);
    const counterText = `${cur + 1}/${total}`;
    if (isGenerating) {
      $counter.html(
        `<span class="${P}-gen-dot" title="该楼层正在后台生成新 Swipe"></span><span>${counterText}</span>`,
      );
    } else {
      $counter.text(counterText);
    }

    if (isMulti) {
      $counter
        .addClass('swipe-picker-enabled interactable')
        .attr('role', 'button')
        .attr('title', '点击选择并切换 Swipe');
    }
  }

  // 右箭头提示：区分「新建 Swipe」「下一条」「循环回第 1 条」
  const $right = $mes.find('.swipe_right').first();
  if ($right.length) {
    if (isAtLast && canCreate) {
      $right.attr('title', '新建 Swipe（后台生成）');
    } else if (!isAtLast) {
      $right.attr('title', '下一条 Swipe');
    } else if (isMulti) {
      $right.attr('title', '循环至第 1 条 Swipe');
    } else {
      $right.removeAttr('title');
    }
  }

  const $left = $mes.find('.swipe_left').first();
  if ($left.length && isMulti) {
    $left.attr('title', '上一条 Swipe');
  }
}

/**
 * 批量刷新当前聊天视图中的所有消息节点。
 */
export function refreshAllHistoricalSwipes(modCtx) {
  if (!modCtx) return;
  syncBodyClasses(modCtx.settings);
  $('#chat > .mes[mesid]').each(function () {
    const mesId = Number(this.getAttribute('mesid'));
    if (Number.isInteger(mesId)) {
      refreshMessageSwipeUI(modCtx, mesId, $(this));
    }
  });
}

/**
 * 合并高频刷新请求到下一帧，避免连续事件造成重复 DOM 操作。
 */
export function scheduleRefreshAll(modCtx) {
  if (rafId) return;
  rafId = window.requestAnimationFrame(() => {
    rafId = 0;
    refreshAllHistoricalSwipes(modCtx);
  });
}

/**
 * 为 Swipe Picker 弹窗注入搜索过滤栏（同时适用于末层与历史楼层）。
 * 支持多关键词空格分词（AND，大小写不敏感），匹配正文、思考过程与编号（如 #3）。
 */
function attachSwipePickerSearch(dlg, modCtx, mesId) {
  const header = dlg.querySelector('.swipe_picker_header');
  const listContainer = dlg.querySelector('.swipe_picker_div');
  if (!header || !listContainer) return;
  if (dlg.querySelector(`.${P}-search-bar`)) return;

  const searchBar = document.createElement('div');
  searchBar.className = `${P}-search-bar`;
  searchBar.innerHTML = `
    <i class="fa-solid fa-magnifying-glass ${P}-search-icon" aria-hidden="true"></i>
    <input
      type="text"
      class="${P}-search-input"
      placeholder="搜索 Swipe 内容、思考过程或编号（如 #3）…"
      autocomplete="off"
      spellcheck="false"
    />
    <span class="${P}-search-count" hidden></span>
    <button type="button" class="${P}-search-clear" title="清空搜索" hidden>
      <i class="fa-solid fa-xmark"></i>
    </button>
  `;

  header.insertAdjacentElement('afterend', searchBar);

  const input = searchBar.querySelector(`.${P}-search-input`);
  const countEl = searchBar.querySelector(`.${P}-search-count`);
  const clearBtn = searchBar.querySelector(`.${P}-search-clear`);

  const emptyHint = document.createElement('div');
  emptyHint.className = `${P}-search-empty`;
  emptyHint.textContent = '没有匹配的 Swipe';
  emptyHint.hidden = true;

  const applyFilter = () => {
    const rawQuery = String(input.value ?? '').trim();
    const tokens = rawQuery
      ? rawQuery
          .toLowerCase()
          .split(/\s+/)
          .filter(Boolean)
      : [];

    const msg = modCtx.st.getContext().chat?.[mesId];
    const wrappers = Array.from(listContainer.children).filter(
      el => el instanceof HTMLElement && el !== emptyHint && el.querySelector('.swipe_picker_block'),
    );

    let matched = 0;
    const total = wrappers.length;

    for (const wrapper of wrappers) {
      const block = wrapper.querySelector('.swipe_picker_block');
      const idx = Number(block?.getAttribute('data-swipe-id'));
      let isMatch = true;

      if (tokens.length > 0) {
        const swipeText =
          Number.isInteger(idx) && Array.isArray(msg?.swipes)
            ? String(msg.swipes[idx] ?? '')
            : String(block?.querySelector('.select_chat_block_mes')?.textContent ?? '');
        const reasoningText =
          Number.isInteger(idx) && Array.isArray(msg?.swipe_info)
            ? String(msg.swipe_info[idx]?.extra?.reasoning ?? '')
            : '';
        const idTag = Number.isInteger(idx) ? `#${idx + 1} ${idx + 1}` : '';
        const haystack = `${idTag}\n${swipeText}\n${reasoningText}`.toLowerCase();

        isMatch = tokens.every(tok => haystack.includes(tok));
      }

      wrapper.hidden = !isMatch;
      wrapper.classList.toggle(`${P}-search-hidden`, !isMatch);
      if (isMatch) matched++;
    }

    clearBtn.hidden = tokens.length === 0;
    if (tokens.length > 0) {
      countEl.textContent = `${matched}/${total}`;
      countEl.hidden = false;
    } else {
      countEl.hidden = true;
    }

    if (tokens.length > 0 && matched === 0 && total > 0) {
      if (!emptyHint.isConnected) {
        listContainer.appendChild(emptyHint);
      }
      emptyHint.hidden = false;
    } else {
      emptyHint.hidden = true;
    }
  };

  input.addEventListener('input', applyFilter);
  input.addEventListener('keydown', e => {
    if (e.key === 'Escape' && input.value) {
      e.preventDefault();
      e.stopPropagation();
      input.value = '';
      applyFilter();
    }
  });

  clearBtn.addEventListener('click', e => {
    e.preventDefault();
    e.stopPropagation();
    input.value = '';
    applyFilter();
    input.focus();
  });

  // 当弹窗内删除 Swipe 触发原生重新渲染列表时，自动保持当前搜索过滤状态
  const listObserver = new MutationObserver(() => {
    if (input.value.trim()) {
      applyFilter();
    }
  });
  listObserver.observe(listContainer, { childList: true });
  dlg.addEventListener('close', () => listObserver.disconnect(), { once: true });
}

/**
 * 在依赖分支模式下，为 Swipe Picker 列表项标注各自包含的后续楼层数。
 */
function attachSwipePickerBranchBadges(dlg, modCtx, mesId) {
  if (!isDependencyMode(modCtx)) return;
  const listContainer = dlg.querySelector('.swipe_picker_div');
  if (!listContainer) return;

  const renderBadges = () => {
    const stCtx = modCtx.st.getContext();
    const chat = stCtx?.chat;
    const msg = chat?.[mesId];
    if (!msg) return;

    const currentSwipeId = Number(msg.swipe_id ?? 0);
    const liveTailCount = Array.isArray(chat) ? Math.max(0, chat.length - 1 - mesId) : 0;

    for (const block of listContainer.querySelectorAll('.swipe_picker_block')) {
      const idx = Number(block.getAttribute('data-swipe-id'));
      if (!Number.isInteger(idx)) continue;

      const filenameEl = block.querySelector('.select_chat_block_filename');
      if (!filenameEl) continue;

      filenameEl.querySelector(`.${P}-branch-badge`)?.remove();

      const branchCount = idx === currentSwipeId ? liveTailCount : getSwipeBranchCount(msg, idx);
      if (branchCount > 0) {
        const badge = document.createElement('span');
        badge.className = `${P}-branch-badge`;
        badge.textContent = `含 ${branchCount} 层后续`;
        badge.title = `该 Swipe 下保存了 ${branchCount} 层后续对话`;
        filenameEl.appendChild(badge);
      }
    }
  };

  renderBadges();

  const observer = new MutationObserver(() => renderBadges());
  observer.observe(listContainer, { childList: true });
  dlg.addEventListener('close', () => observer.disconnect(), { once: true });
}

/**
 * 增强原生 Swipe Picker 弹窗：
 * 1. 为所有楼层的 Swipe Selection 注入搜索过滤栏与依赖分支徽章。
 * 2. 原生 ST 对历史楼层打开 Swipe Picker 时仅作只读预览（.popup-button-ok 被 display:none 且双击无效）。
 *    这里识别历史楼层后注入「切换」按钮，并支持双击/回车直接切换，同时完整保留原生预览、复制、删除与建分支功能。
 */
function enhanceSwipePickerDialog(dlg, modCtx) {
  if (!(dlg instanceof HTMLElement)) return;
  if (dlg.hasAttribute(PICKER_ENHANCED_ATTR)) return;

  const idInput = dlg.querySelector('input[id^="swipe_picker_id_"]');
  if (!(idInput instanceof HTMLInputElement)) return;

  const match = /^swipe_picker_id_(\d+)$/.exec(idInput.id);
  if (!match) return;
  const mesId = Number(match[1]);

  dlg.setAttribute(PICKER_ENHANCED_ATTR, '1');

  // 1. 所有楼层（最新层 + 历史层）统一加上搜索过滤框与依赖分支徽章
  attachSwipePickerSearch(dlg, modCtx, mesId);
  attachSwipePickerBranchBadges(dlg, modCtx, mesId);

  // 1.5 修正上下方向键导航：下选下一个、上选上一个（覆盖原生 input[type="number"] 反向增减），且跳过被搜索隐藏的项
  dlg.addEventListener(
    'keydown',
    e => {
      if (
        (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') ||
        e.isComposing ||
        e.shiftKey ||
        e.ctrlKey ||
        e.altKey ||
        e.metaKey
      ) {
        return;
      }
      const listContainer = dlg.querySelector('.swipe_picker_div');
      if (!listContainer) return;

      e.preventDefault();
      e.stopPropagation();

      const visibleBlocks = Array.from(listContainer.querySelectorAll('.swipe_picker_block')).filter(block => {
        const wrapper = block.closest('.select_chat_block_wrapper');
        return !wrapper || (!wrapper.hidden && !wrapper.classList.contains(`${P}-search-hidden`));
      });
      if (visibleBlocks.length === 0) return;

      const currentIdx = visibleBlocks.findIndex(b => b.getAttribute('highlight') === 'true');
      let nextIdx;
      if (e.key === 'ArrowDown') {
        nextIdx = currentIdx === -1 ? 0 : Math.min(currentIdx + 1, visibleBlocks.length - 1);
      } else {
        nextIdx = currentIdx === -1 ? visibleBlocks.length - 1 : Math.max(currentIdx - 1, 0);
      }

      const targetBlock = visibleBlocks[nextIdx];
      if (targetBlock instanceof HTMLElement) {
        targetBlock.click();
        targetBlock.scrollIntoView({ block: 'nearest' });
      }
    },
    true,
  );

  // 2. 仅对历史可操作 AI 楼层且原生 Go 按钮被隐藏时，补齐原地切换能力
  const stCtx = modCtx.st.getContext();
  if (!isHistoricalSwipeableMessage(stCtx, mesId)) return;

  const nativeOkBtn = dlg.querySelector('.popup-button-ok');
  const isNativeOkVisible =
    nativeOkBtn instanceof HTMLElement &&
    nativeOkBtn.style.display !== 'none' &&
    window.getComputedStyle(nativeOkBtn).display !== 'none';
  if (isNativeOkVisible) return;

  const controls = dlg.querySelector('.popup-controls');
  if (!controls) return;

  const readTargetSwipeId = () => {
    const raw = Number.parseInt(String(idInput.value ?? '').trim(), 10);
    if (Number.isInteger(raw) && raw >= 1) {
      return raw - 1;
    }
    const highlighted = dlg.querySelector('.swipe_picker_block[highlight="true"]');
    if (highlighted) {
      const idx = Number(highlighted.getAttribute('data-swipe-id'));
      if (Number.isInteger(idx) && idx >= 0) return idx;
    }
    return -1;
  };

  const closePopup = () => {
    const closeBtn = dlg.querySelector('.popup-button-close');
    if (closeBtn instanceof HTMLElement) {
      closeBtn.click();
    } else if (typeof dlg.close === 'function') {
      dlg.close();
    }
  };

  const performJump = async explicitSwipeId => {
    const msg = modCtx.st.getContext().chat?.[mesId];
    if (!msg || !Array.isArray(msg.swipes) || msg.swipes.length === 0) return;

    const targetId = typeof explicitSwipeId === 'number' ? explicitSwipeId : readTargetSwipeId();
    if (!Number.isInteger(targetId) || targetId < 0 || targetId >= msg.swipes.length) {
      toastr.warning(`请输入 1 到 ${msg.swipes.length} 之间的 Swipe 编号`, '全局 Swipe');
      idInput.focus();
      idInput.select();
      return;
    }

    closePopup();
    await switchHistoricalSwipe(modCtx, mesId, targetId, {
      onAfterSwitch: id => refreshMessageSwipeUI(modCtx, id),
      onAfterBranchChange: () => scheduleRefreshAll(modCtx),
    });
  };

  // 注入「切换」按钮（复用原生弹窗按钮风格）
  const goBtn = document.createElement('div');
  goBtn.className = `menu_button result-control ${P}-picker-go`;
  goBtn.setAttribute('role', 'button');
  goBtn.tabIndex = 0;
  goBtn.textContent = '切换';
  goBtn.title = isDependencyMode(modCtx)
    ? '切换到选中的 Swipe（自动收起/恢复对应后续楼层）'
    : '原地切换到选中的 Swipe';
  goBtn.addEventListener('click', e => {
    e.preventDefault();
    e.stopPropagation();
    performJump();
  });
  goBtn.addEventListener('keydown', e => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      e.stopPropagation();
      performJump();
    }
  });
  controls.appendChild(goBtn);

  // 支持在历史层 Swipe Picker 中双击条目直接切换
  const listContainer = dlg.querySelector('.swipe_picker_div');
  if (listContainer) {
    listContainer.addEventListener('dblclick', e => {
      const target = e.target instanceof Element ? e.target : e.target?.parentElement;
      if (!target) return;
      // 避免双击操作按钮（展开/复制/建分支/删除）误触发切换
      if (target.closest('.select_chat_actions, .swipe_picker_expand_label, .swipe_picker_copy, .swipe_picker_branch, .swipe_picker_delete')) {
        return;
      }
      const block = target.closest('.swipe_picker_block');
      if (!block) return;
      const idx = Number(block.getAttribute('data-swipe-id'));
      if (Number.isInteger(idx) && idx >= 0) {
        e.preventDefault();
        e.stopPropagation();
        performJump(idx);
      }
    });
  }

  // 支持在编号输入框按 Enter 直接切换
  idInput.addEventListener('keydown', e => {
    if (e.key === 'Enter') {
      e.preventDefault();
      e.stopPropagation();
      performJump();
    }
  });
}

/**
 * 监听原生 Swipe Picker 弹窗打开并自动增强（搜索过滤 + 历史楼层跳转），返回清理函数。
 */
export function observeHistoricalSwipePicker(modCtx) {
  const scan = root => {
    if (!(root instanceof Element)) return;
    if (root.classList.contains('swipe_picker_popup')) {
      enhanceSwipePickerDialog(root, modCtx);
      return;
    }
    const found = root.querySelectorAll?.('.swipe_picker_popup');
    if (found?.length) {
      for (const dlg of found) {
        enhanceSwipePickerDialog(dlg, modCtx);
      }
    }
  };

  // 若开启模块时弹窗已打开，立即增强
  scan(document.body);

  const observer = new MutationObserver(mutations => {
    for (const m of mutations) {
      for (const node of m.addedNodes) {
        if (node instanceof Element) {
          scan(node);
        }
      }
    }
  });

  observer.observe(document.body, { childList: true, subtree: true });
  return () => observer.disconnect();
}
