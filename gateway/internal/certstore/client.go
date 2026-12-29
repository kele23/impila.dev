package certstore

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"net"
	"net/http"
	"net/url"
	"strings"
	"time"
)

// DefaultRequestTimeout is the timeout used when ClientOptions.Timeout is zero.
const DefaultRequestTimeout = 10 * time.Second

const maxResponseBytes = 32 << 20

// Sentinel errors returned by the Impila certstore API client.
var (
	// ErrNotFound is returned when the API reports HTTP 404. It wraps
	// fs.ErrNotExist so certmagic callers can use errors.Is(err, fs.ErrNotExist).
	ErrNotFound = fs.ErrNotExist
	// ErrForbidden is returned when the API denies access to a key (HTTP 403).
	ErrForbidden = errors.New("certstore: forbidden")
	// ErrUnauthorized is returned for a missing or invalid bearer token (HTTP 401).
	ErrUnauthorized = errors.New("certstore: unauthorized")
	// ErrLocked is the generic lock-contention error; use LockedError for details.
	ErrLocked = errors.New("certstore: locked")
	// ErrLockLost is returned when a lock lease is no longer owned by this gateway.
	ErrLockLost = errors.New("certstore: lock lost")
	// ErrLockNotHeld is returned when renewing a lock this storage does not hold.
	ErrLockNotHeld = errors.New("certstore: lock not held")
)

// LockedError reports that a lock is held by another owner. It unwraps to
// ErrLocked.
type LockedError struct {
	Holder  string
	Message string
}

func (e *LockedError) Error() string {
	msg := e.Message
	if msg == "" {
		msg = "locked"
	}
	if e.Holder != "" {
		return fmt.Sprintf("certstore: lock busy (%s) held by %q", msg, e.Holder)
	}
	return fmt.Sprintf("certstore: lock busy (%s)", msg)
}

// Unwrap returns ErrLocked.
func (e *LockedError) Unwrap() error { return ErrLocked }

// APIError is a non-success HTTP response or an invalid success payload from
// the Impila certstore API.
type APIError struct {
	StatusCode int
	Message    string
}

func (e *APIError) Error() string {
	msg := e.Message
	if msg == "" {
		msg = http.StatusText(e.StatusCode)
	}
	return fmt.Sprintf("certstore: API error (HTTP %d): %s", e.StatusCode, msg)
}

// IsUnreachable reports whether err means the Impila API could not be reached
// (transport failure, timeout or a 5xx response). Callers use it to decide
// whether cached reads may be served while the API is down.
func IsUnreachable(err error) bool {
	if err == nil {
		return false
	}
	if errors.Is(err, context.Canceled) {
		return false
	}
	var locked *LockedError
	if errors.As(err, &locked) {
		return false
	}
	if errors.Is(err, ErrLockLost) || errors.Is(err, ErrLockNotHeld) ||
		errors.Is(err, ErrNotFound) || errors.Is(err, ErrForbidden) ||
		errors.Is(err, ErrUnauthorized) {
		return false
	}
	var apiErr *APIError
	if errors.As(err, &apiErr) {
		return apiErr.StatusCode >= 500
	}
	var netErr net.Error
	if errors.As(err, &netErr) {
		return true
	}
	return true
}

// Client talks to the Impila internal certificate store API.
type Client struct {
	endpoint   string
	token      string
	timeout    time.Duration
	httpClient *http.Client
}

// ClientOptions configures a Client.
type ClientOptions struct {
	APIURL     string
	Token      string
	Timeout    time.Duration
	HTTPClient *http.Client
}

// NewClient validates opts and returns an API client.
func NewClient(opts ClientOptions) (*Client, error) {
	if opts.APIURL == "" {
		return nil, errors.New("certstore: api_url is required")
	}
	if strings.TrimSpace(opts.APIURL) != opts.APIURL {
		return nil, errors.New("certstore: api_url must not have surrounding whitespace")
	}
	u, err := url.Parse(opts.APIURL)
	if err != nil {
		return nil, fmt.Errorf("certstore: invalid api_url: %w", err)
	}
	if u.Scheme != "http" && u.Scheme != "https" {
		return nil, fmt.Errorf("certstore: api_url must use http or https, got %q", u.Scheme)
	}
	if u.Host == "" {
		return nil, errors.New("certstore: api_url must include a host")
	}
	if u.Fragment != "" {
		return nil, errors.New("certstore: api_url must not include a fragment")
	}
	if err := validateToken(opts.Token); err != nil {
		return nil, err
	}
	if opts.Timeout < 0 {
		return nil, errors.New("certstore: request timeout must not be negative")
	}
	timeout := opts.Timeout
	if timeout == 0 {
		timeout = DefaultRequestTimeout
	}
	httpClient := opts.HTTPClient
	if httpClient == nil {
		httpClient = &http.Client{}
	}
	return &Client{endpoint: opts.APIURL, token: opts.Token, timeout: timeout, httpClient: httpClient}, nil
}

func validateToken(token string) error {
	if token == "" {
		return errors.New("certstore: token is required")
	}
	for _, r := range token {
		if r <= 0x20 || r >= 0x7f {
			return errors.New("certstore: token contains invalid characters")
		}
	}
	return nil
}

const (
	opStore  = "store"
	opLoad   = "load"
	opDelete = "delete"
	opExists = "exists"
	opList   = "list"
	opStat   = "stat"
	opLock   = "lock"
	opRenew  = "renew"
	opUnlock = "unlock"
	opLease  = "lease"
)

type storeRequest struct {
	Op    string `json:"op"`
	Key   string `json:"key"`
	Value string `json:"value"`
}

type keyRequest struct {
	Op  string `json:"op"`
	Key string `json:"key"`
}

type listRequest struct {
	Op        string `json:"op"`
	Prefix    string `json:"prefix"`
	Recursive bool   `json:"recursive"`
}

type lockRequest struct {
	Op    string `json:"op"`
	Name  string `json:"name"`
	TTLMS int64  `json:"ttlMs"`
}

type nameRequest struct {
	Op   string `json:"op"`
	Name string `json:"name"`
}

type statInfoJSON struct {
	Key        string `json:"key"`
	Size       int64  `json:"size"`
	Modified   string `json:"modified"`
	IsTerminal bool   `json:"isTerminal"`
}

type apiResponse struct {
	OK       bool          `json:"ok"`
	Error    string        `json:"error"`
	Holder   string        `json:"holder"`
	Value    string        `json:"value"`
	Exists   bool          `json:"exists"`
	Keys     []string      `json:"keys"`
	Info     *statInfoJSON `json:"info"`
	Acquired bool          `json:"acquired"`
	TTLMS    int64         `json:"ttlMs"`
}

func (c *Client) call(ctx context.Context, op string, request any) (*apiResponse, error) {
	payload, err := json.Marshal(request)
	if err != nil {
		return nil, fmt.Errorf("certstore: marshal %s request: %w", op, err)
	}
	reqCtx, cancel := context.WithTimeout(ctx, c.timeout)
	defer cancel()
	req, err := http.NewRequestWithContext(reqCtx, http.MethodPost, c.endpoint, bytes.NewReader(payload))
	if err != nil {
		return nil, fmt.Errorf("certstore: build %s request: %w", op, err)
	}
	req.Header.Set("Authorization", "Bearer "+c.token)
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Accept", "application/json")
	resp, err := c.httpClient.Do(req)
	if err != nil {
		return nil, fmt.Errorf("certstore: %s request: %w", op, err)
	}
	defer resp.Body.Close()
	body, err := io.ReadAll(io.LimitReader(resp.Body, maxResponseBytes+1))
	if err != nil {
		return nil, fmt.Errorf("certstore: read %s response: %w", op, err)
	}
	if len(body) > maxResponseBytes {
		return nil, &APIError{StatusCode: resp.StatusCode, Message: "response too large"}
	}
	var env apiResponse
	decodeErr := json.Unmarshal(body, &env)
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		if decodeErr == nil && env.Error != "" {
			return nil, mapStatusError(op, resp.StatusCode, env.Error, env.Holder)
		}
		msg := strings.TrimSpace(string(body))
		if msg == "" {
			msg = http.StatusText(resp.StatusCode)
		}
		return nil, mapStatusError(op, resp.StatusCode, msg, env.Holder)
	}
	if decodeErr != nil {
		return nil, &APIError{StatusCode: resp.StatusCode, Message: fmt.Sprintf("invalid JSON response: %v", decodeErr)}
	}
	if !env.OK {
		msg := env.Error
		if msg == "" {
			msg = "request failed"
		}
		return nil, &APIError{StatusCode: resp.StatusCode, Message: msg}
	}
	return &env, nil
}

func mapStatusError(op string, status int, message string, holder string) error {
	switch status {
	case http.StatusUnauthorized:
		return fmt.Errorf("%w: %s", ErrUnauthorized, message)
	case http.StatusForbidden:
		return fmt.Errorf("%w: %s", ErrForbidden, message)
	case http.StatusNotFound:
		return fmt.Errorf("%w: %s", ErrNotFound, message)
	case http.StatusConflict:
		switch op {
		case opLock:
			return &LockedError{Holder: holder, Message: message}
		case opRenew, opLease:
			return fmt.Errorf("%w: %s", ErrLockLost, message)
		}
		return &APIError{StatusCode: status, Message: message}
	default:
		return &APIError{StatusCode: status, Message: message}
	}
}

// Store writes value at key.
func (c *Client) Store(ctx context.Context, key string, value []byte) error {
	request := storeRequest{
		Op:    opStore,
		Key:   key,
		Value: base64.RawURLEncoding.EncodeToString(value),
	}
	_, err := c.call(ctx, opStore, request)
	return err
}

// Load reads the value at key.
func (c *Client) Load(ctx context.Context, key string) ([]byte, error) {
	env, err := c.call(ctx, opLoad, keyRequest{Op: opLoad, Key: key})
	if err != nil {
		return nil, err
	}
	value, err := base64.RawURLEncoding.DecodeString(env.Value)
	if err != nil {
		return nil, &APIError{StatusCode: http.StatusOK, Message: "invalid base64url value: " + err.Error()}
	}
	return value, nil
}

// Delete removes key (or every key under a key prefix). It is idempotent.
func (c *Client) Delete(ctx context.Context, key string) error {
	_, err := c.call(ctx, opDelete, keyRequest{Op: opDelete, Key: key})
	return err
}

// Exists reports whether key exists as a value or directory prefix.
func (c *Client) Exists(ctx context.Context, key string) (bool, error) {
	env, err := c.call(ctx, opExists, keyRequest{Op: opExists, Key: key})
	if err != nil {
		return false, err
	}
	return env.Exists, nil
}

// List returns the keys under prefix using certmagic List semantics.
func (c *Client) List(ctx context.Context, prefix string, recursive bool) ([]string, error) {
	env, err := c.call(ctx, opList, listRequest{Op: opList, Prefix: prefix, Recursive: recursive})
	if err != nil {
		return nil, err
	}
	keys := make([]string, len(env.Keys))
	copy(keys, env.Keys)
	return keys, nil
}

// StatInfo is the metadata returned by the stat operation.
type StatInfo struct {
	Key        string
	Size       int64
	Modified   time.Time
	IsTerminal bool
}

// Stat returns metadata about key.
func (c *Client) Stat(ctx context.Context, key string) (StatInfo, error) {
	env, err := c.call(ctx, opStat, keyRequest{Op: opStat, Key: key})
	if err != nil {
		return StatInfo{}, err
	}
	if env.Info == nil {
		return StatInfo{}, &APIError{StatusCode: http.StatusOK, Message: "missing stat info"}
	}
	modified, err := parseModified(env.Info.Modified)
	if err != nil {
		return StatInfo{}, &APIError{StatusCode: http.StatusOK, Message: err.Error()}
	}
	return StatInfo{
		Key:        env.Info.Key,
		Size:       env.Info.Size,
		Modified:   modified,
		IsTerminal: env.Info.IsTerminal,
	}, nil
}

func parseModified(s string) (time.Time, error) {
	if s == "" {
		return time.Time{}, nil
	}
	if t, err := time.Parse(time.RFC3339Nano, s); err == nil {
		return t, nil
	}
	if t, err := time.Parse(time.RFC3339, s); err == nil {
		return t, nil
	}
	return time.Time{}, fmt.Errorf("invalid modified timestamp %q", s)
}

// LockResult is the result of a lock request.
type LockResult struct {
	Acquired bool
	Holder   string
	TTL      time.Duration
}

// Lock attempts to acquire the named lock with the given TTL. It returns a
// LockedError when another owner holds the lock.
func (c *Client) Lock(ctx context.Context, name string, ttl time.Duration) (LockResult, error) {
	if ttl <= 0 {
		return LockResult{}, errors.New("certstore: lock ttl must be positive")
	}
	env, err := c.call(ctx, opLock, lockRequest{Op: opLock, Name: name, TTLMS: ttlMillis(ttl)})
	if err != nil {
		return LockResult{}, err
	}
	return LockResult{Acquired: env.Acquired, Holder: env.Holder, TTL: ttlFromMS(env.TTLMS)}, nil
}

// Renew renews a lock owned by this gateway. It returns ErrLockLost when the
// server no longer attributes the lock to this gateway.
func (c *Client) Renew(ctx context.Context, name string, ttl time.Duration) (time.Duration, error) {
	return c.renewOrLease(ctx, opRenew, name, ttl)
}

// Lease is the optional keepalive operation; the contract defines it as the
// same as renew.
func (c *Client) Lease(ctx context.Context, name string, ttl time.Duration) (time.Duration, error) {
	return c.renewOrLease(ctx, opLease, name, ttl)
}

func (c *Client) renewOrLease(ctx context.Context, op, name string, ttl time.Duration) (time.Duration, error) {
	if ttl <= 0 {
		return 0, errors.New("certstore: lock ttl must be positive")
	}
	env, err := c.call(ctx, op, lockRequest{Op: op, Name: name, TTLMS: ttlMillis(ttl)})
	if err != nil {
		return 0, err
	}
	return ttlFromMS(env.TTLMS), nil
}

// Unlock releases the named lock if it is owned by this gateway.
func (c *Client) Unlock(ctx context.Context, name string) error {
	_, err := c.call(ctx, opUnlock, nameRequest{Op: opUnlock, Name: name})
	return err
}

func ttlMillis(ttl time.Duration) int64 {
	ms := ttl.Milliseconds()
	if ms <= 0 {
		ms = 1
	}
	return ms
}

func ttlFromMS(ms int64) time.Duration {
	return time.Duration(ms) * time.Millisecond
}
