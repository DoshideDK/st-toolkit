/**
 * 快照管理器 UI 控制器（Shadow DOM + Vue 3 懒挂载薄适配层）。
 */
import { useDebounceFn } from '@vueuse/core';
import { CSS_PREFIX } from '../../core/meta.js';
import { createLazyShadowController } from '../../shared/vue-host.js';
import SnapshotManagerWindow from './SnapshotManagerWindow.vue';

const WARM_GOLD_HOST_VARS = Object.freeze({
  '--stk-surface': '#1c1916',
  '--stk-surface-elevated': '#211d19',
  '--stk-surface-subtle': 'rgba(255, 248, 235, 0.035)',
  '--stk-surface-hover': 'rgba(255, 248, 235, 0.075)',
  '--stk-fg': '#ebe4d8',
  '--stk-fg-muted': '#a69b8a',
  '--stk-fg-dim': '#6e6559',
  '--stk-border': 'rgba(214, 188, 148, 0.20)',
  '--stk-border-soft': 'rgba(214, 188, 148, 0.11)',
  '--stk-border-strong': 'rgba(214, 188, 148, 0.34)',
  '--stk-accent': '#c9a25e',
  '--stk-accent-subtle': 'rgba(201, 162, 94, 0.10)',
  '--stk-accent-soft': 'rgba(201, 162, 94, 0.16)',
  '--stk-accent-strong': 'rgba(201, 162, 94, 0.28)',
  '--stk-accent-border': 'rgba(201, 162, 94, 0.42)',
  '--stk-danger': '#d46a6a',
  '--stk-danger-soft': 'rgba(212, 106, 106, 0.10)',
  '--stk-danger-hover': 'rgba(212, 106, 106, 0.18)',
  '--stk-danger-border': 'rgba(212, 106, 106, 0.42)',
});

export function createSnapshotManagerUI(ctx, { onDataChanged } = {}) {
  let syncWorldbookNonce = 0;
  let syncMetaNonce = 0;

  const ctrl = createLazyShadowController(SnapshotManagerWindow, {
    baseProps: {
      ctx,
      syncWorldbookNonce,
      syncMetaNonce,
      onDataChanged,
    },
    mountOptions: {
      id: `${CSS_PREFIX}_wbm_shadow_host`,
      isolateKeyboard: 'editable',
      hostVars: WARM_GOLD_HOST_VARS,
    },
  });

  const syncWorldbookSummary = useDebounceFn(() => {
    if (!ctrl.isOpen()) return;
    syncWorldbookNonce += 1;
    ctrl.updateProps({ syncWorldbookNonce });
  }, 120);

  const syncMeta = useDebounceFn(() => {
    if (!ctrl.isOpen()) return;
    syncMetaNonce += 1;
    ctrl.updateProps({ syncMetaNonce });
  }, 100);

  return {
    open: () => ctrl.open(),
    close: ctrl.close,
    toggle: () => ctrl.toggle(),
    destroy: ctrl.destroy,
    syncWorldbookSummary,
    syncConnectionProfiles: syncMeta,
    syncCharacters: syncMeta,
  };
}
