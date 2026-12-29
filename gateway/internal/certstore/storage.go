package certstore

import (
	"context"
	"errors"
	"fmt"
	"io/fs"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/caddyserver/certmagic"
	"go.uber.org/zap"
)

// Defaults used by NewStorage when options are left at zero.
const (
	DefaultLockTTL   = 60 * time.Second
	DefaultRetryBase = 200 * time.Millisecond
	DefaultRetryMax  = 2 * time.Second
)

// isLocalMetaKey reports whether key is one of CertMagic's top-level
// housekeeping keys: its storage self-check (rw_test_<n>) and the storage
// cleanup timestamp. The Impila ACL intentionally rejects top-level keys, so
// these are kept in the local cache only and never sent to the API. All
// certificate, account and challenge material uses the acme/ and
// certificates/ prefixes and always goes through the API.
func isLocalMetaKey(key string) bool {
	if key == "last_clean.json" || key == "instance.uuid" {
		return true
	}
	const prefix = "rw_test_"
	if !strings.HasPrefix(key, prefix) {
		return false
	}
	rest := key[len(prefix):]
	if rest == "" {
		return false
	}
	for i := 0; i < len(rest); i++ {
		if rest[i] < '0' || rest[i] > '9' {
			return false
		}
	}
	return true
}

// StorageOptions configures a Storage.
type StorageOptions struct {
	Client    *Client
	CacheDir  string
	LockTTL   time.Duration
	RetryBase time.Duration
	RetryMax  time.Duration
	// HeartbeatInterval overrides the lock renewal period (default LockTTL/3).
	HeartbeatInterval time.Duration
	Logger            *zap.Logger
}

type lockSlot struct {
	mu sync.Mutex
}

type heldLock struct {
	name        string
	ctx         context.Context
	cancel      context.CancelFunc
	done        chan struct{}
	released    chan struct{}
	releaseOnce sync.Once
	mu          sync.Mutex
	lost        atomic.Bool
}

func (l *heldLock) triggerRelease() {
	l.releaseOnce.Do(func() { close(l.released) })
}

// Storage implements certmagic.Storage, certmagic.Locker,
// certmagic.TryLocker and certmagic.LockLeaseRenewer on top of the Impila
// shared certificate store API and a local disk cache.
type Storage struct {
	client            *Client
	cache             *Cache
	lockTTL           time.Duration
	retryBase         time.Duration
	retryMax          time.Duration
	heartbeatInterval time.Duration
	log               *zap.Logger

	mu     sync.Mutex
	locks  map[string]*heldLock
	slots  map[string]*lockSlot
	closed bool
}

// NewStorage creates a Storage and opens (or creates) the local cache.
func NewStorage(opts StorageOptions) (*Storage, error) {
	if opts.Client == nil {
		return nil, errors.New("certstore: client is required")
	}
	if opts.CacheDir == "" {
		return nil, errors.New("certstore: cache_dir is required")
	}
	if opts.LockTTL < 0 {
		return nil, errors.New("certstore: lock ttl must not be negative")
	}
	cache, err := OpenCache(opts.CacheDir)
	if err != nil {
		return nil, err
	}
	lockTTL := opts.LockTTL
	if lockTTL == 0 {
		lockTTL = DefaultLockTTL
	}
	retryBase := opts.RetryBase
	if retryBase <= 0 {
		retryBase = DefaultRetryBase
	}
	retryMax := opts.RetryMax
	if retryMax <= 0 {
		retryMax = DefaultRetryMax
	}
	if retryMax < retryBase {
		retryMax = retryBase
	}
	heartbeat := opts.HeartbeatInterval
	if heartbeat <= 0 {
		heartbeat = lockTTL / 3
	}
	if heartbeat <= 0 {
		heartbeat = time.Millisecond
	}
	return &Storage{
		client:            opts.Client,
		cache:             cache,
		lockTTL:           lockTTL,
		retryBase:         retryBase,
		retryMax:          retryMax,
		heartbeatInterval: heartbeat,
		log:               opts.Logger,
		locks:             make(map[string]*heldLock),
		slots:             make(map[string]*lockSlot),
	}, nil
}

// Close stops all lock heartbeats, releases held locks (best effort) and closes
// the cache directory handle. It is safe to call more than once.
func (s *Storage) Close() error {
	s.mu.Lock()
	if s.closed {
		s.mu.Unlock()
		return nil
	}
	s.closed = true
	leases := make([]*heldLock, 0, len(s.locks))
	for name, l := range s.locks {
		leases = append(leases, l)
		delete(s.locks, name)
	}
	s.mu.Unlock()

	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	var firstErr error
	for _, l := range leases {
		l.cancel()
		<-l.done
		l.triggerRelease()
		l.mu.Lock()
		lost := l.lost.Load()
		var err error
		if !lost {
			err = s.client.Unlock(ctx, l.name)
		}
		l.mu.Unlock()
		if err != nil && firstErr == nil {
			firstErr = err
		}
	}
	if s.cache != nil {
		if err := s.cache.Close(); err != nil && firstErr == nil {
			firstErr = err
		}
	}
	return firstErr
}

// Store writes value at key: the API write happens first and must succeed;
// the local cache is updated best effort afterwards.
func (s *Storage) Store(ctx context.Context, key string, value []byte) error {
	if err := validateKey(key, false); err != nil {
		return err
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	if isLocalMetaKey(key) {
		return s.cache.Put(key, value)
	}
	if err := s.client.Store(ctx, key, value); err != nil {
		return err
	}
	if err := s.cache.Put(key, value); err != nil && s.log != nil {
		s.log.Warn("certstore cache write failed", zap.String("key", key), zap.Error(err))
	}
	return nil
}

// Load returns the value at key, serving cache hits without network access.
func (s *Storage) Load(ctx context.Context, key string) ([]byte, error) {
	if err := validateKey(key, false); err != nil {
		return nil, err
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if isLocalMetaKey(key) {
		data, hit, err := s.cache.Get(key)
		if err != nil {
			return nil, err
		}
		if !hit {
			return nil, fs.ErrNotExist
		}
		return data, nil
	}
	data, hit, err := s.cache.Get(key)
	if err == nil && hit {
		return data, nil
	}
	if err != nil && s.log != nil {
		s.log.Warn("certstore cache read failed", zap.String("key", key), zap.Error(err))
	}
	data, err = s.client.Load(ctx, key)
	if err != nil {
		return nil, err
	}
	if err := s.cache.Put(key, data); err != nil && s.log != nil {
		s.log.Warn("certstore cache write failed", zap.String("key", key), zap.Error(err))
	}
	return data, nil
}

// Delete removes key (or every key below a directory prefix) from the API and
// then from the local cache.
func (s *Storage) Delete(ctx context.Context, key string) error {
	if err := validateKey(key, false); err != nil {
		return err
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	if isLocalMetaKey(key) {
		return s.cache.Delete(key)
	}
	if err := s.client.Delete(ctx, key); err != nil {
		return err
	}
	if err := s.cache.Delete(key); err != nil {
		return fmt.Errorf("certstore: delete cached key: %w", err)
	}
	return nil
}

// Exists reports whether key exists, falling back to the cache when the API is
// unreachable.
func (s *Storage) Exists(ctx context.Context, key string) bool {
	if err := validateKey(key, false); err != nil {
		return false
	}
	if err := ctx.Err(); err != nil {
		return false
	}
	if isLocalMetaKey(key) {
		return s.cache.Exists(key)
	}
	exists, err := s.client.Exists(ctx, key)
	if err == nil {
		return exists
	}
	if ctx.Err() == nil && IsUnreachable(err) {
		return s.cache.Exists(key)
	}
	return false
}

// List returns the keys under prefix, falling back to the cache when the API
// is unreachable.
func (s *Storage) List(ctx context.Context, prefix string, recursive bool) ([]string, error) {
	if err := validateKey(prefix, true); err != nil {
		return nil, err
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if isLocalMetaKey(prefix) {
		return []string{}, nil
	}
	keys, err := s.client.List(ctx, prefix, recursive)
	if err == nil {
		return filterLocalMetaKeys(keys), nil
	}
	if ctx.Err() == nil && IsUnreachable(err) {
		cacheKeys, cacheErr := s.cache.List(prefix, recursive)
		if cacheErr == nil {
			return filterLocalMetaKeys(cacheKeys), nil
		}
		if errors.Is(cacheErr, fs.ErrNotExist) {
			return nil, fs.ErrNotExist
		}
	}
	return nil, err
}

// Stat returns metadata about key, falling back to the cache when the API is
// unreachable.
func (s *Storage) Stat(ctx context.Context, key string) (certmagic.KeyInfo, error) {
	if err := validateKey(key, false); err != nil {
		return certmagic.KeyInfo{}, err
	}
	if err := ctx.Err(); err != nil {
		return certmagic.KeyInfo{}, err
	}
	if isLocalMetaKey(key) {
		return s.cache.Stat(key)
	}
	info, err := s.client.Stat(ctx, key)
	if err == nil {
		keyName := info.Key
		if keyName == "" {
			keyName = key
		}
		return certmagic.KeyInfo{
			Key:        keyName,
			Modified:   info.Modified,
			Size:       info.Size,
			IsTerminal: info.IsTerminal,
		}, nil
	}
	if ctx.Err() == nil && IsUnreachable(err) {
		cached, cacheErr := s.cache.Stat(key)
		if cacheErr == nil {
			return cached, nil
		}
		if errors.Is(cacheErr, fs.ErrNotExist) {
			return certmagic.KeyInfo{}, fs.ErrNotExist
		}
	}
	return certmagic.KeyInfo{}, err
}

func (s *Storage) slot(name string) *lockSlot {
	s.mu.Lock()
	defer s.mu.Unlock()
	sl := s.slots[name]
	if sl == nil {
		sl = &lockSlot{}
		s.slots[name] = sl
	}
	return sl
}

func (s *Storage) hasLocalLock(name string) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.locks[name] != nil
}

func (s *Storage) isClosed() bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.closed
}

func (s *Storage) installLock(name string) (*heldLock, bool) {
	leaseCtx, cancel := context.WithCancel(context.Background())
	l := &heldLock{
		name:     name,
		ctx:      leaseCtx,
		cancel:   cancel,
		done:     make(chan struct{}),
		released: make(chan struct{}),
	}
	s.mu.Lock()
	if s.closed {
		s.mu.Unlock()
		cancel()
		close(l.done)
		close(l.released)
		return nil, false
	}
	s.locks[name] = l
	s.mu.Unlock()
	go s.heartbeat(l)
	return l, true
}

func (s *Storage) releaseRemote(name string) {
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	_ = s.client.Unlock(ctx, name)
}

// Lock blocks until the named lock is acquired or ctx is done, retrying with
// exponential backoff while the API reports the lock as held elsewhere.
func (s *Storage) Lock(ctx context.Context, name string) error {
	backoff := s.retryBase
	for {
		if err := ctx.Err(); err != nil {
			return err
		}
		slot := s.slot(name)
		slot.mu.Lock()
		if s.isClosed() {
			slot.mu.Unlock()
			return errors.New("certstore: storage is closed")
		}
		s.mu.Lock()
		existing := s.locks[name]
		s.mu.Unlock()
		if existing != nil {
			slot.mu.Unlock()
			select {
			case <-existing.released:
				continue
			case <-ctx.Done():
				return ctx.Err()
			}
		}
		res, err := s.client.Lock(ctx, name, s.lockTTL)
		if err == nil && res.Acquired {
			if ctxErr := ctx.Err(); ctxErr != nil {
				slot.mu.Unlock()
				s.releaseRemote(name)
				return ctxErr
			}
			if _, ok := s.installLock(name); !ok {
				slot.mu.Unlock()
				s.releaseRemote(name)
				return errors.New("certstore: storage is closed")
			}
			slot.mu.Unlock()
			return nil
		}
		slot.mu.Unlock()
		if err == nil {
			err = &LockedError{Message: "lock not acquired"}
		}
		if !errors.Is(err, ErrLocked) {
			return err
		}
		if waitErr := sleepCtx(ctx, backoff); waitErr != nil {
			return waitErr
		}
		backoff *= 2
		if backoff > s.retryMax {
			backoff = s.retryMax
		}
	}
}

// TryLock attempts the named lock once.
func (s *Storage) TryLock(ctx context.Context, name string) (bool, error) {
	if err := ctx.Err(); err != nil {
		return false, err
	}
	if s.isClosed() {
		return false, errors.New("certstore: storage is closed")
	}
	slot := s.slot(name)
	slot.mu.Lock()
	defer slot.mu.Unlock()
	if s.hasLocalLock(name) {
		return false, nil
	}
	res, err := s.client.Lock(ctx, name, s.lockTTL)
	if err != nil {
		if errors.Is(err, ErrLocked) {
			return false, nil
		}
		return false, err
	}
	if !res.Acquired {
		return false, nil
	}
	if ctxErr := ctx.Err(); ctxErr != nil {
		s.releaseRemote(name)
		return false, ctxErr
	}
	if _, ok := s.installLock(name); !ok {
		s.releaseRemote(name)
		return false, errors.New("certstore: storage is closed")
	}
	return true, nil
}

func (s *Storage) heartbeat(l *heldLock) {
	defer close(l.done)
	ticker := time.NewTicker(s.heartbeatInterval)
	defer ticker.Stop()
	for {
		select {
		case <-l.ctx.Done():
			return
		case <-ticker.C:
			if l.ctx.Err() != nil {
				return
			}
			if err := s.renew(l, s.lockTTL, l.ctx); err != nil {
				if errors.Is(err, ErrLockLost) || errors.Is(err, ErrLockNotHeld) {
					s.markLost(l)
					return
				}
				if errors.Is(err, context.Canceled) {
					return
				}
				if s.log != nil {
					s.log.Warn("certstore lock heartbeat failed", zap.String("lock", l.name), zap.Error(err))
				}
			}
		}
	}
}

func (s *Storage) renew(l *heldLock, ttl time.Duration, ctx context.Context) error {
	if ttl <= 0 {
		ttl = s.lockTTL
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.lost.Load() {
		return ErrLockLost
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	if _, err := s.client.Renew(ctx, l.name, ttl); err != nil {
		if errors.Is(err, ErrLockLost) {
			s.markLost(l)
		}
		return err
	}
	return nil
}

func (s *Storage) markLost(l *heldLock) {
	l.lost.Store(true)
	l.cancel()
	l.triggerRelease()
	s.mu.Lock()
	if current, ok := s.locks[l.name]; ok && current == l {
		delete(s.locks, l.name)
	}
	s.mu.Unlock()
}

// RenewLockLease renews the lease on a lock held by this storage. A lost lock
// releases local state and returns an error.
func (s *Storage) RenewLockLease(ctx context.Context, lockKey string, leaseDuration time.Duration) error {
	s.mu.Lock()
	l := s.locks[lockKey]
	s.mu.Unlock()
	if l == nil {
		return ErrLockNotHeld
	}
	if l.lost.Load() {
		return ErrLockLost
	}
	return s.renew(l, leaseDuration, ctx)
}

// Unlock stops the heartbeat and releases the named lock if this storage holds
// it. Unlock is idempotent and does not release locks owned by others.
func (s *Storage) Unlock(ctx context.Context, name string) error {
	slot := s.slot(name)
	slot.mu.Lock()
	defer slot.mu.Unlock()
	s.mu.Lock()
	l := s.locks[name]
	if l != nil {
		delete(s.locks, name)
	}
	s.mu.Unlock()
	if l == nil {
		return nil
	}
	l.cancel()
	<-l.done
	l.triggerRelease()
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.lost.Load() {
		return nil
	}
	return s.client.Unlock(ctx, name)
}

func filterLocalMetaKeys(keys []string) []string {
	if len(keys) == 0 {
		return keys
	}
	filtered := make([]string, 0, len(keys))
	for _, key := range keys {
		if isLocalMetaKey(key) {
			continue
		}
		filtered = append(filtered, key)
	}
	return filtered
}

func sleepCtx(ctx context.Context, d time.Duration) error {
	if d <= 0 {
		return ctx.Err()
	}
	timer := time.NewTimer(d)
	defer timer.Stop()
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-timer.C:
		return nil
	}
}

// Interface guards.
var (
	_ certmagic.Storage          = (*Storage)(nil)
	_ certmagic.Locker           = (*Storage)(nil)
	_ certmagic.TryLocker        = (*Storage)(nil)
	_ certmagic.LockLeaseRenewer = (*Storage)(nil)
)
