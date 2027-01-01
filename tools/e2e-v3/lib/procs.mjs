// 进程 supervisor:spawn、输出捕获、Windows 进程树清理。
// Windows 痛点:child.kill 只杀直接子进程,孙子进程(尤其 go/node 派的)会变孤儿
// 持有端口/文件锁——必须 taskkill /T。
import { spawn } from 'node:child_process';
import { execSync } from 'node:child_process';
import { registerCleanup, sleep } from './env.mjs';

const liveProcs = new Set();

/**
 * 启动受监管进程。
 * @param {object} spec { command, args, env, cwd, label, stdoutPath? }
 * 返回 { pid, exited:Promise<code>, stdout:()=>string, stderr:()=>string, kill:async()=>void }
 */
export function supervise(spec) {
  const { command, args = [], env = {}, cwd, label = spec.command } = spec;
  const chunks = { stdout: [], stderr: [] };
  const child = spawn(command, args, {
    env: { ...process.env, ...env },
    cwd,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  child.stdout.on('data', (data) => chunks.stdout.push(data));
  child.stderr.on('data', (data) => chunks.stderr.push(data));

  let resolveExit;
  const exited = new Promise((resolve) => { resolveExit = resolve; });
  child.on('exit', (code) => {
    liveProcs.delete(handle);
    resolveExit(code ?? -1);
  });

  const handle = {
    pid: child.pid,
    label,
    exited,
    stdout: () => Buffer.concat(chunks.stdout).toString('utf8'),
    stderr: () => Buffer.concat(chunks.stderr).toString('utf8'),
    async kill() {
      if (!liveProcs.has(handle)) return;
      liveProcs.delete(handle);
      if (process.platform === 'win32') {
        // /T 整树 /F 强制;进程已退出时 taskkill 报错属正常,吞掉。
        try { execSync(`taskkill /T /F /PID ${child.pid}`, { stdio: 'ignore' }); } catch { /* already dead */ }
      } else {
        try { process.kill(-child.pid, 'SIGKILL'); } catch {
          try { child.kill('SIGKILL'); } catch { /* already dead */ }
        }
      }
      // 给 OS 一点时间释放端口/文件句柄。
      await Promise.race([exited, sleep(1500)]);
    },
  };
  liveProcs.add(handle);
  registerCleanup(() => { void handle.kill(); });
  return handle;
}

/** 场景失败时 dump 相关进程尾部日志,避免盲查。 */
export function tailLog(text, lines = 30) {
  const all = text.trim().split('\n');
  return all.slice(Math.max(0, all.length - lines)).join('\n');
}
