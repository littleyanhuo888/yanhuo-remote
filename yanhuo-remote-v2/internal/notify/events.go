package notify

import (
	"encoding/json"
	"fmt"
	"net/url"
	"strings"
	"unicode"
)

const (
	approvalTitleMaxRunes = 48
	previewMaxRunes       = 80
	sessionTitleMaxRunes  = 32
)

// OnEvent is the primary runtime entry point. It performs only cheap local
// filtering synchronously and then hands the sanitized message to a bounded
// worker queue; slow third-party HTTP calls can never block journal/runtime
// event processing.
func (n *Notifier) OnEvent(ev Event) {
	if n == nil {
		return
	}
	cfg := n.snapshot()
	if !cfg.Enabled || !configConfigured(cfg) || !eventEnabled(cfg.Events, ev.Type) {
		return
	}
	if isTurnTerminalEvent(ev.Type) && cfg.MinTurnDurationMs > 0 && ev.DurationMs > 0 && ev.DurationMs < cfg.MinTurnDurationMs {
		return
	}
	if cfg.PublicBaseURL != "" {
		// A hand-written invalid base must not suppress the safe relay-derived
		// fallback forever. It cannot produce a link anyway, so treat it as an
		// empty override for this delivery snapshot (without mutating the file).
		if normalized, err := normalizePublicBaseURL(cfg.PublicBaseURL); err == nil {
			cfg.PublicBaseURL = normalized
		} else {
			cfg.PublicBaseURL = ""
		}
	}
	if cfg.PublicBaseURL == "" {
		cfg.PublicBaseURL = n.deepLinkBaseFallback
	}
	msg := buildEventMessage(cfg, ev)
	key := debounceKey(ev)
	if !n.allowDebounced(key) {
		return
	}
	select {
	case <-n.closed:
		return
	default:
	}
	select {
	case n.queue <- queuedNotification{cfg: cfg, msg: msg}:
	default:
		n.logf("notify: delivery queue full; dropping event=%s", ev.Type)
	}
}

// OnJournalEvent is a convenience adapter for hostd's durable journal shape.
// It extracts only stable IDs, approval titles and terminal metadata. For
// legacy ACP payloads it mirrors the Wave 1 approval contract by using the
// canonical JSON encoding of requestId as approvalId; newer payloads carrying
// an explicit opaque approvalId always win.
func (n *Notifier) OnJournalEvent(hostID, sessionID, turnID, eventType, payloadJSON string) {
	et := EventType(eventType)
	// Reconnect is not a durable per-session journal event in the current
	// runtime, but accepting the protocol-style spelling here makes a future
	// synthetic journal/control event unambiguous.
	if eventType == "hostReconnected" {
		et = EventHostReconnected
	}
	if !isRecognizedEvent(et) {
		return
	}
	ev := Event{Type: et, HostID: hostID, SessionID: sessionID, TurnID: turnID}
	var payload any
	decoder := json.NewDecoder(strings.NewReader(payloadJSON))
	decoder.UseNumber()
	if decoder.Decode(&payload) == nil {
		if obj, ok := payload.(map[string]any); ok {
			ev.ApprovalID = firstNonEmpty(
				nestedString(obj, "approvalId"),
				nestedString(obj, "approvalID"),
				nestedString(obj, "approval", "approvalId"),
				findStringKey(obj, "approvalId"),
			)
			// The Wave 1 approval contract canonicalizes a legacy ACP raw
			// JSON-RPC request id as approvalId when no separate opaque id was
			// journaled. Keep the same canonical JSON representation here so a
			// notification deep link can round-trip through approvals.cancel and
			// sessions.debug; it is an approval identifier, not an owner/device
			// credential. The same value also makes an excellent dedupe key.
			legacyApprovalID := firstNonEmpty(
				nestedCanonicalJSON(obj, "permission", "requestId"),
				nestedCanonicalJSON(obj, "approval", "requestId"),
				nestedCanonicalJSON(obj, "requestId"),
				nestedCanonicalJSON(obj, "raw", "requestId"),
			)
			ev.EventKey = legacyApprovalID
			if ev.ApprovalID == "" {
				ev.ApprovalID = legacyApprovalID
			}
			ev.SessionTitle = firstNonEmpty(
				nestedString(obj, "sessionTitle"),
				nestedString(obj, "session", "title"),
			)
			if ev.TurnID == "" {
				ev.TurnID = firstNonEmpty(
					nestedString(obj, "turnId"),
					nestedString(obj, "turnID"),
					nestedString(obj, "raw", "turnId"),
				)
			}
			ev.ApprovalTitle = firstNonEmpty(
				nestedString(obj, "permission", "title"),
				nestedString(obj, "approval", "title"),
				nestedString(obj, "title"),
				nestedString(obj, "raw", "title"),
			)
			description := firstNonEmpty(
				nestedString(obj, "permission", "description"),
				nestedString(obj, "approval", "description"),
				nestedString(obj, "description"),
				nestedString(obj, "raw", "description"),
			)
			stopReason := firstNonEmpty(
				nestedString(obj, "raw", "stopReason"),
				nestedString(obj, "stopReason"),
			)
			stderrTail := firstNonEmpty(
				nestedString(obj, "raw", "stderrTail"),
				nestedString(obj, "stderrTail"),
			)
			switch et {
			case EventPermissionRequest:
				ev.Preview = description
			case EventTurnFailed, EventTurnCancelled:
				ev.Preview = stopReason
			case EventProcessExit:
				ev.Preview = stderrTail
			}
			if duration, ok := nestedInt64(obj, "durationMs"); ok {
				ev.DurationMs = duration
			} else if duration, ok := nestedInt64(obj, "raw", "durationMs"); ok {
				ev.DurationMs = duration
			}
		}
	}
	n.OnEvent(ev)
}

func isRecognizedEvent(t EventType) bool {
	switch t {
	case EventPermissionRequest, EventTurnCompleted, EventTurnFailed, EventTurnCancelled, EventProcessExit, EventHostReconnected:
		return true
	default:
		return false
	}
}

func isTurnTerminalEvent(t EventType) bool {
	return t == EventTurnCompleted || t == EventTurnFailed || t == EventTurnCancelled
}

func eventEnabled(events Events, t EventType) bool {
	switch t {
	case EventPermissionRequest:
		return events.ApprovalRequested
	case EventTurnCompleted:
		return events.TurnCompleted
	case EventTurnFailed:
		return events.TurnFailed
	case EventTurnCancelled:
		return events.TurnCancelled
	case EventProcessExit:
		return events.ProcessExit
	case EventHostReconnected:
		return events.HostReconnected
	default:
		return false
	}
}

func debounceKey(ev Event) string {
	identity := firstNonEmpty(ev.ApprovalID, ev.EventKey, ev.TurnID, "unidentified")
	return strings.Join([]string{ev.SessionID, string(ev.Type), identity}, "\x1f")
}

func buildEventMessage(cfg Config, ev Event) Message {
	label := sessionLabel(ev)
	title := "Yanhuo 通知"
	body := "会话有新的状态。"
	switch ev.Type {
	case EventPermissionRequest:
		title = "需要审批"
		body = fmt.Sprintf("会话「%s」正在等待你的审批。", label)
		if strings.TrimSpace(ev.ApprovalTitle) != "" {
			body += "\n事项：" + compactExcerpt(ev.ApprovalTitle, approvalTitleMaxRunes)
		}
	case EventTurnCompleted:
		title = "任务已完成"
		body = fmt.Sprintf("会话「%s」的任务已完成。", label)
	case EventTurnFailed:
		title = "任务失败"
		body = fmt.Sprintf("会话「%s」的任务失败，请打开查看。", label)
	case EventTurnCancelled:
		title = "任务已取消"
		body = fmt.Sprintf("会话「%s」的任务已取消。", label)
	case EventProcessExit:
		title = "代理进程已退出"
		body = fmt.Sprintf("会话「%s」的代理进程已退出。", label)
	case EventHostReconnected:
		title = "主机已重新连接"
		body = "主机已重新连接到中继服务。"
	}
	if cfg.IncludePreview && strings.TrimSpace(ev.Preview) != "" {
		body += "\n摘要：" + compactExcerpt(ev.Preview, previewMaxRunes)
	}
	link := ""
	messageApprovalID := ""
	// Approval identifiers are exposed only for approval events. Turn terminal
	// and process-exit notifications deliberately omit them from both the deep
	// link and structured sender payload, even if a malformed input event has
	// a stale approval field.
	if ev.Type == EventPermissionRequest {
		messageApprovalID = ev.ApprovalID
	}
	if ev.HostID != "" && ev.SessionID != "" {
		link = BuildDeepLink(cfg.PublicBaseURL, ev.HostID, ev.SessionID, messageApprovalID)
	}
	return Message{
		Title:      title,
		Body:       body,
		URL:        link,
		EventType:  ev.Type,
		HostID:     ev.HostID,
		SessionID:  ev.SessionID,
		ApprovalID: messageApprovalID,
		TurnID:     ev.TurnID,
	}
}

func sessionLabel(ev Event) string {
	if strings.TrimSpace(ev.SessionTitle) != "" {
		return compactExcerpt(ev.SessionTitle, sessionTitleMaxRunes)
	}
	runes := []rune(strings.TrimSpace(ev.SessionID))
	if len(runes) == 0 {
		return "未命名会话"
	}
	if len(runes) > 8 {
		return string(runes[:8])
	}
	return string(runes)
}

func compactExcerpt(s string, maxRunes int) string {
	if maxRunes <= 0 {
		return ""
	}
	// Remove control runes and collapse whitespace so one lock-screen row
	// cannot be dominated by terminal escape/control bytes, blank lines or
	// indentation copied from a prompt/tool payload.
	s = strings.Map(func(r rune) rune {
		if unicode.IsControl(r) && !unicode.IsSpace(r) {
			return -1
		}
		return r
	}, strings.TrimSpace(s))
	s = strings.Join(strings.Fields(s), " ")
	runes := []rune(s)
	if len(runes) <= maxRunes {
		return s
	}
	if maxRunes == 1 {
		return "…"
	}
	return string(runes[:maxRunes-1]) + "…"
}

// BuildDeepLink builds the credential-free PWA deep link. The required root
// form is /?hostId=<id>&sessionId=<sid>&approvalId=<aid>; approvalId is
// omitted when empty. Values are query-escaped individually. Owner/device
// tokens are never accepted or added here; userinfo, query, fragment or
// explicitly token-labelled path material in publicBaseURL makes it invalid.
func BuildDeepLink(publicBaseURL, hostID, sessionID, approvalID string) string {
	if strings.TrimSpace(publicBaseURL) == "" || hostID == "" || sessionID == "" {
		return ""
	}
	if _, err := normalizePublicBaseURL(publicBaseURL); err != nil {
		return ""
	}
	u, err := url.Parse(strings.TrimSpace(publicBaseURL))
	if err != nil {
		return ""
	}
	// Treat publicBaseUrl as the PWA base. An origin gets exactly "/"; a
	// subpath-mounted PWA keeps that mount path with one trailing slash.
	basePath := strings.TrimRight(u.Path, "/")
	if basePath == "" {
		u.Path = "/"
	} else {
		u.Path = basePath + "/"
	}
	u.RawQuery = "hostId=" + url.QueryEscape(hostID) + "&sessionId=" + url.QueryEscape(sessionID)
	if approvalID != "" {
		u.RawQuery += "&approvalId=" + url.QueryEscape(approvalID)
	}
	u.Fragment = ""
	u.User = nil
	return u.String()
}

func firstNonEmpty(values ...string) string {
	for _, value := range values {
		if strings.TrimSpace(value) != "" {
			return value
		}
	}
	return ""
}

func nestedString(obj map[string]any, path ...string) string {
	value, ok := nestedValue(obj, path...)
	if !ok {
		return ""
	}
	s, _ := value.(string)
	return s
}

func nestedCanonicalJSON(obj map[string]any, path ...string) string {
	value, ok := nestedValue(obj, path...)
	if !ok {
		return ""
	}
	encoded, err := json.Marshal(value)
	if err != nil {
		return ""
	}
	return string(encoded)
}

func nestedInt64(obj map[string]any, path ...string) (int64, bool) {
	value, ok := nestedValue(obj, path...)
	if !ok {
		return 0, false
	}
	switch v := value.(type) {
	case float64:
		return int64(v), true
	case int64:
		return v, true
	case int:
		return int64(v), true
	case json.Number:
		n, err := v.Int64()
		return n, err == nil
	default:
		return 0, false
	}
}

func nestedValue(obj map[string]any, path ...string) (any, bool) {
	var cur any = obj
	for _, part := range path {
		m, ok := cur.(map[string]any)
		if !ok {
			return nil, false
		}
		cur, ok = m[part]
		if !ok {
			return nil, false
		}
	}
	return cur, true
}

func findStringKey(value any, key string) string {
	switch v := value.(type) {
	case map[string]any:
		if s, ok := v[key].(string); ok && s != "" {
			return s
		}
		for _, child := range v {
			if s := findStringKey(child, key); s != "" {
				return s
			}
		}
	case []any:
		for _, child := range v {
			if s := findStringKey(child, key); s != "" {
				return s
			}
		}
	}
	return ""
}
