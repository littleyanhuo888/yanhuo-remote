package runtime

import (
	"context"
	"encoding/json"
	"fmt"
	"math/rand"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	goruntime "runtime"
	"strconv"
	"strings"
	"testing"
	"time"
	"unicode/utf8"

	"yanhuo-remote-v2/internal/protocol"
	"yanhuo-remote-v2/internal/store"
)

func workspaceTestOpenStore(t *testing.T) *store.Store {
	t.Helper()
	st, err := store.Open(context.Background(), filepath.Join(t.TempDir(), "test.sqlite"))
	if err != nil {
		t.Fatalf("open test store: %v", err)
	}
	t.Cleanup(func() { _ = st.Close() })
	return st
}

func workspaceTestGitRuntime() *Runtime {
	return NewRuntime(nil, RuntimeOptions{gitOperationTimeout: 30 * time.Second})
}

func workspaceTestWriteFile(t *testing.T, path, content string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		t.Fatalf("mkdir for %s: %v", path, err)
	}
	if err := os.WriteFile(path, []byte(content), 0o644); err != nil {
		t.Fatalf("write %s: %v", path, err)
	}
}

func TestWorkspaceListWorkspacesCountsFiltersAndLimits(t *testing.T) {
	ctx := context.Background()
	st := workspaceTestOpenStore(t)
	rt := NewRuntime(st, RuntimeOptions{})

	dirA := filepath.Join(t.TempDir(), "Alpha 项目")
	dirB := filepath.Join(t.TempDir(), "Beta 项目")
	if err := os.MkdirAll(dirA, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(dirB, 0o755); err != nil {
		t.Fatal(err)
	}
	workspaceA, err := st.EnsureWorkspace(ctx, dirA)
	if err != nil {
		t.Fatalf("ensure workspace A: %v", err)
	}
	workspaceB, err := st.EnsureWorkspace(ctx, dirB)
	if err != nil {
		t.Fatalf("ensure workspace B: %v", err)
	}
	activeA, err := st.CreateSession(ctx, store.CreateSessionInput{WorkspaceID: workspaceA, ProfileID: "profile"})
	if err != nil {
		t.Fatalf("create active A: %v", err)
	}
	closedA, err := st.CreateSession(ctx, store.CreateSessionInput{WorkspaceID: workspaceA, ProfileID: "profile"})
	if err != nil {
		t.Fatalf("create closed A: %v", err)
	}
	if err := st.UpdateSessionStatus(ctx, closedA.ID, store.SessionStatusClosed); err != nil {
		t.Fatalf("close A session: %v", err)
	}
	if _, err := st.CreateSession(ctx, store.CreateSessionInput{WorkspaceID: workspaceB, ProfileID: "profile"}); err != nil {
		t.Fatalf("create B session: %v", err)
	}

	result, err := rt.ListWorkspaces(ctx, protocol.WorkspacesListParams{Limit: 100})
	if err != nil {
		t.Fatalf("ListWorkspaces: %v", err)
	}
	if len(result.Workspaces) != 2 {
		t.Fatalf("workspace count mismatch: %+v", result.Workspaces)
	}
	byID := map[string]protocol.WorkspaceSummary{}
	for _, ws := range result.Workspaces {
		byID[ws.ID] = ws
	}
	if got := byID[workspaceA]; got.SessionCount != 2 || got.ActiveSessionCount != 1 {
		t.Fatalf("workspace A counts mismatch: %+v", got)
	}
	if got := byID[workspaceB]; got.SessionCount != 1 || got.ActiveSessionCount != 1 {
		t.Fatalf("workspace B counts mismatch: %+v", got)
	}
	if activeA.WorkspaceID != workspaceA {
		t.Fatalf("test setup workspace mismatch: %+v", activeA)
	}

	encoded, err := json.Marshal(byID[workspaceA])
	if err != nil {
		t.Fatalf("marshal workspace summary: %v", err)
	}
	for _, field := range []string{`"sessionCount":2`, `"activeSessionCount":1`, `"cwdPath"`} {
		if !strings.Contains(string(encoded), field) {
			t.Fatalf("wire summary missing %s: %s", field, encoded)
		}
	}

	filtered, err := rt.ListWorkspaces(ctx, protocol.WorkspacesListParams{Query: strings.ToUpper("alpha 项目"), Limit: 10})
	if err != nil {
		t.Fatalf("filtered ListWorkspaces: %v", err)
	}
	if len(filtered.Workspaces) != 1 || filtered.Workspaces[0].ID != workspaceA {
		t.Fatalf("query did not select workspace A: %+v", filtered.Workspaces)
	}

	limited, err := rt.ListWorkspaces(ctx, protocol.WorkspacesListParams{Limit: 1})
	if err != nil {
		t.Fatalf("limited ListWorkspaces: %v", err)
	}
	if len(limited.Workspaces) != 1 || !limited.HasMore {
		t.Fatalf("limit/hasMore mismatch: %+v", limited)
	}
	paged, err := rt.ListWorkspaces(ctx, protocol.WorkspacesListParams{Offset: 1, Limit: 10})
	if err != nil {
		t.Fatalf("paged ListWorkspaces: %v", err)
	}
	if len(paged.Workspaces) != 1 || paged.HasMore {
		t.Fatalf("offset paging mismatch: %+v", paged)
	}
	negativeOffset, err := rt.ListWorkspaces(ctx, protocol.WorkspacesListParams{Offset: -10, Limit: 1})
	if err != nil {
		t.Fatalf("negative-offset ListWorkspaces: %v", err)
	}
	if len(negativeOffset.Workspaces) != 1 || negativeOffset.Workspaces[0].ID != limited.Workspaces[0].ID {
		t.Fatalf("negative offset did not clamp to zero: %+v", negativeOffset)
	}
	beyond, err := rt.ListWorkspaces(ctx, protocol.WorkspacesListParams{Offset: 99, Limit: 10})
	if err != nil {
		t.Fatalf("beyond-end ListWorkspaces: %v", err)
	}
	if len(beyond.Workspaces) != 0 || beyond.Workspaces == nil || beyond.HasMore {
		t.Fatalf("beyond-end paging mismatch: %+v", beyond)
	}

	emptyDir := filepath.Join(t.TempDir(), "Empty 项目")
	if err := os.MkdirAll(emptyDir, 0o755); err != nil {
		t.Fatal(err)
	}
	emptyWorkspace, err := st.EnsureWorkspace(ctx, emptyDir)
	if err != nil {
		t.Fatalf("ensure empty workspace: %v", err)
	}
	zeroCounts, err := rt.ListWorkspaces(ctx, protocol.WorkspacesListParams{Query: emptyWorkspace, Limit: 10})
	if err != nil {
		t.Fatalf("zero-count ListWorkspaces: %v", err)
	}
	if len(zeroCounts.Workspaces) != 1 || zeroCounts.Workspaces[0].SessionCount != 0 || zeroCounts.Workspaces[0].ActiveSessionCount != 0 {
		t.Fatalf("zero-count workspace mismatch: %+v", zeroCounts)
	}
	zeroEncoded, err := json.Marshal(zeroCounts.Workspaces[0])
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(zeroEncoded), `"sessionCount":0`) || !strings.Contains(string(zeroEncoded), `"activeSessionCount":0`) {
		t.Fatalf("zero session counts must be encoded rather than omitted: %s", zeroEncoded)
	}
}

func TestWorkspaceListDirectoryNormalizationHiddenAndLimit(t *testing.T) {
	rt := workspaceTestGitRuntime()
	if home, err := os.UserHomeDir(); err == nil {
		homeResult, err := rt.ListDirectory(context.Background(), protocol.FSListParams{})
		if err != nil {
			t.Fatalf("empty path should fall back to home: %v", err)
		}
		wantHome, _ := filepath.Abs(filepath.Clean(home))
		if homeResult.Path != wantHome {
			t.Fatalf("home fallback mismatch: got %q want %q", homeResult.Path, wantHome)
		}
		blankResult, err := rt.ListDirectory(context.Background(), protocol.FSListParams{Path: "  \t  "})
		if err != nil {
			t.Fatalf("whitespace path should fall back to home: %v", err)
		}
		if blankResult.Path != wantHome {
			t.Fatalf("whitespace home fallback mismatch: got %q want %q", blankResult.Path, wantHome)
		}
	}
	if _, err := rt.ListDirectory(context.Background(), protocol.FSListParams{Path: filepath.Join("relative", "path")}); err == nil || !strings.HasPrefix(err.Error(), "bad_params") {
		t.Fatalf("relative fs.list path was not rejected: %v", err)
	}
	base := t.TempDir()
	parent := filepath.Join(base, "父 目录")
	child := filepath.Join(parent, "child dir")
	if err := os.MkdirAll(child, 0o755); err != nil {
		t.Fatal(err)
	}
	workspaceTestWriteFile(t, filepath.Join(child, "文件 名.txt"), "hello")
	workspaceTestWriteFile(t, filepath.Join(child, ".hidden-file"), "hidden")
	if err := os.MkdirAll(filepath.Join(child, ".hidden-dir"), 0o755); err != nil {
		t.Fatal(err)
	}

	normalizedInput := filepath.Join(parent, "child dir", "..", "child dir")
	result, err := rt.ListDirectory(context.Background(), protocol.FSListParams{Path: normalizedInput})
	if err != nil {
		t.Fatalf("ListDirectory: %v", err)
	}
	wantPath, err := filepath.Abs(filepath.Clean(child))
	if err != nil {
		t.Fatal(err)
	}
	if result.Path != wantPath {
		t.Fatalf("normalized path mismatch: got %q want %q", result.Path, wantPath)
	}
	if result.ParentPath != filepath.Clean(parent) {
		t.Fatalf("parent mismatch: got %q want %q", result.ParentPath, parent)
	}
	if len(result.Entries) != 1 || result.Entries[0].Name != "文件 名.txt" {
		t.Fatalf("hidden files/directories were not filtered: %+v", result.Entries)
	}
	if result.Entries[0].Kind != protocol.FSEntryKindFile || result.Entries[0].SizeBytes != int64(len("hello")) {
		t.Fatalf("file metadata mismatch: %+v", result.Entries[0])
	}
	if result.GeneratedAt == 0 {
		t.Fatalf("generatedAt is zero: %+v", result)
	}

	withHidden, err := rt.ListDirectory(context.Background(), protocol.FSListParams{Path: child, ShowHidden: true})
	if err != nil {
		t.Fatalf("ListDirectory showHidden: %v", err)
	}
	if len(withHidden.Entries) != 3 {
		t.Fatalf("showHidden entry count mismatch: %+v", withHidden.Entries)
	}
	if withHidden.Entries[0].Kind != protocol.FSEntryKindDirectory {
		t.Fatalf("directories must sort before files: %+v", withHidden.Entries)
	}

	dirsOnly, err := rt.ListDirectory(context.Background(), protocol.FSListParams{Path: child, ShowHidden: true, DirectoriesOnly: true})
	if err != nil {
		t.Fatalf("ListDirectory directoriesOnly: %v", err)
	}
	if len(dirsOnly.Entries) != 1 || dirsOnly.Entries[0].Kind != protocol.FSEntryKindDirectory {
		t.Fatalf("directoriesOnly mismatch: %+v", dirsOnly.Entries)
	}

	limited, err := rt.ListDirectory(context.Background(), protocol.FSListParams{Path: child, ShowHidden: true, Limit: 1})
	if err != nil {
		t.Fatalf("ListDirectory limit: %v", err)
	}
	if len(limited.Entries) != 1 || !limited.HasMore {
		t.Fatalf("directory limit mismatch: %+v", limited)
	}
	paged, err := rt.ListDirectory(context.Background(), protocol.FSListParams{Path: child, ShowHidden: true, Offset: 1, Limit: 1})
	if err != nil {
		t.Fatalf("ListDirectory offset page: %v", err)
	}
	if len(paged.Entries) != 1 || !paged.HasMore {
		t.Fatalf("directory offset paging mismatch: %+v", paged)
	}
	negativeOffset, err := rt.ListDirectory(context.Background(), protocol.FSListParams{Path: child, ShowHidden: true, Offset: -5, Limit: 1})
	if err != nil {
		t.Fatalf("ListDirectory negative offset: %v", err)
	}
	if len(negativeOffset.Entries) != 1 || negativeOffset.Entries[0].Name != limited.Entries[0].Name {
		t.Fatalf("directory negative offset did not clamp to zero: %+v", negativeOffset)
	}
	beyond, err := rt.ListDirectory(context.Background(), protocol.FSListParams{Path: child, ShowHidden: true, Offset: 99, Limit: 1})
	if err != nil {
		t.Fatalf("ListDirectory beyond-end page: %v", err)
	}
	if len(beyond.Entries) != 0 || beyond.Entries == nil || beyond.HasMore {
		t.Fatalf("directory beyond-end paging mismatch: %+v", beyond)
	}
	if _, err := rt.ListDirectory(context.Background(), protocol.FSListParams{Path: filepath.Join("relative", "path")}); err == nil || !strings.HasPrefix(err.Error(), "bad_params") {
		t.Fatalf("expected relative-path bad_params error, got %v", err)
	}

	if goruntime.GOOS == "windows" {
		windowsHidden := filepath.Join(child, "winhidden.txt")
		workspaceTestWriteFile(t, windowsHidden, "hidden")
		if output, err := exec.Command("attrib", "+h", "+r", windowsHidden).CombinedOutput(); err == nil {
			withoutHidden, err := rt.ListDirectory(context.Background(), protocol.FSListParams{Path: child})
			if err != nil {
				t.Fatalf("ListDirectory hidden attribute check: %v", err)
			}
			for _, entry := range withoutHidden.Entries {
				if entry.Name == "winhidden.txt" {
					t.Fatalf("Windows hidden attribute was not honored: %+v", withoutHidden.Entries)
				}
			}
			withAttribute, err := rt.ListDirectory(context.Background(), protocol.FSListParams{Path: child, ShowHidden: true})
			if err != nil {
				t.Fatalf("ListDirectory show hidden attribute: %v", err)
			}
			found := false
			for _, entry := range withAttribute.Entries {
				if entry.Name == "winhidden.txt" {
					found = true
					if !entry.Hidden || !entry.ReadOnly {
						t.Fatalf("Windows attributes mismatch: %+v", entry)
					}
				}
			}
			if !found {
				t.Fatalf("showHidden omitted Windows hidden file: %+v", withAttribute.Entries)
			}
		} else {
			t.Logf("attrib unavailable; skipping Windows attribute assertion: %v: %s", err, output)
		}
		if len(result.Roots) == 0 {
			t.Fatalf("Windows roots were not advertised")
		}
		for _, root := range result.Roots {
			if len(root.Path) != 3 || root.Path[1] != ':' || root.Path[2] != '\\' || root.Kind != protocol.FSEntryKindDirectory {
				t.Fatalf("malformed Windows root entry: %+v", root)
			}
		}
	} else if len(result.Roots) != 0 {
		t.Fatalf("non-Windows roots should be omitted: %+v", result.Roots)
	}
}

func TestWorkspaceListDirectoryHardLimitLargeDirectory(t *testing.T) {
	rt := workspaceTestGitRuntime()
	dir := t.TempDir()
	for i := 0; i < protocol.FSListMaxLimit+5; i++ {
		workspaceTestWriteFile(t, filepath.Join(dir, fmt.Sprintf("file-%04d.txt", i)), "")
	}
	result, err := rt.ListDirectory(context.Background(), protocol.FSListParams{Path: dir, Limit: protocol.FSListMaxLimit + 500})
	if err != nil {
		t.Fatalf("ListDirectory large directory: %v", err)
	}
	if len(result.Entries) != protocol.FSListMaxLimit || !result.HasMore {
		t.Fatalf("hard limit mismatch: len=%d hasMore=%v", len(result.Entries), result.HasMore)
	}
	if result.Entries[0].Name != "file-0000.txt" {
		t.Fatalf("entries are not deterministically sorted: first=%q", result.Entries[0].Name)
	}
}

func TestWorkspaceNormalizeRepoRelativePath(t *testing.T) {
	valid := map[string]string{
		"dir/中文 文件.txt":   "dir/中文 文件.txt",
		"./dir//file.txt": "dir/file.txt",
		".":               "",
		"":                "",
	}
	for input, want := range valid {
		got, err := workspaceNormalizeRepoRelativePath(input)
		if err != nil || got != want {
			t.Fatalf("normalize %q: got %q err=%v want %q", input, got, err, want)
		}
	}
	nativeSeparatorInput := `dir\sub\file.txt`
	nativeSeparatorWant := nativeSeparatorInput
	if goruntime.GOOS == "windows" {
		nativeSeparatorWant = "dir/sub/file.txt"
	}
	if got, err := workspaceNormalizeRepoRelativePath(nativeSeparatorInput); err != nil || got != nativeSeparatorWant {
		t.Fatalf("native separator normalization: got %q err=%v want %q", got, err, nativeSeparatorWant)
	}
	invalid := []string{"../secret", "dir/../../secret", "dir/../file.txt", "/tmp/secret", "bad\x00path", `\\server\share`, `C:\secret`, `C:secret`}
	if goruntime.GOOS == "windows" {
		invalid = append(invalid, `\server\share`)
	}
	for _, input := range invalid {
		if got, err := workspaceNormalizeRepoRelativePath(input); err == nil {
			t.Fatalf("unsafe path %q was accepted as %q", input, got)
		}
	}
}

func TestWorkspaceCanonicalHostAbsolutePathWindowsForms(t *testing.T) {
	if goruntime.GOOS != "windows" {
		t.Skip("Windows path semantics")
	}
	if got, err := workspaceCanonicalHostAbsolutePath(`C:`); err != nil || got != `C:\` {
		t.Fatalf("bare drive canonicalization mismatch: %q, %v", got, err)
	}
	for _, input := range []string{`C:foo`, `\foo`, `relative`} {
		if got, err := workspaceCanonicalHostAbsolutePath(input); err == nil {
			t.Fatalf("relative/host-dependent path %q unexpectedly accepted as %q", input, got)
		}
	}
	if got, err := workspaceCanonicalHostAbsolutePath(`\\server\share`); err != nil || !strings.HasPrefix(got, `\\`) {
		t.Fatalf("UNC absolute path rejected or mangled: %q, %v", got, err)
	}
}

func TestWorkspaceTruncatedDiffPrefixPrefersCompleteLines(t *testing.T) {
	if got := string(workspaceTruncatedDiffPrefix([]byte("abc\ndef"))); got != "abc\n" {
		t.Fatalf("line truncation mismatch: %q", got)
	}
	multibyte := append([]byte("abc"), 0xe4, 0xb8) // truncated 中 rune
	if got := string(workspaceTruncatedDiffPrefix(multibyte)); got != "abc" {
		t.Fatalf("utf8 truncation mismatch: %q", got)
	}
}

func TestWorkspaceUTF8SanitizedLengthCounterMatchesStrings(t *testing.T) {
	rng := rand.New(rand.NewSource(7))
	for iteration := 0; iteration < 200; iteration++ {
		data := make([]byte, rng.Intn(180))
		for i := range data {
			data[i] = byte(rng.Intn(256))
		}
		// Make valid multibyte sequences common enough to exercise chunk stitching.
		if len(data) > 8 && iteration%3 == 0 {
			copy(data[2:], "中文 abc")
		}
		chunkSizes := []int{1, 2, 3, 5, 17, len(data)}
		for _, chunkSize := range chunkSizes {
			if chunkSize == 0 {
				continue
			}
			var counter workspaceUTF8SanitizedLengthCounter
			for start := 0; start < len(data); start += chunkSize {
				end := start + chunkSize
				if end > len(data) {
					end = len(data)
				}
				counter.Write(data[start:end])
			}
			want := int64(len(strings.ToValidUTF8(string(data), "\uFFFD")))
			if got := counter.workspaceFinish(); got != want {
				t.Fatalf("iteration %d chunk %d sanitized length mismatch: got %d want %d data=% x", iteration, chunkSize, got, want, data)
			}
		}
	}
}

func gitMobileTestRequireGit(t *testing.T) string {
	t.Helper()
	gitPath, err := exec.LookPath("git")
	if err != nil {
		t.Skip("git is not installed on this host")
	}
	return gitPath
}

func gitMobileTestRun(t *testing.T, gitPath, dir string, args ...string) string {
	t.Helper()
	safeArgs := []string{"-c", "core.fsmonitor=false", "-c", "core.hooksPath=" + os.DevNull}
	safeArgs = append(safeArgs, args...)
	cmd := exec.Command(gitPath, safeArgs...)
	cmd.Dir = dir
	cmd.Env = append(os.Environ(), "LC_ALL=C", "LANG=C", "GIT_TERMINAL_PROMPT=0")
	output, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("git %s failed in %s: %v\n%s", strings.Join(args, " "), dir, err, output)
	}
	return string(output)
}

func gitMobileTestInitRepo(t *testing.T) (string, string) {
	t.Helper()
	gitPath := gitMobileTestRequireGit(t)
	repo := t.TempDir()
	gitMobileTestRun(t, gitPath, repo, "init", "-q")
	gitMobileTestRun(t, gitPath, repo, "config", "user.email", "sa07@example.test")
	gitMobileTestRun(t, gitPath, repo, "config", "user.name", "SA-07")
	gitMobileTestRun(t, gitPath, repo, "config", "core.autocrlf", "false")
	return gitPath, repo
}

func gitMobileTestCommitAll(t *testing.T, gitPath, repo, message string) {
	t.Helper()
	gitMobileTestRun(t, gitPath, repo, "add", "-A")
	gitMobileTestRun(t, gitPath, repo, "commit", "-qm", message)
}

func TestGitStatusRepositoryAndNonRepository(t *testing.T) {
	gitPath, repo := gitMobileTestInitRepo(t)
	tracked := filepath.Join(repo, "dir", "文件 名.txt")
	workspaceTestWriteFile(t, tracked, "one\n")
	gitMobileTestCommitAll(t, gitPath, repo, "initial")

	workspaceTestWriteFile(t, tracked, "one\ntwo\n")
	workspaceTestWriteFile(t, filepath.Join(repo, "staged.txt"), "staged\n")
	gitMobileTestRun(t, gitPath, repo, "add", "staged.txt")
	workspaceTestWriteFile(t, filepath.Join(repo, "untracked.txt"), "untracked\n")

	rt := workspaceTestGitRuntime()
	result, err := rt.GitStatus(context.Background(), protocol.WorkspaceGitStatusParams{WorkspaceGitLocator: protocol.WorkspaceGitLocator{Cwd: repo}})
	if err != nil {
		t.Fatalf("GitStatus: %v", err)
	}
	if !result.IsRepo || result.Clean || result.Root == "" {
		t.Fatalf("repository result mismatch: %+v", result)
	}
	if result.Branch == "" || result.Detached {
		t.Fatalf("branch state mismatch: %+v", result)
	}
	if result.StagedCount != 1 || result.ModifiedCount != 1 || result.UntrackedCount != 1 || result.ConflictedCount != 0 {
		t.Fatalf("status counts mismatch: %+v", result)
	}
	entries := map[string]protocol.WorkspaceGitStatusEntry{}
	for _, entry := range result.Entries {
		entries[entry.Path] = entry
		if strings.Contains(entry.Path, "\\") {
			t.Fatalf("entry path is not repo-relative slash form: %q", entry.Path)
		}
	}
	if entries["dir/文件 名.txt"].Status != protocol.GitStatusKindModified {
		t.Fatalf("modified entry mismatch: %+v", entries)
	}
	if entries["staged.txt"].Status != protocol.GitStatusKindAdded || !entries["staged.txt"].Staged {
		t.Fatalf("staged entry mismatch: %+v", entries)
	}
	if entries["untracked.txt"].Status != protocol.GitStatusKindUntracked || !entries["untracked.txt"].Untracked {
		t.Fatalf("untracked entry mismatch: %+v", entries)
	}
	if result.Head == nil || len(result.Head.Hash) < 20 || result.Head.Subject != "initial" || result.Head.CommittedAt == 0 {
		t.Fatalf("head summary mismatch: %+v", result.Head)
	}
	nested, err := rt.GitStatus(context.Background(), protocol.WorkspaceGitStatusParams{WorkspaceGitLocator: protocol.WorkspaceGitLocator{Cwd: filepath.Join(repo, "dir")}})
	if err != nil {
		t.Fatalf("GitStatus nested cwd: %v", err)
	}
	if !nested.IsRepo || nested.Root != result.Root {
		t.Fatalf("nested cwd root mismatch: %+v want root %q", nested, result.Root)
	}

	includeUntracked := false
	limited, err := rt.GitStatus(context.Background(), protocol.WorkspaceGitStatusParams{
		WorkspaceGitLocator: protocol.WorkspaceGitLocator{Cwd: repo},
		IncludeUntracked:    &includeUntracked,
		MaxEntries:          1,
	})
	if err != nil {
		t.Fatalf("GitStatus filtered: %v", err)
	}
	if limited.UntrackedCount != 0 || len(limited.Entries) != 1 || !limited.Truncated {
		t.Fatalf("filtered/limited status mismatch: %+v", limited)
	}

	if _, err := rt.GitStatus(context.Background(), protocol.WorkspaceGitStatusParams{WorkspaceGitLocator: protocol.WorkspaceGitLocator{Cwd: filepath.Join("relative", "repo")}}); err == nil || !strings.HasPrefix(err.Error(), "bad_params") {
		t.Fatalf("relative git cwd was not rejected: %v", err)
	}

	st := workspaceTestOpenStore(t)
	workspaceID, err := st.EnsureWorkspace(context.Background(), repo)
	if err != nil {
		t.Fatalf("ensure workspace: %v", err)
	}
	rtWithStore := NewRuntime(st, RuntimeOptions{})
	byWorkspace, err := rtWithStore.GitStatus(context.Background(), protocol.WorkspaceGitStatusParams{WorkspaceGitLocator: protocol.WorkspaceGitLocator{WorkspaceID: workspaceID, Cwd: repo}})
	if err != nil {
		t.Fatalf("GitStatus by workspace: %v", err)
	}
	if byWorkspace.WorkspaceID != workspaceID {
		t.Fatalf("workspace id was not propagated: %+v", byWorkspace)
	}
	if _, err := rtWithStore.GitStatus(context.Background(), protocol.WorkspaceGitStatusParams{WorkspaceGitLocator: protocol.WorkspaceGitLocator{WorkspaceID: workspaceID, Cwd: t.TempDir()}}); err == nil || !strings.Contains(err.Error(), "bad_params") {
		t.Fatalf("mismatched workspace cwd was not rejected: %v", err)
	}
	if _, err := rtWithStore.GitStatus(context.Background(), protocol.WorkspaceGitStatusParams{WorkspaceGitLocator: protocol.WorkspaceGitLocator{WorkspaceID: "ws_missing"}}); err == nil || !strings.Contains(err.Error(), "workspace_not_found") {
		t.Fatalf("missing workspace was not rejected: %v", err)
	}

	nonRepo := t.TempDir()
	nonRepoResult, err := rt.GitStatus(context.Background(), protocol.WorkspaceGitStatusParams{WorkspaceGitLocator: protocol.WorkspaceGitLocator{Cwd: nonRepo}})
	if err != nil {
		t.Fatalf("GitStatus non-repo should succeed: %v", err)
	}
	if nonRepoResult.IsRepo || len(nonRepoResult.Entries) != 0 || nonRepoResult.Head != nil {
		t.Fatalf("non-repo result mismatch: %+v", nonRepoResult)
	}

	_, emptyRepo := gitMobileTestInitRepo(t)
	gitMobileTestRun(t, gitPath, emptyRepo, "config", "core.fsmonitor", "echo fsmon-ran > fsmon-marker")
	emptyResult, err := rt.GitStatus(context.Background(), protocol.WorkspaceGitStatusParams{WorkspaceGitLocator: protocol.WorkspaceGitLocator{Cwd: emptyRepo}})
	if err != nil {
		t.Fatalf("GitStatus empty repo: %v", err)
	}
	if !emptyResult.IsRepo || !emptyResult.Clean || emptyResult.Head != nil || len(emptyResult.Entries) != 0 {
		t.Fatalf("empty repo result mismatch: %+v", emptyResult)
	}
	if _, err := os.Stat(filepath.Join(emptyRepo, "fsmon-marker")); !os.IsNotExist(err) {
		t.Fatalf("repository fsmonitor executed during read-only status; stat err=%v", err)
	}
}

func TestGitStatusInsideLinkedWorktree(t *testing.T) {
	gitPath, repo := gitMobileTestInitRepo(t)
	workspaceTestWriteFile(t, filepath.Join(repo, "base.txt"), "base\n")
	gitMobileTestCommitAll(t, gitPath, repo, "initial")
	worktree := filepath.Join(t.TempDir(), "linked worktree 中文")
	gitMobileTestRun(t, gitPath, repo, "worktree", "add", "-b", "sa07-worktree", worktree)

	rt := workspaceTestGitRuntime()
	result, err := rt.GitStatus(context.Background(), protocol.WorkspaceGitStatusParams{WorkspaceGitLocator: protocol.WorkspaceGitLocator{Cwd: worktree}})
	if err != nil {
		t.Fatalf("GitStatus linked worktree: %v", err)
	}
	wantRoot, err := filepath.Abs(filepath.Clean(worktree))
	if err != nil {
		t.Fatal(err)
	}
	if !result.IsRepo || result.Root != filepath.Clean(wantRoot) || result.Branch != "sa07-worktree" {
		t.Fatalf("linked worktree result mismatch: %+v want root %q", result, wantRoot)
	}
}

func TestGitStatusRejectsAmbientRepositoryOverride(t *testing.T) {
	t.Setenv("GIT_DIR", filepath.Join(t.TempDir(), "other.git"))
	rt := workspaceTestGitRuntime()
	_, err := rt.GitStatus(context.Background(), protocol.WorkspaceGitStatusParams{WorkspaceGitLocator: protocol.WorkspaceGitLocator{Cwd: t.TempDir()}})
	if err == nil || !strings.Contains(err.Error(), "git_error") || !strings.Contains(err.Error(), "GIT_DIR") {
		t.Fatalf("ambient GIT_DIR was not rejected: %v", err)
	}
}

func TestGitMobileStatusParserRenameConflictAndTrackingHeaders(t *testing.T) {
	parser := gitMobileNewStatusParser(10)
	record := "# branch.head master\x00" +
		"# branch.upstream origin/master\x00" +
		"# branch.ab +2 -3\x00" +
		"2 RM N... 100644 100644 100644 h1 h2 R100 new 中文.txt\x00old name.txt\x00" +
		"u UU N... 100644 100644 100644 100644 h1 h2 h3 conflict path.txt\x00"
	// Feed the stream in the middle of a rename record to exercise the parser's
	// incremental NUL buffering rather than only one-write input.
	cut := len(record) / 2
	if _, err := parser.Write([]byte(record[:cut])); err != nil {
		t.Fatalf("first parser write: %v", err)
	}
	if _, err := parser.Write([]byte(record[cut:])); err != nil {
		t.Fatalf("second parser write: %v", err)
	}
	if err := parser.gitMobileFinish(); err != nil {
		t.Fatalf("finish parser: %v", err)
	}
	if parser.branch != "master" || parser.upstream != "origin/master" || parser.ahead != 2 || parser.behind != 3 {
		t.Fatalf("tracking headers mismatch: %+v", parser)
	}
	if len(parser.entries) != 2 {
		t.Fatalf("entry count mismatch: %+v", parser.entries)
	}
	rename := parser.entries[0]
	if rename.Status != protocol.GitStatusKindRenamed || rename.Path != "new 中文.txt" || rename.PreviousPath != "old name.txt" || !rename.Staged {
		t.Fatalf("rename parse mismatch: %+v", rename)
	}
	conflict := parser.entries[1]
	if conflict.Status != protocol.GitStatusKindConflicted || !conflict.Conflicted || conflict.Path != "conflict path.txt" {
		t.Fatalf("conflict parse mismatch: %+v", conflict)
	}
	if parser.stagedCount != 1 || parser.modifiedCount != 1 || parser.conflictedCount != 1 {
		t.Fatalf("parser counts mismatch: staged=%d modified=%d conflicted=%d", parser.stagedCount, parser.modifiedCount, parser.conflictedCount)
	}
}

func TestGitDiffPathsSummariesAndTruncation(t *testing.T) {
	gitPath, repo := gitMobileTestInitRepo(t)
	trackedRel := "dir/文件 名.txt"
	tracked := filepath.Join(repo, filepath.FromSlash(trackedRel))
	invalidRel := "dir/invalid 文件.txt"
	invalidTracked := filepath.Join(repo, filepath.FromSlash(invalidRel))
	dashRel := "-dash 文件.txt"
	dashTracked := filepath.Join(repo, filepath.FromSlash(dashRel))
	workspaceTestWriteFile(t, tracked, "one\n")
	workspaceTestWriteFile(t, invalidTracked, "zero\n")
	workspaceTestWriteFile(t, dashTracked, "dash\n")
	gitMobileTestCommitAll(t, gitPath, repo, "initial")

	workspaceTestWriteFile(t, tracked, "one\ntwo\n")
	workspaceTestWriteFile(t, filepath.Join(repo, "staged new.txt"), "new\n")
	gitMobileTestRun(t, gitPath, repo, "add", "staged new.txt")

	rt := workspaceTestGitRuntime()
	diff, err := rt.GitDiff(context.Background(), protocol.WorkspaceGitDiffParams{WorkspaceGitLocator: protocol.WorkspaceGitLocator{Cwd: repo}})
	if err != nil {
		t.Fatalf("GitDiff: %v", err)
	}
	if diff.Format != protocol.GitDiffFormatUnified || diff.Staged || diff.Truncated {
		t.Fatalf("diff metadata mismatch: %+v", diff)
	}
	if !strings.Contains(diff.Diff, "diff --git") || !strings.Contains(diff.Diff, "+two") || !strings.Contains(diff.Diff, "文件 名.txt") {
		t.Fatalf("diff content mismatch:\n%s", diff.Diff)
	}
	if strings.Contains(diff.Diff, "staged new.txt") {
		t.Fatalf("unstaged diff unexpectedly contains staged file:\n%s", diff.Diff)
	}
	if len(diff.Files) != 1 || diff.Files[0].NewPath != trackedRel || diff.Files[0].Status != protocol.GitStatusKindModified {
		t.Fatalf("file summary mismatch: %+v", diff.Files)
	}
	if diff.Files[0].Additions != 1 || diff.Files[0].Deletions != 0 || diff.Files[0].Binary {
		t.Fatalf("numstat mismatch: %+v", diff.Files[0])
	}

	pathInput := trackedRel
	if goruntime.GOOS == "windows" {
		pathInput = `dir\文件 名.txt`
	}
	filtered, err := rt.GitDiff(context.Background(), protocol.WorkspaceGitDiffParams{
		WorkspaceGitLocator: protocol.WorkspaceGitLocator{Cwd: repo},
		Path:                pathInput,
	})
	if err != nil {
		t.Fatalf("GitDiff path filter: %v", err)
	}
	if filtered.Path != trackedRel || len(filtered.Files) != 1 || filtered.Files[0].NewPath != trackedRel {
		t.Fatalf("path normalization/filter mismatch: %+v", filtered)
	}

	staged, err := rt.GitDiff(context.Background(), protocol.WorkspaceGitDiffParams{
		WorkspaceGitLocator: protocol.WorkspaceGitLocator{Cwd: repo},
		Staged:              true,
	})
	if err != nil {
		t.Fatalf("GitDiff staged: %v", err)
	}
	if !staged.Staged || !strings.Contains(staged.Diff, "staged new.txt") {
		t.Fatalf("staged diff mismatch:\n%s", staged.Diff)
	}

	negativeContext, err := rt.GitDiff(context.Background(), protocol.WorkspaceGitDiffParams{
		WorkspaceGitLocator: protocol.WorkspaceGitLocator{Cwd: repo},
		ContextLines:        -10,
	})
	if err != nil || !strings.Contains(negativeContext.Diff, "+two") {
		t.Fatalf("negative contextLines should use the default: result=%+v err=%v", negativeContext, err)
	}

	truncated, err := rt.GitDiff(context.Background(), protocol.WorkspaceGitDiffParams{
		WorkspaceGitLocator: protocol.WorkspaceGitLocator{Cwd: repo},
		MaxBytes:            64,
	})
	if err != nil {
		t.Fatalf("GitDiff truncation: %v", err)
	}
	if !truncated.Truncated || int64(len(truncated.Diff)) > 64 || truncated.DiffBytes <= int64(len(truncated.Diff)) {
		t.Fatalf("truncation mismatch: bytes=%d len=%d truncated=%v", truncated.DiffBytes, len(truncated.Diff), truncated.Truncated)
	}

	for _, badPath := range []string{"../outside", filepath.Join(repo, "dir")} {
		if _, err := rt.GitDiff(context.Background(), protocol.WorkspaceGitDiffParams{
			WorkspaceGitLocator: protocol.WorkspaceGitLocator{Cwd: repo},
			Path:                badPath,
		}); err == nil || !strings.HasPrefix(err.Error(), "bad_params") {
			t.Fatalf("bad path %q did not produce bad_params: %v", badPath, err)
		}
	}

	workspaceTestWriteFile(t, invalidTracked, string([]byte{'v', 'a', 'l', 'i', 'd', '\n', 0xff, 'x', '\n'}))
	invalidUTF8, err := rt.GitDiff(context.Background(), protocol.WorkspaceGitDiffParams{
		WorkspaceGitLocator: protocol.WorkspaceGitLocator{Cwd: repo},
		Path:                invalidRel,
	})
	if err != nil {
		t.Fatalf("GitDiff invalid utf8 source: %v", err)
	}
	if !utf8.ValidString(invalidUTF8.Diff) || !strings.Contains(invalidUTF8.Diff, "\uFFFD") {
		t.Fatalf("invalid source bytes were not repaired deterministically: diff=%q bytes=%d files=%+v", invalidUTF8.Diff, invalidUTF8.DiffBytes, invalidUTF8.Files)
	}
	if !invalidUTF8.Truncated && invalidUTF8.DiffBytes != int64(len(invalidUTF8.Diff)) {
		t.Fatalf("untruncated diffBytes mismatch: got %d len %d", invalidUTF8.DiffBytes, len(invalidUTF8.Diff))
	}

	rawDiffCmd := exec.Command(gitPath, "-c", "core.fsmonitor=false", "-c", "core.hooksPath="+os.DevNull, "-c", "core.quotepath=false", "--literal-pathspecs", "diff", "--no-ext-diff", "--no-textconv", "--find-renames", "--ignore-submodules=dirty", "--", invalidRel)
	rawDiffCmd.Dir = repo
	rawInvalidDiff, err := rawDiffCmd.Output()
	if err != nil {
		t.Fatalf("direct invalid utf8 diff probe: %v", err)
	}
	truncatedInvalidUTF8, err := rt.GitDiff(context.Background(), protocol.WorkspaceGitDiffParams{
		WorkspaceGitLocator: protocol.WorkspaceGitLocator{Cwd: repo},
		Path:                invalidRel,
		MaxBytes:            64,
	})
	if err != nil {
		t.Fatalf("GitDiff truncated invalid utf8 source: %v", err)
	}
	wantSanitizedBytes := int64(len(strings.ToValidUTF8(string(rawInvalidDiff), "\uFFFD")))
	if !truncatedInvalidUTF8.Truncated || truncatedInvalidUTF8.DiffBytes != wantSanitizedBytes || int64(len(truncatedInvalidUTF8.Diff)) > 64 || !utf8.ValidString(truncatedInvalidUTF8.Diff) {
		t.Fatalf("truncated invalid utf8 diffBytes mismatch: got %d want %d len=%d truncated=%v diff=%q", truncatedInvalidUTF8.DiffBytes, wantSanitizedBytes, len(truncatedInvalidUTF8.Diff), truncatedInvalidUTF8.Truncated, truncatedInvalidUTF8.Diff)
	}

	workspaceTestWriteFile(t, dashTracked, "dash\nchanged\n")
	dashDiff, err := rt.GitDiff(context.Background(), protocol.WorkspaceGitDiffParams{
		WorkspaceGitLocator: protocol.WorkspaceGitLocator{Cwd: repo},
		Path:                dashRel,
	})
	if err != nil {
		t.Fatalf("GitDiff dash-prefixed path: %v", err)
	}
	if !strings.Contains(dashDiff.Diff, "+changed") || len(dashDiff.Files) != 1 || dashDiff.Files[0].NewPath != dashRel {
		t.Fatalf("dash-prefixed path diff mismatch: %+v", dashDiff)
	}

	if _, err := rt.GitDiff(context.Background(), protocol.WorkspaceGitDiffParams{WorkspaceGitLocator: protocol.WorkspaceGitLocator{Cwd: t.TempDir()}}); err == nil || !strings.HasPrefix(err.Error(), "workspace_not_repo") {
		t.Fatalf("non-repo diff error mismatch: %v", err)
	}
}

func TestGitMobileCombineDiffSummariesDeduplicatesConflictedPath(t *testing.T) {
	files := gitMobileCombineDiffSummaries(
		[]gitMobileNameStatusRecord{
			{status: 'U', newPath: "f.txt"},
			{status: 'M', newPath: "f.txt"},
		},
		[]gitMobileNumstatRecord{
			{newPath: "f.txt"},
			{newPath: "f.txt", additions: 4},
		},
	)
	if len(files) != 1 || files[0].Status != protocol.GitStatusKindConflicted || files[0].Additions != 4 {
		t.Fatalf("conflict summary dedupe mismatch: %+v", files)
	}
}

func TestGitMobileCombineDiffSummariesIncludesUnmatchedNumstat(t *testing.T) {
	files := gitMobileCombineDiffSummaries(nil, []gitMobileNumstatRecord{
		{newPath: "z.txt", additions: 1},
		{newPath: "a.bin", binary: true, deletions: 2},
	})
	if len(files) != 2 || files[0].NewPath != "a.bin" || files[0].Status != protocol.GitStatusKindUnknown || !files[0].Binary || files[1].NewPath != "z.txt" {
		t.Fatalf("unmatched numstat ordering/status mismatch: %+v", files)
	}
}

func TestGitMobileFilterConfigKeysAndEnvironment(t *testing.T) {
	output := []byte("filter.foo.clean\x00filter.foo=bar.process\x00filter.Foo.smudge\x00filter.z.required\x00filter.x.other\x00diff.x.textconv\x00")
	keys, err := gitMobileParseFilterConfigKeys(output)
	if err != nil {
		t.Fatalf("parse filter keys: %v", err)
	}
	want := []string{"filter.Foo.smudge", "filter.foo.clean", "filter.foo=bar.process", "filter.z.required"}
	if !reflect.DeepEqual(keys, want) {
		t.Fatalf("filter keys mismatch: got %#v want %#v", keys, want)
	}
	env := gitMobileEnvironment(keys)
	if got := workspaceTestEnvironmentValue(env, "GIT_CONFIG_PARAMETERS"); got != "" {
		t.Fatalf("GIT_CONFIG_PARAMETERS was not neutralized: %q", got)
	}
	const staticConfigPairs = 3
	if got := workspaceTestEnvironmentValue(env, "GIT_CONFIG_COUNT"); got != strconv.Itoa(staticConfigPairs+len(keys)) {
		t.Fatalf("GIT_CONFIG_COUNT mismatch: %q", got)
	}
	foundEqualsDriver := false
	foundRequired := false
	foundSubmoduleGuard := false
	for index := 0; index < staticConfigPairs+len(keys); index++ {
		key := workspaceTestEnvironmentValue(env, "GIT_CONFIG_KEY_"+strconv.Itoa(index))
		value := workspaceTestEnvironmentValue(env, "GIT_CONFIG_VALUE_"+strconv.Itoa(index))
		if key == "filter.foo=bar.process" && value == "" {
			foundEqualsDriver = true
		}
		if key == "filter.z.required" && value == "false" {
			foundRequired = true
		}
		if key == "submodule.recurse" && value == "false" {
			foundSubmoduleGuard = true
		}
	}
	if !foundEqualsDriver || !foundRequired || !foundSubmoduleGuard {
		t.Fatalf("structured git safety overrides missing: env=%v", env)
	}
}

func workspaceTestEnvironmentValue(env []string, key string) string {
	for _, item := range env {
		if strings.HasPrefix(item, key+"=") {
			return strings.TrimPrefix(item, key+"=")
		}
	}
	return ""
}

func TestGitStatusAndDiffReportRealMergeConflict(t *testing.T) {
	gitPath, repo := gitMobileTestInitRepo(t)
	workspaceTestWriteFile(t, filepath.Join(repo, "conflict.txt"), "base\n")
	gitMobileTestCommitAll(t, gitPath, repo, "base")
	gitMobileTestRun(t, gitPath, repo, "checkout", "-b", "sa07-conflict-side")
	workspaceTestWriteFile(t, filepath.Join(repo, "conflict.txt"), "side\n")
	gitMobileTestCommitAll(t, gitPath, repo, "side")
	gitMobileTestRun(t, gitPath, repo, "checkout", "-")
	workspaceTestWriteFile(t, filepath.Join(repo, "conflict.txt"), "master\n")
	gitMobileTestCommitAll(t, gitPath, repo, "master")
	mergeCmd := exec.Command(gitPath, "-c", "core.fsmonitor=false", "-c", "core.hooksPath="+os.DevNull, "-C", repo, "merge", "sa07-conflict-side")
	mergeOutput, mergeErr := mergeCmd.CombinedOutput()
	if mergeErr == nil {
		t.Fatalf("test merge unexpectedly succeeded: %s", mergeOutput)
	}

	rt := workspaceTestGitRuntime()
	locator := protocol.WorkspaceGitLocator{Cwd: repo}
	status, err := rt.GitStatus(context.Background(), protocol.WorkspaceGitStatusParams{WorkspaceGitLocator: locator})
	if err != nil {
		t.Fatalf("GitStatus conflict: %v", err)
	}
	if status.ConflictedCount == 0 {
		t.Fatalf("conflict missing from status: %+v", status)
	}
	diff, err := rt.GitDiff(context.Background(), protocol.WorkspaceGitDiffParams{WorkspaceGitLocator: locator})
	if err != nil {
		t.Fatalf("GitDiff conflict: %v", err)
	}
	if len(diff.Files) != 1 || diff.Files[0].NewPath != "conflict.txt" || diff.Files[0].Status != protocol.GitStatusKindConflicted {
		t.Fatalf("conflict diff files mismatch: %+v", diff.Files)
	}
}

func TestGitDiffNeutralizesRepositoryFilterExecution(t *testing.T) {
	gitPath, repo := gitMobileTestInitRepo(t)
	gitMobileTestRun(t, gitPath, repo, "config", "filter.sa07.clean", "echo clean-ran >> marker; cat")
	gitMobileTestRun(t, gitPath, repo, "config", "filter.sa07.required", "true")
	gitMobileTestRun(t, gitPath, repo, "config", "diff.external", "echo external-diff-ran >> external-marker; false")
	workspaceTestWriteFile(t, filepath.Join(repo, ".gitattributes"), "*.txt filter=sa07\n")
	workspaceTestWriteFile(t, filepath.Join(repo, "filtered.txt"), "initial\n")
	gitMobileTestCommitAll(t, gitPath, repo, "initial")
	_ = os.Remove(filepath.Join(repo, "marker"))
	workspaceTestWriteFile(t, filepath.Join(repo, "filtered.txt"), "initial\nchanged\n")

	rt := workspaceTestGitRuntime()
	result, err := rt.GitDiff(context.Background(), protocol.WorkspaceGitDiffParams{WorkspaceGitLocator: protocol.WorkspaceGitLocator{Cwd: repo}})
	if err != nil {
		t.Fatalf("GitDiff with required filter: %v", err)
	}
	if !strings.Contains(result.Diff, "+changed") {
		t.Fatalf("filtered diff mismatch: %q", result.Diff)
	}
	if _, err := os.Stat(filepath.Join(repo, "marker")); !os.IsNotExist(err) {
		t.Fatalf("repository filter executed during read-only diff; stat err=%v", err)
	}
	if _, err := os.Stat(filepath.Join(repo, "external-marker")); !os.IsNotExist(err) {
		t.Fatalf("repository external diff executed during read-only diff; stat err=%v", err)
	}
}

func TestGitDiffCleanRepositoryReturnsEmptyArrays(t *testing.T) {
	gitPath, repo := gitMobileTestInitRepo(t)
	workspaceTestWriteFile(t, filepath.Join(repo, "clean.txt"), "clean\n")
	gitMobileTestCommitAll(t, gitPath, repo, "initial")

	rt := workspaceTestGitRuntime()
	result, err := rt.GitDiff(context.Background(), protocol.WorkspaceGitDiffParams{WorkspaceGitLocator: protocol.WorkspaceGitLocator{Cwd: repo}})
	if err != nil {
		t.Fatalf("GitDiff clean repository: %v", err)
	}
	if result.Diff != "" || result.DiffBytes != 0 || result.Truncated || len(result.Files) != 0 || result.Files == nil {
		t.Fatalf("clean diff mismatch: %+v", result)
	}
}

func TestGitDiffRenameAndBinarySummaries(t *testing.T) {
	gitPath, repo := gitMobileTestInitRepo(t)
	oldPath := filepath.Join(repo, "old name.txt")
	workspaceTestWriteFile(t, oldPath, "one\n")
	binaryPath := filepath.Join(repo, "bin.dat")
	if err := os.WriteFile(binaryPath, []byte{0, 1, 2, 3}, 0o644); err != nil {
		t.Fatalf("write binary fixture: %v", err)
	}
	gitMobileTestCommitAll(t, gitPath, repo, "initial")

	newRel := "renamed 中文.txt"
	gitMobileTestRun(t, gitPath, repo, "mv", "old name.txt", newRel)
	withChange, err := os.ReadFile(filepath.Join(repo, newRel))
	if err != nil {
		t.Fatalf("read renamed fixture: %v", err)
	}
	withChange = append(withChange, []byte("two\n")...)
	if err := os.WriteFile(filepath.Join(repo, newRel), withChange, 0o644); err != nil {
		t.Fatalf("modify renamed fixture: %v", err)
	}
	if err := os.WriteFile(binaryPath, []byte{0, 1, 2, 3, 4, 5}, 0o644); err != nil {
		t.Fatalf("modify binary fixture: %v", err)
	}
	gitMobileTestRun(t, gitPath, repo, "add", "-A")

	rt := workspaceTestGitRuntime()
	result, err := rt.GitDiff(context.Background(), protocol.WorkspaceGitDiffParams{
		WorkspaceGitLocator: protocol.WorkspaceGitLocator{Cwd: repo},
		Staged:              true,
	})
	if err != nil {
		t.Fatalf("GitDiff rename/binary: %v", err)
	}
	files := map[string]protocol.GitDiffFileSummary{}
	for _, file := range result.Files {
		files[file.NewPath] = file
	}
	renamed, ok := files[newRel]
	if !ok {
		t.Fatalf("rename summary missing: %+v", result.Files)
	}
	if renamed.Status != protocol.GitStatusKindRenamed || renamed.OldPath != "old name.txt" || renamed.Additions != 1 || renamed.Deletions != 0 {
		t.Fatalf("rename summary mismatch: %+v", renamed)
	}
	binary, ok := files["bin.dat"]
	if !ok || !binary.Binary || binary.Status != protocol.GitStatusKindModified {
		t.Fatalf("binary summary mismatch: %+v", files)
	}
}

func TestWorkspaceUsageStatsAdapter(t *testing.T) {
	ctx := context.Background()
	st := workspaceTestOpenStore(t)
	rt := NewRuntime(st, RuntimeOptions{})
	workspaceID, err := st.EnsureWorkspace(ctx, t.TempDir())
	if err != nil {
		t.Fatalf("ensure workspace: %v", err)
	}
	sess, err := st.CreateSession(ctx, store.CreateSessionInput{WorkspaceID: workspaceID, ProfileID: "profile", ActiveModel: "model-a"})
	if err != nil {
		t.Fatalf("create session: %v", err)
	}
	turn, err := st.StartTurn(ctx, store.StartTurnInput{SessionID: sess.ID})
	if err != nil {
		t.Fatalf("start turn: %v", err)
	}
	inputTokens := int64(11)
	outputTokens := int64(7)
	cost := 0.25
	if err := st.FinishTurn(ctx, turn.ID, store.FinishTurnInput{Status: store.TurnStatusCompleted, InputTokens: &inputTokens, OutputTokens: &outputTokens, CostUSD: &cost}); err != nil {
		t.Fatalf("finish turn: %v", err)
	}

	result, err := rt.UsageStats(ctx, protocol.StatsUsageParams{})
	if err != nil {
		t.Fatalf("UsageStats: %v", err)
	}
	if result.Days != protocol.StatsUsageDefaultDays || len(result.Daily) != protocol.StatsUsageDefaultDays {
		t.Fatalf("default window mismatch: days=%d len=%d", result.Days, len(result.Daily))
	}
	if result.GeneratedAt == 0 || result.Timezone != "UTC" {
		t.Fatalf("adapter metadata mismatch: %+v", result)
	}
	start, err := time.Parse("2006-01-02", result.StartDay)
	if err != nil {
		t.Fatalf("parse startDay: %v", err)
	}
	for i, day := range result.Daily {
		want := start.AddDate(0, 0, i).Format("2006-01-02")
		if day.Day != want {
			t.Fatalf("gap or ordering error at index %d: got %q want %q", i, day.Day, want)
		}
		if day.Models == nil {
			t.Fatalf("models must be an empty array, not nil, on %s", day.Day)
		}
	}
	if result.Totals.TurnCount != 1 || result.Totals.InputTokens != inputTokens || result.Totals.OutputTokens != outputTokens || result.Totals.CostUSD != cost {
		t.Fatalf("totals mismatch: %+v", result.Totals)
	}
	foundModel := false
	for _, day := range result.Daily {
		for _, model := range day.Models {
			if model.Model == "model-a" && model.TurnCount == 1 {
				foundModel = true
			}
		}
	}
	if !foundModel {
		t.Fatalf("model attribution missing: %+v", result.Daily)
	}

	capped, err := rt.UsageStats(ctx, protocol.StatsUsageParams{Days: protocol.StatsUsageMaxDays + 10})
	if err != nil {
		t.Fatalf("UsageStats capped: %v", err)
	}
	if capped.Days != protocol.StatsUsageMaxDays || len(capped.Daily) != protocol.StatsUsageMaxDays {
		t.Fatalf("max days clamp mismatch: days=%d len=%d", capped.Days, len(capped.Daily))
	}
}
