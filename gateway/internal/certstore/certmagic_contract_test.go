package certstore

import (
	"context"
	"errors"
	"fmt"
	"io/fs"
	"testing"
	"time"

	"github.com/caddyserver/certmagic"

	"impila.local/gateway/internal/certstore/certstoretest"
)

// TestStorageCertmagicContract exercises the storage through the
// certmagic.Storage, certmagic.Locker, certmagic.TryLocker and
// certmagic.LockLeaseRenewer interfaces using certmagic's own key builders.
func TestStorageCertmagicContract(t *testing.T) {
	fake := certstoretest.New(t, certstoretest.Options{
		Tokens: []string{"tok"},
		ACL:    certstoretest.AllowPrefixes("acme", "certificates"),
	})
	st := newTestStorage(t, fake.URL, "tok", t.TempDir())
	var storage certmagic.Storage = st
	ctx := context.Background()

	issuer := &certmagic.ACMEIssuer{CA: "https://acme.example.test/directory"}
	issuerKey := issuer.IssuerKey()
	domains := []string{"example.test", "*.example.test", "a/../../../foo"}
	for i, domain := range domains {
		certKey := certmagic.StorageKeys.SiteCert(issuerKey, domain)
		keyKey := certmagic.StorageKeys.SitePrivateKey(issuerKey, domain)
		metaKey := certmagic.StorageKeys.SiteMeta(issuerKey, domain)
		sitePrefix := certmagic.StorageKeys.CertsSitePrefix(issuerKey, domain)
		values := map[string]string{
			certKey: fmt.Sprintf("cert-%d", i),
			keyKey:  fmt.Sprintf("key-%d", i),
			metaKey: fmt.Sprintf("meta-%d", i),
		}
		for key, value := range values {
			if err := storage.Store(ctx, key, []byte(value)); err != nil {
				t.Fatalf("Store(%q): %v", key, err)
			}
		}
		if !storage.Exists(ctx, certKey) {
			t.Fatalf("Exists(%q) = false", certKey)
		}
		got, err := storage.Load(ctx, certKey)
		if err != nil || string(got) != fmt.Sprintf("cert-%d", i) {
			t.Fatalf("Load(%q) = %q, %v", certKey, got, err)
		}
		info, err := storage.Stat(ctx, certKey)
		if err != nil || info.Key != certKey || info.Size != int64(len(fmt.Sprintf("cert-%d", i))) || !info.IsTerminal {
			t.Fatalf("Stat(%q) = %+v, %v", certKey, info, err)
		}
		keys, err := storage.List(ctx, sitePrefix, true)
		if err != nil {
			t.Fatalf("List(%q): %v", sitePrefix, err)
		}
		for key := range values {
			if !contains(keys, key) {
				t.Errorf("List(%q) missing %q in %v", sitePrefix, key, keys)
			}
		}
		if err := storage.Delete(ctx, sitePrefix); err != nil {
			t.Fatalf("Delete(%q): %v", sitePrefix, err)
		}
		if storage.Exists(ctx, certKey) {
			t.Fatalf("Exists(%q) = true after Delete", certKey)
		}
		if _, err := storage.Load(ctx, certKey); !errors.Is(err, fs.ErrNotExist) {
			t.Fatalf("Load(%q) after Delete = %v, want fs.ErrNotExist", certKey, err)
		}
	}

	challengeKey := "acme/" + issuerKey + "/challenge_tokens/example.test.json"
	challenge := []byte(`{"token":"abc","keyAuth":"abc.def"}`)
	if err := storage.Store(ctx, challengeKey, challenge); err != nil {
		t.Fatalf("Store challenge: %v", err)
	}
	got, err := storage.Load(ctx, challengeKey)
	if err != nil || string(got) != string(challenge) {
		t.Fatalf("Load challenge = %q, %v", got, err)
	}
	if _, err := storage.Stat(ctx, "certificates/"+issuerKey+"/missing"); !errors.Is(err, fs.ErrNotExist) {
		t.Fatalf("Stat missing = %v, want fs.ErrNotExist", err)
	}

	var locker certmagic.Locker = st
	if err := locker.Lock(ctx, "issue_cert_example.test"); err != nil {
		t.Fatalf("Locker Lock: %v", err)
	}
	if err := locker.Unlock(ctx, "issue_cert_example.test"); err != nil {
		t.Fatalf("Locker Unlock: %v", err)
	}
	tryLocker, ok := any(st).(certmagic.TryLocker)
	if !ok {
		t.Fatal("storage does not implement certmagic.TryLocker")
	}
	if ok, err := tryLocker.TryLock(ctx, "issue_cert_try.test"); err != nil || !ok {
		t.Fatalf("TryLock = %v, %v; want true, nil", ok, err)
	}
	if err := tryLocker.Unlock(ctx, "issue_cert_try.test"); err != nil {
		t.Fatalf("TryLocker Unlock: %v", err)
	}
	renewer, ok := any(st).(certmagic.LockLeaseRenewer)
	if !ok {
		t.Fatal("storage does not implement certmagic.LockLeaseRenewer")
	}
	if err := renewer.RenewLockLease(ctx, "not-held", time.Second); err == nil {
		t.Fatal("RenewLockLease for unheld lock succeeded, want error")
	}
}
