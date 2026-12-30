package dataplane

import (
	"context"
	"errors"
	"fmt"
	"net"
	"net/http"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/quic-go/quic-go"
)

// Logger is the minimal logging interface used by the data plane.
type Logger interface {
	Debugf(format string, args ...any)
	Errorf(format string, args ...any)
}

type nopLogger struct{}

func (nopLogger) Debugf(string, ...any) {}
func (nopLogger) Errorf(string, ...any) {}

var (
	sharedOnce    sync.Once
	sharedManager *Manager
)

// Shared returns the process-wide data plane manager used by the Caddy app.
// The singleton is never closed by app.Stop/Cleanup so that reloads and
// in-flight requests keep working while a new configuration is started.
func Shared() *Manager {
	sharedOnce.Do(func() {
		sharedManager = NewManager()
	})
	return sharedManager
}

// Manager owns the data plane listeners, peer connections and stream limits.
// Use NewManager for an independent instance (tests) or Shared for the Caddy
// app singleton. The zero value is not usable.
type Manager struct {
	rt atomic.Pointer[runtimeConfig]

	mu             sync.RWMutex
	peers          map[string]*peer
	peerOrder      []string
	quicListener   *quic.Listener
	quicPacketConn net.PacketConn
	wsListener     net.Listener
	wsServer       *http.Server
	udpBind        string
	wsBind         string
	ready          bool
	closed         bool

	ctx      context.Context
	cancel   context.CancelFunc
	acceptWG sync.WaitGroup

	streamMu     sync.Mutex
	routeStreams map[string]int

	optMu                sync.RWMutex
	quicDialTimeoutVal   time.Duration
	quicRetryIntervalVal time.Duration

	logMu sync.RWMutex
	log   Logger

	localMu         sync.Mutex
	localTransports map[string]*localTransport
}

type localTransport struct {
	listen string
	tr     *http.Transport
}

// NewManager returns an independent, unconfigured manager.
func NewManager() *Manager {
	ctx, cancel := context.WithCancel(context.Background())
	return &Manager{
		peers:                make(map[string]*peer),
		routeStreams:         make(map[string]int),
		localTransports:      make(map[string]*localTransport),
		quicDialTimeoutVal:   2 * time.Second,
		quicRetryIntervalVal: 60 * time.Second,
		log:                  nopLogger{},
		ctx:                  ctx,
		cancel:               cancel,
	}
}

// SetLogger installs a logger. A nil logger disables logging.
func (m *Manager) SetLogger(l Logger) {
	if l == nil {
		l = nopLogger{}
	}
	m.logMu.Lock()
	m.log = l
	m.logMu.Unlock()
}

// SetQUICDialTimeout overrides the QUIC-first dial timeout (default 2s).
// It is primarily intended for tests.
func (m *Manager) SetQUICDialTimeout(d time.Duration) {
	if d <= 0 {
		return
	}
	m.optMu.Lock()
	m.quicDialTimeoutVal = d
	m.optMu.Unlock()
}

// SetQUICRetryInterval overrides how often QUIC is retried while connected
// over WebSocket (default 60s). It is primarily intended for tests.
func (m *Manager) SetQUICRetryInterval(d time.Duration) {
	if d <= 0 {
		return
	}
	m.optMu.Lock()
	m.quicRetryIntervalVal = d
	m.optMu.Unlock()
}

func (m *Manager) quicDialTimeout() time.Duration {
	m.optMu.RLock()
	defer m.optMu.RUnlock()
	return m.quicDialTimeoutVal
}

func (m *Manager) quicRetryInterval() time.Duration {
	m.optMu.RLock()
	defer m.optMu.RUnlock()
	return m.quicRetryIntervalVal
}

func (m *Manager) logError(format string, args ...any) {
	m.logMu.RLock()
	l := m.log
	m.logMu.RUnlock()
	l.Errorf(format, args...)
}

func (m *Manager) logDebug(format string, args ...any) {
	m.logMu.RLock()
	l := m.log
	m.logMu.RUnlock()
	l.Debugf(format, args...)
}

func (m *Manager) currentRT() *runtimeConfig {
	return m.rt.Load()
}

func (m *Manager) peerByID(id string) *peer {
	m.mu.RLock()
	p := m.peers[id]
	m.mu.RUnlock()
	return p
}

// NodeID returns the configured local node id ("" if not configured).
func (m *Manager) NodeID() string {
	if rt := m.currentRT(); rt != nil {
		return rt.nodeID
	}
	return ""
}

func (m *Manager) handshakeTimeout() time.Duration {
	if rt := m.currentRT(); rt != nil {
		return time.Duration(rt.limits.HandshakeTimeoutMs) * time.Millisecond
	}
	return time.Duration(DefaultHandshakeTimeoutMs) * time.Millisecond
}

// dialTimeout is the total budget for one peer connection attempt: the QUIC
// dial timeout plus a full WebSocket/TLS handshake timeout for the fallback.
func (m *Manager) dialTimeout() time.Duration {
	return m.quicDialTimeout() + m.handshakeTimeout()
}

// Addrs returns the actual bound UDP (QUIC) and WebSocket listen addresses.
func (m *Manager) Addrs() (udp, ws string) {
	m.mu.RLock()
	defer m.mu.RUnlock()
	if m.quicPacketConn != nil {
		udp = m.quicPacketConn.LocalAddr().String()
	}
	if m.wsListener != nil {
		ws = m.wsListener.Addr().String()
	}
	return udp, ws
}

// udpListenNetwork chooses the UDP network and bind address for the QUIC
// listener. An empty host means the IPv4 wildcard (0.0.0.0) on udp4, so IPv4
// peers always work and the listener never ends up on the IPv6 wildcard
// ([::]) where sends to IPv4 peers can fail with "network is unreachable".
func udpListenNetwork(addr string) (network, bind string) {
	host, port, err := net.SplitHostPort(addr)
	if err != nil {
		return "udp4", addr
	}
	if host == "" {
		return "udp4", net.JoinHostPort("0.0.0.0", port)
	}
	if ip := net.ParseIP(host); ip != nil {
		if ip.To4() != nil && !strings.Contains(host, ":") {
			return "udp4", addr
		}
		return "udp6", addr
	}
	return "udp4", addr
}

// InvalidatePeerConnection detaches and closes the current connection to
// peerID (if any), stops its idle/retry timers and leaves the peer idle (or
// connecting if a dial is already in progress) so the next OpenStream dials a
// fresh connection. It is used when a transport-level failure indicates that
// the cached connection is stale, for example after the peer restarted or a
// response-header timeout. Dialing state is intentionally preserved so
// concurrent waiters on an in-flight dial keep working.
func (m *Manager) InvalidatePeerConnection(peerID string) {
	p := m.peerByID(peerID)
	if p == nil {
		return
	}
	p.mu.Lock()
	conn := p.conn
	p.conn = nil
	if !p.closed {
		if p.dialing {
			p.state = "connecting"
		} else {
			p.state = "idle"
		}
	}
	p.stopTimersLocked()
	p.mu.Unlock()
	if conn != nil {
		conn.close()
	}
}

// Configure validates cfg and applies it to the manager. It is idempotent and
// only rebinds listeners whose listen address changed; existing peer objects
// and connections are preserved across reloads.
func (m *Manager) Configure(cfg *Config) error {
	rt, err := buildRuntime(cfg, time.Now())
	if err != nil {
		return err
	}

	m.mu.Lock()
	if m.closed {
		m.mu.Unlock()
		return errors.New("impila: dataplane manager is closed")
	}

	udpChanged := m.quicListener == nil || m.udpBind != rt.udpListen
	wsChanged := m.wsListener == nil || m.wsBind != rt.wsListen

	var newQL *quic.Listener
	var newPC net.PacketConn
	if udpChanged {
		udpNetwork, udpBind := udpListenNetwork(rt.udpListen)
		pc, err := net.ListenPacket(udpNetwork, udpBind)
		if err != nil {
			m.mu.Unlock()
			return fmt.Errorf("binding QUIC listener on %s: %w", rt.udpListen, err)
		}
		ql, err := quic.Listen(pc, m.serverTLSConfig(rt.ownCert), quicConfig(rt.limits))
		if err != nil {
			_ = pc.Close()
			m.mu.Unlock()
			return fmt.Errorf("starting QUIC listener on %s: %w", rt.udpListen, err)
		}
		newPC, newQL = pc, ql
	}
	var newWS net.Listener
	if wsChanged {
		ln, err := net.Listen("tcp", rt.wsListen)
		if err != nil {
			if newQL != nil {
				_ = newQL.Close()
			}
			if newPC != nil {
				_ = newPC.Close()
			}
			m.mu.Unlock()
			return fmt.Errorf("binding WebSocket listener on %s: %w", rt.wsListen, err)
		}
		newWS = ln
	}

	// Publish the new configuration before accepting connections on new listeners.
	m.rt.Store(rt)

	if udpChanged {
		oldQL, oldPC := m.quicListener, m.quicPacketConn
		m.quicListener, m.quicPacketConn, m.udpBind = newQL, newPC, rt.udpListen
		if oldQL != nil || oldPC != nil {
			// Established QUIC connections are tied to the old UDP socket.
			// Close them cleanly (sending CONNECTION_CLOSE) so peers notice
			// immediately and reconnect on demand using the new address.
			var oldConns []*peerConn
			for _, p := range m.peers {
				p.mu.Lock()
				if p.conn != nil && p.conn.mode == "quic" {
					oldConns = append(oldConns, p.conn)
				}
				p.mu.Unlock()
			}
			for _, c := range oldConns {
				c.close()
			}
			if len(oldConns) > 0 {
				// Give the transport a moment to flush CONNECTION_CLOSE.
				time.Sleep(25 * time.Millisecond)
			}
			if oldQL != nil {
				_ = oldQL.Close()
			}
			if oldPC != nil {
				_ = oldPC.Close()
			}
		}
		m.acceptWG.Add(1)
		go func() {
			defer m.acceptWG.Done()
			m.acceptQUICLoop(newQL)
		}()
	}
	if wsChanged {
		srv := &http.Server{
			Handler:           http.HandlerFunc(m.handleWSUpgrade),
			ReadHeaderTimeout: 5 * time.Second,
			BaseContext:       func(net.Listener) context.Context { return m.ctx },
		}
		oldSrv := m.wsServer
		m.wsServer, m.wsListener, m.wsBind = srv, newWS, rt.wsListen
		if oldSrv != nil {
			go func() { _ = oldSrv.Close() }()
		}
		m.acceptWG.Add(1)
		go func() {
			defer m.acceptWG.Done()
			if err := srv.Serve(newWS); err != nil && !errors.Is(err, http.ErrServerClosed) && m.ctx.Err() == nil {
				m.logError("impila: websocket listener stopped: %v", err)
			}
		}()
	}

	// Preserve peer objects (and their connections) for peers that remain.
	newPeers := make(map[string]*peer, len(rt.peerOrder))
	var removed []*peer
	for _, id := range rt.peerOrder {
		if old, ok := m.peers[id]; ok {
			old.updateConfig(rt.peers[id])
			newPeers[id] = old
		} else {
			newPeers[id] = newPeer(m, rt.peers[id])
		}
	}
	for id, old := range m.peers {
		if _, ok := newPeers[id]; !ok {
			removed = append(removed, old)
		}
	}
	m.peers = newPeers
	m.peerOrder = rt.peerOrder
	m.ready = true
	m.mu.Unlock()

	for _, p := range removed {
		p.shutdown()
	}
	return nil
}

// Close shuts down listeners and all peer connections. It is intended for
// tests and process shutdown; the Caddy app never calls it on the singleton.
func (m *Manager) Close() error {
	m.mu.Lock()
	if m.closed {
		m.mu.Unlock()
		return nil
	}
	m.closed = true
	m.ready = false
	ql, pc := m.quicListener, m.quicPacketConn
	srv, ln := m.wsServer, m.wsListener
	m.quicListener, m.quicPacketConn, m.wsServer, m.wsListener = nil, nil, nil, nil
	peers := make([]*peer, 0, len(m.peers))
	for _, p := range m.peers {
		peers = append(peers, p)
	}
	m.cancel()
	m.mu.Unlock()

	if ql != nil {
		_ = ql.Close()
	}
	if pc != nil {
		_ = pc.Close()
	}
	if srv != nil {
		_ = srv.Close()
	} else if ln != nil {
		_ = ln.Close()
	}
	for _, p := range peers {
		p.shutdown()
	}
	m.acceptWG.Wait()

	m.localMu.Lock()
	for id, lt := range m.localTransports {
		lt.tr.CloseIdleConnections()
		delete(m.localTransports, id)
	}
	m.localMu.Unlock()
	return nil
}

func (m *Manager) acceptQUICLoop(l *quic.Listener) {
	for {
		conn, err := l.Accept(m.ctx)
		if err != nil {
			if errors.Is(err, quic.ErrServerClosed) || m.ctx.Err() != nil {
				return
			}
			m.logError("impila: accepting QUIC connection: %v", err)
			return
		}
		go m.handleIncomingQUIC(conn)
	}
}

// LocalTransport returns the shared HTTP transport used for the local dial
// token (impila/local:<replica>). Connections are reused per route.
func (m *Manager) LocalTransport(routeID string) (*http.Transport, error) {
	rt := m.currentRT()
	if rt == nil {
		return nil, ErrNotConfigured
	}
	route, ok := rt.routes[routeID]
	if !ok {
		return nil, fmt.Errorf("%w: %s", ErrUnknownRoute, routeID)
	}
	m.localMu.Lock()
	defer m.localMu.Unlock()
	if lt, ok := m.localTransports[routeID]; ok {
		if lt.listen == route.listen {
			return lt.tr, nil
		}
		lt.tr.CloseIdleConnections()
	}
	tr := newLocalTransport(route.listen, time.Duration(rt.limits.HandshakeTimeoutMs)*time.Millisecond)
	m.localTransports[routeID] = &localTransport{listen: route.listen, tr: tr}
	return tr, nil
}

func newLocalTransport(listen string, dialTimeout time.Duration) *http.Transport {
	dialer := &net.Dialer{Timeout: dialTimeout, KeepAlive: 30 * time.Second}
	return &http.Transport{
		Proxy: nil,
		DialContext: func(ctx context.Context, network, addr string) (net.Conn, error) {
			// The dial info token is not a real address: always dial the
			// configured local route listener.
			return dialer.DialContext(ctx, "tcp", listen)
		},
		ForceAttemptHTTP2:     false,
		MaxIdleConns:          100,
		MaxIdleConnsPerHost:   64,
		IdleConnTimeout:       90 * time.Second,
		ExpectContinueTimeout: time.Second,
	}
}
