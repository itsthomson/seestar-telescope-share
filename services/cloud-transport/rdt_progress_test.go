package rdt

import "testing"

func TestTransportProgressReportsGapWithoutExposingOrChangingPayload(t *testing.T) {
	m, err := New(DefaultConfig())
	if err != nil {
		t.Fatal(err)
	}
	m.sends = 3
	m.nextRead = Sequence{Low: 4}
	m.rx = []rxPacket{{sequence: Sequence{Low: 4}, data: []byte("private-one")}, {sequence: Sequence{Low: 6}, data: []byte("private-two")}}
	before := m.Usage()
	p := m.TransportProgress()
	if p.PendingSends != 3 || !p.ReceiveGap || m.Usage() != before {
		t.Fatalf("unexpected read-only progress: %+v", p)
	}
	m.rx[1].sequence = Sequence{Low: 5}
	if m.TransportProgress().ReceiveGap {
		t.Fatal("contiguous queued packets reported a gap")
	}
	m.rx = m.rx[1:]
	if !m.TransportProgress().ReceiveGap {
		t.Fatal("missing receive head did not report a gap")
	}
	m.rx = nil
	if m.TransportProgress().ReceiveGap {
		t.Fatal("empty receive queue reported a gap")
	}
}

func TestTransportProgressHandlesSequenceRollover(t *testing.T) {
	m, _ := New(DefaultConfig())
	m.nextRead = Sequence{Low: 0xf0000000, High: 5}
	m.rx = []rxPacket{{sequence: m.nextRead}, {sequence: m.nextRead.Next()}}
	if m.TransportProgress().ReceiveGap {
		t.Fatal("valid protocol rollover reported a gap")
	}
}

func TestTransportProgressDistinguishesRetainedPrefixFromAcknowledgedHole(t *testing.T) {
	m, _ := New(DefaultConfig())
	m.peerVersion = 5
	m.nextRead, m.ackNext = Sequence{Low: 4}, Sequence{Low: 7}
	m.rx = []rxPacket{{sequence: Sequence{Low: 4}, data: []byte("partly consumed")},
		{sequence: Sequence{Low: 5}}, {sequence: Sequence{Low: 6}}}
	if p := m.TransportProgress(); p.ReceiveGap || p.GapAcknowledged || p.GapPackets != 0 || p.PeerVersion != 5 {
		t.Fatalf("retained partial head was mistaken for lost acknowledged data: %+v", p)
	}
	m.rx = []rxPacket{m.rx[0], m.rx[2]}
	if p := m.TransportProgress(); !p.ReceiveGap || !p.GapAcknowledged || p.GapPackets != 1 {
		t.Fatalf("acknowledged missing packet after a retained prefix was not detected: %+v", p)
	}
	m.ackNext = Sequence{Low: 5}
	if p := m.TransportProgress(); !p.ReceiveGap || p.GapAcknowledged || p.GapPackets != 1 {
		t.Fatalf("ordinary unacknowledged hole was reported as acknowledged: %+v", p)
	}
}

func TestTransportProgressGapDistanceRolloverAndSaturation(t *testing.T) {
	m, _ := New(DefaultConfig())
	m.nextRead = Sequence{Low: 0xf0000000, High: 5}
	m.ackNext = m.nextRead
	m.rx = []rxPacket{{sequence: Sequence{Low: 1, High: 6}}}
	if p := m.TransportProgress(); !p.ReceiveGap || p.GapAcknowledged || p.GapPackets != 2 {
		t.Fatalf("nonstandard low-word rollover distance was wrong: %+v", p)
	}
	m.rx = append([]rxPacket{{sequence: m.nextRead}}, m.rx...)
	m.ackNext = Sequence{Low: 1, High: 6}
	if p := m.TransportProgress(); !p.GapAcknowledged || p.GapPackets != 1 {
		t.Fatalf("retained rollover prefix was included in missing distance: %+v", p)
	}
	m.nextRead, m.ackNext = Sequence{}, Sequence{}
	m.rx = []rxPacket{{sequence: Sequence{Low: 0xf0000000, High: 0xffffffff}}}
	if p := m.TransportProgress(); p.GapPackets != 1_000_000_000_000 || p.GapAcknowledged {
		t.Fatalf("large gap overflowed or escaped its bound: %+v", p)
	}
	m.rx = nil
	if p := m.TransportProgress(); p.ReceiveGap || p.GapAcknowledged || p.GapPackets != 0 {
		t.Fatalf("empty queue retained gap evidence: %+v", p)
	}
}
