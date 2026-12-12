/**
 * TTS Gateway 播放器：
 * - WAV / PCM：Web Audio 抗卡顿流式播放，支持起播预缓冲、合包、自适应欠载重缓冲与边沿微淡化
 * - MP3：MediaSource Extensions 渐进式流式播放，不支持时自动回落 <audio>
 * - iOS / 后台：支持借用保活 <audio> 通道原地切换、MediaSession 锁屏控制与插队就绪原子切换
 *
 * 纯原生 ESM，零构建、无 AudioWorklet Blob URL。
 */

const DEFAULT_SAMPLE_RATE = 24000;
const DEFAULT_NUM_CHANNELS = 1;
const DEFAULT_BITS_PER_SAMPLE = 16;
const DEFAULT_AUDIO_FORMAT = 1;
const MAX_HEADER_PROBE_BYTES = 4096;
const WAV_UNKNOWN_SIZE = 0xffffffff;

const INITIAL_BUFFER_MS = 120;
const COALESCE_MS = 40;
const LOW_WATER_SEC = 0.08;
const MIN_REBUFFER_MS = 400;
const MAX_REBUFFER_MS = 1500;
const SCHEDULE_LEAD_SEC = 0.03;
const FADE_MS = 4;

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

function concatFloat32(chunks) {
  if (chunks.length === 0) return new Float32Array(0);
  if (chunks.length === 1) return chunks[0];
  let total = 0;
  for (const c of chunks) total += c.length;
  const out = new Float32Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.length;
  }
  return out;
}

function applyEdgeFade(samples, channels, fadeFrames, { fadeIn = false, fadeOut = false } = {}) {
  if ((!fadeIn && !fadeOut) || fadeFrames <= 0 || samples.length === 0) return;
  const ch = Math.max(1, channels);
  const totalFrames = Math.floor(samples.length / ch);
  if (totalFrames <= 1) return;
  const maxPerSide = fadeIn && fadeOut ? Math.floor(totalFrames / 2) : totalFrames;
  const effFade = Math.min(fadeFrames, maxPerSide);
  if (effFade <= 0) return;

  if (fadeIn) {
    for (let i = 0; i < effFade; i++) {
      const gain = 0.5 * (1 - Math.cos((Math.PI * i) / effFade));
      const base = i * ch;
      for (let c = 0; c < ch; c++) samples[base + c] *= gain;
    }
  }
  if (fadeOut) {
    const startFrame = totalFrames - effFade;
    for (let i = 0; i < effFade; i++) {
      const dist = effFade - 1 - i;
      const gain = 0.5 * (1 - Math.cos((Math.PI * dist) / effFade));
      const base = (startFrame + i) * ch;
      for (let c = 0; c < ch; c++) samples[base + c] *= gain;
    }
  }
}

export function isIOSDevice() {
  if (typeof navigator === 'undefined') return false;
  const ua = navigator.userAgent || '';
  if (/iPhone|iPad|iPod/i.test(ua)) return true;
  return navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1;
}

function isPageInBackground() {
  if (typeof document === 'undefined') return false;
  return document.hidden === true || document.visibilityState === 'hidden';
}

function isPcmStreamContentType(contentType) {
  const ct = String(contentType || '').toLowerCase().split(';')[0].trim();
  return (
    ct === 'audio/wav' ||
    ct === 'audio/x-wav' ||
    ct === 'audio/wave' ||
    ct === 'audio/pcm' ||
    ct === 'audio/l16'
  );
}

function isWavContentType(contentType) {
  const ct = String(contentType || '').toLowerCase().split(';')[0].trim();
  return ct === 'audio/wav' || ct === 'audio/x-wav' || ct === 'audio/wave';
}

function isMpegContentType(contentType) {
  const ct = String(contentType || '').toLowerCase().split(';')[0].trim();
  return ct === 'audio/mpeg' || ct === 'audio/mp3';
}

export function supportsMseAudioMpeg() {
  if (typeof window === 'undefined') return false;
  const Ctor = window.MediaSource;
  return Boolean(
    typeof Ctor === 'function' &&
      typeof Ctor.isTypeSupported === 'function' &&
      Ctor.isTypeSupported('audio/mpeg') &&
      typeof URL !== 'undefined' &&
      typeof URL.createObjectURL === 'function',
  );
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
 * 修补流式 WAV 头部中的占位长度，避免 Safari / AVFoundation `<audio>` 拒绝解码。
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
  if (!maybeWav || typeof blob.arrayBuffer !== 'function') return blob;
  try {
    const buf = await blob.arrayBuffer();
    const patched = patchWavHeader(new Uint8Array(buf));
    return patched ? new Blob([patched], { type: 'audio/wav' }) : blob;
  } catch (_) {
    return blob;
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

/**
 * 读取 WAV / PCM 流头并攒够起播预缓冲（或到达流尾），
 * 既消除预加载与播放双份头解析，也保证插队切换瞬间零静音真空期。
 */
async function readPcmStreamStart(reader, signal, contentType, initialBufferMs = INITIAL_BUFFER_MS) {
  const isRawPcm = !isWavContentType(contentType);
  let headerParsed = isRawPcm;
  let headerBuf = new Uint8Array(0);
  let audioFormat = DEFAULT_AUDIO_FORMAT;
  let sampleRate = DEFAULT_SAMPLE_RATE;
  let numChannels = DEFAULT_NUM_CHANNELS;
  let bitsPerSample = DEFAULT_BITS_PER_SAMPLE;
  let initialPcm = new Uint8Array(0);
  let streamDone = false;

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

    if (headerParsed) {
      const bytesPerSample = Math.max(1, Math.floor(bitsPerSample / 8));
      const frameBytes = Math.max(2, bytesPerSample * Math.max(1, numChannels));
      const targetFrames = Math.max(1, Math.round((sampleRate * initialBufferMs) / 1000));
      if (initialPcm.byteLength >= targetFrames * frameBytes) break;
    }
  }

  return {
    reader,
    audioFormat,
    sampleRate,
    numChannels,
    bitsPerSample,
    initialPcm,
    streamDone,
  };
}

/**
 * 创建网关音频队列播放器。
 */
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
    if (sharedAudioCtx && sharedAudioCtx.state !== 'closed') {
      return { ctx: sharedAudioCtx, shared: true };
    }
    const ctx = defaultCreateAudioContext();
    if (!ctx) return null;
    sharedAudioCtx = ctx;
    return { ctx, shared: true };
  }

  /**
   * 一次性手势解锁共享 Web Audio 上下文，已运行后立即跳过，避免重复写入空 buffer。
   * @returns {boolean} 是否已处于解锁态
   */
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

  function resetAudioElement(audio, { reusable = false, borrowed = false } = {}) {
    try {
      audio.onended = null;
      audio.onerror = null;
      if (borrowed) {
        releaseBackgroundAudio?.(audio);
        return;
      }
      audio.pause?.();
      if (typeof audio.removeAttribute === 'function') {
        audio.removeAttribute('src');
        if (reusable) audio.load?.();
      } else {
        audio.src = '';
      }
    } catch (_) {
      // 忽略
    }
  }

  function bindAudioPauseResume(audio) {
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
        if (p && typeof p.catch === 'function') p.catch(() => {});
      } catch (_) {
        // 忽略
      }
    };
  }

  function startAudioElementPlayback(audio, token, title, onReject) {
    try {
      const p = audio.play?.();
      if (p && typeof p.then === 'function') {
        p.then(
          () => {
            if (token === runToken) {
              emitState({ active: true, audioActive: true, paused: false, title, channel: 'audio' });
            }
          },
          err => onReject?.(err),
        );
      } else {
        emitState({ active: true, audioActive: true, paused: false, title, channel: 'audio' });
      }
    } catch (err) {
      onReject?.(err);
    }
  }

  function applyAudioRate(audio, playbackRate) {
    if (Number.isFinite(playbackRate) && playbackRate > 0) {
      audio.defaultPlaybackRate = playbackRate;
      audio.playbackRate = playbackRate;
    }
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

      const finish = () => {
        if (settled) return;
        settled = true;
        activePauseFn = null;
        activeResumeFn = null;
        resetAudioElement(audio, { reusable, borrowed });
        try {
          revokeObjectURL(url);
        } catch (_) {
          // 忽略
        }
        if (activeCleanup === finish) activeCleanup = null;
        resolve();
      };

      activeCleanup = finish;
      bindAudioPauseResume(audio);
      audio.onended = finish;
      audio.onerror = err => {
        console.warn('[tts] Blob 音频播放失败:', err);
        finish();
      };
      audio.loop = false;
      audio.src = url;
      applyAudioRate(audio, playbackRate);
      startAudioElementPlayback(audio, token, title, err => {
        if (!settled) {
          console.warn('[tts] audio.play() 被拒绝:', err);
          finish();
        }
      });
    });
  }

  /**
   * 渐进式 MP3 流式播放（MediaSource Extensions），不缓存整段历史 Blob。
   */
  async function playProgressiveMp3(preloaded, playbackRate, token, title) {
    const { reader, firstChunk, streamDone: initialDone } = preloaded;
    const ms = typeof createMediaSource === 'function' ? createMediaSource() : new window.MediaSource();
    const { audio, reusable } = getOrCreateAudio({ preferBorrowed: false });
    if (!ms || !audio) {
      void reader.cancel().catch(() => {});
      return;
    }

    return new Promise(resolve => {
      let settled = false;
      let streamDone = Boolean(initialDone);
      let endOfStreamCalled = false;
      let playInitiated = false;
      let sourceBuffer = null;
      const appendQueue = firstChunk?.byteLength > 0 ? [firstChunk] : [];
      const msUrl = createObjectURL(ms);

      const finish = () => {
        if (settled) return;
        settled = true;
        activePauseFn = null;
        activeResumeFn = null;
        void reader.cancel().catch(() => {});
        resetAudioElement(audio, { reusable, borrowed: false });
        try {
          revokeObjectURL(msUrl);
        } catch (_) {
          // 忽略
        }
        if (activeCleanup === finish) activeCleanup = null;
        resolve();
      };

      const tryPlay = () => {
        if (settled || playInitiated || token !== runToken) return;
        playInitiated = true;
        startAudioElementPlayback(audio, token, title, () => {
          if (!settled) finish();
        });
      };

      const pump = () => {
        if (settled || !sourceBuffer || sourceBuffer.updating) return;
        if (appendQueue.length > 0) {
          let total = 0;
          for (const c of appendQueue) total += c.byteLength;
          const batch = new Uint8Array(total);
          let off = 0;
          for (const c of appendQueue) {
            batch.set(c, off);
            off += c.byteLength;
          }
          appendQueue.length = 0;
          try {
            sourceBuffer.appendBuffer(batch);
          } catch (_) {
            finish();
          }
          return;
        }
        if (streamDone && !endOfStreamCalled && ms.readyState === 'open') {
          endOfStreamCalled = true;
          try {
            ms.endOfStream();
          } catch (_) {
            // 忽略
          }
          tryPlay();
        }
      };

      activeCleanup = finish;
      bindAudioPauseResume(audio);
      ms.addEventListener(
        'sourceopen',
        () => {
          if (settled) return;
          try {
            sourceBuffer = ms.addSourceBuffer('audio/mpeg');
            sourceBuffer.addEventListener('updateend', () => {
              if (settled) return;
              tryPlay();
              pump();
            });
            sourceBuffer.addEventListener('error', () => finish());
            pump();
          } catch (_) {
            finish();
          }
        },
        { once: true },
      );

      audio.onended = finish;
      audio.onerror = finish;
      audio.loop = false;
      audio.src = msUrl;
      applyAudioRate(audio, playbackRate);

      void (async () => {
        try {
          while (!settled && !streamDone && token === runToken) {
            const { done, value } = await reader.read();
            if (done) break;
            if (value && value.byteLength > 0) {
              appendQueue.push(value);
              pump();
            }
          }
          streamDone = true;
          pump();
        } catch (err) {
          if (err?.name !== 'AbortError') console.warn('[tts] 流式 MP3 播放异常:', err);
          finish();
        }
      })();
    });
  }

  /**
   * 抗卡顿、抗爆破流式 PCM 播放：
   * 120ms 起播预缓冲 + 40ms 合包 + 30ms 余量 + 自适应欠载重缓冲 + 4ms 升余弦边沿微淡化 + 软停淡出。
   */
  async function playProgressivePcm(preloaded, playbackRate, token, title) {
    const {
      reader,
      audioFormat,
      sampleRate,
      numChannels,
      bitsPerSample,
      initialPcm,
      streamDone: initialDone,
    } = preloaded;
    const rate = Number.isFinite(playbackRate) && playbackRate > 0 ? playbackRate : 1;
    const channels = Math.max(1, numChannels);
    const bytesPerSample = Math.max(1, Math.floor(bitsPerSample / 8));
    const frameBytes = Math.max(2, bytesPerSample * channels);
    const fadeFrames = Math.max(1, Math.round((sampleRate * FADE_MS) / 1000));
    const initialBufferFrames = Math.max(1, Math.round((sampleRate * INITIAL_BUFFER_MS) / 1000));
    const coalesceFrames = Math.max(1, Math.round((sampleRate * COALESCE_MS) / 1000));

    let ctx = null;
    let ctxIsShared = false;
    let outputGain = null;
    let leftover = new Uint8Array(0);
    let pendingFloats = [];
    let pendingFrames = 0;
    let totalReceivedFrames = 0;
    let firstChunkAtMs = null;
    let nextStartTime = 0;
    let streamDone = Boolean(initialDone);
    let closed = false;
    let startedAudible = false;
    let isRebuffering = false;
    let needsFadeIn = true;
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

    const teardown = ({ hard = false } = {}) => {
      if (closed) return;
      closed = true;
      activePauseFn = null;
      activeResumeFn = null;
      pendingFloats = [];
      pendingFrames = 0;
      if (typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
        document.removeEventListener('visibilitychange', onVisibilityChange);
      }
      void reader.cancel().catch(() => {});

      // 被打断时若支持 GainNode，先快速淡出 6ms 再停源，消除硬切爆破音
      const activeSources = [...sources];
      sources.clear();
      const canSoftRamp =
        hard &&
        activeSources.length > 0 &&
        outputGain &&
        ctx &&
        typeof outputGain.gain?.linearRampToValueAtTime === 'function';

      const stopNodes = () => {
        for (const src of activeSources) {
          try {
            src.onended = null;
            src.stop();
            src.disconnect();
          } catch (_) {
            // 忽略
          }
        }
        try {
          outputGain?.disconnect?.();
        } catch (_) {
          // 忽略
        }
        outputGain = null;
        if (ctx) {
          const toRelease = ctx;
          const shared = ctxIsShared;
          ctx = null;
          ctxIsShared = false;
          if (!shared && typeof toRelease.close === 'function') {
            void toRelease.close().catch(() => {});
          }
        }
      };

      if (canSoftRamp) {
        try {
          const now = ctx.currentTime;
          outputGain.gain.cancelScheduledValues?.(now);
          outputGain.gain.setValueAtTime(outputGain.gain.value ?? 1, now);
          outputGain.gain.linearRampToValueAtTime(0, now + 0.006);
          setTimeout(stopNodes, 10);
        } catch (_) {
          stopNodes();
        }
      } else {
        stopNodes();
      }

      if (activeCleanup === cleanupHard) activeCleanup = null;
      resolveEnded();
    };

    const cleanupHard = () => teardown({ hard: true });
    activeCleanup = cleanupHard;

    const getRebufferTargetFrames = () => {
      let targetMs = MIN_REBUFFER_MS;
      if (firstChunkAtMs !== null && totalReceivedFrames > 0) {
        const audioSec = totalReceivedFrames / sampleRate;
        const elapsedSec = Math.max(0.05, (Date.now() - firstChunkAtMs) / 1000);
        const rtf = elapsedSec / audioSec;
        if (rtf > 0.9) {
          targetMs = Math.min(MAX_REBUFFER_MS, Math.round(MIN_REBUFFER_MS * (1 + (rtf - 0.85) * 2.5)));
        }
      }
      return Math.max(1, Math.round((sampleRate * targetMs) / 1000));
    };

    const ensureCtx = () => {
      if (ctx) return true;
      const handle = acquireAudioContext(sampleRate);
      if (!handle?.ctx) return false;
      ctx = handle.ctx;
      ctxIsShared = handle.shared;
      if (typeof ctx.createGain === 'function') {
        outputGain = ctx.createGain();
        outputGain.connect(ctx.destination);
      }
      activePauseFn = () => {
        if (ctx && typeof ctx.suspend === 'function') void ctx.suspend().catch(() => {});
      };
      activeResumeFn = () => {
        if (ctx && typeof ctx.resume === 'function') void ctx.resume().catch(() => {});
      };
      return true;
    };

    const flushPending = isFinal => {
      if (closed || token !== runToken || pendingFloats.length === 0) return;
      if (!ensureCtx()) return;

      if (
        (ctx.state === 'suspended' || ctx.state === 'interrupted') &&
        !paused &&
        typeof ctx.resume === 'function'
      ) {
        void ctx.resume().catch(() => {});
      }

      const merged = concatFloat32(pendingFloats);
      const totalFrames = Math.floor(merged.length / channels);
      if (totalFrames <= 0) {
        pendingFloats = [];
        pendingFrames = 0;
        return;
      }

      // 非末尾 flush 保留最后 4ms（fadeFrames）作为尾缓冲，保证流尾必经 4ms 微淡出归零
      let samples = merged;
      let frameCount = totalFrames;
      if (!isFinal) {
        if (totalFrames <= fadeFrames) return;
        const emitFrames = totalFrames - fadeFrames;
        const splitIdx = emitFrames * channels;
        samples = merged.slice(0, splitIdx);
        const tailSlice = merged.slice(splitIdx);
        pendingFloats = [tailSlice];
        pendingFrames = fadeFrames;
        frameCount = emitFrames;
      } else {
        pendingFloats = [];
        pendingFrames = 0;
      }

      const now = ctx.currentTime;
      const hasGap = nextStartTime <= now;
      const useLead = !startedAudible || isRebuffering || hasGap;
      const startAt = Math.max(useLead ? now + SCHEDULE_LEAD_SEC : now, nextStartTime);
      const doFadeIn = needsFadeIn || !startedAudible || isRebuffering || hasGap;
      isRebuffering = false;
      needsFadeIn = false;

      if (doFadeIn || isFinal) {
        applyEdgeFade(samples, channels, fadeFrames, { fadeIn: doFadeIn, fadeOut: isFinal });
      }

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
      src.connect(outputGain || ctx.destination);

      nextStartTime = startAt + buffer.duration / rate;
      sources.add(src);
      src.onended = () => {
        sources.delete(src);
        if (streamDone && sources.size === 0 && pendingFrames === 0) {
          teardown({ hard: false });
        }
      };
      src.start(startAt);

      if (!startedAudible) {
        startedAudible = true;
        emitState({ active: true, audioActive: true, paused: false, title, channel: 'webaudio' });
      }
    };

    const pushPcmBytes = rawPcm => {
      if (closed || token !== runToken || !rawPcm || rawPcm.byteLength === 0) return;

      const combined = concatBytes(leftover, rawPcm);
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

      const frames = Math.floor(samples.length / channels);
      if (firstChunkAtMs === null) firstChunkAtMs = Date.now();
      totalReceivedFrames += frames;
      pendingFloats.push(samples);
      pendingFrames += frames;

      if (!startedAudible) {
        if (pendingFrames >= initialBufferFrames) flushPending(false);
        return;
      }

      if (!isRebuffering && ctx && nextStartTime > 0 && ctx.currentTime >= nextStartTime) {
        isRebuffering = true;
        needsFadeIn = true;
      }
      if (isRebuffering) {
        if (pendingFrames >= getRebufferTargetFrames()) flushPending(false);
        return;
      }

      const bufferedAheadSec = ctx ? nextStartTime - ctx.currentTime : 0;
      if (pendingFrames >= coalesceFrames || bufferedAheadSec <= LOW_WATER_SEC) {
        flushPending(false);
      }
    };

    try {
      if (initialPcm?.byteLength > 0) {
        pushPcmBytes(initialPcm);
      }
      while (!closed && !streamDone && token === runToken) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value && value.byteLength > 0) pushPcmBytes(value);
      }

      streamDone = true;
      flushPending(true);
      if (sources.size === 0) {
        teardown({ hard: false });
      } else {
        await endedPromise;
      }
    } catch (err) {
      if (err?.name !== 'AbortError') {
        console.warn('[tts] 流式 WAV 播放异常:', err);
      }
      teardown({ hard: false });
    }
  }

  /**
   * 预加载一条语音直到具备立即发声条件，用于插队模式零真空期原子切换。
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
    const hasReader = Boolean(response.body && typeof response.body.getReader === 'function');

    // 1. WAV / PCM 实时流式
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

    // 2. MP3 MSE 渐进流式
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

    // 3. <audio> Blob 兜底（含 iOS 后台借用通道、OGG/FLAC 及非流式模式）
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
    if (prepared.kind === 'pcm_stream') {
      await playProgressivePcm(prepared.preloaded, job.playbackRate, token, job.title);
    } else if (prepared.kind === 'mp3_stream') {
      await playProgressiveMp3(prepared.preloaded, job.playbackRate, token, job.title);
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
