package runtime

import (
	"context"
	"encoding/json"
	"net/http"
	goruntime "runtime"
	"time"

	"yanhuo-remote-v2/internal/protocol"
	"yanhuo-remote-v2/internal/store"
	"yanhuo-remote-v2/internal/supervisor"
)

type Service struct {
	store       *store.Store
	name        string
	credentials *protocol.HostCredentials
	startedAt   time.Time
}

func NewService(st *store.Store, name string) *Service {
	if name == "" {
		name = "yanhuo-host"
	}
	return &Service{store: st, name: name, startedAt: time.Now()}
}

func (s *Service) SetCredentials(creds *protocol.HostCredentials) {
	s.credentials = creds
}

func (s *Service) Credentials() *protocol.HostCredentials {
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
		if s.credentials != nil {
			info.HostID = s.credentials.HostID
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
		sess, err := s.store.CreateSession(ctx, in)
		if err != nil {
			return nil, &protocol.RPCError{Code: "store_error", Message: err.Error()}
		}
		return sess, nil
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

func authorized(r *http.Request, token string) bool {
	if token == "" {
		return false
	}
	if r.Header.Get("X-Yanhuo-Token") == token {
		return true
	}
	const prefix = "Bearer "
	auth := r.Header.Get("Authorization")
	return len(auth) > len(prefix) && auth[:len(prefix)] == prefix && auth[len(prefix):] == token
}

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}
