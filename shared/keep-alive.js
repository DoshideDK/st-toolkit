import { bus } from '../core/bus.js';
import { st } from '../core/st-bridge.js';

/**
 * 通用后台活动保活租约中心（与具体消费端/生产端完全解耦）：
 * - 任何需要在切后台期间保持活跃的模块（原生生成、后台生成、消息队列等）
 *   只需通过 acquireKeepAlive(leaseId) / releaseKeepAlive(leaseId, { notify }) 声明自身活动状态；
 * - 保活消费端（如 ios-keep-alive）只需订阅 keepalive:state / keepalive:notify，
 *   无需知道具体有哪些生产者模块存在。
 */

const activeLeases = new Map();
let nativeTrackerInitialized = false;

function emitState() {
  bus.emit('keepalive:state', {
    activeCount: activeLeases.size,
    leaseIds: Array.from(activeLeases.keys()),
  });
}

/**
 * 声明一项需要后台保活的活动租约（同一 leaseId 重复调用幂等）。
 * @param {string} leaseId 唯一租约标识
 * @param {object} [meta] 可选附加信息
 */
export function acquireKeepAlive(leaseId, meta = undefined) {
  if (!leaseId) return;
  const existed = activeLeases.has(leaseId);
  activeLeases.set(leaseId, { acquiredAt: Date.now(), meta });
  if (!existed) {
    emitState();
  }
}

/**
 * 释放指定保活租约；若 notify 为 true，则独立派发一次完成提示事件（无论是否还有其他活动租约）。
 * @param {string} leaseId 唯一租约标识
 * @param {{ notify?: boolean, title?: string, body?: string }} [options]
 */
export function releaseKeepAlive(leaseId, { notify = false, title = '', body = '' } = {}) {
  if (!leaseId) return;
  const existed = activeLeases.delete(leaseId);
  if (notify) {
    bus.emit('keepalive:notify', {
      leaseId,
      title,
      body,
      remaining: activeLeases.size,
    });
  }
  if (existed) {
    emitState();
  }
}

/**
 * 获取当前活跃的保活租约总数。
 */
export function getActiveKeepAliveCount() {
  return activeLeases.size;
}

/**
 * 接入 SillyTavern 原生生成生命周期作为内置租约生产者。
 */
export function initKeepAliveTracker() {
  if (nativeTrackerInitialized) return;
  nativeTrackerInitialized = true;

  const ctx = st.getContext();
  const ev = ctx.eventTypes || {};

  if (ev.GENERATION_STARTED) {
    st.on(ev.GENERATION_STARTED, (_type, _option, dryRun) => {
      if (dryRun) return;
      if (st.isNativeBusy()) {
        acquireKeepAlive('native:generation');
      }
    });
  }
  if (ev.GENERATION_ENDED) {
    st.on(ev.GENERATION_ENDED, () => {
      if (activeLeases.has('native:generation')) {
        releaseKeepAlive('native:generation', { notify: true });
      }
    });
  }
  if (ev.GENERATION_STOPPED) {
    st.on(ev.GENERATION_STOPPED, () => {
      if (activeLeases.has('native:generation')) {
        releaseKeepAlive('native:generation', { notify: false });
      }
    });
  }
}
