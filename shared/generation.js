import { bus } from '../core/bus.js';
import { st } from '../core/st-bridge.js';

/**
 * 统一生成状态聚合层：
 * 合并 SillyTavern 原生生成状态与后台生成模块的任务状态，
 * 供未来 message-queue / ios-keep-alive / cache-usage-log 等模块统一订阅。
 */

let initialized = false;
let nativeGenerating = false;
let bgActiveCount = 0;
let bgLifecycleEventDepth = 0;
const bgActiveByChat = new Map();

export async function runWithBgLifecycleEvent(fn) {
  bgLifecycleEventDepth += 1;
  try {
    return await fn();
  } finally {
    bgLifecycleEventDepth = Math.max(0, bgLifecycleEventDepth - 1);
  }
}

export function isInBgLifecycleEvent() {
  return bgLifecycleEventDepth > 0;
}

function emitState() {
  bus.emit('gen:state', {
    nativeGenerating,
    bgActiveCount,
    anyGenerating: nativeGenerating || bgActiveCount > 0,
  });
}

export function initGenerationTracker() {
  if (initialized) return;
  initialized = true;

  const ctx = st.getContext();
  const ev = ctx.eventTypes || {};

  if (ev.GENERATION_STARTED) {
    st.on(ev.GENERATION_STARTED, () => {
      if (st.isNativeBusy()) {
        nativeGenerating = true;
        emitState();
      }
    });
  }
  const onNativeEnd = () => {
    if (isInBgLifecycleEvent()) return;
    if (nativeGenerating) {
      nativeGenerating = false;
      emitState();
    }
  };
  if (ev.GENERATION_ENDED) st.on(ev.GENERATION_ENDED, onNativeEnd);
  if (ev.GENERATION_STOPPED) st.on(ev.GENERATION_STOPPED, onNativeEnd);

  bus.on('bg:state', detail => {
    bgActiveCount = Number(detail?.totalActive ?? 0);
    if (detail?.chatKey) {
      if (detail.chatActiveCount > 0) {
        bgActiveByChat.set(detail.chatKey, detail.chatActiveCount);
      } else {
        bgActiveByChat.delete(detail.chatKey);
      }
    }
    emitState();
  });
}

export function isAnyGenerating() {
  return nativeGenerating || st.isNativeBusy() || bgActiveCount > 0;
}

export function isChatGenerating(chatKey = st.computeCurrentChatKey()) {
  if (st.isNativeBusy() && chatKey === st.computeCurrentChatKey()) return true;
  return (bgActiveByChat.get(chatKey) || 0) > 0;
}

export function getBgActiveCount() {
  return bgActiveCount;
}
