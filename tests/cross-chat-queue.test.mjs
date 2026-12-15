import test from 'node:test';
import assert from 'node:assert/strict';

import { withCrossChatMemoryContext } from '../modules/background-generate/runner.js';
import { buildNativePrompt } from '../modules/background-generate/prompt.js';
import { formatCapsuleBadge, reconcileQueueWithActive } from '../modules/background-generate/state.js';
import { createMessageQueueModule } from '../modules/message-queue/controller.js';
import { bus } from '../core/bus.js';

const messageQueueModule = createMessageQueueModule();

function withDomAndGlobals(stCtx, fn) {
  const prevST = globalThis.SillyTavern;
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  const prevToastr = globalThis.toastr;
  const prevDollar = globalThis.$;

  const toasts = { info: [], warning: [], error: [], success: [] };
  globalThis.SillyTavern = { getContext: () => stCtx };
  globalThis.toastr = {
    info: msg => toasts.info.push(msg),
    warning: msg => toasts.warning.push(msg),
    error: msg => toasts.error.push(msg),
    success: msg => toasts.success.push(msg),
  };
  globalThis.document = {
    body: { dataset: {} },
    activeElement: null,
    getElementById: () => null,
    addEventListener: () => {},
    removeEventListener: () => {},
  };
  globalThis.window = {
    setTimeout: globalThis.setTimeout.bind(globalThis),
    clearTimeout: globalThis.clearTimeout.bind(globalThis),
    setInterval: globalThis.setInterval.bind(globalThis),
    clearInterval: globalThis.clearInterval.bind(globalThis),
    getComputedStyle: () => ({ display: 'flex', visibility: 'visible' }),
  };

  let textareaVal = '';
  const fakeJq = selector => {
    if (selector === '#send_textarea' || selector?.id === 'send_textarea') {
      const el = {
        value: textareaVal,
        selectionStart: 0,
        selectionEnd: 0,
        dispatchEvent: () => {},
        setSelectionRange: () => {},
      };
      return {
        length: 1,
        0: el,
        val(v) {
          if (arguments.length === 0) return textareaVal;
          textareaVal = String(v);
          el.value = textareaVal;
          return this;
        },
        trigger: () => {},
      };
    }
    return {
      length: 0,
      on: () => fakeJq(),
      remove: () => {},
      insertBefore: () => {},
      prepend: () => {},
      removeClass: () => ({ empty: () => {} }),
      addClass: () => ({ html: () => {} }),
      text: () => {},
      trigger: () => {},
      val: () => '',
    };
  };
  globalThis.$ = fakeJq;
  globalThis.MutationObserver = class {
    observe() {}
    disconnect() {}
  };

  return Promise.resolve()
    .then(() => fn({ toasts, setTextarea: v => (textareaVal = v) }))
    .finally(() => {
      globalThis.SillyTavern = prevST;
      globalThis.document = prevDoc;
      globalThis.window = prevWin;
      globalThis.toastr = prevToastr;
      globalThis.$ = prevDollar;
    });
}

test('withCrossChatMemoryContext：纯内存切换上下文并在正常返回和异常时均完整还原', async () => {
  const charA = { name: 'Alice', avatar: 'alice.png', chat: 'alice-old' };
  const charB = { name: 'Bob', avatar: 'bob.png', chat: 'bob-live' };
  const liveChat = [{ name: 'Bob', is_user: false, mes: 'Bob消息' }];
  const extPrompts = { bob_ext: { value: 'from-bob' } };

  const state = {
    characterId: '1',
    name2: 'Bob',
    groupId: null,
    characters: [charA, charB],
    chat: liveChat,
    chatMetadata: { note_prompt: 'Bob的注释' },
    extensionPrompts: extPrompts,
  };

  const native = {
    setCharacterId: v => {
      state.characterId = v === undefined ? undefined : String(v);
    },
    setCharacterName: v => {
      state.name2 = v;
    },
    updateChatMetadata: (v, reset) => {
      state.chatMetadata = reset ? { ...v } : { ...state.chatMetadata, ...v };
    },
  };

  const targetBranch = [
    { name: 'Alice', is_user: false, mes: 'Alice首句' },
    { name: 'User', is_user: true, mes: '发给Alice的队列消息' },
  ];

  await withDomAndGlobals(state, async () => {
    let observed = null;
    const res = await withCrossChatMemoryContext(
      native,
      {
        targetChid: 0,
        targetChar: charA,
        targetFileName: 'alice-target',
        targetMetadata: { note_prompt: 'Alice的注释' },
        branchPromptChat: targetBranch,
        extensionPromptsSnapshot: { alice_ext: { value: 'from-alice' } },
      },
      ctx => {
        observed = {
          characterId: ctx.characterId,
          name2: ctx.name2,
          charAChat: charA.chat,
          chatLen: ctx.chat.length,
          firstMes: ctx.chat[0].mes,
          note: ctx.chatMetadata.note_prompt,
          extKeys: Object.keys(ctx.extensionPrompts),
        };
        // 模拟 buildNativePrompt 临时写入的扩展提示词
        ctx.extensionPrompts.DEPTH_PROMPT = { value: 'temp' };
        return 'ok-prompt';
      },
    );

    assert.equal(res, 'ok-prompt');
    assert.deepEqual(observed, {
      characterId: '0',
      name2: 'Alice',
      charAChat: 'alice-target',
      chatLen: 2,
      firstMes: 'Alice首句',
      note: 'Alice的注释',
      extKeys: ['alice_ext'],
    });

    // 验证全部状态无痕还原且数组/对象引用保持不变
    assert.equal(state.characterId, '1');
    assert.equal(state.name2, 'Bob');
    assert.equal(charA.chat, 'alice-old');
    assert.equal(state.chat, liveChat);
    assert.equal(liveChat.length, 1);
    assert.equal(liveChat[0].mes, 'Bob消息');
    assert.equal(state.chatMetadata.note_prompt, 'Bob的注释');
    assert.equal(state.extensionPrompts, extPrompts);
    assert.deepEqual(Object.keys(extPrompts), ['bob_ext']);

    // 异常场景同样无痕还原
    await assert.rejects(
      () =>
        withCrossChatMemoryContext(
          native,
          {
            targetChid: 0,
            targetChar: charA,
            targetFileName: 'alice-target',
            targetMetadata: { note_prompt: 'Alice的注释' },
            branchPromptChat: targetBranch,
          },
          async () => {
            throw new Error('boom');
          },
        ),
      /boom/,
    );

    assert.equal(state.characterId, '1');
    assert.equal(state.name2, 'Bob');
    assert.equal(charA.chat, 'alice-old');
    assert.equal(liveChat.length, 1);
    assert.equal(liveChat[0].mes, 'Bob消息');
    assert.deepEqual(Object.keys(extPrompts), ['bob_ext']);

    // 群聊场景返回 deferred 且不触碰任何状态
    state.groupId = 'group-1';
    await assert.rejects(
      () =>
        withCrossChatMemoryContext(
          native,
          {
            targetChid: 0,
            targetChar: charA,
            targetFileName: 'alice-target',
            targetMetadata: {},
            branchPromptChat: targetBranch,
          },
          () => 'should-not-run',
        ),
      err => err.deferred === true && err.reason === 'group',
    );
    assert.equal(state.characterId, '1');
    assert.equal(liveChat.length, 1);
  });
});

test('buildNativePrompt（crossChat 模式）：零 DOM 读写作者注释且不改写 power_user 实现人设隔离', async () => {
  let domSetFloatingCalled = false;
  const setPrompts = new Map();
  let capturedWI = null;
  let capturedOai = null;

  const powerUser = {
    persona_description: 'Bob世界的人设',
    persona_description_position: 9,
    persona_description_depth: 2,
    persona_description_role: 0,
  };

  const ctx = {
    characterId: 0,
    name2: 'Alice',
    characters: [{ name: 'Alice', avatar: 'alice.png', data: { extensions: {} } }],
    chat: [
      { name: 'Alice', is_user: false, is_system: false, mes: '你好' },
      { name: 'AliceUser', is_user: true, is_system: false, mes: '继续' },
    ],
    chatMetadata: {
      note_prompt: 'Alice专属作者注释',
      note_interval: 1,
      note_position: 1,
      note_depth: 4,
      note_role: 0,
    },
    extensionSettings: { note: { allowWIScan: false } },
    extensionPrompts: {},
    powerUserSettings: powerUser,
    eventTypes: {
      GENERATION_STARTED: 'GENERATION_STARTED',
      GENERATION_AFTER_COMMANDS: 'GENERATION_AFTER_COMMANDS',
      GENERATE_AFTER_DATA: 'GENERATE_AFTER_DATA',
    },
    eventSource: { emit: async () => {} },
    getCharacterCardFields: () => ({
      description: 'desc',
      personality: 'pers',
      persona: 'Bob世界的人设',
      scenario: 'scen',
      mesExamples: '',
      system: '',
      jailbreak: '',
      charDepthPrompt: '',
      creatorNotes: '',
    }),
    setExtensionPrompt: (key, value, pos, depth, scan, role) => {
      ctx.extensionPrompts[key] = { value, pos, depth, scan, role };
      setPrompts.set(key, { value, pos, depth, scan, role });
    },
    substituteParams: s => s,
  };

  const native = {
    getBiasStrings: () => ({ promptBias: '' }),
    getExtensionPromptRoleByName: () => 0,
    inject_ids: {
      DEPTH_PROMPT: 'DEPTH_PROMPT',
      CUSTOM_WI_DEPTH: '3_wi_',
      CUSTOM_WI_DEPTH_ROLE: (d, r) => `3_wi_${d}_${r}`,
      CUSTOM_WI_OUTLET: k => `4_wi_${k}`,
    },
    extension_prompt_types: { NONE: -1, IN_PROMPT: 0, IN_CHAT: 1 },
    regex_placement: { USER_INPUT: 1, AI_OUTPUT: 2, REASONING: 6 },
    getRegexedString: s => s,
    PromptReasoning: class {
      addToMessage(m) {
        return m;
      }
      isLimitReached() {
        return true;
      }
    },
    getMaxPromptTokens: () => 8192,
    runGenerationInterceptors: async () => false,
    parseMesExamples: () => [],
    setFloatingPrompt: () => {
      domSetFloatingCalled = true;
    },
    getWorldInfoIncludeNames: () => false,
    getWorldInfoPrompt: async (_chat, _max, _dry, scanData) => {
      capturedWI = scanData;
      return { worldInfoBefore: '', worldInfoAfter: '', worldInfoExamples: [], worldInfoDepth: [], outletEntries: {} };
    },
    baseChatReplace: s => s,
    wi_anchor_position: { before: 0 },
    persona_description_positions: { NONE: 9, IN_PROMPT: 2, TOP_AN: 3, BOTTOM_AN: 4, AT_DEPTH: 5 },
    NOTE_MODULE_NAME: '2_floating_prompt',
    anMetadataKeys: {
      prompt: 'note_prompt',
      interval: 'note_interval',
      position: 'note_position',
      depth: 'note_depth',
      role: 'note_role',
    },
    getShouldWIAddPrompt: () => false,
    setOpenAIMessages: msgs => msgs,
    setOpenAIMessageExamples: () => [],
    prepareOpenAIMessages: async args => {
      capturedOai = args;
      return [[{ role: 'user', content: '继续' }]];
    },
  };

  const prompt = await buildNativePrompt(ctx, native, 'normal', '继续', {
    crossChat: true,
    personaOverride: {
      description: 'Alice专属人设',
      position: 5, // AT_DEPTH
      depth: 3,
      role: 0,
    },
  });

  assert.equal(domSetFloatingCalled, false, '跨聊天模式不得调用读 DOM 的 native.setFloatingPrompt');
  assert.equal(setPrompts.get('2_floating_prompt')?.value, 'Alice专属作者注释');
  assert.equal(setPrompts.get('PERSONA_DESCRIPTION')?.value, 'Alice专属人设');
  assert.equal(setPrompts.get('PERSONA_DESCRIPTION')?.depth, 3);
  assert.equal(capturedWI.personaDescription, 'Alice专属人设');
  assert.equal(powerUser.persona_description, 'Bob世界的人设', '严禁改写 power_user');
  assert.equal(capturedOai.name2, 'Alice');
  assert.equal(prompt.length, 1);
});

test('message-queue：切角色卡后锚定队列保持运行并真·后台续发，群聊暂挂切出自动恢复', async () => {
  const stListeners = new Map();
  const submitCalls = [];
  let submitBehavior = async () => ({ taskId: 'bg_t2', startedIso: '2026-12-05T08:01:00.000Z' });

  const charA = { name: 'Alice', avatar: 'alice.png', chat: 'chatA' };
  const charB = { name: 'Bob', avatar: 'bob.png', chat: 'chatB' };
  const stCtx = {
    characterId: 0,
    groupId: null,
    mainApi: 'openai',
    onlineStatus: 'connected',
    name1: 'UserA',
    characters: [charA, charB],
    chat: [{ name: 'Alice', is_user: false, mes: 'hi' }],
    powerUserSettings: {
      persona_description: 'PersonaA',
      persona_description_position: 5,
      persona_description_depth: 2,
      persona_description_role: 0,
    },
    extensionPrompts: { custom_keep: { value: 'v1' }, DEPTH_PROMPT: { value: 'skip' } },
    eventTypes: {
      MESSAGE_SENT: 'MESSAGE_SENT',
      MESSAGE_SWIPED: 'MESSAGE_SWIPED',
      GENERATION_ENDED: 'GENERATION_ENDED',
      GENERATION_STOPPED: 'GENERATION_STOPPED',
      CHAT_CHANGED: 'CHAT_CHANGED',
    },
    getCurrentChatId: () => (stCtx.groupId ? 'groupChat' : stCtx.characters[stCtx.characterId]?.chat || ''),
  };

  const emitSt = name => {
    for (const fn of stListeners.get(name) || []) fn();
  };

  const bgService = {
    isChatBusy: () => true,
    getActiveLiveBranchTask: () => ({ id: 'bg_t1', startedIso: '2026-12-05T08:00:00.000Z', finishedIso: '' }),
    getActiveTasksForChat: () => [],
    submitSendAfterTask: async (anchor, text, target) => {
      submitCalls.push({ anchor, text, target });
      return submitBehavior(anchor, text, target);
    },
  };

  let cleanupFns = [];
  const modCtx = {
    id: 'message-queue',
    bus,
    settings: { enabled: true },
    st: {
      getContext: () => stCtx,
      on: (name, fn) => {
        if (!stListeners.has(name)) stListeners.set(name, new Set());
        stListeners.get(name).add(fn);
        return () => stListeners.get(name)?.delete(fn);
      },
      computeCurrentChatKey: () => {
        if (stCtx.groupId) return '';
        const ch = stCtx.characters[stCtx.characterId];
        return ch ? `char:${ch.avatar}:${ch.chat}` : '';
      },
      getCurrentChatFileName: () => stCtx.characters[stCtx.characterId]?.chat || '',
      makeChatKey: (avatar, file) => `char:${avatar}:${file}`,
      isSingleCharChatReady: () => !stCtx.groupId && stCtx.mainApi === 'openai',
      isNativeBusy: () => false,
      isPopupOpen: () => false,
      shouldSendOnEnter: () => true,
    },
    getService: id => (id === 'background-generate' ? bgService : null),
    loadStyle: () => {},
    onCleanup: fn => cleanupFns.push(fn),
  };

  await withDomAndGlobals(stCtx, async ({ setTextarea }) => {
    let keydownHandler = null;
    globalThis.document.addEventListener = (type, fn) => {
      if (type === 'keydown') keydownHandler = fn;
    };
    const fakeTa = { id: 'send_textarea' };
    globalThis.document.getElementById = id => (id === 'send_textarea' ? fakeTa : null);
    globalThis.document.activeElement = fakeTa;

    messageQueueModule.enable(modCtx);

    try {
      // 1. 在 Alice 聊天中入队两条消息（锚定 bg_t1）
      setTextarea('队列消息1');
      keydownHandler({
        key: 'Enter',
        isComposing: false,
        shiftKey: false,
        ctrlKey: false,
        altKey: false,
        metaKey: false,
        preventDefault: () => {},
        stopImmediatePropagation: () => {},
      });
      setTextarea('队列消息2');
      keydownHandler({
        key: 'Enter',
        isComposing: false,
        shiftKey: false,
        ctrlKey: false,
        altKey: false,
        metaKey: false,
        preventDefault: () => {},
        stopImmediatePropagation: () => {},
      });

      // 2. 切到角色卡 Bob（触发 CHAT_CHANGED）
      stCtx.characterId = 1;
      emitSt('CHAT_CHANGED');

      // 3. Alice 的 bg_t1 在后台完成 -> 应不切 UI 直接跨聊天续发「队列消息1」
      bus.emit('bg:task:done', {
        id: 'bg_t1',
        startedIso: '2026-12-05T08:00:00.000Z',
        finishedIso: '2026-12-05T08:00:30.000Z',
      });
      await new Promise(r => setTimeout(r, 10));

      assert.equal(submitCalls.length, 1);
      assert.equal(submitCalls[0].text, '队列消息1');
      assert.equal(submitCalls[0].target.chatKey, 'char:alice.png:chatA');
      assert.equal(submitCalls[0].target.personaSnapshot.description, 'PersonaA');
      assert.deepEqual(Object.keys(submitCalls[0].target.extensionPromptsSnapshot), ['custom_keep']);

      // 4. 切进群聊，此时 bg_t2 完成 -> 返回 deferred，不暂停队列
      stCtx.groupId = 'group-99';
      emitSt('CHAT_CHANGED');
      submitBehavior = async () => ({ deferred: true, reason: 'group' });

      bus.emit('bg:task:done', {
        id: 'bg_t2',
        startedIso: '2026-12-05T08:01:00.000Z',
        finishedIso: '2026-12-05T08:01:30.000Z',
      });
      await new Promise(r => setTimeout(r, 10));
      assert.equal(submitCalls.length, 2);
      assert.equal(submitCalls[1].text, '队列消息2');

      // 5. 切出群聊回到 Bob -> 自动恢复暂挂的「队列消息2」
      submitBehavior = async () => ({ taskId: 'bg_t3', startedIso: '2026-12-05T08:02:00.000Z' });
      stCtx.groupId = null;
      stCtx.characterId = 1;
      emitSt('CHAT_CHANGED');
      await new Promise(r => setTimeout(r, 10));

      assert.equal(submitCalls.length, 3);
      assert.equal(submitCalls[2].text, '队列消息2');
      assert.equal(submitCalls[2].target.chatKey, 'char:alice.png:chatA');
    } finally {
      for (const fn of cleanupFns.reverse()) fn();
      messageQueueModule.disable();
    }
  });
});

test('formatCapsuleBadge 与 message-queue service：胶囊第三个数字及队列快照/操作联动', async () => {
  // 1. 胶囊数字展示规则
  assert.deepEqual(formatCapsuleBadge({ activeCount: 2, currentPos: 1, queueCount: 3, unreadCount: 0 }), {
    label: '后台 1/2/3',
    state: 'active',
  });
  assert.deepEqual(formatCapsuleBadge({ activeCount: 2, currentPos: 1, queueCount: 0, unreadCount: 0 }), {
    label: '后台 1/2',
    state: 'active',
  });
  assert.deepEqual(formatCapsuleBadge({ activeCount: 0, currentPos: 0, queueCount: 2, unreadCount: 1 }), {
    label: '后台 0/0/2',
    state: 'active',
  });
  assert.deepEqual(formatCapsuleBadge({ activeCount: 0, currentPos: 0, queueCount: 0, unreadCount: 2 }), {
    label: '后台 · 2完成',
    state: 'unread',
  });
  assert.deepEqual(formatCapsuleBadge({ activeCount: 0, currentPos: 0, queueCount: 0, unreadCount: 0 }), {
    label: '后台',
    state: 'idle',
  });

  // 2. message-queue 对外 service 与 mq:state 事件
  const mqEvents = [];
  const offMq = bus.on('mq:state', detail => mqEvents.push(detail));

  const charA = { name: 'Alice', avatar: 'alice.png', chat: 'chatA' };
  const stCtx = {
    characterId: 0,
    groupId: null,
    mainApi: 'openai',
    onlineStatus: 'connected',
    name1: 'UserA',
    characters: [charA],
    chat: [{ name: 'Alice', is_user: false, mes: 'hi' }],
    powerUserSettings: {},
    extensionPrompts: {},
    eventTypes: {},
    getCurrentChatId: () => 'chatA',
  };

  const bgService = {
    isChatBusy: () => true,
    getActiveLiveBranchTask: () => ({ id: 'bg_q1', startedIso: '2026-12-05T09:00:00.000Z', finishedIso: '' }),
    getActiveTasksForChat: () => [{ id: 'bg_q1' }],
    submitSendAfterTask: async () => ({ taskId: 'bg_q2', startedIso: '2026-12-05T09:01:00.000Z' }),
  };

  const cleanupFns = [];
  const modCtx = {
    id: 'message-queue',
    bus,
    settings: { enabled: true },
    st: {
      getContext: () => stCtx,
      on: () => () => {},
      computeCurrentChatKey: () => 'char:alice.png:chatA',
      getCurrentChatFileName: () => 'chatA',
      makeChatKey: (a, f) => `char:${a}:${f}`,
      isSingleCharChatReady: () => true,
      isNativeBusy: () => false,
      isPopupOpen: () => false,
      shouldSendOnEnter: () => true,
    },
    getService: id => (id === 'background-generate' ? bgService : null),
    loadStyle: () => {},
    onCleanup: fn => cleanupFns.push(fn),
  };

  await withDomAndGlobals(stCtx, async ({ setTextarea }) => {
    let keydownHandler = null;
    globalThis.document.addEventListener = (type, fn) => {
      if (type === 'keydown') keydownHandler = fn;
    };
    const fakeTa = { id: 'send_textarea' };
    globalThis.document.getElementById = id => (id === 'send_textarea' ? fakeTa : null);
    globalThis.document.activeElement = fakeTa;

    messageQueueModule.enable(modCtx);
    try {
      setTextarea('第一条排队消息');
      keydownHandler({
        key: 'Enter',
        isComposing: false,
        shiftKey: false,
        ctrlKey: false,
        altKey: false,
        metaKey: false,
        preventDefault: () => {},
        stopImmediatePropagation: () => {},
      });
      setTextarea('第二条排队消息');
      keydownHandler({
        key: 'Enter',
        isComposing: false,
        shiftKey: false,
        ctrlKey: false,
        altKey: false,
        metaKey: false,
        preventDefault: () => {},
        stopImmediatePropagation: () => {},
      });

      const snap1 = messageQueueModule.service.getQueueSnapshot();
      assert.equal(snap1.totalCount, 2);
      assert.equal(snap1.activeCount, 2);
      assert.equal(snap1.pausedCount, 0);
      assert.equal(snap1.slots.length, 1);
      assert.equal(snap1.slots[0].chName, 'Alice');

      const slotKey = snap1.slots[0].slotKey;
      const firstItemId = snap1.slots[0].items[0].id;

      // 暂停槽位 -> pausedCount 变为 2
      messageQueueModule.service.togglePauseSlot(slotKey);
      const snap2 = messageQueueModule.service.getQueueSnapshot();
      assert.equal(snap2.pausedCount, 2);
      assert.equal(snap2.slots[0].paused, true);

      // 删除第一条 -> totalCount 变为 1
      messageQueueModule.service.removeItem(slotKey, firstItemId);
      const snap3 = messageQueueModule.service.getQueueSnapshot();
      assert.equal(snap3.totalCount, 1);
      assert.equal(snap3.slots[0].items[0].text, '第二条排队消息');

      // 清空槽位 -> totalCount 变为 0
      messageQueueModule.service.clearSlot(slotKey);
      const snap4 = messageQueueModule.service.getQueueSnapshot();
      assert.equal(snap4.totalCount, 0);
      assert.equal(snap4.slots.length, 0);

      assert.ok(mqEvents.length >= 4, '应持续广播 mq:state 驱动胶囊面板刷新');
    } finally {
      offMq();
      for (const fn of cleanupFns.reverse()) fn();
      messageQueueModule.disable();
    }
  });
});

test('reconcileQueueWithActive：任务交接期去重队首并标记待交接窗口，避免面板二次抽动', () => {
  const rawSnap = {
    totalCount: 2,
    activeCount: 2,
    pausedCount: 0,
    slots: [
      {
        slotKey: 'char:alice.png:chatA::root',
        chatKey: 'char:alice.png:chatA',
        chName: 'Alice',
        paused: false,
        deferred: false,
        dispatching: true,
        items: [
          { id: 1, text: '第一条' },
          { id: 2, text: '第二条' },
        ],
      },
    ],
  };

  // 1. 前置任务刚结束、下一条尚未注册进 active -> hasPendingHandoff 为 true（延后渲染）
  const phase1 = reconcileQueueWithActive(rawSnap, []);
  assert.equal(phase1.hasPendingHandoff, true);
  assert.equal(phase1.queueSnap.totalCount, 2);

  // 2. 下一条已注册进 active（preparing），但 message-queue 尚未完成 splice -> 去重队首且不再阻塞
  const phase2 = reconcileQueueWithActive(rawSnap, [
    {
      id: 'bg_next',
      chatKey: 'char:alice.png:chatA',
      mode: 'send',
      status: 'preparing',
      userText: '第一条',
    },
  ]);
  assert.equal(phase2.hasPendingHandoff, false);
  assert.equal(phase2.queueSnap.totalCount, 1);
  assert.equal(phase2.queueSnap.slots[0].items.length, 1);
  assert.equal(phase2.queueSnap.slots[0].items[0].text, '第二条');

  // 3. 队列仅剩 1 条且已进入 active -> 待发队列视图直接清空，后续 splice 不再触发二次高度变化
  const singleSnap = {
    totalCount: 1,
    activeCount: 1,
    pausedCount: 0,
    slots: [{ ...rawSnap.slots[0], items: [{ id: 1, text: '第一条' }] }],
  };
  const phase3 = reconcileQueueWithActive(singleSnap, [
    {
      id: 'bg_next',
      chatKey: 'char:alice.png:chatA',
      mode: 'send',
      status: 'streaming',
      userText: '第一条',
    },
  ]);
  assert.equal(phase3.hasPendingHandoff, false);
  assert.equal(phase3.queueSnap.totalCount, 0);
  assert.equal(phase3.queueSnap.slots.length, 0);
});

test('message-queue：iOS 点击 #send_but 在后台生成或队列未暂停期间同样拦截入队，与 PC 按 Enter 一致', async () => {
  const renderedBars = [];
  const mqMod = createMessageQueueModule({
    renderBar: payload => renderedBars.push({ count: payload.state.items.length, texts: payload.state.items.map(i => i.text) }),
  });

  const charA = { name: 'Alice', avatar: 'alice.png', chat: 'chatA' };
  const stCtx = {
    characterId: 0,
    groupId: null,
    mainApi: 'openai',
    onlineStatus: 'connected',
    name1: 'UserA',
    characters: [charA],
    chat: [{ name: 'Alice', is_user: false, mes: '' }],
    powerUserSettings: {},
    extensionPrompts: {},
    eventTypes: {},
    getCurrentChatId: () => 'chatA',
  };

  let bgBusy = true;
  const bgService = {
    isChatBusy: () => bgBusy,
    getActiveLiveBranchTask: () =>
      bgBusy ? { id: 'bg_ios_1', startedIso: '2026-12-15T06:00:00.000Z', finishedIso: '' } : null,
    getActiveTasksForChat: () => (bgBusy ? [{ id: 'bg_ios_1' }] : []),
    submitSendAfterTask: async () => ({ taskId: 'bg_ios_2', startedIso: '2026-12-15T06:01:00.000Z' }),
  };

  const cleanupFns = [];
  const modCtx = {
    id: 'message-queue',
    bus,
    settings: { enabled: true },
    st: {
      getContext: () => stCtx,
      on: () => () => {},
      computeCurrentChatKey: () => 'char:alice.png:chatA',
      getCurrentChatFileName: () => 'chatA',
      makeChatKey: (a, f) => `char:${a}:${f}`,
      isSingleCharChatReady: () => true,
      isNativeBusy: () => false,
      isPopupOpen: () => false,
      shouldSendOnEnter: () => false,
    },
    getService: id => (id === 'background-generate' ? bgService : null),
    loadStyle: () => {},
    onCleanup: fn => cleanupFns.push(fn),
  };

  await withDomAndGlobals(stCtx, async ({ setTextarea }) => {
    let clickHandler = null;
    globalThis.document.addEventListener = (type, fn) => {
      if (type === 'click') clickHandler = fn;
    };
    const fakeSendBtn = {
      id: 'send_but',
      classList: { contains: () => false },
      closest: sel => (sel === '#send_but' ? fakeSendBtn : null),
    };
    globalThis.document.getElementById = id => (id === 'send_but' ? fakeSendBtn : null);

    mqMod.enable(modCtx);
    try {
      assert.equal(typeof clickHandler, 'function');
      assert.equal(mqMod.service.shouldQueueInput(), true);

      setTextarea('iOS 排队消息 1');
      let prevented = false;
      let stopped = false;
      clickHandler({
        target: fakeSendBtn,
        preventDefault: () => {
          prevented = true;
        },
        stopImmediatePropagation: () => {
          stopped = true;
        },
      });

      assert.equal(prevented, true);
      assert.equal(stopped, true);
      const snap = mqMod.service.getQueueSnapshot();
      assert.equal(snap.totalCount, 1);
      assert.equal(snap.slots[0].items[0].text, 'iOS 排队消息 1');
      assert.equal(renderedBars[renderedBars.length - 1].count, 1);

      // 即使后台任务刚切换为空闲、仍有未暂停队列项时，再次点击 #send_but 依然顺序入队
      bgBusy = false;
      assert.equal(mqMod.service.shouldQueueInput(), true);
      setTextarea('iOS 排队消息 2');
      let prevented2 = false;
      clickHandler({
        target: fakeSendBtn,
        preventDefault: () => {
          prevented2 = true;
        },
        stopImmediatePropagation: () => {},
      });
      assert.equal(prevented2, true);
      assert.equal(mqMod.service.getQueueSnapshot().totalCount, 2);

      // 等待队首自动续发落地，清空剩余队列且空闲后，#send_but 不再被消息队列拦截
      await new Promise(r => setTimeout(r, 10));
      mqMod.service.clearSlot(snap.slots[0].slotKey);
      assert.equal(mqMod.service.shouldQueueInput(), false);
      setTextarea('空闲直接发送');
      let prevented3 = false;
      clickHandler({
        target: fakeSendBtn,
        preventDefault: () => {
          prevented3 = true;
        },
        stopImmediatePropagation: () => {},
      });
      assert.equal(prevented3, false);
    } finally {
      for (const fn of cleanupFns.reverse()) fn();
      mqMod.disable();
    }
  });
});


