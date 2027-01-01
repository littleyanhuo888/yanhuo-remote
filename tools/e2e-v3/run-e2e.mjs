// e2e-v3 一键入口:node tools/e2e-v3/run-e2e.mjs [--only s01,s03] [--json out.json]
// 全部产物在 temp dirs;随机端口;零生产路径。
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { runScenario } from './lib/assert.mjs';

const SCENARIOS = [
  { id: 's01', title: 'daemon ACP v2 incremental resume (reconstructed)', loader: () => import('./scenarios/s01-incremental-resume.mjs') },
  { id: 's02', title: 'dual-client concurrent approval race', loader: () => import('./scenarios/s02-dual-client-approval-race.mjs') },
  { id: 's03', title: 'mid-turn steering injection', loader: () => import('./scenarios/s03-mid-turn-steering.mjs') },
  { id: 's04', title: 'turn checkpoint create/diff/rewind (git+non-git)', loader: () => import('./scenarios/s04-checkpoint-diff-rewind.mjs') },
  { id: 's05', title: 'MCP SSE+streamable-HTTP reconnect circuit breaker', loader: () => import('./scenarios/s05-mcp-transports-reconnect.mjs') },
  { id: 's06', title: 'relay make-before-break tunnel hot-swap', loader: () => import('./scenarios/s06-relay-make-before-break.mjs') },
  { id: 's07', title: 'controld crash-restart durable bot reconciler', loader: () => import('./scenarios/s07-bot-reconciler-restart.mjs') },
  { id: 's08', title: 'self-hosted tRPC full chain (apiKey/chatHistory/host.addMember/automation)', loader: () => import('./scenarios/s08-selfhosted-trpc-chain.mjs') },
  { id: 's09', title: 'tenant isolation negative security matrix', loader: () => import('./scenarios/s09-tenant-isolation-negative.mjs') },
  { id: 's10', title: 'mobile cloud chat protocol (ws-ticket/stream/approval/outbox)', loader: () => import('./scenarios/s10-mobile-cloud-chat-protocol.mjs') },
  { id: 's11', title: 'mobile git/files/terminal full chain + turn checkpoint undo', loader: () => import('./scenarios/s11-mobile-git-files-terminal-checkpoint.mjs') },
  { id: 's12', title: 'soak steady-state 5min memory/handles/error-rate under churn+reconnects', loader: () => import('./scenarios/s12-soak-steady-state.mjs') },
  { id: 's13', title: 'custom external CLI via ACP full chain (probe/session/approval/model/resume)', loader: () => import('./scenarios/s13-custom-acp-full-chain.mjs') },
  { id: 's14', title: 'phone cloud via controld tunnel (installedChatAgents + custom ACP turn)', loader: () => import('./scenarios/s14-phone-cloud-custom-acp.mjs') },
  { id: 's15', title: 'yanhuo-coder v0.3.x image prompt via acp --daemon + incremental resume', loader: () => import('./scenarios/s15-yanhuo-coder-image-daemon.mjs') },
];

const args = process.argv.slice(2);
const onlyIdx = args.indexOf('--only');
const only = onlyIdx >= 0 ? args[onlyIdx + 1].split(',').map((x) => x.trim()) : null;
const jsonIdx = args.indexOf('--json');
const jsonOut = jsonIdx >= 0 ? args[jsonIdx + 1] : null;

const selected = only ? SCENARIOS.filter((s) => only.includes(s.id)) : SCENARIOS;
if (selected.length === 0) {
  console.error('no scenarios selected');
  process.exit(2);
}

const results = [];
for (const scenario of selected) {
  process.stdout.write(`[e2e] running ${scenario.id}: ${scenario.title} ... `);
  try {
    const module = await scenario.loader();
    const result = await runScenario(scenario.id, scenario.title, module.default);
    results.push(result);
    process.stdout.write(`${result.status} (${result.durationMs}ms)\n`);
    if (result.status !== 'PASS') {
      process.stdout.write(`  error: ${(result.error ?? '').split('\n')[0]}\n`);
    }
  } catch (error) {
    results.push({ id: scenario.id, title: scenario.title, status: 'FAIL', error: String(error?.stack ?? error).slice(0, 2000), durationMs: 0 });
    process.stdout.write(`FAIL (loader)\n  error: ${String(error?.message ?? error)}\n`);
  }
}

const summary = {
  generatedAt: new Date().toISOString(),
  total: results.length,
  pass: results.filter((r) => r.status === 'PASS').length,
  fail: results.filter((r) => r.status === 'FAIL').length,
  blocked: results.filter((r) => r.status === 'BLOCKED').length,
  results,
};

if (jsonOut) {
  writeFileSync(jsonOut, JSON.stringify(summary, null, 1));
}
console.log(`\n[e2e] total=${summary.total} pass=${summary.pass} fail=${summary.fail} blocked=${summary.blocked}`);
process.exit(summary.fail > 0 ? 1 : 0);
