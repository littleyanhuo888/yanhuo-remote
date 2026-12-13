package runtime

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"time"
	"unicode/utf8"

	"yanhuo-remote-v2/internal/drivers/acp"
	"yanhuo-remote-v2/internal/protocol"
	"yanhuo-remote-v2/internal/store"
	"yanhuo-remote-v2/internal/subagent"
)

// mobile_ops.go implements the mobile/PWA session-control and journal-access
// RPC surface registered by the service layer as sessions.debug /
// sessions.kill / sessions.update / sessions.delete / approvals.cancel /
// journal.before / journal.blob. Everything here is a thin runtime compose
// over store queries and the live process registry; wire shapes come from
// internal/protocol/mobile_v2.go so hostd and the PWA share one contract.
//
// Error strings use stable machine-readable prefixes (bad_params,
// session_not_found, approval_not_found, journal_event_not_found,
// journal_blob_not_found, journal_blob_unsafe, journal_blob_too_large) so the
// dispatcher can map them onto RPC error codes with simple prefix matching,
// the same convention as the existing runtimeError mapping.

// mobileKillDefaultTimeoutMs mirrors the graceful-close budget baked into
// acp.Client.Close when sessions.kill does not pass an explicit timeoutMs.
const mobileKillDefaultTimeoutMs = 2000

// mobileProcSettleWait bounds how long kill/delete wait for the event pump to
// observe process death and finish its terminal journal writes. The pump is
// drained by stdout EOF, which a reaped process guarantees, so this only ever
// matters as a defensive ceiling.
const mobileProcSettleWait = 5 * time.Second

// mobileLifecycleScanPages bounds the backwards journal scan DebugSession
// performs for lifecycle/approval evidence. Debug is a rare diagnostic call,
// and 3x200 events cover every realistic approval window; older history only
// affects the cosmetic startedAt/stderr-tail recovery, never correctness.
const mobileLifecycleScanPages = 3

// ---------------------------------------------------------------------------
// prompt content helpers (shared with session_ops.go)
// ---------------------------------------------------------------------------

// mobileMergePromptContent merges the simple string prompt with rich content
// blocks. When both are present the prompt becomes a leading text block so
// image/resource blocks survive; a text block identical to the prompt is not
// duplicated because some clients echo the same text in both fields.
func mobileMergePromptContent(prompt string, blocks []acp.ContentBlock) []acp.ContentBlock {
	merged := append([]acp.ContentBlock(nil), blocks...)
	if prompt == "" {
		if len(merged) == 0 {
			// Unreachable today because Prompt validates input first, but keep
			// the invariant that a prompt round trip always carries content.
			return merged
		}
		return merged
	}
	for _, block := range merged {
		if block.Type == "text" && block.Text == prompt {
			return merged
		}
	}
	return append([]acp.ContentBlock{acp.TextBlock(prompt)}, merged...)
}

// mobileJoinTextBlocks projects content blocks onto plain text. Non-text
// blocks contribute nothing, which is exactly what turn summaries and the
// text-only subagent engine need.
func mobileJoinTextBlocks(blocks []acp.ContentBlock) string {
	var parts []string
	for _, block := range blocks {
		if block.Text != "" {
			parts = append(parts, block.Text)
		}
	}
	return strings.Join(parts, "\n")
}

// ---------------------------------------------------------------------------
// wire conversion helpers
// ---------------------------------------------------------------------------

func mobileSessionRecord(sess *store.Session) protocol.SessionRecord {
	if sess == nil {
		return protocol.SessionRecord{}
	}
	return protocol.SessionRecord{
		ID:              sess.ID,
		WorkspaceID:     sess.WorkspaceID,
		Cwd:             sess.Cwd,
		ProfileID:       sess.ProfileID,
		NativeSessionID: sess.NativeSessionID,
		Title:           sess.Title,
		Status:          sess.Status,
		ActiveModel:     sess.ActiveModel,
		ActiveMode:      sess.ActiveMode,
		ActiveEffort:    sess.ActiveEffort,
		LastSeq:         sess.LastSeq,
		CreatedAt:       sess.CreatedAt,
		UpdatedAt:       sess.UpdatedAt,
		ClosedAt:        sess.ClosedAt,
		ParentSessionID: sess.ParentSessionID,
		SubagentRoleID:  sess.SubagentRoleID,
		Pinned:          sess.Pinned,
		ArchivedAt:      sess.ArchivedAt,
	}
}

// mobileJournalEvent converts a store event into the wire-safe shape. The
// store type's LargeBlobPath is deliberately dropped here — host blob paths
// must never cross the RPC boundary.
func mobileJournalEvent(ev store.JournalEvent) protocol.JournalEvent {
	return protocol.JournalEvent{
		SessionID:   ev.SessionID,
		Seq:         ev.Seq,
		TurnID:      ev.TurnID,
		EventType:   ev.EventType,
		PayloadJSON: ev.PayloadJSON,
		HasBlob:     ev.HasBlob,
		CreatedAt:   ev.CreatedAt,
	}
}

// mobileTailRunes keeps the last maxRunes of s. The stderr contract counts
// runes rather than bytes so a Chinese path or error message is never cut in
// the middle of a rune.
func mobileTailRunes(s string, maxRunes int) string {
	runes := []rune(s)
	if len(runes) <= maxRunes {
		return s
	}
	return string(runes[len(runes)-maxRunes:])
}

// mobileCanonicalJSON normalizes a raw JSON fragment the way encoding/json
// re-marshals it (compact, HTML-escaped), so a pending-approval key can be
// compared with the requestId embedded in a journaled permission_request
// payload even when the agent padded the original wire token.
func mobileCanonicalJSON(raw json.RawMessage) string {
	encoded, err := json.Marshal(raw)
	if err != nil {
		return string(raw)
	}
	return string(encoded)
}

func mobileIsSubagent(sess *store.Session) bool {
	return sess != nil && strings.HasPrefix(sess.ProfileID, subagent.ProfilePrefix)
}

// ---------------------------------------------------------------------------
// sessions.debug
// ---------------------------------------------------------------------------

// DebugSession returns a read-only diagnostics snapshot. A session without a
// live process is not an error: processState degrades to not_started/exited
// with whatever journal evidence is available, because the mobile diagnostics
// panel is exactly where spawn/crash investigation happens.
func (rt *Runtime) DebugSession(ctx context.Context, params protocol.SessionsDebugParams) (*protocol.SessionsDebugResult, error) {
	if params.SessionID == "" {
		return nil, errors.New("bad_params: sessionId is required")
	}
	sess, err := rt.store.GetSession(ctx, params.SessionID)
	if err != nil {
		return nil, errors.New("session_not_found")
	}
	result := &protocol.SessionsDebugResult{
		SessionID:        sess.ID,
		AgentID:          sess.ProfileID,
		ProcessState:     protocol.SessionProcessStateNotStarted,
		PendingApprovals: []protocol.SessionDebugPendingApproval{},
	}

	if mobileIsSubagent(sess) {
		// Subagent sessions have no OS process; their lifecycle lives in the
		// turns table and the in-memory engine run. The running turn is the
		// honest diagnostics view available without instrumenting the engine.
		result.AgentName = "subagent"
		turns, listErr := rt.store.ListTurnsForSession(ctx, sess.ID, 5)
		if listErr == nil {
			for _, turn := range turns {
				if turn.Status == store.TurnStatusRunning {
					result.Running = true
					result.ProcessState = protocol.SessionProcessStateRunning
					result.ActiveTurnID = turn.ID
					result.StartedAt = turn.StartedAt
					break
				}
			}
			if !result.Running && len(turns) > 0 {
				result.ProcessState = protocol.SessionProcessStateExited
			}
		}
		return result, nil
	}

	rt.mu.Lock()
	proc := rt.procs[sess.ID]
	rt.mu.Unlock()
	live := proc != nil && !proc.dead.Load()

	var pendingKeys []string
	if live {
		result.Running = true
		result.ProcessState = protocol.SessionProcessStateRunning
		result.PID = proc.client.PID()
		result.AgentName = proc.agentName
		result.ProtocolVersion = proc.protocolVersion
		result.StderrTail = mobileTailRunes(proc.client.StderrTail(), protocol.SessionStderrTailMaxRunes)
		result.ActiveTurnID = proc.currentTurnID()
		proc.apprMu.Lock()
		for key := range proc.pending {
			pendingKeys = append(pendingKeys, key)
		}
		proc.apprMu.Unlock()
	}

	// One bounded backwards scan satisfies all enrichment needs at once:
	// pending approval details (title/options/createdAt live only in the
	// journal), the startedAt evidence of the latest launch, and — for dead
	// processes — the terminal process_exit diagnostics. Events are iterated
	// newest-first because lifecycle evidence is about the most recent
	// start/exit pair. Debug is a rare diagnostics call, so the scan runs
	// unconditionally; the page cap only bounds its worst-case cost.
	scanned := rt.mobileScanJournalBackwards(ctx, sess.ID, mobileLifecycleScanPages)
	approvalByKey := map[string]protocol.SessionDebugPendingApproval{}
	// Launch and exit evidence are independent facts carried by different
	// events. Iteration is newest-first, so for a terminated process the exit
	// event is met before the launch that preceded it; stopping at the first
	// lifecycle hit would throw the launch evidence away. Because a launch
	// always precedes its exit, the first launch met after the newest exit is
	// guaranteed to be the paired one whenever both are inside the window.
	launchFound := false
	exitFound := false
	for _, ev := range scanned {
		if ev.EventType == string(acp.EventPermissionRequest) {
			var payload struct {
				Permission struct {
					RequestID   json.RawMessage             `json:"requestId"`
					Title       string                      `json:"title"`
					Description string                      `json:"description"`
					Options     []protocol.PermissionOption `json:"options"`
				} `json:"permission"`
			}
			if json.Unmarshal([]byte(ev.PayloadJSON), &payload) == nil && len(payload.Permission.RequestID) > 0 {
				entry := protocol.SessionDebugPendingApproval{
					ApprovalID:  mobileCanonicalJSON(payload.Permission.RequestID),
					RequestID:   payload.Permission.RequestID,
					SessionID:   sess.ID,
					Title:       payload.Permission.Title,
					Description: payload.Permission.Description,
					Options:     payload.Permission.Options,
					TurnID:      ev.TurnID,
					CreatedAt:   ev.CreatedAt,
				}
				if entry.Options == nil {
					entry.Options = []protocol.PermissionOption{}
				}
				approvalByKey[mobileCanonicalJSON(payload.Permission.RequestID)] = entry
			}
		}
		switch {
		case !launchFound && (ev.EventType == "session_started" || ev.EventType == "session_resumed"):
			launchFound = true
			result.StartedAt = ev.CreatedAt
			if !live {
				result.ProcessState = protocol.SessionProcessStateExited
				// The live registry is the authoritative source while the
				// process runs, but once it is gone the launch event is the
				// only remaining record of which agent identity and protocol
				// version the session last ran.
				var payload struct {
					AgentName       string `json:"agentName"`
					ProtocolVersion int    `json:"protocolVersion"`
				}
				if json.Unmarshal([]byte(ev.PayloadJSON), &payload) == nil {
					if result.AgentName == "" {
						result.AgentName = payload.AgentName
					}
					if result.ProtocolVersion == 0 {
						result.ProtocolVersion = payload.ProtocolVersion
					}
				}
			}
		case !exitFound && ev.EventType == "process_exit":
			exitFound = true
			if !live {
				result.ProcessState = protocol.SessionProcessStateExited
				var payload struct {
					Raw struct {
						StderrTail string `json:"stderrTail"`
						PID        int    `json:"pid"`
					} `json:"raw"`
				}
				if json.Unmarshal([]byte(ev.PayloadJSON), &payload) == nil && payload.Raw.StderrTail != "" {
					result.StderrTail = mobileTailRunes(payload.Raw.StderrTail, protocol.SessionStderrTailMaxRunes)
				}
			}
		}
	}
	for _, key := range pendingKeys {
		canonical := mobileCanonicalJSON(json.RawMessage(key))
		entry, ok := approvalByKey[canonical]
		if !ok {
			// The journal detail scrolled beyond the scan budget; the
			// approval is still real and pending, so expose it with the
			// identifiers a client needs to cancel it.
			raw := json.RawMessage(key)
			entry = protocol.SessionDebugPendingApproval{
				ApprovalID: canonical,
				RequestID:  raw,
				SessionID:  sess.ID,
				Options:    []protocol.PermissionOption{},
			}
		}
		result.PendingApprovals = append(result.PendingApprovals, entry)
	}
	if !live && result.ProcessState == protocol.SessionProcessStateNotStarted && sess.NativeSessionID != "" {
		// A native session id is only ever written after a successful
		// handshake, so its presence proves the process ran even when the
		// lifecycle events scrolled beyond the scan budget.
		result.ProcessState = protocol.SessionProcessStateExited
	}
	return result, nil
}

// mobileScanJournalBackwards returns up to maxPages*MaxJournalPageLimit events
// ordered newest-first. It never inflates frames with blob payloads because
// store.JournalBefore does not hydrate blob content.
func (rt *Runtime) mobileScanJournalBackwards(ctx context.Context, sessionID string, maxPages int) []store.JournalEvent {
	out := []store.JournalEvent{}
	var beforeSeq int64
	for page := 0; page < maxPages; page++ {
		journalPage, err := rt.store.JournalBefore(ctx, sessionID, beforeSeq, store.MaxJournalPageLimit)
		if err != nil || len(journalPage.Events) == 0 {
			break
		}
		for i := len(journalPage.Events) - 1; i >= 0; i-- {
			out = append(out, journalPage.Events[i])
		}
		if !journalPage.HasMore {
			break
		}
		beforeSeq = journalPage.Events[0].Seq
	}
	return out
}

// ---------------------------------------------------------------------------
// sessions.kill
// ---------------------------------------------------------------------------

// KillSession terminates the agent process tree while preserving the session
// row and durable journal. It is naturally idempotent: a session whose process
// is already gone succeeds with wasRunning=false. The process_exit journal
// event itself is written by the existing event pump once stdout closes.
func (rt *Runtime) KillSession(ctx context.Context, params protocol.SessionsKillParams) (*protocol.SessionsKillResult, error) {
	if params.SessionID == "" {
		return nil, errors.New("bad_params: sessionId is required")
	}
	if params.TimeoutMs < 0 {
		return nil, errors.New("bad_params: timeoutMs must be zero or positive")
	}
	sess, err := rt.store.GetSession(ctx, params.SessionID)
	if err != nil {
		return nil, errors.New("session_not_found")
	}
	result := &protocol.SessionsKillResult{OK: true, SessionID: sess.ID}

	if mobileIsSubagent(sess) {
		// The subagent equivalent of a process kill is cancelling its running
		// turn; there is no OS process tree to reap.
		if rt.subagents == nil {
			return nil, errors.New("subagent_unavailable")
		}
		cancelErr := rt.subagents.Cancel(sess.ID)
		switch {
		case cancelErr == nil:
			result.WasRunning = true
		case cancelErr.Error() == "turn_not_running":
			result.WasRunning = false
		default:
			return nil, cancelErr
		}
		result.TerminatedAt = time.Now().UnixMilli()
		return result, nil
	}

	proc := rt.mobileProcForSession(sess.ID)
	if proc == nil || proc.dead.Load() {
		result.TerminatedAt = time.Now().UnixMilli()
		return result, nil
	}
	result.WasRunning = true
	result.PID = proc.client.PID()
	mobileTerminateProc(proc, params.TimeoutMs)
	// Give the pump a bounded window to observe the death and journal
	// process_exit so a client polling right after the kill converges fast.
	// The termination itself is already guaranteed at this point.
	mobileWaitProcSettled(proc, mobileProcSettleWait)
	result.TerminatedAt = time.Now().UnixMilli()
	return result, nil
}

// mobileTerminateProc runs the graceful-close → forced-tree-kill pipeline.
// acp.Client.Close already implements close-stdin → grace → process-tree kill
// internally and is idempotent; when the caller's timeout budget is shorter
// than the built-in grace, cancelling the lifecycle context escalates to the
// immediate job-object kill the supervisor wires for every launch.
func mobileTerminateProc(proc *sessionProc, timeoutMs int) {
	done := make(chan struct{})
	go func() {
		_ = proc.client.Close()
		close(done)
	}()
	grace := timeoutMs
	if grace <= 0 {
		grace = mobileKillDefaultTimeoutMs
	}
	select {
	case <-done:
	case <-time.After(time.Duration(grace) * time.Millisecond):
		// The graceful budget expired: escalate. lifecycleCancel triggers the
		// supervisor's context watcher, which is the platform process-tree kill
		// path (Job Object close on Windows, SIGKILL elsewhere).
		if proc.lifecycleCancel != nil {
			proc.lifecycleCancel()
		}
	}
	// Belt and suspenders: cancelling an already-dead process context is a
	// no-op, and Close's closeOnce makes a second invocation harmless. Once
	// the kill has been issued termination is inevitable, but keep the final
	// reap wait bounded so a wedged driver can never hang the RPC forever.
	if proc.lifecycleCancel != nil {
		proc.lifecycleCancel()
	}
	select {
	case <-done:
	case <-time.After(mobileProcSettleWait):
	}
}

// mobileWaitProcSettled waits until the event pump has fully drained for a
// terminated process, bounded so a wedged writer can never hang the RPC.
func mobileWaitProcSettled(proc *sessionProc, bound time.Duration) {
	select {
	case <-proc.eventsDone:
	case <-time.After(bound):
	}
}

// mobileProcForSession looks up the live process registry entry serialized
// against in-flight spawns. ensureProcess holds startMu across the whole
// handshake including the final registry insert, so a lookup under startMu
// can never miss a process whose spawn is completing right now — without it
// a kill/delete racing a slow handshake would report wasRunning=false while
// the agent tree comes alive seconds later. The lock ordering startMu → mu
// matches ensureProcess, so there is no inversion. The wait is bounded by
// the spawn startup timeout in the worst case and is free in the common case.
func (rt *Runtime) mobileProcForSession(sessionID string) *sessionProc {
	rt.startMu.Lock()
	defer rt.startMu.Unlock()
	rt.mu.Lock()
	defer rt.mu.Unlock()
	return rt.procs[sessionID]
}

// ---------------------------------------------------------------------------
// sessions.update
// ---------------------------------------------------------------------------

// UpdateSession edits mobile list metadata with pointer semantics: an omitted
// field is left untouched, an explicit zero value is written. At least one
// field must be present; an empty patch is bad_params rather than a silent
// no-op so client bugs surface.
func (rt *Runtime) UpdateSession(ctx context.Context, params protocol.SessionsUpdateParams) (*protocol.SessionsUpdateResult, error) {
	if params.SessionID == "" {
		return nil, errors.New("bad_params: sessionId is required")
	}
	if params.Title == nil && params.Pinned == nil && params.Archived == nil {
		return nil, errors.New("bad_params: at least one of title, pinned or archived is required")
	}
	sess, err := rt.store.UpdateSessionMeta(ctx, params.SessionID, store.UpdateSessionMetaInput{
		Title:    params.Title,
		Pinned:   params.Pinned,
		Archived: params.Archived,
	})
	if err != nil {
		if errors.Is(err, store.ErrSessionNotFound) {
			return nil, errors.New("session_not_found")
		}
		return nil, err
	}
	return &protocol.SessionsUpdateResult{OK: true, Session: mobileSessionRecord(sess)}, nil
}

// ---------------------------------------------------------------------------
// sessions.delete
// ---------------------------------------------------------------------------

// DeleteSession removes the session row together with its journal, turn and
// dedupe rows. Any live process tree is terminated first and the runtime
// registry is verified clean afterwards, because a mobile client has no other
// way to observe or stop an orphaned process. Blob files are host-local
// implementation details and are removed best-effort without ever exposing
// their paths through the RPC.
func (rt *Runtime) DeleteSession(ctx context.Context, params protocol.SessionsDeleteParams) (*protocol.SessionsDeleteResult, error) {
	if params.SessionID == "" {
		return nil, errors.New("bad_params: sessionId is required")
	}
	sess, err := rt.store.GetSession(ctx, params.SessionID)
	if err != nil {
		return nil, errors.New("session_not_found")
	}

	// Destructive completion must survive client disconnects, matching the
	// spawn-rollback precedent in service.go: once the kill starts, neither a
	// tunnel timeout nor a dropped connection may leave a half-deleted session.
	opCtx := context.WithoutCancel(ctx)

	if mobileIsSubagent(sess) {
		if rt.subagents != nil {
			if cancelErr := rt.subagents.Cancel(sess.ID); cancelErr == nil {
				// Cancellation is asynchronous inside the engine; give the run
				// a bounded window to unwind so its trailing journal writes do
				// not race the row deletion for longer than necessary.
				waitCtx, cancel := context.WithTimeout(opCtx, 3*time.Second)
				_, _ = rt.subagents.Wait(waitCtx, sess.ID)
				cancel()
			}
		}
	} else {
		proc := rt.mobileProcForSession(sess.ID)
		if proc != nil && !proc.dead.Load() {
			mobileTerminateProc(proc, 0)
		}
		if proc != nil {
			// The pump removes the registry entry before its terminal journal
			// writes, so waiting for it guarantees rt.procs no longer references
			// the session when the rows disappear.
			mobileWaitProcSettled(proc, mobileProcSettleWait)
		}
	}

	if err := rt.store.DeleteSession(opCtx, sess.ID); err != nil {
		if errors.Is(err, store.ErrSessionNotFound) {
			return nil, errors.New("session_not_found")
		}
		return nil, err
	}

	// A process whose spawn handshake was in flight while the row was deleted
	// can still land in the registry afterwards. Close it in a second pass so
	// the deletion never orphans a live agent tree.
	rt.mu.Lock()
	late := rt.procs[sess.ID]
	rt.mu.Unlock()
	if late != nil {
		mobileTerminateProc(late, 0)
		mobileWaitProcSettled(late, mobileProcSettleWait)
	}

	// Blob removal is best-effort and strictly confined to the session's own
	// subdirectory of the configured blob root. Session ids can be
	// caller-supplied through sessions.create, so the join is verified
	// lexically before anything is deleted — a removal primitive must never
	// follow a traversal payload outside the blob root.
	if dir := mobileSessionBlobDir(rt.blobDir, sess.ID); dir != "" {
		_ = os.RemoveAll(dir)
	}
	return &protocol.SessionsDeleteResult{OK: true, SessionID: sess.ID, DeletedAt: time.Now().UnixMilli()}, nil
}

// mobileSessionBlobDir returns blobDir/sessionID only when the result is
// provably inside blobDir, or empty otherwise. It is the delete-side mirror
// of the store's blob read confinement: same lexical rule, fail closed.
func mobileSessionBlobDir(blobDir, sessionID string) string {
	if blobDir == "" || sessionID == "" {
		return ""
	}
	root, err := filepath.Abs(filepath.Clean(blobDir))
	if err != nil {
		return ""
	}
	candidate, err := filepath.Abs(filepath.Join(root, sessionID))
	if err != nil {
		return ""
	}
	rel, err := filepath.Rel(root, candidate)
	if err != nil || rel == "." || rel == ".." || filepath.IsAbs(rel) || strings.HasPrefix(rel, ".."+string(filepath.Separator)) {
		return ""
	}
	return candidate
}

// ---------------------------------------------------------------------------
// approvals.cancel
// ---------------------------------------------------------------------------

// CancelApproval withdraws one pending approval without selecting an option.
// Exactly one of approvalId/requestId must be present. Cancellation converges
// with approvals.respond, turns.cancel and process exit through the shared
// pending table: whichever path deletes the entry first wins, and every later
// attempt fails cleanly with approval_not_found — the documented idempotent
// end state, since the approval is already gone.
func (rt *Runtime) CancelApproval(ctx context.Context, params protocol.ApprovalsCancelParams) (*protocol.ApprovalsCancelResult, error) {
	if params.SessionID == "" {
		return nil, errors.New("bad_params: sessionId is required")
	}
	hasApprovalID := params.ApprovalID != ""
	hasRequestID := len(params.RequestID) > 0 && string(params.RequestID) != "null"
	if hasApprovalID == hasRequestID {
		return nil, errors.New("bad_params: exactly one of approvalId or requestId is required")
	}
	sess, err := rt.store.GetSession(ctx, params.SessionID)
	if err != nil {
		return nil, errors.New("session_not_found")
	}
	reason := params.Reason
	if reason == "" {
		reason = "cancelled"
	}
	result := &protocol.ApprovalsCancelResult{OK: true, SessionID: sess.ID}

	if mobileIsSubagent(sess) {
		// The subagent engine exposes no withdraw path of its own; the
		// equivalent of cancelling is resolving the approval as denied, which
		// unblocks the waiting command assessment with approved=false.
		if rt.subagents == nil {
			return nil, errors.New("subagent_unavailable")
		}
		var id any
		if hasApprovalID {
			id = params.ApprovalID
		} else {
			var decoded any
			if err := json.Unmarshal(params.RequestID, &decoded); err != nil {
				return nil, errors.New("bad_params: requestId must be valid JSON")
			}
			id = decoded
		}
		if err := rt.subagents.RespondApproval(sess.ID, id, "deny"); err != nil {
			return nil, err
		}
		// Echo both identifier forms so clients correlating older journal
		// events (which only carry requestId) can match either way.
		result.ApprovalID = fmt.Sprint(id)
		if hasRequestID {
			result.RequestID = params.RequestID
		} else if encoded, err := json.Marshal(id); err == nil {
			result.RequestID = encoded
		}
		rt.appendEvent(sess.ID, "", "permission_cancelled", map[string]any{"kind": "permission_cancelled", "approvalId": fmt.Sprint(id), "raw": map[string]any{"requestId": id, "approvalId": fmt.Sprint(id), "reason": reason}})
		return result, nil
	}

	rt.mu.Lock()
	proc := rt.procs[sess.ID]
	rt.mu.Unlock()
	if proc == nil || proc.dead.Load() {
		// Without a live process no approval can be pending: process exit
		// already cancelled every entry with reason=process_exit.
		return nil, errors.New("approval_not_found")
	}

	var raw json.RawMessage
	if hasApprovalID {
		// approvalId is the canonical JSON encoding of the raw request id, as
		// emitted by sessions.debug; it round-trips byte-identically.
		raw = json.RawMessage(params.ApprovalID)
	} else {
		raw = params.RequestID
	}
	// Pending keys are the raw wire tokens while the journal and approvalId
	// use their canonical re-encoding; the two can differ for string ids with
	// HTML-special characters, so compare every entry in canonical form. The
	// table is tiny — one handful of entries at most — so the scan is cheap.
	want := mobileCanonicalJSON(raw)
	proc.apprMu.Lock()
	var stored json.RawMessage
	foundKey := ""
	for key, value := range proc.pending {
		if mobileCanonicalJSON(json.RawMessage(key)) == want {
			stored = value
			foundKey = key
			break
		}
	}
	if foundKey != "" {
		delete(proc.pending, foundKey)
	}
	proc.apprMu.Unlock()
	if foundKey == "" {
		return nil, errors.New("approval_not_found")
	}
	_ = proc.client.CancelPermission(stored)
	// Echo both identifier forms: approvalId is always the canonical encoding
	// of the raw request id sessions.debug exposes, and requestId round-trips
	// whatever the client sent (or the stored raw token otherwise).
	result.ApprovalID = mobileCanonicalJSON(stored)
	if hasRequestID {
		result.RequestID = params.RequestID
	} else {
		result.RequestID = append(json.RawMessage(nil), stored...)
	}
	var id any
	_ = json.Unmarshal(stored, &id)
	rt.appendEvent(sess.ID, "", "permission_cancelled", map[string]any{"kind": "permission_cancelled", "raw": map[string]any{"requestId": id, "reason": reason}})
	return result, nil
}

// ---------------------------------------------------------------------------
// journal.before
// ---------------------------------------------------------------------------

// JournalBefore pages backwards through durable history. Blob-backed events
// travel as metadata only (hasBlob=true, no payload hydration); clients pull
// the bytes on demand through journal.blob, which keeps history pages small
// even when a session contains multi-megabyte diffs or images.
func (rt *Runtime) JournalBefore(ctx context.Context, params protocol.JournalBeforeParams) (*protocol.JournalBeforeResult, error) {
	if params.SessionID == "" {
		return nil, errors.New("bad_params: sessionId is required")
	}
	page, err := rt.store.JournalBefore(ctx, params.SessionID, params.BeforeSeq, params.Limit)
	if err != nil {
		return nil, err
	}
	result := &protocol.JournalBeforeResult{
		SessionID: params.SessionID,
		Events:    make([]protocol.JournalEvent, 0, len(page.Events)),
		HasMore:   page.HasMore,
	}
	for _, ev := range page.Events {
		result.Events = append(result.Events, mobileJournalEvent(ev))
	}
	if len(result.Events) > 0 {
		result.OldestSeq = result.Events[0].Seq
		result.NewestSeq = result.Events[len(result.Events)-1].Seq
	}
	return result, nil
}

// ---------------------------------------------------------------------------
// journal.blob
// ---------------------------------------------------------------------------

// JournalBlob fetches payload bytes for one immutable journal event in
// UTF-8-safe chunks. Blob-backed payloads are read through the store's
// path-confinement checks; small inline payloads are served through the same
// accessor with hasBlob=false. The result never exposes the host blob path.
func (rt *Runtime) JournalBlob(ctx context.Context, params protocol.JournalBlobParams) (*protocol.JournalBlobResult, error) {
	if params.SessionID == "" {
		return nil, errors.New("bad_params: sessionId is required")
	}
	if params.Seq <= 0 {
		return nil, errors.New("bad_params: seq must be positive")
	}
	if params.Offset < 0 {
		return nil, errors.New("bad_params: offset must be zero or positive")
	}

	// JournalBefore with beforeSeq=seq+1 returns the newest event with
	// seq <= target without hydrating any blob; matching the exact seq makes
	// existence check gap-proof.
	page, err := rt.store.JournalBefore(ctx, params.SessionID, params.Seq+1, 1)
	if err != nil {
		return nil, err
	}
	if len(page.Events) == 0 || page.Events[0].Seq != params.Seq {
		return nil, errors.New("journal_event_not_found")
	}
	meta := page.Events[0]

	var payload string
	if meta.HasBlob {
		if rt.blobDir == "" {
			return nil, errors.New("journal_blob_unavailable: host has no blob directory configured")
		}
		blob, blobErr := rt.store.JournalBlob(ctx, params.SessionID, params.Seq, rt.blobDir)
		if blobErr != nil {
			switch {
			case errors.Is(blobErr, store.ErrJournalEventNotFound):
				return nil, errors.New("journal_event_not_found")
			case errors.Is(blobErr, store.ErrJournalBlobNotFound):
				return nil, errors.New("journal_blob_not_found")
			case errors.Is(blobErr, store.ErrJournalBlobTooLarge):
				return nil, errors.New("journal_blob_too_large")
			case errors.Is(blobErr, store.ErrUnsafeJournalBlobPath):
				return nil, errors.New("journal_blob_unsafe")
			default:
				return nil, blobErr
			}
		}
		payload = blob.PayloadJSON
	} else {
		payload = meta.PayloadJSON
	}

	size := int64(len(payload))
	if params.Offset > size {
		return nil, fmt.Errorf("bad_params: offset %d is beyond payload size %d", params.Offset, size)
	}
	if params.Offset > 0 && params.Offset < size && !utf8.RuneStart(payload[params.Offset]) {
		return nil, errors.New("bad_params: offset is not a UTF-8 rune boundary")
	}

	limit := params.Limit
	if limit <= 0 {
		limit = protocol.JournalBlobDefaultChunkBytes
	}
	if limit > protocol.JournalBlobMaxChunkBytes {
		limit = protocol.JournalBlobMaxChunkBytes
	}

	end := size
	if params.Offset+limit < size {
		end = params.Offset + limit
		// Never split a multi-byte rune: back the chunk end off to the rune
		// boundary. If that would make zero progress (a tiny client-supplied
		// limit), extend across the single rune instead — UTF-8 runes are at
		// most 4 bytes, so the overshoot is negligible and clients still make
		// progress by resuming at nextOffset.
		for end > params.Offset && !utf8.RuneStart(payload[end]) {
			end--
		}
		if end == params.Offset {
			end = params.Offset + limit
			for end < size && !utf8.RuneStart(payload[end]) {
				end++
			}
		}
	}
	// Recomputed after the boundary adjustment: when the forward extension
	// consumed the final rune there is genuinely nothing left to fetch.
	hasMore := end < size

	return &protocol.JournalBlobResult{
		SessionID:   params.SessionID,
		Seq:         params.Seq,
		TurnID:      meta.TurnID,
		EventType:   meta.EventType,
		PayloadJSON: payload[params.Offset:end],
		HasBlob:     meta.HasBlob,
		CreatedAt:   meta.CreatedAt,
		SizeBytes:   size,
		Offset:      params.Offset,
		NextOffset:  end,
		HasMore:     hasMore,
	}, nil
}
