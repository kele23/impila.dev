package certstore

import (
	"bytes"
	"context"
	"encoding/base64"
	"errors"
	"io/fs"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"impila.local/gateway/internal/certstore/certstoretest"
)

func TestClientRoundTripOperations(t *testing.T) {
	fake := certstoretest.New(t, certstoretest.Options{Tokens: []string{"secret-token"}})
	client, err := NewClient(ClientOptions{
		APIURL:  fake.URL + "/api/internal/gateway/certstore",
		Token:   "secret-token",
		Timeout: 2 * time.Second,
	})
	if err != nil {
		t.Fatalf("new client: %v", err)
	}
	ctx := context.Background()

	key := "acme/example-issuer/users/alice@example.test/alice@example.test.json"
	payload := []byte{0x00, 0x01, 0xff, 'a', 'c', 'm', 'e', 0x7f}
	if err := client.Store(ctx, key, payload); err != nil {
		t.Fatalf("store: %v", err)
	}
	records := fake.Requests()
	if len(records) != 1 {
		t.Fatalf("records = %d, want 1", len(records))
	}
	rec := records[0]
	if rec.Method != http.MethodPost {
		t.Errorf("method = %q, want POST", rec.Method)
	}
	if rec.Path != "/api/internal/gateway/certstore" {
		t.Errorf("path = %q", rec.Path)
	}
	if rec.Authorization != "Bearer secret-token" {
		t.Errorf("authorization = %q", rec.Authorization)
	}
	if !strings.HasPrefix(rec.ContentType, "application/json") {
		t.Errorf("content-type = %q", rec.ContentType)
	}
	if rec.Op != "store" {
		t.Errorf("op = %q, want store", rec.Op)
	}
	encoded := base64.RawURLEncoding.EncodeToString(payload)
	if got := rec.Body["value"]; got != encoded {
		t.Errorf("value = %v, want raw base64url %q", got, encoded)
	}
	if strings.Contains(encoded, "=") {
		t.Fatalf("encoded value %q has padding", encoded)
	}
	if got := rec.Body["key"]; got != key {
		t.Errorf("key = %v, want %q", got, key)
	}

	loaded, err := client.Load(ctx, key)
	if err != nil {
		t.Fatalf("load: %v", err)
	}
	if !bytes.Equal(loaded, payload) {
		t.Fatalf("loaded = %x, want %x", loaded, payload)
	}

	exists, err := client.Exists(ctx, key)
	if err != nil || !exists {
		t.Fatalf("exists exact = %v, %v; want true, nil", exists, err)
	}
	exists, err = client.Exists(ctx, "acme/example-issuer/users")
	if err != nil || !exists {
		t.Fatalf("exists prefix = %v, %v; want true, nil", exists, err)
	}
	exists, err = client.Exists(ctx, "acme/missing")
	if err != nil || exists {
		t.Fatalf("exists missing = %v, %v; want false, nil", exists, err)
	}

	other := "acme/example-issuer/challenge_tokens/example.test.json"
	if err := client.Store(ctx, other, []byte("token")); err != nil {
		t.Fatalf("store other: %v", err)
	}
	keys, err := client.List(ctx, "acme/example-issuer", false)
	if err != nil {
		t.Fatalf("list non-recursive: %v", err)
	}
	wantImmediate := []string{"acme/example-issuer/challenge_tokens", "acme/example-issuer/users"}
	if len(keys) != len(wantImmediate) || keys[0] != wantImmediate[0] || keys[1] != wantImmediate[1] {
		t.Fatalf("list non-recursive = %v, want %v", keys, wantImmediate)
	}
	keys, err = client.List(ctx, "acme/example-issuer", true)
	if err != nil {
		t.Fatalf("list recursive: %v", err)
	}
	if len(keys) < 4 {
		t.Fatalf("list recursive = %v, want BOTH leaves and directories", keys)
	}
	for i := 1; i < len(keys); i++ {
		if keys[i-1] > keys[i] {
			t.Fatalf("list not sorted: %v", keys)
		}
	}

	info, err := client.Stat(ctx, key)
	if err != nil {
		t.Fatalf("stat: %v", err)
	}
	if info.Key != key || info.Size != int64(len(payload)) || !info.IsTerminal || info.Modified.IsZero() {
		t.Fatalf("stat = %+v", info)
	}
	dirInfo, err := client.Stat(ctx, "acme/example-issuer/users")
	if err != nil {
		t.Fatalf("stat dir: %v", err)
	}
	if dirInfo.IsTerminal {
		t.Fatalf("stat dir isTerminal = true, want false")
	}
	if _, err := client.Stat(ctx, "acme/none"); !errors.Is(err, fs.ErrNotExist) {
		t.Fatalf("stat missing err = %v, want fs.ErrNotExist", err)
	}

	if err := client.Delete(ctx, "acme/example-issuer"); err != nil {
		t.Fatalf("delete prefix: %v", err)
	}
	if _, err := client.Load(ctx, key); !errors.Is(err, fs.ErrNotExist) {
		t.Fatalf("load after delete err = %v, want fs.ErrNotExist", err)
	}
	if err := client.Delete(ctx, "acme/example-issuer"); err != nil {
		t.Fatalf("idempotent delete: %v", err)
	}

	lockName := "issue_cert_example.test"
	ttl := 1500 * time.Millisecond
	res, err := client.Lock(ctx, lockName, ttl)
	if err != nil {
		t.Fatalf("lock: %v", err)
	}
	if !res.Acquired || res.TTL != ttl {
		t.Fatalf("lock result = %+v", res)
	}
	_, err = client.Lock(ctx, lockName, ttl)
	if !errors.Is(err, ErrLocked) {
		t.Fatalf("second lock err = %v, want ErrLocked", err)
	}
	var lockedErr *LockedError
	if !errors.As(err, &lockedErr) || lockedErr.Holder != "secret-token" {
		t.Fatalf("locked error = %#v", err)
	}
	if IsUnreachable(err) {
		t.Fatalf("busy lock classified as unreachable")
	}
	if renewed, err := client.Renew(ctx, lockName, 3*time.Second); err != nil || renewed != 3*time.Second {
		t.Fatalf("renew = %v, %v; want 3s, nil", renewed, err)
	}
	if leased, err := client.Lease(ctx, lockName, 4*time.Second); err != nil || leased != 4*time.Second {
		t.Fatalf("lease = %v, %v; want 4s, nil", leased, err)
	}
	if err := client.Unlock(ctx, lockName); err != nil {
		t.Fatalf("unlock: %v", err)
	}
	if _, err := client.Lock(ctx, lockName, ttl); err != nil {
		t.Fatalf("lock after unlock: %v", err)
	}
	fake.ExpireLock(lockName)
	if _, err := client.Renew(ctx, lockName, time.Second); !errors.Is(err, ErrLockLost) {
		t.Fatalf("renew lost err = %v, want ErrLockLost", err)
	}
	if err := client.Unlock(ctx, lockName); err != nil {
		t.Fatalf("unlock lost: %v", err)
	}

	last := fake.Requests()
	foundTTL := false
	for _, r := range last {
		if r.Op == "lock" {
			if ttlMs, ok := r.Body["ttlMs"].(float64); ok && ttlMs == 1500 {
				foundTTL = true
			}
		}
	}
	if !foundTTL {
		t.Fatalf("no lock request with ttlMs=1500 in %d requests", len(last))
	}
}

func TestClientAuthAndErrorMapping(t *testing.T) {
	ctx := context.Background()

	fake := certstoretest.New(t, certstoretest.Options{Tokens: []string{"right"}})
	bad, err := NewClient(ClientOptions{APIURL: fake.URL, Token: "wrong", Timeout: time.Second})
	if err != nil {
		t.Fatalf("new client: %v", err)
	}
	if _, err := bad.Load(ctx, "acme/x"); !errors.Is(err, ErrUnauthorized) {
		t.Fatalf("wrong token err = %v, want ErrUnauthorized", err)
	} else if IsUnreachable(err) {
		t.Fatalf("unauthorized classified as unreachable")
	}

	aclFake := certstoretest.New(t, certstoretest.Options{
		Tokens: []string{"tok"},
		ACL:    certstoretest.AllowPrefixes("acme"),
	})
	aclClient, err := NewClient(ClientOptions{APIURL: aclFake.URL, Token: "tok", Timeout: time.Second})
	if err != nil {
		t.Fatalf("new client: %v", err)
	}
	if err := aclClient.Store(ctx, "certificates/issuer/example.test/example.test.crt", []byte("x")); !errors.Is(err, ErrForbidden) {
		t.Fatalf("forbidden store err = %v, want ErrForbidden", err)
	} else if IsUnreachable(err) {
		t.Fatalf("forbidden classified as unreachable")
	}
	if err := aclClient.Store(ctx, "acme/issuer/account.json", []byte("ok")); err != nil {
		t.Fatalf("allowed store: %v", err)
	}

	cases := []struct {
		name            string
		status          int
		body            string
		wantSentinel    error
		wantAPIStatus   int
		wantUnreachable bool
	}{
		{"server error", http.StatusInternalServerError, `{"ok":false,"error":"boom"}`, nil, http.StatusInternalServerError, true},
		{"bad gateway", http.StatusBadGateway, `bad gateway`, nil, http.StatusBadGateway, true},
		{"forbidden json", http.StatusForbidden, `{"ok":false,"error":"forbidden"}`, ErrForbidden, 0, false},
		{"not found json", http.StatusNotFound, `{"ok":false,"error":"missing"}`, ErrNotFound, 0, false},
		{"ok false on 200", http.StatusOK, `{"ok":false,"error":"nope"}`, nil, http.StatusOK, false},
		{"malformed json", http.StatusOK, `not json`, nil, http.StatusOK, false},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				w.WriteHeader(tc.status)
				_, _ = w.Write([]byte(tc.body))
			}))
			defer srv.Close()
			client, err := NewClient(ClientOptions{APIURL: srv.URL, Token: "t", Timeout: time.Second})
			if err != nil {
				t.Fatalf("new client: %v", err)
			}
			_, err = client.Load(ctx, "acme/x")
			if err == nil {
				t.Fatal("load succeeded, want error")
			}
			if tc.wantSentinel != nil && !errors.Is(err, tc.wantSentinel) {
				t.Errorf("err = %v, want %v", err, tc.wantSentinel)
			}
			if tc.wantAPIStatus != 0 {
				var apiErr *APIError
				if !errors.As(err, &apiErr) || apiErr.StatusCode != tc.wantAPIStatus {
					t.Errorf("err = %#v, want APIError status %d", err, tc.wantAPIStatus)
				}
			}
			if got := IsUnreachable(err); got != tc.wantUnreachable {
				t.Errorf("IsUnreachable = %v, want %v (err=%v)", got, tc.wantUnreachable, err)
			}
		})
	}

	t.Run("invalid base64 value", func(t *testing.T) {
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			_, _ = w.Write([]byte(`{"ok":true,"value":"!!!not-base64!!!"}`))
		}))
		defer srv.Close()
		client, _ := NewClient(ClientOptions{APIURL: srv.URL, Token: "t", Timeout: time.Second})
		_, err := client.Load(ctx, "acme/x")
		var apiErr *APIError
		if !errors.As(err, &apiErr) || apiErr.StatusCode != http.StatusOK {
			t.Fatalf("err = %#v, want APIError status 200", err)
		}
		if IsUnreachable(err) {
			t.Fatalf("invalid payload classified as unreachable")
		}
	})

	t.Run("invalid stat payloads", func(t *testing.T) {
		for _, body := range []string{
			`{"ok":true,"info":{"key":"acme/x","size":1,"modified":"not-a-date","isTerminal":true}}`,
			`{"ok":true}`,
		} {
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				_, _ = w.Write([]byte(body))
			}))
			client, _ := NewClient(ClientOptions{APIURL: srv.URL, Token: "t", Timeout: time.Second})
			_, err := client.Stat(ctx, "acme/x")
			srv.Close()
			var apiErr *APIError
			if !errors.As(err, &apiErr) || apiErr.StatusCode != http.StatusOK {
				t.Fatalf("body %s: err = %#v, want APIError status 200", body, err)
			}
		}
	})

	t.Run("nil keys list", func(t *testing.T) {
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			_, _ = w.Write([]byte(`{"ok":true}`))
		}))
		defer srv.Close()
		client, _ := NewClient(ClientOptions{APIURL: srv.URL, Token: "t", Timeout: time.Second})
		keys, err := client.List(ctx, "acme", true)
		if err != nil || len(keys) != 0 {
			t.Fatalf("list = %v, %v; want empty, nil", keys, err)
		}
	})
}

func TestClientTimeout(t *testing.T) {
	fake := certstoretest.New(t, certstoretest.Options{
		Tokens: []string{"tok"},
		Delay:  500 * time.Millisecond,
	})
	client, err := NewClient(ClientOptions{APIURL: fake.URL, Token: "tok", Timeout: 50 * time.Millisecond})
	if err != nil {
		t.Fatalf("new client: %v", err)
	}
	start := time.Now()
	err = client.Store(context.Background(), "acme/x", []byte("value"))
	elapsed := time.Since(start)
	if err == nil {
		t.Fatal("store succeeded despite timeout")
	}
	if !IsUnreachable(err) {
		t.Fatalf("timeout error not classified as unreachable: %v", err)
	}
	if elapsed > 400*time.Millisecond {
		t.Fatalf("store took %v, want client timeout near 50ms", elapsed)
	}
}

func TestNewClientValidation(t *testing.T) {
	invalid := []struct {
		name string
		opts ClientOptions
	}{
		{"empty url", ClientOptions{Token: "tok"}},
		{"whitespace url", ClientOptions{APIURL: " http://127.0.0.1:1/x", Token: "tok"}},
		{"bad scheme", ClientOptions{APIURL: "ftp://127.0.0.1/x", Token: "tok"}},
		{"missing host", ClientOptions{APIURL: "http:///x", Token: "tok"}},
		{"fragment", ClientOptions{APIURL: "http://127.0.0.1/x#frag", Token: "tok"}},
		{"empty token", ClientOptions{APIURL: "http://127.0.0.1/x"}},
		{"token space", ClientOptions{APIURL: "http://127.0.0.1/x", Token: "bad token"}},
		{"token newline", ClientOptions{APIURL: "http://127.0.0.1/x", Token: "bad\ntoken"}},
		{"negative timeout", ClientOptions{APIURL: "http://127.0.0.1/x", Token: "tok", Timeout: -time.Second}},
	}
	for _, tc := range invalid {
		t.Run(tc.name, func(t *testing.T) {
			if _, err := NewClient(tc.opts); err == nil {
				t.Fatal("NewClient succeeded, want error")
			}
		})
	}
	client, err := NewClient(ClientOptions{APIURL: "https://impila.internal:5001/api/internal/gateway/certstore", Token: "tok"})
	if err != nil {
		t.Fatalf("valid client: %v", err)
	}
	if client.timeout != DefaultRequestTimeout {
		t.Fatalf("default timeout = %v, want %v", client.timeout, DefaultRequestTimeout)
	}
}

func TestClientInvalidTTL(t *testing.T) {
	fake := certstoretest.New(t, certstoretest.Options{Tokens: []string{"tok"}})
	client, err := NewClient(ClientOptions{APIURL: fake.URL, Token: "tok", Timeout: time.Second})
	if err != nil {
		t.Fatalf("new client: %v", err)
	}
	ctx := context.Background()
	for _, ttl := range []time.Duration{0, -time.Second} {
		if _, err := client.Lock(ctx, "name", ttl); err == nil {
			t.Fatalf("Lock ttl %v succeeded, want error", ttl)
		}
		if _, err := client.Renew(ctx, "name", ttl); err == nil {
			t.Fatalf("Renew ttl %v succeeded, want error", ttl)
		}
		if _, err := client.Lease(ctx, "name", ttl); err == nil {
			t.Fatalf("Lease ttl %v succeeded, want error", ttl)
		}
	}
	if fake.RequestCount() != 0 {
		t.Fatalf("invalid TTL sent %d API requests", fake.RequestCount())
	}
}
