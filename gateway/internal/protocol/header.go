// Package protocol defines the framing of an Impila peer data stream.
//
// Every stream opened by the impila_peer transport starts with an open
// header, followed by raw HTTP/1.1 request bytes:
//
//	"IMPD" (4 bytes) | version (1 byte) | routeId length (uint16 big-endian) | routeId (UTF-8)
package protocol

import (
	"errors"
	"fmt"
	"io"
	"unicode/utf8"
)

const (
	// Magic is the four-byte stream prefix.
	Magic = "IMPD"
	// Version is the only stream protocol version supported.
	Version = 1
	// MaxRouteIDLen bounds the route id carried in the open header.
	MaxRouteIDLen = 1024
	// PrefixLen is the fixed part of the header before the route id.
	PrefixLen = len(Magic) + 1 + 2
	// MaxHeaderLen is the largest possible header.
	MaxHeaderLen = PrefixLen + MaxRouteIDLen
)

var (
	// ErrInvalidMagic is returned when the header does not start with "IMPD".
	ErrInvalidMagic = errors.New("impila protocol: invalid magic")
	// ErrUnsupportedVersion is returned for unknown protocol versions.
	ErrUnsupportedVersion = errors.New("impila protocol: unsupported version")
	// ErrInvalidRouteIDLen is returned for a zero or oversized route id length.
	ErrInvalidRouteIDLen = errors.New("impila protocol: invalid route id length")
	// ErrTruncated is returned when the buffer or stream ends mid-header.
	ErrTruncated = errors.New("impila protocol: truncated header")
	// ErrInvalidRouteID is returned when the route id is not valid UTF-8.
	ErrInvalidRouteID = errors.New("impila protocol: invalid route id encoding")
)

// EncodeOpenHeader builds the open header for routeID.
func EncodeOpenHeader(routeID string) ([]byte, error) {
	if routeID == "" {
		return nil, ErrInvalidRouteIDLen
	}
	if len(routeID) > MaxRouteIDLen {
		return nil, fmt.Errorf("%w: %d bytes exceeds maximum %d", ErrInvalidRouteIDLen, len(routeID), MaxRouteIDLen)
	}
	if !utf8.ValidString(routeID) {
		return nil, ErrInvalidRouteID
	}
	b := make([]byte, PrefixLen+len(routeID))
	copy(b, Magic)
	b[4] = Version
	b[5] = byte(len(routeID) >> 8)
	b[6] = byte(len(routeID))
	copy(b[PrefixLen:], routeID)
	return b, nil
}

// DecodeOpenHeader parses an open header from the start of b and returns the
// route id and the number of bytes consumed. Trailing bytes are left untouched.
func DecodeOpenHeader(b []byte) (routeID string, consumed int, err error) {
	if len(b) < PrefixLen {
		return "", 0, ErrTruncated
	}
	if string(b[:4]) != Magic {
		return "", 0, ErrInvalidMagic
	}
	if b[4] != Version {
		return "", 0, fmt.Errorf("%w: %d", ErrUnsupportedVersion, b[4])
	}
	n := int(b[5])<<8 | int(b[6])
	if n == 0 || n > MaxRouteIDLen {
		return "", 0, fmt.Errorf("%w: %d", ErrInvalidRouteIDLen, n)
	}
	if len(b) < PrefixLen+n {
		return "", 0, ErrTruncated
	}
	route := b[PrefixLen : PrefixLen+n]
	if !utf8.Valid(route) {
		return "", 0, ErrInvalidRouteID
	}
	return string(route), PrefixLen + n, nil
}

// ReadOpenHeader reads exactly one open header from r, leaving the following
// bytes unread. The caller is responsible for buffering anything it wants to
// keep after the header.
func ReadOpenHeader(r io.Reader) (string, error) {
	var prefix [PrefixLen]byte
	if _, err := io.ReadFull(r, prefix[:]); err != nil {
		if errors.Is(err, io.EOF) || errors.Is(err, io.ErrUnexpectedEOF) {
			return "", ErrTruncated
		}
		return "", err
	}
	if string(prefix[:4]) != Magic {
		return "", ErrInvalidMagic
	}
	if prefix[4] != Version {
		return "", fmt.Errorf("%w: %d", ErrUnsupportedVersion, prefix[4])
	}
	n := int(prefix[5])<<8 | int(prefix[6])
	if n == 0 || n > MaxRouteIDLen {
		return "", fmt.Errorf("%w: %d", ErrInvalidRouteIDLen, n)
	}
	route := make([]byte, n)
	if _, err := io.ReadFull(r, route); err != nil {
		if errors.Is(err, io.EOF) || errors.Is(err, io.ErrUnexpectedEOF) {
			return "", ErrTruncated
		}
		return "", err
	}
	if !utf8.Valid(route) {
		return "", ErrInvalidRouteID
	}
	return string(route), nil
}
