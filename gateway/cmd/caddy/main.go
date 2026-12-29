// Command caddy is the Impila gateway binary: stock Caddy plus the Impila
// modules (impila app, admin status endpoint, impila_peer transport and the
// impila_certstore storage module).
package main

import (
	caddycmd "github.com/caddyserver/caddy/v2/cmd"

	// Standard Caddy modules (http, reverse_proxy, etc.).
	_ "github.com/caddyserver/caddy/v2/modules/standard"

	// Impila gateway modules.
	_ "impila.local/gateway/modules"
)

func main() {
	caddycmd.Main()
}
