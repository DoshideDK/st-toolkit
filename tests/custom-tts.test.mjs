import test from 'node:test';
import assert from 'node:assert/strict';

import {
  DEFAULT_CHAR_MAP,
  filterStandardQuotes,
  formatCharMapText,
  parseCharMapText,
  parseCustomModeSegments,
} from '../modules/custom-tts/parser.js';
import {
  CUSTOM_GSVI_PROVIDER_NAME,
  buildGsviRequestUrl,
} from '../modules/custom-tts/gsvi-provider.js';
import { createCustomTtsPlayer } from '../modules/custom-tts/player.js';
import { st } from '../core/st-bridge.js';
import customTts, {
  handleNarrateButtonClickCapture,
} from '../modules/custom-tts/index.js';

test('parseCustomModeSegments：英/中/日引号匹配、过滤纯文字与纯标点、按旁白最早出现位置匹配角色', () => {
  const charMap = {
    '角色A': 'voice_a',
    '角色B': 'voice_b',
  };

  const msg = [
    // 含英文双引号与中文双引号，角色B出现在角色A之前 -> 应匹配角色B；纯文字引号 "嗯" 无标点应跳过
    '角色B看着角色A说道：“你好啊！”又轻声补充了"嗯"和"今天天气真好。"',
    // 仅含标点/空白的引号 -> 跳过
    '角色A沉默了：“…… ！”',
    // 日文引号匹配，且引号内部出现角色B但不应误匹配旁白中的角色A
    '角色A挥挥手：「角色B，我们走吧！」',
    // 无任何已知角色 -> 跳过
    '路人说道：“哈哈！”',
  ].join('\n\n');

  const segments = parseCustomModeSegments(msg, charMap);
  assert.deepEqual(segments, [
    {
      text: '你好啊！ 今天天气真好。',
      voiceId: 'voice_b',
      charName: '角色B',
    },
    {
      text: '角色B，我们走吧！',
      voiceId: 'voice_a',
      charName: '角色A',
    },
  ]);
});

test('parseCharMapText 与 formatCharMapText：默认映射为空，支持 =、:、注释、空行与 JSON 互转', () => {
  assert.deepEqual(DEFAULT_CHAR_MAP, {});
  assert.equal(formatCharMapText(DEFAULT_CHAR_MAP), '');

  const sampleMap = { '角色A': 'voice_a', '角色B': 'voice_b' };
  assert.deepEqual(parseCharMapText(formatCharMapText(sampleMap)), sampleMap);

  const mixed = [
    '# 注释行',
    '  角色A = voice_a  ',
    '角色B: voice_b',
    '角色C：voice_c',
    '',
    '无效行没有分隔符',
  ].join('\n');

  assert.deepEqual(parseCharMapText(mixed), {
    '角色A': 'voice_a',
    '角色B': 'voice_b',
    '角色C': 'voice_c',
  });

  assert.deepEqual(
    parseCharMapText('{"Char1": "voice_1", "Char2": "voice_2"}'),
    { Char1: 'voice_1', Char2: 'voice_2' },
  );
});

test('filterStandardQuotes：仅保留标准中英文双引号，忽略 «» / 「」 / 『』', () => {
  const text = '旁白 "Hello!" «法文» 「日文」 “中文！” 『白引号』 ＂全角！＂';
  assert.equal(filterStandardQuotes(text, ' | '), 'Hello! | 中文！ | 全角！');
  assert.equal(filterStandardQuotes('只有「日文」与『白引号』'), '');
});

test('buildGsviRequestUrl：标准 GSVI 模式与 Aidub Listening 模式参数各自准确', () => {
  const stdUrl = buildGsviRequestUrl(
    {
      provider_endpoint: 'http://127.0.0.1:8080/',
      listening_mode: false,
      language: '中文',
      speed: 1.1,
      top_k: 15,
      top_p: 1,
      temperature: 1,
      batch_size: 10,
      stream: true,
    },
    '你好！',
    'voice_a',
  );
  const std = new URL(stdUrl);
  assert.equal(std.pathname, '/');
  assert.equal(std.searchParams.get('text'), '你好！');
  assert.equal(std.searchParams.get('spk'), 'voice_a');
  assert.equal(std.searchParams.get('text_language'), '中文');
  assert.equal(std.searchParams.get('parallel_infer'), '1');
  assert.equal(std.searchParams.get('split_bucket'), '1');
  assert.equal(std.searchParams.get('text_split_method'), 'cut5');
  assert.equal(std.searchParams.get('stream'), 'true');

  const listenUrl = buildGsviRequestUrl(
    {
      provider_endpoint: 'http://127.0.0.1:8080',
      listening_mode: true,
      id: 'room-42',
      dialogue: true,
      narration: false,
      stream: true,
      stream_chunk_size: 160,
    },
    '测试文本',
    'ignored_voice',
  );
  const listen = new URL(listenUrl);
  assert.equal(listen.pathname, '/listening');
  assert.equal(listen.searchParams.get('text'), '测试文本');
  assert.equal(listen.searchParams.get('id'), 'room-42');
  assert.equal(listen.searchParams.get('dialogue'), 'true');
  assert.equal(listen.searchParams.get('narration'), 'false');
  assert.equal(listen.searchParams.get('stream'), 'true');
  assert.equal(listen.searchParams.get('stream_chunk_size'), '160');
  assert.equal(listen.searchParams.get('spk'), null);
});

test('createCustomTtsPlayer：顺序播放队列、异常自动推进与中途 stop() 立即清空', () => {
  const audios = [];
  const player = createCustomTtsPlayer({
    createAudio: () => {
      const a = {
        src: '',
        playbackRate: 1,
        paused: false,
        onended: null,
        onerror: null,
        play() {
          return Promise.resolve();
        },
        pause() {
          this.paused = true;
        },
      };
      audios.push(a);
      return a;
    },
  });

  const ok = player.enqueue(
    [
      { text: '第一句！', voiceId: 'v1', charName: 'A' },
      { text: '第二句！', voiceId: 'v2', charName: 'B' },
      { text: '第三句！', voiceId: 'v3', charName: 'C' },
    ],
    {
      playbackRate: 1.25,
      buildUrl: seg => `http://tts.local/${seg.voiceId}`,
    },
  );
  assert.equal(ok, true);
  assert.equal(player.isPlaying(), true);
  assert.equal(audios.length, 1);
  assert.equal(audios[0].src, 'http://tts.local/v1');
  assert.equal(audios[0].playbackRate, 1.25);

  // 第一段结束 -> 播放第二段
  audios[0].onended();
  assert.equal(audios.length, 2);
  assert.equal(audios[1].src, 'http://tts.local/v2');

  // 中途 stop -> 清空队列，后续旧事件不再推进
  player.stop();
  assert.equal(player.isPlaying(), false);
  assert.equal(player.getQueueLength(), 0);
  assert.equal(audios[1].paused, true);
  assert.equal(audios[1].src, '');
});

test('customTts 模块契约与 .mes_narrate 捕获拦截：开启 Custom Mode 时接管点击，关闭时放行', () => {
  assert.equal(typeof st.loadTtsModule, 'function');
  assert.equal(customTts.id, 'custom-tts');
  assert.equal(CUSTOM_GSVI_PROVIDER_NAME, 'GSVI (Custom)');
  assert.deepEqual(customTts.defaultSettings.charMap, {});

  const prevAudio = globalThis.Audio;
  const played = [];
  globalThis.Audio = class MockAudio {
    set src(val) {
      this._src = val;
      if (val) played.push(val);
    }
    get src() {
      return this._src || '';
    }
    play() {
      return Promise.resolve();
    }
    pause() {}
  };

  try {
    const mockSt = {
      getContext: () => ({
        chat: [{ mes: '角色A笑道：“今天不错！”' }],
        extensionSettings: { tts: { playback_rate: 1 } },
      }),
    };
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

    // 关闭时放行
    assert.equal(
      handleNarrateButtonClickCapture(makeEvent(), {
        st: mockSt,
        settings: { customMode: false, charMap: { '角色A': 'voice_a' } },
      }),
      false,
    );
    assert.equal(prevented, false);

    // 开启时接管并拦截原生点击
    assert.equal(
      handleNarrateButtonClickCapture(makeEvent(), {
        st: mockSt,
        settings: { customMode: true, charMap: { '角色A': 'voice_a' } },
      }),
      true,
    );
    assert.equal(prevented, true);
    assert.equal(stopped, true);
    assert.equal(played.length, 1);
    assert.match(played[0], /spk=voice_a/);
    customTts.service.stop();
  } finally {
    globalThis.Audio = prevAudio;
  }
});
