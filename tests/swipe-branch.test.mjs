import test from 'node:test';
import assert from 'node:assert/strict';

import { bus } from '../core/bus.js';
import {
  BRANCH_TAIL_KEY,
  GHOST_EXT_KEY,
  PREFIX_GHOSTS_KEY,
  PREFIX_HIDDEN_KEY,
  TASK_TRACK_KEY,
  buildChatBranchTree,
  clearTaskTrack,
  collectPrefixGhosts,
  collectPrefixHidden,
  computeBranchPath,
  findMessageByTaskId,
  findTaskPath,
  getGhostId,
  hasTaskOnMessage,
  locateBranchEndpoint,
  restorePrefixGhosts,
  restorePrefixHidden,
  savePrefixGhostsSnapshot,
  savePrefixHiddenSnapshot,
  spliceSwipeSlot,
  syncCurrentToSwipe,
  syncSwipeToMessage,
  writeGhostIdOnMessage,
} from '../shared/swipe-branch.js';

test('collectPrefixHidden 与 savePrefixHiddenSnapshot：区分真正隐藏楼层与 isSmallSys，无隐藏时清除键', () => {
  const chat = [
    { is_system: true, extra: {} },
    { is_system: true, extra: { isSmallSys: true } }, // 小系统提示不算 /hide
    { is_system: false, extra: {} },
    { is_system: true, extra: {} },
  ];

  assert.deepEqual(collectPrefixHidden(chat, 3), [0, 3]);
  assert.deepEqual(collectPrefixHidden(chat, 1), [0]);
  assert.deepEqual(collectPrefixHidden(null, 3), []);

  const swipeInfo = { [PREFIX_HIDDEN_KEY]: [99] };
  const saved = savePrefixHiddenSnapshot(chat, 3, swipeInfo);
  assert.deepEqual(saved, [0, 3]);
  assert.deepEqual(swipeInfo[PREFIX_HIDDEN_KEY], [0, 3]);

  // 全部取消隐藏后应删除该键（缺省即全可见）
  chat[0].is_system = false;
  chat[3].is_system = false;
  savePrefixHiddenSnapshot(chat, 3, swipeInfo);
  assert.equal(PREFIX_HIDDEN_KEY in swipeInfo, false);
});

test('collectPrefixGhosts / savePrefixGhostsSnapshot / restorePrefixGhosts：恢复、清除与事件通知', () => {
  const chat = [
    {
      swipe_id: 0,
      extra: { compress_cache: { ghostId: '  g0  ' } },
      swipe_info: [{ extra: { compress_cache: { ghostId: 'g0' } } }],
    },
    {
      swipe_id: 0,
      extra: {},
      swipe_info: [{ extra: {} }],
    },
    {
      swipe_id: 0,
      extra: { compress_cache: { ghostId: 'g2', keep: 1 } },
      swipe_info: [{ extra: { compress_cache: { ghostId: 'g2' } } }],
    },
  ];

  assert.deepEqual(collectPrefixGhosts(chat, 2), { '0': 'g0', '2': 'g2' });

  const oldInfo = {};
  savePrefixGhostsSnapshot(chat, 2, oldInfo);
  assert.deepEqual(oldInfo[PREFIX_GHOSTS_KEY], { '0': 'g0', '2': 'g2' });

  let busEvents = 0;
  const off = bus.on('compress:ghosts:changed', () => {
    busEvents++;
  });

  try {
    // 切换到目标分支：0 层清除，1 层新增 g1，2 层清除但保留非 ghost 字段 keep
    const targetInfo = { [PREFIX_GHOSTS_KEY]: { '1': 'g1' } };
    const changed = restorePrefixGhosts(chat, 2, targetInfo, true);

    assert.equal(changed, true);
    assert.equal(PREFIX_GHOSTS_KEY in targetInfo, false);
    assert.equal(chat[0].extra.compress_cache, undefined);
    assert.equal(chat[0].swipe_info[0].extra.compress_cache, undefined);
    assert.equal(chat[1].extra.compress_cache.ghostId, 'g1');
    assert.equal(chat[1].swipe_info[0].extra.compress_cache.ghostId, 'g1');
    assert.deepEqual(chat[2].extra.compress_cache, { keep: 1 });
    assert.equal(chat[2].swipe_info[0].extra.compress_cache, undefined);
    assert.equal(busEvents, 1);

    // 切到无 PREFIX_GHOSTS_KEY 的目标分支且当前有幽灵时（hadCurrentGhosts=true），按缺省语义清空
    const cleared = restorePrefixGhosts(chat, 2, {}, true);
    assert.equal(cleared, true);
    assert.equal(chat[1].extra.compress_cache, undefined);

    // 双方均无幽灵时直接返回 false，不派发事件
    const noop = restorePrefixGhosts(chat, 2, {}, false);
    assert.equal(noop, false);
    assert.equal(busEvents, 2);
  } finally {
    off();
  }
});

test('findTaskPath / findMessageByTaskId / clearTaskTrack：可见层、多层隐藏分支与时间回退匹配', () => {
  const deepMsg = {
    name: 'Alice',
    is_user: false,
    swipe_id: 0,
    swipes: ['深层S0', '深层S1'],
    swipe_info: [
      { gen_started: '2026-01-01T10:00:00.000Z', gen_finished: '2026-01-01T10:00:05.000Z' },
      { [TASK_TRACK_KEY]: 'task_deep', gen_started: '2026-01-01T10:01:00.000Z', gen_finished: '2026-01-01T10:01:08.000Z' },
    ],
  };
  const chat = [
    { name: 'User', is_user: true, swipe_id: 0, swipes: ['hi'], swipe_info: [{}] },
    {
      name: 'Alice',
      is_user: false,
      swipe_id: 0,
      swipes: ['主线回复', '支线起点'],
      swipe_info: [
        { [TASK_TRACK_KEY]: 'task_live' },
        {
          [BRANCH_TAIL_KEY]: [
            { name: 'User', is_user: true, swipe_id: 0, swipes: ['继续'], swipe_info: [{}] },
            deepMsg,
          ],
        },
      ],
    },
  ];

  // 1. 可见层按 taskId 命中
  const liveHit = findMessageByTaskId(chat, 'task_live');
  assert.ok(liveHit);
  assert.equal(liveHit.isLive, true);
  assert.equal(liveHit.mesId, 1);
  assert.equal(liveHit.swipeIndex, 0);
  assert.deepEqual(liveHit.steps, [{ mesId: 1, swipeIndex: 0 }]);
  assert.equal(hasTaskOnMessage(chat[1], 'task_live'), true);
  assert.equal(hasTaskOnMessage(chat[1], 'missing'), false);

  // 2. 深层隐藏分支按 taskId 命中
  const deepHit = findMessageByTaskId(chat, 'task_deep');
  assert.ok(deepHit);
  assert.equal(deepHit.isLive, false);
  assert.equal(deepHit.mesId, -1);
  assert.equal(deepHit.absMesId, 3);
  assert.equal(deepHit.swipeIndex, 1);
  assert.deepEqual(deepHit.steps, [
    { mesId: 1, swipeIndex: 1 },
    { mesId: 3, swipeIndex: 1 },
  ]);

  // 3. 清除 taskId 后，回退按 startedIso + finishedIso 精确匹配，以及 finishedIso 偏差时仅按 startedIso 兜底
  clearTaskTrack(deepMsg, 1, 'wrong_id'); // id 不匹配不误删
  assert.equal(deepMsg.swipe_info[1][TASK_TRACK_KEY], 'task_deep');
  clearTaskTrack(deepMsg, 1, 'task_deep');
  assert.equal(TASK_TRACK_KEY in deepMsg.swipe_info[1], false);

  const byTimeExact = findTaskPath(chat, {
    taskId: 'task_deep',
    startedIso: '2026-01-01T10:01:00.000Z',
    finishedIso: '2026-01-01T10:01:08.000Z',
  });
  assert.ok(byTimeExact);
  assert.equal(byTimeExact.msg, deepMsg);
  assert.equal(byTimeExact.swipeIndex, 1);

  const byStartFallback = findTaskPath(chat, {
    startedIso: '2026-01-01T10:01:00.000Z',
    finishedIso: '2026-01-01T10:01:99.000Z',
  });
  assert.ok(byStartFallback);
  assert.equal(byStartFallback.msg, deepMsg);
  assert.equal(byStartFallback.swipeIndex, 1);
});

test('computeBranchPath：单 Swipe 追加签名不变，多 Swipe 或切换立即变化', () => {
  const base = [
    { swipe_id: 0, swipes: ['a'] },
    { swipe_id: 0, swipes: ['b0', 'b1'] },
  ];
  const sig1 = computeBranchPath(base);
  assert.equal(sig1, '1:0');

  // 末尾追加单 Swipe 消息不改变分支拓扑签名
  const appended = [...base, { swipe_id: 0, swipes: ['c'] }];
  assert.equal(computeBranchPath(appended), '1:0');

  // 切到 swipe 1 签名立即变化
  const switched = [base[0], { swipe_id: 1, swipes: ['b0', 'b1'] }];
  assert.equal(computeBranchPath(switched), '1:1');
});

test('locateBranchEndpoint：可见末层、非激活 Swipe 与多层隐藏分支端点重建', () => {
  const nestedTarget = {
    name: 'Alice',
    is_user: false,
    swipe_id: 0,
    mes: '嵌套回复',
    swipes: ['嵌套回复'],
    swipe_info: [{ [TASK_TRACK_KEY]: 't_nested' }],
  };
  const chat = [
    { name: 'User', is_user: true, swipe_id: 0, mes: 'U0', swipes: ['U0'], swipe_info: [{}] },
    {
      name: 'Alice',
      is_user: false,
      swipe_id: 0,
      mes: 'A1-S0',
      swipes: ['A1-S0', 'A1-S1', 'A1-S2'],
      swipe_info: [
        {},
        {
          send_date: '2026-01-01 11:00',
          extra: { tag: 's1' },
          [TASK_TRACK_KEY]: 't_inactive_swipe',
        },
        {
          [BRANCH_TAIL_KEY]: [
            { name: 'User', is_user: true, swipe_id: 0, mes: 'U2-hidden', swipes: ['U2-hidden'], swipe_info: [{}] },
            nestedTarget,
            { name: 'User', is_user: true, swipe_id: 0, mes: 'U4-after', swipes: ['U4-after'], swipe_info: [{}] },
          ],
        },
      ],
    },
    {
      name: 'Alice',
      is_user: false,
      swipe_id: 0,
      mes: 'A2-live',
      swipes: ['A2-live'],
      swipe_info: [{ [TASK_TRACK_KEY]: 't_live_end' }],
    },
  ];

  // 场景 A：当前可见分支末层
  const liveEnd = locateBranchEndpoint(chat, { taskId: 't_live_end' });
  assert.ok(liveEnd);
  assert.equal(liveEnd.isLiveEndpoint, true);
  assert.equal(liveEnd.tailArray, chat);
  assert.equal(liveEnd.lineageMessages.length, 3);
  assert.equal(liveEnd.branchKey, '1:0');

  // 场景 B：可见楼层的非当前激活 Swipe（不修改原 chat[1]，自动初始化 BRANCH_TAIL_KEY）
  const inactive = locateBranchEndpoint(chat, { taskId: 't_inactive_swipe' });
  assert.ok(inactive);
  assert.equal(inactive.isLiveEndpoint, false);
  assert.equal(Array.isArray(inactive.tailArray), true);
  assert.equal(inactive.tailArray, chat[1].swipe_info[1][BRANCH_TAIL_KEY]);
  assert.equal(inactive.lineageMessages.length, 2);
  assert.equal(inactive.lineageMessages[1].mes, 'A1-S1');
  assert.equal(inactive.lineageMessages[1].swipe_id, 1);
  assert.equal(chat[1].mes, 'A1-S0'); // 原对象未被污染
  assert.equal(inactive.branchKey, '1:1');

  // 场景 C：多层隐藏分支中，包含目标之后的继续对话
  const nested = locateBranchEndpoint(chat, { taskId: 't_nested' });
  assert.ok(nested);
  assert.equal(nested.isLiveEndpoint, false);
  assert.equal(nested.tailArray, chat[1].swipe_info[2][BRANCH_TAIL_KEY]);
  assert.deepEqual(
    nested.lineageMessages.map(m => m.mes),
    ['U0', 'A1-S2', 'U2-hidden', '嵌套回复', 'U4-after'],
  );
  assert.equal(nested.branchKey, '1:2');
});

test('buildChatBranchTree：边界处理（空数组、越界 swipe_id、isSmallSys 不可切换）', () => {
  const empty = buildChatBranchTree([]);
  assert.equal(empty.root.length, 0);
  assert.equal(empty.stats.totalEntries, 0);

  const chat = [
    { name: 'Sys', is_user: false, is_system: true, mes: '提示', extra: { isSmallSys: true } },
    { name: 'Alice', is_user: false, mes: '你好', swipe_id: 99, swipes: ['你好', '再见'], swipe_info: [{}, {}] },
  ];
  const tree = buildChatBranchTree(chat);
  assert.equal(tree.flatEntries[0].swipeable, false);
  assert.equal(tree.flatEntries[0].isSmallSys, true);
  assert.deepEqual(tree.flatEntries[0].steps, []);

  // 越界 swipe_id 应被夹取到 1
  const branchNode = tree.root[1];
  assert.equal(branchNode.kind, 'branch');
  assert.equal(branchNode.activeSwipeId, 1);
});

test('syncCurrentToSwipe / syncSwipeToMessage / spliceSwipeSlot / restorePrefixHidden / writeGhostIdOnMessage', () => {
  const msg = {
    mes: 'v0-edited',
    swipe_id: 0,
    send_date: 'D0',
    gen_started: 'S0',
    gen_finished: 'F0',
    extra: { tag: 'a' },
    swipes: ['v0', 'v1', 'v2'],
    swipe_info: [
      { send_date: 'D0', extra: {} },
      { extra: { tag: 'b' } },
      { send_date: 'D2', gen_started: 'S2', gen_finished: 'F2', extra: { tag: 'c' } },
    ],
  };

  syncCurrentToSwipe({ chat: [msg, {}], chatMetadata: {} }, msg);
  assert.equal(msg.swipes[0], 'v0-edited');
  assert.equal(msg.swipe_info[0].extra.tag, 'a');

  // preserveSendDate: false 精确对齐原生覆写；true 保留原 send_date
  assert.equal(syncSwipeToMessage(msg, 1), true);
  assert.equal(msg.mes, 'v1');
  assert.equal(msg.send_date, undefined);

  msg.send_date = 'KEEP';
  assert.equal(syncSwipeToMessage(msg, 1, { preserveSendDate: true }), true);
  assert.equal(msg.send_date, 'KEEP');
  assert.equal(msg.extra.tag, 'b');

  // 删除当前槽位之前的槽位会左移 swipe_id
  msg.swipe_id = 2;
  assert.equal(spliceSwipeSlot(msg, 0), true);
  assert.equal(msg.swipes.length, 2);
  assert.equal(msg.swipe_id, 1);

  // writeGhostIdOnMessage 同步写入与清理 msg.extra 与当前 swipe_info.extra
  writeGhostIdOnMessage(msg, 'g_test');
  assert.equal(getGhostId(msg), 'g_test');
  assert.equal(msg.swipe_info[1].extra[GHOST_EXT_KEY].ghostId, 'g_test');
  writeGhostIdOnMessage(msg, null);
  assert.equal(getGhostId(msg), null);
  assert.equal(GHOST_EXT_KEY in msg.extra, false);

  // restorePrefixHidden 支持纯内存恢复并通过 onToggle 通知调用方
  const chat = [
    { is_system: false, extra: {} },
    { is_system: true, extra: { isSmallSys: true } },
    { is_system: true, extra: {} },
  ];
  const targetInfo = { [PREFIX_HIDDEN_KEY]: [0] };
  const toggled = [];
  assert.equal(
    restorePrefixHidden(chat, 2, targetInfo, {
      hadCurrentHidden: true,
      onToggle: (idx, hidden) => toggled.push([idx, hidden]),
    }),
    true,
  );
  assert.equal(chat[0].is_system, true);
  assert.equal(chat[1].is_system, true);
  assert.equal(chat[2].is_system, false);
  assert.deepEqual(toggled, [
    [0, true],
    [2, false],
  ]);
  assert.equal(PREFIX_HIDDEN_KEY in targetInfo, false);
});
