# Wave 2 E2E summary (S13–S15 + full S01–S15)

Date: 2027-01-01  
Owner: Subagent E  
Scope: `tools/e2e-v3/**` and `docs/wave5/evidence/**` only. Product trees were not patched.

## Commands

```text
node tools/e2e-v3/run-e2e.mjs --only s13,s14,s15 --json docs/wave5/evidence/s13-s15.json
node tools/e2e-v3/run-e2e.mjs --json docs/wave5/evidence/s01-s15.json
```

S12 ran at the default 5-minute soak duration (`343192ms`). Assertions were not weakened.

## S13–S15 targeted run

Evidence: `docs/wave5/evidence/s13-s15.json`  
Result: **3/3 PASS**

| Scenario | Status | Duration |
|---|---|---|
| s13 custom external CLI via ACP full chain | PASS | 13593ms |
| s14 phone cloud via controld tunnel | PASS | 11617ms |
| s15 yanhuo-coder image via `acp --daemon` | PASS | 19227ms |

## Full S01–S15 regression

Evidence: `docs/wave5/evidence/s01-s15.json`  
Result: **15/15 PASS**, fail=0, blocked=0

| Scenario | Status | Duration |
|---|---|---|
| s01 daemon ACP v2 incremental resume | PASS | 4484ms |
| s02 dual-client concurrent approval race | PASS | 9136ms |
| s03 mid-turn steering injection | PASS | 10017ms |
| s04 turn checkpoint create/diff/rewind | PASS | 6220ms |
| s05 MCP SSE+streamable-HTTP reconnect circuit breaker | PASS | 22358ms |
| s06 relay make-before-break tunnel hot-swap | PASS | 3746ms |
| s07 controld crash-restart durable bot reconciler | PASS | 4842ms |
| s08 self-hosted tRPC full chain | PASS | 3777ms |
| s09 tenant isolation negative security matrix | PASS | 7770ms |
| s10 mobile cloud chat protocol | PASS | 70318ms |
| s11 mobile git/files/terminal + checkpoint undo | PASS | 25796ms |
| s12 soak steady-state 5min | PASS | 343192ms |
| s13 custom external CLI via ACP full chain | PASS | 14643ms |
| s14 phone cloud via controld tunnel | PASS | 12567ms |
| s15 yanhuo-coder image via `acp --daemon` | PASS | 19554ms |

## Locked contracts verified

- Custom ACP harness is `custom-acp:<configId>`.
- New Claude/Codex sessions advertise `claude-acp` / `codex-acp`.
- Builtin Claude routing stayed `claude-acp` after toggling that preset's `acpEnabled`.
- `agents.probeAcpAgent` returned `ok/protocol/models/modes/steps` and cleaned the probe process tree.
- Phone/cloud `createSession` sent both `harness` and `agentConfigId`.
- Compiled `yanhuo.exe` ACP advertised `promptCapabilities.image=true`.
- Host `AcpAdapter` sent `{type:"image", data, mimeType}`; mock provider received the complete `data:image/png;base64,...` payload.

## Product / harness notes (no product code patched)

1. **S12 leftover daemon.** After the full PASS run, one `yanhuo.exe daemon start` process from the S12 temp home (`e2ev3-s12soak-*`) was still alive. S12 was not modified. The leftover PID was killed after the scan. A follow-up scan found **0** remaining `e2ev3-` / Fake ACP processes.
2. **`agents.probeAcpAgent` duplicate catalog rows.** When the Fake ACP CLI advertised the same models/modes in both `configOptions` and `models`/`modes`, probe output listed each id twice. Probe still returned `ok=true` with the required fields. This is reported only; product code was not changed.
3. No paid LLM APIs were called. Model traffic used local mock servers. Custom ACP turns used the deterministic Fake third-party ACP CLI under `tools/e2e-v3`.
4. `controld` was built into each scenario temp dir. The leftover `yanhuo-remote-v2/controld.exe` was not used.

## Forbidden-path confirmation

- `%LOCALAPPDATA%\Programs\YanhuoRemote` was not read, written, installed, or used as a cwd.
- `paradev-build/` was not modified.
- No git commit/push/reset/branch/config was performed.
