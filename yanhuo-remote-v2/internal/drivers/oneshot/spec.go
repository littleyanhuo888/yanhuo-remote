package oneshot

import (
	"errors"
	"fmt"
	"path/filepath"
)

// VerifyStatus records how confident the adapter's flags and output parsing
// are. It is part of the API on purpose: a Tier-2 CLI can change its surface
// at any release, and callers must be able to show the difference between
// "probed on this host" and "guessed from a family resemblance".
type VerifyStatus string

const (
	// VerifyProbed means the flags were read from the real binary's --help
	// output on a live host, and at least one real invocation was observed.
	VerifyProbed VerifyStatus = "probed"
	// VerifyDocumented means the flags come from the upstream project's
	// public documentation, not from a local probe.
	VerifyDocumented VerifyStatus = "documented"
	// VerifyAssumed means the adapter is a best-effort guess. Nothing about
	// it was verified; treat every default as a placeholder.
	VerifyAssumed VerifyStatus = "assumed"
)

// PromptTransport selects how the prompt text reaches the child process.
type PromptTransport string

const (
	// TransportInline passes the prompt as one argv element. Safe only below
	// MaxInlinePromptBytes: Windows CreateProcess caps the whole command
	// line at 32767 characters, well under the 64KB red line.
	TransportInline PromptTransport = "inline"
	// TransportFile writes the prompt to an atomic 0600 temporary file and
	// passes its path through the adapter's file-input flag.
	TransportFile PromptTransport = "file"
)

// OversizePolicy decides what happens when a prompt exceeds the inline
// budget and the adapter has no verified file input.
type OversizePolicy string

const (
	// OversizeError fails the prompt with ErrPromptTooLarge. This is the
	// default everywhere: silent truncation is never acceptable.
	OversizeError OversizePolicy = "error"
	// OversizeAttach writes the prompt to a file and attaches it through the
	// CLI's file-attachment flag, with a short inline pointer instruction.
	// Semantically weaker than a real prompt file (the file is context, not
	// the instruction itself), so it is always opt-in.
	OversizeAttach OversizePolicy = "attach"
)

// ErrPromptTooLarge is returned when a prompt cannot be transported safely:
// it exceeds the inline budget and the adapter has no file input, or the
// caller did not opt into the attach fallback.
var ErrPromptTooLarge = errors.New("oneshot_prompt_too_large")

// ParserKind identifies how a run's stdout/stderr is normalized into events.
type ParserKind string

const (
	// ParserPlain treats stdout as the agent's streaming text and stderr as
	// diagnostics. Used for zcode, aider and hermes.
	ParserPlain ParserKind = "plain"
	// ParserOpenSquilla parses the opensquilla `agent` invocation: stdout is
	// the final --json document, stderr carries human log lines interleaved
	// with `{"_event":true,"schema_version":1,...}` progress JSONL when
	// --event-stream-stderr is passed.
	ParserOpenSquilla ParserKind = "opensquilla"
)

// ArgInput is everything an ArgBuilder needs to assemble one invocation.
// Exactly one of Prompt/PromptFile is non-empty, decided by the driver's
// transport selection.
type ArgInput struct {
	// Prompt is the inline prompt text (TransportInline). Never populated
	// with more than MaxInlinePromptBytes bytes.
	Prompt string
	// PromptFile is the absolute path of the 0600 prompt file
	// (TransportFile or the OversizeAttach fallback).
	PromptFile string
	// AttachFile is set instead of PromptFile for the OversizeAttach
	// fallback: the file is attached as context and Prompt carries the
	// pointer instruction.
	AttachFile bool

	// Cwd is the session working directory.
	Cwd string
	// Model is the optional model override; empty means CLI default.
	Model string
	// Mode is the optional permission/autonomy mode; empty means the
	// adapter's unattended default.
	Mode string
	// Resume asks for conversation continuity with earlier turns of this
	// session. NativeSessionID is the driver-generated continuity key for
	// adapters that key sessions explicitly (opensquilla); adapters with
	// cwd-keyed continuity (zcode --continue) use the boolean only.
	Resume          bool
	NativeSessionID string
	// StateDir is a per-session directory the adapter may use for its own
	// durable state (opensquilla's --session-db-path lives here).
	StateDir string
	// ExtraArgs are appended verbatim after the adapter's own arguments.
	ExtraArgs []string
}

// ArgBuilder assembles the argv for one turn. It never receives the prompt
// both ways and never has to quote: argv elements are passed to the child
// as-is, no shell is involved at any point.
type ArgBuilder func(in ArgInput) ([]string, error)

// AdapterSpec describes one Tier-2 CLI: how to build its argv, how to feed
// it a prompt, how to parse what comes back, and how much of that is
// verified.
type AdapterSpec struct {
	// ID matches the agent id in internal/supervisor's scan presets:
	// "zcode", "opensquilla", "hermes", "aider".
	ID string
	// Label is the human-facing name.
	Label string
	// Binary is the default executable name resolved at run time through
	// supervisor.LookupBinary, which covers the npm-global/user-local
	// install dirs a service PATH usually misses.
	Binary string

	// BuildArgs assembles argv. Must not be nil.
	BuildArgs ArgBuilder
	// Parser selects the output normalization pipeline.
	Parser ParserKind

	// SupportsFileInput is true only when the CLI has a verified
	// prompt-from-file flag (aider --message-file). It is the only
	// transport that can carry prompts beyond the inline budget without
	// semantic loss.
	SupportsFileInput bool
	// SupportsAttachFallback is true when the CLI can attach a local file
	// to the prompt context (zcode --attach, opensquilla --file), making
	// the opt-in OversizeAttach fallback possible.
	SupportsAttachFallback bool
	// SupportsResume is true when the CLI has any verified continuity
	// mechanism. Even then resume is best-effort: cwd-keyed mechanisms
	// (zcode --continue) are shared with every other client of the cwd.
	SupportsResume bool

	// Env is adapter-specific environment merged into the child process,
	// e.g. forcing UTF-8 for Python CLIs.
	Env []string

	// Verified records how the adapter's facts were established.
	Verified VerifyStatus
	// Notes is the human-readable verification detail shown to operators:
	// what was probed, on which version, and what remains assumed.
	Notes string
}

// ErrUnknownAdapter is returned by LookupAdapter for unregistered ids.
var ErrUnknownAdapter = errors.New("oneshot_unknown_adapter")

// registry is populated by the per-adapter files. It is read-only after
// package init; tests construct their own AdapterSpec values instead of
// mutating it.
var registry = map[string]AdapterSpec{}

func registerAdapter(spec AdapterSpec) {
	registry[spec.ID] = spec
}

// LookupAdapter returns the registered adapter for id.
func LookupAdapter(id string) (AdapterSpec, error) {
	spec, ok := registry[id]
	if !ok {
		return AdapterSpec{}, fmt.Errorf("%w: %s", ErrUnknownAdapter, id)
	}
	return spec, nil
}

// Adapters returns every registered adapter in stable id order.
func Adapters() []AdapterSpec {
	out := make([]AdapterSpec, 0, len(registry))
	// registry is tiny; insertion-sort by id for determinism.
	for _, spec := range registry {
		inserted := false
		for i := range out {
			if out[i].ID > spec.ID {
				out = append(out[:i], append([]AdapterSpec{spec}, out[i:]...)...)
				inserted = true
				break
			}
		}
		if !inserted {
			out = append(out, spec)
		}
	}
	return out
}

// zcode 0.18.4, probed on a live Windows host through its npm .cmd shim
// (ELECTRON_RUN_AS_NODE wrapper around zcode.cjs). Verified from --help:
//
//	-p, --prompt <text>   run a single prompt without the TUI
//	--mode <mode>         permission mode; yolo is already the -p default
//	--resume <sessionId>  resume a persisted sess_... session
//	-c, --continue        resume the latest session for the current directory
//	--attach <path>       attach a local file to --prompt, repeatable
//	--no-color            disable ANSI colors
//	--json                "print machine-readable JSON where supported" —
//	                      whether -p output is covered is NOT verified, so
//	                      the driver does not pass it and parses plain text.
//
// NOT verified: any prompt-from-file input (none documented), the exact
// stdout shape of -p (plain text assumed), whether --continue picks the
// right session when several clients share a cwd.
func zcodeAdapter() AdapterSpec {
	return AdapterSpec{
		ID:     "zcode",
		Label:  "ZCode",
		Binary: "zcode",
		BuildArgs: func(in ArgInput) ([]string, error) {
			args := []string{"--no-color"}
			mode := in.Mode
			if mode == "" {
				// -p already defaults to yolo; pass it explicitly so the
				// behavior survives upstream default changes. yolo is the
				// only usable mode for unattended one-shot turns: stricter
				// modes would block on an approval surface we do not have.
				mode = "yolo"
			}
			args = append(args, "--mode", mode)
			if in.Resume {
				// --resume needs a sess_... id the CLI never prints in a
				// scrapeable shape; --continue is cwd-keyed and shared with
				// every other client of that directory. Best-effort only.
				args = append(args, "--continue")
			}
			switch {
			case in.AttachFile:
				args = append(args, "--attach", in.PromptFile)
			case in.PromptFile != "":
				return nil, fmt.Errorf("%w: zcode has no verified prompt-file input", ErrPromptTooLarge)
			}
			if in.Prompt != "" {
				args = append(args, "-p", in.Prompt)
			} else if !in.AttachFile {
				return nil, errors.New("oneshot: zcode argv without a prompt")
			}
			args = append(args, in.ExtraArgs...)
			return args, nil
		},
		Parser:                 ParserPlain,
		SupportsFileInput:      false,
		SupportsAttachFallback: true,
		SupportsResume:         true,
		Verified:               VerifyProbed,
		Notes: "zcode 0.18.4 flags verified from --help on this host. " +
			"No prompt-file input exists; prompts beyond the inline budget either fail " +
			"or use the opt-in --attach fallback (file becomes context, not instruction). " +
			"-p stdout assumed plain text; --json coverage for -p is unverified.",
	}
}

// opensquilla, probed on a live Windows host (opensquilla-gateway.exe behind
// its npm .cmd shim). Verified from `agent --help` plus one real invocation:
//
//	agent --message/-m TEXT   one agent turn, --unattended by default
//	--event-stream-stderr     stable v1 progress event JSONL on stderr, each
//	                          line {"_event":true,"schema_version":1,"kind":...}
//	--json                    final machine-readable document on stdout:
//	                          {"status":"ok|error","text":...,"usage":{...},"errors":[...]}
//	--session-id TEXT         session key/id to use
//	--session-db-path TEXT    persistent session SQLite, default :memory:
//	--workspace TEXT          workspace root for the run
//	--permissions TEXT        restricted | bypass | full
//	--model TEXT              model override
//	--file/-f TEXT            attach a local file, repeatable
//
// Verified event shapes: only kind="error" was observed live
// ({"kind":"error","code":...,"message":...}); success-path progress kinds
// are parsed best-effort, everything unknown surfaces as notice events with
// the raw line preserved. The live probe could not complete a model turn on
// the probe host ("Model routing requires a durable accepted user input"),
// so end-to-end success behavior is documented-but-unprobed.
func openSquillaAdapter() AdapterSpec {
	return AdapterSpec{
		ID:     "opensquilla",
		Label:  "OpenSquilla",
		Binary: "opensquilla",
		BuildArgs: func(in ArgInput) ([]string, error) {
			args := []string{"agent", "--event-stream-stderr", "--json", "--unattended"}
			if in.Cwd != "" {
				args = append(args, "--workspace", in.Cwd)
			}
			if in.Model != "" {
				args = append(args, "--model", in.Model)
			}
			if in.Mode != "" {
				// Session modes map onto opensquilla's permission profiles;
				// anything unrecognized is passed through verbatim so the
				// CLI's own validation reports it.
				args = append(args, "--permissions", in.Mode)
			}
			if in.Resume && in.NativeSessionID != "" {
				args = append(args, "--session-id", in.NativeSessionID)
				if in.StateDir != "" {
					// Cross-invocation replay needs the durable db; the
					// default :memory: forgets everything at process exit.
					args = append(args, "--session-db-path", sessionDBPath(in.StateDir))
				}
			}
			switch {
			case in.AttachFile:
				args = append(args, "--file", in.PromptFile)
			case in.PromptFile != "":
				return nil, fmt.Errorf("%w: opensquilla has no verified prompt-file input", ErrPromptTooLarge)
			}
			if in.Prompt != "" {
				args = append(args, "--message", in.Prompt)
			} else if !in.AttachFile {
				return nil, errors.New("oneshot: opensquilla argv without a prompt")
			}
			args = append(args, in.ExtraArgs...)
			return args, nil
		},
		Parser:                 ParserOpenSquilla,
		SupportsFileInput:      false,
		SupportsAttachFallback: true,
		SupportsResume:         true,
		Env:                    []string{"PYTHONUTF8=1", "PYTHONIOENCODING=utf-8"},
		Verified:               VerifyProbed,
		Notes: "opensquilla-gateway flags verified from `agent --help` on this host; " +
			"final --json document shape and the stderr {\"_event\":true,...} error-event shape " +
			"observed in one real invocation. Success-path progress event kinds are parsed " +
			"best-effort (text-ish fields become chunks, everything else becomes notices). " +
			"No prompt-file input; oversize prompts fail or use opt-in --file attach fallback.",
	}
}

// aider, flags from the public documentation (aider.chat/docs/scripting,
// aider.chat/docs/config/options): NOT probed on this host.
//
//	--message/-m COMMAND        one message, process reply, then exit
//	--message-file/-f PATH      same, message read from file — the verified
//	                            large-prompt transport
//	--yes-always                answer yes to every confirmation
//	--no-auto-commits           do not git-commit the edits
//	--no-suggest-shell-commands do not offer shell commands nobody can confirm
//	--stream                    streaming is already the default; pinned
//	                            explicitly for stability
//
// aider keeps chat history per working directory (.aider.chat.history.md)
// and restores it automatically, so multi-turn continuity needs no flag.
func aiderAdapter() AdapterSpec {
	return AdapterSpec{
		ID:     "aider",
		Label:  "Aider",
		Binary: "aider",
		BuildArgs: func(in ArgInput) ([]string, error) {
			args := []string{"--yes-always", "--no-auto-commits", "--no-suggest-shell-commands", "--stream"}
			if in.Model != "" {
				args = append(args, "--model", in.Model)
			}
			switch {
			case in.AttachFile:
				return nil, fmt.Errorf("%w: aider has a real prompt-file input; attach fallback is meaningless", ErrPromptTooLarge)
			case in.PromptFile != "":
				args = append(args, "--message-file", in.PromptFile)
			case in.Prompt != "":
				args = append(args, "--message", in.Prompt)
			default:
				return nil, errors.New("oneshot: aider argv without a prompt")
			}
			args = append(args, in.ExtraArgs...)
			return args, nil
		},
		Parser:                 ParserPlain,
		SupportsFileInput:      true,
		SupportsAttachFallback: false,
		// Continuity is implicit: aider restores .aider.chat.history.md of
		// the cwd on every start unless --no-restore-chat-history is passed.
		SupportsResume: true,
		Env:            []string{"PYTHONUTF8=1", "PYTHONIOENCODING=utf-8"},
		Verified:       VerifyDocumented,
		Notes: "Flags from aider.chat public documentation (scripting + options pages), not probed " +
			"on this host. --message-file is the verified large-prompt transport. Chat history is " +
			"cwd-keyed and restored automatically. stdout shape in scripted mode assumed plain " +
			"streamed text; ANSI stripping is applied defensively.",
	}
}

// hermes: NOTHING is verified. No binary was found on the probe host and no
// public documentation is known to this driver. The defaults assume a
// Claude-Code-family surface (-p for one-shot prompts) purely because the
// other Tier-2 CLIs in this workspace descend from that family. Every value
// here must be re-confirmed against a real `hermes --help` before use; the
// adapter is registered so the plumbing exists, not because it is expected
// to work.
func hermesAdapter() AdapterSpec {
	return AdapterSpec{
		ID:     "hermes",
		Label:  "Hermes",
		Binary: "hermes",
		BuildArgs: func(in ArgInput) ([]string, error) {
			args := []string{"--no-color"}
			if in.AttachFile || in.PromptFile != "" {
				return nil, fmt.Errorf("%w: hermes prompt-file input is unverified (adapter status: assumed)", ErrPromptTooLarge)
			}
			if in.Prompt == "" {
				return nil, errors.New("oneshot: hermes argv without a prompt")
			}
			args = append(args, "-p", in.Prompt)
			args = append(args, in.ExtraArgs...)
			return args, nil
		},
		Parser:                 ParserPlain,
		SupportsFileInput:      false,
		SupportsAttachFallback: false,
		SupportsResume:         false,
		Verified:               VerifyAssumed,
		Notes: "UNVERIFIED: no hermes binary or documentation was available. -p/--no-color are " +
			"family-resemblance guesses. Confirm against `hermes --help` before relying on this adapter.",
	}
}

func init() {
	registerAdapter(zcodeAdapter())
	registerAdapter(openSquillaAdapter())
	registerAdapter(aiderAdapter())
	registerAdapter(hermesAdapter())
}

// sessionDBPath is the opensquilla durable session db inside the driver's
// per-session state dir.
func sessionDBPath(stateDir string) string {
	return filepath.Join(stateDir, "opensquilla-session.db")
}
