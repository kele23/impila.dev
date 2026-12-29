package modules

import (
	"bytes"
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/caddyserver/caddy/v2"
	_ "github.com/caddyserver/caddy/v2/modules/standard"
	"github.com/gorilla/websocket"

	"impila.local/gateway/internal/dataplane"
	"impila.local/gateway/internal/testutil"
)

func reserveTCPPort(t *testing.T) int {
	t.Helper()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("reserve tcp port: %v", err)
	}
	port := ln.Addr().(*net.TCPAddr).Port
	_ = ln.Close()
	return port
}

func reverseProxyRoute(pattern, dial, routeID string) map[string]any {
	return map[string]any{
		"match": []any{map[string]any{"path": []string{pattern}}},
		"handle": []any{map[string]any{
			"handler":   "reverse_proxy",
			"upstreams": []any{map[string]any{"dial": dial}},
			"transport": map[string]any{"protocol": "impila_peer", "route": routeID},
		}},
	}
}

func mustRequest(t *testing.T, method, url string, body io.Reader) *http.Request {
	t.Helper()
	req, err := http.NewRequest(method, url, body)
	if err != nil {
		t.Fatalf("build request %s %s: %v", method, url, err)
	}
	return req
}

func TestCaddyIntegration(t *testing.T) {
	t.Setenv("XDG_CONFIG_HOME", t.TempDir())
	t.Setenv("XDG_DATA_HOME", t.TempDir())

	target := newTargetServer(t)
	entry := entryNode(t)
	nodeA := testutil.NewNode(t, "00000000-0000-4000-8000-0000000000d1")
	other := testutil.NewNode(t, "00000000-0000-4000-8000-0000000000e1")

	// Node A (an independent data plane manager) hosts the target routes.
	cfgA := nodeConfig(nodeA,
		[]dataplane.RouteConfig{
			{ID: "route-a", Listen: target.addr, Peers: []string{entry.NodeID}},
			{ID: "route-denied", Listen: target.addr, Peers: []string{other.NodeID}},
		},
		[]dataplane.PeerConfig{placeholderPeer(entry), placeholderPeer(other)},
	)
	mA := dataplane.NewManager()
	mA.SetQUICDialTimeout(500 * time.Millisecond)
	if err := mA.Configure(cfgA); err != nil {
		t.Fatalf("configure node A: %v", err)
	}
	t.Cleanup(func() { _ = mA.Close() })
	aUDP, aWS := mA.Addrs()

	adminPort := reserveTCPPort(t)
	entryPort := reserveTCPPort(t)
	adminAddr := fmt.Sprintf("127.0.0.1:%d", adminPort)
	entryAddr := fmt.Sprintf("127.0.0.1:%d", entryPort)
	peerDial := "impila/" + nodeA.NodeID + ":0"

	impilaCfg := map[string]any{
		"schema_version": 1,
		"node_id":        entry.NodeID,
		"credential":     entry.Credential,
		"keys": dataplane.Keys{
			EdPrivateKey: entry.EdPrivateKey(),
			XPrivateKey:  entry.XPrivateKey(),
		},
		"data":   dataplane.DataConfig{UDPListen: "127.0.0.1:0", WSListen: "127.0.0.1:0"},
		"peers":  []dataplane.PeerConfig{peerForAddrs(t, nodeA, aUDP, aWS)},
		"routes": []dataplane.RouteConfig{{ID: "route-local", Listen: target.addr}},
		"limits": dataplane.Limits{MaxStreamsPerPeer: 64, MaxStreamsPerRoute: 32, ConnectionIdleMs: 60000, HandshakeTimeoutMs: 3000},
	}
	routes := []any{
		reverseProxyRoute("/peer/*", peerDial, "route-a"),
		reverseProxyRoute("/denied/*", peerDial, "route-denied"),
		reverseProxyRoute("/missing/*", peerDial, "route-missing"),
		reverseProxyRoute("/local/*", "impila/local:0", "route-local"),
	}
	caddyCfg := map[string]any{
		"admin":   map[string]any{"listen": adminAddr},
		"logging": map[string]any{"logs": map[string]any{"default": map[string]any{"level": "ERROR"}}},
		"apps": map[string]any{
			"impila": impilaCfg,
			"http": map[string]any{
				"servers": map[string]any{
					"entry": map[string]any{
						"listen": []string{entryAddr},
						"routes": routes,
					},
				},
			},
		},
	}
	raw, err := json.Marshal(caddyCfg)
	if err != nil {
		t.Fatalf("marshal caddy config: %v", err)
	}
	if err := caddy.Load(raw, true); err != nil {
		t.Fatalf("caddy.Load failed: %v\nconfig: %s", err, raw)
	}
	t.Cleanup(func() { _ = caddy.Stop() })

	client := &http.Client{Timeout: 15 * time.Second}
	base := "http://" + entryAddr

	// Local route token.
	status, body := doHTTP(t, client, mustRequest(t, http.MethodGet, base+"/local/x", nil))
	if status != http.StatusOK || !strings.Contains(body, "path=/local/x") {
		t.Fatalf("GET /local/x: status=%d body=%q", status, body)
	}

	// Peer route token via QUIC.
	status, body = doHTTP(t, client, mustRequest(t, http.MethodGet, base+"/peer/x", nil))
	if status != http.StatusOK || !strings.Contains(body, "path=/peer/x") {
		t.Fatalf("GET /peer/x: status=%d body=%q", status, body)
	}

	// 2 MiB upload through the peer route.
	big := make([]byte, 2<<20)
	for i := range big {
		big[i] = byte(i) ^ 0x77
	}
	bigSum := sha256.Sum256(big)
	status, body = doHTTP(t, client, mustRequest(t, http.MethodPost, base+"/peer/upload", bytes.NewReader(big)))
	if status != http.StatusOK {
		t.Fatalf("POST /peer/upload: status=%d", status)
	}
	if !strings.Contains(body, fmt.Sprintf("len=%d sha256=%x", len(big), bigSum)) || !strings.Contains(body, "te= host=") {
		t.Fatalf("POST /peer/upload body=%q", body)
	}

	// Chunked upload through the peer route.
	chunked := bytes.Repeat([]byte("chunked-upload-"), 4096)
	chunkedSum := sha256.Sum256(chunked)
	req := mustRequest(t, http.MethodPost, base+"/peer/chunked", io.NopCloser(bytes.NewReader(chunked)))
	req.ContentLength = -1
	status, body = doHTTP(t, client, req)
	if status != http.StatusOK {
		t.Fatalf("POST /peer/chunked: status=%d", status)
	}
	if !strings.Contains(body, fmt.Sprintf("len=%d sha256=%x", len(chunked), chunkedSum)) || !strings.Contains(body, "te=chunked") {
		t.Fatalf("POST /peer/chunked body=%q", body)
	}

	// WebSocket upgrade through the peer route.
	t.Run("websocket through peer", func(t *testing.T) {
		checkWebSocketEcho(t, "ws://"+entryAddr+"/peer/ws")
	})
	// WebSocket upgrade through the local route.
	t.Run("websocket through local", func(t *testing.T) {
		checkWebSocketEcho(t, "ws://"+entryAddr+"/local/ws")
	})

	// ACL rejection for a non-participant peer.
	status, body = doHTTP(t, client, mustRequest(t, http.MethodGet, base+"/denied/x", nil))
	if status != http.StatusForbidden || !strings.Contains(body, "not allowed") {
		t.Fatalf("GET /denied/x: status=%d body=%q", status, body)
	}
	// Unknown route.
	status, body = doHTTP(t, client, mustRequest(t, http.MethodGet, base+"/missing/x", nil))
	if status != http.StatusNotFound || !strings.Contains(body, "unknown route") {
		t.Fatalf("GET /missing/x: status=%d body=%q", status, body)
	}

	// Admin status endpoint.
	statusURL := "http://" + adminAddr + "/impila/status"
	var statusResp *dataplane.Status
	waitUntil(t, 5*time.Second, "status to report idle streams and connected peer", func() bool {
		resp, err := client.Get(statusURL)
		if err != nil {
			return false
		}
		defer resp.Body.Close()
		if resp.StatusCode != http.StatusOK {
			return false
		}
		if ct := resp.Header.Get("Content-Type"); !strings.HasPrefix(ct, "application/json") {
			return false
		}
		var st dataplane.Status
		if err := json.NewDecoder(resp.Body).Decode(&st); err != nil {
			return false
		}
		statusResp = &st
		if st.ActiveStreams != 0 || len(st.Peers) != 1 || len(st.Routes) != 1 {
			return false
		}
		peer := st.Peers[0]
		return peer.State == "connected" && peer.Mode != nil && *peer.Mode == "quic" &&
			peer.ActiveStreams == 0 && st.Routes[0].ActiveStreams == 0
	})
	if statusResp == nil {
		t.Fatal("no status response")
	}
	if statusResp.SchemaVersion != 1 || statusResp.Version != "0.1.0" || statusResp.NodeID != entry.NodeID || !statusResp.Ready {
		t.Fatalf("unexpected status header: %+v", statusResp)
	}
	if statusResp.Peers[0].NodeID != nodeA.NodeID || statusResp.Peers[0].LastError != nil {
		t.Fatalf("unexpected peer status: %+v", statusResp.Peers[0])
	}
	if statusResp.Routes[0].ID != "route-local" {
		t.Fatalf("unexpected route status: %+v", statusResp.Routes[0])
	}

	// The target really was reached for local and peer routes.
	if hits := target.hits.Load(); hits < 4 {
		t.Fatalf("target hits = %d, want at least 4", hits)
	}
}

func checkWebSocketEcho(t *testing.T, url string) {
	t.Helper()
	dialer := websocket.Dialer{HandshakeTimeout: 5 * time.Second}
	ws, resp, err := dialer.Dial(url, nil)
	if err != nil {
		if resp != nil {
			_ = resp.Body.Close()
		}
		t.Fatalf("websocket dial %s: %v", url, err)
	}
	defer ws.Close()
	_ = ws.SetReadDeadline(time.Now().Add(5 * time.Second))
	_ = ws.SetWriteDeadline(time.Now().Add(5 * time.Second))
	if err := ws.WriteMessage(websocket.TextMessage, []byte("hello-impila")); err != nil {
		t.Fatalf("websocket write: %v", err)
	}
	mt, msg, err := ws.ReadMessage()
	if err != nil {
		t.Fatalf("websocket read: %v", err)
	}
	if mt != websocket.TextMessage || string(msg) != "hello-impila" {
		t.Fatalf("websocket echo = type %d %q", mt, msg)
	}
	if err := ws.WriteMessage(websocket.BinaryMessage, []byte{1, 2, 3, 4}); err != nil {
		t.Fatalf("websocket binary write: %v", err)
	}
	mt, msg, err = ws.ReadMessage()
	if err != nil {
		t.Fatalf("websocket binary read: %v", err)
	}
	if mt != websocket.BinaryMessage || !bytes.Equal(msg, []byte{1, 2, 3, 4}) {
		t.Fatalf("websocket binary echo = type %d %v", mt, msg)
	}
}
