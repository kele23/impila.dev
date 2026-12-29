package protocol

import (
	"bytes"
	"errors"
	"strings"
	"testing"
)

func TestEncodeDecodeRoundTrip(t *testing.T) {
	for _, route := range []string{"r", "route-1", "11111111-1111-4111-8111-111111111111", strings.Repeat("x", MaxRouteIDLen)} {
		header, err := EncodeOpenHeader(route)
		if err != nil {
			t.Fatalf("encode %q: %v", route, err)
		}
		if len(header) != PrefixLen+len(route) {
			t.Fatalf("header length %d, want %d", len(header), PrefixLen+len(route))
		}
		got, consumed, err := DecodeOpenHeader(append(header, []byte("HTTP/1.1 200 OK\r\n")...))
		if err != nil {
			t.Fatalf("decode %q: %v", route, err)
		}
		if got != route {
			t.Fatalf("route roundtrip: got %q want %q", got, route)
		}
		if consumed != len(header) {
			t.Fatalf("consumed %d, want %d", consumed, len(header))
		}
	}
}

func TestHeaderWireLayout(t *testing.T) {
	header, err := EncodeOpenHeader("route-1")
	if err != nil {
		t.Fatal(err)
	}
	want := append([]byte{'I', 'M', 'P', 'D', 1, 0, 7}, []byte("route-1")...)
	if !bytes.Equal(header, want) {
		t.Fatalf("wire header = %v, want %v", header, want)
	}
}

func TestEncodeBounds(t *testing.T) {
	if _, err := EncodeOpenHeader(""); !errors.Is(err, ErrInvalidRouteIDLen) {
		t.Fatalf("empty route: got %v, want ErrInvalidRouteIDLen", err)
	}
	if _, err := EncodeOpenHeader(strings.Repeat("x", MaxRouteIDLen+1)); !errors.Is(err, ErrInvalidRouteIDLen) {
		t.Fatalf("oversized route: got %v, want ErrInvalidRouteIDLen", err)
	}
	if _, err := EncodeOpenHeader(string([]byte{0xff, 0xfe})); !errors.Is(err, ErrInvalidRouteID) {
		t.Fatalf("invalid UTF-8 route: got %v, want ErrInvalidRouteID", err)
	}
}

func TestDecodeErrors(t *testing.T) {
	valid, err := EncodeOpenHeader("route-1")
	if err != nil {
		t.Fatal(err)
	}

	for i := 0; i < len(valid); i++ {
		if _, _, err := DecodeOpenHeader(valid[:i]); !errors.Is(err, ErrTruncated) {
			t.Fatalf("prefix %d: got %v, want ErrTruncated", i, err)
		}
	}

	badMagic := append([]byte(nil), valid...)
	badMagic[0] = 'X'
	if _, _, err := DecodeOpenHeader(badMagic); !errors.Is(err, ErrInvalidMagic) {
		t.Fatalf("bad magic: got %v", err)
	}

	badVersion := append([]byte(nil), valid...)
	badVersion[4] = 2
	if _, _, err := DecodeOpenHeader(badVersion); !errors.Is(err, ErrUnsupportedVersion) {
		t.Fatalf("bad version: got %v", err)
	}

	zeroLen := []byte{'I', 'M', 'P', 'D', 1, 0, 0}
	if _, _, err := DecodeOpenHeader(zeroLen); !errors.Is(err, ErrInvalidRouteIDLen) {
		t.Fatalf("zero length: got %v", err)
	}

	tooLong := []byte{'I', 'M', 'P', 'D', 1, 0x04, 0x01} // 1025
	if _, _, err := DecodeOpenHeader(tooLong); !errors.Is(err, ErrInvalidRouteIDLen) {
		t.Fatalf("oversized length: got %v", err)
	}

	badUTF8 := append([]byte{'I', 'M', 'P', 'D', 1, 0, 2}, 0xff, 0xfe)
	if _, _, err := DecodeOpenHeader(badUTF8); !errors.Is(err, ErrInvalidRouteID) {
		t.Fatalf("invalid UTF-8: got %v", err)
	}
}

func TestReadOpenHeader(t *testing.T) {
	header, err := EncodeOpenHeader("route-1")
	if err != nil {
		t.Fatal(err)
	}
	trailing := []byte("GET / HTTP/1.1\r\nHost: x\r\n\r\n")
	r := bytes.NewReader(append(append([]byte(nil), header...), trailing...))
	got, err := ReadOpenHeader(r)
	if err != nil {
		t.Fatal(err)
	}
	if got != "route-1" {
		t.Fatalf("got %q", got)
	}
	rest := make([]byte, len(trailing))
	if _, err := r.Read(rest); err != nil {
		t.Fatalf("read trailing: %v", err)
	}
	if !bytes.Equal(rest, trailing) {
		t.Fatalf("trailing bytes changed: %q", rest)
	}

	if _, err := ReadOpenHeader(bytes.NewReader(header[:3])); !errors.Is(err, ErrTruncated) {
		t.Fatalf("truncated prefix: got %v", err)
	}
	if _, err := ReadOpenHeader(bytes.NewReader(append(append([]byte(nil), header[:len(header)-1]...), nil...))); !errors.Is(err, ErrTruncated) {
		t.Fatalf("truncated route id: got %v", err)
	}
	bad := append([]byte(nil), header...)
	bad[4] = 9
	if _, err := ReadOpenHeader(bytes.NewReader(bad)); !errors.Is(err, ErrUnsupportedVersion) {
		t.Fatalf("bad version: got %v", err)
	}
}
