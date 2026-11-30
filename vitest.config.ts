import { defineConfig } from 'vitest/config'

/**
 * 纯逻辑单测：只在 Node 环境里跑，不加载 Electron、不联网、不读写真实用户数据。
 * 测试文件与源码同仓，当前放在 `src/main/__tests__` 下，按 `*.test.ts` 收集；
 * 需要 DOM 或 import electron 的模块，先把纯函数拆到无副作用模块再测。
 */
export default defineConfig({
  test: {
    environment: 'node',
    include: ['src/**/*.test.ts'],
    exclude: ['**/node_modules/**', '**/out/**', '**/dist/**']
  }
})
