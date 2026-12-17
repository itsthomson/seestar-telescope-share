package iotc

import (
	"net/netip"
	"testing"
	"time"
)

// Reuse the upstream authenticated native fixtures and virtual network. These
// probes never open sockets, allocate a telescope session or send device RPCs.
func udpRelayOnlyHarness(t *testing.T, mode string) *harness {
	t.Helper()
	h := newHarness(t, mode, 0)
	cfg := config()
	cfg.UDPRelayOnly = true
	m, err := New(cfg)
	if err != nil {
		t.Fatal(err)
	}
	h.m = m
	h.allowTCP = true // A working alternative must be suppressed by policy.
	return h
}

func assertUDPRelayOnlyEffects(t *testing.T, h *harness) {
	t.Helper()
	for _, link := range h.links {
		if link.Transport != UDP {
			t.Fatal("UDP relay-only attempt opened or used a TCP alternative")
		}
	}
	for _, op := range h.trace {
		switch op {
		case "0240", "0401", "0402", "0403", "0404", "0405", "0406":
			t.Fatalf("UDP relay-only attempt emitted direct negotiation %s", op)
		}
	}
}

func udpRelayRendezvous(t *testing.T, h *harness) Link {
	t.Helper()
	for _, endpoint := range h.m.endpoints[:h.m.count] {
		if !endpoint.master && endpoint.connected && endpoint.link.Transport == UDP && endpoint.stage >= rendezvousPending && endpoint.stage <= relayInfoReady {
			return endpoint.link
		}
	}
	t.Fatal("fixture did not reach an authenticated UDP rendezvous")
	return Link{}
}

func TestUDPRelayOnlyUsesAuthenticatedNativeRelayAndCarriesPayload(t *testing.T) {
	h := udpRelayOnlyHarness(t, "relay")
	h.step(Event{Kind: Start})
	h.run(10 * time.Second)
	if h.ready != 1 || h.m.State() != Established || h.m.path.Transport != UDP || h.m.Direct() || !h.readyProgress.Selected {
		t.Fatalf("authenticated UDP relay not selected: ready=%d state=%v transport=%v direct=%t", h.ready, h.m.State(), h.m.path.Transport, h.m.Direct())
	}
	assertUDPRelayOnlyEffects(t, h)
	for range 3 {
		h.step(Event{Kind: Write, Data: []byte{0x17, 0xfe, 0xfd, 1, 2}})
	}
	h.run(2 * time.Second)
	if h.received == 0 {
		t.Fatal("native UDP relay did not carry application packets")
	}
	assertUDPRelayOnlyEffects(t, h)
	h.step(Event{Kind: Cancel})
	h.run(time.Second)
	if h.disposed != 1 || h.m.State() != Closed {
		t.Fatal("UDP relay-only attempt did not dispose exactly once")
	}
}

func TestUDPRelayOnlyRejectsAuthenticatedPunchAndAllDirectRepliesBeforeRelayReady(t *testing.T) {
	h := udpRelayOnlyHarness(t, "silent")
	h.step(Event{Kind: Start})
	// Immutable route policy also fences the central selectors, even if a
	// future authenticated completion were to reach them before UDP precheck.
	h.m.selectTransport(TCP)
	h.m.establish(Link{Transport: TCP, Address: netip.MustParseAddrPort("203.0.113.2:443")}, false)
	h.m.establish(Link{Address: netip.MustParseAddrPort("203.0.113.20:41001")}, true)
	if h.m.State() != Connecting || h.m.selection || h.ready != 0 {
		t.Fatal("a defensive selector bypassed immutable UDP relay-only policy")
	}
	h.run(time.Second)
	server := udpRelayRendezvous(t, h)
	// This is the same authenticated 030d fixture that authorizes the default
	// direct path. Omitting our outbound 0240 alone must not admit it.
	h.encrypted(server, 4, h.fixtures[0x030d])
	h.run(20 * time.Millisecond)
	if h.m.candidateCount != 0 || h.ready != 0 || h.m.State() != Connecting {
		t.Fatal("authenticated unsolicited punch authorized direct candidates")
	}
	peer := Link{Address: netip.MustParseAddrPort("203.0.113.20:41001")}
	// Also exercise defense against a previously retained candidate: replying
	// 0402/0404 can make the native peer choose direct before establish runs.
	h.m.candidates[0], h.m.candidateCount = peer.Address, 1
	h.m.candidateUntil[0] = h.net.Scheduler.Now().Add(30 * time.Second)
	h.m.knockReply[0] = true
	for _, op := range []uint16{0x0401, 0x0402, 0x0404, 0x0405, 0x0406} {
		p := knock(op, h.m.cfg.UID, h.mat.RID)
		put32(p.Body[28:], 1)
		wire, err := EncodeLegacy(p, h.m.key)
		if err != nil {
			t.Fatal(err)
		}
		h.step(Event{Kind: Wire, Link: peer, Data: wire})
	}
	h.m.knocks()
	h.run(50 * time.Millisecond)
	if h.ready != 0 || h.m.State() != Connecting {
		t.Fatal("direct exchange won while the UDP relay was pending")
	}
	assertUDPRelayOnlyEffects(t, h)
	// A supported relay remains eligible after all rejected direct input.
	h.mode = "relay"
	h.run(10 * time.Second)
	if h.ready != 1 || h.m.Direct() || h.m.path.Transport != UDP || !h.readyProgress.Selected {
		t.Fatal("rejected direct traffic prevented native UDP relay selection")
	}
	assertUDPRelayOnlyEffects(t, h)
}

func TestUDPRelayOnlyRefusalFailsWithoutDirectOrTCPFallback(t *testing.T) {
	h := udpRelayOnlyHarness(t, "silent")
	h.step(Event{Kind: Start})
	h.run(time.Second)
	var links []Link
	for _, endpoint := range h.m.endpoints[:h.m.count] {
		if !endpoint.master && endpoint.connected && endpoint.link.Transport == UDP && endpoint.stage == rendezvousPending {
			if endpoint.directPending() {
				t.Fatal("relay-only endpoint retained a direct fallback task")
			}
			links = append(links, endpoint.link)
		}
	}
	if len(links) == 0 {
		t.Fatal("fixture has no pending authenticated relay request")
	}
	refusal := append([]byte(nil), h.fixtures[0x020d]...)
	result := int32(-2)
	put32(refusal[36:], uint32(result))
	for _, link := range links {
		h.encrypted(link, 4, refusal)
	}
	h.run(time.Second)
	if h.ready != 0 || h.m.State() != Closed || h.disposed != 1 || len(h.failures) != 1 || h.failures[0].Failures&ServerRefused == 0 {
		t.Fatalf("relay refusal did not fail closed: ready=%d state=%v disposed=%d failures=%v", h.ready, h.m.State(), h.disposed, h.failures)
	}
	assertUDPRelayOnlyEffects(t, h)
}

func TestUDPRelayOnlyNoReadyResultUsesExistingAttemptDeadline(t *testing.T) {
	h := udpRelayOnlyHarness(t, "silent")
	h.step(Event{Kind: Start})
	h.run(61 * time.Second)
	if h.ready != 0 || h.m.State() != Closed || h.disposed != 1 || len(h.failures) != 1 {
		t.Fatalf("unavailable UDP relay escaped the existing attempt bound: ready=%d state=%v disposed=%d", h.ready, h.m.State(), h.disposed)
	}
	assertUDPRelayOnlyEffects(t, h)
}

func TestUDPRelayOnlyCannotBeCombinedWithTCPOnly(t *testing.T) {
	cfg := config()
	cfg.TCPOnly, cfg.UDPRelayOnly = true, true
	if _, err := New(cfg); err == nil {
		t.Fatal("contradictory immutable route policies were accepted")
	}
}

func TestUDPRelayOnlyZeroValueRetainsNativeDirectNegotiation(t *testing.T) {
	h := newHarness(t, "direct", 0)
	if h.m.cfg.UDPRelayOnly || h.m.cfg.TCPOnly {
		t.Fatal("an exclusive route policy enabled by default")
	}
	h.step(Event{Kind: Start})
	h.run(10 * time.Second)
	if h.ready != 1 || h.m.path.Transport != UDP || !h.m.Direct() {
		t.Fatal("zero-value policy changed the existing automatic direct path")
	}
	var punch, knocks bool
	for _, op := range h.trace {
		punch = punch || op == "0240"
		knocks = knocks || op == "0403"
	}
	if !punch || !knocks {
		t.Fatal("default fixture did not exercise the native direct exchange")
	}
}
