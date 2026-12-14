<script setup>
/**
 * 统一声明式扩展总设置面板（Shadow DOM + Vue 3 + Reka UI）。
 * 渲染所有已注册模块开关、可展开折叠区及模块声明的 settingsSchema。
 */
import { computed, onBeforeUnmount, onMounted, reactive, shallowRef } from 'vue';
import { ChevronRight } from '@lucide/vue';
import { bus } from '../../core/bus.js';
import StkSettingsField from './StkSettingsField.vue';
import StkSwitch from './StkSwitch.vue';

const props = defineProps({
  registry: { type: Object, required: true },
});

const modules = shallowRef([]);
const expandedMap = reactive({});
const revMap = reactive({});

/** @type {Map<string, { items: Array, onExpand?: Function, cleanup?: Function, ctx: Object }>} */
const resolvedSchemas = new Map();

function syncModuleList() {
  const list = props.registry.list();
  modules.value = list;
  for (const mod of list) {
    if (revMap[mod.id] === undefined) revMap[mod.id] = 0;
  }
}

function getSchemaState(mod) {
  if (resolvedSchemas.has(mod.id)) {
    return resolvedSchemas.get(mod.id);
  }
  const ctx = props.registry.getReadonlyContext(mod.id);
  const raw = mod.def?.settingsSchema;
  let result = null;
  if (typeof raw === 'function') {
    try {
      result = raw(ctx);
    } catch (err) {
      console.error(`[UI] 初始化模块 "${mod.id}" 声明式设置失败:`, err);
      result = [];
    }
  } else if (Array.isArray(raw)) {
    result = raw;
  }
  const state = Array.isArray(result)
    ? { items: result, onExpand: null, cleanup: null, ctx }
    : {
        items: Array.isArray(result?.items) ? result.items : [],
        onExpand: typeof result?.onExpand === 'function' ? result.onExpand : null,
        cleanup: typeof result?.cleanup === 'function' ? result.cleanup : null,
        ctx,
      };
  resolvedSchemas.set(mod.id, state);
  return state;
}

const enabledCount = computed(() => modules.value.filter(m => m.enabled).length);

function bumpRev(id) {
  if (!id || id === '*') {
    for (const mod of modules.value) {
      revMap[mod.id] = (revMap[mod.id] || 0) + 1;
    }
    return;
  }
  revMap[id] = (revMap[id] || 0) + 1;
}

function toggleModule(mod, checked) {
  const next = Boolean(checked);
  props.registry.toggle(mod.id, next);
  syncModuleList();
  if (!next && expandedMap[mod.id]) {
    expandedMap[mod.id] = false;
  }
}

function toggleExpand(mod) {
  if (!mod.hasSettingsUI) return;
  const next = !expandedMap[mod.id];
  expandedMap[mod.id] = next;
  if (next) {
    const state = getSchemaState(mod);
    if (state.onExpand) {
      Promise.resolve(state.onExpand(state.ctx))
        .then(() => bumpRev(mod.id))
        .catch(() => {});
    }
    bumpRev(mod.id);
  }
}

function handleFieldChange(modId) {
  bumpRev(modId);
  props.registry.syncEntries?.(modId);
}

// 兼容尚未迁移的自定义 renderSettings 回调
const vLegacyMount = {
  mounted(el, binding) {
    const mod = binding.value;
    if (!mod || typeof mod.def?.renderSettings !== 'function') return;
    const ctx = props.registry.getReadonlyContext(mod.id);
    try {
      mod.def.renderSettings(el, ctx);
    } catch (err) {
      console.error(`[UI] 渲染模块 "${mod.id}" 设置失败:`, err);
    }
  },
};

let offRefresh = null;
let offEnabled = null;
let offDisabled = null;

syncModuleList();

onMounted(() => {
  offRefresh = bus.on('settings:refresh', detail => {
    bumpRev(detail?.id || '*');
  });
  offEnabled = bus.on('module:enabled', () => syncModuleList());
  offDisabled = bus.on('module:disabled', () => syncModuleList());
});

onBeforeUnmount(() => {
  offRefresh?.();
  offEnabled?.();
  offDisabled?.();
  for (const state of resolvedSchemas.values()) {
    try {
      state.cleanup?.();
    } catch {
      // ignore
    }
  }
  resolvedSchemas.clear();
});
</script>

<template>
  <div class="flex flex-col gap-2 pt-1.5 pb-0.5 text-xs text-fg">
    <div v-if="modules.length === 0" class="px-0.5 py-1.5 text-xs text-fg-dim">暂无已注册模块</div>

    <template v-else>
      <div class="flex items-center justify-between px-0.5 text-[11px] text-fg-dim select-none">
        <span>模块管理</span>
        <span class="font-mono text-[11px] tabular-nums">已启用 {{ enabledCount }} / {{ modules.length }}</span>
      </div>

      <div class="flex flex-col overflow-hidden rounded-[10px] border border-border bg-black/18">
        <div
          v-for="mod in modules"
          :key="mod.id"
          :data-module-id="mod.id"
          class="border-b border-border-soft last:border-b-0 transition-colors"
        >
          <div
            class="flex items-center gap-3 px-3 py-2.5 select-none transition-colors"
            :class="mod.hasSettingsUI ? 'cursor-pointer hover:bg-white/[0.04]' : ''"
            @click="toggleExpand(mod)"
          >
            <div
              class="flex min-w-0 flex-1 flex-col gap-0.5 transition-opacity"
              :class="mod.enabled ? '' : 'opacity-52'"
            >
              <div class="flex items-center gap-1.5">
                <span class="text-[13px] font-semibold leading-[1.3] text-fg">{{ mod.name }}</span>
                <ChevronRight
                  v-if="mod.hasSettingsUI"
                  class="h-3.5 w-3.5 shrink-0 text-fg-dim transition-transform duration-150"
                  :class="expandedMap[mod.id] ? 'rotate-90 text-fg-muted' : ''"
                />
              </div>
              <div v-if="mod.description" class="text-[11.5px] leading-[1.4] text-fg-muted">
                {{ mod.description }}
              </div>
            </div>

            <div @click.stop>
              <StkSwitch
                :model-value="mod.enabled"
                :title="mod.enabled ? '点击禁用' : '点击启用'"
                size="md"
                @update:model-value="val => toggleModule(mod, val)"
              />
            </div>
          </div>

          <div
            v-if="mod.hasSettingsUI && expandedMap[mod.id]"
            class="border-t border-border-soft bg-black/14 px-3 pt-2.5 pb-3"
          >
            <div v-if="mod.def.settingsSchema" class="flex flex-col gap-2.5">
              <StkSettingsField
                v-for="(field, idx) in getSchemaState(mod).items"
                :key="field.id || field.key || `${field.type}_${idx}`"
                :field="field"
                :ctx="getSchemaState(mod).ctx"
                :rev="revMap[mod.id] || 0"
                @change="handleFieldChange(mod.id)"
              />
            </div>
            <div v-else-if="typeof mod.def.renderSettings === 'function'" v-legacy-mount="mod" />
          </div>
        </div>
      </div>
    </template>
  </div>
</template>
