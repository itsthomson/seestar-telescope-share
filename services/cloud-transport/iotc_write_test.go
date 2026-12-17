package iotcedge

import (
	"bytes"
	"errors"
	"io"
	"net"
	"testing"
	"time"
)

// net.Pipe uses in-memory synchronization, not a socket or telescope. An unread
// peer reproduces the original writer's indefinite wait without network access.
func TestCloudTransportTCPWriteDeadlineUnblocksStalledPeer(t *testing.T) {
	writer, peer := net.Pipe()
	defer writer.Close()
	defer peer.Close()
	done := make(chan error, 1)
	go func() { done <- writeTCPPacket(writer, []byte("synthetic datagram"), 20*time.Millisecond) }()
	select {
	case err := <-done:
		var timeout net.Error
		if !errors.As(err, &timeout) || !timeout.Timeout() {
			t.Fatalf("stalled write did not return a timeout: %v", err)
		}
	case <-time.After(time.Second):
		t.Fatal("stalled TCP write remained blocked")
	}
}

func TestCloudTransportTCPWritePartialTimeoutIsNotSuccess(t *testing.T) {
	writer, peer := net.Pipe()
	defer writer.Close()
	defer peer.Close()
	want := []byte("synthetic datagram with a partial delivery")
	read := make(chan []byte, 1)
	go func() {
		prefix := make([]byte, 7)
		_, err := io.ReadFull(peer, prefix)
		if err != nil {
			read <- nil
			return
		}
		read <- prefix
		// Leave the remaining bytes unread; closing the pipe is cleanup only.
	}()
	err := writeTCPPacket(writer, want, 20*time.Millisecond)
	var timeout net.Error
	if !errors.As(err, &timeout) || !timeout.Timeout() {
		t.Fatalf("partial write did not return a timeout: %v", err)
	}
	if got := <-read; !bytes.Equal(got, want[:7]) {
		t.Fatalf("partial write changed bytes: got %q", got)
	}
}

type packetConn struct {
	written      []byte
	writeLimit   int
	zeroProgress bool
	writeErr     error
	deadlineErr  error
	resetErr     error
	deadlines    []time.Time
	writes       int
}

func (c *packetConn) Write(b []byte) (int, error) {
	c.writes++
	if c.zeroProgress {
		return 0, nil
	}
	n := len(b)
	if c.writeLimit > 0 && n > c.writeLimit {
		n = c.writeLimit
	}
	c.written = append(c.written, b[:n]...)
	return n, c.writeErr
}
func (c *packetConn) SetWriteDeadline(at time.Time) error {
	c.deadlines = append(c.deadlines, at)
	if at.IsZero() {
		return c.resetErr
	}
	return c.deadlineErr
}
func (*packetConn) Read([]byte) (int, error)        { return 0, io.EOF }
func (*packetConn) Close() error                    { return nil }
func (*packetConn) LocalAddr() net.Addr             { return nil }
func (*packetConn) RemoteAddr() net.Addr            { return nil }
func (*packetConn) SetDeadline(time.Time) error     { return nil }
func (*packetConn) SetReadDeadline(time.Time) error { return nil }

func TestCloudTransportTCPWritePartialWritesShareOneDeadline(t *testing.T) {
	c := &packetConn{writeLimit: 3}
	want := []byte("synthetic bytes")
	start := time.Now()
	if err := writeTCPPacket(c, want, time.Second); err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(c.written, want) || c.writes < 2 {
		t.Fatal("partial writes did not preserve the complete datagram")
	}
	if len(c.deadlines) != 2 || !c.deadlines[1].IsZero() {
		t.Fatal("partial writes extended the deadline or failed to clear it")
	}
	if c.deadlines[0].Before(start.Add(time.Second)) || c.deadlines[0].After(time.Now().Add(time.Second)) {
		t.Fatal("write deadline was not bounded from the start")
	}
}

func TestCloudTransportTCPWriteZeroProgressFailsAndClearsDeadline(t *testing.T) {
	c := &packetConn{zeroProgress: true}
	if err := writeTCPPacket(c, []byte("synthetic"), time.Second); !errors.Is(err, io.ErrNoProgress) {
		t.Fatalf("zero progress did not fail: %v", err)
	}
	if c.writes != 1 || len(c.deadlines) != 2 || !c.deadlines[1].IsZero() {
		t.Fatal("zero progress was retried or retained a deadline")
	}
}

func TestCloudTransportTCPWriteDeadlineFailureNeverWrites(t *testing.T) {
	want := errors.New("synthetic deadline failure")
	c := &packetConn{deadlineErr: want}
	if err := writeTCPPacket(c, []byte("synthetic"), time.Second); !errors.Is(err, want) {
		t.Fatalf("deadline failure was lost: %v", err)
	}
	if c.writes != 0 {
		t.Fatal("packet was sent without a working deadline")
	}
}

func TestCloudTransportTCPWriteFailureIsNotRetried(t *testing.T) {
	want := errors.New("synthetic partial write failure")
	c := &packetConn{writeLimit: 3, writeErr: want}
	if err := writeTCPPacket(c, []byte("synthetic"), time.Second); !errors.Is(err, want) {
		t.Fatalf("partial write failure was lost: %v", err)
	}
	if c.writes != 1 || len(c.written) != 3 || len(c.deadlines) != 2 || !c.deadlines[1].IsZero() {
		t.Fatal("failed packet was retried or retained a deadline")
	}
}

func TestCloudTransportTCPWriteResetFailureIsNotSuccess(t *testing.T) {
	want := errors.New("synthetic deadline reset failure")
	c := &packetConn{resetErr: want}
	if err := writeTCPPacket(c, []byte("synthetic"), time.Second); !errors.Is(err, want) {
		t.Fatalf("deadline reset failure was reported as success: %v", err)
	}
}
