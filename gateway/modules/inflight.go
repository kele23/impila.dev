package modules

import (
	"encoding/json"
	"errors"
	"net/http"
	"sort"
	"sync"

	"github.com/caddyserver/caddy/v2"
	"github.com/caddyserver/caddy/v2/modules/caddyhttp"
)

func init() {
	caddy.RegisterModule(inflightMiddleware{})
	caddy.RegisterModule(adminInflight{})
}

// routeInflight tracks the number of HTTP requests currently executing for each
// gateway route id. Counters are process-wide and keyed by route id so they
// survive Caddy config reloads (a request started before a retract keeps being
// counted until it finishes).
type routeInflightTracker struct {
	mu     sync.Mutex
	counts map[string]int
}

var routeInflight = &routeInflightTracker{counts: make(map[string]int)}

func (t *routeInflightTracker) begin(routeID string) {
	t.mu.Lock()
	t.counts[routeID]++
	t.mu.Unlock()
}

func (t *routeInflightTracker) end(routeID string) {
	t.mu.Lock()
	if t.counts[routeID] <= 1 {
		delete(t.counts, routeID)
	} else {
		t.counts[routeID]--
	}
	t.mu.Unlock()
}

type inflightRouteStatus struct {
	ID     string `json:"id"`
	Active int    `json:"active"`
}

type inflightStatus struct {
	Routes []inflightRouteStatus `json:"routes"`
	Active int                   `json:"active"`
}

func (t *routeInflightTracker) snapshot() inflightStatus {
	t.mu.Lock()
	defer t.mu.Unlock()
	out := inflightStatus{Routes: make([]inflightRouteStatus, 0, len(t.counts))}
	for id, active := range t.counts {
		if active <= 0 {
			continue
		}
		out.Routes = append(out.Routes, inflightRouteStatus{ID: id, Active: active})
		out.Active += active
	}
	sort.Slice(out.Routes, func(i, j int) bool { return out.Routes[i].ID < out.Routes[j].ID })
	return out
}

// inflightMiddleware counts active requests for one gateway route id. It is a
// pass-through middleware: it records entry/exit and delegates to the next
// handler without reading or buffering the request or response body.
type inflightMiddleware struct {
	RouteID string `json:"route_id,omitempty"`
}

// CaddyModule returns the module information for the impila_inflight handler.
func (inflightMiddleware) CaddyModule() caddy.ModuleInfo {
	return caddy.ModuleInfo{
		ID:  "http.handlers.impila_inflight",
		New: func() caddy.Module { return new(inflightMiddleware) },
	}
}

// Validate requires a route id so active requests can be attributed.
func (m *inflightMiddleware) Validate() error {
	if m.RouteID == "" {
		return errors.New("impila_inflight: route_id is required")
	}
	return nil
}

// ServeHTTP implements caddyhttp.MiddlewareHandler.
func (m inflightMiddleware) ServeHTTP(w http.ResponseWriter, r *http.Request, next caddyhttp.Handler) error {
	routeInflight.begin(m.RouteID)
	defer routeInflight.end(m.RouteID)
	return next.ServeHTTP(w, r)
}

// adminInflight serves GET /impila/inflight on the Caddy admin API.
type adminInflight struct {
	ctx caddy.Context
}

// CaddyModule returns the module information for admin.api.impila_inflight.
func (adminInflight) CaddyModule() caddy.ModuleInfo {
	return caddy.ModuleInfo{
		ID:  "admin.api.impila_inflight",
		New: func() caddy.Module { return new(adminInflight) },
	}
}

// Provision captures the Caddy context.
func (a *adminInflight) Provision(ctx caddy.Context) error {
	a.ctx = ctx
	return nil
}

// Routes returns the /impila/inflight admin route.
func (a *adminInflight) Routes() []caddy.AdminRoute {
	return []caddy.AdminRoute{
		{
			Pattern: "/impila/inflight",
			Handler: caddy.AdminHandlerFunc(a.handle),
		},
	}
}

func (a *adminInflight) handle(w http.ResponseWriter, r *http.Request) error {
	if r.Method != http.MethodGet && r.Method != http.MethodHead {
		w.Header().Set("Allow", "GET, HEAD")
		w.WriteHeader(http.StatusMethodNotAllowed)
		return nil
	}
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(http.StatusOK)
	enc := json.NewEncoder(w)
	enc.SetEscapeHTML(false)
	return enc.Encode(routeInflight.snapshot())
}

// Interface guards
var (
	_ caddy.Module                = (*inflightMiddleware)(nil)
	_ caddy.Validator             = (*inflightMiddleware)(nil)
	_ caddyhttp.MiddlewareHandler = (*inflightMiddleware)(nil)
	_ caddy.Module                = (*adminInflight)(nil)
	_ caddy.Provisioner           = (*adminInflight)(nil)
	_ caddy.AdminRouter           = (*adminInflight)(nil)
)
