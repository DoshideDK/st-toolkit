import { defineConfig, presetWind3 } from 'unocss';

export default defineConfig({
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
      'border-strong': 'var(--stk-border-strong)',
      accent: 'var(--stk-accent)',
      'accent-soft': 'var(--stk-accent-soft)',
      gold: 'var(--stk-gold)',
      danger: 'var(--stk-danger)',
      success: 'var(--stk-success)',
    },
  },
  shortcuts: {
    'stk-btn':
      'inline-flex items-center justify-center gap-1.5 rounded-lg border border-border bg-surface-subtle px-2.5 py-1.5 text-xs font-medium text-fg cursor-pointer select-none transition-colors hover:bg-surface-hover hover:border-border-strong disabled:opacity-45 disabled:cursor-not-allowed',
    'stk-btn-primary':
      'stk-btn border-accent/55 bg-accent/20 text-fg hover:bg-accent/30 hover:border-accent/75',
    'stk-btn-danger':
      'stk-btn border-danger/45 bg-danger/14 text-danger hover:bg-danger/24 hover:border-danger/70',
    'stk-btn-ghost':
      'inline-flex items-center justify-center gap-1.5 rounded-lg border border-transparent bg-transparent px-2 py-1 text-xs text-fg-muted cursor-pointer select-none transition-colors hover:bg-surface-hover hover:text-fg disabled:opacity-40 disabled:cursor-not-allowed',
    'stk-chip':
      'inline-flex items-center gap-1 rounded-full border border-border bg-surface-subtle px-2.5 py-1 text-[11px] text-fg-muted cursor-pointer select-none transition-colors hover:bg-surface-hover hover:text-fg',
    'stk-chip-active':
      'border-accent/65 bg-accent/22 text-fg font-medium',
    'stk-input':
      'w-full rounded-lg border border-border bg-black/25 px-2.5 py-1.5 text-xs text-fg placeholder:text-fg-dim outline-none transition-colors focus:border-accent/75',
    'stk-badge':
      'inline-flex items-center gap-1 rounded-full border border-border bg-surface-subtle px-2 py-0.5 text-[11px] leading-tight text-fg-muted whitespace-nowrap',
  },
});
