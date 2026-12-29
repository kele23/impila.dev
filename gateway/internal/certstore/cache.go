package certstore

import (
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path"
	"path/filepath"
	"sort"
	"strings"
	"time"

	"github.com/caddyserver/certmagic"
)

// Cache is a local disk cache for the Impila shared certificate store. Keys
// are mapped to safe filenames under a root directory using per-segment
// encoding, so no key can escape the directory or create "." / ".." entries.
// All operations run through an os.Root, which rejects paths escaping the
// cache root even through symbolic links; we additionally refuse to follow
// symlinks inside the cache.
type Cache struct {
	root *os.Root
}

// OpenCache opens (creating it if needed) the cache directory.
func OpenCache(dir string) (*Cache, error) {
	if strings.TrimSpace(dir) == "" {
		return nil, errors.New("certstore: cache_dir is empty")
	}
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return nil, fmt.Errorf("certstore: create cache_dir: %w", err)
	}
	root, err := os.OpenRoot(dir)
	if err != nil {
		return nil, fmt.Errorf("certstore: open cache_dir: %w", err)
	}
	return &Cache{root: root}, nil
}

// Close releases the cache root directory handle.
func (c *Cache) Close() error {
	if c == nil || c.root == nil {
		return nil
	}
	return c.root.Close()
}

// checkNoSymlinks walks every existing component of rel under the cache root
// and rejects symlinks and non-directory parents.
func (c *Cache) checkNoSymlinks(rel string) error {
	parts := strings.Split(rel, "/")
	cur := ""
	for i, part := range parts {
		if cur == "" {
			cur = part
		} else {
			cur += "/" + part
		}
		fi, err := c.root.Lstat(filepath.FromSlash(cur))
		if err != nil {
			if errors.Is(err, fs.ErrNotExist) {
				return nil
			}
			return err
		}
		if fi.Mode()&os.ModeSymlink != 0 {
			return fmt.Errorf("certstore: cache path component %q is a symlink", cur)
		}
		if i < len(parts)-1 && !fi.IsDir() {
			return fmt.Errorf("certstore: cache path component %q is not a directory", cur)
		}
	}
	return nil
}

// Get returns the cached value for key. The boolean reports a cache hit.
func (c *Cache) Get(key string) ([]byte, bool, error) {
	rel, err := encodeKey(key)
	if err != nil {
		return nil, false, err
	}
	if err := c.checkNoSymlinks(rel); err != nil {
		return nil, false, err
	}
	f, err := c.root.Open(filepath.FromSlash(rel))
	if err != nil {
		if errors.Is(err, fs.ErrNotExist) {
			return nil, false, nil
		}
		return nil, false, err
	}
	defer f.Close()
	fi, err := f.Stat()
	if err != nil {
		return nil, false, err
	}
	if fi.IsDir() {
		return nil, false, nil
	}
	data, err := io.ReadAll(f)
	if err != nil {
		return nil, false, err
	}
	return data, true, nil
}

// Put atomically writes value at key using a temp file in the same directory
// followed by a rename.
func (c *Cache) Put(key string, value []byte) error {
	rel, err := encodeKey(key)
	if err != nil {
		return err
	}
	if err := c.checkNoSymlinks(rel); err != nil {
		return err
	}
	dir := path.Dir(rel)
	if dir != "." {
		if err := c.root.MkdirAll(filepath.FromSlash(dir), 0o700); err != nil {
			return fmt.Errorf("certstore: create cache directory: %w", err)
		}
		if err := c.checkNoSymlinks(rel); err != nil {
			return err
		}
	}
	tmpRel := path.Join(dir, randomTempName())
	tmpPath := filepath.FromSlash(tmpRel)
	f, err := c.root.OpenFile(tmpPath, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
	if err != nil {
		return fmt.Errorf("certstore: create cache temp file: %w", err)
	}
	removeTemp := true
	defer func() {
		if removeTemp {
			_ = c.root.Remove(tmpPath)
		}
	}()
	if _, err := f.Write(value); err != nil {
		_ = f.Close()
		return fmt.Errorf("certstore: write cache temp file: %w", err)
	}
	if err := f.Close(); err != nil {
		return fmt.Errorf("certstore: close cache temp file: %w", err)
	}
	if err := c.root.Rename(tmpPath, filepath.FromSlash(rel)); err != nil {
		return fmt.Errorf("certstore: commit cache file: %w", err)
	}
	removeTemp = false
	return nil
}

func randomTempName() string {
	var b [8]byte
	if _, err := rand.Read(b[:]); err == nil {
		return tempFilePrefix + hex.EncodeToString(b[:])
	}
	return fmt.Sprintf("%s%d", tempFilePrefix, time.Now().UnixNano())
}

// Delete removes the value at key, or every cached key under key when key is
// a prefix. Missing keys are not an error.
func (c *Cache) Delete(key string) error {
	rel, err := encodeKey(key)
	if err != nil {
		return err
	}
	if err := c.checkNoSymlinks(rel); err != nil {
		return err
	}
	if err := c.root.RemoveAll(filepath.FromSlash(rel)); err != nil && !errors.Is(err, fs.ErrNotExist) {
		return err
	}
	// Prune empty ancestor directories so offline listings do not report
	// directory keys that no longer have any values below them.
	for dir := path.Dir(rel); dir != "." && dir != "/" && dir != ""; dir = path.Dir(dir) {
		if err := c.root.Remove(filepath.FromSlash(dir)); err != nil {
			break
		}
	}
	return nil
}

// Exists reports whether key is cached as a file or directory prefix.
func (c *Cache) Exists(key string) bool {
	rel, err := encodeKey(key)
	if err != nil {
		return false
	}
	if err := c.checkNoSymlinks(rel); err != nil {
		return false
	}
	fi, err := c.root.Lstat(filepath.FromSlash(rel))
	return err == nil && fi.Mode()&os.ModeSymlink == 0
}

// Stat returns information about a cached key.
func (c *Cache) Stat(key string) (certmagic.KeyInfo, error) {
	rel, err := encodeKey(key)
	if err != nil {
		return certmagic.KeyInfo{}, err
	}
	if err := c.checkNoSymlinks(rel); err != nil {
		return certmagic.KeyInfo{}, err
	}
	fi, err := c.root.Lstat(filepath.FromSlash(rel))
	if err != nil {
		return certmagic.KeyInfo{}, err
	}
	if fi.Mode()&os.ModeSymlink != 0 {
		return certmagic.KeyInfo{}, fs.ErrNotExist
	}
	return certmagic.KeyInfo{
		Key:        key,
		Modified:   fi.ModTime(),
		Size:       fi.Size(),
		IsTerminal: !fi.IsDir(),
	}, nil
}

// List returns the cached keys under prefix following certmagic List
// semantics: immediate children when recursive is false, all descendants when
// recursive is true. Intermediate directory prefixes are included, like
// certmagic's FileStorage. Keys are sorted.
func (c *Cache) List(prefix string, recursive bool) ([]string, error) {
	if err := validateKey(prefix, true); err != nil {
		return nil, err
	}
	var relPrefix string
	parentKey := ""
	if prefix != "" {
		enc, err := encodeKey(prefix)
		if err != nil {
			return nil, err
		}
		relPrefix = enc
		parentKey = prefix
		if err := c.checkNoSymlinks(relPrefix); err != nil {
			return nil, err
		}
		fi, err := c.root.Lstat(filepath.FromSlash(relPrefix))
		if err != nil {
			return nil, err
		}
		if fi.Mode()&os.ModeSymlink != 0 {
			return nil, fmt.Errorf("certstore: cache path %q is a symlink", relPrefix)
		}
		if !fi.IsDir() {
			return []string{}, nil
		}
	}
	keys := make([]string, 0)
	if err := c.listDir(relPrefix, parentKey, recursive, &keys); err != nil {
		return nil, err
	}
	sort.Strings(keys)
	return keys, nil
}

func (c *Cache) listDir(relDir string, parentKey string, recursive bool, keys *[]string) error {
	dirPath := filepath.FromSlash(relDir)
	if relDir == "" {
		dirPath = "."
	}
	f, err := c.root.Open(dirPath)
	if err != nil {
		return err
	}
	entries, readErr := f.ReadDir(-1)
	closeErr := f.Close()
	if readErr != nil {
		return readErr
	}
	if closeErr != nil {
		return closeErr
	}
	for _, entry := range entries {
		name := entry.Name()
		if strings.HasPrefix(name, tempFilePrefix) {
			continue
		}
		if entry.Type()&os.ModeSymlink != 0 {
			continue
		}
		seg, ok := decodeSegment(name)
		if !ok {
			continue
		}
		childKey := seg
		if parentKey != "" {
			childKey = parentKey + "/" + seg
		}
		childRel := name
		if relDir != "" {
			childRel = relDir + "/" + name
		}
		switch {
		case entry.IsDir():
			*keys = append(*keys, childKey)
			if recursive {
				if err := c.listDir(childRel, childKey, recursive, keys); err != nil {
					return err
				}
			}
		case entry.Type().IsRegular():
			*keys = append(*keys, childKey)
		}
	}
	return nil
}
