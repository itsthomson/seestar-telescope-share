package iotcedge

import (
	"bytes"
	"context"
	"errors"
	"log/slog"
	"net"
	"net/netip"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"testing"
	"time"

	"github.com/zmerlynn/seestar-wormhole/internal/iotc"
)

type udpSocketLogEntry struct {
	message string
	fields  map[string]any
}

type udpSocketCaptureHandler struct{ entries chan udpSocketLogEntry }

func (*udpSocketCaptureHandler) Enabled(context.Context, slog.Level) bool { return true }
func (h *udpSocketCaptureHandler) Handle(_ context.Context, r slog.Record) error {
	e := udpSocketLogEntry{message: r.Message, fields: map[string]any{}}
	r.Attrs(func(a slog.Attr) bool { e.fields[a.Key] = a.Value.Any(); return true })
	h.entries <- e
	return nil
}
func (h *udpSocketCaptureHandler) WithAttrs([]slog.Attr) slog.Handler { return h }
func (h *udpSocketCaptureHandler) WithGroup(string) slog.Handler      { return h }

func captureUDPSocketLogs() (*slog.Logger, *udpSocketCaptureHandler) {
	h := &udpSocketCaptureHandler{entries: make(chan udpSocketLogEntry, 32)}
	return slog.New(h), h
}

func nextUDPSocketLog(t *testing.T, h *udpSocketCaptureHandler) udpSocketLogEntry {
	t.Helper()
	select {
	case e := <-h.entries:
		return e
	case <-time.After(2 * time.Second):
		t.Fatal("independent observer did not log")
		return udpSocketLogEntry{}
	}
}

func requireUDPSocketProgress(t *testing.T, e udpSocketLogEntry, want map[string]any) {
	t.Helper()
	if e.message != "udp_socket_progress" || len(e.fields) != 10 {
		t.Fatalf("unexpected diagnostic shape: %q %v", e.message, e.fields)
	}
	for key, value := range want {
		if e.fields[key] != value {
			t.Fatalf("%s=%v, want %v", key, e.fields[key], value)
		}
	}
	for key, value := range e.fields {
		if key == "final" {
			if _, ok := value.(bool); !ok {
				t.Fatal("final marker is not a fixed boolean")
			}
			continue
		}
		if key == "udp_socket_buffer_bytes" {
			if value != int64(1417) {
				t.Fatal("receive capacity changed")
			}
			continue
		}
		v, ok := value.(uint64)
		if !strings.HasPrefix(key, "udp_socket_") || !ok || v > udpSocketProgressLimit {
			t.Fatal("non-bounded counter or private metadata in socket summary")
		}
	}
}

func loopbackUDPSocket(t *testing.T) (*net.UDPConn, *net.UDPConn) {
	t.Helper()
	r, err := net.ListenUDP("udp4", &net.UDPAddr{IP: net.IPv4(127, 0, 0, 1)})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { r.Close() })
	if err := r.SetReadDeadline(time.Now().Add(3 * time.Second)); err != nil {
		t.Fatal(err)
	}
	w, err := net.DialUDP("udp4", nil, r.LocalAddr().(*net.UDPAddr))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { w.Close() })
	return r, w
}

func waitUDPSocketDone(t *testing.T, done <-chan struct{}) {
	t.Helper()
	select {
	case <-done:
	case <-time.After(3 * time.Second):
		t.Fatal("receiver or observer failed to join")
	}
}

func TestUDPSocketRealUDPSizesAndActualTruncationBeforeProtocolParsing(t *testing.T) {
	r, w := loopbackUDPSocket(t)
	logger, logs := captureUDPSocketLogs()
	x := &IOTCIO{Logger: logger, SocketDiagnostic: true}
	var got []iotc.Event
	done := make(chan struct{})
	go func() {
		defer close(done)
		x.receiveUDPObserved(context.Background(), r, func(e iotc.Event) bool {
			got = append(got, e)
			return len(got) < 5
		}, nil)
	}()
	for _, n := range []int{0, 872, 1357, 1417, 1418} {
		// Deliberately not IOTC magic. No parser/category can suppress counting.
		data := bytes.Repeat([]byte{0xed}, n)
		if _, err := w.Write(data); err != nil {
			t.Fatal(err)
		}
	}
	waitUDPSocketDone(t, done)
	if len(got) != 5 {
		t.Fatalf("got %d datagrams", len(got))
	}
	for i, want := range []int{0, 872, 1357, 1417, 1417} {
		if got[i].Kind != iotc.Wire || len(got[i].Data) != want || !bytes.Equal(got[i].Data, bytes.Repeat([]byte{0xed}, want)) {
			t.Fatal("receive size, malformed-data forwarding or independent ownership changed")
		}
	}
	requireUDPSocketProgress(t, nextUDPSocketLog(t, logs), map[string]any{
		"udp_socket_rx_packets": uint64(5), "udp_socket_rx_copied_bytes": uint64(5063),
		"udp_socket_rx_max_bytes": uint64(1417), "udp_socket_rx_large_packets": uint64(3),
		"udp_socket_rx_capacity_hits": uint64(2), "udp_socket_rx_truncated_packets": uint64(1),
		"udp_socket_emit_completed": uint64(5), "udp_socket_emit_declined": uint64(1), "final": true,
	})
	if len(logs.entries) != 0 {
		t.Fatal("receiver emitted more than one final summary")
	}
}

func TestUDPSocketBlockedEmitCannotHideSocketHeadRead(t *testing.T) {
	r, w := loopbackUDPSocket(t)
	logger, logs := captureUDPSocketLogs()
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	ticks := make(chan time.Time)
	entered, done := make(chan struct{}), make(chan struct{})
	go func() {
		defer close(done)
		(&IOTCIO{Logger: logger, SocketDiagnostic: true}).receiveUDPObserved(ctx, r, func(e iotc.Event) bool {
			close(entered)
			<-ctx.Done() // Same backpressure contract as production emit.
			return false
		}, ticks)
	}()
	if _, err := w.Write(bytes.Repeat([]byte{0xad}, 1357)); err != nil {
		t.Fatal(err)
	}
	select {
	case <-entered:
	case <-time.After(2 * time.Second):
		t.Fatal("datagram did not reach blocked emit")
	}
	// A second datagram remains unread while emit blocks: there is one reader.
	if _, err := w.Write([]byte("still in the socket queue")); err != nil {
		t.Fatal(err)
	}
	ticks <- time.Now()
	requireUDPSocketProgress(t, nextUDPSocketLog(t, logs), map[string]any{
		"udp_socket_rx_packets": uint64(1), "udp_socket_rx_copied_bytes": uint64(1357),
		"udp_socket_emit_completed": uint64(0), "udp_socket_emit_declined": uint64(0), "final": false,
	})
	cancel()
	waitUDPSocketDone(t, done)
	requireUDPSocketProgress(t, nextUDPSocketLog(t, logs), map[string]any{
		"udp_socket_rx_packets": uint64(1), "udp_socket_emit_completed": uint64(1),
		"udp_socket_emit_declined": uint64(1), "final": true,
	})
}

type udpSocketScriptedReader struct {
	fromCalls, msgCalls atomic.Int32
	read                func([]byte, int32) (int, int, netip.AddrPort, error)
}

func (r *udpSocketScriptedReader) ReadFromUDPAddrPort(b []byte) (int, netip.AddrPort, error) {
	n, _, addr, err := r.read(b, r.fromCalls.Add(1))
	return n, addr, err
}
func (r *udpSocketScriptedReader) ReadMsgUDPAddrPort(b, oob []byte) (int, int, int, netip.AddrPort, error) {
	if oob != nil || len(b) != udpSocketBufferBytes {
		panic("diagnostic changed the receive capacity or ancillary input")
	}
	n, flags, addr, err := r.read(b, r.msgCalls.Add(1))
	return n, 0, flags, addr, err
}

func TestUDPSocketDefaultOffRetainsOriginalReaderAndNoProgress(t *testing.T) {
	logger, logs := captureUDPSocketLogs()
	r := &udpSocketScriptedReader{read: func(b []byte, _ int32) (int, int, netip.AddrPort, error) {
		return copy(b, "private-data"), 0, netip.MustParseAddrPort("192.0.2.1:9999"), nil
	}}
	(&IOTCIO{Logger: logger}).receiveUDP(context.Background(), r, func(iotc.Event) bool { return false })
	if r.fromCalls.Load() != 1 || r.msgCalls.Load() != 0 || len(logs.entries) != 0 {
		t.Fatal("default-off mode changed the receive path or started a reporter")
	}
}

func TestUDPSocketExplicitDiagnosticUsesReadMsgAndJoinsFinalReporter(t *testing.T) {
	logger, logs := captureUDPSocketLogs()
	r := &udpSocketScriptedReader{read: func(b []byte, _ int32) (int, int, netip.AddrPort, error) {
		return copy(b, "diagnostic-data"), 0, netip.AddrPort{}, nil
	}}
	(&IOTCIO{Logger: logger, SocketDiagnostic: true}).receiveUDP(context.Background(), r, func(e iotc.Event) bool {
		if e.Kind != iotc.Wire || string(e.Data) != "diagnostic-data" {
			t.Fatal("diagnostic changed forwarded data")
		}
		return false
	})
	if r.msgCalls.Load() != 1 || r.fromCalls.Load() != 0 {
		t.Fatal("explicit diagnostic did not use exactly one ReadMsg reader")
	}
	requireUDPSocketProgress(t, nextUDPSocketLog(t, logs), map[string]any{
		"udp_socket_rx_packets": uint64(1), "udp_socket_emit_completed": uint64(1),
		"udp_socket_emit_declined": uint64(1), "final": true,
	})
	if len(logs.entries) != 0 {
		t.Fatal("diagnostic returned before its final reporter joined")
	}
}

func TestUDPSocketScriptedBlockedEmitIsIndependentlyObservable(t *testing.T) {
	logger, logs := captureUDPSocketLogs()
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	r := &udpSocketScriptedReader{read: func(b []byte, _ int32) (int, int, netip.AddrPort, error) {
		return copy(b, bytes.Repeat([]byte{0xaa}, 1417)), syscall.MSG_TRUNC, netip.MustParseAddrPort("192.0.2.123:12345"), nil
	}}
	ticks, entered, done := make(chan time.Time), make(chan struct{}), make(chan struct{})
	go func() {
		defer close(done)
		(&IOTCIO{Logger: logger, SocketDiagnostic: true}).receiveUDPObserved(ctx, r, func(iotc.Event) bool {
			close(entered)
			<-ctx.Done()
			return false
		}, ticks)
	}()
	select {
	case <-entered:
	case <-time.After(2 * time.Second):
		t.Fatal("datagram did not reach blocked emit")
	}
	ticks <- time.Now()
	requireUDPSocketProgress(t, nextUDPSocketLog(t, logs), map[string]any{
		"udp_socket_rx_packets": uint64(1), "udp_socket_rx_copied_bytes": uint64(1417),
		"udp_socket_rx_truncated_packets": uint64(1), "udp_socket_rx_capacity_hits": uint64(1),
		"udp_socket_emit_completed": uint64(0), "final": false,
	})
	if r.msgCalls.Load() != 1 || r.fromCalls.Load() != 0 {
		t.Fatal("observer introduced another socket reader")
	}
	cancel()
	waitUDPSocketDone(t, done)
	requireUDPSocketProgress(t, nextUDPSocketLog(t, logs), map[string]any{
		"udp_socket_rx_packets": uint64(1), "udp_socket_emit_completed": uint64(1),
		"udp_socket_emit_declined": uint64(1), "final": true,
	})
}

func TestUDPSocketReadFailureRetiresOnceAndLogsOnlyFixedMetadata(t *testing.T) {
	logger, logs := captureUDPSocketLogs()
	private := "private payload address token and socket error"
	r := &udpSocketScriptedReader{read: func(b []byte, count int32) (int, int, netip.AddrPort, error) {
		if count == 1 {
			return copy(b, "owned-data"), 0, netip.MustParseAddrPort("192.0.2.1:9999"), nil
		}
		copy(b, private)
		return 0, 0, netip.AddrPort{}, errors.New(private)
	}}
	var got []iotc.Event
	(&IOTCIO{Logger: logger, SocketDiagnostic: true}).receiveUDPObserved(context.Background(), r, func(e iotc.Event) bool {
		got = append(got, e)
		return true
	}, nil)
	if r.msgCalls.Load() != 2 || len(got) != 2 || got[0].Kind != iotc.Wire || string(got[0].Data) != "owned-data" || got[1].Kind != iotc.AttemptFailed || got[1].Data != nil || got[1].Link.Address.IsValid() {
		t.Fatal("failure, buffer ownership or once-only delivery changed")
	}
	first, last := nextUDPSocketLog(t, logs), nextUDPSocketLog(t, logs)
	if first.message != "udp_receive_failed" || len(first.fields) != 0 {
		t.Fatal("private receive error escaped the fixed warning")
	}
	requireUDPSocketProgress(t, last, map[string]any{
		"udp_socket_rx_packets": uint64(1), "udp_socket_emit_completed": uint64(1), "final": true,
	})
	if len(logs.entries) != 0 {
		t.Fatal("error path logged an extra final or retried")
	}
}

func TestUDPSocketCanceledReadIsQuietAndObserverJoinsOnce(t *testing.T) {
	logger, logs := captureUDPSocketLogs()
	ctx, cancel := context.WithCancel(context.Background())
	r := &udpSocketScriptedReader{read: func([]byte, int32) (int, int, netip.AddrPort, error) {
		cancel()
		return 0, 0, netip.AddrPort{}, net.ErrClosed
	}}
	(&IOTCIO{Logger: logger, SocketDiagnostic: true}).receiveUDPObserved(ctx, r, func(iotc.Event) bool {
		t.Fatal("canceled socket close was reported as failure")
		return false
	}, nil)
	requireUDPSocketProgress(t, nextUDPSocketLog(t, logs), map[string]any{"udp_socket_rx_packets": uint64(0), "final": true})
	if len(logs.entries) != 0 || r.msgCalls.Load() != 1 {
		t.Fatal("cancellation was retried or duplicated final logging")
	}
}

func TestUDPSocketLastSuccessfulReadAfterCancellationIsInFinalSnapshot(t *testing.T) {
	logger, logs := captureUDPSocketLogs()
	ctx, cancel := context.WithCancel(context.Background())
	r := &udpSocketScriptedReader{read: func(b []byte, _ int32) (int, int, netip.AddrPort, error) {
		cancel() // Read wins while cancellation races; existing worker still emits.
		return copy(b, []byte{1, 2}), 0, netip.AddrPort{}, nil
	}}
	(&IOTCIO{Logger: logger, SocketDiagnostic: true}).receiveUDPObserved(ctx, r, func(iotc.Event) bool { return true }, nil)
	requireUDPSocketProgress(t, nextUDPSocketLog(t, logs), map[string]any{
		"udp_socket_rx_packets": uint64(1), "udp_socket_rx_copied_bytes": uint64(2),
		"udp_socket_emit_completed": uint64(1), "final": true,
	})
}

func TestUDPSocketAtomicCountersSaturateUnderConcurrentSnapshots(t *testing.T) {
	s := &udpSocketCounters{}
	for _, field := range []*atomic.Uint64{&s.packets, &s.bytes, &s.maximum, &s.large, &s.capacity, &s.truncated, &s.emitCompleted, &s.emitDeclined} {
		field.Store(udpSocketProgressLimit - 3)
	}
	var wg sync.WaitGroup
	for range 8 {
		wg.Go(func() {
			for range 100 {
				s.received(udpSocketBufferBytes, syscall.MSG_TRUNC)
				addUDPSocketProgress(&s.emitCompleted, 1)
				addUDPSocketProgress(&s.emitDeclined, 1)
				maxUDPSocketProgress(&s.maximum, udpSocketProgressLimit+100)
			}
		})
	}
	logger, logs := captureUDPSocketLogs()
	s.report(logger, false)
	_ = nextUDPSocketLog(t, logs)
	wg.Wait()
	s.report(logger, true)
	want := map[string]any{"final": true}
	for _, key := range []string{"udp_socket_rx_packets", "udp_socket_rx_copied_bytes", "udp_socket_rx_max_bytes", "udp_socket_rx_large_packets", "udp_socket_rx_capacity_hits", "udp_socket_rx_truncated_packets", "udp_socket_emit_completed", "udp_socket_emit_declined"} {
		want[key] = udpSocketProgressLimit
	}
	requireUDPSocketProgress(t, nextUDPSocketLog(t, logs), want)
}
