package dataplane

import (
	"bytes"
	"crypto/ed25519"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/asn1"
	"encoding/json"
	"errors"
	"fmt"
	"math/big"
	"time"

	"impila.local/gateway/internal/credential"
)

const alpnDataPlane = "impila-data/1"

// credentialExtensionOID carries the full credential JSON in the X.509 leaf.
var credentialExtensionOID = asn1.ObjectIdentifier{1, 3, 6, 1, 4, 1, 57507, 1, 1}

func buildSelfSignedCert(cred credential.Credential, priv ed25519.PrivateKey) (tls.Certificate, error) {
	credJSON, err := json.Marshal(cred)
	if err != nil {
		return tls.Certificate{}, err
	}
	serial, err := rand.Int(rand.Reader, new(big.Int).Lsh(big.NewInt(1), 128))
	if err != nil {
		return tls.Certificate{}, err
	}
	now := time.Now()
	tmpl := &x509.Certificate{
		SerialNumber:          serial,
		Subject:               pkix.Name{CommonName: cred.NodeID},
		NotBefore:             now.Add(-time.Hour),
		NotAfter:              now.Add(365 * 24 * time.Hour),
		KeyUsage:              x509.KeyUsageDigitalSignature,
		ExtKeyUsage:           []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth, x509.ExtKeyUsageClientAuth},
		BasicConstraintsValid: true,
		ExtraExtensions: []pkix.Extension{
			{Id: credentialExtensionOID, Value: credJSON},
		},
	}
	der, err := x509.CreateCertificate(rand.Reader, tmpl, tmpl, priv.Public(), priv)
	if err != nil {
		return tls.Certificate{}, err
	}
	leaf, err := x509.ParseCertificate(der)
	if err != nil {
		return tls.Certificate{}, err
	}
	return tls.Certificate{Certificate: [][]byte{der}, PrivateKey: priv, Leaf: leaf}, nil
}

func credentialFromCert(cert *x509.Certificate) (credential.Credential, error) {
	for _, ext := range cert.Extensions {
		if ext.Id.Equal(credentialExtensionOID) {
			var cred credential.Credential
			if err := json.Unmarshal(ext.Value, &cred); err != nil {
				return credential.Credential{}, fmt.Errorf("impila: decoding credential extension: %w", err)
			}
			return cred, nil
		}
	}
	return credential.Credential{}, errors.New("impila: certificate has no credential extension")
}

// verifyPeerCredential checks that the certificate key matches the credential
// and that the credential is valid, signed by identityKey for expectedNodeID.
func verifyPeerCredential(cert *x509.Certificate, cred credential.Credential, expectedNodeID string, identityKey ed25519.PublicKey, now time.Time) error {
	pub, ok := cert.PublicKey.(ed25519.PublicKey)
	if !ok {
		return errors.New("impila: peer certificate key is not Ed25519")
	}
	credKey, err := cred.EdPublicKey()
	if err != nil {
		return fmt.Errorf("impila: peer credential: %w", err)
	}
	if !bytes.Equal(pub, credKey) {
		return errors.New("impila: peer certificate public key does not match credential gatewayEdPublicKey")
	}
	if cert.Subject.CommonName != cred.NodeID {
		return fmt.Errorf("impila: peer certificate CN %q does not match credential nodeId %q", cert.Subject.CommonName, cred.NodeID)
	}
	if err := cred.Verify(expectedNodeID, identityKey, now); err != nil {
		return fmt.Errorf("impila: peer credential: %w", err)
	}
	return nil
}

// serverTLSConfig returns the mutual-TLS configuration for the QUIC listener
// and the WebSocket acceptor. Peer credentials are looked up in the current
// runtime config on every handshake so reloads take effect without rebinding.
func (m *Manager) serverTLSConfig(own tls.Certificate) *tls.Config {
	return &tls.Config{
		Certificates: []tls.Certificate{own},
		NextProtos:   []string{alpnDataPlane},
		MinVersion:   tls.VersionTLS13,
		ClientAuth:   tls.RequireAnyClientCert,
		// Chain verification is intentionally replaced by credential verification.
		InsecureSkipVerify: true,
		VerifyPeerCertificate: func(rawCerts [][]byte, _ [][]*x509.Certificate) error {
			if len(rawCerts) == 0 {
				return errors.New("impila: peer presented no certificate")
			}
			leaf, err := x509.ParseCertificate(rawCerts[0])
			if err != nil {
				return fmt.Errorf("impila: parsing peer certificate: %w", err)
			}
			cred, err := credentialFromCert(leaf)
			if err != nil {
				return err
			}
			key, ok := m.peerIdentityKey(cred.NodeID)
			if !ok {
				return fmt.Errorf("impila: unknown peer %q", cred.NodeID)
			}
			return verifyPeerCredential(leaf, cred, cred.NodeID, key, time.Now())
		},
	}
}

// clientTLSConfig returns the mutual-TLS configuration for dialing one peer.
func clientTLSConfig(own tls.Certificate, peerID string, identityKey ed25519.PublicKey) *tls.Config {
	return &tls.Config{
		Certificates: []tls.Certificate{own},
		NextProtos:   []string{alpnDataPlane},
		MinVersion:   tls.VersionTLS13,
		// Chain verification is intentionally replaced by credential verification.
		InsecureSkipVerify: true,
		VerifyPeerCertificate: func(rawCerts [][]byte, _ [][]*x509.Certificate) error {
			if len(rawCerts) == 0 {
				return errors.New("impila: peer presented no certificate")
			}
			leaf, err := x509.ParseCertificate(rawCerts[0])
			if err != nil {
				return fmt.Errorf("impila: parsing peer certificate: %w", err)
			}
			cred, err := credentialFromCert(leaf)
			if err != nil {
				return err
			}
			if cred.NodeID != peerID {
				return fmt.Errorf("impila: peer node id %q does not match expected %q", cred.NodeID, peerID)
			}
			return verifyPeerCredential(leaf, cred, peerID, identityKey, time.Now())
		},
	}
}

// peerIdentityKey looks up the identity Ed25519 public key of a configured peer.
func (m *Manager) peerIdentityKey(nodeID string) (ed25519.PublicKey, bool) {
	rt := m.currentRT()
	if rt == nil {
		return nil, false
	}
	pc, ok := rt.peers[nodeID]
	if !ok {
		return nil, false
	}
	return pc.identityKey, true
}

// peerIDFromTLSState extracts the verified peer node id from a completed
// handshake. Verification itself was done by VerifyPeerCertificate.
func peerIDFromTLSState(state tls.ConnectionState) (string, error) {
	if len(state.PeerCertificates) == 0 {
		return "", errors.New("impila: peer presented no certificate")
	}
	cred, err := credentialFromCert(state.PeerCertificates[0])
	if err != nil {
		return "", err
	}
	if cred.NodeID == "" {
		return "", errors.New("impila: peer credential has empty nodeId")
	}
	return cred.NodeID, nil
}
