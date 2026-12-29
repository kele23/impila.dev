// Package credential implements the Impila gateway credential format shared
// between the TypeScript Impila core and the Go gateway.
package credential

import (
	"crypto/ed25519"
	"encoding/base64"
	"errors"
	"fmt"
	"time"
)

const (
	// CanonicalPrefix is prepended to the canonical signed string.
	CanonicalPrefix = "impila-gateway-credential-v1"
	// Version is the only credential version supported by this gateway.
	Version = 1
	// Leeway is applied to both ends of the credential validity window.
	Leeway = 5 * time.Minute
	// X25519KeySize is the size of an X25519 public key in bytes.
	X25519KeySize = 32
)

// Credential is the JSON credential as signed by the node identity key.
//
// The field names are part of the cross-language contract and must not change.
type Credential struct {
	Version            int    `json:"version"`
	NodeID             string `json:"nodeId"`
	GatewayEdPublicKey string `json:"gatewayEdPublicKey"`
	GatewayXPublicKey  string `json:"gatewayXPublicKey"`
	NotBefore          string `json:"notBefore"`
	ExpiresAt          string `json:"expiresAt"`
	Signature          string `json:"signature"`
}

// CanonicalString returns the exact UTF-8 string covered by the signature.
func (c Credential) CanonicalString() string {
	return CanonicalPrefix + "|" + c.NodeID + "|" + c.GatewayEdPublicKey + "|" + c.GatewayXPublicKey + "|" + c.NotBefore + "|" + c.ExpiresAt
}

// EdPublicKey decodes the gateway Ed25519 public key.
func (c Credential) EdPublicKey() (ed25519.PublicKey, error) {
	b, err := decodeBase64URL(c.GatewayEdPublicKey)
	if err != nil {
		return nil, fmt.Errorf("gatewayEdPublicKey: %w", err)
	}
	if len(b) != ed25519.PublicKeySize {
		return nil, fmt.Errorf("gatewayEdPublicKey: got %d bytes, want %d", len(b), ed25519.PublicKeySize)
	}
	return ed25519.PublicKey(b), nil
}

// XPublicKey decodes the gateway X25519 public key.
func (c Credential) XPublicKey() ([]byte, error) {
	b, err := decodeBase64URL(c.GatewayXPublicKey)
	if err != nil {
		return nil, fmt.Errorf("gatewayXPublicKey: %w", err)
	}
	if len(b) != X25519KeySize {
		return nil, fmt.Errorf("gatewayXPublicKey: got %d bytes, want %d", len(b), X25519KeySize)
	}
	return b, nil
}

// SignatureBytes decodes the Ed25519 signature.
func (c Credential) SignatureBytes() ([]byte, error) {
	b, err := decodeBase64URL(c.Signature)
	if err != nil {
		return nil, fmt.Errorf("signature: %w", err)
	}
	if len(b) != ed25519.SignatureSize {
		return nil, fmt.Errorf("signature: got %d bytes, want %d", len(b), ed25519.SignatureSize)
	}
	return b, nil
}

// Sign fills Signature using the node identity Ed25519 private key.
func (c *Credential) Sign(identityPrivateKey ed25519.PrivateKey) error {
	if len(identityPrivateKey) != ed25519.PrivateKeySize {
		return fmt.Errorf("identity private key: got %d bytes, want %d", len(identityPrivateKey), ed25519.PrivateKeySize)
	}
	if _, _, err := c.validateFields(); err != nil {
		return err
	}
	sig := ed25519.Sign(identityPrivateKey, []byte(c.CanonicalString()))
	c.Signature = base64.RawURLEncoding.EncodeToString(sig)
	return nil
}

// Verify checks the credential structure, node id, signature and validity
// window (with Leeway) at the given time.
func (c Credential) Verify(expectedNodeID string, identityPublicKey ed25519.PublicKey, now time.Time) error {
	notBefore, expiresAt, err := c.validateShape()
	if err != nil {
		return err
	}
	if expectedNodeID == "" {
		return errors.New("expected node id is required")
	}
	if c.NodeID != expectedNodeID {
		return fmt.Errorf("credential nodeId %q does not match expected %q", c.NodeID, expectedNodeID)
	}
	if len(identityPublicKey) != ed25519.PublicKeySize {
		return fmt.Errorf("identity public key: got %d bytes, want %d", len(identityPublicKey), ed25519.PublicKeySize)
	}
	sig, err := c.SignatureBytes()
	if err != nil {
		return err
	}
	if !ed25519.Verify(identityPublicKey, []byte(c.CanonicalString()), sig) {
		return errors.New("credential signature verification failed")
	}
	if now.Before(notBefore.Add(-Leeway)) {
		return fmt.Errorf("credential is not valid before %s", c.NotBefore)
	}
	if now.After(expiresAt.Add(Leeway)) {
		return fmt.Errorf("credential expired at %s", c.ExpiresAt)
	}
	return nil
}

// ValidateSelf validates the gateway's own credential: it cannot verify the
// node signature (the node identity private key never reaches the gateway)
// but it checks the fields, the node id, that the credential's gateway
// Ed25519 key matches the configured private key, and the validity window.
func (c Credential) ValidateSelf(nodeID string, gatewayEdPublicKey ed25519.PublicKey, now time.Time) error {
	notBefore, expiresAt, err := c.validateShape()
	if err != nil {
		return err
	}
	if c.NodeID != nodeID {
		return fmt.Errorf("credential nodeId %q does not match node_id %q", c.NodeID, nodeID)
	}
	credKey, err := c.EdPublicKey()
	if err != nil {
		return err
	}
	if len(gatewayEdPublicKey) != ed25519.PublicKeySize {
		return fmt.Errorf("gateway Ed25519 public key: got %d bytes, want %d", len(gatewayEdPublicKey), ed25519.PublicKeySize)
	}
	if !credKey.Equal(gatewayEdPublicKey) {
		return errors.New("credential gatewayEdPublicKey does not match the configured ed_private_key")
	}
	if now.Before(notBefore.Add(-Leeway)) {
		return fmt.Errorf("credential is not valid before %s", c.NotBefore)
	}
	if now.After(expiresAt.Add(Leeway)) {
		return fmt.Errorf("credential expired at %s", c.ExpiresAt)
	}
	return nil
}

func (c Credential) validateShape() (notBefore, expiresAt time.Time, err error) {
	notBefore, expiresAt, err = c.validateFields()
	if err != nil {
		return time.Time{}, time.Time{}, err
	}
	if _, err := c.SignatureBytes(); err != nil {
		return time.Time{}, time.Time{}, err
	}
	return notBefore, expiresAt, nil
}

func (c Credential) validateFields() (notBefore, expiresAt time.Time, err error) {
	if c.Version != Version {
		return time.Time{}, time.Time{}, fmt.Errorf("unsupported credential version %d", c.Version)
	}
	if c.NodeID == "" {
		return time.Time{}, time.Time{}, errors.New("credential nodeId is required")
	}
	if _, err := c.EdPublicKey(); err != nil {
		return time.Time{}, time.Time{}, err
	}
	if _, err := c.XPublicKey(); err != nil {
		return time.Time{}, time.Time{}, err
	}
	notBefore, err = parseTime("notBefore", c.NotBefore)
	if err != nil {
		return time.Time{}, time.Time{}, err
	}
	expiresAt, err = parseTime("expiresAt", c.ExpiresAt)
	if err != nil {
		return time.Time{}, time.Time{}, err
	}
	if expiresAt.Before(notBefore) {
		return time.Time{}, time.Time{}, errors.New("credential expiresAt is before notBefore")
	}
	return notBefore, expiresAt, nil
}

func parseTime(field, value string) (time.Time, error) {
	if value == "" {
		return time.Time{}, fmt.Errorf("%s is required", field)
	}
	t, err := time.Parse(time.RFC3339Nano, value)
	if err != nil {
		return time.Time{}, fmt.Errorf("%s: invalid ISO-8601 time: %w", field, err)
	}
	return t, nil
}

// decodeBase64URL accepts unpadded (canonical) base64url and, for tolerance
// with other implementations, padded base64url.
func decodeBase64URL(s string) ([]byte, error) {
	if s == "" {
		return nil, errors.New("empty value")
	}
	if b, err := base64.RawURLEncoding.DecodeString(s); err == nil {
		return b, nil
	}
	b, err := base64.URLEncoding.DecodeString(s)
	if err != nil {
		return nil, errors.New("invalid base64url encoding")
	}
	return b, nil
}
