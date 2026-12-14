/**
 * TTS Gateway 队列播放器：
 * - 管理播报队列、插队预加载原子切换、暂停/恢复/跳过与 MediaSession 锁屏控制
 * - 复用共享音频上下文与 `<audio>` 通道，兼容 iOS 后台保活借用
 */

import { isIOSDevice, isPageInBackground } from '../../shared/utils.js';
import {
  DEFAULT_SAMPLE_RATE,
  int16BytesToFloat32,
  isMpegContentType,
  isPcmStreamContentType,
  normalizePlayableBlob,
  parseWavHeader,
  patchWavHeader,
  readPcmStreamStart,
  supportsMseAudioMpeg,
} from './audio-pcm.js';
import { playBlobAudio, playProgressiveMp3, playProgressivePcm } from './stream-engine.js';

export { parseWavHeader, int16BytesToFloat32, patchWavHeader, supportsMseAudioMpeg };

function defaultCreateAudioContext(sampleRate) {
  if (typeof window === 'undefined') return null;
  const Ctor = window.AudioContext || window.webkitAudioContext;
  if (!Ctor) return null;
  if (Number.isFinite(sampleRate) && sampleRate > 0) {
    try {
      return new Ctor({ sampleRate });
    } catch (_) {
      // 回退系统默认采样率
    }
  }
  try {
    return new Ctor();
  } catch (_) {
    return null;
  }
}

function createReusableAudioElement() {
  if (typeof document !== 'undefined' && typeof document.createElement === 'function') {
    const audio = document.createElement('audio');
    audio.preload = 'auto';
    audio.setAttribute('playsinline', '');
    audio.setAttribute('webkit-playsinline', '');
    audio.style.display = 'none';
    document.body?.appendChild(audio);
    return audio;
  }
  return new Audio();
}

export function createGatewayPlayer({
  createAudio = null,
  createAudioContext = null,
  createMediaSource = null,
  acquireBackgroundAudio = null,
  releaseBackgroundAudio = null,
  createObjectURL = blob => URL.createObjectURL(blob),
  revokeObjectURL = url => URL.revokeObjectURL(url),
  preferAudioElement = () => isPageInBackground(),
  onStateChange = null,
} = {}) {
  let queue = [];
  let playing = false;
  let paused = false;
  let audioActive = false;
  let currentTitle = '';
  let currentChannel = '';
  let runToken = 0;
  let activeAbort = null;
  let activeCleanup = null;
  let activePauseFn = null;
  let activeResumeFn = null;

  let pendingPreempt = null;
  let preemptSeq = 0;

  let sharedAudio = null;
  let sharedAudioCtx = null;
  const audioCtxByRate = new Map();
  let audioCtxUnlocked = false;
  let stateListener = typeof onStateChange === 'function' ? onStateChange : null;
  let lastEmitted = { active: false, audioActive: false, paused: false, title: '', channel: '' };

  function getMediaSession() {
    try {
      return typeof navigator !== 'undefined' ? navigator.mediaSession || null : null;
    } catch (_) {
      return null;
    }
  }

  function clearMediaSession() {
    const ms = getMediaSession();
    if (!ms) return;
    try {
      ms.playbackState = 'none';
      for (const action of ['play', 'pause', 'stop', 'nexttrack']) {
        try {
          ms.setActionHandler?.(action, null);
        } catch (_) {
          // 忽略不支持的 action
        }
      }
    } catch (_) {
      // 忽略
    }
  }

  function syncMediaSession({ active, audioActive: isAudible, paused: isPaused, title }) {
    const ms = getMediaSession();
    if (!ms) return;
    if (!active) {
      clearMediaSession();
      return;
    }
    if (!isAudible && !isPaused) return;
    try {
      if (typeof MediaMetadata === 'function') {
        ms.metadata = new MediaMetadata({
          title: title || 'TTS 语音播报',
          artist: 'SillyTavern',
        });
      }
      ms.playbackState = isPaused ? 'paused' : 'playing';
      const handlers = {
        play: () => resume(),
        pause: () => pause(),
        stop: () => stop(),
        nexttrack: () => skip(),
      };
      for (const [action, fn] of Object.entries(handlers)) {
        try {
          ms.setActionHandler?.(action, fn);
        } catch (_) {
          // 忽略不支持的 action
        }
      }
    } catch (_) {
      // 忽略
    }
  }

  function emitState(next) {
    const state = {
      active: Boolean(next.active),
      audioActive: Boolean(next.audioActive),
      paused: Boolean(next.paused),
      title: String(next.title || ''),
      channel: String(next.channel || ''),
    };
    playing = state.active;
    audioActive = state.audioActive;
    paused = state.paused;
    currentTitle = state.title;
    currentChannel = state.channel;

    if (
      state.active === lastEmitted.active &&
      state.audioActive === lastEmitted.audioActive &&
      state.paused === lastEmitted.paused &&
      state.title === lastEmitted.title &&
      state.channel === lastEmitted.channel
    ) {
      return;
    }
    lastEmitted = state;
    syncMediaSession(state);
    try {
      stateListener?.({ ...state });
    } catch (_) {
      // 忽略回调异常
    }
  }

  function getOrCreateAudio({ preferBorrowed = false } = {}) {
    if (preferBorrowed && typeof acquireBackgroundAudio === 'function') {
      const borrowed = acquireBackgroundAudio();
      if (borrowed) {
        return { audio: borrowed, reusable: false, borrowed: true };
      }
    }
    if (typeof createAudio === 'function') {
      return { audio: createAudio(), reusable: false, borrowed: false };
    }
    if (!sharedAudio) {
      sharedAudio = createReusableAudioElement();
    }
    return { audio: sharedAudio, reusable: true, borrowed: false };
  }

  function hasWebAudioSupport() {
    if (typeof createAudioContext === 'function') return true;
    return typeof window !== 'undefined' && Boolean(window.AudioContext || window.webkitAudioContext);
  }

  function hasMseMpegSupport() {
    return typeof createMediaSource === 'function' || supportsMseAudioMpeg();
  }

  function acquireAudioContext(sampleRate) {
    if (typeof createAudioContext === 'function') {
      const ctx = createAudioContext(sampleRate);
      return ctx ? { ctx, shared: false } : null;
    }

    // 桌面端优先按流采样率复用同采样率上下文，确保命中零接缝 AudioWorklet
    if (!isIOSDevice() && Number.isFinite(sampleRate) && sampleRate > 0) {
      const cached = audioCtxByRate.get(sampleRate);
      if (cached && cached.state !== 'closed') {
        return { ctx: cached, shared: true };
      }
      if (sharedAudioCtx && sharedAudioCtx.state !== 'closed' && Math.abs(sharedAudioCtx.sampleRate - sampleRate) <= 1) {
        audioCtxByRate.set(sampleRate, sharedAudioCtx);
        return { ctx: sharedAudioCtx, shared: true };
      }
      const matched = defaultCreateAudioContext(sampleRate);
      if (matched) {
        if (Math.abs((matched.sampleRate || 0) - sampleRate) <= 1) {
          if (audioCtxByRate.size >= 2) {
            const oldestKey = audioCtxByRate.keys().next().value;
            const oldestCtx = audioCtxByRate.get(oldestKey);
            audioCtxByRate.delete(oldestKey);
            if (oldestCtx && oldestCtx !== sharedAudioCtx && typeof oldestCtx.close === 'function') {
              void oldestCtx.close().catch(() => {});
            }
          }
          audioCtxByRate.set(sampleRate, matched);
          if (!sharedAudioCtx || sharedAudioCtx.state === 'closed') sharedAudioCtx = matched;
          return { ctx: matched, shared: true };
        }
        if (sharedAudioCtx && sharedAudioCtx.state !== 'closed') {
          if (typeof matched.close === 'function') void matched.close().catch(() => {});
          return { ctx: sharedAudioCtx, shared: true };
        }
        sharedAudioCtx = matched;
        return { ctx: sharedAudioCtx, shared: true };
      }
    }

    if (sharedAudioCtx && sharedAudioCtx.state !== 'closed') {
      return { ctx: sharedAudioCtx, shared: true };
    }
    const ctx = defaultCreateAudioContext();
    if (!ctx) return null;
    sharedAudioCtx = ctx;
    return { ctx, shared: true };
  }

  function unlockAudio() {
    if (typeof createAudioContext === 'function') return true;
    if (audioCtxUnlocked && sharedAudioCtx && sharedAudioCtx.state === 'running') {
      return true;
    }
    const handle = acquireAudioContext();
    if (!handle?.ctx) return false;
    const { ctx } = handle;
    try {
      if ((ctx.state === 'suspended' || ctx.state === 'interrupted') && typeof ctx.resume === 'function') {
        void ctx.resume().catch(() => {});
      }
      if (!audioCtxUnlocked && typeof ctx.createBuffer === 'function' && typeof ctx.createBufferSource === 'function') {
        const buf = ctx.createBuffer(1, 1, ctx.sampleRate || DEFAULT_SAMPLE_RATE);
        const src = ctx.createBufferSource();
        src.buffer = buf;
        src.connect(ctx.destination);
        src.start(0);
      }
      audioCtxUnlocked = true;
      return ctx.state === 'running';
    } catch (_) {
      return false;
    }
  }

  function cancelPendingPreempt() {
    preemptSeq++;
    if (pendingPreempt) {
      const prev = pendingPreempt;
      pendingPreempt = null;
      try {
        prev.abort?.abort();
      } catch (_) {
        // 忽略
      }
    }
  }

  function cleanupActive() {
    activePauseFn = null;
    activeResumeFn = null;
    if (activeAbort) {
      try {
        activeAbort.abort();
      } catch (_) {
        // 忽略
      }
      activeAbort = null;
    }
    if (activeCleanup) {
      const fn = activeCleanup;
      activeCleanup = null;
      try {
        fn();
      } catch (_) {
        // 忽略
      }
    }
  }

  function stop() {
    runToken++;
    queue = [];
    cancelPendingPreempt();
    cleanupActive();
    emitState({ active: false, audioActive: false, paused: false, title: '', channel: '' });
  }

  function skip() {
    if (!playing) return;
    cleanupActive();
  }

  function pause() {
    if (!playing || paused || typeof activePauseFn !== 'function') return;
    activePauseFn();
    emitState({ active: true, audioActive: false, paused: true, title: currentTitle, channel: currentChannel });
  }

  function resume() {
    if (!playing || !paused || typeof activeResumeFn !== 'function') return;
    activeResumeFn();
    emitState({ active: true, audioActive: true, paused: false, title: currentTitle, channel: currentChannel });
  }

  function buildEngineEnv(token) {
    return {
      isCurrentToken: () => token === runToken,
      isPaused: () => paused,
      emitState,
      getOrCreateAudio,
      acquireAudioContext,
      releaseBackgroundAudio,
      createObjectURL,
      revokeObjectURL,
      createMediaSource: () =>
        typeof createMediaSource === 'function' ? createMediaSource() : new window.MediaSource(),
      setControls({ cleanup, pause: pauseFn, resume: resumeFn }) {
        activeCleanup = cleanup;
        activePauseFn = pauseFn;
        activeResumeFn = resumeFn;
      },
      clearControls(expectedCleanup) {
        if (activeCleanup === expectedCleanup) {
          activeCleanup = null;
          activePauseFn = null;
          activeResumeFn = null;
        }
      },
    };
  }

  async function prepareJob(job, signal) {
    let response = null;
    try {
      response = await job.request(signal);
    } catch (err) {
      if (err?.name !== 'AbortError') {
        console.warn('[tts] 请求网关音频失败:', err);
      }
      return null;
    }

    if (signal.aborted || !response || response.status === 204) {
      return null;
    }

    const contentType = response.headers?.get?.('content-type') || '';
    const useAudioElem = Boolean(preferAudioElement?.());
    const hasReader = Boolean(response.body && typeof response.body.getReader === 'function');

    if (!useAudioElem && job.stream && isPcmStreamContentType(contentType) && hasReader && hasWebAudioSupport()) {
      const reader = response.body.getReader();
      try {
        const preloaded = await readPcmStreamStart(reader, signal, contentType);
        if (signal.aborted || preloaded.initialPcm.byteLength === 0) {
          void reader.cancel().catch(() => {});
          return null;
        }
        return { kind: 'pcm_stream', preloaded };
      } catch (err) {
        void reader.cancel().catch(() => {});
        if (err?.name !== 'AbortError') console.warn('[tts] 预加载流式 PCM 失败:', err);
        return null;
      }
    }

    if (!useAudioElem && job.stream && isMpegContentType(contentType) && hasReader && hasMseMpegSupport()) {
      const reader = response.body.getReader();
      try {
        let firstChunk = new Uint8Array(0);
        let streamDone = false;
        while (!signal.aborted && firstChunk.byteLength === 0) {
          const { done, value } = await reader.read();
          if (done) {
            streamDone = true;
            break;
          }
          if (value && value.byteLength > 0) firstChunk = value;
        }
        if (signal.aborted || firstChunk.byteLength === 0) {
          void reader.cancel().catch(() => {});
          return null;
        }
        return { kind: 'mp3_stream', preloaded: { reader, firstChunk, streamDone } };
      } catch (err) {
        void reader.cancel().catch(() => {});
        if (err?.name !== 'AbortError') console.warn('[tts] 预加载流式 MP3 失败:', err);
        return null;
      }
    }

    try {
      const rawBlob = await response.blob();
      if (signal.aborted || !rawBlob || rawBlob.size === 0) return null;
      const blob = await normalizePlayableBlob(rawBlob, contentType);
      if (signal.aborted || !blob || blob.size === 0) return null;
      return { kind: 'blob', blob };
    } catch (err) {
      if (err?.name !== 'AbortError') {
        console.warn('[tts] 读取音频 Blob 失败:', err);
      }
      return null;
    }
  }

  function disposePrepared(prepared) {
    if (prepared?.kind === 'pcm_stream' || prepared?.kind === 'mp3_stream') {
      void prepared.preloaded?.reader?.cancel?.().catch(() => {});
    }
  }

  async function playPrepared(job, prepared, token) {
    if (!prepared || token !== runToken) {
      disposePrepared(prepared);
      return;
    }
    const opts = { playbackRate: job.playbackRate, title: job.title, env: buildEngineEnv(token) };
    if (prepared.kind === 'pcm_stream') {
      await playProgressivePcm(prepared.preloaded, opts);
    } else if (prepared.kind === 'mp3_stream') {
      await playProgressiveMp3(prepared.preloaded, opts);
    } else if (prepared.kind === 'blob') {
      await playBlobAudio(prepared.blob, opts);
    }
  }

  async function drainQueue(token, initialEntry = null) {
    let nextEntry = initialEntry;

    while (token === runToken && (nextEntry || queue.length > 0)) {
      if (nextEntry) {
        const { job, prepared } = nextEntry;
        nextEntry = null;
        await playPrepared(job, prepared, token);
        continue;
      }

      const job = queue.shift();
      emitState({ active: true, audioActive: false, paused: false, title: job.title, channel: '' });

      const controller = new AbortController();
      activeAbort = controller;

      const prepared = await prepareJob(job, controller.signal);
      if (activeAbort === controller) activeAbort = null;
      if (token !== runToken) {
        disposePrepared(prepared);
        break;
      }
      if (!prepared) continue;

      await playPrepared(job, prepared, token);
    }

    if (token === runToken) {
      activeAbort = null;
      if (pendingPreempt) {
        emitState({
          active: true,
          audioActive: false,
          paused: false,
          title: pendingPreempt.job.title,
          channel: '',
        });
      } else {
        emitState({ active: false, audioActive: false, paused: false, title: '', channel: '' });
      }
    }
  }

  function startPreemptPrepare(job) {
    cancelPendingPreempt();
    const mySeq = preemptSeq;
    const controller = new AbortController();
    pendingPreempt = { seq: mySeq, abort: controller, job };

    void (async () => {
      const prepared = await prepareJob(job, controller.signal);
      if (mySeq !== preemptSeq || controller.signal.aborted) {
        disposePrepared(prepared);
        return;
      }
      pendingPreempt = null;

      if (!prepared) {
        if (!audioActive && queue.length === 0 && !activeAbort) {
          emitState({ active: false, audioActive: false, paused: false, title: '', channel: '' });
        }
        return;
      }

      const nextToken = ++runToken;
      cleanupActive();
      void drainQueue(nextToken, { job, prepared });
    })();
  }

  function enqueue(request, { playbackRate = 1, stream = true, interrupt = false, title = '' } = {}) {
    if (typeof request !== 'function') return false;
    const job = { request, playbackRate, stream, title: String(title || '') };

    if (interrupt) {
      if (audioActive) {
        queue = [];
        startPreemptPrepare(job);
        return true;
      }
      stop();
    }

    const token = runToken;
    queue.push(job);
    if (!playing) {
      emitState({ active: true, audioActive: false, paused: false, title: job.title, channel: '' });
      void drainQueue(token);
    }
    return true;
  }

  function setStateListener(fn) {
    stateListener = typeof fn === 'function' ? fn : null;
  }

  return {
    enqueue,
    stop,
    skip,
    pause,
    resume,
    unlockAudio,
    setStateListener,
    isPlaying: () => playing,
    isAudioActive: () => audioActive,
    isPaused: () => paused,
    getQueueLength: () => queue.length,
  };
}
