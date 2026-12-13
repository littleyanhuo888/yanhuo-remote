package oneshot

import (
	"errors"
	"strings"
	"testing"
)

func argsContain(args []string, want string) bool {
	for _, arg := range args {
		if arg == want {
			return true
		}
	}
	return false
}

func argsContainPair(args []string, key, value string) bool {
	for i := 0; i+1 < len(args); i++ {
		if args[i] == key && args[i+1] == value {
			return true
		}
	}
	return false
}

func TestZcodeArgsInlinePrompt(t *testing.T) {
	spec, err := LookupAdapter("zcode")
	if err != nil {
		t.Fatalf("lookup: %v", err)
	}
	args, err := spec.BuildArgs(ArgInput{Prompt: "hello world", Cwd: `D:\work`})
	if err != nil {
		t.Fatalf("build: %v", err)
	}
	if !argsContainPair(args, "-p", "hello world") {
		t.Errorf("missing -p prompt pair: %v", args)
	}
	if !argsContainPair(args, "--mode", "yolo") {
		t.Errorf("missing default --mode yolo: %v", args)
	}
	if !argsContain(args, "--no-color") {
		t.Errorf("missing --no-color: %v", args)
	}
	if argsContain(args, "--continue") {
		t.Errorf("--continue must be opt-in: %v", args)
	}
}

func TestZcodeArgsResumeAndMode(t *testing.T) {
	spec, _ := LookupAdapter("zcode")
	args, err := spec.BuildArgs(ArgInput{Prompt: "x", Resume: true, Mode: "build"})
	if err != nil {
		t.Fatalf("build: %v", err)
	}
	if !argsContain(args, "--continue") {
		t.Errorf("resume should add --continue: %v", args)
	}
	if !argsContainPair(args, "--mode", "build") {
		t.Errorf("custom mode missing: %v", args)
	}
}

func TestZcodeArgsRejectsBareFile(t *testing.T) {
	spec, _ := LookupAdapter("zcode")
	_, err := spec.BuildArgs(ArgInput{PromptFile: `C:\tmp\p.prompt`})
	if !errors.Is(err, ErrPromptTooLarge) {
		t.Fatalf("err = %v, want ErrPromptTooLarge", err)
	}
}

func TestZcodeArgsAttachFallback(t *testing.T) {
	spec, _ := LookupAdapter("zcode")
	args, err := spec.BuildArgs(ArgInput{
		Prompt:     attachInstruction(`C:\tmp\p.prompt`),
		PromptFile: `C:\tmp\p.prompt`,
		AttachFile: true,
	})
	if err != nil {
		t.Fatalf("build: %v", err)
	}
	if !argsContainPair(args, "--attach", `C:\tmp\p.prompt`) {
		t.Errorf("missing --attach pair: %v", args)
	}
	if !argsContain(args, "-p") {
		t.Errorf("attach fallback still needs the inline pointer prompt: %v", args)
	}
}

func TestOpenSquillaArgsShape(t *testing.T) {
	spec, err := LookupAdapter("opensquilla")
	if err != nil {
		t.Fatalf("lookup: %v", err)
	}
	args, err := spec.BuildArgs(ArgInput{
		Prompt:          "do the thing",
		Cwd:             `D:\proj 项目`,
		Model:           "glm-x",
		Mode:            "restricted",
		Resume:          true,
		NativeSessionID: "oneshot-abc",
		StateDir:        `C:\state\oneshot-abc`,
	})
	if err != nil {
		t.Fatalf("build: %v", err)
	}
	if args[0] != "agent" {
		t.Errorf("argv must start with the agent subcommand: %v", args)
	}
	for _, want := range []string{"--event-stream-stderr", "--json", "--unattended"} {
		if !argsContain(args, want) {
			t.Errorf("missing %s: %v", want, args)
		}
	}
	if !argsContainPair(args, "--message", "do the thing") {
		t.Errorf("missing --message pair: %v", args)
	}
	if !argsContainPair(args, "--workspace", `D:\proj 项目`) {
		t.Errorf("missing --workspace pair: %v", args)
	}
	if !argsContainPair(args, "--permissions", "restricted") {
		t.Errorf("missing --permissions pair: %v", args)
	}
	if !argsContainPair(args, "--session-id", "oneshot-abc") {
		t.Errorf("missing --session-id pair: %v", args)
	}
	db := sessionDBPath(`C:\state\oneshot-abc`)
	if !argsContainPair(args, "--session-db-path", db) {
		t.Errorf("missing --session-db-path %q: %v", db, args)
	}
}

func TestOpenSquillaArgsNoResumeNoSession(t *testing.T) {
	spec, _ := LookupAdapter("opensquilla")
	args, err := spec.BuildArgs(ArgInput{Prompt: "x", StateDir: `C:\s`})
	if err != nil {
		t.Fatalf("build: %v", err)
	}
	if argsContain(args, "--session-id") || argsContain(args, "--session-db-path") {
		t.Errorf("session continuity must be opt-in: %v", args)
	}
}

func TestAiderArgsInlineAndFile(t *testing.T) {
	spec, err := LookupAdapter("aider")
	if err != nil {
		t.Fatalf("lookup: %v", err)
	}
	inline, err := spec.BuildArgs(ArgInput{Prompt: "fix the bug"})
	if err != nil {
		t.Fatalf("inline build: %v", err)
	}
	if !argsContainPair(inline, "--message", "fix the bug") {
		t.Errorf("missing --message pair: %v", inline)
	}
	for _, want := range []string{"--yes-always", "--no-auto-commits", "--no-suggest-shell-commands"} {
		if !argsContain(inline, want) {
			t.Errorf("missing unattended flag %s: %v", want, inline)
		}
	}

	file, err := spec.BuildArgs(ArgInput{PromptFile: `C:\tmp\big.prompt`})
	if err != nil {
		t.Fatalf("file build: %v", err)
	}
	if !argsContainPair(file, "--message-file", `C:\tmp\big.prompt`) {
		t.Errorf("missing --message-file pair: %v", file)
	}
	if argsContain(file, "--message") {
		t.Errorf("--message and --message-file must not mix: %v", file)
	}
}

func TestAiderRejectsAttachFallback(t *testing.T) {
	spec, _ := LookupAdapter("aider")
	_, err := spec.BuildArgs(ArgInput{PromptFile: `C:\x`, AttachFile: true, Prompt: "y"})
	if !errors.Is(err, ErrPromptTooLarge) {
		t.Fatalf("err = %v, want ErrPromptTooLarge", err)
	}
}

func TestHermesIsExplicitlyAssumed(t *testing.T) {
	spec, err := LookupAdapter("hermes")
	if err != nil {
		t.Fatalf("lookup: %v", err)
	}
	if spec.Verified != VerifyAssumed {
		t.Errorf("hermes Verified = %q, want assumed", spec.Verified)
	}
	args, err := spec.BuildArgs(ArgInput{Prompt: "hi"})
	if err != nil {
		t.Fatalf("build: %v", err)
	}
	if !argsContainPair(args, "-p", "hi") {
		t.Errorf("hermes default guess is -p: %v", args)
	}
	if _, err := spec.BuildArgs(ArgInput{PromptFile: `C:\x`}); !errors.Is(err, ErrPromptTooLarge) {
		t.Errorf("hermes file input must error while unverified, got %v", err)
	}
}

func TestRegistryContents(t *testing.T) {
	adapters := Adapters()
	if len(adapters) != 4 {
		t.Fatalf("registered adapters = %d, want 4", len(adapters))
	}
	seen := map[string]bool{}
	for _, spec := range adapters {
		seen[spec.ID] = true
		if spec.BuildArgs == nil {
			t.Errorf("%s: BuildArgs nil", spec.ID)
		}
		if spec.Verified == "" || spec.Notes == "" {
			t.Errorf("%s: verification metadata missing", spec.ID)
		}
	}
	for _, id := range []string{"zcode", "opensquilla", "hermes", "aider"} {
		if !seen[id] {
			t.Errorf("missing adapter %s", id)
		}
	}
	if _, err := LookupAdapter("nope"); !errors.Is(err, ErrUnknownAdapter) {
		t.Errorf("err = %v, want ErrUnknownAdapter", err)
	}
	// Sorted output is stable.
	for i := 1; i < len(adapters); i++ {
		if adapters[i-1].ID >= adapters[i].ID {
			t.Errorf("adapters not sorted: %v", adapters)
		}
	}
}

func TestExtraArgsPassthrough(t *testing.T) {
	spec, _ := LookupAdapter("zcode")
	args, err := spec.BuildArgs(ArgInput{Prompt: "x", ExtraArgs: []string{"--verbose", "--locale", "zh-CN"}})
	if err != nil {
		t.Fatalf("build: %v", err)
	}
	if !argsContain(args, "--verbose") || !argsContainPair(args, "--locale", "zh-CN") {
		t.Errorf("extra args not appended verbatim: %v", args)
	}
	// Extra args go last, after the adapter's own.
	if args[len(args)-2] != "--locale" || args[len(args)-1] != "zh-CN" {
		t.Errorf("extra args must be the tail: %v", args)
	}
	if strings.Join(args, " ") == "" {
		t.Errorf("empty argv")
	}
}
