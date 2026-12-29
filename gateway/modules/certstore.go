package modules

import (
	"errors"
	"fmt"
	"time"

	"github.com/caddyserver/caddy/v2"
	"github.com/caddyserver/certmagic"
	"go.uber.org/zap"

	"impila.local/gateway/internal/certstore"
)

func init() {
	caddy.RegisterModule(certStoreModule{})
}

const (
	defaultCertStoreRequestTimeoutMS = 10000
	defaultCertStoreLockTTLMS        = 60000
)

// certStoreModule is the caddy.storage.impila_certstore storage module. It
// keeps certificate material in the Impila shared certificate store over HTTP
// with a local disk cache for offline reads.
type certStoreModule struct {
	APIURL           string `json:"api_url"`
	Token            string `json:"token"`
	CacheDir         string `json:"cache_dir"`
	RequestTimeoutMS *int   `json:"request_timeout_ms,omitempty"`
	LockTTLMS        *int   `json:"lock_ttl_ms,omitempty"`

	log     *zap.Logger
	storage *certstore.Storage
}

// CaddyModule returns the module information for the impila_certstore storage.
func (certStoreModule) CaddyModule() caddy.ModuleInfo {
	return caddy.ModuleInfo{
		ID:  "caddy.storage.impila_certstore",
		New: func() caddy.Module { return new(certStoreModule) },
	}
}

// Provision validates the configuration and opens the cache directory. It
// performs no network I/O, so config validation works while Impila is down.
func (c *certStoreModule) Provision(ctx caddy.Context) error {
	c.log = ctx.Logger(c)
	if c.APIURL == "" {
		return errors.New("caddy.storage.impila_certstore: api_url is required")
	}
	if c.Token == "" {
		return errors.New("caddy.storage.impila_certstore: token is required")
	}
	if c.CacheDir == "" {
		return errors.New("caddy.storage.impila_certstore: cache_dir is required")
	}
	timeout := defaultCertStoreRequestTimeoutMS * time.Millisecond
	if c.RequestTimeoutMS != nil {
		if *c.RequestTimeoutMS <= 0 {
			return errors.New("caddy.storage.impila_certstore: request_timeout_ms must be positive")
		}
		timeout = time.Duration(*c.RequestTimeoutMS) * time.Millisecond
	}
	lockTTL := defaultCertStoreLockTTLMS * time.Millisecond
	if c.LockTTLMS != nil {
		if *c.LockTTLMS <= 0 {
			return errors.New("caddy.storage.impila_certstore: lock_ttl_ms must be positive")
		}
		lockTTL = time.Duration(*c.LockTTLMS) * time.Millisecond
	}
	client, err := certstore.NewClient(certstore.ClientOptions{
		APIURL:  c.APIURL,
		Token:   c.Token,
		Timeout: timeout,
	})
	if err != nil {
		return fmt.Errorf("caddy.storage.impila_certstore: %w", err)
	}
	storage, err := certstore.NewStorage(certstore.StorageOptions{
		Client:   client,
		CacheDir: c.CacheDir,
		LockTTL:  lockTTL,
		Logger:   c.log,
	})
	if err != nil {
		return fmt.Errorf("caddy.storage.impila_certstore: %w", err)
	}
	if c.storage != nil {
		_ = c.storage.Close()
	}
	c.storage = storage
	return nil
}

// CertMagicStorage returns the certmagic storage backed by this module.
func (c *certStoreModule) CertMagicStorage() (certmagic.Storage, error) {
	if c.storage == nil {
		return nil, errors.New("caddy.storage.impila_certstore: module is not provisioned")
	}
	return c.storage, nil
}

// Cleanup stops lock heartbeats, releases held locks (best effort) and closes
// the cache directory handle.
func (c *certStoreModule) Cleanup() error {
	if c.storage == nil {
		return nil
	}
	storage := c.storage
	c.storage = nil
	return storage.Close()
}

// Interface guards.
var (
	_ caddy.Module           = certStoreModule{}
	_ caddy.Provisioner      = (*certStoreModule)(nil)
	_ caddy.CleanerUpper     = (*certStoreModule)(nil)
	_ caddy.StorageConverter = (*certStoreModule)(nil)
)
