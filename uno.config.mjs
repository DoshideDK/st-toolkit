import { defineConfig, presetWind3 } from 'unocss';

export default defineConfig({
  content: {
    pipeline: {
      include: [
        /\.(vue|svelte|[jt]sx|mdx?|astro|elm|php|phtml|html)($|\?)/,
        /(?:^|[\\/])(?:modules|shared|core)[\\/].+\.js($|\?)/,
      ],
    },
  },
  presets: [
    presetWind3(),
  ],
  theme: {
    colors: {
      surface: 'var(--stk-surface)',
      'surface-elevated': 'var(--stk-surface-elevated)',
      'surface-subtle': 'var(--stk-surface-subtle)',
      'surface-hover': 'var(--stk-surface-hover)',
      fg: 'var(--stk-fg)',
      'fg-muted': 'var(--stk-fg-muted)',
      'fg-dim': 'var(--stk-fg-dim)',
      border: 'var(--stk-border)',
      'border-soft': 'var(--stk-border-soft)',
      'border-strong': 'var(--stk-border-strong)',
      accent: 'var(--stk-accent)',
      'accent-subtle': 'var(--stk-accent-subtle)',
      'accent-soft': 'var(--stk-accent-soft)',
      'accent-strong': 'var(--stk-accent-strong)',
      'accent-border': 'var(--stk-accent-border)',
      gold: 'var(--stk-gold)',
      danger: 'var(--stk-danger)',
      'danger-soft': 'var(--stk-danger-soft)',
      'danger-hover': 'var(--stk-danger-hover)',
      'danger-border': 'var(--stk-danger-border)',
      success: 'var(--stk-success)',
    },
  },
  shortcuts: {
    'stk-btn':
      'inline-flex items-center justify-center gap-1.5 rounded-lg border border-border bg-surface-subtle px-2.5 py-1.5 text-xs font-medium text-fg cursor-pointer select-none transition-colors hover:bg-surface-hover hover:border-border-strong disabled:opacity-45 disabled:cursor-not-allowed',
    'stk-btn-primary':
      'inline-flex items-center justify-center gap-1.5 rounded-lg border border-accent-border bg-accent-soft px-2.5 py-1.5 text-xs font-semibold text-fg cursor-pointer select-none transition-colors hover:bg-accent-strong disabled:opacity-45 disabled:cursor-not-allowed',
    'stk-btn-danger':
      'inline-flex items-center justify-center gap-1.5 rounded-lg border border-danger-border bg-danger-soft px-2.5 py-1.5 text-xs font-medium text-danger cursor-pointer select-none transition-colors hover:bg-danger-hover disabled:opacity-45 disabled:cursor-not-allowed',
    'stk-btn-ghost':
      'inline-flex items-center justify-center gap-1.5 rounded-lg border border-transparent bg-transparent px-2 py-1 text-xs text-fg-muted cursor-pointer select-none transition-colors hover:bg-surface-hover hover:text-fg disabled:opacity-40 disabled:cursor-not-allowed',
    'stk-chip':
      'inline-flex items-center gap-1 rounded-full border border-border bg-surface-subtle px-2.5 py-1 text-[11px] text-fg-muted cursor-pointer select-none transition-colors hover:bg-surface-hover hover:text-fg',
    'stk-chip-active':
      'border-accent-border bg-accent-soft text-fg font-semibold',
    'stk-input':
      'w-full rounded-lg border border-border bg-black/28 px-2.5 py-1.5 text-xs text-fg placeholder:text-fg-dim outline-none transition-colors focus:border-accent-border focus:bg-black/38',
    'stk-badge':
      'inline-flex items-center gap-1 rounded-full border border-border-soft bg-surface-subtle px-2 py-0.5 text-[11px] leading-tight text-fg-muted whitespace-nowrap',
  },
});
