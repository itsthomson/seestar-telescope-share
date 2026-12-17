package edge

import (
	"bytes"
	"encoding/binary"
	"errors"
	"net"
	"testing"
)

// Synthetic DTLS envelopes exercise queue storage only. Pion handshake,
// authentication, replay and tamper tests still exercise the unchanged decoder.
func burstEnvelope(sequence uint64) []byte {
	b := bytes.Repeat([]byte{0x5a}, 1388)
	copy(b, []byte{23, 0xfe, 0xfd, 0, 1})
	for i := 0; i < 6; i++ {
		b[10-i] = byte(sequence >> (8 * i))
	}
	binary.BigEndian.PutUint16(b[11:13], uint16(len(b)-13))
	return b
}

func TestDTLSNativeBurstQueueOwnershipAndBound(t *testing.T) {
	p, err := NewDTLSPacketsWithReceiveCapacity(1388, 8192)
	if err != nil {
		t.Fatal(err)
	}
	defer p.Close()
	p.allowApplication()
	// No reader runs during the complete documented 6500-packet peer burst.
	for i := 0; i < 6500; i++ {
		b := burstEnvelope(uint64(i))
		if err := p.Deliver(1, b); err != nil {
			t.Fatalf("peer burst packet %d: %v", i, err)
		}
		clear(b)
	}
	if p.Discards()[1] != 0 {
		t.Fatal("native burst caused local ciphertext loss")
	}
	for i := 6500; i < 8192; i++ {
		if err := p.Deliver(1, burstEnvelope(uint64(i))); err != nil {
			t.Fatal(err)
		}
	}
	if err := p.Deliver(1, burstEnvelope(8192)); !errors.Is(err, ErrDTLSQueueFull) {
		t.Fatalf("overflow: %v", err)
	}
	if p.Discards()[1] != 1 {
		t.Fatal("overflow was not counted exactly once")
	}
	buf := make([]byte, 1388)
	for i := 0; i < 8192; i++ {
		n, _, err := p.ReadFrom(buf)
		if err != nil || !bytes.Equal(buf[:n], burstEnvelope(uint64(i))) {
			t.Fatalf("ordered owned packet %d: %d %v", i, n, err)
		}
	}
	// Saturation remains recoverable; it neither ACKs nor silently overwrites.
	if err := p.Deliver(1, burstEnvelope(8192)); err != nil {
		t.Fatal(err)
	}
	p.Close()
	if _, _, err := p.ReadFrom(buf); !errors.Is(err, net.ErrClosed) {
		t.Fatalf("closed queue: %v", err)
	}
}

func TestDTLSBurstCapacityKeepsAdmissionAndControlBounds(t *testing.T) {
	p, err := NewDTLSPacketsWithReceiveCapacity(1388, 8192)
	if err != nil {
		t.Fatal(err)
	}
	defer p.Close()
	for i := 0; i < 10000; i++ {
		if err := p.Deliver(1, burstEnvelope(uint64(i))); err != nil {
			t.Fatal(err)
		}
	}
	if len(p.rx) != 0 {
		t.Fatal("unauthenticated application data was queued")
	}
	if err := p.Deliver(0, burstEnvelope(0)); err == nil {
		t.Fatal("plaintext bypassed DTLS")
	}
	ccs := []byte{20, 0xfe, 0xfd, 0, 0, 0, 0, 0, 0, 0, 1, 0, 1, 1}
	for i := 0; i < 512; i++ {
		if err := p.Deliver(1, ccs); err != nil {
			t.Fatal(err)
		}
	}
	if err := p.Deliver(1, ccs); !errors.Is(err, ErrDTLSBudget) {
		t.Fatalf("control budget: %v", err)
	}
}

func TestDTLSReceiveCapacityValidationAndDefault(t *testing.T) {
	for _, count := range []int{-1, 0, 8193} {
		if p, err := NewDTLSPacketsWithReceiveCapacity(1388, count); err == nil || p != nil {
			t.Fatalf("invalid capacity %d accepted", count)
		}
	}
	if p, err := NewDTLSPacketsWithReceiveCapacity(1389, 8192); err == nil || p != nil {
		t.Fatal("oversized datagram admitted")
	}
	p := packetPath(t, 1388)
	p.allowApplication()
	for i := 0; i < 32; i++ {
		if err := p.Deliver(1, burstEnvelope(uint64(i))); err != nil {
			t.Fatal(err)
		}
	}
	if err := p.Deliver(1, burstEnvelope(32)); !errors.Is(err, ErrDTLSQueueFull) {
		t.Fatalf("default no longer bounded at 32: %v", err)
	}
}
