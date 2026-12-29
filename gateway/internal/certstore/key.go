// Package certstore implements the Impila shared certificate store HTTP client,
// a local disk cache and the certmagic.Storage/Locker implementation used by
// the gateway Caddy storage module.
package certstore

import (
	"encoding/base64"
	"errors"
	"fmt"
	"strings"
)

const (
	tempFilePrefix = ".tmp-"

	rawSegmentMarker     = 's'
	encodedSegmentMarker = 'e'
)

// validateKey checks certmagic-style storage key syntax. Keys are
// slash-separated relative paths with no empty, "." or ".." segments, no
// backslashes and no control characters. allowEmpty permits the empty prefix
// accepted by List.
func validateKey(key string, allowEmpty bool) error {
	if key == "" {
		if allowEmpty {
			return nil
		}
		return errors.New("certstore: storage key is empty")
	}
	if strings.HasPrefix(key, "/") {
		return fmt.Errorf("certstore: storage key %q must be relative", key)
	}
	if strings.HasSuffix(key, "/") {
		return fmt.Errorf("certstore: storage key %q must not end with a slash", key)
	}
	for _, seg := range strings.Split(key, "/") {
		if seg == "" {
			return fmt.Errorf("certstore: storage key %q has an empty path segment", key)
		}
		if seg == "." || seg == ".." {
			return fmt.Errorf("certstore: storage key %q has a traversal segment", key)
		}
		if strings.ContainsRune(seg, '\\') {
			return fmt.Errorf("certstore: storage key %q contains a backslash", key)
		}
		for _, r := range seg {
			if r < 0x20 || r == 0x7f {
				return fmt.Errorf("certstore: storage key %q contains a control character", key)
			}
		}
	}
	return nil
}

// encodeKey maps a storage key to a relative cache path. Every segment is
// prefixed with a marker ('s' for already-safe segments, 'e' + base64url for
// everything else) so the result can never contain a separator, a leading
// dot or a traversal segment, and different keys cannot collide.
func encodeKey(key string) (string, error) {
	if err := validateKey(key, false); err != nil {
		return "", err
	}
	segs := strings.Split(key, "/")
	for i, seg := range segs {
		segs[i] = encodeSegment(seg)
	}
	return strings.Join(segs, "/"), nil
}

func encodeSegment(seg string) string {
	if isRawSafeSegment(seg) {
		return string(rawSegmentMarker) + seg
	}
	return string(encodedSegmentMarker) + base64.RawURLEncoding.EncodeToString([]byte(seg))
}

func isRawSafeSegment(seg string) bool {
	if seg == "" || seg == "." || seg == ".." {
		return false
	}
	for i := 0; i < len(seg); i++ {
		c := seg[i]
		if (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c == '.' || c == '_' || c == '-' {
			continue
		}
		return false
	}
	return true
}

func decodeSegment(name string) (string, bool) {
	if len(name) < 2 {
		return "", false
	}
	switch name[0] {
	case rawSegmentMarker:
		seg := name[1:]
		if !isRawSafeSegment(seg) {
			return "", false
		}
		return seg, true
	case encodedSegmentMarker:
		decoded, err := base64.RawURLEncoding.DecodeString(name[1:])
		if err != nil {
			return "", false
		}
		return string(decoded), true
	default:
		return "", false
	}
}

// decodeKey reverses encodeKey; it is used by tests and diagnostics.
func decodeKey(rel string) (string, bool) {
	if rel == "" {
		return "", false
	}
	parts := strings.Split(rel, "/")
	for i, part := range parts {
		seg, ok := decodeSegment(part)
		if !ok || seg == "" || seg == "." || seg == ".." || strings.ContainsAny(seg, "/\\") {
			return "", false
		}
		parts[i] = seg
	}
	key := strings.Join(parts, "/")
	if err := validateKey(key, false); err != nil {
		return "", false
	}
	return key, true
}
