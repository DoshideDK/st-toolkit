<script setup>
import { computed, nextTick, reactive, ref, watch } from 'vue';
import { useWindowSize } from '@vueuse/core';
import { TabsContent, TabsList, TabsRoot, TabsTrigger } from 'reka-ui';
import {
  BookMarked,
  Download,
  Library,
  Plug,
  PlugZap,
  Plus,
  Upload,
  User,
  X,
} from '@lucide/vue';
import { DISPLAY_NAME, VERSION } from '../../core/meta.js';
import StkConfirmDialog from '../../shared/ui/StkConfirmDialog.vue';
import StkDialog from '../../shared/ui/StkDialog.vue';
import StkSwitch from '../../shared/ui/StkSwitch.vue';
import {
  applyWorldbookSnapshot,
  collectWorldbookEntryStates,
  getAllWorldbookNames,
  getCurrentCharacterInfo,
  getCurrentConnectionProfileName,
  getGlobalWorldbookNames,
  hasCharacter,
  hasConnectionProfileName,
  isConnectionManagerAvailable,
  switchCharacter,
  switchConnectionProfile,
} from './worldbook.js';
import SnapshotList from './SnapshotList.vue';

const MODULE_TITLE = '快照管理器';
const PRESET_BACKUP_TYPE = 'worldbook-presets-backup';
const WINDOW_GAP = 12;
const WINDOW_MIN_WIDTH = 320;
const WINDOW_MIN_HEIGHT = 280;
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
const { width: viewportWidth, height: viewportHeight } = useWindowSize();

const fileInputRef = ref(null);
const modalInputRef = ref(null);

function uniqueId(prefix) {
  return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
}

function text(val) {
  return val === undefined || val === null ? '' : String(val);
}

function safeArray(val) {
  return Array.isArray(val) ? val : [];
}

function notify(message, type = 'info') {
  toastr[type](message, MODULE_TITLE);
}

function formatError(err) {
  if (!err) return '未知错误';
  return typeof err === 'string' ? err : err.message || String(err);
}

function makeTimestamp() {
  const d = new Date();
  const pad = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}`;
}

function downloadFile(filename, content, mime = 'application/json') {
  try {
    const blob = new Blob([content], { type: `${mime};charset=utf-8` });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 3000);
  } catch (err) {
    notify(`下载失败：${formatError(err)}`, 'error');
  }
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
  worldbookPresets: getPrefs().worldbookPresets.slice(),
  connectionSnapshots: getPrefs().connectionSnapshots.slice(),
  characterSnapshots: getPrefs().characterSnapshots.slice(),
  names: [],
  globalNames: new Set(),
  metaTick: 0,
  busy: false,
  busyText: '',
  draggingWindow: false,
  // 子弹窗状态
  editorModal: null,
  duplicateModal: null,
  deleteModal: null,
  importModal: null,
});

function syncFromSettings() {
  const prefs = getPrefs();
  state.activeTab = prefs.activeTab;
  state.worldbookPresets = prefs.worldbookPresets.slice();
  state.connectionSnapshots = prefs.connectionSnapshots.slice();
  state.characterSnapshots = prefs.characterSnapshots.slice();
}

function persistPrefs() {
  const prefs = getPrefs();
  prefs.activeTab = state.activeTab;
  prefs.worldbookPresets = state.worldbookPresets.slice();
  prefs.connectionSnapshots = state.connectionSnapshots.slice();
  prefs.characterSnapshots = state.characterSnapshots.slice();
  props.ctx.saveSettings();
  props.onDataChanged?.();
}

// ==================== 浮动窗口几何 ====================

function clampRect(rect) {
  const vw = viewportWidth.value || 1024;
  const vh = viewportHeight.value || 768;
  const maxW = Math.max(1, vw - WINDOW_GAP * 2);
  const maxH = Math.max(1, vh - WINDOW_GAP * 2);
  const minW = Math.min(WINDOW_MIN_WIDTH, maxW);
  const minH = Math.min(WINDOW_MIN_HEIGHT, maxH);
  const width = Math.min(Math.max(rect.width, minW), maxW);
  const height = Math.min(Math.max(rect.height, minH), maxH);
  const maxX = Math.max(WINDOW_GAP, vw - WINDOW_GAP - width);
  const maxY = Math.max(WINDOW_GAP, vh - WINDOW_GAP - height);
  return {
    x: Math.min(Math.max(rect.x, WINDOW_GAP), maxX),
    y: Math.min(Math.max(rect.y, WINDOW_GAP), maxY),
    width,
    height,
  };
}

function defaultRect() {
  const vw = viewportWidth.value || 1024;
  const vh = viewportHeight.value || 768;
  const mobile = vw <= 720;
  const maxW = Math.max(1, vw - WINDOW_GAP * 2);
  const maxH = Math.max(1, vh - WINDOW_GAP * 2);
  const width = mobile ? maxW : Math.min(700, maxW);
  const height = mobile ? Math.min(620, maxH) : Math.min(maxH, Math.max(520, Math.round(vh * 0.8)));
  const x = mobile ? WINDOW_GAP : Math.max(WINDOW_GAP, vw - width - 28);
  const y = mobile ? WINDOW_GAP : Math.max(WINDOW_GAP, Math.round((vh - height) / 2));
  return clampRect({ x, y, width, height });
}

function loadSavedRect() {
  try {
    const saved = JSON.parse(window.localStorage.getItem(WINDOW_STATE_KEY) || 'null');
    if (saved && [saved.x, saved.y, saved.width, saved.height].every(v => Number.isFinite(Number(v)))) {
      return clampRect({
        x: Number(saved.x),
        y: Number(saved.y),
        width: Number(saved.width),
        height: Number(saved.height),
      });
    }
  } catch {
    // ignore
  }
  return defaultRect();
}

const winRect = reactive(loadSavedRect());

function saveWinRect() {
  try {
    window.localStorage.setItem(WINDOW_STATE_KEY, JSON.stringify({ ...winRect }));
  } catch {
    // ignore
  }
}

watch([viewportWidth, viewportHeight], () => {
  if (!props.open) return;
  Object.assign(winRect, clampRect(winRect));
});

function startWindowPointer(event, mode) {
  if (!event.isPrimary || event.button !== 0) return;
  event.preventDefault();
  const pointerId = event.pointerId;
  const handle = event.currentTarget;
  const start = { ...winRect, cx: event.clientX, cy: event.clientY };
  state.draggingWindow = true;

  const onMove = move => {
    if (move.pointerId !== pointerId) return;
    move.preventDefault();
    const dx = move.clientX - start.cx;
    const dy = move.clientY - start.cy;
    Object.assign(
      winRect,
      clampRect(
        mode === 'resize'
          ? { ...start, width: start.width + dx, height: start.height + dy }
          : { ...start, x: start.x + dx, y: start.y + dy },
      ),
    );
  };

  const onEnd = () => {
    document.removeEventListener('pointermove', onMove);
    document.removeEventListener('pointerup', onEnd);
    document.removeEventListener('pointercancel', onEnd);
    if (handle?.hasPointerCapture?.(pointerId)) handle.releasePointerCapture(pointerId);
    state.draggingWindow = false;
    saveWinRect();
  };

  document.addEventListener('pointermove', onMove);
  document.addEventListener('pointerup', onEnd);
  document.addEventListener('pointercancel', onEnd);
  handle?.setPointerCapture?.(pointerId);
}

// ==================== 数据同步与徽章 ====================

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

function worldbookBadges(preset) {
  const globalCount = safeArray(preset.global).length;
  const stateBooks =
    preset.entryStates && typeof preset.entryStates === 'object' ? Object.keys(preset.entryStates).length : 0;
  return [
    { label: `全局 ${globalCount} 本`, variant: 'gold' },
    { label: preset.recordEntries ? `含条目状态 · ${stateBooks} 本` : '仅切换世界书' },
  ];
}

function connectionBadges(snapshot) {
  void state.metaTick;
  const connName = text(snapshot.connectionProfileName).trim();
  const exists = hasConnectionProfileName(connName);
  const badges = [
    connName
      ? exists
        ? { label: `连接: ${connName}`, variant: 'conn', title: `API 连接配置：${connName}` }
        : { label: `${connName} · 不存在`, variant: 'faint', title: '酒馆中未找到此连接配置' }
      : { label: '未记录连接', variant: 'faint' },
  ];
  if (snapshot.recordWorldbooks === false) {
    badges.push({ label: '仅切换预设' });
  } else {
    const globalCount = safeArray(snapshot.global).length;
    const stateBooks =
      snapshot.entryStates && typeof snapshot.entryStates === 'object' ? Object.keys(snapshot.entryStates).length : 0;
    badges.push({ label: `全局 ${globalCount} 本`, variant: 'gold' });
    badges.push({ label: snapshot.recordEntries ? `含条目状态 · ${stateBooks} 本` : '不含条目状态' });
  }
  return badges;
}

function characterBadges(snapshot) {
  void state.metaTick;
  const charName = text(snapshot.characterName).trim();
  const charAvatar = text(snapshot.characterAvatar).trim();
  const exists = hasCharacter(charName, charAvatar);
  const badges = [
    charName
      ? exists
        ? { label: `角色: ${charName}`, variant: 'char', title: `角色卡：${charName}` }
        : { label: `${charName} · 不存在`, variant: 'faint', title: '酒馆中未找到此角色卡' }
      : { label: '未记录角色', variant: 'faint' },
  ];
  if (snapshot.recordConnection && text(snapshot.connectionProfileName).trim()) {
    const connName = text(snapshot.connectionProfileName).trim();
    const connExists = hasConnectionProfileName(connName);
    badges.push(
      connExists
        ? { label: `连接: ${connName}`, variant: 'conn' }
        : { label: `${connName} · 不存在`, variant: 'faint' },
    );
  }
  if (snapshot.recordWorldbooks) {
    const globalCount = safeArray(snapshot.global).length;
    const stateBooks =
      snapshot.entryStates && typeof snapshot.entryStates === 'object' ? Object.keys(snapshot.entryStates).length : 0;
    badges.push({ label: `全局 ${globalCount} 本`, variant: 'gold' });
    badges.push({ label: snapshot.recordEntries ? `含条目状态 · ${stateBooks} 本` : '不含条目状态' });
  }
  if (badges.length === 1) badges.push({ label: '仅切换角色' });
  return badges;
}

// ==================== 编辑器弹窗（保存/更新三类快照） ====================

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

  await nextTick();
  modalInputRef.value?.focus();
  modalInputRef.value?.select();
}

async function submitEditorModal() {
  const m = state.editorModal;
  if (!m || m.busy) return;
  m.busy = true;
  try {
    const name = m.name.trim() || m.defaultName;
    if (m.kind === 'worldbook') {
      const entryStates = m.recordEntries ? await collectWorldbookEntryStates(m.currentGlobal, state.names) : {};
      const preset = {
        id: m.isUpdate ? m.existing.id : uniqueId('wbp'),
        name,
        global: m.currentGlobal.slice(),
        entryStates,
        recordEntries: Boolean(m.recordEntries),
        source: 'global',
        createdAt: m.isUpdate ? m.existing.createdAt : Date.now(),
        updatedAt: Date.now(),
      };
      if (m.isUpdate) {
        const idx = state.worldbookPresets.findIndex(x => x.id === m.existing.id);
        if (idx !== -1) state.worldbookPresets[idx] = preset;
      } else {
        state.worldbookPresets.push(preset);
      }
      persistPrefs();
      notify(`${m.isUpdate ? '已更新' : '已保存'}全局世界书预设：${name}`, 'success');
    } else if (m.kind === 'connection') {
      const recEntries = Boolean(m.recordWorldbooks && m.recordEntries);
      const entryStates = recEntries ? await collectWorldbookEntryStates(m.currentGlobal, state.names) : {};
      const snapshot = {
        id: m.isUpdate ? m.existing.id : uniqueId('cps'),
        name,
        connectionProfileName: m.targetConn,
        recordWorldbooks: Boolean(m.recordWorldbooks),
        global: m.recordWorldbooks ? m.currentGlobal.slice() : [],
        entryStates,
        recordEntries: recEntries,
        createdAt: m.isUpdate ? m.existing.createdAt : Date.now(),
        updatedAt: Date.now(),
      };
      if (m.isUpdate) {
        const idx = state.connectionSnapshots.findIndex(x => x.id === m.existing.id);
        if (idx !== -1) state.connectionSnapshots[idx] = snapshot;
      } else {
        state.connectionSnapshots.push(snapshot);
      }
      persistPrefs();
      notify(`${m.isUpdate ? '已更新' : '已保存'}连接预设：${name}`, 'success');
    } else {
      const recConn = Boolean(m.canRecordConn && m.recordConnection);
      const recWb = Boolean(m.recordWorldbooks);
      const recEntries = Boolean(recWb && m.recordEntries);
      const entryStates = recEntries ? await collectWorldbookEntryStates(m.currentGlobal, state.names) : {};
      const snapshot = {
        id: m.isUpdate ? m.existing.id : uniqueId('chs'),
        name,
        characterName: m.targetCharName,
        characterAvatar: m.targetCharAvatar,
        recordConnection: recConn,
        connectionProfileName: recConn ? m.targetConn : '',
        recordWorldbooks: recWb,
        global: recWb ? m.currentGlobal.slice() : [],
        entryStates,
        recordEntries: recEntries,
        createdAt: m.isUpdate ? m.existing.createdAt : Date.now(),
        updatedAt: Date.now(),
      };
      if (m.isUpdate) {
        const idx = state.characterSnapshots.findIndex(x => x.id === m.existing.id);
        if (idx !== -1) state.characterSnapshots[idx] = snapshot;
      } else {
        state.characterSnapshots.push(snapshot);
      }
      persistPrefs();
      notify(`${m.isUpdate ? '已更新' : '已保存'}角色快照：${name}`, 'success');
    }
    state.editorModal = null;
  } catch (err) {
    notify(formatError(err), 'error');
    if (state.editorModal) state.editorModal.busy = false;
  }
}

// ==================== 应用快照 ====================

async function applyWorldbookPreset(id) {
  const preset = state.worldbookPresets.find(x => x.id === id);
  if (!preset || state.busy) return;
  await refreshWorldbookState().catch(() => {});
  state.busy = true;
  state.busyText = '正在应用世界书预设…';
  try {
    const { changedEntries, missing } = await applyWorldbookSnapshot(preset, state.names);
    await refreshWorldbookState();
    const extra = missing.length ? `；${missing.length} 本已不存在` : '';
    notify(
      `已应用世界书预设：${preset.name}${preset.recordEntries ? `，更新 ${changedEntries} 条目状态` : ''}${extra}`,
      'success',
    );
  } catch (err) {
    notify(formatError(err), 'error');
  } finally {
    state.busy = false;
    state.busyText = '';
  }
}

async function applyConnectionSnapshot(id) {
  const snapshot = state.connectionSnapshots.find(x => x.id === id);
  if (!snapshot || state.busy) return;
  state.busy = true;
  state.busyText = `正在应用连接预设：${snapshot.name}…`;
  try {
    const connName = text(snapshot.connectionProfileName).trim();
    let connNote = '';
    if (connName) {
      if (!isConnectionManagerAvailable()) connNote = '；未启用 API 连接配置扩展';
      else if (!hasConnectionProfileName(connName)) connNote = `；连接配置「${connName}」已不存在`;
      else {
        state.busyText = `正在切换连接配置：${connName}…`;
        await switchConnectionProfile(connName);
      }
    }
    if (snapshot.recordWorldbooks !== false) {
      state.busyText = '正在应用全局世界书…';
      await refreshWorldbookState().catch(() => {});
      const { changedEntries, missing } = await applyWorldbookSnapshot(snapshot, state.names);
      await refreshWorldbookState();
      const missingNote = missing.length ? `；${missing.length} 本世界书已不存在` : '';
      notify(
        `已应用连接预设：${snapshot.name}${snapshot.recordEntries ? `，更新 ${changedEntries} 条目状态` : ''}${connNote}${missingNote}`,
        connNote ? 'warning' : 'success',
      );
    } else {
      state.metaTick += 1;
      notify(`已应用连接预设：${snapshot.name}${connNote}`, connNote ? 'warning' : 'success');
    }
  } catch (err) {
    notify(`应用失败：${formatError(err)}`, 'error');
  } finally {
    state.busy = false;
    state.busyText = '';
  }
}

async function applyCharacterSnapshot(id) {
  const snapshot = state.characterSnapshots.find(x => x.id === id);
  if (!snapshot || state.busy) return;
  state.busy = true;
  state.busyText = `正在应用角色快照：${snapshot.name}…`;
  try {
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
      const connName = text(snapshot.connectionProfileName).trim();
      if (!isConnectionManagerAvailable()) {
        notes.push('未启用 API 连接配置扩展');
        hasWarn = true;
      } else if (!hasConnectionProfileName(connName)) {
        notes.push(`连接配置「${connName}」已不存在`);
        hasWarn = true;
      } else {
        state.busyText = `正在切换连接配置：${connName}…`;
        await switchConnectionProfile(connName);
      }
    }
    let entrySuffix = '';
    if (snapshot.recordWorldbooks) {
      state.busyText = '正在应用全局世界书…';
      await refreshWorldbookState().catch(() => {});
      const { changedEntries, missing } = await applyWorldbookSnapshot(snapshot, state.names);
      await refreshWorldbookState();
      if (snapshot.recordEntries) entrySuffix = `，更新 ${changedEntries} 条目状态`;
      if (missing.length) notes.push(`${missing.length} 本世界书已不存在`);
    } else {
      state.metaTick += 1;
    }
    const extra = notes.length ? `；${notes.join('；')}` : '';
    notify(`已应用角色快照：${snapshot.name}${entrySuffix}${extra}`, hasWarn ? 'warning' : 'success');
  } catch (err) {
    notify(`应用失败：${formatError(err)}`, 'error');
  } finally {
    state.busy = false;
    state.busyText = '';
  }
}

// ==================== 复制 / 删除 / 重命名 / 排序 ====================

const COLLECTION_META = {
  worldbookPresets: { prefix: 'wbp', label: '全局世界书预设', deleteNote: '' },
  connectionSnapshots: { prefix: 'cps', label: '连接预设', deleteNote: '不会影响酒馆的 API 连接配置。' },
  characterSnapshots: { prefix: 'chs', label: '角色快照', deleteNote: '不会影响角色卡本身与聊天记录。' },
};

async function openDuplicateModal(collectionKey, id) {
  const item = state[collectionKey].find(x => x.id === id);
  if (!item) return;
  const meta = COLLECTION_META[collectionKey];
  state.duplicateModal = {
    collectionKey,
    item,
    title: `复制${meta.label}`,
    name: `${item.name} 副本`,
  };
  await nextTick();
  modalInputRef.value?.focus();
  modalInputRef.value?.select();
}

function submitDuplicateModal() {
  const m = state.duplicateModal;
  if (!m) return;
  const name = m.name.trim();
  if (!name) return;
  const meta = COLLECTION_META[m.collectionKey];
  state[m.collectionKey].push({
    ...structuredClone(m.item),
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

// ==================== 导出 / 导入 ====================

function exportPresets() {
  try {
    const backup = {
      type: PRESET_BACKUP_TYPE,
      version: 3,
      script: MODULE_TITLE,
      exportedAt: new Date().toISOString(),
      worldbookPresets: structuredClone(state.worldbookPresets),
      connectionSnapshots: structuredClone(state.connectionSnapshots),
      characterSnapshots: structuredClone(state.characterSnapshots),
    };
    downloadFile(`快照备份-${makeTimestamp()}.json`, JSON.stringify(backup, null, 2));
    notify(
      `已导出：全局世界书 ${backup.worldbookPresets.length} 个、连接预设 ${backup.connectionSnapshots.length} 个、角色快照 ${backup.characterSnapshots.length} 个`,
      'success',
    );
  } catch (err) {
    notify(formatError(err), 'error');
  }
}

function mergeById(current, incoming) {
  const map = new Map();
  for (const item of current) if (item?.id) map.set(item.id, item);
  for (const item of incoming) if (item?.id) map.set(item.id, item);
  return Array.from(map.values());
}

async function onImportFileChange(e) {
  const file = e.target.files?.[0];
  e.target.value = '';
  if (!file) return;
  let raw;
  try {
    raw = JSON.parse(await file.text());
  } catch {
    notify('导入失败：文件不是有效的 JSON', 'error');
    return;
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    notify('文件内容不是有效的预设备份', 'error');
    return;
  }
  const ensureId = item => (item && typeof item === 'object' ? { ...item, id: item.id || uniqueId('imported') } : null);
  const worldbookPresets = safeArray(raw.worldbookPresets).map(ensureId).filter(Boolean);
  const connectionSnapshots = safeArray(raw.connectionSnapshots).map(ensureId).filter(Boolean);
  const characterSnapshots = safeArray(raw.characterSnapshots).map(ensureId).filter(Boolean);
  if (!worldbookPresets.length && !connectionSnapshots.length && !characterSnapshots.length) {
    notify('文件里没有可导入的预设', 'error');
    return;
  }

  const wbNew = worldbookPresets.filter(it => !state.worldbookPresets.some(ex => ex.id === it.id)).length;
  const connNew = connectionSnapshots.filter(it => !state.connectionSnapshots.some(ex => ex.id === it.id)).length;
  const charNew = characterSnapshots.filter(it => !state.characterSnapshots.some(ex => ex.id === it.id)).length;
  state.importModal = {
    backup: { worldbookPresets, connectionSnapshots, characterSnapshots },
    summary:
      `文件包含：全局世界书 ${worldbookPresets.length} 个` +
      (connectionSnapshots.length ? `，连接预设 ${connectionSnapshots.length} 个` : '') +
      (characterSnapshots.length ? `，角色快照 ${characterSnapshots.length} 个` : '') +
      `。\n\n` +
      `合并导入：保留现有项，按 id 覆盖同名项；预计新增全局世界书 ${wbNew} 个、连接预设 ${connNew} 个、角色快照 ${charNew} 个。\n` +
      `覆盖导入：清空当前预设库，只保留文件内容。`,
  };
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
      Object.assign(winRect, clampRect(winRect));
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
    class="wbm-window stk-pop-in fixed z-[10020] flex flex-col overflow-hidden"
    :class="state.draggingWindow ? 'is-dragging select-none' : ''"
    :style="{
      left: `${winRect.x}px`,
      top: `${winRect.y}px`,
      width: `${winRect.width}px`,
      height: `${winRect.height}px`,
    }"
    @mousedown.stop
    @touchstart.stop
  >
    <!-- 可拖动顶栏 -->
    <header
      class="wbm-header flex items-center gap-3.5 px-4 py-3.5 cursor-grab active:cursor-grabbing select-none shrink-0 touch-none"
      @pointerdown="e => startWindowPointer(e, 'move')"
    >
      <div class="wbm-brand-icon flex h-[34px] w-[34px] shrink-0 items-center justify-center rounded-lg">
        <Library class="h-4 w-4" />
      </div>
      <div class="min-w-0 flex-1">
        <h2 class="wbm-title m-0 leading-tight">{{ MODULE_TITLE }}</h2>
        <p class="m-0 mt-0.5 truncate text-[11.5px] text-[#a69b8a]">{{ statsText }}</p>
      </div>

      <div class="flex items-center gap-1.5 shrink-0 cursor-default" @pointerdown.stop>
        <button type="button" class="wbm-btn" title="把全部预设导出为备份文件" @click="exportPresets">
          <Download class="h-3.5 w-3.5" />
          <span class="hidden sm:inline">导出</span>
        </button>
        <button type="button" class="wbm-btn" title="从备份文件导入预设" @click="fileInputRef?.click()">
          <Upload class="h-3.5 w-3.5" />
          <span class="hidden sm:inline">导入</span>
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

    <!-- 三标签页 -->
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
            :badges-for="connectionBadges"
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
            :badges-for="characterBadges"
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

    <!-- 底栏 -->
    <footer class="wbm-footer flex items-center justify-between px-4 py-2 text-[11px] shrink-0">
      <span class="inline-flex items-center gap-1.5">
        <span class="h-1.5 w-1.5 rounded-full bg-[#c9a25e]" :class="state.busy ? 'animate-pulse' : 'opacity-80'" />
        <span>{{ state.busy ? state.busyText || '操作中…' : '就绪' }}</span>
      </span>
      <span class="tabular-nums">{{ DISPLAY_NAME }} · v{{ VERSION }}</span>
    </footer>

    <!-- 右下角缩放手柄 -->
    <div
      class="wbm-resize absolute bottom-0 right-0 z-50 h-5 w-5 cursor-nwse-resize touch-none"
      title="调整大小"
      @pointerdown="e => startWindowPointer(e, 'resize')"
    />
  </section>

  <!-- 保存 / 更新预设弹窗 -->
  <StkDialog
    :open="Boolean(state.editorModal)"
    :title="state.editorModal?.title || ''"
    :close-on-outside="!state.editorModal?.busy"
    :z-index="10050"
    content-class="w-[min(480px,92vw)]"
    @update:open="val => { if (!val && !state.editorModal?.busy) state.editorModal = null; }"
  >
    <form v-if="state.editorModal" class="flex flex-col gap-3 px-4 py-4 text-xs" @submit.prevent="submitEditorModal">
      <div class="flex flex-col gap-1.5">
        <label class="text-xs font-medium text-fg-muted">名称</label>
        <input ref="modalInputRef" v-model="state.editorModal.name" type="text" class="stk-input py-2" :disabled="state.editorModal.busy" />
      </div>

      <template v-if="state.editorModal.kind === 'worldbook'">
        <div class="text-[11.5px] text-fg-muted leading-relaxed">
          将保存当前全局启用的 {{ state.editorModal.currentGlobal.length }} 本世界书{{
            state.editorModal.currentGlobal.length ? `：${state.editorModal.currentGlobal.join('、')}` : '，当前暂无全局启用的世界书'
          }}。
        </div>
        <StkSwitch v-model="state.editorModal.recordEntries" :disabled="state.editorModal.busy" label="记录并恢复每本世界书内条目的开关与触发模式" />
      </template>

      <template v-else-if="state.editorModal.kind === 'connection'">
        <div class="text-[11.5px] text-fg-muted leading-relaxed">
          将记录 {{ state.editorModal.currentConn ? `API 连接配置「${state.editorModal.currentConn}」` : `原记录的连接配置「${state.editorModal.targetConn}」` }}。
        </div>
        <StkSwitch
          v-model="state.editorModal.recordWorldbooks"
          :disabled="state.editorModal.busy"
          :label="`同时记录当前全局启用的 ${state.editorModal.currentGlobal.length} 本世界书`"
        />
        <div v-if="state.editorModal.recordWorldbooks" class="pl-5 flex flex-col gap-2">
          <div class="text-[11px] text-fg-dim">
            {{ state.editorModal.currentGlobal.length ? state.editorModal.currentGlobal.join('、') : '当前没有全局启用的世界书。' }}
          </div>
          <StkSwitch v-model="state.editorModal.recordEntries" :disabled="state.editorModal.busy" label="记录并恢复每本世界书内条目的开关与触发模式" />
        </div>
      </template>

      <template v-else>
        <div class="text-[11.5px] text-fg-muted leading-relaxed">
          将记录角色卡「{{ state.editorModal.targetCharName }}」，不含角色卡绑定的世界书，应用时自动切到该角色聊天。
        </div>
        <StkSwitch
          v-model="state.editorModal.recordConnection"
          :disabled="state.editorModal.busy || !state.editorModal.canRecordConn"
          :label="
            state.editorModal.canRecordConn
              ? `同时记录当前 API 连接配置：${state.editorModal.targetConn}`
              : state.editorModal.hasConnMgr
                ? '同时记录当前 API 连接配置（当前未选中连接预设）'
                : '同时记录当前 API 连接配置（未启用扩展）'
          "
        />
        <StkSwitch
          v-model="state.editorModal.recordWorldbooks"
          :disabled="state.editorModal.busy"
          :label="`同时记录当前全局启用的 ${state.editorModal.currentGlobal.length} 本世界书`"
        />
        <div v-if="state.editorModal.recordWorldbooks" class="pl-5 flex flex-col gap-2">
          <div class="text-[11px] text-fg-dim">
            {{ state.editorModal.currentGlobal.length ? state.editorModal.currentGlobal.join('、') : '当前没有全局启用的世界书。' }}
          </div>
          <StkSwitch v-model="state.editorModal.recordEntries" :disabled="state.editorModal.busy" label="记录并恢复每本世界书内条目的开关与触发模式" />
        </div>
      </template>
    </form>

    <template #footer>
      <button type="button" class="wbm-btn" :disabled="state.editorModal?.busy" @click="state.editorModal = null">取消</button>
      <button type="button" class="wbm-btn is-gold" :disabled="state.editorModal?.busy" @click="submitEditorModal">
        {{ state.editorModal?.isUpdate ? '保存更新' : '保存' }}
      </button>
    </template>
  </StkDialog>

  <!-- 复制命名弹窗 -->
  <StkDialog
    :open="Boolean(state.duplicateModal)"
    :title="state.duplicateModal?.title || '复制'"
    :z-index="10055"
    content-class="w-[min(400px,92vw)]"
    @update:open="val => { if (!val) state.duplicateModal = null; }"
  >
    <form v-if="state.duplicateModal" class="flex flex-col gap-1.5 px-4 py-4 text-xs" @submit.prevent="submitDuplicateModal">
      <label class="text-xs font-medium text-fg-muted">新名称</label>
      <input ref="modalInputRef" v-model="state.duplicateModal.name" type="text" class="stk-input py-2" />
    </form>
    <template #footer>
      <button type="button" class="wbm-btn" @click="state.duplicateModal = null">取消</button>
      <button type="button" class="wbm-btn is-gold" @click="submitDuplicateModal">复制</button>
    </template>
  </StkDialog>

  <!-- 删除确认弹窗 -->
  <StkConfirmDialog
    :open="Boolean(state.deleteModal)"
    :title="state.deleteModal?.title || '确认删除'"
    :message="state.deleteModal?.message || ''"
    confirm-text="删除"
    :danger="true"
    @update:open="val => { if (!val) state.deleteModal = null; }"
    @confirm="confirmDelete"
  />

  <!-- 导入模式弹窗 -->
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

.wbm-resize::after {
  content: '';
  position: absolute;
  right: 5px;
  bottom: 5px;
  width: 7px;
  height: 7px;
  border-right: 1.5px solid #6e6559;
  border-bottom: 1.5px solid #6e6559;
  opacity: 0.75;
  transition: border-color 0.15s ease, opacity 0.15s ease;
}

.wbm-resize:hover::after {
  border-color: #c9a25e;
  opacity: 1;
}
</style>
