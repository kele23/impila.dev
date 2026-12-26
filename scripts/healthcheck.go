/*
 * If changed, have to run `pnpm run build:healthcheck`.
 * This script should be run after a period of time (180s), because the server may need some time to prepare.
 */
package main

import (
	"crypto/tls"
	"io"
	"log"
	"net/http"
	"os"
	"strings"
	"time"
)

func envOr(names ...string) string {
	for _, name := range names {
		if value := os.Getenv(name); len(value) != 0 {
			return value
		}
	}
	return ""
}

func main() {
	// Is K8S + "impila" as the container name
	// See https://github.com/louislam/uptime-kuma/pull/2083
	isK8s := strings.HasPrefix(os.Getenv("IMPILA_PORT"), "tcp://")

	// process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0";
	http.DefaultTransport.(*http.Transport).TLSClientConfig = &tls.Config{
		InsecureSkipVerify: true,
	}

	client := http.Client{
		Timeout: 28 * time.Second,
	}

	sslKey := envOr("IMPILA_SSL_KEY", "NITRO_SSL_KEY")
	sslCert := envOr("IMPILA_SSL_CERT", "NITRO_SSL_CERT")

	hostname := envOr("IMPILA_HOSTNAME")
	if len(hostname) == 0 {
		hostname = "127.0.0.1"
	}

	port := ""
	// IMPILA_PORT is overridden by K8S unexpectedly,
	if !isK8s {
		port = envOr("IMPILA_PORT")
	}
	// The Nitro server listens on PORT (IMPILA_PORT is mapped to it by the app).
	if len(port) == 0 {
		port = envOr("NITRO_PORT", "PORT")
	}
	if len(port) == 0 {
		port = "5001"
	}

	protocol := ""
	if len(sslKey) != 0 && len(sslCert) != 0 {
		protocol = "https"
	} else {
		protocol = "http"
	}

	url := protocol + "://" + hostname + ":" + port + "/api/health"

	log.Println("Checking " + url)
	resp, err := client.Get(url)

	if err != nil {
		log.Fatalln(err)
	}

	defer resp.Body.Close()

	_, err = io.ReadAll(resp.Body)

	if err != nil {
		log.Fatalln(err)
	}

	log.Printf("Health Check OK [Res Code: %d]\n", resp.StatusCode)

}
