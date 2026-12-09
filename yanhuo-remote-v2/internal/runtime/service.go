package runtime

import (
	"context"
	"crypto/subtle"
	"encoding/json"
	"net"
	"net/http"
	"net/url"
	goruntime "runtime"
	"strings"
	"sync"
	"time"

	"yanhuo-remote-v2/internal/drivers/acp"
	"yanhuo-remote-v2/internal/protocol"
	"yanhuo-remote-v2/internal/store"
	"yanhuo-remote-v2/internal/supervisor"
)

type ServiceOptions struct {
	BlobDir     string
	Factory     acp.CommandFactory
	AgentLister AgentLister
}

type Service struct {
	store       *store.Store
	name        string
	credMu      sync.RWMutex
	credentials *protocol.HostCredentials
	startedAt   time.Time
	rt          *Runtime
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
	service := &Service{store: st, name: name, startedAt: time.Now()}
	service.rt = NewRuntime(st, RuntimeOptions{BlobDir: opts.BlobDir, Factory: opts.Factory, AgentLister: opts.AgentLister})
	return service
}

func (s *Service) Shutdown() {
	if s.rt != nil {
		s.rt.Shutdown()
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
	for _, candidate := range []string{"bad_params", "agent_not_installed", "spawn_failed", "session_not_found", "session_not_running", "turn_in_progress", "approval_not_found", "timeout"} {
		if strings.HasPrefix(msg, candidate) {
			code = candidate
			msg = strings.TrimSpace(strings.TrimPrefix(strings.TrimSpace(strings.TrimPrefix(msg, candidate)), ":"))
			if msg == "" {
				msg = candidate
			}
			break
		}
	}
	return &protocol.RPCError{Code: code, Message: msg}
}

func (s *Service) dedupe(ctx context.Context, commandID, sessionID string, fn func() (any, error)) (any, *protocol.RPCError) {
	if commandID == "" {
		result, err := fn()
		return result, runtimeError(err)
	}
	s.rt.dedupeMu.Lock()
	defer s.rt.dedupeMu.Unlock()
	if cached, ok, err := s.store.LookupCommand(ctx, commandID); err == nil && ok {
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
		_ = s.store.RememberCommand(ctx, commandID, sessionID, string(encoded))
	}
	return result, nil
}

func (s *Service) dispatch(ctx context.Context, method string, params json.RawMessage) (any, *protocol.RPCError) {
	switch method {
	case "host.info":
		info := protocol.HostInfo{
			Version:   "0.1.0-m0",
			Name:      s.name,
			StartedAt: s.startedAt,
			OS:        goruntime.GOOS,
			Arch:      goruntime.GOARCH,
		}
		if creds := s.Credentials(); creds != nil {
			info.HostID = creds.HostID
		}
		return info, nil
	case "agents.list":
		return supervisor.ScanAgents(ctx), nil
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
			return s.rt.Spawn(ctx, sess)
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
		var in struct {
			CommandID string `json:"commandId"`
			SessionID string `json:"sessionId"`
			RequestID any    `json:"requestId"`
			OptionID  string `json:"optionId"`
		}
		if err := json.Unmarshal(params, &in); err != nil || in.SessionID == "" {
			return nil, &protocol.RPCError{Code: "bad_params", Message: "sessionId is required"}
		}
		return s.dedupe(ctx, in.CommandID, in.SessionID, func() (any, error) {
			if err := s.rt.RespondApproval(ctx, in.SessionID, in.RequestID, in.OptionID); err != nil {
				return nil, err
			}
			return map[string]bool{"ok": true}, nil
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
		default:
			writeJSON(w, http.StatusNotFound, map[string]string{"error": "not found"})
			return
		}
		resp := s.HandleRPC(r.Context(), protocol.RPCRequest{ID: "local", Kind: protocol.StreamKindRPC, Method: method})
		if resp.Error != nil {
			writeJSON(w, http.StatusInternalServerError, resp.Error)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write(resp.Result)
	}))
	return mux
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
