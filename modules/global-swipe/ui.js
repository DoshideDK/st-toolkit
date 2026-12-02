/**
 * 全局 Swipe UI 管理：
 * 1. 维护 body 级模式 class 与每个历史 AI 楼层的状态 class、计数文本及 tooltip
 * 2. 展示历史楼层后台生成中指示状态
 * 3. 增强原生 Swipe Picker：让历史楼层也能在弹窗内直接选择/双击/回车原地切换
 */

import { CSS_PREFIX } from '../../core/meta.js';
import {
  canCreateHistoricalSwipe,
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

  // 末层或非历史可滑 AI 楼层：清除模块 class，完全交由 ST 原生与 background-generate 接管
  if (!isHistoricalSwipeableMessage(stCtx, mesId)) {
    el.classList.remove(...MES_CLASSES);
    $mes.find(`.${P}-gen-dot`).remove();
    return;
  }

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
 * 增强原生历史楼层 Swipe Picker 弹窗：
 * 原生 ST 对历史楼层打开 Swipe Picker 时仅作只读预览（不渲染 Go 按钮且双击无效）。
 * 这里检测无原生 .popup-button-ok 的 .swipe_picker_popup，按 #swipe_picker_id_<mesId> 识别历史楼层，
 * 注入「切换」按钮并支持双击/回车直接原地切换，同时完整保留原生预览、复制、删除与建分支功能。
 */
function enhanceHistoricalSwipePickerDialog(dlg, modCtx) {
  if (!(dlg instanceof HTMLElement)) return;
  if (dlg.hasAttribute(PICKER_ENHANCED_ATTR)) return;
  // 已有原生 Go 按钮（即末层）时不做改动
  if (dlg.querySelector('.popup-button-ok')) return;

  const idInput = dlg.querySelector('input[id^="swipe_picker_id_"]');
  if (!(idInput instanceof HTMLInputElement)) return;

  const match = /^swipe_picker_id_(\d+)$/.exec(idInput.id);
  if (!match) return;
  const mesId = Number(match[1]);

  const stCtx = modCtx.st.getContext();
  if (!isHistoricalSwipeableMessage(stCtx, mesId)) return;

  dlg.setAttribute(PICKER_ENHANCED_ATTR, '1');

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
    });
  };

  // 注入「切换」按钮（复用原生弹窗按钮风格）
  const goBtn = document.createElement('div');
  goBtn.className = `menu_button result-control ${P}-picker-go`;
  goBtn.setAttribute('role', 'button');
  goBtn.tabIndex = 0;
  goBtn.textContent = '切换';
  goBtn.title = '原地切换到选中的 Swipe';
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
 * 监听原生 Swipe Picker 弹窗打开并自动增强历史楼层跳转能力，返回清理函数。
 */
export function observeHistoricalSwipePicker(modCtx) {
  const scan = root => {
    if (!(root instanceof Element)) return;
    if (root.classList.contains('swipe_picker_popup')) {
      enhanceHistoricalSwipePickerDialog(root, modCtx);
      return;
    }
    const found = root.querySelectorAll?.('.swipe_picker_popup');
    if (found?.length) {
      for (const dlg of found) {
        enhanceHistoricalSwipePickerDialog(dlg, modCtx);
      }
    }
  };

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
