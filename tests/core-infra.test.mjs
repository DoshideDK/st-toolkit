import test from 'node:test';
import assert from 'node:assert/strict';

import { bus } from '../core/bus.js';
import { INTERCEPTOR_NAME, SETTINGS_KEY } from '../core/meta.js';
import { registerGenerateInterceptor } from '../core/interceptor.js';
import { getModuleSettings, saveSettings } from '../core/settings.js';
import { registry } from '../core/registry.js';
import { getActiveChatContext, getCurrentChatId, on, onMany, selectCharacterChat } from '../core/st-bridge.js';
import {
  fetchCharacterChatList,
  fetchChatFile,
  mutateChatFileWithRetry,
  saveChatFile,
  splitChatHeader,
} from '../shared/chat-api.js';
import {
  clonePlainData,
  computeFocusScrollTop,
  createKeyedQueue,
  escapeHtml,
  isEditableElement,
  promoteJQueryEventHandlers,
  runConcurrencyPool,
  scrollChatToMessage,
} from '../shared/utils.js';
import {
  acquireKeepAlive,
  getActiveKeepAliveCount,
  releaseKeepAlive,
} from '../shared/keep-alive.js';

function withSilencedConsole(fn) {
  const orig = { log: console.log, warn: console.warn, error: console.error };
  const logs = { log: [], warn: [], error: [] };
  console.log = (...args) => logs.log.push(args);
  console.warn = (...args) => logs.warn.push(args);
  console.error = (...args) => logs.error.push(args);
  const restore = () => {
    console.log = orig.log;
    console.warn = orig.warn;
    console.error = orig.error;
  };
  try {
    const res = fn(logs);
    if (res && typeof res.then === 'function') {
      return res.finally(restore);
    }
    restore();
    return res;
  } catch (err) {
    restore();
    throw err;
  }
}

function withMockSillyTavern(ctx, fn) {
  const prevST = globalThis.SillyTavern;
  const prevDoc = globalThis.document;
  globalThis.SillyTavern = { getContext: () => ctx };
  globalThis.document = {
    head: { appendChild: () => {} },
    getElementById: () => null,
    createElement: () => ({ id: '', rel: '', href: '', remove: () => {} }),
  };
  try {
    return fn();
  } finally {
    globalThis.SillyTavern = prevST;
    globalThis.document = prevDoc;
  }
}

test('EventBus：订阅/退订、once 单次触发与单监听器异常隔离', () => {
  withSilencedConsole(logs => {
    const seen = [];
    const off1 = bus.on('test:bus:event', detail => {
      seen.push(`h1:${detail.v}`);
      throw new Error('listener boom');
    });
    const off2 = bus.on('test:bus:event', detail => {
      seen.push(`h2:${detail.v}`);
    });
    const offOnce = bus.once('test:bus:event', detail => {
      seen.push(`once:${detail.v}`);
    });

    try {
      bus.emit('test:bus:event', { v: 1 });
      bus.emit('test:bus:event', { v: 2 });

      assert.deepEqual(seen, ['h1:1', 'h2:1', 'once:1', 'h1:2', 'h2:2']);
      assert.equal(logs.error.length, 2);
    } finally {
      off1();
      off2();
      offOnce();
    }

    bus.emit('test:bus:event', { v: 3 });
    assert.equal(seen.length, 5);
  });
});

test('registerGenerateInterceptor：顺序执行、异常隔离、注销幂等且不误删同名新处理器', async () => {
  await withSilencedConsole(async logs => {
    const dispatch = globalThis[INTERCEPTOR_NAME];
    assert.equal(typeof dispatch, 'function');

    const trace = [];
    const offA1 = registerGenerateInterceptor('modA', async chat => {
      trace.push('A1');
      chat.push('fromA1');
      throw new Error('modA error');
    });
    const offB = registerGenerateInterceptor('modB', async chat => {
      trace.push('B');
      chat.push('fromB');
    });

    const chat = [];
    await dispatch(chat, 4096, () => {}, 'normal');
    assert.deepEqual(trace, ['A1', 'B']);
    assert.deepEqual(chat, ['fromA1', 'fromB']);
    assert.equal(logs.error.length, 1);

  // 同名重新注册后，调用旧解绑函数不应误删新处理器
  const offA2 = registerGenerateInterceptor('modA', async () => {
    trace.push('A2');
  });
  offA1();

  trace.length = 0;
  await dispatch([], 4096, () => {}, 'normal');
  assert.deepEqual(trace, ['A2', 'B']);

    offA2();
    offB();
    trace.length = 0;
    await dispatch([], 4096, () => {}, 'normal');
    assert.deepEqual(trace, []);
  });
});

test('settings：getModuleSettings 深度克隆默认值、保留已有字段并支持 saveSettings', () => {
  let saveCalls = 0;
  const ctx = {
    extensionSettings: {
      [SETTINGS_KEY]: {
        modules: {
          demo: { enabled: false, custom: 'keep' },
        },
      },
    },
    saveSettingsDebounced: () => {
      saveCalls++;
    },
  };

  withMockSillyTavern(ctx, () => {
    const defaults = { enabled: true, nested: { count: 1 }, list: [1, 2] };
    const existing = getModuleSettings('demo', defaults);
    assert.equal(existing.enabled, false);
    assert.equal(existing.custom, 'keep');
    assert.deepEqual(existing.nested, { count: 1 });

    // 修改返回值不应污染 defaults 模板
    existing.nested.count = 99;
    assert.equal(defaults.nested.count, 1);

    const fresh = getModuleSettings('brand_new', defaults);
    assert.equal(fresh.enabled, true);
    assert.deepEqual(fresh.list, [1, 2]);

    saveSettings();
    assert.equal(saveCalls, 1);
  });
});

test('ModuleRegistry：生命周期、LIFO 清理、enable 失败回滚与 getService 优雅降级', () => {
  let saveCalls = 0;
  const ctx = {
    extensionSettings: {},
    saveSettingsDebounced: () => {
      saveCalls++;
    },
  };

  withSilencedConsole(() => withMockSillyTavern(ctx, () => {
    assert.throws(() => registry.register({}), /缺少 id/);

    const cleanOrder = [];
    const svc = { ping: () => 'pong' };
    const modId = 'test_mod_lifecycle';

    registry.register({
      id: modId,
      name: '测试模块',
      defaultSettings: { enabled: false },
      service: svc,
      enable(modCtx) {
        modCtx.onCleanup(() => cleanOrder.push('first'));
        modCtx.onCleanup(() => {
          cleanOrder.push('second-throws');
          throw new Error('cleanup boom');
        });
        modCtx.onCleanup(() => cleanOrder.push('third'));
      },
      disable() {
        cleanOrder.push('disable-hook');
      },
    });

    assert.throws(() => registry.register({ id: modId, name: '重复' }), /已重复注册/);

    // 未启用时 getService 返回 null
    assert.equal(registry.isEnabled(modId), false);
    assert.equal(registry.getService(modId), null);

    // toggle 启用并持久化
    registry.toggle(modId, true);
    assert.equal(registry.isEnabled(modId), true);
    assert.equal(registry.getService(modId), svc);
    assert.equal(saveCalls, 1);

    // disable 按 LIFO 逆序执行 onCleanup，且单个 disposer 抛错不阻断其余清理
    registry.toggle(modId, false);
    assert.equal(registry.isEnabled(modId), false);
    assert.equal(registry.getService(modId), null);
    assert.deepEqual(cleanOrder, ['disable-hook', 'third', 'second-throws', 'first']);
    assert.equal(saveCalls, 2);

    // enable 抛错时自动回滚已注册的 disposer，保持未启用
    const rollbackTrace = [];
    const failId = 'test_mod_fail_enable';
    registry.register({
      id: failId,
      name: '异常模块',
      defaultSettings: { enabled: false },
      service: { nope: true },
      enable(modCtx) {
        modCtx.onCleanup(() => rollbackTrace.push('rolled-back'));
        throw new Error('enable failed');
      },
    });

    registry.enable(failId);
    assert.equal(registry.isEnabled(failId), false);
    assert.equal(registry.getService(failId), null);
    assert.deepEqual(rollbackTrace, ['rolled-back']);
  }));
});

test('keep-alive 租约中心：并发多租约、重复 acquire 幂等与独立 notify 事件', () => {
  const states = [];
  const notifies = [];
  const offState = bus.on('keepalive:state', d => states.push(d));
  const offNotify = bus.on('keepalive:notify', d => notifies.push(d));

  try {
    const baseCount = getActiveKeepAliveCount();

    acquireKeepAlive('test:lease:a');
    acquireKeepAlive('test:lease:a'); // 重复 acquire 幂等，不重复发状态事件
    acquireKeepAlive('test:lease:b');

    assert.equal(getActiveKeepAliveCount(), baseCount + 2);
    assert.equal(states.length, 2);
    assert.equal(states[1].activeCount, baseCount + 2);

    // 释放 lease:a 并触发通知，此时 lease:b 仍活跃，remaining 应为 baseCount + 1
    releaseKeepAlive('test:lease:a', { notify: true, title: '完成', body: '任务 A' });
    assert.equal(notifies.length, 1);
    assert.equal(notifies[0].leaseId, 'test:lease:a');
    assert.equal(notifies[0].remaining, baseCount + 1);
    assert.equal(states.length, 3);

    // 释放不存在的 lease 不应触发 state 事件
    releaseKeepAlive('test:lease:nonexistent');
    assert.equal(states.length, 3);

    releaseKeepAlive('test:lease:b');
    assert.equal(getActiveKeepAliveCount(), baseCount);
    assert.equal(states.length, 4);
  } finally {
    offState();
    offNotify();
    releaseKeepAlive('test:lease:a');
    releaseKeepAlive('test:lease:b');
  }
});

test('st.onMany 批量解析 eventTypes 订阅并支持一次性解绑', () => {
  const prevST = globalThis.SillyTavern;
  const listeners = new Map();
  globalThis.SillyTavern = {
    getContext: () => ({
      eventTypes: { CHAT_CHANGED: 'chat_changed', MESSAGE_SWIPED: 'msg_swiped' },
      eventSource: {
        on(name, fn) {
          if (!listeners.has(name)) listeners.set(name, new Set());
          listeners.get(name).add(fn);
        },
        removeListener(name, fn) {
          listeners.get(name)?.delete(fn);
        },
      },
    }),
  };

  try {
    let hits = 0;
    const off = onMany(['CHAT_CHANGED', 'MESSAGE_SWIPED', 'custom_event', ''], () => {
      hits += 1;
    });
    assert.equal(listeners.get('chat_changed')?.size, 1);
    assert.equal(listeners.get('msg_swiped')?.size, 1);
    assert.equal(listeners.get('custom_event')?.size, 1);

    for (const set of listeners.values()) {
      for (const fn of set) fn();
    }
    assert.equal(hits, 3);

    off();
    assert.equal(listeners.get('chat_changed')?.size, 0);
    assert.equal(listeners.get('msg_swiped')?.size, 0);
    assert.equal(listeners.get('custom_event')?.size, 0);
  } finally {
    globalThis.SillyTavern = prevST;
  }
});

test('shared/utils escapeHtml 与 computeFocusScrollTop 行为正确', () => {
  assert.equal(escapeHtml('<div title="a&b">\'x\'</div>'), '&lt;div title=&quot;a&amp;b&quot;&gt;&#39;x&#39;&lt;/div&gt;');
  const chatEl = {
    clientHeight: 800,
    scrollHeight: 3000,
    getBoundingClientRect: () => ({ top: 100, height: 800 }),
  };
  const shortMes = { getBoundingClientRect: () => ({ top: 400, height: 200 }) };
  const longMes = { getBoundingClientRect: () => ({ top: 400, height: 700 }) };
  // 短消息预留 min(60, 800*0.15) = 60
  assert.equal(computeFocusScrollTop(chatEl, shortMes, 500), 740);
  // 长消息预留 16
  assert.equal(computeFocusScrollTop(chatEl, longMes, 500), 784);
  // 显式 offset 覆盖
  assert.equal(computeFocusScrollTop(chatEl, shortMes, 500, { offset: 16 }), 784);
});

test('st.getActiveChatContext 与 st.getCurrentChatId 覆盖单角色卡与群聊上下文', () => {
  const charCtx = {
    groupId: null,
    characterId: 0,
    characters: [{ name: 'Alice', avatar: 'alice.png', chat: 'c1.jsonl' }],
    getCurrentChatId: () => 'c1.jsonl',
    getThumbnailUrl: (type, av) => `/thumb/${type}/${av}`,
  };
  assert.equal(getCurrentChatId(charCtx), 'c1.jsonl');
  const charInfo = getActiveChatContext(charCtx);
  assert.equal(charInfo.isGroup, false);
  assert.equal(charInfo.key, 'char:alice.png');
  assert.equal(charInfo.charName, 'Alice');
  assert.equal(charInfo.avatarUrl, 'alice.png');
  assert.equal(charInfo.avatarImg, '/thumb/avatar/alice.png');
  assert.equal(charInfo.currentFile, 'c1');

  const grpCtx = {
    groupId: 'g1',
    groups: [{ id: 'g1', name: '旅团', avatar_url: 'g.png', chat_id: 'gc1.jsonl' }],
  };
  const grpInfo = getActiveChatContext(grpCtx);
  assert.equal(grpInfo.isGroup, true);
  assert.equal(grpInfo.key, 'group:g1');
  assert.equal(grpInfo.charName, '旅团');
  assert.equal(grpInfo.currentFile, 'gc1');
  assert.equal(getActiveChatContext({}), null);
});

test('shared/chat-api：splitChatHeader、单角色/群聊读写与 400 冲突自动重试', async () => {
  assert.deepEqual(splitChatHeader([{ user_name: 'U' }, { mes: 'hi' }]), {
    header: { user_name: 'U' },
    messages: [{ mes: 'hi' }],
  });
  assert.deepEqual(splitChatHeader([{ mes: 'no-header' }]), {
    header: null,
    messages: [{ mes: 'no-header' }],
  });

  const prevFetch = globalThis.fetch;
  const calls = [];
  let saveAttempts = 0;
  const stCtx = { getRequestHeaders: () => ({ 'Content-Type': 'application/json' }) };

  globalThis.fetch = async (url, init) => {
    const body = JSON.parse(init.body);
    calls.push({ url, body, cache: init.cache });
    if (url === '/api/characters/chats') {
      return { ok: true, status: 200, json: async () => [{ file_name: 'c1.jsonl' }] };
    }
    if (url === '/api/chats/get') {
      return { ok: true, status: 200, json: async () => [{ chat_metadata: { v: 1 } }, { mes: 'a' }] };
    }
    if (url === '/api/chats/group/get') {
      return { ok: true, status: 200, json: async () => [{ user_name: 'U' }, { mes: 'g' }] };
    }
    if (url === '/api/chats/save') {
      saveAttempts += 1;
      return { ok: saveAttempts >= 2, status: saveAttempts === 1 ? 400 : 200 };
    }
    if (url === '/api/chats/group/save') {
      return { ok: true, status: 200 };
    }
    throw new Error(`unexpected ${url}`);
  };

  try {
    const list = await fetchCharacterChatList('alice.png', { stCtx });
    assert.equal(list.length, 1);

    const grp = await fetchChatFile({ isGroup: true, fileName: 'g1.jsonl' }, { stCtx });
    assert.equal(grp.messages.length, 1);
    await saveChatFile({ isGroup: true, fileName: 'g1.jsonl' }, { header: grp.header, messages: grp.messages, stCtx });

    const res = await mutateChatFileWithRetry(
      { charName: 'Alice', avatarUrl: 'alice.png', fileName: 'c1.jsonl' },
      ({ messages }) => {
        messages.push({ mes: 'b' });
        return { result: messages.length };
      },
      { stCtx },
    );
    assert.equal(res, 2);
    assert.equal(saveAttempts, 2);
    assert.equal(calls.some(c => c.url === '/api/chats/group/save' && c.body.id === 'g1'), true);
  } finally {
    globalThis.fetch = prevFetch;
  }
});

test('settings：getModuleSettings 递归补齐嵌套默认对象且保留已有子项', () => {
  const ctx = {
    extensionSettings: {
      [SETTINGS_KEY]: {
        modules: {
          deep_mod: {
            enabled: true,
            nested: { a: 99 },
            corrupted: 'bad',
            arr: [1],
          },
        },
      },
    },
    saveSettingsDebounced() {},
  };

  withMockSillyTavern(ctx, () => {
    const s = getModuleSettings('deep_mod', {
      enabled: false,
      nested: { a: 1, b: 2, deep: { c: 3 } },
      corrupted: { ok: true },
      arr: [9, 8],
    });
    assert.equal(s.enabled, true);
    assert.equal(s.nested.a, 99);
    assert.equal(s.nested.b, 2);
    assert.deepEqual(s.nested.deep, { c: 3 });
    assert.deepEqual(s.corrupted, { ok: true });
    assert.deepEqual(s.arr, [1]);
  });
});

test('shared/utils：isEditableElement、createKeyedQueue、runConcurrencyPool 与 promoteJQueryEventHandlers', async () => {
  assert.equal(isEditableElement({ tagName: 'INPUT' }), true);
  assert.equal(isEditableElement({ tagName: 'DIV', isContentEditable: true }), true);
  assert.equal(isEditableElement({ tagName: 'DIV' }), false);

  // createKeyedQueue：同 key 串行、异常不阻断后续任务
  const enqueue = createKeyedQueue();
  const order = [];
  const p1 = enqueue('k1', async () => {
    await new Promise(r => setTimeout(r, 10));
    order.push('a1');
    throw new Error('boom');
  });
  const p2 = enqueue('k1', async () => {
    order.push('a2');
    return 'ok';
  });
  await assert.rejects(p1, /boom/);
  assert.equal(await p2, 'ok');
  assert.deepEqual(order, ['a1', 'a2']);

  // runConcurrencyPool：限流与 AbortSignal 支持
  let inFlight = 0;
  let peak = 0;
  const out = await runConcurrencyPool(
    [1, 2, 3, 4, 5],
    async n => {
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      await new Promise(r => setTimeout(r, 5));
      inFlight -= 1;
      return n * 2;
    },
    { concurrency: 2 },
  );
  assert.equal(peak <= 2, true);
  assert.deepEqual(out.sort((a, b) => a - b), [2, 4, 6, 8, 10]);

  // promoteJQueryEventHandlers：将目标命名空间处理器置顶
  const events = {
    click: [{ namespace: 'native' }, { namespace: 'ours', id: 1 }, { namespace: 'ours', id: 2 }],
  };
  const prevDollar = globalThis.$;
  globalThis.$ = { _data: () => events };
  try {
    assert.equal(promoteJQueryEventHandlers({}, 'click', '.ours'), true);
    assert.deepEqual(
      events.click.map(e => e.namespace),
      ['ours', 'ours', 'native'],
    );
  } finally {
    globalThis.$ = prevDollar;
  }

  // clonePlainData：深拷贝并剥离 Proxy，避免 structuredClone 抛 DataCloneError
  const proxied = new Proxy({ a: 1, nested: new Proxy([1, { b: 2 }], {}) }, {});
  assert.throws(() => structuredClone(proxied));
  const plain = clonePlainData(proxied);
  assert.deepEqual(plain, { a: 1, nested: [1, { b: 2 }] });
  assert.deepEqual(structuredClone(plain), plain);
  assert.equal(clonePlainData(null), null);
  assert.equal(clonePlainData(undefined), undefined);
});

test('st-bridge selectCharacterChat：跨角色非默认聊天单步直达，同角色切聊于 CHAT_LOADED 即刻返回不被慢保存阻塞', async () => {
  const listeners = new Map();
  let openCalls = 0;
  let selectCalls = 0;
  let loadedChatName = '';
  let charEditCalls = 0;

  const ctx = {
    characterId: 0,
    groupId: null,
    characters: [
      { name: 'Alice', avatar: 'alice.png', chat: 'a_chat1' },
      { name: 'Bob', avatar: 'bob.png', chat: 'b_default' },
    ],
    eventTypes: { CHAT_LOADED: 'chatLoaded' },
    eventSource: {
      on(ev, fn) {
        if (!listeners.has(ev)) listeners.set(ev, new Set());
        listeners.get(ev).add(fn);
      },
      removeListener(ev, fn) {
        listeners.get(ev)?.delete(fn);
      },
      emit(ev) {
        for (const fn of [...(listeners.get(ev) || [])]) fn();
      },
    },
    getCurrentChatId: () => ctx.characters[ctx.characterId]?.chat || '',
    selectCharacterById: async id => {
      selectCalls++;
      ctx.characterId = id;
      loadedChatName = ctx.characters[id].chat;
    },
    openCharacterChat: async fileName => {
      openCalls++;
      ctx.characters[ctx.characterId].chat = fileName;
      ctx.eventSource.emit('chatLoaded');
      // 模拟酒馆尾部慢速 createOrEditCharacter 网络请求，不应阻塞 selectCharacterChat 返回
      await new Promise(r => setTimeout(r, 80));
    },
    saveSettingsDebounced: () => {},
  };

  const prevST = globalThis.SillyTavern;
  const prevDoc = globalThis.document;
  globalThis.SillyTavern = { getContext: () => ctx };
  globalThis.document = { body: { classList: { contains: () => false } } };
  try {
    // 1. 跨角色切到 Bob 的非默认聊天 b_target：提前写入 ch.chat，单次 selectCharacterById 直达，零 openCharacterChat
    const okCross = await selectCharacterChat(1, 'b_target', {
      switchMenu: false,
      waitForCharacterSync: true,
      loadNative: async () => ({
        setActiveCharacter: () => {},
        setActiveGroup: () => {},
        createOrEditCharacter: async () => {
          charEditCalls++;
        },
      }),
    });
    assert.equal(okCross, true);
    assert.equal(selectCalls, 1);
    assert.equal(openCalls, 0);
    assert.equal(loadedChatName, 'b_target');
    assert.equal(charEditCalls, 1);

    // 2. 同角色切到 b_other：收到 CHAT_LOADED 立即返回，不等 80ms 尾部慢请求
    const t0 = Date.now();
    const okSame = await selectCharacterChat(1, 'b_other', { switchMenu: false });
    const elapsed = Date.now() - t0;
    assert.equal(okSame, true);
    assert.equal(openCalls, 1);
    assert.equal(ctx.characters[1].chat, 'b_other');
    assert.equal(elapsed < 60, true);
  } finally {
    globalThis.SillyTavern = prevST;
    globalThis.document = prevDoc;
  }
});

test('st-bridge on 键名映射与 selectCharacterChat 浅加载/回滚/表单竞态防护', async () => {
  const listeners = new Map();
  let charEditCalls = 0;

  const ctx = {
    characterId: 0,
    groupId: null,
    characters: [
      { name: 'Alice', avatar: 'alice.png', chat: 'a_chat1' },
      { name: 'Bob', avatar: 'bob.png', chat: 'b_default', shallow: true },
      { name: 'Cara', avatar: 'cara.png', chat: 'c_default', shallow: true },
    ],
    eventTypes: { CHAT_CHANGED: 'chat_id_changed' },
    eventSource: {
      on(ev, fn) {
        if (!listeners.has(ev)) listeners.set(ev, new Set());
        listeners.get(ev).add(fn);
      },
      removeListener(ev, fn) {
        listeners.get(ev)?.delete(fn);
      },
      emit(ev, ...args) {
        for (const fn of [...(listeners.get(ev) || [])]) fn(...args);
      },
    },
    getCurrentChatId: () => ctx.characters[ctx.characterId]?.chat || '',
    selectCharacterById: async id => {
      if (id === 1) {
        ctx.characterId = 1;
        ctx.characters[1] = { name: 'Bob', avatar: 'bob.png', chat: ctx.characters[1].chat };
      } else if (id === 2) {
        // 模拟 unshallow 替换了数组槽位对象，但随后切卡失败仍停留在旧角色
        ctx.characters[2] = { name: 'Cara', avatar: 'cara.png', chat: ctx.characters[2].chat };
      }
    },
    saveSettingsDebounced: () => {},
  };

  let formAction = 'editcharacter';
  let formAvatar = '';
  let selectedChatPole = '';
  const mockJq = sel => ({
    attr: name => (sel === '#form_create' && name === 'actiontype' ? formAction : ''),
    val: v => {
      if (sel === '#avatar_url_pole') return formAvatar;
      if (sel === '#selected_chat_pole') {
        if (v !== undefined) selectedChatPole = v;
        return selectedChatPole;
      }
      return '';
    },
  });

  const prevST = globalThis.SillyTavern;
  const prevDoc = globalThis.document;
  const prevJq = globalThis.$;
  globalThis.SillyTavern = { getContext: () => ctx };
  globalThis.document = { body: { classList: { contains: () => false } } };
  globalThis.$ = mockJq;
  try {
    // 1. st.on 支持 eventTypes 键名自动映射为真实事件名，且解绑精准移除
    let chatChangedHits = 0;
    const off = on('CHAT_CHANGED', () => {
      chatChangedHits++;
    });
    assert.equal(listeners.get('chat_id_changed')?.size, 1);
    assert.equal(listeners.has('CHAT_CHANGED'), false);
    ctx.eventSource.emit('chat_id_changed');
    assert.equal(chatChangedHits, 1);
    off();
    ctx.eventSource.emit('chat_id_changed');
    assert.equal(chatChangedHits, 1);

    // 2. shallow 角色命中默认聊天时不触发多余 createOrEditCharacter 整卡写盘
    const okDefault = await selectCharacterChat(1, 'b_default', {
      switchMenu: false,
      waitForCharacterSync: true,
      loadNative: async () => ({
        setActiveCharacter: () => {},
        setActiveGroup: () => {},
        createOrEditCharacter: async () => {
          charEditCalls++;
        },
      }),
    });
    assert.equal(okDefault, true);
    assert.equal(charEditCalls, 0);

    // 3. 切卡失败且 characters[2] 已被 unshallow 替换引用时，回滚须作用在新对象上
    const okFail = await selectCharacterChat(2, 'c_other', {
      switchMenu: false,
      waitForCharacterSync: true,
      loadNative: async () => ({}),
    });
    assert.equal(okFail, false);
    assert.equal(ctx.characters[2].chat, 'c_default');

    // 4. 表单 #avatar_url_pole 为空串或 await loadNative 期间表单切换时，绝不误调 createOrEditCharacter
    ctx.characterId = 0;
    formAvatar = '';
    await selectCharacterChat(1, 'b_new', {
      switchMenu: false,
      waitForCharacterSync: true,
      loadNative: async () => ({
        setActiveCharacter: () => {},
        setActiveGroup: () => {},
        createOrEditCharacter: async () => {
          charEditCalls++;
        },
      }),
    });
    assert.equal(charEditCalls, 0);

    ctx.characterId = 0;
    ctx.characters[1].chat = 'b_default';
    formAvatar = 'bob.png';
    await selectCharacterChat(1, 'b_race', {
      switchMenu: false,
      waitForCharacterSync: true,
      loadNative: async () => {
        // 模拟异步加载期间用户把表单切到了别的角色
        formAvatar = 'alice.png';
        return {
          setActiveCharacter: () => {},
          setActiveGroup: () => {},
          createOrEditCharacter: async () => {
            charEditCalls++;
          },
        };
      },
    });
    assert.equal(charEditCalls, 0);
  } finally {
    globalThis.SillyTavern = prevST;
    globalThis.document = prevDoc;
    if (prevJq === undefined) delete globalThis.$;
    else globalThis.$ = prevJq;
  }
});

test('scrollChatToMessage：次帧 rAF 尊重用户手动滚动且高亮仅触发一次', () => {
  let scrollTop = 0;
  let flashAddCount = 0;
  const classSet = new Set();
  const rafQueue = new Map();
  let nextRafId = 1;

  const chatEl = {
    clientHeight: 800,
    scrollHeight: 2400,
    get scrollTop() {
      return scrollTop;
    },
    set scrollTop(v) {
      scrollTop = v;
    },
    getBoundingClientRect: () => ({ top: 0, height: 800 }),
  };
  const mesEl = {
    offsetWidth: 400,
    classList: {
      add(c) {
        classSet.add(c);
        flashAddCount++;
      },
      remove(c) {
        classSet.delete(c);
      },
    },
    getBoundingClientRect: () => ({ top: 900 - scrollTop, height: 900 }),
  };

  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  globalThis.document = {
    getElementById: id => (id === 'chat' ? chatEl : null),
    querySelector: sel => (sel === '#chat > .mes[mesid="2"]' ? mesEl : null),
  };
  globalThis.window = {
    requestAnimationFrame(fn) {
      const id = nextRafId++;
      rafQueue.set(id, fn);
      return id;
    },
    cancelAnimationFrame(id) {
      rafQueue.delete(id);
    },
    setTimeout: () => 1,
  };

  try {
    const ok = scrollChatToMessage(2, { flashClass: 'flash-hit', stabilize: true });
    assert.equal(ok, true);
    assert.equal(scrollTop, 884);
    assert.equal(flashAddCount, 1);

    // 模拟用户在首帧后手动滚到顶部，次帧 rAF 不得强拉回 884，也不得重复闪烁
    scrollTop = 120;
    for (const fn of [...rafQueue.values()]) fn();
    assert.equal(scrollTop, 120);
    assert.equal(flashAddCount, 1);
  } finally {
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
  }
});
