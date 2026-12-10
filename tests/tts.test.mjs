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
  createGatewayPlayer,
  int16BytesToFloat32,
  parseWavHeader,
} from '../modules/tts/player.js';
import { st } from '../core/st-bridge.js';
import ttsModule, {
  getChatPresetId,
  handleNarrateButtonClickCapture,
  resolveEffectivePresetId,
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

  const listen = buildListeningPayload({
    text: '张三道：“出发吧。”',
    presetId: 'drama_night',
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
  assert.equal(listen.preset_id, 'drama_night');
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
          presets: [{ id: 'p1', name: '夜雨剧场', description: '多角色', roles: [{}, {}] }],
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
    { id: 'p1', name: '夜雨剧场', description: '多角色', roleCount: 2 },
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

  // 开启 listenMode 时接管并请求 POST /api/listening（携带当前聊天预设 + 角色覆盖）
  prevented = false;
  stopped = false;
  assert.equal(
    handleNarrateButtonClickCapture(makeEvent(), {
      st: mockSt,
      settings: {
        endpoint: 'http://gw.local:8000',
        format: 'wav',
        stream: false,
        listenMode: true,
        narration: true,
        dialogue: true,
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
  assert.equal(seen[1].body.preset_id, 'chat_p');
  assert.deepEqual(seen[1].body.role_voices, { 张三: { backend: 'cosyvoice3', voice: 'v_cosy' } });
  ttsModule.service.stop();
});
