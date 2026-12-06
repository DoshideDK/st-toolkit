import test from 'node:test';
import assert from 'node:assert/strict';

import { CSS_PREFIX } from '../core/meta.js';
import customOptimizations, {
  findEditorConfirmButton,
  handleEditorEnterKeydown,
} from '../modules/quote-format/index.js';

function createClassList(classes = []) {
  const set = new Set(classes);
  return {
    contains: name => set.has(name),
  };
}

function createMockButton({ visible = true, onClick } = {}) {
  let clicked = 0;
  return {
    nodeType: 1,
    hidden: !visible,
    closest: () => null,
    parentElement: null,
    click() {
      clicked++;
      onClick?.();
    },
    get clicked() {
      return clicked;
    },
  };
}

function createMockContainer(selectorMap) {
  return {
    querySelectorAll(selector) {
      return selectorMap[selector] || [];
    },
  };
}

function createMockTextarea(classes, closestMap = {}) {
  return {
    tagName: 'TEXTAREA',
    classList: createClassList(classes),
    closest(selector) {
      return closestMap[selector] || null;
    },
  };
}

function createKeyEvent(target, overrides = {}) {
  const state = {
    prevented: false,
    stopped: false,
    stoppedImmediate: false,
  };
  return {
    event: {
      key: 'Enter',
      shiftKey: false,
      ctrlKey: false,
      altKey: false,
      metaKey: false,
      isComposing: false,
      keyCode: 13,
      target,
      preventDefault() {
        state.prevented = true;
      },
      stopPropagation() {
        state.stopped = true;
      },
      stopImmediatePropagation() {
        state.stoppedImmediate = true;
      },
      ...overrides,
    },
    state,
  };
}

test('自定义优化模块元信息：保留原 id 兼容历史设置，展示名更新为「自定义优化」', () => {
  assert.equal(customOptimizations.id, 'quote-format');
  assert.equal(customOptimizations.name, '自定义优化');
  assert.match(customOptimizations.description, /Enter/);
  assert.match(customOptimizations.description, /Shift\+Enter/);
});

test('原生消息编辑框（.edit_textarea）：纯 Enter 触发 .mes_edit_done 并阻止换行', () => {
  const doneBtn = createMockButton({ visible: true });
  const mes = createMockContainer({ '.mes_edit_done': [doneBtn] });
  const ta = createMockTextarea(['edit_textarea', 'mdHotkeys'], { '.mes': mes });

  const { event, state } = createKeyEvent(ta);
  const handled = handleEditorEnterKeydown(event);

  assert.equal(handled, true);
  assert.equal(doneBtn.clicked, 1);
  assert.equal(state.prevented, true);
  assert.equal(state.stopped, true);
  assert.equal(state.stoppedImmediate, true);
});

test('思考链编辑框（.reasoning_edit_textarea）：单独编辑触发 .mes_reasoning_edit_done，联合编辑回退 .mes_edit_done', () => {
  // 场景 1：仅编辑思考链
  const reasoningDone = createMockButton({ visible: true });
  const mesDoneHidden = createMockButton({ visible: false });
  const mesSingle = createMockContainer({
    '.mes_reasoning_edit_done': [reasoningDone],
    '.mes_edit_done': [mesDoneHidden],
  });
  const taSingle = createMockTextarea(['reasoning_edit_textarea'], { '.mes': mesSingle });

  assert.equal(findEditorConfirmButton(taSingle), reasoningDone);
  const singleRes = createKeyEvent(taSingle);
  assert.equal(handleEditorEnterKeydown(singleRes.event), true);
  assert.equal(reasoningDone.clicked, 1);
  assert.equal(mesDoneHidden.clicked, 0);

  // 场景 2：与正文编辑框同时打开，.mes_reasoning_edit_done 被隐藏，应回退到 .mes_edit_done
  const reasoningDoneHidden = createMockButton({ visible: false });
  const mesDoneVisible = createMockButton({ visible: true });
  const mesCombined = createMockContainer({
    '.mes_reasoning_edit_done': [reasoningDoneHidden],
    '.mes_edit_done': [mesDoneVisible],
  });
  const taCombined = createMockTextarea(['reasoning_edit_textarea'], { '.mes': mesCombined });

  assert.equal(findEditorConfirmButton(taCombined), mesDoneVisible);
  const combinedRes = createKeyEvent(taCombined);
  assert.equal(handleEditorEnterKeydown(combinedRes.event), true);
  assert.equal(reasoningDoneHidden.clicked, 0);
  assert.equal(mesDoneVisible.clicked, 1);
});

test('幽灵摘要编辑框：纯 Enter 触发保存按钮', () => {
  const saveBtn = createMockButton({ visible: true });
  const editor = createMockContainer({ [`.${CSS_PREFIX}-ghost-save`]: [saveBtn] });
  const ta = createMockTextarea([`${CSS_PREFIX}-ghost-textarea`, 'text_pole'], {
    [`.${CSS_PREFIX}-ghost-editor`]: editor,
  });

  const { event, state } = createKeyEvent(ta);
  assert.equal(handleEditorEnterKeydown(event), true);
  assert.equal(saveBtn.clicked, 1);
  assert.equal(state.prevented, true);
});

test('Shift+Enter 放行换行；其他修饰键、IME 组合态与非目标输入框均不拦截', () => {
  const doneBtn = createMockButton({ visible: true });
  const mes = createMockContainer({ '.mes_edit_done': [doneBtn] });
  const ta = createMockTextarea(['edit_textarea'], { '.mes': mes });

  const passthroughCases = [
    { shiftKey: true },
    { ctrlKey: true },
    { altKey: true },
    { metaKey: true },
    { isComposing: true },
    { keyCode: 229 },
    { key: 'a' },
  ];

  for (const overrides of passthroughCases) {
    const { event, state } = createKeyEvent(ta, overrides);
    assert.equal(handleEditorEnterKeydown(event), false);
    assert.equal(state.prevented, false);
    assert.equal(state.stopped, false);
  }
  assert.equal(doneBtn.clicked, 0);

  // 非目标 textarea（例如主输入框 #send_textarea）不应被拦截
  const otherTa = createMockTextarea(['text_pole']);
  const otherRes = createKeyEvent(otherTa);
  assert.equal(handleEditorEnterKeydown(otherRes.event), false);
  assert.equal(otherRes.state.prevented, false);
});

test('热开关生命周期：enable 注册捕获监听，onCleanup 准确注销', () => {
  const listeners = [];
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  const prevJQuery = globalThis.$;

  globalThis.window = {};
  globalThis.document = {
    addEventListener(type, fn, capture) {
      listeners.push({ op: 'add', type, fn, capture });
    },
    removeEventListener(type, fn, capture) {
      listeners.push({ op: 'remove', type, fn, capture });
    },
    getElementById: () => null,
  };
  globalThis.$ = () => ({
    length: 0,
    map: () => ({ get: () => [] }),
  });

  const cleanups = [];
  try {
    customOptimizations.enable({
      st: {
        getContext: () => ({ messageFormatter: null }),
        refreshMessage: () => {},
      },
      onCleanup: fn => cleanups.push(fn),
    });

    assert.equal(listeners.length, 1);
    assert.deepEqual(listeners[0], {
      op: 'add',
      type: 'keydown',
      fn: handleEditorEnterKeydown,
      capture: true,
    });

    for (const fn of cleanups) fn();

    assert.equal(listeners.length, 2);
    assert.deepEqual(listeners[1], {
      op: 'remove',
      type: 'keydown',
      fn: handleEditorEnterKeydown,
      capture: true,
    });
  } finally {
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
    globalThis.$ = prevJQuery;
  }
});
