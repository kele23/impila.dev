package dataplane

import (
	"context"
	"crypto/tls"
	"fmt"
	"io"
	"net"
	"net/http"
	"sync"
	"time"

	"github.com/gorilla/websocket"
	"github.com/xtaci/smux"
)

func smuxConfig() *smux.Config {
	cfg := smux.DefaultConfig()
	cfg.KeepAliveInterval = 10 * time.Second
	cfg.KeepAliveTimeout = 30 * time.Second
	return cfg
}

func newWSPeerConn(m *Manager, peerID, dialerID string, sess *smux.Session) *peerConn {
	open := func(ctx context.Context) (dataStream, error) {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		st, err := sess.OpenStream()
		if err != nil {
			return nil, err
		}
		return st, nil
	}
	accept := func(ctx context.Context) (dataStream, error) {
		st, err := sess.AcceptStream()
		if err != nil {
			return nil, err
		}
		return st, nil
	}
	closeFn := func() error { return sess.Close() }
	return newPeerConn(m, peerID, dialerID, "ws", sess.CloseChan(), open, accept, closeFn)
}

// dialWS connects the WebSocket fallback: WebSocket upgrade, TLS with the same
// Ed25519 certificates, then smux (client side).
func (m *Manager) dialWS(ctx context.Context, cfg *peerConfig) (*peerConn, error) {
	rt := m.currentRT()
	if rt == nil {
		return nil, ErrNotConfigured
	}
	timeout := time.Duration(rt.limits.HandshakeTimeoutMs) * time.Millisecond
	dctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	dialer := &websocket.Dialer{
		HandshakeTimeout: timeout,
		Proxy:            nil,
	}
	ws, resp, err := dialer.DialContext(dctx, cfg.wsURL, nil)
	if err != nil {
		if resp != nil && resp.Body != nil {
			_ = resp.Body.Close()
		}
		return nil, fmt.Errorf("WebSocket dial %s: %w", cfg.wsURL, err)
	}
	wc := newWSConn(ws)
	tlsConn := tls.Client(wc, clientTLSConfig(rt.ownCert, cfg.nodeID, cfg.identityKey))
	if err := tlsConn.HandshakeContext(dctx); err != nil {
		_ = wc.Close()
		return nil, fmt.Errorf("TLS-over-WebSocket handshake with %s: %w", cfg.nodeID, err)
	}
	peerID, err := peerIDFromTLSState(tlsConn.ConnectionState())
	if err != nil {
		_ = wc.Close()
		return nil, err
	}
	if peerID != cfg.nodeID {
		_ = wc.Close()
		return nil, fmt.Errorf("WebSocket peer identity %q does not match expected %q", peerID, cfg.nodeID)
	}
	sess, err := smux.Client(tlsConn, smuxConfig())
	if err != nil {
		_ = wc.Close()
		return nil, fmt.Errorf("smux client: %w", err)
	}
	return newWSPeerConn(m, cfg.nodeID, rt.nodeID, sess), nil
}

// handleWSUpgrade accepts incoming WebSocket fallback connections on
// /peer-data. The remote peer is the WebSocket client, so it dialled this
// connection.
func (m *Manager) handleWSUpgrade(w http.ResponseWriter, r *http.Request) {
	if r.URL.Path != wsPath {
		http.NotFound(w, r)
		return
	}
	rt := m.currentRT()
	if rt == nil {
		http.Error(w, "impila gateway not configured", http.StatusServiceUnavailable)
		return
	}
	timeout := time.Duration(rt.limits.HandshakeTimeoutMs) * time.Millisecond
	up := websocket.Upgrader{
		HandshakeTimeout: timeout,
		CheckOrigin:      func(*http.Request) bool { return true },
	}
	ws, err := up.Upgrade(w, r, nil)
	if err != nil {
		return
	}
	wc := newWSConn(ws)
	tlsConn := tls.Server(wc, m.serverTLSConfig(rt.ownCert))
	hctx, cancel := context.WithTimeout(r.Context(), timeout)
	err = tlsConn.HandshakeContext(hctx)
	cancel()
	if err != nil {
		_ = wc.Close()
		return
	}
	peerID, err := peerIDFromTLSState(tlsConn.ConnectionState())
	if err != nil {
		_ = wc.Close()
		return
	}
	p := m.peerByID(peerID)
	if p == nil {
		_ = wc.Close()
		return
	}
	sess, err := smux.Server(tlsConn, smuxConfig())
	if err != nil {
		_ = wc.Close()
		return
	}
	pc := newWSPeerConn(m, peerID, peerID, sess)
	p.installIncoming(pc)
}

// wsConn adapts a gorilla/websocket connection to net.Conn so TLS can run
// over the WebSocket binary message stream.
type wsConn struct {
	ws *websocket.Conn

	readMu sync.Mutex
	reader io.Reader

	writeMu sync.Mutex
}

func newWSConn(ws *websocket.Conn) *wsConn {
	return &wsConn{ws: ws}
}

func (c *wsConn) Read(p []byte) (int, error) {
	c.readMu.Lock()
	defer c.readMu.Unlock()
	for {
		if c.reader == nil {
			_, r, err := c.ws.NextReader()
			if err != nil {
				return 0, err
			}
			c.reader = r
		}
		n, err := c.reader.Read(p)
		if err == io.EOF {
			c.reader = nil
			if n > 0 {
				return n, nil
			}
			continue
		}
		return n, err
	}
}

func (c *wsConn) Write(p []byte) (int, error) {
	c.writeMu.Lock()
	defer c.writeMu.Unlock()
	w, err := c.ws.NextWriter(websocket.BinaryMessage)
	if err != nil {
		return 0, err
	}
	n, err := w.Write(p)
	if err != nil {
		_ = w.Close()
		return n, err
	}
	if err := w.Close(); err != nil {
		return n, err
	}
	return n, nil
}

func (c *wsConn) Close() error         { return c.ws.Close() }
func (c *wsConn) LocalAddr() net.Addr  { return c.ws.LocalAddr() }
func (c *wsConn) RemoteAddr() net.Addr { return c.ws.RemoteAddr() }

func (c *wsConn) SetDeadline(t time.Time) error {
	if err := c.ws.SetReadDeadline(t); err != nil {
		return err
	}
	return c.ws.SetWriteDeadline(t)
}

func (c *wsConn) SetReadDeadline(t time.Time) error  { return c.ws.SetReadDeadline(t) }
func (c *wsConn) SetWriteDeadline(t time.Time) error { return c.ws.SetWriteDeadline(t) }
