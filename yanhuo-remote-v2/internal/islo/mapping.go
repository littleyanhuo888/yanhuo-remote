package islo

import (
	"crypto/rand"
	"crypto/sha1"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
)

// Mapping ties one ACP session to its remote Islo conversation. It is written
// before any request that could change remote state, so a crash between
// "sent" and "saved" can never resend under a fresh idempotency key.
type Mapping struct {
	SessionID string `json:"sessionId"`
	Factory   string `json:"factory"`
	Harness   string `json:"harness"`
	Model     string `json:"model"`
	Tokens    *int64 `json:"reportedTokens,omitempty"`
	// ModelProvider and Effort are optional; empty is sent as null/omitted.
	ModelProvider string `json:"modelProvider,omitempty"`
	Effort        string `json:"effort,omitempty"`
	// RunID is the remote line_run_id. Empty until the first prompt creates
	// the conversation.
	RunID string `json:"runId,omitempty"`
	// CreateKey is the idempotency key of the create call.
	CreateKey string `json:"createKey"`
	// NextSeq is the sequence number the next turn takes.
	NextSeq int `json:"nextSeq"`
	// InflightSeq is non-zero while a turn may still be running remotely:
	// set before the message is sent, cleared once the conversation shows
	// the manager idle. It survives a restart and gates the next turn.
	InflightSeq int `json:"inflightSeq,omitempty"`
	// InflightUserItem is the conversation item id of the inflight turn's
	// own message: everything that answers it follows that item.
	InflightUserItem string `json:"inflightUserItem,omitempty"`
	// UsageSeq is the highest cloud transcript sequence already attributed
	// to a completed ACP turn. Token events after it belong to the next turn.
	UsageSeq int64 `json:"usageSeq,omitempty"`

	// WorkspaceRoot is the canonical directory the user opened. Empty means
	// the chat has no project directory (for example a home-directory scratch
	// chat) and must remain a cloud-only conversation.
	WorkspaceRoot string `json:"workspaceRoot,omitempty"`
	// MCP* restores the loopback MCP endpoint and its public Islo share after
	// a bridge restart. The URL carries a random path token; the mapping file
	// itself is private to the user (0600).
	MCPSandbox        string `json:"mcpSandbox,omitempty"`
	MCPPort           int    `json:"mcpPort,omitempty"`
	MCPToken          string `json:"mcpToken,omitempty"`
	MCPShareID        string `json:"mcpShareId,omitempty"`
	MCPShareURL       string `json:"mcpShareUrl,omitempty"`
	MCPShareExpiresAt int64  `json:"mcpShareExpiresAt,omitempty"`
}

var ErrMappingNotFound = errors.New("islo_session_lost: 本机没有这个 Islo 会话与远端对话的对应记录")

var sessionIDRe = regexp.MustCompile(`^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$`)

// MappingStore persists mappings as one JSON file per session. With an empty
// dir it keeps them in memory only, which is enough for a single run but
// cannot restore a session after a restart.
type MappingStore struct {
	dir  string
	mem  map[string]*Mapping
	lock chan struct{}
}

func NewMappingStore(dir string) *MappingStore {
	return &MappingStore{dir: dir, mem: map[string]*Mapping{}, lock: make(chan struct{}, 1)}
}

func (s *MappingStore) path(sessionID string) string {
	return filepath.Join(s.dir, sessionID+".json")
}

func (s *MappingStore) Load(sessionID string) (*Mapping, error) {
	if !sessionIDRe.MatchString(sessionID) {
		return nil, fmt.Errorf("%w (会话 ID 无效)", ErrMappingNotFound)
	}
	s.lock <- struct{}{}
	defer func() { <-s.lock }()
	if s.dir == "" {
		m, ok := s.mem[sessionID]
		if !ok {
			return nil, ErrMappingNotFound
		}
		copy := *m
		return &copy, nil
	}
	b, err := os.ReadFile(s.path(sessionID))
	if err != nil {
		if os.IsNotExist(err) {
			return nil, ErrMappingNotFound
		}
		return nil, fmt.Errorf("islo_state_error: 无法读取会话记录: %v", err)
	}
	var m Mapping
	if err := json.Unmarshal(b, &m); err != nil || m.SessionID != sessionID {
		return nil, fmt.Errorf("islo_state_error: 会话记录 %s 已损坏", ShortID(sessionID))
	}
	return &m, nil
}

// Save atomically replaces the mapping file.
func (s *MappingStore) Save(m *Mapping) error {
	s.lock <- struct{}{}
	defer func() { <-s.lock }()
	if s.dir == "" {
		stored := *m
		s.mem[m.SessionID] = &stored
		return nil
	}
	if err := os.MkdirAll(s.dir, 0o700); err != nil {
		return fmt.Errorf("islo_state_error: %v", err)
	}
	b, err := json.MarshalIndent(m, "", "  ")
	if err != nil {
		return err
	}
	path := s.path(m.SessionID)
	tmp := path + ".tmp"
	if err := os.WriteFile(tmp, b, 0o600); err != nil {
		return fmt.Errorf("islo_state_error: %v", err)
	}
	if err := os.Rename(tmp, path); err != nil {
		return fmt.Errorf("islo_state_error: %v", err)
	}
	return nil
}

// NewSessionID returns a random RFC 4122 version 4 UUID.
func NewSessionID() string {
	var b [16]byte
	if _, err := rand.Read(b[:]); err != nil {
		panic("islo: crypto/rand unavailable: " + err.Error())
	}
	b[6] = b[6]&0x0f | 0x40
	b[8] = b[8]&0x3f | 0x80
	return formatUUID(b)
}

// StableKey derives the idempotency key of one logical request from the
// session and a name. It is deterministic, so a retry after a crash —
// before or after the mapping was saved — presents the same key.
func StableKey(sessionID, name string) string {
	sum := sha1.Sum([]byte("yanhuo-islo-acp:" + sessionID + "/" + name))
	var b [16]byte
	copy(b[:], sum[:16])
	b[6] = b[6]&0x0f | 0x50
	b[8] = b[8]&0x3f | 0x80
	return formatUUID(b)
}

func formatUUID(b [16]byte) string {
	h := hex.EncodeToString(b[:])
	return h[0:8] + "-" + h[8:12] + "-" + h[12:16] + "-" + h[16:20] + "-" + h[20:32]
}

// ShortID abbreviates an id for logs: enough to correlate, not to replay.
func ShortID(id string) string {
	if len(id) > 8 {
		return id[:8]
	}
	return id
}
