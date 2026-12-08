package supervisor

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"strings"
)

// ShimKind identifies the real executable hidden behind a command shim.
type ShimKind string

const (
	ShimKindNode       ShimKind = "node"
	ShimKindExecutable ShimKind = "executable"
)

// ShimResolution is the direct command extracted from an npm .cmd/.bat shim.
// Args are fixed arguments placed before the caller's arguments. For node
// shims, Args contains Script at the same position it had in the shim.
type ShimResolution struct {
	Kind       ShimKind `json:"kind"`
	Executable string   `json:"executable"`
	Script     string   `json:"script,omitempty"`
	Args       []string `json:"args,omitempty"`
}

var ErrNotNpmShim = errors.New("not a recognized npm command shim")

// ResolveNpmShim reads path and extracts the direct command from a recognized
// npm-generated .cmd or .bat shim.
func ResolveNpmShim(path string) (*ShimResolution, error) {
	content, err := os.ReadFile(path)
	if err != nil {
		return nil, err
	}
	resolution, ok := ParseNpmShim(path, content)
	if !ok {
		return nil, ErrNotNpmShim
	}
	return resolution, nil
}

// ParseNpmShim extracts the direct command from npm shim content. It is
// intentionally conservative: scripts with extra side effects or dynamic batch
// variables are rejected so callers can safely fall back to the original shim.
func ParseNpmShim(shimPath string, content []byte) (*ShimResolution, bool) {
	if shimPath == "" || len(content) == 0 {
		return nil, false
	}
	text := strings.TrimPrefix(string(content), "\ufeff")
	text = strings.ReplaceAll(text, "\r", "")
	npmShape := hasNpmShimShape(text)

	candidates, ok := inspectNpmShim(strings.Split(text, "\n"))
	if !ok {
		return nil, false
	}
	if !npmShape {
		if len(candidates) != 1 || candidates[0].kind != ShimKindExecutable {
			return nil, false
		}
	}

	var selected *shimCandidate
	for _, candidate := range candidates {
		target, err := expandShimPath(candidate.target, shimPath)
		if err != nil {
			return nil, false
		}
		candidate.target = target
		if selected == nil {
			copyOfCandidate := candidate
			selected = &copyOfCandidate
			continue
		}
		if selected.kind != candidate.kind ||
			!strings.EqualFold(selected.target, candidate.target) ||
			!equalStrings(selected.beforeArgs, candidate.beforeArgs) ||
			!equalStrings(selected.afterArgs, candidate.afterArgs) {
			return nil, false
		}
	}
	if selected == nil {
		return nil, false
	}

	resolution := &ShimResolution{
		Kind: selected.kind,
		Args: append([]string(nil), selected.afterArgs...),
	}
	switch selected.kind {
	case ShimKindNode:
		resolution.Executable = nodeExecutableForShim(shimPath)
		resolution.Script = selected.target
		args := append([]string(nil), selected.beforeArgs...)
		args = append(args, selected.target)
		resolution.Args = append(args, selected.afterArgs...)
	case ShimKindExecutable:
		resolution.Executable = selected.target
	default:
		return nil, false
	}
	return resolution, true
}

type shimCandidate struct {
	kind       ShimKind
	target     string
	beforeArgs []string
	afterArgs  []string
}

func inspectNpmShim(lines []string) ([]shimCandidate, bool) {
	var candidates []shimCandidate
	for _, line := range lines {
		for _, command := range splitBatchCommands(line) {
			if len(command) == 0 {
				continue
			}
			if candidate, ok := analyzeShimCommand(command); ok {
				candidates = append(candidates, candidate)
				continue
			}
			if !isShimBoilerplate(command) {
				return nil, false
			}
		}
	}
	return candidates, len(candidates) > 0
}

func analyzeShimCommand(tokens []string) (shimCandidate, bool) {
	if len(tokens) < 2 {
		return shimCandidate{}, false
	}
	first := stripBatchEchoPrefix(tokens[0])
	star := -1
	for i, token := range tokens {
		if token == "%*" {
			star = i
			break
		}
	}
	if star != len(tokens)-1 || star < 1 {
		return shimCandidate{}, false
	}

	if isProgShimToken(first) || isNodeExecutableToken(first) {
		targetIndex := -1
		for i := 1; i < star; i++ {
			if !validShimTargetToken(tokens[i]) {
				continue
			}
			if targetIndex != -1 {
				return shimCandidate{}, false
			}
			targetIndex = i
		}
		if targetIndex == -1 {
			return shimCandidate{}, false
		}
		beforeArgs, ok := fixedShimArgs(tokens[1:targetIndex])
		if !ok {
			return shimCandidate{}, false
		}
		afterArgs, ok := fixedShimArgs(tokens[targetIndex+1 : star])
		if !ok {
			return shimCandidate{}, false
		}
		return shimCandidate{
			kind:       ShimKindNode,
			target:     tokens[targetIndex],
			beforeArgs: beforeArgs,
			afterArgs:  afterArgs,
		}, true
	}

	if isDirectExecutableToken(first) {
		fixedArgs, ok := fixedShimArgs(tokens[1:star])
		if !ok {
			return shimCandidate{}, false
		}
		return shimCandidate{kind: ShimKindExecutable, target: first, afterArgs: fixedArgs}, true
	}
	return shimCandidate{}, false
}

func fixedShimArgs(tokens []string) ([]string, bool) {
	out := append([]string(nil), tokens...)
	for _, token := range out {
		if token == "" || strings.Contains(token, "%") {
			return nil, false
		}
	}
	return out, true
}

func validShimTargetToken(token string) bool {
	lower := strings.ToLower(token)
	return token != "" &&
		!strings.HasPrefix(token, "-") &&
		(strings.Contains(lower, "%dp0%") || strings.Contains(lower, "%~dp0"))
}

func isProgShimToken(token string) bool {
	lower := strings.ToLower(token)
	return lower == "%_prog%" || lower == "%_maybequote%%_prog%%_maybequote%"
}

func isNodeExecutableToken(token string) bool {
	lower := strings.ToLower(token)
	return lower == "node" ||
		lower == "node.exe" ||
		strings.HasSuffix(lower, `\node.exe`) ||
		strings.HasSuffix(lower, `/node.exe`)
}

func isDirectExecutableToken(token string) bool {
	return strings.HasSuffix(strings.ToLower(token), ".exe") && validShimTargetToken(token)
}

func splitBatchCommands(line string) [][]string {
	var commands [][]string
	var tokens []string
	var current strings.Builder
	inQuotes := false
	hasToken := false

	flushToken := func() {
		if !hasToken {
			return
		}
		tokens = append(tokens, current.String())
		current.Reset()
		hasToken = false
	}
	flushCommand := func() {
		flushToken()
		if len(tokens) == 0 {
			return
		}
		commands = append(commands, tokens)
		tokens = nil
	}

	for i := 0; i < len(line); i++ {
		char := line[i]
		if char == '"' {
			inQuotes = !inQuotes
			hasToken = true
			continue
		}
		if !inQuotes && char == '^' && i+1 < len(line) {
			i++
			current.WriteByte(line[i])
			hasToken = true
			continue
		}
		if !inQuotes && (char == '&' || char == '|') {
			text := current.String()
			if char == '&' && (strings.HasSuffix(text, ">") || strings.HasSuffix(text, "<")) {
				current.WriteByte(char)
				continue
			}
			flushCommand()
			if i+1 < len(line) && line[i+1] == char {
				i++
			}
			continue
		}
		if !inQuotes && (char == ' ' || char == '\t') {
			flushToken()
			continue
		}
		current.WriteByte(char)
		hasToken = true
	}
	flushCommand()
	return commands
}

func isShimBoilerplate(tokens []string) bool {
	if len(tokens) == 0 {
		return true
	}
	if isParenOrElseSequence(tokens) {
		return true
	}

	name := strings.ToLower(stripBatchEchoPrefix(tokens[0]))
	if strings.HasPrefix(name, "::") {
		return true
	}
	if len(tokens) == 1 && strings.HasPrefix(name, ":") && validBatchLabel(name) {
		return true
	}

	switch name {
	case "echo":
		return len(tokens) == 2 && strings.EqualFold(tokens[1], "off")
	case "goto":
		if len(tokens) == 2 && strings.EqualFold(tokens[1], "start") {
			return true
		}
		if len(tokens) >= 2 && strings.EqualFold(tokens[1], "#_undefined_#") {
			for _, token := range tokens[2:] {
				if !isRedirectionToken(token) {
					return false
				}
			}
			return true
		}
		return false
	case "exit":
		if len(tokens) == 2 && strings.EqualFold(tokens[1], "/b") {
			return true
		}
		return len(tokens) == 3 && strings.EqualFold(tokens[1], "/b") && strings.EqualFold(tokens[2], "%errorlevel%")
	case "setlocal":
		return len(tokens) == 1 || (len(tokens) == 2 && strings.EqualFold(tokens[1], "EnableExtensions"))
	case "endlocal":
		return len(tokens) == 1
	case "call":
		return len(tokens) == 2 && strings.EqualFold(tokens[1], ":find_dp0")
	case "rem":
		return true
	case "title":
		return len(tokens) == 2 && strings.EqualFold(tokens[1], "%comspec%")
	case "set":
		return validShimSet(tokens)
	case "if":
		return validNodeExecutableIf(tokens)
	}
	return false
}

func validShimSet(tokens []string) bool {
	if len(tokens) != 2 {
		return false
	}
	assignment := strings.ToLower(tokens[1])
	key, value, ok := strings.Cut(assignment, "=")
	if !ok {
		return false
	}
	switch key {
	case "dp0":
		return value == "%~dp0"
	case "_prog":
		if value == "node" {
			return true
		}
		return strings.Contains(value, "dp0") &&
			(strings.HasSuffix(value, `\node.exe`) || strings.HasSuffix(value, `/node.exe`))
	case "_maybequote":
		return value == ""
	case "pathext":
		return strings.HasPrefix(value, "%pathext:;.js;=;")
	}
	return false
}

func validNodeExecutableIf(tokens []string) bool {
	if len(tokens) != 4 ||
		!strings.EqualFold(tokens[1], "exist") ||
		tokens[3] != "(" {
		return false
	}
	path := strings.ToLower(tokens[2])
	return (strings.Contains(path, "%dp0%") || strings.Contains(path, "%~dp0")) &&
		(strings.HasSuffix(path, `\node.exe`) || strings.HasSuffix(path, `/node.exe`))
}

func isParenOrElseSequence(tokens []string) bool {
	for _, token := range tokens {
		lower := strings.ToLower(stripBatchEchoPrefix(token))
		if lower != "(" && lower != ")" && lower != "else" {
			return false
		}
	}
	return true
}

func validBatchLabel(token string) bool {
	if len(token) < 2 {
		return false
	}
	for _, char := range token[1:] {
		if (char >= 'a' && char <= 'z') || (char >= '0' && char <= '9') || char == '_' || char == '-' {
			continue
		}
		return false
	}
	return true
}

func isRedirectionToken(token string) bool {
	lower := strings.ToLower(token)
	if strings.HasPrefix(lower, ">") || strings.HasPrefix(lower, "<") {
		return true
	}
	return len(lower) > 1 && lower[0] >= '0' && lower[0] <= '9' && (lower[1] == '>' || lower[1] == '<')
}

func stripBatchEchoPrefix(token string) string {
	return strings.TrimPrefix(token, "@")
}

var (
	dp0AssignmentPattern = regexp.MustCompile(`(?im)^\s*@?set\s+"?dp0=%~dp0"?\s*$`)
	dp0ReferencePattern  = regexp.MustCompile(`(?i)%~dp0|%dp0%`)
)

func hasNpmShimShape(text string) bool {
	if dp0AssignmentPattern.MatchString(text) {
		return true
	}
	lower := strings.ToLower(text)
	return strings.Contains(lower, "if exist") &&
		strings.Contains(lower, "node.exe") &&
		(strings.Contains(lower, "%dp0%") || strings.Contains(lower, "%~dp0"))
}

func expandShimPath(token, shimPath string) (string, error) {
	if !validShimTargetToken(token) {
		return "", fmt.Errorf("shim target does not reference %%dp0%%: %q", token)
	}
	dir := filepath.Dir(shimPath)
	prefix := dir + string(filepath.Separator)
	expanded := dp0ReferencePattern.ReplaceAllStringFunc(token, func(string) string {
		return prefix
	})
	if expanded == "" || strings.Contains(expanded, "%") {
		return "", fmt.Errorf("shim target contains an unresolved batch variable: %q", token)
	}
	expanded = strings.ReplaceAll(expanded, `\`, "/")
	return absolutePath(filepath.Clean(expanded)), nil
}

func nodeExecutableForShim(shimPath string) string {
	candidate := filepath.Join(filepath.Dir(shimPath), "node.exe")
	if stat, err := os.Stat(candidate); err == nil && !stat.IsDir() {
		return absolutePath(candidate)
	}
	return "node.exe"
}

func absolutePath(path string) string {
	if filepath.IsAbs(path) {
		return filepath.Clean(path)
	}
	absolute, err := filepath.Abs(path)
	if err != nil {
		return filepath.Clean(path)
	}
	return absolute
}

func equalStrings(left, right []string) bool {
	if len(left) != len(right) {
		return false
	}
	for i := range left {
		if left[i] != right[i] {
			return false
		}
	}
	return true
}
