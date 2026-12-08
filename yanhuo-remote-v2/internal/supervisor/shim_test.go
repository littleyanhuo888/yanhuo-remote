package supervisor

import (
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
)

const modernNodeShimTemplate = `@ECHO off
GOTO start
:find_dp0
SET dp0=%~dp0
EXIT /b
:start
SETLOCAL
CALL :find_dp0

IF EXIST "%dp0%\node.exe" (
  SET "_prog=%dp0%\node.exe"
) ELSE (
  SET "_prog=node"
  SET PATHEXT=%PATHEXT:;.JS;=;%
)

endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "{TARGET}" {FIXED} %*
`

const legacyNodeShimTemplate = `:: Created by npm, please don't edit manually.
@IF EXIST "%~dp0\node.exe" (
  "%~dp0\node.exe"  "{TARGET}" %*
) ELSE (
  @SETLOCAL
  @SET PATHEXT=%PATHEXT:;.JS;=;%
  node  "{TARGET}" %*
)
`

func TestParseNpmShimModernNode(t *testing.T) {
	shimPath := writeTestShim(t, renderShim(modernNodeShimTemplate, `%dp0%\node_modules\@google\gemini-cli\bundle\gemini.js`, ""))

	resolution, ok := ParseNpmShim(shimPath, mustReadFile(t, shimPath))
	if !ok {
		t.Fatal("ParseNpmShim rejected a modern npm node shim")
	}

	wantScript := filepath.Join(filepath.Dir(shimPath), "node_modules", "@google", "gemini-cli", "bundle", "gemini.js")
	if resolution.Kind != ShimKindNode {
		t.Fatalf("Kind = %q, want %q", resolution.Kind, ShimKindNode)
	}
	if resolution.Executable != "node.exe" {
		t.Fatalf("Executable = %q, want node.exe", resolution.Executable)
	}
	if resolution.Script != wantScript {
		t.Fatalf("Script = %q, want %q", resolution.Script, wantScript)
	}
	if !reflect.DeepEqual(resolution.Args, []string{wantScript}) {
		t.Fatalf("Args = %#v, want %#v", resolution.Args, []string{wantScript})
	}
}

func TestParseNpmShimUsesSiblingNodeAndPreservesFixedArgs(t *testing.T) {
	shimPath := writeTestShim(t, renderShim(modernNodeShimTemplate, `%dp0%\node_modules\pkg\bin\cli.js`, "--stdio"))
	nodePath := filepath.Join(filepath.Dir(shimPath), "node.exe")
	if err := os.WriteFile(nodePath, []byte("not a real node"), 0o644); err != nil {
		t.Fatal(err)
	}

	resolution, ok := ParseNpmShim(shimPath, mustReadFile(t, shimPath))
	if !ok {
		t.Fatal("ParseNpmShim rejected a shim with fixed arguments")
	}
	wantScript := filepath.Join(filepath.Dir(shimPath), "node_modules", "pkg", "bin", "cli.js")
	if resolution.Executable != nodePath {
		t.Fatalf("Executable = %q, want sibling %q", resolution.Executable, nodePath)
	}
	if !reflect.DeepEqual(resolution.Args, []string{wantScript, "--stdio"}) {
		t.Fatalf("Args = %#v, want script plus --stdio", resolution.Args)
	}
}

func TestParseNpmShimLegacyBranches(t *testing.T) {
	shimPath := writeTestShim(t, renderShim(legacyNodeShimTemplate, `%~dp0\node_modules\pkg\extensionless-bin`, ""))
	content := strings.ReplaceAll(string(mustReadFile(t, shimPath)), "\n", "\r\n")

	resolution, ok := ParseNpmShim(shimPath, []byte(content))
	if !ok {
		t.Fatal("ParseNpmShim rejected legacy npm shim branches")
	}
	wantScript := filepath.Join(filepath.Dir(shimPath), "node_modules", "pkg", "extensionless-bin")
	if resolution.Kind != ShimKindNode || resolution.Script != wantScript {
		t.Fatalf("resolution = %#v, want node script %q", resolution, wantScript)
	}
}

func TestParseNpmShimQuotedProgCompatibilityFormat(t *testing.T) {
	content := `@ECHO off
SETLOCAL
CALL :find_dp0

SET _maybeQuote="
IF EXIST "%dp0%\node.exe" (
  SET "_prog=%dp0%\node.exe"
) ELSE (
  SET "_prog=node"
  SET _maybeQuote=
  SET PATHEXT=%PATHEXT:;.JS;=;%
)

%_maybeQuote%%_prog%%_maybeQuote%  "%dp0%\..\pkg\bin\cli" %*
ENDLOCAL
EXIT /b %errorlevel%
:find_dp0
SET dp0=%~dp0
EXIT /b
`
	shimPath := writeTestShim(t, content)

	resolution, ok := ParseNpmShim(shimPath, mustReadFile(t, shimPath))
	if !ok {
		t.Fatal("ParseNpmShim rejected the quoted-prog npm compatibility format")
	}
	shimDir := filepath.Dir(shimPath)
	wantScript := filepath.Join(filepath.Dir(shimDir), "pkg", "bin", "cli")
	if resolution.Kind != ShimKindNode || resolution.Script != wantScript {
		t.Fatalf("resolution = %#v, want node script %q", resolution, wantScript)
	}
}

func TestParseNpmShimPreservesInterpreterFlagOrder(t *testing.T) {
	target := `%dp0%\node_modules\pkg\cli.js`
	content := renderShim(modernNodeShimTemplate, target, "")
	content = strings.Replace(content, `"%_prog%"  "`+target+`"`, `"%_prog%" --no-warnings "`+target+`"`, 1)
	shimPath := writeTestShim(t, content)

	resolution, ok := ParseNpmShim(shimPath, mustReadFile(t, shimPath))
	if !ok {
		t.Fatal("ParseNpmShim rejected interpreter flags before the script")
	}
	wantScript := filepath.Join(filepath.Dir(shimPath), "node_modules", "pkg", "cli.js")
	if !reflect.DeepEqual(resolution.Args, []string{"--no-warnings", wantScript}) {
		t.Fatalf("Args = %#v, want flag before script", resolution.Args)
	}
}

func TestParseNpmShimMinimalDirectExecutable(t *testing.T) {
	shimPath := writeTestShim(t, `@"%~dp0\node_modules\pkg\tool.exe" %*
`)

	resolution, ok := ParseNpmShim(shimPath, mustReadFile(t, shimPath))
	if !ok {
		t.Fatal("ParseNpmShim rejected a minimal direct executable shim")
	}
	wantExe := filepath.Join(filepath.Dir(shimPath), "node_modules", "pkg", "tool.exe")
	if resolution.Kind != ShimKindExecutable || resolution.Executable != wantExe {
		t.Fatalf("resolution = %#v, want executable %q", resolution, wantExe)
	}
}

func TestParseNpmShimDirectExecutable(t *testing.T) {
	content := `@ECHO off
GOTO start
:find_dp0
SET dp0=%~dp0
EXIT /b
:start
SETLOCAL
CALL :find_dp0
"%dp0%\node_modules\@anthropic-ai\claude-code\bin\claude.exe"   %*
`
	shimPath := writeTestShim(t, content)

	resolution, ok := ParseNpmShim(shimPath, mustReadFile(t, shimPath))
	if !ok {
		t.Fatal("ParseNpmShim rejected a direct executable npm shim")
	}
	wantExe := filepath.Join(filepath.Dir(shimPath), "node_modules", "@anthropic-ai", "claude-code", "bin", "claude.exe")
	if resolution.Kind != ShimKindExecutable {
		t.Fatalf("Kind = %q, want %q", resolution.Kind, ShimKindExecutable)
	}
	if resolution.Executable != wantExe {
		t.Fatalf("Executable = %q, want %q", resolution.Executable, wantExe)
	}
	if len(resolution.Args) != 0 {
		t.Fatalf("Args = %#v, want empty", resolution.Args)
	}
}

func TestParseNpmShimRejectsUnsafeOrAmbiguousScripts(t *testing.T) {
	tests := map[string]string{
		"not npm shape": `node "%dp0%\node_modules\pkg\cli.js" %*
`,
		"side effect": `@ECHO off
GOTO start
:find_dp0
SET dp0=%~dp0
EXIT /b
:start
SETLOCAL
CALL :find_dp0
echo side-effect
"%dp0%\node_modules\pkg\cli.exe" %*
`,
		"dynamic variable": `@ECHO off
GOTO start
:find_dp0
SET dp0=%~dp0
EXIT /b
:start
SETLOCAL
CALL :find_dp0
set "REAL_TARGET=%dp0%\node_modules\pkg\cli.js"
node "%REAL_TARGET%" %*
`,
		"positional fixed arg": renderShim(modernNodeShimTemplate, `%dp0%\node_modules\pkg\cli.js`, "%1"),
		"conflicting branches": `@IF EXIST "%~dp0\node.exe" (
  "%~dp0\node.exe"  "%~dp0\node_modules\pkg\one.js" %*
) ELSE (
  node  "%~dp0\node_modules\pkg\two.js" %*
)
`,
	}

	for name, content := range tests {
		t.Run(name, func(t *testing.T) {
			shimPath := writeTestShim(t, content)
			if resolution, ok := ParseNpmShim(shimPath, mustReadFile(t, shimPath)); ok {
				t.Fatalf("ParseNpmShim accepted unsafe shim: %#v", resolution)
			}
		})
	}
}

func TestParseNpmShimRelativePathReturnsAbsoluteTarget(t *testing.T) {
	shimPath := writeTestShim(t, renderShim(modernNodeShimTemplate, `%dp0%\node_modules\pkg\cli.js`, ""))
	t.Chdir(filepath.Dir(shimPath))

	resolution, ok := ParseNpmShim(filepath.Base(shimPath), mustReadFile(t, shimPath))
	if !ok {
		t.Fatal("ParseNpmShim rejected a relative shim path")
	}
	wantScript := filepath.Join(filepath.Dir(shimPath), "node_modules", "pkg", "cli.js")
	if resolution.Script != wantScript {
		t.Fatalf("Script = %q, want absolute %q", resolution.Script, wantScript)
	}
}

func TestResolveNpmShimReadsFile(t *testing.T) {
	shimPath := writeTestShim(t, renderShim(modernNodeShimTemplate, `%dp0%\node_modules\pkg\cli.js`, ""))
	resolution, err := ResolveNpmShim(shimPath)
	if err != nil {
		t.Fatalf("ResolveNpmShim: %v", err)
	}
	if resolution.Kind != ShimKindNode {
		t.Fatalf("Kind = %q, want %q", resolution.Kind, ShimKindNode)
	}
}

func renderShim(template, target, fixed string) string {
	content := strings.ReplaceAll(template, "{TARGET}", target)
	return strings.ReplaceAll(content, "{FIXED}", fixed)
}

func writeTestShim(t *testing.T, content string) string {
	t.Helper()
	dir := filepath.Join(t.TempDir(), "shim dir 中文")
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(dir, "agent.cmd")
	if err := os.WriteFile(path, []byte(content), 0o644); err != nil {
		t.Fatal(err)
	}
	return path
}

func mustReadFile(t *testing.T, path string) []byte {
	t.Helper()
	content, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	return content
}
