import test from 'node:test';
import assert from 'node:assert/strict';

import { CSS_PREFIX } from '../core/meta.js';
import customOptimizations, {
  findEditorConfirmButton,
  handleEditorEnterKeydown,
  resetEditScrollState,
} from '../modules/quote-format/index.js';

function createClassList(classes = []) {
  const set = new Set(classes);
  return {
    contains: name => set.has(name),
  };
}

function createMockButton({ visible = true, classes = [], onClick } = {}) {
  let clicked = 0;
  return {
    nodeType: 1,
    hidden: !visible,
    classList: createClassList(classes),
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

function createMockContainer(selectorMap, attrs = {}) {
  return {
    getAttribute(name) {
      return Object.prototype.hasOwnProperty.call(attrs, name) ? attrs[name] : null;
    },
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

test('原生消息编辑框（.edit_textarea）：AI 消息纯 Enter 触发 .mes_edit_done 并阻止换行', () => {
  const doneBtn = createMockButton({ visible: true });
  const saveSwipeBtn = createMockButton({
    visible: true,
    classes: [`${CSS_PREFIX}-gs-edit-save-swipe`],
  });
  const mes = createMockContainer(
    {
      '.mes_edit_done': [doneBtn],
      [`.${CSS_PREFIX}-gs-edit-save-swipe`]: [saveSwipeBtn],
    },
    { is_user: 'false' },
  );
  const ta = createMockTextarea(['edit_textarea', 'mdHotkeys'], { '.mes': mes });

  const { event, state } = createKeyEvent(ta);
  const handled = handleEditorEnterKeydown(event);

  assert.equal(handled, true);
  assert.equal(doneBtn.clicked, 1);
  assert.equal(saveSwipeBtn.clicked, 0);
  assert.equal(state.prevented, true);
  assert.equal(state.stopped, true);
  assert.equal(state.stoppedImmediate, true);
});

test('用户消息编辑框（is_user="true"）：纯 Enter 优先触发「保存为新 Swipe 并自动发送」按钮，不可用时回退 .mes_edit_done', () => {
  const saveSwipeClass = `${CSS_PREFIX}-gs-edit-save-swipe`;
  const saveSwipeSelector = `.${saveSwipeClass}`;

  // 场景 1：存在可见的「保存为新 Swipe」按钮 -> 触发第二个按钮
  const doneBtn = createMockButton({ visible: true });
  const saveSwipeBtn = createMockButton({ visible: true, classes: [saveSwipeClass] });
  const userMes = createMockContainer(
    {
      '.mes_edit_done': [doneBtn],
      [saveSwipeSelector]: [saveSwipeBtn],
    },
    { is_user: 'true' },
  );
  const userTa = createMockTextarea(['edit_textarea', 'mdHotkeys'], { '.mes': userMes });

  assert.equal(findEditorConfirmButton(userTa), saveSwipeBtn);
  const res1 = createKeyEvent(userTa);
  assert.equal(handleEditorEnterKeydown(res1.event), true);
  assert.equal(saveSwipeBtn.clicked, 1);
  assert.equal(doneBtn.clicked, 0);
  assert.equal(res1.state.prevented, true);
  assert.equal(res1.state.stopped, true);
  assert.equal(res1.state.stoppedImmediate, true);

  // 场景 2：未注入或隐藏（如 global-swipe 关闭 / 隐藏楼层）-> 回退原生保存按钮
  const doneBtnFallback = createMockButton({ visible: true });
  const hiddenSaveSwipeBtn = createMockButton({ visible: false, classes: [saveSwipeClass] });
  const userMesFallback = createMockContainer(
    {
      '.mes_edit_done': [doneBtnFallback],
      [saveSwipeSelector]: [hiddenSaveSwipeBtn],
    },
    { is_user: 'true' },
  );
  const userTaFallback = createMockTextarea(['edit_textarea'], { '.mes': userMesFallback });

  assert.equal(findEditorConfirmButton(userTaFallback), doneBtnFallback);
  const res2 = createKeyEvent(userTaFallback);
  assert.equal(handleEditorEnterKeydown(res2.event), true);
  assert.equal(doneBtnFallback.clicked, 1);
  assert.equal(hiddenSaveSwipeBtn.clicked, 0);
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

    assert.equal(listeners.length, 2);
    assert.deepEqual(listeners[0], {
      op: 'add',
      type: 'keydown',
      fn: handleEditorEnterKeydown,
      capture: true,
    });
    assert.equal(listeners[1].op, 'add');
    assert.equal(listeners[1].type, 'click');
    assert.equal(listeners[1].capture, true);

    for (const fn of cleanups) fn();

    assert.equal(listeners.length, 4);
    assert.deepEqual(listeners[2], {
      op: 'remove',
      type: 'keydown',
      fn: handleEditorEnterKeydown,
      capture: true,
    });
    assert.equal(listeners[3].op, 'remove');
    assert.equal(listeners[3].type, 'click');
    assert.equal(listeners[3].fn, listeners[1].fn);
    assert.equal(listeners[3].capture, true);
  } finally {
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
    globalThis.$ = prevJQuery;
  }
});

function createScrollableChatEnv(initialHeights, viewportHeight = 800) {
  const docListeners = new Map();
  const chatListeners = new Map();
  let scrollTop = 0;
  let heights = [...initialHeights];

  const getOffsetTop = idx => {
    let y = 0;
    for (let i = 0; i < idx; i++) y += heights[i];
    return y;
  };
  const getScrollHeight = () => heights.reduce((sum, h) => sum + h, 0);
  const clampScroll = val => Math.max(0, Math.min(Math.max(0, getScrollHeight() - viewportHeight), val));

  const children = heights.map((_, idx) => {
    const mesEl = {
      nodeType: 1,
      isConnected: true,
      _mesId: idx,
      _hasEditor: false,
      _doneBtn: null,
      getBoundingClientRect() {
        const top = getOffsetTop(idx) - scrollTop;
        return { top, bottom: top + heights[idx], height: heights[idx] };
      },
      querySelector(sel) {
        if (sel.includes('.edit_textarea') && this._hasEditor) return {};
        return null;
      },
      querySelectorAll(sel) {
        if (sel === '.mes_edit_done' && this._doneBtn) return [this._doneBtn];
        if (sel === `.${CSS_PREFIX}-gs-edit-save-swipe` && this._saveSwipeBtn) return [this._saveSwipeBtn];
        return [];
      },
      getAttribute(name) {
        if (name === 'is_user') return this._isUser ? 'true' : 'false';
        return null;
      },
      closest(sel) {
        return sel === '.mes' ? mesEl : null;
      },
    };
    return mesEl;
  });

  const chatEl = {
    clientHeight: viewportHeight,
    clientWidth: 600,
    style: { overflowAnchor: '' },
    children,
    get scrollHeight() {
      return getScrollHeight();
    },
    get scrollTop() {
      return scrollTop;
    },
    set scrollTop(v) {
      scrollTop = clampScroll(Number(v) || 0);
    },
    getBoundingClientRect() {
      return { top: 0, bottom: viewportHeight, left: 0, right: 612, height: viewportHeight };
    },
    addEventListener(type, fn) {
      if (!chatListeners.has(type)) chatListeners.set(type, new Set());
      chatListeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      chatListeners.get(type)?.delete(fn);
    },
    dispatch(type, evt = {}) {
      for (const fn of chatListeners.get(type) || []) fn(evt);
    },
  };

  const doc = {
    addEventListener(type, fn) {
      if (!docListeners.has(type)) docListeners.set(type, new Set());
      docListeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      docListeners.get(type)?.delete(fn);
    },
    dispatch(type, evt = {}) {
      for (const fn of docListeners.get(type) || []) fn(evt);
    },
    getElementById(id) {
      return id === 'chat' ? chatEl : null;
    },
  };

  return {
    doc,
    chatEl,
    children,
    setHeight(idx, nextHeight) {
      heights[idx] = nextHeight;
      scrollTop = clampScroll(scrollTop);
    },
    getScrollTop: () => scrollTop,
    setScrollTop: v => {
      scrollTop = clampScroll(v);
    },
  };
}

test('长 AI 消息点左下角编辑后直接按 Enter：完整还原点击编辑前的滚轮位置且先失焦防跳动', async () => {
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  const prevJQuery = globalThis.$;

  // 3 条消息，最后一条 AI 消息长达 1600px，视口 800px，总高 2400px，maxScrollTop = 1600px
  const env = createScrollableChatEnv([400, 400, 1600], 800);
  const rafQueue = [];
  const updatedHandlers = new Set();

  globalThis.document = env.doc;
  globalThis.window = {
    requestAnimationFrame(fn) {
      rafQueue.push(fn);
      return rafQueue.length;
    },
    cancelAnimationFrame() {},
  };
  globalThis.$ = () => ({ length: 0, map: () => ({ get: () => [] }) });

  const cleanups = [];
  try {
    customOptimizations.enable({
      st: {
        getContext: () => ({
          messageFormatter: null,
          eventTypes: { MESSAGE_UPDATED: 'MESSAGE_UPDATED' },
        }),
        on: (_ev, fn) => {
          updatedHandlers.add(fn);
          return () => updatedHandlers.delete(fn);
        },
        refreshMessage: () => {},
      },
      onCleanup: fn => cleanups.push(fn),
    });

    // 用户停在长 AI 消息底部（scrollTop = 1600）
    env.setScrollTop(1600);
    const targetMes = env.children[2];

    // 模拟点击左下角自定义编辑按钮
    const bottomEditBtn = {
      nodeType: 1,
      closest(sel) {
        if (sel.includes('data-action="edit"')) return bottomEditBtn;
        if (sel === '.mes') return targetMes;
        return null;
      },
    };
    env.doc.dispatch('click', { target: bottomEditBtn });

    // 进入编辑态：textarea 限高 600px 且底行按钮隐藏，scrollTop 被浏览器压小到 600px
    targetMes._hasEditor = true;
    env.setHeight(2, 600);
    assert.equal(env.getScrollTop(), 600);
    env.chatEl.dispatch('scroll');

    let blurred = 0;
    let anchorDuringClick = '';
    const doneBtn = createMockButton({
      visible: true,
      onClick() {
        anchorDuringClick = env.chatEl.style.overflowAnchor;
        // 模拟 messageEditDone：先 empty() 瞬时归 0，再恢复渲染高度 1600px
        env.setHeight(2, 0);
        targetMes._hasEditor = false;
        env.setHeight(2, 1600);
        for (const fn of updatedHandlers) fn(2);
      },
    });
    targetMes._doneBtn = doneBtn;

    const ta = {
      ...createMockTextarea(['edit_textarea'], { '.mes': targetMes }),
      blur() {
        blurred++;
      },
    };
    const { event } = createKeyEvent(ta);
    env.doc.dispatch('keydown', event);

    // 刷完微任务与 rAF
    await Promise.resolve();
    while (rafQueue.length > 0) rafQueue.shift()();

    assert.equal(doneBtn.clicked, 1);
    assert.equal(blurred, 1);
    assert.equal(anchorDuringClick, 'none');
    // 编辑后精确还原为点击编辑前的 1600px（与编辑前完全一致）
    assert.equal(env.getScrollTop(), 1600);
  } finally {
    for (const fn of cleanups) fn();
    resetEditScrollState();
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
    globalThis.$ = prevJQuery;
  }
});

test('点编辑后滑到很上面或把编辑 UI 划出视口，再按 Enter：视口画面与滚轮零偏移', async () => {
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  const prevJQuery = globalThis.$;

  const env = createScrollableChatEnv([600, 1200, 600, 600, 1200], 800);
  const rafQueue = [];

  globalThis.document = env.doc;
  globalThis.window = {
    requestAnimationFrame(fn) {
      rafQueue.push(fn);
      return rafQueue.length;
    },
    cancelAnimationFrame() {},
  };
  globalThis.$ = () => ({ length: 0, map: () => ({ get: () => [] }) });

  const cleanups = [];
  try {
    customOptimizations.enable({
      st: {
        getContext: () => ({ messageFormatter: null, eventTypes: {} }),
        on: () => () => {},
        refreshMessage: () => {},
      },
      onCleanup: fn => cleanups.push(fn),
    });

    // === 子场景 1：编辑末层 #4，用户滑到很上面（scrollTop = 120），按 Enter 不偏移 ===
    env.setScrollTop(3400);
    const mes4 = env.children[4];
    const editBtn4 = {
      nodeType: 1,
      closest: sel => (sel.includes('.mes_edit') ? editBtn4 : sel === '.mes' ? mes4 : null),
    };
    env.doc.dispatch('click', { target: editBtn4 });
    mes4._hasEditor = true;
    env.setHeight(4, 500);

    // 用户主动用滚轮滑到最上面
    env.chatEl.dispatch('wheel', { deltaY: -400 });
    env.setScrollTop(120);
    env.chatEl.dispatch('scroll');

    mes4._doneBtn = createMockButton({
      visible: true,
      onClick() {
        // 即使确认期间有异常滚轮抖动（例如被推到 80），也必须准确锁回 120
        env.setHeight(4, 1200);
        env.setScrollTop(80);
      },
    });
    const ta4 = createMockTextarea(['edit_textarea'], { '.mes': mes4 });
    env.doc.dispatch('keydown', createKeyEvent(ta4).event);
    await Promise.resolve();
    while (rafQueue.length > 0) rafQueue.shift()();

    assert.equal(env.getScrollTop(), 120);

    // === 子场景 2：编辑 #1，用户往下滑把 #1 划出视口上方（正在看 #3），按 Enter 补偿上方高度差 ===
    env.setScrollTop(600);
    const mes1 = env.children[1];
    const editBtn1 = {
      nodeType: 1,
      closest: sel => (sel.includes('.mes_edit') ? editBtn1 : sel === '.mes' ? mes1 : null),
    };
    env.doc.dispatch('click', { target: editBtn1 });
    mes1._hasEditor = true;
    env.setHeight(1, 500);

    // 用户往下滚到正在看 #3（此时 #0=600, #1=500, #2=600 -> #3 起点在 1700，设 scrollTop=1800 则 #3.top = -100）
    env.chatEl.dispatch('wheel', { deltaY: 500 });
    env.setScrollTop(1800);
    env.chatEl.dispatch('scroll');
    const mes3TopBefore = env.children[3].getBoundingClientRect().top;

    mes1._doneBtn = createMockButton({
      visible: true,
      onClick() {
        // #1 从编辑态 500px 恢复成渲染态 1200px（+700px）
        mes1._hasEditor = false;
        env.setHeight(1, 1200);
      },
    });
    const ta1 = createMockTextarea(['edit_textarea'], { '.mes': mes1 });
    env.doc.dispatch('keydown', createKeyEvent(ta1).event);
    await Promise.resolve();
    while (rafQueue.length > 0) rafQueue.shift()();

    // #3 在视口中的相对位置必须纹丝不动（scrollTop 精准补偿 +700 => 2500）
    assert.equal(env.children[3].getBoundingClientRect().top, mes3TopBefore);
    assert.equal(env.getScrollTop(), 2500);
  } finally {
    for (const fn of cleanups) fn();
    resetEditScrollState();
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
    globalThis.$ = prevJQuery;
  }
});

test('用户消息按 Enter 触发「保存为新 Swipe」时不抢占滚动锁，交由按钮自身处理滚动', async () => {
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  const prevJQuery = globalThis.$;

  const env = createScrollableChatEnv([600, 600, 600], 800);
  const rafQueue = [];

  globalThis.document = env.doc;
  globalThis.window = {
    requestAnimationFrame(fn) {
      rafQueue.push(fn);
      return rafQueue.length;
    },
    cancelAnimationFrame() {},
  };
  globalThis.$ = () => ({ length: 0, map: () => ({ get: () => [] }) });

  const cleanups = [];
  try {
    customOptimizations.enable({
      st: {
        getContext: () => ({ messageFormatter: null, eventTypes: {} }),
        on: () => () => {},
        refreshMessage: () => {},
      },
      onCleanup: fn => cleanups.push(fn),
    });

    env.setScrollTop(400);
    const userMes = env.children[1];
    userMes._isUser = true;
    const editBtn = {
      nodeType: 1,
      closest: sel => (sel.includes('.mes_edit') ? editBtn : sel === '.mes' ? userMes : null),
    };
    env.doc.dispatch('click', { target: editBtn });
    userMes._hasEditor = true;

    let anchorDuringClick = 'unset';
    const saveSwipeBtn = createMockButton({
      visible: true,
      classes: [`${CSS_PREFIX}-gs-edit-save-swipe`],
      onClick() {
        anchorDuringClick = env.chatEl.style.overflowAnchor;
        // 模拟按钮内部切分支/自动发送将滚动位置更新到新位置 900
        env.setScrollTop(900);
      },
    });
    userMes._saveSwipeBtn = saveSwipeBtn;
    userMes._doneBtn = createMockButton({ visible: true });

    const ta = createMockTextarea(['edit_textarea'], { '.mes': userMes });
    env.doc.dispatch('keydown', createKeyEvent(ta).event);
    await Promise.resolve();
    while (rafQueue.length > 0) rafQueue.shift()();

    assert.equal(saveSwipeBtn.clicked, 1);
    assert.equal(userMes._doneBtn.clicked, 0);
    assert.equal(anchorDuringClick, '');
    assert.equal(env.getScrollTop(), 900);
  } finally {
    for (const fn of cleanups) fn();
    resetEditScrollState();
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
    globalThis.$ = prevJQuery;
  }
});
