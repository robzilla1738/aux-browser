import tailwindcss from '@tailwindcss/vite';
import {defineConfig} from 'vite';
import {highlighting} from './build/highlighting.mjs';
import {ghostty} from './build/ghostty/build.mjs';

export default defineConfig({
  base: './',
  plugins: [tailwindcss(), highlighting(), ghostty()],
  build: {
    target: 'chrome158',
    outDir: '.preview/dist',
    assetsDir: 'aux',
    assetsInlineLimit: 0,
    modulePreload: {polyfill: false},
    rollupOptions: {
      input: ['aux-preview.html', 'aux-chat-preview.html', 'aux-settings-preview.html', 'aux-newtab-preview.html', 'aux-setup-preview.html', 'aux-frames-preview.html', 'aux-app-preview.html', 'aux-tab-search-preview.html', 'aux-minipopup-preview.html'],
      onwarn: (warning, warn) => (warning.code === 'MODULE_LEVEL_DIRECTIVE' ? undefined : warn(warning)),
      output: {codeSplitting: {groups: [{name: 'react', test: /node_modules\/.pnpm\/(react|react-dom|scheduler)@/}, {name: 'markdown', test: /node_modules\/.pnpm\/(?!lucide-react|react|react-dom|scheduler)/}]}},
    },
  },
});
