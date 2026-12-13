package main

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/mdp/qrterminal/v3"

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
	case "mobile-link":
		err = mobileLinkCmd(os.Args[2:])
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
  pair-code   --relay URL --token OWNER_TOKEN
  hosts       --relay URL --token OWNER_TOKEN
  rpc         --relay URL --token OWNER_TOKEN --host HOST_ID --method agents.list [--params JSON]
  local       --addr http://127.0.0.1:4880 --token LOCAL_TOKEN --path /api/agents
  mobile-link --relay URL --token OWNER_TOKEN [--name NAME] [--host HOST_ID] [--url PUBLIC_BASE_URL]
              print a #connect= binding link and QR code for scanning with a phone`)
}

func pairCodeCmd(args []string) error {
	fs := flag.NewFlagSet("pair-code", flag.ContinueOnError)
	relay := fs.String("relay", "", "relay URL")
	token := fs.String("token", "", "owner token")
	_ = fs.Parse(args)
	if *relay == "" || *token == "" {
		return fmt.Errorf("--relay and --token are required")
	}
	return printResponse(request(http.MethodPost, strings.TrimRight(*relay, "/")+"/api/pairing-codes", *token, nil))
}

func hostsCmd(args []string) error {
	fs := flag.NewFlagSet("hosts", flag.ContinueOnError)
	relay := fs.String("relay", "", "relay URL")
	token := fs.String("token", "", "owner token")
	_ = fs.Parse(args)
	if *relay == "" || *token == "" {
		return fmt.Errorf("--relay and --token are required")
	}
	return printResponse(request(http.MethodGet, strings.TrimRight(*relay, "/")+"/api/hosts", *token, nil))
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

/* mobile-link builds a #connect=<base64url(JSON)> binding link consumed by the
 * web client (web/src/lib/deepLink.ts) and renders it as a half-block QR code
 * so a phone can scan it straight off the terminal. The owner token only ever
 * appears inside the generated link itself; validation errors never echo it.
 * Validation mirrors the web-side payload rules so a generated link is always
 * accepted there: absolute http/https relay URL without userinfo/query/hash,
 * token non-empty without control characters, name trimmed to <=80 runes and
 * host id free of whitespace/control characters. */

const (
	connectIDMaxLength     = 512
	connectNameMaxRunes    = 80
	connectQRMaxContentLen = 2900 // panic-safety cap: rsc.io/qr byte-mode ceiling is 2953 at level L
)

type connectPayload struct {
	V          int    `json:"v"`
	RelayURL   string `json:"relayUrl"`
	OwnerToken string `json:"ownerToken"`
	Name       string `json:"name,omitempty"`
	HostID     string `json:"hostId,omitempty"`
}

func mobileLinkCmd(args []string) error {
	fs := flag.NewFlagSet("mobile-link", flag.ContinueOnError)
	relay := fs.String("relay", "", "relay URL the phone will talk to")
	token := fs.String("token", "", "owner token")
	name := fs.String("name", "", "optional profile display name")
	host := fs.String("host", "", "optional host id to preselect")
	publicURL := fs.String("url", "", "optional public base URL of the web app (defaults to --relay)")
	_ = fs.Parse(args)
	if *relay == "" || *token == "" {
		return fmt.Errorf("--relay and --token are required")
	}

	relayURL, err := normalizeConnectURL(*relay)
	if err != nil {
		return fmt.Errorf("invalid --relay: %w", err)
	}
	ownerToken, err := validateConnectToken(*token)
	if err != nil {
		return err
	}
	profileName, err := validateConnectName(*name)
	if err != nil {
		return err
	}
	hostID, err := validateConnectHostID(*host)
	if err != nil {
		return err
	}

	base := relayURL
	if strings.TrimSpace(*publicURL) != "" {
		base, err = normalizeConnectURL(*publicURL)
		if err != nil {
			return fmt.Errorf("invalid --url: %w", err)
		}
	}

	payload := connectPayload{V: 1, RelayURL: relayURL, OwnerToken: ownerToken, Name: profileName, HostID: hostID}
	raw, err := json.Marshal(payload)
	if err != nil {
		return err
	}
	link := base + "/#connect=" + base64.RawURLEncoding.EncodeToString(raw)

	if strings.HasPrefix(relayURL, "http://") || strings.HasPrefix(base, "http://") {
		fmt.Fprintln(os.Stderr, "warning: plain http link exposes the owner token to the network; use https outside trusted LANs")
	}
	if len(link) > connectQRMaxContentLen {
		return fmt.Errorf("binding link is too long for a qr code; shorten the url or names")
	}

	fmt.Println(link)
	fmt.Println()
	fmt.Println("scan with the phone camera to bind (or copy the link above):")
	qrterminal.GenerateWithConfig(link, qrterminal.Config{
		Level:      qrterminal.L,
		Writer:     os.Stdout,
		HalfBlocks: true,
		QuietZone:  4,
	})
	return nil
}

// normalizeConnectURL mirrors the web client's normalizeRelayUrl rules except
// that the scheme must be explicit: absolute http/https, no userinfo, no
// query, no fragment, trailing slashes trimmed.
func normalizeConnectURL(raw string) (string, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return "", fmt.Errorf("url is empty")
	}
	u, err := url.Parse(trimmed)
	if err != nil {
		return "", fmt.Errorf("url is not valid")
	}
	if u.Scheme != "http" && u.Scheme != "https" {
		return "", fmt.Errorf("url must be absolute and use http:// or https://")
	}
	if u.Host == "" {
		return "", fmt.Errorf("url must contain a host")
	}
	if u.User != nil {
		return "", fmt.Errorf("url must not contain username or password")
	}
	if u.RawQuery != "" || u.ForceQuery || u.Fragment != "" {
		return "", fmt.Errorf("url must not contain query parameters or a # fragment")
	}
	u.Path = strings.TrimRight(u.Path, "/")
	u.RawPath = ""
	return u.String(), nil
}

// validateConnectToken mirrors the web client's isSafeToken. The token is a
// secret: errors here deliberately use fixed text and never quote it.
func validateConnectToken(raw string) (string, error) {
	token := strings.TrimSpace(raw)
	if token == "" {
		return "", fmt.Errorf("--token must be non-empty")
	}
	if len(token) > connectIDMaxLength {
		return "", fmt.Errorf("--token is too long")
	}
	for _, r := range token {
		if unicode.IsControl(r) {
			return "", fmt.Errorf("--token must not contain control characters")
		}
	}
	return token, nil
}

func validateConnectName(raw string) (string, error) {
	if raw == "" {
		return "", nil
	}
	name := strings.TrimSpace(raw)
	if name == "" {
		return "", fmt.Errorf("--name must be non-empty after trimming whitespace")
	}
	if utf8.RuneCountInString(name) > connectNameMaxRunes {
		return "", fmt.Errorf("--name is too long (max %d characters)", connectNameMaxRunes)
	}
	for _, r := range name {
		if unicode.IsControl(r) {
			return "", fmt.Errorf("--name must not contain control characters")
		}
	}
	return name, nil
}

// validateConnectHostID mirrors the web client's isSafeId: no whitespace, no
// control characters, bounded length.
func validateConnectHostID(raw string) (string, error) {
	if raw == "" {
		return "", nil
	}
	if utf8.RuneCountInString(raw) > connectIDMaxLength {
		return "", fmt.Errorf("--host is too long")
	}
	for _, r := range raw {
		if unicode.IsSpace(r) || unicode.IsControl(r) {
			return "", fmt.Errorf("--host must not contain whitespace or control characters")
		}
	}
	return raw, nil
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
