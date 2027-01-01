import test from 'node:test';
import assert from 'node:assert/strict';

import { bus } from '../core/bus.js';
import smartAutoScroll, {
  computeFocusScrollTop,
  findLastAiMessageId,
} from '../modules/smart-auto-scroll/index.js';

function createMockChatDom({ messages, heights, viewportHeight = 800, initialScrollTop = 0 }) {
  let scrollTop = initialScrollTop;
  const curHeights = [...heights];
  const listeners = new Map();

  const getOffsetTop = idx => {
    let y = 0;
    for (let i = 0; i < idx; i++) y += curHeights[i];
    return y;
  };
  const getScrollHeight = () => curHeights.reduce((a, b) => a + b, 0);

  const mesEls = messages.map((_, idx) => ({
    getAttribute(attr) {
      return attr === 'mesid' ? String(idx) : null;
    },
    getBoundingClientRect() {
      const top = getOffsetTop(idx) - scrollTop;
      return { top, bottom: top + curHeights[idx], height: curHeights[idx] };
    },
  }));

  const chatEl = {
    clientHeight: viewportHeight,
    get scrollHeight() {
      return getScrollHeight();
    },
    get scrollTop() {
      return scrollTop;
    },
    set scrollTop(v) {
      const maxTop = Math.max(0, getScrollHeight() - viewportHeight);
      scrollTop = Math.min(maxTop, Math.max(0, Number(v) || 0));
    },
    getBoundingClientRect() {
      return { top: 0, bottom: viewportHeight, height: viewportHeight };
    },
    querySelector(sel) {
      const m = /mesid="(\d+)"/.exec(sel);
      if (!m) return null;
      return mesEls[Number(m[1])] || null;
    },
    querySelectorAll(sel) {
      if (sel.includes('.mes[mesid]')) return mesEls;
      return [];
    },
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      listeners.get(type)?.delete(fn);
    },
    dispatch(type, evt = {}) {
      for (const fn of listeners.get(type) || []) fn(evt);
    },
  };

  return {
    chatEl,
    mesEls,
    setHeights(next) {
      for (let i = 0; i < next.length; i++) curHeights[i] = next[i];
    },
    getRawScrollTop: () => chatEl.scrollTop,
  };
}

test('findLastAiMessageId：优先找最后一条可见 AI 回复，跳过用户/小系统消息并支持降级', () => {
  const chat = [
    { is_user: false, is_system: false, mes: 'greeting' },
    { is_user: true, is_system: false, mes: 'hi' },
    { is_user: false, is_system: false, mes: 'reply 1' },
    { is_user: false, is_system: true, mes: 'hidden ai' },
    { is_user: false, is_system: false, mes: 'sys note', extra: { isSmallSys: true } },
    { is_user: true, is_system: false, mes: 'pending user msg' },
  ];
  const { chatEl } = createMockChatDom({
    messages: chat,
    heights: [300, 100, 500, 400, 60, 120],
  });

  assert.equal(findLastAiMessageId(chat, chatEl), 2);

  // 所有 AI 均被隐藏时降级到最后一条非 isSmallSys AI
  const allHiddenChat = [
    { is_user: false, is_system: true, mes: 'hidden 0' },
    { is_user: true, is_system: false, mes: 'user 1' },
  ];
  const hiddenEnv = createMockChatDom({ messages: allHiddenChat, heights: [300, 100] });
  assert.equal(findLastAiMessageId(allHiddenChat, hiddenEnv.chatEl), 0);

  // 没有任何 AI 消息时降级到最后一条消息
  const userOnlyChat = [
    { is_user: true, is_system: false, mes: 'u0' },
    { is_user: true, is_system: false, mes: 'u1' },
  ];
  const userEnv = createMockChatDom({ messages: userOnlyChat, heights: [200, 200] });
  assert.equal(findLastAiMessageId(userOnlyChat, userEnv.chatEl), 1);
});

test('computeFocusScrollTop：长 AI 消息顶部留 16px，短 AI 末尾消息自然贴底', () => {
  // 长 AI 消息（1400px >= 75% * 800）：应定位到 mesTop - 16
  const longChat = [
    { is_user: true, mes: 'u0' },
    { is_user: false, mes: 'long ai' },
  ];
  const longEnv = createMockChatDom({
    messages: longChat,
    heights: [1000, 1400],
    viewportHeight: 800,
    initialScrollTop: 1600,
  });
  const longTop = computeFocusScrollTop(longEnv.chatEl, longEnv.mesEls[1], longEnv.chatEl.scrollTop);
  assert.equal(longTop, 1000 - 16);

  // 短 AI 消息（300px < 75% * 800）在聊天末尾：目标 1000 - 60 = 940，超过 maxScrollTop(500)，自然贴底 500
  const shortChat = [
    { is_user: true, mes: 'u0' },
    { is_user: false, mes: 'short ai' },
  ];
  const shortEnv = createMockChatDom({
    messages: shortChat,
    heights: [1000, 300],
    viewportHeight: 800,
    initialScrollTop: 0,
  });
  const shortTop = computeFocusScrollTop(shortEnv.chatEl, shortEnv.mesEls[1], shortEnv.chatEl.scrollTop);
  assert.equal(shortTop, 500);
});

test('刷新重进与切换角色卡：自动对齐最后一条 AI 回复，拦截原生滚底并抵消异步高度增长', () => {
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;

  const chat = [
    { is_user: false, is_system: false, mes: 'ai 0' },
    { is_user: true, is_system: false, mes: 'user 1' },
    { is_user: false, is_system: false, mes: 'long ai 2' },
  ];
  const env = createMockChatDom({
    messages: chat,
    heights: [700, 300, 1500],
    viewportHeight: 800,
    initialScrollTop: 1700,
  });
  const rafQueue = [];
  const chatChangedHandlers = new Set();

  globalThis.document = {
    getElementById: id => (id === 'chat' ? env.chatEl : null),
  };
    const winListeners = new Map();
    globalThis.window = {
      innerHeight: 800,
      requestAnimationFrame(fn) {
        rafQueue.push(fn);
        return rafQueue.length;
      },
      cancelAnimationFrame() {},
      addEventListener(type, fn) {
        if (!winListeners.has(type)) winListeners.set(type, new Set());
        winListeners.get(type).add(fn);
      },
      removeEventListener(type, fn) {
        winListeners.get(type)?.delete(fn);
      },
      dispatch(type, evt = {}) {
        for (const fn of winListeners.get(type) || []) fn(evt);
      },
    };

  const cleanups = [];
  try {
    smartAutoScroll.enable({
      st: {
        getContext: () => ({
          chat,
          eventTypes: { CHAT_CHANGED: 'CHAT_CHANGED' },
        }),
        on: (ev, fn) => {
          if (ev === 'CHAT_CHANGED') chatChangedHandlers.add(fn);
          return () => chatChangedHandlers.delete(fn);
        },
      },
      bus,
      onCleanup: fn => cleanups.push(fn),
    });

    // 1. 刷新重进 enable 时已存在聊天 -> 立即对齐最后一条 AI (#2 起始 1000 -> 1000 - 16 = 984)
    assert.equal(env.chatEl.scrollTop, 984);

    // 2. 模拟进入新卡触发 CHAT_CHANGED，随后原生 scrollChatToBottom 试图拉到底部（scrollHeight）
    for (const fn of chatChangedHandlers) fn();
    env.chatEl.scrollTop = env.chatEl.scrollHeight;
    assert.equal(env.chatEl.scrollTop, 984);

    // 3. 模拟下一帧 global-swipe 注入底行操作栏，上方每条消息增高 40px（#2 起始变为 1080）
    env.setHeights([740, 340, 1540]);
    while (rafQueue.length > 0) rafQueue.shift()();
    assert.equal(env.chatEl.scrollTop, 1080 - 16);

    // 4. 模拟后台面板显式跳转到历史 #0 楼层：发出 chat:explicit-scroll 后不再强拉回 #2
    bus.emit('chat:explicit-scroll', { mesId: 0 });
    env.chatEl.scrollTop = 10;
    assert.equal(env.chatEl.scrollTop, 10);

    // 5. 再次切卡后：上方历史楼层图片异步解码触发捕获阶段 load 事件时，无需轮询立即重算对齐；
    //    随后一旦用户主动滚轮或按翻页键介入，立即交还控制权不再强拉回底部
    for (const fn of chatChangedHandlers) fn();
    assert.equal(env.chatEl.scrollTop, 1080 - 16);
    while (rafQueue.length > 0) rafQueue.shift()();

    // 历史楼层 #0 的图片加载完成撑高 200px（#2 起始变为 1280）
    env.setHeights([940, 340, 1540]);
    env.chatEl.dispatch('load', {});
    assert.equal(env.chatEl.scrollTop, 1280 - 16);

    // 用户按 PageUp 向上翻页 -> 立即取消初始对齐锁，后续 ST 延迟 scrollOnMediaLoad 拉底被拦截
    globalThis.window.dispatch('keydown', { key: 'PageUp', target: { tagName: 'BODY' } });
    env.chatEl.scrollTop = 300;
    env.chatEl.dispatch('scroll', {});
    env.chatEl.scrollTop = env.chatEl.scrollHeight;
    assert.equal(env.chatEl.scrollTop, 300);
  } finally {
    for (const fn of cleanups) fn();
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
  }
});

test('smart-auto-scroll：首屏 printMessages 在 CHAT_CHANGED 前先滚底时同步一步到位对齐，不先跳底再跳回', () => {
  let chat = [];
  let loaded = false;
  const fullChat = [
    { is_user: false, mes: 'ai 0' },
    { is_user: true, mes: 'u 1' },
    { is_user: false, mes: 'ai 2 long' },
  ];
  const env = createMockChatDom({
    messages: fullChat,
    heights: [700, 300, 1500],
    viewportHeight: 800,
    initialScrollTop: 0,
  });

  // 初始尚未渲染任何消息节点，模拟扩展先于 RA_autoloadchat 启用
  const origQueryAll = env.chatEl.querySelectorAll.bind(env.chatEl);
  const origQuery = env.chatEl.querySelector.bind(env.chatEl);
  env.chatEl.querySelectorAll = sel => (loaded ? origQueryAll(sel) : []);
  env.chatEl.querySelector = sel => (loaded ? origQuery(sel) : null);

  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  globalThis.document = {
    getElementById: id => (id === 'chat' ? env.chatEl : null),
  };
  globalThis.window = {
    innerHeight: 800,
    requestAnimationFrame: () => 1,
    cancelAnimationFrame() {},
  };

  const cleanups = [];
  try {
    smartAutoScroll.enable({
      st: {
        getContext: () => ({
          chat,
          eventTypes: { CHAT_CHANGED: 'CHAT_CHANGED' },
        }),
        on: () => () => {},
      },
      bus,
      onCleanup: fn => cleanups.push(fn),
    });

    // 模拟 printMessages() 渲染完 DOM 并在 CHAT_CHANGED 触发前立刻执行 scrollChatToBottom()
    chat = fullChat;
    loaded = true;
    env.chatEl.scrollTop = env.chatEl.scrollHeight;

    // 第一下 scrollChatToBottom 即被同步拦截，直接一步到位落到 #2 开头 (1000 - 16 = 984)
    assert.equal(env.chatEl.scrollTop, 984);
  } finally {
    for (const fn of cleanups) fn();
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
  }
});

test('smart-auto-scroll：chat:jump-pending 直达目标楼层、defer 抑制误停末楼且非底部写入同步更新 pinnedToBottom', () => {
  const fullChat = [
    { is_user: false, is_system: false, mes: 'greeting' },
    { is_user: true, is_system: false, mes: 'u1' },
    { is_user: false, is_system: false, mes: 'target reply' },
    { is_user: true, is_system: false, mes: 'u2' },
    { is_user: false, is_system: false, mes: 'last ai reply' },
  ];
  const env = createMockChatDom({
    messages: fullChat,
    heights: [400, 200, 900, 200, 700],
    viewportHeight: 800,
    initialScrollTop: 0,
  });

  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  globalThis.document = {
    getElementById: id => (id === 'chat' ? env.chatEl : null),
  };
  globalThis.window = {
    innerHeight: 800,
    requestAnimationFrame: () => 1,
    cancelAnimationFrame() {},
  };

  let onChatChanged = null;
  const cleanups = [];
  try {
    smartAutoScroll.enable({
      st: {
        getContext: () => ({
          chat: fullChat,
          eventTypes: { CHAT_CHANGED: 'CHAT_CHANGED' },
        }),
        computeCurrentChatKey: () => 'char:alice:chat2',
        on: (_ev, fn) => {
          onChatChanged = fn;
          return () => {
            onChatChanged = null;
          };
        },
      },
      bus,
      onCleanup: fn => cleanups.push(fn),
    });

    // 1. 显式跳转意图命中当前激活分支中的历史楼层 #2（高度 900 >= 75% 视口 -> 顶部偏移 16 -> 600 - 16 = 584）
    bus.emit('chat:jump-pending', {
      chatKey: 'char:alice:chat2',
      resolveTarget: () => ({ mesId: 2 }),
    });
    onChatChanged();
    assert.equal(env.chatEl.scrollTop, 584);

    // 跳转稳定期内 ST 异步滚底（scrollOnMediaLoad）必须继续被拦截并停在 #2，绝不拉底
    env.chatEl.scrollTop = env.chatEl.scrollHeight;
    assert.equal(env.chatEl.scrollTop, 584);
    bus.emit('chat:jump-pending', null);

    // 2. 分支尚待展开时返回 { defer: true }，CHAT_CHANGED 绝不提前跳去末条 AI (#4)
    env.chatEl.scrollTop = 100;
    bus.emit('chat:jump-pending', {
      chatKey: 'char:alice:chat2',
      resolveTarget: () => ({ defer: true }),
    });
    onChatChanged();
    assert.equal(env.chatEl.scrollTop, 100);
    // defer 期间依然拦住 ST 滚底
    env.chatEl.scrollTop = env.chatEl.scrollHeight;
    assert.equal(env.chatEl.scrollTop, 100);

    // 分支展开后发出带 stabilize:true 的 chat:explicit-scroll，立刻锁到 #2 并继续拦截滚底
    bus.emit('chat:explicit-scroll', { mesId: 2, offset: null, stabilize: true });
    assert.equal(env.chatEl.scrollTop, 584);
    env.chatEl.scrollTop = 584;
    env.chatEl.scrollTop = env.chatEl.scrollHeight;
    assert.equal(env.chatEl.scrollTop, 584);
    bus.emit('chat:jump-pending', null);

    // 3. 取消对齐后执行非底部 scrollTop 写入，必须同步将 pinnedToBottom 置为 false，防止后续拉底
    bus.emit('chat:explicit-scroll', { mesId: 0 });
    env.chatEl.scrollTop = 0;
    env.chatEl.scrollTop = env.chatEl.scrollHeight;
    assert.equal(env.chatEl.scrollTop, 0);
  } finally {
    bus.emit('chat:jump-pending', null);
    for (const fn of cleanups) fn();
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
  }
});

test('smart-auto-scroll：Shadow DOM 输入框或弹窗激活时的按键不误取消对齐稳定期', () => {
  const fullChat = [
    { is_user: false, is_system: false, mes: 'greeting' },
    { is_user: true, is_system: false, mes: 'u1' },
    { is_user: false, is_system: false, mes: 'long reply' },
  ];
  const env = createMockChatDom({
    messages: fullChat,
    heights: [600, 300, 1200],
    viewportHeight: 800,
    initialScrollTop: 0,
  });

  const winListeners = new Map();
  let popupOpen = false;
  let onChatChanged = null;
  const cleanups = [];

  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  globalThis.document = {
    getElementById: id => (id === 'chat' ? env.chatEl : null),
  };
  globalThis.window = {
    innerHeight: 800,
    requestAnimationFrame: () => 1,
    cancelAnimationFrame() {},
    addEventListener(type, fn) {
      if (!winListeners.has(type)) winListeners.set(type, new Set());
      winListeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      winListeners.get(type)?.delete(fn);
    },
    dispatch(type, evt = {}) {
      for (const fn of winListeners.get(type) || []) fn(evt);
    },
  };

  try {
    smartAutoScroll.enable({
      st: {
        getContext: () => ({
          chat: fullChat,
          eventTypes: { CHAT_CHANGED: 'CHAT_CHANGED' },
        }),
        isPopupOpen: () => popupOpen,
        on: (_ev, fn) => {
          onChatChanged = fn;
          return () => {
            onChatChanged = null;
          };
        },
      },
      bus,
      onCleanup: fn => cleanups.push(fn),
    });

    onChatChanged();
    assert.equal(env.chatEl.scrollTop, 900 - 16);

    // 1. Shadow DOM 输入框内按空格：e.target 为 Shadow Host div，但 composedPath 含 INPUT，应忽略
    globalThis.window.dispatch('keydown', {
      key: ' ',
      target: { tagName: 'DIV' },
      composedPath: () => [{ tagName: 'INPUT' }, { tagName: 'DIV' }],
    });
    env.chatEl.scrollTop = env.chatEl.scrollHeight;
    assert.equal(env.chatEl.scrollTop, 900 - 16);

    // 2. 弹窗开启时按 PageUp：应忽略，不取消对齐锁
    popupOpen = true;
    globalThis.window.dispatch('keydown', {
      key: 'PageUp',
      target: { tagName: 'BODY' },
    });
    env.chatEl.scrollTop = env.chatEl.scrollHeight;
    assert.equal(env.chatEl.scrollTop, 900 - 16);

    // 3. 关闭弹窗后在正文区按 PageUp：正常交出控制权
    popupOpen = false;
    globalThis.window.dispatch('keydown', {
      key: 'PageUp',
      target: { tagName: 'BODY' },
    });
    env.chatEl.scrollTop = 200;
    env.chatEl.scrollTop = env.chatEl.scrollHeight;
    assert.equal(env.chatEl.scrollTop, 200);
  } finally {
    for (const fn of cleanups) fn();
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
  }
});
