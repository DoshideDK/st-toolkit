import test from 'node:test';
import assert from 'node:assert/strict';
import {
  RESIZE_DIRECTIONS,
  applyAnchoredPanelDelta,
  applyWindowPointerDelta,
  clampAnchoredPanelSize,
  clampWindowRect,
  clearStoredWindowRect,
  mergePreferredRect,
  normalizeStoredRect,
  readStoredWindowRect,
  resolveWindowDisplayRect,
  writeStoredWindowRect,
} from '../shared/window-geometry.js';

function createMemoryStorage() {
  const map = new Map();
  return {
    getItem: key => (map.has(key) ? map.get(key) : null),
    setItem: (key, val) => map.set(key, String(val)),
    removeItem: key => map.delete(key),
  };
}

test('window-geometry：视口挤压后临时夹取且拉回宽屏自动无损还原', () => {
  const desktopDefault = { x: 712, y: 100, width: 700, height: 700 };
  const preferred = { x: 600, y: 80, width: 700, height: 680 };

  // 挤压到窄屏（420px）时，仅展示矩形临时夹窄，不改动 preferred
  const squeezed = resolveWindowDisplayRect(preferred, desktopDefault, { width: 420, height: 640 });
  assert.equal(squeezed.width, 396);
  assert.equal(squeezed.x, 12);
  assert.deepEqual(preferred, { x: 600, y: 80, width: 700, height: 680 });

  // 浏览器拉回宽屏（1440x900）后，展示矩形完整恢复为原尺寸
  const restored = resolveWindowDisplayRect(preferred, desktopDefault, { width: 1440, height: 900 });
  assert.deepEqual(restored, { x: 600, y: 80, width: 700, height: 680 });

  // 未自定义（preferred 为 null）时，永远随当前视口默认尺寸计算
  const fromDefault = resolveWindowDisplayRect(null, desktopDefault, { width: 1440, height: 900 });
  assert.deepEqual(fromDefault, desktopDefault);
});

test('window-geometry：八向缩放严格锚定对侧边并受最小尺寸与视口边界约束', () => {
  assert.deepEqual(RESIZE_DIRECTIONS, ['n', 's', 'e', 'w', 'ne', 'nw', 'se', 'sw']);
  const vp = { width: 1200, height: 800 };
  const opts = { gap: 12, minWidth: 320, minHeight: 240 };
  const start = { x: 500, y: 200, width: 400, height: 300 };

  // 拖左边框向左拉宽：右边缘（900）严格固定
  const wGrow = applyWindowPointerDelta(start, 'w', -150, 0, vp, opts);
  assert.deepEqual(wGrow, { x: 350, y: 200, width: 550, height: 300 });
  assert.equal(wGrow.x + wGrow.width, start.x + start.width);

  // 拖左边框过度向右收缩：停在 minWidth=320，不推动右边缘
  const wShrink = applyWindowPointerDelta(start, 'w', 300, 0, vp, opts);
  assert.deepEqual(wShrink, { x: 580, y: 200, width: 320, height: 300 });
  assert.equal(wShrink.x + wShrink.width, start.x + start.width);

  // 拖右边框向右拉超视口：左边缘（500）固定，右边缘停在 1200 - 12 = 1188
  const eClamp = applyWindowPointerDelta(start, 'e', 999, 0, vp, opts);
  assert.deepEqual(eClamp, { x: 500, y: 200, width: 688, height: 300 });

  // 拖上边框向上拉高：下边缘（500）严格固定
  const nGrow = applyWindowPointerDelta(start, 'n', 0, -100, vp, opts);
  assert.deepEqual(nGrow, { x: 500, y: 100, width: 400, height: 400 });
  assert.equal(nGrow.y + nGrow.height, start.y + start.height);

  // 拖下边框向下拉高：上边缘（200）固定
  const sGrow = applyWindowPointerDelta(start, 's', 0, 120, vp, opts);
  assert.deepEqual(sGrow, { x: 500, y: 200, width: 400, height: 420 });

  // 拖左上角（nw）同时向左上扩张：右下角（900, 500）固定
  const nwGrow = applyWindowPointerDelta(start, 'nw', -120, -80, vp, opts);
  assert.deepEqual(nwGrow, { x: 380, y: 120, width: 520, height: 380 });
  assert.equal(nwGrow.x + nwGrow.width, 900);
  assert.equal(nwGrow.y + nwGrow.height, 500);

  // 拖右上角（ne）与左下角（sw）
  const ne = applyWindowPointerDelta(start, 'ne', 100, -50, vp, opts);
  assert.deepEqual(ne, { x: 500, y: 150, width: 500, height: 350 });

  const sw = applyWindowPointerDelta(start, 'sw', -50, 80, vp, opts);
  assert.deepEqual(sw, { x: 450, y: 200, width: 450, height: 380 });

  // 移动超出左上边缘时夹回 gap
  const moved = applyWindowPointerDelta(start, 'move', -900, -500, vp, opts);
  assert.deepEqual(moved, { x: 12, y: 12, width: 400, height: 300 });
});

test('window-geometry：mergePreferredRect 按轴合并，窄屏拖动位置不污染未改动宽高', () => {
  // 从未自定义宽高时仅移动位置：只写入 x/y，不锁死被挤窄的 width/height
  const afterMove = mergePreferredRect(null, { x: 20, y: 40, width: 360, height: 500 }, 'move');
  assert.deepEqual(afterMove, { x: 20, y: 40 });

  // 已有宽屏自定义宽高时，窄屏下移动位置不覆写原 width/height
  const existing = { x: 400, y: 80, width: 720, height: 640 };
  const movedInNarrow = mergePreferredRect(existing, { x: 12, y: 30, width: 380, height: 520 }, 'move');
  assert.deepEqual(movedInNarrow, { x: 12, y: 30, width: 720, height: 640 });

  // 仅拖左边框调整宽度：不覆盖原 height
  const resizedW = mergePreferredRect(existing, { x: 300, y: 80, width: 820, height: 520 }, 'w');
  assert.deepEqual(resizedW, { x: 300, y: 80, width: 820, height: 640 });

  // 拖右下角：同时更新四项
  const resizedSE = mergePreferredRect(existing, { x: 400, y: 80, width: 800, height: 700 }, 'se');
  assert.deepEqual(resizedSE, { x: 400, y: 80, width: 800, height: 700 });
});

test('window-geometry：存储读写清洗兼容与右下锚定浮层尺寸缩放', () => {
  const store = createMemoryStorage();
  assert.equal(normalizeStoredRect(null), null);
  assert.equal(normalizeStoredRect({ width: -10, height: 0 }), null);
  assert.deepEqual(normalizeStoredRect({ x: 10.4, y: 20.6, width: 640 }), { x: 10, y: 21, width: 640 });

  writeStoredWindowRect('win.test', { x: 50, y: 60, width: 700, height: 500 }, store);
  assert.deepEqual(readStoredWindowRect('win.test', store), { x: 50, y: 60, width: 700, height: 500 });

  clearStoredWindowRect('win.test', store);
  assert.equal(readStoredWindowRect('win.test', store), null);

  // clampWindowRect 兜底非法值
  assert.deepEqual(clampWindowRect({ x: -100, y: 9999, width: 50, height: 9999 }, { width: 800, height: 600 }), {
    x: 12,
    y: 12,
    width: 280,
    height: 576,
  });

  // 胶囊浮层左/上/左上缩放与边界夹取
  const bounds = { minWidth: 240, minHeight: 160, maxWidth: 600, maxHeight: 500 };
  assert.deepEqual(clampAnchoredPanelSize({ width: 900, height: 100 }, bounds), { width: 600, height: 160 });
  assert.deepEqual(applyAnchoredPanelDelta({ width: 292, height: 300 }, 'w', -108, 50, bounds), {
    width: 400,
    height: 300,
  });
  assert.deepEqual(applyAnchoredPanelDelta({ width: 292, height: 300 }, 'nw', -100, -120, bounds), {
    width: 392,
    height: 420,
  });
});
