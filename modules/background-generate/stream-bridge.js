/**
 * SillyTavern StreamingProcessor 契约适配与作用域投影层：
 * - 为后台流式任务构造符合原生 StreamingProcessor 公开契约的轻量处理器实例；
 * - 仅在流式握手（CHAT_COMPLETION_SETTINGS_READY）与 MESSAGE_RECEIVED 收尾窗口内，
 *   通过可逆包装 SillyTavern.getContext 将当前任务实例投影到 ctx.streamingProcessor，
 *   且绝不覆盖原生正在运行中的 streamingProcessor；
 * - 握手锁仅覆盖极短的本地参数构建与事件派发窗口，不等待网络 fetch，保证多任务并发流式不阻塞。
 */

const processorStack = [];

let handshakeChain = Promise.resolve();
let hookState = null;

function getTopProjectedProcessor() {
  return processorStack.length > 0 ? processorStack[processorStack.length - 1] : null;
}

function serializeHandshake(fn) {
  const next = handshakeChain.then(fn, fn);
  handshakeChain = next.catch(() => {});
  return next;
}

function createContextProxy(nativeCtx, activeProc) {
  return new Proxy(nativeCtx, {
    get(target, prop) {
      if (prop === 'streamingProcessor') {
        return target.streamingProcessor ?? activeProc;
      }
      return Reflect.get(target, prop, target);
    },
  });
}

function ensureContextHookInstalled() {
  const host = globalThis.SillyTavern;
  if (!host || typeof host.getContext !== 'function') return null;

  if (hookState && hookState.host === host && hookState.active) {
    return hookState;
  }

  // 若宿主对象被替换（例如测试夹具重设 globalThis.SillyTavern），先解绑旧引用状态
  if (hookState && hookState.host !== host) {
    hookState.active = false;
    hookState = null;
  }

  const originalGetContext = host.getContext;
  const state = {
    host,
    originalGetContext,
    wrappedGetContext: null,
    active: true,
  };

  const wrappedGetContext = function (...args) {
    const ctx = originalGetContext.apply(this, args);
    if (!state.active) return ctx;
    const activeProc = getTopProjectedProcessor();
    if (!activeProc || !ctx || typeof ctx !== 'object' || ctx.streamingProcessor) {
      return ctx;
    }
    return createContextProxy(ctx, activeProc);
  };

  state.wrappedGetContext = wrappedGetContext;
  host.getContext = wrappedGetContext;
  hookState = state;
  return state;
}

/**
 * 安装 SillyTavern.getContext 的可逆投影钩子，返回清理函数。
 */
export function installStreamingProcessorContextHook() {
  const state = ensureContextHookInstalled();
  return () => {
    processorStack.length = 0;
    if (!state) return;
    state.active = false;
    if (state.host && state.host.getContext === state.wrappedGetContext) {
      state.host.getContext = state.originalGetContext;
    }
    if (hookState === state) {
      hookState = null;
    }
  };
}

/**
 * 在指定异步/同步作用域内将 proc 投影为 SillyTavern.getContext().streamingProcessor。
 */
export async function withProjectedStreamingProcessor(proc, fn) {
  if (!proc) {
    return await fn();
  }
  ensureContextHookInstalled();
  processorStack.push(proc);
  try {
    return await fn();
  } finally {
    const idx = processorStack.lastIndexOf(proc);
    if (idx !== -1) {
      processorStack.splice(idx, 1);
    }
  }
}

/**
 * 判断当前是否处于流式生成模式（与原生 isStreamingEnabled 对齐）。
 */
export function isChatCompletionStreamingEnabled(ctx) {
  return Boolean(ctx?.chatCompletionSettings?.stream_openai);
}

/**
 * 构造符合 SillyTavern 原生 StreamingProcessor 公开接口的后台流式处理器实例。
 */
export function createBackgroundStreamingProcessor(task, genType, { onChunk } = {}) {
  const createdAt = new Date(task.startedAt || Date.now());
  const reasoningHandler = {
    reasoning: '',
    updateReasoning(_mesId, text) {
      if (typeof text === 'string') {
        this.reasoning = text;
      }
    },
    getDuration() {
      if (!task.reasoningStartedAt) return null;
      return (task.reasoningFinishedAt || Date.now()) - task.reasoningStartedAt;
    },
  };

  const proc = {
    type: genType,
    force_name2: false,
    messageId: task.targetMesId,
    result: '',
    firstMessageText: '...',
    timeStarted: createdAt,
    timeToFirstToken: null,
    createdAt,
    continueMessage: '',
    swipes: [],
    messageLogprobs: [],
    toolCalls: [],
    images: [],
    reasoningSignature: null,
    reasoningHandler,
    abortController: task.abortController,
    isStopped: false,
    isFinished: false,
    generator: null,
    _baseFinalResult: '',

    onStopStreaming() {
      this.isStopped = true;
      this.isFinished = true;
      try {
        this.abortController?.abort('用户中止后台生成');
      } catch (_) {
        // 忽略中止异常
      }
    },

    async generate() {
      if (typeof this.generator !== 'function') {
        this.isFinished = true;
        this._baseFinalResult = this.result;
        return this.result;
      }

      try {
        for await (const chunk of this.generator()) {
          if (task.status === 'stopped' || this.isStopped || this.abortController?.signal?.aborted) {
            this.isStopped = true;
            this._baseFinalResult = this.result;
            return this.result;
          }
          if (this.timeToFirstToken === null) {
            this.timeToFirstToken = Date.now() - this.createdAt.getTime();
          }

          const rawText = typeof chunk?.text === 'string' ? chunk.text : '';
          const rawReasoning = typeof chunk?.state?.reasoning === 'string' ? chunk.state.reasoning : '';

          this.result = rawText;
          this.swipes = Array.isArray(chunk?.swipes) ? Array.from(chunk.swipes) : [];
          this.toolCalls = Array.isArray(chunk?.toolCalls) ? chunk.toolCalls : [];
          this.images = Array.isArray(chunk?.state?.images) ? chunk.state.images : [];
          if (chunk?.state?.signature) {
            this.reasoningSignature = chunk.state.signature;
          }
          this.reasoningHandler.updateReasoning(this.messageId, rawReasoning);

          if (typeof onChunk === 'function') {
            await onChunk(chunk, this);
          }
        }
      } catch (err) {
        if (!this.isFinished) {
          this.isStopped = true;
        }
        throw err;
      }

      this.isFinished = true;
      this._baseFinalResult = this.result;
      return this.result;
    },
  };

  return proc;
}

/**
 * 在串行化的极短握手窗口内调用 sendOpenAIRequest：
 * - 流式模式下投影当前任务的 proc，直到 CHAT_COMPLETION_SETTINGS_READY 全部监听执行完立刻解除投影与握手锁；
 * - 非流式模式（proc 为 null）不投影，与原生 Generate() 保持 1:1 契约一致；
 * - 网络请求与 SSE 消费始终在握手锁之外并发执行。
 */
export async function invokeOpenAIRequestWithHandshake(ctx, native, genType, promptMessages, signal, proc) {
  if (!proc) {
    return await native.sendOpenAIRequest(genType, promptMessages, signal);
  }

  let reqPromise = null;

  await serializeHandshake(async () => {
    const eventSource = ctx?.eventSource;
    const settingsReadyEvent =
      ctx?.eventTypes?.CHAT_COMPLETION_SETTINGS_READY || ctx?.event_types?.CHAT_COMPLETION_SETTINGS_READY;

    let resolveSettingsReady = null;
    const settingsReadyPromise = new Promise(resolve => {
      resolveSettingsReady = resolve;
    });

    const onSettingsReadyTail = () => {
      resolveSettingsReady?.();
    };

    const detachTail = () => {
      if (!eventSource || !settingsReadyEvent) return;
      try {
        if (typeof eventSource.removeListener === 'function') {
          eventSource.removeListener(settingsReadyEvent, onSettingsReadyTail);
        } else if (typeof eventSource.off === 'function') {
          eventSource.off(settingsReadyEvent, onSettingsReadyTail);
        }
      } catch (_) {
        // 忽略解绑异常
      }
    };

    if (eventSource && settingsReadyEvent) {
      if (typeof eventSource.makeLast === 'function') {
        eventSource.makeLast(settingsReadyEvent, onSettingsReadyTail);
      } else if (typeof eventSource.on === 'function') {
        eventSource.on(settingsReadyEvent, onSettingsReadyTail);
      } else {
        resolveSettingsReady?.();
      }
    } else {
      resolveSettingsReady?.();
    }

    await withProjectedStreamingProcessor(proc, async () => {
      try {
        reqPromise = Promise.resolve().then(() => native.sendOpenAIRequest(genType, promptMessages, signal));
        await Promise.race([
          settingsReadyPromise,
          reqPromise.then(
            () => undefined,
            () => undefined,
          ),
        ]);
      } finally {
        detachTail();
      }
    });
  });

  return await reqPromise;
}
