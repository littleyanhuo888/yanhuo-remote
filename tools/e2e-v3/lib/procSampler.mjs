// 进程资源采样(Windows/Linux):RSS/句柄数时间序列。soak 场景用。
// Windows 无 /proc——用 PowerShell Get-Process;采样间隔秒级,开销可接受。
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
const execFileP = promisify(execFile);

/** 单进程采样:{rssBytes, handleCount?, threadCount?}。进程已死返回 null。 */
export async function sampleProcess(pid) {
  if (process.platform === 'win32') {
    const script = `(Get-Process -Id ${pid} -ErrorAction SilentlyContinue | Select-Object WorkingSet64,HandleCount,Threads | ConvertTo-Json -Compress)`;
    try {
      const { stdout } = await execFileP('powershell', ['-NoProfile', '-Command', script], { timeout: 8000 });
      const text = stdout.trim();
      if (!text) return null;
      const parsed = JSON.parse(text);
      if (!parsed) return null;
      return {
        rssBytes: Number(parsed.WorkingSet64) || 0,
        handleCount: Number(parsed.HandleCount) || 0,
        threadCount: Array.isArray(parsed.Threads) ? parsed.Threads.length : (Number(parsed.Threads) || 0),
      };
    } catch {
      return null;
    }
  }
  try {
    const { stdout } = await execFileP('cat', [`/proc/${pid}/status`], { timeout: 3000 });
    const rssMatch = stdout.match(/VmRSS:\s*(\d+)\s*kB/);
    const threadsMatch = stdout.match(/Threads:\s*(\d+)/);
    return {
      rssBytes: rssMatch ? Number(rssMatch[1]) * 1024 : 0,
      threadCount: threadsMatch ? Number(threadsMatch[1]) : 0,
      handleCount: 0,
    };
  } catch {
    return null;
  }
}

/**
 * 周期采样器:track(pid, label) 登记,sample() 采一轮,series() 取回。
 * 用法:soak 场景每 N 秒 sample() 一次,结束分析趋势。
 */
export class ProcessSampler {
  constructor() {
    this.targets = new Map();
    this.samples = [];
  }
  track(pid, label) {
    this.targets.set(label, pid);
  }
  async sample() {
    const point = { at: Date.now() };
    await Promise.all([...this.targets.entries()].map(async ([label, pid]) => {
      const s = await sampleProcess(pid);
      if (s) point[label] = s;
    }));
    this.samples.push(point);
    return point;
  }
  series() {
    return this.samples;
  }
  /**
   * 趋势分析:对比前 20% 与末 20% 窗口的均值增长率。
   * 返回 {label: {startAvg, endAvg, growthRatio, handleGrowth}} — growthRatio>1.5 视为持续暴涨。
   */
  analyze() {
    const report = {};
    if (this.samples.length < 5) return report;
    const windowSize = Math.max(2, Math.floor(this.samples.length * 0.2));
    const head = this.samples.slice(0, windowSize);
    const tail = this.samples.slice(-windowSize);
    for (const label of this.targets.keys()) {
      const headPts = head.map((p) => p[label]).filter(Boolean);
      const tailPts = tail.map((p) => p[label]).filter(Boolean);
      if (!headPts.length || !tailPts.length) continue;
      const startAvg = headPts.reduce((a, p) => a + p.rssBytes, 0) / headPts.length;
      const endAvg = tailPts.reduce((a, p) => a + p.rssBytes, 0) / tailPts.length;
      const startHandles = headPts.reduce((a, p) => a + (p.handleCount || 0), 0) / headPts.length;
      const endHandles = tailPts.reduce((a, p) => a + (p.handleCount || 0), 0) / tailPts.length;
      report[label] = {
        startAvg: Math.round(startAvg),
        endAvg: Math.round(endAvg),
        growthRatio: startAvg > 0 ? +(endAvg / startAvg).toFixed(3) : null,
        handleGrowth: Math.round(endHandles - startHandles),
      };
    }
    return report;
  }
}
