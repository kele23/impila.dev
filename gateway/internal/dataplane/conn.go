package dataplane

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"sync"
	"time"
	"unicode/utf8"

	"impila.local/gateway/internal/protocol"
)

var (
	// ErrNotConfigured is returned before a successful Configure.
	ErrNotConfigured = errors.New("impila: dataplane is not configured")
	// ErrUnknownPeer is returned for a peer that is not in the configuration.
	ErrUnknownPeer = errors.New("impila: unknown peer")
	// ErrUnknownRoute is returned for a route that is not configured locally.
	ErrUnknownRoute = errors.New("impila: unknown route")
	// ErrStreamLimit is returned when a stream limit is reached.
	ErrStreamLimit = errors.New("impila: stream limit reached")
)

// dataStream is a bidirectional multiplexed stream with half-close support.
type dataStream interface {
	net.Conn
	CloseWrite() error
}

// peerConn is one active connection to a peer (QUIC or WebSocket/smux).
type peerConn struct {
	m        *Manager
	peerID   string
	dialerID string
	mode     string

	ctx    context.Context
	cancel context.CancelFunc

	openStreamFn   func(context.Context) (dataStream, error)
	acceptStreamFn func(context.Context) (dataStream, error)
	closeFn        func() error

	closeOnce  sync.Once
	acceptOnce sync.Once
}

func newPeerConn(m *Manager, peerID, dialerID, mode string, done <-chan struct{},
	open, accept func(context.Context) (dataStream, error), closeFn func() error) *peerConn {
	ctx, cancel := context.WithCancel(m.ctx)
	pc := &peerConn{
		m:              m,
		peerID:         peerID,
		dialerID:       dialerID,
		mode:           mode,
		ctx:            ctx,
		cancel:         cancel,
		openStreamFn:   open,
		acceptStreamFn: accept,
		closeFn:        closeFn,
	}
	go func() {
		select {
		case <-done:
		case <-ctx.Done():
		}
		pc.close()
		m.onConnClosed(pc)
	}()
	return pc
}

func (pc *peerConn) close() {
	pc.closeOnce.Do(func() {
		pc.cancel()
		if pc.closeFn != nil {
			_ = pc.closeFn()
		}
	})
}

func (pc *peerConn) openStream(ctx context.Context) (dataStream, error) {
	return pc.openStreamFn(ctx)
}

func (pc *peerConn) acceptStream(ctx context.Context) (dataStream, error) {
	return pc.acceptStreamFn(ctx)
}

// peer tracks the connection state and limits for one configured peer.
type peer struct {
	m      *Manager
	nodeID string

	mu              sync.Mutex
	cfg             *peerConfig
	conn            *peerConn
	mode            string
	state           string
	lastError       string
	activeStreams   int
	dialing         bool
	dialDone        chan struct{}
	probing         bool
	idleTimer       *time.Timer
	quicRetryTimer  *time.Timer
	lastQuicAttempt time.Time
	closed          bool
}

func newPeer(m *Manager, cfg *peerConfig) *peer {
	return &peer{m: m, nodeID: cfg.nodeID, cfg: cfg, state: "idle"}
}

func (p *peer) updateConfig(cfg *peerConfig) {
	p.mu.Lock()
	old := p.cfg
	changed := old == nil || old.nodeID != cfg.nodeID || !old.identityKey.Equal(cfg.identityKey) || old.cred != cfg.cred
	p.cfg = cfg
	var toClose *peerConn
	if changed && p.conn != nil {
		toClose = p.conn
		p.conn = nil
		p.state = "idle"
		p.stopTimersLocked()
	}
	p.mu.Unlock()
	if toClose != nil {
		go toClose.close()
	}
}

func (p *peer) shutdown() {
	p.mu.Lock()
	p.closed = true
	p.stopTimersLocked()
	conn := p.conn
	p.conn = nil
	p.state = "idle"
	p.mu.Unlock()
	if conn != nil {
		conn.close()
	}
}

func (p *peer) stopTimersLocked() {
	if p.idleTimer != nil {
		p.idleTimer.Stop()
		p.idleTimer = nil
	}
	if p.quicRetryTimer != nil {
		p.quicRetryTimer.Stop()
		p.quicRetryTimer = nil
	}
}

func (p *peer) scheduleIdleLocked() {
	if p.conn == nil || p.activeStreams > 0 || p.closed {
		return
	}
	rt := p.m.currentRT()
	if rt == nil {
		return
	}
	if p.idleTimer == nil {
		idle := time.Duration(rt.limits.ConnectionIdleMs) * time.Millisecond
		p.idleTimer = time.AfterFunc(idle, p.onIdleTimer)
	}
	p.scheduleQuicRetryLocked(rt)
}

// scheduleQuicRetryLocked schedules a QUIC probe while idle on WebSocket if
// this node is allowed to win the duplicate connection rule with its dial.
func (p *peer) scheduleQuicRetryLocked(rt *runtimeConfig) {
	if p.conn == nil || p.conn.mode != "ws" || p.activeStreams > 0 || p.quicRetryTimer != nil || p.closed {
		return
	}
	if rt == nil || rt.nodeID > p.conn.dialerID {
		return
	}
	p.quicRetryTimer = time.AfterFunc(p.m.quicRetryInterval(), p.onQuicRetry)
}

func (p *peer) onIdleTimer() {
	p.mu.Lock()
	p.idleTimer = nil
	if p.conn == nil || p.activeStreams > 0 {
		p.mu.Unlock()
		return
	}
	conn := p.conn
	p.conn = nil
	p.state = "idle"
	p.lastError = ""
	p.stopTimersLocked()
	p.mu.Unlock()
	conn.close()
}

func (p *peer) onQuicRetry() {
	p.mu.Lock()
	p.quicRetryTimer = nil
	if p.conn == nil || p.conn.mode != "ws" || p.activeStreams > 0 || p.probing || p.closed {
		p.mu.Unlock()
		return
	}
	rt := p.m.currentRT()
	if rt == nil || rt.nodeID > p.conn.dialerID {
		p.mu.Unlock()
		return
	}
	p.probing = true
	cfg := *p.cfg
	p.mu.Unlock()

	conn, err := p.m.dialQUIC(context.Background(), &cfg)

	p.mu.Lock()
	p.probing = false
	p.lastQuicAttempt = time.Now()
	if err != nil {
		p.scheduleQuicRetryLocked(p.m.currentRT())
		p.mu.Unlock()
		return
	}
	winner := p.installLocked(conn)
	if winner != conn {
		p.scheduleQuicRetryLocked(p.m.currentRT())
		p.mu.Unlock()
		go conn.close()
		return
	}
	p.mu.Unlock()
	p.startAccept(conn)
}

func (p *peer) tryAcquire() bool {
	maxPeer := DefaultMaxStreamsPerPeer
	if rt := p.m.currentRT(); rt != nil {
		maxPeer = rt.limits.MaxStreamsPerPeer
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.closed || p.activeStreams >= maxPeer {
		return false
	}
	p.activeStreams++
	if p.idleTimer != nil {
		p.idleTimer.Stop()
		p.idleTimer = nil
	}
	if p.quicRetryTimer != nil {
		p.quicRetryTimer.Stop()
		p.quicRetryTimer = nil
	}
	return true
}

func (p *peer) releasePeer() {
	p.mu.Lock()
	if p.activeStreams > 0 {
		p.activeStreams--
	}
	if p.activeStreams == 0 {
		p.scheduleIdleLocked()
	}
	p.mu.Unlock()
}

func (p *peer) release(routeID string) {
	p.mu.Lock()
	if p.activeStreams > 0 {
		p.activeStreams--
	}
	if p.activeStreams == 0 {
		p.scheduleIdleLocked()
	}
	p.mu.Unlock()
	if routeID != "" {
		p.m.releaseRoute(routeID)
	}
}

func (p *peer) status() PeerStatus {
	p.mu.Lock()
	defer p.mu.Unlock()
	ps := PeerStatus{
		NodeID:        p.nodeID,
		State:         p.state,
		ActiveStreams: p.activeStreams,
	}
	if p.mode != "" {
		mode := p.mode
		ps.Mode = &mode
	}
	if p.lastError != "" {
		e := p.lastError
		ps.LastError = &e
	}
	return ps
}

// installLocked installs pc according to the duplicate connection rule and
// returns the winning connection. The caller holds p.mu.
//
// Duplicate rule: prefer the connection dialled by the lexicographically
// smaller node id. When both connections were dialled by the same node,
// prefer QUIC over WebSocket; if the mode is the same as well, the newest
// connection wins so a peer that restarted and re-dialled recovers from a
// stale connection instead of having its incoming connection rejected.
func (p *peer) installLocked(pc *peerConn) *peerConn {
	if p.conn == nil {
		p.conn = pc
		p.state = "connected"
		p.lastError = ""
		p.mode = pc.mode
		p.stopTimersLocked()
		p.scheduleIdleLocked()
		return pc
	}
	cur := p.conn
	// Prefer the connection dialled by the lexicographically smaller node id.
	// When the same node dialled both (for example a QUIC retry while on the
	// WebSocket fallback), prefer QUIC over WebSocket. If both the dialer and
	// the mode are the same, the newest connection replaces the existing one
	// (for example a restarted peer re-dialling over the same transport).
	replace := pc.dialerID < cur.dialerID ||
		(pc.dialerID == cur.dialerID && (pc.mode == cur.mode || (pc.mode == "quic" && cur.mode != "quic")))
	if replace {
		p.conn = pc
		p.state = "connected"
		p.lastError = ""
		p.mode = pc.mode
		p.stopTimersLocked()
		p.scheduleIdleLocked()
		go cur.close()
		return pc
	}
	go pc.close()
	return cur
}

func (p *peer) installIncoming(pc *peerConn) {
	p.mu.Lock()
	winner := p.installLocked(pc)
	p.mu.Unlock()
	if winner == pc {
		p.startAccept(pc)
	}
}

func (p *peer) startAccept(pc *peerConn) {
	pc.acceptOnce.Do(func() {
		go p.acceptLoop(pc)
	})
}

func (p *peer) acceptLoop(pc *peerConn) {
	for {
		st, err := pc.acceptStream(pc.ctx)
		if err != nil {
			pc.close()
			return
		}
		if !p.tryAcquire() {
			go rejectStream(st, http.StatusServiceUnavailable, "peer stream limit reached")
			continue
		}
		go p.m.handleIncomingStream(p, pc, st)
	}
}

func (p *peer) invalidateConn(conn *peerConn) {
	p.mu.Lock()
	if p.conn == conn {
		p.conn = nil
		if p.state == "connected" {
			p.state = "idle"
		}
		p.stopTimersLocked()
	}
	p.mu.Unlock()
	conn.close()
}

func (m *Manager) onConnClosed(pc *peerConn) {
	p := m.peerByID(pc.peerID)
	if p == nil {
		return
	}
	p.mu.Lock()
	if p.conn == pc {
		p.conn = nil
		if p.state == "connected" {
			p.state = "idle"
		}
		p.stopTimersLocked()
	}
	p.mu.Unlock()
}

func (p *peer) getConn(ctx context.Context) (*peerConn, error) {
	for {
		p.mu.Lock()
		if p.conn != nil {
			c := p.conn
			p.mu.Unlock()
			return c, nil
		}
		if p.closed {
			p.mu.Unlock()
			return nil, fmt.Errorf("impila: peer %s is shut down", p.nodeID)
		}
		if p.dialing {
			ch := p.dialDone
			p.mu.Unlock()
			select {
			case <-ch:
				continue
			case <-ctx.Done():
				return nil, ctx.Err()
			}
		}
		p.dialing = true
		p.state = "connecting"
		p.dialDone = make(chan struct{})
		ch := p.dialDone
		cfg := *p.cfg
		p.mu.Unlock()

		// Establish the peer connection in the background with its own timeout.
		// The QUIC attempt uses the dial timeout and the WebSocket fallback needs
		// the full handshake timeout afterwards; tying the dial to a caller
		// context (for example a 2s health-check request) would cancel the
		// fallback before it can run and leave UDP-blocked peers permanently
		// disconnected. Waiters still stop waiting when their own context ends.
		dialCtx, cancelDial := context.WithTimeout(p.m.ctx, p.m.dialTimeout())
		go func() {
			defer cancelDial()
			conn, err := p.dial(dialCtx, &cfg)
			p.mu.Lock()
			p.dialing = false
			close(ch)
			p.dialDone = nil
			if err != nil {
				p.lastError = err.Error()
				if p.conn == nil {
					p.state = "error"
				}
				p.mu.Unlock()
				return
			}
			winner := p.installLocked(conn)
			p.mu.Unlock()
			p.startAccept(winner)
		}()
		select {
		case <-ch:
			continue
		case <-ctx.Done():
			return nil, ctx.Err()
		}
	}
}

func (p *peer) dial(ctx context.Context, cfg *peerConfig) (*peerConn, error) {
	p.mu.Lock()
	mode := p.mode
	lastQuic := p.lastQuicAttempt
	p.mu.Unlock()
	retryInterval := p.m.quicRetryInterval()
	tryQuicFirst := mode != "ws" || lastQuic.IsZero() || time.Since(lastQuic) >= retryInterval

	var errs []error
	if tryQuicFirst {
		p.markQuicAttempt()
		if conn, err := p.m.dialQUIC(ctx, cfg); err == nil {
			return conn, nil
		} else {
			errs = append(errs, err)
		}
	}
	if conn, err := p.m.dialWS(ctx, cfg); err == nil {
		return conn, nil
	} else {
		errs = append(errs, err)
	}
	if !tryQuicFirst {
		// WebSocket failed; try QUIC once even though WS was remembered.
		p.markQuicAttempt()
		if conn, err := p.m.dialQUIC(ctx, cfg); err == nil {
			return conn, nil
		} else {
			errs = append(errs, err)
		}
	}
	return nil, fmt.Errorf("connecting to peer %s: %w", cfg.nodeID, errors.Join(errs...))
}

func (p *peer) markQuicAttempt() {
	p.mu.Lock()
	p.lastQuicAttempt = time.Now()
	p.mu.Unlock()
}

func (p *peer) openStream(ctx context.Context, routeID string) (dataStream, error) {
	header, err := protocol.EncodeOpenHeader(routeID)
	if err != nil {
		return nil, err
	}
	var lastErr error
	for attempt := 0; attempt < 2; attempt++ {
		conn, err := p.getConn(ctx)
		if err != nil {
			return nil, err
		}
		st, err := conn.openStream(ctx)
		if err != nil {
			lastErr = err
			p.invalidateConn(conn)
			if ctx.Err() != nil {
				return nil, ctx.Err()
			}
			continue
		}
		deadline := p.m.handshakeTimeout()
		_ = st.SetWriteDeadline(time.Now().Add(deadline))
		_, werr := st.Write(header)
		_ = st.SetWriteDeadline(time.Time{})
		if werr != nil {
			lastErr = werr
			_ = st.Close()
			p.invalidateConn(conn)
			if ctx.Err() != nil {
				return nil, ctx.Err()
			}
			continue
		}
		return st, nil
	}
	return nil, fmt.Errorf("opening stream to peer %s: %w", p.nodeID, lastErr)
}

// leasedStream releases the stream slot when the stream is closed.
type leasedStream struct {
	dataStream
	once    sync.Once
	release func()
	idle    time.Duration
}

func (l *leasedStream) Read(p []byte) (int, error) {
	if l.idle > 0 {
		_ = l.dataStream.SetReadDeadline(time.Now().Add(l.idle))
	}
	return l.dataStream.Read(p)
}

func (l *leasedStream) Write(p []byte) (int, error) {
	if l.idle > 0 {
		_ = l.dataStream.SetWriteDeadline(time.Now().Add(l.idle))
	}
	return l.dataStream.Write(p)
}

func (l *leasedStream) Close() error {
	err := l.dataStream.Close()
	l.once.Do(l.release)
	return err
}

// OpenStream opens a data stream to peerID carrying routeID in the open
// header, writes the header and returns the stream ready for raw HTTP/1.1
// bytes. Closing the returned conn releases the stream slot.
func (m *Manager) OpenStream(ctx context.Context, peerID, routeID string) (net.Conn, error) {
	if routeID == "" || len(routeID) > protocol.MaxRouteIDLen || !utf8.ValidString(routeID) {
		return nil, errors.New("impila: invalid route id")
	}
	if m.currentRT() == nil {
		return nil, ErrNotConfigured
	}
	p := m.peerByID(peerID)
	if p == nil {
		return nil, fmt.Errorf("%w: %s", ErrUnknownPeer, peerID)
	}
	if !p.tryAcquire() {
		return nil, fmt.Errorf("%w: peer %s", ErrStreamLimit, peerID)
	}
	if !m.acquireRoute(routeID) {
		p.releasePeer()
		return nil, fmt.Errorf("%w: route %s", ErrStreamLimit, routeID)
	}
	st, err := p.openStream(ctx, routeID)
	if err != nil {
		p.release(routeID)
		return nil, err
	}
	idle := time.Duration(m.currentRT().limits.ConnectionIdleMs) * time.Millisecond
	return &leasedStream{dataStream: st, release: func() { p.release(routeID) }, idle: idle}, nil
}

func (m *Manager) acquireRoute(routeID string) bool {
	rt := m.currentRT()
	if rt == nil {
		return false
	}
	maxRoute := rt.limits.MaxStreamsPerRoute
	m.streamMu.Lock()
	defer m.streamMu.Unlock()
	if m.routeStreams[routeID] >= maxRoute {
		return false
	}
	m.routeStreams[routeID]++
	return true
}

func (m *Manager) releaseRoute(routeID string) {
	m.streamMu.Lock()
	if n := m.routeStreams[routeID]; n <= 1 {
		delete(m.routeStreams, routeID)
	} else {
		m.routeStreams[routeID] = n - 1
	}
	m.streamMu.Unlock()
}

func (m *Manager) handleIncomingStream(p *peer, pc *peerConn, st dataStream) {
	rt := m.currentRT()
	if rt == nil {
		rejectStream(st, http.StatusServiceUnavailable, "gateway is not configured")
		p.releasePeer()
		return
	}
	hs := time.Duration(rt.limits.HandshakeTimeoutMs) * time.Millisecond
	_ = st.SetReadDeadline(time.Now().Add(hs))
	routeID, err := protocol.ReadOpenHeader(st)
	if err != nil {
		m.logDebug("impila: peer %s sent invalid stream header: %v", p.nodeID, err)
		_ = st.Close()
		p.releasePeer()
		return
	}
	_ = st.SetReadDeadline(time.Time{})

	route, ok := rt.routes[routeID]
	if !ok {
		rejectStream(st, http.StatusNotFound, "unknown route")
		p.releasePeer()
		return
	}
	if _, allowed := route.peers[p.nodeID]; !allowed {
		rejectStream(st, http.StatusForbidden, "peer is not allowed on route")
		p.releasePeer()
		return
	}
	if !m.acquireRoute(routeID) {
		rejectStream(st, http.StatusTooManyRequests, "route stream limit reached")
		p.releasePeer()
		return
	}
	defer p.release(routeID)

	dialer := net.Dialer{Timeout: hs}
	local, err := dialer.DialContext(m.ctx, "tcp", route.listen)
	if err != nil {
		rejectStream(st, http.StatusBadGateway, "local route unavailable")
		return
	}
	idle := time.Duration(rt.limits.ConnectionIdleMs) * time.Millisecond
	proxyStreams(local, st, idle)
}

func rejectStream(st dataStream, status int, message string) {
	body := message + "\n"
	resp := fmt.Sprintf("HTTP/1.1 %d %s\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Length: %d\r\nConnection: close\r\n\r\n%s",
		status, http.StatusText(status), len(body), body)
	_ = st.SetWriteDeadline(time.Now().Add(5 * time.Second))
	_, _ = io.WriteString(st, resp)
	_ = st.Close()
}

type deadlineReader interface {
	io.Reader
	SetReadDeadline(time.Time) error
}

type deadlineWriter interface {
	io.Writer
	SetWriteDeadline(time.Time) error
}

// copyWithIdle copies src to dst with bounded buffers and per-operation idle
// deadlines. It never buffers a whole body.
func copyWithIdle(dst deadlineWriter, src deadlineReader, idle time.Duration) error {
	buf := make([]byte, 32*1024)
	for {
		if idle > 0 {
			_ = src.SetReadDeadline(time.Now().Add(idle))
		}
		n, rerr := src.Read(buf)
		if n > 0 {
			if idle > 0 {
				_ = dst.SetWriteDeadline(time.Now().Add(idle))
			}
			written := 0
			for written < n {
				w, werr := dst.Write(buf[written:n])
				if w > 0 {
					written += w
				}
				if werr != nil {
					return werr
				}
				if w == 0 {
					return io.ErrShortWrite
				}
			}
		}
		if rerr != nil {
			if errors.Is(rerr, io.EOF) {
				return nil
			}
			return rerr
		}
	}
}

// proxyStreams pipes a local TCP connection and a peer stream bidirectionally
// with half-close propagation and bounded buffers.
func proxyStreams(local net.Conn, remote dataStream, idle time.Duration) {
	var abortOnce sync.Once
	abort := func() {
		abortOnce.Do(func() {
			_ = local.Close()
			_ = remote.Close()
		})
	}
	var wg sync.WaitGroup
	wg.Add(2)
	go func() {
		defer wg.Done()
		if err := copyWithIdle(remote, local, idle); err != nil {
			abort()
			return
		}
		_ = remote.CloseWrite()
	}()
	go func() {
		defer wg.Done()
		if err := copyWithIdle(local, remote, idle); err != nil {
			abort()
			return
		}
		if cw, ok := local.(interface{ CloseWrite() error }); ok {
			_ = cw.CloseWrite()
		} else {
			_ = local.Close()
		}
	}()
	wg.Wait()
	_ = local.Close()
	_ = remote.Close()
}
