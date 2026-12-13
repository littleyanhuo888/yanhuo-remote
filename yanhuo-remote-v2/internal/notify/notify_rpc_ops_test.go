package notify_test

import (
	"context"
	"encoding/json"
	"strings"
	"testing"

	"yanhuo-remote-v2/internal/notify"
	"yanhuo-remote-v2/internal/protocol"
	hostruntime "yanhuo-remote-v2/internal/runtime"
)

func TestNotifyOpsRPCRoundTripIsRedactedAndHandlesDeepLinkAlias(t *testing.T) {
	notifier, err := notify.NewNotifier(t.TempDir(), notify.WithLogger(nil))
	if err != nil {
		t.Fatal(err)
	}
	ops := hostruntime.NewNotifyOps(notifier)
	t.Cleanup(ops.Close)

	if _, handled, rpcErr := ops.HandleRPC(context.Background(), "sessions.list", nil); handled || rpcErr != nil {
		t.Fatalf("unrelated method should not be handled: handled=%v err=%v", handled, rpcErr)
	}

	webhook := "http://hooks.example.com/private/path?key=secret"
	saveParams := json.RawMessage(`{"commandId":"cmd-1","config":{"enabled":true,"provider":"webhook","webhookUrl":"` + webhook + `","deepLinkBaseUrl":"https://pwa.example.com"}}`)
	if commandID := hostruntime.NotifyRPCCommandID(saveParams); commandID != "cmd-1" {
		t.Fatalf("NotifyRPCCommandID did not expose the outer dedupe id: %q", commandID)
	}
	result, handled, rpcErr := ops.HandleRPC(context.Background(), string(protocol.RPCMethodNotifyConfigSave), saveParams)
	if !handled || rpcErr != nil {
		t.Fatalf("save was not handled cleanly: handled=%v err=%v", handled, rpcErr)
	}
	encoded, err := json.Marshal(result)
	if err != nil {
		t.Fatal(err)
	}
	for _, leaked := range []string{webhook, "private/path", "key=secret"} {
		if strings.Contains(string(encoded), leaked) {
			t.Fatalf("save RPC result leaks %q: %s", leaked, encoded)
		}
	}
	if !strings.Contains(string(encoded), `"deepLinkBaseUrl":"https://pwa.example.com"`) || !strings.Contains(string(encoded), `"publicBaseUrl":"https://pwa.example.com"`) {
		t.Fatalf("save RPC result misses both deep-link base aliases: %s", encoded)
	}

	result, handled, rpcErr = ops.HandleRPC(context.Background(), string(protocol.RPCMethodNotifyConfigGet), json.RawMessage(`{}`))
	if !handled || rpcErr != nil {
		t.Fatalf("get was not handled cleanly: handled=%v err=%v", handled, rpcErr)
	}
	encoded, _ = json.Marshal(result)
	if strings.Contains(string(encoded), "key=secret") || !strings.Contains(string(encoded), `"webhookUrlHint":"http://hooks.example.com"`) {
		t.Fatalf("get RPC result is not the expected redacted view: %s", encoded)
	}
}

func TestNotifyOpsRPCRejectsMalformedAndEmptySave(t *testing.T) {
	notifier, err := notify.NewNotifier(t.TempDir(), notify.WithLogger(nil))
	if err != nil {
		t.Fatal(err)
	}
	ops := hostruntime.NewNotifyOps(notifier)
	t.Cleanup(ops.Close)

	_, handled, rpcErr := ops.HandleRPC(context.Background(), string(protocol.RPCMethodNotifyConfigSave), json.RawMessage(`{"config":{}}`))
	if !handled || rpcErr == nil || rpcErr.Code != "bad_params" {
		t.Fatalf("empty save must be bad_params: handled=%v err=%+v", handled, rpcErr)
	}
	_, handled, rpcErr = ops.HandleRPC(context.Background(), string(protocol.RPCMethodNotifyConfigSave), json.RawMessage(`{"config":`))
	if !handled || rpcErr == nil || rpcErr.Code != "bad_params" {
		t.Fatalf("malformed save must be bad_params: handled=%v err=%+v", handled, rpcErr)
	}
}
