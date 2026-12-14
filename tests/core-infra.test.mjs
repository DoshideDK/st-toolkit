import test from 'node:test';
import assert from 'node:assert/strict';

import { bus } from '../core/bus.js';
import { INTERCEPTOR_NAME, SETTINGS_KEY } from '../core/meta.js';
import { registerGenerateInterceptor } from '../core/interceptor.js';
import { getModuleSettings, saveSettings } from '../core/settings.js';
import { registry } from '../core/registry.js';
import { onMany } from '../core/st-bridge.js';
import { computeFocusScrollTop, escapeHtml } from '../shared/utils.js';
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
