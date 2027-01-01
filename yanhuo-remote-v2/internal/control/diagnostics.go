package control

import (
	"context"
	"net/http"
	"os"
	"strings"
	"time"

	"yanhuo-remote-v2/internal/hostguard"
)

// diagnostics.go implements RFC §3.3: GET /api/mobile/hosts/{hostId}/diagnostics.
//
// The handler is registered by the lead in server.go routes() with:
//
//	s.mux.HandleFunc("GET /api/mobile/hosts/{hostId}/diagnostics", s.handleHostDiagnostics)
//
// Go's ServeMux treats this as more specific than the existing
// "/api/mobile/hosts/" subtree pattern, so it wins regardless of registration
// order and does not disturb the host rename/delete endpoints.

// guardHomeDir resolves the hostguard home directory used to locate
// guard.json. In the standard single-machine deployment controld and hostd
// guard share the desktop home; YH_CONTROLD_GUARD_HOME overrides it for split
// deployments and tests.
func guardHomeDir() string {
	if override := strings.TrimSpace(os.Getenv("YH_CONTROLD_GUARD_HOME")); override != "" {
		return override
	}
	return hostguard.DefaultHomeDir()
}

// hostGuardView is the curated, secret-free projection of the guard snapshot
// embedded in host diagnostics. It is assembled field by field — never by
// serializing internal guard structs wholesale — so future guard fields
// cannot leak into the API by accident.
type hostGuardView struct {
	Paused          bool              `json:"paused"`
	PausedUntil     int64             `json:"pausedUntil,omitempty"`
	PauseReason     string            `json:"pauseReason,omitempty"`
	KeepAwakeActive bool              `json:"keepAwakeActive"`
	Version         string            `json:"version,omitempty"`
	Org             *hostguardOrgView `json:"org,omitempty"`
}

type hostguardOrgView struct {
	State                    string `json:"state"`
	PID                      int    `json:"pid"`
	Adopted                  bool   `json:"adopted"`
	ConsecutiveFailures      int    `json:"consecutiveFailures"`
	FailuresInWindow         int    `json:"failuresInWindow"`
	GivenUp                  bool   `json:"givenUp"`
	LastError                string `json:"lastError,omitempty"`
	RunningSessions          int    `json:"runningSessions"`
	AwaitingApprovalSessions int    `json:"awaitingApprovalSessions"`
	UpdatedAt                int64  `json:"updatedAt"`
}

// fetchHostGuardView reads guard.json from the guard home and queries the
// guard loopback API with a tight timeout. Any failure — no guard installed,
// guard not running, stale token file — yields nil so the diagnostics
// response simply omits the guard key ("when available" per RFC §3.3).
func fetchHostGuardView(ctx context.Context, organizationID string) *hostGuardView {
	info, err := hostguard.ReadGuardInfo(guardHomeDir())
	if err != nil || info == nil || info.Endpoint == "" || info.Token == "" {
		return nil
	}
	type result struct {
		snap *hostguard.GuardSnapshot
		err  error
	}
	resultCh := make(chan result, 1)
	go func() {
		snap, fetchErr := hostguard.FetchGuardStatus(info)
		resultCh <- result{snap: snap, err: fetchErr}
	}()
	select {
	case <-ctx.Done():
		return nil
	case <-time.After(1500 * time.Millisecond):
		return nil
	case res := <-resultCh:
		if res.err != nil || res.snap == nil {
			return nil
		}
		view := &hostGuardView{
			Paused:          res.snap.Paused,
			PausedUntil:     res.snap.PausedUntil,
			PauseReason:     res.snap.PauseReason,
			KeepAwakeActive: res.snap.KeepAwakeActive,
			Version:         res.snap.Version,
		}
		if org, ok := res.snap.Orgs[organizationID]; ok {
			view.Org = &hostguardOrgView{
				State:                    org.State,
				PID:                      org.PID,
				Adopted:                  org.Adopted,
				ConsecutiveFailures:      org.ConsecutiveFailures,
				FailuresInWindow:         org.FailuresInWindow,
				GivenUp:                  org.GivenUp,
				LastError:                org.LastError,
				RunningSessions:          org.RunningSessions,
				AwaitingApprovalSessions: org.AwaitingApprovalSessions,
				UpdatedAt:                org.UpdatedAt,
			}
		}
		return view
	}
}

// handleHostDiagnostics serves per-host operational diagnostics to
// organization members who hold access to the host. Cross-tenant callers and
// members without host access both receive 404 — never 403 — so the endpoint
// cannot be used to enumerate host existence. The response never contains
// tokens, secrets or JWTs.
func (s *Server) handleHostDiagnostics(w http.ResponseWriter, r *http.Request) {
	_, user, err := s.session(r)
	if err != nil {
		writeJSON(w, 401, map[string]any{"error": "UNAUTHORIZED"})
		return
	}
	hostID := r.PathValue("hostId")
	organizationID, machineID, ok := strings.Cut(hostID, ":")
	if !ok || organizationID == "" || machineID == "" || strings.Contains(machineID, ":") {
		writeJSON(w, 400, map[string]any{"error": "hostId must be organization:machine"})
		return
	}
	member, memberErr := s.auth.IsOrganizationMember(r.Context(), user.ID, organizationID)
	if memberErr != nil {
		writeJSON(w, 500, map[string]any{"error": "could not verify membership"})
		return
	}
	if !member {
		writeJSON(w, 404, map[string]any{"error": "NOT_FOUND"})
		return
	}
	hasAccess, accessErr := s.auth.UserHasHost(r.Context(), user.ID, organizationID, machineID)
	if accessErr != nil {
		writeJSON(w, 500, map[string]any{"error": "could not verify host access"})
		return
	}
	if !hasAccess {
		writeJSON(w, 404, map[string]any{"error": "NOT_FOUND"})
		return
	}

	diagnostics := s.RelayHostDiagnostics(hostID)
	response := map[string]any{
		"hostId":            hostID,
		"online":            s.IsRelayHostOnline(organizationID, machineID),
		"metrics":           diagnostics.Metrics,
		"recentConnections": diagnostics.RecentConnections,
		"activeStreams":     diagnostics.Metrics.ActiveStreams,
	}
	guardCtx, cancel := context.WithTimeout(r.Context(), 2*time.Second)
	defer cancel()
	if guard := fetchHostGuardView(guardCtx, organizationID); guard != nil {
		response["guard"] = guard
	}
	writeJSON(w, 200, response)
}
