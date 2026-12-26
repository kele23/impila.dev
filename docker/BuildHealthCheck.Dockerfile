############################################
# Build in Golang
############################################
FROM golang:1.21.4-bookworm
WORKDIR /app
ARG TARGETPLATFORM
COPY ./scripts/healthcheck.go ./scripts/healthcheck.go

# Compile healthcheck.go
RUN go build -x -o ./scripts/healthcheck ./scripts/healthcheck.go
