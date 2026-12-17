package main

import (
	"bufio"
	"bytes"
	"encoding/base64"
	"encoding/hex"
	"net"
	"net/netip"
	"strconv"
	"strings"
)

// config contains only one peer and one authorized destination. The original
// AllowedIPs, DNS servers and interface subnet are intentionally not retained.
type config struct {
	PrivateKey   string
	PublicKey    string
	PresharedKey string
	LocalAddress netip.Addr
	Target       netip.Addr
	Endpoint     string
	Keepalive    int
	MTU          int
}

// Never attach config text, hostnames, addresses or decoder errors to errors.
type configError string

func (e configError) Error() string { return string(e) }

const maxConfigBytes = 64 * 1024

func parseConfig(input []byte, targetText string) (config, error) {
	c := config{Keepalive: 25, MTU: 1280}
	fail := func(code configError) (config, error) { return config{}, code }
	target, err := netip.ParseAddr(targetText)
	if err != nil || !target.Is4() || !target.IsPrivate() {
		return fail("invalid_telescope_ip")
	}
	c.Target = target
	if len(input) == 0 || len(input) > maxConfigBytes {
		return fail("invalid_config_size")
	}
	for _, b := range input {
		if b > 126 || b < 32 && b != '\n' && b != '\r' && b != '\t' {
			return fail("invalid_config_text")
		}
	}
	seen := make(map[string]bool)
	section := ""
	interfaceSeen, peerSeen, targetAllowed := false, false, false
	scanner := bufio.NewScanner(bytes.NewReader(input))
	scanner.Buffer(make([]byte, 1024), maxConfigBytes+1)
	for scanner.Scan() {
		line := strings.TrimSpace(scanner.Text())
		if line == "" || strings.HasPrefix(line, "#") || strings.HasPrefix(line, ";") {
			continue
		}
		// Only whitespace-delimited inline comments are accepted. A '#' inside
		// a key or endpoint is invalid rather than silently altering its value.
		for i, b := range line {
			if (b == '#' || b == ';') && i > 0 && (line[i-1] == ' ' || line[i-1] == '\t') {
				line = strings.TrimSpace(line[:i])
				break
			}
		}
		if strings.HasPrefix(line, "[") {
			switch line {
			case "[Interface]":
				if interfaceSeen || peerSeen {
					return fail("invalid_interface_count")
				}
				interfaceSeen, section = true, "Interface"
			case "[Peer]":
				if !interfaceSeen || peerSeen {
					return fail("invalid_peer_count")
				}
				peerSeen, section = true, "Peer"
			default:
				return fail("unsupported_config_section")
			}
			continue
		}
		key, value, ok := strings.Cut(line, "=")
		key, value = strings.TrimSpace(key), strings.TrimSpace(value)
		if !ok || section == "" || key == "" || value == "" {
			return fail("invalid_config_line")
		}
		name := section + "." + key
		if seen[name] {
			return fail("duplicate_config_key")
		}
		seen[name] = true
		switch name {
		case "Interface.PrivateKey":
			c.PrivateKey, err = decodeKey(value)
		case "Peer.PublicKey":
			c.PublicKey, err = decodeKey(value)
		case "Peer.PresharedKey":
			c.PresharedKey, err = decodeKey(value)
		case "Interface.Address":
			if strings.Contains(value, ",") {
				return fail("invalid_client_address")
			}
			address := value
			if strings.Contains(value, "/") {
				prefix, parseErr := netip.ParsePrefix(value)
				if parseErr != nil {
					return fail("invalid_client_address")
				}
				address = prefix.Addr().String()
			}
			c.LocalAddress, err = netip.ParseAddr(address)
			if err != nil || !c.LocalAddress.Is4() || !c.LocalAddress.IsGlobalUnicast() || c.LocalAddress == netip.MustParseAddr("255.255.255.255") {
				return fail("invalid_client_address")
			}
		case "Interface.MTU":
			var mtu int
			mtu, err = parseDecimal(value, 576, 9000)
			if err != nil {
				return fail("invalid_mtu")
			}
			c.MTU = min(mtu, 1280)
		case "Interface.ListenPort":
			// The process owns an ephemeral UDP bind, avoiding shared-host port
			// collisions. This directive can never change a local TCP listener.
			_, err = parseDecimal(value, 0, 65535)
		case "Interface.DNS":
			// No DNS resolver or route is installed in the userspace network.
			if !validDNSList(value) {
				return fail("invalid_dns")
			}
		case "Peer.Endpoint":
			c.Endpoint, err = parseEndpoint(value)
		case "Peer.AllowedIPs":
			for _, item := range strings.Split(value, ",") {
				prefix, parseErr := netip.ParsePrefix(strings.TrimSpace(item))
				if parseErr != nil {
					return fail("invalid_allowed_ips")
				}
				if prefix.Contains(c.Target) {
					targetAllowed = true
				}
			}
		case "Peer.PersistentKeepalive":
			c.Keepalive, err = parseDecimal(value, 0, 65535)
		default:
			return fail("unsupported_config_key")
		}
		if err != nil {
			return fail("invalid_config_value")
		}
	}
	if scanner.Err() != nil {
		return fail("invalid_config_size")
	}
	if !interfaceSeen || !peerSeen || c.PrivateKey == "" || c.PublicKey == "" || !c.LocalAddress.IsValid() || c.Endpoint == "" {
		return fail("incomplete_wireguard_config")
	}
	if !targetAllowed {
		return fail("telescope_outside_allowed_ips")
	}
	if c.Target == c.LocalAddress {
		return fail("telescope_matches_client_address")
	}
	return c, nil
}

func decodeKey(value string) (string, error) {
	b, err := base64.StdEncoding.Strict().DecodeString(value)
	if err != nil || len(b) != 32 || base64.StdEncoding.EncodeToString(b) != value {
		return "", configError("invalid_key")
	}
	var nonzero byte
	for _, v := range b {
		nonzero |= v
	}
	if nonzero == 0 {
		return "", configError("invalid_key")
	}
	return hex.EncodeToString(b), nil
}

func parseDecimal(value string, minimum, maximum int) (int, error) {
	for _, b := range value {
		if b < '0' || b > '9' {
			return 0, configError("invalid_integer")
		}
	}
	n, err := strconv.Atoi(value)
	if err != nil || n < minimum || n > maximum {
		return 0, configError("invalid_integer")
	}
	return n, nil
}

func parseEndpoint(value string) (string, error) {
	host, portText, err := net.SplitHostPort(value)
	if err != nil || host == "" {
		return "", configError("invalid_endpoint")
	}
	port, err := parseDecimal(portText, 1, 65535)
	if err != nil {
		return "", configError("invalid_endpoint")
	}
	if address, parseErr := netip.ParseAddr(host); parseErr == nil {
		if address.Zone() != "" || address.IsUnspecified() || address.IsMulticast() || address == netip.MustParseAddr("255.255.255.255") {
			return "", configError("invalid_endpoint")
		}
		host = address.String()
	} else {
		if !validHostname(host) {
			return "", configError("invalid_endpoint")
		}
		host = strings.ToLower(host)
	}
	return net.JoinHostPort(host, strconv.Itoa(port)), nil
}

func validHostname(host string) bool {
	if len(host) == 0 || len(host) > 253 {
		return false
	}
	// A fully numeric dotted string must be a valid IP, never a legacy numeric
	// address accepted differently by an OS resolver.
	onlyDigitsAndDots := true
	for _, b := range host {
		if b != '.' && (b < '0' || b > '9') {
			onlyDigitsAndDots = false
		}
	}
	if onlyDigitsAndDots {
		return false
	}
	host = strings.TrimSuffix(host, ".")
	for _, label := range strings.Split(host, ".") {
		if len(label) == 0 || len(label) > 63 || label[0] == '-' || label[len(label)-1] == '-' {
			return false
		}
		for _, b := range label {
			if !(b >= 'a' && b <= 'z' || b >= 'A' && b <= 'Z' || b >= '0' && b <= '9' || b == '-') {
				return false
			}
		}
	}
	return true
}

func validDNSList(value string) bool {
	for _, item := range strings.Split(value, ",") {
		item = strings.TrimSpace(item)
		if item == "" {
			return false
		}
		if address, err := netip.ParseAddr(item); err == nil {
			if address.Zone() != "" || address.IsUnspecified() || address.IsMulticast() {
				return false
			}
		} else if !validHostname(item) {
			return false
		}
	}
	return true
}
