import test from 'node:test';
import assert from 'node:assert/strict';

import {
  BRANCH_TAIL_KEY,
  PREFIX_GHOSTS_KEY,
  PREFIX_HIDDEN_KEY,
  cancelDebouncedChatSave,
  flushDebouncedChatSave,
  flushPendingMessageSwiped,
  getLastMessageExistingTargetSwipeId,
  handleNativeSwipeRestore,
  hasPendingDebouncedSave,
  resetPendingSwipeSteps,
  resolveCoalescedSwipeTarget,
  revealBranchPath,
  stepSwipe,
  switchHistoricalSwipe,
} from '../modules/global-swipe/actions.js';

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
    prev: () => makeEmptyJq(),
    next: () => makeEmptyJq(),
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
  globalThis.toastr = {
    info: () => {},
    warning: () => {},
    error: () => {},
    success: () => {},
  };

  return () => {
    globalThis.$ = prev.$;
    globalThis.window = prev.window;
    globalThis.document = prev.document;
    globalThis.toastr = prev.toastr;
  };
}

function createModCtx(stCtx, { branchMode = 'dependency' } = {}) {
  const busEvents = [];
  return {
    busEvents,
    modCtx: {
      settings: { branchMode },
      bus: {
        emit: (type, detail) => busEvents.push({ type, detail }),
      },
      st: {
        getContext: () => stCtx,
        computeCurrentChatKey: () => 'char:alice:chat1',
        loadNativeModules: async () => ({ redisplayChat: async () => {} }),
        refreshSwipeUI: () => {},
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
      getService: () => null,
    },
  };
}

test('switchHistoricalSwipe（依赖分支模式）：来回切换完整保存与还原后续楼层、前缀隐藏态与幽灵摘要', async () => {
  const restoreDom = installMinimalDomMocks();
  try {
    let saveCalls = 0;
    const emitted = [];
    const stCtx = {
      chat: [
        {
          name: 'User',
          is_user: true,
          is_system: true, // 分支 S0 下第 0 层被 /hide
          mes: '开场用户消息',
          swipe_id: 0,
          swipes: ['开场用户消息'],
          swipe_info: [{ extra: { compress_cache: { ghostId: 'ghost_s0' } } }],
          extra: { compress_cache: { ghostId: 'ghost_s0' } },
        },
        {
          name: 'Alice',
          is_user: false,
          is_system: false,
          mes: '回复 S0',
          swipe_id: 0,
          swipes: ['回复 S0', '回复 S1'],
          swipe_info: [
            { extra: { tag: 's0' } },
            {
              extra: { tag: 's1' },
              [PREFIX_GHOSTS_KEY]: { '0': 'ghost_s1' },
              [BRANCH_TAIL_KEY]: [
                { name: 'User', is_user: true, is_system: false, mes: 'S1 后续用户', extra: {} },
                { name: 'Alice', is_user: false, is_system: false, mes: 'S1 后续回复', extra: {} },
              ],
            },
          ],
          extra: { tag: 's0' },
        },
        { name: 'User', is_user: true, is_system: false, mes: 'S0 后续用户', extra: {} },
      ],
      chatMetadata: { tainted: true },
      eventTypes: { MESSAGE_SWIPED: 'MESSAGE_SWIPED' },
      eventSource: {
        emit: async (ev, id) => emitted.push({ ev, id }),
      },
      updateMessageBlock: () => {},
      saveChat: async () => {
        saveCalls++;
      },
    };

    const { modCtx, busEvents } = createModCtx(stCtx, { branchMode: 'dependency' });

    // 1. 从 S0 切到 S1（传 -1 测试循环取模）
    const ok1 = await switchHistoricalSwipe(modCtx, 1, -1);
    assert.equal(ok1, true);
    assert.equal(stCtx.chat[1].swipe_id, 1);
    assert.equal(stCtx.chat[1].mes, '回复 S1');
    assert.deepEqual(
      stCtx.chat.map(m => m.mes),
      ['开场用户消息', '回复 S1', 'S1 后续用户', 'S1 后续回复'],
    );
    // S1 缺省无 PREFIX_HIDDEN_KEY -> 第 0 层自动恢复可见；幽灵摘要切为 ghost_s1
    assert.equal(stCtx.chat[0].is_system, false);
    assert.equal(stCtx.chat[0].extra.compress_cache.ghostId, 'ghost_s1');
    // S0 的后续与前缀状态已完整收起在 swipe_info[0]
    assert.equal(stCtx.chat[1].swipe_info[0][BRANCH_TAIL_KEY].length, 1);
    assert.equal(stCtx.chat[1].swipe_info[0][BRANCH_TAIL_KEY][0].mes, 'S0 后续用户');
    assert.deepEqual(stCtx.chat[1].swipe_info[0][PREFIX_HIDDEN_KEY], [0]);
    assert.deepEqual(stCtx.chat[1].swipe_info[0][PREFIX_GHOSTS_KEY], { '0': 'ghost_s0' });
    // 目标槽位 S1 上已消费的分支字段应清理
    assert.equal(BRANCH_TAIL_KEY in stCtx.chat[1].swipe_info[1], false);
    assert.equal(PREFIX_GHOSTS_KEY in stCtx.chat[1].swipe_info[1], false);
    assert.equal(busEvents.some(e => e.type === 'gs:branch:changed'), true);

    // 2. 从 S1 切回 S0 -> 完整无损还原
    const ok2 = await switchHistoricalSwipe(modCtx, 1, 0);
    assert.equal(ok2, true);
    assert.equal(stCtx.chat[1].swipe_id, 0);
    assert.deepEqual(
      stCtx.chat.map(m => m.mes),
      ['开场用户消息', '回复 S0', 'S0 后续用户'],
    );
    assert.equal(stCtx.chat[0].is_system, true);
    assert.equal(stCtx.chat[0].extra.compress_cache.ghostId, 'ghost_s0');
    assert.equal(stCtx.chat[1].swipe_info[1][BRANCH_TAIL_KEY].length, 2);
    assert.equal(saveCalls, 2);
    assert.equal(emitted.length, 2);
  } finally {
    restoreDom();
  }
});

test('switchHistoricalSwipe（独立模式）：仅替换当前楼层正文，保留后续对话不变', async () => {
  const restoreDom = installMinimalDomMocks();
  try {
    const stCtx = {
      chat: [
        {
          name: 'Alice',
          is_user: false,
          is_system: false,
          mes: 'A0',
          swipe_id: 0,
          swipes: ['A0', 'A1'],
          swipe_info: [{ extra: {} }, { extra: {} }],
          extra: {},
        },
        { name: 'User', is_user: true, is_system: false, mes: '后续消息不动', extra: {} },
      ],
      chatMetadata: { tainted: true },
      eventTypes: { MESSAGE_SWIPED: 'MESSAGE_SWIPED' },
      eventSource: { emit: async () => {} },
      updateMessageBlock: () => {},
      saveChat: async () => {},
    };

    const { modCtx } = createModCtx(stCtx, { branchMode: 'independent' });
    const ok = await switchHistoricalSwipe(modCtx, 0, 1);

    assert.equal(ok, true);
    assert.equal(stCtx.chat.length, 2);
    assert.equal(stCtx.chat[0].mes, 'A1');
    assert.equal(stCtx.chat[1].mes, '后续消息不动');
    assert.equal(BRANCH_TAIL_KEY in stCtx.chat[0].swipe_info[0], false);
  } finally {
    restoreDom();
  }
});

test('handleNativeSwipeRestore：末层原生 Swipe 切回有后续分支的槽位时自动恢复楼层与隐藏态', async () => {
  const restoreDom = installMinimalDomMocks();
  try {
    let saveCalls = 0;
    const stCtx = {
      chat: [
        { name: 'User', is_user: true, is_system: false, mes: 'U0', extra: {} },
        {
          name: 'Alice',
          is_user: false,
          is_system: false,
          mes: 'A1-S1',
          swipe_id: 1, // 原生已切到 S1
          swipes: ['A1-S0', 'A1-S1'],
          swipe_info: [
            { extra: {} },
            {
              extra: {},
              [PREFIX_HIDDEN_KEY]: [0],
              [BRANCH_TAIL_KEY]: [
                { name: 'User', is_user: true, is_system: false, mes: '恢复的后续楼层', extra: {} },
              ],
            },
          ],
          extra: {},
        },
      ],
      chatMetadata: { tainted: true },
      saveChat: async () => {
        saveCalls++;
      },
    };

    const { modCtx, busEvents } = createModCtx(stCtx, { branchMode: 'dependency' });
    const restored = await handleNativeSwipeRestore(modCtx, 1);

    assert.equal(restored, true);
    assert.equal(stCtx.chat.length, 3);
    assert.equal(stCtx.chat[2].mes, '恢复的后续楼层');
    assert.equal(stCtx.chat[0].is_system, true);
    assert.equal(BRANCH_TAIL_KEY in stCtx.chat[1].swipe_info[1], false);
    assert.equal(saveCalls, 1);
    assert.equal(busEvents.some(e => e.type === 'gs:branch:changed'), true);
  } finally {
    restoreDom();
  }
});

test('resolveCoalescedSwipeTarget：正确合并连按步数并钳制右边界防误触发新建', () => {
  // 末层不循环：向左连按 2 次精确左移 2 格，越界停在 0
  assert.equal(resolveCoalescedSwipeTarget({ cur: 3, total: 5, delta: -2, wrapLeft: false }), 1);
  assert.equal(resolveCoalescedSwipeTarget({ cur: 1, total: 5, delta: -4, wrapLeft: false }), 0);

  // 历史楼层允许向左循环
  assert.equal(resolveCoalescedSwipeTarget({ cur: 0, total: 5, delta: -1, wrapLeft: true }), 4);
  assert.equal(resolveCoalescedSwipeTarget({ cur: 1, total: 5, delta: -3, wrapLeft: true }), 3);

  // 向右始终钳制在 total - 1，绝不越界
  assert.equal(resolveCoalescedSwipeTarget({ cur: 1, total: 5, delta: 2, wrapLeft: false }), 3);
  assert.equal(resolveCoalescedSwipeTarget({ cur: 2, total: 5, delta: 9, wrapLeft: true }), 4);
});

test('getLastMessageExistingTargetSwipeId：仅在末层 AI 已有 Swipe 范围内接管，边界与忙碌态放行原生', () => {
  const stCtx = {
    chat: [
      { name: 'User', is_user: true, is_system: false, mes: 'U0', extra: {} },
      {
        name: 'Alice',
        is_user: false,
        is_system: false,
        mes: 'A1',
        swipe_id: 1,
        swipes: ['A0', 'A1', 'A2'],
        swipe_info: [{ extra: {} }, { extra: {} }, { extra: {} }],
        extra: {},
      },
    ],
  };
  let busy = false;
  const modCtx = {
    st: {
      getContext: () => stCtx,
      isNativeBusy: () => busy,
    },
  };

  assert.equal(getLastMessageExistingTargetSwipeId(modCtx, 1, 'left'), 0);
  assert.equal(getLastMessageExistingTargetSwipeId(modCtx, 1, 'right'), 2);

  stCtx.chat[1].swipe_id = 0;
  assert.equal(getLastMessageExistingTargetSwipeId(modCtx, 1, 'left'), -1);

  stCtx.chat[1].swipe_id = 2;
  assert.equal(getLastMessageExistingTargetSwipeId(modCtx, 1, 'right'), -1);

  stCtx.chat[1].swipe_id = 1;
  busy = true;
  assert.equal(getLastMessageExistingTargetSwipeId(modCtx, 1, 'left'), -1);
});

test('stepSwipe：连续切页不阻塞于 MESSAGE_SWIPED 或 saveChat，且锁占用期间连按累加合并', async () => {
  const restoreDom = installMinimalDomMocks();
  try {
    let saveCalls = 0;
    let emitCalls = 0;
    const stCtx = {
      chat: [
        { name: 'User', is_user: true, is_system: false, mes: 'U0', extra: {} },
        {
          name: 'Alice',
          is_user: false,
          is_system: false,
          mes: 'A4',
          swipe_id: 4,
          swipes: ['A0', 'A1', 'A2', 'A3', 'A4'],
          swipe_info: [{ extra: {} }, { extra: {} }, { extra: {} }, { extra: {} }, { extra: {} }],
          extra: {},
        },
      ],
      chatMetadata: {},
      eventTypes: { MESSAGE_SWIPED: 'MESSAGE_SWIPED' },
      eventSource: {
        emit: async () => {
          emitCalls++;
          // 模拟外部扩展慢监听器：绝不应阻塞后续按键切换
          await new Promise(resolve => setTimeout(resolve, 200));
        },
      },
      updateMessageBlock: () => {},
      saveChat: async () => {
        saveCalls++;
      },
    };

    const { modCtx } = createModCtx(stCtx, { branchMode: 'inplace' });

    // 连续触发 3 次左键（4 -> 3 -> 2 -> 1），应立刻完成而不等待慢监听器或保存
    const p1 = stepSwipe(modCtx, 1, 'left', { allowLast: true, wrapLeft: false });
    const p2 = stepSwipe(modCtx, 1, 'left', { allowLast: true, wrapLeft: false });
    const p3 = stepSwipe(modCtx, 1, 'left', { allowLast: true, wrapLeft: false });

    await Promise.all([p1, p2, p3]);

    assert.equal(stCtx.chat[1].swipe_id, 1);
    assert.equal(stCtx.chat[1].mes, 'A1');
    // 纯切页防抖延迟派发 MESSAGE_SWIPED 与 saveChat，切页当下零阻塞
    assert.equal(emitCalls, 0);
    assert.equal(saveCalls, 0);
    assert.equal(hasPendingDebouncedSave(), true);

    // 跨楼层连续切页：#0 楼与 #1 楼的待通知 MESSAGE_SWIPED 按 Set<mesId> 独立保留，绝不互相覆盖吞掉
    const emittedIds = [];
    stCtx.eventSource.emit = async (_ev, id) => {
      emittedIds.push(id);
    };
    stCtx.chat[0].swipes = ['U0', 'U1'];
    stCtx.chat[0].swipe_info = [{ extra: {} }, { extra: {} }];
    stCtx.chat[0].swipe_id = 0;
    await stepSwipe(modCtx, 0, 'right', { allowLast: false, wrapLeft: true });
    assert.equal(stCtx.chat[0].swipe_id, 1);

    await flushPendingMessageSwiped();
    assert.deepEqual(emittedIds, [1, 0]);

    // 切卡或卸载前主动 flush 立即落盘，避免 350ms 窗口内丢数据
    const flushed = await flushDebouncedChatSave();
    assert.equal(flushed, true);
    assert.equal(saveCalls, 1);
    assert.equal(hasPendingDebouncedSave(), false);
  } finally {
    resetPendingSwipeSteps();
    cancelDebouncedChatSave();
    restoreDom();
  }
});

test('stepSwipe：携带分支尾段快速连按同样走防抖落盘，绝不在切换锁内阻塞于 saveChat/MESSAGE_SWIPED', async () => {
  const restoreDom = installMinimalDomMocks();
  try {
    let saveCalls = 0;
    let emitCalls = 0;
    let resolvePendingSave = null;
    const stCtx = {
      chat: [
        { is_user: true, mes: 'u0' },
        {
          is_user: false,
          mes: 'A0',
          swipe_id: 0,
          swipes: ['A0', 'A1', 'A2'],
          swipe_info: [
            { extra: {} },
            { extra: {}, [BRANCH_TAIL_KEY]: [{ is_user: true, mes: 'u1-b1' }] },
            { extra: {}, [BRANCH_TAIL_KEY]: [{ is_user: true, mes: 'u1-b2' }, { is_user: false, mes: 'a2-b2' }] },
          ],
        },
        { is_user: true, mes: 'u1-b0' },
      ],
      eventTypes: { MESSAGE_SWIPED: 'MESSAGE_SWIPED' },
      eventSource: {
        emit: async () => {
          emitCalls++;
        },
      },
      updateMessageBlock: () => {},
      saveChat: async () => {
        saveCalls++;
        if (saveCalls === 1) {
          await new Promise(r => {
            resolvePendingSave = r;
          });
        }
      },
    };

    const { modCtx } = createModCtx(stCtx, { branchMode: 'dependency' });
    modCtx.st.getCachedNativeModules = () => ({ redisplayChat: async () => {} });

    await stepSwipe(modCtx, 1, 'right', { allowLast: false, wrapLeft: true });
    await stepSwipe(modCtx, 1, 'right', { allowLast: false, wrapLeft: true });

    // 两次切分支均应立刻完成，落到 A2 及其 2 条尾段，且未在按键期间触发任何同步 saveChat / MESSAGE_SWIPED
    assert.equal(stCtx.chat[1].swipe_id, 2);
    assert.equal(stCtx.chat.length, 4);
    assert.equal(stCtx.chat[3].mes, 'a2-b2');
    assert.equal(emitCalls, 0);
    assert.equal(saveCalls, 0);
    assert.equal(hasPendingDebouncedSave(), true);

    // 在途 saveChat 未返回时再次触发 flush，应串行合并并在首次结束后补存一次
    const firstFlush = flushDebouncedChatSave();
    await stepSwipe(modCtx, 1, 'left', { allowLast: false, wrapLeft: true });
    const secondFlush = flushDebouncedChatSave();
    assert.equal(saveCalls, 1);
    resolvePendingSave();
    await Promise.all([firstFlush, secondFlush]);
    assert.equal(saveCalls, 2);
    assert.equal(stCtx.chat[1].swipe_id, 1);
  } finally {
    resetPendingSwipeSteps();
    cancelDebouncedChatSave();
    restoreDom();
  }
});

test('revealBranchPath：在 DOM 重绘与控件刷新后、进入 MESSAGE_SWIPED 和 saveChat 前即完成目标定位', async () => {
  const restoreDom = installMinimalDomMocks();
  try {
    const timeline = [];
    const stCtx = {
      chat: [
        { is_user: true, mes: 'u0' },
        {
          is_user: false,
          mes: 'A0',
          swipe_id: 0,
          swipes: ['A0', 'A1'],
          swipe_info: [
            { extra: {} },
            { extra: {}, [BRANCH_TAIL_KEY]: [{ is_user: true, mes: 'u1-b1' }, { is_user: false, mes: 'a2-b1' }] },
          ],
        },
        { is_user: true, mes: 'u1-b0' },
      ],
      eventTypes: { MESSAGE_SWIPED: 'MESSAGE_SWIPED' },
      eventSource: {
        emit: async () => {
          timeline.push('MESSAGE_SWIPED');
        },
      },
      updateMessageBlock: () => {
        timeline.push('updateMessageBlock');
      },
      saveChat: async () => {
        timeline.push('saveChat');
      },
    };

    const { modCtx } = createModCtx(stCtx, { branchMode: 'dependency' });
    modCtx.st.getCachedNativeModules = () => ({
      redisplayChat: async () => {
        timeline.push('redisplayChat');
      },
    });

    const ok = await revealBranchPath(modCtx, [{ mesId: 1, swipeIndex: 1 }], {
      scroll: false,
      flash: false,
      onAfterBranchChange: () => timeline.push('refreshUI'),
      onBeforeScroll: () => timeline.push('scrollToTarget'),
    });

    assert.equal(ok, true);
    assert.ok(timeline.indexOf('redisplayChat') < timeline.indexOf('refreshUI'));
    assert.ok(timeline.indexOf('refreshUI') < timeline.indexOf('scrollToTarget'));
    assert.ok(timeline.indexOf('scrollToTarget') < timeline.indexOf('MESSAGE_SWIPED'));
    assert.ok(timeline.indexOf('MESSAGE_SWIPED') < timeline.indexOf('saveChat'));
  } finally {
    resetPendingSwipeSteps();
    cancelDebouncedChatSave();
    restoreDom();
  }
});

test('branch-tx：微任务窗口续存不丢盘、awaitSave:false 接入 flushPendingSave 且上游切分支裁剪下游待通知 ID', async () => {
  const restoreDom = installMinimalDomMocks();
  try {
    let saveCalls = 0;
    let releaseRevealSave = null;
    const emittedIds = [];
    const stCtx = {
      chat: [
        { is_user: true, mes: 'u0' },
        {
          is_user: false,
          mes: 'A0',
          swipe_id: 0,
          swipes: ['A0', 'A1'],
          swipe_info: [
            { extra: {} },
            { extra: {}, [BRANCH_TAIL_KEY]: [{ is_user: true, mes: 'u1-short' }] },
          ],
        },
        { is_user: true, mes: 'u1-long' },
        {
          is_user: false,
          mes: 'B0',
          swipe_id: 0,
          swipes: ['B0', 'B1'],
          swipe_info: [{ extra: {} }, { extra: {} }],
        },
      ],
      eventTypes: { MESSAGE_SWIPED: 'MESSAGE_SWIPED' },
      eventSource: {
        emit: async (_ev, id) => {
          emittedIds.push(id);
        },
      },
      updateMessageBlock: () => {},
      saveChat: async () => {
        saveCalls++;
        if (saveCalls === 3) {
          await new Promise(r => {
            releaseRevealSave = r;
          });
        }
      },
    };

    const { modCtx } = createModCtx(stCtx, { branchMode: 'dependency' });
    modCtx.st.getCachedNativeModules = () => ({ redisplayChat: async () => {} });

    // 1. 先滑下游 #3，再在防抖窗口内滑上游 #1 切到仅剩 3 层（#0..#2）的短分支：#3 必须被裁剪，绝不越界派发
    await stepSwipe(modCtx, 3, 'right', { allowLast: true, wrapLeft: false });
    await stepSwipe(modCtx, 1, 'right', { allowLast: false, wrapLeft: true });
    assert.equal(stCtx.chat.length, 3);
    await flushPendingMessageSwiped();
    assert.deepEqual(emittedIds, [1]);

    // 2. 在上一轮 flushDebouncedChatSave 结束后的 .then 微任务里立即再次切页并 flush，绝不因微任务空窗丢盘
    const p1 = flushDebouncedChatSave();
    const p2 = p1.then(async () => {
      await stepSwipe(modCtx, 1, 'left', { allowLast: false, wrapLeft: true });
      return flushDebouncedChatSave();
    });
    await p2;
    assert.equal(saveCalls, 2);

    // 3. revealBranchPath({ awaitSave: false }) 在途保存必须被 flushDebouncedChatSave() 等待完毕
    const revealOk = await revealBranchPath(modCtx, [{ mesId: 1, swipeIndex: 1 }], {
      scroll: false,
      flash: false,
      awaitSave: false,
    });
    assert.equal(revealOk, true);
    let flushResolved = false;
    const waitFlush = flushDebouncedChatSave().then(() => {
      flushResolved = true;
    });
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(flushResolved, false);
    releaseRevealSave();
    await waitFlush;
    assert.equal(flushResolved, true);
    assert.equal(saveCalls, 3);

    // 4. preserveQueuedSave: true 保留刚入队的尾随保存不丢盘
    let holdSave = null;
    stCtx.saveChat = async () => {
      saveCalls++;
      if (saveCalls === 4) {
        await new Promise(r => {
          holdSave = r;
        });
      }
    };
    await stepSwipe(modCtx, 1, 'left', { allowLast: false, wrapLeft: true });
    const inFlight = flushDebouncedChatSave();
    await stepSwipe(modCtx, 1, 'right', { allowLast: false, wrapLeft: true });
    void flushDebouncedChatSave();
    cancelDebouncedChatSave({ preserveQueuedSave: true });
    holdSave();
    await inFlight;
    assert.equal(saveCalls, 5);
  } finally {
    resetPendingSwipeSteps();
    cancelDebouncedChatSave();
    restoreDom();
  }
});
