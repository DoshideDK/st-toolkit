import test from 'node:test';
import assert from 'node:assert/strict';

import { triggerAutoSendAfterUserSwipe } from '../modules/global-swipe/actions.js';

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
