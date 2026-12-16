package islo

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"time"
)

// ErrWorkspaceBinding means the cloud conversation cannot reach the exact
// directory the user opened. The turn must fail rather than silently edit an
// unrelated sandbox filesystem.
var ErrWorkspaceBinding = errors.New("islo_workspace_binding")

// ErrWorkspaceShareDenied means the user explicitly refused temporary external
// access to the selected workspace. It is terminal for this prompt, not a
// transient binding failure.
var ErrWorkspaceShareDenied = errors.New("islo_workspace_share_denied")

// workspaceRootForCwd canonicalizes the ACP cwd. A chat opened directly in
// the sandbox home directory is not treated as a project: binding tools to
// all of $HOME would expose unrelated files, so it stays cloud-only.
func workspaceRootForCwd(cwd string) (string, error) {
	if strings.TrimSpace(cwd) == "" {
		return "", nil
	}
	root, err := canonicalWorkspaceRoot(cwd)
	if err != nil {
		return "", fmt.Errorf("%w: %v", ErrWorkspaceBinding, err)
	}
	if root == string(filepath.Separator) {
		return "", nil
	}
	if home, err := os.UserHomeDir(); err == nil && home != "" {
		if resolved, err := filepath.EvalSymlinks(home); err == nil && root == resolved {
			return "", nil
		}
	}
	return root, nil
}

func firstEnvironment(keys ...string) string {
	for _, key := range keys {
		if value := strings.TrimSpace(os.Getenv(key)); value != "" {
			return value
		}
	}
	return ""
}

func (b *Bridge) workspaceSandboxName(m *Mapping) string {
	if m.MCPSandbox != "" {
		return m.MCPSandbox
	}
	if sandbox := firstEnvironment("YANHUO_ISLO_SANDBOX_NAME", "ISLO_SANDBOX_NAME"); sandbox != "" {
		return sandbox
	}
	// Inside an Islo sandbox the hostname is the sandbox's public SSH name.
	// CreateShare still validates it before it reaches a URL path.
	if host, err := os.Hostname(); err == nil {
		return strings.TrimSpace(host)
	}
	return ""
}

func workspaceMCPURL(base, token string) string {
	return strings.TrimRight(base, "/") + "/mcp/" + token
}

func shareReusable(m *Mapping, server *workspaceMCPServer) bool {
	return server != nil &&
		m.MCPShareURL != "" &&
		m.MCPToken == server.token &&
		m.MCPPort == server.port &&
		m.MCPShareExpiresAt > time.Now().Add(20*time.Minute).Unix()
}

// ensureWorkspaceMCP starts the workspace MCP server and publishes it through
// Islo's sandbox-share service. It runs lazily on the first prompt so model
// discovery and session restore never allocate cloud/network resources.
func (b *Bridge) ensureWorkspaceMCP(ctx context.Context, m *Mapping) (string, error) {
	if m.WorkspaceRoot == "" {
		return "", nil
	}
	if b.ShareFactory == nil {
		return "", fmt.Errorf("%w: workspace share support is not configured in this Islo bridge", ErrWorkspaceBinding)
	}
	sandbox := b.workspaceSandboxName(m)
	if sandbox == "" {
		return "", fmt.Errorf("%w: cannot determine the Islo sandbox name; update the remote connector runtime", ErrWorkspaceBinding)
	}
	if m.MCPToken == "" {
		m.MCPToken = randomWorkspaceToken()
	}
	s := b.session(m.SessionID)
	if s.workspace == nil || s.workspace.root != m.WorkspaceRoot || s.workspace.token != m.MCPToken {
		if s.workspace != nil {
			closeCtx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
			s.workspace.close(closeCtx)
			cancel()
			s.workspace = nil
		}
		preferred := m.MCPPort
		if preferred == 0 {
			preferred = preferredWorkspacePort(m.SessionID)
		}
		server, err := startWorkspaceMCP(m.WorkspaceRoot, m.MCPToken, preferred)
		if err != nil {
			return "", fmt.Errorf("%w: cannot start the workspace MCP server: %v", ErrWorkspaceBinding, err)
		}
		s.workspace = server
		if m.MCPPort != server.port {
			m.MCPPort = server.port
			m.MCPShareID, m.MCPShareURL, m.MCPShareExpiresAt = "", "", 0
		} else {
			m.MCPPort = server.port
		}
	}
	server := s.workspace
	if shareReusable(m, server) {
		return workspaceMCPURL(m.MCPShareURL, server.token), nil
	}

	if err := b.authorizeWorkspaceShare(ctx, m); err != nil {
		return "", err
	}
	share, err := b.ShareFactory.CreateShare(ctx, sandbox, server.port, workspaceMCPShareTTLSeconds)
	if err != nil {
		return "", fmt.Errorf("%w: cannot publish the workspace MCP endpoint through Islo share: %w", ErrWorkspaceBinding, err)
	}
	oldSandbox, oldShareID := m.MCPSandbox, m.MCPShareID
	m.MCPSandbox = sandbox
	m.MCPShareID = share.ID
	m.MCPShareURL = share.URL
	m.MCPShareExpiresAt = share.ExpiresAt
	if err := b.store.Save(m); err != nil {
		return "", err
	}
	if oldShareID != "" && oldShareID != share.ID {
		deleteCtx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		_ = b.ShareFactory.DeleteShare(deleteCtx, oldSandbox, oldShareID)
		cancel()
	}
	b.log.Printf("session %s workspace MCP published for %s on share %s", ShortID(m.SessionID), m.WorkspaceRoot, ShortID(share.ID))
	return workspaceMCPURL(share.URL, server.token), nil
}

func workspaceShareConsentText(root string) (string, string) {
	expires := time.Now().Add(time.Duration(workspaceMCPShareTTLSeconds) * time.Second).UTC().Format(time.RFC3339)
	title := "Workspace access: allow temporary cloud access?"
	description := "The Islo cloud agent runs outside this machine. Approval creates a temporary external Islo share for the workspace-scoped MCP endpoint of exactly this directory: " + root + ". " +
		"That endpoint can list and read files, write files, and run shell commands inside this directory only. " +
		"It is protected by a random URL token, expires after about one hour at approximately " + expires + ", and is renewed only after another approval. " +
		"The bridge tries to revoke it when this chat closes or when approval is denied; if the process is killed, automatic expiry is the final bound."
	return title, description
}

func (b *Bridge) revokeWorkspaceShare(m *Mapping) {
	if b.ShareFactory == nil || m.MCPShareID == "" {
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	_ = b.ShareFactory.DeleteShare(ctx, m.MCPSandbox, m.MCPShareID)
	cancel()
	m.MCPShareID, m.MCPShareURL, m.MCPShareExpiresAt = "", "", 0
	if err := b.store.Save(m); err != nil {
		b.log.Printf("session %s share revocation could not be saved: %v", ShortID(m.SessionID), err)
	}
}

// authorizeWorkspaceShare asks the desktop user before any new external share
// exists. Reusing a still-valid share does not ask again because that share is
// the one the user authorized; renewal is a new external exposure and does ask.
func (b *Bridge) authorizeWorkspaceShare(ctx context.Context, m *Mapping) error {
	title, description := workspaceShareConsentText(m.WorkspaceRoot)
	raw, err := b.requestClient(ctx, "session/request_permission", map[string]any{
		"sessionId":   m.SessionID,
		"title":       title,
		"description": description,
		"toolCall": map[string]any{
			"title": "Share " + m.WorkspaceRoot + " with the Islo cloud agent",
			"kind":  "other",
		},
		"options": []map[string]any{
			{"optionId": "authorize-workspace", "name": "Authorize for one hour", "kind": "allow_once"},
			{"optionId": "deny-workspace", "name": "Deny workspace access", "kind": "reject_once"},
		},
	})
	if err != nil {
		return fmt.Errorf("%w: workspace sharing approval could not be requested: %v", ErrWorkspaceBinding, err)
	}
	var response struct {
		Outcome struct {
			Outcome  string `json:"outcome"`
			OptionID string `json:"optionId"`
		} `json:"outcome"`
	}
	if err := json.Unmarshal(raw, &response); err != nil {
		return fmt.Errorf("%w: workspace sharing approval response could not be parsed", ErrWorkspaceBinding)
	}
	if response.Outcome.Outcome == "selected" && response.Outcome.OptionID == "authorize-workspace" {
		return nil
	}
	b.revokeWorkspaceShare(m)
	return fmt.Errorf("%w: temporary workspace sharing was denied for %s", ErrWorkspaceShareDenied, m.WorkspaceRoot)
}

func workspaceBindingNotice(root string) string {
	return "[Workspace binding: the MCP server named \"yanhuo-workspace\" is the user's selected directory " + root + ". " +
		"Use its workspace_* tools for every project file read, write, list, and shell command. " +
		"Your own sandbox filesystem is separate scratch space; do not use it for project files.]"
}

func (b *Bridge) checkWorkspaceCwd(m *Mapping, cwd string) error {
	if strings.TrimSpace(cwd) == "" {
		return nil
	}
	root, err := workspaceRootForCwd(cwd)
	if err != nil {
		return err
	}
	if m.WorkspaceRoot == "" {
		// Sessions created before workspace binding was deployed were cloud-only;
		// keep them that way instead of silently changing their authority.
		return nil
	}
	if root != m.WorkspaceRoot {
		return fmt.Errorf("%w: this conversation is bound to %s, not %s; start a new chat in that folder instead of risking writes in the wrong directory", ErrWorkspaceBinding, m.WorkspaceRoot, root)
	}
	return nil
}
