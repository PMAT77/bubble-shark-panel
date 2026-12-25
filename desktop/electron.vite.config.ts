import { resolve } from 'node:path'
import vue from '@vitejs/plugin-vue'
import { defineConfig, externalizeDepsPlugin } from 'electron-vite'

export default defineConfig({
  main: {
    plugins: [externalizeDepsPlugin()],
    resolve: {
      alias: {
        '@shared': resolve(__dirname, '../shared'),
      },
    },
    build: {
      rollupOptions: {
        output: {
          format: 'cjs',
          entryFileNames: '[name].js',
        },
      },
    },
  },
  preload: {
    plugins: [externalizeDepsPlugin()],
    resolve: {
      alias: {
        '@shared': resolve(__dirname, '../shared'),
      },
    },
    build: {
      rollupOptions: {
        input: {
          'local-bridge': resolve(__dirname, 'src/preload/local-bridge.ts'),
          'shell-bridge': resolve(__dirname, 'src/preload/shell-bridge.ts'),
        },
        output: {
          format: 'cjs',
          entryFileNames: '[name].js',
        },
      },
    },
  },
  renderer: {
    root: resolve(__dirname, 'src/shell'),
    server: {
      // 显式绑定 IPv4 回环，避免 Vite 仅监听 ::1 导致 Windows 代理环境下 Electron 访问 localhost 超时
      host: '127.0.0.1',
    },
    resolve: {
      alias: {
        '@shared': resolve(__dirname, '../shared'),
      },
    },
    build: {
      rollupOptions: {
        input: resolve(__dirname, 'src/shell/index.html'),
      },
    },
    plugins: [vue()],
  },
})
