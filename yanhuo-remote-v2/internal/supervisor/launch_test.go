package supervisor

import (
	"strings"
	"testing"
)

func TestBuildLaunchEnvironmentDefaultsAndOverrides(t *testing.T) {
	env := environmentMap(buildLaunchEnvironment([]string{"NO_COLOR=0", "YH_TEST_VALUE=ok"}))
	if env["PYTHONUTF8"] != "1" {
		t.Fatalf("PYTHONUTF8 = %q, want 1", env["PYTHONUTF8"])
	}
	if env["PYTHONIOENCODING"] != "utf-8" {
		t.Fatalf("PYTHONIOENCODING = %q, want utf-8", env["PYTHONIOENCODING"])
	}
	if env["LANG"] != "C.UTF-8" {
		t.Fatalf("LANG = %q, want C.UTF-8", env["LANG"])
	}
	if env["NO_COLOR"] != "0" {
		t.Fatalf("NO_COLOR = %q, want caller override 0", env["NO_COLOR"])
	}
	if env["YH_TEST_VALUE"] != "ok" {
		t.Fatalf("YH_TEST_VALUE = %q, want ok", env["YH_TEST_VALUE"])
	}
}

func environmentMap(env []string) map[string]string {
	out := make(map[string]string, len(env))
	for _, item := range env {
		key, value, ok := strings.Cut(item, "=")
		if ok {
			out[key] = value
		}
	}
	return out
}
