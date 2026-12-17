package iotc

import (
	"net/netip"
	"slices"
	"sort"
	"testing"
	"time"
)

// These tests reuse the upstream authenticated native fixtures and virtual
// network. No TCP socket, cloud allocation or telescope RPC is opened.
func tcpStartPortHarness(t *testing.T, mode string, port uint16) *harness {
	t.Helper()
	h := newHarness(t, mode, 0)
	cfg := config()
	cfg.TCPOnly, cfg.TCPStartPort = true, port
	m, err := New(cfg)
	if err != nil {
		t.Fatal(err)
	}
	h.m, h.allowTCP = m, true
	return h
}

// Link IDs are attempt-monotonic. Sorting preserves OpenTCP order while the
// upstream harness's map retains every connection generation, including failures.
func tcpStartPortLinks(h *harness) map[netip.Addr][]Link {
	groups := map[netip.Addr][]Link{}
	for _, link := range h.links {
		if link.Transport == TCP {
			ip := link.Address.Addr()
			groups[ip] = append(groups[ip], link)
		}
	}
	for _, links := range groups {
		sort.Slice(links, func(i, j int) bool { return links[i].ID < links[j].ID })
	}
	return groups
}

func tcpStartPortPorts(links []Link) []uint16 {
	ports := make([]uint16, len(links))
	for i, link := range links {
		ports[i] = link.Address.Port()
	}
	return ports
}

func assertTCPStartPortFirst(t *testing.T, h *harness, port uint16) {
	t.Helper()
	master := netip.MustParseAddr("192.0.2.100")
	groups := tcpStartPortLinks(h)
	if len(groups[master]) == 0 || len(groups) < 2 {
		t.Fatal("fixture did not open both master and advertised P2P-server connections")
	}
	for ip, links := range groups {
		if links[0].Address.Port() != port {
			t.Fatalf("endpoint %s first opened port %d, want %d", ip, links[0].Address.Port(), port)
		}
	}
}

func TestTCPStartPort443AuthenticatesNativeRelayWithoutInitial80(t *testing.T) {
	h := tcpStartPortHarness(t, "relay", 443)
	h.step(Event{Kind: Start})
	h.run(10 * time.Second)
	if h.ready != 1 || h.m.State() != Established || h.m.path.Transport != TCP || h.m.path.Address.Port() != 443 || h.m.Direct() || !h.readyProgress.Selected {
		t.Fatalf("authenticated TCP relay not established on selected listener: ready=%d state=%v path=%v", h.ready, h.m.State(), h.m.path)
	}
	assertTCPStartPortFirst(t, h, 443)
	for _, link := range h.links {
		if link.Transport != TCP || link.Address.Port() != 443 {
			t.Fatalf("explicit 443 policy opened or used an alternative: %v", link)
		}
	}
	h.step(Event{Kind: Write, Data: []byte{0x17, 0xfe, 0xfd, 1, 2}})
	h.run(time.Second)
	if h.received == 0 {
		t.Fatal("authenticated selected relay did not carry an application packet")
	}
	h.step(Event{Kind: Cancel})
	h.run(time.Second)
	if h.disposed != 1 || h.m.State() != Closed {
		t.Fatal("selected-port relay did not dispose exactly once")
	}
}

func TestTCPStartPortConnectionFailuresRotateEachListenerOnce(t *testing.T) {
	ports := []uint16{80, 443, 21047, 8080, 8000}
	for _, start := range ports {
		t.Run(netip.AddrPortFrom(netip.IPv4Unspecified(), start).String(), func(t *testing.T) {
			h := tcpStartPortHarness(t, "silent", start)
			// The fixture accepts only 443. Let the master connect and queue its
			// authenticated query, then reject every newly opened P2P connection.
			h.step(Event{Kind: Start})
			h.allowTCP = false
			h.run(61 * time.Second)
			if h.ready != 0 || h.m.State() != Closed || h.disposed != 1 || len(h.failures) != 1 {
				t.Fatalf("connection failures escaped the attempt bound: ready=%d state=%v disposed=%d", h.ready, h.m.State(), h.disposed)
			}
			assertTCPStartPortFirst(t, h, start)
			index := slices.Index(ports, start)
			want := append(append([]uint16(nil), ports[index:]...), ports[:index]...)
			master := netip.MustParseAddr("192.0.2.100")
			for ip, links := range tcpStartPortLinks(h) {
				if ip == master {
					continue
				}
				if got := tcpStartPortPorts(links); !slices.Equal(got, want) {
					t.Fatalf("P2P endpoint %s attempted ports %v, want one bounded rotation %v", ip, got, want)
				}
				for i, link := range links {
					if link.ID == 0 || i > 0 && link.ID <= links[i-1].ID {
						t.Fatal("port rotation reused a connection generation")
					}
				}
				// A completion from an earlier connection cannot start a sixth
				// open after the bounded attempt has already failed.
				before := len(h.links)
				h.step(Event{Kind: LinkFailed, Link: links[0]})
				h.run(time.Second)
				if len(h.links) != before || h.ready != 0 || h.disposed != 1 {
					t.Fatal("late failed connection restarted the exhausted port cycle")
				}
			}
		})
	}
}

func TestTCPStartPortAuthenticatedRefusalDoesNotTryAnotherListener(t *testing.T) {
	h := tcpStartPortHarness(t, "silent", 443)
	h.step(Event{Kind: Start})
	h.run(3 * time.Second)
	assertTCPStartPortFirst(t, h, 443)
	var links []Link
	for _, endpoint := range h.m.endpoints[:h.m.count] {
		if !endpoint.master && endpoint.connected && endpoint.link.Transport == TCP && endpoint.stage == rendezvousPending {
			links = append(links, endpoint.link)
		}
	}
	if len(links) == 0 {
		t.Fatal("fixture did not reach an authenticated TCP relay request")
	}
	before := len(h.links)
	refusal := append([]byte(nil), h.fixtures[0x020d]...)
	result := int32(-2)
	put32(refusal[36:], uint32(result))
	for _, link := range links {
		h.encrypted(link, 4, refusal)
	}
	h.run(5 * time.Second)
	if h.ready != 0 || h.m.State() != Closed || h.disposed != 1 || len(h.failures) != 1 || h.failures[0].Failures&ServerRefused == 0 {
		t.Fatalf("authenticated refusal did not fail closed: ready=%d state=%v failures=%v", h.ready, h.m.State(), h.failures)
	}
	if len(h.links) != before {
		t.Fatal("authenticated relay refusal triggered another port or connection")
	}
	for _, link := range h.links {
		if link.Transport != TCP || link.Address.Port() != 443 {
			t.Fatal("authenticated refusal escaped the selected TCP listener")
		}
	}
}

func TestTCPStartPortZeroRetainsInitial80ForMasterAndP2P(t *testing.T) {
	h := tcpStartPortHarness(t, "relay", 0)
	h.step(Event{Kind: Start})
	h.run(10 * time.Second)
	assertTCPStartPortFirst(t, h, 80)
	if h.ready != 1 || h.m.path.Transport != TCP || h.m.path.Address.Port() != 443 {
		t.Fatal("default initial 80 no longer falls through to the fixture's working 443 listener")
	}
}

func TestTCPStartPortConfigurationRejectsUnsupportedOrNonExclusiveValues(t *testing.T) {
	for _, port := range []uint16{0, 80, 443, 21047, 8080, 8000} {
		cfg := config()
		cfg.TCPOnly, cfg.TCPStartPort = true, port
		if _, err := New(cfg); err != nil {
			t.Fatalf("supported TCP-only start port %d rejected: %v", port, err)
		}
	}
	for _, port := range []uint16{1, 22, 81, 444, 21048, 65535} {
		cfg := config()
		cfg.TCPOnly, cfg.TCPStartPort = true, port
		if _, err := New(cfg); err == nil {
			t.Fatalf("unsupported TCP start port %d accepted", port)
		}
	}
	for _, relayOnly := range []bool{false, true} {
		for _, port := range []uint16{80, 443, 21047, 8080, 8000} {
			cfg := config()
			cfg.UDPRelayOnly, cfg.TCPStartPort = relayOnly, port
			if _, err := New(cfg); err == nil {
				t.Fatalf("non-TCP-only policy accepted TCP start port %d", port)
			}
		}
	}
	if _, err := New(config()); err != nil {
		t.Fatalf("ordinary zero-value transport configuration changed: %v", err)
	}
}
