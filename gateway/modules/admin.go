package modules

import (
	"encoding/json"
	"net/http"

	"github.com/caddyserver/caddy/v2"
)

func init() {
	caddy.RegisterModule(adminStatus{})
}

// adminStatus serves GET /impila/status on the Caddy admin API. It captures
// the context in Provision and resolves the impila app per request so it can
// return 503 until the app is ready.
type adminStatus struct {
	ctx caddy.Context
}

// CaddyModule returns the module information for admin.api.impila.
func (adminStatus) CaddyModule() caddy.ModuleInfo {
	return caddy.ModuleInfo{
		ID:  "admin.api.impila",
		New: func() caddy.Module { return new(adminStatus) },
	}
}

// Provision captures the Caddy context; the app is looked up per request.
func (a *adminStatus) Provision(ctx caddy.Context) error {
	a.ctx = ctx
	return nil
}

// Routes returns the /impila/status admin route.
func (a *adminStatus) Routes() []caddy.AdminRoute {
	return []caddy.AdminRoute{
		{
			Pattern: "/impila/status",
			Handler: caddy.AdminHandlerFunc(a.handleStatus),
		},
	}
}

func (a *adminStatus) handleStatus(w http.ResponseWriter, r *http.Request) error {
	if r.Method != http.MethodGet && r.Method != http.MethodHead {
		w.Header().Set("Allow", "GET, HEAD")
		w.WriteHeader(http.StatusMethodNotAllowed)
		return nil
	}
	appAny, err := a.ctx.AppIfConfigured("impila")
	if err != nil {
		writeStatusError(w, http.StatusServiceUnavailable, "impila app is not configured")
		return nil
	}
	app, ok := appAny.(*App)
	if !ok || !app.Ready() {
		writeStatusError(w, http.StatusServiceUnavailable, "impila app is not ready")
		return nil
	}
	status := app.Status()
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(http.StatusOK)
	enc := json.NewEncoder(w)
	enc.SetEscapeHTML(false)
	return enc.Encode(status)
}

func writeStatusError(w http.ResponseWriter, code int, message string) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(code)
	_ = json.NewEncoder(w).Encode(map[string]any{
		"error": message,
		"ready": false,
	})
}

// Interface guards
var (
	_ caddy.Module      = (*adminStatus)(nil)
	_ caddy.Provisioner = (*adminStatus)(nil)
	_ caddy.AdminRouter = (*adminStatus)(nil)
)
