package modules

import (
	"bytes"
	"context"
	"crypto/sha256"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/gorilla/websocket"

	"impila.local/gateway/internal/dataplane"
	"impila.local/gateway/internal/testutil"
)

// entryNodeID is the stable node identity used by the module tests. The
// process-wide data plane singleton keeps its listeners across tests, so the
// entry node keys must not change between configurations.
const entryNodeID = "00000000-0000-4000-8000-0000000000bb"

func entryNode(t *testing.T) *testutil.Node {
	t.Helper()
	return testutil.DeterministicNode(t, entryNodeID)
}

func nodeConfig(n *testutil.Node, routes []dataplane.RouteConfig, peers []dataplane.PeerConfig) *dataplane.Config {
	return &dataplane.Config{
		SchemaVersion: dataplane.SchemaVersion,
		NodeID:        n.NodeID,
		Credential:    n.Credential,
		Keys: dataplane.Keys{
			EdPrivateKey: n.EdPrivateKey(),
			XPrivateKey:  n.XPrivateKey(),
		},
		Data:   dataplane.DataConfig{UDPListen: "127.0.0.1:0", WSListen: "127.0.0.1:0"},
		Peers:  peers,
		Routes: routes,
	}
}

func makePeerConfig(n *testutil.Node, udpHost string, udpPort int, wsURL string) dataplane.PeerConfig {
	return dataplane.PeerConfig{
		NodeID:              n.NodeID,
		IdentityEdPublicKey: n.IdentityPublicKey(),
		Credential:          n.Credential,
		UDPHost:             udpHost,
		UDPPort:             udpPort,
		WSURL:               wsURL,
	}
}

func placeholderPeer(n *testutil.Node) dataplane.PeerConfig {
	return makePeerConfig(n, "127.0.0.1", 1, "ws://127.0.0.1:1/peer-data")
}

func peerForAddrs(t *testing.T, n *testutil.Node, udpAddr, wsAddr string) dataplane.PeerConfig {
	t.Helper()
	host, portStr, err := net.SplitHostPort(udpAddr)
	if err != nil {
		t.Fatalf("split udp addr %q: %v", udpAddr, err)
	}
	port, err := net.LookupPort("udp", portStr)
	if err != nil {
		t.Fatalf("parse udp port %q: %v", portStr, err)
	}
	return makePeerConfig(n, host, port, "ws://"+wsAddr+"/peer-data")
}

// buildEntryApp constructs the apps.impila configuration used by the
// singleton data plane manager inside the module tests.
func buildEntryApp(t *testing.T, peers []dataplane.PeerConfig, routes []dataplane.RouteConfig, limits *dataplane.Limits) (*App, *dataplane.Manager) {
	t.Helper()
	n := entryNode(t)
	app := &App{
		SchemaVersion: dataplane.SchemaVersion,
		NodeID:        n.NodeID,
		Credential:    n.Credential,
		Keys: dataplane.Keys{
			EdPrivateKey: n.EdPrivateKey(),
			XPrivateKey:  n.XPrivateKey(),
		},
		Data:   dataplane.DataConfig{UDPListen: "127.0.0.1:0", WSListen: "127.0.0.1:0"},
		Peers:  peers,
		Routes: routes,
		Limits: limits,
	}
	app.cfg = app.config()
	m, err := app.Manager()
	if err != nil {
		t.Fatalf("apply entry app config: %v", err)
	}
	return app, m
}

type targetServer struct {
	addr string
	hits atomic.Int64
}

func newTargetServer(t *testing.T) *targetServer {
	t.Helper()
	ts := &targetServer{}
	handler := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case strings.HasSuffix(r.URL.Path, "/upgrade"):
			upgradeEchoHandler(w, r)
		case strings.HasSuffix(r.URL.Path, "/ws"):
			wsEchoHandler(w, r)
		default:
			ts.hits.Add(1)
			body, _ := io.ReadAll(r.Body)
			sum := sha256.Sum256(body)
			fmt.Fprintf(w, "method=%s path=%s len=%d sha256=%x te=%s host=%s",
				r.Method, r.URL.Path, len(body), sum, strings.Join(r.TransferEncoding, ","), r.Host)
		}
	})
	srv := httptest.NewServer(handler)
	t.Cleanup(srv.Close)
	ts.addr = strings.TrimPrefix(srv.URL, "http://")
	return ts
}

func upgradeEchoHandler(w http.ResponseWriter, r *http.Request) {
	if !strings.EqualFold(r.Header.Get("Upgrade"), "test-echo") {
		http.Error(w, "upgrade required", http.StatusBadRequest)
		return
	}
	hj, ok := w.(http.Hijacker)
	if !ok {
		http.Error(w, "hijack unsupported", http.StatusInternalServerError)
		return
	}
	conn, brw, err := hj.Hijack()
	if err != nil {
		return
	}
	defer conn.Close()
	_, _ = io.WriteString(conn, "HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: test-echo\r\n\r\n")
	buf := make([]byte, 4096)
	for {
		n, err := brw.Reader.Read(buf)
		if n > 0 {
			if _, werr := conn.Write(buf[:n]); werr != nil {
				return
			}
		}
		if err != nil {
			return
		}
	}
}

func wsEchoHandler(w http.ResponseWriter, r *http.Request) {
	up := websocket.Upgrader{CheckOrigin: func(*http.Request) bool { return true }}
	conn, err := up.Upgrade(w, r, nil)
	if err != nil {
		return
	}
	defer conn.Close()
	for {
		mt, msg, err := conn.ReadMessage()
		if err != nil {
			return
		}
		if err := conn.WriteMessage(mt, msg); err != nil {
			return
		}
	}
}

// newDialRequest builds a reverse_proxy-like request with the same dial info
// context key the Caddy reverse_proxy handler uses.
func newDialRequest(t *testing.T, method, network, dialHost, replica, path string, body io.Reader) *http.Request {
	t.Helper()
	rawURL := fmt.Sprintf("http://%s:%s%s", dialHost, replica, path)
	req, err := http.NewRequestWithContext(context.Background(), method, rawURL, body)
	if err != nil {
		t.Fatalf("build request: %v", err)
	}
	req.Host = "gateway.test"
	di := dialInfoFor(network, dialHost, replica)
	ctx := context.WithValue(req.Context(), dialInfoContextKey(), di)
	return req.WithContext(ctx)
}

func seekRequest(t *testing.T, method, dialHost, replica, path string, body []byte) *http.Request {
	t.Helper()
	if body == nil {
		return newDialRequest(t, method, "impila", dialHost, replica, path, nil)
	}
	return newDialRequest(t, method, "impila", dialHost, replica, path, bytes.NewReader(body))
}

func readAllResponse(t *testing.T, resp *http.Response) string {
	t.Helper()
	defer resp.Body.Close()
	data, err := io.ReadAll(resp.Body)
	if err != nil {
		t.Fatalf("read response body: %v", err)
	}
	return string(data)
}

func readBytesWithTimeout(t *testing.T, r io.Reader, n int, timeout time.Duration) []byte {
	t.Helper()
	type result struct {
		data []byte
		err  error
	}
	ch := make(chan result, 1)
	go func() {
		buf := make([]byte, n)
		_, err := io.ReadFull(r, buf)
		ch <- result{buf, err}
	}()
	select {
	case res := <-ch:
		if res.err != nil {
			t.Fatalf("read echo: %v", res.err)
		}
		return res.data
	case <-time.After(timeout):
		t.Fatalf("timed out reading %d bytes", n)
		return nil
	}
}

func doHTTP(t *testing.T, client *http.Client, req *http.Request) (int, string) {
	t.Helper()
	resp, err := client.Do(req)
	if err != nil {
		t.Fatalf("%s %s: %v", req.Method, req.URL, err)
	}
	return resp.StatusCode, readAllResponse(t, resp)
}

func waitUntil(t *testing.T, timeout time.Duration, desc string, cond func() bool) {
	t.Helper()
	deadline := time.Now().Add(timeout)
	for {
		if cond() {
			return
		}
		if time.Now().After(deadline) {
			t.Fatalf("timed out waiting for %s", desc)
		}
		time.Sleep(15 * time.Millisecond)
	}
}
