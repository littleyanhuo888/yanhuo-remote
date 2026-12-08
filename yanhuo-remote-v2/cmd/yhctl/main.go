package main

import (
	"bytes"
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"net/http"
	"os"
	"strings"
	"time"

	"yanhuo-remote-v2/internal/protocol"
)

func main() {
	if len(os.Args) < 2 {
		usage()
		os.Exit(2)
	}
	var err error
	switch os.Args[1] {
	case "pair-code":
		err = pairCodeCmd(os.Args[2:])
	case "hosts":
		err = hostsCmd(os.Args[2:])
	case "rpc":
		err = rpcCmd(os.Args[2:])
	case "local":
		err = localCmd(os.Args[2:])
	default:
		usage()
		os.Exit(2)
	}
	if err != nil {
		fmt.Fprintln(os.Stderr, "error:", err)
		os.Exit(1)
	}
}

func usage() {
	fmt.Println(`yhctl commands:
  pair-code --relay URL --token OWNER_TOKEN
  hosts     --relay URL --token OWNER_TOKEN
  rpc       --relay URL --token OWNER_TOKEN --host HOST_ID --method agents.list [--params JSON]
  local     --addr http://127.0.0.1:4880 --token LOCAL_TOKEN --path /api/agents`)
}

func pairCodeCmd(args []string) error {
	fs := flag.NewFlagSet("pair-code", flag.ContinueOnError)
	relay := fs.String("relay", "", "relay URL")
	token := fs.String("token", "", "owner token")
	_ = fs.Parse(args)
	if *relay == "" || *token == "" {
		return fmt.Errorf("--relay and --token are required")
	}
	return printResponse(request(http.MethodPost, *relay+"/api/pairing-codes", *token, nil))
}

func hostsCmd(args []string) error {
	fs := flag.NewFlagSet("hosts", flag.ContinueOnError)
	relay := fs.String("relay", "", "relay URL")
	token := fs.String("token", "", "owner token")
	_ = fs.Parse(args)
	if *relay == "" || *token == "" {
		return fmt.Errorf("--relay and --token are required")
	}
	return printResponse(request(http.MethodGet, *relay+"/api/hosts", *token, nil))
}

func rpcCmd(args []string) error {
	fs := flag.NewFlagSet("rpc", flag.ContinueOnError)
	relay := fs.String("relay", "", "relay URL")
	token := fs.String("token", "", "owner token")
	host := fs.String("host", "", "host id")
	method := fs.String("method", "", "rpc method")
	params := fs.String("params", "", "params json")
	_ = fs.Parse(args)
	if *relay == "" || *token == "" || *host == "" || *method == "" {
		return fmt.Errorf("--relay, --token, --host and --method are required")
	}
	var raw json.RawMessage
	if *params != "" {
		if !json.Valid([]byte(*params)) {
			return fmt.Errorf("invalid params json")
		}
		raw = json.RawMessage(*params)
	}
	body, _ := json.Marshal(protocol.RPCRequest{ID: "yhctl", Kind: protocol.StreamKindRPC, Method: *method, Params: raw})
	url := strings.TrimRight(*relay, "/") + "/api/hosts/" + *host + "/rpc"
	return printResponse(request(http.MethodPost, url, *token, body))
}

func localCmd(args []string) error {
	fs := flag.NewFlagSet("local", flag.ContinueOnError)
	addr := fs.String("addr", "http://127.0.0.1:4880", "local hostd URL")
	token := fs.String("token", "", "local token")
	path := fs.String("path", "/api/agents", "local api path")
	_ = fs.Parse(args)
	if *token == "" {
		return fmt.Errorf("--token is required")
	}
	return printResponse(request(http.MethodGet, strings.TrimRight(*addr, "/")+*path, *token, nil))
}

func request(method, url, token string, body []byte) (*http.Response, error) {
	var reader io.Reader
	if body != nil {
		reader = bytes.NewReader(body)
	}
	req, err := http.NewRequest(method, url, reader)
	if err != nil {
		return nil, err
	}
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	req.Header.Set("Authorization", "Bearer "+token)
	client := &http.Client{Timeout: 35 * time.Second}
	return client.Do(req)
}

func printResponse(resp *http.Response, err error) error {
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	b, err := io.ReadAll(resp.Body)
	if err != nil {
		return err
	}
	var pretty bytes.Buffer
	if json.Indent(&pretty, b, "", "  ") == nil {
		fmt.Println(pretty.String())
	} else {
		fmt.Println(string(b))
	}
	if resp.StatusCode >= 400 {
		return fmt.Errorf("http %s", resp.Status)
	}
	return nil
}
