<script setup>
import { nextTick, ref, watch } from 'vue';
import { GitFork, Loader2, Trash2 } from '@lucide/vue';
import StkDialog from '../../shared/ui/StkDialog.vue';
import StkSwitch from '../../shared/ui/StkSwitch.vue';

const props = defineProps({
  modal: { type: Object, default: null },
});

const emit = defineEmits(['close', 'submit']);
const detachInputRef = ref(null);

watch(
  [() => props.modal, detachInputRef],
  ([val, el]) => {
    if (val?.type !== 'detach' || !el) return;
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
    :title="modal?.type === 'detach' ? '独立为新聊天并原地删除' : '确认删除节点'"
    :close-on-outside="!modal?.busy"
    :z-index="10060"
    content-class="w-[min(480px,92vw)]"
    @update:open="val => { if (!val && !modal?.busy) emit('close'); }"
  >
    <div v-if="modal" class="flex flex-col gap-3 px-4 py-3.5 text-xs text-fg">
      <div class="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-black/20 px-3 py-2">
        <span>
          目标节点：
          <strong>
            #{{ modal.entry.mesId }}
            <template v-if="modal.entry.swipeCount > 1">
              · Swipe {{ modal.entry.swipeIndex + 1 }}/{{ modal.entry.swipeCount }}
            </template>
            · {{ modal.entry.name }}
          </strong>
        </span>
        <span class="stk-badge">
          {{ modal.entry.isCurrentChat ? '当前聊天' : `历史聊天「${modal.entry.chatFile}」` }}
        </span>
      </div>

      <template v-if="modal.type === 'detach'">
        <div class="flex flex-col gap-1">
          <label class="text-[11px] font-medium text-fg-muted">新聊天名称</label>
          <input
            ref="detachInputRef"
            v-model="modal.newChatName"
            type="text"
            class="stk-input"
            :disabled="modal.busy"
            placeholder="输入新聊天名，或用 角色文件夹/新聊天名 存到其他角色目录"
          />
          <div class="text-[11px] text-fg-dim">
            默认保存在当前角色目录；使用 <code>角色名/新聊天名</code> 或 <code>角色名/</code> 可独立到其他角色目录。
          </div>
        </div>

        <ul class="m-0 flex flex-col gap-1.5 pl-4 text-[11px] leading-relaxed text-fg-muted">
          <li>
            <strong>新聊天树</strong>：本节点作为新聊天的 <code>#0</code> 开场白，连同
            <strong>{{ modal.impact.ownTailEntryCount }}</strong> 条后续条目，共
            <strong>{{ modal.impact.detachTransferCount }}</strong> 条一并迁移并重算索引。
          </li>
          <li>
            <strong>原地删除</strong>：新聊天保存成功后，才会原地递归删除原节点及子树；保存失败不影响原聊天。
          </li>
          <li>
            <strong>连锁影响</strong>：{{
              modal.entry.swipeCount > 1 && modal.impact.isActiveSwipe
                ? '原楼层将自动切换至相邻存活 Swipe 并还原其分支与前缀状态。'
                : modal.entry.swipeCount > 1
                  ? '将从原楼层移除该非激活 Swipe 槽位及其子树，不影响原主线。'
                  : '原聊天将从本楼层起截断，该节点及后续分支会完整迁移至新聊天。'
            }}
          </li>
        </ul>

        <StkSwitch
          v-model="modal.switchToNewChat"
          :disabled="modal.busy"
          label="独立完成后立即切换到新聊天"
        />
      </template>

      <template v-else>
        <StkSwitch
          :model-value="modal.impact.canNonRecursive ? modal.recursive : true"
          :disabled="modal.busy || !modal.impact.canNonRecursive"
          label="递归删除后续分支"
          @update:model-value="v => { modal.recursive = v; }"
        />

        <div
          v-if="!modal.impact.canNonRecursive"
          class="rounded-lg border border-amber-400/35 bg-amber-400/10 px-3 py-2 text-[11px] text-amber-200"
        >
          {{ modal.impact.nonRecursiveBlockedReason }}
        </div>

        <div class="rounded-lg border border-danger-border bg-danger-soft px-3 py-2.5 text-[11px] leading-relaxed text-fg">
          <div v-if="!modal.impact.canNonRecursive || modal.recursive">
            将永久删除本节点及其名下
            <strong>{{ modal.impact.ownTailEntryCount }}</strong> 条后续分支条目，共
            <strong>{{ modal.impact.recursiveDeleteCount }}</strong> 条。{{
              modal.entry.swipeCount > 1 && modal.impact.isActiveSwipe
                ? '原楼层将自动切换至相邻存活 Swipe 并还原其分支。'
                : ''
            }}
          </div>
          <div v-else>{{ modal.impact.nonRecursiveDescription }}</div>
          <div class="mt-1 text-fg-muted">此操作将直接写入聊天记录文件且无法撤销。</div>
        </div>
      </template>
    </div>

    <template #footer>
      <button
        type="button"
        class="stk-btn-ghost"
        :disabled="modal?.busy"
        @click="emit('close')"
      >
        取消
      </button>
      <button
        type="button"
        class="stk-btn-danger"
        :disabled="modal?.busy"
        @click="emit('submit')"
      >
        <Loader2 v-if="modal?.busy" class="h-3.5 w-3.5 animate-spin" />
        <GitFork v-else-if="modal?.type === 'detach'" class="h-3.5 w-3.5" />
        <Trash2 v-else class="h-3.5 w-3.5" />
        <span>
          {{
            modal?.type === 'detach'
              ? modal.busy
                ? '正在独立并保存…'
                : '确认独立并原地删除'
              : modal?.busy
                ? '正在删除…'
                : '确认删除'
          }}
        </span>
      </button>
    </template>
  </StkDialog>
</template>
