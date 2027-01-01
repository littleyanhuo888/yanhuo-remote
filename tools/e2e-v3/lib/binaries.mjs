// 二进制定位/构建:yanhuo CLI、controld、hostd。全部构建产物复制进 temp root,
// 测试运行时与源码树解耦(避免污染与锁冲突)。
import { existsSync, copyFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { REPO_ROOT } from './env.mjs';

const GO = process.platform === 'win32' ? 'C:/Go/bin/go.exe' : 'go';
const GO_ENV = {
  ...process.env,
  GOTOOLCHAIN: 'go1.27.5',
  GOSUMDB: 'sum.golang.org',
};

export function repoPath(...parts) {
  return join(REPO_ROOT, ...parts);
}

/** yanhuo CLI:优先既有 dist 构建;缺失时 bun build:windows。 */
export function ensureYanhuoCli(tempBinDir) {
  const existing = repoPath('yanhuo-coder', 'dist', 'windows-x64', 'yanhuo.exe');
  if (!existsSync(existing)) {
    execFileSync('bun', ['run', 'build:windows'], {
      cwd: repoPath('yanhuo-coder'),
      stdio: 'inherit',
    });
  }
  if (!existsSync(existing)) throw new Error(`yanhuo CLI build missing at ${existing}`);
  const target = join(tempBinDir, 'yanhuo.exe');
  copyFileSync(existing, target);
  // CLI 运行依赖同目录资源时按 build-manifest 补充——当前 v0.3.0 为单文件内嵌,先复制校验。
  return target;
}

/** Go 二进制:controld / hostd。每次构建进 temp(新鲜且隔离)。 */
export function buildGoBinary(name, tempBinDir) {
  const out = join(tempBinDir, process.platform === 'win32' ? `${name}.exe` : name);
  execFileSync(GO, ['build', '-o', out, `./cmd/${name}`], {
    cwd: repoPath('yanhuo-remote-v2'),
    env: GO_ENV,
    stdio: 'inherit',
  });
  if (!existsSync(out)) throw new Error(`${name} build failed`);
  return out;
}

export function ensureBinaries(tempRoot) {
  const binDir = join(tempRoot, 'bin');
  mkdirSync(binDir, { recursive: true });
  return {
    yanhuo: ensureYanhuoCli(binDir),
    controld: buildGoBinary('controld', binDir),
    hostd: buildGoBinary('hostd', binDir),
  };
}
