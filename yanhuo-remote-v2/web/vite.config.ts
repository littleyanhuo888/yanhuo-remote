import react from '@vitejs/plugin-react';
import { defineConfig, type Plugin } from 'vite';

// web/package.json 当前不能新增 @types/node，因此这里只声明本配置实际用到
// 的最小 Node API 面。Vite 7 要求的 Node 版本均包含 process.getBuiltinModule；
// spawnSync 使用参数数组且 shell:false，Windows/中文/空格路径不会经过 shell 二次解析。
type NodeRuntime = {
  execPath: string;
  getBuiltinModule: (id: string) => unknown;
};

type NodePathModule = {
  resolve: (...parts: string[]) => string;
  join: (...parts: string[]) => string;
};

type SpawnSyncResult = {
  status: number | null;
  signal?: string | null;
  error?: Error;
};

type NodeChildProcessModule = {
  spawnSync: (
    command: string,
    args: readonly string[],
    options: {
      cwd: string;
      stdio: 'inherit';
      shell: false;
    },
  ) => SpawnSyncResult;
};

function getNodeRuntime(): NodeRuntime {
  const candidate = (globalThis as { process?: Partial<NodeRuntime> }).process;
  if (
    !candidate ||
    typeof candidate.execPath !== 'string' ||
    typeof candidate.getBuiltinModule !== 'function'
  ) {
    throw new Error('vite.config.ts requires Node.js process.getBuiltinModule (Node >= 20.19)');
  }
  return candidate as NodeRuntime;
}

function runServiceWorkerVersionScript(root: string, configuredOutDir: string): void {
  const runtime = getNodeRuntime();
  const path = runtime.getBuiltinModule('node:path') as NodePathModule;
  const childProcess = runtime.getBuiltinModule('node:child_process') as NodeChildProcessModule;
  const scriptPath = path.join(root, 'scripts', 'gen-sw-version.mjs');
  const outDir = path.resolve(root, configuredOutDir);

  const result = childProcess.spawnSync(runtime.execPath, [scriptPath, outDir], {
    cwd: root,
    stdio: 'inherit',
    shell: false,
  });

  if (result.error) {
    throw new Error(`gen-sw-version.mjs 启动失败: ${result.error.message}`);
  }
  if (result.status === 0 && !result.signal) {
    return;
  }
  if (result.signal) {
    throw new Error(`gen-sw-version.mjs 被信号终止: ${result.signal}`);
  }
  throw new Error(`gen-sw-version.mjs 退出码非零: ${result.status ?? 'unknown'}`);
}

function serviceWorkerVersionPlugin(): Plugin {
  let root: string | undefined;
  let configuredOutDir = 'dist';

  return {
    name: 'yanhuo-service-worker-versioning',
    apply: 'build',
    configResolved(config) {
      root = config.root;
      configuredOutDir = config.build.outDir;
    },
    closeBundle() {
      if (!root) {
        throw new Error('yanhuo-service-worker-versioning: configResolved 尚未执行');
      }
      runServiceWorkerVersionScript(root, configuredOutDir);
    },
  };
}

export default defineConfig({
  plugins: [react(), serviceWorkerVersionPlugin()],
  build: {
    rollupOptions: {
      output: {
        manualChunks(id) {
          const normalizedId = id.replace(/\\/g, '/');
          if (!normalizedId.includes('/node_modules/')) {
            return undefined;
          }
          // React/ReactDOM 升级节奏与应用代码不同,单独成 chunk 后既能利用长期
          // immutable 缓存,也把主应用 chunk 降到 500KB 警告线以下。
          if (/\/node_modules\/(?:react|react-dom|scheduler)(?:\/|$)/.test(normalizedId)) {
            return 'vendor-react';
          }
          return 'vendor';
        },
      },
    },
  },
  server: {
    host: '0.0.0.0',
    port: 5173,
    proxy: {
      '/api': {
        target: 'http://127.0.0.1:4735',
        changeOrigin: true,
      },
      '/auth': {
        target: 'http://127.0.0.1:4735',
        changeOrigin: true,
      },
      '/hosts': {
        target: 'http://127.0.0.1:4735',
        changeOrigin: true,
        ws: true,
      },
      '/v2': {
        target: 'http://127.0.0.1:4735',
        changeOrigin: true,
        ws: true,
      },
      '/healthz': {
        target: 'http://127.0.0.1:4735',
        changeOrigin: true,
      },
    },
  },
  preview: {
    host: '0.0.0.0',
    port: 4173,
  },
});
