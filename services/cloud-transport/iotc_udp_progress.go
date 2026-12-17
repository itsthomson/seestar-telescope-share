package iotcedge

import (
	"context"
	"log/slog"
	"sync/atomic"
	"syscall"
	"time"

	"github.com/zmerlynn/seestar-wormhole/internal/iotc"
)

const udpSocketBufferBytes = iotc.MaxPacket + 1
const udpSocketProgressLimit uint64 = 1_000_000_000_000

type udpSocketCounters struct {
	packets, bytes, maximum, large atomic.Uint64
	capacity, truncated            atomic.Uint64
	emitCompleted, emitDeclined    atomic.Uint64
}

func addUDPSocketProgress(dst *atomic.Uint64, n uint64) {
	for {
		old := dst.Load()
		if old >= udpSocketProgressLimit || dst.CompareAndSwap(old, old+min(n, udpSocketProgressLimit-old)) {
			return
		}
	}
}

func maxUDPSocketProgress(dst *atomic.Uint64, n uint64) {
	n = min(n, udpSocketProgressLimit)
	for old := dst.Load(); old < n; old = dst.Load() {
		if dst.CompareAndSwap(old, n) {
			return
		}
	}
}

func (s *udpSocketCounters) received(n, flags int) {
	addUDPSocketProgress(&s.packets, 1)
	addUDPSocketProgress(&s.bytes, uint64(n))
	maxUDPSocketProgress(&s.maximum, uint64(n))
	if n > 1200 {
		addUDPSocketProgress(&s.large, 1)
	}
	if n == udpSocketBufferBytes {
		addUDPSocketProgress(&s.capacity, 1)
	}
	if flags&syscall.MSG_TRUNC != 0 {
		addUDPSocketProgress(&s.truncated, 1)
	}
}

func (s *udpSocketCounters) report(logger *slog.Logger, final bool) {
	// Only fixed aggregate keys/values reach the logger; no packet, peer,
	// address, ID, header or error argument is accepted by this method.
	logger.Info("udp_socket_progress",
		"udp_socket_rx_packets", s.packets.Load(),
		"udp_socket_rx_copied_bytes", s.bytes.Load(),
		"udp_socket_rx_max_bytes", s.maximum.Load(),
		"udp_socket_rx_large_packets", s.large.Load(),
		"udp_socket_rx_capacity_hits", s.capacity.Load(),
		"udp_socket_rx_truncated_packets", s.truncated.Load(),
		"udp_socket_emit_completed", s.emitCompleted.Load(),
		"udp_socket_emit_declined", s.emitDeclined.Load(),
		"udp_socket_buffer_bytes", udpSocketBufferBytes,
		"final", final)
}

// observe never posts work into the session actor. Its owner joins it after
// the sole receive worker exits, so the final snapshot follows its last update.
func (s *udpSocketCounters) observe(logger *slog.Logger, ticks <-chan time.Time, done <-chan struct{}, joined chan<- struct{}) {
	defer close(joined)
	for {
		select {
		case <-done:
			s.report(logger, true)
			return
		case _, ok := <-ticks:
			if !ok {
				ticks = nil
				continue
			}
			s.report(logger, false)
		}
	}
}

// receiveUDPDiagnostic is explicitly enabled on this attempt. The ticker is
// independent of Session.Work and the stack queue; a blocked emit cannot hide
// a datagram that the sole UDP reader has already copied from the socket.
func (x *IOTCIO) receiveUDPDiagnostic(ctx context.Context, reader udpPacketReader, emit func(iotc.Event) bool) {
	ticker := time.NewTicker(10 * time.Second)
	defer ticker.Stop()
	x.receiveUDPObserved(ctx, reader, emit, ticker.C)
}

// The tick channel is injected only in offline tests. Final reporting follows
// receive-loop exit, not cancellation alone, and the owner joins the observer.
func (x *IOTCIO) receiveUDPObserved(ctx context.Context, reader udpPacketReader, emit func(iotc.Event) bool, ticks <-chan time.Time) {
	stats := &udpSocketCounters{}
	done, joined := make(chan struct{}), make(chan struct{})
	go stats.observe(x.Logger, ticks, done, joined)
	defer func() { close(done); <-joined }()
	x.receiveUDPMessages(ctx, reader, emit, stats)
}

func (x *IOTCIO) receiveUDPMessages(ctx context.Context, reader udpPacketReader, emit func(iotc.Event) bool, stats *udpSocketCounters) {
	b := make([]byte, udpSocketBufferBytes)
	for ctx.Err() == nil {
		// Go supplies input flags zero. The payload cap, socket options and
		// ancillary input remain unchanged; only returned MSG_TRUNC is read.
		n, _, flags, addr, err := reader.ReadMsgUDPAddrPort(b, nil)
		if err != nil {
			if ctx.Err() == nil {
				if x.Logger != nil {
					x.Logger.Warn("udp_receive_failed")
				}
				emit(iotc.Event{Kind: iotc.AttemptFailed})
			}
			return
		}
		// These are copied bytes, not the original size of a truncated packet.
		stats.received(n, flags)
		accepted := emit(iotc.Event{Kind: iotc.Wire, Link: iotc.Link{Address: addr}, Data: append([]byte(nil), b[:n]...), Marker: marker()})
		addUDPSocketProgress(&stats.emitCompleted, 1)
		if !accepted {
			addUDPSocketProgress(&stats.emitDeclined, 1)
			return
		}
	}
}
