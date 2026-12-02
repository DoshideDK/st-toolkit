/**
 * iOS 后台保活与完成提醒
 *
 * - 仅在 iOS / iPadOS 浏览器生效（桌面端自动跳过）
 * - AI 原生生成或后台生成期间播放内存合成静音 WAV 防止切后台/锁屏断连
 * - 所有生成结束后自动停止保活；若此时不在页面内，播放轻柔提示音提醒
 */
import { createChimeWavUrl, createHiddenAudio, createSilenceWavUrl } from './audio.js';

const LOG = '[iOS后台保活]';
const SILENCE_DURATION_SEC = 15;
const MAX_KEEP_ALIVE_MS = 10 * 60 * 1000;
const STOP_GRACE_MS = 1500;
const TRIGGER_SELECTOR = '#send_but, #option_regenerate, #option_continue, .swipe_right, .swipe_left, .mes_edit_done';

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

function tryWebNotification() {
  try {
    if (typeof Notification === 'function' && Notification.permission === 'granted') {
      new Notification('SillyTavern', {
        body: 'AI 回复已完成',
        tag: 'st-ios-keep-alive-done',
      });
    }
  } catch {
    // iOS 非 PWA 环境静默跳过
  }
}

export default {
  id: 'ios-keep-alive',
  name: 'iOS 后台保活与完成提醒',
  description: '仅在 iOS/iPadOS 生效：原生及后台生成期间静音保活防断连，切后台完成时播放提示音。',
  defaultSettings: {
    enabled: true,
  },

  enable({ st, bus, onCleanup }) {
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
    let disposed = false;

    const activeTasks = new Set();
    let maxTimeoutTimer = null;
    let stopGraceTimer = null;
    let gesturePrewarmTimer = null;

    function clearTimers() {
      if (maxTimeoutTimer !== null) {
        clearTimeout(maxTimeoutTimer);
        maxTimeoutTimer = null;
      }
      if (stopGraceTimer !== null) {
        clearTimeout(stopGraceTimer);
        stopGraceTimer = null;
      }
      if (gesturePrewarmTimer !== null) {
        clearTimeout(gesturePrewarmTimer);
        gesturePrewarmTimer = null;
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
      try {
        if (!silenceAudio.paused) {
          silenceAudio.pause();
        }
      } catch (err) {
        console.warn(LOG, '停止静音保活失败', err);
      }
    }

    function startSilenceNow() {
      if (disposed) return;

      if (stopGraceTimer !== null) {
        clearTimeout(stopGraceTimer);
        stopGraceTimer = null;
      }

      if (maxTimeoutTimer !== null) {
        clearTimeout(maxTimeoutTimer);
      }
      maxTimeoutTimer = setTimeout(() => {
        console.warn(LOG, `超过 ${MAX_KEEP_ALIVE_MS / 60000} 分钟未收到结束事件，自动停止保活`);
        activeTasks.clear();
        stopSilenceNow();
      }, MAX_KEEP_ALIVE_MS);

      updateMediaSession('AI 正在生成回复…');

      if (!silenceAudio.paused) return;
      const playPromise = silenceAudio.play();
      if (playPromise && typeof playPromise.catch === 'function') {
        playPromise.catch(err => {
          console.warn(LOG, '启动静音保活被拦截（等待用户手势解锁）', err);
        });
      }
    }

    function playCompletionChimeThenStop() {
      updateMediaSession('✅ AI 回复已完成');
      tryWebNotification();

      if (!chimeReady) {
        chimeAudio.src = chimeUrl;
        chimeReady = true;
      }

      let finished = false;
      const finishAfterChime = () => {
        if (finished || disposed) return;
        finished = true;
        chimeAudio.removeEventListener('ended', finishAfterChime);
        if (activeTasks.size === 0) {
          stopSilenceNow();
        }
      };

      chimeAudio.addEventListener('ended', finishAfterChime, { once: true });
      chimeAudio.currentTime = 0;

      const p = chimeAudio.play();
      if (p && typeof p.catch === 'function') {
        p.catch(err => {
          console.warn(LOG, '播放完成提示音失败', err);
          finishAfterChime();
        });
      }

      stopGraceTimer = setTimeout(finishAfterChime, STOP_GRACE_MS);
    }

    function onGenerationBegin(taskKey) {
      if (gesturePrewarmTimer !== null) {
        clearTimeout(gesturePrewarmTimer);
        gesturePrewarmTimer = null;
      }
      activeTasks.add(taskKey);
      startSilenceNow();
    }

    function onGenerationFinish(taskKey, isAborted) {
      activeTasks.delete(taskKey);
      if (activeTasks.size > 0) return;

      if (stopGraceTimer !== null) {
        clearTimeout(stopGraceTimer);
        stopGraceTimer = null;
      }

      if (isAborted) {
        stopSilenceNow();
        return;
      }

      if (isPageInBackground()) {
        playCompletionChimeThenStop();
      } else {
        stopGraceTimer = setTimeout(() => {
          if (activeTasks.size === 0) {
            stopSilenceNow();
          }
        }, STOP_GRACE_MS);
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
          if (activeTasks.size === 0 && gesturePrewarmTimer === null) {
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
        if (activeTasks.size === 0) {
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

    const ctx = st.getContext();
    const ev = ctx.eventTypes || {};

    if (ev.GENERATION_STARTED) {
      onCleanup(
        st.on(ev.GENERATION_STARTED, (_type, _option, dryRun) => {
          if (dryRun) return;
          // 仅原生生成时记为 tavern；后台生成由下方 bg:task:* 精确按任务 ID 追踪
          if (st.isNativeBusy()) {
            onGenerationBegin('tavern');
          }
        }),
      );
    }
    if (ev.GENERATION_ENDED) {
      onCleanup(st.on(ev.GENERATION_ENDED, () => onGenerationFinish('tavern', false)));
    }
    if (ev.GENERATION_STOPPED) {
      onCleanup(st.on(ev.GENERATION_STOPPED, () => onGenerationFinish('tavern', true)));
    }

    // 联动后台生成模块：支持多并发任务与切分支保活
    onCleanup(
      bus.on('bg:task:start', detail => {
        if (detail?.id) onGenerationBegin(`bg:${detail.id}`);
      }),
    );
    onCleanup(
      bus.on('bg:task:done', detail => {
        if (detail?.id) onGenerationFinish(`bg:${detail.id}`, false);
      }),
    );
    onCleanup(
      bus.on('bg:task:stopped', detail => {
        if (detail?.id) onGenerationFinish(`bg:${detail.id}`, true);
      }),
    );
    onCleanup(
      bus.on('bg:task:error', detail => {
        if (detail?.id) onGenerationFinish(`bg:${detail.id}`, true);
      }),
    );

    onCleanup(() => {
      disposed = true;
      clearTimers();
      removeUnlockListeners();
      document.removeEventListener('click', onDocumentClickCapture, true);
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
