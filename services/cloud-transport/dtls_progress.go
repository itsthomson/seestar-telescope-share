package edge

import (
	"encoding/binary"
	"sync/atomic"
)

// This is an observation of Pion's exact fixed replay-rejection log site.
// Duplicate and too-old records use the same site; do not infer which from it.
// Arguments are never formatted, retained or logged.
const dtlsReplayRejectedFormat = "discarded duplicated packet (epoch: %d, seq: %d)"

// Pinned Pion conn.go calls this only after cipherSuite.Decrypt fails. It may
// include malformed ciphertext or authentication failure; never log its error.
const dtlsDecryptFailedFormat = "%s: decrypt failed: %s"
const dtlsBrokenPacketFormat = "discarded broken packet: %v"
const dtlsDefragmentFailedFormat = "defragment failed: %s"
const dtlsReplayCounterLimit uint64 = 1_000_000_000_000

type dtlsProgress struct {
	replayDrops     atomic.Uint64
	decryptFailures atomic.Uint64
	brokenRecords   atomic.Uint64
	defragmentFails atomic.Uint64
	readPackets     atomic.Uint64
	readBytes       atomic.Uint64
	readLarge       atomic.Uint64
	readMax         atomic.Uint64
	readApplication atomic.Uint64
	readEpochHigh   atomic.Uint64
}

func (p *dtlsProgress) recordReplayDrop(format string) {
	if p == nil || format != dtlsReplayRejectedFormat {
		return
	}
	incrementDTLSProgress(&p.replayDrops)
}

func (p *dtlsProgress) recordDecryptFailure(format string) {
	if p == nil || format != dtlsDecryptFailedFormat {
		return
	}
	incrementDTLSProgress(&p.decryptFailures)
}

func incrementDTLSProgress(counter *atomic.Uint64) {
	addDTLSProgress(counter, 1)
}

func addDTLSProgress(counter *atomic.Uint64, count uint64) {
	for {
		previous := counter.Load()
		if previous >= dtlsReplayCounterLimit {
			return
		}
		if counter.CompareAndSwap(previous, previous+min(count, dtlsReplayCounterLimit-previous)) {
			return
		}
	}
}

func (p *dtlsProgress) recordDecodeReject(format string) {
	if p == nil {
		return
	}
	switch format {
	case dtlsBrokenPacketFormat:
		incrementDTLSProgress(&p.brokenRecords)
	case dtlsDefragmentFailedFormat:
		incrementDTLSProgress(&p.defragmentFails)
	}
}

// Observe only successful packet reads into Pion. Epoch categories and content
// type counts describe unauthenticated headers, never a verified peer state.
// No record sequence, identifier, payload or raw header is copied or exposed.
func (p *dtlsProgress) recordCiphertextRead(data []byte) {
	if p == nil {
		return
	}
	incrementDTLSProgress(&p.readPackets)
	addDTLSProgress(&p.readBytes, uint64(len(data)))
	if len(data) > 1200 {
		incrementDTLSProgress(&p.readLarge)
	}
	size := min(uint64(len(data)), dtlsReplayCounterLimit)
	for previous := p.readMax.Load(); previous < size; previous = p.readMax.Load() {
		if p.readMax.CompareAndSwap(previous, size) {
			break
		}
	}
	for offset := 0; len(data)-offset >= 13; {
		n := 13 + int(binary.BigEndian.Uint16(data[offset+11:offset+13]))
		if n > len(data)-offset {
			break
		}
		if data[offset] == 23 {
			incrementDTLSProgress(&p.readApplication)
		}
		if binary.BigEndian.Uint16(data[offset+3:offset+5]) > 1 {
			incrementDTLSProgress(&p.readEpochHigh)
		}
		offset += n
	}
}

// ReplayDrops exposes one bounded per-connection count, never record metadata.
func (s *SecureDTLS) ReplayDrops() uint64 {
	if s == nil || s.progress == nil {
		return 0
	}
	return min(s.progress.replayDrops.Load(), dtlsReplayCounterLimit)
}

// DecryptFailures exposes only a bounded per-connection cipher rejection count.
func (s *SecureDTLS) DecryptFailures() uint64 {
	if s == nil || s.progress == nil {
		return 0
	}
	return min(s.progress.decryptFailures.Load(), dtlsReplayCounterLimit)
}

// ReadProgress returns packet, byte, large (>1200), maximum-byte,
// application-record and high-epoch-record counts at Pion's input boundary.
func (s *SecureDTLS) ReadProgress() [6]uint64 {
	if s == nil || s.progress == nil {
		return [6]uint64{}
	}
	p := s.progress
	return [6]uint64{p.readPackets.Load(), p.readBytes.Load(), p.readLarge.Load(),
		p.readMax.Load(), p.readApplication.Load(), p.readEpochHigh.Load()}
}

// DecodeRejects reports only the two exact pinned Pion rejection log sites.
func (s *SecureDTLS) DecodeRejects() [2]uint64 {
	if s == nil || s.progress == nil {
		return [2]uint64{}
	}
	return [2]uint64{s.progress.brokenRecords.Load(), s.progress.defragmentFails.Load()}
}
