package credential

import (
	"crypto/ed25519"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"strings"
	"testing"
	"time"
)

const testNodeID = "11111111-1111-4111-8111-111111111111"

type testSigner struct {
	cred   Credential
	pub    ed25519.PublicKey
	priv   ed25519.PrivateKey
	nodeID string
}

func newTestSigner(t *testing.T, nodeID string, notBefore, expiresAt time.Time) testSigner {
	t.Helper()
	identityPub, identityPriv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatalf("generate identity key: %v", err)
	}
	gatewayPub, _, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatalf("generate gateway key: %v", err)
	}
	xPub := make([]byte, X25519KeySize)
	if _, err := rand.Read(xPub); err != nil {
		t.Fatalf("generate x key: %v", err)
	}
	c := Credential{
		Version:            Version,
		NodeID:             nodeID,
		GatewayEdPublicKey: base64.RawURLEncoding.EncodeToString(gatewayPub),
		GatewayXPublicKey:  base64.RawURLEncoding.EncodeToString(xPub),
		NotBefore:          formatTime(notBefore),
		ExpiresAt:          formatTime(expiresAt),
	}
	if err := c.Sign(identityPriv); err != nil {
		t.Fatalf("sign credential: %v", err)
	}
	return testSigner{cred: c, pub: identityPub, priv: identityPriv, nodeID: nodeID}
}

func formatTime(t time.Time) string {
	return t.UTC().Format("2006-01-02T15:04:05.000Z")
}

func TestVerifyValid(t *testing.T) {
	now := time.Now()
	s := newTestSigner(t, testNodeID, now.Add(-time.Hour), now.Add(time.Hour))
	if err := s.cred.Verify(testNodeID, s.pub, now); err != nil {
		t.Fatalf("valid credential rejected: %v", err)
	}
}

func TestCanonicalString(t *testing.T) {
	now := time.Now()
	s := newTestSigner(t, testNodeID, now.Add(-time.Hour), now.Add(time.Hour))
	want := "impila-gateway-credential-v1|" + testNodeID + "|" + s.cred.GatewayEdPublicKey + "|" + s.cred.GatewayXPublicKey + "|" + s.cred.NotBefore + "|" + s.cred.ExpiresAt
	if got := s.cred.CanonicalString(); got != want {
		t.Fatalf("canonical string mismatch:\n got %q\nwant %q", got, want)
	}
}

func TestVerifyTampered(t *testing.T) {
	now := time.Now()
	s := newTestSigner(t, testNodeID, now.Add(-time.Hour), now.Add(time.Hour))

	t.Run("gateway x key", func(t *testing.T) {
		c := s.cred
		other := make([]byte, X25519KeySize)
		_, _ = rand.Read(other)
		c.GatewayXPublicKey = base64.RawURLEncoding.EncodeToString(other)
		if err := c.Verify(testNodeID, s.pub, now); err == nil {
			t.Fatal("tampered gatewayXPublicKey accepted")
		}
	})

	t.Run("signature bytes", func(t *testing.T) {
		c := s.cred
		sig, err := base64.RawURLEncoding.DecodeString(c.Signature)
		if err != nil {
			t.Fatal(err)
		}
		sig[0] ^= 0xff
		c.Signature = base64.RawURLEncoding.EncodeToString(sig)
		if err := c.Verify(testNodeID, s.pub, now); err == nil {
			t.Fatal("tampered signature accepted")
		}
	})

	t.Run("notBefore changed", func(t *testing.T) {
		c := s.cred
		c.NotBefore = formatTime(now.Add(-30 * time.Minute))
		if err := c.Verify(testNodeID, s.pub, now); err == nil {
			t.Fatal("tampered notBefore accepted")
		}
	})

	t.Run("wrong identity key", func(t *testing.T) {
		otherPub, _, err := ed25519.GenerateKey(rand.Reader)
		if err != nil {
			t.Fatal(err)
		}
		if err := s.cred.Verify(testNodeID, otherPub, now); err == nil {
			t.Fatal("credential verified with the wrong identity key")
		}
	})

	t.Run("version", func(t *testing.T) {
		c := s.cred
		c.Version = 2
		if err := c.Verify(testNodeID, s.pub, now); err == nil {
			t.Fatal("unsupported version accepted")
		}
	})

	t.Run("short gateway key", func(t *testing.T) {
		c := s.cred
		c.GatewayEdPublicKey = base64.RawURLEncoding.EncodeToString(make([]byte, 31))
		if err := c.Verify(testNodeID, s.pub, now); err == nil {
			t.Fatal("short gateway key accepted")
		}
	})
}

func TestVerifyWrongNode(t *testing.T) {
	now := time.Now()
	s := newTestSigner(t, testNodeID, now.Add(-time.Hour), now.Add(time.Hour))
	if err := s.cred.Verify("22222222-2222-4222-8222-222222222222", s.pub, now); err == nil {
		t.Fatal("credential accepted for wrong expected node")
	}
}

func TestVerifyExpired(t *testing.T) {
	now := time.Now()
	s := newTestSigner(t, testNodeID, now.Add(-2*time.Hour), now.Add(-time.Hour))
	if err := s.cred.Verify(testNodeID, s.pub, now); err == nil {
		t.Fatal("expired credential accepted")
	}
}

func TestVerifySkewLeeway(t *testing.T) {
	now := time.Now()

	t.Run("expired one minute ago is inside leeway", func(t *testing.T) {
		s := newTestSigner(t, testNodeID, now.Add(-2*time.Hour), now.Add(-time.Minute))
		if err := s.cred.Verify(testNodeID, s.pub, now); err != nil {
			t.Fatalf("credential inside expiry leeway rejected: %v", err)
		}
	})

	t.Run("not valid yet by one minute is inside leeway", func(t *testing.T) {
		s := newTestSigner(t, testNodeID, now.Add(time.Minute), now.Add(2*time.Hour))
		if err := s.cred.Verify(testNodeID, s.pub, now); err != nil {
			t.Fatalf("credential inside notBefore leeway rejected: %v", err)
		}
	})

	t.Run("not valid for another six minutes is rejected", func(t *testing.T) {
		s := newTestSigner(t, testNodeID, now.Add(6*time.Minute), now.Add(2*time.Hour))
		if err := s.cred.Verify(testNodeID, s.pub, now); err == nil {
			t.Fatal("credential outside notBefore leeway accepted")
		}
	})

	t.Run("expired six minutes ago is rejected", func(t *testing.T) {
		s := newTestSigner(t, testNodeID, now.Add(-2*time.Hour), now.Add(-6*time.Minute))
		if err := s.cred.Verify(testNodeID, s.pub, now); err == nil {
			t.Fatal("credential outside expiry leeway accepted")
		}
	})
}

func TestJSONFieldNamesAndRoundTrip(t *testing.T) {
	now := time.Now()
	s := newTestSigner(t, testNodeID, now.Add(-time.Hour), now.Add(time.Hour))
	raw, err := json.Marshal(s.cred)
	if err != nil {
		t.Fatal(err)
	}
	for _, field := range []string{"version", "nodeId", "gatewayEdPublicKey", "gatewayXPublicKey", "notBefore", "expiresAt", "signature"} {
		if !strings.Contains(string(raw), "\""+field+"\"") {
			t.Errorf("marshaled credential is missing field %q: %s", field, raw)
		}
	}
	var decoded Credential
	if err := json.Unmarshal(raw, &decoded); err != nil {
		t.Fatal(err)
	}
	if err := decoded.Verify(testNodeID, s.pub, now); err != nil {
		t.Fatalf("round-tripped credential rejected: %v", err)
	}
}

func TestSignRejectsMalformed(t *testing.T) {
	_, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	c := Credential{Version: 1, NodeID: testNodeID}
	if err := c.Sign(priv); err == nil {
		t.Fatal("signed a credential with missing fields")
	}
}

func TestValidateSelf(t *testing.T) {
	now := time.Now()
	s := newTestSigner(t, testNodeID, now.Add(-time.Hour), now.Add(time.Hour))
	gwPub, err := s.cred.EdPublicKey()
	if err != nil {
		t.Fatal(err)
	}
	if err := s.cred.ValidateSelf(testNodeID, gwPub, now); err != nil {
		t.Fatalf("valid self credential rejected: %v", err)
	}
	if err := s.cred.ValidateSelf("33333333-3333-4333-8333-333333333333", gwPub, now); err == nil {
		t.Fatal("self credential accepted for a different node id")
	}
	otherPub, _, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	if err := s.cred.ValidateSelf(testNodeID, otherPub, now); err == nil {
		t.Fatal("self credential accepted with mismatched gateway key")
	}
	expired := newTestSigner(t, testNodeID, now.Add(-2*time.Hour), now.Add(-time.Hour))
	expiredPub, err := expired.cred.EdPublicKey()
	if err != nil {
		t.Fatal(err)
	}
	if err := expired.cred.ValidateSelf(testNodeID, expiredPub, now); err == nil {
		t.Fatal("expired self credential accepted")
	}
}
