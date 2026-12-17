package proxy

import (
	"context"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net"
	"sync"

	"github.com/zmerlynn/seestar-wormhole/internal/cloud"
	"github.com/zmerlynn/seestar-wormhole/internal/session"
	"github.com/zmerlynn/seestar-wormhole/internal/session/sessionedge"
)

// The app profile puts bulk media on a second IOTC/RDT session sharing the
// primary's single cloud allocation. Native control and optional Alpaca remain
// on the primary. No listener or device command is added by this routing.
func mediaPort(port uint16) bool {
	switch port {
	case 80, 445, 4361, 4554, 4555, 4800, 4801, 4804:
		return true
	}
	return false
}

type mediaOwner interface {
	DialPort(context.Context, uint16) (net.Conn, error)
	Close() error
}

type mediaRoute struct {
	context context.Context
	cancel  context.CancelFunc
	owner   mediaOwner
	once    sync.Once
	err     error
}

func (r *mediaRoute) DialPort(ctx context.Context, port uint16) (net.Conn, error) {
	if err := r.context.Err(); err != nil {
		return nil, session.ErrClosed
	}
	conn, err := r.owner.DialPort(ctx, port)
	// A late successful admission cannot escape an old allocation's lifetime.
	if r.context.Err() != nil {
		if conn != nil {
			conn.Close()
		}
		return nil, session.ErrClosed
	}
	return conn, err
}

func (r *mediaRoute) Close() error {
	r.cancel()
	r.once.Do(func() { r.err = r.owner.Close() })
	return r.err
}

// This is a read-only copy of connection material, never an allocation owner.
// Only the primary factory owns the account client and cloud stop obligation.
type borrowedMediaLease struct{ allocation cloud.Allocation }

func (l borrowedMediaLease) Stop(context.Context) error  { return nil }
func (borrowedMediaLease) LogValue() slog.Value          { return slog.StringValue("[borrowed media lease]") }
func (borrowedMediaLease) Format(s fmt.State, verb rune) { io.WriteString(s, "[borrowed media lease]") }

type borrowedMediaAllocator struct {
	parent     context.Context
	allocation cloud.Allocation
}

func (a borrowedMediaAllocator) Allocate(ctx context.Context) (sessionedge.Lease, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if a.parent == nil || a.parent.Err() != nil {
		return nil, session.ErrClosed
	}
	return borrowedMediaLease{a.allocation}, nil
}

func (f *factory) deviceAllocator() sessionedge.Allocator {
	if f.borrowed != nil {
		return borrowedMediaAllocator{parent: f.borrowedParent, allocation: *f.borrowed}
	}
	return &allocator{f.cloud, f.device}
}

func allocationForTunnel(l sessionedge.Lease) (cloud.Allocation, bool) {
	switch lease := l.(type) {
	case cloudLease:
		return lease.Allocation(), true
	case borrowedMediaLease:
		return lease.allocation, true
	}
	return cloud.Allocation{}, false
}

func (x *stack) startMedia() error {
	x.mediaMu.Lock()
	if x.mediaStarted || x.ctx == nil || x.ctx.Err() != nil || x.f.s.media.Load() != nil {
		x.mediaMu.Unlock()
		return sessionedge.ErrAdapter
	}
	x.mediaStarted = true
	x.mediaMu.Unlock()
	ctx, cancel := context.WithCancel(x.ctx)
	starter := x.f.mediaStarter
	if starter == nil {
		starter = x.newMediaOwner
	}
	owner, err := starter(ctx, x.allocation)
	if err != nil || owner == nil {
		cancel()
		if owner != nil {
			err = errors.Join(err, owner.Close())
		}
		if err == nil {
			err = sessionedge.ErrAdapter
		}
		return err
	}
	route := &mediaRoute{context: ctx, cancel: cancel, owner: owner}
	x.mediaMu.Lock()
	if ctx.Err() != nil || !x.f.s.media.CompareAndSwap(nil, route) {
		x.mediaMu.Unlock()
		return errors.Join(session.ErrClosed, route.Close())
	}
	x.media = route
	x.mediaMu.Unlock()
	if x.f.s.logger != nil {
		x.f.s.logger.Info("media_session_started")
	}
	return nil
}

func (x *stack) newMediaOwner(ctx context.Context, allocation cloud.Allocation) (mediaOwner, error) {
	parent := x.f.s
	logger := parent.logger
	if logger != nil {
		logger = logger.With("transport_group", "media")
	}
	// Eager lifetime is required: only the primary may release the allocation.
	// The child has its own bounded actor, DTLS/RDT queues and stream clients.
	return start(ctx, Config{Idle: 0, Logger: logger}, func(s *Session) sessionedge.Factory {
		s.deviceDetail, s.telescope = parent.deviceDetail, parent.telescope
		return &factory{s: s, borrowed: &allocation, borrowedParent: ctx,
			device: x.f.device, verify: x.f.verify, wire: x.f.wire}
	})
}

func (x *stack) closeMedia() error {
	x.mediaMu.Lock()
	route := x.media
	x.media = nil
	if route != nil {
		x.f.s.media.CompareAndSwap(route, nil)
	}
	x.mediaMu.Unlock()
	if route == nil {
		return nil
	}
	err := route.Close()
	if x.f.s.logger != nil {
		x.f.s.logger.Info("media_session_closed")
	}
	return err
}
