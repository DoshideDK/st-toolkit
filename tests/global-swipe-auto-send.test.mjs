import test from 'node:test';
import assert from 'node:assert/strict';

import {
  BRANCH_TAIL_KEY,
  PREFIX_HIDDEN_KEY,
  deleteChatMessage,
  duplicateMessageAsNewSwipe,
  handleHistoricalSwipeClick,
  hideCurrentBranchMessages,
  retryMessageAsNewSwipe,
  triggerAutoSendAfterUserSwipe,
  unhideCurrentBranchMessages,
} from '../modules/global-swipe/actions.js';
import { enhanceHideUnhideSlashCommands } from '../modules/global-swipe/index.js';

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

test('deleteChatMessage：单条 Swipe 时退化调用原生 deleteMessage 删除本层并遵循 confirm_message_delete 设置', async () => {
  const deleted = [];
  const modCtx = {
    st: {
      getContext: () => ({
        chat: [{ mes: 'a' }, { mes: 'b', swipes: ['b'], swipe_id: 0 }],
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

test('deleteChatMessage：多条 Swipe 时仅删除当前 Swipe（含依赖分支切换）而不删除整层', async () => {
  const env = installMinimalDomMocks();
  try {
    let nativeDeleteCalls = 0;
    let saveCalls = 0;
    const deletedEvents = [];
    const aiMsg = {
      name: 'Alice',
      is_user: false,
      is_system: false,
      mes: '回复 B',
      swipe_id: 1,
      swipes: ['回复 A', '回复 B'],
      swipe_info: [
        {
          extra: { tag: 'a' },
          [BRANCH_TAIL_KEY]: [{ name: 'User', is_user: true, is_system: false, mes: '分支 A 后续', extra: {} }],
        },
        { extra: { tag: 'b' } },
      ],
      extra: { tag: 'b' },
    };
    const chat = [
      { name: 'User', is_user: true, is_system: false, mes: '你好', extra: {} },
      aiMsg,
      { name: 'User', is_user: true, is_system: false, mes: '分支 B 后续', extra: {} },
    ];

    const stCtx = {
      chat,
      chatMetadata: { tainted: false },
      powerUserSettings: { confirm_message_delete: false },
      eventTypes: {
        MESSAGE_SWIPED: 'MESSAGE_SWIPED',
        MESSAGE_SWIPE_DELETED: 'MESSAGE_SWIPE_DELETED',
      },
      eventSource: {
        emit: async (ev, payload) => {
          if (ev === 'MESSAGE_SWIPE_DELETED') deletedEvents.push(payload);
        },
      },
      updateMessageBlock: () => {},
      deleteMessage: async () => {
        nativeDeleteCalls++;
      },
      saveChat: async () => {
        saveCalls++;
      },
    };

    const modCtx = {
      settings: { branchMode: 'dependency' },
      bus: { emit: () => {} },
      st: {
        getContext: () => stCtx,
        computeCurrentChatKey: () => 'char:alice:chat1',
        loadNativeModules: async () => ({ redisplayChat: async () => {} }),
        refreshSwipeUI: () => {},
        isNativeBusy: () => false,
        ensureMessageSwipesInitialized: () => {},
      },
      getService: () => null,
    };

    const ok = await deleteChatMessage(modCtx, 1);

    assert.equal(ok, true);
    assert.equal(nativeDeleteCalls, 0);
    assert.equal(aiMsg.swipes.length, 1);
    assert.deepEqual(aiMsg.swipes, ['回复 A']);
    assert.equal(aiMsg.swipe_id, 0);
    assert.equal(aiMsg.mes, '回复 A');
    assert.deepEqual(
      chat.map(m => m.mes),
      ['你好', '回复 A', '分支 A 后续'],
    );
    assert.equal(stCtx.chatMetadata.tainted, true);
    assert.equal(deletedEvents.length, 1);
    assert.deepEqual(deletedEvents[0], { messageId: 1, swipeId: 1, newSwipeId: 0 });
    assert.ok(saveCalls >= 1);
  } finally {
    env.restore();
  }
});

test('deleteChatMessage：多条 Swipe 且开启删除确认时，用户取消则不删除', async () => {
  const env = installMinimalDomMocks();
  try {
    let popupCalls = 0;
    const msg = {
      is_user: true,
      is_system: false,
      mes: 'U1',
      swipe_id: 0,
      swipes: ['U1', 'U2'],
      swipe_info: [{ extra: {} }, { extra: {} }],
      extra: {},
    };
    const modCtx = {
      settings: { branchMode: 'dependency' },
      bus: { emit: () => {} },
      st: {
        getContext: () => ({
          chat: [msg],
          powerUserSettings: { confirm_message_delete: true },
          POPUP_TYPE: { CONFIRM: 'confirm' },
          POPUP_RESULT: { AFFIRMATIVE: 1, NEGATIVE: 0 },
          callGenericPopup: async () => {
            popupCalls++;
            return 0;
          },
        }),
      },
    };

    const ok = await deleteChatMessage(modCtx, 0);

    assert.equal(ok, false);
    assert.equal(popupCalls, 1);
    assert.equal(msg.swipes.length, 2);
  } finally {
    env.restore();
  }
});

test('duplicateMessageAsNewSwipe：用户与 AI 消息均可复制为新 Swipe、收起原分支且不自动触发生成', async () => {
  const env = installMinimalDomMocks();
  try {
    let bgCalls = 0;
    let nativeGenCalls = 0;
    let saveCalls = 0;

    const userMsg = {
      is_user: true,
      is_system: false,
      mes: '用户原句',
      send_date: '2026-01-01 10:00',
      extra: { k: 'u' },
    };
    const aiMsg = {
      is_user: false,
      is_system: false,
      mes: 'AI 原回复',
      send_date: '2026-01-01 10:01',
      gen_started: '2026-01-01T10:00:50.000Z',
      gen_finished: '2026-01-01T10:01:00.000Z',
      extra: { k: 'a' },
    };
    const chat = [userMsg, aiMsg];

    const stCtx = {
      chat,
      chatMetadata: { tainted: false },
      eventTypes: { MESSAGE_SWIPED: 'MESSAGE_SWIPED' },
      eventSource: { emit: async () => {} },
      humanizedDateTime: () => '2026-01-01 10:10',
      generate: () => {
        nativeGenCalls++;
      },
      saveChat: async () => {
        saveCalls++;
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
            msg.swipe_info = [
              {
                send_date: msg.send_date,
                gen_started: msg.gen_started,
                gen_finished: msg.gen_finished,
                extra: structuredClone(msg.extra || {}),
              },
            ];
          }
        },
      },
      getService: id => {
        if (id !== 'background-generate') return null;
        return {
          isPreppingPrompt: () => false,
          submitSend: async () => {
            bgCalls++;
            return { taskId: 'unexpected' };
          },
          submitSwipe: async () => {
            bgCalls++;
            return 'unexpected';
          },
        };
      },
    };

    // 1. 复制 AI 消息为新 Swipe
    const okAi = await duplicateMessageAsNewSwipe(modCtx, 1);
    assert.equal(okAi, true);
    assert.equal(aiMsg.swipes.length, 2);
    assert.equal(aiMsg.swipe_id, 1);
    assert.deepEqual(aiMsg.swipes, ['AI 原回复', 'AI 原回复']);
    assert.equal(aiMsg.gen_started, undefined);
    assert.equal(aiMsg.swipe_info[0].gen_started, '2026-01-01T10:00:50.000Z');
    assert.equal(bgCalls, 0);
    assert.equal(nativeGenCalls, 0);

    // 2. 复制用户消息为新 Swipe（依赖分支模式下自动收起后面的 AI 楼层）
    const okUser = await duplicateMessageAsNewSwipe(modCtx, 0);
    assert.equal(okUser, true);
    assert.equal(chat.length, 1);
    assert.equal(userMsg.swipes.length, 2);
    assert.equal(userMsg.swipe_id, 1);
    assert.deepEqual(userMsg.swipes, ['用户原句', '用户原句']);
    assert.equal(userMsg.swipe_info[0][BRANCH_TAIL_KEY].length, 1);
    assert.equal(userMsg.swipe_info[0][BRANCH_TAIL_KEY][0].mes, 'AI 原回复');
    assert.equal(bgCalls, 0);
    assert.equal(nativeGenCalls, 0);
    assert.equal(saveCalls, 2);
  } finally {
    env.restore();
  }
});

test('hide/unhideCurrentBranchMessages & enhanceHideUnhideSlashCommands：/hide all 与 /unhide all 仅操作当前分支，不影响其他 Swipe 分支与 isSmallSys', async () => {
  const env = installMinimalDomMocks();
  try {
    let saveCalls = 0;
    const origHideCalls = [];
    const origUnhideCalls = [];
    let afterChangeCalls = 0;

    const otherSwipeTailMsg = {
      name: 'Alice',
      is_user: false,
      is_system: true,
      mes: '其他 Swipe 分支里的隐藏楼层',
      extra: {},
    };
    const chat = [
      { name: 'System', is_user: false, is_system: true, mes: '小系统提示', extra: { isSmallSys: true } },
      { name: 'User', is_user: true, is_system: true, mes: '隐藏的用户消息', extra: {} },
      {
        name: 'Alice',
        is_user: false,
        is_system: true,
        mes: '隐藏的 AI 消息',
        swipe_id: 0,
        swipes: ['隐藏的 AI 消息', '另一分支 AI'],
        swipe_info: [
          { extra: {} },
          {
            extra: {},
            [PREFIX_HIDDEN_KEY]: [1],
            [BRANCH_TAIL_KEY]: [otherSwipeTailMsg],
          },
        ],
        extra: {},
      },
      { name: 'User', is_user: true, is_system: false, mes: '可见消息', extra: {} },
    ];

    const origHideEnumProvider = () => [{ value: '0', description: 'msg 0' }];
    const origUnhideEnumProvider = () => [{ value: '0', description: 'msg 0' }];
    const hideCmd = {
      name: 'hide',
      callback: async (args, value) => {
        origHideCalls.push({ args, value });
        return 'orig-hide';
      },
      unnamedArgumentList: [
        {
          description: 'message index or range',
          typeList: ['number', 'range'],
          enumProvider: origHideEnumProvider,
        },
      ],
    };
    const unhideCmd = {
      name: 'unhide',
      callback: async (args, value) => {
        origUnhideCalls.push({ args, value });
        return 'orig-unhide';
      },
      unnamedArgumentList: [
        {
          description: 'message index or range',
          typeList: ['number', 'range'],
          enumProvider: origUnhideEnumProvider,
        },
      ],
    };

    const stCtx = {
      chat,
      SlashCommandParser: { commands: { hide: hideCmd, unhide: unhideCmd } },
      ARGUMENT_TYPE: { SUBCOMMAND: 'subcommand' },
      SlashCommandEnumValue: class {
        constructor(value, description, type, typeIcon) {
          this.value = value;
          this.description = description;
          this.type = type;
          this.typeIcon = typeIcon;
        }
      },
      saveChat: async () => {
        saveCalls++;
      },
    };

    const modCtx = {
      st: {
        getContext: () => stCtx,
        computeCurrentChatKey: () => 'char:alice:chat1',
        refreshSwipeUI: () => {},
      },
      getService: () => null,
    };

    const cleanup = enhanceHideUnhideSlashCommands(modCtx, {
      onAfterChange: () => {
        afterChangeCalls++;
      },
    });

    // 1. 校验两个命令的自动补全均包含 all
    assert.equal(hideCmd.unnamedArgumentList[0].enumProvider()[0].value, 'all');
    assert.equal(unhideCmd.unnamedArgumentList[0].enumProvider()[0].value, 'all');
    assert.equal(hideCmd.unnamedArgumentList[0].typeList.includes('subcommand'), true);
    assert.equal(unhideCmd.unnamedArgumentList[0].typeList.includes('subcommand'), true);

    // 2. 非 all 参数透传原回调
    assert.equal(await hideCmd.callback({ name: '' }, '1-2'), 'orig-hide');
    assert.equal(await unhideCmd.callback({ name: '' }, '1-2'), 'orig-unhide');
    assert.deepEqual(origHideCalls, [{ args: { name: '' }, value: '1-2' }]);
    assert.deepEqual(origUnhideCalls, [{ args: { name: '' }, value: '1-2' }]);

    // 3. /unhide all 仅取消隐藏当前分支的非 isSmallSys 楼层
    assert.equal(await unhideCmd.callback({}, 'all'), '');
    assert.equal(chat[0].is_system, true); // isSmallSys 保持不变
    assert.equal(chat[1].is_system, false);
    assert.equal(chat[2].is_system, false);
    assert.equal(chat[3].is_system, false);
    assert.deepEqual(chat[2].swipe_info[1][PREFIX_HIDDEN_KEY], [1]);
    assert.equal(chat[2].swipe_info[1][BRANCH_TAIL_KEY][0].is_system, true);
    assert.equal(saveCalls, 1);
    assert.equal(afterChangeCalls, 1);

    // 4. 再次调用 /unhide all 无变更时不重复保存
    assert.equal(await unhideCurrentBranchMessages(modCtx), 0);
    assert.equal(saveCalls, 1);

    // 5. /hide all 对称隐藏当前分支所有非 isSmallSys 楼层，支持 name 过滤且不影响其他 Swipe 分支
    assert.equal(await hideCmd.callback({ name: 'Alice' }, 'all'), '');
    assert.equal(chat[1].is_system, false);
    assert.equal(chat[2].is_system, true);
    assert.equal(chat[3].is_system, false);
    assert.equal(saveCalls, 2);

    assert.equal(await hideCmd.callback({}, 'all'), '');
    assert.equal(chat[0].is_system, true); // isSmallSys 保持不变
    assert.equal(chat[1].is_system, true);
    assert.equal(chat[2].is_system, true);
    assert.equal(chat[3].is_system, true);
    assert.deepEqual(chat[2].swipe_info[1][PREFIX_HIDDEN_KEY], [1]);
    assert.equal(chat[2].swipe_info[1][BRANCH_TAIL_KEY][0].is_system, true);
    assert.equal(saveCalls, 3);
    assert.equal(await hideCurrentBranchMessages(modCtx), 0);
    assert.equal(saveCalls, 3);

    // 6. 卸载清理后无痕还原两个原始命令
    cleanup();
    assert.equal(hideCmd.unnamedArgumentList[0].enumProvider, origHideEnumProvider);
    assert.equal(unhideCmd.unnamedArgumentList[0].enumProvider, origUnhideEnumProvider);
    assert.deepEqual(hideCmd.unnamedArgumentList[0].typeList, ['number', 'range']);
    assert.deepEqual(unhideCmd.unnamedArgumentList[0].typeList, ['number', 'range']);
    assert.equal(await hideCmd.callback({}, 'all'), 'orig-hide');
    assert.equal(await unhideCmd.callback({}, 'all'), 'orig-unhide');
  } finally {
    env.restore();
  }
});

test('handleHistoricalSwipeClick：用户消息末条向右同步触发原生编辑并聚焦光标，不等待异步微任务', async () => {
  const prev = {
    $: globalThis.$,
    document: globalThis.document,
    toastr: globalThis.toastr,
  };

  let editClicks = 0;
  let focusCalls = 0;
  let selectionRange = null;
  let bgPrepChecked = 0;
  let textarea = null;

  globalThis.document = { activeElement: null };
  globalThis.toastr = { info: () => {}, warning: () => {} };

  const makeJq = items => ({
    length: items.length,
    0: items[0],
    first() {
      return makeJq(items.slice(0, 1));
    },
    find(sel) {
      if (sel === '.mes_edit_done:visible') return makeJq([]);
      if (sel === '.mes_edit') return makeJq([{ isEditBtn: true }]);
      if (sel === '.edit_textarea') return makeJq(textarea ? [textarea] : []);
      return makeJq([]);
    },
    trigger(ev) {
      if (ev === 'click' && items[0]?.isEditBtn) {
        editClicks++;
        textarea = {
          value: '给爪',
          focus() {
            focusCalls++;
            globalThis.document.activeElement = textarea;
          },
          setSelectionRange(start, end) {
            selectionRange = [start, end];
          },
        };
      }
      return this;
    },
  });

  globalThis.$ = selector => {
    if (selector === '#chat > .mes[mesid="0"]') return makeJq([{ mesId: 0 }]);
    if (selector === '#chat > .mes[mesid="0"] .mes_edit_done:visible') return makeJq([]);
    return makeJq([]);
  };

  try {
    const modCtx = {
      st: {
        getContext: () => ({
          chat: [{ is_user: true, is_system: false, mes: '给爪', swipes: ['给爪'], swipe_id: 0, extra: {} }],
        }),
        computeCurrentChatKey: () => 'char:test:chat1',
      },
      getService: id => {
        if (id !== 'background-generate') return null;
        return {
          isPreppingPrompt: () => {
            bgPrepChecked++;
            return true;
          },
          whenPrepIdle: () => new Promise(() => {}),
        };
      },
    };

    const p = handleHistoricalSwipeClick(modCtx, 0, 'right');

    // 必须在同步调用栈内直接完成编辑点击与光标聚焦，不能等 await 后的微任务
    assert.equal(editClicks, 1);
    assert.equal(focusCalls, 1);
    assert.deepEqual(selectionRange, [2, 2]);
    assert.equal(globalThis.document.activeElement, textarea);
    assert.equal(bgPrepChecked, 0);

    await p;
  } finally {
    globalThis.$ = prev.$;
    globalThis.document = prev.document;
    globalThis.toastr = prev.toastr;
  }
});

test('openMessageEditor：刚打开瞬间被外部扩展 blur 且无用户离开操作时在下一帧单次恢复聚焦', async () => {
  const prev = {
    $: globalThis.$,
    document: globalThis.document,
    toastr: globalThis.toastr,
    requestAnimationFrame: globalThis.requestAnimationFrame,
    cancelAnimationFrame: globalThis.cancelAnimationFrame,
  };

  const docListeners = new Map();
  const taListeners = new Map();
  const rafQueue = [];
  let focusCalls = 0;
  let selectionRange = null;

  const textarea = {
    value: '给爪',
    isConnected: true,
    focus() {
      focusCalls++;
      globalThis.document.activeElement = textarea;
    },
    setSelectionRange(start, end) {
      selectionRange = [start, end];
    },
    addEventListener(type, fn) {
      taListeners.set(type, fn);
    },
    removeEventListener(type, fn) {
      if (taListeners.get(type) === fn) taListeners.delete(type);
    },
  };

  globalThis.document = {
    activeElement: null,
    addEventListener(type, fn) {
      docListeners.set(type, fn);
    },
    removeEventListener(type, fn) {
      if (docListeners.get(type) === fn) docListeners.delete(type);
    },
  };
  globalThis.toastr = { info: () => {}, warning: () => {} };
  globalThis.requestAnimationFrame = cb => {
    rafQueue.push(cb);
    return rafQueue.length;
  };
  globalThis.cancelAnimationFrame = () => {};

  const makeJq = items => ({
    length: items.length,
    0: items[0],
    first() {
      return makeJq(items.slice(0, 1));
    },
    find(sel) {
      if (sel === '.mes_edit_done:visible') return makeJq([]);
      if (sel === '.mes_edit') return makeJq([{ isEditBtn: true }]);
      if (sel === '.edit_textarea') return makeJq([textarea]);
      return makeJq([]);
    },
    trigger(ev) {
      if (ev === 'click' && items[0]?.isEditBtn) {
        textarea.focus();
      }
      return this;
    },
  });

  globalThis.$ = selector => {
    if (selector === '#chat > .mes[mesid="0"]') return makeJq([{ mesId: 0 }]);
    if (selector === '#chat > .mes[mesid="0"] .mes_edit_done:visible') return makeJq([]);
    return makeJq([]);
  };

  try {
    const modCtx = {
      st: {
        getContext: () => ({
          chat: [{ is_user: true, is_system: false, mes: '给爪', swipes: ['给爪'], swipe_id: 0, extra: {} }],
        }),
        computeCurrentChatKey: () => 'char:test:chat1',
      },
      getService: () => null,
    };

    await handleHistoricalSwipeClick(modCtx, 0, 'right');
    assert.equal(focusCalls, 1);
    assert.equal(globalThis.document.activeElement, textarea);

    // 模拟 Surfingkeys 等扩展在刚聚焦瞬间强行 blur（relatedTarget 为 null，无用户指针/按键离开）
    globalThis.document.activeElement = null;
    taListeners.get('focusout')?.({ relatedTarget: null });
    assert.equal(rafQueue.length, 1);

    // 下一帧自动恢复聚焦并定位光标到末尾，随后自动解绑全部监听
    rafQueue.shift()();
    assert.equal(focusCalls, 2);
    assert.equal(globalThis.document.activeElement, textarea);
    assert.deepEqual(selectionRange, [2, 2]);
    assert.equal(taListeners.size, 0);
    assert.equal(docListeners.size, 0);
  } finally {
    globalThis.$ = prev.$;
    globalThis.document = prev.document;
    globalThis.toastr = prev.toastr;
    globalThis.requestAnimationFrame = prev.requestAnimationFrame;
    globalThis.cancelAnimationFrame = prev.cancelAnimationFrame;
  }
});
