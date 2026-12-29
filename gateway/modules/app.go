// Package modules registers the Impila Caddy modules: the "impila" app, the
// admin.api.impila status endpoint and the impila_peer reverse proxy transport.
package modules

import (
	"fmt"
	"sync"

	"github.com/caddyserver/caddy/v2"
	"go.uber.org/zap"

	"impila.local/gateway/internal/credential"
	"impila.local/gateway/internal/dataplane"
)

func init() {
	caddy.RegisterModule(&App{})
}

// App is the apps.impila Caddy app. Provision validates the configuration
// only; Start applies it to the process-wide data plane singleton.
type App struct {
	SchemaVersion int                     `json:"schema_version"`
	NodeID        string                  `json:"node_id"`
	Credential    credential.Credential   `json:"credential"`
	Keys          dataplane.Keys          `json:"keys"`
	Data          dataplane.DataConfig    `json:"data"`
	Peers         []dataplane.PeerConfig  `json:"peers,omitempty"`
	Routes        []dataplane.RouteConfig `json:"routes,omitempty"`
	Limits        *dataplane.Limits       `json:"limits,omitempty"`

	ctx caddy.Context
	log *zap.Logger

	mu      sync.Mutex
	cfg     *dataplane.Config
	applied bool
	ready   bool
}

// CaddyModule returns the module information for the impila app.
func (*App) CaddyModule() caddy.ModuleInfo {
	return caddy.ModuleInfo{
		ID:  "impila",
		New: func() caddy.Module { return new(App) },
	}
}

// Provision validates the config and stores it. It performs no network I/O.
func (a *App) Provision(ctx caddy.Context) error {
	a.ctx = ctx
	a.log = ctx.Logger(a)
	cfg := a.config()
	if err := dataplane.ValidateConfig(cfg); err != nil {
		return fmt.Errorf("apps.impila: %w", err)
	}
	a.mu.Lock()
	a.cfg = cfg
	a.mu.Unlock()
	return nil
}

func (a *App) config() *dataplane.Config {
	return &dataplane.Config{
		SchemaVersion: a.SchemaVersion,
		NodeID:        a.NodeID,
		Credential:    a.Credential,
		Keys:          a.Keys,
		Data:          a.Data,
		Peers:         a.Peers,
		Routes:        a.Routes,
		Limits:        a.Limits,
	}
}

// Start applies the configuration to the shared data plane manager. It is
// idempotent and rebinds listeners only if their addresses changed.
func (a *App) Start() error {
	if _, err := a.manager(); err != nil {
		return err
	}
	a.mu.Lock()
	a.ready = true
	a.mu.Unlock()
	return nil
}

// Stop marks this app instance not ready. It intentionally does NOT close the
// shared data plane manager: old in-flight requests and the overlapping new
// app (during a reload) still use it.
func (a *App) Stop() error {
	a.mu.Lock()
	a.ready = false
	a.mu.Unlock()
	return nil
}

// Manager returns the shared data plane manager, applying this app's
// configuration on first use (if Start has not been called yet).
func (a *App) Manager() (*dataplane.Manager, error) {
	return a.manager()
}

func (a *App) manager() (*dataplane.Manager, error) {
	a.mu.Lock()
	defer a.mu.Unlock()
	if a.cfg == nil {
		return nil, fmt.Errorf("impila app is not provisioned")
	}
	m := dataplane.Shared()
	if a.log != nil {
		m.SetLogger(zapLogger{s: a.log.Sugar()})
	}
	if !a.applied {
		if err := m.Configure(a.cfg); err != nil {
			return nil, err
		}
		a.applied = true
	}
	return m, nil
}

// Ready reports whether the app has been started successfully.
func (a *App) Ready() bool {
	a.mu.Lock()
	defer a.mu.Unlock()
	return a.ready && a.applied
}

// Status returns the data plane status snapshot.
func (a *App) Status() *dataplane.Status {
	st := dataplane.Shared().Status()
	st.Ready = a.Ready()
	return st
}

type zapLogger struct {
	s *zap.SugaredLogger
}

func (z zapLogger) Debugf(format string, args ...any) { z.s.Debugf(format, args...) }
func (z zapLogger) Errorf(format string, args ...any) { z.s.Errorf(format, args...) }

// Interface guards
var (
	_ caddy.Module      = (*App)(nil)
	_ caddy.Provisioner = (*App)(nil)
	_ caddy.App         = (*App)(nil)
)
