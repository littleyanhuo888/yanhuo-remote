package protocol

import "encoding/json"

// RPCMethodName is the wire method discriminator used by RPCRequest.Method.
// It is a distinct string type for compile-time discipline in new handlers;
// the existing transport stores methods as plain strings, so dispatch code may
// need one explicit conversion at the boundary. The JSON wire representation
// is unchanged.
type RPCMethodName string

// Mobile/PWA RPC methods added for the V2 remote-control surface. Keep these
// strings in exact sync with web/src/lib/types.ts (RpcMethod).
const (
	RPCMethodSessionsDebug      RPCMethodName = "sessions.debug"
	RPCMethodSessionsKill       RPCMethodName = "sessions.kill"
	RPCMethodSessionsUpdate     RPCMethodName = "sessions.update"
	RPCMethodSessionsDelete     RPCMethodName = "sessions.delete"
	RPCMethodApprovalsCancel    RPCMethodName = "approvals.cancel"
	RPCMethodJournalBefore      RPCMethodName = "journal.before"
	RPCMethodJournalBlob        RPCMethodName = "journal.blob"
	RPCMethodWorkspacesList     RPCMethodName = "workspaces.list"
	RPCMethodFSList             RPCMethodName = "fs.list"
	RPCMethodWorkspaceGitStatus RPCMethodName = "workspace.gitStatus"
	RPCMethodWorkspaceGitDiff   RPCMethodName = "workspace.gitDiff"
	RPCMethodStatsUsage         RPCMethodName = "stats.usage"
	RPCMethodNotifyConfigGet    RPCMethodName = "notify.config.get"
	RPCMethodNotifyConfigSave   RPCMethodName = "notify.config.save"
	RPCMethodNotifyTest         RPCMethodName = "notify.test"
)

// CommandMeta is embedded by mutating RPC params. commandId is optional at
// the protocol layer so yhctl/manual debugging stays convenient, but the PWA
// must generate a UUID for every write and retry the same commandId after an
// uncertain network failure. hostd dedupes successful executions for 24h and
// should internally scope the dedupe key by method+session so a buggy client
// reusing one UUID cannot replay a response across unrelated operations.
type CommandMeta struct {
	CommandID string `json:"commandId,omitempty"`
}

// SessionStderrTailMaxRunes is the maximum diagnostics tail exposed by
// sessions.debug. It is counted in Unicode runes rather than bytes so a
// Chinese Windows path or error message is not cut in the middle of a rune.
const SessionStderrTailMaxRunes = 4000

// Unix-millisecond timestamps are used throughout this file. They mirror the
// store package's int64 time representation and the number fields in the
// TypeScript contract; do not substitute RFC3339 strings in these RPCs.
// Slice-typed result fields must be encoded as empty arrays rather than null
// when empty, because the TypeScript contract exposes arrays (not null unions).
// Receivers must ignore unknown object fields so additive fields such as
// events.turnCancelled can roll out without breaking first-wave clients;
// senders must not require acknowledgment of an unknown additive field.

// SessionRecord is the wire-safe mirror of store.Session. It intentionally
// has no host-local implementation details beyond cwd, which is user-visible
// workspace information the mobile client already needs for display/resume.
type SessionRecord struct {
	ID              string `json:"id"`
	WorkspaceID     string `json:"workspaceId"`
	Cwd             string `json:"cwd,omitempty"`
	ProfileID       string `json:"profileId"`
	NativeSessionID string `json:"nativeSessionId,omitempty"`
	Title           string `json:"title,omitempty"`
	Status          string `json:"status"`
	ActiveModel     string `json:"activeModel,omitempty"`
	ActiveMode      string `json:"activeMode,omitempty"`
	ActiveEffort    string `json:"activeEffort,omitempty"`
	LastSeq         int64  `json:"lastSeq"`
	CreatedAt       int64  `json:"createdAt"`
	UpdatedAt       int64  `json:"updatedAt"`
	ClosedAt        int64  `json:"closedAt,omitempty"`
	ParentSessionID string `json:"parentSessionId,omitempty"`
	SubagentRoleID  string `json:"subagentRoleId,omitempty"`
	// Pinned and ArchivedAt are mobile list metadata. Pinned is always present
	// in new host responses; ArchivedAt is omitted while zero/unarchived.
	Pinned     bool  `json:"pinned"`
	ArchivedAt int64 `json:"archivedAt,omitempty"`
}

type SessionStatus string

const (
	SessionStatusActive SessionStatus = "active"
	SessionStatusClosed SessionStatus = "closed"
)

// PermissionOption is the wire shape of one user-selectable approval option.
type PermissionOption struct {
	OptionID string `json:"optionId"`
	Name     string `json:"name"`
	Kind     string `json:"kind"`
}

// SessionDebugParams selects one session for process/runtime diagnostics.
type SessionsDebugParams struct {
	SessionID string `json:"sessionId"`
}

// SessionProcessState describes the host-side runtime lifecycle rather than
// the store session status: not_started means no successful runtime launch is
// known, starting means launch/handshake is in progress, running means the
// runtime is live, and exited means a previously started runtime terminated.
type SessionProcessState string

const (
	SessionProcessStateNotStarted SessionProcessState = "not_started"
	SessionProcessStateStarting   SessionProcessState = "starting"
	SessionProcessStateRunning    SessionProcessState = "running"
	SessionProcessStateExited     SessionProcessState = "exited"
)

// SessionDebugPendingApproval is the safe diagnostic view of a pending
// approval. approvalId is the preferred opaque host-generated identifier; new
// hostd responses must populate it for every pending approval. It must be
// stable for the lifetime of that pending request and never be reused for a
// different approval in the same session. Its generation algorithm is
// host-private: clients must not parse, transform, or synthesize it. requestId
// is retained only for compatibility with the first ACP bridge, which exposed
// the agent's raw JSON-RPC id; it must be a JSON string or number when
// present. New implementations must not treat it as stable across
// processes and should migrate clients to approvalId. The raw id is not a
// filesystem path or credential, but it is also not needed by newer clients.
type SessionDebugPendingApproval struct {
	ApprovalID  string             `json:"approvalId,omitempty"`
	RequestID   json.RawMessage    `json:"requestId,omitempty"`
	SessionID   string             `json:"sessionId"`
	Title       string             `json:"title"`
	Description string             `json:"description,omitempty"`
	Options     []PermissionOption `json:"options"`
	TurnID      string             `json:"turnId,omitempty"`
	CreatedAt   int64              `json:"createdAt"`
}

// SessionsDebugResult is a read-only snapshot. stderrTail is at most
// SessionStderrTailMaxRunes runes and never includes a host blob path.
// pendingApprovals must be encoded as an empty array, not null, when idle and
// is ordered by createdAt ascending (ties by approvalId) so diagnostics do not
// flicker between polls.
type SessionsDebugResult struct {
	SessionID        string                        `json:"sessionId"`
	Running          bool                          `json:"running"`
	ProcessState     SessionProcessState           `json:"processState"`
	PID              int                           `json:"pid,omitempty"`
	AgentID          string                        `json:"agentId,omitempty"`
	AgentName        string                        `json:"agentName"`
	ProtocolVersion  int                           `json:"protocolVersion"`
	StartedAt        int64                         `json:"startedAt,omitempty"`
	StderrTail       string                        `json:"stderrTail"`
	ActiveTurnID     string                        `json:"activeTurnId,omitempty"`
	PendingApprovals []SessionDebugPendingApproval `json:"pendingApprovals"`
}

// SessionsKillParams terminates the agent process tree while preserving the
// session row and durable journal. For non-ACP runtimes without a local PID
// (for example host-supervised subagents), implementations use that runtime's
// cancellation path and omit pid while still reporting wasRunning accurately.
// The operation is naturally idempotent: if the process/runtime is already
// gone the call succeeds with wasRunning=false.
type SessionsKillParams struct {
	CommandMeta
	SessionID string `json:"sessionId"`
	// TimeoutMs is the graceful-close budget before the host uses the
	// platform process-tree kill path (Job Object on Windows). Zero uses the
	// hostd default; negative values are bad_params.
	TimeoutMs int `json:"timeoutMs,omitempty"`
}

type SessionsKillResult struct {
	OK           bool   `json:"ok"`
	SessionID    string `json:"sessionId"`
	WasRunning   bool   `json:"wasRunning"`
	PID          int    `json:"pid,omitempty"`
	TerminatedAt int64  `json:"terminatedAt"`
}

// SessionsUpdateParams edits mobile session list metadata. Pointer fields make
// an omitted field distinguishable from an intentional empty/false value:
// title:"" clears the custom title, pinned:false unpins, archived:false
// unarchives. Re-archive is idempotent and preserves the original archivedAt.
// At least one of title/pinned/archived must be present; an empty patch is a
// bad_params error rather than a successful no-op. Model/mode/effort are
// deliberately not changed by this method: live agent configuration remains
// the responsibility of sessions.config/sessions.mode; lifecycle removal is
// sessions.delete and process termination sessions.kill.
type SessionsUpdateParams struct {
	CommandMeta
	SessionID string  `json:"sessionId"`
	Title     *string `json:"title,omitempty"`
	Pinned    *bool   `json:"pinned,omitempty"`
	Archived  *bool   `json:"archived,omitempty"`
}

type SessionsUpdateResult struct {
	OK      bool          `json:"ok"`
	Session SessionRecord `json:"session"`
}

// SessionsDeleteParams removes the session row and its journal/turn rows;
// older session-scoped dedupe rows may be removed as implementation detail.
// Implementations must stop any live agent runtime/process before
// deleting the row so the mobile client cannot orphan invisible work. The
// commandId dedupe record for this delete must survive row deletion (for
// example by recording it without the deleted session id in the session-scope
// column) so a weak network retry still replays the original success. Blob
// deletion is a host-local implementation detail and must never require or
// expose a host filesystem path in this RPC.
type SessionsDeleteParams struct {
	CommandMeta
	SessionID string `json:"sessionId"`
}

type SessionsDeleteResult struct {
	OK        bool   `json:"ok"`
	SessionID string `json:"sessionId"`
	DeletedAt int64  `json:"deletedAt"`
}

// ApprovalsRespondParams is the backward-compatible M1.1 form of the
// pre-existing approvals.respond method. approvalId is preferred; requestId
// is the legacy raw ACP JSON-RPC id accepted so older clients keep working.
// Exactly one of approvalId/requestId must be present and optionId is
// required; when requestId is used it must be a JSON string or number (other
// JSON values are bad_params). hostd resolves approvalId back to the raw ACP
// id internally; the raw id is a protocol correlation token, not a stable
// public identifier.
type ApprovalsRespondParams struct {
	CommandMeta
	SessionID  string          `json:"sessionId"`
	ApprovalID string          `json:"approvalId,omitempty"`
	RequestID  json.RawMessage `json:"requestId,omitempty"`
	OptionID   string          `json:"optionId"`
}

// ApprovalsRespondResult intentionally stays minimal for compatibility with
// the original M1 response shape; newer identifier echo fields belong to the
// permission_resolved journal event, not this synchronous acknowledgment. The
// journaled resolution must carry the same opaque approvalId when known (plus
// optionId); requestId may appear only as legacy compatibility data.
type ApprovalsRespondResult struct {
	OK bool `json:"ok"`
}

// ApprovalsCancelParams withdraws/denies one pending approval without
// selecting one of its options. approvalId is preferred; requestId is the
// legacy raw ACP JSON-RPC id accepted for backwards compatibility. Exactly
// one of approvalId/requestId must be present, and requestId must be a JSON
// string or number. Cancellation converges with
// respond/turn-cancel/process-exit through the pending-approval table: the
// first path to remove the entry wins, and a later attempt fails with
// approval_not_found because the approval is already gone.
type ApprovalsCancelParams struct {
	CommandMeta
	SessionID  string          `json:"sessionId"`
	ApprovalID string          `json:"approvalId,omitempty"`
	RequestID  json.RawMessage `json:"requestId,omitempty"`
	Reason     string          `json:"reason,omitempty"`
}

type ApprovalsCancelResult struct {
	OK         bool            `json:"ok"`
	SessionID  string          `json:"sessionId"`
	ApprovalID string          `json:"approvalId,omitempty"`
	RequestID  json.RawMessage `json:"requestId,omitempty"`
}

// A cancellation journaled as permission_cancelled follows the same identifier
// rule as a resolution: approvalId is the primary correlation field when known,
// with reason included; requestId is legacy compatibility data only.

// JournalEvent is the wire-safe journal entry. seq is a contiguous, strictly
// increasing per-session durable sequence starting at 1; the store allocates
// it and the row commit atomically, so subscribers may treat a missing integer
// as corruption/resync rather than a skippable event. It deliberately does not
// have a largeBlobPath field: blob paths are host-local absolute paths and
// must never cross relayd or reach the browser. hasBlob tells the client to
// use journal.blob for the complete payload.
type JournalEvent struct {
	SessionID   string `json:"sessionId"`
	Seq         int64  `json:"seq"`
	TurnID      string `json:"turnId,omitempty"`
	EventType   string `json:"eventType"`
	PayloadJSON string `json:"payloadJson"`
	HasBlob     bool   `json:"hasBlob,omitempty"`
	CreatedAt   int64  `json:"createdAt"`
}

const (
	JournalBeforeDefaultLimit = 50
	JournalBeforeMaxLimit     = 200
)

// JournalBeforeParams pages backwards through durable history. beforeSeq is
// exclusive; zero/negative/omitted means "start after the newest event", so
// the first call returns the newest page. limit<=0 uses
// JournalBeforeDefaultLimit and larger values are clamped host-side to
// JournalBeforeMaxLimit. limit is a maximum, not a guarantee: implementations
// may return a shorter newest contiguous suffix when needed to keep the
// serialized RPC frame below the transport cap, setting hasMore and oldestSeq
// so the next backwards request still cannot skip an event. If the requested
// range contains any event, the host must return at least one event or fail
// the RPC; an empty page with hasMore=true would let pagination stall.
// Blob-backed entries are returned as metadata with payloadJson empty and
// hasBlob=true; mobile clients use journal.blob on demand instead of
// downloading every large payload in a history page.
type JournalBeforeParams struct {
	SessionID string `json:"sessionId"`
	BeforeSeq int64  `json:"beforeSeq,omitempty"`
	Limit     int    `json:"limit,omitempty"`
}

// JournalBeforeResult returns events in ascending seq order even though the
// scan walks backwards; clients can prepend the page without re-sorting.
// hasMore means at least one older event exists before oldestSeq.
type JournalBeforeResult struct {
	SessionID string         `json:"sessionId"`
	Events    []JournalEvent `json:"events"`
	HasMore   bool           `json:"hasMore"`
	OldestSeq int64          `json:"oldestSeq,omitempty"`
	NewestSeq int64          `json:"newestSeq,omitempty"`
}

const (
	// Blob pagination is measured in UTF-8 bytes so one RPC response stays far
	// below the relayd/hostd JSONL frame cap even for multi-megabyte diffs or
	// images. A host must never split a Unicode rune; nextOffset is therefore
	// always a safe resume offset.
	JournalBlobDefaultChunkBytes = 256 * 1024
	// 512 KiB keeps even worst-case JSON string escaping (for example a diff
	// consisting mostly of '<', which json.Marshal expands to \u003c) below the
	// existing 4 MiB JSONL line cap with room for frame metadata.
	JournalBlobMaxChunkBytes = 512 * 1024
	// JournalBlobMaxBytes is the hard total payload size a host will materialize
	// through this RPC, matching store.MaxJournalBlobBytes. Larger host-local
	// blobs fail with a path-free journal_blob_too_large error rather than being
	// silently truncated; clients can still see the event metadata in history.
	JournalBlobMaxBytes = 32 << 20
)

// JournalBlobParams fetches payload bytes for one immutable event by
// sessionId+seq. offset is a UTF-8 byte position, not a rune index; it must be
// zero or a rune boundary within the complete payload (or exactly sizeBytes at
// EOF). limit<=0 uses JournalBlobDefaultChunkBytes and larger values are
// clamped to JournalBlobMaxChunkBytes. A positive limit smaller than the next
// multi-byte rune may overshoot by at most three bytes so the host can return
// that whole rune and the client always makes progress. The first client call
// normally uses offset=0 and then resumes at exactly the returned nextOffset
// while hasMore is true.
type JournalBlobParams struct {
	SessionID string `json:"sessionId"`
	Seq       int64  `json:"seq"`
	Offset    int64  `json:"offset,omitempty"`
	Limit     int64  `json:"limit,omitempty"`
}

// JournalBlobResult exposes only safe metadata plus payload bytes. It never
// exposes the host-local blob path; error messages for missing/unsafe/oversize
// blobs must likewise use path-free generic text. payloadJson is the complete
// payload only when offset=0 and hasMore=false; otherwise it is one UTF-8-safe
// fragment. Concatenate fragments in offset order and JSON.parse only the
// concatenation. sizeBytes is always the complete immutable payload size,
// independent of pagination. For a small inline event implementations may
// return the inline payload with hasBlob=false through this same accessor;
// the JournalBlobMaxBytes hard cap applies to legacy oversized inline rows as
// well as file-backed blobs.
type JournalBlobResult struct {
	SessionID   string `json:"sessionId"`
	Seq         int64  `json:"seq"`
	TurnID      string `json:"turnId,omitempty"`
	EventType   string `json:"eventType"`
	PayloadJSON string `json:"payloadJson"`
	HasBlob     bool   `json:"hasBlob"`
	CreatedAt   int64  `json:"createdAt"`
	SizeBytes   int64  `json:"sizeBytes"`
	Offset      int64  `json:"offset"`
	NextOffset  int64  `json:"nextOffset"`
	HasMore     bool   `json:"hasMore"`
}

// WorkspacePolicyMode mirrors the policy strings stored by hostd.
type WorkspacePolicyMode string

const (
	WorkspacePolicyReadOnly      WorkspacePolicyMode = "ReadOnly"
	WorkspacePolicyWorkspaceAuto WorkspacePolicyMode = "WorkspaceAuto"
	WorkspacePolicyFullTrust     WorkspacePolicyMode = "FullTrust"
)

// WorkspaceSummary is the mobile-facing view of a host workspace. cwdPath is
// an opaque JSON string (not a shell fragment), so drive-letter paths, UNC
// paths, spaces and non-ASCII characters round-trip unchanged on Windows.
// lastActiveAt is derived from the newest session update because the
// workspaces table itself has no updated_at column.
type WorkspaceSummary struct {
	ID           string              `json:"id"`
	ProjectID    string              `json:"projectId"`
	Name         string              `json:"name"`
	CwdPath      string              `json:"cwdPath"`
	GitBranch    string              `json:"gitBranch,omitempty"`
	IsWorktree   bool                `json:"isWorktree"`
	PolicyMode   WorkspacePolicyMode `json:"policyMode"`
	ArchivedAt   int64               `json:"archivedAt,omitempty"`
	LastActiveAt int64               `json:"lastActiveAt,omitempty"`
	// SessionCount and ActiveSessionCount are derived display counters for the
	// workspace picker. They are not columns in the workspaces table; hostd
	// computes them from non-deleted session rows (including archived rows in
	// the total, with activeSessionCount limited to status="active") and must
	// encode zero rather than omitting them when a workspace has no sessions.
	SessionCount       int64 `json:"sessionCount"`
	ActiveSessionCount int64 `json:"activeSessionCount"`
}

const (
	WorkspacesListDefaultLimit = 200
	WorkspacesListMaxLimit     = 1000
)

// WorkspacesListParams filters a host-owned ordered workspace list. query is
// a case-insensitive substring match over id/name/cwdPath and is applied
// before ordering. limit<=0 uses the default and larger values are clamped.
// Implementations order unarchived workspaces with any session activity by
// recent activity first, unarchived workspaces without activity by name, then
// archived workspaces by recent archivedAt. Case-insensitive then case-sensitive
// name comparison and finally id are deterministic tie-breakers; the client
// must not rely on filesystem-path collation.
type WorkspacesListParams struct {
	IncludeArchived bool   `json:"includeArchived,omitempty"`
	Query           string `json:"query,omitempty"`
	// Offset is a zero-based index into the filtered, canonically ordered
	// list. Negative values clamp to zero. Because the list is re-read per
	// call, offset paging is tolerant of concurrent workspace creation.
	Offset int `json:"offset,omitempty"`
	Limit  int `json:"limit,omitempty"`
}

type WorkspacesListResult struct {
	Workspaces []WorkspaceSummary `json:"workspaces"`
	// HasMore means additional matching workspaces exist after offset+
	// len(workspaces), not merely after the first limit entries; clients resume
	// by adding len(workspaces) to offset.
	HasMore bool `json:"hasMore"`
}

type FSEntryKind string

const (
	FSEntryKindDirectory FSEntryKind = "directory"
	FSEntryKindFile      FSEntryKind = "file"
	FSEntryKindSymlink   FSEntryKind = "symlink"
	FSEntryKindOther     FSEntryKind = "other"
)

const (
	FSListDefaultLimit = 200
	FSListMaxLimit     = 1000
)

// FSListParams lists host filesystem entries for the cwd picker. path is an
// absolute host path or empty for the user's home directory. It is transported
// as one JSON string and must be passed to os/filepath APIs as-is, never
// concatenated into a shell command. Windows drive roots (D:\) and UNC paths
// (\\server\share) are valid values; a bare drive letter (D:) is a picker
// root alias for that drive root, never a volume-relative current directory.
// showHidden defaults false. limit<=0 uses
// FSListDefaultLimit and larger values are clamped to FSListMaxLimit. Entries
// are sorted directories-first and then by Unicode-aware case-insensitive
// name so Chinese/ASCII mixed listings are deterministic on mobile.
type FSListParams struct {
	Path            string `json:"path,omitempty"`
	ShowHidden      bool   `json:"showHidden,omitempty"`
	DirectoriesOnly bool   `json:"directoriesOnly,omitempty"`
	// Offset is a zero-based index into the filtered sorted listing; negative
	// values clamp to zero. Directory contents may change between pages, so
	// clients use offset paging for browsing rather than as a consistency token.
	Offset int `json:"offset,omitempty"`
	Limit  int `json:"limit,omitempty"`
}

type FSEntry struct {
	Name       string      `json:"name"`
	Path       string      `json:"path"`
	Kind       FSEntryKind `json:"kind"`
	SizeBytes  int64       `json:"sizeBytes,omitempty"`
	ModifiedAt int64       `json:"modifiedAt,omitempty"`
	Hidden     bool        `json:"hidden,omitempty"`
	ReadOnly   bool        `json:"readOnly,omitempty"`
}

type FSListResult struct {
	// Path is the cleaned absolute directory that was listed; symlinks are not
	// resolved merely for display identity. parentPath is omitted at filesystem
	// roots. roots advertises fixed drive roots on Windows so a
	// mobile picker can switch disks without typing a path.
	Path       string    `json:"path"`
	ParentPath string    `json:"parentPath,omitempty"`
	Entries    []FSEntry `json:"entries"`
	Roots      []FSEntry `json:"roots,omitempty"`
	// HasMore is evaluated after applying both offset and the returned page
	// length. An offset beyond the end returns entries=[] and hasMore=false.
	HasMore     bool  `json:"hasMore"`
	GeneratedAt int64 `json:"generatedAt"`
}

// WorkspaceGitLocator identifies a workspace either by store id or by an
// explicit cwd. At least one is required; exactly one should normally be
// supplied, and if both are supplied they must resolve to the same directory.
type WorkspaceGitLocator struct {
	WorkspaceID string `json:"workspaceId,omitempty"`
	Cwd         string `json:"cwd,omitempty"`
}

const (
	WorkspaceGitStatusDefaultMaxEntries = 500
	WorkspaceGitStatusMaxEntries        = 5000
)

type WorkspaceGitStatusParams struct {
	WorkspaceGitLocator
	// IncludeUntracked defaults to true when omitted. maxEntries<=0 uses the
	// default and larger values are clamped to WorkspaceGitStatusMaxEntries;
	// status entries are repository-relative paths with '/' separators. A git
	// implementation should use a machine-readable NUL-delimited mode (or
	// equivalent library API), disable path quoting so non-ASCII names are
	// returned as UTF-8 rather than octal escapes, and avoid executing
	// repository-controlled hooks, filter drivers, or fsmonitor helpers while
	// serving this read-only view.
	IncludeUntracked *bool `json:"includeUntracked,omitempty"`
	MaxEntries       int   `json:"maxEntries,omitempty"`
}

type GitStatusKind string

const (
	GitStatusKindAdded      GitStatusKind = "added"
	GitStatusKindModified   GitStatusKind = "modified"
	GitStatusKindDeleted    GitStatusKind = "deleted"
	GitStatusKindRenamed    GitStatusKind = "renamed"
	GitStatusKindCopied     GitStatusKind = "copied"
	GitStatusKindUntracked  GitStatusKind = "untracked"
	GitStatusKindConflicted GitStatusKind = "conflicted"
	GitStatusKindTypeChange GitStatusKind = "typechange"
	GitStatusKindUnknown    GitStatusKind = "unknown"
)

type WorkspaceGitStatusEntry struct {
	Path           string        `json:"path"`
	PreviousPath   string        `json:"previousPath,omitempty"`
	Status         GitStatusKind `json:"status"`
	IndexStatus    string        `json:"indexStatus,omitempty"`
	WorktreeStatus string        `json:"worktreeStatus,omitempty"`
	Staged         bool          `json:"staged"`
	Untracked      bool          `json:"untracked"`
	Conflicted     bool          `json:"conflicted"`
}

type GitCommitSummary struct {
	Hash        string `json:"hash"`
	ShortHash   string `json:"shortHash"`
	Subject     string `json:"subject"`
	AuthorName  string `json:"authorName,omitempty"`
	CommittedAt int64  `json:"committedAt,omitempty"`
}

// WorkspaceGitStatusResult is a successful result even when isRepo=false;
// in that case branch/root/head are omitted and all counts/entries are empty.
// For a repository the count fields are full-repository totals even when
// entries is truncated; clean means zero matching entries after applying the
// includeUntracked choice. This lets the mobile UI show "not a git repository"
// without treating it as a transport or host failure.
type WorkspaceGitStatusResult struct {
	WorkspaceID     string                    `json:"workspaceId,omitempty"`
	Cwd             string                    `json:"cwd"`
	IsRepo          bool                      `json:"isRepo"`
	Root            string                    `json:"root,omitempty"`
	Branch          string                    `json:"branch,omitempty"`
	Upstream        string                    `json:"upstream,omitempty"`
	Detached        bool                      `json:"detached"`
	Ahead           int                       `json:"ahead"`
	Behind          int                       `json:"behind"`
	Clean           bool                      `json:"clean"`
	StagedCount     int                       `json:"stagedCount"`
	ModifiedCount   int                       `json:"modifiedCount"`
	UntrackedCount  int                       `json:"untrackedCount"`
	ConflictedCount int                       `json:"conflictedCount"`
	Entries         []WorkspaceGitStatusEntry `json:"entries"`
	Truncated       bool                      `json:"truncated"`
	Head            *GitCommitSummary         `json:"head,omitempty"`
	GeneratedAt     int64                     `json:"generatedAt"`
}

type GitDiffFormat string

const (
	GitDiffFormatUnified       GitDiffFormat = "unified"
	GitDiffDefaultContextLines               = 3
	GitDiffDefaultMaxBytes                   = 256 * 1024
	// 512 KiB keeps even worst-case JSON string escaping below the existing
	// 4 MiB JSONL line cap with room for result metadata.
	GitDiffMaxBytes = 512 * 1024
)

// WorkspaceGitDiffParams requests a plain-text unified diff for the working
// tree (or staged index when staged=true). path is optional and must be a
// repository-relative path using '/' separators, not a shell glob; absolute
// paths, drive/UNC paths and '..' components are bad_params. Implementations
// must invoke git through argv/exec or a library, never by string-concatenating
// a shell command, must use literal pathspec matching (for example git's
// --literal-pathspecs or an equivalent library mode), must separate the exact
// pathspec with "--", and must disable git's octal path quoting so Chinese,
// space-containing, dash-prefixed, or other non-ASCII paths remain
// unambiguous. It must not
// execute repository-controlled external diff, textconv, filter, hook, or
// fsmonitor helpers while producing this read-only view. If the locator
// is not inside a git repository the RPC must fail (for example with
// workspace_not_repo); an empty diff string is reserved for a clean/no-change
// repository result. contextLines<=0 uses the default; maxBytes<=0 uses the
// default and larger values are clamped to GitDiffMaxBytes.
type WorkspaceGitDiffParams struct {
	WorkspaceGitLocator
	Path         string `json:"path,omitempty"`
	Staged       bool   `json:"staged,omitempty"`
	ContextLines int    `json:"contextLines,omitempty"`
	MaxBytes     int64  `json:"maxBytes,omitempty"`
}

// GitDiffFileSummary is a machine-readable companion to the text diff. Paths
// are repository-relative and '/'-separated; binary entries may report zero
// line additions/deletions because git does not count lines for binary hunks.
type GitDiffFileSummary struct {
	OldPath   string        `json:"oldPath,omitempty"`
	NewPath   string        `json:"newPath"`
	Status    GitStatusKind `json:"status"`
	Additions int           `json:"additions"`
	Deletions int           `json:"deletions"`
	Binary    bool          `json:"binary"`
}

// WorkspaceGitDiffResult carries diff as plain text only. diffBytes is the
// measured UTF-8 byte count of the complete sanitized diff text before
// truncation, so it may be larger than len(diff) when truncated=true and
// equals the returned byte length when untruncated. Host-side truncation must
// end at a UTF-8 rune boundary (preferably a line boundary); it must never emit invalid partial
// characters. The returned diff must be valid UTF-8 even when source files use
// a legacy/binary encoding; implementations must replace or escape invalid
// byte sequences deterministically rather than emitting invalid JSON text.
// There is intentionally no HTML/highlighted field: clients must render with
// textContent or structured line components, never innerHTML or
// dangerouslySetInnerHTML. relayd may relay these bytes transiently but must
// never write them to disk or logs.
type WorkspaceGitDiffResult struct {
	WorkspaceID string               `json:"workspaceId,omitempty"`
	Cwd         string               `json:"cwd"`
	Root        string               `json:"root,omitempty"`
	Path        string               `json:"path,omitempty"`
	Staged      bool                 `json:"staged"`
	Format      GitDiffFormat        `json:"format"`
	Diff        string               `json:"diff"`
	DiffBytes   int64                `json:"diffBytes"`
	Truncated   bool                 `json:"truncated"`
	Files       []GitDiffFileSummary `json:"files"`
	GeneratedAt int64                `json:"generatedAt"`
}

const (
	StatsUsageDefaultDays  = 14
	StatsUsageMaxDays      = 90
	StatsUsageModelUnknown = "unknown"
)

// StatsUsageParams selects the rolling UTC day window used by the mobile
// usage chart. endDay is the current UTC day and both startDay/endDay are
// inclusive. days<=0 means StatsUsageDefaultDays and values above
// StatsUsageMaxDays are clamped host-side.
type StatsUsageParams struct {
	Days int `json:"days,omitempty"`
}

// UsageMetrics is one aggregate bucket of turn accounting.
type UsageMetrics struct {
	InputTokens  int64   `json:"inputTokens"`
	OutputTokens int64   `json:"outputTokens"`
	CostUSD      float64 `json:"costUsd"`
	TurnCount    int64   `json:"turnCount"`
}

// UsageModelStats is aggregated by the owning session's current activeModel.
// turns has no immutable model column, so historical attribution follows the
// session's current model; StatsUsageModelUnknown groups sessions without one.
type UsageModelStats struct {
	Model        string  `json:"model"`
	InputTokens  int64   `json:"inputTokens"`
	OutputTokens int64   `json:"outputTokens"`
	CostUSD      float64 `json:"costUsd"`
	TurnCount    int64   `json:"turnCount"`
}

// UsageDayStats contains one UTC date bucket plus its per-model breakdown.
// day/startDay/endDay are YYYY-MM-DD calendar keys, not timestamps; generatedAt
// remains the Unix-millisecond timestamp used elsewhere in this contract.
type UsageDayStats struct {
	Day          string            `json:"day"`
	InputTokens  int64             `json:"inputTokens"`
	OutputTokens int64             `json:"outputTokens"`
	CostUSD      float64           `json:"costUsd"`
	TurnCount    int64             `json:"turnCount"`
	Models       []UsageModelStats `json:"models"`
}

// StatsUsageResult is shaped for mobile charts: every day in the window is
// present, including zero-usage days, so the client does not need gap filling.
// daily is ordered ascending from startDay through endDay, and each models
// list is ordered by model string for deterministic rendering. A turn belongs
// to the UTC day of startedAt. Running turns contribute to turnCount
// immediately while NULL token/cost columns aggregate as zero.
type StatsUsageResult struct {
	Days        int             `json:"days"`
	StartDay    string          `json:"startDay"`
	EndDay      string          `json:"endDay"`
	Timezone    string          `json:"timezone"`
	Totals      UsageMetrics    `json:"totals"`
	Daily       []UsageDayStats `json:"daily"`
	GeneratedAt int64           `json:"generatedAt"`
}

type NotifyProvider string

const (
	NotifyProviderBark     NotifyProvider = "bark"
	NotifyProviderFeishu   NotifyProvider = "feishu"
	NotifyProviderDingTalk NotifyProvider = "dingtalk"
	NotifyProviderTelegram NotifyProvider = "telegram"
	NotifyProviderWeCom    NotifyProvider = "wecom"
	NotifyProviderWebPush  NotifyProvider = "webpush"
	NotifyProviderWebhook  NotifyProvider = "webhook"
)

// NotifyEvents selects which host events trigger outbound notifications.
type NotifyEvents struct {
	ApprovalRequested bool `json:"approvalRequested"`
	TurnCompleted     bool `json:"turnCompleted"`
	TurnFailed        bool `json:"turnFailed"`
	// TurnCancelled is separate from failure so a deliberate user cancellation
	// can be muted without suppressing genuine failures. Older decoders safely
	// ignore this additive boolean.
	TurnCancelled   bool `json:"turnCancelled"`
	ProcessExit     bool `json:"processExit"`
	HostReconnected bool `json:"hostReconnected"`
}

// NotifyEventsPatch is the partial-update form of NotifyEvents. Nil means
// keep the stored value; a non-nil false means explicitly disable that event.
type NotifyEventsPatch struct {
	ApprovalRequested *bool `json:"approvalRequested,omitempty"`
	TurnCompleted     *bool `json:"turnCompleted,omitempty"`
	TurnFailed        *bool `json:"turnFailed,omitempty"`
	TurnCancelled     *bool `json:"turnCancelled,omitempty"`
	ProcessExit       *bool `json:"processExit,omitempty"`
	HostReconnected   *bool `json:"hostReconnected,omitempty"`
}

// NotifyConfigPatch is write-only input for notify.config.save. Secret fields
// are transported only inside the encrypted/authenticated RPC body and must
// never be logged, persisted by relayd, or echoed back in RPC results. They
// must not be placed in relay/browser endpoint URLs or browser history. The
// provider webhookUrl itself is opaque outbound configuration and may contain
// provider-required key material, so the redaction rules below still apply.
// A nil pointer means "keep the stored secret/value"; a non-nil
// empty string explicitly clears that field; provider:"" clears the provider
// and its provider-specific secrets. That clearing happens before other
// fields in the same patch are applied, so an explicit secret in the same
// request is still set; changing to another non-empty provider does not
// implicitly erase secret fields. Clients must clear unused secrets explicitly
// so a provider switch never causes surprising credential loss.
// includePreview defaults to false so
// prompts/chat text are not sent to third-party notification services.
// Provider-specific required input at enable/test time: bark/feishu/dingtalk/
// wecom/webhook require webhookUrl; telegram requires botToken+chatId;
// webpush requires webPushEndpoint+webPushAuth+webPushP256dh plus the
// host-generated VAPID key pair advertised in NotifyConfig; when webpush is
// implemented, hostd must generate and persist that pair automatically rather
// than accepting private key material through this RPC. Negative
// minTurnDurationMs values are bad_params.
type NotifyConfigPatch struct {
	Enabled    *bool           `json:"enabled,omitempty"`
	Provider   *NotifyProvider `json:"provider,omitempty"`
	WebhookURL *string         `json:"webhookUrl,omitempty"`
	// SigningSecret is the optional HMAC/signing secret used by providers such
	// as DingTalk or Feishu when the workspace robot has signature verification
	// enabled. It is independent from secrets already embedded in webhookUrl.
	SigningSecret     *string            `json:"signingSecret,omitempty"`
	BotToken          *string            `json:"botToken,omitempty"`
	ChatID            *string            `json:"chatId,omitempty"`
	WebPushEndpoint   *string            `json:"webPushEndpoint,omitempty"`
	WebPushAuth       *string            `json:"webPushAuth,omitempty"`
	WebPushP256DH     *string            `json:"webPushP256dh,omitempty"`
	Events            *NotifyEventsPatch `json:"events,omitempty"`
	MinTurnDurationMs *int64             `json:"minTurnDurationMs,omitempty"`
	// DeepLinkBaseURL is the canonical optional public PWA base URL used to
	// build session/approval links in outbound notifications. It is not secret,
	// but it must be an absolute http/https URL without userinfo, query,
	// fragment, or token; empty clears the override and hostd falls back to
	// its relay-derived web origin when one is known.
	DeepLinkBaseURL *string `json:"deepLinkBaseUrl,omitempty"`
	// PublicBaseURL is a deprecated compatibility alias for deepLinkBaseUrl
	// used by the first notify implementation. New clients must send
	// deepLinkBaseUrl. If both are present they must agree after whitespace
	// trimming; conflicting values are bad_params.
	PublicBaseURL  *string `json:"publicBaseUrl,omitempty"`
	IncludePreview *bool   `json:"includePreview,omitempty"`
}

// NotifyConfig is the redacted view returned by both notify.config.get and
// notify.config.save. Secret-bearing inputs are represented by booleans and
// hints only, while explicitly non-secret settings (event switches, public
// deep-link base, VAPID public key) may be returned in full. configured means
// every field required for the selected provider is present; it is independent
// of enabled. Hints must not expose a complete token: URL hints are limited
// to scheme+host (never path or query), while token/chat/signing-secret hints
// expose at most the final four characters.
type NotifyConfig struct {
	Enabled             bool           `json:"enabled"`
	Provider            NotifyProvider `json:"provider,omitempty"`
	Configured          bool           `json:"configured"`
	HasWebhookURL       bool           `json:"hasWebhookUrl"`
	WebhookURLHint      string         `json:"webhookUrlHint,omitempty"`
	HasSigningSecret    bool           `json:"hasSigningSecret"`
	SigningSecretHint   string         `json:"signingSecretHint,omitempty"`
	HasBotToken         bool           `json:"hasBotToken"`
	BotTokenHint        string         `json:"botTokenHint,omitempty"`
	HasChatID           bool           `json:"hasChatId"`
	ChatIDHint          string         `json:"chatIdHint,omitempty"`
	HasWebPushEndpoint  bool           `json:"hasWebPushEndpoint"`
	WebPushEndpointHint string         `json:"webPushEndpointHint,omitempty"`
	HasWebPushAuth      bool           `json:"hasWebPushAuth"`
	HasWebPushP256DH    bool           `json:"hasWebPushP256dh"`
	// WebPushVapidPublicKey is public key material, not a secret. hostd
	// generates/keeps the private key locally; the PWA needs the public key to
	// create the single active push subscription represented by the endpoint
	// and keys above. Multi-device subscriptions are a future extension.
	WebPushVapidPublicKey  string       `json:"webPushVapidPublicKey,omitempty"`
	HasWebPushVapidKeyPair bool         `json:"hasWebPushVapidKeyPair"`
	Events                 NotifyEvents `json:"events"`
	MinTurnDurationMs      int64        `json:"minTurnDurationMs"`
	IncludePreview         bool         `json:"includePreview"`
	// DeepLinkBaseURL is safe to return because validation forbids credentials,
	// query parameters and fragments; it is only the public PWA origin/path.
	DeepLinkBaseURL string `json:"deepLinkBaseUrl,omitempty"`
	// PublicBaseURL is the deprecated compatibility echo of deepLinkBaseUrl.
	// It is always the same normalized value (or empty) so first-wave clients
	// generated before the canonical spelling do not break.
	PublicBaseURL string `json:"publicBaseUrl"`
	UpdatedAt     int64  `json:"updatedAt,omitempty"`
	LastTestAt    int64  `json:"lastTestAt,omitempty"`
	LastTestOK    bool   `json:"lastTestOk"`
	// LastTestError is optional and must be redacted with the same rules as
	// hints: no webhook path/query, signing secret, bot token, chat id, or push
	// key material.
	LastTestError string `json:"lastTestError,omitempty"`
}

type NotifyConfigGetParams struct{}

type NotifyConfigGetResult struct {
	Config NotifyConfig `json:"config"`
}

type NotifyConfigSaveParams struct {
	CommandMeta
	// Config is required and must contain at least one patch field; an empty
	// patch object is a bad_params error rather than a successful no-op.
	Config NotifyConfigPatch `json:"config"`
}

type NotifyConfigSaveResult struct {
	OK     bool         `json:"ok"`
	Config NotifyConfig `json:"config"`
}

// NotifyTestParams sends a fixed, non-sensitive test notification using the
// saved configuration. It deliberately has no free-form message field so the
// RPC cannot become a covert channel for prompts/code/chat content.
type NotifyTestParams struct {
	CommandMeta
}

type NotifyTestResult struct {
	OK       bool           `json:"ok"`
	Provider NotifyProvider `json:"provider"`
	// SentAt is the completion time of the delivery attempt, including a failed
	// attempt; latencyMs is clamped non-negative clock elapsed time.
	SentAt    int64 `json:"sentAt"`
	LatencyMs int64 `json:"latencyMs"`
	// Error is a redacted delivery error. It must not contain endpoint paths,
	// queries, signing secrets, tokens, chat ids, or push keys.
	Error string `json:"error,omitempty"`
}

// Event stream vocabulary. StreamKindEvents itself is already defined in
// types.go and is intentionally not repeated here. Positive client heartbeat
// requests are clamped to this inclusive host-safe millisecond range.
const (
	EventsHeartbeatDefaultMs = 20000
	EventsHeartbeatMinMs     = 1000
	EventsHeartbeatMaxMs     = 60000
)

type EventStreamFrameType string

const (
	// Client/control frame types. auth and the authOk acknowledgment are
	// relay-facing WSS control frames; subscribe is a browser-facing duplicate
	// control frame. hostd's yamux stream is already inside the authenticated
	// host tunnel and neither receives auth nor emits authOk.
	EventStreamFrameTypeAuth      EventStreamFrameType = "auth"
	EventStreamFrameTypeAuthOK    EventStreamFrameType = "authOk"
	EventStreamFrameTypeSubscribe EventStreamFrameType = "subscribe"
	// Server data/control frame types.
	EventStreamFrameTypeJournal     EventStreamFrameType = "journal"
	EventStreamFrameTypeDelta       EventStreamFrameType = "delta"
	EventStreamFrameTypeSnapshot    EventStreamFrameType = "snapshot"
	EventStreamFrameTypeCatchUpDone EventStreamFrameType = "catchUpDone"
	EventStreamFrameTypeHeartbeat   EventStreamFrameType = "heartbeat"
	EventStreamFrameTypeError       EventStreamFrameType = "error"
)

type EventStreamLiveMessageKind string

const (
	EventStreamLiveMessageKindAgentMessage EventStreamLiveMessageKind = "agent_message"
	EventStreamLiveMessageKindAgentThought EventStreamLiveMessageKind = "agent_thought"
)

// EventStreamLiveMessage is one ephemeral, coalesced in-progress text prefix.
// It is not a durable journal event and has no seq: text is the complete
// prefix generated so far for messageId. Later delta increments continue after
// it in stream order; a later durable completed message replaces the transient
// overlay. The mobile client must replace rather than append this entry when a
// newer snapshot for the same messageId arrives.
type EventStreamLiveMessage struct {
	Kind      EventStreamLiveMessageKind `json:"kind"`
	MessageID string                     `json:"messageId"`
	Text      string                     `json:"text"`
	UpdatedAt int64                      `json:"updatedAt"`
}

// EventStreamDelta is one ephemeral coalesced text/thought increment. It is
// deliberately outside the durable journal: it has no seq, never advances a
// cursor, and is appended to the current prefix for messageId in stream order.
// When the finished message later arrives as a durable journal event using the
// same stable messageId in its payload, the client replaces the transient
// overlay with that durable rendering. textDelta is plain text, never HTML.
type EventStreamDelta struct {
	TurnID    string                     `json:"turnId,omitempty"`
	Kind      EventStreamLiveMessageKind `json:"kind"`
	MessageID string                     `json:"messageId"`
	TextDelta string                     `json:"textDelta"`
	CreatedAt int64                      `json:"createdAt"`
}

// EventStreamLiveSnapshot is the transient overlay described by the M1.5
// reconnect design. It exists because future coalesced text/thought deltas may
// not yet exist in the durable journal when a client reconnects. It never
// advances the durable sinceSeq cursor.
type EventStreamLiveSnapshot struct {
	ActiveTurnID string                   `json:"activeTurnId,omitempty"`
	Messages     []EventStreamLiveMessage `json:"messages"`
	GeneratedAt  int64                    `json:"generatedAt"`
}

// EventsSubscribeHead is the logical subscription head. It is always the
// one-line JSONL header relayd writes after opening a yamux stream of kind
// StreamKindEvents. The browser relay endpoint is an idempotent GET for both
// SSE and WebSocket upgrade, so the scalar subscription fields are carried as
// query parameters there; sessionId/sinceSeq are not credentials, while token
// keys are explicitly forbidden in the URL. A browser WSS client may also
// send a subscribe text frame after auth for forward compatibility; relayd
// treats the URL subscription as authoritative and accepts that frame only
// when every supplied field matches it exactly. kind must always be "events"
// on the host stream; type should be "subscribe" in a browser-facing JSON
// subscribe frame and may be omitted inside hostd's yamux head.
// sessionId is required. sinceSeq is the last durable seq the client has
// already applied, so catch-up is exclusive and emits seq>sinceSeq; 0 or
// negative requests a complete durable replay from the beginning, streamed in
// bounded pages rather than truncated to a host-side fixed row cap. A
// sinceSeq ahead of the session's current durable lastSeq cannot be honored
// without a gap and must produce a terminal invalid_cursor error so the client
// resynchronizes instead of silently skipping events.
// heartbeatIntervalMs zero means EventsHeartbeatDefaultMs; negative values
// are bad_params and positive values are clamped to [EventsHeartbeatMinMs,
// EventsHeartbeatMaxMs]. includeSnapshot requests the ephemeral live overlay
// when one exists; it never requests HTML. Host-wide multi-session
// subscriptions are a future extension, not part of this frame version.
type EventsSubscribeHead struct {
	Kind                string               `json:"kind"`
	Type                EventStreamFrameType `json:"type,omitempty"`
	SessionID           string               `json:"sessionId"`
	SinceSeq            int64                `json:"sinceSeq,omitempty"`
	IncludeSnapshot     bool                 `json:"includeSnapshot,omitempty"`
	HeartbeatIntervalMs int64                `json:"heartbeatIntervalMs,omitempty"`
}

// EventsWSSAuthFrame is the first browser-to-relay WebSocket message when the
// connection cannot use an Authorization header or secure same-origin cookie.
// It exists specifically so owner/device tokens never appear in a query string
// or browser URL history. The token is write-only transport input: relayd must
// not log or persist it, must not open/forward the host event stream before
// successful authentication, and must close the socket when the first message
// is not a valid auth frame. hostd never receives this frame. SSE clients
// should instead use streaming fetch with an Authorization header.
type EventsWSSAuthFrame struct {
	Type  EventStreamFrameType `json:"type"` // EventStreamFrameTypeAuth
	Token string               `json:"token"`
}

// EventStreamFrame is the server-to-client JSON object shape used for:
//   - hostd yamux StreamKindEvents: one compact JSON object per line (JSONL);
//   - browser WSS server messages: one text message per object;
//   - browser SSE: event:<type> plus data:<the same JSON object>.
//
// Browser-to-relay auth/subscribe input uses EventsWSSAuthFrame and
// EventsSubscribeHead, not this frame type.
//
// journal frames carry one durable JournalEvent in event and set lastSeq
// equal to event.seq; durable catch-up is always emitted as journal frames,
// never silently replaced by a snapshot.
// delta frames carry one ephemeral text increment in delta. When the
// subscriber asked for includeSnapshot, snapshot frames carry the ephemeral
// live overlay in live. None of these forms is HTML. Frames belonging to one
// session never move durable seq backwards. catchUpDone is a synchronization
// barrier whose sinceSeq is the effective non-negative cursor actually used
// and whose lastSeq is the durable high-watermark selected when catch-up
// began: every durable event through lastSeq that belongs to the subscription
// has been emitted before it, while later journal frames are live/post-barrier
// events. A live snapshot is an overlay at its position in the stream and never
// advances the durable cursor. For a new subscription, implementations must
// not emit delta frames before catchUpDone; increments generated during
// catch-up are folded into the live snapshot or buffered until after the
// barrier. When a reconnect snapshot exists it is emitted immediately after
// catchUpDone and before the first post-barrier journal/delta frame, so the
// client has a deterministic transient base. heartbeat frames carry
// serverTime/lastSeq, where lastSeq is the latest durable seq already emitted
// on this stream; heartbeats never alter cursors.
// error frames are terminal when terminal=true; their messages must be fixed
// diagnostic text without event payloads, secrets, or host-local paths.
//
// relayd must treat event/snapshot payloads as opaque transient bytes. It must
// never persist, log, index, or otherwise write prompt/code/diff/image/chat
// content to disk.
type EventStreamFrame struct {
	Type                EventStreamFrameType     `json:"type"`
	SessionID           string                   `json:"sessionId,omitempty"`
	Event               *JournalEvent            `json:"event,omitempty"`
	Delta               *EventStreamDelta        `json:"delta,omitempty"`
	Live                *EventStreamLiveSnapshot `json:"live,omitempty"`
	SinceSeq            int64                    `json:"sinceSeq,omitempty"`
	LastSeq             int64                    `json:"lastSeq,omitempty"`
	ServerTime          int64                    `json:"serverTime"`
	HeartbeatIntervalMs int64                    `json:"heartbeatIntervalMs,omitempty"`
	Code                string                   `json:"code,omitempty"`
	Message             string                   `json:"message,omitempty"`
	Terminal            bool                     `json:"terminal,omitempty"`
}
