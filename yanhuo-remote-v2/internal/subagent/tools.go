package subagent

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"sort"
	"strings"
	"time"
	"unicode/utf8"

	"yanhuo-remote-v2/internal/providers"
	"yanhuo-remote-v2/internal/supervisor"
)

var errOutsideWorkspace = errors.New("path escapes workspace")

type approvalGate func(ctx context.Context, command, reason string) (bool, error)

type toolbox struct {
	root       string
	policy     string
	allowed    map[string]bool
	approveRun approvalGate
}

func newToolbox(root, policy string, allowedTools []string, approve approvalGate) (*toolbox, error) {
	resolved, err := canonicalRoot(root)
	if err != nil {
		return nil, err
	}
	allowed := make(map[string]bool, len(allowedTools))
	for _, name := range allowedTools {
		allowed[name] = true
	}
	return &toolbox{root: resolved, policy: policy, allowed: allowed, approveRun: approve}, nil
}

func canonicalRoot(root string) (string, error) {
	if root == "" {
		return "", errors.New("workspace cwd is required")
	}
	abs, err := filepath.Abs(root)
	if err != nil {
		return "", err
	}
	resolved, err := filepath.EvalSymlinks(abs)
	if err != nil {
		return "", err
	}
	return filepath.Clean(resolved), nil
}

func sameOrInside(root, candidate string) bool {
	root = filepath.Clean(root)
	candidate = filepath.Clean(candidate)
	if runtime.GOOS == "windows" {
		root = strings.ToLower(root)
		candidate = strings.ToLower(candidate)
	}
	if candidate == root {
		return true
	}
	sep := string(filepath.Separator)
	return strings.HasPrefix(candidate, strings.TrimSuffix(root, sep)+sep)
}

func (t *toolbox) resolvePath(input string) (string, error) {
	if input == "" {
		return "", errors.New("path is required")
	}
	candidate := input
	if !filepath.IsAbs(candidate) {
		candidate = filepath.Join(t.root, candidate)
	}
	candidate = filepath.Clean(candidate)
	if !sameOrInside(t.root, candidate) {
		return "", errOutsideWorkspace
	}
	if resolved, err := filepath.EvalSymlinks(candidate); err == nil {
		if !sameOrInside(t.root, resolved) {
			return "", errOutsideWorkspace
		}
		return filepath.Clean(resolved), nil
	}
	probe := candidate
	missing := []string{}
	for {
		parent := filepath.Dir(probe)
		if parent == probe {
			return "", errOutsideWorkspace
		}
		if _, err := os.Lstat(probe); err == nil {
			break
		} else if !os.IsNotExist(err) {
			return "", err
		}
		missing = append([]string{filepath.Base(probe)}, missing...)
		probe = parent
		if !sameOrInside(t.root, probe) {
			return "", errOutsideWorkspace
		}
	}
	resolvedProbe, err := filepath.EvalSymlinks(probe)
	if err != nil {
		return "", err
	}
	resolved := filepath.Join(append([]string{resolvedProbe}, missing...)...)
	if !sameOrInside(t.root, resolved) {
		return "", errOutsideWorkspace
	}
	return filepath.Clean(resolved), nil
}

func toolSchemas(names []string) []providers.ToolDefinition {
	all := map[string]providers.ToolDefinition{
		"read_file":   {Name: "read_file", Description: "Read a UTF-8 text file inside the workspace with line numbers.", Schema: objectSchema(map[string]any{"path": stringSchema("relative path"), "offset": numberSchema("1-based start line"), "limit": numberSchema("maximum lines")}, "path")},
		"list_dir":    {Name: "list_dir", Description: "List files and directories inside the workspace.", Schema: objectSchema(map[string]any{"path": stringSchema("relative directory, empty means root")})},
		"glob_files":  {Name: "glob_files", Description: "Recursively match workspace files with a glob pattern.", Schema: objectSchema(map[string]any{"pattern": stringSchema("glob such as **/*.go")}, "pattern")},
		"grep_files":  {Name: "grep_files", Description: "Search text files inside the workspace using a regular expression.", Schema: objectSchema(map[string]any{"pattern": stringSchema("regular expression"), "path": stringSchema("relative directory"), "glob": stringSchema("optional glob filter"), "case_insensitive": boolSchema(), "context_lines": numberSchema("context lines")}, "pattern")},
		"edit_file":   {Name: "edit_file", Description: "Replace an exact string in a workspace file.", Schema: objectSchema(map[string]any{"path": stringSchema("relative path"), "old_string": stringSchema("exact old text"), "new_string": stringSchema("replacement text"), "replace_all": boolSchema()}, "path", "old_string", "new_string")},
		"write_file":  {Name: "write_file", Description: "Atomically write a file inside the workspace.", Schema: objectSchema(map[string]any{"path": stringSchema("relative path"), "content": stringSchema("complete file content")}, "path", "content")},
		"git_inspect": {Name: "git_inspect", Description: "Run a read-only git status, diff, log, or show command.", Schema: objectSchema(map[string]any{"subcommand": stringSchema("status|diff|log|show"), "args": arraySchema("additional read-only arguments")}, "subcommand")},
		"run_command": {Name: "run_command", Description: "Run a non-interactive command in the workspace. Dangerous commands require user approval.", Schema: objectSchema(map[string]any{"command": stringSchema("command line")}, "command")},
	}
	out := make([]providers.ToolDefinition, 0, len(names))
	for _, name := range names {
		if schema, ok := all[name]; ok {
			out = append(out, schema)
		}
	}
	return out
}

func objectSchema(properties map[string]any, required ...string) map[string]any {
	if required == nil {
		required = []string{}
	}
	return map[string]any{"type": "object", "properties": properties, "required": required, "additionalProperties": false}
}
func stringSchema(description string) map[string]any {
	return map[string]any{"type": "string", "description": description}
}
func numberSchema(description string) map[string]any {
	return map[string]any{"type": "integer", "description": description}
}
func boolSchema() map[string]any { return map[string]any{"type": "boolean"} }
func arraySchema(description string) map[string]any {
	return map[string]any{"type": "array", "description": description, "items": map[string]any{"type": "string"}}
}

func (t *toolbox) call(ctx context.Context, call providers.ToolCall) (string, error) {
	if !t.allowed[call.Name] {
		return "", fmt.Errorf("tool %q is not allowed for this role", call.Name)
	}
	writeTool := call.Name == "edit_file" || call.Name == "write_file" || call.Name == "run_command"
	if writeTool && t.policy != "workspace_write" {
		return "", fmt.Errorf("tool %q requires workspace_write policy", call.Name)
	}
	var args map[string]any
	if strings.TrimSpace(call.ArgumentsJSON) != "" {
		if err := json.Unmarshal([]byte(call.ArgumentsJSON), &args); err != nil {
			return "", fmt.Errorf("invalid tool arguments: %w", err)
		}
	} else {
		args = map[string]any{}
	}
	switch call.Name {
	case "read_file":
		return t.readFile(strArg(args, "path"), intArg(args, "offset", 1), intArg(args, "limit", 250))
	case "list_dir":
		return t.listDir(strArg(args, "path"))
	case "glob_files":
		return t.globFiles(strArg(args, "pattern"))
	case "grep_files":
		return t.grepFiles(strArg(args, "pattern"), strArg(args, "path"), strArg(args, "glob"), boolArg(args, "case_insensitive"), intArg(args, "context_lines", 2))
	case "edit_file":
		return t.editFile(strArg(args, "path"), strArg(args, "old_string"), strArg(args, "new_string"), boolArg(args, "replace_all"))
	case "write_file":
		return t.writeFile(strArg(args, "path"), strArg(args, "content"))
	case "git_inspect":
		return t.gitInspect(ctx, strArg(args, "subcommand"), stringSliceArg(args, "args"))
	case "run_command":
		return t.runCommand(ctx, strArg(args, "command"))
	default:
		return "", fmt.Errorf("unknown tool %q", call.Name)
	}
}

func strArg(args map[string]any, key string) string {
	v, _ := args[key].(string)
	return v
}
func boolArg(args map[string]any, key string) bool {
	v, _ := args[key].(bool)
	return v
}
func intArg(args map[string]any, key string, fallback int) int {
	switch v := args[key].(type) {
	case float64:
		return int(v)
	case int:
		return v
	default:
		return fallback
	}
}
func stringSliceArg(args map[string]any, key string) []string {
	items, _ := args[key].([]any)
	out := []string{}
	for _, item := range items {
		if s, ok := item.(string); ok {
			out = append(out, s)
		}
	}
	return out
}

func (t *toolbox) readFile(path string, offset, limit int) (string, error) {
	resolved, err := t.resolvePath(path)
	if err != nil {
		return "", err
	}
	info, err := os.Stat(resolved)
	if err != nil {
		return "", err
	}
	if info.IsDir() {
		return "", errors.New("path is a directory")
	}
	if info.Size() > 2<<20 {
		return "", errors.New("file exceeds 2MiB safety limit")
	}
	data, err := os.ReadFile(resolved)
	if err != nil {
		return "", err
	}
	if !utf8.Valid(data) || bytes.Contains(data, []byte{0}) {
		return "", errors.New("binary or non-UTF-8 file is not supported")
	}
	if offset < 1 {
		offset = 1
	}
	if limit <= 0 || limit > 1000 {
		limit = 250
	}
	scanner := bufio.NewScanner(bytes.NewReader(data))
	scanner.Buffer(make([]byte, 64*1024), 1024*1024)
	var out strings.Builder
	lineNo := 0
	lines := 0
	for scanner.Scan() {
		lineNo++
		if lineNo < offset {
			continue
		}
		if lines >= limit {
			break
		}
		line := scanner.Text()
		if len(line) > 2000 {
			line = truncateUTF8(line, 2000) + "… [truncated]"
		}
		fmt.Fprintf(&out, "%6d\t%s\n", lineNo, line)
		lines++
	}
	if err := scanner.Err(); err != nil {
		return "", err
	}
	if lines == 0 {
		return fmt.Sprintf("no lines in range (file has %d lines)", lineNo), nil
	}
	if lineNo > offset+lines-1 {
		fmt.Fprintf(&out, "[truncated at %d lines]\n", lines)
	}
	return strings.TrimSuffix(out.String(), "\n"), nil
}

var skipDirs = map[string]bool{".git": true, "node_modules": true, ".next": true, "dist": true, "build": true, "target": true, "vendor": true, "__pycache__": true}

func (t *toolbox) listDir(path string) (string, error) {
	if path == "" {
		path = "."
	}
	resolved, err := t.resolvePath(path)
	if err != nil {
		return "", err
	}
	entries, err := os.ReadDir(resolved)
	if err != nil {
		return "", err
	}
	sort.Slice(entries, func(i, j int) bool { return entries[i].Name() < entries[j].Name() })
	var out strings.Builder
	count := 0
	for _, entry := range entries {
		if count >= 300 {
			out.WriteString("[truncated at 300 entries]\n")
			break
		}
		info, err := entry.Info()
		if err != nil {
			continue
		}
		if entry.IsDir() {
			fmt.Fprintf(&out, "[DIR]  %s/\n", entry.Name())
		} else {
			fmt.Fprintf(&out, "%8d  %s\n", info.Size(), entry.Name())
		}
		count++
	}
	if count == 0 {
		return "(empty directory)", nil
	}
	return strings.TrimSuffix(out.String(), "\n"), nil
}

func globToRegex(pattern string) (*regexp.Regexp, error) {
	pattern = filepath.ToSlash(filepath.Clean(pattern))
	if pattern == "." {
		pattern = "**"
	}
	var out strings.Builder
	out.WriteString("^")
	for i := 0; i < len(pattern); i++ {
		c := pattern[i]
		switch c {
		case '*':
			if i+1 < len(pattern) && pattern[i+1] == '*' {
				i++
				if i+1 < len(pattern) && pattern[i+1] == '/' {
					i++
					out.WriteString("(?:.*/)?")
				} else {
					out.WriteString(".*")
				}
			} else {
				out.WriteString("[^/]*")
			}
		case '?':
			out.WriteString("[^/]")
		case '[':
			end := strings.IndexByte(pattern[i:], ']')
			if end < 0 {
				out.WriteString("\\[")
			} else {
				out.WriteString(pattern[i : i+end+1])
				i += end
			}
		default:
			out.WriteString(regexp.QuoteMeta(string(c)))
		}
	}
	out.WriteString("$")
	return regexp.Compile(out.String())
}

func (t *toolbox) walkFiles(base string, visit func(abs, rel string, info os.FileInfo) error) error {
	resolved, err := t.resolvePath(base)
	if err != nil {
		return err
	}
	return filepath.WalkDir(resolved, func(path string, entry os.DirEntry, walkErr error) error {
		if walkErr != nil {
			return nil
		}
		if entry.IsDir() {
			if path != resolved && skipDirs[entry.Name()] {
				return filepath.SkipDir
			}
			return nil
		}
		info, err := entry.Info()
		if err != nil {
			return nil
		}
		rel, err := filepath.Rel(t.root, path)
		if err != nil {
			return nil
		}
		return visit(path, filepath.ToSlash(rel), info)
	})
}

func (t *toolbox) globFiles(pattern string) (string, error) {
	if pattern == "" {
		return "", errors.New("pattern is required")
	}
	matcher, err := globToRegex(pattern)
	if err != nil {
		return "", err
	}
	matches := []string{}
	truncated := false
	err = t.walkFiles(".", func(_, rel string, _ os.FileInfo) error {
		if matcher.MatchString(rel) {
			if len(matches) >= 200 {
				truncated = true
				return errors.New("truncated")
			}
			matches = append(matches, rel)
		}
		return nil
	})
	if err != nil && !truncated {
		return "", err
	}
	if len(matches) == 0 {
		return "(no matches)", nil
	}
	out := strings.Join(matches, "\n")
	if truncated {
		out += "\n[truncated at 200 matches]"
	}
	return out, nil
}

func (t *toolbox) grepFiles(pattern, base, glob string, insensitive bool, contextLines int) (string, error) {
	if pattern == "" {
		return "", errors.New("pattern is required")
	}
	if insensitive {
		pattern = "(?i)" + pattern
	}
	re, err := regexp.Compile(pattern)
	if err != nil {
		return "", err
	}
	var globber *regexp.Regexp
	if glob != "" {
		globber, err = globToRegex(glob)
		if err != nil {
			return "", err
		}
	}
	if base == "" {
		base = "."
	}
	if contextLines < 0 {
		contextLines = 0
	}
	if contextLines > 5 {
		contextLines = 5
	}
	type match struct {
		file   string
		line   int
		text   string
		before []string
		after  []string
	}
	matches := []match{}
	truncated := false
	_ = t.walkFiles(base, func(path, rel string, info os.FileInfo) error {
		if len(matches) >= 100 {
			truncated = true
			return errors.New("truncated")
		}
		if info.Size() > 1024*1024 || (globber != nil && !globber.MatchString(rel)) {
			return nil
		}
		data, err := os.ReadFile(path)
		if err != nil || !utf8.Valid(data) || bytes.Contains(data, []byte{0}) {
			return nil
		}
		lines := strings.Split(strings.ReplaceAll(string(data), "\r\n", "\n"), "\n")
		for index, line := range lines {
			if !re.MatchString(line) {
				continue
			}
			if len(line) > 500 {
				line = truncateUTF8(line, 500) + "…"
			}
			item := match{file: rel, line: index + 1, text: line}
			for at := maxInt(0, index-contextLines); at < index; at++ {
				item.before = append(item.before, lines[at])
			}
			for at := index + 1; at <= minInt(len(lines)-1, index+contextLines); at++ {
				item.after = append(item.after, lines[at])
			}
			matches = append(matches, item)
			if len(matches) >= 100 {
				truncated = true
				return errors.New("truncated")
			}
		}
		return nil
	})
	if len(matches) == 0 {
		return "(no matches)", nil
	}
	var out strings.Builder
	for _, m := range matches {
		for offset, line := range m.before {
			lineNo := m.line - len(m.before) + offset
			fmt.Fprintf(&out, "%s-%d- %s\n", m.file, lineNo, line)
		}
		fmt.Fprintf(&out, "%s:%d: %s\n", m.file, m.line, m.text)
		for offset, line := range m.after {
			fmt.Fprintf(&out, "%s-%d- %s\n", m.file, m.line+offset+1, line)
		}
	}
	if truncated {
		out.WriteString("[truncated at 100 matches]\n")
	}
	return strings.TrimSuffix(out.String(), "\n"), nil
}

func maxInt(a, b int) int {
	if a > b {
		return a
	}
	return b
}
func minInt(a, b int) int {
	if a < b {
		return a
	}
	return b
}

func (t *toolbox) editFile(path, oldText, newText string, replaceAll bool) (string, error) {
	if oldText == "" {
		return "", errors.New("old_string must not be empty")
	}
	resolved, err := t.resolvePath(path)
	if err != nil {
		return "", err
	}
	data, err := os.ReadFile(resolved)
	if err != nil {
		return "", err
	}
	content := string(data)
	count := strings.Count(content, oldText)
	if count == 0 {
		return "", errors.New("old_string was not found")
	}
	if !replaceAll && count != 1 {
		return "", fmt.Errorf("old_string matched %d times; provide more context or replace_all=true", count)
	}
	if replaceAll {
		content = strings.ReplaceAll(content, oldText, newText)
	} else {
		content = strings.Replace(content, oldText, newText, 1)
	}
	if err := atomicWrite(resolved, []byte(content)); err != nil {
		return "", err
	}
	return fmt.Sprintf("edited %s (%d replacement%s)", path, count, plural(count)), nil
}

func plural(n int) string {
	if n == 1 {
		return ""
	}
	return "s"
}

func truncateUTF8(input string, maxBytes int) string {
	if len(input) <= maxBytes {
		return input
	}
	cut := maxBytes
	for cut > 0 && !utf8.ValidString(input[:cut]) {
		cut--
	}
	return input[:cut]
}

func atomicWrite(path string, data []byte) error {
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		return err
	}
	tmp, err := os.CreateTemp(filepath.Dir(path), ".yanhuo-write-*")
	if err != nil {
		return err
	}
	tmpName := tmp.Name()
	defer os.Remove(tmpName)
	if _, err := tmp.Write(data); err != nil {
		_ = tmp.Close()
		return err
	}
	if err := tmp.Close(); err != nil {
		return err
	}
	return os.Rename(tmpName, path)
}

func (t *toolbox) writeFile(path, content string) (string, error) {
	resolved, err := t.resolvePath(path)
	if err != nil {
		return "", err
	}
	if err := atomicWrite(resolved, []byte(content)); err != nil {
		return "", err
	}
	return fmt.Sprintf("wrote %s (%d bytes)", path, len(content)), nil
}

var allowedGitReadOnly = map[string]bool{"status": true, "diff": true, "log": true, "show": true}
var forbiddenGitFlags = map[string]bool{"--force": true, "-f": true, "--hard": true, "--delete": true, "-D": true, "--output": true, "-o": true, "-c": true, "--config": true, "--ext-diff": true}

// forbiddenGitPrefixes catch the inline-value forms of dangerous flags that
// exact matching cannot: --output=/tmp/x, -o=/tmp/x, -c core.editor=...
var forbiddenGitPrefixes = []string{"--output=", "-o=", "-c=", "--config=", "-c"}

func (t *toolbox) gitInspect(ctx context.Context, subcommand string, args []string) (string, error) {
	subcommand = strings.ToLower(strings.TrimSpace(subcommand))
	if !allowedGitReadOnly[subcommand] {
		return "", errors.New("git_inspect only allows status, diff, log, or show")
	}
	for _, arg := range args {
		if forbiddenGitFlags[arg] {
			return "", fmt.Errorf("git argument %q is not allowed", arg)
		}
		for _, prefix := range forbiddenGitPrefixes {
			if strings.HasPrefix(arg, prefix) {
				return "", fmt.Errorf("git argument %q is not allowed", arg)
			}
		}
	}
	cmdline := "git " + subcommand
	if len(args) > 0 {
		cmdline += " " + strings.Join(args, " ")
	}
	return t.launch(ctx, "git", append([]string{subcommand}, args...), cmdline, 30*time.Second)
}

var dangerousPatterns = []*regexp.Regexp{
	// rm -rf in both fused (-rf/-fr) and split (-r -f / -f -r) forms.
	regexp.MustCompile(`(?i)\brm\s+[^\n]*(-[a-z]*r[a-z]*f|-[a-z]*f[a-z]*r)`),
	regexp.MustCompile(`(?i)\brm\s+[^\n]*-[a-z]*r\b[^\n]*-[a-z]*f\b`),
	regexp.MustCompile(`(?i)\brm\s+[^\n]*-[a-z]*f\b[^\n]*-[a-z]*r\b`),
	regexp.MustCompile(`(?i)\bRemove-Item\b[^\n]*(-Recurse|-Force)`),
	regexp.MustCompile(`(?i)\bgit\s+push\b[^\n]*(--force|-f\b)`),
	regexp.MustCompile(`(?i)\bgit\s+reset\s+--hard\b`),
	regexp.MustCompile(`(?i)\bgit\s+clean\b[^\n]*(-[a-z]*f|--force\b)`),
	regexp.MustCompile(`(?i)\bdel\s+/s\b`),
	regexp.MustCompile(`(?i)\bdel\s+/f\b`),
	regexp.MustCompile(`(?i)\brmdir\s+/s\b`),
	regexp.MustCompile(`(?i)\brd\s+/s\b`),
	regexp.MustCompile(`(?i)\bformat\s+[a-z]:`),
	regexp.MustCompile(`(?i)\bshutdown\b|\breboot\b`),
}

func dangerousReason(command string) string {
	for _, pattern := range dangerousPatterns {
		if pattern.MatchString(command) {
			return "检测到潜在破坏性命令模式，需要用户审批后才能执行"
		}
	}
	return ""
}

func (t *toolbox) runCommand(ctx context.Context, command string) (string, error) {
	if strings.TrimSpace(command) == "" {
		return "", errors.New("command is required")
	}
	if reason := dangerousReason(command); reason != "" {
		if t.approveRun == nil {
			return "", errors.New("dangerous command requires approval, but no approval channel is available")
		}
		approved, err := t.approveRun(ctx, command, reason)
		if err != nil {
			return "", err
		}
		if !approved {
			return "", errors.New("user rejected the command")
		}
	}
	if runtime.GOOS == "windows" {
		return t.launch(ctx, "cmd.exe", []string{"/d", "/s", "/c", command}, command, 60*time.Second)
	}
	return t.launch(ctx, "sh", []string{"-c", command}, command, 60*time.Second)
}

func (t *toolbox) launch(ctx context.Context, executable string, args []string, display string, timeout time.Duration) (string, error) {
	ctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	var stdout, stderr bytes.Buffer
	proc, err := supervisor.Launch(ctx, supervisor.LaunchSpec{Path: executable, Args: args, Dir: t.root, Stdout: &stdout, Stderr: &stderr})
	if err != nil {
		return "", err
	}
	waitErr := proc.Wait()
	combined := stdout.String()
	if stderr.Len() > 0 {
		if combined != "" {
			combined += "\n"
		}
		combined += "[stderr]\n" + stderr.String()
	}
	if len(combined) > 16*1024 {
		combined = combined[:16*1024] + "\n[output truncated at 16KiB]"
	}
	if ctx.Err() == context.DeadlineExceeded {
		return combined, errors.New("command timed out")
	}
	if waitErr != nil {
		if combined == "" {
			return "", fmt.Errorf("command failed: %v", waitErr)
		}
		return combined, fmt.Errorf("command failed: %v", waitErr)
	}
	if strings.TrimSpace(combined) == "" {
		combined = "(no output)"
	}
	return "$ " + display + "\n" + combined, nil
}
