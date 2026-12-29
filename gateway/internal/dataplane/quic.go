package dataplane

import (
	"context"
	"fmt"
	"net"
	"time"

	"github.com/quic-go/quic-go"
)

func quicConfig(limits Limits) *quic.Config {
	maxIncoming := int64(limits.MaxStreamsPerPeer) + 16
	if maxIncoming < 1 {
		maxIncoming = 1
	}
	return &quic.Config{
		HandshakeIdleTimeout:  time.Duration(limits.HandshakeTimeoutMs) * time.Millisecond,
		MaxIdleTimeout:        time.Duration(limits.ConnectionIdleMs)*time.Millisecond + 30*time.Second,
		KeepAlivePeriod:       10 * time.Second,
		MaxIncomingStreams:    maxIncoming,
		MaxIncomingUniStreams: -1,
	}
}

// quicStream adapts a quic.Stream to dataStream. Close closes the send side
// and resets the receive side (full close), while CloseWrite only half-closes.
type quicStream struct {
	s      *quic.Stream
	local  net.Addr
	remote net.Addr
}

func (q *quicStream) Read(p []byte) (int, error)         { return q.s.Read(p) }
func (q *quicStream) Write(p []byte) (int, error)        { return q.s.Write(p) }
func (q *quicStream) LocalAddr() net.Addr                { return q.local }
func (q *quicStream) RemoteAddr() net.Addr               { return q.remote }
func (q *quicStream) SetDeadline(t time.Time) error      { return q.s.SetDeadline(t) }
func (q *quicStream) SetReadDeadline(t time.Time) error  { return q.s.SetReadDeadline(t) }
func (q *quicStream) SetWriteDeadline(t time.Time) error { return q.s.SetWriteDeadline(t) }

func (q *quicStream) CloseWrite() error { return q.s.Close() }

func (q *quicStream) Close() error {
	_ = q.s.Close()
	q.s.CancelRead(0)
	return nil
}

func newQUICPeerConn(m *Manager, peerID, dialerID string, conn *quic.Conn) *peerConn {
	wrap := func(st *quic.Stream) dataStream {
		return &quicStream{s: st, local: conn.LocalAddr(), remote: conn.RemoteAddr()}
	}
	open := func(ctx context.Context) (dataStream, error) {
		st, err := conn.OpenStreamSync(ctx)
		if err != nil {
			return nil, err
		}
		return wrap(st), nil
	}
	accept := func(ctx context.Context) (dataStream, error) {
		st, err := conn.AcceptStream(ctx)
		if err != nil {
			return nil, err
		}
		return wrap(st), nil
	}
	closeFn := func() error { return conn.CloseWithError(0, "closed") }
	return newPeerConn(m, peerID, dialerID, "quic", conn.Context().Done(), open, accept, closeFn)
}

// dialQUIC opens a mutually authenticated QUIC connection to cfg.
func (m *Manager) dialQUIC(ctx context.Context, cfg *peerConfig) (*peerConn, error) {
	rt := m.currentRT()
	if rt == nil {
		return nil, ErrNotConfigured
	}
	tlsConf := clientTLSConfig(rt.ownCert, cfg.nodeID, cfg.identityKey)
	qctx, cancel := context.WithTimeout(ctx, m.quicDialTimeout())
	defer cancel()
	conn, err := quic.DialAddr(qctx, cfg.udpAddr, tlsConf, quicConfig(rt.limits))
	if err != nil {
		return nil, fmt.Errorf("QUIC dial %s: %w", cfg.udpAddr, err)
	}
	peerID, err := peerIDFromTLSState(conn.ConnectionState().TLS)
	if err != nil {
		_ = conn.CloseWithError(0, "invalid peer identity")
		return nil, err
	}
	if peerID != cfg.nodeID {
		_ = conn.CloseWithError(0, "unexpected peer")
		return nil, fmt.Errorf("QUIC peer identity %q does not match expected %q", peerID, cfg.nodeID)
	}
	return newQUICPeerConn(m, cfg.nodeID, rt.nodeID, conn), nil
}

func (m *Manager) handleIncomingQUIC(conn *quic.Conn) {
	rt := m.currentRT()
	if rt == nil {
		_ = conn.CloseWithError(0, "not configured")
		return
	}
	peerID, err := peerIDFromTLSState(conn.ConnectionState().TLS)
	if err != nil {
		_ = conn.CloseWithError(0, "invalid identity")
		return
	}
	p := m.peerByID(peerID)
	if p == nil {
		_ = conn.CloseWithError(0, "unknown peer")
		return
	}
	// The remote peer is the QUIC client, so it dialled this connection.
	pc := newQUICPeerConn(m, peerID, peerID, conn)
	p.installIncoming(pc)
}
