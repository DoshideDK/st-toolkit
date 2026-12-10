/**
 * 多角色 Custom Mode 顺序音频播放队列（零全局污染，支持随时中断）。
 */

export function createCustomTtsPlayer({ createAudio = () => new Audio() } = {}) {
  let queue = [];
  let activeAudio = null;
  let playing = false;
  let runToken = 0;

  function detachAudio(audio) {
    if (!audio) return;
    try {
      audio.onended = null;
      audio.onerror = null;
      audio.pause?.();
      audio.src = '';
    } catch (_) {
      // 忽略清理异常
    }
  }

  function stop() {
    runToken++;
    queue = [];
    playing = false;
    detachAudio(activeAudio);
    activeAudio = null;
  }

  function playNext(token) {
    if (token !== runToken) return;
    if (queue.length === 0) {
      playing = false;
      activeAudio = null;
      return;
    }

    const job = queue.shift();
    let url = '';
    try {
      url = job.buildUrl(job.segment);
    } catch (err) {
      console.error('[custom-tts] 构建音频 URL 失败:', err);
      playNext(token);
      return;
    }

    if (!url) {
      playNext(token);
      return;
    }

    const audio = createAudio();
    activeAudio = audio;
    playing = true;

    const advance = () => {
      if (token !== runToken) return;
      if (activeAudio === audio) {
        activeAudio = null;
      }
      playNext(token);
    };

    audio.onended = advance;
    audio.onerror = err => {
      console.warn('[custom-tts] 音频播放失败，跳过当前片段:', err);
      advance();
    };

    if (Number.isFinite(job.playbackRate) && job.playbackRate > 0) {
      audio.playbackRate = job.playbackRate;
    }
    audio.src = url;

    try {
      const playPromise = audio.play?.();
      if (playPromise && typeof playPromise.catch === 'function') {
        playPromise.catch(err => {
          console.warn('[custom-tts] audio.play() 被拒绝:', err);
          advance();
        });
      }
    } catch (err) {
      console.warn('[custom-tts] audio.play() 异常:', err);
      advance();
    }
  }

  function enqueue(segments, { buildUrl, playbackRate = 1, interrupt = false } = {}) {
    if (!Array.isArray(segments) || segments.length === 0) return false;
    if (interrupt) {
      stop();
    }
    const token = runToken;
    for (const segment of segments) {
      queue.push({ segment, buildUrl, playbackRate });
    }
    if (!playing) {
      playNext(token);
    }
    return true;
  }

  return {
    enqueue,
    stop,
    isPlaying: () => playing,
    getQueueLength: () => queue.length,
  };
}
