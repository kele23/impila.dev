package modules

import (
	"context"
	"strings"
	"testing"

	"github.com/caddyserver/caddy/v2"

	"impila.local/gateway/internal/certstore/certstoretest"
)

func testIntPtr(v int) *int { return &v }

func TestCertStoreModuleRegistration(t *testing.T) {
	mod, err := caddy.GetModule("caddy.storage.impila_certstore")
	if err != nil {
		t.Fatalf("GetModule: %v", err)
	}
	if _, ok := mod.New().(*certStoreModule); !ok {
		t.Fatalf("module New returned %T, want *certStoreModule", mod.New())
	}
}

func TestCertStoreModuleStrictConfig(t *testing.T) {
	var mod certStoreModule
	if err := caddy.StrictUnmarshalJSON([]byte(`{"api_url":"http://127.0.0.1:5001/api/internal/gateway/certstore","token":"tok","cache_dir":"/tmp/certstore","unknown":true}`), &mod); err == nil {
		t.Fatal("StrictUnmarshalJSON accepted an unknown field")
	}
	var valid certStoreModule
	if err := caddy.StrictUnmarshalJSON([]byte(`{"api_url":"http://127.0.0.1:5001/api/internal/gateway/certstore","token":"tok","cache_dir":"/tmp/certstore","request_timeout_ms":1000,"lock_ttl_ms":2000}`), &valid); err != nil {
		t.Fatalf("StrictUnmarshalJSON valid config: %v", err)
	}
	if valid.APIURL != "http://127.0.0.1:5001/api/internal/gateway/certstore" || valid.Token != "tok" || valid.CacheDir != "/tmp/certstore" {
		t.Fatalf("unexpected fields after unmarshal: %+v", valid)
	}
	if valid.RequestTimeoutMS == nil || *valid.RequestTimeoutMS != 1000 || valid.LockTTLMS == nil || *valid.LockTTLMS != 2000 {
		t.Fatalf("unexpected optional fields: %+v", valid)
	}
}

func TestCertStoreModuleProvisionValidation(t *testing.T) {
	ctx := caddy.Context{}
	cases := []struct {
		name    string
		module  certStoreModule
		wantErr string
	}{
		{
			name:    "missing api_url",
			module:  certStoreModule{Token: "tok", CacheDir: t.TempDir()},
			wantErr: "api_url",
		},
		{
			name:    "missing token",
			module:  certStoreModule{APIURL: "http://127.0.0.1:1/x", CacheDir: t.TempDir()},
			wantErr: "token",
		},
		{
			name:    "missing cache_dir",
			module:  certStoreModule{APIURL: "http://127.0.0.1:1/x", Token: "tok"},
			wantErr: "cache_dir",
		},
		{
			name:    "bad api_url scheme",
			module:  certStoreModule{APIURL: "ftp://127.0.0.1/x", Token: "tok", CacheDir: t.TempDir()},
			wantErr: "api_url",
		},
		{
			name:    "token with space",
			module:  certStoreModule{APIURL: "http://127.0.0.1:1/x", Token: "bad token", CacheDir: t.TempDir()},
			wantErr: "token",
		},
		{
			name: "zero request_timeout_ms",
			module: certStoreModule{
				APIURL:           "http://127.0.0.1:1/x",
				Token:            "tok",
				CacheDir:         t.TempDir(),
				RequestTimeoutMS: testIntPtr(0),
			},
			wantErr: "request_timeout_ms",
		},
		{
			name: "negative lock_ttl_ms",
			module: certStoreModule{
				APIURL:    "http://127.0.0.1:1/x",
				Token:     "tok",
				CacheDir:  t.TempDir(),
				LockTTLMS: testIntPtr(-5),
			},
			wantErr: "lock_ttl_ms",
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			mod := tc.module
			err := mod.Provision(ctx)
			if err == nil || !strings.Contains(err.Error(), tc.wantErr) {
				t.Fatalf("Provision err = %v, want containing %q", err, tc.wantErr)
			}
			if _, err := mod.CertMagicStorage(); err == nil {
				t.Fatal("CertMagicStorage succeeded on unprovisioned module")
			}
		})
	}
}

func TestCertStoreModuleProvisionAndStorage(t *testing.T) {
	fake := certstoretest.New(t, certstoretest.Options{Tokens: []string{"module-token"}})
	ctx := caddy.Context{}
	mod := certStoreModule{
		APIURL:           fake.URL + "/api/internal/gateway/certstore",
		Token:            "module-token",
		CacheDir:         t.TempDir(),
		RequestTimeoutMS: testIntPtr(1000),
		LockTTLMS:        testIntPtr(2500),
	}
	if err := mod.Provision(ctx); err != nil {
		t.Fatalf("Provision: %v", err)
	}
	t.Cleanup(func() { _ = mod.Cleanup() })
	st, err := mod.CertMagicStorage()
	if err != nil {
		t.Fatalf("CertMagicStorage: %v", err)
	}
	bg := context.Background()
	key := "acme/module-issuer/users/u.json"
	if err := st.Store(bg, key, []byte("module-value")); err != nil {
		t.Fatalf("Store: %v", err)
	}
	got, err := st.Load(bg, key)
	if err != nil || string(got) != "module-value" {
		t.Fatalf("Load = %q, %v", got, err)
	}
	if err := st.Lock(bg, "issue_cert_module.test"); err != nil {
		t.Fatalf("Lock: %v", err)
	}
	records := fake.Requests()
	foundLock := false
	var sawAuth, sawStore bool
	for _, rec := range records {
		if rec.Authorization != "Bearer module-token" {
			t.Fatalf("request %q authorization = %q", rec.Op, rec.Authorization)
		}
		sawAuth = true
		if rec.Op == "store" {
			sawStore = true
		}
		if rec.Op == "lock" {
			if ttl, ok := rec.Body["ttlMs"].(float64); ok && ttl == 2500 {
				foundLock = true
			}
		}
	}
	if !sawAuth || !sawStore || !foundLock {
		t.Fatalf("requests missing auth/store/lock ttl: %+v", records)
	}
	if err := st.Unlock(bg, "issue_cert_module.test"); err != nil {
		t.Fatalf("Unlock: %v", err)
	}
	if err := mod.Cleanup(); err != nil {
		t.Fatalf("Cleanup: %v", err)
	}
	if err := mod.Cleanup(); err != nil {
		t.Fatalf("second Cleanup: %v", err)
	}
}

func TestCertStoreModuleDefaults(t *testing.T) {
	fake := certstoretest.New(t, certstoretest.Options{Tokens: []string{"tok"}})
	mod := certStoreModule{
		APIURL:   fake.URL,
		Token:    "tok",
		CacheDir: t.TempDir(),
	}
	if err := mod.Provision(caddy.Context{}); err != nil {
		t.Fatalf("Provision: %v", err)
	}
	t.Cleanup(func() { _ = mod.Cleanup() })
	st, err := mod.CertMagicStorage()
	if err != nil {
		t.Fatalf("CertMagicStorage: %v", err)
	}
	bg := context.Background()
	if err := st.Lock(bg, "issue_cert_defaults.test"); err != nil {
		t.Fatalf("Lock: %v", err)
	}
	defer func() { _ = st.Unlock(bg, "issue_cert_defaults.test") }()
	records := fake.Requests()
	found := false
	for _, rec := range records {
		if rec.Op == "lock" {
			if ttl, ok := rec.Body["ttlMs"].(float64); ok && ttl == 60000 {
				found = true
			}
		}
	}
	if !found {
		t.Fatalf("default lock ttlMs=60000 not sent: %+v", records)
	}
}

func TestCertStoreModuleCleanupReleasesLock(t *testing.T) {
	fake := certstoretest.New(t, certstoretest.Options{Tokens: []string{"tok"}})
	mod := certStoreModule{
		APIURL:           fake.URL,
		Token:            "tok",
		CacheDir:         t.TempDir(),
		LockTTLMS:        testIntPtr(1500),
		RequestTimeoutMS: testIntPtr(500),
	}
	if err := mod.Provision(caddy.Context{}); err != nil {
		t.Fatalf("Provision: %v", err)
	}
	st, err := mod.CertMagicStorage()
	if err != nil {
		t.Fatalf("CertMagicStorage: %v", err)
	}
	bg := context.Background()
	if err := st.Lock(bg, "issue_cert_cleanup.test"); err != nil {
		t.Fatalf("Lock: %v", err)
	}
	if owner, ok := fake.LockOwner("issue_cert_cleanup.test"); !ok || owner != "tok" {
		t.Fatalf("lock owner = %q, %v", owner, ok)
	}
	if err := mod.Cleanup(); err != nil {
		t.Fatalf("Cleanup: %v", err)
	}
	if _, ok := fake.LockOwner("issue_cert_cleanup.test"); ok {
		t.Fatal("Cleanup did not release held lock")
	}
}
