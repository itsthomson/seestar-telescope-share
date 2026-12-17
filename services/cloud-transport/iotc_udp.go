package iotcedge

import (
	"context"
	"net/netip"

	"github.com/zmerlynn/seestar-wormhole/internal/iotc"
)

type udpPacketReader interface {
	ReadFromUDPAddrPort([]byte) (int, netip.AddrPort, error)
	ReadMsgUDPAddrPort([]byte, []byte) (int, int, int, netip.AddrPort, error)
}

// receiveUDP owns the shared attempt's only UDP receiver. Unexpected read
// failure must retire that attempt, rather than silently strand every tunnel
// channel. Actor teardown closes the DTLS packet path and its pending receipts;
// this worker never reconnects, retransmits a packet or replays a device command.
func (x *IOTCIO) receiveUDP(ctx context.Context, reader udpPacketReader, emit func(iotc.Event) bool) {
	if x.SocketDiagnostic && x.Logger != nil {
		x.receiveUDPDiagnostic(ctx, reader, emit)
		return
	}
	b := make([]byte, iotc.MaxPacket+1)
	for ctx.Err() == nil {
		n, addr, err := reader.ReadFromUDPAddrPort(b)
		if err != nil {
			// Run cancels before closing its socket, so expected shutdown is
			// quiet. An independently closed/broken receiver is a real failure.
			if ctx.Err() == nil {
				if x.Logger != nil {
					x.Logger.Warn("udp_receive_failed")
				}
				emit(iotc.Event{Kind: iotc.AttemptFailed})
			}
			return
		}
		if !emit(iotc.Event{Kind: iotc.Wire, Link: iotc.Link{Address: addr}, Data: append([]byte(nil), b[:n]...), Marker: marker()}) {
			return
		}
	}
}
