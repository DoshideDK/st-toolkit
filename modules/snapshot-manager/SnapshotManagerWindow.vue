<script setup>
import { computed, nextTick, reactive, ref, toRef, watch } from 'vue';
import { TabsContent, TabsList, TabsRoot, TabsTrigger } from 'reka-ui';
import {
  BookMarked,
  Download,
  Library,
  Plug,
  PlugZap,
  Plus,
  RotateCcw,
  Upload,
  User,
  X,
} from '@lucide/vue';
import { DISPLAY_NAME, VERSION } from '../../core/meta.js';
import { clonePlainData, downloadTextFile } from '../../shared/utils.js';
import StkConfirmDialog from '../../shared/ui/StkConfirmDialog.vue';
import StkDialog from '../../shared/ui/StkDialog.vue';
import {
  collectWorldbookEntryStates,
  getAllWorldbookNames,
  getCurrentCharacterInfo,
  getCurrentConnectionProfileName,
  getGlobalWorldbookNames,
  isConnectionManagerAvailable,
  switchCharacter,
} from './worldbook.js';
import {
  COLLECTION_META,
  MODULE_TITLE,
  applyConnectionStep,
  applyWorldbookStep,
  buildBackupPayload,
  buildSavedSnapshot,
  characterBadges,
  connectionBadges,
  formatError,
  makeTimestamp,
  mergeById,
  parseImportBackup,
  safeArray,
  text,
  uniqueId,
  upsertById,
  worldbookBadges,
} from './snapshot-ops.js';
import { useFloatingWindow } from '../../shared/use-floating-window.js';
import StkWindowHandles from '../../shared/ui/StkWindowHandles.vue';
import SnapshotEditorDialog from './SnapshotEditorDialog.vue';
import SnapshotList from './SnapshotList.vue';

const WINDOW_STATE_KEY = 'wbm.window.v1';

const props = defineProps({
  ctx: { type: Object, required: true },
  open: { type: Boolean, default: false },
  openNonce: { type: Number, default: 0 },
  syncWorldbookNonce: { type: Number, default: 0 },
  syncMetaNonce: { type: Number, default: 0 },
  onDataChanged: { type: Function, default: null },
});

const emit = defineEmits(['close']);
const windowRef = ref(null);
const fileInputRef = ref(null);
const duplicateInputRef = ref(null);

function notify(message, type = 'info') {
  toastr[type](message, MODULE_TITLE);
}

function getPrefs() {
  const s = props.ctx.settings;
  if (!Array.isArray(s.worldbookPresets)) s.worldbookPresets = [];
  if (!Array.isArray(s.connectionSnapshots)) s.connectionSnapshots = [];
  if (!Array.isArray(s.characterSnapshots)) s.characterSnapshots = [];
  if (s.activeTab !== 'connections' && s.activeTab !== 'worldbooks' && s.activeTab !== 'characters') {
    s.activeTab = 'worldbooks';
  }
  return s;
}

const state = reactive({
  activeTab: getPrefs().activeTab,
  worldbookPresets: clonePlainData(getPrefs().worldbookPresets),
  connectionSnapshots: clonePlainData(getPrefs().connectionSnapshots),
  characterSnapshots: clonePlainData(getPrefs().characterSnapshots),
  names: [],
  globalNames: new Set(),
  metaTick: 0,
  busy: false,
  busyText: '',
  editorModal: null,
  duplicateModal: null,
  deleteModal: null,
  importModal: null,
});

function defaultWindowRect({ width: vw, height: vh }) {
  const gap = 12;
  const mobile = vw <= 720;
  const maxW = Math.max(1, vw - gap * 2);
  const maxH = Math.max(1, vh - gap * 2);
  const width = mobile ? maxW : Math.min(700, maxW);
  const height = mobile ? Math.min(620, maxH) : Math.min(maxH, Math.max(520, Math.round(vh * 0.82)));
  const x = mobile ? gap : Math.max(gap, vw - width - 28);
  const y = mobile ? gap : Math.max(gap, Math.round((vh - height) / 2));
  return { x, y, width, height };
}

const { winRect, hasCustomRect, draggingWindow, syncRect, resetRect, startWindowPointer } = useFloatingWindow({
  storageKey: WINDOW_STATE_KEY,
  openRef: toRef(props, 'open'),
  defaultRect: defaultWindowRect,
  minWidth: 320,
  minHeight: 280,
});

function syncFromSettings() {
  const prefs = getPrefs();
  state.activeTab = prefs.activeTab;
  state.worldbookPresets = clonePlainData(prefs.worldbookPresets);
  state.connectionSnapshots = clonePlainData(prefs.connectionSnapshots);
  state.characterSnapshots = clonePlainData(prefs.characterSnapshots);
}

function persistPrefs() {
  const prefs = getPrefs();
  prefs.activeTab = state.activeTab;
  prefs.worldbookPresets = clonePlainData(state.worldbookPresets);
  prefs.connectionSnapshots = clonePlainData(state.connectionSnapshots);
  prefs.characterSnapshots = clonePlainData(state.characterSnapshots);
  props.ctx.saveSettings();
  props.onDataChanged?.();
}

async function refreshWorldbookState() {
  state.names = getAllWorldbookNames();
  try {
    const globals = await getGlobalWorldbookNames();
    state.globalNames = new Set(safeArray(globals));
  } catch (err) {
    console.warn('[快照管理器] 读取全局世界书失败', err);
    state.globalNames = new Set();
  }
  state.metaTick += 1;
}

const connAvailable = computed(() => {
  void state.metaTick;
  return isConnectionManagerAvailable();
});

const statsText = computed(() => {
  void state.metaTick;
  const currentConn = getCurrentConnectionProfileName();
  const currentChar = getCurrentCharacterInfo();
  const connPart = currentConn ? ` · 当前连接：${currentConn}` : '';
  const charPart = currentChar ? ` · 当前角色：${currentChar.name}` : '';
  return `${state.names.length} 本世界书 · 全局启用 ${state.globalNames.size} 本${connPart}${charPart}`;
});

function getConnectionBadges(snapshot) {
  void state.metaTick;
  return connectionBadges(snapshot);
}

function getCharacterBadges(snapshot) {
  void state.metaTick;
  return characterBadges(snapshot);
}

async function openEditorModal(kind, existing = null) {
  const isUpdate = Boolean(existing);

  if (kind === 'connection') {
    if (!isConnectionManagerAvailable()) {
      notify('未检测到 SillyTavern「API 连接配置」内置扩展，请先启用该扩展。', 'error');
      return;
    }
    const currentConn = getCurrentConnectionProfileName();
    const targetConn = currentConn || (isUpdate ? text(existing.connectionProfileName).trim() : '');
    if (!targetConn) {
      notify('当前未选中 API 连接配置，请先在酒馆的「API 连接配置」中选择一个预设后再保存。', 'warning');
      return;
    }
    await refreshWorldbookState().catch(() => {});
    const currentGlobal = Array.from(state.globalNames).filter(n => state.names.includes(n));
    state.editorModal = {
      kind,
      isUpdate,
      existing,
      busy: false,
      title: isUpdate ? `更新连接预设：${existing.name}` : '保存连接预设',
      name: isUpdate ? existing.name : targetConn,
      defaultName: isUpdate ? existing.name : targetConn,
      targetConn,
      currentConn,
      currentGlobal,
      recordWorldbooks: isUpdate ? existing.recordWorldbooks !== false : true,
      recordEntries: isUpdate ? existing.recordEntries !== false : true,
    };
  } else if (kind === 'character') {
    const currentChar = getCurrentCharacterInfo();
    const targetCharName = currentChar ? currentChar.name : isUpdate ? text(existing.characterName).trim() : '';
    const targetCharAvatar = currentChar ? currentChar.avatar : isUpdate ? text(existing.characterAvatar).trim() : '';
    if (!targetCharName) {
      notify('当前未选中角色卡或处于群聊中，请先打开一个角色聊天后再保存。', 'warning');
      return;
    }
    await refreshWorldbookState().catch(() => {});
    const currentGlobal = Array.from(state.globalNames).filter(n => state.names.includes(n));
    const hasConnMgr = isConnectionManagerAvailable();
    const currentConn = hasConnMgr ? getCurrentConnectionProfileName() : '';
    const targetConn = currentConn || (isUpdate ? text(existing.connectionProfileName).trim() : '');
    const canRecordConn = Boolean(hasConnMgr && targetConn);
    state.editorModal = {
      kind,
      isUpdate,
      existing,
      busy: false,
      title: isUpdate ? `更新角色快照：${existing.name}` : '保存角色快照',
      name: isUpdate ? existing.name : targetCharName,
      defaultName: isUpdate ? existing.name : targetCharName,
      currentChar,
      targetCharName,
      targetCharAvatar,
      hasConnMgr,
      targetConn,
      canRecordConn,
      currentGlobal,
      recordConnection: canRecordConn && (isUpdate ? Boolean(existing.recordConnection) : true),
      recordWorldbooks: isUpdate ? Boolean(existing.recordWorldbooks) : true,
      recordEntries: isUpdate ? existing.recordEntries !== false : true,
    };
  } else {
    await refreshWorldbookState().catch(() => {});
    const currentGlobal = Array.from(state.globalNames).filter(n => state.names.includes(n));
    const defaultName = existing ? existing.name : `世界书组合 ${new Date().toLocaleDateString()}`;
    state.editorModal = {
      kind: 'worldbook',
      isUpdate,
      existing,
      busy: false,
      title: isUpdate ? `更新全局世界书预设：${existing.name}` : '保存全局世界书预设',
      name: defaultName,
      defaultName,
      currentGlobal,
      recordEntries: existing ? existing.recordEntries !== false : true,
    };
  }
}

async function submitEditorModal() {
  const m = state.editorModal;
  if (!m || m.busy) return;
  m.busy = true;
  try {
    const needEntries = m.kind === 'worldbook' ? Boolean(m.recordEntries) : Boolean(m.recordWorldbooks && m.recordEntries);
    const entryStates = needEntries ? await collectWorldbookEntryStates(m.currentGlobal, state.names) : {};
    const { collectionKey, label, item } = buildSavedSnapshot(m, entryStates);
    upsertById(state[collectionKey], item, m.isUpdate);
    persistPrefs();
    notify(`${m.isUpdate ? '已更新' : '已保存'}${label}：${item.name}`, 'success');
    state.editorModal = null;
  } catch (err) {
    notify(formatError(err), 'error');
    if (state.editorModal) state.editorModal.busy = false;
  }
}

async function runWithBusy(initialText, task) {
  if (state.busy) return;
  state.busy = true;
  state.busyText = initialText;
  try {
    await task();
  } catch (err) {
    notify(formatError(err), 'error');
  } finally {
    state.busy = false;
    state.busyText = '';
  }
}

async function applyWorldbookPreset(id) {
  const preset = state.worldbookPresets.find(x => x.id === id);
  if (!preset || state.busy) return;
  await runWithBusy('正在应用世界书预设…', async () => {
    const { changedEntries, missing } = await applyWorldbookStep(preset, {
      refreshWorldbookState,
      getNames: () => state.names,
    });
    const extra = missing.length ? `；${missing.length} 本已不存在` : '';
    notify(
      `已应用世界书预设：${preset.name}${preset.recordEntries ? `，更新 ${changedEntries} 条目状态` : ''}${extra}`,
      'success',
    );
  });
}

async function applyConnectionSnapshot(id) {
  const snapshot = state.connectionSnapshots.find(x => x.id === id);
  if (!snapshot || state.busy) return;
  await runWithBusy(`正在应用连接预设：${snapshot.name}…`, async () => {
    const connWarn = await applyConnectionStep(snapshot.connectionProfileName, {
      setBusyText: t => {
        state.busyText = t;
      },
    });
    const connNote = connWarn ? `；${connWarn}` : '';
    if (snapshot.recordWorldbooks !== false) {
      const { changedEntries, missing } = await applyWorldbookStep(snapshot, {
        refreshWorldbookState,
        getNames: () => state.names,
        setBusyText: t => {
          state.busyText = t;
        },
      });
      const missingNote = missing.length ? `；${missing.length} 本世界书已不存在` : '';
      notify(
        `已应用连接预设：${snapshot.name}${snapshot.recordEntries ? `，更新 ${changedEntries} 条目状态` : ''}${connNote}${missingNote}`,
        connNote ? 'warning' : 'success',
      );
    } else {
      state.metaTick += 1;
      notify(`已应用连接预设：${snapshot.name}${connNote}`, connNote ? 'warning' : 'success');
    }
  });
}

async function applyCharacterSnapshot(id) {
  const snapshot = state.characterSnapshots.find(x => x.id === id);
  if (!snapshot || state.busy) return;
  await runWithBusy(`正在应用角色快照：${snapshot.name}…`, async () => {
    const notes = [];
    let hasWarn = false;
    const charName = text(snapshot.characterName).trim();
    const charAvatar = text(snapshot.characterAvatar).trim();
    if (charName) {
      state.busyText = `正在切换角色卡：${charName}…`;
      const charRes = await switchCharacter(charName, charAvatar);
      if (charRes === 'missing') {
        notes.push(`角色卡「${charName}」已不存在`);
        hasWarn = true;
      } else if (charRes === 'busy') {
        notes.push('当前正在生成中，未能切换角色卡');
        hasWarn = true;
      }
    }
    if (snapshot.recordConnection && text(snapshot.connectionProfileName).trim()) {
      const connWarn = await applyConnectionStep(snapshot.connectionProfileName, {
        setBusyText: t => {
          state.busyText = t;
        },
      });
      if (connWarn) {
        notes.push(connWarn);
        hasWarn = true;
      }
    }
    let entrySuffix = '';
    if (snapshot.recordWorldbooks) {
      const { changedEntries, missing } = await applyWorldbookStep(snapshot, {
        refreshWorldbookState,
        getNames: () => state.names,
        setBusyText: t => {
          state.busyText = t;
        },
      });
      if (snapshot.recordEntries) entrySuffix = `，更新 ${changedEntries} 条目状态`;
      if (missing.length) notes.push(`${missing.length} 本世界书已不存在`);
    } else {
      state.metaTick += 1;
    }
    const extra = notes.length ? `；${notes.join('；')}` : '';
    notify(`已应用角色快照：${snapshot.name}${entrySuffix}${extra}`, hasWarn ? 'warning' : 'success');
  });
}

function openDuplicateModal(collectionKey, id) {
  const item = state[collectionKey].find(x => x.id === id);
  if (!item) return;
  const meta = COLLECTION_META[collectionKey];
  state.duplicateModal = {
    collectionKey,
    item: clonePlainData(item),
    title: `复制${meta.label}`,
    name: `${item.name} 副本`,
  };
}

watch(
  [() => state.duplicateModal, duplicateInputRef],
  ([modal, el]) => {
    if (!modal || !el) return;
    nextTick(() => {
      el.focus?.();
      el.select?.();
    });
  },
);

function submitDuplicateModal() {
  const m = state.duplicateModal;
  if (!m) return;
  const name = m.name.trim();
  if (!name) return;
  const meta = COLLECTION_META[m.collectionKey];
  state[m.collectionKey].push({
    ...clonePlainData(m.item),
    id: uniqueId(meta.prefix),
    name,
    createdAt: Date.now(),
    updatedAt: Date.now(),
  });
  persistPrefs();
  state.duplicateModal = null;
  notify(`已复制${meta.label}：${name}`, 'success');
}

function openDeleteModal(collectionKey, id) {
  const item = state[collectionKey].find(x => x.id === id);
  if (!item) return;
  const meta = COLLECTION_META[collectionKey];
  state.deleteModal = {
    collectionKey,
    id,
    title: `删除${meta.label}`,
    message: `确定删除「${item.name}」吗？${meta.deleteNote}`,
  };
}

function confirmDelete() {
  const m = state.deleteModal;
  if (!m) return;
  const meta = COLLECTION_META[m.collectionKey];
  state[m.collectionKey] = state[m.collectionKey].filter(x => x.id !== m.id);
  persistPrefs();
  state.deleteModal = null;
  notify(`${meta.label}已删除`, 'success');
}

function renameItem(collectionKey, id, nextName) {
  const item = state[collectionKey].find(x => x.id === id);
  if (!item) return;
  item.name = nextName;
  persistPrefs();
  notify(`已重命名为：${nextName}`, 'success');
}

function reorderItems(collectionKey, nextList) {
  state[collectionKey] = nextList;
  persistPrefs();
}

function exportPresets() {
  try {
    const backup = buildBackupPayload(state);
    downloadTextFile(`快照备份-${makeTimestamp()}.json`, JSON.stringify(backup, null, 2), 'application/json');
    notify(
      `已导出：全局世界书 ${backup.worldbookPresets.length} 个、连接预设 ${backup.connectionSnapshots.length} 个、角色快照 ${backup.characterSnapshots.length} 个`,
      'success',
    );
  } catch (err) {
    notify(formatError(err), 'error');
  }
}

async function onImportFileChange(e) {
  const file = e.target.files?.[0];
  e.target.value = '';
  if (!file) return;
  const parsed = parseImportBackup(await file.text(), state);
  if (!parsed.ok) {
    notify(parsed.error, 'error');
    return;
  }
  state.importModal = { backup: parsed.backup, summary: parsed.summary };
}

function applyImport(mode) {
  const m = state.importModal;
  if (!m) return;
  if (mode === 'replace') {
    state.worldbookPresets = m.backup.worldbookPresets;
    state.connectionSnapshots = m.backup.connectionSnapshots;
    state.characterSnapshots = m.backup.characterSnapshots;
  } else {
    state.worldbookPresets = mergeById(state.worldbookPresets, m.backup.worldbookPresets);
    state.connectionSnapshots = mergeById(state.connectionSnapshots, m.backup.connectionSnapshots);
    state.characterSnapshots = mergeById(state.characterSnapshots, m.backup.characterSnapshots);
  }
  persistPrefs();
  state.importModal = null;
  notify(
    `导入完成：全局世界书 ${state.worldbookPresets.length} 个、连接预设 ${state.connectionSnapshots.length} 个、角色快照 ${state.characterSnapshots.length} 个`,
    'success',
  );
}

watch(
  () => state.activeTab,
  tab => {
    const prefs = getPrefs();
    if (prefs.activeTab !== tab) {
      prefs.activeTab = tab;
      props.ctx.saveSettings();
    }
  },
);

watch(
  () => [props.open, props.openNonce],
  async ([isOpen]) => {
    if (isOpen) {
      syncFromSettings();
      syncRect();
      nextTick(() => {
        if (props.open && windowRef.value && !windowRef.value.contains(windowRef.value.getRootNode?.()?.activeElement)) {
          windowRef.value.focus?.({ preventScroll: true });
        }
      });
      await refreshWorldbookState().catch(err => notify(formatError(err), 'error'));
    } else {
      state.editorModal = null;
      state.duplicateModal = null;
      state.deleteModal = null;
      state.importModal = null;
    }
  },
  { immediate: true },
);

watch(
  () => props.syncWorldbookNonce,
  () => {
    if (props.open) refreshWorldbookState().catch(() => {});
  },
);

watch(
  () => props.syncMetaNonce,
  () => {
    if (props.open) state.metaTick += 1;
  },
);
</script>

<template>
  <section
    v-if="open"
    ref="windowRef"
    tabindex="-1"
    class="wbm-window stk-pop-in fixed z-[10020] flex flex-col overscroll-contain outline-none"
    :class="draggingWindow ? 'is-dragging select-none' : ''"
    :style="{
      left: `${winRect.x}px`,
      top: `${winRect.y}px`,
      width: `${winRect.width}px`,
      height: `${winRect.height}px`,
    }"
    @mousedown.stop
    @touchstart.stop
    @click.stop
    @dblclick.stop
  >
    <div class="flex min-h-0 flex-1 flex-col overflow-hidden rounded-[inherit]">
    <header
      class="wbm-header flex items-center gap-3.5 px-4 py-3.5 cursor-grab active:cursor-grabbing select-none shrink-0 touch-none"
      @pointerdown="e => startWindowPointer(e, 'move')"
      @dblclick="resetRect"
    >
      <div class="wbm-brand-icon flex h-[34px] w-[34px] shrink-0 items-center justify-center rounded-lg">
        <Library class="h-4 w-4" />
      </div>
      <div class="min-w-0 flex-1">
        <h2 class="wbm-title m-0 leading-tight">{{ MODULE_TITLE }}</h2>
        <p class="m-0 mt-0.5 truncate text-[11.5px] text-[#a69b8a]">{{ statsText }}</p>
      </div>

      <div class="flex items-center gap-1.5 shrink-0 cursor-default" @pointerdown.stop @dblclick.stop>
        <button type="button" class="wbm-btn" title="把全部预设导出为备份文件" @click="exportPresets">
          <Download class="h-3.5 w-3.5" />
          <span class="hidden sm:inline">导出</span>
        </button>
        <button type="button" class="wbm-btn" title="从备份文件导入预设" @click="fileInputRef?.click()">
          <Upload class="h-3.5 w-3.5" />
          <span class="hidden sm:inline">导入</span>
        </button>
        <button
          type="button"
          class="wbm-btn wbm-icon-only"
          :class="hasCustomRect ? 'is-reset-active' : ''"
          title="恢复默认位置与大小"
          aria-label="恢复默认位置与大小"
          @click="resetRect"
        >
          <RotateCcw class="h-3.5 w-3.5" />
        </button>
        <button type="button" class="wbm-btn wbm-icon-only" title="关闭" @click="emit('close')">
          <X class="h-4 w-4" />
        </button>
        <input
          ref="fileInputRef"
          type="file"
          class="hidden"
          accept=".json,application/json"
          @change="onImportFileChange"
        />
      </div>
    </header>

    <TabsRoot v-model="state.activeTab" class="flex flex-1 flex-col min-h-0">
      <TabsList class="wbm-tabs flex flex-wrap items-center gap-1.5 px-4 py-2 shrink-0">
        <TabsTrigger value="worldbooks" class="wbm-tab">
          <BookMarked class="h-3.5 w-3.5" />
          <span>全局世界书</span>
          <span class="wbm-tab-count">{{ state.worldbookPresets.length }}</span>
        </TabsTrigger>

        <TabsTrigger value="connections" class="wbm-tab">
          <Plug class="h-3.5 w-3.5" />
          <span>连接预设</span>
          <span class="wbm-tab-count">{{ state.connectionSnapshots.length }}</span>
        </TabsTrigger>

        <TabsTrigger value="characters" class="wbm-tab">
          <User class="h-3.5 w-3.5" />
          <span>角色快照</span>
          <span class="wbm-tab-count">{{ state.characterSnapshots.length }}</span>
        </TabsTrigger>
      </TabsList>

      <div class="wbm-body flex-1 overflow-y-auto px-4 py-4">
        <TabsContent value="worldbooks" class="flex flex-col gap-3 outline-none">
          <div class="wbm-sec-head flex items-start justify-between gap-3 pb-3">
            <div>
              <h3 class="m-0 text-[13.5px] font-semibold tracking-[0.02em] text-[#ebe4d8]">全局世界书</h3>
              <p class="m-0 mt-0.5 text-[11.5px] leading-relaxed text-[#6e6559]">
                快速切换全局启用的世界书组合，可选记录每本世界书内条目的开关与触发模式。
              </p>
            </div>
            <button type="button" class="wbm-btn is-gold shrink-0" :disabled="state.busy" @click="openEditorModal('worldbook')">
              <Plus class="h-3.5 w-3.5" />保存当前
            </button>
          </div>

          <SnapshotList
            :items="state.worldbookPresets"
            :badges-for="worldbookBadges"
            :busy="state.busy"
            empty-text="暂无全局世界书预设，点击右上角「保存当前」创建"
            apply-title="一键应用此世界书预设"
            update-title="用当前状态更新此预设"
            @apply="applyWorldbookPreset"
            @update="id => openEditorModal('worldbook', state.worldbookPresets.find(x => x.id === id))"
            @duplicate="id => openDuplicateModal('worldbookPresets', id)"
            @delete="id => openDeleteModal('worldbookPresets', id)"
            @rename="(id, name) => renameItem('worldbookPresets', id, name)"
            @reorder="next => reorderItems('worldbookPresets', next)"
          >
            <template #empty-icon><BookMarked class="h-5 w-5 text-[#c9a25e] opacity-55" /></template>
          </SnapshotList>
        </TabsContent>

        <TabsContent value="connections" class="flex flex-col gap-3 outline-none">
          <div class="wbm-sec-head flex items-start justify-between gap-3 pb-3">
            <div>
              <h3 class="m-0 text-[13.5px] font-semibold tracking-[0.02em] text-[#ebe4d8]">连接预设</h3>
              <p class="m-0 mt-0.5 text-[11.5px] leading-relaxed text-[#6e6559]">
                记录当前选中的 API 连接配置名称，可选附带全局世界书组合与条目状态，一键切换。
              </p>
            </div>
            <button
              type="button"
              class="wbm-btn is-gold shrink-0"
              :disabled="state.busy || !connAvailable"
              @click="openEditorModal('connection')"
            >
              <Plus class="h-3.5 w-3.5" />保存当前
            </button>
          </div>

          <div
            v-if="!connAvailable"
            class="flex flex-col items-center justify-center gap-2 rounded-lg border border-dashed border-[rgba(214,188,148,0.2)] bg-[rgba(255,248,235,0.012)] px-5 py-8 text-center text-xs text-[#6e6559]"
          >
            <PlugZap class="h-5 w-5 text-[#c9a25e] opacity-55" />
            <span>未启用 SillyTavern 内置「API 连接配置」扩展，请先在酒馆扩展中启用</span>
          </div>

          <SnapshotList
            v-else
            :items="state.connectionSnapshots"
            :badges-for="getConnectionBadges"
            :busy="state.busy"
            empty-text="暂无连接预设，先在酒馆选择 API 连接配置后点击「保存当前」"
            apply-title="一键应用此连接预设"
            update-title="用当前状态更新此连接预设"
            @apply="applyConnectionSnapshot"
            @update="id => openEditorModal('connection', state.connectionSnapshots.find(x => x.id === id))"
            @duplicate="id => openDuplicateModal('connectionSnapshots', id)"
            @delete="id => openDeleteModal('connectionSnapshots', id)"
            @rename="(id, name) => renameItem('connectionSnapshots', id, name)"
            @reorder="next => reorderItems('connectionSnapshots', next)"
          >
            <template #empty-icon><Plug class="h-5 w-5 text-[#c9a25e] opacity-55" /></template>
          </SnapshotList>
        </TabsContent>

        <TabsContent value="characters" class="flex flex-col gap-3 outline-none">
          <div class="wbm-sec-head flex items-start justify-between gap-3 pb-3">
            <div>
              <h3 class="m-0 text-[13.5px] font-semibold tracking-[0.02em] text-[#ebe4d8]">角色快照</h3>
              <p class="m-0 mt-0.5 text-[11.5px] leading-relaxed text-[#6e6559]">
                记录当前角色卡名称，不记录角色自身绑定的世界书，可选附带连接预设与全局世界书，应用时自动切换至该角色聊天。
              </p>
            </div>
            <button type="button" class="wbm-btn is-gold shrink-0" :disabled="state.busy" @click="openEditorModal('character')">
              <Plus class="h-3.5 w-3.5" />保存当前
            </button>
          </div>

          <SnapshotList
            :items="state.characterSnapshots"
            :badges-for="getCharacterBadges"
            :busy="state.busy"
            empty-text="暂无角色快照，打开任意角色聊天后点击右上角「保存当前」"
            apply-title="一键应用并切到该角色聊天"
            update-title="用当前状态更新此角色快照"
            @apply="applyCharacterSnapshot"
            @update="id => openEditorModal('character', state.characterSnapshots.find(x => x.id === id))"
            @duplicate="id => openDuplicateModal('characterSnapshots', id)"
            @delete="id => openDeleteModal('characterSnapshots', id)"
            @rename="(id, name) => renameItem('characterSnapshots', id, name)"
            @reorder="next => reorderItems('characterSnapshots', next)"
          >
            <template #empty-icon><User class="h-5 w-5 text-[#c9a25e] opacity-55" /></template>
          </SnapshotList>
        </TabsContent>
      </div>
    </TabsRoot>

    <footer class="wbm-footer flex items-center justify-between px-4 py-2 text-[11px] shrink-0">
      <span class="inline-flex items-center gap-1.5">
        <span class="h-1.5 w-1.5 rounded-full bg-[#c9a25e]" :class="state.busy ? 'animate-pulse' : 'opacity-80'" />
        <span>{{ state.busy ? state.busyText || '操作中…' : '就绪' }}</span>
      </span>
      <span class="tabular-nums">{{ DISPLAY_NAME }} · v{{ VERSION }}</span>
    </footer>
    </div>

    <StkWindowHandles accent-color="#c9a25e" @start="startWindowPointer" />
  </section>

  <SnapshotEditorDialog
    :modal="state.editorModal"
    @close="state.editorModal = null"
    @submit="submitEditorModal"
  />

  <StkDialog
    :open="Boolean(state.duplicateModal)"
    :title="state.duplicateModal?.title || '复制'"
    :z-index="10055"
    content-class="w-[min(400px,92vw)]"
    @update:open="val => { if (!val) state.duplicateModal = null; }"
  >
    <form v-if="state.duplicateModal" class="flex flex-col gap-1.5 px-4 py-4 text-xs" @submit.prevent="submitDuplicateModal">
      <label class="text-xs font-medium text-fg-muted">新名称</label>
      <input ref="duplicateInputRef" v-model="state.duplicateModal.name" type="text" class="stk-input py-2" />
    </form>
    <template #footer>
      <button type="button" class="wbm-btn" @click="state.duplicateModal = null">取消</button>
      <button type="button" class="wbm-btn is-gold" @click="submitDuplicateModal">复制</button>
    </template>
  </StkDialog>

  <StkConfirmDialog
    :open="Boolean(state.deleteModal)"
    :title="state.deleteModal?.title || '确认删除'"
    :message="state.deleteModal?.message || ''"
    confirm-text="删除"
    :danger="true"
    @update:open="val => { if (!val) state.deleteModal = null; }"
    @confirm="confirmDelete"
  />

  <StkDialog
    :open="Boolean(state.importModal)"
    title="导入预设备份"
    :z-index="10055"
    content-class="w-[min(460px,92vw)]"
    @update:open="val => { if (!val) state.importModal = null; }"
  >
    <div v-if="state.importModal" class="px-4 py-4 text-xs leading-relaxed text-fg whitespace-pre-wrap">
      {{ state.importModal.summary }}
    </div>
    <template #footer>
      <button type="button" class="wbm-btn" @click="state.importModal = null">取消</button>
      <button type="button" class="stk-btn-danger" @click="applyImport('replace')">覆盖导入</button>
      <button type="button" class="wbm-btn is-gold" @click="applyImport('merge')">合并导入</button>
    </template>
  </StkDialog>
</template>

<style scoped>
.wbm-window {
  color: #ebe4d8;
  font-size: 13.5px;
  border-radius: 10px;
  border: 1px solid rgba(214, 188, 148, 0.2);
  background: radial-gradient(120% 90% at 50% 0%, rgba(201, 162, 94, 0.065) 0%, transparent 65%), #151311;
  box-shadow:
    0 28px 80px rgba(0, 0, 0, 0.72),
    0 4px 18px rgba(0, 0, 0, 0.45),
    inset 0 1px 0 rgba(255, 244, 224, 0.06);
  transition: box-shadow 0.22s cubic-bezier(0.22, 1, 0.36, 1), border-color 0.22s ease;
}

.wbm-window::before {
  content: '';
  position: absolute;
  inset: 0 0 auto 0;
  height: 1px;
  pointer-events: none;
  background: linear-gradient(90deg, transparent 5%, rgba(201, 162, 94, 0.55) 50%, transparent 95%);
}

.wbm-window.is-dragging {
  border-color: rgba(201, 162, 94, 0.38);
  box-shadow:
    0 36px 96px rgba(0, 0, 0, 0.82),
    0 8px 28px rgba(0, 0, 0, 0.55),
    inset 0 1px 0 rgba(255, 244, 224, 0.09);
}

.wbm-header {
  border-bottom: 1px solid rgba(214, 188, 148, 0.1);
  background: rgba(255, 248, 235, 0.015);
}

.wbm-brand-icon {
  color: #dfc082;
  background: linear-gradient(180deg, rgba(201, 162, 94, 0.16), rgba(201, 162, 94, 0.06));
  border: 1px solid rgba(201, 162, 94, 0.32);
  box-shadow: inset 0 1px 0 rgba(255, 244, 224, 0.12);
}

.wbm-title {
  font-size: 15.5px;
  font-weight: 600;
  letter-spacing: 0.03em;
  color: #ebe4d8;
  font-family: 'Noto Serif SC', 'Songti SC', 'STSong', Georgia, serif;
}

.wbm-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 5px;
  padding: 7px 11px;
  border-radius: 6px;
  border: 1px solid rgba(214, 188, 148, 0.2);
  background: rgba(255, 248, 235, 0.03);
  color: #a69b8a;
  font-size: 12.5px;
  line-height: 1;
  cursor: pointer;
  white-space: nowrap;
  transition: background 0.16s ease, border-color 0.16s ease, color 0.16s ease, transform 0.1s ease;
}

.wbm-btn:hover:not(:disabled) {
  background: rgba(255, 248, 235, 0.07);
  border-color: rgba(214, 188, 148, 0.34);
  color: #ebe4d8;
}

.wbm-btn:active:not(:disabled) {
  transform: translateY(1px);
}

.wbm-btn:disabled {
  opacity: 0.4;
  cursor: not-allowed;
}

.wbm-btn.wbm-icon-only {
  width: 30px;
  height: 30px;
  padding: 0;
}

.wbm-btn.is-gold {
  background: linear-gradient(180deg, #cfb072 0%, #b8914d 100%);
  border-color: #d9bc82;
  color: #17130e;
  font-weight: 600;
  box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.28), 0 2px 6px rgba(0, 0, 0, 0.3);
}

.wbm-btn.is-gold:hover:not(:disabled) {
  background: linear-gradient(180deg, #d8ba7e 0%, #c39c57 100%);
  border-color: #e4ca94;
  color: #120f0a;
}

.wbm-tabs {
  border-bottom: 1px solid rgba(214, 188, 148, 0.1);
  background: rgba(0, 0, 0, 0.14);
}

.wbm-tab {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 6px 12px;
  border-radius: 6px;
  border: 1px solid transparent;
  background: transparent;
  color: #a69b8a;
  font-size: 12.5px;
  font-weight: 500;
  cursor: pointer;
  transition: background 0.16s ease, border-color 0.16s ease, color 0.16s ease;
}

.wbm-tab:hover {
  background: rgba(255, 248, 235, 0.05);
  color: #ebe4d8;
}

.wbm-tab[data-state='active'] {
  background: rgba(201, 162, 94, 0.14);
  border-color: rgba(201, 162, 94, 0.34);
  color: #dfc082;
}

.wbm-tab-count {
  font-size: 11px;
  padding: 0 5px;
  border-radius: 999px;
  background: rgba(255, 248, 235, 0.06);
  color: #a69b8a;
  font-variant-numeric: tabular-nums;
}

.wbm-tab[data-state='active'] .wbm-tab-count {
  background: rgba(201, 162, 94, 0.22);
  color: #dfc082;
}

.wbm-sec-head {
  border-bottom: 1px solid rgba(214, 188, 148, 0.1);
}

.wbm-body::-webkit-scrollbar-thumb {
  background: rgba(214, 188, 148, 0.16);
}

.wbm-body::-webkit-scrollbar-thumb:hover {
  background: rgba(214, 188, 148, 0.28);
}

.wbm-footer {
  border-top: 1px solid rgba(214, 188, 148, 0.1);
  background: rgba(0, 0, 0, 0.18);
  color: #6e6559;
}

.wbm-btn.is-reset-active {
  border-color: rgba(201, 162, 94, 0.42);
  color: #dfc082;
}
</style>
