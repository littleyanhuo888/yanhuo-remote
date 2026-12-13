package store

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"time"
)

const (
	// DefaultJournalPageLimit is the mobile history page size used when the
	// caller passes a non-positive limit.
	DefaultJournalPageLimit = 50
	// MaxJournalPageLimit bounds a single history page so a mobile client cannot
	// accidentally request an unbounded journal through this API.
	MaxJournalPageLimit = 200
	// MaxJournalBlobBytes bounds blob reads before they are materialized in memory
	// and then again in an RPC JSON response.
	MaxJournalBlobBytes int64 = 32 << 20

	// DefaultUsageStatsDays is the mobile usage chart's default window.
	DefaultUsageStatsDays = 14
	// MaxUsageStatsDays keeps usage aggregation bounded regardless of client input.
	MaxUsageStatsDays = 90
	// UsageModelUnknown groups turns whose owning session currently has no model.
	UsageModelUnknown = "unknown"
)

var (
	ErrJournalEventNotFound  = errors.New("store: journal event not found")
	ErrJournalBlobNotFound   = errors.New("store: journal blob not found")
	ErrUnsafeJournalBlobPath = errors.New("store: unsafe journal blob path")
	ErrJournalBlobTooLarge   = errors.New("store: journal blob too large")
)

// JournalPage is a backwards pagination window. Events are always ascending by
// seq even though the underlying query reads the page backwards.
type JournalPage struct {
	Events  []JournalEvent `json:"events"`
	HasMore bool           `json:"hasMore"`
}

// JournalBefore returns the page of events immediately older than beforeSeq.
// A beforeSeq <= 0 starts at the newest event. The result is ordered by
// ascending seq, and HasMore is true when at least one older event remains.
//
// Unlike JournalSince, this method deliberately does not read large blob files:
// events only expose HasBlob, and callers use JournalBlob to fetch the content
// through the path-confinement checks. This keeps history pages bounded and
// avoids adding another unchecked host-file read path.
func (s *Store) JournalBefore(ctx context.Context, sessionID string, beforeSeq int64, limit int) (*JournalPage, error) {
	if sessionID == "" {
		return nil, fmt.Errorf("store: session id is required")
	}
	if limit <= 0 {
		limit = DefaultJournalPageLimit
	}
	if limit > MaxJournalPageLimit {
		limit = MaxJournalPageLimit
	}

	query := `SELECT session_id, seq, turn_id, event_type, payload_json, large_blob_path, created_at
		FROM journal_events WHERE session_id = ?`
	args := []any{sessionID}
	if beforeSeq > 0 {
		query += ` AND seq < ?`
		args = append(args, beforeSeq)
	}
	query += ` ORDER BY seq DESC LIMIT ?`
	args = append(args, limit+1)

	rows, err := s.db.QueryContext(ctx, query, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	newestFirst := []JournalEvent{}
	for rows.Next() {
		ev, err := scanMobileJournalEvent(rows)
		if err != nil {
			return nil, err
		}
		newestFirst = append(newestFirst, ev)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}

	hasMore := len(newestFirst) > limit
	if hasMore {
		newestFirst = newestFirst[:limit]
	}
	events := make([]JournalEvent, 0, len(newestFirst))
	for i := len(newestFirst) - 1; i >= 0; i-- {
		events = append(events, newestFirst[i])
	}
	return &JournalPage{Events: events, HasMore: hasMore}, nil
}

func scanMobileJournalEvent(scanner sessionScanner) (JournalEvent, error) {
	var ev JournalEvent
	var turnID, blobPath sql.NullString
	err := scanner.Scan(&ev.SessionID, &ev.Seq, &turnID, &ev.EventType, &ev.PayloadJSON, &blobPath, &ev.CreatedAt)
	if err != nil {
		return JournalEvent{}, err
	}
	ev.TurnID = turnID.String
	ev.LargeBlobPath = blobPath.String
	ev.HasBlob = blobPath.Valid && blobPath.String != ""
	return ev, nil
}

// JournalBlobContent is the safe RPC-facing representation of a blob. It
// intentionally has no filesystem path field.
type JournalBlobContent struct {
	SessionID   string `json:"sessionId"`
	Seq         int64  `json:"seq"`
	PayloadJSON string `json:"payloadJson"`
	SizeBytes   int64  `json:"sizeBytes"`
}

// JournalBlob reads the large payload associated with one journal row. blobDir
// is passed explicitly because Store does not own runtime configuration. Both
// absolute paths using the configured blobDir spelling and root-relative legacy
// paths are accepted; every path is lexically confined first and then opened
// through os.Root so symlink races and traversal attempts cannot escape blobDir.
func (s *Store) JournalBlob(ctx context.Context, sessionID string, seq int64, blobDir string) (*JournalBlobContent, error) {
	if sessionID == "" {
		return nil, fmt.Errorf("store: session id is required")
	}
	if seq <= 0 {
		return nil, fmt.Errorf("store: journal seq must be positive")
	}
	if blobDir == "" {
		return nil, fmt.Errorf("store: blob dir is required")
	}

	var blobPath sql.NullString
	err := s.db.QueryRowContext(ctx,
		`SELECT large_blob_path FROM journal_events WHERE session_id = ? AND seq = ?`,
		sessionID, seq).Scan(&blobPath)
	if err == sql.ErrNoRows {
		return nil, ErrJournalEventNotFound
	}
	if err != nil {
		return nil, err
	}
	if !blobPath.Valid || blobPath.String == "" {
		return nil, ErrJournalBlobNotFound
	}

	data, err := readJournalBlobWithinDir(blobDir, blobPath.String, MaxJournalBlobBytes)
	if err != nil {
		return nil, err
	}
	return &JournalBlobContent{
		SessionID:   sessionID,
		Seq:         seq,
		PayloadJSON: string(data),
		SizeBytes:   int64(len(data)),
	}, nil
}

func readJournalBlobWithinDir(blobDir, storedPath string, maxBytes int64) ([]byte, error) {
	if containsDotDotComponent(storedPath) {
		return nil, ErrUnsafeJournalBlobPath
	}

	rootAbs, err := filepath.Abs(blobDir)
	if err != nil {
		return nil, ErrUnsafeJournalBlobPath
	}
	rootAbs = filepath.Clean(rootAbs)

	var candidate string
	if isAbsoluteHostPath(storedPath) {
		candidate = filepath.Clean(storedPath)
	} else {
		// Older rows may contain root-relative paths. Treating them as relative
		// to blobDir is safe because the confinement check below still applies;
		// volume-relative forms such as "C:foo" are rejected as ambiguous.
		if filepath.VolumeName(storedPath) != "" {
			return nil, ErrUnsafeJournalBlobPath
		}
		candidate = filepath.Join(rootAbs, storedPath)
	}
	candidate, err = filepath.Abs(candidate)
	if err != nil {
		return nil, ErrUnsafeJournalBlobPath
	}
	candidate = filepath.Clean(candidate)

	// Perform the confinement check before touching the filesystem so an absolute
	// outside path is rejected as unsafe even when blobDir is missing. The check
	// intentionally uses the configured spelling of blobDir rather than accepting
	// alternate aliases: runtime writers and RPC readers share one configured path,
	// and a narrower interpretation leaves less room for symlink confusion.
	rel, inside := relativePathWithin(rootAbs, candidate)
	if !inside {
		return nil, ErrUnsafeJournalBlobPath
	}

	root, err := os.OpenRoot(rootAbs)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil, ErrJournalBlobNotFound
		}
		return nil, ErrUnsafeJournalBlobPath
	}
	defer root.Close()

	file, err := root.Open(rel)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil, ErrJournalBlobNotFound
		}
		// os.Root rejects symlink escape attempts with platform-specific errors.
		// Fail closed without echoing any host filesystem path to callers.
		return nil, ErrUnsafeJournalBlobPath
	}
	defer file.Close()

	info, err := file.Stat()
	if err != nil {
		return nil, ErrUnsafeJournalBlobPath
	}
	if !info.Mode().IsRegular() {
		return nil, ErrUnsafeJournalBlobPath
	}
	if maxBytes > 0 && info.Size() > maxBytes {
		return nil, ErrJournalBlobTooLarge
	}

	reader := io.Reader(file)
	if maxBytes > 0 {
		reader = io.LimitReader(file, maxBytes+1)
	}
	data, err := io.ReadAll(reader)
	if err != nil {
		return nil, ErrUnsafeJournalBlobPath
	}
	if maxBytes > 0 && int64(len(data)) > maxBytes {
		return nil, ErrJournalBlobTooLarge
	}
	return data, nil
}

func isAbsoluteHostPath(path string) bool {
	// On Windows filepath.IsAbs intentionally rejects rooted paths without a
	// volume (for example `\tmp\x`). Treat every leading slash as host-rooted
	// anyway; otherwise such a path would be reinterpreted as blobDir-relative.
	return filepath.IsAbs(path) || strings.HasPrefix(path, `/`) || strings.HasPrefix(path, `\`)
}

func containsDotDotComponent(path string) bool {
	for _, part := range strings.FieldsFunc(path, func(r rune) bool { return r == '/' || r == '\\' }) {
		if part == ".." {
			return true
		}
	}
	return false
}

func relativePathWithin(root, path string) (string, bool) {
	rel, err := filepath.Rel(root, path)
	if err != nil {
		return "", false
	}
	if rel == ".." || filepath.IsAbs(rel) || strings.HasPrefix(rel, ".."+string(filepath.Separator)) {
		return "", false
	}
	return filepath.Clean(rel), true
}

// UpdateSessionMetaInput uses pointers so an RPC caller can distinguish an
// omitted field from an intentional false/empty value. Archived true archives
// the session; Archived false clears archived_at.
type UpdateSessionMetaInput struct {
	Title    *string `json:"title,omitempty"`
	Pinned   *bool   `json:"pinned,omitempty"`
	Archived *bool   `json:"archived,omitempty"`
}

// UpdateSessionMeta updates mobile list metadata and always touches updated_at
// so list ordering reflects the management action. It returns the refreshed row.
func (s *Store) UpdateSessionMeta(ctx context.Context, id string, in UpdateSessionMetaInput) (*Session, error) {
	if in.Title == nil && in.Pinned == nil && in.Archived == nil {
		return nil, fmt.Errorf("store: at least one session metadata field is required")
	}
	now := time.Now().UnixMilli()
	sets := []string{`updated_at = ?`}
	args := []any{now}

	if in.Title != nil {
		sets = append(sets, `title = ?`)
		args = append(args, nullString(*in.Title))
	}
	if in.Pinned != nil {
		pinned := 0
		if *in.Pinned {
			pinned = 1
		}
		sets = append(sets, `pinned = ?`)
		args = append(args, pinned)
	}
	if in.Archived != nil {
		if *in.Archived {
			// Repeated archive calls keep the original archive timestamp.
			sets = append(sets, `archived_at = COALESCE(archived_at, ?)`)
			args = append(args, now)
		} else {
			sets = append(sets, `archived_at = NULL`)
		}
	}

	args = append(args, id)
	res, err := s.db.ExecContext(ctx,
		`UPDATE sessions SET `+strings.Join(sets, `, `)+` WHERE id = ?`, args...)
	if err != nil {
		return nil, err
	}
	if n, err := res.RowsAffected(); err != nil {
		return nil, err
	} else if n == 0 {
		return nil, ErrSessionNotFound
	}
	return s.GetSession(ctx, id)
}

// Workspace is the mobile-facing view of a local workspace. LastActiveAt is
// derived from the newest session update because the workspaces table itself has
// no updated_at column.
type Workspace struct {
	ID           string `json:"id"`
	ProjectID    string `json:"projectId"`
	Name         string `json:"name"`
	CwdPath      string `json:"cwdPath"`
	GitBranch    string `json:"gitBranch,omitempty"`
	IsWorktree   bool   `json:"isWorktree"`
	PolicyMode   string `json:"policyMode"`
	ArchivedAt   int64  `json:"archivedAt,omitempty"`
	LastActiveAt int64  `json:"lastActiveAt,omitempty"`
}

// ListWorkspaces returns all workspaces, unarchived first. Active workspaces
// are ordered by latest session activity and archived workspaces by archive
// time; name and id are deterministic tie breakers.
func (s *Store) ListWorkspaces(ctx context.Context) ([]*Workspace, error) {
	rows, err := s.db.QueryContext(ctx,
		`SELECT w.id, w.project_id, w.name, w.cwd_path, w.git_branch, w.is_worktree, w.policy_mode, w.archived_at,
			COALESCE(MAX(s.updated_at), 0) AS last_active_at
		 FROM workspaces w
		 LEFT JOIN sessions s ON s.workspace_id = w.id
		 GROUP BY w.id, w.project_id, w.name, w.cwd_path, w.git_branch, w.is_worktree, w.policy_mode, w.archived_at`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	out := []*Workspace{}
	for rows.Next() {
		var ws Workspace
		var gitBranch, policyMode sql.NullString
		var archivedAt sql.NullInt64
		var isWorktree int
		if err := rows.Scan(&ws.ID, &ws.ProjectID, &ws.Name, &ws.CwdPath, &gitBranch, &isWorktree, &policyMode, &archivedAt, &ws.LastActiveAt); err != nil {
			return nil, err
		}
		ws.GitBranch = gitBranch.String
		ws.PolicyMode = policyMode.String
		ws.IsWorktree = isWorktree != 0
		if archivedAt.Valid {
			ws.ArchivedAt = archivedAt.Int64
		}
		out = append(out, &ws)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}

	sort.SliceStable(out, func(i, j int) bool {
		a, b := out[i], out[j]
		aArchived, bArchived := a.ArchivedAt != 0, b.ArchivedAt != 0
		if aArchived != bArchived {
			return !aArchived
		}
		aTime, bTime := a.LastActiveAt, b.LastActiveAt
		if aArchived {
			aTime, bTime = a.ArchivedAt, b.ArchivedAt
		}
		if aTime != bTime {
			return aTime > bTime
		}
		aName, bName := strings.ToLower(a.Name), strings.ToLower(b.Name)
		if aName != bName {
			return aName < bName
		}
		if a.Name != b.Name {
			return a.Name < b.Name
		}
		return a.ID < b.ID
	})
	return out, nil
}

// UsageMetrics is one aggregate bucket of turn usage.
type UsageMetrics struct {
	InputTokens  int64   `json:"inputTokens"`
	OutputTokens int64   `json:"outputTokens"`
	CostUSD      float64 `json:"costUsd"`
	TurnCount    int64   `json:"turnCount"`
}

// UsageModelStats is aggregated by the owning session's current active_model.
type UsageModelStats struct {
	Model        string  `json:"model"`
	InputTokens  int64   `json:"inputTokens"`
	OutputTokens int64   `json:"outputTokens"`
	CostUSD      float64 `json:"costUsd"`
	TurnCount    int64   `json:"turnCount"`
}

// UsageDayStats contains a complete UTC day plus its per-model breakdown.
type UsageDayStats struct {
	Day          string            `json:"day"`
	InputTokens  int64             `json:"inputTokens"`
	OutputTokens int64             `json:"outputTokens"`
	CostUSD      float64           `json:"costUsd"`
	TurnCount    int64             `json:"turnCount"`
	Models       []UsageModelStats `json:"models"`
}

// UsageStatsResult is shaped for mobile charts: every day in the window exists,
// even when it has no turns, so a 14-day chart needs no client-side gap filling.
type UsageStatsResult struct {
	Days     int             `json:"days"`
	StartDay string          `json:"startDay"`
	EndDay   string          `json:"endDay"`
	Timezone string          `json:"timezone"`
	Totals   UsageMetrics    `json:"totals"`
	Daily    []UsageDayStats `json:"daily"`
}

// UsageStats aggregates turns by UTC day and by sessions.active_model. turns has
// no immutable model column, so historical rows follow the session's current
// active_model; this is the closest attribution supported by the schema.
func (s *Store) UsageStats(ctx context.Context, days int) (*UsageStatsResult, error) {
	if days <= 0 {
		days = DefaultUsageStatsDays
	}
	if days > MaxUsageStatsDays {
		days = MaxUsageStatsDays
	}

	now := time.Now().UTC()
	endDay := time.Date(now.Year(), now.Month(), now.Day(), 0, 0, 0, 0, time.UTC)
	startDay := endDay.AddDate(0, 0, -(days - 1))
	startMs := startDay.UnixMilli()
	endMs := endDay.AddDate(0, 0, 1).UnixMilli()

	result := &UsageStatsResult{
		Days:     days,
		StartDay: startDay.Format("2006-01-02"),
		EndDay:   endDay.Format("2006-01-02"),
		Timezone: "UTC",
		Daily:    make([]UsageDayStats, 0, days),
	}
	dayIndex := make(map[string]int, days)
	for i := 0; i < days; i++ {
		day := startDay.AddDate(0, 0, i).Format("2006-01-02")
		dayIndex[day] = i
		result.Daily = append(result.Daily, UsageDayStats{Day: day, Models: []UsageModelStats{}})
	}

	rows, err := s.db.QueryContext(ctx,
		`SELECT date(t.started_at / 1000, 'unixepoch') AS day,
			COALESCE(NULLIF(s.active_model, ''), ?) AS model,
			COALESCE(SUM(t.input_tokens), 0) AS input_tokens,
			COALESCE(SUM(t.output_tokens), 0) AS output_tokens,
			COALESCE(SUM(t.cost_usd), 0) AS cost_usd,
			COUNT(1) AS turn_count
		 FROM turns t
		 LEFT JOIN sessions s ON s.id = t.session_id
		 WHERE t.started_at >= ? AND t.started_at < ?
		 GROUP BY day, model
		 ORDER BY day ASC, model ASC`,
		UsageModelUnknown, startMs, endMs)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	for rows.Next() {
		var day string
		var model UsageModelStats
		if err := rows.Scan(&day, &model.Model, &model.InputTokens, &model.OutputTokens, &model.CostUSD, &model.TurnCount); err != nil {
			return nil, err
		}
		idx, ok := dayIndex[day]
		if !ok {
			continue
		}
		bucket := &result.Daily[idx]
		bucket.Models = append(bucket.Models, model)
		bucket.InputTokens += model.InputTokens
		bucket.OutputTokens += model.OutputTokens
		bucket.CostUSD += model.CostUSD
		bucket.TurnCount += model.TurnCount
		result.Totals.InputTokens += model.InputTokens
		result.Totals.OutputTokens += model.OutputTokens
		result.Totals.CostUSD += model.CostUSD
		result.Totals.TurnCount += model.TurnCount
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}

	for i := range result.Daily {
		models := result.Daily[i].Models
		sort.SliceStable(models, func(a, b int) bool { return models[a].Model < models[b].Model })
	}
	return result, nil
}
