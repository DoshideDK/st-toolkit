import { execSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import vue from '@vitejs/plugin-vue';
import UnoCSS from 'unocss/vite';
import { defineConfig } from 'vitest/config';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, 'package.json'), 'utf8'));

function resolveBuildId() {
  if (process.env.STK_BUILD_ID) return process.env.STK_BUILD_ID;
  try {
    return execSync('git rev-parse --short HEAD', { cwd: __dirname, stdio: ['ignore', 'pipe', 'ignore'] })
      .toString()
      .trim();
  } catch {
    return String(Date.now());
  }
}

const buildId = resolveBuildId();
const SHADOW_CSS_PLACEHOLDER = '__STK_INLINE_SHADOW_CSS_PLACEHOLDER__';

function extensionDistributionPlugin() {
  return {
    name: 'stk-extension-distribution',
    closeBundle() {
      const distDir = path.join(__dirname, 'dist');
      if (!fs.existsSync(distDir)) return;

      const shadowCssPath = path.join(distDir, 'shadow.css');
      const indexJsPath = path.join(distDir, 'index.js');
      if (!fs.existsSync(shadowCssPath)) {
        throw new Error('Build verification failed: dist/shadow.css was not emitted');
      }
      if (!fs.existsSync(indexJsPath)) {
        throw new Error('Build verification failed: dist/index.js was not emitted');
      }

      const shadowCssText = fs.readFileSync(shadowCssPath, 'utf8');
      if (!shadowCssText.includes('--stk-surface')) {
        throw new Error('Build verification failed: dist/shadow.css is missing --stk-surface tokens');
      }
      if (/background-color:var\(--stk-(?:accent|danger)\)[;}]/.test(shadowCssText)) {
        throw new Error('Build verification failed: opaque --stk-accent/--stk-danger background detected in shadow.css');
      }
      const hasBorderPreflight =
        /border:0 solid\b/.test(shadowCssText) ||
        (/border-width:0\b/.test(shadowCssText) && /border-style:solid\b/.test(shadowCssText));
      if (!hasBorderPreflight) {
        throw new Error('Build verification failed: dist/shadow.css is missing universal border-style: solid preflight');
      }
      if (/button\{[^}]*border(?:-style)?:none\b/.test(shadowCssText)) {
        throw new Error('Build verification failed: button reset in dist/shadow.css must not set border: none');
      }
      if (!shadowCssText.includes('#4ade80') || !shadowCssText.includes('#60a5fa')) {
        throw new Error('Build verification failed: dist/shadow.css is missing UnoCSS utilities declared in JS modules (e.g. entry-meta.js)');
      }

      let indexCode = fs.readFileSync(indexJsPath, 'utf8');
      const replacement = JSON.stringify(shadowCssText);
      let injected = false;
      for (const needle of [
        JSON.stringify(SHADOW_CSS_PLACEHOLDER),
        `'${SHADOW_CSS_PLACEHOLDER}'`,
        `\`${SHADOW_CSS_PLACEHOLDER}\``,
      ]) {
        if (indexCode.includes(needle)) {
          indexCode = indexCode.replace(needle, replacement);
          injected = true;
          break;
        }
      }
      if (!injected) {
        throw new Error('Build verification failed: shadow CSS placeholder not found in dist/index.js');
      }

      // 将完整 Shadow CSS 内联进 index.js 供 adoptedStyleSheets 同步挂载，零网络往返与零 FOUC
      fs.writeFileSync(indexJsPath, indexCode, 'utf8');
      fs.unlinkSync(shadowCssPath);

      const panelSrc = path.join(__dirname, 'styles', 'panel.css');
      const panelDestDir = path.join(distDir, 'styles');
      fs.mkdirSync(panelDestDir, { recursive: true });
      fs.copyFileSync(panelSrc, path.join(panelDestDir, 'panel.css'));

      const manifest = JSON.parse(fs.readFileSync(path.join(__dirname, 'manifest.json'), 'utf8'));
      const distManifest = {
        ...manifest,
        js: `index.js?v=${buildId}`,
        css: `styles/panel.css?v=${buildId}`,
      };
      fs.writeFileSync(
        path.join(distDir, 'manifest.json'),
        `${JSON.stringify(distManifest, null, 2)}\n`,
        'utf8',
      );
    },
  };
}

export default defineConfig(({ mode }) => ({
  base: './',
  define: {
    __STK_BUILD__: JSON.stringify(buildId),
    __STK_VERSION__: JSON.stringify(pkg.version || '0.1.0'),
    'process.env.NODE_ENV': JSON.stringify(mode === 'development' ? 'development' : 'production'),
    __VUE_OPTIONS_API__: 'true',
    __VUE_PROD_DEVTOOLS__: 'false',
    __VUE_PROD_HYDRATION_MISMATCH_DETAILS__: 'false',
  },
  plugins: [
    UnoCSS(),
    vue(),
    extensionDistributionPlugin(),
  ],
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    target: 'esnext',
    cssCodeSplit: false,
    assetsInlineLimit: 0,
    chunkSizeWarningLimit: 2000,
    sourcemap: mode === 'development' ? 'inline' : false,
    minify: mode === 'production',
    rollupOptions: {
      input: path.resolve(__dirname, 'index.js'),
      output: {
        format: 'es',
        entryFileNames: 'index.js',
        codeSplitting: false,
        assetFileNames: assetInfo => {
          const names = assetInfo.names || (assetInfo.name ? [assetInfo.name] : []);
          const orig = assetInfo.originalFileNames || [];
          const isLegacyFileAsset = orig.some(p => p.includes('/') || p.includes('\\'));
          if (!isLegacyFileAsset && names.some(n => n.endsWith('.css'))) {
            return 'shadow.css';
          }
          return 'assets/[name]-[hash][extname]';
        },
      },
    },
  },
  test: {
    environment: 'jsdom',
    include: ['tests/**/*.spec.{js,mjs}'],
    globals: true,
    css: false,
  },
}));
