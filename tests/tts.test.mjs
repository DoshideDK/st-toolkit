import test from 'node:test';
import assert from 'node:assert/strict';

import {
  DEFAULT_GATEWAY_SETTINGS,
  STANDARD_QUOTE_PAIRS,
  TTS_GATEWAY_PROVIDER_NAME,
  buildAuthHeaders,
  buildListeningPayload,
  buildRoleVoicesMap,
  buildSpeechIrPayload,
  cleanStMessageText,
  fetchGatewayBackends,
  fetchGatewayVoices,
  fetchListeningPresets,
  filterVoicesByQuery,
} from '../modules/tts/gateway-client.js';
import { createGatewayTtsProviderClass } from '../modules/tts/gateway-provider.js';
import {
  WORKLET_PROCESSOR_SOURCE,
  applyEdgeFade,
} from '../modules/tts/audio-pcm.js';
import {
  createGatewayPlayer,
  int16BytesToFloat32,
  parseWavHeader,
  patchWavHeader,
} from '../modules/tts/player.js';
import { st } from '../core/st-bridge.js';
import { bus } from '../core/bus.js';
import {
  acquireKeepAlive,
  acquireKeepAliveAudioElement,
  getActiveKeepAliveCount,
  hasActiveKeepAliveAudio,
  releaseKeepAlive,
  releaseKeepAliveAudioElement,
  shouldSuppressKeepAliveNotify,
} from '../shared/keep-alive.js';
import iosKeepAliveModule from '../modules/ios-keep-alive/index.js';
import ttsModule, {
  getChatPresetId,
  handleNarrateButtonClickCapture,
  resolveEffectivePresetId,
  resolveInterrupt,
  setChatPresetId,
} from '../modules/tts/index.js';

function makeWavBytes(samples, sampleRate = 24000, channels = 1) {
  const dataSize = samples.length * 2;
  const buf = new ArrayBuffer(44 + dataSize);
  const view = new DataView(buf);
  const writeStr = (off, str) => {
    for (let i = 0; i < str.length; i++) view.setUint8(off + i, str.charCodeAt(i));
  };
  writeStr(0, 'RIFF');
  view.setUint32(4, 36 + dataSize, true);
  writeStr(8, 'WAVE');
  writeStr(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, channels, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * channels * 2, true);
  view.setUint16(32, channels * 2, true);
  view.setUint16(34, 16, true);
  writeStr(36, 'data');
  view.setUint32(40, dataSize, true);
  for (let i = 0; i < samples.length; i++) {
    view.setInt16(44 + i * 2, samples[i], true);
  }
  return new Uint8Array(buf);
}

test('cleanStMessageText：剥离思考块、details 块与 HTML 标签并保留换行', () => {
  const raw =
    '<think>内部推理过程</think>\n<details><summary>状态</summary>HP 100</details>张三笑道：<br>“你好！”<span class="fx">世界</span>';
  assert.equal(cleanStMessageText(raw), '张三笑道：\n“你好！”世界');
  assert.equal(cleanStMessageText(''), '');
});

test('SpeechIR 与 Listening 请求体及鉴权头构造正确', () => {
  assert.equal(TTS_GATEWAY_PROVIDER_NAME, 'TTS Gateway');
  assert.deepEqual(buildAuthHeaders('secret-123', { Accept: 'audio/*' }), {
    Accept: 'audio/*',
    Authorization: 'Bearer secret-123',
  });
  assert.deepEqual(buildAuthHeaders('Bearer already'), {
    Authorization: 'Bearer already',
  });

  const ir = buildSpeechIrPayload({
    text: '你好世界',
    voice: 'gsv__demo',
    backend: 'gsv',
    language: 'zh',
    speed: 1.15,
    format: 'mp3',
    stream: false,
  });
  assert.deepEqual(ir, {
    route: { backend: 'gsv', voice: 'gsv__demo' },
    input: { raw_text: '你好世界', language: 'zh' },
    prosody: { speed: 1.15 },
    audio_output: { format: 'mp3', stream: false },
  });

  // 1. 指定 presetId 时严格以网关后端预设为准，不携带本地覆盖字段
  const presetListen = buildListeningPayload({
    text: '张三道：“出发吧。”',
    presetId: 'drama_night',
    narration: false,
    dialogue: true,
    standardQuotesOnly: true,
    defaultBackend: 'cosyvoice3',
    roleVoices: { 张三: { backend: 'gsv', voice: 'v_zhang' } },
    language: 'en',
    speed: 1.5,
    format: 'wav',
    stream: true,
  });
  assert.deepEqual(presetListen, {
    text: '张三道：“出发吧。”',
    preset_id: 'drama_night',
    format: 'wav',
    stream: true,
    response_mode: 'audio',
  });

  // 2. 未指定 presetId 时允许携带本地兜底字段
  const listen = buildListeningPayload({
    text: '张三道：“出发吧。”',
    narration: false,
    dialogue: true,
    standardQuotesOnly: true,
    defaultBackend: 'cosyvoice3',
    roleVoices: {
      张三: { backend: 'gsv', voice: 'v_zhang' },
      空项: { backend: '', voice: '' },
    },
    speed: 1.0,
    format: 'wav',
    stream: true,
  });
  assert.equal(listen.preset_id, undefined);
  assert.equal(listen.narration, false);
  assert.equal(listen.dialogue, true);
  assert.equal(listen.default_backend, 'cosyvoice3');
  assert.equal(listen.stream, true);
  assert.equal(listen.response_mode, 'audio');
  assert.deepEqual(listen.quote_pairs, [...STANDARD_QUOTE_PAIRS]);
  assert.deepEqual(listen.role_voices, { 张三: { backend: 'gsv', voice: 'v_zhang' } });
  assert.deepEqual(
    buildRoleVoicesMap({ A: { backend: 'b1', voice: 'v1' }, B: { backend: '', voice: '' } }),
    { A: { backend: 'b1', voice: 'v1' } },
  );

  // 音色搜索过滤同时匹配名称与 ID
  const voices = [
    { name: '温柔女声', voice_id: 'female_gentle_01' },
    { name: '沉稳男声', voice_id: 'male_calm_02' },
  ];
  assert.equal(filterVoicesByQuery(voices, '温柔').length, 1);
  assert.equal(filterVoicesByQuery(voices, 'CALM')[0].voice_id, 'male_calm_02');
  assert.equal(filterVoicesByQuery(voices, '').length, 2);
});

test('fetchGatewayBackends、fetchGatewayVoices 与 fetchListeningPresets 后端与音色独立拉取', async () => {
  const calls = [];
  const mockFetch = async (url, init) => {
    calls.push({ url, init });
    if (url.includes('/api/plugins')) {
      return new Response(
        JSON.stringify({
          plugins: [
            { id: 'fake_tts', display_name: 'Fake TTS', enabled: true },
            { id: 'cosyvoice3', display_name: 'CosyVoice3', enabled: true },
            { id: 'disabled_be', display_name: 'Disabled', enabled: false },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }
    if (url.includes('/api/voices')) {
      return new Response(
        JSON.stringify({
          voices: [
            { id: 'v1', folded_id: 'cosyvoice3__v1', name: '角色A', backend: 'cosyvoice3', languages: ['zh'] },
            { id: 'v2', name: '角色B', backend: 'cosyvoice3' },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }
    if (url.includes('/api/novel/presets')) {
      return new Response(
        JSON.stringify({
          presets: [
            { id: 'p1', name: '夜雨剧场', description: '多角色', roles: [{}, {}], group_refs: [{ group_id: 'g1' }] },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }
    throw new Error(`Unexpected URL: ${url}`);
  };

  const cfg = { endpoint: 'http://gw.local:8000/', auth_token: 'tok-1', backend: 'cosyvoice3' };
  const backends = await fetchGatewayBackends(cfg, { fetchImpl: mockFetch });
  assert.deepEqual(backends, [
    { id: 'fake_tts', name: 'Fake TTS' },
    { id: 'cosyvoice3', name: 'CosyVoice3' },
  ]);
  assert.equal(calls[0].url, 'http://gw.local:8000/api/plugins?kind=backend_tts');

  const voices = await fetchGatewayVoices(cfg, { fetchImpl: mockFetch });
  assert.equal(voices.length, 2);
  // 音色 ID 与展示名纯粹，不混入后端名或 folded_id
  assert.equal(voices[0].voice_id, 'v1');
  assert.equal(voices[0].name, '角色A');
  assert.equal(calls[1].url, 'http://gw.local:8000/api/voices?backend=cosyvoice3');
  assert.equal(calls[1].init.headers.Authorization, 'Bearer tok-1');

  const presets = await fetchListeningPresets(cfg, { fetchImpl: mockFetch });
  assert.deepEqual(presets, [
    { id: 'p1', name: '夜雨剧场', description: '多角色', roleCount: 2, groupCount: 1 },
  ]);

  // 极简 Provider 直接读取模块统一配置拉取音色
  const ProviderClass = createGatewayTtsProviderClass({
    getModuleSettings: () => ({
      endpoint: 'http://gw.local:8000',
      auth_token: 'tok-1',
      backend: 'cosyvoice3',
    }),
    fetchImpl: mockFetch,
  });
  const provider = new ProviderClass();
  await provider.checkReady();
  assert.equal(provider.voices[0].voice_id, 'v1');
  assert.doesNotMatch(provider.settingsHtml, /<input|<select/);

  // 网关离线或请求失败时，fetchTtsVoiceObjects 返回兜底项，不触发 ST 原生 "failed to return voice ids" 报错
  const OfflineProvider = createGatewayTtsProviderClass({
    getModuleSettings: () => ({ endpoint: 'http://offline.invalid' }),
    fetchImpl: async () => {
      throw new Error('ECONNREFUSED');
    },
  });
  const offline = new OfflineProvider();
  const fallbackVoices = await offline.fetchTtsVoiceObjects();
  assert.equal(fallbackVoices.length, 1);
  assert.equal(fallbackVoices[0].voice_id, 'default');
});

test('GatewayTtsProvider：单角色走 SpeechIR，开启仅标准双引号走 /api/listening 并处理 204 静默', async () => {
  const requests = [];
  let return204 = false;
  const mockFetch = async (url, init) => {
    requests.push({ url, body: JSON.parse(init.body) });
    if (return204) {
      return new Response(null, { status: 204 });
    }
    return new Response(makeWavBytes([0, 1000]), {
      status: 200,
      headers: { 'Content-Type': 'audio/wav' },
    });
  };

  let modSettings = {
    ...DEFAULT_GATEWAY_SETTINGS,
    endpoint: 'http://gw.local:8000',
    backend: 'cosyvoice3',
    standardQuotesOnly: false,
  };
  const ProviderClass = createGatewayTtsProviderClass({
    getModuleSettings: () => modSettings,
    fetchImpl: mockFetch,
  });
  const provider = new ProviderClass();

  // 1. 普通模式 -> POST /api/ir/speech
  const resp1 = await provider.fetchTtsGeneration('<think>skip</think>你好世界', 'v_demo');
  assert.equal(resp1.status, 200);
  assert.equal(requests[0].url, 'http://gw.local:8000/api/ir/speech?response_mode=audio');
  assert.equal(requests[0].body.input.raw_text, '你好世界');
  assert.equal(requests[0].body.route.backend, 'cosyvoice3');
  assert.equal(requests[0].body.route.voice, 'v_demo');

  // 2. 开启仅标准双引号 -> POST /api/listening，且 204 时返回静音 WAV
  modSettings = { ...modSettings, standardQuotesOnly: true };
  return204 = true;
  const resp2 = await provider.fetchTtsGeneration('只有旁白无双引号', 'v_demo');
  assert.equal(resp2.status, 200);
  assert.equal(resp2.headers.get('content-type'), 'audio/wav');
  assert.equal(requests[1].url, 'http://gw.local:8000/api/listening');
  assert.equal(requests[1].body.narration, false);
  assert.equal(requests[1].body.dialogue, true);
  assert.deepEqual(requests[1].body.quote_pairs, [...STANDARD_QUOTE_PAIRS]);
});

test('createGatewayPlayer：流式 WAV 分块调度、倍速播放、204 静默与 stop() 立即中止请求', async () => {
  const wav = makeWavBytes([0, 16384, -16384, 8192], 24000, 1);
  const parsed = parseWavHeader(wav);
  assert.equal(parsed.sampleRate, 24000);
  assert.equal(parsed.numChannels, 1);
  assert.equal(parsed.dataOffset, 44);
  assert.equal(int16BytesToFloat32(wav.slice(44)).length, 4);

  const scheduled = [];
  const makeMockAudioCtx = () => ({
    currentTime: 0,
    state: 'running',
    destination: {},
    createBuffer(channels, frameCount, sr) {
      const chs = Array.from({ length: channels }, () => new Float32Array(frameCount));
      return {
        duration: frameCount / sr,
        getChannelData: idx => chs[idx],
      };
    },
    createBufferSource() {
      const src = {
        buffer: null,
        playbackRate: { value: 1 },
        onended: null,
        connect() {},
        disconnect() {},
        stop() {},
        start(when) {
          scheduled.push({ when, rate: this.playbackRate.value, duration: this.buffer.duration });
          queueMicrotask(() => this.onended?.());
        },
      };
      return src;
    },
    close() {
      return Promise.resolve();
    },
  });

  const player = createGatewayPlayer({
    createAudioContext: () => makeMockAudioCtx(),
  });

  // 1. 流式 WAV 拆两块推送
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(wav.slice(0, 20));
      controller.enqueue(wav.slice(20));
      controller.close();
    },
  });
  const ok = player.enqueue(
    async () =>
      new Response(stream, {
        status: 200,
        headers: { 'Content-Type': 'audio/wav' },
      }),
    { playbackRate: 1.25, stream: true },
  );
  assert.equal(ok, true);

  await new Promise(r => setTimeout(r, 30));
  assert.equal(scheduled.length, 1);
  assert.equal(scheduled[0].rate, 1.25);
  assert.equal(player.isPlaying(), false);

  // 2. 新声音到来（interrupt: true）直接顶掉旧请求并立即中止，不重叠播放
  let firstAborted = false;
  let secondStarted = false;
  player.enqueue(
    signal =>
      new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => {
          firstAborted = true;
          const err = new Error('Aborted');
          err.name = 'AbortError';
          reject(err);
        });
      }),
    { stream: true, interrupt: true },
  );
  await new Promise(r => setTimeout(r, 5));
  player.enqueue(
    async () => {
      secondStarted = true;
      return new Response(null, { status: 204 });
    },
    { stream: true, interrupt: true },
  );
  await new Promise(r => setTimeout(r, 20));
  assert.equal(firstAborted, true);
  assert.equal(secondStarted, true);
  assert.equal(player.isPlaying(), false);
  assert.equal(player.getQueueLength(), 0);
});

test('模块契约、聊天级预设绑定与 .mes_narrate 捕获拦截', async () => {
  assert.equal(typeof st.loadTtsModule, 'function');
  assert.equal(ttsModule.id, 'tts');
  assert.equal(ttsModule.name, 'TTS Gateway');

  let saveChatCount = 0;
  const chatMetadata = {};
  const mockSt = {
    getContext: () => ({
      chat: [{ name: '张三', mes: '张三笑道：“今天天气真好！”' }],
      chatMetadata,
      saveChat: () => {
        saveChatCount++;
      },
      extensionSettings: {
        tts: {
          playback_rate: 1,
          [TTS_GATEWAY_PROVIDER_NAME]: {
            endpoint: 'http://gw.local:8000',
            format: 'wav',
            stream: false,
          },
        },
      },
    }),
  };

  // 全局预设与聊天级预设覆盖
  assert.equal(resolveEffectivePresetId(mockSt, { presetId: 'global_p' }), 'global_p');
  setChatPresetId(mockSt, 'chat_p');
  assert.equal(getChatPresetId(mockSt), 'chat_p');
  assert.equal(saveChatCount, 1);
  assert.equal(resolveEffectivePresetId(mockSt, { presetId: 'global_p' }), 'chat_p');

  const mesEl = { getAttribute: attr => (attr === 'mesid' ? '0' : null) };
  const btnEl = {
    nodeType: 1,
    closest: sel => (sel === '.mes_narrate' ? btnEl : sel === '.mes' ? mesEl : null),
  };

  let prevented = false;
  let stopped = false;
  const makeEvent = () => ({
    target: btnEl,
    preventDefault: () => { prevented = true; },
    stopPropagation: () => { stopped = true; },
    stopImmediatePropagation: () => { stopped = true; },
  });

  // 关闭 listenMode 且无角色绑定时放行
  assert.equal(
    handleNarrateButtonClickCapture(makeEvent(), {
      st: mockSt,
      settings: { listenMode: false, roleBindings: {} },
    }),
    false,
  );
  assert.equal(prevented, false);

  // 关闭 listenMode 但配置了该角色专属后端+说话人时，接管并走 SpeechIR
  const seen = [];
  const mockFetch = async (url, init) => {
    seen.push({ url, body: JSON.parse(init.body) });
    return new Response(null, { status: 204 });
  };

  assert.equal(
    handleNarrateButtonClickCapture(makeEvent(), {
      st: mockSt,
      settings: {
        endpoint: 'http://gw.local:8000',
        format: 'wav',
        stream: false,
        listenMode: false,
        roleBindings: { 张三: { backend: 'gsv', voice: 'v_zhang' } },
      },
      fetchImpl: mockFetch,
    }),
    true,
  );
  await new Promise(r => setTimeout(r, 20));
  assert.equal(seen[0].url, 'http://gw.local:8000/api/ir/speech?response_mode=audio');
  assert.equal(seen[0].body.route.backend, 'gsv');
  assert.equal(seen[0].body.route.voice, 'v_zhang');

  // 开启 listenMode 时接管并请求 POST /api/listening，选中预设时不覆盖后端配置文件
  prevented = false;
  stopped = false;
  assert.equal(
    handleNarrateButtonClickCapture(makeEvent(), {
      st: mockSt,
      settings: {
        endpoint: 'http://gw.local:8000',
        backend: 'cosyvoice3',
        language: 'en',
        speed: 1.5,
        format: 'wav',
        stream: false,
        listenMode: true,
        narration: false,
        dialogue: true,
        standardQuotesOnly: true,
        presetId: 'global_p',
        roleBindings: { 张三: { backend: 'cosyvoice3', voice: 'v_cosy' } },
      },
      fetchImpl: mockFetch,
    }),
    true,
  );
  assert.equal(prevented, true);
  assert.equal(stopped, true);
  await new Promise(r => setTimeout(r, 20));
  assert.equal(seen.length, 2);
  assert.equal(seen[1].url, 'http://gw.local:8000/api/listening');
  assert.deepEqual(seen[1].body, {
    text: '张三笑道：“今天天气真好！”',
    preset_id: 'chat_p',
    format: 'wav',
    stream: false,
    response_mode: 'audio',
  });
  ttsModule.service.stop();
});

test('shared/keep-alive 与 ios-keep-alive：真实音频无缝接管保活，静音音频兜底切换', async () => {
  const states = [];
  const unsub = bus.on('keepalive:state', detail => states.push(detail));

  // 1. 纯租约层 providesAudio 状态流转
  acquireKeepAlive('test:bg');
  assert.equal(getActiveKeepAliveCount(), 1);
  assert.equal(hasActiveKeepAliveAudio(), false);

  acquireKeepAlive('test:tts', { providesAudio: false });
  assert.equal(hasActiveKeepAliveAudio(), false);

  acquireKeepAlive('test:tts', { providesAudio: true });
  assert.equal(hasActiveKeepAliveAudio(), true);
  assert.equal(states.at(-1).hasActiveAudio, true);

  acquireKeepAlive('test:tts', { providesAudio: false });
  assert.equal(hasActiveKeepAliveAudio(), false);
  assert.equal(states.at(-1).hasActiveAudio, false);

  releaseKeepAlive('test:tts', { notify: false });
  releaseKeepAlive('test:bg', { notify: false });
  assert.equal(getActiveKeepAliveCount(), 0);
  unsub();

  // 2. ios-keep-alive 模块在 iOS 模拟环境下的静音 <-> 真实音频无缝切换
  const origNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  const origDocument = Object.getOwnPropertyDescriptor(globalThis, 'document');
  const origMediaMetadata = globalThis.MediaMetadata;

  const createdAudios = [];
  const metadataHistory = [];
  const docListeners = new Map();

  const makeMockAudio = () => {
    const el = {
      src: '',
      loop: false,
      preload: '',
      paused: true,
      currentTime: 0,
      style: {},
      playCalls: 0,
      pauseCalls: 0,
      setAttribute() {},
      addEventListener() {},
      removeEventListener() {},
      load() {},
      remove() {},
      play() {
        this.playCalls++;
        this.paused = false;
        return Promise.resolve();
      },
      pause() {
        this.pauseCalls++;
        this.paused = true;
      },
    };
    createdAudios.push(el);
    return el;
  };

  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: {
      userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X)',
      platform: 'iPhone',
      maxTouchPoints: 5,
      mediaSession: {
        set metadata(val) {
          metadataHistory.push(val?.title || '');
        },
      },
    },
  });
  globalThis.MediaMetadata = class MediaMetadata {
    constructor(init) {
      this.title = init?.title || '';
      this.artist = init?.artist || '';
    }
  };
  Object.defineProperty(globalThis, 'document', {
    configurable: true,
    value: {
      hidden: true,
      visibilityState: 'hidden',
      body: { appendChild() {} },
      createElement: tag => (tag === 'audio' ? makeMockAudio() : {}),
      addEventListener: (ev, fn) => docListeners.set(ev, fn),
      removeEventListener: ev => docListeners.delete(ev),
    },
  });

  const cleanups = [];
  try {
    iosKeepAliveModule.enable({
      bus,
      onCleanup: fn => cleanups.push(fn),
    });
    const [silenceAudio, chimeAudio] = createdAudios;
    assert.ok(silenceAudio && chimeAudio);

    // 后台生成开始 -> 静音保活启动
    acquireKeepAlive('test:bg2');
    assert.equal(silenceAudio.paused, false);
    assert.equal(metadataHistory.at(-1), 'AI 正在生成回复…');

    // TTS 请求等待阶段（providesAudio: false）-> 静音继续兜底
    acquireKeepAlive('test:tts2', { providesAudio: false });
    assert.equal(silenceAudio.paused, false);

    // TTS 真正出声（providesAudio: true）-> 静音暂停让位，无缝切到 TTS 保活
    acquireKeepAlive('test:tts2', { providesAudio: true });
    assert.equal(silenceAudio.paused, true);

    // 正在播 TTS 时收到后台生成完成通知 -> 不播提示音也不覆盖 MediaSession
    const metaCountBeforeNotify = metadataHistory.length;
    const chimeCallsBefore = chimeAudio.playCalls;
    releaseKeepAlive('test:bg2', { notify: true, body: '后台已完成' });
    assert.equal(chimeAudio.playCalls, chimeCallsBefore);
    assert.equal(metadataHistory.length, metaCountBeforeNotify);

    // TTS 处于合成等待阶段（providesAudio: false, suppressNotify: true）时，同样跳过叮咚提示音
    acquireKeepAlive('test:bg3');
    acquireKeepAlive('test:tts2', { providesAudio: false, suppressNotify: true });
    assert.equal(shouldSuppressKeepAliveNotify(), true);
    assert.equal(silenceAudio.paused, false);
    releaseKeepAlive('test:bg3', { notify: true, body: '后台已完成' });
    assert.equal(chimeAudio.playCalls, chimeCallsBefore);

    // 后台借用活跃 silenceAudio 通道原地切换 TTS 音频，借出期间不误暂停，归还后自动恢复静音循环
    const origSilenceSrc = silenceAudio.src;
    const borrowed = acquireKeepAliveAudioElement();
    assert.equal(borrowed, silenceAudio);
    assert.equal(acquireKeepAliveAudioElement(), null);
    borrowed.loop = false;
    borrowed.src = 'blob:tts-bg-audio';
    borrowed.playbackRate = 1.25;
    acquireKeepAlive('test:tts2', { providesAudio: true, suppressNotify: true });
    assert.equal(borrowed.paused, false);

    // 归还通道后，silenceAudio 恢复 loop=true、playbackRate=1、原静音 src
    acquireKeepAlive('test:tts2', { providesAudio: false, suppressNotify: true });
    releaseKeepAliveAudioElement(borrowed);
    assert.equal(silenceAudio.loop, true);
    assert.equal(silenceAudio.playbackRate, 1);
    assert.equal(silenceAudio.src, origSilenceSrc);
    assert.equal(silenceAudio.paused, false);

    // 全部租约释放
    releaseKeepAlive('test:tts2', { notify: false });
  } finally {
    for (const fn of cleanups) fn();
    releaseKeepAlive('test:bg2', { notify: false });
    releaseKeepAlive('test:bg3', { notify: false });
    releaseKeepAlive('test:tts2', { notify: false });
    if (origNavigator) Object.defineProperty(globalThis, 'navigator', origNavigator);
    else delete globalThis.navigator;
    if (origDocument) Object.defineProperty(globalThis, 'document', origDocument);
    else delete globalThis.document;
    if (origMediaMetadata === undefined) delete globalThis.MediaMetadata;
    else globalThis.MediaMetadata = origMediaMetadata;
  }
});

test('createGatewayPlayer：后台优先 <audio> 通道、状态钩子、pause/resume/skip 与排队播报', async () => {
  const wav = makeWavBytes([0, 12000, -12000, 6000], 24000, 1);
  const stateLog = [];
  const audioInstances = [];
  let audioCtxCreated = 0;

  const player = createGatewayPlayer({
    preferAudioElement: () => true,
    createAudioContext: () => {
      audioCtxCreated++;
      return null;
    },
    createObjectURL: () => 'blob:mock-audio',
    revokeObjectURL: () => {},
    createAudio: () => {
      const a = {
        src: '',
        playbackRate: 1,
        onended: null,
        onerror: null,
        paused: true,
        play() {
          this.paused = false;
          return Promise.resolve();
        },
        pause() {
          this.paused = true;
        },
      };
      audioInstances.push(a);
      return a;
    },
    onStateChange: st => stateLog.push(st),
  });

  // 排队两条（interrupt: false）
  player.enqueue(
    async () => new Response(wav, { status: 200, headers: { 'Content-Type': 'audio/wav' } }),
    { stream: true, interrupt: false, title: '角色一' },
  );
  player.enqueue(
    async () => new Response(wav, { status: 200, headers: { 'Content-Type': 'audio/wav' } }),
    { stream: true, interrupt: false, title: '角色二' },
  );

  await new Promise(r => setTimeout(r, 25));
  // preferAudioElement 为 true 时不走 AudioContext，直接走 <audio>
  assert.equal(audioCtxCreated, 0);
  assert.equal(audioInstances.length, 1);
  assert.equal(player.isPlaying(), true);
  assert.equal(player.isAudioActive(), true);
  assert.equal(player.getQueueLength(), 1);

  // pause -> audioActive 变 false；resume -> audioActive 恢复 true
  player.pause();
  assert.equal(player.isPaused(), true);
  assert.equal(player.isAudioActive(), false);
  assert.equal(audioInstances[0].paused, true);

  player.resume();
  assert.equal(player.isPaused(), false);
  assert.equal(player.isAudioActive(), true);
  assert.equal(audioInstances[0].paused, false);

  // skip 跳过第一条，自动播第二条
  player.skip();
  await new Promise(r => setTimeout(r, 25));
  assert.equal(audioInstances.length, 2);
  assert.equal(player.getQueueLength(), 0);

  // 结束第二条
  audioInstances[1].onended?.();
  await new Promise(r => setTimeout(r, 20));
  assert.equal(player.isPlaying(), false);
  assert.equal(player.isAudioActive(), false);

  // 状态流转包含：等待(active=true,audioActive=false) -> 发声(audioActive=true) -> 暂停 -> 恢复 -> 空闲(active=false)
  assert.equal(stateLog[0].active, true);
  assert.equal(stateLog[0].audioActive, false);
  assert.ok(stateLog.some(s => s.active && s.audioActive && s.title === '角色一'));
  assert.ok(stateLog.some(s => s.active && s.paused && !s.audioActive));
  assert.ok(stateLog.some(s => s.active && s.audioActive && s.title === '角色二'));
  assert.equal(stateLog.at(-1).active, false);
});

test('patchWavHeader 与 iOS <audio> 流式 WAV 头部修补及干净清理', async () => {
  // 1. 标准 WAV 无需修补
  const validWav = makeWavBytes([100, -100, 200, -200], 24000, 1);
  assert.equal(patchWavHeader(validWav), null);

  // 2. 流式 WAV 占位头（RIFF size = 0xFFFFFFFF, data size = 0xFFFFFFFF）自动修补为精确字节长度
  const streamingWav = new Uint8Array(validWav);
  const streamView = new DataView(streamingWav.buffer);
  streamView.setUint32(4, 0xffffffff, true);
  streamView.setUint32(40, 0xffffffff, true);

  const patched = patchWavHeader(streamingWav);
  assert.ok(patched);
  const patchedView = new DataView(patched.buffer);
  assert.equal(patchedView.getUint32(4, true), streamingWav.byteLength - 8);
  assert.equal(patchedView.getUint32(40, true), streamingWav.byteLength - 44);

  // 3. 播放器走 <audio> 通道时自动修补流式 WAV Blob，且在设 src 后再设 playbackRate，结束时不写 audio.src = ""
  const capturedBlobs = [];
  const ops = [];
  let audioEl = null;
  const player = createGatewayPlayer({
    preferAudioElement: () => true,
    createObjectURL: blob => {
      capturedBlobs.push(blob);
      return 'blob:patched-wav';
    },
    revokeObjectURL: () => {},
    createAudio: () => {
      let currentSrc = null;
      audioEl = {
        get src() {
          return currentSrc ?? '';
        },
        set src(val) {
          currentSrc = val;
          ops.push(['setSrc', val]);
        },
        set playbackRate(val) {
          ops.push(['setRate', val]);
        },
        defaultPlaybackRate: 1,
        onended: null,
        onerror: null,
        removeAttribute(attr) {
          if (attr === 'src') {
            currentSrc = null;
            ops.push(['removeAttr', 'src']);
          }
        },
        load() {
          ops.push(['load']);
        },
        play() {
          ops.push(['play']);
          return Promise.resolve();
        },
        pause() {
          ops.push(['pause']);
        },
      };
      return audioEl;
    },
  });

  player.enqueue(
    async () =>
      new Response(streamingWav, {
        status: 200,
        headers: { 'Content-Type': 'audio/wav' },
      }),
    { playbackRate: 1.5, stream: true, title: '流式听书' },
  );

  await new Promise(r => setTimeout(r, 25));
  assert.equal(capturedBlobs.length, 1);
  const playedBytes = new Uint8Array(await capturedBlobs[0].arrayBuffer());
  const playedView = new DataView(playedBytes.buffer);
  assert.equal(playedView.getUint32(4, true), streamingWav.byteLength - 8);
  assert.equal(playedView.getUint32(40, true), streamingWav.byteLength - 44);

  const setSrcIdx = ops.findIndex(([k, v]) => k === 'setSrc' && v === 'blob:patched-wav');
  const setRateIdx = ops.findIndex(([k, v]) => k === 'setRate' && v === 1.5);
  assert.ok(setSrcIdx >= 0 && setRateIdx > setSrcIdx);

  audioEl.onended?.();
  await new Promise(r => setTimeout(r, 15));
  assert.equal(
    ops.some(([k, v]) => k === 'setSrc' && v === ''),
    false,
  );
  assert.equal(
    ops.some(([k, v]) => k === 'removeAttr' && v === 'src'),
    true,
  );
});

test('iOS 前台默认走流式 Web Audio 共享上下文，后台才切 <audio> 通道', async () => {
  const origNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  const origDocument = Object.getOwnPropertyDescriptor(globalThis, 'document');
  const origWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');

  let ctxCreated = 0;
  let ctxClosed = 0;
  let scheduledCount = 0;
  let resumedCount = 0;
  let hidden = false;

  class MockAudioContext {
    constructor() {
      ctxCreated++;
      this.state = 'suspended';
      this.currentTime = 0;
      this.sampleRate = 48000;
      this.destination = {};
    }
    resume() {
      resumedCount++;
      this.state = 'running';
      return Promise.resolve();
    }
    close() {
      ctxClosed++;
      this.state = 'closed';
      return Promise.resolve();
    }
    createBuffer(channels, frameCount, sr) {
      const chs = Array.from({ length: channels }, () => new Float32Array(frameCount));
      return {
        duration: frameCount / sr,
        getChannelData: idx => chs[idx],
      };
    }
    createBufferSource() {
      return {
        buffer: null,
        playbackRate: { value: 1 },
        onended: null,
        connect() {},
        disconnect() {},
        stop() {},
        start() {
          scheduledCount++;
          queueMicrotask(() => this.onended?.());
        },
      };
    }
  }

  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: {
      userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X)',
      platform: 'iPhone',
      maxTouchPoints: 5,
    },
  });
  Object.defineProperty(globalThis, 'document', {
    configurable: true,
    value: {
      get hidden() {
        return hidden;
      },
      get visibilityState() {
        return hidden ? 'hidden' : 'visible';
      },
      addEventListener() {},
      removeEventListener() {},
    },
  });
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: {
      AudioContext: MockAudioContext,
    },
  });

  try {
    const channels = [];
    let audioPlayCalls = 0;
    const player = createGatewayPlayer({
      createObjectURL: () => 'blob:bg-audio',
      revokeObjectURL: () => {},
      createAudio: () => ({
        src: '',
        defaultPlaybackRate: 1,
        playbackRate: 1,
        onended: null,
        onerror: null,
        removeAttribute() {},
        load() {},
        pause() {},
        play() {
          audioPlayCalls++;
          setTimeout(() => this.onended?.(), 5);
          return Promise.resolve();
        },
      }),
      onStateChange: s => {
        if (s.audioActive) channels.push(s.channel);
      },
    });

    // 1. 用户手势解锁共享 AudioContext
    player.unlockAudio();
    assert.equal(ctxCreated, 1);
    assert.equal(resumedCount, 1);

    // 2. iOS 前台（hidden=false）：走流式 Web Audio，且复用共享上下文、播完不关闭
    const wav = makeWavBytes([100, -100, 200, -200], 24000, 1);
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(wav);
        controller.close();
      },
    });
    player.enqueue(
      async () => new Response(stream, { status: 200, headers: { 'Content-Type': 'audio/wav' } }),
      { stream: true, title: 'iOS 前台流式' },
    );
    await new Promise(r => setTimeout(r, 30));
    assert.equal(ctxCreated, 1);
    assert.equal(ctxClosed, 0);
    assert.ok(scheduledCount >= 2);
    assert.equal(audioPlayCalls, 0);
    assert.equal(channels[0], 'webaudio');

    // 3. iOS 切后台（hidden=true）：自动切到 <audio> 通道
    hidden = true;
    player.enqueue(
      async () => new Response(wav, { status: 200, headers: { 'Content-Type': 'audio/wav' } }),
      { stream: true, title: 'iOS 后台播放' },
    );
    await new Promise(r => setTimeout(r, 30));
    assert.equal(audioPlayCalls, 1);
    assert.equal(channels[1], 'audio');
  } finally {
    if (origNavigator) Object.defineProperty(globalThis, 'navigator', origNavigator);
    else delete globalThis.navigator;
    if (origDocument) Object.defineProperty(globalThis, 'document', origDocument);
    else delete globalThis.document;
    if (origWindow) Object.defineProperty(globalThis, 'window', origWindow);
    else delete globalThis.window;
  }
});

test('插队无缝切换：旧语音持续发声直到新语音就绪再原子交接（Blob 与流式 Web Audio 统一算法）', async () => {
  const wav = makeWavBytes([100, -100, 200, -200], 24000, 1);

  // 1. Blob <audio> 通道（iOS 后台等场景）：新语音 fetch 期间旧语音不中断，就绪瞬间切换，连续插队中止过时预加载
  const audioInstances = [];
  const stateHistory = [];
  const player = createGatewayPlayer({
    preferAudioElement: () => true,
    createObjectURL: () => `blob:item-${audioInstances.length + 1}`,
    revokeObjectURL: () => {},
    createAudio: () => {
      const a = {
        src: '',
        loop: false,
        defaultPlaybackRate: 1,
        playbackRate: 1,
        paused: true,
        onended: null,
        onerror: null,
        removeAttribute() {},
        load() {},
        play() {
          this.paused = false;
          return Promise.resolve();
        },
        pause() {
          this.paused = true;
        },
      };
      audioInstances.push(a);
      return a;
    },
    onStateChange: s => stateHistory.push(s),
  });

  player.enqueue(
    async () => new Response(wav, { status: 200, headers: { 'Content-Type': 'audio/wav' } }),
    { stream: true, interrupt: true, title: '旧语音' },
  );
  await new Promise(r => setTimeout(r, 20));
  assert.equal(audioInstances.length, 1);
  assert.equal(audioInstances[0].paused, false);
  assert.equal(player.isAudioActive(), true);

  // 插队 A 发起后仍在等待合成，旧语音必须保持继续播放
  let preemptAAborted = false;
  player.enqueue(
    signal =>
      new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => {
          preemptAAborted = true;
          const err = new Error('Aborted');
          err.name = 'AbortError';
          reject(err);
        });
      }),
    { stream: true, interrupt: true, title: '过时插队A' },
  );
  await new Promise(r => setTimeout(r, 15));
  assert.equal(audioInstances[0].paused, false);
  assert.equal(player.isAudioActive(), true);

  // 更晚的插队 B 到来：立刻中止未就绪的插队 A，但旧语音依然继续播直到 B 就绪
  let releasePreemptB = null;
  player.enqueue(
    () =>
      new Promise(resolve => {
        releasePreemptB = () =>
          resolve(new Response(wav, { status: 200, headers: { 'Content-Type': 'audio/wav' } }));
      }),
    { stream: true, interrupt: true, title: '最新插队B' },
  );
  await new Promise(r => setTimeout(r, 15));
  assert.equal(preemptAAborted, true);
  assert.equal(audioInstances[0].paused, false);
  assert.equal(audioInstances.length, 1);

  // 放行插队 B：瞬间停掉旧语音并切入新语音，中间不掉出 active 也不出现 audioActive: false 真空期
  releasePreemptB();
  await new Promise(r => setTimeout(r, 25));
  assert.equal(audioInstances[0].paused, true);
  assert.equal(audioInstances.length, 2);
  assert.equal(audioInstances[1].paused, false);
  assert.equal(player.isAudioActive(), true);
  assert.equal(stateHistory.at(-1).title, '最新插队B');

  audioInstances[1].onended?.();
  await new Promise(r => setTimeout(r, 15));
  assert.equal(player.isPlaying(), false);

  // 2. 流式 Web Audio 通道（PC / iOS 前台）：新流未吐出首块 PCM 前，旧流不被掐断；首块到达瞬间切换
  const activeSources = [];
  let streamCtxSeq = 0;
  const streamPlayer = createGatewayPlayer({
    preferAudioElement: () => false,
    createAudioContext: () => {
      const id = ++streamCtxSeq;
      return {
        id,
        currentTime: 0,
        state: 'running',
        destination: {},
        createBuffer(channels, frameCount, sr) {
          const chs = Array.from({ length: channels }, () => new Float32Array(frameCount));
          return { duration: frameCount / sr, getChannelData: idx => chs[idx] };
        },
        createBufferSource() {
          const src = {
            ctxId: id,
            stopped: false,
            buffer: null,
            playbackRate: { value: 1 },
            onended: null,
            connect() {},
            disconnect() {},
            stop() {
              this.stopped = true;
            },
            start() {
              activeSources.push(this);
            },
          };
          return src;
        },
        close() {
          return Promise.resolve();
        },
      };
    },
  });

  // 旧流持续播放中（推入超过 120ms 起播预缓冲且不关闭流）
  const longPcm = new Int16Array(3200).fill(12000);
  const longWav = makeWavBytes(longPcm, 24000, 1);
  const oldStream = new ReadableStream({
    start(controller) {
      controller.enqueue(longWav);
    },
  });
  streamPlayer.enqueue(
    async () => new Response(oldStream, { status: 200, headers: { 'Content-Type': 'audio/wav' } }),
    { stream: true, interrupt: true, title: '旧流' },
  );
  await new Promise(r => setTimeout(r, 20));
  assert.equal(activeSources.length, 1);
  assert.equal(activeSources[0].stopped, false);

  // 新流先只返回 HTTP 头，尚未吐出首块 PCM -> 旧流继续播
  let pushNewChunk = null;
  const newStream = new ReadableStream({
    start(controller) {
      pushNewChunk = () => {
        controller.enqueue(longWav);
        controller.close();
      };
    },
  });
  streamPlayer.enqueue(
    async () => new Response(newStream, { status: 200, headers: { 'Content-Type': 'audio/wav' } }),
    { stream: true, interrupt: true, title: '新流' },
  );
  await new Promise(r => setTimeout(r, 20));
  assert.equal(activeSources.length, 1);
  assert.equal(activeSources[0].stopped, false);

  // 新流吐出首块 PCM -> 瞬间停掉旧流并启动新流
  pushNewChunk();
  await new Promise(r => setTimeout(r, 25));
  assert.equal(activeSources[0].stopped, true);
  assert.ok(activeSources.length >= 2);
  assert.equal(activeSources.at(-1).stopped, false);
  streamPlayer.stop();
});

test('tts 模块：切聊天不中断、排队/插队策略、bg:task:done 自动朗读与去重', async () => {
  assert.equal(ttsModule.defaultSettings.queueMode, 'interrupt');
  assert.equal(resolveInterrupt(undefined, { queueMode: 'interrupt' }), true);
  assert.equal(resolveInterrupt(undefined, { queueMode: 'queue' }), false);
  assert.equal(resolveInterrupt(false, { queueMode: 'interrupt' }), false);

  const origFetch = globalThis.fetch;
  const stHandlers = new Map();
  const requests = [];
  let releaseFirstFetch = null;

  globalThis.fetch = (url, init) => {
    const body = JSON.parse(init.body);
    requests.push({ url, body, signal: init.signal });
    if (requests.length === 1) {
      return new Promise((resolve, reject) => {
        releaseFirstFetch = () => resolve(new Response(null, { status: 204 }));
        init.signal?.addEventListener('abort', () => {
          const err = new Error('Aborted');
          err.name = 'AbortError';
          reject(err);
        });
      });
    }
    return Promise.resolve(new Response(null, { status: 204 }));
  };

  const mockSt = {
    getContext: () => ({
      chat: [],
      chatMetadata: {},
      extensionSettings: { tts: { playback_rate: 1 } },
      eventTypes: {
        CHARACTER_MESSAGE_RENDERED: 'CHARACTER_MESSAGE_RENDERED',
        USER_MESSAGE_RENDERED: 'USER_MESSAGE_RENDERED',
        CHAT_CHANGED: 'CHAT_CHANGED',
        MESSAGE_SWIPED: 'MESSAGE_SWIPED',
      },
    }),
    on: (ev, fn) => {
      stHandlers.set(ev, fn);
      return () => stHandlers.delete(ev);
    },
  };

  const settings = {
    ...ttsModule.defaultSettings,
    endpoint: 'http://gw.local:8000',
    listenMode: true,
    autoPlay: true,
    queueMode: 'queue',
    stream: false,
  };

  const cleanups = [];
  try {
    ttsModule.enable({
      st: mockSt,
      bus,
      settings,
      saveSettings: () => {},
      loadStyle: () => {},
      onCleanup: fn => cleanups.push(fn),
    });

    // 1. 后台生成完成（跨聊天/隐藏分支，emittedRendered=false）-> 自动朗读且持有保活租约
    bus.emit('bg:task:done', {
      id: 't1',
      chName: '林黛玉',
      text: '第一条后台回复',
      emittedRendered: false,
    });
    await new Promise(r => setTimeout(r, 15));
    assert.equal(requests.length, 1);
    assert.equal(requests[0].body.text, '第一条后台回复');
    assert.equal(ttsModule.service.isPlaying(), true);
    assert.equal(getActiveKeepAliveCount() > 0, true);

    // 2. 切换聊天（CHAT_CHANGED）不中断正在进行的朗读
    stHandlers.get('CHAT_CHANGED')?.();
    assert.equal(requests[0].signal.aborted, false);
    assert.equal(ttsModule.service.isPlaying(), true);
    assert.equal(stHandlers.has('MESSAGE_SWIPED'), false);

    // 3. emittedRendered=true 时去重，不重复发请求
    bus.emit('bg:task:done', {
      id: 't_dup',
      chName: '林黛玉',
      text: '已在当前聊天渲染过的回复',
      emittedRendered: true,
    });
    await new Promise(r => setTimeout(r, 10));
    assert.equal(requests.length, 1);

    // 4. queueMode === 'queue' 时，第二条后台回复排队而非打断第一条
    bus.emit('bg:task:done', {
      id: 't2',
      chName: '薛宝钗',
      text: '第二条排队回复',
      emittedRendered: false,
    });
    await new Promise(r => setTimeout(r, 10));
    assert.equal(requests[0].signal.aborted, false);
    assert.equal(requests.length, 1);

    // 放行第一条后，第二条自动顺序播放，全部播完释放保活租约
    releaseFirstFetch?.();
    await new Promise(r => setTimeout(r, 25));
    assert.equal(requests.length, 2);
    assert.equal(requests[1].body.text, '第二条排队回复');
    assert.equal(ttsModule.service.isPlaying(), false);
    assert.equal(getActiveKeepAliveCount(), 0);

    // 5. 切回默认插队模式（queueMode === 'interrupt'）时，新回复直接打断旧请求
    settings.queueMode = 'interrupt';
    let firstAborted = false;
    globalThis.fetch = (url, init) => {
      const body = JSON.parse(init.body);
      requests.push({ url, body, signal: init.signal });
      if (body.text === '旧回复') {
        return new Promise((_resolve, reject) => {
          init.signal?.addEventListener('abort', () => {
            firstAborted = true;
            const err = new Error('Aborted');
            err.name = 'AbortError';
            reject(err);
          });
        });
      }
      return Promise.resolve(new Response(null, { status: 204 }));
    };

    bus.emit('bg:task:done', { id: 't3', chName: '甲', text: '旧回复', emittedRendered: false });
    await new Promise(r => setTimeout(r, 10));
    bus.emit('bg:task:done', { id: 't4', chName: '乙', text: '新插队回复', emittedRendered: false });
    await new Promise(r => setTimeout(r, 20));
    assert.equal(firstAborted, true);
    assert.equal(requests.at(-1).body.text, '新插队回复');
    assert.equal(ttsModule.service.isPlaying(), false);
  } finally {
    for (const fn of cleanups) fn();
    globalThis.fetch = origFetch;
  }
});

test('流式 PCM 抗爆破微淡化、不截留句尾淡出、Worklet 欠载平滑归零与全格式透传 stream:true', async () => {
  // 1a. 多块流式直流信号：首块淡入归零、流尾残余块淡出归零
  const chunk1Samples = new Int16Array(3200).fill(20000);
  const chunk2Samples = new Int16Array(400).fill(20000);
  const fullDc = new Int16Array(chunk1Samples.length + chunk2Samples.length);
  fullDc.set(chunk1Samples, 0);
  fullDc.set(chunk2Samples, chunk1Samples.length);
  const dcWav = makeWavBytes(fullDc, 24000, 1);
  const splitOffset = 44 + chunk1Samples.length * 2;
  const renderedBuffers = [];
  let rampTargets = [];

  const mockCtx = {
    currentTime: 0,
    state: 'running',
    destination: {},
    createGain() {
      return {
        gain: {
          value: 1,
          cancelScheduledValues() {},
          setValueAtTime() {},
          linearRampToValueAtTime(val) {
            rampTargets.push(val);
          },
        },
        connect() {},
        disconnect() {},
      };
    },
    createBuffer(channels, frameCount, sr) {
      const chs = Array.from({ length: channels }, () => new Float32Array(frameCount));
      return {
        duration: frameCount / sr,
        getChannelData: idx => chs[idx],
        _chs: chs,
      };
    },
    createBufferSource() {
      return {
        buffer: null,
        playbackRate: { value: 1 },
        onended: null,
        connect() {},
        disconnect() {},
        stop() {},
        start() {
          renderedBuffers.push(new Float32Array(this.buffer._chs[0]));
          queueMicrotask(() => this.onended?.());
        },
      };
    },
    close() {
      return Promise.resolve();
    },
  };

  const pcmPlayer = createGatewayPlayer({
    preferAudioElement: () => false,
    createAudioContext: () => mockCtx,
  });

  pcmPlayer.enqueue(
    async () =>
      new Response(
        new ReadableStream({
          start(c) {
            c.enqueue(dcWav.slice(0, splitOffset));
            setTimeout(() => {
              c.enqueue(dcWav.slice(splitOffset));
              c.close();
            }, 5);
          },
        }),
        { status: 200, headers: { 'Content-Type': 'audio/wav' } },
      ),
    { stream: true },
  );
  await new Promise(r => setTimeout(r, 40));
  assert.ok(renderedBuffers.length >= 2);
  const firstBuf = renderedBuffers[0];
  const lastBuf = renderedBuffers.at(-1);
  assert.equal(firstBuf[0], 0);
  assert.ok(Math.abs(firstBuf[Math.floor(firstBuf.length / 2)]) > 0.5);
  assert.equal(lastBuf[lastBuf.length - 1], 0);

  // 1b. 听书句尾防弹响：后端已做好 3ms 淡出的第 1 句在等待第 2 句时必须完整播到 0，不被前端截留 4ms
  const seg1Floats = new Float32Array(3600).fill(0.6);
  applyEdgeFade(seg1Floats, 1, 72, { fadeIn: true, fadeOut: true });
  const seg1Int16 = new Int16Array(seg1Floats.length);
  for (let i = 0; i < seg1Floats.length; i++) {
    seg1Int16[i] = Math.round(seg1Floats[i] * 32767);
  }
  const seg1Wav = makeWavBytes(seg1Int16, 24000, 1);
  const segRendered = [];
  let streamCtrl = null;
  const segCtx = {
    ...mockCtx,
    createBufferSource() {
      return {
        buffer: null,
        playbackRate: { value: 1 },
        onended: null,
        connect() {},
        disconnect() {},
        stop() {},
        start() {
          segRendered.push(new Float32Array(this.buffer._chs[0]));
        },
      };
    },
  };
  const segPlayer = createGatewayPlayer({
    preferAudioElement: () => false,
    createAudioContext: () => segCtx,
  });
  segPlayer.enqueue(
    async () =>
      new Response(
        new ReadableStream({
          start(c) {
            streamCtrl = c;
            c.enqueue(seg1Wav);
          },
        }),
        { status: 200, headers: { 'Content-Type': 'audio/wav' } },
      ),
    { stream: true },
  );
  await new Promise(r => setTimeout(r, 25));
  assert.equal(segRendered.length, 1);
  assert.equal(segRendered[0].length, seg1Int16.length);
  assert.equal(segRendered[0][segRendered[0].length - 1], 0);
  streamCtrl.close();
  segPlayer.stop();

  // 1c. AudioWorklet 音频线程：欠载与非零结尾均自动 4ms 平滑衰减归零
  let ProcessorCtor = null;
  class FakeAudioWorkletProcessor {
    constructor() {
      this.port = {
        onmessage: null,
        messages: [],
        postMessage(msg) {
          this.messages.push(msg);
        },
      };
    }
  }
  const loadProcessor = new Function(
    'AudioWorkletProcessor',
    'registerProcessor',
    'sampleRate',
    WORKLET_PROCESSOR_SOURCE,
  );
  loadProcessor(
    FakeAudioWorkletProcessor,
    (_name, Ctor) => {
      ProcessorCtor = Ctor;
    },
    24000,
  );
  assert.ok(ProcessorCtor);
  const proc = new ProcessorCtor();
  proc.port.onmessage({ data: { type: 'config', channels: 1, fadeFrames: 16 } });
  proc.port.onmessage({ data: { type: 'push', samples: new Float32Array(32).fill(0.5) } });

  const outBlock = [new Float32Array(64)];
  const keepAlive = proc.process([], [outBlock]);
  assert.equal(keepAlive, true);
  assert.ok(proc.port.messages.some(m => m.type === 'underrun'));
  // 欠载瞬间从 0.5 平滑衰减至 0，不出现 0.5 -> 0 阶跃跳变
  assert.ok(outBlock[0][32] > 0.4 && outBlock[0][32] < 0.5);
  assert.ok(outBlock[0][40] > 0.1 && outBlock[0][40] < 0.4);
  assert.equal(outBlock[0][47], 0);
  assert.equal(outBlock[0][63], 0);

  // 非零结尾收到 end 同样先平滑归零再发 ended
  proc.port.onmessage({ data: { type: 'push', samples: new Float32Array(16).fill(0.4) } });
  proc.port.onmessage({ data: { type: 'end' } });
  const endBlock = [new Float32Array(64)];
  const cont = proc.process([], [endBlock]);
  assert.equal(cont, false);
  assert.ok(endBlock[0][16] > 0.3 && endBlock[0][16] < 0.4);
  assert.equal(endBlock[0][31], 0);
  assert.ok(proc.port.messages.some(m => m.type === 'ended'));

  // 2. 非 WAV 格式（MP3 / OGG / FLAC）开启 stream 时直接透传 stream: true 给网关
  const sentPayloads = [];
  const captureFetch = async (url, init) => {
    sentPayloads.push({ url, body: JSON.parse(init.body) });
    return new Response(null, { status: 204 });
  };
  const mockSt = {
    getContext: () => ({
      chat: [{ name: '张三', mes: '全格式流式测试。' }],
      chatMetadata: {},
      extensionSettings: { tts: { playback_rate: 1 } },
    }),
  };
  const btnEl = {
    nodeType: 1,
    closest: sel => (sel === '.mes_narrate' ? btnEl : sel === '.mes' ? { getAttribute: () => '0' } : null),
  };
  for (const fmt of ['mp3', 'ogg', 'flac']) {
    handleNarrateButtonClickCapture(
      { target: btnEl, preventDefault() {}, stopPropagation() {}, stopImmediatePropagation() {} },
      {
        st: mockSt,
        settings: {
          endpoint: 'http://gw.local:8000',
          format: fmt,
          stream: true,
          listenMode: true,
        },
        fetchImpl: captureFetch,
      },
    );
  }
  await new Promise(r => setTimeout(r, 30));
  assert.equal(sentPayloads.length, 3);
  for (const item of sentPayloads) {
    assert.equal(item.body.stream, true);
  }
});

test('createGatewayPlayer：MP3 流式走 MediaSource 渐进追加并回收 ObjectURL', async () => {
  const appended = [];
  let endOfStreamCalls = 0;
  let revokedUrl = '';
  let playCalls = 0;

  const makeMockMs = () => {
    const listeners = new Map();
    const ms = {
      readyState: 'closed',
      addEventListener(ev, fn) {
        listeners.set(ev, fn);
      },
      addSourceBuffer(mime) {
        assert.equal(mime, 'audio/mpeg');
        const sbListeners = new Map();
        return {
          updating: false,
          addEventListener(ev, fn) {
            sbListeners.set(ev, fn);
          },
          appendBuffer(buf) {
            appended.push(new Uint8Array(buf));
            queueMicrotask(() => sbListeners.get('updateend')?.());
          },
        };
      },
      endOfStream() {
        endOfStreamCalls++;
        this.readyState = 'ended';
      },
      _open() {
        this.readyState = 'open';
        listeners.get('sourceopen')?.();
      },
    };
    return ms;
  };

  let mockMs = null;
  let mockAudio = null;
  const player = createGatewayPlayer({
    preferAudioElement: () => false,
    createMediaSource: () => {
      mockMs = makeMockMs();
      return mockMs;
    },
    createObjectURL: () => 'blob:mse-mp3',
    revokeObjectURL: url => {
      revokedUrl = url;
    },
    createAudio: () => {
      mockAudio = {
        src: '',
        loop: false,
        defaultPlaybackRate: 1,
        playbackRate: 1,
        onended: null,
        onerror: null,
        removeAttribute() {},
        load() {},
        pause() {},
        play() {
          playCalls++;
          return Promise.resolve();
        },
      };
      return mockAudio;
    },
  });

  const frame1 = new Uint8Array([0xff, 0xfb, 0x90, 0xc4, 1, 2, 3, 4]);
  const frame2 = new Uint8Array([0xff, 0xfb, 0x90, 0xc4, 5, 6, 7, 8]);
  player.enqueue(
    async () =>
      new Response(
        new ReadableStream({
          start(c) {
            c.enqueue(frame1);
            c.enqueue(frame2);
            c.close();
          },
        }),
        { status: 200, headers: { 'Content-Type': 'audio/mpeg' } },
      ),
    { playbackRate: 1.2, stream: true, title: 'MP3 流式' },
  );

  await new Promise(r => setTimeout(r, 15));
  assert.ok(mockMs);
  assert.equal(mockAudio.src, 'blob:mse-mp3');
  assert.equal(mockAudio.playbackRate, 1.2);
  mockMs._open();
  await new Promise(r => setTimeout(r, 25));

  const mergedBytes = appended.reduce((sum, arr) => sum + arr.byteLength, 0);
  assert.equal(mergedBytes, frame1.byteLength + frame2.byteLength);
  assert.equal(endOfStreamCalls, 1);
  assert.equal(playCalls, 1);

  mockAudio.onended?.();
  await new Promise(r => setTimeout(r, 15));
  assert.equal(revokedUrl, 'blob:mse-mp3');
  assert.equal(player.isPlaying(), false);
});
