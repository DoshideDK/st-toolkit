<script setup>
import { nextTick, ref, watch } from 'vue';
import StkDialog from '../../shared/ui/StkDialog.vue';
import StkSwitch from '../../shared/ui/StkSwitch.vue';

const props = defineProps({
  modal: { type: Object, default: null },
});

const emit = defineEmits(['close', 'submit']);
const nameInputRef = ref(null);

watch(
  [() => props.modal, nameInputRef],
  ([val, el]) => {
    if (!val || !el) return;
    nextTick(() => {
      el.focus?.();
      el.select?.();
    });
  },
);
</script>

<template>
  <StkDialog
    :open="Boolean(modal)"
    :title="modal?.title || ''"
    :close-on-outside="!modal?.busy"
    :z-index="10050"
    content-class="w-[min(480px,92vw)]"
    @update:open="val => { if (!val && !modal?.busy) emit('close'); }"
  >
    <form v-if="modal" class="flex flex-col gap-3 px-4 py-4 text-xs" @submit.prevent="emit('submit')">
      <div class="flex flex-col gap-1.5">
        <label class="text-xs font-medium text-fg-muted">名称</label>
        <input
          ref="nameInputRef"
          v-model="modal.name"
          type="text"
          class="stk-input py-2"
          :disabled="modal.busy"
        />
      </div>

      <template v-if="modal.kind === 'worldbook'">
        <div class="text-[11.5px] text-fg-muted leading-relaxed">
          将保存当前全局启用的 {{ modal.currentGlobal.length }} 本世界书{{
            modal.currentGlobal.length ? `：${modal.currentGlobal.join('、')}` : '，当前暂无全局启用的世界书'
          }}。
        </div>
        <StkSwitch
          v-model="modal.recordEntries"
          :disabled="modal.busy"
          label="记录并恢复每本世界书内条目的开关与触发模式"
        />
      </template>

      <template v-else>
        <div v-if="modal.kind === 'connection'" class="text-[11.5px] text-fg-muted leading-relaxed">
          将记录 {{ modal.currentConn ? `API 连接配置「${modal.currentConn}」` : `原记录的连接配置「${modal.targetConn}」` }}。
        </div>

        <template v-else>
          <div class="text-[11.5px] text-fg-muted leading-relaxed">
            将记录角色卡「{{ modal.targetCharName }}」，不含角色卡绑定的世界书，应用时自动切到该角色聊天。
          </div>
          <StkSwitch
            v-model="modal.recordConnection"
            :disabled="modal.busy || !modal.canRecordConn"
            :label="
              modal.canRecordConn
                ? `同时记录当前 API 连接配置：${modal.targetConn}`
                : modal.hasConnMgr
                  ? '同时记录当前 API 连接配置（当前未选中连接预设）'
                  : '同时记录当前 API 连接配置（未启用扩展）'
            "
          />
        </template>

        <StkSwitch
          v-model="modal.recordWorldbooks"
          :disabled="modal.busy"
          :label="`同时记录当前全局启用的 ${modal.currentGlobal.length} 本世界书`"
        />
        <div v-if="modal.recordWorldbooks" class="pl-5 flex flex-col gap-2">
          <div class="text-[11px] text-fg-dim">
            {{ modal.currentGlobal.length ? modal.currentGlobal.join('、') : '当前没有全局启用的世界书。' }}
          </div>
          <StkSwitch
            v-model="modal.recordEntries"
            :disabled="modal.busy"
            label="记录并恢复每本世界书内条目的开关与触发模式"
          />
        </div>
      </template>
    </form>

    <template #footer>
      <button type="button" class="wbm-btn" :disabled="modal?.busy" @click="emit('close')">取消</button>
      <button type="button" class="wbm-btn is-gold" :disabled="modal?.busy" @click="emit('submit')">
        {{ modal?.isUpdate ? '保存更新' : '保存' }}
      </button>
    </template>
  </StkDialog>
</template>

<style scoped>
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
</style>
