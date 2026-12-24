package runtime

import (
	"bytes"
	"context"
	"crypto/subtle"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	goruntime "runtime"
	"strings"
	"sync"
	"time"

	"yanhuo-remote-v2/internal/drivers/acp"
	"yanhuo-remote-v2/internal/protocol"
	"yanhuo-remote-v2/internal/providers"
	"yanhuo-remote-v2/internal/store"
)

type ServiceOptions struct {
	BlobDir     string
	Factory     acp.CommandFactory
	AgentLister AgentLister
	Providers   *providers.Manager
	MCPServers  []any
	MCPBridge   *MCPBridgeOptions
	NotifyOps   *NotifyOps
}

type Service struct {
	store       *store.Store
	name        string
	credMu      sync.RWMutex
	credentials *protocol.HostCredentials
	startedAt   time.Time
	rt          *Runtime
	notifyOps   *NotifyOps
}

func NewService(st *store.Store, name string) *Service {
	if name == "" {
		name = "yanhuo-host"
	}
	return NewServiceWithOptions(st, name, ServiceOptions{})
}

func NewServiceWithOptions(st *store.Store, name string, opts ServiceOptions) *Service {
	if name == "" {
		name = "yanhuo-host"
	}
	service := &Service{store: st, name: name, startedAt: time.Now(), notifyOps: opts.NotifyOps}
	service.rt = NewRuntime(st, RuntimeOptions{BlobDir: opts.BlobDir, Factory: opts.Factory, AgentLister: opts.AgentLister, Providers: opts.Providers, MCPServers: opts.MCPServers, MCPBridge: opts.MCPBridge})
	return service
}

func (s *Service) Shutdown() {
	if s.rt != nil {
		s.rt.Shutdown()
	}
	if s.notifyOps != nil {
		s.notifyOps.Close()
	}
}

func (s *Service) SetCredentials(creds *protocol.HostCredentials) {
	s.credMu.Lock()
	s.credentials = creds
	s.credMu.Unlock()
}

func (s *Service) Credentials() *protocol.HostCredentials {
	s.credMu.RLock()
	defer s.credMu.RUnlock()
	return s.credentials
}

func (s *Service) HandleRPC(ctx context.Context, req protocol.RPCRequest) protocol.RPCResponse {
	result, rpcErr := s.dispatch(ctx, req.Method, req.Params)
	resp := protocol.RPCResponse{ID: req.ID, Error: rpcErr}
	if rpcErr == nil {
		b, err := json.Marshal(result)
		if err != nil {
			rpcErr = &protocol.RPCError{Code: "marshal_error", Message: err.Error()}
			resp.Error = rpcErr
		} else {
			resp.Result = b
		}
	}
	return resp
}

func runtimeError(err error) *protocol.RPCError {
	if err == nil {
		return nil
	}
	msg := err.Error()
	code := "agent_error"
	if errors.Is(err, context.DeadlineExceeded) {
		code = "timeout"
		msg = "operation timed out"
	} else {
		for _, candidate := range []string{
			"bad_params",
			"agent_not_installed",
			"spawn_failed",
			"session_not_found",
			"session_not_running",
			"turn_in_progress",
			"approval_not_found",
			"timeout",
			"subagent_unavailable",
			"subagent_role_not_found",
			"subagent_not_running",
			"turn_already_running",
			"workspace_not_repo",
			"workspace_not_found",
			"fs_error",
			"git_error",
			"git_not_available",
			"git_spawn_failed",
			"store_error",
			"journal_event_not_found",
			"journal_blob_not_found",
			"journal_blob_too_large",
			"journal_blob_unavailable",
			"journal_blob_unsafe",
			"notify_unavailable",
			"notify_save_failed",
			"notify_error",
			"agent_error",
		} {
			if strings.HasPrefix(msg, candidate) {
				code = candidate
				msg = strings.TrimSpace(strings.TrimPrefix(strings.TrimSpace(strings.TrimPrefix(msg, candidate)), ":"))
				if msg == "" {
					msg = candidate
				}
				break
			}
		}
	}
	return &protocol.RPCError{Code: code, Message: msg}
}

func (s *Service) dedupe(ctx context.Context, commandID, sessionID string, fn func() (any, error)) (any, *protocol.RPCError) {
	if commandID == "" {
		result, err := fn()
		return result, runtimeError(err)
	}
	for {
		s.rt.dedupeMu.Lock()
		pending := s.rt.dedupeInFlight[commandID]
		if pending == nil {
			if s.rt.dedupeInFlight == nil {
				s.rt.dedupeInFlight = make(map[string]chan struct{})
			}
			s.rt.dedupeInFlight[commandID] = make(chan struct{})
			s.rt.dedupeMu.Unlock()
			break
		}
		s.rt.dedupeMu.Unlock()
		select {
		case <-pending:
		case <-ctx.Done():
			return nil, runtimeError(ctx.Err())
		}
	}
	defer func() {
		s.rt.dedupeMu.Lock()
		close(s.rt.dedupeInFlight[commandID])
		delete(s.rt.dedupeInFlight, commandID)
		s.rt.dedupeMu.Unlock()
	}()
	if cached, ok, err := s.store.LookupCommand(ctx, commandID, sessionID); err != nil {
		return nil, runtimeError(err)
	} else if ok {
		var result any
		if json.Unmarshal([]byte(cached), &result) == nil {
			return result, nil
		}
	}
	result, err := fn()
	if err != nil {
		return nil, runtimeError(err)
	}
	if encoded, marshalErr := json.Marshal(result); marshalErr == nil {
		persistCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
		defer cancel()
		_ = s.store.RememberCommand(persistCtx, commandID, sessionID, string(encoded))
	}
	return result, nil
}

// decodeJSONScalarUseNumber decodes exactly one JSON value while preserving
// numbers as json.Number. Approval request ids are correlation tokens, not
// floating-point quantities: converting them through float64 can corrupt large
// integer ids before they ever reach the agent bridge.
func decodeJSONScalarUseNumber(raw json.RawMessage) (any, error) {
	decoder := json.NewDecoder(bytes.NewReader(raw))
	decoder.UseNumber()
	var value any
	if err := decoder.Decode(&value); err != nil {
		return nil, err
	}
	var trailing any
	if err := decoder.Decode(&trailing); err != io.EOF {
		if err == nil {
			return nil, errors.New("multiple JSON values")
		}
		return nil, err
	}
	switch value.(type) {
	case string, json.Number:
		return value, nil
	default:
		return nil, errors.New("value must be a JSON string or number")
	}
}

func decodeLegacyApprovalRequestID(raw json.RawMessage) (any, error) {
	value, err := decodeJSONScalarUseNumber(raw)
	if err != nil {
		return nil, errors.New("bad_params: requestId must be a JSON string or number")
	}
	return value, nil
}

// decodeOpaqueApprovalID implements the dual approvalId contract. ACP hosts
// expose approvalId as the canonical JSON encoding of the raw request id, so
// such values are decoded back to string/json.Number before entering the legacy
// runtime path. Subagent approval ids are plain opaque strings (for example
// "subagent-..."); those are deliberately passed through unchanged.
func decodeOpaqueApprovalID(approvalID string) any {
	raw := json.RawMessage(approvalID)
	value, err := decodeJSONScalarUseNumber(raw)
	if err == nil && mobileCanonicalJSON(raw) == approvalID {
		return value
	}
	return approvalID
}

func validateApprovalIdentifierPresence(approvalID string, requestID json.RawMessage) error {
	hasApprovalID := approvalID != ""
	hasRequestID := len(requestID) > 0
	if hasApprovalID == hasRequestID {
		return errors.New("bad_params: exactly one of approvalId or requestId is required")
	}
	return nil
}

func (s *Service) dispatch(ctx context.Context, method string, params json.RawMessage) (any, *protocol.RPCError) {
	if result, handled, rpcErr := s.dispatchSubagentRPC(ctx, method, params); handled {
		return result, rpcErr
	}
	switch method {
	case "host.info":
		info := protocol.HostInfo{
			Version:   "0.2.0",
			Name:      s.name,
			StartedAt: s.startedAt,
			OS:        goruntime.GOOS,
			Arch:      goruntime.GOARCH,
		}
		if home, err := os.UserHomeDir(); err == nil {
			info.DefaultCwd = home
		}
		if creds := s.Credentials(); creds != nil {
			info.HostID = creds.HostID
		}
		return info, nil
	case "agents.list":
		return s.rt.agentLister(ctx), nil
	case "sessions.list":
		sessions, err := s.store.ListSessions(ctx, store.ListSessionsFilter{Limit: 200})
		if err != nil {
			return nil, &protocol.RPCError{Code: "store_error", Message: err.Error()}
		}
		return sessions, nil
	case "sessions.create":
		var in store.CreateSessionInput
		if err := json.Unmarshal(params, &in); err != nil {
			return nil, &protocol.RPCError{Code: "bad_params", Message: err.Error()}
		}
		var meta struct {
			CommandID string `json:"commandId"`
		}
		_ = json.Unmarshal(params, &meta)
		return s.dedupe(ctx, meta.CommandID, "", func() (any, error) {
			cwd, err := validateCwd(in.Cwd)
			if err != nil {
				return nil, err
			}
			workspaceID, err := s.store.EnsureWorkspace(ctx, cwd)
			if err != nil {
				return nil, err
			}
			in.WorkspaceID = workspaceID
			in.Cwd = cwd
			sess, err := s.store.CreateSession(ctx, in)
			if err != nil {
				return nil, err
			}
			sess.Cwd = cwd
			return sess, nil
		})
	case "sessions.get":
		var in struct {
			SessionID string `json:"sessionId"`
		}
		if err := json.Unmarshal(params, &in); err != nil || in.SessionID == "" {
			return nil, &protocol.RPCError{Code: "bad_params", Message: "sessionId is required"}
		}
		sess, err := s.store.GetSession(ctx, in.SessionID)
		if err != nil {
			return nil, &protocol.RPCError{Code: "store_error", Message: err.Error()}
		}
		return sess, nil
	case "journal.append":
		var in store.AppendEventInput
		if err := json.Unmarshal(params, &in); err != nil {
			return nil, &protocol.RPCError{Code: "bad_params", Message: err.Error()}
		}
		ev, err := s.store.AppendJournalEvent(ctx, in)
		if err != nil {
			return nil, &protocol.RPCError{Code: "store_error", Message: err.Error()}
		}
		return ev, nil
	case "journal.since":
		var in struct {
			SessionID string `json:"sessionId"`
			SinceSeq  int64  `json:"sinceSeq"`
			Limit     int    `json:"limit"`
		}
		if err := json.Unmarshal(params, &in); err != nil || in.SessionID == "" {
			return nil, &protocol.RPCError{Code: "bad_params", Message: "sessionId is required"}
		}
		events, err := s.store.JournalSince(ctx, in.SessionID, in.SinceSeq, in.Limit)
		if err != nil {
			return nil, &protocol.RPCError{Code: "store_error", Message: err.Error()}
		}
		return events, nil
	case string(protocol.RPCMethodSessionsDebug):
		var in protocol.SessionsDebugParams
		if err := json.Unmarshal(params, &in); err != nil {
			return nil, &protocol.RPCError{Code: "bad_params", Message: err.Error()}
		}
		result, err := s.rt.DebugSession(ctx, in)
		return result, runtimeError(err)
	case string(protocol.RPCMethodSessionsKill):
		var in protocol.SessionsKillParams
		if err := json.Unmarshal(params, &in); err != nil {
			return nil, &protocol.RPCError{Code: "bad_params", Message: err.Error()}
		}
		return s.dedupe(ctx, in.CommandID, in.SessionID, func() (any, error) {
			return s.rt.KillSession(ctx, in)
		})
	case string(protocol.RPCMethodSessionsUpdate):
		var in protocol.SessionsUpdateParams
		if err := json.Unmarshal(params, &in); err != nil {
			return nil, &protocol.RPCError{Code: "bad_params", Message: err.Error()}
		}
		return s.dedupe(ctx, in.CommandID, in.SessionID, func() (any, error) {
			return s.rt.UpdateSession(ctx, in)
		})
	case string(protocol.RPCMethodSessionsDelete):
		var in protocol.SessionsDeleteParams
		if err := json.Unmarshal(params, &in); err != nil {
			return nil, &protocol.RPCError{Code: "bad_params", Message: err.Error()}
		}
		// Delete removes the session row itself. The dedupe record must
		// therefore use the empty session scope so a weak-network replay can
		// still return the original successful deletion response.
		return s.dedupe(ctx, in.CommandID, "", func() (any, error) {
			return s.rt.DeleteSession(ctx, in)
		})
	case string(protocol.RPCMethodApprovalsCancel):
		var in protocol.ApprovalsCancelParams
		if err := json.Unmarshal(params, &in); err != nil {
			return nil, &protocol.RPCError{Code: "bad_params", Message: err.Error()}
		}
		if err := validateApprovalIdentifierPresence(in.ApprovalID, in.RequestID); err != nil {
			return nil, runtimeError(err)
		}
		if len(in.RequestID) > 0 {
			if _, err := decodeLegacyApprovalRequestID(in.RequestID); err != nil {
				return nil, runtimeError(err)
			}
		}
		return s.dedupe(ctx, in.CommandID, in.SessionID, func() (any, error) {
			return s.rt.CancelApproval(ctx, in)
		})
	case string(protocol.RPCMethodJournalBefore):
		var in protocol.JournalBeforeParams
		if err := json.Unmarshal(params, &in); err != nil {
			return nil, &protocol.RPCError{Code: "bad_params", Message: err.Error()}
		}
		result, err := s.rt.JournalBefore(ctx, in)
		return result, runtimeError(err)
	case string(protocol.RPCMethodJournalBlob):
		var in protocol.JournalBlobParams
		if err := json.Unmarshal(params, &in); err != nil {
			return nil, &protocol.RPCError{Code: "bad_params", Message: err.Error()}
		}
		result, err := s.rt.JournalBlob(ctx, in)
		return result, runtimeError(err)
	case string(protocol.RPCMethodWorkspacesList):
		var in protocol.WorkspacesListParams
		if err := json.Unmarshal(params, &in); err != nil {
			return nil, &protocol.RPCError{Code: "bad_params", Message: err.Error()}
		}
		result, err := s.rt.ListWorkspaces(ctx, in)
		return result, runtimeError(err)
	case string(protocol.RPCMethodFSList):
		var in protocol.FSListParams
		if err := json.Unmarshal(params, &in); err != nil {
			return nil, &protocol.RPCError{Code: "bad_params", Message: err.Error()}
		}
		result, err := s.rt.ListDirectory(ctx, in)
		return result, runtimeError(err)
	case string(protocol.RPCMethodWorkspaceGitStatus):
		var in protocol.WorkspaceGitStatusParams
		if err := json.Unmarshal(params, &in); err != nil {
			return nil, &protocol.RPCError{Code: "bad_params", Message: err.Error()}
		}
		result, err := s.rt.GitStatus(ctx, in)
		return result, runtimeError(err)
	case string(protocol.RPCMethodWorkspaceGitDiff):
		var in protocol.WorkspaceGitDiffParams
		if err := json.Unmarshal(params, &in); err != nil {
			return nil, &protocol.RPCError{Code: "bad_params", Message: err.Error()}
		}
		result, err := s.rt.GitDiff(ctx, in)
		return result, runtimeError(err)
	case string(protocol.RPCMethodStatsUsage):
		var in protocol.StatsUsageParams
		if err := json.Unmarshal(params, &in); err != nil {
			return nil, &protocol.RPCError{Code: "bad_params", Message: err.Error()}
		}
		result, err := s.rt.UsageStats(ctx, in)
		return result, runtimeError(err)
	case string(protocol.RPCMethodNotifyConfigGet):
		if s.notifyOps == nil || s.notifyOps.Notifier() == nil {
			return nil, &protocol.RPCError{Code: "notify_unavailable", Message: "notification runtime is unavailable"}
		}
		result, err := s.notifyOps.GetRPC(ctx, params)
		return result, runtimeError(err)
	case string(protocol.RPCMethodNotifyConfigSave):
		if s.notifyOps == nil || s.notifyOps.Notifier() == nil {
			return nil, &protocol.RPCError{Code: "notify_unavailable", Message: "notification runtime is unavailable"}
		}
		return s.dedupe(ctx, NotifyRPCCommandID(params), "", func() (any, error) {
			return s.notifyOps.SaveRPC(ctx, params)
		})
	case string(protocol.RPCMethodNotifyTest):
		if s.notifyOps == nil || s.notifyOps.Notifier() == nil {
			return nil, &protocol.RPCError{Code: "notify_unavailable", Message: "notification runtime is unavailable"}
		}
		return s.dedupe(ctx, NotifyRPCCommandID(params), "", func() (any, error) {
			return s.notifyOps.TestRPC(ctx, params)
		})
	case "turns.start":
		var in store.StartTurnInput
		if err := json.Unmarshal(params, &in); err != nil {
			return nil, &protocol.RPCError{Code: "bad_params", Message: err.Error()}
		}
		turn, err := s.store.StartTurn(ctx, in)
		if err != nil {
			return nil, &protocol.RPCError{Code: "store_error", Message: err.Error()}
		}
		return turn, nil
	case "turns.finish":
		var in struct {
			TurnID string                `json:"turnId"`
			Finish store.FinishTurnInput `json:"finish"`
		}
		if err := json.Unmarshal(params, &in); err != nil || in.TurnID == "" {
			return nil, &protocol.RPCError{Code: "bad_params", Message: "turnId is required"}
		}
		if err := s.store.FinishTurn(ctx, in.TurnID, in.Finish); err != nil {
			return nil, &protocol.RPCError{Code: "store_error", Message: err.Error()}
		}
		return map[string]bool{"ok": true}, nil
	case "sessions.spawn":
		var in struct {
			CommandID string `json:"commandId"`
			AgentID   string `json:"agentId"`
			Cwd       string `json:"cwd"`
			Title     string `json:"title"`
			Model     string `json:"model"`
			Mode      string `json:"mode"`
			Effort    string `json:"effort"`
		}
		if err := json.Unmarshal(params, &in); err != nil || in.AgentID == "" {
			return nil, &protocol.RPCError{Code: "bad_params", Message: "agentId is required"}
		}
		return s.dedupe(ctx, in.CommandID, "", func() (any, error) {
			// Validate the agent can actually launch before writing anything,
			// so a missing CLI/bridge never persists a ghost session row.
			if _, err := s.rt.findAgent(ctx, in.AgentID); err != nil {
				return nil, err
			}
			cwd, err := validateCwd(in.Cwd)
			if err != nil {
				return nil, err
			}
			workspaceID, err := s.store.EnsureWorkspace(ctx, cwd)
			if err != nil {
				return nil, err
			}
			sess, err := s.store.CreateSession(ctx, store.CreateSessionInput{WorkspaceID: workspaceID, ProfileID: in.AgentID, Title: in.Title, ActiveModel: in.Model, ActiveMode: in.Mode, ActiveEffort: in.Effort})
			if err != nil {
				return nil, err
			}
			result, err := s.rt.Spawn(ctx, sess)
			if err != nil {
				// The process or handshake failed: roll back the empty session
				// so sessions.list never shows a zombie active row.
				_ = s.store.DeleteSession(context.WithoutCancel(ctx), sess.ID)
				return nil, err
			}
			return result, nil
		})
	case "sessions.prompt":
		var in promptParams
		if err := json.Unmarshal(params, &in); err != nil {
			return nil, &protocol.RPCError{Code: "bad_params", Message: err.Error()}
		}
		return s.dedupe(ctx, in.CommandID, in.SessionID, func() (any, error) { return s.rt.Prompt(ctx, in) })
	case "turns.cancel":
		var in struct {
			CommandID string `json:"commandId"`
			SessionID string `json:"sessionId"`
		}
		if err := json.Unmarshal(params, &in); err != nil || in.SessionID == "" {
			return nil, &protocol.RPCError{Code: "bad_params", Message: "sessionId is required"}
		}
		return s.dedupe(ctx, in.CommandID, in.SessionID, func() (any, error) { return s.rt.CancelTurn(ctx, in.SessionID) })
	case "approvals.respond":
		var in protocol.ApprovalsRespondParams
		if err := json.Unmarshal(params, &in); err != nil || in.SessionID == "" {
			return nil, &protocol.RPCError{Code: "bad_params", Message: "sessionId is required"}
		}
		if err := validateApprovalIdentifierPresence(in.ApprovalID, in.RequestID); err != nil {
			return nil, runtimeError(err)
		}
		var requestID any
		if in.ApprovalID != "" {
			requestID = decodeOpaqueApprovalID(in.ApprovalID)
		} else {
			decoded, err := decodeLegacyApprovalRequestID(in.RequestID)
			if err != nil {
				return nil, runtimeError(err)
			}
			requestID = decoded
		}
		return s.dedupe(ctx, in.CommandID, in.SessionID, func() (any, error) {
			if err := s.rt.RespondApproval(ctx, in.SessionID, requestID, in.OptionID); err != nil {
				return nil, err
			}
			return protocol.ApprovalsRespondResult{OK: true}, nil
		})
	case "sessions.mode":
		var in struct {
			CommandID string `json:"commandId"`
			SessionID string `json:"sessionId"`
			ModeID    string `json:"modeId"`
		}
		if err := json.Unmarshal(params, &in); err != nil || in.SessionID == "" || in.ModeID == "" {
			return nil, &protocol.RPCError{Code: "bad_params", Message: "sessionId and modeId are required"}
		}
		return s.dedupe(ctx, in.CommandID, in.SessionID, func() (any, error) {
			if err := s.rt.SetMode(ctx, in.SessionID, in.ModeID); err != nil {
				return nil, err
			}
			return map[string]bool{"ok": true}, nil
		})
	case "sessions.config":
		var in struct {
			CommandID string `json:"commandId"`
			SessionID string `json:"sessionId"`
			OptionID  string `json:"optionId"`
			ConfigID  string `json:"configId"`
			ValueID   any    `json:"valueId"`
			Value     any    `json:"value"`
		}
		if err := json.Unmarshal(params, &in); err != nil || in.SessionID == "" {
			return nil, &protocol.RPCError{Code: "bad_params", Message: "sessionId is required"}
		}
		optionID := in.OptionID
		if optionID == "" {
			optionID = in.ConfigID
		}
		value := in.ValueID
		if value == nil {
			value = in.Value
		}
		return s.dedupe(ctx, in.CommandID, in.SessionID, func() (any, error) {
			if err := s.rt.SetConfig(ctx, in.SessionID, optionID, value); err != nil {
				return nil, err
			}
			return map[string]bool{"ok": true}, nil
		})
	case "sessions.load":
		var in struct {
			CommandID string `json:"commandId"`
			SessionID string `json:"sessionId"`
		}
		if err := json.Unmarshal(params, &in); err != nil || in.SessionID == "" {
			return nil, &protocol.RPCError{Code: "bad_params", Message: "sessionId is required"}
		}
		return s.dedupe(ctx, in.CommandID, in.SessionID, func() (any, error) {
			sess, err := s.store.GetSession(ctx, in.SessionID)
			if err != nil {
				return nil, err
			}
			if _, err := s.rt.ensureProcess(ctx, sess); err != nil {
				return nil, err
			}
			fresh, _ := s.store.GetSession(ctx, in.SessionID)
			return map[string]any{"ok": true, "nativeSessionId": fresh.NativeSessionID}, nil
		})
	default:
		return nil, &protocol.RPCError{Code: "method_not_found", Message: "unknown method: " + method}
	}
}

func (s *Service) LocalHandler(localToken string) http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("/healthz", func(w http.ResponseWriter, r *http.Request) {
		writeJSON(w, http.StatusOK, map[string]any{"ok": true, "service": "yanhuo-hostd"})
	})
	mux.HandleFunc("POST /api/mcp/rpc", s.handleSubagentMCP)
	mux.Handle("/api/", http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !trustedLocalOrigin(r) {
			writeJSON(w, http.StatusForbidden, map[string]string{"error": "cross-origin browser access is not allowed"})
			return
		}
		if !authorized(r, localToken) {
			writeJSON(w, http.StatusUnauthorized, map[string]string{"error": "missing or invalid local bearer token"})
			return
		}
		var method string
		switch r.URL.Path {
		case "/api/host":
			method = "host.info"
		case "/api/agents":
			method = "agents.list"
		case "/api/sessions":
			method = "sessions.list"
		case "/api/providers":
			method = "providers.list"
		case "/api/subagents/roles":
			method = "subagents.roles.list"
		case "/api/subagents/run":
			method = "subagents.run"
		case "/api/subagents/read":
			method = "subagents.read"
		case "/api/subagents/list":
			method = "subagents.list"
		case "/api/rpc":
			if r.Method != http.MethodPost {
				writeJSON(w, http.StatusMethodNotAllowed, map[string]string{"error": "POST required"})
				return
			}
			var rpcIn struct {
				Method string          `json:"method"`
				Params json.RawMessage `json:"params"`
			}
			if err := json.NewDecoder(r.Body).Decode(&rpcIn); err != nil || rpcIn.Method == "" {
				writeJSON(w, http.StatusBadRequest, map[string]string{"error": "method is required"})
				return
			}
			resp := s.HandleRPC(r.Context(), protocol.RPCRequest{ID: "local", Kind: protocol.StreamKindRPC, Method: rpcIn.Method, Params: rpcIn.Params})
			if resp.Error != nil {
				writeJSON(w, httpStatusForRPCError(resp.Error), resp.Error)
				return
			}
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write(resp.Result)
			return
		default:
			writeJSON(w, http.StatusNotFound, map[string]string{"error": "not found"})
			return
		}
		var params json.RawMessage
		if r.Method == http.MethodPost || r.Method == http.MethodPut || r.Method == http.MethodDelete {
			params = json.RawMessage(`{}`)
			_ = json.NewDecoder(r.Body).Decode(&params)
		}
		resp := s.HandleRPC(r.Context(), protocol.RPCRequest{ID: "local", Kind: protocol.StreamKindRPC, Method: method, Params: params})
		if resp.Error != nil {
			writeJSON(w, httpStatusForRPCError(resp.Error), resp.Error)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write(resp.Result)
	}))
	return mux
}

// httpStatusForRPCError maps protocol error codes onto honest HTTP statuses
// for the local loopback API, so clients can tell a bad request from a
// missing session or a conflicting in-flight turn.
func httpStatusForRPCError(err *protocol.RPCError) int {
	if err == nil {
		return http.StatusOK
	}
	switch err.Code {
	case "bad_params", "bad_request", "marshal_error":
		return http.StatusBadRequest
	case "method_not_found", "session_not_found", "approval_not_found", "subagent_role_not_found":
		return http.StatusNotFound
	case "turn_in_progress", "turn_already_running":
		return http.StatusConflict
	case "subagent_unavailable", "session_not_running", "subagent_not_running":
		return http.StatusConflict
	default:
		return http.StatusInternalServerError
	}
}

func constantTimeTokenEqual(a, b string) bool {
	return subtle.ConstantTimeCompare([]byte(a), []byte(b)) == 1
}

func authorized(r *http.Request, token string) bool {
	if token == "" {
		return false
	}
	if constantTimeTokenEqual(r.Header.Get("X-Yanhuo-Token"), token) {
		return true
	}
	const prefix = "Bearer "
	auth := r.Header.Get("Authorization")
	return len(auth) > len(prefix) && auth[:len(prefix)] == prefix && constantTimeTokenEqual(auth[len(prefix):], token)
}

func trustedLocalOrigin(r *http.Request) bool {
	origin := r.Header.Get("Origin")
	if origin == "" {
		return true
	}
	u, err := url.Parse(origin)
	if err != nil {
		return false
	}
	host := u.Hostname()
	if host == "localhost" {
		return true
	}
	ip := net.ParseIP(host)
	return ip != nil && ip.IsLoopback()
}

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}
