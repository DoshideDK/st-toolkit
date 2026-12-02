/**
 * 跨模块轻量事件总线（基于浏览器原生 EventTarget）。
 * 模块间不互相直接 import 内部实现，统一通过 bus + registry.getService() 协作。
 */
class EventBus {
  #target = new EventTarget();

  emit(type, detail = undefined) {
    this.#target.dispatchEvent(new CustomEvent(type, { detail }));
  }

  on(type, handler) {
    const listener = event => {
      try {
        handler(event.detail, event);
      } catch (err) {
        console.error(`[EventBus] 事件 "${type}" 处理异常:`, err);
      }
    };
    this.#target.addEventListener(type, listener);
    return () => this.#target.removeEventListener(type, listener);
  }

  once(type, handler) {
    const off = this.on(type, (detail, event) => {
      off();
      handler(detail, event);
    });
    return off;
  }
}

export const bus = new EventBus();
