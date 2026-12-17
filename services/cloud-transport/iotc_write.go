package iotcedge

import (
	"io"
	"net"
	"time"
)

// tcpWriteTimeout bounds one complete IOTC datagram, including partial writes.
// A timed-out datagram has an unknown remote outcome. The caller retires the
// connection; it must not retry the packet or report a successful completion.
const tcpWriteTimeout = 5 * time.Second

func writeTCPPacket(c net.Conn, packet []byte, timeout time.Duration) (result error) {
	if err := c.SetWriteDeadline(time.Now().Add(timeout)); err != nil {
		return err
	}
	defer func() {
		if err := c.SetWriteDeadline(time.Time{}); result == nil {
			result = err
		}
	}()
	for len(packet) > 0 {
		n, err := c.Write(packet)
		if n < 0 || n > len(packet) {
			return io.ErrShortWrite
		}
		packet = packet[n:]
		if err != nil {
			return err
		}
		if n == 0 {
			return io.ErrNoProgress
		}
	}
	return nil
}
