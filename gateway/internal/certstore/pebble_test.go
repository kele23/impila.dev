package certstore

import (
	"bytes"
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/json"
	"encoding/pem"
	"errors"
	"fmt"
	"io"
	"math/big"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/caddyserver/certmagic"
	"github.com/miekg/dns"
	"go.uber.org/zap"

	"impila.local/gateway/internal/certstore/certstoretest"
)

// TestPebbleRealIssuance runs a real certmagic HTTP-01 issuance against a
// local Pebble ACME server backed by the fake Impila certstore API and our
// Storage. The test is skipped when the Pebble binary or its helper sources
// are unavailable; set PEBBLE_BIN to point at a pebble binary to run it.
func TestPebbleRealIssuance(t *testing.T) {
	if testing.Short() {
		t.Skip("skipping Pebble issuance in -short mode")
	}
	pebbleBin := pebbleBinary(t)

	certPEM, keyPEM, roots := generatePebbleListenerCert(t)
	workDir := t.TempDir()
	certPath := filepath.Join(workDir, "pebble-cert.pem")
	keyPath := filepath.Join(workDir, "pebble-key.pem")
	if err := os.WriteFile(certPath, certPEM, 0o600); err != nil {
		t.Fatalf("write pebble cert: %v", err)
	}
	if err := os.WriteFile(keyPath, keyPEM, 0o600); err != nil {
		t.Fatalf("write pebble key: %v", err)
	}
	ports := freeTCPPorts(t, 6)
	acmePort, mgmtPort, httpPort, tlsPort, altHTTPPort, altTLSALPNPort := ports[0], ports[1], ports[2], ports[3], ports[4], ports[5]

	pebbleCfg := map[string]any{
		"pebble": map[string]any{
			"listenAddress":                  fmt.Sprintf("127.0.0.1:%d", acmePort),
			"managementListenAddress":        fmt.Sprintf("127.0.0.1:%d", mgmtPort),
			"certificate":                    certPath,
			"privateKey":                     keyPath,
			"httpPort":                       httpPort,
			"tlsPort":                        tlsPort,
			"ocspResponderURL":               "",
			"externalAccountBindingRequired": false,
			"domainBlocklist":                []string{},
			"retryAfter":                     map[string]any{"authz": 0, "order": 0},
			"keyAlgorithm":                   "ecdsa",
		},
	}
	cfgBytes, err := json.Marshal(pebbleCfg)
	if err != nil {
		t.Fatalf("marshal pebble config: %v", err)
	}
	cfgPath := filepath.Join(workDir, "pebble-config.json")
	if err := os.WriteFile(cfgPath, cfgBytes, 0o600); err != nil {
		t.Fatalf("write pebble config: %v", err)
	}

	dnsAddr := startTestDNS(t)
	logBuf := &syncBuffer{}
	pebbleCmd := exec.Command(pebbleBin, "-config", cfgPath, "-dnsserver", dnsAddr)
	pebbleCmd.Env = append(os.Environ(), "PEBBLE_VA_ALWAYS_VALID=1", "PEBBLE_VA_NOSLEEP=1")
	pebbleCmd.Stdout = logBuf
	pebbleCmd.Stderr = logBuf
	if err := pebbleCmd.Start(); err != nil {
		t.Fatalf("start pebble: %v", err)
	}
	t.Cleanup(func() {
		if pebbleCmd.Process != nil {
			_ = pebbleCmd.Process.Kill()
			_, _ = pebbleCmd.Process.Wait()
		}
	})

	baseURL := fmt.Sprintf("https://127.0.0.1:%d", acmePort)
	httpClient := &http.Client{
		Transport: &http.Transport{TLSClientConfig: &tls.Config{RootCAs: roots, MinVersion: tls.VersionTLS12}},
		Timeout:   2 * time.Second,
	}
	deadline := time.Now().Add(15 * time.Second)
	var lastErr error
	for {
		resp, err := httpClient.Get(baseURL + "/dir")
		if err == nil {
			_ = resp.Body.Close()
			if resp.StatusCode == http.StatusOK {
				break
			}
			lastErr = fmt.Errorf("directory status %s", resp.Status)
		} else {
			lastErr = err
		}
		if time.Now().After(deadline) {
			t.Fatalf("pebble did not become ready: %v\n%s", lastErr, logBuf.String())
		}
		time.Sleep(100 * time.Millisecond)
	}
	if resp, err := httpClient.Get(fmt.Sprintf("https://127.0.0.1:%d/roots/0", mgmtPort)); err == nil {
		body, _ := io.ReadAll(resp.Body)
		_ = resp.Body.Close()
		if resp.StatusCode == http.StatusOK {
			roots.AppendCertsFromPEM(body)
		}
	}

	fake := certstoretest.New(t, certstoretest.Options{
		Tokens: []string{"token-a", "token-b"},
		ACL:    certstoretest.AllowPrefixes("acme", "certificates"),
	})
	stA := newTestStorage(t, fake.URL, "token-a", t.TempDir(), func(o *StorageOptions) {
		o.LockTTL = 5 * time.Second
	})
	stB := newTestStorage(t, fake.URL, "token-b", t.TempDir(), func(o *StorageOptions) {
		o.LockTTL = 5 * time.Second
	})

	logger := zap.NewNop()
	cache := certmagic.NewCache(certmagic.CacheOptions{
		GetConfigForCert: func(certmagic.Certificate) (*certmagic.Config, error) {
			return nil, errors.New("not used")
		},
		Logger: logger,
	})
	defer cache.Stop()
	cfg := certmagic.New(cache, certmagic.Config{
		Storage:             stA,
		Logger:              logger,
		DisableStorageCheck: true, // the Impila ACL only allows acme/ and certificates/ keys
	})
	issuer := certmagic.NewACMEIssuer(cfg, certmagic.ACMEIssuer{
		CA:                      baseURL + "/dir",
		Email:                   "gateway@example.test",
		Agreed:                  true,
		TrustedRoots:            roots,
		ListenHost:              "127.0.0.1",
		AltHTTPPort:             altHTTPPort,
		AltTLSALPNPort:          altTLSALPNPort,
		DisableTLSALPNChallenge: true,
		CertObtainTimeout:       45 * time.Second,
		Logger:                  logger,
	})
	cfg.Issuers = []certmagic.Issuer{issuer}

	ctx, cancel := context.WithTimeout(context.Background(), 90*time.Second)
	defer cancel()
	domain := "gateway.test"
	if err := cfg.ManageSync(ctx, []string{domain}); err != nil {
		t.Fatalf("ManageSync: %v\npebble log:\n%s", err, logBuf.String())
	}

	certKey := certmagic.StorageKeys.SiteCert(issuer.IssuerKey(), domain)
	keyKey := certmagic.StorageKeys.SitePrivateKey(issuer.IssuerKey(), domain)
	certA, err := stA.Load(ctx, certKey)
	if err != nil {
		t.Fatalf("load issued cert from A: %v", err)
	}
	certB, err := stB.Load(ctx, certKey)
	if err != nil {
		t.Fatalf("load issued cert from B: %v", err)
	}
	if !bytes.Equal(certA, certB) {
		t.Fatal("certificate loaded by instance B differs from instance A")
	}
	block, _ := pem.Decode(certA)
	if block == nil {
		t.Fatal("issued certificate is not PEM")
	}
	leaf, err := x509.ParseCertificate(block.Bytes)
	if err != nil {
		t.Fatalf("parse issued certificate: %v", err)
	}
	foundDomain := false
	for _, name := range leaf.DNSNames {
		if name == domain {
			foundDomain = true
		}
	}
	if !foundDomain {
		t.Fatalf("issued certificate DNS names = %v, want %q", leaf.DNSNames, domain)
	}
	keyB, err := stB.Load(ctx, keyKey)
	if err != nil || len(keyB) == 0 {
		t.Fatalf("load issued key from B = %d bytes, %v", len(keyB), err)
	}

	records := fake.Requests()
	sawLock := false
	sawCertStore := false
	for _, rec := range records {
		if rec.Op == "lock" {
			sawLock = true
		}
		if rec.Op == "store" {
			if key, ok := rec.Body["key"].(string); ok && strings.HasPrefix(key, "certificates/") {
				sawCertStore = true
			}
		}
	}
	if !sawLock {
		t.Fatalf("certmagic did not lock through storage; %d requests", len(records))
	}
	if !sawCertStore {
		t.Fatalf("certmagic did not store certificate material through storage; %d requests", len(records))
	}
}

func pebbleBinary(t *testing.T) string {
	t.Helper()
	candidates := []string{os.Getenv("PEBBLE_BIN"), "/tmp/gateway-spike-certs/pebble"}
	for _, candidate := range candidates {
		if candidate == "" {
			continue
		}
		info, err := os.Stat(candidate)
		if err == nil && !info.IsDir() {
			return candidate
		}
	}
	if path, err := exec.LookPath("pebble"); err == nil {
		return path
	}
	t.Skip("Pebble binary not found; set PEBBLE_BIN to run the real ACME issuance test")
	return ""
}

func freeTCPPorts(t *testing.T, n int) []int {
	t.Helper()
	listeners := make([]net.Listener, 0, n)
	ports := make([]int, 0, n)
	for i := 0; i < n; i++ {
		ln, err := net.Listen("tcp", "127.0.0.1:0")
		if err != nil {
			for _, l := range listeners {
				_ = l.Close()
			}
			t.Fatalf("reserve tcp port: %v", err)
		}
		listeners = append(listeners, ln)
		ports = append(ports, ln.Addr().(*net.TCPAddr).Port)
	}
	for _, ln := range listeners {
		_ = ln.Close()
	}
	return ports
}

func generatePebbleListenerCert(t *testing.T) (certPEM, keyPEM []byte, roots *x509.CertPool) {
	t.Helper()
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatalf("generate pebble key: %v", err)
	}
	serial, err := rand.Int(rand.Reader, new(big.Int).Lsh(big.NewInt(1), 128))
	if err != nil {
		t.Fatalf("generate serial: %v", err)
	}
	tmpl := x509.Certificate{
		SerialNumber:          serial,
		Subject:               pkix.Name{CommonName: "pebble-local"},
		NotBefore:             time.Now().Add(-time.Hour),
		NotAfter:              time.Now().Add(24 * time.Hour),
		KeyUsage:              x509.KeyUsageDigitalSignature | x509.KeyUsageCertSign,
		ExtKeyUsage:           []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth},
		BasicConstraintsValid: true,
		IsCA:                  true,
		DNSNames:              []string{"localhost"},
		IPAddresses:           []net.IP{net.ParseIP("127.0.0.1")},
	}
	der, err := x509.CreateCertificate(rand.Reader, &tmpl, &tmpl, &key.PublicKey, key)
	if err != nil {
		t.Fatalf("create pebble cert: %v", err)
	}
	keyDER, err := x509.MarshalECPrivateKey(key)
	if err != nil {
		t.Fatalf("marshal pebble key: %v", err)
	}
	certPEM = pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der})
	keyPEM = pem.EncodeToMemory(&pem.Block{Type: "EC PRIVATE KEY", Bytes: keyDER})
	roots = x509.NewCertPool()
	if !roots.AppendCertsFromPEM(certPEM) {
		t.Fatal("parse generated pebble cert")
	}
	return certPEM, keyPEM, roots
}

func startTestDNS(t *testing.T) string {
	t.Helper()
	pc, err := net.ListenPacket("udp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("listen dns: %v", err)
	}
	addr := pc.LocalAddr().String()
	handler := dns.HandlerFunc(func(w dns.ResponseWriter, r *dns.Msg) {
		m := new(dns.Msg)
		m.SetReply(r)
		m.Authoritative = true
		for _, q := range r.Question {
			if q.Qtype == dns.TypeA {
				m.Answer = append(m.Answer, &dns.A{
					Hdr: dns.RR_Header{Name: q.Name, Rrtype: dns.TypeA, Class: dns.ClassINET, Ttl: 5},
					A:   net.ParseIP("127.0.0.1"),
				})
			}
		}
		_ = w.WriteMsg(m)
	})
	server := &dns.Server{PacketConn: pc, Handler: handler}
	go func() { _ = server.ActivateAndServe() }()
	t.Cleanup(func() { _ = server.Shutdown() })
	return addr
}

type syncBuffer struct {
	mu  sync.Mutex
	buf bytes.Buffer
}

func (b *syncBuffer) Write(p []byte) (int, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.Write(p)
}

func (b *syncBuffer) String() string {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.String()
}
