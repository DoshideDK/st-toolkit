import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { defineComponent, h, inject, nextTick, onMounted } from 'vue';
import { mountShadowApp, PORTAL_TARGET_KEY } from '../shared/vue-host.js';
import { getDeepActiveElement, isInputElementFocused } from '../shared/utils.js';
import { hasActiveModal, shouldBlockHostInteraction } from '../shared/overlay-guard.js';
import StkDialog from '../shared/ui/StkDialog.vue';
import BranchExplorerModal from '../modules/branch-explorer/BranchExplorerModal.vue';
import { createBranchExplorerUI } from '../modules/branch-explorer/ui.js';
import SnapshotManagerWindow from '../modules/snapshot-manager/SnapshotManagerWindow.vue';
import { createSnapshotManagerUI } from '../modules/snapshot-manager/ui.js';
import StkSelect from '../shared/ui/StkSelect.vue';
import StkSettingsPanel from '../shared/ui/StkSettingsPanel.vue';
import { registry } from '../core/registry.js';
import { mountSettingsUI } from '../core/ui.js';
import { mountModuleEntries } from '../shared/entry-slots.js';
import BackgroundPanel from '../modules/background-generate/BackgroundPanel.vue';
import QueueBar from '../modules/message-queue/QueueBar.vue';
import { createFloatingCapsule } from '../shared/floating-capsule.js';

function setupBrowserStubs() {
  globalThis.toastr = {
    success: vi.fn(),
    info: vi.fn(),
    warning: vi.fn(),
    error: vi.fn(),
  };
  if (!window.ResizeObserver) {
    window.ResizeObserver = class {
      observe() {}
      unobserve() {}
      disconnect() {}
    };
  }
  if (!Element.prototype.scrollIntoView) {
    Element.prototype.scrollIntoView = vi.fn();
  }
  if (!globalThis.CSS) {
    globalThis.CSS = { escape: s => String(s) };
  }
}

async function flushTicks(n = 4) {
  for (let i = 0; i < n; i += 1) await nextTick();
}

beforeEach(() => {
  setupBrowserStubs();
  document.body.innerHTML = '';
});

afterEach(() => {
  document.body.innerHTML = '';
  vi.restoreAllMocks();
});

describe('shared/vue-host mountShadowApp', () => {
  it('挂载到 Shadow DOM、提供内部 portalTarget、拦截编辑态按键并彻底卸载', async () => {
    let receivedPortal = null;
    const TestComp = defineComponent({
      props: { label: String },
      setup(props) {
        receivedPortal = inject(PORTAL_TARGET_KEY);
        return () =>
          h('div', [
            h('span', { class: 'test-label' }, props.label),
            h('input', { class: 'test-input', type: 'text' }),
          ]);
      },
    });

    const handle = mountShadowApp(
      TestComp,
      { label: '初始' },
      { id: 'test_shadow_host', injectCss: false, isolateKeyboard: 'editable' },
    );

    expect(document.getElementById('test_shadow_host')).toBeTruthy();
    expect(receivedPortal).toBe(handle.portalRoot);
    expect(handle.shadowRoot.contains(receivedPortal)).toBe(true);
    expect(handle.shadowRoot.querySelector('.test-label')?.textContent).toBe('初始');

    handle.updateProps({ label: '已更新' });
    await nextTick();
    expect(handle.shadowRoot.querySelector('.test-label')?.textContent).toBe('已更新');

    const outerKeyListener = vi.fn();
    document.body.addEventListener('keydown', outerKeyListener);
    const input = handle.shadowRoot.querySelector('.test-input');
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, composed: true }));
    expect(outerKeyListener).not.toHaveBeenCalled();
    document.body.removeEventListener('keydown', outerKeyListener);

    handle.unmount();
    expect(document.getElementById('test_shadow_host')).toBeNull();
  });

  it('挂载 Vue 之前同步注入样式，零异步 <link> 避免首帧 FOUC', () => {
    let styleReadyAtMount = false;
    let hasAsyncLink = false;
    const TestComp = defineComponent({
      setup() {
        onMounted(() => {
          const root = document.getElementById('fouc_test_host')?.shadowRoot;
          hasAsyncLink = Boolean(root?.querySelector('link[rel="stylesheet"]'));
          const adopted = Array.isArray(root?.adoptedStyleSheets) && root.adoptedStyleSheets.length > 0;
          const inlineStyle = Boolean(root?.querySelector('style')?.textContent?.includes('--stk-surface'));
          styleReadyAtMount = adopted || inlineStyle;
        });
        return () => h('div', 'ok');
      },
    });

    const handle = mountShadowApp(
      TestComp,
      {},
      { id: 'fouc_test_host', injectCss: true, cssText: ':host{--stk-surface:#111}' },
    );

    expect(hasAsyncLink).toBe(false);
    expect(styleReadyAtMount).toBe(true);
    handle.unmount();
  });

  it('使用 shallowReactive 托管 props，不会深代理带私有字段的类实例', async () => {
    class PrivateStore {
      #items;
      constructor(items) {
        this.#items = items;
      }
      #count() {
        return this.#items.length;
      }
      summary() {
        return `${this.#count()}:${this.#items.join(',')}`;
      }
    }

    const TestComp = defineComponent({
      props: { store: Object },
      setup(props) {
        return () => h('div', { class: 'private-summary' }, props.store.summary());
      },
    });

    const handle = mountShadowApp(
      TestComp,
      { store: new PrivateStore(['a', 'b']) },
      { id: 'private_field_test_host', injectCss: false },
    );

    expect(handle.shadowRoot.querySelector('.private-summary')?.textContent).toBe('2:a,b');

    handle.updateProps({ store: new PrivateStore(['x', 'y', 'z']) });
    await nextTick();
    expect(handle.shadowRoot.querySelector('.private-summary')?.textContent).toBe('3:x,y,z');

    handle.unmount();
  });
});

describe('BranchExplorerModal (Vue 3 + Reka UI + TanStack Virtual)', () => {
  function createMockCtx() {
    const chat = [
      { is_user: false, name: 'AI', mes: '欢迎来到冒险世界，这是第一条开场白。', swipes: ['欢迎来到冒险世界，这是第一条开场白。'], swipe_id: 0 },
      { is_user: true, name: 'User', mes: '我想去森林深处探索宝藏。' },
      {
        is_user: false,
        name: 'AI',
        mes: '你走进森林深处，发现了一块发光的蓝宝石。',
        swipes: [
          '你走进森林深处，发现了一块发光的蓝宝石。',
          '你走进森林深处，遇到了一只神秘的白鹿。',
        ],
        swipe_id: 0,
      },
    ];
    return {
      settings: { includeReasoning: false },
      saveSettings: vi.fn(),
      getService: vi.fn(() => null),
      st: {
        getContext: () => ({
          chat,
          characterId: 0,
          groupId: null,
          characters: [{ name: 'TestChar', chat: 'chat-main', avatar: 'char.png' }],
        }),
        getCurrentChatFileName: () => 'chat-main',
      },
    };
  }

  it('能正常打开、渲染统计与全文搜索命中并支持切树视图与预览', async () => {
    const ctx = createMockCtx();
    const handle = mountShadowApp(
      BranchExplorerModal,
      { ctx, open: true, openNonce: 1, focusSearchOnOpen: false, refreshNonce: 0, onClose: vi.fn() },
      { injectCss: false, isolateKeyboard: 'always' },
    );

    await nextTick();
    await nextTick();

    const text = handle.shadowRoot.textContent || '';
    expect(text).toContain('分支搜索器');
    expect(text).toContain('主线 3 层');
    expect(text).toContain('分叉点 1');

    // 搜索关键词命中非主线 Swipe
    const input = handle.shadowRoot.querySelector('input[type="text"]');
    expect(input).toBeTruthy();
    input.value = '白鹿';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    await new Promise(r => setTimeout(r, 140));
    await nextTick();

    const afterSearch = handle.shadowRoot.textContent || '';
    expect(afterSearch).toContain('命中 1 条 Swipe');
    expect(afterSearch).toContain('神秘的白鹿');

    // 点击谷歌风格快捷标签自动键入语法并支持互斥替换
    const quickButtons = Array.from(handle.shadowRoot.querySelectorAll('button'));
    const fromUserBtn = quickButtons.find(b => b.textContent?.trim() === '我发送的');
    const fromAssistantBtn = quickButtons.find(b => b.textContent?.trim() === '助手回复');
    expect(fromUserBtn).toBeTruthy();
    expect(fromAssistantBtn).toBeTruthy();
    fromUserBtn.click();
    await nextTick();
    expect(input.value).toContain('from:user');

    fromAssistantBtn.click();
    await nextTick();
    expect(input.value).not.toContain('from:user');
    expect(input.value).toContain('from:assistant');

    // 清空后测试同时间线跨层检索与预览区关联上文展示（#1 User「宝藏」 + #2 AI Swipe 2「白鹿」）
    input.value = '白鹿 宝藏';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    await new Promise(r => setTimeout(r, 140));
    await nextTick();
    const afterTimeline = handle.shadowRoot.textContent || '';
    expect(afterTimeline).toContain('命中 1 条 Swipe');
    expect(afterTimeline).toContain('跨层 1');
    expect(afterTimeline).toContain('同时间线关联上文 · 跨 1 层');

    // 验证「更多节点操作」三点菜单在 Shadow DOM 中：等待 DismissableLayer 挂载完成后，再次点击触发按钮能够正常收起
    const moreBtn = handle.shadowRoot.querySelector('button[title="更多节点操作"]');
    expect(moreBtn).toBeTruthy();
    moreBtn.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, composed: true, button: 0 }));
    moreBtn.click();
    await new Promise(r => setTimeout(r, 20));
    await nextTick();
    expect(moreBtn.getAttribute('data-state')).toBe('open');
    expect(handle.shadowRoot.textContent).toContain('独立为新聊天');

    moreBtn.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, composed: true, button: 0 }));
    moreBtn.click();
    await new Promise(r => setTimeout(r, 20));
    await nextTick();
    expect(moreBtn.getAttribute('data-state')).toBe('closed');
    expect(handle.shadowRoot.textContent).not.toContain('独立为新聊天');

    // 验证排序下拉选择器默认存在、再次点击可关闭、且可切换排序并持久化
    const sortTrigger = Array.from(handle.shadowRoot.querySelectorAll('button')).find(b =>
      b.textContent?.includes('相关优先'),
    );
    expect(sortTrigger).toBeTruthy();
    sortTrigger.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, composed: true, button: 0 }));
    sortTrigger.click();
    await new Promise(r => setTimeout(r, 20));
    await nextTick();
    expect(handle.shadowRoot.querySelectorAll('button[role="option"]').length).toBeGreaterThan(0);

    sortTrigger.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, composed: true, button: 0 }));
    sortTrigger.click();
    await new Promise(r => setTimeout(r, 20));
    await nextTick();
    expect(handle.shadowRoot.querySelectorAll('button[role="option"]').length).toBe(0);

    sortTrigger.click();
    await nextTick();
    const newestOpt = Array.from(handle.shadowRoot.querySelectorAll('button[role="option"]')).find(b =>
      b.textContent?.includes('最新优先'),
    );
    expect(newestOpt).toBeTruthy();
    newestOpt.click();
    await nextTick();
    expect(ctx.settings.sortBy).toBe('newest');

    // 切换到分支树视图
    const buttons = Array.from(handle.shadowRoot.querySelectorAll('button'));
    const treeBtn = buttons.find(b => b.textContent?.includes('分支树'));
    expect(treeBtn).toBeTruthy();
    treeBtn.click();
    await nextTick();
    expect(handle.shadowRoot.textContent).toContain('全部展开');

    // 验证 modal=false 不会对宿主页面元素写入 aria-hidden 或锁死 body 滚动
    expect(document.body.style.overflow).not.toBe('hidden');
    expect(document.body.getAttribute('aria-hidden')).toBeNull();

    handle.unmount();
  });

  it('大聊天首次打开不会触发重排卡死，且对宿主 DOM 零 aria-hidden 侵入', async () => {
    const fakeHostSibling = document.createElement('div');
    fakeHostSibling.id = 'sheld';
    document.body.appendChild(fakeHostSibling);

    const bigChat = Array.from({ length: 1200 }, (_, i) => ({
      is_user: i % 2 === 1,
      name: i % 2 === 1 ? 'User' : 'AI',
      mes: `第 ${i} 层长消息内容 `.repeat(30),
      swipes: i % 10 === 0 ? [`第 ${i} 层版本 A`, `第 ${i} 层版本 B`] : undefined,
      swipe_id: i % 10 === 0 ? 0 : undefined,
    }));

    const ctx = {
      settings: { includeReasoning: false },
      saveSettings: vi.fn(),
      getService: vi.fn(() => null),
      st: {
        getContext: () => ({
          chat: bigChat,
          characterId: 0,
          groupId: null,
          characters: [{ name: 'BigChar', chat: 'big-chat', avatar: 'char.png' }],
        }),
        getCurrentChatFileName: () => 'big-chat',
      },
    };

    const t0 = performance.now();
    const handle = mountShadowApp(
      BranchExplorerModal,
      { ctx, open: true, openNonce: 1, focusSearchOnOpen: false, refreshNonce: 0, onClose: vi.fn() },
      { injectCss: false, isolateKeyboard: 'always' },
    );
    await flushTicks(4);
    const elapsed = performance.now() - t0;

    expect(elapsed).toBeLessThan(2000);
    expect(fakeHostSibling.getAttribute('aria-hidden')).toBeNull();
    expect(handle.shadowRoot.textContent).toContain('主线 1200 层');

    handle.unmount();
    fakeHostSibling.remove();
  });

  it('虚拟列表切换选中重渲染时不会反复触发 ResizeObserver.observe 死循环', async () => {
    let observeCalls = 0;
    const PrevRO = window.ResizeObserver;
    window.ResizeObserver = class CountingResizeObserver {
      constructor(cb) {
        this.cb = cb;
      }
      observe() {
        observeCalls += 1;
      }
      unobserve() {}
      disconnect() {}
    };
    const origRect = Element.prototype.getBoundingClientRect;
    const origClientHeight = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'clientHeight');
    const origClientWidth = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'clientWidth');
    const origOffsetHeight = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetHeight');
    Object.defineProperty(HTMLElement.prototype, 'clientHeight', {
      configurable: true,
      get() {
        return this.classList?.contains('overflow-y-auto') ? 520 : 84;
      },
    });
    Object.defineProperty(HTMLElement.prototype, 'clientWidth', {
      configurable: true,
      get() {
        return 420;
      },
    });
    Object.defineProperty(HTMLElement.prototype, 'offsetHeight', {
      configurable: true,
      get() {
        return this.classList?.contains('overflow-y-auto') ? 520 : 84;
      },
    });
    Element.prototype.getBoundingClientRect = function () {
      const h = this.classList?.contains('overflow-y-auto') ? 520 : 84;
      return { width: 420, height: h, top: 0, left: 0, right: 420, bottom: h, x: 0, y: 0, toJSON() {} };
    };

    try {
      const chat = Array.from({ length: 120 }, (_, i) => ({
        is_user: i % 2 === 1,
        name: i % 2 === 1 ? 'User' : 'AI',
        mes: `测试楼层 ${i} 内容`,
      }));
      const ctx = {
        settings: { includeReasoning: false },
        saveSettings: vi.fn(),
        getService: vi.fn(() => null),
        st: {
          getContext: () => ({
            chat,
            characterId: 0,
            groupId: null,
            characters: [{ name: 'Char', chat: 'c1', avatar: 'c1.png' }],
          }),
          getCurrentChatFileName: () => 'c1',
        },
      };

      const handle = mountShadowApp(
        BranchExplorerModal,
        { ctx, open: true, openNonce: 1, focusSearchOnOpen: false, refreshNonce: 0, onClose: vi.fn() },
        { injectCss: false, isolateKeyboard: 'always' },
      );
      await flushTicks(4);

      const cards = Array.from(handle.shadowRoot.querySelectorAll('[data-entry-id]'));
      expect(cards.length).toBeGreaterThan(2);
      expect(cards.length).toBeLessThan(25);
      const callsAfterOpen = observeCalls;

      // 连续切换选中不同条目触发重渲染，已挂载行不应重复向 ResizeObserver 注册
      cards[0].click();
      await flushTicks(2);
      cards[1].click();
      await flushTicks(2);
      cards[2].click();
      await flushTicks(2);

      expect(observeCalls).toBe(callsAfterOpen);
      handle.unmount();
    } finally {
      window.ResizeObserver = PrevRO;
      Element.prototype.getBoundingClientRect = origRect;
      if (origClientHeight) Object.defineProperty(HTMLElement.prototype, 'clientHeight', origClientHeight);
      if (origClientWidth) Object.defineProperty(HTMLElement.prototype, 'clientWidth', origClientWidth);
      if (origOffsetHeight) Object.defineProperty(HTMLElement.prototype, 'offsetHeight', origOffsetHeight);
    }
  });

  it('控制器 open/close/open/destroy 生命周期首拍即渲染且清理彻底', async () => {
    const ctx = createMockCtx();
    const ui = createBranchExplorerUI(ctx);

    ui.open({ focusSearch: false });
    await nextTick();
    expect(ui.isOpen()).toBe(true);
    const host = document.getElementById('stk_be_shadow_host');
    expect(host).toBeTruthy();
    expect(host.shadowRoot.textContent).toContain('分支搜索器');
    expect(host.shadowRoot.textContent).toContain('主线 3 层');

    ui.close();
    await nextTick();
    expect(ui.isOpen()).toBe(false);
    expect(host.shadowRoot.textContent).not.toContain('主线 3 层');

    ui.open({ focusSearch: false });
    await nextTick();
    expect(ui.isOpen()).toBe(true);
    expect(host.shadowRoot.textContent).toContain('主线 3 层');

    ui.destroy();
    expect(document.getElementById('stk_be_shadow_host')).toBeNull();
  });
});

describe('SnapshotManagerWindow (Vue 3 + Reka UI + SortableJS)', () => {
  it('能渲染三类标签页、保存与删除全局世界书预设并回调持久化', async () => {
    const saveSettings = vi.fn();
    const onDataChanged = vi.fn();
    globalThis.SillyTavern = {
      getContext: () => ({
        characters: [{ name: 'Alice', avatar: 'alice.png' }],
        characterId: 0,
        groupId: null,
        extensionSettings: {},
      }),
    };

    const ctx = {
      settings: {
        activeTab: 'worldbooks',
        worldbookPresets: [
          { id: 'wbp_1', name: '主线世界书', global: ['BookA'], entryStates: {}, recordEntries: false },
        ],
        connectionSnapshots: [],
        characterSnapshots: [],
      },
      saveSettings,
      st: {
        getContext: () => globalThis.SillyTavern.getContext(),
      },
    };

    const handle = mountShadowApp(
      SnapshotManagerWindow,
      { ctx, open: true, openNonce: 1, syncWorldbookNonce: 0, syncMetaNonce: 0, onDataChanged, onClose: vi.fn() },
      { injectCss: false, isolateKeyboard: 'editable' },
    );

    await nextTick();
    await nextTick();

    const content = handle.shadowRoot.textContent || '';
    expect(content).toContain('快照管理器');
    expect(content).toContain('主线世界书');
    expect(content).toContain('全局 1 本');

    // 切换到角色快照标签页
    const tabs = Array.from(handle.shadowRoot.querySelectorAll('[role="tab"]'));
    expect(tabs.length).toBe(3);
    const charTab = tabs.find(t => t.textContent?.includes('角色快照'));
    charTab.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0 }));
    await flushTicks(4);
    expect(handle.shadowRoot.textContent).toContain('暂无角色快照');
    expect(saveSettings).toHaveBeenCalled();

    // 切回全局世界书标签页，验证复制、导出不会在 Vue Proxy 上抛 DataCloneError，再验证删除
    const wbTab = tabs.find(t => t.textContent?.includes('全局世界书'));
    wbTab.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0 }));
    await flushTicks(4);

    // 1. 复制预设（之前对 reactive Proxy 调用 structuredClone 会炸 DataCloneError）
    const duplicateBtn = handle.shadowRoot.querySelector('button[title="复制"]');
    expect(duplicateBtn).toBeTruthy();
    duplicateBtn.click();
    await flushTicks(4);
    const confirmDupBtn = Array.from(handle.shadowRoot.querySelectorAll('button')).find(
      b => b.textContent?.trim() === '复制',
    );
    expect(confirmDupBtn).toBeTruthy();
    confirmDupBtn.click();
    await flushTicks(4);
    expect(ctx.settings.worldbookPresets.length).toBe(2);
    expect(ctx.settings.worldbookPresets[1].name).toBe('主线世界书 副本');
    expect(() => structuredClone(ctx.settings.worldbookPresets)).not.toThrow();

    // 2. 导出备份（之前 buildBackupPayload 对 reactive 数组调用 structuredClone 会炸）
    const origCreateObjectURL = URL.createObjectURL;
    const origRevokeObjectURL = URL.revokeObjectURL;
    URL.createObjectURL = vi.fn(() => 'blob:mock-backup');
    URL.revokeObjectURL = vi.fn();
    try {
      const exportBtn = handle.shadowRoot.querySelector('button[title="把全部预设导出为备份文件"]');
      expect(exportBtn).toBeTruthy();
      exportBtn.click();
      await flushTicks(2);
      expect(globalThis.toastr.error).not.toHaveBeenCalled();
      expect(globalThis.toastr.success).toHaveBeenCalled();
    } finally {
      URL.createObjectURL = origCreateObjectURL;
      URL.revokeObjectURL = origRevokeObjectURL;
    }

    // 3. 删除两条至空再确认清空
    for (let i = 0; i < 2; i += 1) {
      const deleteBtn = handle.shadowRoot.querySelector('button[title="删除"]');
      expect(deleteBtn).toBeTruthy();
      deleteBtn.click();
      await flushTicks(4);
      const confirmDeleteBtn = Array.from(handle.shadowRoot.querySelectorAll('button')).find(
        b => b.textContent?.trim() === '删除',
      );
      expect(confirmDeleteBtn).toBeTruthy();
      confirmDeleteBtn.click();
      await flushTicks(4);
    }
    expect(ctx.settings.worldbookPresets.length).toBe(0);
    expect(onDataChanged).toHaveBeenCalled();

    handle.unmount();
    delete globalThis.SillyTavern;
  });

  it('控制器注入暗金色板变量并支持 open/close/open/destroy 完整生命周期', async () => {
    globalThis.SillyTavern = {
      getContext: () => ({
        characters: [{ name: 'Alice', avatar: 'alice.png' }],
        characterId: 0,
        groupId: null,
        extensionSettings: {},
      }),
    };
    const ctx = {
      settings: {
        activeTab: 'worldbooks',
        worldbookPresets: [],
        connectionSnapshots: [],
        characterSnapshots: [],
      },
      saveSettings: vi.fn(),
      st: { getContext: () => globalThis.SillyTavern.getContext() },
    };

    const ui = createSnapshotManagerUI(ctx);
    ui.open();
    await nextTick();

    const host = document.getElementById('stk_wbm_shadow_host');
    expect(host).toBeTruthy();
    expect(host.style.getPropertyValue('--stk-accent')).toBe('#c9a25e');
    expect(host.shadowRoot.textContent).toContain('快照管理器');

    ui.close();
    await nextTick();
    expect(host.shadowRoot.textContent).not.toContain('快照管理器');

    ui.open();
    await nextTick();
    expect(host.shadowRoot.textContent).toContain('快照管理器');

    ui.destroy();
    expect(document.getElementById('stk_wbm_shadow_host')).toBeNull();
    delete globalThis.SillyTavern;
  });
});

describe('Vue + Shadow DOM 静态回归门禁', () => {
  const repoRoot = process.cwd();
  const collectVueFiles = () => {
    const out = [];
    const walk = dir => {
      if (!fs.existsSync(dir)) return;
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (entry.name.endsWith('.vue')) out.push(full);
      }
    };
    walk(path.join(repoRoot, 'shared'));
    walk(path.join(repoRoot, 'modules'));
    return out;
  };

  it('Vue 组件与 uno.config.mjs 不得对 CSS 变量主题色使用 /alpha 后缀', async () => {
    const { default: unoConfig } = await import('../uno.config.mjs');
    const cssVarColors = Object.entries(unoConfig?.theme?.colors || {})
      .filter(([, val]) => typeof val === 'string' && val.includes('var(--'))
      .map(([name]) => name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
    expect(cssVarColors.length).toBeGreaterThan(0);

    const filesToScan = [path.join(repoRoot, 'uno.config.mjs'), ...collectVueFiles()];
    const forbiddenRe = new RegExp(`\\b(?:bg|border|text)-(?:${cssVarColors.join('|')})\\/\\d+\\b`, 'g');
    const violations = [];
    for (const file of filesToScan) {
      const matches = fs.readFileSync(file, 'utf8').match(forbiddenRe);
      if (matches) {
        for (const m of matches) violations.push(`${path.relative(repoRoot, file)}: ${m}`);
      }
    }
    expect(violations).toEqual([]);
  });

  it('Reka UI 弹层根组件须声明 :modal="false"、禁用阻塞性 SelectRoot 与原生 <select>，且虚拟列表不得使用内联 :ref', () => {
    const violations = [];
    for (const file of collectVueFiles()) {
      const rel = path.relative(repoRoot, file);
      const content = fs.readFileSync(file, 'utf8');
      for (const m of content.matchAll(/<(DialogRoot|DropdownMenuRoot|PopoverRoot)\b[^>]*>/g)) {
        if (!/:modal\s*=\s*"false"/.test(m[0])) {
          violations.push(`${rel}: ${m[1]} 缺少 :modal="false"`);
        }
      }
      if (/<SelectRoot\b/.test(content)) {
        violations.push(`${rel}: 禁止使用阻塞性 Reka SelectRoot，请统一使用 StkSelect`);
      }
      if (/:ref\s*=\s*"[^"]*measureElement/.test(content)) {
        violations.push(`${rel}: 禁止对 measureElement 使用内联 :ref`);
      }
      if (/\bstructuredClone\s*\(/.test(content)) {
        violations.push(`${rel}: Vue 组件内禁止直接调用 structuredClone，请改用 shared/utils.js 的 clonePlainData`);
      }
      if (/\b(?:h-screen|max-h-screen|100vh)\b/.test(content)) {
        violations.push(`${rel}: 禁止使用 h-screen / 100vh，请改用 100dvh 或 StkDialog :fullscreen 适配 iOS Safari`);
      }
    }
    const scanJsDirs = ['core', 'shared', 'modules'];
    const walkJs = dir => {
      if (!fs.existsSync(dir)) return;
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walkJs(full);
        else if (entry.name.endsWith('.js') || entry.name.endsWith('.vue')) {
          const text = fs.readFileSync(full, 'utf8');
          if (/<select[\s>]/i.test(text)) {
            violations.push(`${path.relative(repoRoot, full)}: 禁止在业务/UI 代码中使用原生 <select>`);
          }
        }
      }
    };
    for (const d of scanJsDirs) walkJs(path.join(repoRoot, d));

    const shadowBase = fs.readFileSync(path.join(repoRoot, 'shared/shadow-base.css'), 'utf8');
    if (/\ball\s*:\s*initial\b/.test(shadowBase)) {
      violations.push('shared/shadow-base.css: 禁止使用 all: initial 切断 --SmartTheme* 继承');
    }
    const universalResetMatch = shadowBase.match(/\*,\s*\*::before,\s*\*::after\s*\{([^}]*)\}/);
    const universalResetBody = universalResetMatch?.[1] || '';
    const hasBorderReset =
      /\bborder\s*:\s*0\s+solid\b/.test(universalResetBody) ||
      (/\bborder-width\s*:\s*0\b/.test(universalResetBody) && /\bborder-style\s*:\s*solid\b/.test(universalResetBody));
    if (!hasBorderReset) {
      violations.push('shared/shadow-base.css: 通用复位须声明 border-width: 0 与 border-style: solid，避免 UnoCSS 边框工具类隐形');
    }
    const buttonResetMatch = shadowBase.match(/(?:^|\n)button\s*\{([^}]*)\}/);
    if (buttonResetMatch && /\bborder(?:-style)?\s*:\s*none\b/.test(buttonResetMatch[1])) {
      violations.push('shared/shadow-base.css: button 复位禁止写 border: none，以免覆盖 border-style: solid');
    }
    const vueHost = fs.readFileSync(path.join(repoRoot, 'shared/vue-host.js'), 'utf8');
    const baseImportIdx = vueHost.indexOf("import './shadow-base.css'");
    const unoImportIdx = vueHost.indexOf("import 'virtual:uno.css'");
    if (baseImportIdx === -1 || unoImportIdx === -1 || baseImportIdx > unoImportIdx) {
      violations.push('shared/vue-host.js: 须在 virtual:uno.css 之前导入 ./shadow-base.css');
    }
    const bgState = fs.readFileSync(path.join(repoRoot, 'modules/background-generate/state.js'), 'utf8');
    if (!bgState.includes('dataset.bgGenerating')) {
      violations.push('modules/background-generate/state.js: 须同步 document.body.dataset.bgGenerating 以驱动宿主发送/停止/排队按钮 CSS');
    }
    expect(violations).toEqual([]);
  });
});

describe('声明式设置引擎与非阻塞 StkSelect / Entry Slots', () => {
  it('StkSelect 支持空字符串值、搜索过滤、自定义输入且不触发 aria-hidden 侵入', async () => {
    const hostSibling = document.createElement('div');
    hostSibling.id = 'sheld';
    document.body.appendChild(hostSibling);

    const inlineWrap = document.createElement('div');
    document.body.appendChild(inlineWrap);

    let selected = '';
    const onOpen = vi.fn();
    const handle = mountShadowApp(
      StkSelect,
      {
        modelValue: selected,
        emptyLabel: '跟随当前预设',
        searchable: true,
        allowCustom: true,
        options: [
          { value: 'claude-3-7', label: 'Claude 3.7 Sonnet' },
          { value: 'deepseek-chat', label: 'DeepSeek Chat' },
        ],
        'onUpdate:modelValue': v => {
          selected = v;
          handle.updateProps({ modelValue: v });
        },
        onOpen,
      },
      { target: inlineWrap, injectCss: false, bodyPortal: true, isolateKeyboard: 'editable' },
    );

    await nextTick();
    expect(handle.shadowRoot.textContent).toContain('跟随当前预设');
    expect(handle.portalHost?.parentElement).toBe(document.body);

    // 点击展开下拉，不触发 aria-hidden 或 body 滚动锁定
    handle.shadowRoot.querySelector('button').click();
    await new Promise(r => setTimeout(r, 30));
    await flushTicks(4);
    expect(onOpen).toHaveBeenCalledTimes(1);
    expect(hostSibling.getAttribute('aria-hidden')).toBeNull();
    expect(document.body.style.overflow).not.toBe('hidden');
    expect(handle.portalRoot.textContent).toContain('Claude 3.7 Sonnet');
    expect(handle.portalRoot.textContent).toContain('DeepSeek Chat');

    // 搜索过滤 + 自定义值选择
    const searchInput = handle.portalRoot.querySelector('input[type="text"]');
    expect(searchInput).toBeTruthy();
    searchInput.value = 'my-custom-model';
    searchInput.dispatchEvent(new Event('input', { bubbles: true }));
    await flushTicks(2);
    expect(handle.portalRoot.textContent).toContain('使用「my-custom-model」');

    // 编辑态按键隔离同样作用于 bodyPortal 内的搜索框
    const outerKey = vi.fn();
    document.body.addEventListener('keydown', outerKey);
    searchInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'a', bubbles: true, composed: true }));
    expect(outerKey).not.toHaveBeenCalled();
    document.body.removeEventListener('keydown', outerKey);

    const customBtn = Array.from(handle.portalRoot.querySelectorAll('[role="option"]')).find(b =>
      b.textContent?.includes('my-custom-model'),
    );
    customBtn.click();
    await flushTicks(2);
    expect(selected).toBe('my-custom-model');

    handle.unmount();
    expect(handle.portalHost.parentElement).toBeNull();
    hostSibling.remove();
    inlineWrap.remove();
  });

  it('StkSettingsPanel 渲染声明式字段、读写嵌套路径、条件显隐并自动同步 entries', async () => {
    const saveSettings = vi.fn();
    const syncEntries = vi.fn();
    const onExpand = vi.fn();
    const settings = {
      enabled: true,
      flag: false,
      mode: 'a',
      nested: { enabled: false, name: 'init' },
    };

    const fakeMod = {
      id: 'demo_mod',
      name: '示例模块',
      description: '用于验证声明式设置引擎',
      enabled: true,
      active: true,
      hasSettingsUI: true,
      settings,
      def: {
        id: 'demo_mod',
        settingsSchema: () => ({
          onExpand,
          items: [
            { type: 'switch', key: 'flag', title: '启用开关' },
            {
              type: 'segmented',
              key: 'mode',
              label: '模式',
              options: [
                { value: 'a', label: '模式 A' },
                { value: 'b', label: '模式 B' },
              ],
            },
            { type: 'switch', key: 'nested.enabled', title: '展开高级盒' },
            {
              type: 'box',
              visible: s => Boolean(s.nested?.enabled),
              items: [{ type: 'text', key: 'nested.name', label: '嵌套名称' }],
            },
          ],
        }),
      },
    };

    const fakeRegistry = {
      list: () => [fakeMod],
      toggle: vi.fn((_id, next) => {
        fakeMod.enabled = next;
      }),
      syncEntries,
      getReadonlyContext: () => ({ id: 'demo_mod', settings, saveSettings }),
    };

    const target = document.createElement('div');
    document.body.appendChild(target);
    const handle = mountShadowApp(
      StkSettingsPanel,
      { registry: fakeRegistry },
      { target, injectCss: false, bodyPortal: true },
    );

    await flushTicks(2);
    expect(handle.shadowRoot.textContent).toContain('示例模块');
    expect(handle.shadowRoot.textContent).toContain('已启用 1 / 1');
    // 折叠态未展开，onExpand 尚未调用
    expect(onExpand).not.toHaveBeenCalled();

    // 点击模块头部展开设置区
    const head = handle.shadowRoot.querySelector('[data-module-id="demo_mod"] > div');
    head.click();
    await flushTicks(3);
    expect(onExpand).toHaveBeenCalledTimes(1);
    expect(handle.shadowRoot.textContent).toContain('启用开关');
    expect(handle.shadowRoot.textContent).not.toContain('嵌套名称');

    // 切换分段按钮
    const modeB = Array.from(handle.shadowRoot.querySelectorAll('[role="tab"]')).find(b =>
      b.textContent?.includes('模式 B'),
    );
    modeB.click();
    await flushTicks(2);
    expect(settings.mode).toBe('b');
    expect(saveSettings).toHaveBeenCalled();
    expect(syncEntries).toHaveBeenCalledWith('demo_mod');

    // 打开嵌套开关，条件 box 立即显现并支持嵌套路径写入
    const nestedRow = Array.from(handle.shadowRoot.querySelectorAll('span')).find(s =>
      s.textContent?.trim() === '展开高级盒',
    );
    nestedRow.click();
    await flushTicks(2);
    expect(settings.nested.enabled).toBe(true);
    expect(handle.shadowRoot.textContent).toContain('嵌套名称');

    const textInput = handle.shadowRoot.querySelector('input[type="text"]');
    textInput.value = 'updated';
    textInput.dispatchEvent(new Event('input', { bubbles: true }));
    await flushTicks(2);
    expect(settings.nested.name).toBe('updated');

    handle.unmount();
    target.remove();
  });

  it('mountSettingsUI 使用真实 ModuleRegistry（含私有字段）正常挂载并渲染模块列表', async () => {
    const prevST = globalThis.SillyTavern;
    const extSettings = {};
    globalThis.SillyTavern = {
      getContext: () => ({
        extensionSettings: extSettings,
        saveSettingsDebounced: vi.fn(),
        eventSource: { on() {}, removeListener() {}, emit() {} },
        eventTypes: {},
      }),
    };

    try {
      if (!registry.getEntry('real_registry_test_mod')) {
        registry.register({
          id: 'real_registry_test_mod',
          name: '真实注册表测试模块',
          description: '验证私有字段实例不被 Vue Proxy 破坏',
          defaultSettings: { enabled: true, flag: false },
          settingsSchema: [{ type: 'switch', key: 'flag', title: '测试开关' }],
          enable() {},
        });
      }

      const container = document.createElement('div');
      container.id = 'extensions_settings2';
      document.body.appendChild(container);

      const handle = mountSettingsUI();
      await flushTicks(2);

      expect(handle).toBeTruthy();
      expect(container.querySelector('.inline-drawer-content')).toBeTruthy();
      expect(handle.shadowRoot.textContent).toContain('真实注册表测试模块');

      const head = handle.shadowRoot.querySelector('[data-module-id="real_registry_test_mod"] > div');
      head.click();
      await flushTicks(2);
      expect(handle.shadowRoot.textContent).toContain('测试开关');

      handle.unmount();
      document.getElementById('stk_settings_root')?.remove();
    } finally {
      globalThis.SillyTavern = prevST;
    }
  });

  it('mountModuleEntries 统一管理 wand / qr / options 槽位、when 显隐同步、快捷键与彻底清理', () => {
    document.body.innerHTML = `
      <div id="extensionsMenu"></div>
      <div id="send_form"></div>
      <div id="options"><div class="options-content"><a id="option_continue"></a></div></div>
    `;

    const onWand = vi.fn();
    const onQr = vi.fn();
    const onOptions = vi.fn();
    const onShortcut = vi.fn();
    const ctx = {
      settings: { showQr: false, showOpt: true, allowKey: true },
      st: { getContext: () => ({ extensionSettings: {} }) },
    };

    const handle = mountModuleEntries(
      'test_mod',
      {
        entries: [
          { id: 't_wand', slot: 'wand', label: '魔棒入口', icon: 'fa-solid fa-star', onClick: onWand },
          { id: 't_qr', slot: 'qr', label: 'QR入口', when: s => s.showQr, onClick: onQr },
          {
            id: 't_opt',
            slot: 'options',
            label: '选项入口',
            icon: 'fa-solid fa-bolt',
            after: '#option_continue',
            when: s => s.showOpt,
            onClick: onOptions,
          },
        ],
        shortcuts: [{ combo: 'Mod+Shift+K', when: s => s.allowKey, onTrigger: onShortcut }],
      },
      ctx,
    );

    expect(document.getElementById('t_wand')).toBeTruthy();
    expect(document.getElementById('t_qr')).toBeNull();
    expect(document.getElementById('t_opt')).toBeTruthy();
    expect(document.getElementById('option_continue').nextElementSibling?.id).toBe('t_opt');

    document.getElementById('t_wand').click();
    expect(onWand).toHaveBeenCalledTimes(1);
    document.getElementById('t_opt').click();
    expect(onOptions).toHaveBeenCalledTimes(1);

    // 动态切换 when 并 sync()
    ctx.settings.showQr = true;
    ctx.settings.showOpt = false;
    handle.sync();
    expect(document.getElementById('t_qr')).toBeTruthy();
    expect(document.getElementById('t_opt')).toBeNull();
    document.getElementById('t_qr').click();
    expect(onQr).toHaveBeenCalledTimes(1);

    // 快捷键触发与条件关闭
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'K', ctrlKey: true, shiftKey: true, bubbles: true }));
    expect(onShortcut).toHaveBeenCalledTimes(1);
    ctx.settings.allowKey = false;
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'K', ctrlKey: true, shiftKey: true, bubbles: true }));
    expect(onShortcut).toHaveBeenCalledTimes(1);

    // 彻底卸载清理
    handle.dispose();
    expect(document.getElementById('t_wand')).toBeNull();
    expect(document.getElementById('t_qr')).toBeNull();
    expect(document.querySelector('#send_form #qr--bar')).toBeNull();
  });

  it('BackgroundPanel 渲染队列/进行中/历史分区、展开收起并回调中止与跳转', async () => {
    const onStopAll = vi.fn();
    const onStopTask = vi.fn();
    const onJumpActive = vi.fn();
    const onTogglePauseQueue = vi.fn();
    const onClearRecent = vi.fn();

    const handle = mountShadowApp(
      BackgroundPanel,
      {
        version: '0.1.0',
        activeItems: [{ id: 't1', chName: 'Alice', fileName: 'c1', sub: '当前 · #3楼 · 发送 · 120字 · 4s' }],
        queueItems: [
          { slotKey: 's1', itemId: 1, title: 'Bob #1', sub: '排队中 · 下一条', paused: false, showPause: true },
        ],
        queuePausedCount: 0,
        recentItems: [
          { id: 'r1', chName: 'Alice', fileName: 'c1', sub: '完成 · 20s前', status: 'done', unread: true },
          { id: 'r2', chName: 'Bob', fileName: 'c2', sub: '完成 · 1m前', status: 'done', unread: false },
          { id: 'r3', chName: 'Cara', fileName: 'c3', sub: '完成 · 2m前', status: 'done', unread: false },
          { id: 'r4', chName: 'Dan', fileName: 'c4', sub: '完成 · 3m前', status: 'done', unread: false },
          { id: 'r5', chName: 'Eve', fileName: 'c5', sub: '完成 · 4m前', status: 'done', unread: false },
          { id: 'r6', chName: 'Fay', fileName: 'c6', sub: '完成 · 5m前', status: 'done', unread: false },
        ],
        unreadCount: 1,
        onStopAll,
        onStopTask,
        onJumpActive,
        onTogglePauseQueue,
        onClearRecent,
      },
      { injectCss: false, layout: 'flex-col' },
    );

    await flushTicks(2);
    expect(handle.host.style.display).toBe('flex');
    expect(handle.shadowRoot.querySelector('.stk-app-root').style.display).toBe('flex');
    expect(handle.portalRoot.style.display).toBe('contents');
    const text = handle.shadowRoot.textContent || '';
    expect(text).toContain('后台生成 · 1进行中 · 1队列');
    expect(text).toContain('待发队列 1');
    expect(text).toContain('进行中 1');
    expect(text).toContain('历史记录 6 · 1未读');
    expect(text).toContain('Fay');
    expect(text).not.toContain('展开其余');

    const unreadRow = handle.shadowRoot.querySelector('[title="c1"]:not(:has(button[title="中止该任务"]))');
    const readRow = handle.shadowRoot.querySelector('[title="c2"]');
    expect(unreadRow).toBeTruthy();
    expect(readRow).toBeTruthy();
    expect(unreadRow.classList.contains('border-l-2')).toBe(true);
    expect(unreadRow.classList.contains('border-l-[#4a90e2]')).toBe(true);
    expect(readRow.classList.contains('border-l-2')).toBe(false);
    expect(readRow.classList.contains('border-l-[#4a90e2]')).toBe(false);

    Array.from(handle.shadowRoot.querySelectorAll('button'))
      .find(b => b.textContent?.includes('全部中止'))
      .click();
    expect(onStopAll).toHaveBeenCalledTimes(1);

    handle.shadowRoot.querySelector('button[title="中止该任务"]').click();
    expect(onStopTask).toHaveBeenCalledWith('t1');

    handle.shadowRoot.querySelector('button[title="暂停该队列"]').click();
    expect(onTogglePauseQueue).toHaveBeenCalledWith('s1');

    Array.from(handle.shadowRoot.querySelectorAll('button'))
      .find(b => b.textContent?.includes('清空记录'))
      .click();
    expect(onClearRecent).toHaveBeenCalledTimes(1);

    handle.unmount();
  });

  it('BackgroundPanel 置灰历史条目使用直接透明色且浮层具备合成层隔离，避免覆盖 #chat 滚动时闪烁', async () => {
    const onJumpRecent = vi.fn();
    const handle = mountShadowApp(
      BackgroundPanel,
      {
        recentItems: [
          { id: 'r-ok', chName: 'Alice', fileName: 'c-ok', sub: '当前 · #2楼 · 发送 · 100字 · 10s前', status: 'done', unread: false, missing: false },
          { id: 'r-missing', chName: 'Bob', fileName: 'c-missing', sub: '已不存在 · #3楼 · 发送 · 80字 · 20s前', status: 'done', unread: false, missing: true },
          { id: 'r-err', chName: 'Cara', fileName: 'c-err', sub: '#4楼 · 发送 · 0字 · 30s前', status: 'error', unread: false, missing: true },
        ],
        onJumpRecent,
      },
      { injectCss: false, layout: 'flex-col' },
    );

    await flushTicks(2);
    const okRow = handle.shadowRoot.querySelector('[title="c-ok"]');
    const missingRow = handle.shadowRoot.querySelector('[title="c-missing"]');
    const errRow = handle.shadowRoot.querySelector('[title="c-err"]');
    expect(okRow).toBeTruthy();
    expect(missingRow).toBeTruthy();
    expect(errRow).toBeTruthy();

    expect(missingRow.classList.contains('bg-white/[0.03]')).toBe(true);
    expect(missingRow.classList.contains('cursor-default')).toBe(true);
    expect(errRow.classList.contains('bg-white/[0.03]')).toBe(true);

    missingRow.click();
    errRow.click();
    expect(onJumpRecent).not.toHaveBeenCalled();

    okRow.click();
    expect(onJumpRecent).toHaveBeenCalledWith('r-ok');

    // 浮层内部不引入 opacity-* 子合成组，避免叠加在 ST #chat backdrop-filter 滚动层上引发闪烁
    const panelSrc = fs.readFileSync(
      path.resolve(process.cwd(), 'modules/background-generate/BackgroundPanel.vue'),
      'utf8',
    );
    expect(panelSrc).not.toMatch(/\bopacity-\d+/);

    const capsuleCss = fs.readFileSync(
      path.resolve(process.cwd(), 'shared/floating-capsule.css'),
      'utf8',
    );
    const panelRule = capsuleCss.match(/\.stk-cap-panel\s*\{[^}]*\}/)?.[0] || '';
    expect(panelRule).toContain('overflow: hidden');
    expect(panelRule).toContain('isolation: isolate');
    expect(panelRule).toContain('contain: layout style paint');
    expect(panelRule).toContain('transform: translateZ(0)');
    expect(panelRule).toContain('backface-visibility: hidden');
    expect(panelRule).toContain('background-color: var(--stk-cap-bg)');
    expect(panelRule).toContain('inset: auto');
    expect(panelRule).toContain('margin: 0');
    expect(capsuleCss).toContain('background-image: none');
    expect(capsuleCss).toContain(':popover-open');
    const resizeAfterRule = capsuleCss.match(/\.stk-cap-resize-nw::after\s*\{[^}]*\}/)?.[0] || '';
    expect(resizeAfterRule).not.toMatch(/\bopacity\s*:/);
    const desktopPillRule = capsuleCss.match(/#stk_capsule_dock_desktop\s+\.stk-cap-pill\s*\{[^}]*\}/)?.[0] || '';
    expect(desktopPillRule).not.toMatch(/backdrop-filter/);

    // 支持 Popover API 时通过 Top Layer 脱离宿主 html 3D 透视树
    const origShowPopover = HTMLElement.prototype.showPopover;
    const origHidePopover = HTMLElement.prototype.hidePopover;
    let popoverOpen = false;
    const origMatches = HTMLElement.prototype.matches;
    const showSpy = vi.fn(() => {
      popoverOpen = true;
    });
    const hideSpy = vi.fn(() => {
      popoverOpen = false;
    });
    HTMLElement.prototype.showPopover = showSpy;
    HTMLElement.prototype.hidePopover = hideSpy;
    HTMLElement.prototype.matches = function matches(sel) {
      if (sel === ':popover-open') return popoverOpen;
      return origMatches.call(this, sel);
    };
    try {
      const cap = createFloatingCapsule({
        id: 'top-layer-test',
        getProfile: () => ({ defaultState: 'collapsed', onBlur: 'expanded' }),
      });
      const popPanel = document.querySelector('.stk-cap-panel[data-cap-id="top-layer-test"]');
      expect(popPanel.getAttribute('popover')).toBe('manual');
      expect(showSpy).not.toHaveBeenCalled();

      cap.open();
      expect(showSpy).toHaveBeenCalledTimes(1);
      expect(popPanel.classList.contains('is-open')).toBe(true);

      cap.close();
      expect(hideSpy).toHaveBeenCalledTimes(1);
      expect(popPanel.classList.contains('is-open')).toBe(false);

      cap.destroy();
    } finally {
      if (origShowPopover === undefined) delete HTMLElement.prototype.showPopover;
      else HTMLElement.prototype.showPopover = origShowPopover;
      if (origHidePopover === undefined) delete HTMLElement.prototype.hidePopover;
      else HTMLElement.prototype.hidePopover = origHidePopover;
      HTMLElement.prototype.matches = origMatches;
    }

    handle.unmount();
  });

  it('QueueBar 渲染待发队列条目、状态文案并派发排序/编辑/清空动作', async () => {
    const onAction = vi.fn();
    const handle = mountShadowApp(
      QueueBar,
      {
        items: [
          { id: 10, text: '第一条待发消息' },
          { id: 20, text: '第二条待发消息' },
        ],
        paused: false,
        hasActiveDispatch: false,
        sendButtonReady: false,
        onAction,
      },
      { injectCss: false },
    );

    await flushTicks(2);
    expect(handle.shadowRoot.textContent).toContain('待发队列 2');
    expect(handle.shadowRoot.textContent).toContain('等待回复结束…');
    expect(handle.shadowRoot.textContent).toContain('第一条待发消息');

    const upBtns = handle.shadowRoot.querySelectorAll('button[title="上移"]');
    expect(upBtns[0].disabled).toBe(true);
    expect(upBtns[1].disabled).toBe(false);
    upBtns[1].click();
    expect(onAction).toHaveBeenCalledWith('up', 20);

    handle.shadowRoot.querySelector('button[title="删除"]').click();
    expect(onAction).toHaveBeenCalledWith('remove', 10);

    Array.from(handle.shadowRoot.querySelectorAll('button'))
      .find(b => b.textContent?.includes('暂停'))
      .click();
    expect(onAction).toHaveBeenCalledWith('toggle-pause');

    handle.updateProps({ items: [] });
    await flushTicks(2);
    expect(handle.shadowRoot.textContent?.trim()).toBe('');

    handle.unmount();
  });

  it('floating-capsule 移动端使用纯 CSS Grid 双列布局、禁用嵌套 backdrop-filter 并正确同步宿主状态类', () => {
    const css = fs.readFileSync(path.resolve('shared/floating-capsule.css'), 'utf8');
    expect(css).not.toMatch(/:has\([^)]*\)\s*>\s*#qr--bar/);
    expect(css).not.toMatch(/flex:\s*1\s+1\s+0(?:\s*;|$)/);
    expect(css).toMatch(/#stk_capsule_dock_mobile\s+\.stk-cap-pill[\s\S]*?backdrop-filter:\s*none;/);
    expect(css).toMatch(/#send_form\.stk-has-mobile-capsule\s*\{[\s\S]*?display:\s*grid;[\s\S]*?grid-template-columns:\s*minmax\(0,\s*1fr\)\s+auto;/);

    const origMatchMedia = window.matchMedia;
    window.matchMedia = vi.fn().mockImplementation(query => ({
      matches: true,
      media: query,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    }));

    const sendForm = document.createElement('div');
    sendForm.id = 'send_form';
    const nonQr = document.createElement('div');
    nonQr.id = 'nonQRFormItems';
    sendForm.appendChild(nonQr);
    document.body.appendChild(sendForm);

    let mobileState = 'collapsed';
    const cap = createFloatingCapsule({
      id: 'bg-test',
      getProfile: () => ({ defaultState: mobileState, onBlur: 'collapsed' }),
    });

    const dock = document.getElementById('stk_capsule_dock_mobile');
    expect(dock).toBeTruthy();
    expect(dock.classList.contains('is-active')).toBe(true);
    expect(sendForm.classList.contains('stk-has-mobile-capsule')).toBe(true);

    // 失焦即收：外部 pointerdown 在捕获阶段立即收纳，即使目标按钮在 click 阶段阻断冒泡也不受影响
    cap.open();
    expect(cap.isOpen()).toBe(true);
    const panelEl = document.querySelector('.stk-cap-panel[data-cap-id="bg-test"]');
    expect(panelEl?.classList.contains('is-open')).toBe(true);

    // 点击面板内部不触发失焦收纳
    panelEl.dispatchEvent(new Event('pointerdown', { bubbles: true, composed: true }));
    expect(cap.isOpen()).toBe(true);

    // 点击外部任意节点在 pointerdown 当拍直接收纳
    const outsideBtn = document.createElement('button');
    outsideBtn.addEventListener('click', e => e.stopPropagation());
    document.body.appendChild(outsideBtn);
    outsideBtn.dispatchEvent(new Event('pointerdown', { bubbles: true, composed: true }));
    expect(cap.isOpen()).toBe(false);
    expect(panelEl?.classList.contains('is-open')).toBe(false);
    outsideBtn.remove();

    mobileState = 'disabled';
    cap.applySettings({ resetPanelState: true });
    expect(dock.classList.contains('is-active')).toBe(false);
    expect(sendForm.classList.contains('stk-has-mobile-capsule')).toBe(false);

    cap.destroy();
    expect(document.getElementById('stk_capsule_dock_mobile')).toBeNull();
    expect(sendForm.classList.contains('stk-has-mobile-capsule')).toBe(false);
    sendForm.remove();
    window.matchMedia = origMatchMedia;
  });
});

describe('弹窗与 Shadow DOM 交互隔离守卫', () => {
  it('getDeepActiveElement 与 isInputElementFocused 穿透 Shadow DOM 识别输入框，分支搜索器内按右键不触发宿主 Swipe 且光标正常移动', async () => {
    const sendTextarea = document.createElement('textarea');
    sendTextarea.id = 'send_textarea';
    document.body.appendChild(sendTextarea);
    sendTextarea.focus();
    expect(isInputElementFocused({ allowIds: ['send_textarea'] })).toBe(false);

    const stDocKeydown = vi.fn();
    const captureHostSwipe = vi.fn();
    const onCaptureWindowKeydown = e => {
      if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft') return;
      if (shouldBlockHostInteraction(e) || isInputElementFocused({ allowIds: ['send_textarea'], event: e })) return;
      e.preventDefault();
      captureHostSwipe(e.key);
    };

    document.addEventListener('keydown', stDocKeydown);
    window.addEventListener('keydown', onCaptureWindowKeydown, true);

    const ctx = {
      settings: { includeReasoning: false, sortBy: 'relevance' },
      saveSettings: vi.fn(),
      getService: () => null,
      st: {
        getContext: () => ({
          chat: [{ name: 'Bot', is_user: false, mes: 'hello world', swipe_id: 0, swipes: ['hello world'] }],
          characters: [{ name: 'Bot', avatar: 'bot.png', chat: 'c1.jsonl' }],
          characterId: 0,
          groupId: null,
          getCurrentChatId: () => 'c1.jsonl',
        }),
      },
    };

    const ui = createBranchExplorerUI(ctx);
    ui.open({ focusSearch: true });
    await flushTicks(6);

    expect(hasActiveModal()).toBe(true);
    const host = document.getElementById('stk_be_shadow_host');
    const searchInput = host?.shadowRoot?.querySelector('input.stk-input');
    expect(searchInput).toBeTruthy();
    searchInput.focus();
    expect(getDeepActiveElement(document)).toBe(searchInput);
    expect(isInputElementFocused({ allowIds: ['send_textarea'] })).toBe(true);

    const arrowEvt = new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, composed: true, cancelable: true });
    searchInput.dispatchEvent(arrowEvt);

    // 不被全局 Swipe 捕获拦截，保留输入框默认光标移动，且绝不冒泡到酒馆原生 document 监听
    expect(arrowEvt.defaultPrevented).toBe(false);
    expect(captureHostSwipe).not.toHaveBeenCalled();
    expect(stDocKeydown).not.toHaveBeenCalled();

    ui.close();
    await flushTicks(4);
    expect(hasActiveModal()).toBe(false);

    // 关闭弹窗后，回到酒馆页面按方向键恢复正常
    sendTextarea.focus();
    const hostArrowEvt = new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true });
    sendTextarea.dispatchEvent(hostArrowEvt);
    expect(captureHostSwipe).toHaveBeenCalledWith('ArrowRight');

    ui.destroy();
    window.removeEventListener('keydown', onCaptureWindowKeydown, true);
    document.removeEventListener('keydown', stDocKeydown);
    sendTextarea.remove();
  });

  it('StkDialog 打开时彻底屏蔽酒馆原生键盘、移动端滑动手势与背景滚轮，支持嵌套 Escape 仅关闭顶层且不泄漏至酒馆', async () => {
    const stTextarea = document.createElement('textarea');
    stTextarea.id = 'send_textarea';
    document.body.appendChild(stTextarea);
    stTextarea.focus();

    const stDocKeydown = vi.fn();
    const stDocSwipe = vi.fn();
    const stDocWheel = vi.fn();
    document.addEventListener('keydown', stDocKeydown);
    document.addEventListener('swiped-left', stDocSwipe);
    document.addEventListener('wheel', stDocWheel);

    const onCloseParent = vi.fn();
    const onCloseChild = vi.fn();

    const HostComp = defineComponent({
      props: { parentOpen: Boolean, childOpen: Boolean },
      setup(props) {
        return () =>
          h('div', [
            h(
              StkDialog,
              {
                open: props.parentOpen,
                title: '父弹窗',
                'onUpdate:open': v => {
                  if (!v) onCloseParent();
                },
              },
              {
                default: () => h('div', [h('button', { class: 'p-btn-1', type: 'button' }, 'A'), h('button', { class: 'p-btn-2', type: 'button' }, 'B')]),
              },
            ),
            h(
              StkDialog,
              {
                open: props.childOpen,
                title: '子弹窗',
                'onUpdate:open': v => {
                  if (!v) onCloseChild();
                },
              },
              {
                default: () => h('div', [h('input', { class: 'child-input', type: 'text' })]),
              },
            ),
          ]);
      },
    });

    const handle = mountShadowApp(
      HostComp,
      { parentOpen: true, childOpen: false },
      { id: 'test_modal_guard_host', injectCss: false, isolateKeyboard: 'always' },
    );
    await flushTicks(6);

    expect(hasActiveModal()).toBe(true);

    // 即使事件从酒馆原生 DOM 派发，模态守卫也会在捕获阶段截停，绝不触发酒馆监听
    const leakedArrow = new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true });
    stTextarea.dispatchEvent(leakedArrow);
    expect(leakedArrow.defaultPrevented).toBe(true);
    expect(stDocKeydown).not.toHaveBeenCalled();

    const leakedCtrlEnter = new KeyboardEvent('keydown', {
      key: 'Enter',
      ctrlKey: true,
      bubbles: true,
      cancelable: true,
    });
    document.body.dispatchEvent(leakedCtrlEnter);
    expect(stDocKeydown).not.toHaveBeenCalled();

    const leakedSwipe = new CustomEvent('swiped-left', { bubbles: true, cancelable: true });
    document.body.dispatchEvent(leakedSwipe);
    expect(leakedSwipe.defaultPrevented).toBe(true);
    expect(stDocSwipe).not.toHaveBeenCalled();

    // 遮罩层滚轮事件阻止穿透到底层聊天区
    const backdrop = handle.shadowRoot.querySelector('.fixed.inset-0');
    expect(backdrop).toBeTruthy();
    const wheelEvt = new WheelEvent('wheel', { deltaY: 100, bubbles: true, composed: true, cancelable: true });
    backdrop.dispatchEvent(wheelEvt);
    expect(wheelEvt.defaultPrevented).toBe(true);
    expect(stDocWheel).not.toHaveBeenCalled();

    // 打开嵌套子弹窗后按 Escape：只关闭子弹窗，不关闭父弹窗，且不泄漏到酒馆
    handle.updateProps({ parentOpen: true, childOpen: true });
    await flushTicks(6);
    const childInput = handle.shadowRoot.querySelector('.child-input');
    expect(childInput).toBeTruthy();
    childInput.focus();

    const escChild = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, composed: true, cancelable: true });
    childInput.dispatchEvent(escChild);
    expect(onCloseChild).toHaveBeenCalledTimes(1);
    expect(onCloseParent).not.toHaveBeenCalled();
    expect(stDocKeydown).not.toHaveBeenCalled();

    // 卸载子弹窗后按 Escape（即使焦点在 body）：关闭父弹窗，且不泄漏到酒馆
    handle.updateProps({ parentOpen: true, childOpen: false });
    await flushTicks(4);
    const escParent = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
    document.body.dispatchEvent(escParent);
    expect(onCloseParent).toHaveBeenCalledTimes(1);
    expect(stDocKeydown).not.toHaveBeenCalled();

    // 全部关闭后释放全局守卫，酒馆原生监听恢复接收事件
    handle.updateProps({ parentOpen: false, childOpen: false });
    await flushTicks(4);
    expect(hasActiveModal()).toBe(false);

    document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
    expect(stDocKeydown).toHaveBeenCalledTimes(1);

    handle.unmount();
    document.removeEventListener('keydown', stDocKeydown);
    document.removeEventListener('swiped-left', stDocSwipe);
    document.removeEventListener('wheel', stDocWheel);
    stTextarea.remove();
  });

  it('SnapshotManagerWindow 聚焦浮窗任意控件时彻底隔离键盘事件，切回酒馆界面后恢复', async () => {
    const prevST = globalThis.SillyTavern;
    const mockStCtx = {
      worldNames: [],
      characters: [],
      characterId: -1,
      extensionSettings: {},
    };
    globalThis.SillyTavern = { getContext: () => mockStCtx };

    const stDocKeydown = vi.fn();
    document.addEventListener('keydown', stDocKeydown);

    const stInput = document.createElement('textarea');
    stInput.id = 'send_textarea';
    document.body.appendChild(stInput);

    const ctx = {
      settings: {
        activeTab: 'worldbooks',
        worldbookPresets: [],
        connectionSnapshots: [],
        characterSnapshots: [],
      },
      saveSettings: vi.fn(),
      st: {
        getContext: () => mockStCtx,
      },
    };

    const ui = createSnapshotManagerUI(ctx);
    try {
      ui.open();
      await flushTicks(6);

      const host = document.getElementById('stk_wbm_shadow_host');
      const winEl = host?.shadowRoot?.querySelector('section.wbm-window');
      expect(winEl).toBeTruthy();
      expect(winEl.getAttribute('tabindex')).toBe('-1');

      // 聚焦浮窗内的非输入按钮按方向键与 Escape，均应拦截在浮窗内且阻断宿主交互
      const tabBtn = host.shadowRoot.querySelector('button.wbm-tab');
      expect(tabBtn).toBeTruthy();
      tabBtn.focus();
      expect(shouldBlockHostInteraction()).toBe(true);

      const arrowOnTab = new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, composed: true, cancelable: true });
      tabBtn.dispatchEvent(arrowOnTab);
      expect(stDocKeydown).not.toHaveBeenCalled();

      // 用户主动点回酒馆原生输入框时，浮窗虽仍打开但不再阻断酒馆操作
      stInput.focus();
      expect(shouldBlockHostInteraction()).toBe(false);
      stInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
      expect(stDocKeydown).toHaveBeenCalledTimes(1);
    } finally {
      ui.destroy();
      document.removeEventListener('keydown', stDocKeydown);
      stInput.remove();
      globalThis.SillyTavern = prevST;
    }
  });

  it('SnapshotManagerWindow 支持八向拖边调宽且可一键恢复默认并清除存储', async () => {
    const prevST = globalThis.SillyTavern;
    const mockStCtx = {
      worldNames: [],
      characters: [],
      characterId: -1,
      extensionSettings: {},
    };
    globalThis.SillyTavern = { getContext: () => mockStCtx };
    window.localStorage.removeItem('wbm.window.v1');

    const ctx = {
      settings: {
        activeTab: 'worldbooks',
        worldbookPresets: [],
        connectionSnapshots: [],
        characterSnapshots: [],
      },
      saveSettings: vi.fn(),
      st: { getContext: () => mockStCtx },
    };

    const makePointer = (type, clientX, clientY) => {
      const ev = new MouseEvent(type, { bubbles: true, cancelable: true, button: 0, clientX, clientY });
      Object.defineProperty(ev, 'pointerId', { value: 1 });
      Object.defineProperty(ev, 'isPrimary', { value: true });
      return ev;
    };

    const ui = createSnapshotManagerUI(ctx);
    try {
      ui.open();
      await flushTicks(6);

      const host = document.getElementById('stk_wbm_shadow_host');
      const winEl = host?.shadowRoot?.querySelector('section.wbm-window');
      expect(winEl).toBeTruthy();

      // 确认八向缩放热区完整渲染
      const dirs = Array.from(winEl.querySelectorAll('[data-resize-dir]')).map(el => el.dataset.resizeDir);
      expect(dirs.sort()).toEqual(['e', 'n', 'ne', 'nw', 's', 'se', 'sw', 'w']);

      const initialWidth = Number.parseInt(winEl.style.width, 10);
      const westHandle = winEl.querySelector('[data-resize-dir="w"]');
      westHandle.dispatchEvent(makePointer('pointerdown', 300, 200));
      document.dispatchEvent(makePointer('pointermove', 220, 200));
      document.dispatchEvent(makePointer('pointerup', 220, 200));
      await flushTicks(3);

      const resizedWidth = Number.parseInt(winEl.style.width, 10);
      expect(resizedWidth).toBeGreaterThan(initialWidth);
      const stored = JSON.parse(window.localStorage.getItem('wbm.window.v1') || 'null');
      expect(stored?.width).toBe(resizedWidth);

      // 点击标题栏「恢复默认位置与大小」按钮后立即复位并清空本地存储
      const resetBtn = winEl.querySelector('button[aria-label="恢复默认位置与大小"]');
      expect(resetBtn).toBeTruthy();
      resetBtn.click();
      await flushTicks(3);

      expect(window.localStorage.getItem('wbm.window.v1')).toBeNull();
      expect(Number.parseInt(winEl.style.width, 10)).toBe(initialWidth);
    } finally {
      ui.destroy();
      window.localStorage.removeItem('wbm.window.v1');
      globalThis.SillyTavern = prevST;
    }
  });

  it('StkDialog 与悬浮胶囊浮层均支持自由拖边调整大小及恢复默认', async () => {
    const dialogStorageKey = 'stk.test.dialog.resize.v1';
    const capsuleStorageKey = 'stk.capsule.panel.test-resize.v1';
    window.localStorage.removeItem(dialogStorageKey);
    window.localStorage.removeItem(capsuleStorageKey);

    const makePointer = (type, clientX, clientY) => {
      const ev = new MouseEvent(type, { bubbles: true, cancelable: true, button: 0, clientX, clientY });
      Object.defineProperty(ev, 'pointerId', { value: 2 });
      Object.defineProperty(ev, 'isPrimary', { value: true });
      return ev;
    };

    const host = mountShadowApp(
      StkDialog,
      { open: true, title: '可调大小弹窗', storageKey: dialogStorageKey },
      { id: 'stk_resize_dialog_test', injectCss: false },
    );

    const prevMatchMedia = window.matchMedia;
    window.matchMedia = vi.fn().mockImplementation(query => ({
      matches: false,
      media: query,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    }));

    const capsule = createFloatingCapsule({
      id: 'test-resize',
      panelWidth: 300,
      getProfile: () => ({ defaultState: 'expanded', onBlur: 'collapsed' }),
    });

    try {
      await flushTicks(4);

      // 1. StkDialog 八向缩放 + 持久化 + 复位
      const dialogEl = host.shadowRoot.querySelector('[role="dialog"]');
      expect(dialogEl).toBeTruthy();
      const dialogDirs = Array.from(dialogEl.querySelectorAll('[data-resize-dir]')).map(el => el.dataset.resizeDir);
      expect(dialogDirs.sort()).toEqual(['e', 'n', 'ne', 'nw', 's', 'se', 'sw', 'w']);

      const eastHandle = dialogEl.querySelector('[data-resize-dir="e"]');
      eastHandle.dispatchEvent(makePointer('pointerdown', 600, 300));
      document.dispatchEvent(makePointer('pointermove', 720, 300));
      document.dispatchEvent(makePointer('pointerup', 720, 300));
      await flushTicks(3);

      expect(dialogEl.style.width).toBeTruthy();
      expect(JSON.parse(window.localStorage.getItem(dialogStorageKey) || 'null')?.width).toBeGreaterThan(0);

      const resetBtn = dialogEl.querySelector('button[aria-label="恢复默认位置与大小"]');
      expect(resetBtn).toBeTruthy();
      resetBtn.click();
      await flushTicks(3);

      expect(dialogEl.style.width).toBe('');
      expect(window.localStorage.getItem(dialogStorageKey)).toBeNull();

      // 2. 悬浮胶囊浮层左/上/左上缩放 + 持久化 + 复位（先确保展开态）
      capsule.open();
      const panelEl = document.querySelector('.stk-cap-panel[data-cap-id="test-resize"]');
      expect(panelEl).toBeTruthy();
      const capDirs = Array.from(panelEl.querySelectorAll('[data-resize-dir]')).map(el => el.dataset.resizeDir);
      expect(capDirs.sort()).toEqual(['n', 'nw', 'w']);

      const capWest = panelEl.querySelector('[data-resize-dir="w"]');
      capWest.dispatchEvent(makePointer('pointerdown', 800, 400));
      document.dispatchEvent(makePointer('pointermove', 680, 400));
      document.dispatchEvent(makePointer('pointerup', 680, 400));

      expect(Number.parseInt(panelEl.style.width, 10)).toBe(420);
      expect(capsule.hasCustomSize()).toBe(true);
      expect(JSON.parse(window.localStorage.getItem(capsuleStorageKey) || 'null')?.width).toBe(420);

      capsule.resetPanelSize();
      expect(capsule.hasCustomSize()).toBe(false);
      expect(Number.parseInt(panelEl.style.width, 10)).toBe(300);
      expect(window.localStorage.getItem(capsuleStorageKey)).toBeNull();
    } finally {
      host.unmount();
      capsule.destroy();
      window.matchMedia = prevMatchMedia;
      window.localStorage.removeItem(dialogStorageKey);
      window.localStorage.removeItem(capsuleStorageKey);
    }
  });
});
