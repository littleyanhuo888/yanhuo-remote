package control

import (
	"encoding/json"
	"io"
	"net/http"
	"strings"
)

type mobilePrincipal struct {
	userID          string
	organizationID  string
	organizationIDs []string
	user            *User
}

func (s *Server) mobilePrincipal(r *http.Request) (*mobilePrincipal, error) {
	claims, err := s.claimsFromToken(r.Context(), bearerToken(r))
	if err != nil {
		return nil, err
	}
	user, err := s.auth.UserByID(r.Context(), claims.Subject)
	if err != nil {
		return nil, err
	}
	organizationID := ""
	organizationIDs := make([]string, 0)
	organizations, orgErr := s.auth.OrganizationsForUser(r.Context(), claims.Subject)
	if orgErr == nil {
		for _, organization := range organizations {
			organizationIDs = append(organizationIDs, organization.ID)
		}
	}
	if len(organizationIDs) > 0 {
		organizationID = organizationIDs[0]
	} else {
		organizationIDs = append(organizationIDs, claims.OrganizationID...)
		if len(organizationIDs) > 0 {
			organizationID = organizationIDs[0]
		}
	}
	return &mobilePrincipal{userID: claims.Subject, organizationID: organizationID, organizationIDs: organizationIDs, user: user}, nil
}

func writeMobileUnauthorized(w http.ResponseWriter) {
	writeJSON(w, 401, map[string]any{"error": "unauthorized"})
}

func (s *Server) handleMobileMe(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	if r.Method != http.MethodGet {
		writeJSON(w, 405, map[string]any{"error": "method not allowed"})
		return
	}
	principal, err := s.mobilePrincipal(r)
	if err != nil {
		writeMobileUnauthorized(w)
		return
	}
	writeJSON(w, 200, map[string]any{
		"user":           principal.user,
		"userId":         principal.userID,
		"organizationId": principal.organizationID,
		"authenticated":  true,
		"mode":           s.mode,
	})
}

func compositeHostID(organizationID, machineID string) string {
	return organizationID + ":" + machineID
}

func splitCompositeHostID(hostID string) (string, string, bool) {
	organizationID, machineID, ok := strings.Cut(hostID, ":")
	return organizationID, machineID, ok && organizationID != "" && machineID != "" && !strings.Contains(machineID, ":")
}

func (s *Server) mobileHostJSON(host *Host) map[string]any {
	hostID := compositeHostID(host.OrganizationID, host.MachineID)
	online, lastSeen := s.relayHostStatus(hostID)
	out := map[string]any{
		"hostId":               hostID,
		"organizationId":       host.OrganizationID,
		"machineId":            host.MachineID,
		"name":                 host.Name,
		"online":               online,
		"lastSeenAt":           lastSeen,
		"allowCloudWorkspaces": host.AllowCloudWorkspaces,
		"createdAt":            host.CreatedAt,
		"updatedAt":            host.UpdatedAt,
	}
	if host.Platform != nil {
		out["platform"] = *host.Platform
	}
	if host.Version != nil {
		out["version"] = *host.Version
	}
	if host.InstallSource != nil {
		out["installSource"] = *host.InstallSource
	}
	return out
}

func (s *Server) handleMobileHosts(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	if r.Method != http.MethodGet {
		writeJSON(w, 405, map[string]any{"error": "method not allowed"})
		return
	}
	principal, err := s.mobilePrincipal(r)
	if err != nil {
		writeMobileUnauthorized(w)
		return
	}
	items := make([]map[string]any, 0)
	seen := make(map[string]bool)
	for _, organizationID := range principal.organizationIDs {
		hosts, err := s.auth.ListHostsForUser(r.Context(), principal.userID, organizationID)
		if err != nil {
			writeJSON(w, 500, map[string]any{"error": "host list failed"})
			return
		}
		for _, host := range hosts {
			hostID := compositeHostID(host.OrganizationID, host.MachineID)
			if seen[hostID] {
				continue
			}
			seen[hostID] = true
			items = append(items, s.mobileHostJSON(&host))
		}
	}
	writeJSON(w, 200, map[string]any{"hosts": items})
}

func (s *Server) handleMobileHostByID(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	hostID := strings.TrimPrefix(r.URL.Path, "/api/mobile/hosts/")
	if hostID == "" || strings.Contains(hostID, "/") {
		writeJSON(w, 404, map[string]any{"error": "not found"})
		return
	}
	organizationID, machineID, ok := splitCompositeHostID(hostID)
	if !ok {
		writeJSON(w, 404, map[string]any{"error": "not found"})
		return
	}
	principal, err := s.mobilePrincipal(r)
	if err != nil {
		writeMobileUnauthorized(w)
		return
	}
	member, memberErr := s.auth.IsOrganizationMember(r.Context(), principal.userID, organizationID)
	if memberErr != nil || !member {
		writeJSON(w, 404, map[string]any{"error": "not found"})
		return
	}
	switch r.Method {
	case http.MethodPatch:
		var body struct {
			Name string `json:"name"`
		}
		if err := json.NewDecoder(io.LimitReader(r.Body, 8192)).Decode(&body); err != nil {
			writeJSON(w, 400, map[string]any{"error": "invalid body"})
			return
		}
		name := strings.TrimSpace(body.Name)
		if name == "" || len([]rune(name)) > 120 {
			writeJSON(w, 400, map[string]any{"error": "invalid host name"})
			return
		}
		renamed, err := s.auth.RenameHost(r.Context(), principal.userID, organizationID, machineID, name)
		if err != nil {
			writeJSON(w, 500, map[string]any{"error": "host rename failed"})
			return
		}
		if !renamed {
			writeJSON(w, 404, map[string]any{"error": "not found"})
			return
		}
		writeJSON(w, 200, map[string]any{"ok": true, "hostId": hostID, "name": name})
	case http.MethodDelete:
		unbound, err := s.auth.UnbindHost(r.Context(), principal.userID, organizationID, machineID)
		if err != nil {
			writeJSON(w, 500, map[string]any{"error": "host unbind failed"})
			return
		}
		if !unbound {
			writeJSON(w, 404, map[string]any{"error": "not found"})
			return
		}
		s.kickHost(hostID)
		writeJSON(w, 200, map[string]any{"ok": true, "hostId": hostID})
	default:
		writeJSON(w, 405, map[string]any{"error": "method not allowed"})
	}
}
