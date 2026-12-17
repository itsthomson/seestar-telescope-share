package rdt

// TransportProgress exposes bounded owner-only state, never sequence numbers or
// payload. Like Usage, callers must use it on the machine's owning goroutine.
type TransportProgress struct {
	PendingSends    int
	ReceiveGap      bool
	GapAcknowledged bool
	GapPackets      uint64
	PeerVersion     byte
	SingleACK       bool
}

func (m *Machine) TransportProgress() TransportProgress {
	p := TransportProgress{PendingSends: m.sends, PeerVersion: m.peerVersion, SingleACK: m.cfg.SingleACK}
	expected := m.nextRead
	for _, packet := range m.rx {
		if packet.sequence != expected {
			p.ReceiveGap = true
			p.GapAcknowledged = expected.Less(m.ackNext)
			// Each high word contains exactly 0xf0000001 packet values.
			// The complete valid sequence space fits in uint64; expose only
			// a saturated distance, never either sequence identifier.
			const span uint64 = 0xf0000001
			const limit uint64 = 1_000_000_000_000
			if expected.Less(packet.sequence) {
				start := uint64(expected.High)*span + uint64(expected.Low)
				end := uint64(packet.sequence.High)*span + uint64(packet.sequence.Low)
				p.GapPackets = min(end-start, limit)
			}
			break
		}
		expected = expected.Next()
	}
	return p
}
