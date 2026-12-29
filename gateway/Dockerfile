# syntax=docker/dockerfile:1

# Build context is the repository root:
#   docker build -f gateway/Dockerfile -t impila-gateway .

# Build on the native build platform and cross-compile for TARGETOS/TARGETARCH so
# multi-arch builds do not run the Go compiler under QEMU.
FROM --platform=$BUILDPLATFORM golang:1.26-alpine AS build
ARG TARGETOS
ARG TARGETARCH

WORKDIR /src/gateway
ENV CGO_ENABLED=0

COPY gateway/go.mod gateway/go.sum ./
RUN go mod download

COPY gateway/ ./
RUN GOOS=${TARGETOS:-linux} GOARCH=${TARGETARCH:-$(go env GOARCH)} go build -trimpath -ldflags="-s -w" -o /usr/bin/caddy ./cmd/caddy

FROM alpine:3.22

RUN apk add --no-cache ca-certificates curl \
    && mkdir -p /data /config /etc/caddy

COPY --from=build /usr/bin/caddy /usr/bin/caddy

ENV XDG_DATA_HOME=/data \
    XDG_CONFIG_HOME=/config

# Ports are informational only; publish the ports referenced by the generated config.
EXPOSE 80 443 443/udp 2019 8443/udp 8444/tcp

# No ENTRYPOINT: the compose service command is the source of truth.
CMD ["caddy","run","--config","/etc/caddy/caddy.json"]
