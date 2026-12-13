package runtime

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"path"
	"path/filepath"
	"reflect"
	goruntime "runtime"
	"sort"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"yanhuo-remote-v2/internal/protocol"
	"yanhuo-remote-v2/internal/store"
	"yanhuo-remote-v2/internal/supervisor"
)

// ListWorkspaces implements workspaces.list. Filtering is applied after the
// store's canonical ordering, which is equivalent to applying it before that
// ordering because the comparator has no dependency on the query.
func (rt *Runtime) ListWorkspaces(ctx context.Context, params protocol.WorkspacesListParams) (*protocol.WorkspacesListResult, error) {
	if rt == nil || rt.store == nil {
		return nil, workspaceErrorf("store_error", "runtime store is unavailable")
	}
	limit := params.Limit
	if limit <= 0 {
		limit = protocol.WorkspacesListDefaultLimit
	}
	if limit > protocol.WorkspacesListMaxLimit {
		limit = protocol.WorkspacesListMaxLimit
	}

	workspaces, err := rt.store.ListWorkspaces(ctx)
	if err != nil {
		return nil, workspaceErrorf("store_error", "list workspaces: %v", err)
	}
	sessions, err := rt.store.ListSessions(ctx, store.ListSessionsFilter{})
	if err != nil {
		return nil, workspaceErrorf("store_error", "list sessions for workspace counts: %v", err)
	}

	type workspaceSessionCounts struct {
		total  int64
		active int64
	}
	counts := make(map[string]workspaceSessionCounts, len(workspaces))
	for _, sess := range sessions {
		if sess == nil {
			continue
		}
		bucket := counts[sess.WorkspaceID]
		bucket.total++
		if sess.Status == store.SessionStatusActive {
			bucket.active++
		}
		counts[sess.WorkspaceID] = bucket
	}

	query := strings.ToLower(params.Query)
	matched := make([]*store.Workspace, 0, len(workspaces))
	for _, ws := range workspaces {
		if ws == nil {
			continue
		}
		if !params.IncludeArchived && ws.ArchivedAt != 0 {
			continue
		}
		if query != "" {
			if !strings.Contains(strings.ToLower(ws.ID), query) &&
				!strings.Contains(strings.ToLower(ws.Name), query) &&
				!strings.Contains(strings.ToLower(ws.CwdPath), query) {
				continue
			}
		}
		matched = append(matched, ws)
	}

	offset := params.Offset
	if offset < 0 {
		offset = 0
	}
	if offset >= len(matched) {
		matched = matched[:0]
	} else if offset > 0 {
		matched = matched[offset:]
	}
	hasMore := len(matched) > limit
	if hasMore {
		matched = matched[:limit]
	}
	out := make([]protocol.WorkspaceSummary, 0, len(matched))
	for _, ws := range matched {
		bucket := counts[ws.ID]
		out = append(out, protocol.WorkspaceSummary{
			ID:                 ws.ID,
			ProjectID:          ws.ProjectID,
			Name:               ws.Name,
			CwdPath:            ws.CwdPath,
			GitBranch:          ws.GitBranch,
			IsWorktree:         ws.IsWorktree,
			PolicyMode:         protocol.WorkspacePolicyMode(ws.PolicyMode),
			ArchivedAt:         ws.ArchivedAt,
			LastActiveAt:       ws.LastActiveAt,
			SessionCount:       bucket.total,
			ActiveSessionCount: bucket.active,
		})
	}
	return &protocol.WorkspacesListResult{Workspaces: out, HasMore: hasMore}, nil
}

// workspaceCanonicalHostAbsolutePath validates a host-local absolute path
// before filepath.Abs is allowed to bind relative forms to hostd's process
// working directory. In particular, Windows drive-relative paths ("C:foo")
// and current-drive-rooted paths (`\foo`) are rejected rather than silently
// reinterpreted. A bare drive letter ("C:") is the mobile drive-picker root
// spelling and is canonicalized to that drive's root.
func workspaceCanonicalHostAbsolutePath(input string) (string, error) {
	if strings.TrimSpace(input) == "" {
		return "", fmt.Errorf("path is empty")
	}
	if strings.IndexByte(input, 0) >= 0 {
		return "", fmt.Errorf("path contains a NUL byte")
	}
	if goruntime.GOOS == "windows" && len(input) == 2 && input[1] == ':' {
		first := input[0]
		if (first >= 'a' && first <= 'z') || (first >= 'A' && first <= 'Z') {
			input += `\`
		}
	}
	if !filepath.IsAbs(input) {
		return "", fmt.Errorf("path must be an absolute host path")
	}
	abs, err := filepath.Abs(filepath.Clean(input))
	if err != nil {
		return "", err
	}
	return filepath.Clean(abs), nil
}

func workspaceValidateExistingHostDirectory(input string) (string, error) {
	abs, err := workspaceCanonicalHostAbsolutePath(input)
	if err != nil {
		return "", err
	}
	st, err := os.Stat(abs)
	if err != nil {
		return "", err
	}
	if !st.IsDir() {
		return "", fmt.Errorf("cwd is not a directory: %s", abs)
	}
	return abs, nil
}

// ListDirectory implements fs.list. The input path is treated exclusively as
// a JSON string and passed to filepath/os APIs; no shell ever participates in
// path resolution or directory enumeration.
func (rt *Runtime) ListDirectory(ctx context.Context, params protocol.FSListParams) (*protocol.FSListResult, error) {
	// The filesystem operation is host-local and does not require runtime state.
	_ = rt
	select {
	case <-ctx.Done():
		return nil, ctx.Err()
	default:
	}

	input := params.Path
	if strings.TrimSpace(input) == "" {
		home, err := os.UserHomeDir()
		if err != nil {
			return nil, workspaceErrorf("fs_error", "cannot resolve user home: %v", err)
		}
		input = home
	}
	abs, err := workspaceCanonicalHostAbsolutePath(input)
	if err != nil {
		return nil, workspaceErrorf("bad_params", "invalid path: %v", err)
	}
	info, err := os.Stat(abs)
	if err != nil {
		return nil, workspaceErrorf("fs_error", "cannot access directory: %v", err)
	}
	if !info.IsDir() {
		return nil, workspaceErrorf("bad_params", "path is not a directory")
	}

	limit := params.Limit
	if limit <= 0 {
		limit = protocol.FSListDefaultLimit
	}
	if limit > protocol.FSListMaxLimit {
		limit = protocol.FSListMaxLimit
	}

	entries, err := workspaceReadDirectoryEntries(ctx, abs, params.ShowHidden, params.DirectoriesOnly)
	if err != nil {
		return nil, err
	}
	workspaceSortFSEntries(entries)

	offset := params.Offset
	if offset < 0 {
		offset = 0
	}
	if offset >= len(entries) {
		entries = entries[:0]
	} else if offset > 0 {
		entries = entries[offset:]
	}
	hasMore := len(entries) > limit
	if hasMore {
		entries = entries[:limit]
	}
	// Do not let a small returned page pin the backing array of a very large
	// directory scan. The scan itself is unavoidably O(entries) because the
	// contract requires global sorting before offset/limit.
	entries = append([]protocol.FSEntry{}, entries...)

	parent := filepath.Dir(abs)
	parentPath := ""
	if parent != abs && parent != "." {
		parentPath = parent
	}
	return &protocol.FSListResult{
		Path:        abs,
		ParentPath:  parentPath,
		Entries:     entries,
		Roots:       workspaceFilesystemRoots(),
		HasMore:     hasMore,
		GeneratedAt: time.Now().UnixMilli(),
	}, nil
}

func workspaceReadDirectoryEntries(ctx context.Context, dir string, showHidden, directoriesOnly bool) ([]protocol.FSEntry, error) {
	file, err := os.Open(dir)
	if err != nil {
		return nil, workspaceErrorf("fs_error", "cannot open directory: %v", err)
	}
	defer file.Close()

	entries := make([]protocol.FSEntry, 0)
	var readErr error
	for {
		select {
		case <-ctx.Done():
			return nil, ctx.Err()
		default:
		}
		batch, err := file.ReadDir(128)
		for _, item := range batch {
			entry := workspaceBuildFSEntry(dir, item)
			if entry.Hidden && !showHidden {
				continue
			}
			if directoriesOnly && entry.Kind != protocol.FSEntryKindDirectory {
				continue
			}
			entries = append(entries, entry)
		}
		if errors.Is(err, io.EOF) {
			readErr = nil
			break
		}
		if err != nil {
			readErr = err
			break
		}
		if len(batch) == 0 {
			break
		}
	}
	if readErr != nil && len(entries) == 0 {
		return nil, workspaceErrorf("fs_error", "cannot read directory: %v", readErr)
	}
	// A late directory-read error after a successful batch is intentionally
	// non-fatal: the mobile picker receives the readable prefix rather than
	// losing the whole directory because of one bad filesystem object.
	return entries, nil
}

func workspaceBuildFSEntry(parent string, item os.DirEntry) protocol.FSEntry {
	kind := protocol.FSEntryKindOther
	modeType := item.Type()
	switch {
	case modeType&os.ModeSymlink != 0:
		kind = protocol.FSEntryKindSymlink
	case item.IsDir():
		kind = protocol.FSEntryKindDirectory
	case modeType == 0 || modeType.IsRegular():
		kind = protocol.FSEntryKindFile
	}

	entry := protocol.FSEntry{
		Name: item.Name(),
		Path: filepath.Join(parent, item.Name()),
		Kind: kind,
	}
	info, err := item.Info()
	if err != nil {
		// Broken symlinks, permission-denied stat calls and transiently deleted
		// files still get their name/kind when the directory entry supplied it.
		// They simply lack metadata instead of failing the complete listing.
		entry.Hidden = strings.HasPrefix(item.Name(), ".")
		return entry
	}
	entry.SizeBytes = info.Size()
	entry.ModifiedAt = info.ModTime().UnixMilli()
	entry.Hidden = workspaceIsHiddenEntry(info, item.Name())
	entry.ReadOnly = workspaceIsReadOnlyEntry(info)
	return entry
}

func workspaceIsHiddenEntry(info os.FileInfo, name string) bool {
	if strings.HasPrefix(name, ".") {
		return true
	}
	if attrs, ok := workspaceWindowsFileAttributes(info); ok {
		const fileAttributeHidden = 0x2
		return attrs&fileAttributeHidden != 0
	}
	return false
}

func workspaceIsReadOnlyEntry(info os.FileInfo) bool {
	if attrs, ok := workspaceWindowsFileAttributes(info); ok {
		const fileAttributeReadonly = 0x1
		return attrs&fileAttributeReadonly != 0
	}
	return info.Mode().Perm()&0o222 == 0
}

// workspaceWindowsFileAttributes extracts Win32 FileAttributes without naming
// syscall.Win32FileAttributeData, keeping this file compilable on Unix. On
// Windows os.FileInfo.Sys() has that shape; on Unix the field is absent.
func workspaceWindowsFileAttributes(info os.FileInfo) (uint64, bool) {
	if goruntime.GOOS != "windows" || info == nil {
		return 0, false
	}
	value := reflect.ValueOf(info.Sys())
	for value.IsValid() && value.Kind() == reflect.Pointer {
		if value.IsNil() {
			return 0, false
		}
		value = value.Elem()
	}
	if !value.IsValid() || value.Kind() != reflect.Struct {
		return 0, false
	}
	field := value.FieldByName("FileAttributes")
	if !field.IsValid() {
		return 0, false
	}
	switch field.Kind() {
	case reflect.Uint, reflect.Uint8, reflect.Uint16, reflect.Uint32, reflect.Uint64:
		return field.Uint(), true
	case reflect.Int, reflect.Int8, reflect.Int16, reflect.Int32, reflect.Int64:
		return uint64(field.Int()), true
	default:
		return 0, false
	}
}

func workspaceSortFSEntries(entries []protocol.FSEntry) {
	type workspaceSortableFSEntry struct {
		entry    protocol.FSEntry
		foldName string
	}
	items := make([]workspaceSortableFSEntry, len(entries))
	for i, entry := range entries {
		items[i] = workspaceSortableFSEntry{entry: entry, foldName: strings.ToLower(entry.Name)}
	}
	sort.SliceStable(items, func(i, j int) bool {
		a, b := items[i], items[j]
		aDir, bDir := a.entry.Kind == protocol.FSEntryKindDirectory, b.entry.Kind == protocol.FSEntryKindDirectory
		if aDir != bDir {
			return aDir
		}
		if a.foldName != b.foldName {
			return a.foldName < b.foldName
		}
		if a.entry.Name != b.entry.Name {
			return a.entry.Name < b.entry.Name
		}
		return a.entry.Path < b.entry.Path
	})
	for i := range items {
		entries[i] = items[i].entry
	}
}

// workspaceFilesystemRoots is deliberately portable across the single
// cross-compiled runtime file. os.Stat cannot distinguish fixed drives from
// removable, substituted, or network-mapped letters without Windows-specific
// volume APIs, so this is a best-effort list of currently accessible roots.
func workspaceFilesystemRoots() []protocol.FSEntry {
	if goruntime.GOOS != "windows" {
		return nil
	}
	roots := make([]protocol.FSEntry, 0, 4)
	for letter := byte('A'); letter <= byte('Z'); letter++ {
		rootPath := string([]byte{letter, ':', '\\'})
		info, err := os.Stat(rootPath)
		if err != nil || !info.IsDir() {
			continue
		}
		roots = append(roots, protocol.FSEntry{
			Name:       rootPath,
			Path:       rootPath,
			Kind:       protocol.FSEntryKindDirectory,
			ModifiedAt: info.ModTime().UnixMilli(),
		})
	}
	return roots
}

// GitStatus implements workspace.gitStatus. A non-repository locator is a
// successful isRepo=false result, matching the mobile contract.
func (rt *Runtime) GitStatus(ctx context.Context, params protocol.WorkspaceGitStatusParams) (*protocol.WorkspaceGitStatusResult, error) {
	location, err := rt.workspaceResolveGitLocator(ctx, params.WorkspaceGitLocator)
	if err != nil {
		return nil, err
	}
	maxEntries := params.MaxEntries
	if maxEntries <= 0 {
		maxEntries = protocol.WorkspaceGitStatusDefaultMaxEntries
	}
	if maxEntries > protocol.WorkspaceGitStatusMaxEntries {
		maxEntries = protocol.WorkspaceGitStatusMaxEntries
	}
	includeUntracked := true
	if params.IncludeUntracked != nil {
		includeUntracked = *params.IncludeUntracked
	}

	result := &protocol.WorkspaceGitStatusResult{
		WorkspaceID: location.workspaceID,
		Cwd:         location.cwd,
		Entries:     []protocol.WorkspaceGitStatusEntry{},
	}
	opCtx, cancel := context.WithTimeout(ctx, rt.gitOperationTimeoutOrDefault())
	defer cancel()
	root, isRepo, err := gitMobileRepositoryRoot(opCtx, location.cwd)
	if err != nil {
		return nil, err
	}
	if !isRepo {
		result.GeneratedAt = time.Now().UnixMilli()
		return result, nil
	}
	result.IsRepo = true
	result.Root = root
	filterKeys, err := gitMobileFilterConfigKeys(opCtx, root)
	if err != nil {
		return nil, err
	}

	// Do not recurse into submodule worktrees merely to render status: a
	// submodule can select executable filter/fsmonitor helpers of its own.
	// Commit-level submodule changes are still reported; dirty-only markers are
	// intentionally omitted as part of the read-only security boundary.
	statusArgs := []string{"-c", "core.quotepath=false", "status", "--porcelain=v2", "--branch", "-z", "--renames", "--ignore-submodules=dirty"}
	if includeUntracked {
		statusArgs = append(statusArgs, "--untracked-files=all")
	} else {
		statusArgs = append(statusArgs, "--untracked-files=no")
	}
	parser := gitMobileNewStatusParser(maxEntries)
	stderr, err := gitMobileLaunch(opCtx, root, parser, filterKeys, statusArgs...)
	if err != nil {
		return nil, gitMobileCommandError(opCtx, "status", err, stderr)
	}
	if err := parser.gitMobileFinish(); err != nil {
		return nil, workspaceErrorf("git_error", "cannot parse git status output: %v", err)
	}
	result.Branch = parser.branch
	result.Upstream = parser.upstream
	result.Detached = parser.detached
	result.Ahead = parser.ahead
	result.Behind = parser.behind
	result.StagedCount = parser.stagedCount
	result.ModifiedCount = parser.modifiedCount
	result.UntrackedCount = parser.untrackedCount
	result.ConflictedCount = parser.conflictedCount
	result.Entries = parser.entries
	if result.Entries == nil {
		result.Entries = []protocol.WorkspaceGitStatusEntry{}
	}
	result.Truncated = parser.truncated
	result.Clean = parser.totalEntries == 0

	headOut, headErrBuf, err := gitMobileRun(opCtx, root, 64*1024, filterKeys,
		"log", "-1", "--format=%H%x00%h%x00%s%x00%an%x00%ct", "HEAD")
	if err == nil {
		result.Head = gitMobileParseCommitSummary(headOut.Bytes())
	} else if opCtx.Err() != nil {
		return nil, gitMobileCommandError(opCtx, "log", err, headErrBuf)
	}
	result.GeneratedAt = time.Now().UnixMilli()
	return result, nil
}

// GitDiff implements workspace.gitDiff. Paths are passed as literal argv
// pathspecs following --; shell concatenation and glob interpretation are both
// deliberately absent.
func (rt *Runtime) GitDiff(ctx context.Context, params protocol.WorkspaceGitDiffParams) (*protocol.WorkspaceGitDiffResult, error) {
	location, err := rt.workspaceResolveGitLocator(ctx, params.WorkspaceGitLocator)
	if err != nil {
		return nil, err
	}
	relPath, err := workspaceNormalizeRepoRelativePath(params.Path)
	if err != nil {
		return nil, err
	}
	contextLines := params.ContextLines
	if contextLines <= 0 {
		contextLines = protocol.GitDiffDefaultContextLines
	}
	maxBytes := params.MaxBytes
	if maxBytes <= 0 {
		maxBytes = protocol.GitDiffDefaultMaxBytes
	}
	if maxBytes > protocol.GitDiffMaxBytes {
		maxBytes = protocol.GitDiffMaxBytes
	}

	opCtx, cancel := context.WithTimeout(ctx, rt.gitOperationTimeoutOrDefault())
	defer cancel()
	root, isRepo, err := gitMobileRepositoryRoot(opCtx, location.cwd)
	if err != nil {
		return nil, err
	}
	if !isRepo {
		return nil, workspaceErrorf("workspace_not_repo", "%s is not inside a git repository", location.cwd)
	}
	filterKeys, err := gitMobileFilterConfigKeys(opCtx, root)
	if err != nil {
		return nil, err
	}

	diffArgs := gitMobileDiffArgs(params.Staged, relPath, fmt.Sprintf("--unified=%d", contextLines))
	stdout, stderr, err := gitMobileRunWithUTF8Count(opCtx, root, maxBytes, true, filterKeys, diffArgs...)
	if err != nil {
		return nil, gitMobileCommandError(opCtx, "diff", err, stderr)
	}

	files := []protocol.GitDiffFileSummary{}
	if stdout.total != 0 {
		numstatArgs := gitMobileDiffArgs(params.Staged, relPath, "--numstat", "-z")
		numstatOut, numstatStderr, err := gitMobileRun(opCtx, root, 32*1024*1024, filterKeys, numstatArgs...)
		if err != nil {
			return nil, gitMobileCommandError(opCtx, "diff --numstat", err, numstatStderr)
		}
		nameStatusArgs := gitMobileDiffArgs(params.Staged, relPath, "--name-status", "-z")
		nameStatusOut, nameStatusStderr, err := gitMobileRun(opCtx, root, 16*1024*1024, filterKeys, nameStatusArgs...)
		if err != nil {
			return nil, gitMobileCommandError(opCtx, "diff --name-status", err, nameStatusStderr)
		}
		if numstatOut.total > numstatOut.limit {
			return nil, workspaceErrorf("git_error", "git diff numstat output exceeds the internal summary cap")
		}
		if nameStatusOut.total > nameStatusOut.limit {
			return nil, workspaceErrorf("git_error", "git diff name-status output exceeds the internal summary cap")
		}
		numstat, err := gitMobileParseNumstat(numstatOut.Bytes())
		if err != nil {
			return nil, workspaceErrorf("git_error", "cannot parse git numstat output: %v", err)
		}
		nameStatus, err := gitMobileParseNameStatus(nameStatusOut.Bytes())
		if err != nil {
			return nil, workspaceErrorf("git_error", "cannot parse git name-status output: %v", err)
		}
		files = gitMobileCombineDiffSummaries(nameStatus, numstat)
	}

	diffBytes := stdout.Bytes()
	if stdout.total > int64(len(diffBytes)) {
		diffBytes = workspaceTruncatedDiffPrefix(diffBytes)
	}
	// JSON string encoding would otherwise repair invalid source bytes at the
	// transport boundary. Do that repair deterministically here so direct host
	// callers receive the same valid UTF-8 text that reaches the browser.
	diffText := strings.ToValidUTF8(string(diffBytes), "\uFFFD")
	truncated := stdout.total > maxBytes
	// diffBytes is defined over the complete sanitized UTF-8 text, even when
	// only a prefix is retained. The streaming counter accounts for U+FFFD
	// expansion without buffering an unbounded diff.
	reportedDiffBytes := stdout.workspaceFinishUTF8Count()
	// U+FFFD replacement can expand one invalid input byte to three output
	// bytes. Enforce maxBytes on the returned text as well as on raw git
	// output, again without splitting a rune.
	if int64(len(diffText)) > maxBytes {
		truncated = true
		shortened := []byte(diffText)[:int(maxBytes)]
		diffText = string(workspaceTruncatedDiffPrefix(shortened))
	}
	return &protocol.WorkspaceGitDiffResult{
		WorkspaceID: location.workspaceID,
		Cwd:         location.cwd,
		Root:        root,
		Path:        relPath,
		Staged:      params.Staged,
		Format:      protocol.GitDiffFormatUnified,
		Diff:        diffText,
		DiffBytes:   reportedDiffBytes,
		Truncated:   truncated,
		Files:       files,
		GeneratedAt: time.Now().UnixMilli(),
	}, nil
}

// UsageStats implements stats.usage by adapting the store aggregate into the
// protocol type. The store already emits every UTC day in the rolling window;
// the adapter preserves those zero-filled buckets and adds generatedAt.
func (rt *Runtime) UsageStats(ctx context.Context, params protocol.StatsUsageParams) (*protocol.StatsUsageResult, error) {
	if rt == nil || rt.store == nil {
		return nil, workspaceErrorf("store_error", "runtime store is unavailable")
	}
	stats, err := rt.store.UsageStats(ctx, params.Days)
	if err != nil {
		return nil, workspaceErrorf("store_error", "usage stats: %v", err)
	}
	result := &protocol.StatsUsageResult{
		Days:        stats.Days,
		StartDay:    stats.StartDay,
		EndDay:      stats.EndDay,
		Timezone:    stats.Timezone,
		Totals:      workspaceConvertUsageMetrics(stats.Totals),
		Daily:       make([]protocol.UsageDayStats, 0, len(stats.Daily)),
		GeneratedAt: time.Now().UnixMilli(),
	}
	for _, day := range stats.Daily {
		converted := protocol.UsageDayStats{
			Day:          day.Day,
			InputTokens:  day.InputTokens,
			OutputTokens: day.OutputTokens,
			CostUSD:      day.CostUSD,
			TurnCount:    day.TurnCount,
			Models:       make([]protocol.UsageModelStats, 0, len(day.Models)),
		}
		for _, model := range day.Models {
			converted.Models = append(converted.Models, protocol.UsageModelStats{
				Model:        model.Model,
				InputTokens:  model.InputTokens,
				OutputTokens: model.OutputTokens,
				CostUSD:      model.CostUSD,
				TurnCount:    model.TurnCount,
			})
		}
		result.Daily = append(result.Daily, converted)
	}
	return result, nil
}

func workspaceConvertUsageMetrics(in store.UsageMetrics) protocol.UsageMetrics {
	return protocol.UsageMetrics{
		InputTokens:  in.InputTokens,
		OutputTokens: in.OutputTokens,
		CostUSD:      in.CostUSD,
		TurnCount:    in.TurnCount,
	}
}

type workspaceGitLocation struct {
	workspaceID string
	cwd         string
}

func (rt *Runtime) workspaceResolveGitLocator(ctx context.Context, locator protocol.WorkspaceGitLocator) (workspaceGitLocation, error) {
	workspaceID := strings.TrimSpace(locator.WorkspaceID)
	cwdInput := strings.TrimSpace(locator.Cwd)
	if workspaceID == "" && cwdInput == "" {
		return workspaceGitLocation{}, workspaceErrorf("bad_params", "workspaceId or cwd is required")
	}

	var workspaceCwd string
	if workspaceID != "" {
		if rt == nil || rt.store == nil {
			return workspaceGitLocation{}, workspaceErrorf("store_error", "runtime store is unavailable")
		}
		workspaces, err := rt.store.ListWorkspaces(ctx)
		if err != nil {
			return workspaceGitLocation{}, workspaceErrorf("store_error", "resolve workspace: %v", err)
		}
		found := false
		for _, ws := range workspaces {
			if ws != nil && ws.ID == workspaceID {
				workspaceCwd = ws.CwdPath
				found = true
				break
			}
		}
		if !found {
			return workspaceGitLocation{}, workspaceErrorf("workspace_not_found", "workspace %q was not found", workspaceID)
		}
		if workspaceCwd == "" {
			return workspaceGitLocation{}, workspaceErrorf("store_error", "workspace %q has no cwd", workspaceID)
		}
	}

	// validateCwd accepts relative input for legacy session operations because
	// filepath.Abs binds it to hostd's process working directory. That fallback
	// is not acceptable for a remote workspace locator: a mobile client must
	// name the host directory explicitly. Validate strictly here without
	// changing validateCwd's pre-existing session behavior.
	validatedInputCwd := ""
	if strings.TrimSpace(cwdInput) != "" {
		validated, err := workspaceValidateExistingHostDirectory(strings.TrimSpace(cwdInput))
		if err != nil {
			return workspaceGitLocation{}, workspaceErrorf("bad_params", "invalid workspace cwd: %v", err)
		}
		validatedInputCwd = validated
	}
	validatedWorkspaceCwd := ""
	if strings.TrimSpace(workspaceCwd) != "" {
		validated, err := workspaceValidateExistingHostDirectory(strings.TrimSpace(workspaceCwd))
		if err != nil {
			return workspaceGitLocation{}, workspaceErrorf("store_error", "invalid stored workspace cwd: %v", err)
		}
		validatedWorkspaceCwd = validated
	}

	cwd := validatedInputCwd
	if cwd == "" {
		cwd = validatedWorkspaceCwd
	}
	if cwd == "" {
		return workspaceGitLocation{}, workspaceErrorf("bad_params", "workspaceId or cwd is required")
	}
	if validatedWorkspaceCwd != "" && validatedInputCwd != "" {
		if !workspaceSameFilesystemDirectory(cwd, validatedWorkspaceCwd) {
			return workspaceGitLocation{}, workspaceErrorf("bad_params", "workspaceId and cwd resolve to different directories")
		}
	}
	return workspaceGitLocation{workspaceID: workspaceID, cwd: cwd}, nil
}

func workspaceSameFilesystemDirectory(a, b string) bool {
	if filepath.Clean(a) == filepath.Clean(b) {
		return true
	}
	if goruntime.GOOS == "windows" && strings.EqualFold(filepath.Clean(a), filepath.Clean(b)) {
		return true
	}
	ainfo, aerr := os.Stat(a)
	binfo, berr := os.Stat(b)
	return aerr == nil && berr == nil && os.SameFile(ainfo, binfo)
}

func workspaceNormalizeRepoRelativePath(input string) (string, error) {
	if input == "" {
		return "", nil
	}
	if strings.IndexByte(input, 0) >= 0 {
		return "", workspaceErrorf("bad_params", "path contains a NUL byte")
	}
	if workspaceIsAbsoluteLike(input) {
		return "", workspaceErrorf("bad_params", "path must be repository-relative")
	}
	normalized := input
	if goruntime.GOOS == "windows" {
		// Git always reports repository paths with '/', including on Windows.
		// Accept native separators there without changing the meaning of a
		// legitimate backslash byte in a Unix filename.
		normalized = strings.ReplaceAll(normalized, "\\", "/")
	}
	for _, component := range strings.Split(normalized, "/") {
		if component == ".." {
			return "", workspaceErrorf("bad_params", "path must not contain '..' components")
		}
	}
	normalized = path.Clean(normalized)
	if normalized == "." {
		return "", nil
	}
	if normalized == ".." || strings.HasPrefix(normalized, "../") {
		return "", workspaceErrorf("bad_params", "path must stay inside the repository")
	}
	return normalized, nil
}

func workspaceIsAbsoluteLike(value string) bool {
	if filepath.IsAbs(value) || strings.HasPrefix(value, "/") || strings.HasPrefix(value, `\\`) {
		return true
	}
	// Repository-relative diff paths use '/' on every host. Drive-letter and
	// UNC-shaped input is therefore rejected cross-platform instead of becoming
	// an oddly valid backslash-containing filename on Unix.
	if len(value) >= 2 && value[1] == ':' {
		first := value[0]
		return (first >= 'a' && first <= 'z') || (first >= 'A' && first <= 'Z')
	}
	if goruntime.GOOS == "windows" && strings.HasPrefix(value, `\`) {
		return true
	}
	return false
}

func workspaceErrorf(code, format string, args ...any) error {
	return fmt.Errorf(code+": "+format, args...)
}

const gitMobileOperationTimeout = 10 * time.Second

func (rt *Runtime) gitOperationTimeoutOrDefault() time.Duration {
	if rt != nil && rt.gitOperationTimeout > 0 {
		return rt.gitOperationTimeout
	}
	return gitMobileOperationTimeout
}

var (
	gitMobileErrNotAvailable = errors.New("git_not_available")
	gitMobileErrSpawn        = errors.New("git_spawn_failed")
)

type workspaceCappedBuffer struct {
	buf       bytes.Buffer
	limit     int64
	total     int64
	countUTF8 bool
	utf8Count workspaceUTF8SanitizedLengthCounter
}

// workspaceUTF8SanitizedLengthCounter incrementally measures the length that
// strings.ToValidUTF8(..., "\uFFFD") would produce without retaining the
// complete stream. This matters when a large diff is truncated: diffBytes is
// defined over the complete sanitized text, not merely over the retained raw
// prefix. The replacement semantics intentionally mirror strings.ToValidUTF8:
// each maximal run of invalid bytes produces one U+FFFD.
type workspaceUTF8SanitizedLengthCounter struct {
	total   int64
	pending []byte
	invalid bool
}

func (counter *workspaceUTF8SanitizedLengthCounter) Write(data []byte) {
	if len(data) == 0 {
		return
	}
	input := make([]byte, 0, len(counter.pending)+len(data))
	input = append(input, counter.pending...)
	input = append(input, data...)
	counter.pending = counter.pending[:0]

	pos := 0
	for pos < len(input) {
		if input[pos] < utf8.RuneSelf {
			counter.workspaceAddValidBytes(1)
			pos++
			continue
		}
		remaining := input[pos:]
		if len(remaining) < utf8.UTFMax && !utf8.FullRune(remaining) {
			break
		}
		r, size := utf8.DecodeRune(remaining)
		if r == utf8.RuneError && size == 1 {
			counter.workspaceAddInvalidByte()
			pos++
			continue
		}
		counter.workspaceAddValidBytes(int64(size))
		pos += size
	}
	if pos < len(input) {
		counter.pending = append(counter.pending, input[pos:]...)
	}
}

func (counter *workspaceUTF8SanitizedLengthCounter) workspaceAddValidBytes(count int64) {
	counter.total += count
	counter.invalid = false
}

func (counter *workspaceUTF8SanitizedLengthCounter) workspaceAddInvalidByte() {
	if !counter.invalid {
		counter.total += int64(len("\uFFFD"))
		counter.invalid = true
	}
}

func (counter *workspaceUTF8SanitizedLengthCounter) workspaceFinish() int64 {
	for len(counter.pending) > 0 {
		if counter.pending[0] < utf8.RuneSelf {
			counter.workspaceAddValidBytes(1)
			counter.pending = counter.pending[1:]
			continue
		}
		r, size := utf8.DecodeRune(counter.pending)
		if r == utf8.RuneError && size == 1 {
			counter.workspaceAddInvalidByte()
			counter.pending = counter.pending[1:]
			continue
		}
		counter.workspaceAddValidBytes(int64(size))
		counter.pending = counter.pending[size:]
	}
	return counter.total
}

func workspaceNewCappedBuffer(limit int64) *workspaceCappedBuffer {
	if limit <= 0 {
		limit = 1024 * 1024
	}
	return &workspaceCappedBuffer{limit: limit}
}

func (buffer *workspaceCappedBuffer) Write(data []byte) (int, error) {
	buffer.total += int64(len(data))
	if buffer.countUTF8 {
		buffer.utf8Count.Write(data)
	}
	remaining := buffer.limit - int64(buffer.buf.Len())
	if remaining > 0 {
		keep := int64(len(data))
		if keep > remaining {
			keep = remaining
		}
		_, _ = buffer.buf.Write(data[:int(keep)])
	}
	return len(data), nil
}

func (buffer *workspaceCappedBuffer) Bytes() []byte {
	return buffer.buf.Bytes()
}

func (buffer *workspaceCappedBuffer) String() string {
	return buffer.buf.String()
}

func (buffer *workspaceCappedBuffer) workspaceFinishUTF8Count() int64 {
	if !buffer.countUTF8 {
		return buffer.total
	}
	return buffer.utf8Count.workspaceFinish()
}

func gitMobileRun(ctx context.Context, dir string, stdoutLimit int64, filterKeys []string, args ...string) (*workspaceCappedBuffer, *workspaceCappedBuffer, error) {
	return gitMobileRunWithUTF8Count(ctx, dir, stdoutLimit, false, filterKeys, args...)
}

func gitMobileRunWithUTF8Count(ctx context.Context, dir string, stdoutLimit int64, countUTF8 bool, filterKeys []string, args ...string) (*workspaceCappedBuffer, *workspaceCappedBuffer, error) {
	stdout := workspaceNewCappedBuffer(stdoutLimit)
	stdout.countUTF8 = countUTF8
	stderr, err := gitMobileLaunch(ctx, dir, stdout, filterKeys, args...)
	return stdout, stderr, err
}

func gitMobileLaunch(ctx context.Context, dir string, stdout io.Writer, filterKeys []string, args ...string) (*workspaceCappedBuffer, error) {
	stderr := workspaceNewCappedBuffer(8 * 1024)
	gitPath := supervisor.LookupBinary("git")
	if gitPath == "" {
		return stderr, fmt.Errorf("%w: git executable not found", gitMobileErrNotAvailable)
	}
	if stdout == nil {
		stdout = io.Discard
	}
	launched, err := supervisor.Launch(ctx, supervisor.LaunchSpec{
		Path:   gitPath,
		Args:   append([]string(nil), args...),
		Dir:    dir,
		Env:    gitMobileEnvironment(filterKeys),
		Stdout: stdout,
		Stderr: stderr,
	})
	if err != nil {
		if errors.Is(err, context.Canceled) || errors.Is(err, context.DeadlineExceeded) {
			return stderr, err
		}
		return stderr, fmt.Errorf("%w: %v", gitMobileErrSpawn, err)
	}
	waitErr := launched.Wait()
	return stderr, waitErr
}

// gitMobileEnvironment installs config through GIT_CONFIG_KEY_n/VALUE_n
// rather than through `git -c`. The structured environment form also handles
// filter driver names containing '=' and overrides inherited GIT_CONFIG_* data
// unambiguously. Repository-selected fsmonitor hooks, hooksPath and enumerated
// filter drivers are disabled because merely opening a mobile diff/status view
// must not execute repository-controlled helper programs.
func gitMobileEnvironment(filterKeys []string) []string {
	type gitMobileConfigPair struct {
		key   string
		value string
	}
	pairs := []gitMobileConfigPair{
		{key: "core.fsmonitor", value: "false"},
		{key: "core.hookspath", value: os.DevNull},
		{key: "submodule.recurse", value: "false"},
	}
	for _, key := range filterKeys {
		value := ""
		if strings.HasSuffix(strings.ToLower(key), ".required") {
			value = "false"
		}
		pairs = append(pairs, gitMobileConfigPair{key: key, value: value})
	}
	env := []string{
		"LC_ALL=C",
		"LANG=C",
		"GIT_TERMINAL_PROMPT=0",
		"GIT_OPTIONAL_LOCKS=0",
		"GIT_EXTERNAL_DIFF=",
		"GIT_DIFF_OPTS=",
		"GIT_CONFIG_PARAMETERS=",
		"GIT_CONFIG_COUNT=" + strconv.Itoa(len(pairs)),
	}
	for index, pair := range pairs {
		suffix := strconv.Itoa(index)
		env = append(env, "GIT_CONFIG_KEY_"+suffix+"="+pair.key)
		env = append(env, "GIT_CONFIG_VALUE_"+suffix+"="+pair.value)
	}
	return env
}

const gitMobileMaxFilterConfigKeys = 512

// gitMobileFilterConfigKeys discovers filter drivers configured at any active
// config scope. The enumeration command itself does not inspect worktree file
// contents and therefore cannot recurse into the filter execution being
// guarded against.
func gitMobileFilterConfigKeys(ctx context.Context, root string) ([]string, error) {
	stdout, stderr, err := gitMobileRun(ctx, root, 4*1024*1024, nil, "config", "--list", "--name-only", "-z")
	if err != nil {
		return nil, gitMobileCommandError(ctx, "config --list", err, stderr)
	}
	if stdout.total > stdout.limit {
		return nil, workspaceErrorf("git_error", "git config key output exceeds the internal safety cap")
	}
	return gitMobileParseFilterConfigKeys(stdout.Bytes())
}

func gitMobileParseFilterConfigKeys(output []byte) ([]string, error) {
	if len(output) == 0 {
		return nil, nil
	}
	seen := make(map[string]bool)
	keys := make([]string, 0)
	for _, record := range bytes.Split(output, []byte{0}) {
		if len(record) == 0 {
			continue
		}
		key := string(record)
		lower := strings.ToLower(key)
		if !strings.HasPrefix(lower, "filter.") {
			continue
		}
		executable := strings.HasSuffix(lower, ".clean") ||
			strings.HasSuffix(lower, ".smudge") ||
			strings.HasSuffix(lower, ".process") ||
			strings.HasSuffix(lower, ".required")
		if !executable || seen[key] {
			continue
		}
		seen[key] = true
		keys = append(keys, key)
		if len(keys) > gitMobileMaxFilterConfigKeys {
			return nil, workspaceErrorf("git_error", "too many git filter config keys to neutralize safely")
		}
	}
	sort.Strings(keys)
	return keys, nil
}

func gitMobileCommandError(ctx context.Context, operation string, err error, stderr *workspaceCappedBuffer) error {
	if err == nil {
		return nil
	}
	if ctx != nil && errors.Is(ctx.Err(), context.DeadlineExceeded) {
		return workspaceErrorf("timeout", "git %s exceeded the 10 second timeout", operation)
	}
	if ctx != nil && ctx.Err() != nil {
		return ctx.Err()
	}
	if errors.Is(err, gitMobileErrNotAvailable) || errors.Is(err, gitMobileErrSpawn) {
		return err
	}
	message := ""
	if stderr != nil {
		message = strings.TrimSpace(stderr.String())
	}
	if message != "" {
		return workspaceErrorf("git_error", "git %s failed: %s", operation, message)
	}
	return workspaceErrorf("git_error", "git %s failed: %v", operation, err)
}

// gitMobileAmbientEnvironmentError fails closed when the host process itself
// was started with repository-redirecting Git variables. supervisor.Launch
// overlays environment variables but has no unset operation; executing anyway
// could inspect a different repository or object database than the requested
// workspace, so an explicit operator-visible error is safer than guessing.
func gitMobileAmbientEnvironmentError() error {
	unsafeKeys := []string{
		"GIT_DIR",
		"GIT_WORK_TREE",
		"GIT_COMMON_DIR",
		"GIT_INDEX_FILE",
		"GIT_OBJECT_DIRECTORY",
		"GIT_ALTERNATE_OBJECT_DIRECTORIES",
		"GIT_NAMESPACE",
		"GIT_EXEC_PATH",
		"GIT_CEILING_DIRECTORIES",
		"GIT_DISCOVERY_ACROSS_FILESYSTEM",
		"GIT_LITERAL_PATHSPECS",
		"GIT_GLOB_PATHSPECS",
		"GIT_NOGLOB_PATHSPECS",
		"GIT_ICASE_PATHSPECS",
	}
	for _, key := range unsafeKeys {
		if _, present := os.LookupEnv(key); present {
			return workspaceErrorf("git_error", "ambient %s makes git repository selection unsafe", key)
		}
	}
	return nil
}

func gitMobileRepositoryRoot(ctx context.Context, cwd string) (string, bool, error) {
	if err := gitMobileAmbientEnvironmentError(); err != nil {
		return "", false, err
	}
	stdout, stderr, err := gitMobileRun(ctx, cwd, 256*1024, nil, "rev-parse", "--show-toplevel")
	if err != nil {
		if ctx != nil && ctx.Err() != nil {
			return "", false, gitMobileCommandError(ctx, "rev-parse", err, stderr)
		}
		if gitMobileOutputSaysNotRepository(stderr.Bytes()) {
			return "", false, nil
		}
		return "", false, gitMobileCommandError(ctx, "rev-parse", err, stderr)
	}
	raw := strings.TrimRight(stdout.String(), "\r\n")
	if raw == "" {
		return "", false, workspaceErrorf("git_error", "git rev-parse returned an empty repository root")
	}
	root, err := filepath.Abs(filepath.Clean(raw))
	if err != nil {
		return "", false, workspaceErrorf("git_error", "invalid repository root: %v", err)
	}
	info, err := os.Stat(root)
	if err != nil || !info.IsDir() {
		return "", false, workspaceErrorf("git_error", "repository root is not accessible")
	}
	return filepath.Clean(root), true, nil
}

func gitMobileOutputSaysNotRepository(output []byte) bool {
	text := strings.ToLower(string(output))
	return strings.Contains(text, "not a git repository") || strings.Contains(text, "not a git repo")
}

type gitMobileStatusParser struct {
	pending bytes.Buffer

	renameToken          string
	awaitingRenameSource bool

	maxEntries      int
	totalEntries    int
	truncated       bool
	branch          string
	upstream        string
	detached        bool
	ahead           int
	behind          int
	stagedCount     int
	modifiedCount   int
	untrackedCount  int
	conflictedCount int
	entries         []protocol.WorkspaceGitStatusEntry
	parseErr        error
}

func gitMobileNewStatusParser(maxEntries int) *gitMobileStatusParser {
	if maxEntries <= 0 {
		maxEntries = protocol.WorkspaceGitStatusDefaultMaxEntries
	}
	return &gitMobileStatusParser{
		maxEntries: maxEntries,
		entries:    make([]protocol.WorkspaceGitStatusEntry, 0),
	}
}

func (parser *gitMobileStatusParser) Write(data []byte) (int, error) {
	_, _ = parser.pending.Write(data)
	for {
		current := parser.pending.Bytes()
		idx := bytes.IndexByte(current, 0)
		if idx < 0 {
			break
		}
		record := string(current[:idx])
		parser.pending.Next(idx + 1)
		parser.gitMobileProcessRecord(record)
	}
	return len(data), nil
}

func (parser *gitMobileStatusParser) gitMobileFinish() error {
	if parser.parseErr != nil {
		return parser.parseErr
	}
	if parser.awaitingRenameSource {
		return errors.New("rename entry is missing its source path")
	}
	if parser.pending.Len() != 0 {
		return errors.New("final record is not NUL-terminated")
	}
	return nil
}

func (parser *gitMobileStatusParser) gitMobileProcessRecord(record string) {
	if parser.parseErr != nil || record == "" {
		return
	}
	if parser.awaitingRenameSource {
		parser.gitMobileParseRenameRecord(parser.renameToken, record)
		parser.renameToken = ""
		parser.awaitingRenameSource = false
		return
	}
	if strings.HasPrefix(record, "# ") {
		parser.gitMobileProcessHeader(record)
		return
	}
	if strings.HasPrefix(record, "2 ") {
		parser.renameToken = record
		parser.awaitingRenameSource = true
		return
	}
	parser.gitMobileParseRecord(record)
}

func (parser *gitMobileStatusParser) gitMobileProcessHeader(record string) {
	if value, ok := strings.CutPrefix(record, "# branch.head "); ok {
		if value == "(detached)" {
			parser.detached = true
			parser.branch = ""
		} else {
			parser.branch = value
		}
		return
	}
	if value, ok := strings.CutPrefix(record, "# branch.upstream "); ok {
		parser.upstream = value
		return
	}
	if value, ok := strings.CutPrefix(record, "# branch.ab "); ok {
		var ahead, behind int
		if _, err := fmt.Sscanf(value, "+%d -%d", &ahead, &behind); err == nil {
			parser.ahead = ahead
			parser.behind = behind
		}
	}
}

func (parser *gitMobileStatusParser) gitMobileParseRenameRecord(record, sourcePath string) {
	fields := workspaceSplitFixedFields(record, 10)
	if len(fields) != 10 {
		parser.parseErr = fmt.Errorf("malformed rename entry %q", record)
		return
	}
	parser.gitMobileParseXYEntry(fields[1], fields[9], sourcePath)
}

func (parser *gitMobileStatusParser) gitMobileParseRecord(record string) {
	switch {
	case strings.HasPrefix(record, "1 "):
		fields := workspaceSplitFixedFields(record, 9)
		if len(fields) != 9 {
			parser.parseErr = fmt.Errorf("malformed ordinary entry %q", record)
			return
		}
		parser.gitMobileParseXYEntry(fields[1], fields[8], "")
	case strings.HasPrefix(record, "u "):
		fields := workspaceSplitFixedFields(record, 11)
		if len(fields) != 11 {
			parser.parseErr = fmt.Errorf("malformed unmerged entry %q", record)
			return
		}
		parser.gitMobileParseXYEntry(fields[1], fields[10], "")
	case strings.HasPrefix(record, "? "):
		parser.gitMobileAddEntry(protocol.WorkspaceGitStatusEntry{
			Path:           strings.TrimPrefix(record, "? "),
			Status:         protocol.GitStatusKindUntracked,
			IndexStatus:    "?",
			WorktreeStatus: "?",
			Untracked:      true,
		})
	case strings.HasPrefix(record, "! "):
		// Ignored entries are not requested; tolerate them without counting.
	default:
		if record != "" {
			parser.parseErr = fmt.Errorf("unknown porcelain record %q", record)
		}
	}
}

func workspaceSplitFixedFields(record string, count int) []string {
	if count <= 0 {
		return nil
	}
	fields := make([]string, 0, count)
	rest := record
	for len(fields) < count-1 {
		idx := strings.IndexByte(rest, ' ')
		if idx < 0 {
			return nil
		}
		fields = append(fields, rest[:idx])
		rest = rest[idx+1:]
	}
	fields = append(fields, rest)
	return fields
}

func (parser *gitMobileStatusParser) gitMobileParseXYEntry(xy, entryPath, previousPath string) {
	if len(xy) < 2 || entryPath == "" {
		parser.parseErr = fmt.Errorf("malformed porcelain entry xy=%q path=%q", xy, entryPath)
		return
	}
	x, y := xy[0], xy[1]
	conflicted := x == 'U' || y == 'U' || (x == 'A' && y == 'A') || (x == 'D' && y == 'D')
	untracked := x == '?' || y == '?'
	staged := !conflicted && !untracked && x != '.' && x != ' '
	worktreeModified := !conflicted && !untracked && y != '.' && y != ' '
	entry := protocol.WorkspaceGitStatusEntry{
		Path:           entryPath,
		PreviousPath:   previousPath,
		Status:         gitMobileStatusKind(x, y, untracked, conflicted),
		IndexStatus:    string(x),
		WorktreeStatus: string(y),
		Staged:         staged,
		Untracked:      untracked,
		Conflicted:     conflicted,
	}
	parser.gitMobileAddEntryWithFlags(entry, staged, worktreeModified)
}

func gitMobileStatusKind(x, y byte, untracked, conflicted bool) protocol.GitStatusKind {
	switch {
	case conflicted:
		return protocol.GitStatusKindConflicted
	case untracked:
		return protocol.GitStatusKindUntracked
	case x == 'R' || y == 'R':
		return protocol.GitStatusKindRenamed
	case x == 'C' || y == 'C':
		return protocol.GitStatusKindCopied
	case x == 'A' || y == 'A':
		return protocol.GitStatusKindAdded
	case x == 'D' || y == 'D':
		return protocol.GitStatusKindDeleted
	case x == 'T' || y == 'T':
		return protocol.GitStatusKindTypeChange
	case x == 'M' || y == 'M':
		return protocol.GitStatusKindModified
	default:
		return protocol.GitStatusKindUnknown
	}
}

func (parser *gitMobileStatusParser) gitMobileAddEntry(entry protocol.WorkspaceGitStatusEntry) {
	parser.gitMobileAddEntryWithFlags(entry, entry.Staged, false)
}

func (parser *gitMobileStatusParser) gitMobileAddEntryWithFlags(entry protocol.WorkspaceGitStatusEntry, staged, worktreeModified bool) {
	if entry.Path == "" {
		parser.parseErr = errors.New("porcelain entry has an empty path")
		return
	}
	parser.totalEntries++
	switch {
	case entry.Conflicted:
		parser.conflictedCount++
	case entry.Untracked:
		parser.untrackedCount++
	default:
		if staged {
			parser.stagedCount++
		}
		if worktreeModified {
			parser.modifiedCount++
		}
	}
	if len(parser.entries) < parser.maxEntries {
		parser.entries = append(parser.entries, entry)
	} else {
		parser.truncated = true
	}
}

func gitMobileParseCommitSummary(output []byte) *protocol.GitCommitSummary {
	line := strings.TrimRight(string(output), "\r\n")
	parts := strings.Split(line, "\x00")
	if len(parts) < 5 || parts[0] == "" {
		return nil
	}
	committedAt, _ := strconv.ParseInt(parts[4], 10, 64)
	return &protocol.GitCommitSummary{
		Hash:        parts[0],
		ShortHash:   parts[1],
		Subject:     parts[2],
		AuthorName:  parts[3],
		CommittedAt: committedAt * 1000,
	}
}

func gitMobileDiffArgs(staged bool, repoRelativePath string, extra ...string) []string {
	args := make([]string, 0, len(extra)+8)
	args = append(args, "-c", "core.quotepath=false", "--literal-pathspecs", "diff", "--no-ext-diff", "--no-textconv", "--find-renames", "--ignore-submodules=dirty")
	if staged {
		args = append(args, "--cached")
	}
	args = append(args, extra...)
	args = append(args, "--")
	if repoRelativePath != "" {
		args = append(args, repoRelativePath)
	}
	return args
}

type gitMobileNameStatusRecord struct {
	status  byte
	oldPath string
	newPath string
}

type gitMobileNumstatRecord struct {
	additions int
	deletions int
	binary    bool
	oldPath   string
	newPath   string
}

func gitMobileParseNameStatus(output []byte) ([]gitMobileNameStatusRecord, error) {
	tokens := bytes.Split(output, []byte{0})
	records := make([]gitMobileNameStatusRecord, 0)
	for i := 0; i < len(tokens); i++ {
		if len(tokens[i]) == 0 {
			continue
		}
		statusToken := string(tokens[i])
		status := statusToken[0]
		record := gitMobileNameStatusRecord{status: status}
		if status == 'R' || status == 'C' {
			if i+2 >= len(tokens) {
				return nil, fmt.Errorf("rename/copy record %q is missing paths", statusToken)
			}
			record.oldPath = string(tokens[i+1])
			record.newPath = string(tokens[i+2])
			i += 2
		} else {
			if i+1 >= len(tokens) {
				return nil, fmt.Errorf("record %q is missing its path", statusToken)
			}
			record.newPath = string(tokens[i+1])
			i++
		}
		if record.newPath == "" {
			return nil, fmt.Errorf("record %q has an empty path", statusToken)
		}
		records = append(records, record)
	}
	return records, nil
}

func gitMobileParseNumstat(output []byte) ([]gitMobileNumstatRecord, error) {
	tokens := bytes.Split(output, []byte{0})
	records := make([]gitMobileNumstatRecord, 0)
	for i := 0; i < len(tokens); i++ {
		if len(tokens[i]) == 0 {
			continue
		}
		first := string(tokens[i])
		parts := strings.SplitN(first, "\t", 3)
		if len(parts) != 3 {
			return nil, fmt.Errorf("malformed numstat record %q", first)
		}
		record := gitMobileNumstatRecord{}
		if parts[0] == "-" || parts[1] == "-" {
			record.binary = true
		} else {
			additions, err := strconv.Atoi(parts[0])
			if err != nil {
				return nil, fmt.Errorf("malformed additions in %q", first)
			}
			deletions, err := strconv.Atoi(parts[1])
			if err != nil {
				return nil, fmt.Errorf("malformed deletions in %q", first)
			}
			record.additions = additions
			record.deletions = deletions
		}
		if parts[2] != "" {
			record.newPath = parts[2]
		} else {
			if i+2 >= len(tokens) {
				return nil, errors.New("rename/copy numstat record is missing paths")
			}
			record.oldPath = string(tokens[i+1])
			record.newPath = string(tokens[i+2])
			i += 2
		}
		if record.newPath == "" {
			return nil, errors.New("numstat record has an empty path")
		}
		records = append(records, record)
	}
	return records, nil
}

func gitMobileDiffSummaryKey(oldPath, newPath string) string {
	return oldPath + "\x00" + newPath
}

func gitMobileCombineDiffSummaries(nameStatus []gitMobileNameStatusRecord, numstat []gitMobileNumstatRecord) []protocol.GitDiffFileSummary {
	stats := make(map[string]gitMobileNumstatRecord, len(numstat))
	for _, stat := range numstat {
		key := gitMobileDiffSummaryKey(stat.oldPath, stat.newPath)
		if existing, ok := stats[key]; ok {
			// Unmerged paths can appear once as the conflict and once as a
			// worktree modification. Those records are two views of the same
			// file, so maxima are safer than double-counting overlapping lines.
			if stat.additions > existing.additions {
				existing.additions = stat.additions
			}
			if stat.deletions > existing.deletions {
				existing.deletions = stat.deletions
			}
			existing.binary = existing.binary || stat.binary
			if existing.oldPath == "" {
				existing.oldPath = stat.oldPath
			}
			stats[key] = existing
		} else {
			stats[key] = stat
		}
	}
	used := make(map[string]bool, len(numstat))
	out := make([]protocol.GitDiffFileSummary, 0, len(nameStatus))
	outIndex := make(map[string]int, len(nameStatus))
	for _, record := range nameStatus {
		key := gitMobileDiffSummaryKey(record.oldPath, record.newPath)
		stat := stats[key]
		used[key] = true
		status := gitMobileDiffStatusKind(record.status)
		if existingIndex, duplicate := outIndex[key]; duplicate {
			// A conflict is the user-significant state when git also reports a
			// plain modification for the same path in an unmerged index.
			if status == protocol.GitStatusKindConflicted {
				out[existingIndex].Status = status
			}
			if out[existingIndex].OldPath == "" {
				out[existingIndex].OldPath = record.oldPath
			}
			continue
		}
		outIndex[key] = len(out)
		out = append(out, protocol.GitDiffFileSummary{
			OldPath:   record.oldPath,
			NewPath:   record.newPath,
			Status:    status,
			Additions: stat.additions,
			Deletions: stat.deletions,
			Binary:    stat.binary,
		})
	}
	if len(used) < len(stats) {
		extraKeys := make([]string, 0)
		for key := range stats {
			if !used[key] {
				extraKeys = append(extraKeys, key)
			}
		}
		sort.Strings(extraKeys)
		for _, key := range extraKeys {
			stat := stats[key]
			out = append(out, protocol.GitDiffFileSummary{
				OldPath:   stat.oldPath,
				NewPath:   stat.newPath,
				Status:    protocol.GitStatusKindUnknown,
				Additions: stat.additions,
				Deletions: stat.deletions,
				Binary:    stat.binary,
			})
		}
	}
	return out
}

func gitMobileDiffStatusKind(status byte) protocol.GitStatusKind {
	switch status {
	case 'A':
		return protocol.GitStatusKindAdded
	case 'M':
		return protocol.GitStatusKindModified
	case 'D':
		return protocol.GitStatusKindDeleted
	case 'R':
		return protocol.GitStatusKindRenamed
	case 'C':
		return protocol.GitStatusKindCopied
	case 'T':
		return protocol.GitStatusKindTypeChange
	case 'U':
		return protocol.GitStatusKindConflicted
	default:
		return protocol.GitStatusKindUnknown
	}
}

// workspaceTruncatedDiffPrefix first satisfies the hard UTF-8 boundary
// requirement and then prefers the last complete newline when one exists. A
// truncated unified diff is inherently incomplete, but ending at a line boundary
// makes the partial text easier for mobile clients to render.
func workspaceTruncatedDiffPrefix(data []byte) []byte {
	data = workspaceUTF8SafePrefix(data)
	if idx := bytes.LastIndexByte(data, '\n'); idx >= 0 {
		return data[:idx+1]
	}
	return data
}

func workspaceUTF8SafePrefix(data []byte) []byte {
	if len(data) == 0 || utf8.Valid(data) {
		return data
	}
	end := len(data)
	start := end - 1
	for start >= 0 && end-start < 4 && data[start]&0xC0 == 0x80 {
		start--
	}
	if start < 0 {
		return nil
	}
	r, size := utf8.DecodeRune(data[start:end])
	if (r == utf8.RuneError && size == 1) || start+size < end {
		return data[:start]
	}
	return data
}
