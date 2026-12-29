// Package testutil provides test identities and credentials for the gateway
// test suites. It is only imported by tests and is not linked into the binary.
package testutil

import (
	"crypto/ed25519"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"net"
	"testing"
	"time"

	"impila.local/gateway/internal/credential"
)

// Node is a test node with its identity key, gateway keys and signed credential.
type Node struct {
	NodeID string

	IdentityPublic  ed25519.PublicKey
	IdentityPrivate ed25519.PrivateKey

	GatewayEdPublic  ed25519.PublicKey
	GatewayEdPrivate ed25519.PrivateKey
	GatewayXPublic   []byte
	GatewayXPrivate  []byte

	Credential credential.Credential
}

// NewNode creates a node with fresh keys and a credential valid for 24 hours.
func NewNode(t testing.TB, nodeID string) *Node {
	t.Helper()
	now := time.Now()
	return NewNodeWithWindow(t, nodeID, now.Add(-time.Hour), now.Add(24*time.Hour))
}

// NewNodeWithWindow creates a node with a credential valid in the given window.
func NewNodeWithWindow(t testing.TB, nodeID string, notBefore, expiresAt time.Time) *Node {
	t.Helper()
	idPub, idPriv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatalf("generate identity key: %v", err)
	}
	gwPub, gwPriv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatalf("generate gateway key: %v", err)
	}
	xPub := make([]byte, credential.X25519KeySize)
	xPriv := make([]byte, credential.X25519KeySize)
	if _, err := rand.Read(xPub); err != nil {
		t.Fatalf("generate x public key: %v", err)
	}
	if _, err := rand.Read(xPriv); err != nil {
		t.Fatalf("generate x private key: %v", err)
	}
	return NewNodeWithKeys(t, nodeID, idPub, idPriv, gwPub, gwPriv, xPub, xPriv, notBefore, expiresAt)
}

// NewNodeWithKeys builds a node from explicit keys and signs its credential.
func NewNodeWithKeys(t testing.TB, nodeID string, idPub ed25519.PublicKey, idPriv ed25519.PrivateKey,
	gwPub ed25519.PublicKey, gwPriv ed25519.PrivateKey, xPub, xPriv []byte, notBefore, expiresAt time.Time) *Node {
	t.Helper()
	cred := credential.Credential{
		Version:            credential.Version,
		NodeID:             nodeID,
		GatewayEdPublicKey: Encode(gwPub),
		GatewayXPublicKey:  Encode(xPub),
		NotBefore:          Timestamp(notBefore),
		ExpiresAt:          Timestamp(expiresAt),
	}
	if err := cred.Sign(idPriv); err != nil {
		t.Fatalf("sign credential: %v", err)
	}
	return &Node{
		NodeID:           nodeID,
		IdentityPublic:   idPub,
		IdentityPrivate:  idPriv,
		GatewayEdPublic:  gwPub,
		GatewayEdPrivate: gwPriv,
		GatewayXPublic:   xPub,
		GatewayXPrivate:  xPriv,
		Credential:       cred,
	}
}

// DeterministicNode derives all keys and the credential from nodeID so that
// repeated calls for the same nodeID produce an identical node. This lets
// tests keep the same identity across configurations (for example across
// Caddy reloads). The credential is valid from 2020 to 2100.
func DeterministicNode(t testing.TB, nodeID string) *Node {
	t.Helper()
	seed := func(label string) []byte {
		sum := sha256.Sum256([]byte(label + "|" + nodeID))
		b := make([]byte, len(sum))
		copy(b, sum[:])
		return b
	}
	idPriv := ed25519.NewKeyFromSeed(seed("identity"))
	idPub := idPriv.Public().(ed25519.PublicKey)
	gwPriv := ed25519.NewKeyFromSeed(seed("gateway-ed"))
	gwPub := gwPriv.Public().(ed25519.PublicKey)
	xPriv := seed("x-private")
	xPub := seed("x-public")
	notBefore := time.Date(2020, 1, 1, 0, 0, 0, 0, time.UTC)
	expiresAt := time.Date(2100, 1, 1, 0, 0, 0, 0, time.UTC)
	return NewNodeWithKeys(t, nodeID, idPub, idPriv, gwPub, gwPriv, xPub, xPriv, notBefore, expiresAt)
}

// Encode returns unpadded base64url as used by the credential format.
func Encode(b []byte) string {
	return base64.RawURLEncoding.EncodeToString(b)
}

// Timestamp formats a time as ISO-8601 UTC with milliseconds.
func Timestamp(t time.Time) string {
	return t.UTC().Format("2006-01-02T15:04:05.000Z")
}

// EdPrivateKey returns the base64url gateway Ed25519 private key.
func (n *Node) EdPrivateKey() string { return Encode(n.GatewayEdPrivate) }

// XPrivateKey returns the base64url gateway X25519 private key.
func (n *Node) XPrivateKey() string { return Encode(n.GatewayXPrivate) }

// IdentityPublicKey returns the base64url node identity Ed25519 public key.
func (n *Node) IdentityPublicKey() string { return Encode(n.IdentityPublic) }

// FreeUDPLoopbackAddr returns a loopback UDP address that was just released,
// useful for forcing QUIC dial failures in tests.
func FreeUDPLoopbackAddr(t testing.TB) (host string, port int) {
	t.Helper()
	pc, err := net.ListenPacket("udp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("reserve UDP port: %v", err)
	}
	addr := pc.LocalAddr().(*net.UDPAddr)
	_ = pc.Close()
	return addr.IP.String(), addr.Port
}
