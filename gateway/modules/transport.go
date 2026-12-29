package modules

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"strconv"
	"sync"

	"github.com/caddyserver/caddy/v2"
	"github.com/caddyserver/caddy/v2/modules/caddyhttp/reverseproxy"

	"impila.local/gateway/internal/dataplane"
)

func init() {
	caddy.RegisterModule(peerTransport{})
}

// peerTransport is the reverse_proxy transport for Impila dial tokens.
//
// Local tokens ("impila/local:<replica>") reuse a shared HTTP transport to the
// local route listener. Remote tokens ("impila/<peerNodeId>:<replica>") open
// one data plane stream per request with the route id in the open header.
type peerTransport struct {
	Route string `json:"route,omitempty"`

	app *App
}

// CaddyModule returns the module information for the impila_peer transport.
func (peerTransport) CaddyModule() caddy.ModuleInfo {
	return caddy.ModuleInfo{
		ID:  "http.reverse_proxy.transport.impila_peer",
		New: func() caddy.Module { return new(peerTransport) },
	}
}

// Provision validates the handler config and resolves the impila app.
func (t *peerTransport) Provision(ctx caddy.Context) error {
	if t.Route == "" {
		return errors.New("impila_peer: route is required")
	}
	appAny, err := ctx.AppIfConfigured("impila")
	if err != nil {
		return fmt.Errorf("impila_peer: the impila app is required: %w", err)
	}
	app, ok := appAny.(*App)
	if !ok {
		return errors.New("impila_peer: impila app has unexpected type")
	}
	t.app = app
	return nil
}

// RoundTrip implements http.RoundTripper. The upstream address always comes
// from reverseproxy.GetDialInfo, never from req.URL.Host.
func (t *peerTransport) RoundTrip(req *http.Request) (*http.Response, error) {
	if req == nil {
		return nil, errors.New("impila_peer: nil request")
	}
	di, ok := reverseproxy.GetDialInfo(req.Context())
	if !ok {
		return nil, errors.New("impila_peer: missing reverse_proxy dial info in request context")
	}
	if di.Network != "impila" {
		return nil, fmt.Errorf("impila_peer: unsupported dial network %q", di.Network)
	}
	if err := validateReplica(di.Port); err != nil {
		return nil, fmt.Errorf("impila_peer: %w", err)
	}
	m, err := t.app.Manager()
	if err != nil {
		return nil, fmt.Errorf("impila_peer: %w", err)
	}
	if di.Host == "local" {
		return t.roundTripLocal(req, m)
	}
	return t.roundTripPeer(req, m, di.Host)
}

func validateReplica(port string) error {
	if port == "" {
		return errors.New("missing replica in dial token")
	}
	n, err := strconv.Atoi(port)
	if err != nil || n < 0 {
		return fmt.Errorf("invalid replica %q in dial token", port)
	}
	return nil
}

func prepareOutRequest(req *http.Request) *http.Request {
	out := req.Clone(req.Context())
	// The peer stream or local listener always speaks plain HTTP/1.1.
	out.URL.Scheme = "http"
	if out.URL.Host == "" {
		out.URL.Host = "impila"
	}
	return out
}

func (t *peerTransport) roundTripLocal(req *http.Request, m *dataplane.Manager) (*http.Response, error) {
	tr, err := m.LocalTransport(t.Route)
	if err != nil {
		return nil, fmt.Errorf("impila_peer: local route %q: %w", t.Route, err)
	}
	resp, err := tr.RoundTrip(prepareOutRequest(req))
	if err != nil {
		return nil, fmt.Errorf("impila_peer: local route %q: %w", t.Route, err)
	}
	return resp, nil
}

func (t *peerTransport) roundTripPeer(req *http.Request, m *dataplane.Manager, peerID string) (*http.Response, error) {
	var mu sync.Mutex
	var stream net.Conn
	opened := false

	tr := &http.Transport{
		Proxy: nil,
		DialContext: func(ctx context.Context, network, addr string) (net.Conn, error) {
			mu.Lock()
			defer mu.Unlock()
			if opened {
				return nil, errors.New("impila_peer: a stream was already opened for this request")
			}
			opened = true
			c, err := m.OpenStream(ctx, peerID, t.Route)
			if err != nil {
				return nil, err
			}
			stream = c
			return c, nil
		},
		DisableKeepAlives: true,
		ForceAttemptHTTP2: false,
		MaxConnsPerHost:   1,
	}

	resp, err := tr.RoundTrip(prepareOutRequest(req))
	if err != nil {
		tr.CloseIdleConnections()
		mu.Lock()
		c := stream
		mu.Unlock()
		if c != nil {
			_ = c.Close()
			// The stream was opened and then failed (for example a
			// response-header timeout or a stale connection after the peer
			// restarted): drop the cached connection so the next request
			// dials a fresh one.
			m.InvalidatePeerConnection(peerID)
		}
		return nil, fmt.Errorf("impila_peer: peer %s route %q: %w", peerID, t.Route, err)
	}

	mu.Lock()
	c := stream
	mu.Unlock()
	if c != nil {
		resp.Body = &releaseBody{ReadCloser: resp.Body, conn: c}
	}
	return resp, nil
}

// releaseBody closes the underlying stream when the response body is closed,
// and keeps io.ReadWriteCloser available for 101 Switching Protocols
// responses (Caddy reverse_proxy checks for that on upgrades).
type releaseBody struct {
	io.ReadCloser
	conn net.Conn
	once sync.Once
}

func (b *releaseBody) Write(p []byte) (int, error) {
	if w, ok := b.ReadCloser.(io.Writer); ok {
		return w.Write(p)
	}
	return 0, errors.New("impila_peer: response body is not writable")
}

func (b *releaseBody) Close() error {
	err := b.ReadCloser.Close()
	b.once.Do(func() { _ = b.conn.Close() })
	return err
}

// Interface guards
var (
	_ caddy.Module      = (*peerTransport)(nil)
	_ caddy.Provisioner = (*peerTransport)(nil)
	_ http.RoundTripper = (*peerTransport)(nil)
)
