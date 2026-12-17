package main

import (
	"bytes"
	"encoding/base64"
	"encoding/hex"
	"fmt"
	"net/netip"
	"strings"
	"testing"
)

func fixtureKey(value byte) string {
	return base64.StdEncoding.EncodeToString(bytes.Repeat([]byte{value}, 32))
}

func fixtureConfig() string {
	return fmt.Sprintf(`[Interface]
PrivateKey = %s
Address = 10.9.0.2/24
DNS = 1.1.1.1, internal.example
ListenPort = 51820
MTU = 1420

[Peer]
PublicKey = %s
PresharedKey = %s
AllowedIPs = 0.0.0.0/0, ::/0
Endpoint = WG.Example:51820
`, fixtureKey(1), fixtureKey(2), fixtureKey(3))
}

func TestParseConfigNarrowsBroadScopeAndIgnoresHostDirectives(t *testing.T) {
	c, err := parseConfig([]byte(fixtureConfig()), "10.21.9.11")
	if err != nil {
		t.Fatal(err)
	}
	if c.LocalAddress != netip.MustParseAddr("10.9.0.2") || c.Target != netip.MustParseAddr("10.21.9.11") {
		t.Fatal("normalized destination mismatch")
	}
	if c.MTU != 1280 || c.Keepalive != 25 || c.Endpoint != "wg.example:51820" {
		t.Fatal("normalized settings mismatch")
	}
	if c.PrivateKey != hex.EncodeToString(bytes.Repeat([]byte{1}, 32)) || c.PublicKey != hex.EncodeToString(bytes.Repeat([]byte{2}, 32)) || c.PresharedKey != hex.EncodeToString(bytes.Repeat([]byte{3}, 32)) {
		t.Fatal("key decoding mismatch")
	}
	// This configuration intentionally has no field retaining a default route,
	// DNS server, arbitrary service destination or caller-selected listen port.
	if strings.Contains(fmt.Sprintf("%#v", c), "0.0.0.0/0") || strings.Contains(fmt.Sprintf("%#v", c), "1.1.1.1") {
		t.Fatal("broad configuration scope was retained")
	}
}

func TestParseConfigAcceptsPrivateRangesAndExactRoutes(t *testing.T) {
	for _, target := range []string{"10.0.0.1", "172.16.0.1", "172.31.255.254", "192.168.1.2"} {
		input := strings.Replace(fixtureConfig(), "0.0.0.0/0, ::/0", target+"/32", 1)
		if _, err := parseConfig([]byte(input), target); err != nil {
			t.Errorf("private destination refused: %s", err)
		}
	}
	input := strings.Replace(fixtureConfig(), "MTU = 1420", "MTU = 576", 1)
	input += "PersistentKeepalive = 0\n"
	c, err := parseConfig([]byte(input), "10.21.9.11")
	if err != nil || c.MTU != 576 || c.Keepalive != 0 {
		t.Fatal("explicit bounded values not retained")
	}
	input = strings.Replace(input, "Endpoint = WG.Example:51820", "Endpoint = [2001:db8::1]:123", 1)
	if _, err := parseConfig([]byte(input), "10.21.9.11"); err != nil {
		t.Fatal("IPv6 outer endpoint refused")
	}
}

func TestParseConfigRejectsUnscopedTargets(t *testing.T) {
	for _, target := range []string{"", "8.8.8.8", "100.64.0.1", "127.0.0.1", "0.0.0.0", "169.254.0.1", "224.0.0.1", "255.255.255.255", "::1", "fd00::1", "::ffff:10.0.0.1", "10.9.0.2", "10.0.0.1\nallowed_ip=0.0.0.0/0", "010.0.0.1"} {
		if _, err := parseConfig([]byte(fixtureConfig()), target); err == nil {
			t.Errorf("unsafe target accepted")
		}
	}
	input := strings.Replace(fixtureConfig(), "0.0.0.0/0, ::/0", "10.21.8.0/24", 1)
	if _, err := parseConfig([]byte(input), "10.21.9.11"); err == nil {
		t.Fatal("destination outside peer authorization accepted")
	}
}

func TestParseConfigRejectsKeysWithoutLeakingInput(t *testing.T) {
	secret := "PRIVATE_SECRET_SENTINEL"
	for _, key := range []string{secret, "", fixtureKey(0), strings.TrimSuffix(fixtureKey(1), "="), fixtureKey(1) + "=", base64.StdEncoding.EncodeToString(bytes.Repeat([]byte{7}, 31)), base64.StdEncoding.EncodeToString(bytes.Repeat([]byte{7}, 33))} {
		for _, old := range []string{fixtureKey(1), fixtureKey(2), fixtureKey(3)} {
			input := strings.Replace(fixtureConfig(), old, key, 1)
			_, err := parseConfig([]byte(input), "10.21.9.11")
			if err == nil {
				t.Error("invalid key accepted")
			} else if strings.Contains(err.Error(), secret) || strings.Contains(err.Error(), old) || strings.Contains(err.Error(), "10.21.9.11") || strings.Contains(err.Error(), "example") {
				t.Error("private configuration leaked in error")
			}
		}
	}
}

func TestParseConfigRejectsInvalidStructureAndDirectives(t *testing.T) {
	base := fixtureConfig()
	cases := []string{
		"", strings.Repeat("x", maxConfigBytes+1), base + "\x00", base + "\xff",
		strings.Replace(base, "[Interface]", "[Interface]\n[Interface]", 1),
		strings.Replace(base, "[Peer]", "[Peer]\n[Peer]", 1),
		strings.Replace(base, "[Interface]", "[Peer]", 1),
		strings.Replace(base, "[Peer]", "[Other]", 1),
		base + "PublicKey = " + fixtureKey(4) + "\n",
		base + "PostUp = echo PRIVATE_SECRET_SENTINEL\n",
		base + "Table = auto\n",
		strings.Replace(base, "Address = 10.9.0.2/24", "Address = 10.9.0.2/24, 10.9.0.3/24", 1),
		strings.Replace(base, "Address = 10.9.0.2/24", "Address = fd00::1/64", 1),
		strings.Replace(base, "Address = 10.9.0.2/24", "Address = 0.0.0.0/0", 1),
		strings.Replace(base, "Address = 10.9.0.2/24", "Address = 127.0.0.1/8", 1),
		strings.Replace(base, "AllowedIPs = 0.0.0.0/0, ::/0", "AllowedIPs = 10.21.9.11", 1),
		strings.Replace(base, "AllowedIPs = 0.0.0.0/0, ::/0", "AllowedIPs = 10.21.9.11/32,", 1),
		strings.Replace(base, "DNS = 1.1.1.1, internal.example", "DNS = $(echo secret)", 1),
		strings.Replace(base, "MTU = 1420", "MTU = 9001", 1),
		strings.Replace(base, "MTU = 1420", "MTU = 575", 1),
		strings.Replace(base, "MTU = 1420", "MTU = +1280", 1),
		base + "PersistentKeepalive = 65536\n",
		base + "PersistentKeepalive = -1\n",
		strings.Replace(base, "ListenPort = 51820", "ListenPort = 65536", 1),
	}
	for index, input := range cases {
		_, err := parseConfig([]byte(input), "10.21.9.11")
		if err == nil {
			t.Errorf("invalid config %d accepted", index)
		} else if strings.Contains(err.Error(), "PRIVATE_SECRET_SENTINEL") {
			t.Error("config leaked through an error")
		}
	}
}

func TestParseEndpointRejectsInjectionAndAmbiguousAddresses(t *testing.T) {
	for _, endpoint := range []string{"https://wg.example:51820", "user@wg.example:51820", "wg.example:0", "wg.example:65536", "wg.example:+1", "wg.example:51820/path", "wg example:51820", "wg.example\nprivate_key=secret:51820", "127.1:51820", "2130706433:51820", "010.0.0.1:51820", "[fe80::1%eth0]:51820", "0.0.0.0:51820", "224.0.0.1:51820", "[::]:51820", "-wg.example:51820", "wg..example:51820", "wg_example:51820"} {
		if _, err := parseEndpoint(endpoint); err == nil {
			t.Error("unsafe endpoint accepted")
		}
	}
	for _, endpoint := range []string{"127.0.0.1:51820", "wg.example:51820", "WG.example.:51820", "[2001:db8::1]:51820"} {
		if _, err := parseEndpoint(endpoint); err != nil {
			t.Fatal("valid endpoint rejected")
		}
	}
}

func TestParseConfigAllowsNormalComments(t *testing.T) {
	input := "# exported configuration\n" + strings.Replace(fixtureConfig(), "Address = 10.9.0.2/24", "Address = 10.9.0.2/24 # private client", 1)
	if _, err := parseConfig([]byte(input), "10.21.9.11"); err != nil {
		t.Fatal(err)
	}
}
