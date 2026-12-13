import react from '@vitejs/plugin-react';
import { defineConfig } from 'vitest/config';

// Wave 0 测试基建:不额外新增 setup 文件,直接以 jest-dom 的 Vitest
// 入口作为 setupFile;globals 开启后 Testing Library 可自动 cleanup。
export default defineConfig({
  plugins: [react()],
  test: {
    environment: 'jsdom',
    globals: true,
    setupFiles: ['@testing-library/jest-dom/vitest'],
    include: [
      'src/**/*.test.{ts,tsx}',
      'src/**/*.spec.{ts,tsx}',
      'src/**/__tests__/**/*.{test,spec}.{ts,tsx}',
    ],
    passWithNoTests: true,
    restoreMocks: true,
    clearMocks: true,
  },
});
