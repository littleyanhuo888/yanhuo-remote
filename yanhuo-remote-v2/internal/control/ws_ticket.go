package control

import (
	"crypto/rand"
	"encoding/base64"
	"net/http"
	"net/url"
	"sync"
	"time"
)

const wsTicketTTL = 60 * time.Second

type wsTicketEntry struct {
	userID          string
	organizationIDs []string
	expiresAt       time.Time
}

type wsTicketStore struct {
	mu      sync.Mutex
	tickets map[string]wsTicketEntry
	now     func() time.Time
	ttl     time.Duration
}

func newWSTicketStore() *wsTicketStore {
	return &wsTicketStore{
		tickets: make(map[string]wsTicketEntry),
		now:     time.Now,
		ttl:     wsTicketTTL,
	}
}

func (st *wsTicketStore) issue(userID string, organizationIDs []string) (string, time.Time) {
	buf := make([]byte, 32)
	_, _ = rand.Read(buf)
	ticket := base64.RawURLEncoding.EncodeToString(buf)
	now := st.now().UTC()
	expiresAt := now.Add(st.ttl)
	orgsCopy := append([]string(nil), organizationIDs...)

	st.mu.Lock()
	defer st.mu.Unlock()
	for key, entry := range st.tickets {
		if !now.Before(entry.expiresAt) {
			delete(st.tickets, key)
		}
	}
	st.tickets[ticket] = wsTicketEntry{
		userID:          userID,
		organizationIDs: orgsCopy,
		expiresAt:       expiresAt,
	}
	return ticket, expiresAt
}

func (st *wsTicketStore) consume(ticket string) (wsTicketEntry, bool) {
	if ticket == "" {
		return wsTicketEntry{}, false
	}
	now := st.now().UTC()
	st.mu.Lock()
	defer st.mu.Unlock()
	entry, ok := st.tickets[ticket]
	if !ok {
		return wsTicketEntry{}, false
	}
	delete(st.tickets, ticket)
	if !now.Before(entry.expiresAt) {
		return wsTicketEntry{}, false
	}
	return entry, true
}

// stripRelayCredentialQuery removes transport credentials that clients present
// to controld for relay authentication before the query is forwarded inside
// stream:dial / proxied HTTP paths. ticket is single-use and already consumed;
// token is the caller's control-plane JWT — the host never needs it in the
// query: relayed WS dials have their token overwritten with the host-service
// secret by the tunnel client, and host HTTP auth rides the Authorization
// header or the PSK fallback. Parse errors still yield the partially-parsed
// values (url.ParseQuery keeps going), so stripping survives malformed input
// instead of leaking the raw credential-bearing query.
func stripTicketQuery(rawQuery string) string {
	if rawQuery == "" {
		return ""
	}
	values, _ := url.ParseQuery(rawQuery)
	if !values.Has("ticket") && !values.Has("token") {
		return rawQuery
	}
	values.Del("ticket")
	values.Del("token")
	return values.Encode()
}

func (s *Server) handleCreateWSTicket(w http.ResponseWriter, r *http.Request) {
	sess, user, err := s.session(r)
	if err != nil {
		writeJSON(w, http.StatusUnauthorized, map[string]any{"error": "UNAUTHORIZED"})
		return
	}
	ticket, expiresAt := s.wsTickets.issue(user.ID, sess.OrganizationIDs)
	w.Header().Set("Cache-Control", "no-store")
	writeJSON(w, http.StatusOK, map[string]any{
		"ticket":    ticket,
		"expiresAt": expiresAt.Format(time.RFC3339Nano),
	})
}
