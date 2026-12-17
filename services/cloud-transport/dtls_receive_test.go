package proxy

import (
	"errors"
	"github.com/zmerlynn/seestar-wormhole/internal/session"
	"testing"
)

func TestRuntimeDTLSQueueRetainsBurstPrefix(t *testing.T) {
	p, err := runtimeDTLSPackets(1388)
	if err != nil {
		t.Fatal(err)
	}
	defer p.Close()
	// Control envelopes avoid bypassing the private authenticated-ready gate.
	// The previous production queue loses the 33rd datagram deterministically.
	record := []byte{20, 0xfe, 0xfd, 0, 0, 0, 0, 0, 0, 0, 1, 0, 1, 1}
	for i := 0; i < 64; i++ {
		if err := p.Deliver(1, record); err != nil {
			t.Fatalf("runtime burst packet %d: %v", i, err)
		}
	}
	if p.Discards()[1] != 0 {
		t.Fatal("runtime queue lost burst prefix")
	}
}

func TestRuntimeDTLSBurstReservationAndFactoryGuard(t *testing.T) {
	c := session.DefaultConfig()
	c.MaxClients = 128
	c.Budgets.Inbox.Bytes = 2 << 20
	c.Budgets.Layers[session.Tunnel] = session.Limit{Bytes: 80 << 20, Count: 12288}
	c.Budgets.Layers[session.RDT] = session.Limit{Bytes: 16 << 20, Count: 16384}
	reserveDTLSReceiveBurst(&c)
	reservation, err := c.Reservation()
	if err != nil || reservation.Bytes > 192<<20 || reservation.Count > 65536 {
		t.Fatalf("reservation %+v: %v", reservation, err)
	}
	if dtlsReceivePackets*1388+(1<<20) > c.Budgets.Layers[session.DTLS].Bytes {
		t.Fatal("ciphertext queue escapes reserved memory")
	}
	f := &factory{s: &Session{}}
	if _, err := f.New(1, c.Budgets); err != nil {
		t.Fatalf("valid reserved factory: %v", err)
	}
	for _, limit := range []session.Limit{
		{Bytes: dtlsReceiveBudgetBytes - 1, Count: dtlsReceiveBudgetCount},
		{Bytes: dtlsReceiveBudgetBytes, Count: dtlsReceiveBudgetCount - 1},
	} {
		b := c.Budgets
		b.Layers[session.DTLS] = limit
		if _, err := f.New(1, b); !errors.Is(err, session.ErrBudget) {
			t.Fatalf("underreserved DTLS accepted: %v", err)
		}
	}
}
