package proxy

import (
	"github.com/zmerlynn/seestar-wormhole/internal/edge"
	"github.com/zmerlynn/seestar-wormhole/internal/session"
)

const (
	dtlsReceivePackets     = 8192
	dtlsReceiveBudgetBytes = 16 << 20
	dtlsReceiveBudgetCount = 16384
)

// Ciphertext ingress must retain a full native receive burst before the Pion
// reader runs. A 32-packet queue introduces local loss ahead of RDT's larger
// receive window, even when the relay TCP stream is intact. This remains finite
// and leaves record authentication, replay protection and ordered delivery alone.
func runtimeDTLSPackets(mtu int) (*edge.DTLSPackets, error) {
	return edge.NewDTLSPacketsWithReceiveCapacity(mtu, dtlsReceivePackets)
}

// Include the enlarged ciphertext queue, fixed metadata and edge reservations.
// Storage is allocated only as datagrams arrive; the aggregate cap stays finite.
func reserveDTLSReceiveBurst(c *session.Config) {
	c.Budgets.Layers[session.DTLS] = session.Limit{Bytes: dtlsReceiveBudgetBytes, Count: dtlsReceiveBudgetCount}
	c.Budgets.Total.Bytes = 192 << 20
	c.Budgets.Total.Count = 65536
}
