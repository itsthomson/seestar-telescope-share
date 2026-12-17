package main

import (
	"bytes"
	"context"
	"crypto/ecdh"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"io"
	"net"
	"net/netip"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"
)

func keyPair(t *testing.T) (string, string) {
	t.Helper()
	key, err := ecdh.X25519().GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal("test key generation failed")
	}
	return hex.EncodeToString(key.Bytes()), hex.EncodeToString(key.PublicKey().Bytes())
}

// UAPI includes private material: extract one named numeric field without ever
// printing the raw response, including on a failed assertion.
func deviceNumber(t *testing.T, tun *tunnel, name string) int64 {
	t.Helper()
	status, err := tun.device.IpcGet()
	if err != nil {
		t.Fatal("test device status unavailable")
	}
	for _, line := range strings.Split(status, "\n") {
		if strings.HasPrefix(line, name+"=") {
			n, err := strconv.ParseInt(strings.TrimPrefix(line, name+"="), 10, 64)
			if err == nil {
				return n
			}
		}
	}
	t.Fatal("test device status field unavailable")
	return 0
}

func TestEncryptedWireGuardNetstacksForwardTCPAndHalfClose(t *testing.T) {
	// Both peers are real WireGuard devices over local UDP. Their IP/TCP stacks
	// live entirely in this process; no kernel TUN, root or real telescope exists.
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	clientPrivate, clientPublic := keyPair(t)
	serverPrivate, serverPublic := keyPair(t)
	psk := make([]byte, 32)
	if _, err := rand.Read(psk); err != nil {
		t.Fatal("test preshared key generation failed")
	}
	serverConfig := config{PrivateKey: serverPrivate, PublicKey: clientPublic,
		PresharedKey: hex.EncodeToString(psk), LocalAddress: netip.MustParseAddr("10.99.0.2"),
		Target: netip.MustParseAddr("10.99.0.1"), Endpoint: "127.0.0.1:9", MTU: 1280}
	server, err := newTunnel(ctx, serverConfig)
	if err != nil {
		t.Fatal("test server WireGuard setup failed")
	}
	defer server.Close()
	endpoint := net.JoinHostPort("127.0.0.1", strconv.FormatInt(deviceNumber(t, server, "listen_port"), 10))
	clientConfig := config{PrivateKey: clientPrivate, PublicKey: serverPublic,
		PresharedKey: hex.EncodeToString(psk), LocalAddress: serverConfig.Target,
		Target: serverConfig.LocalAddress, Endpoint: endpoint, MTU: 1280, Keepalive: 25}
	client, err := newTunnel(ctx, clientConfig)
	if err != nil {
		t.Fatal("test client WireGuard setup failed")
	}
	defer client.Close()
	remote, err := server.net.ListenTCPAddrPort(netip.AddrPortFrom(serverConfig.LocalAddress, 4700))
	if err != nil {
		t.Fatal("test private TCP listener failed")
	}
	defer remote.Close()
	f, err := listenForwarder(client, []mapping{{0, 4700}})
	if err != nil {
		t.Fatal("test loopback forwarder failed")
	}
	f.start(ctx)
	defer f.Close()
	address := f.listeners[0].Addr().(*net.TCPAddr)
	if !address.IP.Equal(net.IPv4(127, 0, 0, 1)) {
		t.Fatal("forwarder exposed a non-loopback listener")
	}
	payload := bytes.Repeat([]byte("synthetic encrypted TCP data\n"), 10000)
	digest := sha256.Sum256(payload)
	remoteResult := make(chan bool, 1)
	go func() {
		c, err := remote.Accept()
		if err != nil {
			remoteResult <- false
			return
		}
		defer c.Close()
		_ = c.SetDeadline(time.Now().Add(10 * time.Second))
		body, err := io.ReadAll(io.LimitReader(c, int64(len(payload)+1)))
		if err != nil || !bytes.Equal(body, payload) {
			remoteResult <- false
			return
		}
		_, err = c.Write(digest[:])
		remoteResult <- err == nil
	}()
	c, err := net.DialTimeout("tcp4", address.String(), 3*time.Second)
	if err != nil {
		t.Fatal("test loopback client failed")
	}
	defer c.Close()
	_ = c.SetDeadline(time.Now().Add(12 * time.Second))
	if _, err := c.Write(payload); err != nil {
		t.Fatal("forwarded encrypted upload failed")
	}
	if err := c.(*net.TCPConn).CloseWrite(); err != nil {
		t.Fatal("test half-close failed")
	}
	reply, err := io.ReadAll(io.LimitReader(c, 33))
	if err != nil || !bytes.Equal(reply, digest[:]) {
		t.Fatal("encrypted TCP reply or half-close was not preserved")
	}
	select {
	case valid := <-remoteResult:
		if !valid {
			t.Fatal("private peer did not receive exact payload")
		}
	case <-ctx.Done():
		t.Fatal("private peer did not complete")
	}
	if deviceNumber(t, client, "last_handshake_time_sec") == 0 || deviceNumber(t, server, "last_handshake_time_sec") == 0 {
		t.Fatal("real encrypted handshake was not observed")
	}
	for _, tun := range []*tunnel{client, server} {
		status, err := tun.device.IpcGet()
		if err != nil || strings.Count(status, "allowed_ip=") != 1 || !strings.Contains(status, "allowed_ip="+tun.target.String()+"/32\n") {
			t.Fatal("WireGuard routing is not restricted to the one target host")
		}
	}
	if _, err := client.dial(ctx, 22); err == nil {
		t.Fatal("arbitrary destination port accepted")
	}
}

func TestFixedListenerPolicy(t *testing.T) {
	want := []mapping{{4700, 4700}, {8081, 80}, {4445, 445}, {32323, 32323}}
	ports := approvedMappings(false)
	if len(ports) != len(want) {
		t.Fatal("unexpected default service exposure")
	}
	for i := range want {
		if ports[i] != want[i] {
			t.Fatal("unexpected default port mapping")
		}
	}
	images := approvedMappings(true)
	if len(images) != 5 || images[4] != (mapping{4800, 4800}) {
		t.Fatal("explicit image port policy was not preserved")
	}
	if _, err := listenForwarder(nil, []mapping{{0, 22}}); err == nil {
		t.Fatal("unapproved service was exposed")
	}
}

func TestCheckConfigHasNoNetworkAndNeverLogsSecrets(t *testing.T) {
	path := filepath.Join(t.TempDir(), "private.conf")
	configText := strings.Replace(fixtureConfig(), "vpn.starfront.example:51820", "never-resolve.invalid:51820", 1)
	// The parser fixture endpoint may change; substitute its exact key instead.
	lines := strings.Split(configText, "\n")
	for i, line := range lines {
		if strings.HasPrefix(strings.TrimSpace(line), "Endpoint") {
			lines[i] = "Endpoint = never-resolve.invalid:51820"
		}
	}
	configText = strings.Join(lines, "\n")
	if err := os.WriteFile(path, []byte(configText), 0600); err != nil {
		t.Fatal("test private file unavailable")
	}
	env := map[string]string{"WG_CONFIG_FILE": path, "STARFRONT_TELESCOPE_IP": "10.20.30.40"}
	getenv := func(key string) string { return env[key] }
	var output bytes.Buffer
	if code := run(context.Background(), []string{"--check-config"}, getenv, &output); code != 0 {
		t.Fatalf("offline configuration check failed with code %d", code)
	}
	if output.String() != "{\"event\":\"wireguard_transport\",\"phase\":\"validated\"}\n" {
		t.Fatal("configuration check did not use fixed status output")
	}
	if err := os.Chmod(path, 0644); err != nil {
		t.Fatal("test permission change failed")
	}
	output.Reset()
	if run(context.Background(), []string{"--check-config"}, getenv, &output) != 2 {
		t.Fatal("readable private key file was accepted")
	}
	for _, secret := range []string{path, fixtureKey(1), "never-resolve.invalid", "10.20.30.40"} {
		if strings.Contains(output.String(), secret) {
			t.Fatal("configuration error output leaked private input")
		}
	}
	output.Reset()
	env["WG_CONFIG_FILE"] = "private-path-secret"
	if run(context.Background(), nil, getenv, &output) != 2 || strings.Contains(output.String(), "private-path-secret") {
		t.Fatal("file error output leaked private input")
	}
}
