# Yanhuo Coder Performance Benchmark (v0.2.0)

Status: `PASS` (`bun run benchmark:performance`, fixed ACP v2 async completion in `scripts/benchmark.ts` for v0.2.0)

## 1. Running It

```sh
bun run build:windows
bun run benchmark:performance
```

Outputs:
- `dist/benchmark/performance-benchmark.json`
- `dist/benchmark/performance-benchmark.md`

## 2. Clean v0.2.0 Baseline Run (`2026-12-19T05:33:55.640Z`)

Host: `win32 10.0.26300 (x64)`, Bun `1.4.3`, `18 × Intel(R) Core(TM) Ultra 5 125H`.
Iterations: startup 10, ACP 5, warmup 1. Mock model latency: 0 ms.
Fixtures: small (`10 turns / 40 messages / 111 events / 33.1 KiB`), large (`500 turns / 2,000 messages / 5,501 events / 1.60 MiB`).

### Startup Latency & Peak RSS

| Target | Command | Mean | Median | p95 | Max | Mean Peak RSS |
|---|---|---:|---:|---:|---:|---:|
| `windows-exe` (v0.2.0) | `--version` | 76.0 ms | 73.2 ms | 90.2 ms | 102.9 ms | 28.06 MiB |
| `windows-exe` (v0.2.0) | `--help` | 73.6 ms | 73.1 ms | 78.3 ms | 79.9 ms | 28.06 MiB |
| `source-bun` | `--version` | 94.3 ms | 92.4 ms | 105.7 ms | 115.3 ms | 49.06 MiB |
| `source-bun` | `--help` | 93.6 ms | 92.2 ms | 103.1 ms | 103.8 ms | 49.84 MiB |

### ACP v2 Lifecycle Timings

| Target | Metric | Mean | Median | p95 | Max |
|---|---|---:|---:|---:|---:|
| `windows-exe` (v0.2.0) | process ready | 76.4 ms | 75.6 ms | 78.6 ms | 79.0 ms |
| `windows-exe` (v0.2.0) | `initialize` | 2.8 ms | 2.6 ms | 3.4 ms | 3.5 ms |
| `windows-exe` (v0.2.0) | `session/new` | 23.2 ms | 23.4 ms | 25.1 ms | 25.5 ms |
| `windows-exe` (v0.2.0) | `session/prompt` (end-to-end v2 idle, mock) | 123.0 ms | 123.5 ms | 128.3 ms | 128.7 ms |
| `windows-exe` (v0.2.0) | `session/resume` small (40 msgs) | 16.9 ms | 15.5 ms | 20.4 ms | 20.7 ms |
| `windows-exe` (v0.2.0) | `session/resume` large (2,000 msgs) | 37.1 ms | 37.4 ms | 38.2 ms | 38.4 ms |
| `windows-exe` (v0.2.0) | close | 17.1 ms | 13.8 ms | 27.0 ms | 30.2 ms |
| `source-bun` | process ready | 95.7 ms | 96.9 ms | 97.8 ms | 97.9 ms |
| `source-bun` | `session/prompt` (end-to-end v2 idle, mock) | 123.0 ms | 122.1 ms | 126.5 ms | 126.8 ms |
| `source-bun` | `session/resume` small (40 msgs) | 16.6 ms | 16.4 ms | 18.7 ms | 19.1 ms |
| `source-bun` | `session/resume` large (2,000 msgs) | 34.0 ms | 34.3 ms | 35.5 ms | 35.8 ms |

### ACP Peak RSS & Cleanup

- `windows-exe` ACP peak RSS: mean `55.93 MiB`, max `56.22 MiB` (after 2,000-message replay).
- `source-bun` ACP peak RSS: mean `70.31 MiB`, max `71.83 MiB`.
- Active child processes after close: `0`; forced kills: `0`; temporary root removed: `true`.
