import test from 'node:test';
import assert from 'node:assert/strict';

import {
  BRANCH_TAIL_KEY,
  deleteChatMessage,
  retryMessageAsNewSwipe,
  triggerAutoSendAfterUserSwipe,
} from '../modules/global-swipe/actions.js';

function createMockModCtx({
  bgService = null,
  singleCharReady = true,
  nativeBusy = false,
  generateImpl = null,
} = {}) {
  const calls = {
    bgSubmit: [],
    nativeGenerate: [],
  };

  const stCtx = {
    generate:
      generateImpl ||
      ((type, opts) => {
        calls.nativeGenerate.push({ type, opts });
        return Promise.resolve();
      }),
  };

  const modCtx = {
    st: {
      getContext: () => stCtx,
      isSingleCharChatReady: () => singleCharReady,
      isNativeBusy: () => nativeBusy,
    },
    getService: id => {
      if (id !== 'background-generate') return null;
      if (bgService === 'default') {
        return {
          submitSend: async (text, opts) => {
            calls.bgSubmit.push({ text, opts });
            return { taskId: 'bg_send_1', startedIso: '2026-01-01T00:00:00.000Z' };
          },
        };
      }
      return bgService;
    },
  };

  return { modCtx, calls };
}

test('triggerAutoSendAfterUserSwipe：后台生成启用且单角色卡就绪时优先走 skipUserMessage', async () => {
  const { modCtx, calls } = createMockModCtx({ bgService: 'default', singleCharReady: true });

  const ok = await triggerAutoSendAfterUserSwipe(modCtx);

  assert.equal(ok, true);
  assert.deepEqual(calls.bgSubmit, [{ text: '', opts: { skipUserMessage: true } }]);
  assert.equal(calls.nativeGenerate.length, 0);
});

test('triggerAutoSendAfterUserSwipe：未启用后台生成时降级调用原生 generate(normal, automatic_trigger)', async () => {
  const { modCtx, calls } = createMockModCtx({ bgService: null, singleCharReady: true });

  const ok = await triggerAutoSendAfterUserSwipe(modCtx);

  assert.equal(ok, true);
  assert.equal(calls.bgSubmit.length, 0);
  assert.deepEqual(calls.nativeGenerate, [{ type: 'normal', opts: { automatic_trigger: true } }]);
});

test('triggerAutoSendAfterUserSwipe：非单角色卡（如群聊）跳过后台生成并降级原生发送', async () => {
  const { modCtx, calls } = createMockModCtx({ bgService: 'default', singleCharReady: false });

  const ok = await triggerAutoSendAfterUserSwipe(modCtx);

  assert.equal(ok, true);
  assert.equal(calls.bgSubmit.length, 0);
  assert.deepEqual(calls.nativeGenerate, [{ type: 'normal', opts: { automatic_trigger: true } }]);
});

test('triggerAutoSendAfterUserSwipe：后台生成未启动（返回 null）时降级原生发送', async () => {
  const bgCalls = [];
  const { modCtx, calls } = createMockModCtx({
    singleCharReady: true,
    bgService: {
      submitSend: async (text, opts) => {
        bgCalls.push({ text, opts });
        return null;
      },
    },
  });

  const ok = await triggerAutoSendAfterUserSwipe(modCtx);

  assert.equal(ok, true);
  assert.deepEqual(bgCalls, [{ text: '', opts: { skipUserMessage: true } }]);
  assert.deepEqual(calls.nativeGenerate, [{ type: 'normal', opts: { automatic_trigger: true } }]);
});

test('triggerAutoSendAfterUserSwipe：原生忙碌且后台生成不可用时不重复触发', async () => {
  const { modCtx, calls } = createMockModCtx({
    bgService: null,
    singleCharReady: false,
    nativeBusy: true,
  });

  const ok = await triggerAutoSendAfterUserSwipe(modCtx);

  assert.equal(ok, false);
  assert.equal(calls.nativeGenerate.length, 0);
});

function installMinimalDomMocks() {
  const prev = {
    $: globalThis.$,
    window: globalThis.window,
    document: globalThis.document,
    toastr: globalThis.toastr,
  };

  const makeEmptyJq = () => ({
    length: 0,
    find: () => makeEmptyJq(),
    attr: () => makeEmptyJq(),
    text: () => makeEmptyJq(),
    html: () => makeEmptyJq(),
    remove: () => makeEmptyJq(),
    first: () => makeEmptyJq(),
  });
  globalThis.$ = () => makeEmptyJq();
  globalThis.window = {
    requestAnimationFrame: cb => {
      cb();
      return 1;
    },
    setTimeout,
    clearTimeout,
  };
  globalThis.document = {
    getElementById: () => null,
    querySelector: () => null,
    querySelectorAll: () => [],
  };
  const toastInfos = [];
  globalThis.toastr = {
    info: msg => toastInfos.push(msg),
    warning: msg => toastInfos.push(msg),
  };

  return {
    toastInfos,
    restore: () => {
      globalThis.$ = prev.$;
      globalThis.window = prev.window;
      globalThis.document = prev.document;
      globalThis.toastr = prev.toastr;
    },
  };
}

test('retryMessageAsNewSwipe：用户消息克隆内容开新 Swipe、依赖分支收起旧后续并自动触发后台回复', async () => {
  const env = installMinimalDomMocks();
  try {
    const bgSubmitCalls = [];
    const emittedEvents = [];
    let savedCount = 0;

    const userMsg = {
      is_user: true,
      is_system: false,
      mes: '你好世界',
      send_date: '2026-01-01 10:00',
      extra: { tag: 'v1' },
    };
    const aiTail = {
      is_user: false,
      is_system: false,
      mes: '旧回复',
      send_date: '2026-01-01 10:01',
      extra: {},
    };
    const chat = [userMsg, aiTail];

    const stCtx = {
      chat,
      chatMetadata: { tainted: true },
      eventTypes: { MESSAGE_SWIPED: 'MESSAGE_SWIPED' },
      eventSource: {
        emit: async (ev, id) => {
          emittedEvents.push({ ev, id });
        },
      },
      humanizedDateTime: () => '2026-01-01 10:05',
      saveChat: async () => {
        savedCount++;
      },
    };

    const modCtx = {
      settings: { branchMode: 'dependency' },
      bus: { emit: () => {} },
      st: {
        getContext: () => stCtx,
        computeCurrentChatKey: () => 'char:test:chat1',
        loadNativeModules: async () => ({ redisplayChat: async () => {} }),
        refreshSwipeUI: () => {},
        isSingleCharChatReady: () => true,
        isNativeBusy: () => false,
        ensureMessageSwipesInitialized: msg => {
          if (!Array.isArray(msg.swipes) || msg.swipes.length === 0) {
            msg.swipes = [msg.mes ?? ''];
            msg.swipe_id = 0;
          }
          if (!Array.isArray(msg.swipe_info)) {
            msg.swipe_info = [{ send_date: msg.send_date, extra: structuredClone(msg.extra || {}) }];
          }
        },
      },
      getService: id => {
        if (id !== 'background-generate') return null;
        return {
          isPreppingPrompt: () => false,
          submitSend: async (text, opts) => {
            bgSubmitCalls.push({ text, opts });
            return { taskId: 'bg_send_retry', startedIso: '2026-01-01T10:05:00.000Z' };
          },
        };
      },
    };

    const ok = await retryMessageAsNewSwipe(modCtx, 0);

    assert.equal(ok, true);
    assert.equal(chat.length, 1);
    assert.equal(userMsg.swipes.length, 2);
    assert.equal(userMsg.swipe_id, 1);
    assert.equal(userMsg.swipes[0], '你好世界');
    assert.equal(userMsg.swipes[1], '你好世界');
    assert.equal(userMsg.mes, '你好世界');
    assert.equal(userMsg.swipe_info[0][BRANCH_TAIL_KEY].length, 1);
    assert.equal(userMsg.swipe_info[0][BRANCH_TAIL_KEY][0].mes, '旧回复');
    assert.equal(savedCount, 1);
    assert.deepEqual(emittedEvents, [{ ev: 'MESSAGE_SWIPED', id: 0 }]);
    assert.deepEqual(bgSubmitCalls, [{ text: '', opts: { skipUserMessage: true } }]);
  } finally {
    env.restore();
  }
});

test('retryMessageAsNewSwipe：末层 AI 未启用后台生成且处于非末条 Swipe 时，先跳到末条再调原生 swipe.right()', async () => {
  const env = installMinimalDomMocks();
  try {
    let swipeRightCalled = 0;
    const aiMsg = {
      is_user: false,
      is_system: false,
      mes: '第一条回复',
      swipes: ['第一条回复', '第二条回复', '第三条回复'],
      swipe_id: 0,
      swipe_info: [{ extra: {} }, { extra: {} }, { extra: {} }],
      extra: {},
    };
    const stCtx = {
      chat: [{ is_user: true, mes: 'hi', extra: {} }, aiMsg],
      chatMetadata: { tainted: true },
      swipe: {
        right: () => {
          swipeRightCalled++;
          return Promise.resolve();
        },
      },
    };
    const modCtx = {
      settings: { branchMode: 'dependency' },
      bus: { emit: () => {} },
      st: {
        getContext: () => stCtx,
        computeCurrentChatKey: () => 'char:test:chat1',
        isSingleCharChatReady: () => false,
        isNativeBusy: () => false,
        ensureMessageSwipesInitialized: () => {},
      },
      getService: () => null,
    };

    const ok = await retryMessageAsNewSwipe(modCtx, 1);

    assert.equal(ok, true);
    assert.equal(aiMsg.swipe_id, 2);
    assert.equal(swipeRightCalled, 1);
  } finally {
    env.restore();
  }
});

test('deleteChatMessage：调用原生 deleteMessage 删除本层并遵循 confirm_message_delete 设置', async () => {
  const deleted = [];
  const modCtx = {
    st: {
      getContext: () => ({
        chat: [{ mes: 'a' }, { mes: 'b' }],
        powerUserSettings: { confirm_message_delete: true },
        deleteMessage: async (id, swipeIdx, askConfirm) => {
          deleted.push({ id, swipeIdx, askConfirm });
        },
      }),
    },
  };

  const ok = await deleteChatMessage(modCtx, 1);

  assert.equal(ok, true);
  assert.deepEqual(deleted, [{ id: 1, swipeIdx: undefined, askConfirm: true }]);
});
