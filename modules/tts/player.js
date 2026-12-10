/**
 * TTS Gateway 播放器（支持流式 WAV 边下边播、iOS/后台共享 <audio> 通道、
 * MediaSession 锁屏控制、排队/插队播放与 AbortController 立即打断）。
 *
 * 纯原生 ESM + Web Audio API（无 AudioWorklet Blob URL，避免 CSP 限制）。
 */

const DEFAULT_SAMPLE_RATE = 24000;
const DEFAULT_NUM_CHANNELS = 1;
const DEFAULT_BITS_PER_SAMPLE = 16;
const DEFAULT_AUDIO_FORMAT = 1;
const MAX_HEADER_PROBE_BYTES = 4096;
const WAV_UNKNOWN_SIZE = 0xffffffff;

// 极短 44.1kHz 16-bit 静音 WAV Data URL，仅用于 iOS 用户手势解锁共享 <audio> 元素
const TINY_SILENCE_WAV_URL =
  'data:audio/wav;base64,UklGRigAAABXQVZFZm10IBIAAAABAAEARKwAAIhYAQACABAAAABkYXRhAgAAAACA';

function readAscii(bytes, offset, length) {
  let out = '';
  for (let i = 0; i < length; i++) {
    out += String.fromCharCode(bytes[offset + i]);
  }
  return out;
}

function concatBytes(a, b) {
  if (!a || a.byteLength === 0) return b;
  if (!b || b.byteLength === 0) return a;
  const merged = new Uint8Array(a.byteLength + b.byteLength);
  merged.set(a, 0);
  merged.set(b, a.byteLength);
  return merged;
}

export function isIOSDevice() {
  if (typeof navigator === 'undefined') return false;
  const ua = navigator.userAgent || '';
  if (/iPhone|iPad|iPod/i.test(ua)) return true;
  if (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1) return true;
  return false;
}

function isPageInBackground() {
  if (typeof document === 'undefined') return false;
  return document.hidden === true || document.visibilityState === 'hidden';
}

/**
 * 解析 RIFF/WAVE 文件头直至 `data` 块起点。未收齐头部时返回 null。
 * @param {Uint8Array} bytes
 */
export function parseWavHeader(bytes) {
  if (!bytes || bytes.byteLength < 12) return null;
  if (readAscii(bytes, 0, 4) !== 'RIFF' || readAscii(bytes, 8, 4) !== 'WAVE') {
    return null;
  }

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let offset = 12;
  let audioFormat = DEFAULT_AUDIO_FORMAT;
  let sampleRate = 0;
  let numChannels = 0;
  let bitsPerSample = 0;
  let foundFmt = false;

  while (offset + 8 <= bytes.byteLength) {
    const chunkId = readAscii(bytes, offset, 4);
    const chunkSize = view.getUint32(offset + 4, true);
    const bodyStart = offset + 8;

    if (chunkId === 'fmt ') {
      if (bodyStart + 16 > bytes.byteLength) return null;
      audioFormat = view.getUint16(bodyStart, true) || DEFAULT_AUDIO_FORMAT;
      numChannels = view.getUint16(bodyStart + 2, true);
      sampleRate = view.getUint32(bodyStart + 4, true);
      bitsPerSample = view.getUint16(bodyStart + 14, true);
      foundFmt = true;
    } else if (chunkId === 'data') {
      if (!foundFmt) return null;
      return {
        audioFormat,
        sampleRate: sampleRate || DEFAULT_SAMPLE_RATE,
        numChannels: numChannels || DEFAULT_NUM_CHANNELS,
        bitsPerSample: bitsPerSample || DEFAULT_BITS_PER_SAMPLE,
        dataSizeOffset: offset + 4,
        dataOffset: bodyStart,
      };
    }

    const padded = chunkSize + (chunkSize % 2);
    const nextOffset = bodyStart + padded;
    if (nextOffset <= offset) return null;
    offset = nextOffset;
  }

  return null;
}

export function int16BytesToFloat32(bytes) {
  const count = Math.floor(bytes.byteLength / 2);
  const out = new Float32Array(count);
  const view = new DataView(bytes.buffer, bytes.byteOffset, count * 2);
  for (let i = 0; i < count; i++) {
    out[i] = view.getInt16(i * 2, true) / 32768;
  }
  return out;
}

function float32BytesToFloat32(bytes) {
  const count = Math.floor(bytes.byteLength / 4);
  const out = new Float32Array(count);
  const view = new DataView(bytes.buffer, bytes.byteOffset, count * 4);
  for (let i = 0; i < count; i++) {
    out[i] = view.getFloat32(i * 4, true);
  }
  return out;
}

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

/**
 * 修补流式 WAV 头部中的占位长度（0xFFFFFFFF / 0 / 越界值），
 * 避免 iOS Safari / AVFoundation `<audio>` 拒绝解码流式 WAV Blob。
 * 非 WAV 或头部长度已合法时返回 null。
 * @param {Uint8Array} bytes
 * @returns {Uint8Array | null}
 */
export function patchWavHeader(bytes) {
  if (!bytes || bytes.byteLength < 44) return null;
  const parsed = parseWavHeader(bytes);
  if (!parsed) return null;

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const expectedRiffSize = bytes.byteLength - 8;
  const expectedDataSize = bytes.byteLength - parsed.dataOffset;
  const currentRiffSize = view.getUint32(4, true);
  const currentDataSize = view.getUint32(parsed.dataSizeOffset, true);

  const riffInvalid =
    currentRiffSize === WAV_UNKNOWN_SIZE ||
    currentRiffSize === 0 ||
    currentRiffSize > expectedRiffSize;
  const dataInvalid =
    currentDataSize === WAV_UNKNOWN_SIZE ||
    currentDataSize === 0 ||
    currentDataSize > expectedDataSize;

  if (!riffInvalid && !dataInvalid) return null;

  const patched = new Uint8Array(bytes);
  const outView = new DataView(patched.buffer, patched.byteOffset, patched.byteLength);
  outView.setUint32(4, expectedRiffSize, true);
  outView.setUint32(parsed.dataSizeOffset, expectedDataSize, true);
  return patched;
}

async function normalizePlayableBlob(blob, contentType) {
  if (!blob || blob.size < 44) return blob;
  const maybeWav = isWavContentType(contentType) || isWavContentType(blob.type);
  if (!maybeWav) return blob;
  if (typeof blob.arrayBuffer !== 'function') return blob;
  try {
    const buf = await blob.arrayBuffer();
    const patched = patchWavHeader(new Uint8Array(buf));
    if (!patched) return blob;
    return new Blob([patched], { type: 'audio/wav' });
  } catch (_) {
    return blob;
  }
}

function isWavContentType(contentType) {
  const ct = String(contentType || '').toLowerCase();
  return ct.includes('audio/wav') || ct.includes('audio/x-wav') || ct.includes('audio/wave');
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

/**
 * 创建网关音频队列播放器。
 */
export function createGatewayPlayer({
  createAudio = null,
  createAudioContext = null,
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
  let sharedAudioUnlocked = false;
  let sharedAudioUnlocking = false;
  let sharedAudioBusy = false;
  let sharedAudioCtx = null;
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
      // 忽略不支持 MediaSession 的环境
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

  function acquireAudioContext(sampleRate) {
    if (typeof createAudioContext === 'function') {
      const ctx = createAudioContext(sampleRate);
      return ctx ? { ctx, shared: false } : null;
    }
    if (sharedAudioCtx && sharedAudioCtx.state !== 'closed') {
      return { ctx: sharedAudioCtx, shared: true };
    }
    // 共享上下文使用硬件默认采样率，AudioBuffer 自动重采样，避免 iOS 脱离手势后新建上下文被挂起
    const ctx = defaultCreateAudioContext();
    if (!ctx) return null;
    sharedAudioCtx = ctx;
    return { ctx, shared: true };
  }

  function unlockAudioContext() {
    if (typeof createAudioContext === 'function') return;
    const handle = acquireAudioContext();
    if (!handle?.ctx) return;
    const { ctx } = handle;
    try {
      if ((ctx.state === 'suspended' || ctx.state === 'interrupted') && typeof ctx.resume === 'function') {
        void ctx.resume().catch(() => {});
      }
      // 播放 1 帧空缓冲区完成 iOS Safari Web Audio 解锁
      if (typeof ctx.createBuffer === 'function' && typeof ctx.createBufferSource === 'function') {
        const buf = ctx.createBuffer(1, 1, ctx.sampleRate || DEFAULT_SAMPLE_RATE);
        const src = ctx.createBufferSource();
        src.buffer = buf;
        src.connect(ctx.destination);
        src.start(0);
      }
    } catch (_) {
      // 忽略
    }
  }

  /**
   * 在用户手势内无感解锁共享 Web Audio 上下文与共享 <audio> 通道，
   * 供 iOS 前台流式秒开及后台队列连续播报复用。
   */
  function unlockAudio() {
    unlockAudioContext();
    if (typeof createAudio === 'function') return;
    if (sharedAudioUnlocked || sharedAudioUnlocking || sharedAudioBusy || audioActive) return;
    const { audio } = getOrCreateAudio();
    if (!audio || typeof audio.play !== 'function') return;

    sharedAudioUnlocking = true;
    const hasSrc =
      typeof audio.getAttribute === 'function'
        ? Boolean(audio.getAttribute('src'))
        : Boolean(audio.src);
    if (!hasSrc) {
      audio.src = TINY_SILENCE_WAV_URL;
    }
    try {
      const p = audio.play();
      if (p && typeof p.then === 'function') {
        p.then(
          () => {
            sharedAudioUnlocking = false;
            sharedAudioUnlocked = true;
            // 若已被真实音频接管则不要暂停或篡改 src
            if (!sharedAudioBusy && !audioActive) {
              try {
                audio.pause?.();
              } catch (_) {
                // 忽略
              }
            }
          },
          () => {
            sharedAudioUnlocking = false;
          },
        );
      } else {
        sharedAudioUnlocking = false;
        sharedAudioUnlocked = true;
        if (!sharedAudioBusy && !audioActive) {
          audio.pause?.();
        }
      }
    } catch (_) {
      sharedAudioUnlocking = false;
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

  function playBlobAudio(blob, playbackRate, token, title) {
    return new Promise(resolve => {
      if (token !== runToken || !blob || blob.size === 0) {
        resolve();
        return;
      }

      const url = createObjectURL(blob);
      const { audio, reusable, borrowed } = getOrCreateAudio({ preferBorrowed: true });
      let settled = false;
      if (reusable) {
        sharedAudioBusy = true;
      }

      const finish = () => {
        if (settled) return;
        settled = true;
        if (reusable) {
          sharedAudioBusy = false;
        }
        activePauseFn = null;
        activeResumeFn = null;
        try {
          audio.onended = null;
          audio.onerror = null;
          if (borrowed) {
            releaseBackgroundAudio?.(audio);
          } else {
            audio.pause?.();
            if (typeof audio.removeAttribute === 'function') {
              audio.removeAttribute('src');
              if (reusable) {
                audio.load?.();
              }
            } else {
              audio.src = '';
            }
          }
        } catch (_) {
          // 忽略
        }
        try {
          revokeObjectURL(url);
        } catch (_) {
          // 忽略
        }
        if (activeCleanup === finish) {
          activeCleanup = null;
        }
        resolve();
      };

      activeCleanup = finish;
      activePauseFn = () => {
        try {
          audio.pause?.();
        } catch (_) {
          // 忽略
        }
      };
      activeResumeFn = () => {
        try {
          const p = audio.play?.();
          if (p && typeof p.catch === 'function') {
            p.catch(() => {});
          }
        } catch (_) {
          // 忽略
        }
      };

      audio.onended = finish;
      audio.onerror = err => {
        console.warn('[tts] Blob 音频播放失败:', err);
        finish();
      };

      audio.loop = false;
      audio.src = url;
      if (Number.isFinite(playbackRate) && playbackRate > 0) {
        audio.defaultPlaybackRate = playbackRate;
        audio.playbackRate = playbackRate;
      }

      try {
        const p = audio.play?.();
        if (p && typeof p.then === 'function') {
          p.then(
            () => {
              if (!settled && token === runToken) {
                sharedAudioUnlocked = true;
                emitState({ active: true, audioActive: true, paused: false, title, channel: 'audio' });
              }
            },
            err => {
              console.warn('[tts] audio.play() 被拒绝:', err);
              finish();
            },
          );
        } else {
          emitState({ active: true, audioActive: true, paused: false, title, channel: 'audio' });
        }
      } catch (err) {
        console.warn('[tts] audio.play() 异常:', err);
        finish();
      }
    });
  }

  async function playProgressiveWav(response, playbackRate, token, title, preloaded = null) {
    const reader = preloaded ? preloaded.reader : response.body.getReader();
    const rate = Number.isFinite(playbackRate) && playbackRate > 0 ? playbackRate : 1;

    let ctx = null;
    let ctxIsShared = false;
    let headerParsed = Boolean(preloaded);
    let headerBuf = new Uint8Array(0);
    let leftover = preloaded?.leftover || new Uint8Array(0);
    let audioFormat = preloaded?.audioFormat ?? DEFAULT_AUDIO_FORMAT;
    let sampleRate = preloaded?.sampleRate ?? DEFAULT_SAMPLE_RATE;
    let numChannels = preloaded?.numChannels ?? DEFAULT_NUM_CHANNELS;
    let bitsPerSample = preloaded?.bitsPerSample ?? DEFAULT_BITS_PER_SAMPLE;
    let nextStartTime = 0;
    let streamDone = Boolean(preloaded?.streamDone);
    let closed = false;
    let startedAudible = false;
    const sources = new Set();

    let resolveEnded;
    const endedPromise = new Promise(r => {
      resolveEnded = r;
    });

    const onVisibilityChange = () => {
      if (
        !closed &&
        ctx &&
        (ctx.state === 'suspended' || ctx.state === 'interrupted') &&
        !paused &&
        typeof ctx.resume === 'function'
      ) {
        void ctx.resume().catch(() => {});
      }
    };
    if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
      document.addEventListener('visibilitychange', onVisibilityChange);
    }

    const teardown = () => {
      if (closed) return;
      closed = true;
      activePauseFn = null;
      activeResumeFn = null;
      if (typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
        document.removeEventListener('visibilitychange', onVisibilityChange);
      }
      void reader.cancel().catch(() => {});
      for (const src of sources) {
        try {
          src.onended = null;
          src.stop();
          src.disconnect();
        } catch (_) {
          // 忽略
        }
      }
      sources.clear();
      if (ctx) {
        const toRelease = ctx;
        const shared = ctxIsShared;
        ctx = null;
        ctxIsShared = false;
        // 共享 AudioContext 保持常驻解锁态，仅关闭独占上下文
        if (!shared && typeof toRelease.close === 'function') {
          void toRelease.close().catch(() => {});
        }
      }
      if (activeCleanup === teardown) {
        activeCleanup = null;
      }
      resolveEnded();
    };

    activeCleanup = teardown;

    const schedulePcm = rawPcm => {
      if (closed || token !== runToken || rawPcm.byteLength === 0) return;

      const combined = concatBytes(leftover, rawPcm);
      const bytesPerSample = Math.max(1, Math.floor(bitsPerSample / 8));
      const frameBytes = Math.max(2, bytesPerSample * Math.max(1, numChannels));
      const alignedLen = Math.floor(combined.byteLength / frameBytes) * frameBytes;
      if (alignedLen === 0) {
        leftover = combined;
        return;
      }

      const aligned = combined.slice(0, alignedLen);
      leftover = combined.slice(alignedLen);

      let samples = null;
      if (audioFormat === 1 && bitsPerSample === 16) {
        samples = int16BytesToFloat32(aligned);
      } else if (audioFormat === 3 && bitsPerSample === 32) {
        samples = float32BytesToFloat32(aligned);
      }
      if (!samples || samples.length === 0) return;

      if (!ctx) {
        const handle = acquireAudioContext(sampleRate);
        if (!handle?.ctx) return;
        ctx = handle.ctx;
        ctxIsShared = handle.shared;
        activePauseFn = () => {
          if (ctx && typeof ctx.suspend === 'function') {
            void ctx.suspend().catch(() => {});
          }
        };
        activeResumeFn = () => {
          if (ctx && typeof ctx.resume === 'function') {
            void ctx.resume().catch(() => {});
          }
        };
      }
      if (
        (ctx.state === 'suspended' || ctx.state === 'interrupted') &&
        !paused &&
        typeof ctx.resume === 'function'
      ) {
        void ctx.resume().catch(() => {});
      }

      const channels = Math.max(1, numChannels);
      const frameCount = Math.floor(samples.length / channels);
      if (frameCount <= 0) return;

      const buffer = ctx.createBuffer(channels, frameCount, sampleRate);
      if (channels === 1) {
        buffer.getChannelData(0).set(samples.subarray(0, frameCount));
      } else {
        for (let ch = 0; ch < channels; ch++) {
          const chData = buffer.getChannelData(ch);
          for (let i = 0; i < frameCount; i++) {
            chData[i] = samples[i * channels + ch];
          }
        }
      }

      const src = ctx.createBufferSource();
      src.buffer = buffer;
      if (src.playbackRate && typeof src.playbackRate === 'object') {
        src.playbackRate.value = rate;
      }
      src.connect(ctx.destination);

      const startAt = Math.max(ctx.currentTime, nextStartTime);
      nextStartTime = startAt + buffer.duration / rate;
      sources.add(src);
      src.onended = () => {
        sources.delete(src);
        if (streamDone && sources.size === 0) {
          teardown();
        }
      };
      src.start(startAt);

      if (!startedAudible) {
        startedAudible = true;
        emitState({ active: true, audioActive: true, paused: false, title, channel: 'webaudio' });
      }
    };

    try {
      if (preloaded?.initialPcm?.byteLength > 0) {
        schedulePcm(preloaded.initialPcm);
      }

      while (!closed && !streamDone && token === runToken) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value || value.byteLength === 0) continue;

        if (!headerParsed) {
          headerBuf = concatBytes(headerBuf, value);
          const parsed = parseWavHeader(headerBuf);
          if (parsed) {
            headerParsed = true;
            audioFormat = parsed.audioFormat;
            sampleRate = parsed.sampleRate;
            numChannels = parsed.numChannels;
            bitsPerSample = parsed.bitsPerSample;
            const rem = headerBuf.slice(parsed.dataOffset);
            headerBuf = new Uint8Array(0);
            if (rem.byteLength > 0) schedulePcm(rem);
          } else if (
            (headerBuf.byteLength >= 4 && readAscii(headerBuf, 0, 4) !== 'RIFF') ||
            headerBuf.byteLength >= MAX_HEADER_PROBE_BYTES
          ) {
            headerParsed = true;
            const raw = headerBuf;
            headerBuf = new Uint8Array(0);
            schedulePcm(raw);
          }
        } else {
          schedulePcm(value);
        }
      }

      streamDone = true;
      if (sources.size === 0) {
        teardown();
      } else {
        await endedPromise;
      }
    } catch (err) {
      if (err?.name !== 'AbortError') {
        console.warn('[tts] 流式 WAV 播放异常:', err);
      }
      teardown();
    }
  }

  /**
   * 预加载一条语音直到具备立即发声条件（流式 WAV 读到首块可播 PCM，或 Blob 下载并修补完 WAV 头），
   * 用于插队模式下「旧语音持续播、新语音就绪瞬间原子切换」的零真空期交接。
   */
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
    const canStreamWav =
      !useAudioElem &&
      job.stream &&
      isWavContentType(contentType) &&
      response.body &&
      typeof response.body.getReader === 'function';

    if (canStreamWav) {
      const probe = acquireAudioContext(DEFAULT_SAMPLE_RATE);
      if (probe?.ctx) {
        if (!probe.shared && typeof probe.ctx.close === 'function') {
          void probe.ctx.close().catch(() => {});
        }
        const reader = response.body.getReader();
        let headerParsed = false;
        let headerBuf = new Uint8Array(0);
        let audioFormat = DEFAULT_AUDIO_FORMAT;
        let sampleRate = DEFAULT_SAMPLE_RATE;
        let numChannels = DEFAULT_NUM_CHANNELS;
        let bitsPerSample = DEFAULT_BITS_PER_SAMPLE;
        let initialPcm = new Uint8Array(0);
        let streamDone = false;

        try {
          while (!signal.aborted) {
            const { done, value } = await reader.read();
            if (done) {
              streamDone = true;
              break;
            }
            if (!value || value.byteLength === 0) continue;

            if (!headerParsed) {
              headerBuf = concatBytes(headerBuf, value);
              const parsed = parseWavHeader(headerBuf);
              if (parsed) {
                headerParsed = true;
                audioFormat = parsed.audioFormat;
                sampleRate = parsed.sampleRate;
                numChannels = parsed.numChannels;
                bitsPerSample = parsed.bitsPerSample;
                const rem = headerBuf.slice(parsed.dataOffset);
                headerBuf = new Uint8Array(0);
                if (rem.byteLength > 0) initialPcm = concatBytes(initialPcm, rem);
              } else if (
                (headerBuf.byteLength >= 4 && readAscii(headerBuf, 0, 4) !== 'RIFF') ||
                headerBuf.byteLength >= MAX_HEADER_PROBE_BYTES
              ) {
                headerParsed = true;
                initialPcm = concatBytes(initialPcm, headerBuf);
                headerBuf = new Uint8Array(0);
              }
            } else {
              initialPcm = concatBytes(initialPcm, value);
            }

            const bytesPerSample = Math.max(1, Math.floor(bitsPerSample / 8));
            const frameBytes = Math.max(2, bytesPerSample * Math.max(1, numChannels));
            if (headerParsed && initialPcm.byteLength >= frameBytes) {
              break;
            }
          }
        } catch (err) {
          void reader.cancel().catch(() => {});
          if (err?.name !== 'AbortError') {
            console.warn('[tts] 预加载流式 WAV 失败:', err);
          }
          return null;
        }

        if (signal.aborted || initialPcm.byteLength === 0) {
          void reader.cancel().catch(() => {});
          return null;
        }

        return {
          kind: 'stream',
          response,
          preloaded: {
            reader,
            audioFormat,
            sampleRate,
            numChannels,
            bitsPerSample,
            initialPcm,
            leftover: new Uint8Array(0),
            streamDone,
          },
        };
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
    if (prepared?.kind === 'stream') {
      void prepared.preloaded?.reader?.cancel?.().catch(() => {});
    }
  }

  async function playPrepared(job, prepared, token) {
    if (!prepared || token !== runToken) {
      disposePrepared(prepared);
      return;
    }
    if (prepared.kind === 'stream') {
      await playProgressiveWav(prepared.response, job.playbackRate, token, job.title, prepared.preloaded);
    } else if (prepared.kind === 'blob') {
      await playBlobAudio(prepared.blob, job.playbackRate, token, job.title);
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
      // 请求合成等待期间（TTFB）先标记为 active 但 audioActive: false，由静音保活兜底
      emitState({ active: true, audioActive: false, paused: false, title: job.title, channel: '' });

      const controller = new AbortController();
      activeAbort = controller;

      const prepared = await prepareJob(job, controller.signal);
      if (activeAbort === controller) {
        activeAbort = null;
      }
      if (token !== runToken) {
        disposePrepared(prepared);
        break;
      }
      if (!prepared) {
        continue;
      }

      await playPrepared(job, prepared, token);
    }

    if (token === runToken) {
      activeAbort = null;
      if (pendingPreempt) {
        // 旧语音已自然播完但插队语音仍在预加载中：保持 active 维持保活租约，等待就绪接管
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
        // 新插队为 204 静默或请求失败：不打断正在播的旧语音；若旧语音已播完且无后续则正常收尾
        if (!audioActive && queue.length === 0 && !activeAbort) {
          emitState({ active: false, audioActive: false, paused: false, title: '', channel: '' });
        }
        return;
      }

      // 新语音已就绪：同一时刻停止旧语音并无缝切入新语音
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
        // 正在发声时插队：不立刻掐断当前语音，先清空旧排队并后台预加载新语音，就绪瞬间原子切换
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
