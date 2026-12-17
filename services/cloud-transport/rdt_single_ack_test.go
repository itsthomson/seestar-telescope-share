package rdt

import (
	"bytes"
	"encoding/binary"
	"testing"
	"time"

	"github.com/zmerlynn/seestar-wormhole/internal/core"
)

// The compatibility sender oracle parses literal wire offsets and implements
// native R65 itself. It never uses Machine or Decode to interpret an ACK.
type singleACKNativeNode struct {
	sequence uint32
	kind     byte
	force    byte
	last     core.Instant
	body     []byte
}

type singleACKHarness struct {
	t          *testing.T
	receiver   *Machine
	native     map[uint32]singleACKNativeNode
	hole       uint32
	missing    bool
	now        core.Instant
	pending    int
	capacity   int
	dataACKs   int
	urgentACKs int
	got        []byte
}

func singleACKNativeEligible(node singleACKNativeNode, at core.Instant) bool {
	return node.force == 1 || node.kind == 0x10 || at-node.last >= core.Instant(8*time.Second)
}

func (h *singleACKHarness) nativeACK(wire []byte) {
	h.t.Helper()
	if len(wire) < 20 || binary.LittleEndian.Uint32(wire) != 0xf1c2975a ||
		int(binary.LittleEndian.Uint16(wire[6:8])) != len(wire)-20 {
		h.t.Fatal("invalid emitted wire envelope")
	}
	kind := wire[4]
	if kind == 0x45 || kind == 0x46 {
		h.t.Fatal("single-packet policy emitted selective/cumulative ACK")
	}
	if kind != 0x42 && kind != 0x50 {
		return
	}
	if len(wire) != 20 || wire[5] != 5 || wire[17] != 9 || binary.LittleEndian.Uint32(wire[12:16]) != 0 {
		h.t.Fatal("invalid exact ACK layout, version, or destination")
	}
	sequence := binary.LittleEndian.Uint32(wire[8:12])
	if h.missing && sequence == h.hole {
		h.t.Fatal("missing packet was falsely acknowledged")
	}
	if kind == 0x42 {
		h.dataACKs++
	} else {
		h.urgentACKs++
	}
	if _, present := h.native[sequence]; !present {
		return // Native R65: an unknown exact ACK changes nothing.
	}
	delete(h.native, sequence)
	if kind == 0x42 {
		for seq, node := range h.native {
			if seq < sequence && node.force == 0 {
				node.force = 1
				h.native[seq] = node
			}
		}
	}
}

func (h *singleACKHarness) step(e Event) {
	h.t.Helper()
	for _, action := range h.receiver.Step(e, h.now) {
		switch action.Kind {
		case Send:
			h.nativeACK(action.Data)
			h.nativeACK(action.Data) // Duplicate ACK delivery is harmless.
			if h.capacity > 0 {
				h.pending++
			}
		case Bytes:
			h.got = append(h.got, action.Data...)
		case Failed, Closed, End:
			h.t.Fatal("unexpected receiver termination")
		}
	}
}

func (h *singleACKHarness) complete() {
	h.t.Helper()
	for count := 0; h.pending > 0; count++ {
		if count > 100 {
			h.t.Fatal("send completions failed to quiesce")
		}
		h.pending--
		h.step(Event{Kind: SendComplete})
	}
}

func (h *singleACKHarness) deliver(node singleACKNativeNode, transmission byte) {
	h.t.Helper()
	wire := make([]byte, 20+len(node.body))
	binary.LittleEndian.PutUint32(wire, 0xf1c2975a)
	wire[4], wire[5], wire[16], wire[17] = node.kind, 5, transmission, 7
	binary.LittleEndian.PutUint16(wire[6:8], uint16(len(node.body)))
	binary.LittleEndian.PutUint32(wire[8:12], node.sequence)
	copy(wire[20:], node.body)
	packet, err := Decode(wire)
	if err != nil {
		h.t.Fatal(err)
	}
	h.now += core.Instant(time.Millisecond)
	h.step(Event{Kind: Receive, Packet: packet})
}

func newSingleACKHarness(t *testing.T, capacity int) *singleACKHarness {
	t.Helper()
	cfg := DefaultConfig()
	cfg.LocalID, cfg.SendCapacity, cfg.SingleACK = 7, capacity, true
	machine, err := New(cfg)
	if err != nil {
		t.Fatal(err)
	}
	h := &singleACKHarness{t: t, receiver: machine, native: map[uint32]singleACKNativeNode{},
		capacity: capacity, now: core.Instant(time.Second), missing: true, hole: 1}
	h.step(Event{Kind: Start})
	h.step(Event{Kind: Receive, Packet: Packet{Type: Heartbeat, Version: 5, ID: 9}})
	h.complete()
	h.step(Event{Kind: Receive, Packet: Packet{Type: HeartbeatACK, Version: 5, ID: 7}})
	h.complete()
	if machine.Status() != Established || machine.peerVersion != 5 {
		t.Fatal("test did not establish a native wire-version5 peer")
	}
	return h
}

func TestSingleACKCompatibilityIsDefaultOffAndPureCoreIgnoresEnvironment(t *testing.T) {
	t.Setenv("TELESCOPE_RDT_SINGLE_ACK", "true")
	cfg := DefaultConfig()
	if cfg.SingleACK {
		t.Fatal("pure RDT core enabled compatibility from process environment")
	}
	cfg.LocalID = 7
	machine, _ := New(cfg)
	machine.Step(Event{Kind: Start}, 0)
	machine.Step(Event{Kind: Receive, Packet: Packet{Type: Heartbeat, Version: 5, ID: 9}}, 0)
	machine.Step(Event{Kind: Receive, Packet: Packet{Type: HeartbeatACK, Version: 5, ID: 7}}, 0)
	var gotACK2, gotSACK2 bool
	check := func(actions []Action) {
		for _, action := range actions {
			if action.Kind != Send {
				continue
			}
			switch action.Data[4] {
			case 0x42:
				t.Fatal("default version5 policy changed to exact DATA_ACK")
			case 0x45:
				gotSACK2 = true
			case 0x46:
				gotACK2 = true
			}
		}
	}
	for i, sequence := range []uint32{0, 2, 3} {
		check(machine.Step(Event{Kind: Receive, Packet: Packet{Type: Data, Version: 5, ID: 7,
			Sequence: Sequence{Low: sequence}, Payload: []byte("synthetic")}}, core.Instant(time.Duration(i+1)*4*time.Millisecond)))
	}
	check(machine.Step(Event{Kind: Tick}, core.Instant(200*time.Millisecond)))
	if !gotACK2 || !gotSACK2 {
		t.Fatal("default native cumulative/selective ACK behavior was not preserved")
	}
}

func TestSingleACKNativeOracleRetainsGapAndRecoversWithLossReorderAndCoalescing(t *testing.T) {
	for _, capacity := range []int{0, 1} {
		for _, urgent := range []bool{false, true} {
			t.Run(string(rune('0'+capacity))+map[bool]string{false: "_data", true: "_urgent_mix"}[urgent], func(t *testing.T) {
				h := newSingleACKHarness(t, capacity)
				var nodes []singleACKNativeNode
				var want []byte
				for i := uint32(0); i < 16; i++ {
					kind := byte(0x02)
					if urgent && i%3 == 0 {
						kind = 0x10
					}
					node := singleACKNativeNode{sequence: i, kind: kind, last: h.now,
						body: bytes.Repeat([]byte{byte(i + 1)}, 32)}
					nodes = append(nodes, node)
					h.native[i] = node
					want = append(want, node.body...)
				}
				h.deliver(nodes[0], 1)
				h.step(Event{Kind: Read, Count: 3}) // Retain a partial RX head.
				for i := len(nodes) - 1; i > 1; i-- {
					h.deliver(nodes[i], 1)
					h.deliver(nodes[i], 2)
					if capacity == 0 || i%5 == 0 {
						h.complete()
					}
				}
				h.complete()
				hole, retained := h.native[h.hole]
				if !retained || hole.force != 1 || !singleACKNativeEligible(hole, h.now) {
					t.Fatal("independent native sender lost its missing packet or force/RTO eligibility")
				}
				// A first forced retry is lost too; flag2 cannot disable RTO.
				hole.force, hole.last = 2, h.now
				h.native[h.hole] = hole
				if singleACKNativeEligible(hole, h.now) || !singleACKNativeEligible(hole, h.now+core.Instant(8*time.Second)) {
					t.Fatal("native forced retry did not retain its later timeout eligibility")
				}
				h.deliver(nodes[15], 3)
				h.complete()
				if _, retained := h.native[h.hole]; !retained {
					t.Fatal("duplicate ACK removed the missing packet")
				}
				h.missing = false
				h.deliver(nodes[h.hole], 3)
				h.complete()
				// Exact ACKs are unreliable and can coalesce while a write is
				// outstanding. Native retransmission recovers their lost receipts.
				for _, node := range nodes {
					if _, pending := h.native[node.sequence]; pending {
						h.deliver(node, 4)
						h.complete()
					}
				}
				h.step(Event{Kind: Read, Count: 8196})
				if len(h.native) != 0 || !bytes.Equal(h.got, want) || h.receiver.Usage().RXBytes != 0 || h.dataACKs == 0 {
					t.Fatal("native exact-ACK recovery did not drain exact application bytes")
				}
				if urgent && h.urgentACKs == 0 {
					t.Fatal("urgent DATA stopped using its native exact urgent ACK")
				}
			})
		}
	}
}
