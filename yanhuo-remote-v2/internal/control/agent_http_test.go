package control

import (
	"bytes"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

func postTRPCTest(t *testing.T, base, token, procedure string, input map[string]any) map[string]any {
	t.Helper()
	body, _ := json.Marshal(map[string]any{"0": map[string]any{"json": input}})
	req, err := http.NewRequest(http.MethodPost, base+"/api/trpc/"+procedure+"?batch=1", bytes.NewReader(body))
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("authorization", "Bearer "+token)
	req.Header.Set("content-type", "application/json")
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer res.Body.Close()
	var rows []map[string]any
	if err := json.NewDecoder(res.Body).Decode(&rows); err != nil {
		t.Fatal(err)
	}
	if res.StatusCode != 200 || len(rows) == 0 {
		t.Fatalf("%s status=%d rows=%v", procedure, res.StatusCode, rows)
	}
	if errObj, ok := rows[0]["error"]; ok {
		t.Fatalf("%s error=%v", procedure, errObj)
	}
	result, ok := rows[0]["result"].(map[string]any)
	if !ok {
		t.Fatalf("%s no result: %v", procedure, rows[0])
	}
	data, ok := result["data"].(map[string]any)
	if !ok {
		t.Fatalf("%s no data: %v", procedure, rows[0])
	}
	jsonValue, ok := data["json"].(map[string]any)
	if !ok {
		if arr, ok := data["json"].([]any); ok {
			return map[string]any{"items": arr}
		}
		return map[string]any{"value": data["json"]}
	}
	return jsonValue
}

func TestAgentProceduresOverHTTP(t *testing.T) {
	modelServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("content-type", "text/event-stream")
		fmt.Fprint(w, "data: {\"choices\":[{\"delta\":{\"reasoning_content\":\"http thinking\"}}]}\n\n")
		fmt.Fprint(w, "data: {\"choices\":[{\"delta\":{\"content\":\"http bot reply\"}}]}\n\n")
		fmt.Fprint(w, "data: [DONE]\n\n")
	}))
	defer modelServer.Close()
	writeTestProviders(t, modelServer.URL)
	server, token := newTestControlServer(t)
	list := postTRPCTest(t, server.URL, token, "agent.list", map[string]any{})
	items, _ := list["items"].([]any)
	if len(items) != 1 {
		t.Fatalf("agent.list=%v", list)
	}
	agent, _ := items[0].(map[string]any)
	agentID, _ := agent["id"].(string)
	if agent["name"] != "烟火 Bot" {
		t.Fatalf("agent=%v", agent)
	}
	get := postTRPCTest(t, server.URL, token, "agent.get", map[string]any{"agentId": agentID})
	if get["canManage"] != true || get["channels"] == nil || get["recentTurns"] == nil {
		t.Fatalf("agent.get shape=%v", get)
	}
	probe := postTRPCTest(t, server.URL, token, "agent.testExecutionTarget", map[string]any{"agentId": agentID})
	if probe["ok"] != true || probe["stage"] != "validated" || probe["mode"] != "local" {
		t.Fatalf("agent.testExecutionTarget=%v", probe)
	}
	dm := postTRPCTest(t, server.URL, token, "agent.openDirectMessage", map[string]any{"agentId": agentID})
	channelID, _ := dm["channelId"].(string)
	if channelID == "" {
		t.Fatalf("dm=%v", dm)
	}
	routines := postTRPCTest(t, server.URL, token, "agentRoutine.list", map[string]any{"agentId": agentID})
	if arr, ok := routines["items"].([]any); !ok || len(arr) != 0 {
		t.Fatalf("routines=%v", routines)
	}
	// A DM message triggers the bot through the real channelMessage.send route.
	postTRPCTest(t, server.URL, token, "channelMessage.send", map[string]any{"channelId": channelID, "body": "hello over http", "clientId": "http-test-1", "mentionedIds": []string{}})
	deadline := time.Now().Add(4 * time.Second)
	for time.Now().Before(deadline) {
		activity := postTRPCTest(t, server.URL, token, "agent.activity", map[string]any{"agentId": agentID})
		turns, _ := activity["turns"].([]any)
		if len(turns) > 0 {
			turn, _ := turns[0].(map[string]any)
			if turn["status"] == "completed" {
				if !strings.Contains(fmt.Sprint(turn["response"]), "http bot reply") {
					t.Fatalf("turn=%v", turn)
				}
				if turn["reason"] != "direct_message" || turn["channelKind"] != "dm" || turn["channelId"] != channelID || turn["actingUserId"] == nil || turn["channelName"] == nil {
					t.Fatalf("activity contract=%v", turn)
				}
				execution, _ := turn["execution"].(map[string]any)
				if execution == nil || execution["mode"] != "local" || execution["channel"] != "local" || execution["executorKind"] != "go-bot-tools" || execution["modelId"] != "test-model" {
					t.Fatalf("execution metadata=%v turn=%v", execution, turn)
				}
				if threadRoot, ok := turn["threadRootId"].(string); ok && threadRoot != "" {
					t.Fatalf("dm threadRootId=%v", threadRoot)
				}
				messages := postTRPCTest(t, server.URL, token, "channelMessage.list", map[string]any{"channelId": channelID, "limit": 20})
				for _, raw := range messages["messages"].([]any) {
					message := raw.(map[string]any)
					if _, ok := message["mentionedIds"].([]any); !ok {
						t.Fatalf("mentionedIds must be an array, got %#v in %v", message["mentionedIds"], message)
					}
				}
				return
			}
		}
		time.Sleep(50 * time.Millisecond)
	}
	activity := postTRPCTest(t, server.URL, token, "agent.activity", map[string]any{"agentId": agentID})
	t.Fatalf("bot turn did not complete: %v", activity)
}

func TestAgentInterruptTurnOverHTTP(t *testing.T) {
	modelServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("content-type", "text/event-stream")
		fmt.Fprint(w, "data: {\"choices\":[{\"delta\":{\"reasoning_content\":\"long\"}}]}\n\n")
		if f, ok := w.(http.Flusher); ok {
			f.Flush()
		}
		<-r.Context().Done()
	}))
	defer modelServer.Close()
	writeTestProviders(t, modelServer.URL)
	server, token := newTestControlServer(t)
	list := postTRPCTest(t, server.URL, token, "agent.list", map[string]any{})
	agent := list["items"].([]any)[0].(map[string]any)
	agentID := agent["id"].(string)
	dm := postTRPCTest(t, server.URL, token, "agent.openDirectMessage", map[string]any{"agentId": agentID})
	postTRPCTest(t, server.URL, token, "channelMessage.send", map[string]any{"channelId": dm["channelId"], "body": "long running", "clientId": "interrupt-http", "mentionedIds": []string{}})
	deadline := time.Now().Add(2 * time.Second)
	var turnID string
	for time.Now().Before(deadline) && turnID == "" {
		activity := postTRPCTest(t, server.URL, token, "agent.activity", map[string]any{"agentId": agentID})
		for _, raw := range activity["turns"].([]any) {
			turn := raw.(map[string]any)
			if turn["status"] == "running" {
				turnID = turn["id"].(string)
			}
		}
		time.Sleep(30 * time.Millisecond)
	}
	if turnID == "" {
		t.Fatal("no running turn")
	}
	result := postTRPCTest(t, server.URL, token, "agent.interruptTurn", map[string]any{"sessionId": dm["sessionId"]})
	if result["interrupted"] != true {
		t.Fatalf("interrupt=%v", result)
	}
	deadline = time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		activity := postTRPCTest(t, server.URL, token, "agent.activity", map[string]any{"agentId": agentID})
		turn := activity["turns"].([]any)[0].(map[string]any)
		if turn["status"] == "interrupted" {
			return
		}
		time.Sleep(30 * time.Millisecond)
	}
	t.Fatal("turn did not become interrupted")
}
