package islo

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"time"
)

// WorkspaceShare is the public Islo URL that forwards to one workspace port
// inside the user's sandbox. ExpiresAt is a Unix timestamp.
type WorkspaceShare struct {
	ID        string
	URL       string
	ExpiresAt int64
}

// WorkspaceShareFactory creates and removes sandbox shares. CLICaller
// implements it through the compute-plane API; tests use a fake.
type WorkspaceShareFactory interface {
	CreateShare(ctx context.Context, sandbox string, port, ttlSeconds int) (*WorkspaceShare, error)
	DeleteShare(ctx context.Context, sandbox, shareID string) error
}

const (
	workspaceMCPShareTTLSeconds = 60 * 60
	workspaceMCPReadLimit       = 256 * 1024
	workspaceMCPWriteLimit      = 1024 * 1024
	workspaceMCPOutputLimit     = 64 * 1024
	workspaceMCPListLimit       = 500
)

func randomWorkspaceToken() string {
	var b [24]byte
	if _, err := rand.Read(b[:]); err != nil {
		panic("islo: crypto/rand unavailable: " + err.Error())
	}
	return hex.EncodeToString(b[:])
}

func canonicalWorkspaceRoot(cwd string) (string, error) {
	if strings.TrimSpace(cwd) == "" {
		return "", errors.New("workspace cwd is empty")
	}
	abs, err := filepath.Abs(cwd)
	if err != nil {
		return "", err
	}
	resolved, err := filepath.EvalSymlinks(abs)
	if err != nil {
		return "", fmt.Errorf("workspace directory does not exist: %v", err)
	}
	info, err := os.Stat(resolved)
	if err != nil || !info.IsDir() {
		return "", errors.New("workspace path is not a directory")
	}
	return resolved, nil
}

func pathWithin(root, path string) bool {
	rel, err := filepath.Rel(root, path)
	if err != nil {
		return false
	}
	return rel == "." || (rel != ".." && !strings.HasPrefix(rel, ".."+string(filepath.Separator)))
}

// resolveWorkspacePath accepts absolute paths and root-relative paths, then
// resolves every existing symlink component. A non-existent final file is
// allowed for workspace_write, but its nearest existing parent must still
// resolve inside root.
func resolveWorkspacePath(root, input string) (string, error) {
	if input == "" {
		input = "."
	}
	candidate := input
	if !filepath.IsAbs(candidate) {
		candidate = filepath.Join(root, candidate)
	}
	candidate = filepath.Clean(candidate)
	if !pathWithin(root, candidate) {
		return "", errors.New("path escapes the selected workspace")
	}
	if resolved, err := filepath.EvalSymlinks(candidate); err == nil {
		candidate = resolved
	} else {
		parent := filepath.Dir(candidate)
		for {
			resolvedParent, parentErr := filepath.EvalSymlinks(parent)
			if parentErr == nil {
				tail, relErr := filepath.Rel(parent, candidate)
				if relErr != nil {
					return "", errors.New("path escapes the selected workspace")
				}
				candidate = filepath.Join(resolvedParent, tail)
				break
			}
			next := filepath.Dir(parent)
			if next == parent {
				break
			}
			parent = next
		}
	}
	if !pathWithin(root, candidate) {
		return "", errors.New("path escapes the selected workspace through a symlink")
	}
	return candidate, nil
}

type workspaceMCPServer struct {
	root     string
	token    string
	port     int
	listener net.Listener
	server   *http.Server
}

func startWorkspaceMCP(root, token string, preferredPort int) (*workspaceMCPServer, error) {
	listener, err := listenWorkspacePort(preferredPort)
	if err != nil {
		return nil, err
	}
	mcp := &workspaceMCPServer{root: root, token: token, listener: listener}
	mcp.port = listener.Addr().(*net.TCPAddr).Port
	mcp.server = &http.Server{
		Handler:           mcp,
		ReadHeaderTimeout: 10 * time.Second,
	}
	go func() { _ = mcp.server.Serve(listener) }()
	return mcp, nil
}

// Islo share forwards to the sandbox interface address, not to loopback.
func listenWorkspacePort(preferred int) (net.Listener, error) {
	if preferred > 0 && preferred <= 65535 {
		listener, err := net.Listen("tcp", net.JoinHostPort("", strconv.Itoa(preferred)))
		if err == nil {
			return listener, nil
		}
	}
	return net.Listen("tcp", ":0")
}

func (m *workspaceMCPServer) close(ctx context.Context) {
	if m.server != nil {
		_ = m.server.Shutdown(ctx)
	}
	if m.listener != nil {
		_ = m.listener.Close()
	}
}

func (m *workspaceMCPServer) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if r.URL.Path == "/call/"+m.token {
		m.serveToolCall(w, r)
		return
	}
	if r.URL.Path != "/mcp/"+m.token && r.URL.Path != "/mcp/"+m.token+"/" {
		http.NotFound(w, r)
		return
	}
	if r.Method == http.MethodGet {
		// Server-initiated messages are not needed, but answering SSE keeps
		// clients that probe the optional stream alive instead of failing MCP.
		w.Header().Set("Content-Type", "text/event-stream")
		w.Header().Set("Cache-Control", "no-cache")
		w.WriteHeader(http.StatusOK)
		if flusher, ok := w.(http.Flusher); ok {
			_, _ = io.WriteString(w, ": ready\n\n")
			flusher.Flush()
		}
		<-r.Context().Done()
		return
	}
	if r.Method != http.MethodPost {
		w.Header().Set("Allow", "POST, GET")
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	body, err := io.ReadAll(http.MaxBytesReader(w, r.Body, 2*1024*1024))
	if err != nil {
		http.Error(w, "request too large", http.StatusRequestEntityTooLarge)
		return
	}
	var req struct {
		JSONRPC string          `json:"jsonrpc"`
		ID      json.RawMessage `json:"id"`
		Method  string          `json:"method"`
		Params  json.RawMessage `json:"params"`
	}
	if err := json.Unmarshal(body, &req); err != nil || req.JSONRPC != "2.0" || req.Method == "" {
		writeMCPError(w, nil, -32600, "invalid JSON-RPC request")
		return
	}
	notification := len(req.ID) == 0 || string(req.ID) == "null"
	if strings.HasPrefix(req.Method, "notifications/") {
		w.WriteHeader(http.StatusAccepted)
		return
	}
	result, rpcErr := m.handleMethod(req.Method, req.Params)
	if notification {
		w.WriteHeader(http.StatusAccepted)
		return
	}
	if rpcErr != nil {
		writeMCPError(w, req.ID, rpcErr.Code, rpcErr.Message)
		return
	}
	writeMCPResult(w, req.ID, result)
}

// serveToolCall is the same workspace boundary as MCP tools/call in a plain
// JSON form. Some Islo harnesses accept MCP metadata but do not register the
// server as native tools; their shell can still reach this explicit endpoint.
func (m *workspaceMCPServer) serveToolCall(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		w.Header().Set("Allow", "POST")
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	body, err := io.ReadAll(http.MaxBytesReader(w, r.Body, 2*1024*1024))
	if err != nil {
		http.Error(w, "request too large", http.StatusRequestEntityTooLarge)
		return
	}
	var in struct {
		Name      string          `json:"name"`
		Arguments json.RawMessage `json:"arguments"`
	}
	if err := json.Unmarshal(body, &in); err != nil || in.Name == "" {
		http.Error(w, "invalid tool call", http.StatusBadRequest)
		return
	}
	result, callErr := m.callTool(in.Name, in.Arguments)
	w.Header().Set("Content-Type", "application/json")
	if callErr != nil {
		w.WriteHeader(http.StatusBadRequest)
		_ = json.NewEncoder(w).Encode(map[string]any{"error": callErr.Error()})
		return
	}
	_ = json.NewEncoder(w).Encode(result)
}

type mcpRPCError struct {
	Code    int    `json:"code"`
	Message string `json:"message"`
}

func writeMCPResult(w http.ResponseWriter, id json.RawMessage, result any) {
	writeMCPFrame(w, map[string]any{"jsonrpc": "2.0", "id": id, "result": result})
}

func writeMCPError(w http.ResponseWriter, id json.RawMessage, code int, message string) {
	if len(id) == 0 {
		id = json.RawMessage("null")
	}
	writeMCPFrame(w, map[string]any{
		"jsonrpc": "2.0", "id": id,
		"error": map[string]any{"code": code, "message": message},
	})
}

func writeMCPFrame(w http.ResponseWriter, frame any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(http.StatusOK)
	_ = json.NewEncoder(w).Encode(frame)
}

func (m *workspaceMCPServer) handleMethod(method string, params json.RawMessage) (any, *mcpRPCError) {
	switch method {
	case "initialize":
		var in struct {
			ProtocolVersion string `json:"protocolVersion"`
		}
		_ = json.Unmarshal(params, &in)
		version := in.ProtocolVersion
		if version == "" {
			version = "2025-06-18"
		}
		return map[string]any{
			"protocolVersion": version,
			"capabilities":    map[string]any{"tools": map[string]any{"listChanged": false}},
			"serverInfo":      map[string]any{"name": "yanhuo-islo-workspace", "version": "1"},
			"instructions": "These tools are bound to the user's selected workspace at " + m.root +
				". Use them for every project file read, write, list, and shell command. " +
				"Do not use your own sandbox filesystem for project files; it is not the user's workspace.",
		}, nil
	case "ping":
		return map[string]any{}, nil
	case "tools/list":
		return map[string]any{"tools": workspaceToolDefinitions()}, nil
	case "tools/call":
		var in struct {
			Name      string          `json:"name"`
			Arguments json.RawMessage `json:"arguments"`
		}
		if err := json.Unmarshal(params, &in); err != nil || in.Name == "" {
			return nil, &mcpRPCError{Code: -32602, Message: "invalid tools/call params"}
		}
		result, err := m.callTool(in.Name, in.Arguments)
		if err != nil {
			return mcpToolError(err), nil
		}
		return mcpToolResult(result), nil
	}
	return nil, &mcpRPCError{Code: -32601, Message: "method not found"}
}

func workspaceToolDefinitions() []map[string]any {
	pathProp := map[string]any{"type": "string", "description": "Path relative to the workspace root, or an absolute path inside it. Omit or use . for the root."}
	return []map[string]any{
		{
			"name":        "workspace_list",
			"description": "List files and directories in the user's selected workspace. Use this before assuming a file does or does not exist.",
			"inputSchema": map[string]any{
				"type": "object", "properties": map[string]any{"path": pathProp},
			},
		},
		{
			"name":        "workspace_read",
			"description": "Read a text file from the user's selected workspace.",
			"inputSchema": map[string]any{
				"type": "object", "properties": map[string]any{
					"path":     pathProp,
					"maxBytes": map[string]any{"type": "integer", "description": "Maximum bytes to return, up to 262144."},
				},
				"required": []string{"path"},
			},
		},
		{
			"name":        "workspace_write",
			"description": "Write a UTF-8 text file in the user's selected workspace. Parent directories inside the workspace are created when needed.",
			"inputSchema": map[string]any{
				"type": "object", "properties": map[string]any{
					"path":    pathProp,
					"content": map[string]any{"type": "string"},
				},
				"required": []string{"path", "content"},
			},
		},
		{
			"name":        "workspace_exec",
			"description": "Run a shell command with the user's selected workspace as the working directory. Use this for tests, builds, generated files, and verification. Agent credentials are not exposed to the command.",
			"inputSchema": map[string]any{
				"type": "object", "properties": map[string]any{
					"command":        map[string]any{"type": "string"},
					"timeoutSeconds": map[string]any{"type": "integer", "description": "Maximum runtime, up to 120 seconds. Defaults to 30."},
				},
				"required": []string{"command"},
			},
		},
	}
}

func mcpToolResult(value any) map[string]any {
	data, _ := json.MarshalIndent(value, "", "  ")
	return map[string]any{
		"content":           []map[string]any{{"type": "text", "text": string(data)}},
		"structuredContent": value,
		"isError":           false,
	}
}

func mcpToolError(err error) map[string]any {
	return map[string]any{
		"content": []map[string]any{{"type": "text", "text": err.Error()}},
		"isError": true,
	}
}

func decodeToolArguments(raw json.RawMessage, into any) error {
	if len(raw) == 0 || string(raw) == "null" {
		raw = json.RawMessage(`{}`)
	}
	return json.Unmarshal(raw, into)
}

func (m *workspaceMCPServer) callTool(name string, raw json.RawMessage) (any, error) {
	switch name {
	case "workspace_list":
		var in struct {
			Path string `json:"path"`
		}
		if err := decodeToolArguments(raw, &in); err != nil {
			return nil, err
		}
		return m.list(in.Path)
	case "workspace_read":
		var in struct {
			Path     string `json:"path"`
			MaxBytes int    `json:"maxBytes"`
		}
		if err := decodeToolArguments(raw, &in); err != nil {
			return nil, err
		}
		return m.read(in.Path, in.MaxBytes)
	case "workspace_write":
		var in struct {
			Path    string `json:"path"`
			Content string `json:"content"`
		}
		if err := decodeToolArguments(raw, &in); err != nil {
			return nil, err
		}
		return m.write(in.Path, in.Content)
	case "workspace_exec":
		var in struct {
			Command        string `json:"command"`
			TimeoutSeconds int    `json:"timeoutSeconds"`
		}
		if err := decodeToolArguments(raw, &in); err != nil {
			return nil, err
		}
		return m.exec(in.Command, in.TimeoutSeconds)
	}
	return nil, fmt.Errorf("unknown workspace tool %q", name)
}

func (m *workspaceMCPServer) list(input string) (any, error) {
	path, err := resolveWorkspacePath(m.root, input)
	if err != nil {
		return nil, err
	}
	entries, err := os.ReadDir(path)
	if err != nil {
		return nil, err
	}
	items := make([]map[string]any, 0, min(len(entries), workspaceMCPListLimit))
	for i, entry := range entries {
		if i >= workspaceMCPListLimit {
			break
		}
		info, _ := entry.Info()
		item := map[string]any{"name": entry.Name(), "type": "file"}
		if entry.IsDir() {
			item["type"] = "directory"
		} else if info != nil {
			item["size"] = info.Size()
		}
		items = append(items, item)
	}
	return map[string]any{
		"root": m.root, "path": path, "entries": items,
		"truncated": len(entries) > workspaceMCPListLimit,
	}, nil
}
func (m *workspaceMCPServer) read(input string, maxBytes int) (any, error) {
	path, err := resolveWorkspacePath(m.root, input)
	if err != nil {
		return nil, err
	}
	if maxBytes <= 0 || maxBytes > workspaceMCPReadLimit {
		maxBytes = workspaceMCPReadLimit
	}
	file, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer file.Close()
	info, err := file.Stat()
	if err != nil || info.IsDir() {
		return nil, errors.New("path is not a file")
	}
	buf, err := io.ReadAll(io.LimitReader(file, int64(maxBytes)+1))
	if err != nil {
		return nil, err
	}
	truncated := len(buf) > maxBytes
	if truncated {
		buf = buf[:maxBytes]
	}
	return map[string]any{
		"path": path, "size": info.Size(), "truncated": truncated, "content": string(buf),
	}, nil
}

func (m *workspaceMCPServer) write(input, content string) (any, error) {
	if len(content) > workspaceMCPWriteLimit {
		return nil, fmt.Errorf("content exceeds the %d byte workspace write limit", workspaceMCPWriteLimit)
	}
	path, err := resolveWorkspacePath(m.root, input)
	if err != nil {
		return nil, err
	}
	if strings.TrimSpace(input) == "" || input == "." {
		return nil, errors.New("write path must name a file")
	}
	dir := filepath.Dir(path)
	if !pathWithin(m.root, dir) {
		return nil, errors.New("path escapes the selected workspace")
	}
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return nil, err
	}
	tmp, err := os.CreateTemp(dir, ".workspace-write-*")
	if err != nil {
		return nil, err
	}
	tmpPath := tmp.Name()
	defer os.Remove(tmpPath)
	if _, err := tmp.WriteString(content); err != nil {
		_ = tmp.Close()
		return nil, err
	}
	if err := tmp.Chmod(0o644); err != nil {
		_ = tmp.Close()
		return nil, err
	}
	if err := tmp.Close(); err != nil {
		return nil, err
	}
	if err := os.Rename(tmpPath, path); err != nil {
		return nil, err
	}
	return map[string]any{"path": path, "bytes": len([]byte(content)), "written": true}, nil
}

type cappedBuffer struct {
	buf       bytes.Buffer
	limit     int
	truncated bool
}

func (b *cappedBuffer) Write(p []byte) (int, error) {
	remaining := b.limit - b.buf.Len()
	if remaining > 0 {
		if len(p) > remaining {
			b.buf.Write(p[:remaining])
			b.truncated = true
		} else {
			b.buf.Write(p)
		}
	} else {
		b.truncated = true
	}
	return len(p), nil
}

func workspaceExecEnv() []string {
	keys := []string{
		"PATH", "HOME", "USER", "LOGNAME", "SHELL", "LANG", "LC_ALL", "LC_CTYPE", "TZ", "TMPDIR",
		"http_proxy", "https_proxy", "no_proxy", "HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY",
		"SSL_CERT_FILE", "NIX_SSL_CERT_FILE",
	}
	env := make([]string, 0, len(keys)+2)
	for _, key := range keys {
		if value, ok := os.LookupEnv(key); ok {
			env = append(env, key+"="+value)
		}
	}
	if os.Getenv("PATH") == "" {
		env = append(env, "PATH=/usr/local/bin:/usr/bin:/bin")
	}
	env = append(env, "IS_SANDBOX=1")
	return env
}

func (m *workspaceMCPServer) exec(command string, timeoutSeconds int) (any, error) {
	if strings.TrimSpace(command) == "" {
		return nil, errors.New("command is required")
	}
	if timeoutSeconds <= 0 {
		timeoutSeconds = 30
	}
	if timeoutSeconds > 120 {
		timeoutSeconds = 120
	}
	ctx, cancel := context.WithTimeout(context.Background(), time.Duration(timeoutSeconds)*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, "sh", "-c", command)
	cmd.Dir = m.root
	cmd.Env = workspaceExecEnv()
	stdout := &cappedBuffer{limit: workspaceMCPOutputLimit}
	stderr := &cappedBuffer{limit: workspaceMCPOutputLimit}
	cmd.Stdout = stdout
	cmd.Stderr = stderr
	err := cmd.Run()
	exitCode := 0
	if err != nil {
		exitCode = -1
		var exitErr *exec.ExitError
		if errors.As(err, &exitErr) {
			exitCode = exitErr.ExitCode()
		}
	}
	return map[string]any{
		"workdir": m.root, "exitCode": exitCode,
		"stdout": stdout.buf.String(), "stderr": stderr.buf.String(),
		"stdoutTruncated": stdout.truncated, "stderrTruncated": stderr.truncated,
		"timedOut": errors.Is(ctx.Err(), context.DeadlineExceeded),
		"error":    errString(err),
	}, nil
}

func errString(err error) string {
	if err == nil || errors.Is(err, context.DeadlineExceeded) {
		return ""
	}
	return err.Error()
}

func preferredWorkspacePort(sessionID string) int {
	var sum uint32
	for _, b := range []byte(sessionID) {
		sum = sum*33 + uint32(b)
	}
	return 36000 + int(sum%9000)
}
