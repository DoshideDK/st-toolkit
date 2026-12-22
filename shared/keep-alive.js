import { bus } from '../core/bus.js';
import { st } from '../core/st-bridge.js';
import { isInBgLifecycleEvent } from './generation.js';

/**
 * 通用后台活动保活租约中心（与具体消费端/生产端完全解耦）：
 * - 任何需要在切后台期间保持活跃的模块（原生生成、后台生成、消息队列等）
 *   只需通过 acquireKeepAlive(leaseId) / releaseKeepAlive(leaseId, { notify }) 声明自身活动状态；
 * - 保活消费端（如 ios-keep-alive）只需订阅 keepalive:state / keepalive:notify，
 *   无需知道具体有哪些生产者模块存在。
 */

const activeLeases = new Map();
let nativeTrackerInitialized = false;
let audioChannelHost = null;

function emitState() {
  bus.emit('keepalive:state', {
    activeCount: activeLeases.size,
    leaseIds: Array.from(activeLeases.keys()),
    hasActiveAudio: hasActiveKeepAliveAudio(),
    suppressNotify: shouldSuppressKeepAliveNotify(),
  });
}

/**
 * 声明或更新一项需要后台保活的活动租约。
 * 当 meta.providesAudio 或 meta.suppressNotify 变化时也会通知消费端无缝切换。
 * @param {string} leaseId 唯一租约标识
 * @param {{ providesAudio?: boolean, suppressNotify?: boolean, [key: string]: any }} [meta] 可选附加信息
 */
export function acquireKeepAlive(leaseId, meta = undefined) {
  if (!leaseId) return;
  const prev = activeLeases.get(leaseId);
  const prevAudio = Boolean(prev?.meta?.providesAudio);
  const nextAudio = Boolean(meta?.providesAudio);
  const prevSuppress = Boolean(prev?.meta?.suppressNotify);
  const nextSuppress = Boolean(meta?.suppressNotify);
  activeLeases.set(leaseId, { acquiredAt: prev?.acquiredAt ?? Date.now(), meta });
  if (!prev || prevAudio !== nextAudio || prevSuppress !== nextSuppress) {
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
 * 检查当前是否存在自带真实音频输出的活跃保活租约（例如 TTS 正在发声）。
 */
export function hasActiveKeepAliveAudio() {
  for (const entry of activeLeases.values()) {
    if (entry?.meta?.providesAudio) return true;
  }
  return false;
}

/**
 * 检查当前是否存在声明替代完成提示音的活跃保活租约（例如 TTS 正在合成或播报）。
 */
export function shouldSuppressKeepAliveNotify() {
  for (const entry of activeLeases.values()) {
    if (entry?.meta?.suppressNotify || entry?.meta?.providesAudio) return true;
  }
  return false;
}

/**
 * 注册后台保活音频通道宿主（如 ios-keep-alive），允许业务模块在后台借用其活跃 <audio> 原地切换音轨。
 * @param {{ acquireChannel?: () => HTMLAudioElement | null, releaseChannel?: (audio: HTMLAudioElement) => void } | null} host
 * @returns {() => void} 注销函数
 */
export function registerKeepAliveAudioHost(host) {
  audioChannelHost = host && typeof host === 'object' ? host : null;
  return () => {
    if (audioChannelHost === host) {
      audioChannelHost = null;
    }
  };
}

/**
 * 尝试借用保活宿主当前活跃的后台 <audio> 通道；无宿主或不可用时返回 null。
 */
export function acquireKeepAliveAudioElement() {
  try {
    return audioChannelHost?.acquireChannel?.() || null;
  } catch (_) {
    return null;
  }
}

/**
 * 归还借用的后台 <audio> 通道，由宿主无缝恢复静音兜底或收尾。
 */
export function releaseKeepAliveAudioElement(audio) {
  if (!audio) return;
  try {
    audioChannelHost?.releaseChannel?.(audio);
  } catch (_) {
    // 忽略
  }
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
      if (isInBgLifecycleEvent()) return;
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
