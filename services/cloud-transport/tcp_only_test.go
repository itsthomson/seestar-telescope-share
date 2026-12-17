package iotc

import (
	"net/netip"
	"testing"
	"time"
)

func assertTCPOnlyEffects(t *testing.T, h *harness) {
	t.Helper()
	for _, link := range h.links {
		if link.Transport != TCP {
			t.Fatal("TCP-only attempt issued a UDP network effect")
		}
	}
}

func TestTCPOnlyUsesAuthenticatedNativeRelayAndCarriesPayload(t *testing.T) {
	// The fixture offers working UDP and TCP relay paths. Unlike mode=tcp,
	// the network does not suppress UDP: the policy must suppress it itself.
	h := newHarness(t, "relay", 0)
	h.allowTCP = true
	h.m.cfg.TCPOnly = true
	h.step(Event{Kind: Start})
	h.run(10 * time.Second)
	if h.ready != 1 || h.m.State() != Established || h.m.path.Transport != TCP || h.m.Direct() {
		t.Fatalf("native TCP relay not established: ready=%d state=%v path=%v direct=%t", h.ready, h.m.State(), h.m.path.Transport, h.m.Direct())
	}
	if !h.readyProgress.Selected {
		t.Fatal("TCP path did not complete authenticated relay selection")
	}
	assertTCPOnlyEffects(t, h)
	for range 3 {
		h.step(Event{Kind: Write, Data: []byte{0x17, 0xfe, 0xfd, 1, 2}})
	}
	h.run(2 * time.Second)
	if h.received == 0 {
		t.Fatal("native TCP relay did not carry application packets")
	}
	assertTCPOnlyEffects(t, h)
	h.step(Event{Kind: Cancel})
	h.run(time.Second)
	if h.disposed != 1 || h.m.State() != Closed {
		t.Fatal("TCP-only attempt did not release its resources")
	}
}

func TestTCPOnlyRejectsUDPSelectionAndInjectedPeerKnocks(t *testing.T) {
	h := newHarness(t, "relay", 0)
	h.allowTCP = true
	h.m.cfg.TCPOnly = true
	h.step(Event{Kind: Start})
	h.run(time.Second)
	// A delayed alternative cannot select or establish UDP, even if its
	// authenticated protocol processing were to reach either local selector.
	h.m.selectTransport(UDP)
	if h.m.selection {
		t.Fatal("TCP-only attempt selected UDP before relay readiness")
	}
	udp := Link{Address: netip.MustParseAddrPort("203.0.113.20:41001")}
	h.m.establish(udp, true)
	if h.m.State() == Established {
		t.Fatal("TCP-only attempt admitted a direct UDP path")
	}
	knock, err := EncodeLegacy(knock(0x0401, h.m.cfg.UID, h.mat.RID), h.m.key)
	if err != nil {
		t.Fatal(err)
	}
	h.step(Event{Kind: Wire, Link: udp, Data: knock})
	h.run(9 * time.Second)
	if h.ready != 1 || h.m.path.Transport != TCP {
		t.Fatal("injected UDP changed the selected TCP-only path")
	}
	path := h.m.path
	h.step(Event{Kind: Wire, Link: udp, Data: knock})
	h.run(time.Second)
	if h.ready != 1 || h.m.path != path {
		t.Fatal("late UDP input replaced the established TCP relay")
	}
	assertTCPOnlyEffects(t, h)
}

func TestTCPOnlyFailureNeverFallsBackToAvailableUDP(t *testing.T) {
	for _, allowTCP := range []bool{false, true} {
		h := newHarness(t, "relay", 0)
		h.allowTCP = allowTCP
		h.m.cfg.TCPOnly = true
		if allowTCP {
			// Discovery and precheck succeed, but no relay result is supplied.
			h.mode = "silent"
		}
		h.step(Event{Kind: Start})
		h.run(61 * time.Second)
		if h.ready != 0 || h.m.State() != Closed || h.disposed != 1 || len(h.failures) == 0 {
			t.Fatalf("unavailable TCP relay did not fail within existing attempt budget: ready=%d state=%v", h.ready, h.m.State())
		}
		assertTCPOnlyEffects(t, h)
	}
}

func TestTCPOnlyZeroValueRetainsTheExistingAutomaticRace(t *testing.T) {
	h := newHarness(t, "relay", 0)
	h.allowTCP = true
	if h.m.cfg.TCPOnly {
		t.Fatal("TCP-only policy enabled by default")
	}
	h.step(Event{Kind: Start})
	h.run(10 * time.Second)
	if h.ready != 1 || h.m.path.Transport != UDP {
		t.Fatal("default automatic UDP/TCP selection changed")
	}
}
