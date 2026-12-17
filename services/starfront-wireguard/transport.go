package main

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/netip"
	"strconv"
	"strings"
	"sync"
	"time"

	"golang.zx2c4.com/wireguard/conn"
	"golang.zx2c4.com/wireguard/device"
	"golang.zx2c4.com/wireguard/tun/netstack"
)

type mapping struct{ local, remote uint16 }

func approvedMappings(images bool) []mapping {
	ports := []mapping{{4700, 4700}, {8081, 80}, {4445, 445}, {32323, 32323}}
	if images {
		ports = append(ports, mapping{4800, 4800})
	}
	return ports
}

// statusEmitter accepts only local labels. Neither upstream errors nor the
// WireGuard UAPI response are ever passed to this logger.
type statusEmitter struct {
	mu sync.Mutex
	w  io.Writer
}

func (e *statusEmitter) emit(phase, reason string) {
	e.mu.Lock()
	defer e.mu.Unlock()
	record := map[string]string{"event": "wireguard_transport", "phase": phase}
	if reason != "" {
		record["reason"] = reason
	}
	_ = json.NewEncoder(e.w).Encode(record)
}

type tunnel struct {
	device *device.Device
	net    *netstack.Net
	target netip.Addr
}

func resolveEndpoint(ctx context.Context, endpoint string) (string, error) {
	host, port, err := net.SplitHostPort(endpoint)
	if err != nil {
		return "", fmt.Errorf("endpoint_unavailable")
	}
	if address, err := netip.ParseAddr(host); err == nil {
		return net.JoinHostPort(address.String(), port), nil
	}
	addresses, err := net.DefaultResolver.LookupNetIP(ctx, "ip", host)
	if err != nil || len(addresses) == 0 {
		return "", fmt.Errorf("endpoint_unavailable")
	}
	for _, address := range addresses {
		if address.Is4() && !address.IsUnspecified() && !address.IsMulticast() {
			return net.JoinHostPort(address.String(), port), nil
		}
	}
	for _, address := range addresses {
		if !address.IsUnspecified() && !address.IsMulticast() {
			return net.JoinHostPort(address.String(), port), nil
		}
	}
	return "", fmt.Errorf("endpoint_unavailable")
}

// UAPI deliberately contains just one peer and the one telescope host route.
// DNS, broad AllowedIPs, wg-quick hooks and a host networking stack are absent.
func uapi(c config, endpoint string) string {
	var b strings.Builder
	fmt.Fprintf(&b, "private_key=%s\nlisten_port=0\nreplace_peers=true\npublic_key=%s\nreplace_allowed_ips=true\nallowed_ip=%s/32\nendpoint=%s\npersistent_keepalive_interval=%d\n",
		c.PrivateKey, c.PublicKey, c.Target, endpoint, c.Keepalive)
	if c.PresharedKey != "" {
		fmt.Fprintf(&b, "preshared_key=%s\n", c.PresharedKey)
	}
	return b.String()
}

func newTunnel(ctx context.Context, c config) (*tunnel, error) {
	resolveCtx, cancel := context.WithTimeout(ctx, 8*time.Second)
	defer cancel()
	endpoint, err := resolveEndpoint(resolveCtx, c.Endpoint)
	if err != nil {
		return nil, err
	}
	tun, network, err := netstack.CreateNetTUN([]netip.Addr{c.LocalAddress}, nil, c.MTU)
	if err != nil {
		return nil, fmt.Errorf("transport_unavailable")
	}
	dev := device.NewDevice(tun, conn.NewDefaultBind(), device.NewLogger(device.LogLevelSilent, ""))
	if err = dev.IpcSet(uapi(c, endpoint)); err != nil {
		dev.Close()
		return nil, fmt.Errorf("transport_unavailable")
	}
	if err = dev.Up(); err != nil {
		dev.Close()
		return nil, fmt.Errorf("transport_unavailable")
	}
	return &tunnel{device: dev, net: network, target: c.Target}, nil
}

func (t *tunnel) Close() { t.device.Close() }

func approvedRemote(port uint16) bool {
	return port == 4700 || port == 80 || port == 445 || port == 32323 || port == 4800
}

func (t *tunnel) dial(ctx context.Context, port uint16) (net.Conn, error) {
	if !approvedRemote(port) {
		return nil, fmt.Errorf("destination_rejected")
	}
	return t.net.DialContextTCPAddrPort(ctx, netip.AddrPortFrom(t.target, port))
}

type forwarder struct {
	tunnel    *tunnel
	listeners []net.Listener
	mappings  []mapping
	mu        sync.Mutex
	clients   map[net.Conn]struct{}
	closing   bool
	workers   sync.WaitGroup
	capacity  chan struct{}
	failed    chan struct{}
}

func listenForwarder(t *tunnel, ports []mapping) (*forwarder, error) {
	f := &forwarder{tunnel: t, mappings: ports, clients: map[net.Conn]struct{}{}, capacity: make(chan struct{}, 32), failed: make(chan struct{}, 1)}
	for _, port := range ports {
		if !approvedRemote(port.remote) {
			f.Close()
			return nil, fmt.Errorf("destination_rejected")
		}
		listener, err := net.Listen("tcp4", net.JoinHostPort("127.0.0.1", strconv.Itoa(int(port.local))))
		if err != nil {
			f.Close()
			return nil, fmt.Errorf("listener_unavailable")
		}
		f.listeners = append(f.listeners, listener)
	}
	return f, nil
}

func (f *forwarder) add(c net.Conn) bool {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.closing {
		_ = c.Close()
		return false
	}
	f.clients[c] = struct{}{}
	return true
}

func (f *forwarder) remove(c net.Conn) {
	_ = c.Close()
	f.mu.Lock()
	delete(f.clients, c)
	f.mu.Unlock()
}

func (f *forwarder) start(ctx context.Context) {
	for i, listener := range f.listeners {
		port := f.mappings[i].remote
		f.workers.Add(1)
		go func() {
			defer f.workers.Done()
			for {
				client, err := listener.Accept()
				if err != nil {
					f.mu.Lock()
					closing := f.closing
					f.mu.Unlock()
					if !closing {
						select {
						case f.failed <- struct{}{}:
						default:
						}
					}
					return
				}
				select {
				case f.capacity <- struct{}{}:
				default:
					_ = client.Close()
					continue
				}
				if !f.add(client) {
					<-f.capacity
					return
				}
				f.workers.Add(1)
				go func() {
					defer f.workers.Done()
					defer func() { <-f.capacity }()
					defer f.remove(client)
					dialCtx, cancel := context.WithTimeout(ctx, 10*time.Second)
					remote, err := f.tunnel.dial(dialCtx, port)
					cancel()
					if err != nil {
						return
					}
					if !f.add(remote) {
						return
					}
					defer f.remove(remote)
					proxyTCP(client, remote)
				}()
			}
		}()
	}
}

func halfClose(c net.Conn) {
	if half, ok := c.(interface{ CloseWrite() error }); ok {
		_ = half.CloseWrite()
	} else {
		_ = c.Close()
	}
}

func proxyTCP(a, b net.Conn) {
	done := make(chan struct{})
	copyHalf := func(dst, src net.Conn) {
		if _, err := io.CopyBuffer(dst, src, make([]byte, 32<<10)); err != nil {
			_ = a.Close()
			_ = b.Close()
			return
		}
		halfClose(dst)
	}
	go func() { defer close(done); copyHalf(a, b) }()
	copyHalf(b, a)
	<-done
}

func (f *forwarder) Close() {
	f.mu.Lock()
	f.closing = true
	for _, listener := range f.listeners {
		_ = listener.Close()
	}
	for c := range f.clients {
		_ = c.Close()
	}
	f.mu.Unlock()
	f.workers.Wait()
}
