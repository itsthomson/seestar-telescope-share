package iotcedge

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"net"
	"net/netip"
	"strings"
	"testing"

	"github.com/zmerlynn/seestar-wormhole/internal/iotc"
)

type scriptedUDPReader struct {
	reads int
	read  func([]byte, int) (int, netip.AddrPort, error)
}

func (r *scriptedUDPReader) ReadFromUDPAddrPort(b []byte) (int, netip.AddrPort, error) {
	r.reads++
	return r.read(b, r.reads)
}

func (*scriptedUDPReader) ReadMsgUDPAddrPort([]byte, []byte) (int, int, int, netip.AddrPort, error) {
	panic("default-off receiver unexpectedly used diagnostic ReadMsg")
}

// No sockets or telescope are used. The actual production receive worker sees
// a datagram, then an injected socket failure. The old worker silently returned
// on that error and left the owner waiting until its separate liveness budget.
func TestCloudTransportUDPReadFailureRetiresAttempt(t *testing.T) {
	want := []byte("synthetic UDP payload")
	addr := netip.MustParseAddrPort("192.0.2.1:1234")
	reader := &scriptedUDPReader{read: func(b []byte, count int) (int, netip.AddrPort, error) {
		if count == 1 {
			if len(b) != iotc.MaxPacket+1 {
				t.Fatal("receive buffer no longer detects oversized datagrams")
			}
			return copy(b, want), addr, nil
		}
		// Reuse the receive buffer before failing, to prove delivery owns it.
		copy(b, []byte("overwritten buffer"))
		return 0, netip.AddrPort{}, errors.New("synthetic private socket failure")
	}}
	var events []iotc.Event
	(&IOTCIO{}).receiveUDP(context.Background(), reader, func(e iotc.Event) bool {
		events = append(events, e)
		return true
	})
	if len(events) != 2 || events[0].Kind != iotc.Wire || events[1].Kind != iotc.AttemptFailed {
		t.Fatal("receive failure did not reach the transport owner after delivery")
	}
	if reader.reads != 2 || !bytes.Equal(events[0].Data, want) || events[0].Link.Address != addr || events[0].Marker.Seconds == 0 {
		t.Fatal("datagram ownership, identity or once-only failure semantics changed")
	}
	if events[1].Data != nil || events[1].Link != (iotc.Link{}) || events[1].Token != 0 {
		t.Fatal("failure carried data or implied a packet completion")
	}
}

func TestCloudTransportUDPCanceledCloseIsQuiet(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	reader := &scriptedUDPReader{read: func([]byte, int) (int, netip.AddrPort, error) {
		cancel()
		return 0, netip.AddrPort{}, net.ErrClosed
	}}
	var logs bytes.Buffer
	x := &IOTCIO{Logger: slog.New(slog.NewJSONHandler(&logs, nil))}
	x.receiveUDP(ctx, reader, func(iotc.Event) bool {
		t.Fatal("expected canceled close was reported as a transport failure")
		return false
	})
	if reader.reads != 1 || logs.Len() != 0 {
		t.Fatal("expected close was retried or logged as failure")
	}
}

func TestCloudTransportUDPAlreadyCanceledDoesNotRead(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	reader := &scriptedUDPReader{read: func([]byte, int) (int, netip.AddrPort, error) {
		t.Fatal("canceled worker read from the socket")
		return 0, netip.AddrPort{}, nil
	}}
	(&IOTCIO{}).receiveUDP(ctx, reader, func(iotc.Event) bool {
		t.Fatal("canceled worker emitted a transport event")
		return false
	})
}

func TestCloudTransportUDPUnexpectedClosedSocketFailsWithFixedLog(t *testing.T) {
	private := "private address account token and socket error"
	reader := &scriptedUDPReader{read: func([]byte, int) (int, netip.AddrPort, error) {
		return 0, netip.AddrPort{}, errors.Join(net.ErrClosed, errors.New(private))
	}}
	var logs bytes.Buffer
	x := &IOTCIO{Logger: slog.New(slog.NewJSONHandler(&logs, nil))}
	failures := 0
	x.receiveUDP(context.Background(), reader, func(e iotc.Event) bool {
		if e.Kind != iotc.AttemptFailed {
			t.Fatal("unexpected receive error did not fail the shared attempt")
		}
		failures++
		return true
	})
	if failures != 1 || reader.reads != 1 || strings.Contains(logs.String(), private) {
		t.Fatal("receive failure retried or exposed private error text")
	}
	var record map[string]any
	if err := json.Unmarshal(logs.Bytes(), &record); err != nil || record["msg"] != "udp_receive_failed" || len(record) != 3 {
		t.Fatal("receive failure did not emit only the fixed diagnostic")
	}
}

func TestCloudTransportUDPDeclinedDeliveryDoesNotReadOrFailAgain(t *testing.T) {
	reader := &scriptedUDPReader{read: func(b []byte, _ int) (int, netip.AddrPort, error) {
		return copy(b, []byte("synthetic datagram")), netip.AddrPort{}, nil
	}}
	deliveries := 0
	(&IOTCIO{}).receiveUDP(context.Background(), reader, func(e iotc.Event) bool {
		if e.Kind != iotc.Wire {
			t.Fatal("declined delivery manufactured a receive failure")
		}
		deliveries++
		return false
	})
	if reader.reads != 1 || deliveries != 1 {
		t.Fatal("declined delivery was retried")
	}
}
