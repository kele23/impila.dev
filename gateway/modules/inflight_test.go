package modules

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"sync"
	"testing"

	"github.com/caddyserver/caddy/v2/modules/caddyhttp"
)

type testHandlerFunc func(w http.ResponseWriter, r *http.Request) error

func (f testHandlerFunc) ServeHTTP(w http.ResponseWriter, r *http.Request) error {
	return f(w, r)
}

func resetInflight(t *testing.T) {
	t.Helper()
	routeInflight = &routeInflightTracker{counts: make(map[string]int)}
}

func TestInflightMiddlewareCountsActiveRequests(t *testing.T) {
	resetInflight(t)
	entered := make(chan struct{})
	release := make(chan struct{})
	var once sync.Once
	next := testHandlerFunc(func(w http.ResponseWriter, r *http.Request) error {
		once.Do(func() { close(entered) })
		<-release
		w.WriteHeader(http.StatusNoContent)
		return nil
	})
	m := inflightMiddleware{RouteID: "route-1"}
	done := make(chan error, 1)
	go func() {
		done <- m.ServeHTTP(httptest.NewRecorder(), httptest.NewRequest(http.MethodGet, "/", nil), next)
	}()
	<-entered
	snap := routeInflight.snapshot()
	if snap.Active != 1 || len(snap.Routes) != 1 || snap.Routes[0].ID != "route-1" || snap.Routes[0].Active != 1 {
		t.Fatalf("unexpected active snapshot: %+v", snap)
	}
	close(release)
	if err := <-done; err != nil {
		t.Fatalf("middleware returned error: %v", err)
	}
	snap = routeInflight.snapshot()
	if snap.Active != 0 || len(snap.Routes) != 0 {
		t.Fatalf("expected no active requests after completion: %+v", snap)
	}
}

func TestInflightMiddlewarePreservesHandlerError(t *testing.T) {
	resetInflight(t)
	want := http.ErrHandlerTimeout
	next := testHandlerFunc(func(w http.ResponseWriter, r *http.Request) error { return want })
	m := inflightMiddleware{RouteID: "route-err"}
	if err := m.ServeHTTP(httptest.NewRecorder(), httptest.NewRequest(http.MethodGet, "/", nil), next); err != want {
		t.Fatalf("expected handler error %v, got %v", want, err)
	}
	if snap := routeInflight.snapshot(); snap.Active != 0 {
		t.Fatalf("expected counter cleanup after handler error: %+v", snap)
	}
}

func TestInflightMiddlewareValidate(t *testing.T) {
	if err := (&inflightMiddleware{}).Validate(); err == nil {
		t.Fatal("expected missing route_id validation error")
	}
	if err := (&inflightMiddleware{RouteID: "route-1"}).Validate(); err != nil {
		t.Fatalf("unexpected validation error: %v", err)
	}
}

func TestInflightSnapshotSortsRoutesAndIgnoresZero(t *testing.T) {
	tracker := &routeInflightTracker{counts: map[string]int{"b": 2, "a": 1, "zero": 0}}
	snap := tracker.snapshot()
	if snap.Active != 3 || len(snap.Routes) != 2 {
		t.Fatalf("unexpected snapshot: %+v", snap)
	}
	if snap.Routes[0].ID != "a" || snap.Routes[1].ID != "b" {
		t.Fatalf("expected sorted routes, got %+v", snap.Routes)
	}
}

func TestInflightTrackerConcurrentBeginEnd(t *testing.T) {
	tracker := &routeInflightTracker{counts: make(map[string]int)}
	var wg sync.WaitGroup
	for i := 0; i < 32; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for j := 0; j < 100; j++ {
				tracker.begin("route-1")
				tracker.end("route-1")
			}
		}()
	}
	wg.Wait()
	if snap := tracker.snapshot(); snap.Active != 0 {
		t.Fatalf("expected balanced counters, got %+v", snap)
	}
}

func TestAdminInflightHandler(t *testing.T) {
	resetInflight(t)
	routeInflight.begin("route-b")
	routeInflight.begin("route-b")
	routeInflight.begin("route-a")
	admin := &adminInflight{}

	rec := httptest.NewRecorder()
	if err := admin.handle(rec, httptest.NewRequest(http.MethodGet, "/impila/inflight", nil)); err != nil {
		t.Fatalf("handle returned error: %v", err)
	}
	if rec.Code != http.StatusOK {
		t.Fatalf("unexpected status: %d", rec.Code)
	}
	if ct := rec.Header().Get("Content-Type"); ct != "application/json" {
		t.Fatalf("unexpected content type: %q", ct)
	}
	var decoded inflightStatus
	if err := json.Unmarshal(rec.Body.Bytes(), &decoded); err != nil {
		t.Fatalf("decode failed: %v", err)
	}
	if decoded.Active != 3 || len(decoded.Routes) != 2 || decoded.Routes[0].ID != "route-a" || decoded.Routes[1].Active != 2 {
		t.Fatalf("unexpected payload: %+v", decoded)
	}

	head := httptest.NewRecorder()
	if err := admin.handle(head, httptest.NewRequest(http.MethodHead, "/impila/inflight", nil)); err != nil {
		t.Fatalf("HEAD returned error: %v", err)
	}
	if head.Code != http.StatusOK {
		t.Fatalf("unexpected HEAD status: %d", head.Code)
	}

	post := httptest.NewRecorder()
	if err := admin.handle(post, httptest.NewRequest(http.MethodPost, "/impila/inflight", nil)); err != nil {
		t.Fatalf("POST returned error: %v", err)
	}
	if post.Code != http.StatusMethodNotAllowed || post.Header().Get("Allow") != "GET, HEAD" {
		t.Fatalf("expected 405 with Allow header, got %d %q", post.Code, post.Header().Get("Allow"))
	}

	routes := admin.Routes()
	if len(routes) != 1 || routes[0].Pattern != "/impila/inflight" {
		t.Fatalf("unexpected admin routes: %+v", routes)
	}
}

func TestInflightMiddlewareIsCaddyMiddleware(t *testing.T) {
	var _ caddyhttp.MiddlewareHandler = inflightMiddleware{RouteID: "route-1"}
}
