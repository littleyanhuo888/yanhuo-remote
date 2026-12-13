// Package oneshot adapts Tier-2 command-line agents (zcode, opensquilla,
// hermes, aider) to the event model the runtime already journals for Tier-1
// ACP agents. These CLIs speak no JSON-RPC: each turn is one short-lived
// child process whose stdout/stderr stream is normalized into
// acp.NormalizedEvent values (user_message, agent_message_chunk,
// agent_message, notice) plus one terminal turn event (turn_completed,
// turn_failed or turn_cancelled — the same event type strings the runtime
// journal already uses).
//
// Design invariants, in order of importance:
//
//  1. Processes are only ever started through internal/supervisor.Launch
//     (behind the small Launcher interface so tests can substitute fakes),
//     inheriting the Windows Job Object process-tree ownership, npm .cmd
//     shim resolution and CREATE_NO_WINDOW behavior. No bare exec.Command,
//     no shell concatenation anywhere: argv is always a []string.
//  2. Large prompts never travel unsafely: inline argv is bounded well
//     below the Windows 32767-character command-line limit, and anything
//     larger goes through an atomic 0600 temporary file whose path is
//     passed to the CLI. Adapters without verified file input fail loudly
//     (or use an explicitly opt-in attach fallback) — never truncate.
//  3. stdout and stderr are pumped concurrently so a chatty child can
//     never deadlock on a full pipe; stderr keeps a bounded 4000-rune tail
//     for diagnostics; cancel/kill terminates the whole process tree.
//
// Verification status is part of the API surface: every adapter carries a
// VerifyStatus and free-text notes. zcode 0.18.4 and opensquilla were
// probed on a live host (flags come from their --help output plus one real
// invocation for opensquilla's JSON shapes); aider's flags come from its
// public documentation; hermes is entirely unverified and its defaults are
// guesses that must be confirmed against a real binary before use.
package oneshot
