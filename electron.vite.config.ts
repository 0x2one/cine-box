import { resolve } from 'path'
import { defineConfig } from 'electron-vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'

/**
 * 终端本身跑在 Electron 里时（本仓库的 DSH 终端、部分 IDE 插件终端），宿主会把
 * `ELECTRON_RUN_AS_NODE=1` 传给子进程；electron-vite 再原样交给 electron，electron 就退化成
 * 纯 Node 跑 out/main/index.js，`electron.app` 是 undefined，启动直接报
 * `Cannot read properties of undefined (reading 'isPackaged')`（e2e 的 launch-app.ts 里也删过这个变量）。
 * dev / preview 之前把它去掉，应用才能在同一个终端里正常起来；build 时去掉没有副作用。
 */
if (process.env.ELECTRON_RUN_AS_NODE) delete process.env.ELECTRON_RUN_AS_NODE

export default defineConfig({
  main: {
    build: {
      // 网页端需要把 hls.js 作为静态资源内联进主进程（?raw）；不排除的话
      // electron-vite 会把它当运行时依赖 external 掉，打包后 require 不到。
      externalizeDeps: { exclude: ['hls.js'] }
    }
  },
  preload: {},
  renderer: {
    resolve: {
      alias: {
        '@renderer': resolve('src/renderer/src')
      }
    },
    plugins: [react(), tailwindcss()],
    build: {
      rollupOptions: {
        // 主界面、独立播放页、画中画小窗是三个入口：
        // 播放窗加载 out/renderer/player.html，画中画加载 out/renderer/pip.html
        input: {
          index: resolve('src/renderer/index.html'),
          player: resolve('src/renderer/player.html'),
          pip: resolve('src/renderer/pip.html')
        }
      }
    }
  }
})
