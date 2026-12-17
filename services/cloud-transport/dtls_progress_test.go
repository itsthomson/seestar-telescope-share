package edge

import (
	"bytes"
	"encoding/binary"
	"fmt"
	"sync"
	"sync/atomic"
	"testing"
	"testing/synctest"
	"time"
)

type privateReplayArgument struct{ evaluated *bool }

func (a privateReplayArgument) String() string {
	*a.evaluated = true
	panic("private replay argument must never be formatted")
}

func (a privateReplayArgument) Format(fmt.State, rune) {
	*a.evaluated = true
	panic("private replay argument must never be formatted")
}

func TestDTLSReplayCounterMatchesOnlyExactFormatWithoutInspectingArguments(t *testing.T) {
	p := &dtlsProgress{}
	logger := quietDTLSLogger{progress: p}
	evaluated := false
	private := privateReplayArgument{&evaluated}
	logger.Debugf(dtlsReplayRejectedFormat, private, private)
	for _, format := range []string{
		"private-native-error-payload", "discarded duplicated packet",
		dtlsReplayRejectedFormat + " private", "decrypt failed: %s", "",
	} {
		logger.Debugf(format, private, private)
	}
	logger.Debug(dtlsReplayRejectedFormat)
	logger.Tracef(dtlsReplayRejectedFormat, private, private)
	logger.Infof(dtlsReplayRejectedFormat, private, private)
	logger.Warnf(dtlsReplayRejectedFormat, private, private)
	logger.Errorf(dtlsReplayRejectedFormat, private, private)
	if evaluated || p.replayDrops.Load() != 1 {
		t.Fatalf("arguments evaluated=%t, fixed count=%d", evaluated, p.replayDrops.Load())
	}
}

func TestDTLSReplayLoggerFactoryKeepsConnectionCounterAndConnectionsStaySeparate(t *testing.T) {
	first, second := &dtlsProgress{}, &dtlsProgress{}
	quietDTLSLogger{progress: first}.NewLogger("private-library-scope").Debugf(dtlsReplayRejectedFormat, 1, 2)
	quietDTLSLogger{progress: second}.NewLogger("private-other-scope").Debugf(dtlsReplayRejectedFormat, 1, 2)
	quietDTLSLogger{progress: first}.NewLogger("other").Debugf(dtlsReplayRejectedFormat, 1, 3)
	if (&SecureDTLS{progress: first}).ReplayDrops() != 2 || (&SecureDTLS{progress: second}).ReplayDrops() != 1 {
		t.Fatal("logger factory detached or shared connection counters")
	}
	quietDTLSLogger{}.Debugf(dtlsReplayRejectedFormat, 1, 2)
	if (*SecureDTLS)(nil).ReplayDrops() != 0 || (&SecureDTLS{}).ReplayDrops() != 0 {
		t.Fatal("unconfigured connection counter must be zero")
	}
}

func TestDTLSReplayCounterConcurrentAndSaturating(t *testing.T) {
	p := &dtlsProgress{}
	logger := quietDTLSLogger{progress: p}
	var workers sync.WaitGroup
	for range 8 {
		workers.Add(1)
		go func() {
			defer workers.Done()
			for range 1000 {
				logger.Debugf(dtlsReplayRejectedFormat, 1, 2)
				_ = (&SecureDTLS{progress: p}).ReplayDrops()
			}
		}()
	}
	workers.Wait()
	if p.replayDrops.Load() != 8000 {
		t.Fatal("concurrent replay drops were lost")
	}
	p.replayDrops.Store(dtlsReplayCounterLimit - 1)
	for range 8 {
		workers.Add(1)
		go func() { defer workers.Done(); logger.Debugf(dtlsReplayRejectedFormat, 1, 2) }()
	}
	workers.Wait()
	if p.replayDrops.Load() != dtlsReplayCounterLimit {
		t.Fatal("replay counter overflowed its fixed bound")
	}
}

func TestDTLSDecryptCounterMatchesOnlyExactPinnedFormatWithoutInspectingArguments(t *testing.T) {
	p := &dtlsProgress{}
	logger := quietDTLSLogger{progress: p}
	evaluated := false
	private := privateReplayArgument{&evaluated}
	logger.Debugf(dtlsDecryptFailedFormat, private, private)
	for _, format := range []string{
		"private-native-error-payload", "decrypt failed: %s", "%s: decrypt failed",
		dtlsDecryptFailedFormat + " private", "",
	} {
		logger.Debugf(format, private, private)
	}
	logger.Debug(dtlsDecryptFailedFormat)
	logger.Tracef(dtlsDecryptFailedFormat, private, private)
	logger.Infof(dtlsDecryptFailedFormat, private, private)
	logger.Warnf(dtlsDecryptFailedFormat, private, private)
	logger.Errorf(dtlsDecryptFailedFormat, private, private)
	if evaluated || p.decryptFailures.Load() != 1 || p.replayDrops.Load() != 0 {
		t.Fatalf("arguments evaluated=%t, decrypt=%d replay=%d", evaluated, p.decryptFailures.Load(), p.replayDrops.Load())
	}
}

func TestDTLSDecryptLoggerFactoryKeepsConnectionCountsSeparate(t *testing.T) {
	first, second := &dtlsProgress{}, &dtlsProgress{}
	quietDTLSLogger{progress: first}.NewLogger("private-library-scope").Debugf(dtlsDecryptFailedFormat, "private-client", "private-error")
	quietDTLSLogger{progress: second}.NewLogger("private-other-scope").Debugf(dtlsDecryptFailedFormat, "private-client", "private-error")
	quietDTLSLogger{progress: first}.NewLogger("other").Debugf(dtlsDecryptFailedFormat, "private-client", "private-error")
	if (&SecureDTLS{progress: first}).DecryptFailures() != 2 || (&SecureDTLS{progress: second}).DecryptFailures() != 1 {
		t.Fatal("logger factory detached or shared connection counters")
	}
	quietDTLSLogger{}.Debugf(dtlsDecryptFailedFormat, "client", "private-error")
	if (*SecureDTLS)(nil).DecryptFailures() != 0 || (&SecureDTLS{}).DecryptFailures() != 0 || first.replayDrops.Load() != 0 {
		t.Fatal("decrypt observer changed replay counts or unconfigured observation")
	}
}

func TestDTLSDecryptCounterConcurrentAndSaturating(t *testing.T) {
	p := &dtlsProgress{}
	logger := quietDTLSLogger{progress: p}
	var workers sync.WaitGroup
	for range 8 {
		workers.Add(1)
		go func() {
			defer workers.Done()
			for range 1000 {
				logger.Debugf(dtlsDecryptFailedFormat, "client", "private-error")
				_ = (&SecureDTLS{progress: p}).DecryptFailures()
			}
		}()
	}
	workers.Wait()
	if p.decryptFailures.Load() != 8000 || p.replayDrops.Load() != 0 {
		t.Fatal("concurrent decrypt failures were lost or changed replay state")
	}
	p.decryptFailures.Store(dtlsReplayCounterLimit - 1)
	for range 8 {
		workers.Add(1)
		go func() { defer workers.Done(); logger.Debugf(dtlsDecryptFailedFormat, "client", "private-error") }()
	}
	workers.Wait()
	if p.decryptFailures.Load() != dtlsReplayCounterLimit {
		t.Fatal("decrypt counter overflowed its fixed bound")
	}
}

func TestDTLSDecryptCounterObservesRealTamperedFullSizeRecord(t *testing.T) {
	for _, fallback := range []bool{false, true} {
		synctest.Test(t, func(t *testing.T) {
			var corrupt atomic.Bool
			client, server, _ := pairedDTLS(t, 1388, false, fallback, false, &corrupt)
			corrupt.Store(true)
			// Tamper one real encrypted server-to-client application record.
			// Both suites must reject it, retain the established session, and
			// deliver only the next authenticated payload.
			if _, err := server.Write(bytes.Repeat([]byte{0x5a}, 1300)); err != nil {
				t.Fatal(err)
			}
			want := []byte("authenticated-synthetic-payload")
			if _, err := server.Write(want); err != nil {
				t.Fatal(err)
			}
			client.conn.SetReadDeadline(time.Now().Add(time.Second))
			buffer := make([]byte, 1300)
			n, err := client.Read(buffer)
			if err != nil || !bytes.Equal(buffer[:n], want) {
				t.Fatal("tampered record was delivered or poisoned the authenticated connection")
			}
			if client.DecryptFailures() != 1 || client.ReplayDrops() != 0 {
				t.Fatalf("decrypt=%d replay=%d", client.DecryptFailures(), client.ReplayDrops())
			}
		})
	}
}

func metadataTestRecord(epoch uint16, size int) []byte {
	data := bytes.Repeat([]byte{0x5a}, size)
	data[0], data[1], data[2] = 23, 0xfe, 0xfd
	binary.BigEndian.PutUint16(data[3:5], epoch)
	binary.BigEndian.PutUint16(data[11:13], uint16(size-13))
	return data
}

func TestDTLSReadBoundaryCountsOnlySizesAndEpochCategories(t *testing.T) {
	p := &dtlsProgress{}
	small := metadataTestRecord(1, 49)
	large := append(metadataTestRecord(2, 1300), small...)
	p.recordCiphertextRead(small)
	p.recordCiphertextRead(large)
	got := (&SecureDTLS{progress: p}).ReadProgress()
	want := [6]uint64{2, uint64(len(small) + len(large)), 1, uint64(len(large)), 3, 1}
	if got != want {
		t.Fatalf("boundary counts=%v want=%v", got, want)
	}
	// A truncated/oversize declaration cannot cause an out-of-range metadata
	// read or invent a complete record. No packet is repaired or accepted here.
	bad := metadataTestRecord(2, 13)
	binary.BigEndian.PutUint16(bad[11:13], 65535)
	p.recordCiphertextRead(bad)
	p.recordCiphertextRead([]byte{23})
	got = (&SecureDTLS{progress: p}).ReadProgress()
	if got[0] != 4 || got[4] != 3 || got[5] != 1 {
		t.Fatal("metadata classifier read outside a complete record")
	}
	if (*SecureDTLS)(nil).ReadProgress() != [6]uint64{} || (&SecureDTLS{}).ReadProgress() != [6]uint64{} {
		t.Fatal("missing Pion reader observation must be zero")
	}
}

func TestDTLSReadBoundaryConcurrentAndSaturating(t *testing.T) {
	p := &dtlsProgress{}
	data := metadataTestRecord(2, 1329)
	var workers sync.WaitGroup
	for range 8 {
		workers.Add(1)
		go func() {
			defer workers.Done()
			for range 1000 {
				p.recordCiphertextRead(data)
				_ = (&SecureDTLS{progress: p}).ReadProgress()
			}
		}()
	}
	workers.Wait()
	if got := (&SecureDTLS{progress: p}).ReadProgress(); got != [6]uint64{8000, 8000 * 1329, 8000, 1329, 8000, 8000} {
		t.Fatalf("lost concurrent boundary counts: %v", got)
	}
	for _, counter := range []*atomic.Uint64{&p.readPackets, &p.readBytes, &p.readLarge, &p.readMax, &p.readApplication, &p.readEpochHigh} {
		counter.Store(dtlsReplayCounterLimit)
	}
	p.recordCiphertextRead(data)
	for _, value := range (&SecureDTLS{progress: p}).ReadProgress() {
		if value != dtlsReplayCounterLimit {
			t.Fatal("boundary counter overflowed or lost its saturation")
		}
	}
}

func TestDTLSDecodeRejectionSitesRemainFixedAndArgumentFree(t *testing.T) {
	p := &dtlsProgress{}
	logger := quietDTLSLogger{progress: p}
	evaluated := false
	private := privateReplayArgument{&evaluated}
	for _, format := range []string{dtlsBrokenPacketFormat, dtlsDefragmentFailedFormat} {
		logger.Debugf(format, private)
		logger.Debugf(format+" private", private)
		logger.Infof(format, private)
		logger.Warnf(format, private)
	}
	if got := (&SecureDTLS{progress: p}).DecodeRejects(); got != [2]uint64{1, 1} || evaluated {
		t.Fatalf("decode counts=%v arguments evaluated=%t", got, evaluated)
	}
	if p.replayDrops.Load() != 0 || p.decryptFailures.Load() != 0 {
		t.Fatal("decode counter changed another rejection category")
	}
	if (*SecureDTLS)(nil).DecodeRejects() != [2]uint64{} || (&SecureDTLS{}).DecodeRejects() != [2]uint64{} {
		t.Fatal("missing decoder observer must be zero")
	}
}

func TestDTLSHighEpochIsObservedBeforePionDiscardsWithoutDecrypt(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		client, server, _ := pairedDTLS(t, 1388, false, false, false)
		before := client.ReadProgress()
		// Valid opaque envelope, unsupported epoch. Pion must discard it at
		// its existing pre-decrypt guard, without relaxing any epoch checks.
		if err := client.packets.Deliver(1, metadataTestRecord(2, 1329)); err != nil {
			t.Fatal(err)
		}
		want := []byte("authenticated-after-discard")
		if _, err := server.Write(want); err != nil {
			t.Fatal(err)
		}
		client.conn.SetReadDeadline(time.Now().Add(time.Second))
		buffer := make([]byte, 1300)
		n, err := client.Read(buffer)
		if err != nil || !bytes.Equal(buffer[:n], want) {
			t.Fatal("high epoch was delivered or poisoned the established session")
		}
		after := client.ReadProgress()
		if after[5]-before[5] != 1 || after[2]-before[2] != 1 || after[3] < 1329 || client.DecryptFailures() != 0 || client.ReplayDrops() != 0 {
			t.Fatalf("before=%v after=%v decrypt=%d replay=%d", before, after, client.DecryptFailures(), client.ReplayDrops())
		}
	})
}
