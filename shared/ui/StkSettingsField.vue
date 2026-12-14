<script setup>
import { ref } from 'vue';
import {
  Check,
  Download,
  FileArchive,
  Play,
  Plus,
  RefreshCw,
  RotateCw,
  Search,
  Settings,
  Trash2,
  X,
} from '@lucide/vue';
import StkSelect from './StkSelect.vue';
import StkSwitch from './StkSwitch.vue';

const ICON_MAP = {
  check: Check,
  download: Download,
  zipper: FileArchive,
  play: Play,
  plus: Plus,
  refresh: RefreshCw,
  rotate: RotateCw,
  search: Search,
  settings: Settings,
  trash: Trash2,
  x: X,
};

const props = defineProps({
  field: { type: Object, required: true },
  ctx: { type: Object, required: true },
  rev: { type: Number, default: 0 },
});

const emit = defineEmits(['change']);

const actionInputValue = ref('');

function getByPath(obj, pathStr) {
  if (!obj || !pathStr) return undefined;
  const parts = String(pathStr).split('.');
  let cur = obj;
  for (const part of parts) {
    if (cur == null || typeof cur !== 'object') return undefined;
    cur = cur[part];
  }
  return cur;
}

function setByPath(obj, pathStr, value) {
  if (!obj || !pathStr) return;
  const parts = String(pathStr).split('.');
  let cur = obj;
  for (let i = 0; i < parts.length - 1; i++) {
    const key = parts[i];
    if (!cur[key] || typeof cur[key] !== 'object') cur[key] = {};
    cur = cur[key];
  }
  cur[parts[parts.length - 1]] = value;
}

function resolveMaybeFn(val, fallback) {
  // 读取 props.rev 确保外部刷新时触发 Vue 重新求值
  void props.rev;
  if (typeof val === 'function') return val(props.ctx.settings, props.ctx);
  return val !== undefined ? val : fallback;
}

function isVisible(node = props.field) {
  void props.rev;
  if (node.visible === undefined) return true;
  return Boolean(resolveMaybeFn(node.visible, true));
}

function isDisabled(node = props.field) {
  void props.rev;
  if (node.disabled === undefined) return false;
  return Boolean(resolveMaybeFn(node.disabled, false));
}

function readValue(node = props.field) {
  void props.rev;
  if (typeof node.get === 'function') {
    return node.get(props.ctx.settings, props.ctx);
  }
  const raw = node.key ? getByPath(props.ctx.settings, node.key) : undefined;
  if (raw === undefined && node.defaultValue !== undefined) return node.defaultValue;
  return raw;
}

function writeValue(node, value) {
  if (typeof node.set === 'function') {
    node.set(value, props.ctx.settings, props.ctx);
  } else if (node.key) {
    setByPath(props.ctx.settings, node.key, value);
    props.ctx.saveSettings?.();
  }
  node.onChange?.(value, props.ctx.settings, props.ctx);
  emit('change');
}

function normalizeNumber(raw, node) {
  const parsed = Number.parseInt(String(raw ?? ''), 10);
  let next = Number.isFinite(parsed)
    ? parsed
    : node.fallback !== undefined
      ? node.fallback
      : node.min !== undefined
        ? node.min
        : 0;
  if (node.min !== undefined && next < node.min) next = node.min;
  if (node.max !== undefined && next > node.max) next = node.max;
  return next;
}

function handleNumberEvent(node, event, isCommit) {
  const mode = node.commit || 'input';
  if (mode === 'change' && !isCommit) return;
  const next = normalizeNumber(event.target.value, node);
  if (isCommit) {
    event.target.value = String(next);
  }
  if (readValue(node) !== next || !isCommit) {
    writeValue(node, next);
  }
}

function handleTextEvent(node, event, isCommit) {
  const mode = node.commit || 'input';
  if (mode === 'change' && !isCommit) return;
  let next = String(event.target.value ?? '');
  if (node.trim) next = next.trim();
  writeValue(node, next);
}

function handleSelectOpen(node) {
  if (typeof node.onOpen === 'function') {
    Promise.resolve(node.onOpen(props.ctx))
      .then(() => emit('change'))
      .catch(() => {});
  }
}

function getIcon(name) {
  return name ? ICON_MAP[name] || null : null;
}

function buttonVariantClass(variant) {
  if (variant === 'danger') return 'stk-btn-danger';
  if (variant === 'primary') return 'stk-btn-primary';
  return 'stk-btn';
}

function handleActionButtonClick(btn) {
  btn.onClick?.(props.ctx, actionInputValue.value);
  emit('change');
}

function gridColsClass(field) {
  if (field.compact && field.cols === 2) return 'grid-cols-2 gap-1.5';
  if (field.cols === 3) return 'grid-cols-3 max-[520px]:grid-cols-1 gap-2';
  return 'grid-cols-2 max-[520px]:grid-cols-1 gap-2';
}
</script>

<template>
  <template v-if="isVisible()">
    <!-- 分隔线 -->
    <div v-if="field.type === 'divider'" class="my-0.5 h-px bg-border-soft" />

    <!-- 分区标题 -->
    <template v-else-if="field.type === 'section'">
      <div v-if="field.divider !== false" class="my-0.5 h-px bg-border-soft" />
      <div class="mt-0.5 text-[11.5px] font-semibold tracking-[0.02em] text-fg opacity-85">
        {{ resolveMaybeFn(field.title, '') }}
      </div>
    </template>

    <!-- 只读摘要 / 提示 -->
    <div
      v-else-if="field.type === 'meta' || field.type === 'hint'"
      class="text-[11px] leading-[1.45] text-fg-dim"
      :class="field.type === 'meta' ? 'pt-0.5' : ''"
    >
      {{ resolveMaybeFn(field.text, '') }}
    </div>

    <!-- 布尔开关行 -->
    <div
      v-else-if="field.type === 'switch'"
      class="flex items-center justify-between gap-3 select-none"
      :class="isDisabled() ? 'opacity-50 cursor-not-allowed' : 'cursor-pointer'"
      @click="!isDisabled() && writeValue(field, !Boolean(readValue()))"
    >
      <div class="flex min-w-0 flex-1 flex-col gap-0.5">
        <span class="text-xs leading-[1.35] text-fg">{{ resolveMaybeFn(field.title, '') }}</span>
        <span v-if="field.hint" class="text-[11px] leading-[1.45] text-fg-dim">
          {{ resolveMaybeFn(field.hint, '') }}
        </span>
      </div>
      <div @click.stop>
        <StkSwitch
          :model-value="Boolean(readValue())"
          :disabled="isDisabled()"
          size="sm"
          @update:model-value="v => writeValue(field, Boolean(v))"
        />
      </div>
    </div>

    <!-- 非阻塞可搜索下拉框 -->
    <div v-else-if="field.type === 'select'" class="flex min-w-0 flex-col gap-1">
      <span v-if="field.label" class="text-[11.5px] leading-[1.3] text-fg-muted">
        {{ resolveMaybeFn(field.label, '') }}
      </span>
      <StkSelect
        :model-value="String(readValue() ?? '')"
        :options="resolveMaybeFn(field.options, []) || []"
        :placeholder="field.placeholder || '请选择'"
        :empty-label="resolveMaybeFn(field.emptyLabel, '') || ''"
        :searchable="field.searchable ?? 'auto'"
        :search-placeholder="field.searchPlaceholder || '搜索...'"
        :allow-custom="Boolean(field.allowCustom)"
        :align="field.align || 'start'"
        :disabled="isDisabled()"
        @update:model-value="v => writeValue(field, v)"
        @open="handleSelectOpen(field)"
      />
      <span v-if="field.hint" class="text-[11px] leading-[1.45] text-fg-dim">
        {{ resolveMaybeFn(field.hint, '') }}
      </span>
    </div>

    <!-- 分段切换器 -->
    <div
      v-else-if="field.type === 'segmented'"
      :class="field.full ? 'flex flex-col gap-1' : 'flex min-h-[28px] items-center justify-between gap-2.5'"
    >
      <span v-if="field.label" class="shrink-0 text-xs leading-[1.3] text-fg opacity-88">
        {{ resolveMaybeFn(field.label, '') }}
      </span>
      <div
        role="tablist"
        class="items-center gap-0.5 rounded-[7px] border border-border bg-black/26 p-0.5"
        :class="field.full ? 'flex w-full' : 'inline-flex'"
      >
        <button
          v-for="opt in resolveMaybeFn(field.options, []) || []"
          :key="opt.value"
          type="button"
          role="tab"
          :aria-selected="String(readValue() ?? '') === String(opt.value)"
          :disabled="isDisabled() || opt.disabled"
          class="inline-flex h-[24px] flex-1 items-center justify-center gap-1 whitespace-nowrap rounded-[5px] px-2.5 text-[11.5px] font-medium leading-none transition-colors outline-none cursor-pointer select-none disabled:opacity-40 disabled:cursor-not-allowed"
          :class="
            String(readValue() ?? '') === String(opt.value)
              ? 'bg-[#608ec6b8] text-white font-semibold'
              : 'text-fg-muted hover:bg-white/[0.06] hover:text-fg'
          "
          @click="writeValue(field, opt.value)"
        >
          <span
            v-if="opt.dot"
            class="h-[5px] w-[5px] rounded-full bg-current opacity-80"
            :title="opt.dotTitle || '当前设备'"
          />
          <span>{{ opt.label }}</span>
        </button>
      </div>
    </div>

    <!-- 单行文本 / 密码输入 -->
    <div v-else-if="field.type === 'text' || field.type === 'password'" class="flex min-w-0 flex-col gap-1">
      <span v-if="field.label" class="text-[11.5px] leading-[1.3] text-fg-muted">
        {{ resolveMaybeFn(field.label, '') }}
      </span>
      <input
        :type="field.type"
        :value="String(readValue() ?? '')"
        :placeholder="field.placeholder || ''"
        :autocomplete="field.autocomplete || 'off'"
        :disabled="isDisabled()"
        class="stk-input h-[30px] rounded-[6px] py-0"
        :style="field.width ? { width: field.width } : undefined"
        @input="e => handleTextEvent(field, e, false)"
        @change="e => handleTextEvent(field, e, true)"
      />
      <span v-if="field.hint" class="text-[11px] leading-[1.45] text-fg-dim">
        {{ resolveMaybeFn(field.hint, '') }}
      </span>
    </div>

    <!-- 多行文本框 -->
    <div v-else-if="field.type === 'textarea'" class="flex min-w-0 flex-col gap-1">
      <span v-if="field.label" class="text-[11.5px] leading-[1.3] text-fg-muted">
        {{ resolveMaybeFn(field.label, '') }}
      </span>
      <textarea
        :rows="field.rows || 4"
        :value="String(readValue() ?? '')"
        :placeholder="field.placeholder || ''"
        :disabled="isDisabled()"
        class="stk-input min-h-[76px] resize-y rounded-[6px] py-1.5 leading-[1.45]"
        @input="e => handleTextEvent(field, e, false)"
        @change="e => handleTextEvent(field, e, true)"
      />
      <span v-if="field.hint" class="text-[11px] leading-[1.45] text-fg-dim">
        {{ resolveMaybeFn(field.hint, '') }}
      </span>
    </div>

    <!-- 单行数字胶囊 + 可选实时徽章 -->
    <div v-else-if="field.type === 'number'" class="flex flex-col gap-1">
      <div class="flex min-h-[28px] items-center justify-between gap-2.5">
        <span v-if="field.label" class="shrink-0 text-xs leading-[1.3] text-fg opacity-88">
          {{ resolveMaybeFn(field.label, '') }}
        </span>
        <div class="flex flex-wrap items-center gap-1.5">
          <label class="inline-flex h-[28px] items-center gap-1.5 rounded-[7px] border border-border bg-black/26 pl-2 pr-1 text-[11.5px]">
            <span v-if="field.chipLabel" class="whitespace-nowrap text-fg-muted">{{ field.chipLabel }}</span>
            <input
              type="number"
              :min="field.min"
              :max="field.max"
              :step="field.step || 1"
              :value="readValue()"
              :disabled="isDisabled()"
              class="h-[22px] rounded-[4px] border border-white/10 bg-white/[0.06] px-1 text-center text-xs font-semibold tabular-nums text-fg outline-none focus:border-accent-border focus:bg-white/10"
              :style="{ width: field.width || '44px' }"
              @input="e => handleNumberEvent(field, e, false)"
              @change="e => handleNumberEvent(field, e, true)"
              @blur="e => handleNumberEvent(field, e, true)"
            />
          </label>
          <span
            v-if="field.badge"
            class="inline-flex h-[22px] items-center rounded-[5px] border border-border-soft bg-white/[0.07] px-1.5 font-mono text-[11px] tabular-nums text-fg opacity-85"
          >
            {{ resolveMaybeFn(field.badge, '') }}
          </span>
        </div>
      </div>
      <span v-if="field.hint" class="text-[11px] leading-[1.45] text-fg-dim">
        {{ resolveMaybeFn(field.hint, '') }}
      </span>
    </div>

    <!-- 双联数字胶囊 -->
    <div v-else-if="field.type === 'numberPair'" class="flex flex-col gap-1">
      <div class="flex min-h-[28px] items-center justify-between gap-2.5">
        <span v-if="field.label" class="shrink-0 text-xs leading-[1.3] text-fg opacity-88">
          {{ resolveMaybeFn(field.label, '') }}
        </span>
        <div class="inline-flex flex-wrap items-center gap-1.5">
          <label
            v-for="(item, idx) in field.items || []"
            :key="item.key || item.chipLabel || idx"
            class="inline-flex h-[28px] items-center gap-1.5 rounded-[7px] border border-border bg-black/26 pl-2 pr-1 text-[11.5px]"
          >
            <span class="whitespace-nowrap text-fg-muted">{{ item.chipLabel }}</span>
            <input
              type="number"
              :min="item.min"
              :max="item.max"
              :step="item.step || 1"
              :value="readValue(item)"
              :disabled="isDisabled(item)"
              class="h-[22px] rounded-[4px] border border-white/10 bg-white/[0.06] px-1 text-center text-xs font-semibold tabular-nums text-fg outline-none focus:border-accent-border focus:bg-white/10"
              :style="{ width: item.width || '38px' }"
              @input="e => handleNumberEvent(item, e, false)"
              @change="e => handleNumberEvent(item, e, true)"
              @blur="e => handleNumberEvent(item, e, true)"
            />
          </label>
        </div>
      </div>
      <span v-if="field.hint" class="text-[11px] leading-[1.45] text-fg-dim">
        {{ resolveMaybeFn(field.hint, '') }}
      </span>
    </div>

    <!-- 动作按钮行（支持单行内联前置输入框） -->
    <div v-else-if="field.type === 'actions'" class="flex flex-col gap-1">
      <div
        :class="
          field.inline
            ? 'flex min-h-[28px] items-center justify-between gap-2.5'
            : 'flex flex-wrap items-center gap-2 pt-0.5'
        "
      >
        <span v-if="field.inline && field.label" class="shrink-0 text-xs leading-[1.3] text-fg opacity-88">
          {{ resolveMaybeFn(field.label, '') }}
        </span>
        <div class="flex flex-wrap items-center gap-1.5">
          <input
            v-if="field.input"
            v-model="actionInputValue"
            :type="field.input.type || 'text'"
            :min="field.input.min"
            :step="field.input.step"
            :placeholder="field.input.placeholder || ''"
            :title="field.input.title || ''"
            class="stk-input h-[28px] rounded-[6px] py-0"
            :style="{ width: field.input.width || '96px' }"
          />
          <button
            v-for="(btn, idx) in field.buttons || []"
            :key="btn.label || idx"
            type="button"
            :title="btn.title || btn.label || ''"
            :disabled="Boolean(resolveMaybeFn(btn.disabled, false))"
            class="h-[28px] rounded-[6px] px-2.5 text-[11.5px]"
            :class="buttonVariantClass(btn.variant)"
            @click="handleActionButtonClick(btn)"
          >
            <component :is="getIcon(btn.icon)" v-if="getIcon(btn.icon)" class="h-3.5 w-3.5 shrink-0 opacity-85" />
            <span v-if="btn.label">{{ resolveMaybeFn(btn.label, '') }}</span>
          </button>
        </div>
      </div>
      <span v-if="field.hint" class="text-[11px] leading-[1.45] text-fg-dim">
        {{ resolveMaybeFn(field.hint, '') }}
      </span>
    </div>

    <!-- 多列网格容器（可选顶部标签、右侧动作图标与底部提示） -->
    <div v-else-if="field.type === 'grid'" class="flex flex-col gap-1.5">
      <div v-if="field.label || field.action" class="flex items-center justify-between gap-2">
        <span v-if="field.label" class="text-[11.5px] leading-[1.3] text-fg-muted">
          {{ resolveMaybeFn(field.label, '') }}
        </span>
        <button
          v-if="field.action"
          type="button"
          :title="field.action.title || ''"
          :disabled="Boolean(resolveMaybeFn(field.action.disabled, false))"
          class="inline-flex h-[22px] w-[22px] shrink-0 items-center justify-center rounded-[5px] border border-border bg-white/[0.05] text-fg opacity-85 transition-colors cursor-pointer hover:border-border-strong hover:bg-white/[0.11] hover:opacity-100 disabled:opacity-40 disabled:cursor-default"
          @click="handleActionButtonClick(field.action)"
        >
          <component
            :is="getIcon(field.action.icon)"
            v-if="getIcon(field.action.icon)"
            class="h-3 w-3"
            :class="resolveMaybeFn(field.action.spinning, false) ? 'animate-spin' : ''"
          />
        </button>
      </div>
      <div class="grid items-start" :class="gridColsClass(field)">
        <StkSettingsField
          v-for="(child, idx) in field.items || []"
          :key="child.id || child.key || `${child.type}_${idx}`"
          :field="child"
          :ctx="ctx"
          :rev="rev"
          @change="emit('change')"
        />
      </div>
      <span v-if="field.hint" class="text-[11px] leading-[1.45] text-fg-dim">
        {{ resolveMaybeFn(field.hint, '') }}
      </span>
    </div>

    <!-- 内嵌分区卡片盒 -->
    <div
      v-else-if="field.type === 'box'"
      class="flex flex-col gap-2 rounded-[7px] border border-border-soft bg-black/16 p-2.5"
    >
      <StkSettingsField
        v-for="(child, idx) in field.items || []"
        :key="child.id || child.key || `${child.type}_${idx}`"
        :field="child"
        :ctx="ctx"
        :rev="rev"
        @change="emit('change')"
      />
    </div>
  </template>
</template>
