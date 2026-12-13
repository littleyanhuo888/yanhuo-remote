package oneshot

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// TestHelperProcess is not a test: it is the fake Tier-2 CLI the
// integration tests spawn through the real supervisor path. Standard
// library re-exec pattern: the test binary re-runs itself with
// YANHUO_ONESHOT_FAKE=1, behavior selected by YANHUO_ONESHOT_FAKE_MODE.
func TestHelperProcess(t *testing.T) {
	if os.Getenv("YANHUO_ONESHOT_FAKE") != "1" {
		return
	}
	runFakeCLI()
	os.Exit(0)
}

// fakeCLIArgs returns the adapter-built part of the child argv. The test
// binary's own flags (-test.run) and the `--` terminator sit in front of
// it: the Go flag package stops parsing at `--`, so adapter flags like
// `-p` can flow through the real production arg builder unharmed.
func fakeCLIArgs() []string {
	for i, arg := range os.Args {
		if arg == "--" {
			return os.Args[i+1:]
		}
	}
	return nil
}

func runFakeCLI() {
	mode := os.Getenv("YANHUO_ONESHOT_FAKE_MODE")
	args := fakeCLIArgs()
	switch mode {
	case "echo-argv":
		// Dump the adapter argv (including unicode and spaces) as one
		// JSON line.
		encoded, _ := json.Marshal(args)
		fmt.Println(string(encoded))
	case "stream":
		// Token-ish streaming with unicode, ANSI noise and small delays.
		chunks := []string{"\x1b[32mchunk-一\x1b[0m ", "chunk-二 ", "chunk-三 结束"}
		for _, chunk := range chunks {
			fmt.Print(chunk)
			time.Sleep(5 * time.Millisecond)
		}
	case "bigoutput":
		// 2 MiB of stdout: the pipe deadlocks if the parent stops draining.
		line := strings.Repeat("x", 1024) + "\n"
		for i := 0; i < 2048; i++ {
			fmt.Print(line)
		}
	case "stderrspam":
		// A mostly-quiet stdout with a huge stderr: the stderr pump must
		// keep up or the child blocks on the pipe.
		line := strings.Repeat("e", 512) + "\n"
		for i := 0; i < 400; i++ {
			fmt.Fprint(os.Stderr, line)
		}
		fmt.Fprintln(os.Stderr, "stderr-final-marker")
		fmt.Println("stdout-done")
	case "readfile":
		// Emulates aider --message-file: echo the size and hash of the
		// prompt file so the parent can prove nothing was truncated.
		var path string
		for i, arg := range args {
			if arg == "--message-file" && i+1 < len(args) {
				path = args[i+1]
			}
		}
		if path == "" {
			fmt.Fprintln(os.Stderr, "no --message-file in argv")
			os.Exit(2)
		}
		data, err := os.ReadFile(path)
		if err != nil {
			fmt.Fprintf(os.Stderr, "readfile: %v\n", err)
			os.Exit(2)
		}
		sum := sha256.Sum256(data)
		fmt.Printf("prompt-bytes=%d sha256=%s\n", len(data), hex.EncodeToString(sum[:]))
	case "sleep":
		// Runs until killed; prints nothing.
		time.Sleep(10 * time.Minute)
	case "fail":
		fmt.Println("partial answer before failure")
		fmt.Fprintln(os.Stderr, "fatal: something went very wrong")
		os.Exit(3)
	case "squilla":
		// Emulates opensquilla: progress JSONL on stderr, final document
		// on stdout.
		fmt.Fprintln(os.Stderr, "[warning  ] human log line")
		fmt.Fprintln(os.Stderr, `{"_event":true,"schema_version":1,"kind":"text_delta","delta":"streamed answer"}`)
		fmt.Println(`{"status": "ok", "text": "streamed answer", "session_key": "sk-live", "usage": {"input_tokens": 7, "output_tokens": 3}, "errors": []}`)
	default:
		fmt.Fprintf(os.Stderr, "unknown fake mode %q\n", mode)
		os.Exit(2)
	}
}

// helperAdapter clones the registered adapter for id and rewraps its
// BuildArgs so the child first gets the test-binary flags and the `--`
// terminator, then the production adapter argv. Tests therefore exercise
// the real production builders end-to-end.
func helperAdapter(t *testing.T, id string) AdapterSpec {
	t.Helper()
	base, err := LookupAdapter(id)
	if err != nil {
		t.Fatalf("lookup adapter: %v", err)
	}
	inner := base.BuildArgs
	base.BuildArgs = func(in ArgInput) ([]string, error) {
		args, err := inner(in)
		if err != nil {
			return nil, err
		}
		return append([]string{"-test.run", "^TestHelperProcess$", "--"}, args...), nil
	}
	return base
}

// helperEnv is the environment overlay the fake CLI needs. The supervisor
// already merges os.Environ, so only the selector variables are listed.
func helperEnv(mode string) []string {
	return []string{"YANHUO_ONESHOT_FAKE=1", "YANHUO_ONESHOT_FAKE_MODE=" + mode}
}

// newHelperDriver builds a driver whose binary is the test binary itself.
func newHelperDriver(t *testing.T, adapterID string, mutate func(*Options)) *Driver {
	t.Helper()
	opts := Options{
		Adapter:      helperAdapter(t, adapterID),
		LookupBinary: func(string) string { return os.Args[0] },
		StateDir:     t.TempDir(),
	}
	if mutate != nil {
		mutate(&opts)
	}
	driver, err := NewDriver(opts)
	if err != nil {
		t.Fatalf("new driver: %v", err)
	}
	return driver
}

func copyHelperBinary(t *testing.T, destination string) {
	t.Helper()
	contents, err := os.ReadFile(os.Args[0])
	if err != nil {
		t.Fatalf("read helper binary: %v", err)
	}
	if err := os.MkdirAll(filepath.Dir(destination), 0o755); err != nil {
		t.Fatalf("mkdir helper destination: %v", err)
	}
	if err := os.WriteFile(destination, contents, 0o755); err != nil {
		t.Fatalf("write helper binary: %v", err)
	}
}
