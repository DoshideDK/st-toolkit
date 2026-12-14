/**
 * 快照管理器 UI 控制器（Shadow DOM + Vue 3 懒挂载薄适配层）。
 */
import { useDebounceFn } from '@vueuse/core';
import { CSS_PREFIX } from '../../core/meta.js';
import { mountShadowApp } from '../../shared/vue-host.js';
import SnapshotManagerWindow from './SnapshotManagerWindow.vue';

export function createSnapshotManagerUI(ctx, { onDataChanged } = {}) {
  let hostHandle = null;
  let opened = false;
  let openNonce = 0;
  let syncWorldbookNonce = 0;
  let syncMetaNonce = 0;

  function ensureMounted() {
    if (hostHandle) return;
    hostHandle = mountShadowApp(
      SnapshotManagerWindow,
      {
        ctx,
        open: false,
        openNonce: 0,
        syncWorldbookNonce: 0,
        syncMetaNonce: 0,
        onDataChanged,
        onClose: () => close(),
      },
      {
        id: `${CSS_PREFIX}_wbm_shadow_host`,
        isolateKeyboard: 'editable',
      },
    );
  }

  function open() {
    ensureMounted();
    opened = true;
    openNonce += 1;
    hostHandle.updateProps({ open: true, openNonce });
  }

  function close() {
    if (!opened) return;
    opened = false;
    hostHandle?.updateProps({ open: false });
  }

  function toggle() {
    if (opened) close();
    else open();
  }

  const syncWorldbookSummary = useDebounceFn(() => {
    if (!opened || !hostHandle) return;
    syncWorldbookNonce += 1;
    hostHandle.updateProps({ syncWorldbookNonce });
  }, 120);

  const syncMeta = useDebounceFn(() => {
    if (!opened || !hostHandle) return;
    syncMetaNonce += 1;
    hostHandle.updateProps({ syncMetaNonce });
  }, 100);

  function destroy() {
    opened = false;
    hostHandle?.unmount();
    hostHandle = null;
  }

  return {
    open,
    close,
    toggle,
    destroy,
    syncWorldbookSummary,
    syncConnectionProfiles: syncMeta,
    syncCharacters: syncMeta,
  };
}
