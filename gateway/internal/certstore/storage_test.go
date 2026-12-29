package certstore

import (
	"context"
	"errors"
	"io/fs"
	"testing"
	"time"

	"go.uber.org/zap"

	"impila.local/gateway/internal/certstore/certstoretest"
)

func newTestStorage(t *testing.T, apiURL, token, cacheDir string, mutate ...func(*StorageOptions)) *Storage {
	t.Helper()
	client, err := NewClient(ClientOptions{APIURL: apiURL, Token: token, Timeout: 2 * time.Second})
	if err != nil {
		t.Fatalf("new client: %v", err)
	}
	opts := StorageOptions{
		Client:    client,
		CacheDir:  cacheDir,
		LockTTL:   2 * time.Second,
		RetryBase: 5 * time.Millisecond,
		RetryMax:  20 * time.Millisecond,
		Logger:    zap.NewNop(),
	}
	for _, fn := range mutate {
		fn(&opts)
	}
	st, err := NewStorage(opts)
	if err != nil {
		t.Fatalf("new storage: %v", err)
	}
	t.Cleanup(func() { _ = st.Close() })
	return st
}

func TestStorageInvalidKeys(t *testing.T) {
	fake := certstoretest.New(t, certstoretest.Options{Tokens: []string{"tok"}})
	st := newTestStorage(t, fake.URL, "tok", t.TempDir())
	ctx := context.Background()
	invalid := []string{"", "/abs", "a/../b", "a//b", "a\\b", "..", "a/"}
	for _, key := range invalid {
		if err := st.Store(ctx, key, []byte("x")); err == nil {
			t.Errorf("Store(%q) succeeded, want error", key)
		}
		if _, err := st.Load(ctx, key); err == nil {
			t.Errorf("Load(%q) succeeded, want error", key)
		}
		if err := st.Delete(ctx, key); err == nil {
			t.Errorf("Delete(%q) succeeded, want error", key)
		}
		if st.Exists(ctx, key) {
			t.Errorf("Exists(%q) = true, want false", key)
		}
		if _, err := st.Stat(ctx, key); err == nil {
			t.Errorf("Stat(%q) succeeded, want error", key)
		}
	}
	for _, prefix := range []string{"/abs", "a/../b", "a\\b", "a/"} {
		if _, err := st.List(ctx, prefix, true); err == nil {
			t.Errorf("List(%q) succeeded, want error", prefix)
		}
	}
	if fake.RequestCount() != 0 {
		t.Fatalf("invalid keys sent %d API requests", fake.RequestCount())
	}
	if _, err := st.List(ctx, "", false); err != nil {
		t.Fatalf("List with empty prefix: %v", err)
	}
}

func TestStorageCacheFirstAndOfflineFallback(t *testing.T) {
	fake := certstoretest.New(t, certstoretest.Options{Tokens: []string{"tok"}})
	st := newTestStorage(t, fake.URL, "tok", t.TempDir())
	ctx := context.Background()
	crtKey := "certificates/acme.example/example.test/example.test.crt"
	crtVal := []byte("CERT-PEM")
	userKey := "acme/acme.example/users/alice@example.test/account.json"
	userVal := []byte("ACCOUNT")
	challengeKey := "acme/acme.example/challenge_tokens/example.test.json"
	challengeVal := []byte("TOKEN")
	for _, kv := range []struct {
		key   string
		value []byte
	}{
		{crtKey, crtVal},
		{userKey, userVal},
		{challengeKey, challengeVal},
	} {
		if err := st.Store(ctx, kv.key, kv.value); err != nil {
			t.Fatalf("Store(%q): %v", kv.key, err)
		}
	}

	// Load is cache-first: a warm cache must not hit the network.
	fake.ResetRequests()
	got, err := st.Load(ctx, crtKey)
	if err != nil || string(got) != string(crtVal) {
		t.Fatalf("cached Load = %q, %v", got, err)
	}
	if fake.RequestCount() != 0 {
		t.Fatalf("cache hit sent %d API requests, want 0", fake.RequestCount())
	}

	// A cache miss loads from the API and populates the cache.
	preloadKey := "acme/acme.example/users/bob@example.test/account.json"
	preloadVal := []byte("BOB")
	fake.Preload(preloadKey, preloadVal)
	fake.ResetRequests()
	got, err = st.Load(ctx, preloadKey)
	if err != nil || string(got) != string(preloadVal) {
		t.Fatalf("cache-miss Load = %q, %v", got, err)
	}
	if fake.RequestCount() != 1 {
		t.Fatalf("cache-miss Load sent %d API requests, want 1", fake.RequestCount())
	}
	fake.ResetRequests()
	if _, err := st.Load(ctx, preloadKey); err != nil {
		t.Fatalf("second Load: %v", err)
	}
	if fake.RequestCount() != 0 {
		t.Fatalf("second Load sent %d API requests, want 0", fake.RequestCount())
	}

	// Exists, Stat and List are API-first even when the cache has the key.
	fake.DeleteKey(userKey)
	if st.Exists(ctx, userKey) {
		t.Error("Exists returned true from cache although the API says missing")
	}
	if _, err := st.Stat(ctx, userKey); !errors.Is(err, fs.ErrNotExist) {
		t.Fatalf("Stat after API-side delete = %v, want fs.ErrNotExist", err)
	}
	keys, err := st.List(ctx, "acme/acme.example", true)
	if err != nil {
		t.Fatalf("List: %v", err)
	}
	if contains(keys, userKey) {
		t.Fatalf("API-first List still contains API-side deleted key: %v", keys)
	}
	if !contains(keys, preloadKey) || !contains(keys, challengeKey) {
		t.Fatalf("List missing expected keys: %v", keys)
	}
	if _, hit, err := st.cache.Get(userKey); err != nil || !hit {
		t.Fatalf("cache unexpectedly lost %q: hit=%v err=%v", userKey, hit, err)
	}

	// API down: cached reads keep working through fallback.
	fake.Close()
	got, err = st.Load(ctx, crtKey)
	if err != nil || string(got) != string(crtVal) {
		t.Fatalf("offline cached Load = %q, %v", got, err)
	}
	if !st.Exists(ctx, userKey) {
		t.Error("offline Exists(cached key) = false, want true")
	}
	if !st.Exists(ctx, "acme/acme.example/users") {
		t.Error("offline Exists(cached prefix) = false, want true")
	}
	if st.Exists(ctx, "acme/missing") {
		t.Error("offline Exists(missing) = true, want false")
	}
	info, err := st.Stat(ctx, crtKey)
	if err != nil {
		t.Fatalf("offline Stat: %v", err)
	}
	if info.Key != crtKey || info.Size != int64(len(crtVal)) || !info.IsTerminal || info.Modified.IsZero() {
		t.Fatalf("offline Stat = %+v", info)
	}
	dirInfo, err := st.Stat(ctx, "acme/acme.example/users")
	if err != nil {
		t.Fatalf("offline Stat dir: %v", err)
	}
	if dirInfo.IsTerminal {
		t.Fatal("offline Stat dir IsTerminal = true, want false")
	}
	if _, err := st.Stat(ctx, "acme/missing"); !errors.Is(err, fs.ErrNotExist) {
		t.Fatalf("offline Stat missing = %v, want fs.ErrNotExist", err)
	}
	keys, err = st.List(ctx, "acme/acme.example", true)
	if err != nil {
		t.Fatalf("offline List: %v", err)
	}
	for _, want := range []string{
		"acme/acme.example/challenge_tokens/example.test.json",
		"acme/acme.example/users",
		"acme/acme.example/users/alice@example.test",
		"acme/acme.example/users/alice@example.test/account.json",
		"acme/acme.example/users/bob@example.test/account.json",
	} {
		if !contains(keys, want) {
			t.Errorf("offline List missing %q in %v", want, keys)
		}
	}
	for i := 1; i < len(keys); i++ {
		if keys[i-1] > keys[i] {
			t.Fatalf("offline List not sorted: %v", keys)
		}
	}

	// Writes and locks fail while the API is down.
	if err := st.Store(ctx, crtKey, []byte("NEW")); err == nil {
		t.Error("offline Store succeeded, want error")
	}
	if got, err := st.Load(ctx, crtKey); err != nil || string(got) != string(crtVal) {
		t.Fatalf("failed Store modified cache: %q, %v", got, err)
	}
	if err := st.Delete(ctx, crtKey); err == nil {
		t.Error("offline Delete succeeded, want error")
	}
	if err := st.Lock(ctx, "issue_cert_offline"); err == nil {
		t.Error("offline Lock succeeded, want error")
	}
	if ok, err := st.TryLock(ctx, "issue_cert_offline"); err == nil || ok {
		t.Fatalf("offline TryLock = %v, %v; want false, error", ok, err)
	}
}

func TestStorageLocalMetaKeys(t *testing.T) {
	fake := certstoretest.New(t, certstoretest.Options{Tokens: []string{"tok"}})
	st := newTestStorage(t, fake.URL, "tok", t.TempDir())
	ctx := context.Background()
	metaKeys := []string{"rw_test_123456", "last_clean.json", "instance.uuid"}
	for _, key := range metaKeys {
		value := []byte("test-" + key)
		if err := st.Store(ctx, key, value); err != nil {
			t.Fatalf("Store(%q): %v", key, err)
		}
		if !st.Exists(ctx, key) {
			t.Errorf("Exists(%q) = false, want true", key)
		}
		got, err := st.Load(ctx, key)
		if err != nil || string(got) != string(value) {
			t.Fatalf("Load(%q) = %q, %v", key, got, err)
		}
		info, err := st.Stat(ctx, key)
		if err != nil || info.Key != key || !info.IsTerminal || info.Size != int64(len(value)) {
			t.Fatalf("Stat(%q) = %+v, %v", key, info, err)
		}
	}
	if fake.RequestCount() != 0 {
		t.Fatalf("housekeeping keys sent %d API requests, want 0", fake.RequestCount())
	}
	for _, key := range []string{"rw_test_", "rw_test_abc", "rw_test_1/2", "acme/rw_test_1"} {
		if isLocalMetaKey(key) {
			t.Errorf("isLocalMetaKey(%q) = true, want false", key)
		}
	}

	realKey := "acme/issuer/users/u.json"
	if err := st.Store(ctx, realKey, []byte("real")); err != nil {
		t.Fatalf("Store real: %v", err)
	}
	keys, err := st.List(ctx, "", true)
	if err != nil {
		t.Fatalf("List root: %v", err)
	}
	if !contains(keys, realKey) {
		t.Errorf("List root missing real key: %v", keys)
	}
	for _, key := range metaKeys {
		if contains(keys, key) {
			t.Errorf("List root leaked local meta key %q: %v", key, keys)
		}
	}
	if got, err := st.List(ctx, "rw_test_123456", true); err != nil || len(got) != 0 {
		t.Fatalf("List local meta prefix = %v, %v; want empty, nil", got, err)
	}

	for _, key := range metaKeys {
		if err := st.Delete(ctx, key); err != nil {
			t.Fatalf("Delete(%q): %v", key, err)
		}
		if st.Exists(ctx, key) {
			t.Errorf("Exists(%q) = true after Delete", key)
		}
	}
	if got, err := st.Load(ctx, "rw_test_123456"); !errors.Is(err, fs.ErrNotExist) || got != nil {
		t.Fatalf("Load deleted meta key = %q, %v; want nil, fs.ErrNotExist", got, err)
	}
}

func TestStorageDeletePrefixAndCacheRemoval(t *testing.T) {
	fake := certstoretest.New(t, certstoretest.Options{Tokens: []string{"tok"}})
	st := newTestStorage(t, fake.URL, "tok", t.TempDir())
	ctx := context.Background()
	prefix := "certificates/acme.example/example.test"
	keys := []string{prefix + "/example.test.crt", prefix + "/example.test.key", "acme/other/keep.json"}
	for _, key := range keys {
		if err := st.Store(ctx, key, []byte(key)); err != nil {
			t.Fatalf("Store(%q): %v", key, err)
		}
	}
	if err := st.Delete(ctx, prefix); err != nil {
		t.Fatalf("Delete prefix: %v", err)
	}
	if fake.HasKey(prefix + "/example.test.crt") {
		t.Error("API still has key under deleted prefix")
	}
	if !fake.HasKey("acme/other/keep.json") {
		t.Error("API lost key outside deleted prefix")
	}
	for _, key := range keys[:2] {
		if _, hit, err := st.cache.Get(key); err != nil || hit {
			t.Fatalf("cache still has %q after prefix delete: hit=%v err=%v", key, hit, err)
		}
	}
	if _, hit, err := st.cache.Get("acme/other/keep.json"); err != nil || !hit {
		t.Fatalf("cache lost key outside deleted prefix: hit=%v err=%v", hit, err)
	}
	if _, err := st.Load(ctx, prefix+"/example.test.crt"); !errors.Is(err, fs.ErrNotExist) {
		t.Fatalf("Load after prefix delete = %v, want fs.ErrNotExist", err)
	}
	if err := st.Delete(ctx, "acme/never-existed"); err != nil {
		t.Fatalf("Delete missing: %v", err)
	}
}

func TestStorageLockContentionRetryAndTryLock(t *testing.T) {
	fake := certstoretest.New(t, certstoretest.Options{Tokens: []string{"token-a", "token-b"}})
	stA := newTestStorage(t, fake.URL, "token-a", t.TempDir())
	stB := newTestStorage(t, fake.URL, "token-b", t.TempDir())
	ctx := context.Background()
	lockName := "issue_cert_example.test"

	if err := stA.Lock(ctx, lockName); err != nil {
		t.Fatalf("A Lock: %v", err)
	}
	if owner, ok := fake.LockOwner(lockName); !ok || owner != "token-a" {
		t.Fatalf("lock owner = %q, %v; want token-a", owner, ok)
	}
	if ok, err := stA.TryLock(ctx, lockName); err != nil || ok {
		t.Fatalf("A TryLock while held = %v, %v; want false, nil", ok, err)
	}
	if ok, err := stB.TryLock(ctx, lockName); err != nil || ok {
		t.Fatalf("B TryLock while held = %v, %v; want false, nil", ok, err)
	}

	before := fake.RequestCount()
	waitCtx, cancel := context.WithTimeout(ctx, 80*time.Millisecond)
	err := stB.Lock(waitCtx, lockName)
	cancel()
	if !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("contended Lock err = %v, want context.DeadlineExceeded", err)
	}
	if attempts := fake.RequestCount() - before; attempts < 2 {
		t.Fatalf("contended Lock made %d requests, want retries", attempts)
	}

	if err := stA.Unlock(ctx, lockName); err != nil {
		t.Fatalf("A Unlock: %v", err)
	}
	if _, ok := fake.LockOwner(lockName); ok {
		t.Fatal("lock still present after A Unlock")
	}
	if ok, err := stB.TryLock(ctx, lockName); err != nil || !ok {
		t.Fatalf("B TryLock after A Unlock = %v, %v; want true, nil", ok, err)
	}
	if owner, _ := fake.LockOwner(lockName); owner != "token-b" {
		t.Fatalf("lock owner = %q, want token-b", owner)
	}
	if err := stB.Unlock(ctx, lockName); err != nil {
		t.Fatalf("B Unlock: %v", err)
	}

	// Same-instance contention waits locally without hammering the API.
	localName := "issue_cert_local.test"
	if err := stA.Lock(ctx, localName); err != nil {
		t.Fatalf("A local Lock: %v", err)
	}
	fake.ResetRequests()
	localCtx, cancelLocal := context.WithTimeout(ctx, 60*time.Millisecond)
	err = stA.Lock(localCtx, localName)
	cancelLocal()
	if !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("same-instance Lock err = %v, want context.DeadlineExceeded", err)
	}
	if fake.RequestCount() != 0 {
		t.Fatalf("same-instance wait sent %d API requests, want 0", fake.RequestCount())
	}
	if err := stA.Unlock(ctx, localName); err != nil {
		t.Fatalf("A local Unlock: %v", err)
	}

	// A canceled context must not acquire a free lock.
	canceled, cancelCanceled := context.WithCancel(ctx)
	cancelCanceled()
	if err := stB.Lock(canceled, "issue_cert_canceled.test"); !errors.Is(err, context.Canceled) {
		t.Fatalf("canceled Lock err = %v, want context.Canceled", err)
	}
}

func TestStorageUnlockOnlyOwnLock(t *testing.T) {
	fake := certstoretest.New(t, certstoretest.Options{Tokens: []string{"token-a", "token-b"}})
	stA := newTestStorage(t, fake.URL, "token-a", t.TempDir())
	stB := newTestStorage(t, fake.URL, "token-b", t.TempDir())
	ctx := context.Background()
	lockName := "issue_cert_owned.test"
	if err := stA.Lock(ctx, lockName); err != nil {
		t.Fatalf("A Lock: %v", err)
	}
	fake.ResetRequests()
	if err := stB.Unlock(ctx, lockName); err != nil {
		t.Fatalf("B Unlock: %v", err)
	}
	if fake.RequestCount() != 0 {
		t.Fatalf("non-owner Unlock sent %d API requests, want 0", fake.RequestCount())
	}
	if owner, ok := fake.LockOwner(lockName); !ok || owner != "token-a" {
		t.Fatalf("lock owner after B Unlock = %q, %v; want token-a", owner, ok)
	}
	if err := stB.Unlock(ctx, "never-held"); err != nil {
		t.Fatalf("Unlock never-held: %v", err)
	}
	if err := stA.Unlock(ctx, lockName); err != nil {
		t.Fatalf("A Unlock: %v", err)
	}
	if _, ok := fake.LockOwner(lockName); ok {
		t.Fatal("lock still present after owner Unlock")
	}
}

func TestStorageLockHeartbeat(t *testing.T) {
	fake := certstoretest.New(t, certstoretest.Options{Tokens: []string{"token-a", "token-b"}})
	stA := newTestStorage(t, fake.URL, "token-a", t.TempDir(), func(o *StorageOptions) {
		o.LockTTL = 150 * time.Millisecond
		o.HeartbeatInterval = 30 * time.Millisecond
	})
	stB := newTestStorage(t, fake.URL, "token-b", t.TempDir())
	ctx := context.Background()
	lockName := "issue_cert_heartbeat.test"
	if err := stA.Lock(ctx, lockName); err != nil {
		t.Fatalf("A Lock: %v", err)
	}
	time.Sleep(450 * time.Millisecond)
	if ok, err := stB.TryLock(ctx, lockName); err != nil || ok {
		t.Fatalf("B TryLock after 3 TTLs = %v, %v; want false, nil (heartbeat kept lock)", ok, err)
	}
	if owner, ok := fake.LockOwner(lockName); !ok || owner != "token-a" {
		t.Fatalf("lock owner = %q, %v; want token-a", owner, ok)
	}
	if err := stA.Unlock(ctx, lockName); err != nil {
		t.Fatalf("A Unlock: %v", err)
	}
	fake.ResetRequests()
	time.Sleep(120 * time.Millisecond)
	if fake.RequestCount() != 0 {
		t.Fatalf("heartbeat kept sending %d requests after Unlock", fake.RequestCount())
	}
}

func TestStorageRenewLockLeaseAndLostLock(t *testing.T) {
	fake := certstoretest.New(t, certstoretest.Options{Tokens: []string{"token-a"}})
	st := newTestStorage(t, fake.URL, "token-a", t.TempDir(), func(o *StorageOptions) {
		o.LockTTL = 2 * time.Second
		o.HeartbeatInterval = 10 * time.Second
	})
	ctx := context.Background()
	if err := st.RenewLockLease(ctx, "missing", time.Second); !errors.Is(err, ErrLockNotHeld) {
		t.Fatalf("RenewLockLease missing = %v, want ErrLockNotHeld", err)
	}
	if err := st.Lock(ctx, "lease"); err != nil {
		t.Fatalf("Lock: %v", err)
	}
	fake.ResetRequests()
	if err := st.RenewLockLease(ctx, "lease", 5*time.Second); err != nil {
		t.Fatalf("RenewLockLease: %v", err)
	}
	records := fake.Requests()
	foundRenew := false
	for _, rec := range records {
		if rec.Op == "renew" {
			if ttl, ok := rec.Body["ttlMs"].(float64); ok && ttl == 5000 {
				foundRenew = true
			}
		}
	}
	if !foundRenew {
		t.Fatalf("RenewLockLease did not send renew ttlMs=5000: %v", records)
	}
	fake.ExpireLock("lease")
	err := st.RenewLockLease(ctx, "lease", 5*time.Second)
	if !errors.Is(err, ErrLockLost) {
		t.Fatalf("RenewLockLease after lock loss = %v, want ErrLockLost", err)
	}
	if st.hasLocalLock("lease") {
		t.Fatal("local lock state retained after lost lease")
	}
	if err := st.RenewLockLease(ctx, "lease", 5*time.Second); !errors.Is(err, ErrLockNotHeld) {
		t.Fatalf("second RenewLockLease after loss = %v, want ErrLockNotHeld", err)
	}
	if ok, err := st.TryLock(ctx, "lease"); err != nil || !ok {
		t.Fatalf("TryLock after lost lease = %v, %v; want true, nil", ok, err)
	}
	if err := st.Unlock(ctx, "lease"); err != nil {
		t.Fatalf("Unlock: %v", err)
	}

	// The background heartbeat detects a lost lease and releases local state.
	stHB := newTestStorage(t, fake.URL, "token-a", t.TempDir(), func(o *StorageOptions) {
		o.LockTTL = 2 * time.Second
		o.HeartbeatInterval = 20 * time.Millisecond
	})
	if err := stHB.Lock(ctx, "hb"); err != nil {
		t.Fatalf("HB Lock: %v", err)
	}
	fake.ExpireLock("hb")
	deadline := time.Now().Add(600 * time.Millisecond)
	acquired := false
	for time.Now().Before(deadline) {
		if ok, err := stHB.TryLock(ctx, "hb"); err == nil && ok {
			acquired = true
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	if !acquired {
		t.Fatal("heartbeat did not release local state after losing the lease")
	}
	if err := stHB.Unlock(ctx, "hb"); err != nil {
		t.Fatalf("HB Unlock: %v", err)
	}
}

func TestStorageTwoInstancesSharedChallenge(t *testing.T) {
	fake := certstoretest.New(t, certstoretest.Options{
		Tokens: []string{"token-a", "token-b"},
		ACL:    certstoretest.AllowPrefixes("acme", "certificates"),
	})
	stA := newTestStorage(t, fake.URL, "token-a", t.TempDir())
	stB := newTestStorage(t, fake.URL, "token-b", t.TempDir())
	ctx := context.Background()

	challengeKey := "acme/acme.example/challenge_tokens/example.test.json"
	challenge := []byte(`{"challenge":{"token":"tok","keyAuth":"tok.thumbprint"}}`)
	if err := stA.Store(ctx, challengeKey, challenge); err != nil {
		t.Fatalf("A Store challenge: %v", err)
	}
	if _, hit, err := stB.cache.Get(challengeKey); err != nil || hit {
		t.Fatalf("B cache unexpectedly has challenge before load: hit=%v err=%v", hit, err)
	}
	fake.ResetRequests()
	got, err := stB.Load(ctx, challengeKey)
	if err != nil {
		t.Fatalf("B Load challenge: %v", err)
	}
	if string(got) != string(challenge) {
		t.Fatalf("B challenge = %q, want %q", got, challenge)
	}
	if fake.RequestCount() != 1 {
		t.Fatalf("B Load sent %d API requests, want 1", fake.RequestCount())
	}
	fake.ResetRequests()
	if _, err := stB.Load(ctx, challengeKey); err != nil {
		t.Fatalf("B second Load: %v", err)
	}
	if fake.RequestCount() != 0 {
		t.Fatalf("B second Load sent %d API requests, want 0", fake.RequestCount())
	}

	issuerKey := "acme.example"
	sitePrefix := "certificates/" + issuerKey + "/example.test"
	certKey := sitePrefix + "/example.test.crt"
	keyKey := sitePrefix + "/example.test.key"
	metaKey := sitePrefix + "/example.test.json"
	for _, kv := range []struct {
		key   string
		value []byte
	}{
		{certKey, []byte("CERT")},
		{keyKey, []byte("PRIVATE-KEY")},
		{metaKey, []byte("META")},
	} {
		if err := stA.Store(ctx, kv.key, kv.value); err != nil {
			t.Fatalf("A Store(%q): %v", kv.key, err)
		}
	}
	keys, err := stB.List(ctx, sitePrefix, true)
	if err != nil {
		t.Fatalf("B List cert site: %v", err)
	}
	for _, want := range []string{certKey, keyKey, metaKey} {
		if !contains(keys, want) {
			t.Errorf("B List missing %q in %v", want, keys)
		}
	}
	got, err = stB.Load(ctx, certKey)
	if err != nil || string(got) != "CERT" {
		t.Fatalf("B Load cert = %q, %v", got, err)
	}
	info, err := stB.Stat(ctx, certKey)
	if err != nil || info.Key != certKey || info.Size != 4 || !info.IsTerminal {
		t.Fatalf("B Stat cert = %+v, %v", info, err)
	}

	// Locks are mutually exclusive across the two instances.
	lockName := "issue_cert_example.test"
	if err := stA.Lock(ctx, lockName); err != nil {
		t.Fatalf("A Lock: %v", err)
	}
	if ok, err := stB.TryLock(ctx, lockName); err != nil || ok {
		t.Fatalf("B TryLock while A holds = %v, %v; want false, nil", ok, err)
	}
	if err := stA.Unlock(ctx, lockName); err != nil {
		t.Fatalf("A Unlock: %v", err)
	}
	if ok, err := stB.TryLock(ctx, lockName); err != nil || !ok {
		t.Fatalf("B TryLock after A Unlock = %v, %v; want true, nil", ok, err)
	}
	if err := stB.Unlock(ctx, lockName); err != nil {
		t.Fatalf("B Unlock: %v", err)
	}
}

func TestStorageContextCancellation(t *testing.T) {
	fake := certstoretest.New(t, certstoretest.Options{Tokens: []string{"tok"}})
	st := newTestStorage(t, fake.URL, "tok", t.TempDir())
	canceled, cancel := context.WithCancel(context.Background())
	cancel()
	key := "acme/issuer/users/u.json"
	if err := st.Store(canceled, key, []byte("x")); !errors.Is(err, context.Canceled) {
		t.Errorf("Store canceled = %v, want context.Canceled", err)
	}
	if _, err := st.Load(canceled, key); !errors.Is(err, context.Canceled) {
		t.Errorf("Load canceled = %v, want context.Canceled", err)
	}
	if err := st.Delete(canceled, key); !errors.Is(err, context.Canceled) {
		t.Errorf("Delete canceled = %v, want context.Canceled", err)
	}
	if _, err := st.List(canceled, "acme", true); !errors.Is(err, context.Canceled) {
		t.Errorf("List canceled = %v, want context.Canceled", err)
	}
	if _, err := st.Stat(canceled, key); !errors.Is(err, context.Canceled) {
		t.Errorf("Stat canceled = %v, want context.Canceled", err)
	}
	if st.Exists(canceled, key) {
		t.Error("Exists canceled = true, want false")
	}
	if err := st.Lock(canceled, "canceled"); !errors.Is(err, context.Canceled) {
		t.Errorf("Lock canceled = %v, want context.Canceled", err)
	}
	if ok, err := st.TryLock(canceled, "canceled"); !errors.Is(err, context.Canceled) || ok {
		t.Errorf("TryLock canceled = %v, %v; want false, context.Canceled", ok, err)
	}
	if fake.RequestCount() != 0 {
		t.Fatalf("canceled operations sent %d API requests", fake.RequestCount())
	}
}

func TestStorageCloseReleasesLocks(t *testing.T) {
	fake := certstoretest.New(t, certstoretest.Options{Tokens: []string{"tok"}})
	st := newTestStorage(t, fake.URL, "tok", t.TempDir(), func(o *StorageOptions) {
		o.LockTTL = 200 * time.Millisecond
		o.HeartbeatInterval = 20 * time.Millisecond
	})
	ctx := context.Background()
	if err := st.Lock(ctx, "close-lock"); err != nil {
		t.Fatalf("Lock: %v", err)
	}
	if _, ok := fake.LockOwner("close-lock"); !ok {
		t.Fatal("lock missing before Close")
	}
	if err := st.Close(); err != nil {
		t.Fatalf("Close: %v", err)
	}
	if _, ok := fake.LockOwner("close-lock"); ok {
		t.Fatal("Close did not release held lock")
	}
	if err := st.Close(); err != nil {
		t.Fatalf("second Close: %v", err)
	}
	if err := st.Lock(ctx, "after-close"); err == nil {
		t.Error("Lock after Close succeeded, want error")
	}
	if ok, err := st.TryLock(ctx, "after-close"); err == nil || ok {
		t.Fatalf("TryLock after Close = %v, %v; want false, error", ok, err)
	}
	fake.ResetRequests()
	time.Sleep(80 * time.Millisecond)
	if fake.RequestCount() != 0 {
		t.Fatalf("heartbeat sent %d requests after Close", fake.RequestCount())
	}
}

func contains(values []string, want string) bool {
	for _, value := range values {
		if value == want {
			return true
		}
	}
	return false
}
