/**
 * 分支搜索器 UI 控制器（Shadow DOM + Vue 3 懒挂载薄适配层）。
 */
import { CSS_PREFIX } from '../../core/meta.js';
import { mountShadowApp } from '../../shared/vue-host.js';
import BranchExplorerModal from './BranchExplorerModal.vue';

export function createBranchExplorerUI(ctx) {
  let hostHandle = null;
  let isOpen = false;
  let openNonce = 0;
  let refreshNonce = 0;

  function open({ focusSearch = true } = {}) {
    isOpen = true;
    openNonce += 1;
    const nextProps = {
      open: true,
      openNonce,
      focusSearchOnOpen: Boolean(focusSearch),
    };
    if (!hostHandle) {
      hostHandle = mountShadowApp(
        BranchExplorerModal,
        {
          ctx,
          ...nextProps,
          refreshNonce,
          onClose: () => close(),
        },
        {
          id: `${CSS_PREFIX}_be_shadow_host`,
          isolateKeyboard: 'always',
        },
      );
      return;
    }
    hostHandle.updateProps(nextProps);
  }

  function close() {
    if (!isOpen) return;
    isOpen = false;
    hostHandle?.updateProps({ open: false });
  }

  function toggle() {
    if (isOpen) close();
    else open();
  }

  function refreshIfOpen() {
    if (!isOpen) return;
    refreshNonce += 1;
    hostHandle?.updateProps({ refreshNonce });
  }

  function destroy() {
    isOpen = false;
    hostHandle?.unmount();
    hostHandle = null;
  }

  return {
    open,
    close,
    toggle,
    refreshIfOpen,
    destroy,
    isOpen: () => isOpen,
  };
}
