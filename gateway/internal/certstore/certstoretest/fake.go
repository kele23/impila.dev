// Package certstoretest provides an in-memory fake of the Impila internal
// certificate store API for gateway tests.
package certstoretest

import (
	"encoding/base64"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"sort"
	"strings"
	"sync"
	"testing"
	"time"
)

// Options configures a fake Impila server.
type Options struct {
	// Tokens are accepted bearer tokens. Defaults to []string{"test-token"}.
	Tokens []string
	// ACL, when non-nil, decides whether a storage key or list prefix is
	// allowed. Disallowed requests get 403 {"ok":false,"error":"forbidden"}.
	ACL func(key string) bool
	// Delay is added before handling each request (cancelled by the request
	// context or server close), useful to exercise client timeouts.
	Delay time.Duration
}

// AllowPrefixes returns an ACL function allowing keys equal to or below any
// of the given prefixes.
func AllowPrefixes(prefixes ...string) func(string) bool {
	return func(key string) bool {
		for _, prefix := range prefixes {
			if key == prefix || strings.HasPrefix(key, prefix+"/") {
				return true
			}
		}
		return false
	}
}

// Record is one request seen by the fake server.
type Record struct {
	Method        string
	Path          string
	Authorization string
	ContentType   string
	Op            string
	Body          map[string]any
	RawBody       []byte
}

type valueEntry struct {
	data     []byte
	modified time.Time
}

type lockEntry struct {
	owner   string
	expires time.Time
}

// Server is an in-memory fake Impila certstore API.
type Server struct {
	URL string

	mu      sync.Mutex
	tokens  map[string]bool
	acl     func(string) bool
	values  map[string]valueEntry
	locks   map[string]lockEntry
	records []Record
	delay   time.Duration
	http    *httptest.Server
}

// New starts a fake server and registers its cleanup with t.
func New(t testing.TB, opts Options) *Server {
	t.Helper()
	tokens := make(map[string]bool)
	if len(opts.Tokens) == 0 {
		tokens["test-token"] = true
	} else {
		for _, token := range opts.Tokens {
			tokens[token] = true
		}
	}
	s := &Server{
		tokens: tokens,
		acl:    opts.ACL,
		values: make(map[string]valueEntry),
		locks:  make(map[string]lockEntry),
		delay:  opts.Delay,
	}
	s.http = httptest.NewServer(http.HandlerFunc(s.handle))
	s.URL = s.http.URL
	t.Cleanup(s.Close)
	return s
}

// Close shuts the server down.
func (s *Server) Close() {
	s.http.Close()
}

// Token returns the first accepted bearer token.
func (s *Server) Token() string {
	s.mu.Lock()
	defer s.mu.Unlock()
	for token := range s.tokens {
		return token
	}
	return ""
}

// Requests returns a copy of the recorded requests.
func (s *Server) Requests() []Record {
	s.mu.Lock()
	defer s.mu.Unlock()
	out := make([]Record, len(s.records))
	copy(out, s.records)
	return out
}

// RequestCount returns how many requests the server has handled.
func (s *Server) RequestCount() int {
	s.mu.Lock()
	defer s.mu.Unlock()
	return len(s.records)
}

// ResetRequests clears the request log.
func (s *Server) ResetRequests() {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.records = nil
}

// Preload inserts a value without an HTTP request.
func (s *Server) Preload(key string, value []byte) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.values[key] = valueEntry{data: append([]byte(nil), value...), modified: time.Now().UTC()}
}

// DeleteKey removes a value (and keys below it) server-side without an HTTP
// request, simulating out-of-band changes.
func (s *Server) DeleteKey(key string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	delete(s.values, key)
	prefix := key + "/"
	for k := range s.values {
		if strings.HasPrefix(k, prefix) {
			delete(s.values, k)
		}
	}
}

// HasKey reports whether an exact key is stored.
func (s *Server) HasKey(key string) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	_, ok := s.values[key]
	return ok
}

// KeyCount returns the number of stored values.
func (s *Server) KeyCount() int {
	s.mu.Lock()
	defer s.mu.Unlock()
	return len(s.values)
}

// LockOwner returns the current owner token of a lock, if any.
func (s *Server) LockOwner(name string) (string, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	l, ok := s.locks[name]
	return l.owner, ok
}

// ExpireLock removes a lock server-side, simulating lease loss or expiry.
func (s *Server) ExpireLock(name string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	delete(s.locks, name)
}

type requestBody struct {
	Op        string `json:"op"`
	Key       string `json:"key"`
	Value     string `json:"value"`
	Prefix    string `json:"prefix"`
	Recursive bool   `json:"recursive"`
	Name      string `json:"name"`
	TTLMS     int64  `json:"ttlMs"`
}

func (s *Server) handle(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeJSON(w, http.StatusMethodNotAllowed, map[string]any{"ok": false, "error": "method not allowed"})
		return
	}
	auth := r.Header.Get("Authorization")
	if !strings.HasPrefix(auth, "Bearer ") {
		writeJSON(w, http.StatusUnauthorized, map[string]any{"ok": false, "error": "unauthorized"})
		return
	}
	token := strings.TrimPrefix(auth, "Bearer ")
	s.mu.Lock()
	validToken := s.tokens[token]
	delay := s.delay
	s.mu.Unlock()
	if !validToken {
		writeJSON(w, http.StatusUnauthorized, map[string]any{"ok": false, "error": "unauthorized"})
		return
	}
	body, err := io.ReadAll(io.LimitReader(r.Body, 1<<20))
	if err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"ok": false, "error": "read body"})
		return
	}
	var req requestBody
	if err := json.Unmarshal(body, &req); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"ok": false, "error": "invalid json"})
		return
	}
	var bodyMap map[string]any
	_ = json.Unmarshal(body, &bodyMap)
	s.mu.Lock()
	s.records = append(s.records, Record{
		Method:        r.Method,
		Path:          r.URL.Path,
		Authorization: auth,
		ContentType:   r.Header.Get("Content-Type"),
		Op:            req.Op,
		Body:          bodyMap,
		RawBody:       append([]byte(nil), body...),
	})
	s.mu.Unlock()
	if delay > 0 {
		select {
		case <-time.After(delay):
		case <-r.Context().Done():
			return
		}
	}
	s.dispatch(w, token, req)
}

func (s *Server) allowed(key string) bool {
	if s.acl == nil {
		return true
	}
	return s.acl(key)
}

func (s *Server) dispatch(w http.ResponseWriter, token string, req requestBody) {
	switch req.Op {
	case "store":
		if !s.allowed(req.Key) {
			writeJSON(w, http.StatusForbidden, map[string]any{"ok": false, "error": "forbidden"})
			return
		}
		data, err := base64.RawURLEncoding.DecodeString(req.Value)
		if err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]any{"ok": false, "error": "invalid value"})
			return
		}
		s.mu.Lock()
		s.values[req.Key] = valueEntry{data: data, modified: time.Now().UTC()}
		s.mu.Unlock()
		writeJSON(w, http.StatusOK, map[string]any{"ok": true})
	case "load":
		if !s.allowed(req.Key) {
			writeJSON(w, http.StatusForbidden, map[string]any{"ok": false, "error": "forbidden"})
			return
		}
		s.mu.Lock()
		entry, ok := s.values[req.Key]
		s.mu.Unlock()
		if !ok {
			writeJSON(w, http.StatusNotFound, map[string]any{"ok": false, "error": "not found"})
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{
			"ok":    true,
			"value": base64.RawURLEncoding.EncodeToString(entry.data),
		})
	case "delete":
		if !s.allowed(req.Key) {
			writeJSON(w, http.StatusForbidden, map[string]any{"ok": false, "error": "forbidden"})
			return
		}
		s.mu.Lock()
		delete(s.values, req.Key)
		prefix := req.Key + "/"
		for k := range s.values {
			if strings.HasPrefix(k, prefix) {
				delete(s.values, k)
			}
		}
		s.mu.Unlock()
		writeJSON(w, http.StatusOK, map[string]any{"ok": true})
	case "exists":
		if !s.allowed(req.Key) {
			writeJSON(w, http.StatusForbidden, map[string]any{"ok": false, "error": "forbidden"})
			return
		}
		exists := s.keyExists(req.Key)
		writeJSON(w, http.StatusOK, map[string]any{"ok": true, "exists": exists})
	case "list":
		if req.Prefix != "" && !s.allowed(req.Prefix) {
			writeJSON(w, http.StatusForbidden, map[string]any{"ok": false, "error": "forbidden"})
			return
		}
		keys := s.listKeys(req.Prefix, req.Recursive)
		writeJSON(w, http.StatusOK, map[string]any{"ok": true, "keys": keys})
	case "stat":
		if !s.allowed(req.Key) {
			writeJSON(w, http.StatusForbidden, map[string]any{"ok": false, "error": "forbidden"})
			return
		}
		info, ok := s.statInfo(req.Key)
		if !ok {
			writeJSON(w, http.StatusNotFound, map[string]any{"ok": false, "error": "not found"})
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"ok": true, "info": info})
	case "lock":
		if req.Name == "" || req.TTLMS <= 0 {
			writeJSON(w, http.StatusBadRequest, map[string]any{"ok": false, "error": "invalid lock request"})
			return
		}
		now := time.Now()
		s.mu.Lock()
		if l, ok := s.locks[req.Name]; ok && now.Before(l.expires) {
			holder := l.owner
			s.mu.Unlock()
			writeJSON(w, http.StatusConflict, map[string]any{"ok": false, "error": "locked", "holder": holder})
			return
		}
		s.locks[req.Name] = lockEntry{owner: token, expires: now.Add(time.Duration(req.TTLMS) * time.Millisecond)}
		s.mu.Unlock()
		writeJSON(w, http.StatusOK, map[string]any{"ok": true, "acquired": true, "ttlMs": req.TTLMS})
	case "renew", "lease":
		if req.Name == "" || req.TTLMS <= 0 {
			writeJSON(w, http.StatusBadRequest, map[string]any{"ok": false, "error": "invalid renew request"})
			return
		}
		now := time.Now()
		s.mu.Lock()
		l, ok := s.locks[req.Name]
		if !ok || l.owner != token || !now.Before(l.expires) {
			s.mu.Unlock()
			writeJSON(w, http.StatusConflict, map[string]any{"ok": false, "error": "lost"})
			return
		}
		l.expires = now.Add(time.Duration(req.TTLMS) * time.Millisecond)
		s.locks[req.Name] = l
		s.mu.Unlock()
		writeJSON(w, http.StatusOK, map[string]any{"ok": true, "ttlMs": req.TTLMS})
	case "unlock":
		s.mu.Lock()
		if l, ok := s.locks[req.Name]; ok && l.owner == token {
			delete(s.locks, req.Name)
		}
		s.mu.Unlock()
		writeJSON(w, http.StatusOK, map[string]any{"ok": true})
	default:
		writeJSON(w, http.StatusBadRequest, map[string]any{"ok": false, "error": "unknown op"})
	}
}

func (s *Server) keyExists(key string) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	if _, ok := s.values[key]; ok {
		return true
	}
	prefix := key + "/"
	for k := range s.values {
		if strings.HasPrefix(k, prefix) {
			return true
		}
	}
	return false
}

func (s *Server) listKeys(prefix string, recursive bool) []string {
	s.mu.Lock()
	defer s.mu.Unlock()
	keys := make(map[string]struct{})
	if prefix == "" {
		for k := range s.values {
			if s.acl != nil && !s.acl(k) {
				continue
			}
			parts := strings.Split(k, "/")
			if !recursive {
				keys[parts[0]] = struct{}{}
				continue
			}
			acc := ""
			for _, part := range parts {
				if acc == "" {
					acc = part
				} else {
					acc += "/" + part
				}
				keys[acc] = struct{}{}
			}
		}
	} else {
		prefixSlash := prefix + "/"
		for k := range s.values {
			if !strings.HasPrefix(k, prefixSlash) {
				continue
			}
			if s.acl != nil && !s.acl(k) {
				continue
			}
			rest := strings.TrimPrefix(k, prefixSlash)
			if !recursive {
				first := strings.SplitN(rest, "/", 2)[0]
				keys[prefixSlash+first] = struct{}{}
				continue
			}
			acc := prefix
			for _, part := range strings.Split(rest, "/") {
				acc += "/" + part
				keys[acc] = struct{}{}
			}
		}
	}
	out := make([]string, 0, len(keys))
	for k := range keys {
		out = append(out, k)
	}
	sort.Strings(out)
	return out
}

func (s *Server) statInfo(key string) (map[string]any, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if entry, ok := s.values[key]; ok {
		return map[string]any{
			"key":        key,
			"size":       len(entry.data),
			"modified":   entry.modified.Format(time.RFC3339Nano),
			"isTerminal": true,
		}, true
	}
	prefix := key + "/"
	found := false
	var modified time.Time
	for k, entry := range s.values {
		if strings.HasPrefix(k, prefix) {
			found = true
			if entry.modified.After(modified) {
				modified = entry.modified
			}
		}
	}
	if !found {
		return nil, false
	}
	if modified.IsZero() {
		modified = time.Now().UTC()
	}
	return map[string]any{
		"key":        key,
		"size":       0,
		"modified":   modified.Format(time.RFC3339Nano),
		"isTerminal": false,
	}, true
}

func writeJSON(w http.ResponseWriter, status int, value any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(value)
}
