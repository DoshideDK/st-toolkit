import { afterEach, describe, expect, it, vi } from 'vitest';
import { defineComponent, h, nextTick } from 'vue';
import { bus } from '../core/bus.js';
import { registry } from '../core/registry.js';
import { mountShadowApp } from '../shared/vue-host.js';

function createMinimalJQueryStub() {
  const readyCallbacks = [];

  function wrap(nodes) {
    const list = Array.from(nodes).filter(Boolean);
    const jq = {
      length: list.length,
      get(idx) {
        return idx === undefined ? list : list[idx];
      },
      each(fn) {
        list.forEach((el, i) => fn.call(el, i, el));
        return jq;
      },
      map(fn) {
        const mapped = list.map((el, i) => fn.call(el, i, el)).filter(v => v != null);
        return {
          get: () => mapped,
          length: mapped.length,
        };
      },
      find(selector) {
        const found = [];
        for (const el of list) {
          if (typeof el.querySelectorAll === 'function') {
            found.push(...el.querySelectorAll(selector));
          }
        }
        return wrap(found);
      },
      on() {
        return jq;
      },
      off() {
        return jq;
      },
      attr(name, val) {
        if (val === undefined) return list[0]?.getAttribute?.(name);
        for (const el of list) el.setAttribute?.(name, String(val));
        return jq;
      },
      text(val) {
        if (val === undefined) return list.map(el => el.textContent || '').join('');
        for (const el of list) el.textContent = String(val);
        return jq;
      },
      html(val) {
        if (val === undefined) return list[0]?.innerHTML || '';
        for (const el of list) el.innerHTML = String(val);
        return jq;
      },
      addClass(...names) {
        for (const el of list) {
          for (const cls of names.join(' ').split(/\s+/).filter(Boolean)) el.classList?.add(cls);
        }
        return jq;
      },
      removeClass(...names) {
        for (const el of list) {
          for (const cls of names.join(' ').split(/\s+/).filter(Boolean)) el.classList?.remove(cls);
        }
        return jq;
      },
      toggleClass(cls, force) {
        for (const el of list) el.classList?.toggle(cls, force);
        return jq;
      },
      remove() {
        for (const el of list) el.remove?.();
        return jq;
      },
      append(child) {
        const target = list[0];
        if (!target) return jq;
        const nodesToInsert = typeof child === 'string' ? wrapFromHtml(child) : child?.get ? child.get() : [child];
        for (const n of nodesToInsert) if (n) target.appendChild(n);
        return jq;
      },
      insertBefore(targetSel) {
        const ref = typeof targetSel === 'string' ? document.querySelector(targetSel) : targetSel?.get ? targetSel.get(0) : targetSel;
        if (ref?.parentNode) {
          for (const el of list) ref.parentNode.insertBefore(el, ref);
        }
        return jq;
      },
      insertAfter(targetSel) {
        const ref = typeof targetSel === 'string' ? document.querySelector(targetSel) : targetSel?.get ? targetSel.get(0) : targetSel;
        if (ref?.parentNode) {
          for (const el of list) ref.parentNode.insertBefore(el, ref.nextSibling);
        }
        return jq;
      },
      css() {
        return jq;
      },
      prop() {
        return jq;
      },
      val(v) {
        if (v === undefined) return list[0]?.value ?? '';
        for (const el of list) el.value = v;
        return jq;
      },
      show() {
        return jq;
      },
      hide() {
        return jq;
      },
      is(sel) {
        return list.some(el => el.matches?.(sel));
      },
      closest(sel) {
        return wrap(list.map(el => el.closest?.(sel)).filter(Boolean));
      },
      children(sel) {
        const out = [];
        for (const el of list) {
          for (const child of el.children || []) {
            if (!sel || child.matches?.(sel)) out.push(child);
          }
        }
        return wrap(out);
      },
    };
    list.forEach((el, i) => {
      jq[i] = el;
    });
    return jq;
  }

  function wrapFromHtml(html) {
    const tpl = document.createElement('template');
    tpl.innerHTML = html.trim();
    return Array.from(tpl.content.childNodes);
  }

  function jQueryFn(arg) {
    if (typeof arg === 'function') {
      readyCallbacks.push(arg);
      return wrap([]);
    }
    if (!arg) return wrap([]);
    if (typeof arg === 'string') {
      const trimmed = arg.trim();
      if (trimmed.startsWith('<')) return wrap(wrapFromHtml(trimmed));
      try {
        return wrap(document.querySelectorAll(trimmed));
      } catch {
        return wrap([]);
      }
    }
    if (arg === document || arg === window || arg instanceof Node) return wrap([arg]);
    if (Array.isArray(arg)) return wrap(arg);
    if (typeof arg.get === 'function') return arg;
    return wrap([]);
  }

  jQueryFn._flushReady = () => {
    while (readyCallbacks.length > 0) {
      const fn = readyCallbacks.shift();
      fn();
    }
  };

  return jQueryFn;
}

async function flushTicks(n = 4) {
  for (let i = 0; i < n; i += 1) await nextTick();
}

describe('真实运行期单例与全量模块集成冒烟', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('mountShadowApp 透传含真实 EventBus（#target 私有字段）的 ctx 时事件收发正常', async () => {
    const received = [];
    const BusProbe = defineComponent({
      props: { ctx: Object },
      setup(props) {
        let off = null;
        return () =>
          h(
            'button',
            {
              class: 'bus-trigger',
              onClick: () => {
                off?.();
                off = props.ctx.bus.on('smoke:ping', detail => received.push(detail));
                props.ctx.bus.emit('smoke:ping', { ok: true });
                off();
                off = null;
              },
            },
            'ping',
          );
      },
    });

    const handle = mountShadowApp(
      BusProbe,
      { ctx: { bus, settings: {} } },
      { id: 'smoke_bus_probe_host', injectCss: false },
    );

    handle.shadowRoot.querySelector('.bus-trigger')?.click();
    await flushTicks(2);

    expect(received).toEqual([{ ok: true }]);
    handle.unmount();
  });

  it('真实入口 index.js 启动全部模块，总设置面板渲染完整且逐项展开与热开关零报错', async () => {
    document.body.innerHTML = `
      <div id="extensions_settings2"></div>
      <div id="extensionsMenu"></div>
      <div id="options">
        <div class="options-content">
          <a id="option_select_chat"></a>
          <a id="option_continue"></a>
        </div>
      </div>
      <div id="send_form">
        <div id="nonQRFormItems"></div>
        <div id="rightSendForm"><div id="mes_stop"></div></div>
      </div>
      <div id="chat"></div>
    `;

    const jq = createMinimalJQueryStub();
    globalThis.jQuery = jq;
    globalThis.$ = jq;
    globalThis.toastr = {
      success: vi.fn(),
      info: vi.fn(),
      warning: vi.fn(),
      error: vi.fn(),
    };
    window.ResizeObserver =
      window.ResizeObserver ||
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      };
    window.matchMedia =
      window.matchMedia ||
      (() => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
    window.fetch = vi.fn(async () => ({
      ok: true,
      json: async () => ({}),
      text: async () => '',
    }));
    globalThis.fetch = window.fetch;

    const extSettings = {};
    globalThis.SillyTavern = {
      getContext: () => ({
        extensionSettings: extSettings,
        saveSettingsDebounced: vi.fn(),
        eventSource: { on() {}, removeListener() {}, emit() {} },
        eventTypes: {},
        chat: [],
        chatMetadata: {},
      }),
    };

    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    await import('../index.js');
    jq._flushReady();
    await flushTicks(4);

    const registered = registry.list();
    expect(registered.length).toBeGreaterThanOrEqual(12);
    expect(errorSpy.mock.calls).toEqual([]);
    for (const mod of registered) {
      expect(registry.isEnabled(mod.id)).toBe(true);
    }

    const drawerContent = document.querySelector('#stk_settings_root .inline-drawer-content');
    expect(drawerContent).toBeTruthy();

    const shadowHost = document.getElementById('stk_settings_shadow_host');
    const sr = shadowHost?.shadowRoot;
    expect(sr).toBeTruthy();

    const cards = Array.from(sr.querySelectorAll('[data-module-id]'));
    expect(cards.length).toBe(registered.length);
    expect(sr.textContent).toContain(`已启用 ${registered.length} / ${registered.length}`);

    // 逐个点击模块卡片，确认有设置项的模块全部正常展开且无异常
    for (const mod of registered) {
      const card = sr.querySelector(`[data-module-id="${mod.id}"]`);
      expect(card).toBeTruthy();
      const head = card.querySelector(':scope > div');
      head.click();
      await flushTicks(3);
      if (mod.hasSettingsUI) {
        expect(card.children.length).toBeGreaterThan(1);
        expect(card.children[1].textContent.trim().length).toBeGreaterThan(0);
      }
    }

    // 验证面板内开关能驱动真实 registry 热停用与热启用
    const firstCard = sr.querySelector(`[data-module-id="${registered[0].id}"]`);
    const toggleBtn = firstCard.querySelector('button[role="switch"]');
    expect(toggleBtn).toBeTruthy();
    toggleBtn.click();
    await flushTicks(2);
    expect(registry.isEnabled(registered[0].id)).toBe(false);
    expect(sr.textContent).toContain(`已启用 ${registered.length - 1} / ${registered.length}`);

    toggleBtn.click();
    await flushTicks(2);
    expect(registry.isEnabled(registered[0].id)).toBe(true);
    expect(sr.textContent).toContain(`已启用 ${registered.length} / ${registered.length}`);

    expect(errorSpy.mock.calls).toEqual([]);

    // 清理启用的模块副作用
    for (const mod of registered) {
      registry.disable(mod.id);
    }
  });
});
