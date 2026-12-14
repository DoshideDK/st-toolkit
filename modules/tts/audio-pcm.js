/**
 * TTS 流式音频底层工具与 AudioWorklet 处理器源码：
 * - WAV 头解析与流式占位长度修补
 * - PCM Int16/Float32 解码与升余弦边沿微淡化
 * - AudioWorklet PCM 连续流式处理器（音频线程欠载与流尾 4ms 平滑归零，消除句尾弹响）
 */

export const DEFAULT_SAMPLE_RATE = 24000;
export const DEFAULT_NUM_CHANNELS = 1;
export const DEFAULT_BITS_PER_SAMPLE = 16;
export const DEFAULT_AUDIO_FORMAT = 1;
export const MAX_HEADER_PROBE_BYTES = 4096;
const WAV_UNKNOWN_SIZE = 0xffffffff;

export const INITIAL_BUFFER_MS = 120;
export const COALESCE_MS = 40;
export const LOW_WATER_SEC = 0.08;
export const MIN_REBUFFER_MS = 400;
export const MAX_REBUFFER_MS = 1500;
export const SCHEDULE_LEAD_SEC = 0.03;
export const FADE_MS = 4;

export const WORKLET_PROCESSOR_NAME = 'stk-pcm-stream-processor';

export const WORKLET_PROCESSOR_SOURCE = `
class StkPcmStreamProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.queue = [];
    this.readIndex = 0;
    this.channels = 1;
    this.ended = false;
    this.hasPlayed = false;
    this.inUnderrun = false;
    this.endDecayArmed = false;
    this.fadeFrames = Math.max(16, Math.round((typeof sampleRate === 'number' ? sampleRate : 48000) * 0.004));
    this.lastSamples = new Float32Array(8);
    this.decayStart = new Float32Array(8);
    this.decayRemaining = 0;
    this.decayTotal = 0;
    this.port.onmessage = ({ data }) => {
      if (!data) return;
      if (data.type === 'clear') {
        this.queue = [];
        this.readIndex = 0;
        this.ended = false;
        this.hasPlayed = false;
        this.inUnderrun = false;
        this.endDecayArmed = false;
        this.decayRemaining = 0;
        this.decayTotal = 0;
        this.lastSamples.fill(0);
      } else if (data.type === 'config') {
        if (data.channels) this.channels = data.channels;
        if (data.fadeFrames > 0) this.fadeFrames = data.fadeFrames;
      } else if (data.type === 'end') {
        this.ended = true;
      } else if (data.type === 'push' && data.samples) {
        this.queue.push(data.samples);
        this.inUnderrun = false;
        this.endDecayArmed = false;
        this.decayRemaining = 0;
      }
    };
  }

  _armDecay(numOut) {
    let peak = 0;
    const limit = Math.min(numOut, this.lastSamples.length);
    for (let ch = 0; ch < limit; ch += 1) {
      this.decayStart[ch] = this.lastSamples[ch];
      peak = Math.max(peak, Math.abs(this.lastSamples[ch]));
    }
    this.decayTotal = peak > 1e-5 ? this.fadeFrames : 0;
    this.decayRemaining = this.decayTotal;
  }

  _renderDecay(output, numOut, frameCount, frameIdx) {
    const steps = Math.min(frameCount - frameIdx, this.decayRemaining);
    for (let i = 0; i < steps; i += 1) {
      const gain = 0.5 * (1 - Math.cos((Math.PI * (this.decayRemaining - 1 - i)) / this.decayTotal));
      for (let ch = 0; ch < numOut; ch += 1) {
        const val = (ch < this.decayStart.length ? this.decayStart[ch] : 0) * gain;
        output[ch][frameIdx + i] = val;
        if (ch < this.lastSamples.length) this.lastSamples[ch] = val;
      }
    }
    this.decayRemaining -= steps;
    return frameIdx + steps;
  }

  process(_inputs, outputs) {
    const output = outputs[0];
    if (!output || output.length === 0) return !this.ended;
    const numOut = output.length;
    const frameCount = output[0].length;
    const srcCh = Math.max(1, this.channels);
    const fillZero = from => {
      for (let ch = 0; ch < numOut; ch += 1) {
        output[ch].fill(0, from);
        if (ch < this.lastSamples.length) this.lastSamples[ch] = 0;
      }
    };

    let frameIdx = 0;
    while (frameIdx < frameCount) {
      if (this.queue.length === 0) {
        if (this.ended) {
          if (this.hasPlayed && !this.endDecayArmed) {
            this.endDecayArmed = true;
            if (this.decayRemaining <= 0) this._armDecay(numOut);
          }
          if (this.decayRemaining > 0 && this.decayTotal > 0) {
            frameIdx = this._renderDecay(output, numOut, frameCount, frameIdx);
            if (this.decayRemaining > 0) break;
          }
          fillZero(frameIdx);
          this.port.postMessage({ type: 'ended' });
          return false;
        }
        if (this.hasPlayed && !this.inUnderrun) {
          this.inUnderrun = true;
          this._armDecay(numOut);
          this.port.postMessage({ type: 'underrun' });
        }
        if (this.decayRemaining > 0 && this.decayTotal > 0) {
          frameIdx = this._renderDecay(output, numOut, frameCount, frameIdx);
          if (frameIdx < frameCount) fillZero(frameIdx);
        } else {
          fillZero(frameIdx);
        }
        break;
      }

      const current = this.queue[0];
      const avail = Math.floor((current.length - this.readIndex) / srcCh);
      if (avail <= 0) {
        this.queue.shift();
        this.readIndex = 0;
        continue;
      }
      this.hasPlayed = true;
      const copy = Math.min(frameCount - frameIdx, avail);
      for (let i = 0; i < copy; i += 1) {
        const base = this.readIndex + i * srcCh;
        for (let ch = 0; ch < numOut; ch += 1) {
          const val = current[base + (ch < srcCh ? ch : 0)];
          output[ch][frameIdx + i] = val;
          if (ch < this.lastSamples.length) this.lastSamples[ch] = val;
        }
      }
      this.readIndex += copy * srcCh;
      frameIdx += copy;
      if (this.readIndex >= current.length) {
        this.queue.shift();
        this.readIndex = 0;
      }
    }
    return true;
  }
}
registerProcessor('${WORKLET_PROCESSOR_NAME}', StkPcmStreamProcessor);
`;

const workletModuleCache = new WeakMap();

export function readAscii(bytes, offset, length) {
  let out = '';
  for (let i = 0; i < length; i++) {
    out += String.fromCharCode(bytes[offset + i]);
  }
  return out;
}

export function concatBytes(a, b) {
  if (!a || a.byteLength === 0) return b;
  if (!b || b.byteLength === 0) return a;
  const merged = new Uint8Array(a.byteLength + b.byteLength);
  merged.set(a, 0);
  merged.set(b, a.byteLength);
  return merged;
}

export function concatFloat32(chunks) {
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

export function applyEdgeFade(samples, channels, fadeFrames, { fadeIn = false, fadeOut = false } = {}) {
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

export function isPageInBackground() {
  if (typeof document === 'undefined') return false;
  return document.hidden === true || document.visibilityState === 'hidden';
}

export function isPcmStreamContentType(contentType) {
  const ct = String(contentType || '').toLowerCase().split(';')[0].trim();
  return (
    ct === 'audio/wav' ||
    ct === 'audio/x-wav' ||
    ct === 'audio/wave' ||
    ct === 'audio/pcm' ||
    ct === 'audio/l16'
  );
}

export function isWavContentType(contentType) {
  const ct = String(contentType || '').toLowerCase().split(';')[0].trim();
  return ct === 'audio/wav' || ct === 'audio/x-wav' || ct === 'audio/wave';
}

export function isMpegContentType(contentType) {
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

export function canUsePcmWorklet(ctx, sampleRate, playbackRate) {
  return Boolean(
    ctx &&
      playbackRate === 1 &&
      typeof ctx.sampleRate === 'number' &&
      Math.abs(ctx.sampleRate - sampleRate) <= 1 &&
      typeof AudioWorkletNode !== 'undefined' &&
      typeof ctx.audioWorklet?.addModule === 'function' &&
      typeof URL !== 'undefined' &&
      typeof URL.createObjectURL === 'function',
  );
}

export function ensurePcmWorkletModule(ctx) {
  let pending = workletModuleCache.get(ctx);
  if (pending) return pending;
  pending = (async () => {
    const url = URL.createObjectURL(
      new Blob([WORKLET_PROCESSOR_SOURCE], { type: 'application/javascript' }),
    );
    try {
      await ctx.audioWorklet.addModule(url);
    } finally {
      if (typeof URL.revokeObjectURL === 'function') URL.revokeObjectURL(url);
    }
  })().catch(err => {
    workletModuleCache.delete(ctx);
    throw err;
  });
  workletModuleCache.set(ctx, pending);
  return pending;
}

/**
 * 解析 RIFF/WAVE 文件头直至 `data` 块起点。未收齐头部时返回 null。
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

export function float32BytesToFloat32(bytes) {
  const count = Math.floor(bytes.byteLength / 4);
  const out = new Float32Array(count);
  const view = new DataView(bytes.buffer, bytes.byteOffset, count * 4);
  for (let i = 0; i < count; i++) {
    out[i] = view.getFloat32(i * 4, true);
  }
  return out;
}

/**
 * 修补流式 WAV 头部中的占位长度，避免 Safari / AVFoundation `<audio>` 拒绝解码。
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

export async function normalizePlayableBlob(blob, contentType) {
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

/**
 * 读取 WAV / PCM 流头并攒够起播预缓冲或到达流尾。
 */
export async function readPcmStreamStart(reader, signal, contentType, initialBufferMs = INITIAL_BUFFER_MS) {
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
