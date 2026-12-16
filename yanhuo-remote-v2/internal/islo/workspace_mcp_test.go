package islo

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
)

func mcpPost(t *testing.T, url string, frame map[string]any) map[string]any {
	t.Helper()
	body, _ := json.Marshal(frame)
	resp, err := http.Post(url, "application/json", bytes.NewReader(body))
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("MCP status = %d", resp.StatusCode)
	}
	var out map[string]any
	if err := json.NewDecoder(resp.Body).Decode(&out); err != nil {
		t.Fatal(err)
	}
	return out
}

func mcpToolCall(t *testing.T, url, name string, args map[string]any) map[string]any {
	t.Helper()
	resp := mcpPost(t, url, map[string]any{
		"jsonrpc": "2.0", "id": 1, "method": "tools/call",
		"params": map[string]any{"name": name, "arguments": args},
	})
	result, _ := resp["result"].(map[string]any)
	if result == nil {
		t.Fatalf("tool result missing: %v", resp)
	}
	if result["isError"] == true {
		t.Fatalf("tool error: %v", result)
	}
	structured, _ := result["structuredContent"].(map[string]any)
	if structured == nil {
		t.Fatalf("structured result missing: %v", result)
	}
	return structured
}

func TestWorkspaceMCPReadWriteListAndContainment(t *testing.T) {
	root := t.TempDir()
	token := randomWorkspaceToken()
	server, err := startWorkspaceMCP(root, token, 0)
	if err != nil {
		t.Fatal(err)
	}
	defer server.close(context.Background())
	url := fmt.Sprintf("http://127.0.0.1:%d/mcp/%s", server.port, token)

	initialize := mcpPost(t, url, map[string]any{
		"jsonrpc": "2.0", "id": "init", "method": "initialize",
		"params": map[string]any{"protocolVersion": "2025-06-18"},
	})
	result, _ := initialize["result"].(map[string]any)
	if !strings.Contains(result["instructions"].(string), root) {
		t.Fatalf("initialize instructions do not bind the root: %v", result)
	}
	tools := mcpPost(t, url, map[string]any{"jsonrpc": "2.0", "id": 2, "method": "tools/list"})
	list, _ := tools["result"].(map[string]any)["tools"].([]any)
	if len(list) != 4 {
		t.Fatalf("tools/list = %v", tools)
	}

	written := mcpToolCall(t, url, "workspace_write", map[string]any{"path": "nested/probe.txt", "content": "MCP_WRITE_OK"})
	if written["written"] != true {
		t.Fatalf("write result = %v", written)
	}
	data, err := os.ReadFile(filepath.Join(root, "nested", "probe.txt"))
	if err != nil || string(data) != "MCP_WRITE_OK" {
		t.Fatalf("written file: %q %v", data, err)
	}
	read := mcpToolCall(t, url, "workspace_read", map[string]any{"path": "nested/probe.txt"})
	if read["content"] != "MCP_WRITE_OK" {
		t.Fatalf("read result = %v", read)
	}
	callBody, _ := json.Marshal(map[string]any{
		"name": "workspace_read", "arguments": map[string]any{"path": "nested/probe.txt"},
	})
	callResp, err := http.Post(fmt.Sprintf("http://127.0.0.1:%d/call/%s", server.port, token), "application/json", bytes.NewReader(callBody))
	if err != nil {
		t.Fatal(err)
	}
	var callResult map[string]any
	if err := json.NewDecoder(callResp.Body).Decode(&callResult); err != nil {
		t.Fatal(err)
	}
	callResp.Body.Close()
	if callResp.StatusCode != http.StatusOK || callResult["content"] != "MCP_WRITE_OK" {
		t.Fatalf("plain call status/result = %d %v", callResp.StatusCode, callResult)
	}
	listed := mcpToolCall(t, url, "workspace_list", map[string]any{"path": "nested"})
	entries, _ := listed["entries"].([]any)
	if len(entries) != 1 {
		t.Fatalf("list result = %v", listed)
	}

	outside := filepath.Join(filepath.Dir(root), "outside.txt")
	resp := mcpPost(t, url, map[string]any{
		"jsonrpc": "2.0", "id": 3, "method": "tools/call",
		"params": map[string]any{"name": "workspace_write", "arguments": map[string]any{"path": "../outside.txt", "content": "escape"}},
	})
	toolResult, _ := resp["result"].(map[string]any)
	if toolResult["isError"] != true {
		t.Fatalf("path escape was accepted: %v", resp)
	}
	if _, err := os.Stat(outside); !os.IsNotExist(err) {
		t.Fatalf("escape wrote outside the workspace: %v", err)
	}
	badResp, err := http.Post(fmt.Sprintf("http://127.0.0.1:%d/mcp/wrong", server.port), "application/json", bytes.NewReader([]byte(`{}`)))
	if err != nil {
		t.Fatal(err)
	}
	badResp.Body.Close()
	if badResp.StatusCode != http.StatusNotFound {
		t.Fatalf("wrong token status = %d", badResp.StatusCode)
	}
}

func TestWorkspaceExecUsesWorkspaceAndHidesCredentials(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("workspace exec runs in the Linux sandbox")
	}
	root := t.TempDir()
	server, err := startWorkspaceMCP(root, randomWorkspaceToken(), 0)
	if err != nil {
		t.Fatal(err)
	}
	defer server.close(context.Background())
	t.Setenv("ISLO_API_KEY", "MCP_SECRET_SENTINEL")
	result, err := server.exec("pwd; printf '\nKEY=%s\n' \"$ISLO_API_KEY\"", 5)
	if err != nil {
		t.Fatal(err)
	}
	out := result.(map[string]any)
	if out["exitCode"] != 0 || !strings.Contains(out["stdout"].(string), root) {
		t.Fatalf("exec result = %v", out)
	}
	if strings.Contains(out["stdout"].(string), "MCP_SECRET_SENTINEL") {
		t.Fatalf("credential reached workspace exec: %v", out)
	}
}

func TestBridgeWorkspaceBindingFailsClosedAndRecovers(t *testing.T) {
	fake := newFakeIslo()
	tb := startBridge(t, fake, t.TempDir())
	defer tb.close()
	sessionID := tb.newSession()
	fake.shareErr = networkFailure
	resp := tb.prompt("p1", sessionID, "不要泄露答案")
	if resp.Error == nil || !strings.Contains(resp.Error.Message, "islo_workspace_binding") {
		t.Fatalf("share failure was not fail-closed: %+v", resp)
	}
	if fake.callCount("POST", "/messages") != 0 {
		t.Fatal("message reached Islo without a workspace endpoint")
	}
	fake.shareErr = nil
	fake.reply = "ok"
	resp = tb.prompt("p2", sessionID, "继续")
	if resp.Error != nil {
		t.Fatalf("retry after share recovery: %v", resp.Error.Message)
	}
	m, err := tb.store.Load(sessionID)
	if err != nil {
		t.Fatal(err)
	}
	if m.MCPShareURL == "" || m.MCPToken == "" || m.MCPPort == 0 || fake.callCount("POST", "/agent-chats") != 1 || fake.callCount("POST", "/messages") != 1 {
		t.Fatalf("workspace binding state: %+v calls=%v", m, fake.calls)
	}
	body := fake.bodyOf("POST", "/messages", 0)
	text, _ := body["text"].(string)
	if !strings.Contains(text, m.WorkspaceRoot) || strings.Contains(text, "leak-me") {
		t.Fatalf("binding text wrong: %q", text)
	}
}

func TestWorkspaceShareRequiresExplicitApproval(t *testing.T) {
	fake := newFakeIslo()
	tb := startBridge(t, fake, t.TempDir())
	defer tb.close()
	sessionID := tb.newSession()
	tb.setPermissionOption("deny-workspace")

	resp := tb.prompt("deny-share", sessionID, "不要读取项目")
	if resp.Error == nil || !strings.Contains(resp.Error.Message, "islo_workspace_share_denied") {
		t.Fatalf("denied share did not fail the prompt: %+v", resp)
	}
	if fake.shareCount != 0 || fake.callCount("POST", "/messages") != 0 {
		t.Fatalf("denial still exposed the workspace or sent the prompt: shares=%d calls=%v", fake.shareCount, fake.calls)
	}
}

func TestWorkspaceShareApprovalDisclosesScopeExpiryAndRevocation(t *testing.T) {
	fake := newFakeIslo()
	tb := startBridge(t, fake, t.TempDir())
	defer tb.close()
	sessionID := tb.newSession()
	fake.reply = "ok"

	resp := tb.prompt("approve-share", sessionID, "继续")
	if resp.Error != nil {
		t.Fatalf("approved share prompt: %v", resp.Error.Message)
	}
	var request map[string]any
	select {
	case request = <-tb.permissionRequests:
	default:
		t.Fatal("no workspace permission request was sent")
	}
	m, err := tb.store.Load(sessionID)
	if err != nil {
		t.Fatal(err)
	}
	description, _ := request["description"].(string)
	for _, want := range []string{m.WorkspaceRoot, "list and read files", "write files", "run shell commands", "expires after about one hour", "revoke"} {
		if !strings.Contains(description, want) {
			t.Fatalf("permission description missing %q: %q", want, description)
		}
	}
	options, _ := request["options"].([]any)
	if len(options) != 2 {
		t.Fatalf("permission options = %v", request["options"])
	}
	if fake.shareCount != 1 {
		t.Fatalf("approved prompt shares = %d", fake.shareCount)
	}

	fake.reply = "ok again"
	if resp := tb.prompt("reuse-share", sessionID, "继续"); resp.Error != nil {
		t.Fatalf("second prompt: %v", resp.Error.Message)
	}
	if len(tb.permissionRequests) != 0 || fake.shareCount != 1 {
		t.Fatalf("valid share was not reused without a second approval: requests=%d shares=%d", len(tb.permissionRequests), fake.shareCount)
	}
}

func TestWorkspaceShareIsRevokedWhenBridgeCloses(t *testing.T) {
	fake := newFakeIslo()
	tb := startBridge(t, fake, t.TempDir())
	defer tb.close()
	sessionID := tb.newSession()
	fake.reply = "ok"
	if resp := tb.prompt("share-close", sessionID, "继续"); resp.Error != nil {
		t.Fatalf("prompt: %v", resp.Error.Message)
	}
	m, err := tb.store.Load(sessionID)
	if err != nil {
		t.Fatal(err)
	}
	if m.MCPShareID == "" {
		t.Fatal("prompt did not create a share")
	}

	tb.close()
	if len(fake.deletedShare) != 1 || !strings.HasSuffix(fake.deletedShare[0], "/"+m.MCPShareID) {
		t.Fatalf("share was not revoked on close: %v", fake.deletedShare)
	}
	after, err := tb.store.Load(sessionID)
	if err != nil {
		t.Fatal(err)
	}
	if after.MCPShareID != "" || after.MCPShareURL != "" || after.MCPShareExpiresAt != 0 {
		t.Fatalf("revoked share remains in mapping: %+v", after)
	}
}

func TestSessionLoadRejectsADifferentWorkspace(t *testing.T) {
	fake := newFakeIslo()
	tb := startBridge(t, fake, t.TempDir())
	defer tb.close()
	sessionID := tb.newSession()
	resp := tb.send("load", "session/load", map[string]any{"sessionId": sessionID, "cwd": t.TempDir()}, true)
	if resp.Error == nil || !strings.Contains(resp.Error.Message, "wrong directory") {
		t.Fatalf("wrong cwd was not rejected: %+v", resp)
	}
}

func TestPreferredWorkspacePortStable(t *testing.T) {
	id := NewSessionID()
	first, second := preferredWorkspacePort(id), preferredWorkspacePort(id)
	if first != second || first < 36000 || first >= 45000 {
		t.Fatalf("port = %d/%d", first, second)
	}
}
