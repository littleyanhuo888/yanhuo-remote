package notify

import (
	"context"
	"encoding/json"
	"errors"
	"net/url"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"testing"
)

func boolPtr(v bool) *bool             { return &v }
func stringPtr(v string) *string       { return &v }
func int64Ptr(v int64) *int64          { return &v }
func providerPtr(v Provider) *Provider { return &v }

func newTestNotifier(t *testing.T, dir string, opts ...Option) *Notifier {
	t.Helper()
	n, err := NewNotifier(dir, append([]Option{WithLogger(nil)}, opts...)...)
	if err != nil {
		t.Fatalf("NewNotifier: %v", err)
	}
	t.Cleanup(n.Close)
	return n
}

func TestMissingConfigReturnsDisabledDefault(t *testing.T) {
	dir := t.TempDir()
	n := newTestNotifier(t, dir)

	view := n.Config()
	if view.Enabled {
		t.Fatalf("missing config should default to disabled")
	}
	if !view.Events.ApprovalRequested || !view.Events.TurnCompleted || !view.Events.TurnFailed || !view.Events.TurnCancelled || !view.Events.ProcessExit || view.Events.HostReconnected {
		t.Fatalf("default event switches are not ready for first enable: %+v", view.Events)
	}
	if view.IncludePreview {
		t.Fatalf("includePreview must default false")
	}
	if view.Configured {
		t.Fatalf("empty provider must not be configured")
	}
	if _, err := os.Stat(filepath.Join(dir, FileName)); !os.IsNotExist(err) {
		t.Fatalf("reading a missing config must not create it, stat err=%v", err)
	}
	encoded, err := json.Marshal(view)
	if err != nil {
		t.Fatal(err)
	}
	var wire map[string]any
	if err := json.Unmarshal(encoded, &wire); err != nil {
		t.Fatal(err)
	}
	if _, ok := wire["publicBaseUrl"]; !ok {
		t.Fatalf("redacted wire view must always contain publicBaseUrl: %s", encoded)
	}
	if value, ok := wire["hasWebPushVapidKeyPair"]; !ok || value != false {
		t.Fatalf("redacted wire view must keep explicit hasWebPushVapidKeyPair=false: %s", encoded)
	}
}

func TestMalformedConfigDoesNotBlockDisabledFallback(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, FileName)
	if err := os.WriteFile(path, []byte(`{not-json`), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := NewNotifier(dir, WithLogger(nil)); err == nil {
		t.Fatalf("malformed notify.json must be reported instead of silently destroyed")
	} else if strings.Contains(err.Error(), "not-json") {
		t.Fatalf("malformed config error must stay log-safe and not echo file content: %q", err.Error())
	}
	fallback := NewDisabledNotifier(dir, WithLogger(nil))
	t.Cleanup(fallback.Close)
	if fallback.Config().Enabled {
		t.Fatalf("fallback must start disabled")
	}
	if _, err := fallback.Save(context.Background(), ConfigPatch{PublicBaseURL: stringPtr("https://relay.example.com")}); err != nil {
		t.Fatalf("fallback save should atomically replace malformed file: %v", err)
	}
	if _, err := NewNotifier(dir, WithLogger(nil)); err != nil {
		t.Fatalf("replacement config should load cleanly: %v", err)
	}
}

func TestSavePersistsCompleteJSONAtomicallyAndRedacts(t *testing.T) {
	dir := t.TempDir()
	n := newTestNotifier(t, dir)
	webhook := "http://notify.example.com/robot/secret-path?key=supersecret"
	publicBase := "https://relay.example.com"

	view, err := n.Save(context.Background(), ConfigPatch{
		Enabled:       boolPtr(true),
		Provider:      providerPtr(ProviderWebhook),
		WebhookURL:    stringPtr(webhook),
		PublicBaseURL: stringPtr(publicBase),
	})
	if err != nil {
		t.Fatalf("Save: %v", err)
	}
	if !view.Enabled || !view.Configured || view.Provider != ProviderWebhook {
		t.Fatalf("unexpected redacted view: %+v", view)
	}
	if view.WebhookURLHint != "http://notify.example.com" {
		t.Fatalf("webhook hint leaked beyond scheme+host: %q", view.WebhookURLHint)
	}
	if view.PublicBaseURL != publicBase {
		t.Fatalf("publicBaseUrl missing from redacted view: %+v", view)
	}
	viewJSON, _ := json.Marshal(view)
	for _, secret := range []string{webhook, "secret-path", "supersecret"} {
		if strings.Contains(string(viewJSON), secret) {
			t.Fatalf("redacted view contains %q: %s", secret, viewJSON)
		}
	}

	path := filepath.Join(dir, FileName)
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("notify.json was not written: %v", err)
	}
	var persisted Config
	if err := json.Unmarshal(data, &persisted); err != nil {
		t.Fatalf("persisted config is not complete valid JSON: %v\n%s", err, data)
	}
	if persisted.WebhookURL != webhook || persisted.PublicBaseURL != publicBase || !persisted.Enabled {
		t.Fatalf("persisted config mismatch: %+v", persisted)
	}
	if persisted.UpdatedAt == 0 {
		t.Fatalf("updatedAt was not recorded")
	}
	st, err := os.Stat(path)
	if err != nil {
		t.Fatal(err)
	}
	if runtime.GOOS != "windows" && st.Mode().Perm() != 0o600 {
		t.Fatalf("notify.json mode = %o, want 600", st.Mode().Perm())
	}
	entries, err := os.ReadDir(dir)
	if err != nil {
		t.Fatal(err)
	}
	for _, entry := range entries {
		if strings.HasSuffix(entry.Name(), ".tmp") {
			t.Fatalf("atomic save left temporary file %s", entry.Name())
		}
	}
}

func TestAtomicSaveReplacesExistingFileWithValidJSON(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, FileName)
	first := DefaultConfig()
	first.Provider = ProviderWebhook
	first.WebhookURL = "http://example.com/first"
	if err := saveConfigAtomic(path, first); err != nil {
		t.Fatalf("first save: %v", err)
	}
	second := first
	second.WebhookURL = "http://example.com/second"
	second.Enabled = false
	if err := saveConfigAtomic(path, second); err != nil {
		t.Fatalf("replacement save: %v", err)
	}
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	var decoded Config
	if err := json.Unmarshal(data, &decoded); err != nil {
		t.Fatalf("replacement is not valid complete JSON: %v", err)
	}
	if decoded.WebhookURL != "http://example.com/second" {
		t.Fatalf("replacement did not win: %+v", decoded)
	}
}

func TestConcurrentSavesRemainAtomicAndConsistent(t *testing.T) {
	dir := t.TempDir()
	n := newTestNotifier(t, dir)
	const writers = 12
	var wg sync.WaitGroup
	errs := make(chan error, writers)
	for i := 0; i < writers; i++ {
		i := i
		wg.Add(1)
		go func() {
			defer wg.Done()
			_, err := n.Save(context.Background(), ConfigPatch{
				IncludePreview:    boolPtr(i%2 == 0),
				MinTurnDurationMs: int64Ptr(int64(i)),
			})
			errs <- err
		}()
	}
	wg.Wait()
	close(errs)
	for err := range errs {
		if err != nil {
			t.Fatalf("concurrent save failed: %v", err)
		}
	}

	data, err := os.ReadFile(filepath.Join(dir, FileName))
	if err != nil {
		t.Fatal(err)
	}
	var persisted Config
	if err := json.Unmarshal(data, &persisted); err != nil {
		t.Fatalf("concurrent saves produced invalid/partial JSON: %v\n%s", err, data)
	}
	view := n.Config()
	if persisted.IncludePreview != view.IncludePreview || persisted.MinTurnDurationMs != view.MinTurnDurationMs || persisted.UpdatedAt != view.UpdatedAt {
		t.Fatalf("last complete disk write and in-memory config diverged: disk=%+v memory=%+v", persisted, view)
	}
}

func TestPatchNilRetainsAndEmptyStringClearsSecrets(t *testing.T) {
	dir := t.TempDir()
	n := newTestNotifier(t, dir)
	ctx := context.Background()

	_, err := n.Save(ctx, ConfigPatch{
		Provider:      providerPtr(ProviderWebhook),
		WebhookURL:    stringPtr("http://example.com/original?key=original"),
		SigningSecret: stringPtr("signing-secret"),
		PublicBaseURL: stringPtr("https://relay.example.com"),
	})
	if err != nil {
		t.Fatalf("initial save: %v", err)
	}
	view, err := n.Save(ctx, ConfigPatch{IncludePreview: boolPtr(false)})
	if err != nil {
		t.Fatalf("non-secret patch save: %v", err)
	}
	if !view.HasWebhookURL || !view.HasSigningSecret {
		t.Fatalf("nil secret fields must retain stored secrets")
	}
	if view.PublicBaseURL != "https://relay.example.com" {
		t.Fatalf("nil publicBaseUrl patch must retain stored base URL")
	}
	view, err = n.Save(ctx, ConfigPatch{PublicBaseURL: stringPtr("")})
	if err != nil {
		t.Fatalf("clear publicBaseUrl save: %v", err)
	}
	if view.PublicBaseURL != "" {
		t.Fatalf("empty publicBaseUrl must explicitly clear the stored value")
	}

	view, err = n.Save(ctx, ConfigPatch{WebhookURL: stringPtr("")})
	if err != nil {
		t.Fatalf("clear webhook save: %v", err)
	}
	if view.HasWebhookURL {
		t.Fatalf("empty webhookUrl must explicitly clear stored secret")
	}

	_, err = n.Save(ctx, ConfigPatch{WebhookURL: stringPtr("http://example.com/retained?key=retained")})
	if err != nil {
		t.Fatalf("restore webhook before provider switch: %v", err)
	}

	_, err = n.Save(ctx, ConfigPatch{
		Provider: providerPtr(ProviderTelegram),
		BotToken: stringPtr("123456:telegram-secret"),
		ChatID:   stringPtr("-100123456789"),
	})
	if err != nil {
		t.Fatalf("telegram save: %v", err)
	}
	view = n.Config()
	if !view.HasWebhookURL || !view.HasSigningSecret {
		t.Fatalf("changing to another non-empty provider must retain old provider secrets to avoid surprising credential loss")
	}
	if !view.HasBotToken || !view.HasChatID {
		t.Fatalf("same-patch telegram secrets were not applied: %+v", view)
	}

	_, err = n.Save(ctx, ConfigPatch{Provider: providerPtr(""), Enabled: boolPtr(false)})
	if err != nil {
		t.Fatalf("provider clear save: %v", err)
	}
	view = n.Config()
	if view.Provider != "" || view.HasWebhookURL || view.HasSigningSecret || view.HasBotToken || view.HasChatID {
		t.Fatalf("provider empty string must clear provider-specific secrets: %+v", view)
	}

	_, err = n.Save(ctx, ConfigPatch{Provider: providerPtr(""), BotToken: stringPtr("same-patch-token")})
	if err != nil {
		t.Fatalf("provider clear with same-patch secret should apply in deterministic order: %v", err)
	}
	if !n.Config().HasBotToken {
		t.Fatalf("secret present in the same patch as provider clear must be applied after the clear")
	}
	_, err = n.Save(ctx, ConfigPatch{Provider: providerPtr(""), Enabled: boolPtr(false)})
	if err != nil {
		t.Fatalf("second provider clear save: %v", err)
	}

	_, err = n.Save(ctx, ConfigPatch{Enabled: boolPtr(true), Provider: providerPtr(ProviderTelegram), BotToken: stringPtr("token-only")})
	if err == nil || !strings.HasPrefix(err.Error(), "bad_params:") {
		t.Fatalf("enabling an incomplete provider must fail with bad_params, got %v", err)
	}
}

func TestDeepLinkBaseURLProtocolAliasAndLegacyFileSpelling(t *testing.T) {
	dir := t.TempDir()
	n := newTestNotifier(t, dir)
	view, err := n.Save(context.Background(), ConfigPatch{DeepLinkBaseURL: stringPtr("https://pwa.example.com/mobile/")})
	if err != nil {
		t.Fatalf("deepLinkBaseUrl save: %v", err)
	}
	if view.PublicBaseURL != "https://pwa.example.com/mobile/" || view.DeepLinkBaseURL != view.PublicBaseURL {
		t.Fatalf("deep-link base aliases were not both exposed consistently: %+v", view)
	}
	persisted, err := os.ReadFile(filepath.Join(dir, FileName))
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(persisted), `"publicBaseUrl":"https://pwa.example.com/mobile/"`) && !strings.Contains(string(persisted), `"publicBaseUrl": "https://pwa.example.com/mobile/"`) {
		t.Fatalf("atomic notify.json did not retain required publicBaseUrl field: %s", persisted)
	}

	_, err = n.Save(context.Background(), ConfigPatch{
		PublicBaseURL:   stringPtr("https://one.example.com"),
		DeepLinkBaseURL: stringPtr("https://two.example.com"),
	})
	if err == nil || !strings.HasPrefix(err.Error(), "bad_params:") {
		t.Fatalf("conflicting deep-link aliases must be rejected, got %v", err)
	}

	legacyDir := t.TempDir()
	if err := os.WriteFile(filepath.Join(legacyDir, FileName), []byte(`{"deepLinkBaseUrl":"https://legacy.example.com"}`), 0o600); err != nil {
		t.Fatal(err)
	}
	legacy := newTestNotifier(t, legacyDir)
	if got := legacy.Config().PublicBaseURL; got != "https://legacy.example.com" {
		t.Fatalf("legacy deepLinkBaseUrl file spelling was not accepted: %q", got)
	}

	unsafeDir := t.TempDir()
	if err := os.WriteFile(filepath.Join(unsafeDir, FileName), []byte(`{"publicBaseUrl":"https://legacy.example.com/?deviceToken=secret"}`), 0o600); err != nil {
		t.Fatal(err)
	}
	unsafeLoaded := newTestNotifier(t, unsafeDir)
	if got := unsafeLoaded.Config().PublicBaseURL; got != "" {
		t.Fatalf("unsafe hand-written publicBaseUrl crossed the redacted RPC boundary: %q", got)
	}
}

func TestSaveRejectsEmptyPatch(t *testing.T) {
	dir := t.TempDir()
	n := newTestNotifier(t, dir)
	for name, patch := range map[string]ConfigPatch{
		"empty object": {},
		"empty events": {Events: &EventsPatch{}},
	} {
		if _, err := n.Save(context.Background(), patch); err == nil || !strings.HasPrefix(err.Error(), "bad_params:") {
			t.Fatalf("%s must be rejected as bad_params, got %v", name, err)
		}
	}
}

func TestSaveRejectsNegativeMinTurnDuration(t *testing.T) {
	dir := t.TempDir()
	n := newTestNotifier(t, dir)
	if _, err := n.Save(context.Background(), ConfigPatch{MinTurnDurationMs: int64Ptr(-1)}); err == nil || !strings.HasPrefix(err.Error(), "bad_params:") {
		t.Fatalf("negative minTurnDurationMs must be bad_params, got %v", err)
	}
	if got := n.Config().MinTurnDurationMs; got != 0 {
		t.Fatalf("rejected negative duration mutated config: %d", got)
	}
}

func TestSaveRejectsCredentialBearingPublicBaseURL(t *testing.T) {
	dir := t.TempDir()
	n := newTestNotifier(t, dir)
	_, err := n.Save(context.Background(), ConfigPatch{PublicBaseURL: stringPtr("https://relay.example.com/?deviceToken=secret")})
	if err == nil || !strings.HasPrefix(err.Error(), "bad_params:") {
		t.Fatalf("publicBaseUrl containing a query credential must be rejected, got %v", err)
	}
	if n.Config().PublicBaseURL != "" {
		t.Fatalf("rejected publicBaseUrl was still stored")
	}
}

func TestRedactionNeverReturnsCompleteSecrets(t *testing.T) {
	cfg := Config{
		Provider:          ProviderTelegram,
		WebhookURL:        "https://hooks.example.com/path/secret?key=webhooksecret",
		SigningSecret:     "signing-secret-value",
		BotToken:          "123456:telegram-token-secret",
		ChatID:            "-100123456789",
		WebPushEndpoint:   "https://push.example.com/subscription/endpointsecret",
		WebPushAuth:       "authsecret",
		WebPushP256DH:     "p256dhsecret",
		PublicBaseURL:     "https://relay.example.com",
		LastTestError:     "Post \"https://api.telegram.org/bot123456:telegram-token-secret/sendMessage\": dial tcp failed for -100123456789",
		MinTurnDurationMs: 10,
	}
	view := cfg.Redacted()
	encoded, err := json.Marshal(view)
	if err != nil {
		t.Fatal(err)
	}
	for _, secret := range []string{"webhooksecret", "signing-secret-value", "telegram-token-secret", "-100123456789", "endpointsecret", "authsecret", "p256dhsecret"} {
		if strings.Contains(string(encoded), secret) {
			t.Fatalf("redacted config leaks %q: %s", secret, encoded)
		}
	}
	if view.WebhookURLHint != "https://hooks.example.com" {
		t.Fatalf("unexpected webhook hint %q", view.WebhookURLHint)
	}
	if view.SigningSecretHint != "…alue" {
		t.Fatalf("signing secret hint exposes more than final four: %q", view.SigningSecretHint)
	}
	if view.BotTokenHint != "…cret" {
		t.Fatalf("bot token hint exposes more than final four: %q", view.BotTokenHint)
	}
	if view.ChatIDHint != "…6789" {
		t.Fatalf("chat id hint exposes more than final four: %q", view.ChatIDHint)
	}
	if short := secretTailHint("abcd"); strings.Contains(short, "abcd") || short != "…" {
		t.Fatalf("short secret hint must not expose the complete short secret: %q", short)
	}

	redacted := RedactError(errors.New("Post \"https://api.telegram.org/bot123456:telegram-token-secret/sendMessage\": chat -100123456789 failed with signing-secret-value"), cfg)
	for _, secret := range []string{"123456:telegram-token-secret", "-100123456789", "signing-secret-value", "api.telegram.org/bot"} {
		if strings.Contains(redacted, secret) {
			t.Fatalf("redacted error leaks %q: %q", secret, redacted)
		}
	}
	if len([]rune(redacted)) > 181 {
		t.Fatalf("redacted error was not bounded: %d runes", len([]rune(redacted)))
	}
}

func TestBuildDeepLinkEscapesQueryAndOmitsApprovalWhenEmpty(t *testing.T) {
	if got, want := BuildDeepLink("https://relay.example.com", "h", "s", "a"), "https://relay.example.com/?hostId=h&sessionId=s&approvalId=a"; got != want {
		t.Fatalf("deep link must use exact contract parameter order: got %q want %q", got, want)
	}
	link := BuildDeepLink("https://relay.example.com/", "host & 中文", "session/?id", "approval&=id")
	if !strings.HasPrefix(link, "https://relay.example.com/?hostId=") {
		t.Fatalf("deep link does not use required root form: %q", link)
	}
	u, err := url.Parse(link)
	if err != nil {
		t.Fatalf("generated deep link is invalid: %v", err)
	}
	q := u.Query()
	if q.Get("hostId") != "host & 中文" || q.Get("sessionId") != "session/?id" || q.Get("approvalId") != "approval&=id" {
		t.Fatalf("query values did not round-trip: %q raw=%q", q, u.RawQuery)
	}
	if strings.Contains(u.RawQuery, " & ") || strings.Contains(u.RawQuery, "approval&=id") {
		t.Fatalf("query values were not escaped: %q", u.RawQuery)
	}

	terminal := BuildDeepLink("https://relay.example.com", "h", "s", "")
	if strings.Contains(terminal, "approvalId=") {
		t.Fatalf("terminal deep link must omit empty approvalId: %q", terminal)
	}
	for _, badBase := range []string{
		"https://user:pass@example.com",
		"https://example.com/?deviceToken=secret",
		"https://example.com/deviceToken/secret",
		"https://example.com/#token",
		"ftp://example.com",
	} {
		if got := BuildDeepLink(badBase, "h", "s", "a"); got != "" {
			t.Fatalf("unsafe base %q produced link %q", badBase, got)
		}
	}
	if strings.Contains(link, "ownerToken") || strings.Contains(link, "deviceToken") {
		t.Fatalf("deep link contains credential-like token material: %q", link)
	}
}

func TestBuildEventMessageUsesChineseCopyAndTruncatesPreview(t *testing.T) {
	cfg := DefaultConfig()
	cfg.PublicBaseURL = "https://relay.example.com"
	ev := Event{
		Type:          EventPermissionRequest,
		HostID:        "host-1",
		SessionID:     "session-1",
		SessionTitle:  "修复移动端",
		ApprovalID:    "approval-1",
		ApprovalTitle: "允许 Agent 修改 go.mod 并运行测试",
		Preview:       "这是一段不应该默认外发的 prompt 正文",
	}
	msg := buildEventMessage(cfg, ev)
	if msg.Title != "需要审批" || !strings.Contains(msg.Body, "正在等待你的审批") {
		t.Fatalf("unexpected approval copy: %+v", msg)
	}
	if !strings.Contains(msg.Body, "事项：") {
		t.Fatalf("approval title missing from concise body: %q", msg.Body)
	}
	if strings.Contains(msg.Body, "prompt 正文") {
		t.Fatalf("preview leaked while includePreview=false: %q", msg.Body)
	}
	u, _ := url.Parse(msg.URL)
	if u.Query().Get("approvalId") != "approval-1" {
		t.Fatalf("approval deep link missing approvalId: %q", msg.URL)
	}

	longPreview := strings.Repeat("密钥前缀", 80) + "完整秘密正文"
	cfg.IncludePreview = true
	terminal := buildEventMessage(cfg, Event{
		Type:         EventTurnCompleted,
		HostID:       "host-1",
		SessionID:    "session-1",
		TurnID:       "turn-1",
		ApprovalID:   "must-not-leak",
		Preview:      longPreview,
		SessionTitle: "修复移动端",
	})
	if terminal.Title != "任务已完成" {
		t.Fatalf("unexpected terminal title %q", terminal.Title)
	}
	if strings.Contains(terminal.Body, "完整秘密正文") {
		t.Fatalf("includePreview did not truncate preview: %q", terminal.Body)
	}
	if !strings.Contains(terminal.Body, "…") {
		t.Fatalf("truncated preview should carry ellipsis: %q", terminal.Body)
	}
	terminalURL, _ := url.Parse(terminal.URL)
	if terminalURL.Query().Get("approvalId") != "" || terminal.ApprovalID != "" {
		t.Fatalf("terminal notification must omit approvalId even if input has one: url=%q message=%+v", terminal.URL, terminal)
	}
}
