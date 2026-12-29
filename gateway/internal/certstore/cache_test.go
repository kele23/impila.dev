package certstore

import (
	"bytes"
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
)

func TestStorageKeyMapping(t *testing.T) {
	valid := []string{
		"foo",
		"acme/issuer/users/alice@example.test/account.json",
		"acme/issuer/challenge_tokens/example.test.json",
		"certificates/acme.example/example.test/example.test.crt",
		"certificates/acme.example/wildcard_.example.test/wildcard_.example.test.key",
		"acme/issuer/users/a b+c:d*e%f.json",
		"acme/issuer/ünicode.json",
		"acme/sb",
		"acme/eb",
		"acme/eA",
		"acme/s",
	}
	seen := make(map[string]string, len(valid))
	for _, key := range valid {
		enc, err := encodeKey(key)
		if err != nil {
			t.Fatalf("encodeKey(%q): %v", key, err)
		}
		if enc == "" || strings.HasPrefix(enc, "/") || strings.HasSuffix(enc, "/") {
			t.Fatalf("encodeKey(%q) = %q, invalid relative path", key, enc)
		}
		for _, seg := range strings.Split(enc, "/") {
			if seg == "" || seg == "." || seg == ".." {
				t.Fatalf("encodeKey(%q) = %q has unsafe segment %q", key, enc, seg)
			}
			if seg[0] != 's' && seg[0] != 'e' {
				t.Fatalf("encodeKey(%q) segment %q lacks marker", key, seg)
			}
			for i := 0; i < len(seg); i++ {
				c := seg[i]
				if (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c == '.' || c == '_' || c == '-' {
					continue
				}
				t.Fatalf("encodeKey(%q) segment %q has unsafe byte %q", key, seg, c)
			}
		}
		dec, ok := decodeKey(enc)
		if !ok || dec != key {
			t.Fatalf("decodeKey(%q) = %q, %v; want %q, true", enc, dec, ok, key)
		}
		if prev, ok := seen[enc]; ok {
			t.Fatalf("encodeKey collision: %q and %q both -> %q", prev, key, enc)
		}
		seen[enc] = key
	}

	invalidKeys := []string{
		"",
		"/absolute",
		"trailing/",
		"a//b",
		"a/./b",
		"a/../b",
		"..",
		".",
		"a\\b",
		"a/\x00b",
		"a/\x7fb",
	}
	for _, key := range invalidKeys {
		if err := validateKey(key, false); err == nil {
			t.Errorf("validateKey(%q) succeeded, want error", key)
		}
		if _, err := encodeKey(key); err == nil {
			t.Errorf("encodeKey(%q) succeeded, want error", key)
		}
	}
	if err := validateKey("", true); err != nil {
		t.Errorf("validateKey(\"\", true) = %v, want nil", err)
	}
	if _, err := encodeKey(""); err == nil {
		t.Error("encodeKey(\"\") succeeded, want error")
	}
}

func TestCachePutGetDelete(t *testing.T) {
	dir := t.TempDir()
	cache, err := OpenCache(dir)
	if err != nil {
		t.Fatalf("OpenCache: %v", err)
	}
	defer cache.Close()

	key := "acme/issuer/users/alice@example.test/account.json"
	value := []byte("account-json")
	if err := cache.Put(key, value); err != nil {
		t.Fatalf("Put: %v", err)
	}
	got, hit, err := cache.Get(key)
	if err != nil || !hit || !bytes.Equal(got, value) {
		t.Fatalf("Get = %q, %v, %v; want %q, true, nil", got, hit, err, value)
	}
	if !cache.Exists(key) {
		t.Error("Exists(key) = false, want true")
	}
	if !cache.Exists("acme/issuer/users/alice@example.test") {
		t.Error("Exists(parent prefix) = false, want true")
	}
	info, err := cache.Stat(key)
	if err != nil {
		t.Fatalf("Stat: %v", err)
	}
	if info.Key != key || info.Size != int64(len(value)) || !info.IsTerminal || info.Modified.IsZero() {
		t.Fatalf("Stat = %+v", info)
	}
	dirInfo, err := cache.Stat("acme/issuer/users/alice@example.test")
	if err != nil {
		t.Fatalf("Stat dir: %v", err)
	}
	if dirInfo.IsTerminal {
		t.Fatalf("Stat dir IsTerminal = true, want false")
	}
	if _, err := cache.Stat("acme/missing"); !errors.Is(err, fs.ErrNotExist) {
		t.Fatalf("Stat missing err = %v, want fs.ErrNotExist", err)
	}

	keys, err := cache.List("acme/issuer", false)
	if err != nil {
		t.Fatalf("List non-recursive: %v", err)
	}
	if len(keys) != 1 || keys[0] != "acme/issuer/users" {
		t.Fatalf("List non-recursive = %v, want [acme/issuer/users]", keys)
	}
	keys, err = cache.List("acme/issuer", true)
	if err != nil {
		t.Fatalf("List recursive: %v", err)
	}
	wantRecursive := []string{
		"acme/issuer/users",
		"acme/issuer/users/alice@example.test",
		"acme/issuer/users/alice@example.test/account.json",
	}
	if len(keys) != len(wantRecursive) {
		t.Fatalf("List recursive = %v, want %v", keys, wantRecursive)
	}
	for i := range wantRecursive {
		if keys[i] != wantRecursive[i] {
			t.Fatalf("List recursive[%d] = %q, want %q", i, keys[i], wantRecursive[i])
		}
	}

	newValue := []byte("updated-account-json")
	if err := cache.Put(key, newValue); err != nil {
		t.Fatalf("Put overwrite: %v", err)
	}
	got, hit, err = cache.Get(key)
	if err != nil || !hit || !bytes.Equal(got, newValue) {
		t.Fatalf("Get after overwrite = %q, %v, %v", got, hit, err)
	}
	checkCacheEntries(t, dir)
	if err := cache.Delete(key); err != nil {
		t.Fatalf("Delete: %v", err)
	}
	if _, hit, err := cache.Get(key); err != nil || hit {
		t.Fatalf("Get after delete = hit %v, err %v; want miss", hit, err)
	}
	if err := cache.Delete(key); err != nil {
		t.Fatalf("Delete missing: %v", err)
	}

	prefix := "certificates/issuer/example.test"
	if err := cache.Put(prefix+"/example.test.crt", []byte("crt")); err != nil {
		t.Fatalf("Put crt: %v", err)
	}
	if err := cache.Put(prefix+"/example.test.key", []byte("key")); err != nil {
		t.Fatalf("Put key: %v", err)
	}
	if err := cache.Delete(prefix); err != nil {
		t.Fatalf("Delete prefix: %v", err)
	}
	if cache.Exists(prefix) {
		t.Fatal("prefix exists after prefix delete")
	}
	keys, err = cache.List("certificates", true)
	if err != nil && !errors.Is(err, fs.ErrNotExist) {
		t.Fatalf("List after prefix delete: %v", err)
	}
	if len(keys) != 0 {
		t.Fatalf("List after prefix delete = %v, want empty", keys)
	}

	checkCacheEntries(t, dir)
}

func checkCacheEntries(t *testing.T, dir string) {
	t.Helper()
	err := filepath.WalkDir(dir, func(path string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if strings.HasPrefix(d.Name(), tempFilePrefix) {
			t.Errorf("leftover temp file %q", path)
		}
		if path == dir {
			return nil
		}
		info, err := d.Info()
		if err != nil {
			return err
		}
		if info.Mode().Perm()&0o077 != 0 {
			t.Errorf("cache entry %q has group/other permissions %v", path, info.Mode().Perm())
		}
		return nil
	})
	if err != nil {
		t.Fatalf("walk cache: %v", err)
	}
}

func TestCacheTraversalAndSymlinkSafety(t *testing.T) {
	dir := t.TempDir()
	cache, err := OpenCache(dir)
	if err != nil {
		t.Fatalf("OpenCache: %v", err)
	}
	defer cache.Close()

	outside := t.TempDir()
	secretPath := filepath.Join(outside, "secret")
	if err := os.WriteFile(secretPath, []byte("secret"), 0o600); err != nil {
		t.Fatalf("write secret: %v", err)
	}

	// A symlinked cache entry must never be read or overwritten.
	escapeRel, err := encodeKey("escape")
	if err != nil {
		t.Fatalf("encodeKey escape: %v", err)
	}
	if err := os.Symlink(secretPath, filepath.Join(dir, filepath.FromSlash(escapeRel))); err != nil {
		t.Fatalf("symlink escape: %v", err)
	}
	if data, hit, err := cache.Get("escape"); err == nil || hit {
		t.Fatalf("Get through symlink = %q, %v, %v; want error or miss", data, hit, err)
	}
	if cache.Exists("escape") {
		t.Error("Exists through symlink = true, want false")
	}
	if _, err := cache.Stat("escape"); err == nil {
		t.Error("Stat through symlink succeeded, want error")
	}
	if err := cache.Put("escape", []byte("overwritten")); err == nil {
		t.Error("Put through symlink succeeded, want error")
	}
	if err := cache.Delete("escape"); err == nil {
		t.Error("Delete through symlink succeeded, want error")
	}
	if got, err := os.ReadFile(secretPath); err != nil || string(got) != "secret" {
		t.Fatalf("outside file changed to %q, %v", got, err)
	}

	// A symlinked directory must not be traversed either.
	dirRel, err := encodeKey("dir")
	if err != nil {
		t.Fatalf("encodeKey dir: %v", err)
	}
	if err := os.Symlink(outside, filepath.Join(dir, filepath.FromSlash(dirRel))); err != nil {
		t.Fatalf("symlink dir: %v", err)
	}
	if err := cache.Put("dir/file", []byte("nested")); err == nil {
		t.Error("Put below symlinked directory succeeded, want error")
	}
	if _, hit, err := cache.Get("dir/secret"); err == nil && hit {
		t.Fatal("Get below symlinked directory returned data")
	}
	if err := cache.Delete("dir/file"); err == nil {
		t.Error("Delete below symlinked directory succeeded, want error")
	}
	if _, err := os.Stat(secretPath); err != nil {
		t.Fatalf("outside directory damaged: %v", err)
	}

	// A symlink to another file inside the cache is rejected too.
	if err := cache.Put("real", []byte("real-value")); err != nil {
		t.Fatalf("Put real: %v", err)
	}
	realRel, _ := encodeKey("real")
	aliasRel, _ := encodeKey("alias")
	if err := os.Symlink(filepath.Join(dir, filepath.FromSlash(realRel)), filepath.Join(dir, filepath.FromSlash(aliasRel))); err != nil {
		t.Fatalf("symlink alias: %v", err)
	}
	if data, hit, err := cache.Get("alias"); err == nil || hit {
		t.Fatalf("Get alias = %q, %v, %v; want error or miss", data, hit, err)
	}

	// Plain traversal keys are rejected before touching the filesystem.
	for _, key := range []string{"../escape", "a/../../escape", "/absolute", "a\\b", "a/./b", "", "a//b"} {
		if _, _, err := cache.Get(key); err == nil {
			t.Errorf("Get(%q) succeeded, want error", key)
		}
		if err := cache.Put(key, []byte("x")); err == nil {
			t.Errorf("Put(%q) succeeded, want error", key)
		}
		if err := cache.Delete(key); err == nil {
			t.Errorf("Delete(%q) succeeded, want error", key)
		}
		if cache.Exists(key) {
			t.Errorf("Exists(%q) = true, want false", key)
		}
	}

	if _, err := OpenCache(""); err == nil {
		t.Error("OpenCache(\"\") succeeded, want error")
	}
}

func TestCacheListSemantics(t *testing.T) {
	dir := t.TempDir()
	cache, err := OpenCache(dir)
	if err != nil {
		t.Fatalf("OpenCache: %v", err)
	}
	defer cache.Close()
	keys := []string{
		"acme/a/users/u.json",
		"acme/a/challenge_tokens/d.json",
		"certificates/i/example.test/example.test.crt",
		"certificates/i/example.test/example.test.key",
	}
	for _, key := range keys {
		if err := cache.Put(key, []byte(key)); err != nil {
			t.Fatalf("Put(%q): %v", key, err)
		}
	}
	cases := []struct {
		prefix    string
		recursive bool
		want      []string
	}{
		{"acme", false, []string{"acme/a"}},
		{"acme", true, []string{
			"acme/a",
			"acme/a/challenge_tokens",
			"acme/a/challenge_tokens/d.json",
			"acme/a/users",
			"acme/a/users/u.json",
		}},
		{"acme/a", false, []string{"acme/a/challenge_tokens", "acme/a/users"}},
		{"", false, []string{"acme", "certificates"}},
		{"certificates/i/example.test", true, []string{
			"certificates/i/example.test/example.test.crt",
			"certificates/i/example.test/example.test.key",
		}},
		{"acme/a/users/u.json", true, nil},
	}
	for _, tc := range cases {
		got, err := cache.List(tc.prefix, tc.recursive)
		if err != nil {
			t.Fatalf("List(%q, %v): %v", tc.prefix, tc.recursive, err)
		}
		if len(got) != len(tc.want) {
			t.Fatalf("List(%q, %v) = %v, want %v", tc.prefix, tc.recursive, got, tc.want)
		}
		for i := range tc.want {
			if got[i] != tc.want[i] {
				t.Fatalf("List(%q, %v)[%d] = %q, want %q", tc.prefix, tc.recursive, i, got[i], tc.want[i])
			}
		}
	}
	if _, err := cache.List("missing", true); !errors.Is(err, fs.ErrNotExist) {
		t.Fatalf("List missing err = %v, want fs.ErrNotExist", err)
	}
	if _, err := cache.List("../bad", true); err == nil {
		t.Fatal("List traversal prefix succeeded, want error")
	}
}

func TestCacheConcurrentAtomicWrites(t *testing.T) {
	dir := t.TempDir()
	cache, err := OpenCache(dir)
	if err != nil {
		t.Fatalf("OpenCache: %v", err)
	}
	defer cache.Close()
	key := "certificates/issuer/example.test/example.test.crt"
	valueA := bytes.Repeat([]byte("a"), 64*1024)
	valueB := bytes.Repeat([]byte("b"), 64*1024)
	var wg sync.WaitGroup
	errCh := make(chan error, 32)
	for i := 0; i < 4; i++ {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			for j := 0; j < 10; j++ {
				value := valueA
				if (i+j)%2 == 1 {
					value = valueB
				}
				if err := cache.Put(key, value); err != nil {
					errCh <- err
					return
				}
				got, hit, err := cache.Get(key)
				if err != nil || !hit {
					errCh <- errors.New("Get miss during concurrent writes")
					return
				}
				if len(got) != len(valueA) || (got[0] != 'a' && got[0] != 'b') || !allSame(got) {
					errCh <- errors.New("Get observed partial or corrupt value")
					return
				}
			}
		}(i)
	}
	wg.Wait()
	close(errCh)
	for err := range errCh {
		t.Fatalf("concurrent cache write: %v", err)
	}
	if err := filepath.WalkDir(dir, func(path string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if strings.HasPrefix(d.Name(), tempFilePrefix) {
			t.Errorf("leftover temp file %q", path)
		}
		return nil
	}); err != nil {
		t.Fatalf("walk: %v", err)
	}
}

func allSame(data []byte) bool {
	for i := 1; i < len(data); i++ {
		if data[i] != data[0] {
			return false
		}
	}
	return true
}
