/**
 * iOS 后台保活与完成提醒
 *
 * - 仅在 iOS / iPadOS 浏览器生效（桌面端自动跳过）
 * - 仅订阅通用后台活动租约协议（shared/keep-alive.js），不感知具体业务模块（原生生成、后台生成、消息队列等天然兼容）
 * - 任意活动租约存在期间播放内存合成静音 WAV 防止切后台/锁屏断连
 * - 每次收到完成通知（keepalive:notify）且页面在后台时，立即播放一次轻柔提示音，不中断进行中的保活
 * - 仅当所有活动租约归零且提示音播完后，才停止静音保活收尾
 */
import {
  getActiveKeepAliveCount,
  hasActiveKeepAliveAudio,
  registerKeepAliveAudioHost,
  shouldSuppressKeepAliveNotify,
} from '../../shared/keep-alive.js';
import { createChimeWavUrl, createHiddenAudio, createSilenceWavUrl } from './audio.js';

const LOG = '[iOS后台保活]';
const SILENCE_DURATION_SEC = 15;
const MAX_KEEP_ALIVE_MS = 10 * 60 * 1000;
const STOP_GRACE_MS = 1500;
const TRIGGER_SELECTOR =
  '#send_but, #option_regenerate, #option_continue, .swipe_right, .swipe_left, .mes_edit_done, .mes_narrate';

function isIOSDevice() {
  const ua = navigator.userAgent || '';
  if (/iPhone|iPad|iPod/i.test(ua)) return true;
  if (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1) return true;
  return false;
}

function isPageInBackground() {
  return document.hidden === true || document.visibilityState === 'hidden';
}

function updateMediaSession(title) {
  try {
    const ms = navigator.mediaSession;
    if (!ms || typeof MediaMetadata !== 'function') return;
    ms.metadata = new MediaMetadata({
      title,
      artist: 'SillyTavern',
    });
  } catch {
    // 忽略不支持 MediaSession 的环境
  }
}

function tryWebNotification(body = 'AI 回复已完成') {
  try {
    if (typeof Notification === 'function' && Notification.permission === 'granted') {
      new Notification('SillyTavern', {
        body: body || 'AI 回复已完成',
      });
    }
  } catch {
    // iOS 非 PWA 环境静默跳过
  }
}

export default {
  id: 'ios-keep-alive',
  name: 'iOS 后台保活与完成提醒',
  description: '仅在 iOS/iPadOS 生效：有后台活动期间静音保活防断连，每完成一条回复在后台播放提示音，全部空闲后自动收尾。',
  defaultSettings: {
    enabled: true,
  },

  enable({ bus, onCleanup }) {
    if (!isIOSDevice()) {
      console.info(LOG, '非 iOS 设备，跳过');
      return;
    }

    console.info(LOG, '检测到 iOS 设备，已启用全自动后台保活与完成提醒');

    const silenceUrl = createSilenceWavUrl(SILENCE_DURATION_SEC);
    const chimeUrl = createChimeWavUrl();
    const silenceAudio = createHiddenAudio(silenceUrl, true);
    const chimeAudio = createHiddenAudio(silenceUrl, false);

    let unlocked = false;
    let unlocking = false;
    let chimeReady = false;
    let chimePlaying = false;
    let channelBorrowed = false;
    let disposed = false;

    let maxTimeoutTimer = null;
    let stopGraceTimer = null;
    let chimeFallbackTimer = null;
    let gesturePrewarmTimer = null;
    let currentChimeEndedHandler = null;

    function clearTimers() {
      if (maxTimeoutTimer !== null) {
        clearTimeout(maxTimeoutTimer);
        maxTimeoutTimer = null;
      }
      if (stopGraceTimer !== null) {
        clearTimeout(stopGraceTimer);
        stopGraceTimer = null;
      }
      if (chimeFallbackTimer !== null) {
        clearTimeout(chimeFallbackTimer);
        chimeFallbackTimer = null;
      }
      if (gesturePrewarmTimer !== null) {
        clearTimeout(gesturePrewarmTimer);
        gesturePrewarmTimer = null;
      }
    }

    function refreshMaxTimeout() {
      if (maxTimeoutTimer !== null) {
        clearTimeout(maxTimeoutTimer);
      }
      maxTimeoutTimer = setTimeout(() => {
        console.warn(LOG, `超过 ${MAX_KEEP_ALIVE_MS / 60000} 分钟未收到结束事件，自动停止保活`);
        stopSilenceNow();
      }, MAX_KEEP_ALIVE_MS);
    }

    function pauseSilenceElement() {
      if (channelBorrowed) return;
      try {
        if (!silenceAudio.paused) {
          silenceAudio.pause();
        }
      } catch (err) {
        console.warn(LOG, '暂停静音保活失败', err);
      }
    }

    function stopSilenceNow() {
      if (stopGraceTimer !== null) {
        clearTimeout(stopGraceTimer);
        stopGraceTimer = null;
      }
      if (maxTimeoutTimer !== null) {
        clearTimeout(maxTimeoutTimer);
        maxTimeoutTimer = null;
      }
      pauseSilenceElement();
    }

    function yieldToExternalAudio() {
      if (disposed) return;
      if (stopGraceTimer !== null) {
        clearTimeout(stopGraceTimer);
        stopGraceTimer = null;
      }
      refreshMaxTimeout();
      pauseSilenceElement();
    }

    function startSilenceNow() {
      if (disposed) return;

      if (stopGraceTimer !== null) {
        clearTimeout(stopGraceTimer);
        stopGraceTimer = null;
      }

      refreshMaxTimeout();
      if (channelBorrowed) {
        return;
      }
      if (hasActiveKeepAliveAudio()) {
        pauseSilenceElement();
        return;
      }
      if (!chimePlaying && !shouldSuppressKeepAliveNotify()) {
        updateMediaSession('AI 正在生成回复…');
      }

      if (!silenceAudio.paused) return;
      const playPromise = silenceAudio.play();
      if (playPromise && typeof playPromise.catch === 'function') {
        playPromise.catch(err => {
          console.warn(LOG, '启动静音保活被拦截（等待用户手势解锁）', err);
        });
      }
    }

    function scheduleStopIfIdle() {
      if (disposed) return;
      if (getActiveKeepAliveCount() > 0 || gesturePrewarmTimer !== null || chimePlaying) {
        return;
      }
      if (stopGraceTimer !== null) {
        clearTimeout(stopGraceTimer);
      }
      stopGraceTimer = setTimeout(() => {
        stopGraceTimer = null;
        if (!disposed && getActiveKeepAliveCount() === 0 && gesturePrewarmTimer === null && !chimePlaying) {
          stopSilenceNow();
        }
      }, STOP_GRACE_MS);
    }

    function playCompletionChime(detail) {
      if (disposed) return;
      const hasRemaining = getActiveKeepAliveCount() > 0;
      const body = detail?.body || 'AI 回复已完成';
      tryWebNotification(body);

      // 若已有真实音频（如 TTS）正在发声或正在合成准备播报，跳过提示音、不覆盖其锁屏 MediaSession
      if (hasActiveKeepAliveAudio() || shouldSuppressKeepAliveNotify()) {
        refreshMaxTimeout();
        return;
      }

      updateMediaSession(hasRemaining ? '✅ 已完成一条回复，后台继续中…' : '✅ AI 回复已完成');

      if (!chimeReady) {
        chimeAudio.src = chimeUrl;
        chimeReady = true;
      }

      if (currentChimeEndedHandler) {
        chimeAudio.removeEventListener('ended', currentChimeEndedHandler);
        currentChimeEndedHandler = null;
      }
      if (chimeFallbackTimer !== null) {
        clearTimeout(chimeFallbackTimer);
        chimeFallbackTimer = null;
      }

      chimePlaying = true;
      let finished = false;
      const onChimeFinished = () => {
        if (finished || disposed) return;
        finished = true;
        chimePlaying = false;
        if (chimeFallbackTimer !== null) {
          clearTimeout(chimeFallbackTimer);
          chimeFallbackTimer = null;
        }
        if (currentChimeEndedHandler === onChimeFinished) {
          chimeAudio.removeEventListener('ended', onChimeFinished);
          currentChimeEndedHandler = null;
        }

        if (getActiveKeepAliveCount() > 0) {
          refreshMaxTimeout();
          if (hasActiveKeepAliveAudio()) {
            pauseSilenceElement();
          } else {
            updateMediaSession('AI 正在生成回复…');
          }
        } else if (gesturePrewarmTimer === null) {
          stopSilenceNow();
        }
      };

      currentChimeEndedHandler = onChimeFinished;
      chimeAudio.addEventListener('ended', onChimeFinished, { once: true });

      try {
        chimeAudio.currentTime = 0;
      } catch {
        // ignore
      }

      const p = chimeAudio.play();
      if (p && typeof p.catch === 'function') {
        p.catch(err => {
          console.warn(LOG, '播放完成提示音失败', err);
          onChimeFinished();
        });
      }

      chimeFallbackTimer = setTimeout(onChimeFinished, STOP_GRACE_MS);
    }

    function syncKeepAliveState() {
      const count = getActiveKeepAliveCount();
      if (count > 0) {
        if (gesturePrewarmTimer !== null) {
          clearTimeout(gesturePrewarmTimer);
          gesturePrewarmTimer = null;
        }
        if (hasActiveKeepAliveAudio()) {
          yieldToExternalAudio();
        } else {
          startSilenceNow();
        }
      } else {
        scheduleStopIfIdle();
      }
    }

    function unlockAudioOnGesture() {
      if (unlocked || unlocking || disposed) return;
      unlocking = true;

      const p1 = silenceAudio.play();
      const p2 = chimeAudio.play();

      Promise.allSettled([p1, p2]).then(results => {
        unlocking = false;
        const ok1 = results[0]?.status === 'fulfilled';
        const ok2 = results[1]?.status === 'fulfilled';

        if (ok1) {
          unlocked = true;
          if (
            !channelBorrowed &&
            (hasActiveKeepAliveAudio() ||
              (getActiveKeepAliveCount() === 0 && gesturePrewarmTimer === null && !chimePlaying))
          ) {
            silenceAudio.pause();
          }
        }

        if (ok2) {
          chimeAudio.pause();
          chimeAudio.src = chimeUrl;
          chimeAudio.load();
          chimeReady = true;
        }

        if (unlocked && chimeReady) {
          removeUnlockListeners();
          console.info(LOG, '音频通道已无感解锁');
        }
      });
    }

    function onDocumentClickCapture(event) {
      unlockAudioOnGesture();
      const target = event.target;
      if (!target || typeof target.closest !== 'function') return;
      if (!target.closest(TRIGGER_SELECTOR)) return;

      startSilenceNow();
      if (gesturePrewarmTimer !== null) {
        clearTimeout(gesturePrewarmTimer);
      }
      gesturePrewarmTimer = setTimeout(() => {
        gesturePrewarmTimer = null;
        if (getActiveKeepAliveCount() === 0 && !chimePlaying) {
          stopSilenceNow();
        }
      }, 4000);
    }

    function removeUnlockListeners() {
      document.removeEventListener('touchend', unlockAudioOnGesture, true);
      document.removeEventListener('keydown', unlockAudioOnGesture, true);
    }

    document.addEventListener('touchend', unlockAudioOnGesture, true);
    document.addEventListener('keydown', unlockAudioOnGesture, true);
    document.addEventListener('click', onDocumentClickCapture, true);

    // 向通用保活协议暴露活跃 <audio> 通道，供后台真实语音（如 TTS）原地切换音轨，
    // 避免 iOS Safari 后台启动静止 <audio> 被系统挂起到切回前台才播放。
    const unregisterAudioHost = registerKeepAliveAudioHost({
      acquireChannel() {
        if (disposed || channelBorrowed) return null;
        channelBorrowed = true;
        if (stopGraceTimer !== null) {
          clearTimeout(stopGraceTimer);
          stopGraceTimer = null;
        }
        refreshMaxTimeout();
        return silenceAudio;
      },
      releaseChannel(audio) {
        if (!channelBorrowed || audio !== silenceAudio) return;
        channelBorrowed = false;
        if (disposed) return;
        try {
          silenceAudio.onended = null;
          silenceAudio.onerror = null;
          silenceAudio.loop = true;
          silenceAudio.defaultPlaybackRate = 1;
          silenceAudio.playbackRate = 1;
          silenceAudio.src = silenceUrl;
        } catch (err) {
          console.warn(LOG, '恢复静音保活音轨失败', err);
        }
        syncKeepAliveState();
      },
    });
    onCleanup(unregisterAudioHost);

    onCleanup(bus.on('keepalive:state', () => syncKeepAliveState()));
    onCleanup(
      bus.on('keepalive:notify', detail => {
        if (isPageInBackground()) {
          playCompletionChime(detail);
        } else if (getActiveKeepAliveCount() > 0) {
          refreshMaxTimeout();
        } else {
          scheduleStopIfIdle();
        }
      }),
    );

    // 若启用模块时已有进行中的后台活动，立即同步启动保活
    syncKeepAliveState();

    onCleanup(() => {
      disposed = true;
      clearTimers();
      removeUnlockListeners();
      document.removeEventListener('click', onDocumentClickCapture, true);
      if (currentChimeEndedHandler) {
        chimeAudio.removeEventListener('ended', currentChimeEndedHandler);
        currentChimeEndedHandler = null;
      }
      stopSilenceNow();
      try {
        chimeAudio.pause();
      } catch {
        // ignore
      }
      silenceAudio.remove();
      chimeAudio.remove();
    });
  },
};
