package dataplane

import (
	"bytes"
	"crypto/ed25519"
	"crypto/tls"
	"encoding/base64"
	"errors"
	"fmt"
	"net"
	"net/url"
	"strconv"
	"strings"
	"time"

	"impila.local/gateway/internal/credential"
)

const (
	// SchemaVersion is the supported apps.impila config schema version.
	SchemaVersion = 1
	// Version is the gateway module version reported by the status endpoint.
	Version = "0.1.0"

	// DefaultMaxStreamsPerPeer is the default concurrent stream limit per peer.
	DefaultMaxStreamsPerPeer = 256
	// DefaultMaxStreamsPerRoute is the default concurrent stream limit per route.
	DefaultMaxStreamsPerRoute = 128
	// DefaultConnectionIdleMs is the default idle connection timeout.
	DefaultConnectionIdleMs = 120000
	// DefaultHandshakeTimeoutMs is the default handshake timeout.
	DefaultHandshakeTimeoutMs = 3000

	wsPath = "/peer-data"
)

// Config is the apps.impila configuration object.
type Config struct {
	SchemaVersion int                   `json:"schema_version"`
	NodeID        string                `json:"node_id"`
	Credential    credential.Credential `json:"credential"`
	Keys          Keys                  `json:"keys"`
	Data          DataConfig            `json:"data"`
	Peers         []PeerConfig          `json:"peers,omitempty"`
	Routes        []RouteConfig         `json:"routes,omitempty"`
	Limits        *Limits               `json:"limits,omitempty"`
}

// Keys are the gateway's own private keys (base64url raw).
type Keys struct {
	EdPrivateKey string `json:"ed_private_key"`
	XPrivateKey  string `json:"x_private_key"`
}

// DataConfig holds the data plane listen addresses.
type DataConfig struct {
	UDPListen string `json:"udp_listen"`
	WSListen  string `json:"ws_listen"`
}

// PeerConfig describes a remote gateway peer.
type PeerConfig struct {
	NodeID              string                `json:"node_id"`
	IdentityEdPublicKey string                `json:"identity_ed_public_key"`
	Credential          credential.Credential `json:"credential"`
	UDPHost             string                `json:"udp_host"`
	UDPPort             int                   `json:"udp_port"`
	WSURL               string                `json:"ws_url"`
}

// RouteConfig describes a local route served by this gateway.
type RouteConfig struct {
	ID     string   `json:"id"`
	Listen string   `json:"listen"`
	Peers  []string `json:"peers,omitempty"`
}

// Limits holds stream and timeout limits.
type Limits struct {
	MaxStreamsPerPeer  int `json:"max_streams_per_peer"`
	MaxStreamsPerRoute int `json:"max_streams_per_route"`
	ConnectionIdleMs   int `json:"connection_idle_ms"`
	HandshakeTimeoutMs int `json:"handshake_timeout_ms"`
}

// DefaultLimits returns the contract defaults.
func DefaultLimits() Limits {
	return Limits{
		MaxStreamsPerPeer:  DefaultMaxStreamsPerPeer,
		MaxStreamsPerRoute: DefaultMaxStreamsPerRoute,
		ConnectionIdleMs:   DefaultConnectionIdleMs,
		HandshakeTimeoutMs: DefaultHandshakeTimeoutMs,
	}
}

type runtimeConfig struct {
	nodeID     string
	ownCred    credential.Credential
	ownCert    tls.Certificate
	peers      map[string]*peerConfig
	peerOrder  []string
	routes     map[string]*routeConfig
	routeOrder []string
	limits     Limits
	udpListen  string
	wsListen   string
}

type peerConfig struct {
	nodeID      string
	identityKey ed25519.PublicKey
	cred        credential.Credential
	udpAddr     string
	wsURL       string
}

type routeConfig struct {
	id     string
	listen string
	peers  map[string]struct{}
}

// buildRuntime validates cfg and returns the immutable runtime snapshot.
func buildRuntime(cfg *Config, now time.Time) (*runtimeConfig, error) {
	if cfg == nil {
		return nil, errors.New("impila: config is nil")
	}
	if cfg.SchemaVersion != SchemaVersion {
		return nil, fmt.Errorf("schema_version: unsupported version %d (want %d)", cfg.SchemaVersion, SchemaVersion)
	}
	if cfg.NodeID == "" || strings.TrimSpace(cfg.NodeID) != cfg.NodeID {
		return nil, errors.New("node_id: must be a non-empty identifier without surrounding whitespace")
	}

	edPriv, err := decodeBase64URL(cfg.Keys.EdPrivateKey)
	if err != nil {
		return nil, fmt.Errorf("keys.ed_private_key: %w", err)
	}
	var edPrivKey ed25519.PrivateKey
	switch len(edPriv) {
	case ed25519.SeedSize:
		// Accept the 32-byte RFC 8032 seed (emitted by @noble/curves in Impila)
		// and expand it to Go's 64-byte private key form.
		edPrivKey = ed25519.NewKeyFromSeed(edPriv)
	case ed25519.PrivateKeySize:
		expected := ed25519.NewKeyFromSeed(edPriv[:ed25519.SeedSize])
		if !bytes.Equal(expected, edPriv) {
			return nil, errors.New("keys.ed_private_key: seed and public key halves are inconsistent")
		}
		edPrivKey = ed25519.PrivateKey(edPriv)
	default:
		return nil, fmt.Errorf("keys.ed_private_key: got %d bytes, want %d (seed) or %d (expanded key)", len(edPriv), ed25519.SeedSize, ed25519.PrivateKeySize)
	}
	edPubKey, ok := edPrivKey.Public().(ed25519.PublicKey)
	if !ok {
		return nil, errors.New("keys.ed_private_key: not an Ed25519 private key")
	}
	if err := cfg.Credential.ValidateSelf(cfg.NodeID, edPubKey, now); err != nil {
		return nil, fmt.Errorf("credential: %w", err)
	}
	xPriv, err := decodeBase64URL(cfg.Keys.XPrivateKey)
	if err != nil {
		return nil, fmt.Errorf("keys.x_private_key: %w", err)
	}
	if len(xPriv) != credential.X25519KeySize {
		return nil, fmt.Errorf("keys.x_private_key: got %d bytes, want %d", len(xPriv), credential.X25519KeySize)
	}

	if err := validateListen("data.udp_listen", cfg.Data.UDPListen); err != nil {
		return nil, err
	}
	if err := validateListen("data.ws_listen", cfg.Data.WSListen); err != nil {
		return nil, err
	}

	limits, err := normalizeLimits(cfg.Limits)
	if err != nil {
		return nil, err
	}

	peers := make(map[string]*peerConfig, len(cfg.Peers))
	peerOrder := make([]string, 0, len(cfg.Peers))
	for i := range cfg.Peers {
		pc := cfg.Peers[i]
		if pc.NodeID == "" || strings.TrimSpace(pc.NodeID) != pc.NodeID {
			return nil, fmt.Errorf("peers[%d].node_id: must be a non-empty identifier without surrounding whitespace", i)
		}
		if pc.NodeID == cfg.NodeID {
			return nil, fmt.Errorf("peers[%d].node_id: peer cannot be the local node", i)
		}
		if _, dup := peers[pc.NodeID]; dup {
			return nil, fmt.Errorf("peers[%d].node_id: duplicate peer %q", i, pc.NodeID)
		}
		idKeyBytes, err := decodeBase64URL(pc.IdentityEdPublicKey)
		if err != nil {
			return nil, fmt.Errorf("peers[%d].identity_ed_public_key: %w", i, err)
		}
		if len(idKeyBytes) != ed25519.PublicKeySize {
			return nil, fmt.Errorf("peers[%d].identity_ed_public_key: got %d bytes, want %d", i, len(idKeyBytes), ed25519.PublicKeySize)
		}
		idKey := ed25519.PublicKey(idKeyBytes)
		if err := pc.Credential.Verify(pc.NodeID, idKey, now); err != nil {
			return nil, fmt.Errorf("peers[%d].credential: %w", i, err)
		}
		if pc.UDPHost == "" || strings.TrimSpace(pc.UDPHost) != pc.UDPHost {
			return nil, fmt.Errorf("peers[%d].udp_host: required", i)
		}
		if pc.UDPPort < 1 || pc.UDPPort > 65535 {
			return nil, fmt.Errorf("peers[%d].udp_port: %d is out of range", i, pc.UDPPort)
		}
		if err := validateWSURL(pc.WSURL); err != nil {
			return nil, fmt.Errorf("peers[%d].ws_url: %w", i, err)
		}
		peers[pc.NodeID] = &peerConfig{
			nodeID:      pc.NodeID,
			identityKey: idKey,
			cred:        pc.Credential,
			udpAddr:     net.JoinHostPort(pc.UDPHost, strconv.Itoa(pc.UDPPort)),
			wsURL:       pc.WSURL,
		}
		peerOrder = append(peerOrder, pc.NodeID)
	}

	routes := make(map[string]*routeConfig, len(cfg.Routes))
	routeOrder := make([]string, 0, len(cfg.Routes))
	for i := range cfg.Routes {
		rc := cfg.Routes[i]
		if rc.ID == "" || strings.TrimSpace(rc.ID) != rc.ID {
			return nil, fmt.Errorf("routes[%d].id: must be a non-empty identifier without surrounding whitespace", i)
		}
		if len(rc.ID) > 1024 {
			return nil, fmt.Errorf("routes[%d].id: exceeds maximum length", i)
		}
		if _, dup := routes[rc.ID]; dup {
			return nil, fmt.Errorf("routes[%d].id: duplicate route %q", i, rc.ID)
		}
		host, port, err := net.SplitHostPort(rc.Listen)
		if err != nil {
			return nil, fmt.Errorf("routes[%d].listen: %w", i, err)
		}
		if host == "" {
			return nil, fmt.Errorf("routes[%d].listen: must be a loopback address", i)
		}
		if host != "localhost" {
			ip := net.ParseIP(host)
			if ip == nil || !ip.IsLoopback() {
				return nil, fmt.Errorf("routes[%d].listen: %q is not a loopback address", i, host)
			}
		}
		pn, err := strconv.Atoi(port)
		if err != nil || pn < 1 || pn > 65535 {
			return nil, fmt.Errorf("routes[%d].listen: invalid port %q", i, port)
		}
		allowed := make(map[string]struct{}, len(rc.Peers))
		for _, peerID := range rc.Peers {
			if peerID == "" || strings.TrimSpace(peerID) != peerID {
				return nil, fmt.Errorf("routes[%d].peers: peer node id must not be empty or have surrounding whitespace", i)
			}
			// Route ACLs may reference peers that are not currently in peers[]
			// (for example a zero-weight participant); such a peer can never
			// authenticate, so it simply has no effect.
			allowed[peerID] = struct{}{}
		}
		routes[rc.ID] = &routeConfig{id: rc.ID, listen: rc.Listen, peers: allowed}
		routeOrder = append(routeOrder, rc.ID)
	}

	cert, err := buildSelfSignedCert(cfg.Credential, edPrivKey)
	if err != nil {
		return nil, fmt.Errorf("building gateway certificate: %w", err)
	}

	return &runtimeConfig{
		nodeID:     cfg.NodeID,
		ownCred:    cfg.Credential,
		ownCert:    cert,
		peers:      peers,
		peerOrder:  peerOrder,
		routes:     routes,
		routeOrder: routeOrder,
		limits:     limits,
		udpListen:  cfg.Data.UDPListen,
		wsListen:   cfg.Data.WSListen,
	}, nil
}

// ValidateConfig validates cfg without binding listeners or dialing peers.
// It is used by the Caddy app during Provision (so caddy validate works).
func ValidateConfig(cfg *Config) error {
	_, err := buildRuntime(cfg, time.Now())
	return err
}

func normalizeLimits(in *Limits) (Limits, error) {
	limits := DefaultLimits()
	if in == nil {
		return limits, nil
	}
	fields := []struct {
		name string
		v    int
		dst  *int
	}{
		{"limits.max_streams_per_peer", in.MaxStreamsPerPeer, &limits.MaxStreamsPerPeer},
		{"limits.max_streams_per_route", in.MaxStreamsPerRoute, &limits.MaxStreamsPerRoute},
		{"limits.connection_idle_ms", in.ConnectionIdleMs, &limits.ConnectionIdleMs},
		{"limits.handshake_timeout_ms", in.HandshakeTimeoutMs, &limits.HandshakeTimeoutMs},
	}
	for _, f := range fields {
		if f.v < 0 {
			return Limits{}, fmt.Errorf("%s: must not be negative", f.name)
		}
		if f.v > 0 {
			*f.dst = f.v
		}
	}
	return limits, nil
}

func validateListen(field, addr string) error {
	if addr == "" {
		return fmt.Errorf("%s: required", field)
	}
	host, port, err := net.SplitHostPort(addr)
	if err != nil {
		return fmt.Errorf("%s: %w", field, err)
	}
	if host != "" && net.ParseIP(host) == nil {
		return fmt.Errorf("%s: host %q must be an IP address or empty", field, host)
	}
	pn, err := strconv.Atoi(port)
	if err != nil || pn < 0 || pn > 65535 {
		return fmt.Errorf("%s: invalid port %q", field, port)
	}
	return nil
}

func validateWSURL(raw string) error {
	if raw == "" {
		return errors.New("required")
	}
	u, err := url.Parse(raw)
	if err != nil {
		return err
	}
	if u.Scheme != "ws" && u.Scheme != "wss" {
		return fmt.Errorf("scheme must be ws or wss")
	}
	if u.Host == "" {
		return errors.New("host is required")
	}
	if u.Path != wsPath {
		return fmt.Errorf("path must be %s", wsPath)
	}
	return nil
}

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
