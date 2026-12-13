package relay

import (
	"encoding/json"
	"io"
	"net/http"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"yanhuo-remote-v2/internal/protocol"
)

const (
	mobileHostNameMaxRunes = 80
	mobileHostPatchMaxBody = 4 * 1024
)

type mobileHostPatchRequest struct {
	Name string `json:"name"`
}

type mobileHostDeleteResponse struct {
	OK      bool   `json:"ok"`
	HostID  string `json:"hostId"`
	Deleted bool   `json:"deleted"`
}

// handleMobileHostManage is suitable for mounting at /api/hosts/{id} exactly.
// It implements PATCH for rename and DELETE for unpairing. Responses use the
// public HostSummary/delete metadata shapes only; registeredHost.TokenHash is
// never serialized here.
func (s *Server) handleMobileHostManage(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPatch && r.Method != http.MethodDelete {
		writeJSON(w, http.StatusMethodNotAllowed, map[string]string{"error": "method not allowed"})
		return
	}
	hostID, ok := mobileHostIDFromAPIPath(r.URL.Path, "")
	if !ok {
		writeJSON(w, http.StatusNotFound, map[string]string{"error": "not found"})
		return
	}
	if !s.ownerAuthorized(r) {
		writeJSON(w, http.StatusUnauthorized, map[string]string{"error": "invalid owner token"})
		return
	}
	if r.Method == http.MethodPatch {
		s.mobilePatchHost(w, r, hostID)
		return
	}
	s.mobileDeleteHost(w, hostID)
}

func (s *Server) mobilePatchHost(w http.ResponseWriter, r *http.Request, hostID string) {
	var patch mobileHostPatchRequest
	decoder := json.NewDecoder(http.MaxBytesReader(w, r.Body, mobileHostPatchMaxBody))
	if err := decoder.Decode(&patch); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "invalid json"})
		return
	}
	if err := decoder.Decode(&struct{}{}); err != io.EOF {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "invalid json"})
		return
	}
	name, err := mobileValidateHostName(patch.Name)
	if err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": err.Error()})
		return
	}

	s.mu.Lock()
	index := -1
	for i := range s.state.Hosts {
		if s.state.Hosts[i].ID == hostID {
			index = i
			break
		}
	}
	if index < 0 {
		s.mu.Unlock()
		writeJSON(w, http.StatusNotFound, map[string]string{"error": "host not found"})
		return
	}

	oldName := s.state.Hosts[index].Name
	s.state.Hosts[index].Name = name
	if err := s.saveStateLocked(); err != nil {
		s.state.Hosts[index].Name = oldName
		s.mu.Unlock()
		writeJSON(w, http.StatusInternalServerError, map[string]string{"error": "host state persistence failed"})
		return
	}
	if conn := s.hosts[hostID]; conn != nil {
		conn.registered.Name = name
	}
	summary := mobileHostSummaryLocked(s, s.state.Hosts[index])
	s.mu.Unlock()

	writeJSON(w, http.StatusOK, summary)
}

func mobileValidateHostName(raw string) (string, error) {
	name := strings.TrimSpace(raw)
	if name == "" {
		return "", mobileErrorString("name must be non-empty")
	}
	if utf8.RuneCountInString(name) > mobileHostNameMaxRunes {
		return "", mobileErrorString("name is too long")
	}
	for _, r := range name {
		if unicode.IsControl(r) {
			return "", mobileErrorString("name must not contain control characters")
		}
	}
	return name, nil
}

// mobileErrorString keeps validation errors fixed and free of user-supplied content.
type mobileErrorString string

func (e mobileErrorString) Error() string { return string(e) }

func mobileHostSummaryLocked(s *Server, host registeredHost) protocol.HostSummary {
	summary := protocol.HostSummary{ID: host.ID, Name: host.Name}
	if conn := s.hosts[host.ID]; conn != nil && conn.session != nil && !conn.session.IsClosed() {
		summary.Online = true
		summary.Connected = conn.connected
		summary.LastSeen = time.Now()
	}
	return summary
}

func (s *Server) mobileDeleteHost(w http.ResponseWriter, hostID string) {
	s.mu.Lock()
	index := -1
	for i := range s.state.Hosts {
		if s.state.Hosts[i].ID == hostID {
			index = i
			break
		}
	}

	deleted := false
	if index >= 0 {
		oldHosts := s.state.Hosts
		newHosts := make([]registeredHost, 0, len(oldHosts)-1)
		newHosts = append(newHosts, oldHosts[:index]...)
		newHosts = append(newHosts, oldHosts[index+1:]...)
		s.state.Hosts = newHosts
		if err := s.saveStateLocked(); err != nil {
			s.state.Hosts = oldHosts
			s.mu.Unlock()
			writeJSON(w, http.StatusInternalServerError, map[string]string{"error": "host state persistence failed"})
			return
		}
		deleted = true
	}

	conn := s.hosts[hostID]
	if conn != nil {
		delete(s.hosts, hostID)
	}
	s.mu.Unlock()

	// Close outside the state mutex. Closing both sides is idempotent-safe: the
	// websocket close tells hostd why it was kicked (4410), and closing yamux
	// unblocks any in-flight RPC/event streams immediately.
	if conn != nil {
		if conn.ws != nil {
			_ = conn.ws.Close(protocol.CloseTunnelGone, "host unpaired")
		}
		if conn.session != nil {
			_ = conn.session.Close()
		}
	}

	// Repeating DELETE after a successful unpair is deliberately a success. The
	// deleted flag exposes whether this particular request mutated state while
	// keeping the operation idempotent for mobile clients retrying on timeouts.
	writeJSON(w, http.StatusOK, mobileHostDeleteResponse{OK: true, HostID: hostID, Deleted: deleted})
}
