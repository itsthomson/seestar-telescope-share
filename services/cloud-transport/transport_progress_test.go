package proxy

import (
	"bytes"
	"encoding/json"
	"log/slog"
	"strings"
	"testing"

	"github.com/zmerlynn/seestar-wormhole/internal/core"
	"github.com/zmerlynn/seestar-wormhole/internal/iotc"
	"github.com/zmerlynn/seestar-wormhole/internal/p2ptunnel"
	"github.com/zmerlynn/seestar-wormhole/internal/rdt"
)

func progressTestStack(logs *bytes.Buffer) *stack {
	m, _ := rdt.New(rdt.DefaultConfig())
	tunnel, _ := p2ptunnel.New(p2ptunnel.DefaultConfig())
	return &stack{f: &factory{s: &Session{logger: slog.New(slog.NewJSONHandler(logs, nil))}}, reliable: m, tunnel: tunnel}
}

func progressRecords(t *testing.T, logs *bytes.Buffer) []map[string]any {
	t.Helper()
	var records []map[string]any
	for _, line := range strings.Split(strings.TrimSpace(logs.String()), "\n") {
		if line == "" {
			continue
		}
		var record map[string]any
		if err := json.Unmarshal([]byte(line), &record); err != nil {
			t.Fatal(err)
		}
		if record["msg"] == "transport_progress" {
			records = append(records, record)
		}
	}
	return records
}

func TestTransportProgressIntervalCountersAndRedaction(t *testing.T) {
	var logs bytes.Buffer
	x := progressTestStack(&logs)
	secret := []byte("private-payload-never-log-this")
	x.recordTransportInput(layerEvent{r: &rdt.Event{Kind: rdt.Receive, Packet: rdt.Packet{Payload: secret}}})
	x.recordTransportInput(layerEvent{r: &rdt.Event{Kind: rdt.Read, Data: secret}})
	x.recordTransportAction(rdt.Action{Kind: rdt.Send, Data: secret})
	x.recordTransportAction(rdt.Action{Kind: rdt.Bytes, Data: secret[:7]})
	x.progress.transport = string(secret)
	x.initDiscardSummary(0)
	x.discardSummary(core.Instant(discardInterval) - 1)
	if logs.Len() != 0 {
		t.Fatal("snapshot logged before existing diagnostic deadline")
	}
	x.discardSummary(core.Instant(discardInterval))
	x.discardSummary(core.Instant(discardInterval))
	records := progressRecords(t, &logs)
	if len(records) != 1 {
		t.Fatalf("want one interval snapshot, got %d", len(records))
	}
	r := records[0]
	if r["rdt_rx_packets"] != float64(1) || r["rdt_rx_bytes"] != float64(rdt.HeaderSize+len(secret)) ||
		r["rdt_tx_packets"] != float64(1) || r["rdt_tx_bytes"] != float64(len(secret)) ||
		r["rdt_delivered_bytes"] != float64(7) || r["transport"] != "unselected" {
		t.Fatalf("incorrect bounded counters: %v", r)
	}
	allowed := strings.Fields("iotc_wire_rx_packets iotc_wire_rx_bytes iotc_wire_rx_large_packets iotc_wire_rx_max_bytes iotc_data_rx_packets iotc_data_rx_bytes iotc_data_rx_large_packets iotc_data_rx_max_bytes dtls_read_packets dtls_read_bytes dtls_read_large_packets dtls_read_max_bytes dtls_read_application_records dtls_read_epoch_high_records dtls_broken_records dtls_defragment_failures time level msg transport rdt_state tunnel_state dtls_replay_drops dtls_decrypt_failures rdt_ack_policy rdt_rx_packets rdt_rx_bytes rdt_tx_packets rdt_tx_bytes rdt_delivered_bytes rdt_pending_sends rdt_receive_gap rdt_gap_acknowledged rdt_gap_packets rdt_peer_version rdt_rx_data_packets rdt_rx_urgent_packets rdt_rx_data_retransmissions rdt_tx_ack2_packets rdt_tx_sack2_packets rdt_tx_data_ack_packets rdt_rx_queued_bytes rdt_rx_queued_packets rdt_tx_queued_bytes rdt_tx_queued_packets rdt_rto_ms tunnel_channels tunnel_rx_bytes tunnel_tx_bytes tunnel_parser_bytes actor_queued_events actor_queued_effects secure_queued_packets")
	for key := range r {
		found := false
		for _, permitted := range allowed {
			found = found || key == permitted
		}
		if !found {
			t.Fatalf("unexpected diagnostic field %q", key)
		}
	}
	if strings.Contains(logs.String(), string(secret)) {
		t.Fatal("private data escaped diagnostic projection")
	}
	x.discardSummary(core.Instant(2 * discardInterval))
	if len(progressRecords(t, &logs)) != 2 {
		t.Fatal("steady state did not produce the next diagnostic snapshot")
	}
}

func TestTransportProgressDistinguishesGapBacklogAndPendingSend(t *testing.T) {
	var logs bytes.Buffer
	x := progressTestStack(&logs)
	cfg := rdt.DefaultConfig()
	cfg.SendCapacity = 16
	x.reliable, _ = rdt.New(cfg)
	x.reliable.Step(rdt.Event{Kind: rdt.Start}, 0)
	x.reliable.Step(rdt.Event{Kind: rdt.Receive, Packet: rdt.Packet{Type: rdt.Heartbeat, Version: rdt.Version, ID: 2}}, 1)
	x.reliable.Step(rdt.Event{Kind: rdt.Receive, Packet: rdt.Packet{Type: rdt.HeartbeatACK, Version: rdt.Version, ID: 1}}, 2)
	x.reliable.Step(rdt.Event{Kind: rdt.Receive, Packet: rdt.Packet{Type: rdt.Data, Version: rdt.Version, ID: 1, Sequence: rdt.Sequence{Low: 1}, Payload: []byte("gap")}}, 3)
	x.tunnel.Step(p2ptunnel.Event{Kind: p2ptunnel.Start}, 0)
	x.tunnel.Step(p2ptunnel.Event{Kind: p2ptunnel.Stream, Data: []byte{1, 2, 3}}, 1)
	beforeRDT, beforeTunnel := x.reliable.Usage(), x.tunnel.Usage()
	x.transportProgressSummary()
	r := progressRecords(t, &logs)[0]
	if r["rdt_state"] != "established" || r["rdt_receive_gap"] != true || r["rdt_gap_acknowledged"] != false ||
		r["rdt_gap_packets"] != float64(1) || r["rdt_peer_version"] != float64(5) || r["rdt_rx_queued_packets"] != float64(1) ||
		r["rdt_rx_queued_bytes"] != float64(3) || r["rdt_pending_sends"].(float64) <= 0 || r["tunnel_parser_bytes"] != float64(3) {
		t.Fatalf("snapshot lost stall evidence: %v", r)
	}
	if x.reliable.Usage() != beforeRDT || x.tunnel.Usage() != beforeTunnel {
		t.Fatal("diagnostic observation changed protocol state")
	}
}

func TestTransportProgressCountsOnlyPacketMetadata(t *testing.T) {
	var logs bytes.Buffer
	x := progressTestStack(&logs)
	secret := []byte("private-payload-that-cannot-escape")
	for _, p := range []rdt.Packet{
		{Type: rdt.Data, Transmissions: 1, Payload: secret},
		{Type: rdt.Data, Transmissions: 2, Payload: secret},
		{Type: rdt.Urgent, Transmissions: 3, Payload: secret},
		{Type: rdt.Heartbeat, Transmissions: 9},
	} {
		x.recordTransportInput(layerEvent{r: &rdt.Event{Kind: rdt.Receive, Packet: p}})
	}
	for _, kind := range []rdt.Type{rdt.ACK2, rdt.SACK2, rdt.DataACK, rdt.HeartbeatACK} {
		packet := make([]byte, rdt.HeaderSize)
		packet[4] = byte(kind)
		packet = append(packet, secret...)
		before := append([]byte(nil), packet...)
		x.recordTransportAction(rdt.Action{Kind: rdt.Send, Data: packet})
		if !bytes.Equal(packet, before) {
			t.Fatal("metadata counter changed an outgoing packet")
		}
	}
	x.recordTransportAction(rdt.Action{Kind: rdt.Send, Data: []byte{0, 0, 0, 0, byte(rdt.ACK2)}})
	x.transportProgressSummary()
	r := progressRecords(t, &logs)[0]
	for key, want := range map[string]float64{"rdt_rx_data_packets": 2, "rdt_rx_urgent_packets": 1,
		"rdt_rx_data_retransmissions": 2, "rdt_tx_ack2_packets": 1, "rdt_tx_sack2_packets": 1, "rdt_tx_data_ack_packets": 1} {
		if r[key] != want {
			t.Fatalf("incorrect metadata count %s: %v", key, r[key])
		}
	}
	if strings.Contains(logs.String(), string(secret)) {
		t.Fatal("packet payload escaped metadata counters")
	}
}

func TestTransportProgressTransportLabelsAreFixed(t *testing.T) {
	var logs bytes.Buffer
	x := progressTestStack(&logs)
	a := iotc.Action{}
	a.Link.Transport = iotc.TCP
	x.pathChosen(a)
	x.transportProgressSummary()
	x.pathChosen(iotc.Action{})
	x.transportProgressSummary()
	r := progressRecords(t, &logs)
	if r[0]["transport"] != "tcp" || r[1]["transport"] != "udp" {
		t.Fatal("selected transport was not recorded")
	}
}

func TestTransportProgressSaturatesCounters(t *testing.T) {
	n := transportProgressLimit - 1
	addTransportProgress(&n, ^uint64(0))
	addTransportProgress(&n, 10)
	if n != transportProgressLimit {
		t.Fatal("diagnostic counter overflowed its fixed bound")
	}
	(&stack{}).transportProgressSummary()
	(&stack{reliable: &rdt.Machine{}}).transportProgressSummary()
}

type replayCountObservation uint64

func (r replayCountObservation) ReplayDrops() uint64 { return uint64(r) }

type decryptCountObservation uint64

func (d decryptCountObservation) DecryptFailures() uint64 { return uint64(d) }

func TestSecureDecryptFailureCounterIsOptionalAndBounded(t *testing.T) {
	for _, missing := range []any{nil, struct{}{}, "private-library-object", replayCountObservation(17)} {
		if secureDecryptFailures(missing) != 0 {
			t.Fatal("optional decrypt observer must default to zero")
		}
	}
	if secureDecryptFailures(decryptCountObservation(12)) != 12 || secureDecryptFailures(decryptCountObservation(^uint64(0))) != transportProgressLimit {
		t.Fatal("decrypt count was lost or escaped its bound")
	}
}

func TestSecureReplayCounterIsOptionalAndBounded(t *testing.T) {
	for _, missing := range []any{nil, struct{}{}, "private-library-object"} {
		if secureReplayDrops(missing) != 0 {
			t.Fatal("optional replay observer must default to zero")
		}
	}
	if secureReplayDrops(replayCountObservation(12)) != 12 || secureReplayDrops(replayCountObservation(^uint64(0))) != transportProgressLimit {
		t.Fatal("replay count was lost or escaped its bound")
	}
}

func TestTransportProgressReportsConfiguredACKPolicyWithoutChangingState(t *testing.T) {
	for _, single := range []bool{false, true} {
		var logs bytes.Buffer
		x := progressTestStack(&logs)
		cfg := rdt.DefaultConfig()
		cfg.SingleACK = single
		x.reliable, _ = rdt.New(cfg)
		before := x.reliable.Usage()
		x.transportProgressSummary()
		r := progressRecords(t, &logs)[0]
		want := "auto"
		if single {
			want = "single"
		}
		if r["rdt_ack_policy"] != want || r["dtls_replay_drops"] != float64(0) || r["dtls_decrypt_failures"] != float64(0) || x.reliable.Usage() != before {
			t.Fatalf("incorrect read-only policy metadata: %v", r)
		}
	}
}

type boundaryCountObservation struct {
	read    [6]uint64
	rejects [2]uint64
}

func (o boundaryCountObservation) ReadProgress() [6]uint64  { return o.read }
func (o boundaryCountObservation) DecodeRejects() [2]uint64 { return o.rejects }

func TestBoundaryObserversAreOptionalAndBounded(t *testing.T) {
	for _, missing := range []any{nil, struct{}{}, "private-object"} {
		if secureReadProgress(missing) != [6]uint64{} || secureDecodeRejects(missing) != [2]uint64{} {
			t.Fatal("optional boundary observer did not default to zero")
		}
	}
	read := [6]uint64{1, 1329, 1, 1329, 2, 1}
	rejects := [2]uint64{3, 4}
	observed := boundaryCountObservation{read, rejects}
	if secureReadProgress(observed) != read || secureDecodeRejects(observed) != rejects {
		t.Fatal("boundary metadata changed during observation")
	}
	for i := range observed.read {
		observed.read[i] = ^uint64(0)
	}
	for i := range observed.rejects {
		observed.rejects[i] = ^uint64(0)
	}
	for _, value := range secureReadProgress(observed) {
		if value != transportProgressLimit {
			t.Fatal("Pion read counter escaped its bound")
		}
	}
	for _, value := range secureDecodeRejects(observed) {
		if value != transportProgressLimit {
			t.Fatal("Pion rejection counter escaped its bound")
		}
	}
}

func TestTransportProgressSeparatesRawWireAndAdmittedDTLSWithoutLoggingPayload(t *testing.T) {
	var logs bytes.Buffer
	x := progressTestStack(&logs)
	secret := []byte("private-native-ciphertext-never-log")
	large := bytes.Repeat(secret, 42)
	x.recordTransportInput(layerEvent{i: &iotc.Event{Kind: iotc.Wire, Data: large}})
	x.recordTransportInput(layerEvent{i: &iotc.Event{Kind: iotc.Wire, Data: secret}})
	x.recordTransportInput(layerEvent{i: &iotc.Event{Kind: iotc.Tick, Data: large}})
	x.recordTransportIOTCAction(iotc.Action{Kind: iotc.Received, Data: secret})
	x.recordTransportIOTCAction(iotc.Action{Kind: iotc.Send, Data: large})
	x.transportProgressSummary()
	r := progressRecords(t, &logs)[0]
	if r["iotc_wire_rx_packets"] != float64(2) || r["iotc_wire_rx_bytes"] != float64(len(large)+len(secret)) ||
		r["iotc_wire_rx_large_packets"] != float64(1) || r["iotc_wire_rx_max_bytes"] != float64(len(large)) ||
		r["iotc_data_rx_packets"] != float64(1) || r["iotc_data_rx_bytes"] != float64(len(secret)) ||
		r["iotc_data_rx_large_packets"] != float64(0) || r["dtls_read_packets"] != float64(0) ||
		r["rdt_rx_packets"] != float64(0) {
		t.Fatalf("transport boundaries were conflated: %v", r)
	}
	x.recordTransportIOTCAction(iotc.Action{Kind: iotc.Received, Data: large})
	x.transportProgressSummary()
	r = progressRecords(t, &logs)[1]
	if r["iotc_data_rx_packets"] != float64(2) || r["iotc_data_rx_large_packets"] != float64(1) ||
		r["iotc_data_rx_max_bytes"] != float64(len(large)) || r["dtls_read_packets"] != float64(0) {
		t.Fatalf("admitted ciphertext boundary was lost: %v", r)
	}
	if strings.Contains(logs.String(), string(secret)) {
		t.Fatal("native payload escaped boundary observations")
	}
}
