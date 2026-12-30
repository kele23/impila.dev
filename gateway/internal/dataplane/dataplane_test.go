package dataplane

import (
	"bufio"
	"bytes"
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"impila.local/gateway/internal/testutil"
)

const (
	nodeIDA = "00000000-0000-4000-8000-00000000000a"
	nodeIDB = "00000000-0000-4000-8000-00000000000b"
	nodeIDC = "00000000-0000-4000-8000-00000000000c"
)

func baseNodeConfig(n *testutil.Node, udpListen, wsListen string) *Config {
	return &Config{
		SchemaVersion: SchemaVersion,
		NodeID:        n.NodeID,
		Credential:    n.Credential,
		Keys: Keys{
			EdPrivateKey: n.EdPrivateKey(),
			XPrivateKey:  n.XPrivateKey(),
		},
		Data: DataConfig{UDPListen: udpListen, WSListen: wsListen},
	}
}

func makePeerConfig(n *testutil.Node, udpHost string, udpPort int, wsURL string) PeerConfig {
	return PeerConfig{
		NodeID:              n.NodeID,
		IdentityEdPublicKey: n.IdentityPublicKey(),
		Credential:          n.Credential,
		UDPHost:             udpHost,
		UDPPort:             udpPort,
		WSURL:               wsURL,
	}
}

func peerForAddrs(t *testing.T, n *testutil.Node, udpAddr, wsAddr string) PeerConfig {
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

func placeholderPeer(n *testutil.Node) PeerConfig {
	return makePeerConfig(n, "127.0.0.1", 1, "ws://127.0.0.1:1/peer-data")
}

func configureManager(t *testing.T, cfg *Config) *Manager {
	t.Helper()
	m := NewManager()
	if err := m.Configure(cfg); err != nil {
		t.Fatalf("configure manager: %v", err)
	}
	t.Cleanup(func() { _ = m.Close() })
	return m
}

func newTargetServer(t *testing.T) (string, *atomic.Int64) {
	t.Helper()
	var hits atomic.Int64
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hits.Add(1)
		body, _ := io.ReadAll(r.Body)
		sum := sha256.Sum256(body)
		fmt.Fprintf(w, "method=%s path=%s len=%d sha256=%x te=%s host=%s",
			r.Method, r.URL.Path, len(body), sum, strings.Join(r.TransferEncoding, ","), r.Host)
	}))
	t.Cleanup(srv.Close)
	return strings.TrimPrefix(srv.URL, "http://"), &hits
}

func waitFor(t *testing.T, timeout time.Duration, desc string, cond func() bool) {
	t.Helper()
	deadline := time.Now().Add(timeout)
	for {
		if cond() {
			return
		}
		if time.Now().After(deadline) {
			t.Fatalf("timed out waiting for %s", desc)
		}
		time.Sleep(10 * time.Millisecond)
	}
}

func openStream(t *testing.T, m *Manager, peerID, routeID string) net.Conn {
	t.Helper()
	conn, err := tryOpenStream(m, peerID, routeID)
	if err != nil {
		t.Fatalf("open stream to %s route %s: %v", peerID, routeID, err)
	}
	return conn
}

func tryOpenStream(m *Manager, peerID, routeID string) (net.Conn, error) {
	ctx, cancel := context.WithTimeout(context.Background(), 8*time.Second)
	defer cancel()
	return m.OpenStream(ctx, peerID, routeID)
}

func doStreamRequest(t *testing.T, conn net.Conn, method, path string, body []byte, chunked bool) (int, string) {
	t.Helper()
	req := &http.Request{
		Method:     method,
		URL:        &url.URL{Path: path},
		Host:       "target.test",
		Header:     make(http.Header),
		Proto:      "HTTP/1.1",
		ProtoMajor: 1,
		ProtoMinor: 1,
	}
	if body != nil {
		req.Body = io.NopCloser(bytes.NewReader(body))
		if chunked {
			req.ContentLength = -1
		} else {
			req.ContentLength = int64(len(body))
		}
	}
	if err := req.Write(conn); err != nil {
		t.Fatalf("write request: %v", err)
	}
	resp, err := http.ReadResponse(bufio.NewReader(conn), req)
	if err != nil {
		t.Fatalf("read response: %v", err)
	}
	defer resp.Body.Close()
	data, err := io.ReadAll(resp.Body)
	if err != nil {
		t.Fatalf("read response body: %v", err)
	}
	return resp.StatusCode, string(data)
}

func findPeerStatus(m *Manager, nodeID string) *PeerStatus {
	st := m.Status()
	for i := range st.Peers {
		if st.Peers[i].NodeID == nodeID {
			ps := st.Peers[i]
			return &ps
		}
	}
	return nil
}

func routeActiveStreams(m *Manager, routeID string) int {
	st := m.Status()
	for _, r := range st.Routes {
		if r.ID == routeID {
			return r.ActiveStreams
		}
	}
	return -1
}

func deterministicBytes(n int, seed byte) []byte {
	b := make([]byte, n)
	for i := range b {
		b[i] = byte(i) ^ seed
	}
	return b
}

type testCluster struct {
	nodeA, nodeB, nodeC *testutil.Node
	mA, mB, mC          *Manager
	targetAddr          string
	targetHits          *atomic.Int64
}

func newTestCluster(t *testing.T, limits *Limits) *testCluster {
	t.Helper()
	targetAddr, hits := newTargetServer(t)
	nodeA := testutil.NewNode(t, nodeIDA)
	nodeB := testutil.NewNode(t, nodeIDB)
	nodeC := testutil.NewNode(t, nodeIDC)

	cfgA := baseNodeConfig(nodeA, "127.0.0.1:0", "127.0.0.1:0")
	cfgA.Limits = limits
	cfgA.Peers = []PeerConfig{placeholderPeer(nodeB), placeholderPeer(nodeC)}
	cfgA.Routes = []RouteConfig{
		{ID: "route-a", Listen: targetAddr, Peers: []string{nodeB.NodeID}},
		{ID: "route-denied", Listen: targetAddr, Peers: []string{nodeC.NodeID}},
	}
	mA := configureManager(t, cfgA)
	aUDP, aWS := mA.Addrs()

	cfgB := baseNodeConfig(nodeB, "127.0.0.1:0", "127.0.0.1:0")
	cfgB.Limits = limits
	cfgB.Peers = []PeerConfig{peerForAddrs(t, nodeA, aUDP, aWS)}
	mB := configureManager(t, cfgB)
	bUDP, bWS := mB.Addrs()

	cfgC := baseNodeConfig(nodeC, "127.0.0.1:0", "127.0.0.1:0")
	cfgC.Limits = limits
	cfgC.Peers = []PeerConfig{peerForAddrs(t, nodeA, aUDP, aWS)}
	mC := configureManager(t, cfgC)
	cUDP, cWS := mC.Addrs()

	// Fill in the real peer addresses without rebinding A's listeners.
	cfgA.Peers = []PeerConfig{
		peerForAddrs(t, nodeB, bUDP, bWS),
		peerForAddrs(t, nodeC, cUDP, cWS),
	}
	if err := mA.Configure(cfgA); err != nil {
		t.Fatalf("reconfigure A: %v", err)
	}
	return &testCluster{
		nodeA: nodeA, nodeB: nodeB, nodeC: nodeC,
		mA: mA, mB: mB, mC: mC,
		targetAddr: targetAddr, targetHits: hits,
	}
}

func TestQUICStreamingAndStatus(t *testing.T) {
	c := newTestCluster(t, nil)

	conn := openStream(t, c.mB, nodeIDA, "route-a")
	status, body := doStreamRequest(t, conn, http.MethodGet, "/hello", nil, false)
	if status != http.StatusOK || !strings.Contains(body, "method=GET") || !strings.Contains(body, "path=/hello") || !strings.Contains(body, "len=0") {
		t.Fatalf("GET via QUIC: status=%d body=%q", status, body)
	}

	// Stream counters are visible while the stream is open.
	if got := findPeerStatus(c.mB, nodeIDA).ActiveStreams; got != 1 {
		t.Fatalf("B peer active streams = %d, want 1", got)
	}
	waitFor(t, 2*time.Second, "A route-a active stream", func() bool {
		return routeActiveStreams(c.mA, "route-a") == 1
	})
	if got := findPeerStatus(c.mA, nodeIDB).ActiveStreams; got != 1 {
		t.Fatalf("A peer active streams = %d, want 1", got)
	}
	psB := findPeerStatus(c.mB, nodeIDA)
	if psB.State != "connected" || psB.Mode == nil || *psB.Mode != "quic" || psB.LastError != nil {
		t.Fatalf("unexpected peer status on B: %+v", psB)
	}
	if st := c.mB.Status(); !st.Ready || st.NodeID != nodeIDB || st.ActiveStreams != 1 {
		t.Fatalf("unexpected status on B: %+v", st)
	}
	if err := conn.Close(); err != nil {
		t.Fatalf("close stream: %v", err)
	}
	waitFor(t, 2*time.Second, "stream counters to drop to zero", func() bool {
		return findPeerStatus(c.mB, nodeIDA).ActiveStreams == 0 && routeActiveStreams(c.mA, "route-a") == 0
	})

	// Large streaming upload (2 MiB) with known Content-Length.
	big := deterministicBytes(2<<20, 0x5a)
	bigSum := sha256.Sum256(big)
	conn = openStream(t, c.mB, nodeIDA, "route-a")
	status, body = doStreamRequest(t, conn, http.MethodPost, "/big", big, false)
	if status != http.StatusOK {
		t.Fatalf("POST big: status=%d body=%q", status, body)
	}
	want := fmt.Sprintf("len=%d sha256=%x", len(big), bigSum)
	if !strings.Contains(body, want) || !strings.Contains(body, "te= host=") {
		t.Fatalf("big upload mismatch: body=%q want %q", body, want)
	}
	_ = conn.Close()

	// Chunked upload with unknown length.
	chunked := deterministicBytes(256<<10, 0x11)
	chunkedSum := sha256.Sum256(chunked)
	conn = openStream(t, c.mB, nodeIDA, "route-a")
	status, body = doStreamRequest(t, conn, http.MethodPost, "/chunked", chunked, true)
	if status != http.StatusOK {
		t.Fatalf("POST chunked: status=%d body=%q", status, body)
	}
	if !strings.Contains(body, fmt.Sprintf("len=%d sha256=%x", len(chunked), chunkedSum)) || !strings.Contains(body, "te=chunked") {
		t.Fatalf("chunked upload mismatch: body=%q", body)
	}
	_ = conn.Close()
}

func TestStatusJSONShape(t *testing.T) {
	c := newTestCluster(t, nil)
	conn := openStream(t, c.mB, nodeIDA, "route-a")
	status, _ := doStreamRequest(t, conn, http.MethodGet, "/", nil, false)
	if status != http.StatusOK {
		t.Fatalf("GET status=%d", status)
	}
	_ = conn.Close()
	waitFor(t, 2*time.Second, "A route active zero", func() bool { return routeActiveStreams(c.mA, "route-a") == 0 })

	raw, err := json.Marshal(c.mA.Status())
	if err != nil {
		t.Fatal(err)
	}
	var decoded map[string]any
	if err := json.Unmarshal(raw, &decoded); err != nil {
		t.Fatal(err)
	}
	if decoded["schema_version"] != float64(1) || decoded["version"] != "0.1.0" || decoded["node_id"] != nodeIDA || decoded["ready"] != true {
		t.Fatalf("unexpected status header: %s", raw)
	}
	if _, ok := decoded["active_streams"]; !ok {
		t.Fatalf("missing active_streams: %s", raw)
	}
	peers, ok := decoded["peers"].([]any)
	if !ok || len(peers) != 2 {
		t.Fatalf("unexpected peers: %s", raw)
	}
	peer0 := peers[0].(map[string]any)
	for _, key := range []string{"node_id", "mode", "state", "active_streams", "last_error"} {
		if _, ok := peer0[key]; !ok {
			t.Fatalf("peer status missing %q: %s", key, raw)
		}
	}
	routes, ok := decoded["routes"].([]any)
	if !ok || len(routes) != 2 {
		t.Fatalf("unexpected routes: %s", raw)
	}
	route0 := routes[0].(map[string]any)
	if route0["id"] != "route-a" {
		t.Fatalf("unexpected route status: %s", raw)
	}
	if _, ok := route0["active_streams"]; !ok {
		t.Fatalf("route status missing active_streams: %s", raw)
	}

	// An unconfigured manager reports empty arrays, not null.
	m := NewManager()
	defer m.Close()
	raw, _ = json.Marshal(m.Status())
	if !strings.Contains(string(raw), "\"peers\":[]") || !strings.Contains(string(raw), "\"routes\":[]") || !strings.Contains(string(raw), "\"ready\":false") {
		t.Fatalf("unexpected unconfigured status: %s", raw)
	}
}

func TestACLAndUnknownRoute(t *testing.T) {
	c := newTestCluster(t, nil)

	conn := openStream(t, c.mB, nodeIDA, "route-denied")
	status, body := doStreamRequest(t, conn, http.MethodGet, "/", nil, false)
	if status != http.StatusForbidden || !strings.Contains(body, "not allowed") {
		t.Fatalf("B on route-denied: status=%d body=%q", status, body)
	}
	_ = conn.Close()

	conn = openStream(t, c.mB, nodeIDA, "route-unknown")
	status, body = doStreamRequest(t, conn, http.MethodGet, "/", nil, false)
	if status != http.StatusNotFound || !strings.Contains(body, "unknown route") {
		t.Fatalf("B on route-unknown: status=%d body=%q", status, body)
	}
	_ = conn.Close()

	// C is a non-participant on route-a and a participant on route-denied.
	conn = openStream(t, c.mC, nodeIDA, "route-a")
	status, body = doStreamRequest(t, conn, http.MethodGet, "/", nil, false)
	if status != http.StatusForbidden {
		t.Fatalf("C on route-a: status=%d body=%q", status, body)
	}
	_ = conn.Close()

	conn = openStream(t, c.mC, nodeIDA, "route-denied")
	status, body = doStreamRequest(t, conn, http.MethodGet, "/", nil, false)
	if status != http.StatusOK || !strings.Contains(body, "method=GET") {
		t.Fatalf("C on route-denied: status=%d body=%q", status, body)
	}
	_ = conn.Close()

	if _, err := tryOpenStream(c.mB, "11111111-1111-4111-8111-111111111111", "route-a"); !errors.Is(err, ErrUnknownPeer) {
		t.Fatalf("unknown peer error = %v, want ErrUnknownPeer", err)
	}
	if _, err := tryOpenStream(c.mB, nodeIDA, ""); err == nil {
		t.Fatal("empty route id accepted")
	}
	if _, err := tryOpenStream(c.mB, nodeIDA, strings.Repeat("x", 2048)); err == nil {
		t.Fatal("oversized route id accepted")
	}
	if _, err := tryOpenStream(c.mB, nodeIDA, string([]byte{0xff, 0xfe})); err == nil {
		t.Fatal("invalid UTF-8 route id accepted")
	}
}

func TestWSFallback(t *testing.T) {
	targetAddr, _ := newTargetServer(t)
	nodeA := testutil.NewNode(t, nodeIDA)
	nodeB := testutil.NewNode(t, nodeIDB)
	cfgA := baseNodeConfig(nodeA, "127.0.0.1:0", "127.0.0.1:0")
	cfgA.Peers = []PeerConfig{placeholderPeer(nodeB)}
	cfgA.Routes = []RouteConfig{{ID: "route-a", Listen: targetAddr, Peers: []string{nodeB.NodeID}}}
	mA := configureManager(t, cfgA)
	_, aWS := mA.Addrs()

	badHost, badPort := testutil.FreeUDPLoopbackAddr(t)
	cfgB := baseNodeConfig(nodeB, "127.0.0.1:0", "127.0.0.1:0")
	cfgB.Peers = []PeerConfig{makePeerConfig(nodeA, badHost, badPort, "ws://"+aWS+"/peer-data")}
	mB := NewManager()
	mB.SetQUICDialTimeout(300 * time.Millisecond)
	if err := mB.Configure(cfgB); err != nil {
		t.Fatalf("configure B: %v", err)
	}
	t.Cleanup(func() { _ = mB.Close() })

	conn := openStream(t, mB, nodeIDA, "route-a")
	status, body := doStreamRequest(t, conn, http.MethodGet, "/ws", nil, false)
	if status != http.StatusOK || !strings.Contains(body, "path=/ws") {
		t.Fatalf("GET via WS fallback: status=%d body=%q", status, body)
	}
	psB := findPeerStatus(mB, nodeIDA)
	if psB.State != "connected" || psB.Mode == nil || *psB.Mode != "ws" || psB.LastError != nil {
		t.Fatalf("expected ws mode on B, got %+v", psB)
	}
	psA := findPeerStatus(mA, nodeIDB)
	if psA.State != "connected" || psA.Mode == nil || *psA.Mode != "ws" {
		t.Fatalf("expected ws mode on A, got %+v", psA)
	}
	_ = conn.Close()
	waitFor(t, 2*time.Second, "A route active zero", func() bool { return routeActiveStreams(mA, "route-a") == 0 })
}

func TestWSFallbackSurvivesShortCallerDeadline(t *testing.T) {
	targetAddr, _ := newTargetServer(t)
	nodeA := testutil.NewNode(t, nodeIDA)
	nodeB := testutil.NewNode(t, nodeIDB)
	cfgA := baseNodeConfig(nodeA, "127.0.0.1:0", "127.0.0.1:0")
	cfgA.Peers = []PeerConfig{placeholderPeer(nodeB)}
	cfgA.Routes = []RouteConfig{{ID: "route-a", Listen: targetAddr, Peers: []string{nodeB.NodeID}}}
	mA := configureManager(t, cfgA)
	_, aWS := mA.Addrs()

	badHost, badPort := testutil.FreeUDPLoopbackAddr(t)
	cfgB := baseNodeConfig(nodeB, "127.0.0.1:0", "127.0.0.1:0")
	cfgB.Peers = []PeerConfig{makePeerConfig(nodeA, badHost, badPort, "ws://"+aWS+"/peer-data")}
	mB := NewManager()
	mB.SetQUICDialTimeout(400 * time.Millisecond)
	if err := mB.Configure(cfgB); err != nil {
		t.Fatalf("configure B: %v", err)
	}
	t.Cleanup(func() { _ = mB.Close() })

	// A caller with a deadline shorter than the QUIC dial timeout must not
	// cancel the background dial: the WebSocket fallback still has to finish.
	ctx, cancel := context.WithTimeout(context.Background(), 100*time.Millisecond)
	if _, err := mB.OpenStream(ctx, nodeIDA, "route-a"); err == nil {
		t.Fatal("expected the caller deadline to abort the first OpenStream")
	}
	cancel()
	waitFor(t, 3*time.Second, "B connected over WebSocket after caller deadline", func() bool {
		ps := findPeerStatus(mB, nodeIDA)
		return ps != nil && ps.State == "connected" && ps.Mode != nil && *ps.Mode == "ws"
	})

	conn := openStream(t, mB, nodeIDA, "route-a")
	status, body := doStreamRequest(t, conn, http.MethodGet, "/after-deadline", nil, false)
	if status != http.StatusOK || !strings.Contains(body, "path=/after-deadline") {
		t.Fatalf("GET via WS fallback after caller deadline: status=%d body=%q", status, body)
	}
	_ = conn.Close()
}

func TestQUICRetryWhileIdleOnWS(t *testing.T) {
	targetAddr, _ := newTargetServer(t)
	// small < large so the small node (B) is allowed to win with its own dial.
	small := "00000000-0000-4000-8000-000000000001"
	large := "00000000-0000-4000-8000-000000000002"
	nodeA := testutil.NewNode(t, large) // target side
	nodeB := testutil.NewNode(t, small) // entry side

	cfgA := baseNodeConfig(nodeA, "127.0.0.1:0", "127.0.0.1:0")
	cfgA.Peers = []PeerConfig{placeholderPeer(nodeB)}
	cfgA.Routes = []RouteConfig{{ID: "route-a", Listen: targetAddr, Peers: []string{nodeB.NodeID}}}
	mA := configureManager(t, cfgA)
	aUDP, aWS := mA.Addrs()
	aHost, aPortStr, _ := net.SplitHostPort(aUDP)
	aPort, _ := net.LookupPort("udp", aPortStr)

	badHost, badPort := testutil.FreeUDPLoopbackAddr(t)
	cfgB := baseNodeConfig(nodeB, "127.0.0.1:0", "127.0.0.1:0")
	cfgB.Limits = &Limits{ConnectionIdleMs: 5000, HandshakeTimeoutMs: 2000, MaxStreamsPerPeer: 10, MaxStreamsPerRoute: 10}
	cfgB.Peers = []PeerConfig{makePeerConfig(nodeA, badHost, badPort, "ws://"+aWS+"/peer-data")}
	mB := NewManager()
	mB.SetQUICDialTimeout(200 * time.Millisecond)
	mB.SetQUICRetryInterval(300 * time.Millisecond)
	if err := mB.Configure(cfgB); err != nil {
		t.Fatalf("configure B: %v", err)
	}
	t.Cleanup(func() { _ = mB.Close() })

	conn := openStream(t, mB, nodeA.NodeID, "route-a")
	status, _ := doStreamRequest(t, conn, http.MethodGet, "/", nil, false)
	if status != http.StatusOK {
		t.Fatalf("GET via WS status=%d", status)
	}
	_ = conn.Close()
	if ps := findPeerStatus(mB, nodeA.NodeID); ps.Mode == nil || *ps.Mode != "ws" {
		t.Fatalf("expected initial ws mode, got %+v", ps)
	}
	waitFor(t, 2*time.Second, "B stream idle", func() bool {
		return findPeerStatus(mB, nodeA.NodeID).ActiveStreams == 0
	})

	// Fix the UDP endpoint while the WS connection stays up; the idle QUIC
	// retry should upgrade the connection to QUIC.
	cfgB.Peers = []PeerConfig{makePeerConfig(nodeA, aHost, aPort, "ws://"+aWS+"/peer-data")}
	if err := mB.Configure(cfgB); err != nil {
		t.Fatalf("reconfigure B: %v", err)
	}
	waitFor(t, 5*time.Second, "QUIC retry to upgrade connection", func() bool {
		ps := findPeerStatus(mB, nodeA.NodeID)
		return ps.Mode != nil && *ps.Mode == "quic" && ps.State == "connected"
	})
	// The target side must converge on the QUIC connection too.
	waitFor(t, 3*time.Second, "A to switch to QUIC", func() bool {
		ps := findPeerStatus(mA, nodeB.NodeID)
		return ps.Mode != nil && *ps.Mode == "quic" && ps.State == "connected"
	})

	conn = openStream(t, mB, nodeA.NodeID, "route-a")
	status, _ = doStreamRequest(t, conn, http.MethodGet, "/again", nil, false)
	if status != http.StatusOK {
		t.Fatalf("GET after QUIC retry status=%d", status)
	}
	_ = conn.Close()
}

func TestDuplicateConnectionConvergence(t *testing.T) {
	targetAddr, _ := newTargetServer(t)
	nodeA := testutil.NewNode(t, nodeIDA) // lexicographically smaller
	nodeB := testutil.NewNode(t, nodeIDB)

	cfgA := baseNodeConfig(nodeA, "127.0.0.1:0", "127.0.0.1:0")
	cfgA.Peers = []PeerConfig{placeholderPeer(nodeB)}
	cfgA.Routes = []RouteConfig{{ID: "route-a", Listen: targetAddr, Peers: []string{nodeB.NodeID}}}
	mA := configureManager(t, cfgA)
	aUDP, aWS := mA.Addrs()

	cfgB := baseNodeConfig(nodeB, "127.0.0.1:0", "127.0.0.1:0")
	cfgB.Peers = []PeerConfig{peerForAddrs(t, nodeA, aUDP, aWS)}
	cfgB.Routes = []RouteConfig{{ID: "route-b", Listen: targetAddr, Peers: []string{nodeA.NodeID}}}
	mB := configureManager(t, cfgB)
	bUDP, bWS := mB.Addrs()
	cfgA.Peers = []PeerConfig{peerForAddrs(t, nodeB, bUDP, bWS)}
	if err := mA.Configure(cfgA); err != nil {
		t.Fatalf("reconfigure A: %v", err)
	}

	// Force both sides to dial at the same time.
	pA := mA.peerByID(nodeB.NodeID)
	pB := mB.peerByID(nodeA.NodeID)
	var wg sync.WaitGroup
	wg.Add(2)
	for _, p := range []*peer{pA, pB} {
		go func(p *peer) {
			defer wg.Done()
			ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
			defer cancel()
			_, _ = p.getConn(ctx)
		}(p)
	}
	wg.Wait()

	// Both sides must keep the connection dialled by the smaller node id (A).
	waitFor(t, 5*time.Second, "duplicate connections to converge", func() bool {
		pA.mu.Lock()
		connA := pA.conn
		pA.mu.Unlock()
		pB.mu.Lock()
		connB := pB.conn
		pB.mu.Unlock()
		return connA != nil && connB != nil && connA.dialerID == nodeIDA && connB.dialerID == nodeIDA
	})
	if ps := findPeerStatus(mA, nodeIDB); ps.State != "connected" || ps.Mode == nil || *ps.Mode != "quic" {
		t.Fatalf("unexpected A peer status: %+v", ps)
	}
	if ps := findPeerStatus(mB, nodeIDA); ps.State != "connected" || ps.Mode == nil || *ps.Mode != "quic" {
		t.Fatalf("unexpected B peer status: %+v", ps)
	}

	// Both directions can still open streams on the surviving connection.
	conn := openStream(t, mA, nodeB.NodeID, "route-b")
	status, _ := doStreamRequest(t, conn, http.MethodGet, "/from-a", nil, false)
	if status != http.StatusOK {
		t.Fatalf("A->B status=%d", status)
	}
	_ = conn.Close()
	conn = openStream(t, mB, nodeA.NodeID, "route-a")
	status, _ = doStreamRequest(t, conn, http.MethodGet, "/from-b", nil, false)
	if status != http.StatusOK {
		t.Fatalf("B->A status=%d", status)
	}
	_ = conn.Close()
}

func TestReconnectAfterPeerClose(t *testing.T) {
	c := newTestCluster(t, nil)
	conn := openStream(t, c.mB, nodeIDA, "route-a")
	status, _ := doStreamRequest(t, conn, http.MethodGet, "/first", nil, false)
	if status != http.StatusOK {
		t.Fatalf("first GET status=%d", status)
	}
	_ = conn.Close()
	waitFor(t, 2*time.Second, "stream release", func() bool {
		return findPeerStatus(c.mB, nodeIDA).ActiveStreams == 0 && routeActiveStreams(c.mA, "route-a") == 0
	})

	// Simulate the peer closing the connection.
	pA := c.mA.peerByID(nodeIDB)
	pA.mu.Lock()
	active := pA.conn
	pA.mu.Unlock()
	if active == nil {
		t.Fatal("A has no active connection to close")
	}
	active.close()

	waitFor(t, 3*time.Second, "connections to go idle", func() bool {
		psA := findPeerStatus(c.mA, nodeIDB)
		psB := findPeerStatus(c.mB, nodeIDA)
		return psA.State == "idle" && psB.State == "idle"
	})

	conn = openStream(t, c.mB, nodeIDA, "route-a")
	status, body := doStreamRequest(t, conn, http.MethodGet, "/after-reconnect", nil, false)
	if status != http.StatusOK || !strings.Contains(body, "path=/after-reconnect") {
		t.Fatalf("GET after reconnect: status=%d body=%q", status, body)
	}
	_ = conn.Close()
	waitFor(t, 2*time.Second, "reconnected state", func() bool {
		ps := findPeerStatus(c.mB, nodeIDA)
		return ps.State == "connected" && ps.Mode != nil && *ps.Mode == "quic"
	})
}

func newTestPeerConn(m *Manager, peerID, dialerID, mode string) *peerConn {
	ctx, cancel := context.WithCancel(m.ctx)
	return &peerConn{m: m, peerID: peerID, dialerID: dialerID, mode: mode, ctx: ctx, cancel: cancel}
}

func TestInstallLockedDuplicateRule(t *testing.T) {
	cases := []struct {
		name               string
		curDialer, curMode string
		newDialer, newMode string
		wantNew            bool
	}{
		{
			name:      "larger dialer loses",
			curDialer: nodeIDA, curMode: "quic",
			newDialer: nodeIDB, newMode: "quic",
			wantNew: false,
		},
		{
			name:      "smaller dialer wins",
			curDialer: nodeIDB, curMode: "quic",
			newDialer: nodeIDA, newMode: "quic",
			wantNew: true,
		},
		{
			name:      "same dialer same mode newest quic wins",
			curDialer: nodeIDA, curMode: "quic",
			newDialer: nodeIDA, newMode: "quic",
			wantNew: true,
		},
		{
			name:      "same dialer same mode newest ws wins",
			curDialer: nodeIDA, curMode: "ws",
			newDialer: nodeIDA, newMode: "ws",
			wantNew: true,
		},
		{
			name:      "same dialer quic beats ws",
			curDialer: nodeIDA, curMode: "ws",
			newDialer: nodeIDA, newMode: "quic",
			wantNew: true,
		},
		{
			name:      "same dialer ws loses to quic",
			curDialer: nodeIDA, curMode: "quic",
			newDialer: nodeIDA, newMode: "ws",
			wantNew: false,
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			m := NewManager()
			t.Cleanup(func() { _ = m.Close() })
			p := newPeer(m, &peerConfig{nodeID: nodeIDB})
			cur := newTestPeerConn(m, nodeIDB, tc.curDialer, tc.curMode)
			p.conn = cur
			p.state = "connected"
			p.mode = cur.mode
			next := newTestPeerConn(m, nodeIDB, tc.newDialer, tc.newMode)

			p.mu.Lock()
			winner := p.installLocked(next)
			p.mu.Unlock()

			if tc.wantNew {
				if winner != next || p.conn != next {
					t.Fatalf("winner = %p (conn %p), want new connection %p", winner, p.conn, next)
				}
				if p.state != "connected" || p.mode != tc.newMode {
					t.Fatalf("state=%q mode=%q, want connected/%q", p.state, p.mode, tc.newMode)
				}
				waitFor(t, time.Second, "replaced connection closed", func() bool { return cur.ctx.Err() != nil })
			} else {
				if winner != cur || p.conn != cur {
					t.Fatalf("winner = %p (conn %p), want existing connection %p", winner, p.conn, cur)
				}
				if p.state != "connected" || p.mode != tc.curMode {
					t.Fatalf("state=%q mode=%q, want connected/%q", p.state, p.mode, tc.curMode)
				}
				waitFor(t, time.Second, "rejected connection closed", func() bool { return next.ctx.Err() != nil })
			}
		})
	}
}

func TestInvalidatePeerConnectionReconnects(t *testing.T) {
	targetAddr, _ := newTargetServer(t)
	nodeA := testutil.NewNode(t, nodeIDA)
	nodeB := testutil.NewNode(t, nodeIDB)

	cfgA := baseNodeConfig(nodeA, "127.0.0.1:0", "127.0.0.1:0")
	cfgA.Peers = []PeerConfig{placeholderPeer(nodeB)}
	cfgA.Routes = []RouteConfig{{ID: "route-a", Listen: targetAddr, Peers: []string{nodeB.NodeID}}}
	mA := configureManager(t, cfgA)
	aUDP, aWS := mA.Addrs()

	cfgB := baseNodeConfig(nodeB, "127.0.0.1:0", "127.0.0.1:0")
	cfgB.Peers = []PeerConfig{peerForAddrs(t, nodeA, aUDP, aWS)}
	cfgB.Routes = []RouteConfig{{ID: "route-b", Listen: targetAddr, Peers: []string{nodeA.NodeID}}}
	mB := configureManager(t, cfgB)
	bUDP, bWS := mB.Addrs()

	cfgA.Peers = []PeerConfig{peerForAddrs(t, nodeB, bUDP, bWS)}
	if err := mA.Configure(cfgA); err != nil {
		t.Fatalf("reconfigure A: %v", err)
	}

	// Establish a connection with B as the dialer.
	conn := openStream(t, mB, nodeIDA, "route-a")
	status, _ := doStreamRequest(t, conn, http.MethodGet, "/before", nil, false)
	if status != http.StatusOK {
		t.Fatalf("GET before invalidation status=%d", status)
	}
	_ = conn.Close()
	waitFor(t, 2*time.Second, "connection established", func() bool {
		return findPeerStatus(mA, nodeIDB).State == "connected" && findPeerStatus(mB, nodeIDA).State == "connected"
	})

	pA := mA.peerByID(nodeIDB)
	pA.mu.Lock()
	oldConn := pA.conn
	pA.mu.Unlock()
	if oldConn == nil {
		t.Fatal("A has no active connection to invalidate")
	}

	mA.InvalidatePeerConnection(nodeIDB)
	pA.mu.Lock()
	attached := pA.conn
	pA.mu.Unlock()
	if attached != nil {
		t.Fatal("A still has a connection attached after invalidation")
	}
	if ps := findPeerStatus(mA, nodeIDB); ps.State != "idle" {
		t.Fatalf("A peer state = %q after invalidation, want idle", ps.State)
	}
	waitFor(t, 2*time.Second, "B notices the closed connection", func() bool {
		return findPeerStatus(mB, nodeIDA).State == "idle"
	})

	// The next OpenStream from A must dial a fresh connection and succeed.
	conn = openStream(t, mA, nodeIDB, "route-b")
	status, body := doStreamRequest(t, conn, http.MethodGet, "/after", nil, false)
	if status != http.StatusOK || !strings.Contains(body, "path=/after") {
		t.Fatalf("GET after invalidation: status=%d body=%q", status, body)
	}
	_ = conn.Close()

	pA.mu.Lock()
	newConn := pA.conn
	pA.mu.Unlock()
	if newConn == nil || newConn == oldConn {
		t.Fatalf("A did not install a fresh connection (old=%p new=%p)", oldConn, newConn)
	}
	if ps := findPeerStatus(mA, nodeIDB); ps.State != "connected" {
		t.Fatalf("A peer state = %q after reconnect, want connected", ps.State)
	}

	// Unknown peers and repeated invalidation are harmless no-ops.
	mA.InvalidatePeerConnection(nodeIDC)
	mA.InvalidatePeerConnection(nodeIDB)
	if ps := findPeerStatus(mA, nodeIDB); ps.State != "idle" {
		t.Fatalf("A peer state = %q after invalidation, want idle", ps.State)
	}
	waitFor(t, 2*time.Second, "B becomes idle after second invalidation", func() bool {
		return findPeerStatus(mB, nodeIDA).State == "idle"
	})

	// B can dial a fresh connection as well.
	conn = openStream(t, mB, nodeIDA, "route-a")
	status, _ = doStreamRequest(t, conn, http.MethodGet, "/from-b-again", nil, false)
	if status != http.StatusOK {
		t.Fatalf("GET from B after invalidation status=%d", status)
	}
	_ = conn.Close()
}

func TestRestartedPeerRedialReplacesStaleConnection(t *testing.T) {
	targetAddr, _ := newTargetServer(t)
	nodeA := testutil.NewNode(t, nodeIDA)
	nodeB := testutil.NewNode(t, nodeIDB)

	cfgA := baseNodeConfig(nodeA, "127.0.0.1:0", "127.0.0.1:0")
	cfgA.Peers = []PeerConfig{placeholderPeer(nodeB)}
	cfgA.Routes = []RouteConfig{{ID: "route-a", Listen: targetAddr, Peers: []string{nodeB.NodeID}}}
	mA := configureManager(t, cfgA)
	aUDP, aWS := mA.Addrs()

	// First incarnation of B (will be "restarted" below).
	cfgB1 := baseNodeConfig(nodeB, "127.0.0.1:0", "127.0.0.1:0")
	cfgB1.Peers = []PeerConfig{peerForAddrs(t, nodeA, aUDP, aWS)}
	cfgB1.Routes = []RouteConfig{{ID: "route-b", Listen: targetAddr, Peers: []string{nodeA.NodeID}}}
	mB1 := configureManager(t, cfgB1)
	b1UDP, b1WS := mB1.Addrs()
	cfgA.Peers = []PeerConfig{peerForAddrs(t, nodeB, b1UDP, b1WS)}
	if err := mA.Configure(cfgA); err != nil {
		t.Fatalf("reconfigure A for B1: %v", err)
	}

	// Establish a connection dialled by B (same dialer id for both incarnations).
	conn := openStream(t, mB1, nodeIDA, "route-a")
	status, _ := doStreamRequest(t, conn, http.MethodGet, "/before-restart", nil, false)
	if status != http.StatusOK {
		t.Fatalf("GET before restart status=%d", status)
	}
	_ = conn.Close()
	waitFor(t, 2*time.Second, "B1 connected to A", func() bool {
		return findPeerStatus(mA, nodeIDB).State == "connected" && findPeerStatus(mB1, nodeIDA).State == "connected"
	})
	pA := mA.peerByID(nodeIDB)
	pA.mu.Lock()
	staleConn := pA.conn
	pA.mu.Unlock()
	if staleConn == nil {
		t.Fatal("A has no stale connection to replace")
	}

	// B restarts with new listeners but the same node identity/credential.
	cfgB2 := baseNodeConfig(nodeB, "127.0.0.1:0", "127.0.0.1:0")
	cfgB2.Peers = []PeerConfig{peerForAddrs(t, nodeA, aUDP, aWS)}
	cfgB2.Routes = []RouteConfig{{ID: "route-b", Listen: targetAddr, Peers: []string{nodeA.NodeID}}}
	mB2 := configureManager(t, cfgB2)
	b2UDP, b2WS := mB2.Addrs()

	// Point A at the restarted B's addresses. The peer identity is unchanged,
	// so A keeps its stale connection to B1.
	cfgA.Peers = []PeerConfig{peerForAddrs(t, nodeB, b2UDP, b2WS)}
	if err := mA.Configure(cfgA); err != nil {
		t.Fatalf("reconfigure A for B2: %v", err)
	}
	pA.mu.Lock()
	stillStale := pA.conn
	pA.mu.Unlock()
	if stillStale != staleConn {
		t.Fatal("A replaced its connection during a config reload; test setup invalid")
	}

	// B2 re-dials A. A must replace the stale connection with the same dialer
	// id and mode instead of rejecting the incoming connection.
	conn = openStream(t, mB2, nodeIDA, "route-a")
	status, body := doStreamRequest(t, conn, http.MethodGet, "/after-restart", nil, false)
	if status != http.StatusOK || !strings.Contains(body, "path=/after-restart") {
		t.Fatalf("GET from restarted B: status=%d body=%q", status, body)
	}
	_ = conn.Close()

	pA.mu.Lock()
	fresh := pA.conn
	pA.mu.Unlock()
	if fresh == nil || fresh == staleConn {
		t.Fatalf("A did not replace the stale connection (stale=%p fresh=%p)", staleConn, fresh)
	}
	if ps := findPeerStatus(mA, nodeIDB); ps.State != "connected" {
		t.Fatalf("A peer state = %q after restarted peer re-dial, want connected", ps.State)
	}
	if ps := findPeerStatus(mB2, nodeIDA); ps.State != "connected" || ps.Mode == nil || *ps.Mode != "quic" {
		t.Fatalf("B2 peer status = %+v, want connected/quic", ps)
	}
}

func TestQUICListenIPv4Wildcard(t *testing.T) {
	cases := []struct {
		in, wantNetwork, wantBind string
	}{
		{":8008", "udp4", "0.0.0.0:8008"},
		{"0.0.0.0:8008", "udp4", "0.0.0.0:8008"},
		{"127.0.0.1:0", "udp4", "127.0.0.1:0"},
		{"[::]:8008", "udp6", "[::]:8008"},
		{"[::1]:8008", "udp6", "[::1]:8008"},
	}
	for _, tc := range cases {
		network, bind := udpListenNetwork(tc.in)
		if network != tc.wantNetwork || bind != tc.wantBind {
			t.Errorf("udpListenNetwork(%q) = (%q, %q), want (%q, %q)", tc.in, network, bind, tc.wantNetwork, tc.wantBind)
		}
	}

	targetAddr, _ := newTargetServer(t)
	nodeA := testutil.NewNode(t, nodeIDA)
	nodeB := testutil.NewNode(t, nodeIDB)
	cfgA := baseNodeConfig(nodeA, ":0", "127.0.0.1:0")
	cfgA.Peers = []PeerConfig{placeholderPeer(nodeB)}
	cfgA.Routes = []RouteConfig{{ID: "route-a", Listen: targetAddr, Peers: []string{nodeB.NodeID}}}
	mA := configureManager(t, cfgA)
	udpAddr, wsAddr := mA.Addrs()
	host, portStr, err := net.SplitHostPort(udpAddr)
	if err != nil {
		t.Fatalf("split udp addr %q: %v", udpAddr, err)
	}
	if host != "0.0.0.0" {
		t.Fatalf("QUIC listener bound to %q, want IPv4 wildcard 0.0.0.0", host)
	}
	if udp, ok := mA.quicPacketConn.LocalAddr().(*net.UDPAddr); !ok || udp.IP.To4() == nil {
		t.Fatalf("QUIC listener address %v is not IPv4", mA.quicPacketConn.LocalAddr())
	}
	port, err := net.LookupPort("udp", portStr)
	if err != nil {
		t.Fatalf("parse udp port %q: %v", portStr, err)
	}

	// An IPv4 peer can reach the wildcard listener over QUIC.
	cfgB := baseNodeConfig(nodeB, "127.0.0.1:0", "127.0.0.1:0")
	cfgB.Peers = []PeerConfig{makePeerConfig(nodeA, "127.0.0.1", port, "ws://"+wsAddr+"/peer-data")}
	mB := configureManager(t, cfgB)
	conn := openStream(t, mB, nodeIDA, "route-a")
	status, _ := doStreamRequest(t, conn, http.MethodGet, "/udp4", nil, false)
	if status != http.StatusOK {
		t.Fatalf("GET via IPv4 wildcard listener status=%d", status)
	}
	_ = conn.Close()
	if ps := findPeerStatus(mB, nodeIDA); ps.Mode == nil || *ps.Mode != "quic" {
		t.Fatalf("expected QUIC mode with IPv4 wildcard listener, got %+v", ps)
	}
}

func TestIdleConnectionClose(t *testing.T) {
	c := newTestCluster(t, &Limits{
		MaxStreamsPerPeer:  10,
		MaxStreamsPerRoute: 10,
		ConnectionIdleMs:   250,
		HandshakeTimeoutMs: 2000,
	})
	conn := openStream(t, c.mB, nodeIDA, "route-a")
	status, _ := doStreamRequest(t, conn, http.MethodGet, "/", nil, false)
	if status != http.StatusOK {
		t.Fatalf("GET status=%d", status)
	}
	_ = conn.Close()
	waitFor(t, 4*time.Second, "idle connection close", func() bool {
		ps := findPeerStatus(c.mB, nodeIDA)
		return ps.State == "idle" && ps.ActiveStreams == 0
	})
	// Mode is remembered across idle close.
	if ps := findPeerStatus(c.mB, nodeIDA); ps.Mode == nil || *ps.Mode != "quic" {
		t.Fatalf("mode not remembered after idle close: %+v", ps)
	}
	conn = openStream(t, c.mB, nodeIDA, "route-a")
	status, _ = doStreamRequest(t, conn, http.MethodGet, "/again", nil, false)
	if status != http.StatusOK {
		t.Fatalf("GET after idle close status=%d", status)
	}
	_ = conn.Close()
}

func TestStreamLimits(t *testing.T) {
	t.Run("per peer", func(t *testing.T) {
		c := newTestCluster(t, &Limits{
			MaxStreamsPerPeer:  1,
			MaxStreamsPerRoute: 10,
			ConnectionIdleMs:   5000,
			HandshakeTimeoutMs: 2000,
		})
		first := openStream(t, c.mB, nodeIDA, "route-a")
		if _, err := tryOpenStream(c.mB, nodeIDA, "route-a"); !errors.Is(err, ErrStreamLimit) {
			t.Fatalf("second stream error = %v, want ErrStreamLimit", err)
		}
		_ = first.Close()
		waitFor(t, 2*time.Second, "first stream release", func() bool {
			return findPeerStatus(c.mB, nodeIDA).ActiveStreams == 0
		})
		second := openStream(t, c.mB, nodeIDA, "route-a")
		_ = second.Close()
	})

	t.Run("per route", func(t *testing.T) {
		c := newTestCluster(t, &Limits{
			MaxStreamsPerPeer:  10,
			MaxStreamsPerRoute: 1,
			ConnectionIdleMs:   5000,
			HandshakeTimeoutMs: 2000,
		})
		first := openStream(t, c.mB, nodeIDA, "route-a")
		if _, err := tryOpenStream(c.mB, nodeIDA, "route-a"); !errors.Is(err, ErrStreamLimit) {
			t.Fatalf("second stream error = %v, want ErrStreamLimit", err)
		}
		// The rejected attempt must not leak a peer slot.
		if got := findPeerStatus(c.mB, nodeIDA).ActiveStreams; got != 1 {
			t.Fatalf("peer active streams after route-limit rejection = %d, want 1", got)
		}
		_ = first.Close()
		waitFor(t, 2*time.Second, "route release", func() bool {
			return routeActiveStreams(c.mA, "route-a") == 0 && findPeerStatus(c.mB, nodeIDA).ActiveStreams == 0
		})
		second := openStream(t, c.mB, nodeIDA, "route-a")
		_ = second.Close()
	})
}

func TestCredentialRejectedAtHandshake(t *testing.T) {
	targetAddr, _ := newTargetServer(t)
	nodeA := testutil.NewNode(t, nodeIDA)
	nodeB := testutil.NewNode(t, nodeIDB)

	// A is configured with a different identity key for B (and a credential
	// that verifies under it), while B's certificate embeds its real credential.
	wrongPub, wrongPriv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	wrongCred := nodeB.Credential
	wrongCred.Signature = ""
	if err := wrongCred.Sign(wrongPriv); err != nil {
		t.Fatal(err)
	}
	cfgA := baseNodeConfig(nodeA, "127.0.0.1:0", "127.0.0.1:0")
	cfgA.Peers = []PeerConfig{{
		NodeID:              nodeB.NodeID,
		IdentityEdPublicKey: testutil.Encode(wrongPub),
		Credential:          wrongCred,
		UDPHost:             "127.0.0.1",
		UDPPort:             1,
		WSURL:               "ws://127.0.0.1:1/peer-data",
	}}
	cfgA.Routes = []RouteConfig{{ID: "route-a", Listen: targetAddr, Peers: []string{nodeB.NodeID}}}
	mA := configureManager(t, cfgA)
	aUDP, aWS := mA.Addrs()

	// Point the WS fallback at a closed port so the QUIC credential rejection
	// is the error the caller sees (TLS 1.3 clients can finish their handshake
	// before the server's alert about the client certificate arrives).
	deadLn, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	deadWS := deadLn.Addr().String()
	_ = deadLn.Close()
	aHost, aPortStr, err := net.SplitHostPort(aUDP)
	if err != nil {
		t.Fatal(err)
	}
	aPort, err := net.LookupPort("udp", aPortStr)
	if err != nil {
		t.Fatal(err)
	}
	_ = aWS
	cfgB := baseNodeConfig(nodeB, "127.0.0.1:0", "127.0.0.1:0")
	cfgB.Peers = []PeerConfig{makePeerConfig(nodeA, aHost, aPort, "ws://"+deadWS+"/peer-data")}
	mB := NewManager()
	mB.SetQUICDialTimeout(300 * time.Millisecond)
	if err := mB.Configure(cfgB); err != nil {
		t.Fatalf("configure B: %v", err)
	}
	t.Cleanup(func() { _ = mB.Close() })

	// Server-side verification must reject B's real credential because A was
	// configured with a different identity key for B.
	serverCfg := mA.serverTLSConfig(mA.currentRT().ownCert)
	bRawCert := mB.currentRT().ownCert.Certificate[0]
	if err := serverCfg.VerifyPeerCertificate([][]byte{bRawCert}, nil); err == nil {
		t.Fatal("server-side credential verification accepted a mismatched identity key")
	}

	// A TLS 1.3 client finishes its handshake before the server's alert about
	// the client certificate arrives, so the stream may open; using it must
	// fail and A must never install a peer connection.
	conn, err := tryOpenStream(mB, nodeIDA, "route-a")
	if err == nil {
		req := &http.Request{
			Method:     http.MethodGet,
			URL:        &url.URL{Path: "/"},
			Host:       "target.test",
			Header:     make(http.Header),
			Proto:      "HTTP/1.1",
			ProtoMajor: 1,
			ProtoMinor: 1,
		}
		_ = req.Write(conn)
		_ = conn.SetReadDeadline(time.Now().Add(2 * time.Second))
		resp, rerr := http.ReadResponse(bufio.NewReader(conn), req)
		if rerr == nil {
			_ = resp.Body.Close()
			t.Fatalf("received HTTP response %d from an unauthenticated peer", resp.StatusCode)
		}
		_ = conn.Close()
	}
	pA := mA.peerByID(nodeIDB)
	pA.mu.Lock()
	aConn := pA.conn
	pA.mu.Unlock()
	if aConn != nil {
		t.Fatal("A installed a connection from an unauthenticated peer")
	}
	waitFor(t, 2*time.Second, "B peer to leave connected state", func() bool {
		return findPeerStatus(mB, nodeIDA).State != "connected"
	})
}

func TestConfigureIdempotentAndRebind(t *testing.T) {
	targetAddr, _ := newTargetServer(t)
	nodeA := testutil.NewNode(t, nodeIDA)
	nodeB := testutil.NewNode(t, nodeIDB)
	cfgA := baseNodeConfig(nodeA, "127.0.0.1:0", "127.0.0.1:0")
	cfgA.Peers = []PeerConfig{placeholderPeer(nodeB)}
	cfgA.Routes = []RouteConfig{{ID: "route-a", Listen: targetAddr, Peers: []string{nodeB.NodeID}}}
	mA := configureManager(t, cfgA)
	aUDP, aWS := mA.Addrs()

	cfgB := baseNodeConfig(nodeB, "127.0.0.1:0", "127.0.0.1:0")
	cfgB.Peers = []PeerConfig{peerForAddrs(t, nodeA, aUDP, aWS)}
	mB := configureManager(t, cfgB)

	quicBefore := mA.quicListener
	wsBefore := mA.wsListener
	// Same config again: no rebind, connection preserved.
	if err := mA.Configure(cfgA); err != nil {
		t.Fatalf("reconfigure A: %v", err)
	}
	if mA.quicListener != quicBefore || mA.wsListener != wsBefore {
		t.Fatal("listeners were rebound for an unchanged configuration")
	}
	conn := openStream(t, mB, nodeIDA, "route-a")
	status, _ := doStreamRequest(t, conn, http.MethodGet, "/", nil, false)
	if status != http.StatusOK {
		t.Fatalf("GET after idempotent configure status=%d", status)
	}
	_ = conn.Close()
	waitFor(t, 2*time.Second, "stream release", func() bool { return routeActiveStreams(mA, "route-a") == 0 })

	// Reconfiguring routes only keeps listeners and the active connection.
	pA := mA.peerByID(nodeIDB)
	pA.mu.Lock()
	connBefore := pA.conn
	pA.mu.Unlock()
	cfgA2 := *cfgA
	cfgA2.Routes = []RouteConfig{{ID: "route-a", Listen: targetAddr, Peers: []string{nodeB.NodeID}}}
	if err := mA.Configure(&cfgA2); err != nil {
		t.Fatalf("reconfigure A routes: %v", err)
	}
	if mA.quicListener != quicBefore || mA.wsListener != wsBefore {
		t.Fatal("listeners rebound when only routes changed")
	}
	pA.mu.Lock()
	connAfter := pA.conn
	pA.mu.Unlock()
	if connAfter != connBefore || connAfter == nil {
		t.Fatal("active connection was replaced by a routes-only reload")
	}

	// Changing the UDP listen address rebinds QUIC only.
	_, newUDPPort := func() (string, int) {
		pc, err := net.ListenPacket("udp", "127.0.0.1:0")
		if err != nil {
			t.Fatal(err)
		}
		port := pc.LocalAddr().(*net.UDPAddr).Port
		_ = pc.Close()
		return "127.0.0.1", port
	}()
	cfgA3 := *cfgA
	cfgA3.Data = DataConfig{UDPListen: fmt.Sprintf("127.0.0.1:%d", newUDPPort), WSListen: "127.0.0.1:0"}
	// WSListen must remain the exact previous value or WS would also rebind.
	cfgA3.Data.WSListen = cfgA.Data.WSListen
	if err := mA.Configure(&cfgA3); err != nil {
		t.Fatalf("reconfigure A with new UDP port: %v", err)
	}
	if mA.quicListener == quicBefore {
		t.Fatal("QUIC listener was not rebound after udp_listen changed")
	}
	if mA.wsListener != wsBefore {
		t.Fatal("WebSocket listener was rebound although ws_listen did not change")
	}
	newUDP, _ := mA.Addrs()
	if newUDP == aUDP {
		t.Fatalf("UDP address did not change: %s", newUDP)
	}
	// B can still reach A (WS path stays on the same listener), and after
	// updating A's UDP address new dials use it.
	cfgB.Peers = []PeerConfig{peerForAddrs(t, nodeA, newUDP, aWS)}
	if err := mB.Configure(cfgB); err != nil {
		t.Fatalf("reconfigure B: %v", err)
	}
	conn = openStream(t, mB, nodeIDA, "route-a")
	status, _ = doStreamRequest(t, conn, http.MethodGet, "/after-rebind", nil, false)
	if status != http.StatusOK {
		t.Fatalf("GET after rebind status=%d", status)
	}
	_ = conn.Close()
}

func TestConfigValidation(t *testing.T) {
	targetAddr, _ := newTargetServer(t)
	nodeA := testutil.NewNode(t, nodeIDA)
	nodeB := testutil.NewNode(t, nodeIDB)
	valid := func() *Config {
		cfg := baseNodeConfig(nodeA, "127.0.0.1:0", "127.0.0.1:0")
		cfg.Peers = []PeerConfig{placeholderPeer(nodeB)}
		cfg.Routes = []RouteConfig{{ID: "route-a", Listen: targetAddr, Peers: []string{nodeB.NodeID}}}
		return cfg
	}
	if err := ValidateConfig(valid()); err != nil {
		t.Fatalf("valid config rejected: %v", err)
	}
	// A 32-byte Ed25519 seed is accepted and expanded.
	seedCfg := valid()
	seedCfg.Keys.EdPrivateKey = testutil.Encode(nodeA.GatewayEdPrivate[:ed25519.SeedSize])
	if err := ValidateConfig(seedCfg); err != nil {
		t.Fatalf("config with 32-byte ed_private_key seed rejected: %v", err)
	}
	// Route ACLs may list peers that are not in peers[] (they can never connect).
	aclCfg := valid()
	aclCfg.Routes[0].Peers = []string{nodeB.NodeID, "22222222-2222-4222-8222-222222222222"}
	if err := ValidateConfig(aclCfg); err != nil {
		t.Fatalf("route ACL with an unknown peer id rejected: %v", err)
	}

	otherPub, _, _ := ed25519.GenerateKey(rand.Reader)
	badCred := nodeB.Credential
	badCred.Signature = ""
	// badCred has an empty signature, which cannot verify.
	expiredNode := testutil.NewNodeWithWindow(t, nodeIDA, time.Now().Add(-2*time.Hour), time.Now().Add(-time.Hour))

	cases := []struct {
		name   string
		mutate func(cfg *Config)
	}{
		{"schema version", func(cfg *Config) { cfg.SchemaVersion = 2 }},
		{"empty node id", func(cfg *Config) { cfg.NodeID = "" }},
		{"node id whitespace", func(cfg *Config) { cfg.NodeID = " " + cfg.NodeID }},
		{"bad ed private key encoding", func(cfg *Config) { cfg.Keys.EdPrivateKey = "!!!" }},
		{"short ed private key", func(cfg *Config) { cfg.Keys.EdPrivateKey = testutil.Encode(make([]byte, 32)) }},
		{"short x private key", func(cfg *Config) { cfg.Keys.XPrivateKey = testutil.Encode(make([]byte, 16)) }},
		{"credential node mismatch", func(cfg *Config) { cfg.NodeID = nodeIDB }},
		{"empty udp listen", func(cfg *Config) { cfg.Data.UDPListen = "" }},
		{"udp listen missing port", func(cfg *Config) { cfg.Data.UDPListen = "127.0.0.1" }},
		{"udp listen bad port", func(cfg *Config) { cfg.Data.UDPListen = "127.0.0.1:99999" }},
		{"empty ws listen", func(cfg *Config) { cfg.Data.WSListen = "" }},
		{"peer duplicate", func(cfg *Config) { cfg.Peers = append(cfg.Peers, cfg.Peers[0]) }},
		{"peer self", func(cfg *Config) {
			cfg.Peers = append(cfg.Peers, makePeerConfig(nodeA, "127.0.0.1", 1, "ws://127.0.0.1:1/peer-data"))
		}},
		{"peer identity key short", func(cfg *Config) { cfg.Peers[0].IdentityEdPublicKey = testutil.Encode(make([]byte, 31)) }},
		{"peer credential invalid", func(cfg *Config) { cfg.Peers[0].Credential = badCred }},
		{"peer credential wrong identity key", func(cfg *Config) { cfg.Peers[0].IdentityEdPublicKey = testutil.Encode(otherPub) }},
		{"peer port zero", func(cfg *Config) { cfg.Peers[0].UDPPort = 0 }},
		{"peer ws url scheme", func(cfg *Config) { cfg.Peers[0].WSURL = "http://127.0.0.1:1/peer-data" }},
		{"peer ws url path", func(cfg *Config) { cfg.Peers[0].WSURL = "ws://127.0.0.1:1/other" }},
		{"route duplicate", func(cfg *Config) { cfg.Routes = append(cfg.Routes, cfg.Routes[0]) }},
		{"route non-loopback", func(cfg *Config) { cfg.Routes[0].Listen = "0.0.0.0:21000" }},
		{"route bad listen", func(cfg *Config) { cfg.Routes[0].Listen = "127.0.0.1" }},
		{"route empty peer", func(cfg *Config) { cfg.Routes[0].Peers = []string{""} }},
		{"route port zero", func(cfg *Config) { cfg.Routes[0].Listen = "127.0.0.1:0" }},
		{"limits negative", func(cfg *Config) { cfg.Limits = &Limits{MaxStreamsPerPeer: -1} }},
		{"expired own credential", func(cfg *Config) {
			cfg.NodeID = expiredNode.NodeID
			cfg.Credential = expiredNode.Credential
			cfg.Keys = Keys{EdPrivateKey: expiredNode.EdPrivateKey(), XPrivateKey: expiredNode.XPrivateKey()}
		}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			cfg := valid()
			tc.mutate(cfg)
			if err := ValidateConfig(cfg); err == nil {
				t.Fatalf("expected validation error for %s", tc.name)
			}
		})
	}
}

func TestConfigureRejectsBrokenListener(t *testing.T) {
	targetAddr, _ := newTargetServer(t)
	nodeA := testutil.NewNode(t, nodeIDA)
	// Occupy a TCP port so binding the WebSocket listener fails.
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()

	cfg := baseNodeConfig(nodeA, "127.0.0.1:0", ln.Addr().String())
	cfg.Routes = []RouteConfig{{ID: "route-a", Listen: targetAddr}}
	m := NewManager()
	defer m.Close()
	if err := m.Configure(cfg); err == nil {
		t.Fatal("configure succeeded despite occupied ws_listen port")
	}
	if addrUDP, addrWS := m.Addrs(); addrUDP != "" || addrWS != "" {
		t.Fatalf("listener leaked after failed configure: udp=%q ws=%q", addrUDP, addrWS)
	}
}
