/**
 * 内存合成 WAV 音频工具（静音保活音轨 + 轻柔双音完成提示音）。
 */

function writeAscii(view, offset, str) {
  for (let i = 0; i < str.length; i++) {
    view.setUint8(offset + i, str.charCodeAt(i));
  }
}

function arrayBufferToWavDataUrl(buffer) {
  const bytes = new Uint8Array(buffer);
  const chunkSize = 0x4000;
  let binary = '';
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunkSize));
  }
  return `data:audio/wav;base64,${btoa(binary)}`;
}

/**
 * 构造 8kHz / 8-bit 单声道纯静音 WAV Data URL（中值 0x80 避免起停爆音）。
 */
export function createSilenceWavUrl(durationSec = 15) {
  const sampleRate = 8000;
  const numSamples = sampleRate * durationSec;
  const buffer = new ArrayBuffer(44 + numSamples);
  const view = new DataView(buffer);

  writeAscii(view, 0, 'RIFF');
  view.setUint32(4, 36 + numSamples, true);
  writeAscii(view, 8, 'WAVE');
  writeAscii(view, 12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate, true);
  view.setUint16(32, 1, true);
  view.setUint16(34, 8, true);
  writeAscii(view, 36, 'data');
  view.setUint32(40, numSamples, true);

  new Uint8Array(buffer, 44).fill(0x80);
  return arrayBufferToWavDataUrl(buffer);
}

/**
 * 构造 22.05kHz / 16-bit 轻柔双音提示音 WAV Data URL（A5 -> D6）。
 */
export function createChimeWavUrl() {
  const sampleRate = 22050;
  const durationSec = 0.55;
  const numSamples = Math.floor(sampleRate * durationSec);
  const dataSize = numSamples * 2;
  const buffer = new ArrayBuffer(44 + dataSize);
  const view = new DataView(buffer);

  writeAscii(view, 0, 'RIFF');
  view.setUint32(4, 36 + dataSize, true);
  writeAscii(view, 8, 'WAVE');
  writeAscii(view, 12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeAscii(view, 36, 'data');
  view.setUint32(40, dataSize, true);

  const notes = [
    { start: 0.0, end: 0.28, freq: 880.0, gain: 0.22 },
    { start: 0.15, end: 0.52, freq: 1174.66, gain: 0.24 },
  ];

  for (let i = 0; i < numSamples; i++) {
    const t = i / sampleRate;
    let sample = 0;
    for (const note of notes) {
      if (t >= note.start && t <= note.end) {
        const dt = t - note.start;
        const dur = note.end - note.start;
        const attack = Math.min(1, dt / 0.008);
        const decay = Math.exp((-5.5 * dt) / dur);
        sample += Math.sin(2 * Math.PI * note.freq * dt) * note.gain * attack * decay;
      }
    }
    const clamped = Math.max(-1, Math.min(1, sample));
    view.setInt16(44 + i * 2, Math.round(clamped * 32767), true);
  }

  return arrayBufferToWavDataUrl(buffer);
}

export function createHiddenAudio(src, loop) {
  const audio = document.createElement('audio');
  audio.src = src;
  audio.loop = loop;
  audio.preload = 'auto';
  audio.setAttribute('playsinline', '');
  audio.setAttribute('webkit-playsinline', '');
  audio.style.display = 'none';
  document.body.appendChild(audio);
  return audio;
}
