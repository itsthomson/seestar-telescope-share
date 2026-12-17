package proxy

import (
	"github.com/zmerlynn/seestar-wormhole/internal/iotc"
	"github.com/zmerlynn/seestar-wormhole/internal/p2ptunnel"
	"github.com/zmerlynn/seestar-wormhole/internal/rdt"
)

// These counters and snapshots are updated and read only by the session actor.
// Counts include retries and authenticated packets rejected by the RDT core;
// delivery counts include only bytes handed onward to the tunnel parser.
type transportProgress struct {
	transport                           string
	rxPackets, rxBytes                  uint64
	txPackets, txBytes, deliveredBytes  uint64
	rxData, rxUrgent, rxRetransmissions uint64
	txACK2, txSACK2, txDataACK          uint64
	wireRX, dataRX                      transportPacketProgress
}

type transportPacketProgress struct{ packets, bytes, large, maximum uint64 }

func recordTransportPacket(p *transportPacketProgress, size int) {
	addTransportProgress(&p.packets, 1)
	addTransportProgress(&p.bytes, uint64(size))
	if size > 1200 {
		addTransportProgress(&p.large, 1)
	}
	p.maximum = max(p.maximum, min(uint64(size), transportProgressLimit))
}

const transportProgressLimit uint64 = 1_000_000_000_000

func addTransportProgress(value *uint64, count uint64) {
	if *value >= transportProgressLimit {
		*value = transportProgressLimit
		return
	}
	*value += min(count, transportProgressLimit-*value)
}

func (x *stack) recordTransportInput(e layerEvent) {
	if e.i != nil && e.i.Kind == iotc.Wire {
		recordTransportPacket(&x.progress.wireRX, len(e.i.Data))
	}
	if e.r != nil && e.r.Kind == rdt.Receive {
		addTransportProgress(&x.progress.rxPackets, 1)
		addTransportProgress(&x.progress.rxBytes, uint64(rdt.HeaderSize+len(e.r.Packet.Payload)))
		switch e.r.Packet.Type {
		case rdt.Data:
			addTransportProgress(&x.progress.rxData, 1)
		case rdt.Urgent:
			addTransportProgress(&x.progress.rxUrgent, 1)
		}
		if (e.r.Packet.Type == rdt.Data || e.r.Packet.Type == rdt.Urgent) && e.r.Packet.Transmissions > 1 {
			addTransportProgress(&x.progress.rxRetransmissions, 1)
		}
	}
}

func (x *stack) recordTransportIOTCAction(a iotc.Action) {
	if a.Kind == iotc.Received {
		recordTransportPacket(&x.progress.dataRX, len(a.Data))
	}
}

func (x *stack) recordTransportAction(a rdt.Action) {
	if a.Kind == rdt.Send {
		addTransportProgress(&x.progress.txPackets, 1)
		addTransportProgress(&x.progress.txBytes, uint64(len(a.Data)))
		// Send actions are internally encoded packets. Read only the type
		// byte, without decoding or copying their private payload.
		if len(a.Data) >= rdt.HeaderSize {
			switch rdt.Type(a.Data[4]) {
			case rdt.ACK2:
				addTransportProgress(&x.progress.txACK2, 1)
			case rdt.SACK2:
				addTransportProgress(&x.progress.txSACK2, 1)
			case rdt.DataACK:
				addTransportProgress(&x.progress.txDataACK, 1)
			}
		}
	} else if a.Kind == rdt.Bytes {
		addTransportProgress(&x.progress.deliveredBytes, uint64(len(a.Data)))
	}
}

func progressRDTState(state rdt.Status) string {
	switch state {
	case rdt.Idle:
		return "idle"
	case rdt.Creating:
		return "creating"
	case rdt.Established:
		return "established"
	case rdt.Closing:
		return "closing"
	case rdt.Stopped:
		return "stopped"
	default:
		return "unknown"
	}
}

func progressTunnelState(state p2ptunnel.Status) string {
	switch state {
	case p2ptunnel.Idle:
		return "idle"
	case p2ptunnel.LoggingIn:
		return "logging_in"
	case p2ptunnel.Active:
		return "active"
	case p2ptunnel.Stopped:
		return "stopped"
	default:
		return "unknown"
	}
}

func secureReplayDrops(secure any) uint64 {
	if observed, ok := secure.(interface{ ReplayDrops() uint64 }); ok {
		return min(observed.ReplayDrops(), transportProgressLimit)
	}
	return 0
}

func secureDecryptFailures(secure any) uint64 {
	if observed, ok := secure.(interface{ DecryptFailures() uint64 }); ok {
		return min(observed.DecryptFailures(), transportProgressLimit)
	}
	return 0
}

func secureReadProgress(secure any) (result [6]uint64) {
	if observed, ok := secure.(interface{ ReadProgress() [6]uint64 }); ok {
		result = observed.ReadProgress()
		for i := range result {
			result[i] = min(result[i], transportProgressLimit)
		}
	}
	return
}

func secureDecodeRejects(secure any) (result [2]uint64) {
	if observed, ok := secure.(interface{ DecodeRejects() [2]uint64 }); ok {
		result = observed.DecodeRejects()
		for i := range result {
			result[i] = min(result[i], transportProgressLimit)
		}
	}
	return
}

func (x *stack) transportProgressSummary() {
	if x.reliable == nil || x.f == nil || x.f.s == nil || x.f.s.logger == nil {
		return
	}
	r := x.reliable.Usage()
	p := x.reliable.TransportProgress()
	var tunnel p2ptunnel.Usage
	tunnelState := "unavailable"
	if x.tunnel != nil {
		tunnel = x.tunnel.Usage()
		tunnelState = progressTunnelState(x.tunnel.Status())
	}
	transport := x.progress.transport
	if transport != "udp" && transport != "tcp" {
		transport = "unselected"
	}
	ackPolicy := "auto"
	if p.SingleACK {
		ackPolicy = "single"
	}
	read, rejected := secureReadProgress(x.secure), secureDecodeRejects(x.secure)
	x.f.s.logger.Info("transport_progress",
		"transport", transport, "rdt_state", progressRDTState(x.reliable.Status()), "tunnel_state", tunnelState,
		"dtls_replay_drops", secureReplayDrops(x.secure),
		"dtls_decrypt_failures", secureDecryptFailures(x.secure),
		"iotc_wire_rx_packets", x.progress.wireRX.packets, "iotc_wire_rx_bytes", x.progress.wireRX.bytes,
		"iotc_wire_rx_large_packets", x.progress.wireRX.large, "iotc_wire_rx_max_bytes", x.progress.wireRX.maximum,
		"iotc_data_rx_packets", x.progress.dataRX.packets, "iotc_data_rx_bytes", x.progress.dataRX.bytes,
		"iotc_data_rx_large_packets", x.progress.dataRX.large, "iotc_data_rx_max_bytes", x.progress.dataRX.maximum,
		"dtls_read_packets", read[0], "dtls_read_bytes", read[1], "dtls_read_large_packets", read[2],
		"dtls_read_max_bytes", read[3], "dtls_read_application_records", read[4], "dtls_read_epoch_high_records", read[5],
		"dtls_broken_records", rejected[0], "dtls_defragment_failures", rejected[1],
		"rdt_ack_policy", ackPolicy,
		"rdt_rx_packets", x.progress.rxPackets, "rdt_rx_bytes", x.progress.rxBytes,
		"rdt_tx_packets", x.progress.txPackets, "rdt_tx_bytes", x.progress.txBytes,
		"rdt_delivered_bytes", x.progress.deliveredBytes,
		"rdt_pending_sends", p.PendingSends, "rdt_receive_gap", p.ReceiveGap,
		"rdt_gap_acknowledged", p.GapAcknowledged, "rdt_gap_packets", p.GapPackets, "rdt_peer_version", p.PeerVersion,
		"rdt_rx_data_packets", x.progress.rxData, "rdt_rx_urgent_packets", x.progress.rxUrgent,
		"rdt_rx_data_retransmissions", x.progress.rxRetransmissions,
		"rdt_tx_ack2_packets", x.progress.txACK2, "rdt_tx_sack2_packets", x.progress.txSACK2,
		"rdt_tx_data_ack_packets", x.progress.txDataACK,
		"rdt_rx_queued_bytes", r.RXBytes, "rdt_rx_queued_packets", r.RXPackets,
		"rdt_tx_queued_bytes", r.TXBytes, "rdt_tx_queued_packets", r.TXPackets,
		"rdt_rto_ms", x.reliable.RTO().Milliseconds(),
		"tunnel_channels", tunnel.Channels, "tunnel_rx_bytes", tunnel.RXBytes,
		"tunnel_tx_bytes", tunnel.TXBytes, "tunnel_parser_bytes", tunnel.ParserBytes,
		"actor_queued_events", len(x.queue), "actor_queued_effects", len(x.effects),
		"secure_queued_packets", len(x.secureTX))
}
