package modules

import (
	"bytes"
	"context"
	"crypto/sha256"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"net/http/httptrace"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/caddyserver/caddy/v2"
	"github.com/caddyserver/caddy/v2/modules/caddyhttp/reverseproxy"

	"impila.local/gateway/internal/dataplane"
	"impila.local/gateway/internal/testutil"
)

// dialInfoContextKey mirrors the unexported key used by Caddy's reverse_proxy
// handler so transport tests can call RoundTrip directly.
func dialInfoContextKey() caddy.CtxKey {
	return caddy.CtxKey("reverse_proxy.dial_info")
}

func dialInfoFor(network, host, port string) reverseproxy.DialInfo {
	return reverseproxy.DialInfo{
		Network: network,
		Host:    host,
		Port:    port,
		Address: host + ":" + port,
	}
}

func withDialInfo(req *http.Request, di reverseproxy.DialInfo) *http.Request {
	return req.WithContext(context.WithValue(req.Context(), dialInfoContextKey(), di))
}

func findPeerStatus(m *dataplane.Manager, nodeID string) *dataplane.PeerStatus {
	st := m.Status()
	for i := range st.Peers {
		if st.Peers[i].NodeID == nodeID {
			ps := st.Peers[i]
			return &ps
		}
	}
	return nil
}

func TestTransportDirectLocalAndPeer(t *testing.T) {
	target := newTargetServer(t)
	entry := entryNode(t)

	nodeA := testutil.NewNode(t, "00000000-0000-4000-8000-0000000000a1")
	other := testutil.NewNode(t, "00000000-0000-4000-8000-0000000000c1")

	cfgA := nodeConfig(nodeA,
		[]dataplane.RouteConfig{
			{ID: "route-a", Listen: target.addr, Peers: []string{entry.NodeID}},
			{ID: "route-denied", Listen: target.addr, Peers: []string{other.NodeID}},
		},
		[]dataplane.PeerConfig{placeholderPeer(entry), placeholderPeer(other)},
	)
	mA := dataplane.NewManager()
	mA.SetQUICDialTimeout(400 * time.Millisecond)
	if err := mA.Configure(cfgA); err != nil {
		t.Fatalf("configure A: %v", err)
	}
	t.Cleanup(func() { _ = mA.Close() })
	aUDP, aWS := mA.Addrs()

	app, m := buildEntryApp(t,
		[]dataplane.PeerConfig{peerForAddrs(t, nodeA, aUDP, aWS)},
		[]dataplane.RouteConfig{{ID: "route-local", Listen: target.addr}},
		nil,
	)

	local := &peerTransport{Route: "route-local", app: app}
	peer := &peerTransport{Route: "route-a", app: app}

	// Local token GET.
	resp, err := local.RoundTrip(seekRequest(t, http.MethodGet, "local", "0", "/direct-local", nil))
	if err != nil {
		t.Fatalf("local RoundTrip: %v", err)
	}
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("local GET status=%d", resp.StatusCode)
	}
	if body := readAllResponse(t, resp); !strings.Contains(body, "path=/direct-local") || !strings.Contains(body, "host=gateway.test") {
		t.Fatalf("local GET body=%q", body)
	}

	// The shared local transport reuses connections.
	var mu sync.Mutex
	var reused []bool
	for i := 0; i < 2; i++ {
		req := seekRequest(t, http.MethodGet, "local", "0", "/reuse", nil)
		trace := &httptrace.ClientTrace{GotConn: func(info httptrace.GotConnInfo) {
			mu.Lock()
			reused = append(reused, info.Reused)
			mu.Unlock()
		}}
		req = req.WithContext(httptrace.WithClientTrace(req.Context(), trace))
		resp, err := local.RoundTrip(req)
		if err != nil {
			t.Fatalf("local reuse RoundTrip %d: %v", i, err)
		}
		_ = readAllResponse(t, resp)
	}
	mu.Lock()
	if len(reused) != 2 || !reused[1] {
		mu.Unlock()
		t.Fatalf("local transport did not reuse connections: %v", reused)
	}
	mu.Unlock()

	// Peer token GET via QUIC.
	resp, err = peer.RoundTrip(seekRequest(t, http.MethodGet, nodeA.NodeID, "0", "/direct-peer", nil))
	if err != nil {
		t.Fatalf("peer RoundTrip: %v", err)
	}
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("peer GET status=%d", resp.StatusCode)
	}
	if body := readAllResponse(t, resp); !strings.Contains(body, "path=/direct-peer") {
		t.Fatalf("peer GET body=%q", body)
	}
	ps := findPeerStatus(m, nodeA.NodeID)
	if ps == nil || ps.State != "connected" || ps.Mode == nil || *ps.Mode != "quic" {
		t.Fatalf("unexpected peer status: %+v", ps)
	}
	waitUntil(t, 2*time.Second, "peer stream release", func() bool {
		return findPeerStatus(m, nodeA.NodeID).ActiveStreams == 0
	})

	// Large streaming POST through the peer stream (2 MiB).
	big := make([]byte, 2<<20)
	for i := range big {
		big[i] = byte(i) ^ 0x3c
	}
	bigSum := sha256.Sum256(big)
	resp, err = peer.RoundTrip(seekRequest(t, http.MethodPost, nodeA.NodeID, "0", "/upload", big))
	if err != nil {
		t.Fatalf("large peer POST: %v", err)
	}
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("large peer POST status=%d", resp.StatusCode)
	}
	body := readAllResponse(t, resp)
	if !strings.Contains(body, fmt.Sprintf("len=%d sha256=%x", len(big), bigSum)) || !strings.Contains(body, "te= host=") {
		t.Fatalf("large peer POST body=%q", body)
	}

	// Chunked POST through the peer stream.
	chunked := bytes.Repeat([]byte("chunked-data-"), 8192)
	chunkedSum := sha256.Sum256(chunked)
	req := newDialRequest(t, http.MethodPost, "impila", nodeA.NodeID, "0", "/chunked", io.NopCloser(bytes.NewReader(chunked)))
	req.ContentLength = -1
	resp, err = peer.RoundTrip(req)
	if err != nil {
		t.Fatalf("chunked peer POST: %v", err)
	}
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("chunked peer POST status=%d", resp.StatusCode)
	}
	body = readAllResponse(t, resp)
	if !strings.Contains(body, fmt.Sprintf("len=%d sha256=%x", len(chunked), chunkedSum)) || !strings.Contains(body, "te=chunked") {
		t.Fatalf("chunked peer POST body=%q", body)
	}

	// 101 Switching Protocols through the peer stream.
	t.Run("peer 101 upgrade", func(t *testing.T) {
		req := newDialRequest(t, http.MethodGet, "impila", nodeA.NodeID, "0", "/peer/upgrade", nil)
		req.Header.Set("Connection", "Upgrade")
		req.Header.Set("Upgrade", "test-echo")
		resp, err := peer.RoundTrip(req)
		if err != nil {
			t.Fatalf("upgrade RoundTrip: %v", err)
		}
		if resp.StatusCode != http.StatusSwitchingProtocols {
			t.Fatalf("upgrade status=%d", resp.StatusCode)
		}
		rwc, ok := resp.Body.(io.ReadWriteCloser)
		if !ok {
			t.Fatal("101 response body is not io.ReadWriteCloser")
		}
		defer rwc.Close()
		if _, err := rwc.Write([]byte("ping")); err != nil {
			t.Fatalf("write upgrade stream: %v", err)
		}
		if got := string(readBytesWithTimeout(t, rwc, 4, 3*time.Second)); got != "ping" {
			t.Fatalf("upgrade echo=%q", got)
		}
	})

	// 101 Switching Protocols through the shared local transport.
	t.Run("local 101 upgrade", func(t *testing.T) {
		req := newDialRequest(t, http.MethodGet, "impila", "local", "0", "/local/upgrade", nil)
		req.Header.Set("Connection", "Upgrade")
		req.Header.Set("Upgrade", "test-echo")
		resp, err := local.RoundTrip(req)
		if err != nil {
			t.Fatalf("local upgrade RoundTrip: %v", err)
		}
		if resp.StatusCode != http.StatusSwitchingProtocols {
			t.Fatalf("local upgrade status=%d", resp.StatusCode)
		}
		rwc, ok := resp.Body.(io.ReadWriteCloser)
		if !ok {
			t.Fatal("local 101 response body is not io.ReadWriteCloser")
		}
		defer rwc.Close()
		if _, err := rwc.Write([]byte("pong")); err != nil {
			t.Fatalf("write local upgrade stream: %v", err)
		}
		if got := string(readBytesWithTimeout(t, rwc, 4, 3*time.Second)); got != "pong" {
			t.Fatalf("local upgrade echo=%q", got)
		}
	})

	// ACL rejection and unknown route come back as proper HTTP responses.
	denied := &peerTransport{Route: "route-denied", app: app}
	resp, err = denied.RoundTrip(seekRequest(t, http.MethodGet, nodeA.NodeID, "0", "/x", nil))
	if err != nil {
		t.Fatalf("denied RoundTrip: %v", err)
	}
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("denied status=%d", resp.StatusCode)
	}
	if body := readAllResponse(t, resp); !strings.Contains(body, "not allowed") {
		t.Fatalf("denied body=%q", body)
	}

	missing := &peerTransport{Route: "route-missing", app: app}
	resp, err = missing.RoundTrip(seekRequest(t, http.MethodGet, nodeA.NodeID, "0", "/x", nil))
	if err != nil {
		t.Fatalf("missing route RoundTrip: %v", err)
	}
	if resp.StatusCode != http.StatusNotFound {
		t.Fatalf("missing route status=%d", resp.StatusCode)
	}
	_ = readAllResponse(t, resp)

	// Dial failures are returned as errors.
	if _, err := peer.RoundTrip(seekRequest(t, http.MethodGet, other.NodeID, "0", "/x", nil)); err == nil {
		t.Fatal("unknown peer did not return an error")
	}
	badReplica := newDialRequest(t, http.MethodGet, "impila", nodeA.NodeID, "0", "/x", nil)
	badReplica = withDialInfo(badReplica, reverseproxy.DialInfo{Network: "impila", Host: nodeA.NodeID, Port: "not-a-port"})
	if _, err := peer.RoundTrip(badReplica); err == nil {
		t.Fatal("invalid replica did not return an error")
	}
	wrongNetwork := newDialRequest(t, http.MethodGet, "impila", nodeA.NodeID, "0", "/x", nil)
	wrongNetwork = withDialInfo(wrongNetwork, reverseproxy.DialInfo{Network: "tcp", Host: nodeA.NodeID, Port: "0"})
	if _, err := peer.RoundTrip(wrongNetwork); err == nil {
		t.Fatal("wrong network did not return an error")
	}
	noDialInfo, err := http.NewRequest(http.MethodGet, "http://example.test/x", nil)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := peer.RoundTrip(noDialInfo); err == nil {
		t.Fatal("request without dial info did not return an error")
	}
}

func TestTransportInvalidatesPeerConnectionOnFailure(t *testing.T) {
	release := make(chan struct{})
	var releaseOnce sync.Once
	unblock := func() { releaseOnce.Do(func() { close(release) }) }
	defer unblock()

	var hits atomic.Int64
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if hits.Add(1) == 1 {
			select {
			case <-release:
			case <-r.Context().Done():
			}
			return
		}
		_, _ = io.WriteString(w, "fresh")
	}))
	t.Cleanup(srv.Close)
	targetAddr := strings.TrimPrefix(srv.URL, "http://")

	entry := entryNode(t)
	nodeA := testutil.NewNode(t, "00000000-0000-4000-8000-0000000000a2")
	cfgA := nodeConfig(nodeA,
		[]dataplane.RouteConfig{{ID: "route-a", Listen: targetAddr, Peers: []string{entry.NodeID}}},
		[]dataplane.PeerConfig{placeholderPeer(entry)},
	)
	mA := dataplane.NewManager()
	if err := mA.Configure(cfgA); err != nil {
		t.Fatalf("configure A: %v", err)
	}
	t.Cleanup(func() { _ = mA.Close() })
	aUDP, aWS := mA.Addrs()

	app, m := buildEntryApp(t,
		[]dataplane.PeerConfig{peerForAddrs(t, nodeA, aUDP, aWS)},
		[]dataplane.RouteConfig{{ID: "route-local", Listen: targetAddr}},
		nil,
	)
	peer := &peerTransport{Route: "route-a", app: app}

	// The first request opens a stream, then times out waiting for response
	// headers (the target never responds).
	req := seekRequest(t, http.MethodGet, nodeA.NodeID, "0", "/hang", nil)
	ctx, cancel := context.WithTimeout(req.Context(), 250*time.Millisecond)
	defer cancel()
	req = req.WithContext(ctx)
	if _, err := peer.RoundTrip(req); err == nil {
		t.Fatal("hanging peer request did not return an error")
	}
	unblock()

	// The transport must detach the stale connection after the failed RoundTrip.
	waitUntil(t, 2*time.Second, "peer connection invalidated to idle", func() bool {
		ps := findPeerStatus(m, nodeA.NodeID)
		return ps != nil && ps.State == "idle" && ps.ActiveStreams == 0
	})

	// The next request must dial a fresh connection and succeed.
	resp, err := peer.RoundTrip(seekRequest(t, http.MethodGet, nodeA.NodeID, "0", "/fresh", nil))
	if err != nil {
		t.Fatalf("fresh peer RoundTrip: %v", err)
	}
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("fresh peer status=%d", resp.StatusCode)
	}
	if body := readAllResponse(t, resp); body != "fresh" {
		t.Fatalf("fresh peer body=%q", body)
	}
	if ps := findPeerStatus(m, nodeA.NodeID); ps == nil || ps.State != "connected" {
		t.Fatalf("peer status after fresh request = %+v, want connected", ps)
	}
}
