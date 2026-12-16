package islo

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"os/exec"
	"regexp"
	"strings"
	"time"
)

// Error kinds, in order of how the bridge reacts to them.
const (
	ErrKindAuth        = "islo_not_authenticated"
	ErrKindNotFound    = "islo_not_found"
	ErrKindRateLimited = "islo_rate_limited"
	ErrKindRejected    = "islo_rejected"
	ErrKindNetwork     = "islo_network"
	ErrKindAPI         = "islo_api_error"
	ErrKindCLI         = "islo_cli_error"
)

// APIError is every failure of one `islo api` call. Message is safe to show
// to the user: it never contains a request body or a credential.
type APIError struct {
	Kind    string
	Status  int
	Code    string
	Message string
}

func (e *APIError) Error() string {
	text := e.Kind
	if e.Message != "" {
		text += ": " + e.Message
	}
	return Redact(text)
}

// AsAPIError reports whether err is an authentication failure, i.e. the host
// has to run `islo login` before anything else can work.
func IsAuthError(err error) bool {
	var apiErr *APIError
	return errors.As(err, &apiErr) && apiErr.Kind == ErrKindAuth
}

// Caller issues one authenticated control-plane request. It is an interface
// so tests can stand in for the CLI.
type Caller interface {
	// Call runs METHOD on path (a control-plane path such as
	// /factories/{f}/line-runs/{id}/conversation) with an optional JSON body.
	Call(ctx context.Context, method, path string, body []byte) (status int, resp []byte, err error)
}

// CLICaller implements Caller on top of the official `islo api` command,
// which owns the login session. The body goes in through stdin
// (`--input -`), never on the command line, and the process is started
// without a shell, so nothing is interpolated.
type CLICaller struct {
	// CLI is the absolute path of islo.exe.
	CLI string
	// Dir is the child's working directory. It must not be a repository:
	// islo reads project configuration (islo.yaml) from the cwd, and the
	// chat must not forward anything from the host workspace.
	Dir string
	// Timeout bounds one request. Zero means 30s.
	Timeout time.Duration
	// Run replaces exec.CommandContext in tests.
	Run func(ctx context.Context, cli string, args []string, stdin []byte, dir string) (stdout []byte, err error)
}

// queryWorkaround is appended to every path. islo 0.95.0 answers 404 for any
// endpoint without a query string (it mis-builds the request URL), so every
// request carries one empty, harmless query.
const queryWorkaround = "?"

func (c *CLICaller) Call(ctx context.Context, method, path string, body []byte) (int, []byte, error) {
	return c.callPlane(ctx, "control", method, path, body)
}

func (c *CLICaller) callPlane(ctx context.Context, plane, method, path string, body []byte) (int, []byte, error) {
	timeout := c.Timeout
	if timeout <= 0 {
		timeout = 30 * time.Second
	}
	ctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()

	args := []string{"api"}
	if plane != "" && plane != "control" {
		args = append(args, "--plane", plane)
	}
	requestPath := path
	if !strings.Contains(requestPath, "?") {
		requestPath += queryWorkaround
	}
	args = append(args, requestPath, "-X", method, "-o", "json", "-i")
	if body != nil {
		args = append(args, "--input", "-")
	}
	run := c.Run
	if run == nil {
		run = runCLI
	}
	stdout, err := run(ctx, c.CLI, args, body, c.Dir)
	if err != nil {
		// islo api writes its JSON error document to stdout and exits 1.
		return classifyFailure(err, stdout)
	}
	status, respBody, parseErr := parseIncludeOutput(stdout)
	if parseErr != nil {
		return 0, nil, &APIError{Kind: ErrKindCLI, Message: parseErr.Error()}
	}
	return status, respBody, nil
}

var sandboxNameRe = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$`)

// CreateShare exposes one loopback port of the sandbox through Islo's share
// service. The MCP endpoint is intentionally public: Islo's private-share
// flow is browser-only, while the cloud agent is an API client.
func (c *CLICaller) CreateShare(ctx context.Context, sandbox string, port, ttlSeconds int) (*WorkspaceShare, error) {
	if !sandboxNameRe.MatchString(sandbox) {
		return nil, &APIError{Kind: ErrKindRejected, Message: "Islo sandbox 名称无效,无法创建 workspace share"}
	}
	if port <= 0 || port > 65535 {
		return nil, &APIError{Kind: ErrKindRejected, Message: "workspace MCP 端口无效"}
	}
	if ttlSeconds <= 0 {
		ttlSeconds = 2 * 60 * 60
	}
	body, _ := json.Marshal(map[string]any{
		"port": port, "ttl_seconds": ttlSeconds, "visibility": "public",
	})
	status, resp, err := c.callPlane(ctx, "compute", "POST", "/sandboxes/"+url.PathEscape(sandbox)+"/shares", body)
	if err != nil {
		return nil, err
	}
	if status < 200 || status >= 300 {
		return nil, &APIError{Kind: ErrKindAPI, Status: status, Message: "创建 Islo workspace share 失败"}
	}
	var raw struct {
		ShareID   string `json:"share_id"`
		ID        string `json:"id"`
		URL       string `json:"url"`
		ExpiresAt string `json:"expires_at"`
	}
	if err := json.Unmarshal(resp, &raw); err != nil {
		return nil, &APIError{Kind: ErrKindAPI, Status: status, Message: "Islo workspace share 响应无法解析"}
	}
	id := raw.ShareID
	if id == "" {
		id = raw.ID
	}
	if id == "" || !strings.HasPrefix(raw.URL, "https://") {
		return nil, &APIError{Kind: ErrKindAPI, Status: status, Message: "Islo workspace share 响应缺少 id 或 https url"}
	}
	share := &WorkspaceShare{ID: id, URL: strings.TrimRight(raw.URL, "/")}
	if raw.ExpiresAt != "" {
		if at, err := time.Parse(time.RFC3339Nano, raw.ExpiresAt); err == nil {
			share.ExpiresAt = at.Unix()
		}
	}
	if share.ExpiresAt == 0 {
		share.ExpiresAt = time.Now().Add(time.Duration(ttlSeconds) * time.Second).Unix()
	}
	return share, nil
}

// DeleteShare best-effort removes a share previously created for a workspace
// endpoint. A missing share is already gone, so it is not an error.
func (c *CLICaller) DeleteShare(ctx context.Context, sandbox, shareID string) error {
	if !sandboxNameRe.MatchString(sandbox) || shareID == "" {
		return nil
	}
	status, _, err := c.callPlane(ctx, "compute", "DELETE", "/sandboxes/"+url.PathEscape(sandbox)+"/shares/"+url.PathEscape(shareID), nil)
	if err != nil {
		var apiErr *APIError
		if errors.As(err, &apiErr) && apiErr.Kind == ErrKindNotFound {
			return nil
		}
		return err
	}
	if status == 404 || (status >= 200 && status < 300) {
		return nil
	}
	return &APIError{Kind: ErrKindAPI, Status: status, Message: "删除旧 Islo workspace share 失败"}
}

func runCLI(ctx context.Context, cli string, args []string, stdin []byte, dir string) ([]byte, error) {
	cmd := exec.CommandContext(ctx, cli, args...)
	cmd.Dir = dir
	if stdin != nil {
		cmd.Stdin = bytes.NewReader(stdin)
	}
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	out, err := cmd.Output()
	if err != nil {
		// The CLI prints short diagnostics to stderr in plain mode; keep the
		// first line so a missing binary or a crash is still identifiable.
		if line := firstLine(stderr.String()); line != "" && len(bytes.TrimSpace(out)) == 0 {
			return out, fmt.Errorf("%s: %s", err, line)
		}
		return out, err
	}
	return out, nil
}

func firstLine(s string) string {
	s = strings.TrimSpace(s)
	if i := strings.IndexAny(s, "\r\n"); i >= 0 {
		s = s[:i]
	}
	if len(s) > 300 {
		s = s[:300]
	}
	return s
}

var statusLineRe = regexp.MustCompile(`^HTTP/\S+\s+(\d{3})`)

// parseIncludeOutput splits the `--include` format: a status line, headers,
// a blank line, then the untouched response body.
func parseIncludeOutput(out []byte) (int, []byte, error) {
	text := strings.ReplaceAll(string(out), "\r\n", "\n")
	status := 0
	for {
		lineEnd := strings.IndexByte(text, '\n')
		line := text
		if lineEnd >= 0 {
			line = text[:lineEnd]
		}
		if m := statusLineRe.FindStringSubmatch(strings.TrimSpace(line)); m != nil {
			fmt.Sscanf(m[1], "%d", &status)
		}
		if lineEnd < 0 {
			if status == 0 {
				return 0, nil, fmt.Errorf("islo api 输出中没有 HTTP 状态行")
			}
			return status, nil, nil
		}
		text = text[lineEnd+1:]
		if strings.TrimSpace(line) == "" {
			break
		}
	}
	return status, []byte(text), nil
}

type cliErrorDoc struct {
	Code    string `json:"code"`
	Message string `json:"message"`
	Details *struct {
		Body *struct {
			Code    string `json:"code"`
			Message string `json:"message"`
			Hint    string `json:"hint"`
			Detail  any    `json:"detail"`
		} `json:"body"`
		Response *struct {
			StatusLine string `json:"status_line"`
		} `json:"response"`
	} `json:"details"`
}

// classifyFailure turns a non-zero exit of `islo api` into an APIError. On
// failure the CLI writes a JSON error document to stdout; without one (a
// crash, a network error) the exit status is all there is.
func classifyFailure(runErr error, stdout []byte) (int, []byte, error) {
	doc := findErrorDoc(stdout)
	apiErr := &APIError{Kind: ErrKindCLI, Message: firstLine(runErr.Error())}
	if doc != nil {
		apiErr.Code = doc.Code
		if doc.Message != "" {
			apiErr.Message = doc.Message
		}
		if doc.Details != nil {
			if doc.Details.Response != nil {
				if m := statusLineRe.FindStringSubmatch(doc.Details.Response.StatusLine); m != nil {
					fmt.Sscanf(m[1], "%d", &apiErr.Status)
				}
			}
			if doc.Details.Body != nil {
				if doc.Details.Body.Message != "" {
					apiErr.Message = doc.Details.Body.Message
				}
				// Validation errors keep the actionable part in hint.
				if doc.Details.Body.Hint != "" {
					apiErr.Message += ": " + doc.Details.Body.Hint
				}
				if doc.Details.Body.Code != "" {
					apiErr.Code = doc.Details.Body.Code
				}
			}
		}
	}
	lower := strings.ToLower(apiErr.Code + " " + apiErr.Message)
	switch {
	case apiErr.Status == 401 || apiErr.Status == 403 || strings.Contains(lower, "authentication required") || strings.Contains(lower, "not authenticated") || strings.Contains(lower, "unauthorized"):
		apiErr.Kind = ErrKindAuth
		apiErr.Message = "Islo 未登录或登录已过期,请在主机上运行 islo login"
	case apiErr.Status == 404 || apiErr.Code == "RESOURCE_NOT_FOUND":
		apiErr.Kind = ErrKindNotFound
	case apiErr.Status == 429:
		apiErr.Kind = ErrKindRateLimited
		apiErr.Message = "Islo 请求过于频繁(429),请稍后重试"
	case apiErr.Status == 422 || apiErr.Status == 400 || apiErr.Status == 409:
		apiErr.Kind = ErrKindRejected
	case apiErr.Status >= 500:
		apiErr.Kind = ErrKindAPI
	case apiErr.Status > 0:
		apiErr.Kind = ErrKindRejected
	case strings.Contains(lower, "network error") || strings.Contains(lower, "timed out") || strings.Contains(lower, "deadline exceeded") || errors.Is(runErr, context.DeadlineExceeded):
		apiErr.Kind = ErrKindNetwork
		apiErr.Message = "无法连接 Islo API(网络错误或超时)"
	}
	// Upstream bodies and CLI diagnostics can echo the request's credentials.
	apiErr.Message, apiErr.Code = Redact(apiErr.Message), Redact(apiErr.Code)
	return apiErr.Status, nil, apiErr
}

// secretPatterns match credentials as they appear in HTTP headers, JSON
// documents and CLI diagnostics. Each keeps the keyword and replaces the
// value, so the error stays readable.
var secretPatterns = []*regexp.Regexp{
	regexp.MustCompile(`(?i)(bearer\s+)[^\s"',;\\]+`),
	regexp.MustCompile(`(?i)(authorization["']?\s*[:=]\s*["']?)[^\s"',;}]+`),
	regexp.MustCompile(`(?i)((?:[\w-]*(?:token|secret|password|passwd|api[_-]?key|api-key))["']?\s*[:=]\s*["']?)[^\s"',;}\\]+`),
	regexp.MustCompile(`(/(?:mcp|call)/)[0-9a-f]{32,}`),
	regexp.MustCompile(`\byh_(?:owner|device|local)_[A-Za-z0-9_-]+`),
	regexp.MustCompile(`\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+`),
}

// Redact removes credentials from text that is about to become user-visible,
// such as an error that will reach the chat UI or the journal.
func Redact(text string) string {
	for _, re := range secretPatterns {
		group := "$1<redacted>"
		if re.NumSubexp() == 0 {
			group = "<redacted>"
		}
		text = re.ReplaceAllString(text, group)
	}
	return text
}

// findErrorDoc returns the CLI's JSON error document, or a short redacted
// summary when stdout is not JSON.
func findErrorDoc(raw []byte) *cliErrorDoc {
	text := bytes.TrimSpace(raw)
	if len(text) == 0 {
		return nil
	}
	start := bytes.IndexByte(text, '{')
	if start < 0 {
		return &cliErrorDoc{Message: firstLine(string(text))}
	}
	var doc cliErrorDoc
	if err := json.Unmarshal(text[start:], &doc); err != nil {
		return &cliErrorDoc{Message: "islo api 返回了无法解析的错误"}
	}
	return &doc
}
