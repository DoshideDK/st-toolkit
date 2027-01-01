import test from 'node:test';
import assert from 'node:assert/strict';

import { bus } from '../core/bus.js';
import { BRANCH_TAIL_KEY, SWIPE_ORIGIN_KEY, TASK_TRACK_KEY } from '../shared/swipe-branch.js';
import {
  clearRecentTasks,
  enqueueWrite,
  getActiveLiveBranchTask,
  isLiveBranchBusy,
  isPreppingPrompt,
  markRecentReadForChat,
  normalizeMaxRecent,
  notifyState,
  recentTasks,
  recordRecentTask,
  runtime,
  serializePrep,
  tasks,
} from '../modules/background-generate/state.js';
import { writeTaskResultToMessage } from '../modules/background-generate/render.js';
import {
  handlePendingCrossChatJumpOnChatChanged,
  jumpToTask,
  persistTaskResult,
  resolveJumpTargetPlan,
} from '../modules/background-generate/persist.js';
import { createAndRegisterTask, runNativeBackgroundRequest } from '../modules/background-generate/task-helpers.js';
import {
  installStreamingProcessorContextHook,
  withProjectedStreamingProcessor,
} from '../modules/background-generate/stream-bridge.js';
import { isInBgLifecycleEvent } from '../shared/generation.js';

function withMockEnv(stCtx, fn) {
  const prevST = globalThis.SillyTavern;
  const prevToastr = globalThis.toastr;
  const prevFetch = globalThis.fetch;
  const toasts = { success: [], error: [], info: [], warning: [] };

  globalThis.SillyTavern = { getContext: () => stCtx };
  globalThis.toastr = {
    success: msg => toasts.success.push(msg),
    error: msg => toasts.error.push(msg),
    info: msg => toasts.info.push(msg),
    warning: msg => toasts.warning.push(msg),
  };

  const restore = () => {
    globalThis.SillyTavern = prevST;
    globalThis.toastr = prevToastr;
    globalThis.fetch = prevFetch;
  };

  return Promise.resolve()
    .then(() => fn({ toasts }))
    .finally(restore);
}

test('serializePrep 与 enqueueWrite：串行化保证、异常不卡死队列与跨 chatKey 并发', async () => {
  const order = [];
  const p1 = serializePrep(async () => {
    assert.equal(isPreppingPrompt(), true);
    order.push('prep1:start');
    await new Promise(r => setTimeout(r, 15));
    order.push('prep1:throw');
    throw new Error('prep1 failed');
  });
  const p2 = serializePrep(async () => {
    order.push('prep2:start');
    order.push('prep2:end');
    return 'ok';
  });

  await assert.rejects(p1, /prep1 failed/);
  assert.equal(await p2, 'ok');
  assert.equal(isPreppingPrompt(), false);
  assert.deepEqual(order, ['prep1:start', 'prep1:throw', 'prep2:start', 'prep2:end']);

  // enqueueWrite：同 chatKey 串行，不同 chatKey 并发
  const wOrder = [];
  const wa1 = enqueueWrite('chat:A', async () => {
    wOrder.push('A1:start');
    await new Promise(r => setTimeout(r, 20));
    wOrder.push('A1:end');
  });
  const wa2 = enqueueWrite('chat:A', async () => {
    wOrder.push('A2:start');
  });
  const wb1 = enqueueWrite('chat:B', async () => {
    wOrder.push('B1:start');
  });

  await Promise.all([wa1, wa2, wb1]);
  assert.ok(wOrder.indexOf('A1:end') < wOrder.indexOf('A2:start'));
  assert.ok(wOrder.indexOf('B1:start') < wOrder.indexOf('A1:end'));
});

test('isLiveBranchBusy 与 markRecentReadForChat：隐藏分支/非激活 Swipe 不阻塞且保持未读', async () => {
  tasks.clear();
  recentTasks.length = 0;
  const prevSettings = runtime.settings;
  runtime.settings = { persistRecent: false, maxRecent: 10 };

  const chat = [
    {
      name: 'Alice',
      is_user: false,
      mes: '主线S0',
      swipe_id: 0,
      swipes: ['主线S0', '备用S1'],
      swipe_info: [
        {},
        {
          [TASK_TRACK_KEY]: 't_alt_swipe',
          [BRANCH_TAIL_KEY]: [
            {
              name: 'Alice',
              is_user: false,
              mes: '隐藏分支回复',
              swipe_id: 0,
              swipes: ['隐藏分支回复'],
              swipe_info: [{ [TASK_TRACK_KEY]: 't_hidden' }],
            },
          ],
        },
      ],
    },
  ];
  const stCtx = {
    characterId: 0,
    groupId: null,
    characters: [{ name: 'Alice', avatar: 'alice.png', chat: 'chat1' }],
    chatId: 'chat1',
    chat,
    saveSettingsDebounced: () => {},
  };

  try {
    await withMockEnv(stCtx, async () => {
      const chatKey = 'char:alice.png:chat1';

      // 1. 仅存在非激活 Swipe 与隐藏分支的活跃任务 -> 不阻塞当前可见分支
      tasks.set('t_alt_swipe', { id: 't_alt_swipe', chatKey, status: 'streaming', startedIso: '2026-01-01T00:00:00Z' });
      tasks.set('t_hidden', { id: 't_hidden', chatKey, status: 'streaming', startedIso: '2026-01-01T00:01:00Z' });
      assert.equal(isLiveBranchBusy(chatKey), false);
      assert.equal(getActiveLiveBranchTask(chatKey), null);

      // 2. 在当前可见激活 Swipe 上挂活跃任务 -> 立即阻塞
      chat[0].swipe_info[0][TASK_TRACK_KEY] = 't_live';
      tasks.set('t_live', { id: 't_live', chatKey, status: 'streaming', startedIso: '2026-01-01T00:02:00Z' });
      assert.equal(isLiveBranchBusy(chatKey), true);
      assert.equal(getActiveLiveBranchTask(chatKey).id, 't_live');

      // 3. 记录两条未读完成记录：一条在当前激活 Swipe，一条在隐藏分支
      recordRecentTask(
        { id: 't_live', mode: 'send', chatKey, avatarUrl: 'alice.png', chName: 'Alice', fileName: 'chat1', targetMesId: 0, swipeIndex: 0, startedAt: Date.now(), text: 'hello' },
        'done',
        '',
        { wasVisible: false },
      );
      recordRecentTask(
        { id: 't_hidden', mode: 'send', chatKey, avatarUrl: 'alice.png', chName: 'Alice', fileName: 'chat1', targetMesId: 1, swipeIndex: 0, startedAt: Date.now(), text: 'hidden' },
        'done',
        '',
        { wasVisible: false },
      );

      markRecentReadForChat(chatKey);
      const liveRec = recentTasks.find(r => r.id === 't_live');
      const hiddenRec = recentTasks.find(r => r.id === 't_hidden');
      assert.equal(liveRec.unread, false);
      assert.equal(hiddenRec.unread, true);
    });
  } finally {
    tasks.clear();
    clearRecentTasks();
    runtime.settings = prevSettings;
  }
});

test('writeTaskResultToMessage：流式更新、非激活 Swipe 隔离与最终落盘清理', () => {
  const msg = {
    mes: '当前激活内容',
    swipe_id: 0,
    swipes: ['当前激活内容', '...'],
    swipe_info: [
      { extra: { keep: true } },
      { [TASK_TRACK_KEY]: 'task_bg_1', extra: {} },
    ],
    extra: { keep: true },
  };
  const task = {
    id: 'task_bg_1',
    text: '完整后台结果',
    displayText: '流式片段',
    reasoning: '完整思考',
    displayReasoning: '流式思考',
    reasoningStartedAt: 1000,
    reasoningFinishedAt: 2500,
    reasoningSignature: 'sig_123',
    startedIso: '2026-01-01T00:00:00.000Z',
  };

  // 1. 流式写入到非激活槽位 swipeIndex=1：不能覆盖当前激活的 msg.mes / msg.extra
  writeTaskResultToMessage(msg, 1, task, { isFinal: false });
  assert.equal(msg.mes, '当前激活内容');
  assert.equal(msg.extra.reasoning, undefined);
  assert.equal(msg.swipes[1], '流式片段');
  assert.equal(msg.swipe_info[1].extra.reasoning, '流式思考');
  assert.equal(msg.swipe_info[1][TASK_TRACK_KEY], 'task_bg_1');

  // 2. 最终落盘到非激活槽位：写入完整文本、gen_finished、reasoning_duration，并清除 TASK_TRACK_KEY
  writeTaskResultToMessage(msg, 1, task, { isFinal: true, finishedIso: '2026-01-01T00:00:10.000Z' });
  assert.equal(msg.swipes[1], '完整后台结果');
  assert.equal(msg.swipe_info[1].gen_finished, '2026-01-01T00:00:10.000Z');
  assert.equal(msg.swipe_info[1].extra.reasoning, '完整思考');
  assert.equal(msg.swipe_info[1].extra.reasoning_duration, 1500);
  assert.equal(msg.swipe_info[1].extra.reasoning_signature, 'sig_123');
  assert.equal(TASK_TRACK_KEY in msg.swipe_info[1], false);
  assert.equal(msg.swipe_info[1][SWIPE_ORIGIN_KEY], 'task_bg_1');
  assert.equal(msg.mes, '当前激活内容');

  // 3. 激活槽位最终落盘为空文本且无思考时，清除残留 reasoning
  msg.swipe_id = 1;
  msg.extra = { reasoning: '旧残留', reasoning_duration: 100, reasoning_signature: 'old' };
  writeTaskResultToMessage(
    msg,
    1,
    { id: 'task_empty', text: '', reasoning: '' },
    { isFinal: true, finishedIso: '2026-01-01T00:01:00.000Z' },
  );
  assert.equal(msg.mes, '');
  assert.equal(msg.extra.reasoning, undefined);
  assert.equal(msg.extra.reasoning_duration, undefined);
  assert.equal(msg.swipe_info[1].extra.reasoning, undefined);
});

test('persistTaskResult：同聊天隐藏分支静默落盘 + 跨聊天切走后 400 冲突自动重试合并', async () => {
  // 场景 1：仍在目标聊天，但目标位于隐藏分支
  {
    let saveChatCalls = 0;
    const hiddenMsg = {
      name: 'Alice',
      is_user: false,
      mes: '...',
      swipe_id: 0,
      swipes: ['...'],
      swipe_info: [{ [TASK_TRACK_KEY]: 't_hidden_save', extra: {} }],
      extra: {},
    };
    const stCtx = {
      characterId: 0,
      groupId: null,
      characters: [{ name: 'Alice', avatar: 'alice.png', chat: 'chat1' }],
      chatId: 'chat1',
      chat: [
        {
          name: 'Alice',
          is_user: false,
          mes: '主线',
          swipe_id: 0,
          swipes: ['主线', '支线'],
          swipe_info: [{}, { [BRANCH_TAIL_KEY]: [hiddenMsg] }],
        },
      ],
      saveChat: async () => {
        saveChatCalls++;
      },
    };

    await withMockEnv(stCtx, async ({ toasts }) => {
      const task = {
        id: 't_hidden_save',
        mode: 'send',
        chatKey: 'char:alice.png:chat1',
        avatarUrl: 'alice.png',
        chName: 'Alice',
        fileName: 'chat1',
        targetMesId: 1,
        swipeIndex: 0,
        startedAt: Date.now(),
        text: '',
        reasoning: '',
      };
      const res = await persistTaskResult(task, '隐藏分支最终答案', '隐藏思考');
      assert.equal(res.wasVisible, false);
      assert.equal(saveChatCalls, 1);
      assert.equal(hiddenMsg.mes, '隐藏分支最终答案');
      assert.equal(hiddenMsg.extra.reasoning, '隐藏思考');
      assert.equal(TASK_TRACK_KEY in hiddenMsg.swipe_info[0], false);
      assert.equal(toasts.success.length, 1);
    });
  }

  // 场景 2：已切走到另一个聊天 -> /api/chats/get + /api/chats/save，首次 save 返回 400 时自动重试一次
  {
    const stCtx = {
      characterId: 1,
      groupId: null,
      characters: [
        { name: 'Alice', avatar: 'alice.png', chat: 'chat1' },
        { name: 'Bob', avatar: 'bob.png', chat: 'chat_bob' },
      ],
      chatId: 'chat_bob',
      chat: [],
      getRequestHeaders: () => ({ 'Content-Type': 'application/json' }),
      humanizedDateTime: () => '2026-01-01 12:00',
    };

    await withMockEnv(stCtx, async ({ toasts }) => {
      let getCount = 0;
      let saveCount = 0;
      let lastSavedPayload = null;

      globalThis.fetch = async (url, init) => {
        if (url === '/api/chats/get') {
          getCount++;
          return {
            ok: true,
            status: 200,
            json: async () => [
              { user_name: 'User', character_name: 'Alice' },
              {
                name: 'Alice',
                is_user: false,
                mes: '...',
                swipe_id: 0,
                swipes: ['...'],
                swipe_info: [{ [TASK_TRACK_KEY]: 't_remote', extra: {} }],
                extra: {},
              },
            ],
          };
        }
        if (url === '/api/chats/save') {
          saveCount++;
          lastSavedPayload = JSON.parse(init.body);
          return {
            ok: saveCount >= 2,
            status: saveCount === 1 ? 400 : 200,
          };
        }
        throw new Error(`unexpected fetch: ${url}`);
      };

      const task = {
        id: 't_remote',
        mode: 'send',
        chatKey: 'char:alice.png:chat1',
        avatarUrl: 'alice.png',
        chName: 'Alice',
        fileName: 'chat1.jsonl',
        targetMesId: 0,
        swipeIndex: 0,
        startedAt: Date.now(),
        text: '',
        reasoning: '',
      };

      const res = await persistTaskResult(task, '跨聊天落盘内容', '');
      assert.equal(res.wasVisible, false);
      assert.equal(getCount, 2);
      assert.equal(saveCount, 2);
      assert.equal(lastSavedPayload.file_name, 'chat1');
      assert.equal(lastSavedPayload.chat[1].mes, '跨聊天落盘内容');
      assert.equal(TASK_TRACK_KEY in lastSavedPayload.chat[1].swipe_info[0], false);
      assert.equal(toasts.success.length, 1);
      assert.equal(toasts.error.length, 0);
    });
  }
});

test('normalizeMaxRecent：非法输入与上下界夹取', () => {
  assert.equal(normalizeMaxRecent('not-a-number', 50), 50);
  assert.equal(normalizeMaxRecent(0), 1);
  assert.equal(normalizeMaxRecent(999), 200);
});

test('markRecentReadForChat：以单条 Swipe 为独立单位，读某 Swipe 不连带误清同层/跨层/未命中/切走时的其他 Swipe 未读', async () => {
  recentTasks.length = 0;
  const prevSettings = runtime.settings;
  runtime.settings = { persistRecent: false, maxRecent: 20 };

  const chatKey = 'char:alice.png:chat1';
  const chat = [
    {
      name: 'Alice',
      is_user: false,
      mes: 'F0-S0',
      swipe_id: 0,
      swipes: ['F0-S0', 'F0-S1'],
      // 模拟已完成落盘（TASK_TRACK_KEY 已清除且时间戳缺失/被覆盖），仅凭永久 SWIPE_ORIGIN_KEY 精确识别
      swipe_info: [
        { [SWIPE_ORIGIN_KEY]: 't_f0_s0' },
        { [SWIPE_ORIGIN_KEY]: 't_f0_s1' },
      ],
    },
    {
      name: 'Alice',
      is_user: false,
      mes: 'F1-S0',
      swipe_id: 0,
      swipes: ['F1-S0', 'F1-S1'],
      swipe_info: [
        { [SWIPE_ORIGIN_KEY]: 't_f1_s0' },
        { [SWIPE_ORIGIN_KEY]: 't_f1_s1' },
      ],
    },
  ];
  const stCtx = {
    characterId: 0,
    groupId: null,
    characters: [{ name: 'Alice', avatar: 'alice.png', chat: 'chat1' }],
    chatId: 'chat1',
    chat,
    saveSettingsDebounced: () => {},
  };

  try {
    await withMockEnv(stCtx, async () => {
      for (const [id, mesId, swipeIndex] of [
        ['t_f0_s0', 0, 0],
        ['t_f0_s1', 0, 1],
        ['t_f1_s0', 1, 0],
        ['t_f1_s1', 1, 1],
        ['t_unmatched', 9, 0],
      ]) {
        recordRecentTask(
          { id, mode: 'swipe', chatKey, avatarUrl: 'alice.png', chName: 'Alice', fileName: 'chat1', targetMesId: mesId, swipeIndex, startedAt: Date.now(), text: id },
          'done',
          '',
          { wasVisible: false },
        );
      }

      const isUnread = id => recentTasks.find(r => r.id === id)?.unread;

      // 1. 仅切换第 0 层（mesId: 0）时，只标第 0 层当前激活的 S0 已读；同层 S1、第 1 层 S0/S1、未命中项均保持未读
      markRecentReadForChat(chatKey, { mesId: 0 });
      assert.equal(isUnread('t_f0_s0'), false);
      assert.equal(isUnread('t_f0_s1'), true);
      assert.equal(isUnread('t_f1_s0'), true);
      assert.equal(isUnread('t_f1_s1'), true);
      assert.equal(isUnread('t_unmatched'), true);

      // 2. 全量刷新当前聊天时，仅当前各层激活 Swipe（F1-S0）已读；同层非激活（F0-S1、F1-S1）与未命中项绝不被误清
      markRecentReadForChat(chatKey);
      assert.equal(isUnread('t_f1_s0'), false);
      assert.equal(isUnread('t_f0_s1'), true);
      assert.equal(isUnread('t_f1_s1'), true);
      assert.equal(isUnread('t_unmatched'), true);

      // 3. 切到第 0 层 S1 后，再触发 mesId: 0，仅 F0-S1 变已读，F1-S1 仍未读
      chat[0].swipe_id = 1;
      markRecentReadForChat(chatKey, { mesId: 0 });
      assert.equal(isUnread('t_f0_s1'), false);
      assert.equal(isUnread('t_f1_s1'), true);

      // 4. chat 为空或当前不在目标聊天时，绝不误清任何未读
      stCtx.chat = [];
      markRecentReadForChat(chatKey);
      assert.equal(isUnread('t_f1_s1'), true);
      assert.equal(isUnread('t_unmatched'), true);

      stCtx.chatId = 'other_chat';
      markRecentReadForChat(chatKey);
      assert.equal(isUnread('t_f1_s1'), true);
      assert.equal(isUnread('t_unmatched'), true);
    });
  } finally {
    clearRecentTasks();
    runtime.settings = prevSettings;
  }
});

test('notifyState：同步 body[data-bg-generating] 宿主状态属性以驱动发送/停止/排队按钮显隐', async () => {
  tasks.clear();
  const prevDoc = globalThis.document;
  globalThis.document = { body: { dataset: {} }, getElementById: () => null };

  const chat = [
    {
      name: 'AI',
      is_user: false,
      mes: 'streaming...',
      swipe_id: 0,
      swipes: ['streaming...'],
      swipe_info: [{ [TASK_TRACK_KEY]: 't_live' }],
    },
  ];
  const stCtx = {
    characterId: 0,
    groupId: null,
    chatId: 'chat_bg_attr',
    characters: [{ name: 'Alice', avatar: 'alice.png', chat: 'chat_bg_attr' }],
    chat,
  };
  const chatKey = 'char:alice.png:chat_bg_attr';

  try {
    await withMockEnv(stCtx, async () => {
      tasks.set('t_live', { id: 't_live', chatKey, status: 'streaming' });
      notifyState(chatKey);
      assert.equal(globalThis.document.body.dataset.bgGenerating, 'true');

      // 切到其他聊天时当前画面无活跃任务 -> 移除属性
      stCtx.chatId = 'chat_other';
      stCtx.characters[0].chat = 'chat_other';
      notifyState(chatKey);
      assert.equal('bgGenerating' in globalThis.document.body.dataset, false);

      // 切回原聊天 -> 恢复属性
      stCtx.chatId = 'chat_bg_attr';
      stCtx.characters[0].chat = 'chat_bg_attr';
      notifyState(chatKey);
      assert.equal(globalThis.document.body.dataset.bgGenerating, 'true');

      // 任务结束 -> 移除属性
      tasks.delete('t_live');
      notifyState(chatKey);
      assert.equal('bgGenerating' in globalThis.document.body.dataset, false);
    });
  } finally {
    tasks.clear();
    globalThis.document = prevDoc;
  }
});

test('jumpToTask：跳转聊天前同步发出收纳事件，不等待切角色/切聊天异步完成后再收起胶囊', async () => {
  const prevDoc = globalThis.document;
  globalThis.document = { body: { dataset: {} }, getElementById: () => null };
  const order = [];
  const off = bus.on('bg:ui:refresh', detail => {
    order.push({
      type: 'ui-refresh',
      closePanel: Boolean(detail?.closePanel),
      closeOnly: Boolean(detail?.closeOnly),
    });
  });

  const stCtx = {
    characterId: 0,
    groupId: null,
    chatId: 'chat_a',
    characters: [
      { name: 'Alice', avatar: 'alice.png', chat: 'chat_a' },
      { name: 'Bob', avatar: 'bob.png', chat: 'chat_b' },
    ],
    chat: [],
    selectCharacterById: async idx => {
      order.push({ type: 'select-char-start', idx });
      await new Promise(r => setTimeout(r, 15));
      stCtx.characterId = idx;
      order.push({ type: 'select-char-end', idx });
    },
    openCharacterChat: async file => {
      order.push({ type: 'open-chat-start', file });
      await new Promise(r => setTimeout(r, 15));
      stCtx.chatId = file;
      stCtx.characters[stCtx.characterId].chat = file;
      order.push({ type: 'open-chat-end', file });
    },
  };

  try {
    await withMockEnv(stCtx, async () => {
      await jumpToTask({
        id: 't_jump_fast',
        avatarUrl: 'bob.png',
        chName: 'Bob',
        fileName: 'chat_b_alt',
        chatKey: 'char:bob.png:chat_b_alt',
        targetMesId: -1,
      });
    });

    assert.deepEqual(order[0], { type: 'ui-refresh', closePanel: true, closeOnly: true });
    assert.equal(order[1].type, 'select-char-start');
    assert.equal(order[order.length - 1].type, 'ui-refresh');
    assert.equal(order[order.length - 1].closeOnly, false);
  } finally {
    off();
    globalThis.document = prevDoc;
  }
});

function createMockEventSource() {
  const map = new Map();
  return {
    on(ev, fn) {
      if (!map.has(ev)) map.set(ev, []);
      map.get(ev).push(fn);
    },
    makeLast(ev, fn) {
      if (!map.has(ev)) map.set(ev, []);
      const list = map.get(ev);
      const idx = list.indexOf(fn);
      if (idx !== -1) list.splice(idx, 1);
      list.push(fn);
    },
    removeListener(ev, fn) {
      const list = map.get(ev);
      if (!list) return;
      const idx = list.indexOf(fn);
      if (idx !== -1) list.splice(idx, 1);
    },
    async emit(ev, ...args) {
      const list = (map.get(ev) || []).slice();
      for (const fn of list) {
        await fn(...args);
      }
    },
  };
}

function createMinimalNativeMock(sendOpenAIRequestImpl) {
  return {
    sendOpenAIRequest: sendOpenAIRequestImpl,
    getStoppingStrings: () => [],
    cleanUpMessage: ({ getMessage }) => String(getMessage ?? ''),
    getRegexedString: text => String(text ?? ''),
    regex_placement: { REASONING: 4, USER_INPUT: 1, AI_OUTPUT: 2 },
    parseReasoningFromString: () => null,
    extractReasoningFromData: () => '',
    extractReasoningSignatureFromData: () => '',
  };
}

test('streamingProcessor 契约与流式工具消费：SPreset 类包装器能正常接管流并消费 toolCalls 为正文且不重复预处理', async () => {
  tasks.clear();
  recentTasks.length = 0;
  const prevSettings = runtime.settings;
  const prevJQuery = globalThis.$;
  const prevWindow = globalThis.window;
  runtime.settings = { persistRecent: false, maxRecent: 10 };
  globalThis.$ = () => ({
    length: 0,
    find: () => ({ html: () => {}, text: () => ({ prop: () => {} }) }),
    removeClass: () => {},
    attr: () => {},
    toggleClass: () => {},
  });
  globalThis.window = { setTimeout, clearTimeout };

  const eventSource = createMockEventSource();
  const eventTypes = {
    CHAT_COMPLETION_SETTINGS_READY: 'chat_completion_settings_ready',
    STREAM_TOKEN_RECEIVED: 'stream_token_received',
    MESSAGE_RECEIVED: 'message_received',
    CHARACTER_MESSAGE_RENDERED: 'character_message_rendered',
    GENERATION_ENDED: 'generation_ended',
  };

  const chatKey = 'char:alice.png:chat_spreset';
  const taskId = 'bg_send_spreset_1';
  const chat = [
    { name: 'User', is_user: true, is_system: false, mes: '开始故事' },
    {
      name: 'Alice',
      is_user: false,
      is_system: false,
      mes: '...',
      swipe_id: 0,
      swipes: ['...'],
      swipe_info: [{ [TASK_TRACK_KEY]: taskId, extra: {} }],
      extra: {},
    },
  ];

  let nonStreamPreprocessRuns = 0;
  let toolInvokeCalls = 0;
  let sawProcessorInSettingsReady = false;
  let sawActiveFlagInMessageReceived = false;
  let sawBgFlagInGenEnded = false;
  const streamTokens = [];

  // 模拟外部扩展（如 SPreset）在 CHAT_COMPLETION_SETTINGS_READY 包装 streamingProcessor.generate
  eventSource.on(eventTypes.CHAT_COMPLETION_SETTINGS_READY, () => {
    const proc = globalThis.SillyTavern.getContext().streamingProcessor;
    if (!proc) return;
    sawProcessorInSettingsReady = true;
    proc.__extStreamingActive = true;
    const origGenerate = proc.generate;
    proc.generate = async function (...args) {
      const origGen = this.generator;
      this.generator = async function* () {
        let lastPacket = null;
        let lastToolCalls = null;
        for await (const pkt of origGen()) {
          lastPacket = pkt;
          if (Array.isArray(pkt.toolCalls) && pkt.toolCalls.length) {
            lastToolCalls = pkt.toolCalls;
          }
          yield { ...pkt, toolCalls: [] };
        }
        if (lastPacket && lastToolCalls) {
          const callArgs = JSON.parse(lastToolCalls[0][0].function.arguments);
          yield {
            ...lastPacket,
            text: `<game>${callArgs.game_content}</game>`,
            toolCalls: [],
          };
        }
      };
      return await origGenerate.apply(this, args);
    };
  });

  // 模拟外部扩展在 MESSAGE_RECEIVED 中检查 streamingProcessor 标记避免二次预处理
  eventSource.on(eventTypes.MESSAGE_RECEIVED, mesId => {
    const proc = globalThis.SillyTavern.getContext().streamingProcessor;
    if (proc?.__extStreamingActive) {
      sawActiveFlagInMessageReceived = true;
      return;
    }
    nonStreamPreprocessRuns += 1;
    chat[mesId].mes = `[DUP]${chat[mesId].mes}`;
  });

  eventSource.on(eventTypes.STREAM_TOKEN_RECEIVED, text => {
    streamTokens.push(text);
  });

  eventSource.on(eventTypes.GENERATION_ENDED, () => {
    sawBgFlagInGenEnded = isInBgLifecycleEvent();
  });

  const stCtx = {
    characterId: 0,
    groupId: null,
    chatId: 'chat_spreset',
    characters: [{ name: 'Alice', avatar: 'alice.png', chat: 'chat_spreset' }],
    chat,
    streamingProcessor: null,
    chatCompletionSettings: { stream_openai: true },
    eventSource,
    eventTypes,
    ToolManager: {
      RECURSE_LIMIT: 5,
      canPerformToolCalls: () => true,
      hasToolCalls: payload => Array.isArray(payload) && payload.length > 0,
      invokeFunctionTools: async () => {
        toolInvokeCalls += 1;
        return { invocations: [], errors: [], stealthCalls: [] };
      },
    },
    humanizedDateTime: () => 'now',
    saveChat: async () => {},
    updateMessageBlock: () => {},
    updateReasoningUI: () => {},
    messageFormatting: t => t,
    extractMessageFromData: () => '',
  };

  const native = createMinimalNativeMock(async () => {
    await eventSource.emit(eventTypes.CHAT_COMPLETION_SETTINGS_READY, { stream: true });
    return async function* () {
      yield {
        text: '',
        swipes: [],
        toolCalls: [],
        state: { reasoning: '思维链内容', signature: 'sig_1' },
      };
      yield {
        text: '',
        swipes: [],
        toolCalls: [[{ id: 'call_1', function: { name: 'reply_tool', arguments: '{"game_content":"真正的正文内容"}' } }]],
        state: { reasoning: '思维链内容', signature: 'sig_1' },
      };
    };
  });

  try {
    await withMockEnv(stCtx, async () => {
      const uninstall = installStreamingProcessorContextHook();
      try {
        const task = createAndRegisterTask({
          id: taskId,
          mode: 'send',
          genType: 'normal',
          chatKey,
          avatarUrl: 'alice.png',
          chName: 'Alice',
          fileName: 'chat_spreset',
          targetMesId: 1,
          swipeIndex: 0,
          startedAt: Date.now(),
          startedIso: new Date().toISOString(),
        });
        task.status = 'streaming';

        await runNativeBackgroundRequest(task, native, 'normal', [{ role: 'user', content: '开始故事' }]);

        assert.equal(sawProcessorInSettingsReady, true);
        assert.equal(sawActiveFlagInMessageReceived, true);
        assert.equal(nonStreamPreprocessRuns, 0);
        assert.equal(toolInvokeCalls, 0);
        assert.equal(sawBgFlagInGenEnded, true);
        assert.equal(isInBgLifecycleEvent(), false);
        assert.equal(globalThis.SillyTavern.getContext().streamingProcessor, null);
        assert.equal(chat[1].mes, '<game>真正的正文内容</game>');
        assert.equal(chat[1].swipes[0], '<game>真正的正文内容</game>');
        assert.equal(chat[1].extra.reasoning, '思维链内容');
        assert.equal(streamTokens[streamTokens.length - 1], '<game>真正的正文内容</game>');
      } finally {
        uninstall();
      }
    });
  } finally {
    tasks.clear();
    recentTasks.length = 0;
    runtime.settings = prevSettings;
    globalThis.$ = prevJQuery;
    globalThis.window = prevWindow;
  }
});

test('streamingProcessor 契约：非流式模式不投影 processor，且支持 generate() 返回值包装器与并发握手隔离', async () => {
  tasks.clear();
  recentTasks.length = 0;
  const prevSettings = runtime.settings;
  const prevJQuery = globalThis.$;
  const prevWindow = globalThis.window;
  runtime.settings = { persistRecent: false, maxRecent: 10 };
  globalThis.$ = () => ({ length: 0, find: () => ({ html: () => {}, text: () => ({ prop: () => {} }) }), removeClass: () => {}, attr: () => {}, toggleClass: () => {} });
  globalThis.window = { setTimeout, clearTimeout };

  const eventSource = createMockEventSource();
  const eventTypes = {
    CHAT_COMPLETION_SETTINGS_READY: 'chat_completion_settings_ready',
    MESSAGE_RECEIVED: 'message_received',
    CHARACTER_MESSAGE_RENDERED: 'character_message_rendered',
    GENERATION_ENDED: 'generation_ended',
  };

  const chatKey = 'char:alice.png:chat_nonstream';
  const chat = [
    {
      name: 'Alice',
      is_user: false,
      is_system: false,
      mes: '...',
      swipe_id: 0,
      swipes: ['...'],
      swipe_info: [{ [TASK_TRACK_KEY]: 't_nonstream', extra: {} }],
      extra: {},
    },
  ];

  let nonStreamSawProcAtReady = null;
  let nonStreamSawProcAtReceived = null;

  eventSource.on(eventTypes.CHAT_COMPLETION_SETTINGS_READY, () => {
    nonStreamSawProcAtReady = globalThis.SillyTavern.getContext().streamingProcessor;
  });
  eventSource.on(eventTypes.MESSAGE_RECEIVED, mesId => {
    nonStreamSawProcAtReceived = globalThis.SillyTavern.getContext().streamingProcessor;
    chat[mesId].mes = `[PREPROCESSED]${chat[mesId].mes}`;
  });

  const stCtx = {
    characterId: 0,
    groupId: null,
    chatId: 'chat_nonstream',
    characters: [{ name: 'Alice', avatar: 'alice.png', chat: 'chat_nonstream' }],
    chat,
    streamingProcessor: null,
    chatCompletionSettings: { stream_openai: false },
    eventSource,
    eventTypes,
    humanizedDateTime: () => 'now',
    saveChat: async () => {},
    updateMessageBlock: () => {},
    updateReasoningUI: () => {},
    messageFormatting: t => t,
    extractMessageFromData: data => data.text || '',
  };

  const nativeNonStream = createMinimalNativeMock(async () => {
    await eventSource.emit(eventTypes.CHAT_COMPLETION_SETTINGS_READY, { stream: false });
    return { text: '非流式正文' };
  });

  try {
    await withMockEnv(stCtx, async () => {
      const uninstall = installStreamingProcessorContextHook();
      try {
        // 1. 非流式：绝不暴露 streamingProcessor
        const t1 = createAndRegisterTask({
          id: 't_nonstream',
          mode: 'send',
          genType: 'normal',
          chatKey,
          avatarUrl: 'alice.png',
          chName: 'Alice',
          fileName: 'chat_nonstream',
          targetMesId: 0,
          swipeIndex: 0,
          startedAt: Date.now(),
          startedIso: new Date().toISOString(),
        });
        t1.status = 'streaming';
        await runNativeBackgroundRequest(t1, nativeNonStream, 'normal', []);
        assert.equal(nonStreamSawProcAtReady, null);
        assert.equal(nonStreamSawProcAtReceived, null);
        assert.equal(chat[0].mes, '[PREPROCESSED]非流式正文');

        // 2. 并发流式握手隔离 + generate() 返回值改写 + 不覆盖原生 streamingProcessor
        const nativeSentinel = { isRealNative: true };
        stCtx.streamingProcessor = nativeSentinel;
        await withProjectedStreamingProcessor({ isFakeBg: true }, async () => {
          assert.equal(globalThis.SillyTavern.getContext().streamingProcessor, nativeSentinel);
        });
        stCtx.streamingProcessor = null;

        const seenProcs = [];
        const events = createMockEventSource();
        stCtx.eventSource = events;
        stCtx.chatCompletionSettings.stream_openai = true;

        chat.push(
          {
            name: 'Alice',
            is_user: false,
            is_system: false,
            mes: '...',
            swipe_id: 0,
            swipes: ['...'],
            swipe_info: [{ [TASK_TRACK_KEY]: 't_c1', extra: {} }],
            extra: {},
          },
          {
            name: 'Alice',
            is_user: false,
            is_system: false,
            mes: '...',
            swipe_id: 0,
            swipes: ['...'],
            swipe_info: [{ [TASK_TRACK_KEY]: 't_c2', extra: {} }],
            extra: {},
          },
        );

        events.on(eventTypes.CHAT_COMPLETION_SETTINGS_READY, () => {
          const proc = globalThis.SillyTavern.getContext().streamingProcessor;
          seenProcs.push(proc);
          const origGenerate = proc.generate;
          proc.generate = async function (...args) {
            const raw = await origGenerate.apply(this, args);
            return `[WRAPPED:${proc.messageId}]${raw}`;
          };
        });

        let task2StartedBeforeTask1FetchDone = false;
        let task1FetchDone = false;

        const nativeConcurrent = createMinimalNativeMock(async (_type, msgs) => {
          const tag = msgs[0].content;
          await events.emit(eventTypes.CHAT_COMPLETION_SETTINGS_READY, { stream: true });
          if (tag === 'first') {
            await new Promise(r => setTimeout(r, 40));
            task1FetchDone = true;
          } else if (!task1FetchDone) {
            task2StartedBeforeTask1FetchDone = true;
          }
          return async function* () {
            yield { text: `body_${tag}`, swipes: [], toolCalls: [], state: { reasoning: '' } };
          };
        });

        const tc1 = createAndRegisterTask({
          id: 't_c1',
          mode: 'send',
          genType: 'normal',
          chatKey,
          avatarUrl: 'alice.png',
          chName: 'Alice',
          fileName: 'chat_nonstream',
          targetMesId: 1,
          swipeIndex: 0,
          startedAt: Date.now(),
          startedIso: new Date().toISOString(),
        });
        tc1.status = 'streaming';
        const tc2 = createAndRegisterTask({
          id: 't_c2',
          mode: 'send',
          genType: 'normal',
          chatKey,
          avatarUrl: 'alice.png',
          chName: 'Alice',
          fileName: 'chat_nonstream',
          targetMesId: 2,
          swipeIndex: 0,
          startedAt: Date.now(),
          startedIso: new Date().toISOString(),
        });
        tc2.status = 'streaming';

        await Promise.all([
          runNativeBackgroundRequest(tc1, nativeConcurrent, 'normal', [{ role: 'user', content: 'first' }]),
          runNativeBackgroundRequest(tc2, nativeConcurrent, 'normal', [{ role: 'user', content: 'second' }]),
        ]);

        assert.equal(seenProcs.length, 2);
        assert.notEqual(seenProcs[0], seenProcs[1]);
        assert.equal(task2StartedBeforeTask1FetchDone, true);
        assert.equal(chat[1].mes, '[WRAPPED:1]body_first');
        assert.equal(chat[2].mes, '[WRAPPED:2]body_second');
      } finally {
        uninstall();
      }
      // 清理后还原原 getContext
      assert.equal(globalThis.SillyTavern.getContext().streamingProcessor, null);
    });
  } finally {
    tasks.clear();
    recentTasks.length = 0;
    runtime.settings = prevSettings;
    globalThis.$ = prevJQuery;
    globalThis.window = prevWindow;
  }
});

test('原生 ToolManager 闭环：常规工具多轮递归与 stealth 隐身工具终止语义', async () => {
  tasks.clear();
  recentTasks.length = 0;
  const prevSettings = runtime.settings;
  const prevJQuery = globalThis.$;
  const prevWindow = globalThis.window;
  runtime.settings = { persistRecent: false, maxRecent: 10 };
  globalThis.$ = () => ({ length: 0, find: () => ({ html: () => {}, text: () => ({ prop: () => {} }) }), removeClass: () => {}, attr: () => {}, toggleClass: () => {} });
  globalThis.window = { setTimeout, clearTimeout };

  const eventSource = createMockEventSource();
  const eventTypes = {
    CHAT_COMPLETION_SETTINGS_READY: 'chat_completion_settings_ready',
    MESSAGE_RECEIVED: 'message_received',
    CHARACTER_MESSAGE_RENDERED: 'character_message_rendered',
    GENERATION_ENDED: 'generation_ended',
  };

  // === 场景 A：常规多轮工具调用递归 ===
  const chatA = [
    { name: 'User', is_user: true, is_system: false, mes: '查一下天气' },
    {
      name: 'Alice',
      is_user: false,
      is_system: false,
      mes: '...',
      swipe_id: 0,
      swipes: ['...'],
      swipe_info: [{ [TASK_TRACK_KEY]: 't_tool_multi', extra: {} }],
      extra: {},
    },
  ];
  const chatKeyA = 'char:alice.png:chat_tools';
  const promptSnapshots = [];
  let deletedPlaceholderBeforeInvoke = false;

  const stCtxA = {
    characterId: 0,
    groupId: null,
    chatId: 'chat_tools',
    characters: [{ name: 'Alice', avatar: 'alice.png', chat: 'chat_tools' }],
    chat: chatA,
    streamingProcessor: null,
    chatCompletionSettings: { stream_openai: true },
    eventSource,
    eventTypes,
    deleteLastMessage: async () => {
      chatA.pop();
    },
    addOneMessage: () => {},
    scrollChatToBottom: () => {},
    humanizedDateTime: () => 'now',
    saveChat: async () => {},
    updateMessageBlock: () => {},
    updateReasoningUI: () => {},
    messageFormatting: t => t,
    extractMessageFromData: () => '',
    ToolManager: {
      RECURSE_LIMIT: 5,
      canPerformToolCalls: () => true,
      hasToolCalls: payload => Array.isArray(payload) && payload.length > 0,
      invokeFunctionTools: async payload => {
        deletedPlaceholderBeforeInvoke = chatA.length === 1;
        const call = payload[0][0];
        return {
          invocations: [
            {
              id: call.id,
              displayName: 'Weather',
              name: call.function.name,
              parameters: call.function.arguments,
              result: '{"temp":22}',
            },
          ],
          errors: [],
          stealthCalls: [],
        };
      },
      saveFunctionToolInvocations: async invocations => {
        chatA.push({
          name: 'System',
          is_system: true,
          is_user: false,
          mes: '<details>tool</details>',
          extra: { isSmallSys: true, tool_invocations: invocations },
        });
      },
    },
  };

  let callCountA = 0;
  const nativeA = createMinimalNativeMock(async (_type, msgs) => {
    callCountA += 1;
    promptSnapshots.push(msgs);
    await eventSource.emit(eventTypes.CHAT_COMPLETION_SETTINGS_READY, { stream: true });
    if (callCountA === 1) {
      return async function* () {
        yield {
          text: '',
          swipes: [],
          toolCalls: [[{ id: 'call_w1', function: { name: 'get_weather', arguments: '{"city":"SH"}' } }]],
          state: { reasoning: '' },
        };
      };
    }
    return async function* () {
      yield {
        text: '今天上海 22 度。',
        swipes: [],
        toolCalls: [],
        state: { reasoning: '' },
      };
    };
  });

  // === 场景 B：stealth 隐身工具直接交付正文并终止 ===
  const chatB = [
    { name: 'User', is_user: true, is_system: false, mes: '请写回复' },
    {
      name: 'Alice',
      is_user: false,
      is_system: false,
      mes: '...',
      swipe_id: 0,
      swipes: ['...'],
      swipe_info: [{ [TASK_TRACK_KEY]: 't_tool_stealth', extra: {} }],
      extra: {},
    },
  ];
  let stealthCallCount = 0;
  let stealthSavedCount = 0;
  const stCtxB = {
    ...stCtxA,
    chatId: 'chat_stealth',
    characters: [{ name: 'Alice', avatar: 'alice.png', chat: 'chat_stealth' }],
    chat: chatB,
    deleteLastMessage: async () => {
      chatB.pop();
    },
    saveChat: async () => {
      stealthSavedCount += 1;
    },
    ToolManager: {
      RECURSE_LIMIT: 5,
      canPerformToolCalls: () => true,
      hasToolCalls: payload => Array.isArray(payload) && payload.length > 0,
      invokeFunctionTools: async payload => {
        // 占位已被删除，stealth 工具直接写入正文楼层
        assert.equal(chatB.length, 1);
        const args = JSON.parse(payload[0][0].function.arguments);
        chatB.push({ name: 'Alice', is_user: false, is_system: false, mes: args.body, extra: {} });
        return { invocations: [], errors: [], stealthCalls: ['deliver_reply'] };
      },
    },
  };
  const nativeB = createMinimalNativeMock(async () => {
    stealthCallCount += 1;
    await eventSource.emit(eventTypes.CHAT_COMPLETION_SETTINGS_READY, { stream: true });
    return async function* () {
      yield {
        text: '',
        swipes: [],
        toolCalls: [[{ id: 'call_s1', function: { name: 'deliver_reply', arguments: '{"body":"隐身工具直出正文"}' } }]],
        state: { reasoning: '' },
      };
    };
  });

  try {
    await withMockEnv(stCtxA, async () => {
      const uninstall = installStreamingProcessorContextHook();
      try {
        const taskA = createAndRegisterTask({
          id: 't_tool_multi',
          mode: 'send',
          genType: 'normal',
          chatKey: chatKeyA,
          avatarUrl: 'alice.png',
          chName: 'Alice',
          fileName: 'chat_tools',
          targetMesId: 1,
          swipeIndex: 0,
          startedAt: Date.now(),
          startedIso: new Date().toISOString(),
        });
        taskA.status = 'streaming';

        await runNativeBackgroundRequest(taskA, nativeA, 'normal', [{ role: 'user', content: '查一下天气' }]);

        assert.equal(callCountA, 2);
        assert.equal(deletedPlaceholderBeforeInvoke, true);
        assert.equal(chatA.length, 3);
        assert.equal(chatA[1].is_system, true);
        assert.equal(chatA[1].extra.tool_invocations[0].name, 'get_weather');
        assert.equal(chatA[2].mes, '今天上海 22 度。');
        assert.equal(chatA[2].swipe_info[0][TASK_TRACK_KEY], undefined);
        // 第二轮请求中已携带工具调用与工具结果
        assert.equal(promptSnapshots[1].some(m => m.role === 'tool' && m.name === 'get_weather'), true);
      } finally {
        uninstall();
      }
    });

    await withMockEnv(stCtxB, async () => {
      const uninstall = installStreamingProcessorContextHook();
      try {
        const taskB = createAndRegisterTask({
          id: 't_tool_stealth',
          mode: 'send',
          genType: 'normal',
          chatKey: 'char:alice.png:chat_stealth',
          avatarUrl: 'alice.png',
          chName: 'Alice',
          fileName: 'chat_stealth',
          targetMesId: 1,
          swipeIndex: 0,
          startedAt: Date.now(),
          startedIso: new Date().toISOString(),
        });
        taskB.status = 'streaming';

        await runNativeBackgroundRequest(taskB, nativeB, 'normal', [{ role: 'user', content: '请写回复' }]);

        assert.equal(stealthCallCount, 1);
        assert.equal(chatB.length, 2);
        assert.equal(chatB[1].mes, '隐身工具直出正文');
        assert.ok(stealthSavedCount >= 1);
      } finally {
        uninstall();
      }
    });
  } finally {
    tasks.clear();
    recentTasks.length = 0;
    runtime.settings = prevSettings;
    globalThis.$ = prevJQuery;
    globalThis.window = prevWindow;
  }
});

test('describeTaskLocation 与 jumpToTask：拆分已删与失败语义，跨卡失败可回跳且跨卡已删给出明确提示', async () => {
  const { describeTaskLocation } = await import('../modules/background-generate/state.js');
  const chatA = [{ name: 'User', is_user: true, mes: 'hi' }];
  const keyA = 'char:alice.png:chatA';
  const keyB = 'char:bob.png:chatB';

  // 1. 当前聊天的失败记录：置灰且不可重复跳转；跨聊天的失败记录：置灰但允许点击切回该聊天
  const errTask = { id: 't_err', status: 'error', chatKey: keyA, targetMesId: 0 };
  const errHere = describeTaskLocation(errTask, keyA, chatA);
  assert.equal(errHere.dimmed, true);
  assert.equal(errHere.missing, false);
  assert.equal(errHere.canJump, false);

  const errCross = describeTaskLocation(errTask, keyB, []);
  assert.equal(errCross.dimmed, true);
  assert.equal(errCross.canJump, true);

  // 2. 当前聊天已删的完成记录：标记 missing + dimmed + 不可跳
  const deletedTask = {
    id: 't_del',
    status: 'done',
    chatKey: keyA,
    avatarUrl: 'alice.png',
    chName: 'Alice',
    fileName: 'chatA',
    targetMesId: 2,
    finishedAt: Date.now(),
  };
  const delHere = describeTaskLocation(deletedTask, keyA, chatA);
  assert.equal(delHere.missing, true);
  assert.equal(delHere.dimmed, true);
  assert.equal(delHere.canJump, false);

  // 3. 从其他聊天点击已删历史记录切回目标聊天落地后，应提示消息已删除并清除未读
  recentTasks.length = 0;
  recentTasks.push({ ...deletedTask, unread: true });
  let switchedChar = -1;
  const stCtx = {
    characterId: 1,
    groupId: null,
    chatId: 'chatB',
    characters: [
      { name: 'Alice', avatar: 'alice.png', chat: 'chatA' },
      { name: 'Bob', avatar: 'bob.png', chat: 'chatB' },
    ],
    chat: chatA,
    selectCharacterById: async idx => {
      switchedChar = idx;
      stCtx.characterId = idx;
      stCtx.chatId = 'chatA';
    },
    openCharacterChat: async () => {},
    saveSettingsDebounced: () => {},
  };

  const prevDoc = globalThis.document;
  globalThis.document = { body: { dataset: {} }, getElementById: () => null };
  try {
    await withMockEnv(stCtx, async ({ toasts }) => {
      await jumpToTask(recentTasks[0]);
      assert.equal(switchedChar, 0);
      assert.equal(recentTasks[0].unread, false);
      assert.equal(toasts.info.some(m => m.includes('已被删除')), true);
    });
  } finally {
    recentTasks.length = 0;
    globalThis.document = prevDoc;
  }
});

test('jumpToTask：跨角色跳至非默认聊天且目标位于隐藏分支时单步切聊并在 CHAT_CHANGED 首帧前展开定位', async () => {
  const hiddenChat = [
    { is_user: true, mes: 'u0' },
    {
      is_user: false,
      mes: 'A0',
      swipe_id: 0,
      swipes: ['A0', 'A1'],
      swipe_info: [
        { extra: {} },
        {
          extra: {},
          [BRANCH_TAIL_KEY]: [
            { is_user: true, mes: 'u1-hidden' },
            {
              is_user: false,
              mes: 'target-hidden',
              swipe_id: 0,
              swipes: ['target-hidden'],
              swipe_info: [{ [SWIPE_ORIGIN_KEY]: 'task_hidden_1', extra: {} }],
            },
          ],
        },
      ],
    },
  ];

  // resolveJumpTargetPlan 准确识别隐藏分支需要展开（needsReveal: true）
  const planBefore = resolveJumpTargetPlan(hiddenChat, { id: 'task_hidden_1' });
  assert.equal(planBefore.kind, 'hit');
  assert.equal(planBefore.needsReveal, true);

  const events = [];
  let selectCalls = 0;
  let openCalls = 0;
  let loadedFile = '';
  const pendingSignals = [];
  const offPending = bus.on('chat:jump-pending', detail => pendingSignals.push(detail));

  const stCtx = {
    characterId: 0,
    groupId: null,
    chatId: 'chat_a',
    characters: [
      { name: 'Alice', avatar: 'alice.png', chat: 'chat_a' },
      { name: 'Bob', avatar: 'bob.png', chat: 'bob_old_default' },
    ],
    chat: [],
    getCurrentChatId: () => stCtx.chatId,
    selectCharacterById: async idx => {
      selectCalls++;
      stCtx.characterId = idx;
      loadedFile = stCtx.characters[idx].chat;
      stCtx.chatId = loadedFile;
      stCtx.chat = hiddenChat;
      // 模拟 CHAT_CHANGED 在首帧前触发 handlePendingCrossChatJumpOnChatChanged
      await handlePendingCrossChatJumpOnChatChanged(`char:bob.png:${loadedFile}`);
    },
    openCharacterChat: async () => {
      openCalls++;
    },
    saveSettingsDebounced: () => {},
  };

  const prevGetService = runtime.getService;
  const prevDoc = globalThis.document;
  globalThis.document = { body: { dataset: {} }, getElementById: () => null };
  runtime.getService = id => {
    if (id === 'global-swipe') {
      return {
        flushPendingSave: async () => {
          events.push('flushPendingSave');
        },
        revealBranchPath: async (steps, opts) => {
          events.push({ type: 'reveal', steps, awaitSave: opts.awaitSave });
          return true;
        },
      };
    }
    return null;
  };

  try {
    await withMockEnv(stCtx, async () => {
      await jumpToTask({
        id: 'task_hidden_1',
        status: 'done',
        avatarUrl: 'bob.png',
        chName: 'Bob',
        fileName: 'bob_target_chat',
        chatKey: 'char:bob.png:bob_target_chat',
      });

      assert.equal(selectCalls, 1);
      assert.equal(openCalls, 0);
      assert.equal(loadedFile, 'bob_target_chat');
      assert.equal(events[0], 'flushPendingSave');
      assert.equal(events[1]?.type, 'reveal');
      assert.equal(events[1]?.awaitSave, false);
      assert.equal(pendingSignals[0]?.chatKey, 'char:bob.png:bob_target_chat');
      assert.deepEqual(pendingSignals[0]?.resolveTarget(stCtx), { defer: true });
      assert.equal(pendingSignals[pendingSignals.length - 1], null);
    });
  } finally {
    offPending();
    runtime.getService = prevGetService;
    globalThis.document = prevDoc;
  }
});

test('jumpToTask：跨聊跳转进行中被同聊跳转抢占时立即清空 chat:jump-pending 防止过期意图残留', async () => {
  const pendingSignals = [];
  const offPending = bus.on('chat:jump-pending', detail => pendingSignals.push(detail));
  let releaseSelect = null;

  const stCtx = {
    characterId: 0,
    groupId: null,
    chatId: 'chat_a',
    characters: [
      { name: 'Alice', avatar: 'alice.png', chat: 'chat_a' },
      { name: 'Bob', avatar: 'bob.png', chat: 'bob_chat' },
    ],
    chat: [
      {
        is_user: false,
        mes: 'here',
        swipe_id: 0,
        swipes: ['here'],
        swipe_info: [{ [SWIPE_ORIGIN_KEY]: 'task_same', extra: {} }],
      },
    ],
    getCurrentChatId: () => stCtx.chatId,
    selectCharacterById: async () => {
      await new Promise(r => {
        releaseSelect = r;
      });
    },
    openCharacterChat: async () => {},
    saveSettingsDebounced: () => {},
  };

  const prevGetService = runtime.getService;
  const prevDoc = globalThis.document;
  globalThis.document = { body: { dataset: {} }, getElementById: () => null };
  runtime.getService = () => ({
    flushPendingSave: async () => {},
    revealBranchPath: async () => true,
  });

  try {
    await withMockEnv(stCtx, async () => {
      const crossPromise = jumpToTask({
        id: 'task_cross',
        status: 'done',
        avatarUrl: 'bob.png',
        chName: 'Bob',
        fileName: 'bob_chat',
        chatKey: 'char:bob.png:bob_chat',
      });
      await Promise.resolve();
      assert.equal(pendingSignals.length, 1);
      assert.equal(pendingSignals[0]?.chatKey, 'char:bob.png:bob_chat');

      // 跨聊尚未返回时发起同聊跳转抢占，必须立即清除 chat:jump-pending
      await jumpToTask({
        id: 'task_same',
        status: 'done',
        avatarUrl: 'alice.png',
        chName: 'Alice',
        fileName: 'chat_a',
        chatKey: 'char:alice.png:chat_a',
      });
      assert.equal(pendingSignals[pendingSignals.length - 1], null);

      releaseSelect();
      await crossPromise;
      assert.equal(pendingSignals[pendingSignals.length - 1], null);
    });
  } finally {
    offPending();
    runtime.getService = prevGetService;
    globalThis.document = prevDoc;
  }
});
