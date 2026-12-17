package main

import (
	"context"
	"flag"
	"io"
	"os"
	"os/signal"
	"syscall"
)

func loadConfiguration(getenv func(string) string) (config, error) {
	path := getenv("WG_CONFIG_FILE")
	if path == "" || getenv("STARFRONT_TELESCOPE_IP") == "" {
		return config{}, configError("configuration_missing")
	}
	f, err := os.Open(path)
	if err != nil {
		return config{}, configError("configuration_invalid")
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil || !info.Mode().IsRegular() || info.Mode().Perm()&0077 != 0 || info.Size() > 65536 {
		return config{}, configError("configuration_invalid")
	}
	data, err := io.ReadAll(io.LimitReader(f, 65537))
	if err != nil || len(data) > 65536 {
		return config{}, configError("configuration_invalid")
	}
	return parseConfig(data, getenv("STARFRONT_TELESCOPE_IP"))
}

func run(ctx context.Context, args []string, getenv func(string) string, output io.Writer) int {
	status := &statusEmitter{w: output}
	flags := flag.NewFlagSet("starfront-wireguard", flag.ContinueOnError)
	flags.SetOutput(io.Discard)
	check := flags.Bool("check-config", false, "validate private configuration without network access")
	if flags.Parse(args) != nil || flags.NArg() != 0 {
		status.emit("failed", "arguments_invalid")
		return 2
	}
	c, err := loadConfiguration(getenv)
	if err != nil {
		reason := "configuration_invalid"
		if err == configError("configuration_missing") {
			reason = "configuration_missing"
		}
		status.emit("failed", reason)
		return 2
	}
	images := getenv("STARFRONT_WIREGUARD_IMAGE_PORT")
	if images != "" && images != "true" && images != "false" {
		status.emit("failed", "configuration_invalid")
		return 2
	}
	if *check {
		status.emit("validated", "")
		return 0
	}
	t, err := newTunnel(ctx, c)
	if err != nil {
		status.emit("failed", "transport_unavailable")
		return 1
	}
	defer t.Close()
	f, err := listenForwarder(t, approvedMappings(images == "true"))
	if err != nil {
		status.emit("failed", "listener_unavailable")
		return 1
	}
	defer f.Close()
	f.start(ctx)
	// This is local listener readiness. Native telescope reads establish health.
	status.emit("listening", "")
	select {
	case <-ctx.Done():
		status.emit("stopping", "")
		return 0
	case <-f.failed:
		status.emit("failed", "listener_unavailable")
		return 1
	}
}

func main() {
	ctx, cancel := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer cancel()
	os.Exit(run(ctx, os.Args[1:], os.Getenv, os.Stderr))
}
