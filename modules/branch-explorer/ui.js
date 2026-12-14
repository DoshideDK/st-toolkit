/**
 * 分支搜索器 UI 控制器（Shadow DOM + Vue 3 懒挂载薄适配层）。
 */
import { CSS_PREFIX } from '../../core/meta.js';
import { createLazyShadowController } from '../../shared/vue-host.js';
import BranchExplorerModal from './BranchExplorerModal.vue';

export function createBranchExplorerUI(ctx) {
  let refreshNonce = 0;
  const ctrl = createLazyShadowController(BranchExplorerModal, {
    baseProps: { ctx, refreshNonce },
    mountOptions: {
      id: `${CSS_PREFIX}_be_shadow_host`,
      isolateKeyboard: 'always',
    },
  });

  function open({ focusSearch = true } = {}) {
    ctrl.open({ focusSearchOnOpen: Boolean(focusSearch) });
  }

  function refreshIfOpen() {
    if (!ctrl.isOpen()) return;
    refreshNonce += 1;
    ctrl.updateProps({ refreshNonce });
  }

  return {
    open,
    close: ctrl.close,
    toggle: () => (ctrl.isOpen() ? ctrl.close() : open()),
    refreshIfOpen,
    destroy: ctrl.destroy,
    isOpen: ctrl.isOpen,
  };
}
