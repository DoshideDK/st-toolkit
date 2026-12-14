import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { defineComponent, h, inject, nextTick, onMounted } from 'vue';
import { mountShadowApp, PORTAL_TARGET_KEY } from '../shared/vue-host.js';
import BranchExplorerModal from '../modules/branch-explorer/BranchExplorerModal.vue';
import { createBranchExplorerUI } from '../modules/branch-explorer/ui.js';
import SnapshotManagerWindow from '../modules/snapshot-manager/SnapshotManagerWindow.vue';
import { createSnapshotManagerUI } from '../modules/snapshot-manager/ui.js';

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
    expect(afterSearch).toContain('命中 1 条消息');
    expect(afterSearch).toContain('神秘的白鹿');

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

    // 切回全局世界书标签页并验证删除确认弹窗
    const wbTab = tabs.find(t => t.textContent?.includes('全局世界书'));
    wbTab.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0 }));
    await flushTicks(4);
    const deleteBtn = handle.shadowRoot.querySelector('button[title="删除"]');
    expect(deleteBtn).toBeTruthy();
    deleteBtn.click();
    await flushTicks(4);
    expect(handle.shadowRoot.textContent).toContain('确定删除「主线世界书」吗');
    const confirmDeleteBtn = Array.from(handle.shadowRoot.querySelectorAll('button')).find(
      b => b.textContent?.trim() === '删除',
    );
    expect(confirmDeleteBtn).toBeTruthy();
    confirmDeleteBtn.click();
    await flushTicks(4);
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

  it('Vue 组件与 uno.config.mjs 不得对 CSS 变量主题色使用 /alpha 后缀', () => {
    const filesToScan = [path.join(repoRoot, 'uno.config.mjs'), ...collectVueFiles()];
    const forbiddenRe = /\b(?:bg|border|text)-(?:accent|danger|surface|surface-subtle|border)\/\d+\b/;
    const violations = [];
    for (const file of filesToScan) {
      const match = fs.readFileSync(file, 'utf8').match(forbiddenRe);
      if (match) violations.push(`${path.relative(repoRoot, file)}: ${match[0]}`);
    }
    expect(violations).toEqual([]);
  });

  it('Reka UI 弹层根组件须声明 :modal="false"，且虚拟列表不得使用内联 :ref 调用 measureElement', () => {
    const violations = [];
    for (const file of collectVueFiles()) {
      const rel = path.relative(repoRoot, file);
      const content = fs.readFileSync(file, 'utf8');
      for (const m of content.matchAll(/<(DialogRoot|DropdownMenuRoot)\b[^>]*>/g)) {
        if (!/:modal\s*=\s*"false"/.test(m[0])) {
          violations.push(`${rel}: ${m[1]} 缺少 :modal="false"`);
        }
      }
      if (/:ref\s*=\s*"[^"]*measureElement/.test(content)) {
        violations.push(`${rel}: 禁止对 measureElement 使用内联 :ref`);
      }
    }
    const shadowBase = fs.readFileSync(path.join(repoRoot, 'shared/shadow-base.css'), 'utf8');
    if (/\ball\s*:\s*initial\b/.test(shadowBase)) {
      violations.push('shared/shadow-base.css: 禁止使用 all: initial 切断 --SmartTheme* 继承');
    }
    expect(violations).toEqual([]);
  });
});
