import { INTERCEPTOR_NAME, LOG_PREFIX } from './meta.js';

/**
 * 统一的 SillyTavern 生成拦截器调度中心。
 * manifest.json 中的 generate_interceptor 指向 globalThis[INTERCEPTOR_NAME]，
 * 各业务模块在 enable 时注册处理器，disable / onCleanup 时自动注销，确保彻底热开关。
 */

const handlers = new Map();

async function dispatchGenerateInterceptor(chat, contextSize, abort, type) {
  for (const [id, handler] of handlers) {
    try {
      await handler(chat, contextSize, abort, type);
    } catch (err) {
      console.error(LOG_PREFIX, `生成拦截器 "${id}" 执行异常:`, err);
    }
  }
}

globalThis[INTERCEPTOR_NAME] = dispatchGenerateInterceptor;

/**
 * 注册一个生成拦截器处理器，返回解绑函数。
 * @param {string} id 处理器唯一标识（通常为模块 id）
 * @param {(chat: any[], contextSize: number, abort: Function, type: string) => Promise<void> | void} handler
 * @returns {() => void}
 */
export function registerGenerateInterceptor(id, handler) {
  if (!id || typeof handler !== 'function') {
    return () => {};
  }
  handlers.set(id, handler);
  return () => {
    if (handlers.get(id) === handler) {
      handlers.delete(id);
    }
  };
}
