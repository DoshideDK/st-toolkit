/**
 * TTS Gateway 声明式设置面板（纯听书模式：管理网关连接、后端预设与客户端播报偏好）。
 */

import {
  AUDIO_FORMATS,
  DEFAULT_GATEWAY_SETTINGS,
  fetchListeningPresets,
} from './gateway-client.js';

export function createTtsSettingsSchema(
  ctx,
  {
    getGatewaySettings,
    getChatPresetId,
    setChatPresetId,
    onPresetSyncRegister,
  } = {},
) {
  let cachedPresets = [];
  let gatewayStatus = '未连接';
  let refreshing = false;
  let debounceTimer = null;

  const presetOptions = () => cachedPresets.map(p => ({ value: p.id, label: p.name }));

  const refreshGatewayData = async () => {
    refreshing = true;
    gatewayStatus = '正在连接网关...';
    ctx.refreshSettings();
    try {
      const cfg = getGatewaySettings?.(ctx.settings) || DEFAULT_GATEWAY_SETTINGS;
      cachedPresets = await fetchListeningPresets(cfg);
      gatewayStatus = `已连接：${cachedPresets.length} 个听书预设`;
    } catch (err) {
      gatewayStatus = `连接异常：${err?.message || err}`;
    } finally {
      refreshing = false;
      ctx.refreshSettings();
    }
  };

  const scheduleRefresh = () => {
    if (debounceTimer) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => {
      debounceTimer = null;
      void refreshGatewayData();
    }, 350);
  };

  onPresetSyncRegister?.(() => ctx.refreshSettings());

  return {
    onExpand: () => refreshGatewayData(),
    cleanup: () => {
      if (debounceTimer) {
        clearTimeout(debounceTimer);
        debounceTimer = null;
      }
    },
    items: [
      {
        type: 'grid',
        cols: 2,
        compact: true,
        label: '网关连接',
        action: {
          icon: 'rotate',
          title: '刷新预设列表',
          disabled: () => refreshing,
          spinning: () => refreshing,
          onClick: () => void refreshGatewayData(),
        },
        hint: () => gatewayStatus,
        items: [
          {
            type: 'text',
            key: 'endpoint',
            defaultValue: DEFAULT_GATEWAY_SETTINGS.endpoint,
            placeholder: 'http://127.0.0.1:8000',
            trim: true,
            onChange: scheduleRefresh,
          },
          {
            type: 'password',
            key: 'auth_token',
            defaultValue: '',
            placeholder: 'API Token，可选',
            trim: true,
            onChange: scheduleRefresh,
          },
        ],
      },
      {
        type: 'grid',
        cols: 2,
        compact: true,
        label: '听书预设',
        items: [
          {
            type: 'select',
            key: 'presetId',
            defaultValue: '',
            emptyLabel: '全局：未选预设',
            searchable: true,
            searchPlaceholder: '搜索预设...',
            options: presetOptions,
          },
          {
            type: 'select',
            emptyLabel: '本聊：跟随全局',
            searchable: true,
            searchPlaceholder: '搜索预设...',
            align: 'end',
            options: presetOptions,
            get: () => getChatPresetId?.(ctx.st) || '',
            set: nextId => setChatPresetId?.(ctx.st, nextId),
          },
        ],
      },
      { type: 'divider' },
      {
        type: 'grid',
        cols: 2,
        compact: true,
        label: '格式 / 播报队列',
        items: [
          {
            type: 'select',
            key: 'format',
            defaultValue: DEFAULT_GATEWAY_SETTINGS.format,
            searchable: false,
            options: AUDIO_FORMATS.map(fmt => ({ value: fmt, label: fmt.toUpperCase() })),
          },
          {
            type: 'select',
            align: 'end',
            searchable: false,
            options: [
              { value: 'interrupt', label: '插队' },
              { value: 'queue', label: '排队' },
            ],
            get: s => (s.queueMode === 'queue' ? 'queue' : 'interrupt'),
            set: (val, s) => {
              s.queueMode = val === 'queue' ? 'queue' : 'interrupt';
              ctx.saveSettings();
            },
          },
        ],
      },
      { type: 'switch', key: 'stream', title: '流式播放', defaultValue: true },
      { type: 'switch', key: 'autoPlay', title: '自动播报', defaultValue: true },
      { type: 'switch', key: 'narrateUser', title: '播报用户消息', defaultValue: false },
    ],
  };
}
