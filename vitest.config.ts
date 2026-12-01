import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { FantasticAutoImports, FantasticComponentsResolver } from '@fantastic-admin/components/resolver'
import vue from '@vitejs/plugin-vue'
import vueJsx from '@vitejs/plugin-vue-jsx'
import autoImport from 'unplugin-auto-import/vite'
import components from 'unplugin-vue-components/vite'
import { NaiveUiResolver } from 'unplugin-vue-components/resolvers'
import { defineConfig } from 'vitest/config'

const rootDir = fileURLToPath(new URL('.', import.meta.url))
const turboConsoleVirtualId = 'virtual:fantastic-admin/turbo-console'
const resolvedTurboConsoleVirtualId = `\0${turboConsoleVirtualId}`

export default defineConfig({
  plugins: [
    vue(),
    vueJsx(),
    {
      name: 'vitest-turbo-console-bridge',
      resolveId(id) {
        if (id === turboConsoleVirtualId) {
          return resolvedTurboConsoleVirtualId
        }
      },
      load(id) {
        if (id === resolvedTurboConsoleVirtualId) {
          return 'export function warnKeepAliveComponentNameMissing() {}'
        }
      },
    },
    autoImport({
      imports: [
        'vue',
        'vue-router',
        'pinia',
        FantasticAutoImports,
      ],
      dts: false,
      dirs: [
        './src/store/modules/**/*',
        './src/composables/**/*',
      ],
    }),
    components({
      globs: [
        'src/components/*/index.vue',
      ],
      dts: false,
      resolvers: [
        FantasticComponentsResolver(),
        NaiveUiResolver(),
      ],
    }),
  ],
  resolve: {
    alias: {
      '@': path.resolve(rootDir, 'src'),
      '#': path.resolve(rootDir, 'src/types'),
    },
  },
  test: {
    environment: 'happy-dom',
    include: ['src/**/*.spec.ts'],
    setupFiles: ['src/test/vitest.setup.ts'],
  },
})
