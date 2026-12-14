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
        // 典雅书卷暗金主题：同步覆盖宿主与所有子弹窗变量
        hostVars: {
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
        },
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
