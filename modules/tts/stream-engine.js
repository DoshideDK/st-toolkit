/**
 * TTS 音频执行引擎：
 * - Blob `<audio>` 播放，支持借用后台保活通道
 * - MP3 MediaSource Extensions 渐进式流式播放
 * - WAV / PCM 流式播放：优先 AudioWorklet 音频线程欠载归零，自动降级 BufferSource 调度
 */

import {
  COALESCE_MS,
  FADE_MS,
  INITIAL_BUFFER_MS,
  LOW_WATER_SEC,
  MAX_REBUFFER_MS,
  MIN_REBUFFER_MS,
  SCHEDULE_LEAD_SEC,
  WORKLET_PROCESSOR_NAME,
  applyEdgeFade,
  canUsePcmWorklet,
  concatBytes,
  concatFloat32,
  ensurePcmWorkletModule,
  float32BytesToFloat32,
  int16BytesToFloat32,
} from './audio-pcm.js';

function applyAudioRate(audio, playbackRate) {
  if (Number.isFinite(playbackRate) && playbackRate > 0) {
    audio.defaultPlaybackRate = playbackRate;
    audio.playbackRate = playbackRate;
  }
}

function resetAudioElement(audio, { reusable = false, borrowed = false, releaseBackgroundAudio = null } = {}) {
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

function createAudioPauseResume(audio) {
  return {
    pause: () => {
      try {
        audio.pause?.();
      } catch (_) {
        // 忽略
      }
    },
    resume: () => {
      try {
        const p = audio.play?.();
        if (p && typeof p.catch === 'function') p.catch(() => {});
      } catch (_) {
        // 忽略
      }
    },
  };
}

function startAudioElementPlayback(audio, isCurrentToken, onAudible, onReject) {
  try {
    const p = audio.play?.();
    if (p && typeof p.then === 'function') {
      p.then(
        () => {
          if (isCurrentToken()) onAudible();
        },
        err => onReject?.(err),
      );
    } else {
      onAudible();
    }
  } catch (err) {
    onReject?.(err);
  }
}

export function playBlobAudio(blob, { playbackRate, title, env }) {
  return new Promise(resolve => {
    if (!env.isCurrentToken() || !blob || blob.size === 0) {
      resolve();
      return;
    }

    const url = env.createObjectURL(blob);
    const { audio, reusable, borrowed } = env.getOrCreateAudio({ preferBorrowed: true });
    let settled = false;

    const finish = () => {
      if (settled) return;
      settled = true;
      env.clearControls(finish);
      resetAudioElement(audio, {
        reusable,
        borrowed,
        releaseBackgroundAudio: env.releaseBackgroundAudio,
      });
      try {
        env.revokeObjectURL(url);
      } catch (_) {
        // 忽略
      }
      resolve();
    };

    const { pause, resume } = createAudioPauseResume(audio);
    env.setControls({ cleanup: finish, pause, resume });
    audio.onended = finish;
    audio.onerror = err => {
      console.warn('[tts] Blob 音频播放失败:', err);
      finish();
    };
    audio.loop = false;
    audio.src = url;
    applyAudioRate(audio, playbackRate);
    startAudioElementPlayback(
      audio,
      env.isCurrentToken,
      () => env.emitState({ active: true, audioActive: true, paused: false, title, channel: 'audio' }),
      err => {
        if (!settled) {
          console.warn('[tts] audio.play() 被拒绝:', err);
          finish();
        }
      },
    );
  });
}

export async function playProgressiveMp3(preloaded, { playbackRate, title, env }) {
  const { reader, firstChunk, streamDone: initialDone } = preloaded;
  const ms = env.createMediaSource();
  const { audio, reusable } = env.getOrCreateAudio({ preferBorrowed: false });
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
    const msUrl = env.createObjectURL(ms);

    const finish = () => {
      if (settled) return;
      settled = true;
      env.clearControls(finish);
      void reader.cancel().catch(() => {});
      resetAudioElement(audio, { reusable, borrowed: false });
      try {
        env.revokeObjectURL(msUrl);
      } catch (_) {
        // 忽略
      }
      resolve();
    };

    const tryPlay = () => {
      if (settled || playInitiated || !env.isCurrentToken()) return;
      playInitiated = true;
      startAudioElementPlayback(
        audio,
        env.isCurrentToken,
        () => env.emitState({ active: true, audioActive: true, paused: false, title, channel: 'audio' }),
        () => {
          if (!settled) finish();
        },
      );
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

    const { pause, resume } = createAudioPauseResume(audio);
    env.setControls({ cleanup: finish, pause, resume });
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
        while (!settled && !streamDone && env.isCurrentToken()) {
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
 * 流式 WAV / PCM 播放：
 * - 优先使用 AudioWorklet 连续流式输出，音频线程在欠载与流尾自动执行 4ms 升余弦归零，消除句尾弹响；
 * - 倍速非 1、采样率不匹配或受限环境自动降级为 BufferSource 调度；
 * - 非末尾 flush 不再截留尾音，完整保留后端每段 3ms 淡出归零。
 */
export async function playProgressivePcm(preloaded, { playbackRate, title, env }) {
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
  let playbackMode = 'scheduled';
  let workletNode = null;
  let workletEndSent = false;
  let pendingWorkletSamples = [];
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
  let underrunCount = 0;
  let needsFadeIn = true;
  const sources = new Set();

  let resolveEnded;
  const endedPromise = new Promise(r => {
    resolveEnded = r;
  });

  const resumeContextIfNeeded = () => {
    if (
      !closed &&
      ctx &&
      (ctx.state === 'suspended' || ctx.state === 'interrupted') &&
      !env.isPaused() &&
      typeof ctx.resume === 'function'
    ) {
      void ctx.resume().catch(() => {});
    }
  };

  const onVisibilityChange = () => resumeContextIfNeeded();
  if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
    document.addEventListener('visibilitychange', onVisibilityChange);
  }

  const teardown = ({ hard = false } = {}) => {
    if (closed) return;
    closed = true;
    env.clearControls(cleanupHard);
    pendingFloats = [];
    pendingFrames = 0;
    pendingWorkletSamples = [];
    if (typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
      document.removeEventListener('visibilitychange', onVisibilityChange);
    }
    void reader.cancel().catch(() => {});

    const activeSources = [...sources];
    sources.clear();
    const activeWorklet = workletNode;
    workletNode = null;
    const hasAudibleNode = activeSources.length > 0 || Boolean(activeWorklet);
    const canSoftRamp =
      hard &&
      hasAudibleNode &&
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
      if (activeWorklet) {
        try {
          activeWorklet.port.onmessage = null;
          activeWorklet.port.postMessage({ type: 'clear' });
          activeWorklet.disconnect();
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

    resolveEnded();
  };

  const cleanupHard = () => teardown({ hard: true });

  const markAudible = () => {
    if (!startedAudible && !closed && env.isCurrentToken()) {
      startedAudible = true;
      env.emitState({ active: true, audioActive: true, paused: false, title, channel: 'webaudio' });
    }
  };

  const getRebufferTargetFrames = () => {
    let targetMs = MIN_REBUFFER_MS;
    if (firstChunkAtMs !== null && totalReceivedFrames > 0) {
      const audioSec = totalReceivedFrames / sampleRate;
      const elapsedSec = Math.max(0.05, (Date.now() - firstChunkAtMs) / 1000);
      const rtf = elapsedSec / audioSec;
      const rtfScale = rtf > 1 ? 1 + (rtf - 1) * 0.35 : 1;
      const streakScale = 1 + Math.min(3, Math.max(0, underrunCount - 1)) * 0.2;
      targetMs = Math.max(MIN_REBUFFER_MS, Math.min(MAX_REBUFFER_MS, MIN_REBUFFER_MS * rtfScale * streakScale));
    }
    return Math.max(1, Math.round((sampleRate * targetMs) / 1000));
  };

  const scheduleBufferSamples = (samples, { fadeIn, fadeOut, useLead }) => {
    if (closed || !ctx || samples.length === 0) return;
    const frameCount = Math.floor(samples.length / channels);
    if (frameCount <= 0) return;

    const now = ctx.currentTime;
    const hasGap = nextStartTime <= now;
    const startAt = Math.max(useLead || hasGap ? now + SCHEDULE_LEAD_SEC : now, nextStartTime);
    const doFadeIn = fadeIn || hasGap;
    if (doFadeIn || fadeOut) {
      applyEdgeFade(samples, channels, fadeFrames, { fadeIn: doFadeIn, fadeOut });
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
    markAudible();
  };

  const pushToWorklet = (samples, { fadeIn, fadeOut }) => {
    if (closed || !ctx || samples.length === 0) return;
    if (fadeIn || fadeOut) {
      applyEdgeFade(samples, channels, fadeFrames, { fadeIn, fadeOut });
    }
    if (workletNode) {
      workletNode.port.postMessage({ type: 'push', samples }, [samples.buffer]);
      markAudible();
    } else {
      pendingWorkletSamples.push(samples);
    }
  };

  const sendWorkletEnd = () => {
    if (workletNode && !workletEndSent && !closed) {
      workletEndSent = true;
      workletNode.port.postMessage({ type: 'end' });
    }
  };

  const ensureCtx = () => {
    if (ctx) return true;
    const handle = env.acquireAudioContext(sampleRate);
    if (!handle?.ctx) return false;
    ctx = handle.ctx;
    ctxIsShared = handle.shared;
    if (typeof ctx.createGain === 'function') {
      outputGain = ctx.createGain();
      outputGain.connect(ctx.destination);
    }
    env.setControls({
      cleanup: cleanupHard,
      pause: () => {
        if (ctx && typeof ctx.suspend === 'function') void ctx.suspend().catch(() => {});
      },
      resume: () => {
        if (ctx && typeof ctx.resume === 'function') void ctx.resume().catch(() => {});
      },
    });

    if (canUsePcmWorklet(ctx, sampleRate, rate)) {
      playbackMode = 'worklet';
      const targetCtx = ctx;
      void ensurePcmWorkletModule(targetCtx)
        .then(() => {
          if (closed || ctx !== targetCtx) return;
          const node = new AudioWorkletNode(targetCtx, WORKLET_PROCESSOR_NAME, {
            numberOfInputs: 0,
            numberOfOutputs: 1,
            outputChannelCount: [channels],
          });
          node.port.onmessage = event => {
            if (event.data?.type === 'ended') {
              teardown({ hard: false });
            } else if (event.data?.type === 'underrun' && !streamDone && !closed) {
              underrunCount += 1;
              isRebuffering = true;
              needsFadeIn = true;
            }
          };
          node.connect(outputGain || targetCtx.destination);
          node.port.postMessage({ type: 'config', channels, fadeFrames });
          workletNode = node;

          const buffered = pendingWorkletSamples;
          pendingWorkletSamples = [];
          for (const samples of buffered) {
            node.port.postMessage({ type: 'push', samples }, [samples.buffer]);
          }
          if (buffered.length > 0) markAudible();
          if (streamDone) {
            flushPending(true);
            sendWorkletEnd();
          }
        })
        .catch(() => {
          if (closed || ctx !== targetCtx) return;
          playbackMode = 'scheduled';
          const fallback = pendingWorkletSamples;
          pendingWorkletSamples = [];
          for (const samples of fallback) {
            scheduleBufferSamples(samples, { fadeIn: needsFadeIn, fadeOut: false, useLead: true });
            needsFadeIn = false;
          }
          if (streamDone) {
            flushPending(true);
            if (sources.size === 0) teardown({ hard: false });
          }
        });
    } else {
      playbackMode = 'scheduled';
    }
    return true;
  };

  const flushPending = isFinal => {
    if (closed || !env.isCurrentToken() || pendingFloats.length === 0) return;
    if (!ensureCtx()) return;
    resumeContextIfNeeded();

    const merged = concatFloat32(pendingFloats);
    pendingFloats = [];
    pendingFrames = 0;
    if (Math.floor(merged.length / channels) <= 0) return;

    const doFadeIn = needsFadeIn || !startedAudible || isRebuffering;
    const useLead = !startedAudible || isRebuffering;
    isRebuffering = false;
    needsFadeIn = false;

    if (playbackMode === 'worklet') {
      pushToWorklet(merged, { fadeIn: doFadeIn, fadeOut: isFinal });
    } else {
      scheduleBufferSamples(merged, { fadeIn: doFadeIn, fadeOut: isFinal, useLead });
    }
  };

  const pushPcmBytes = rawPcm => {
    if (closed || !env.isCurrentToken() || !rawPcm || rawPcm.byteLength === 0) return;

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

    if (!startedAudible && pendingWorkletSamples.length === 0) {
      if (pendingFrames >= initialBufferFrames) flushPending(false);
      return;
    }

    if (
      playbackMode === 'scheduled' &&
      !isRebuffering &&
      ctx &&
      nextStartTime > 0 &&
      ctx.currentTime >= nextStartTime
    ) {
      underrunCount += 1;
      isRebuffering = true;
      needsFadeIn = true;
    }
    if (isRebuffering) {
      if (pendingFrames >= getRebufferTargetFrames()) flushPending(false);
      return;
    }

    if (playbackMode === 'worklet') {
      flushPending(false);
      return;
    }

    const bufferedAheadSec = ctx ? nextStartTime - ctx.currentTime : 0;
    if (pendingFrames >= coalesceFrames || bufferedAheadSec <= LOW_WATER_SEC) {
      flushPending(false);
    }
  };

  env.setControls({ cleanup: cleanupHard, pause: null, resume: null });

  try {
    if (initialPcm?.byteLength > 0) {
      pushPcmBytes(initialPcm);
    }
    while (!closed && !streamDone && env.isCurrentToken()) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value && value.byteLength > 0) pushPcmBytes(value);
    }

    streamDone = true;
    flushPending(true);

    if (playbackMode === 'worklet') {
      if (workletNode) {
        if (!startedAudible && pendingWorkletSamples.length === 0) {
          teardown({ hard: false });
        } else {
          sendWorkletEnd();
          await endedPromise;
        }
      } else if (pendingWorkletSamples.length === 0 && sources.size === 0) {
        teardown({ hard: false });
      } else {
        await endedPromise;
      }
    } else if (sources.size === 0) {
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
