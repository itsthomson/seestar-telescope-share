package proxy

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net"
	"reflect"
	"sync"
	"sync/atomic"
	"testing"
	"testing/synctest"
	"time"

	"github.com/zmerlynn/seestar-wormhole/internal/cloud"
	"github.com/zmerlynn/seestar-wormhole/internal/cloud/cloudhttp"
	"github.com/zmerlynn/seestar-wormhole/internal/iotc"
	"github.com/zmerlynn/seestar-wormhole/internal/proxy/proxytest"
	"github.com/zmerlynn/seestar-wormhole/internal/session"
	"github.com/zmerlynn/seestar-wormhole/internal/session/sessionedge"
)

type splitTestOwner struct {
	closes atomic.Int32
	dials  atomic.Int32
	dial   func(context.Context, uint16) (net.Conn, error)
	close  func() error
}

func (o *splitTestOwner) DialPort(ctx context.Context, port uint16) (net.Conn, error) {
	o.dials.Add(1)
	if o.dial != nil {
		return o.dial(ctx, port)
	}
	return nil, session.ErrClosed
}
func (o *splitTestOwner) Close() error {
	o.closes.Add(1)
	if o.close != nil {
		return o.close()
	}
	return nil
}
func splitTestStack(t *testing.T, starter func(context.Context, cloud.Allocation) (mediaOwner, error)) (*stack, *Session) {
	t.Helper()
	ctx, cancel := context.WithCancel(context.Background())
	s := &Session{splitMedia: true}
	x := &stack{ctx: ctx, cancel: cancel, f: &factory{s: s, mediaStarter: starter}}
	t.Cleanup(func() { x.close() })
	return x, s
}

func TestSplitMediaPortProfileAndNoFallback(t *testing.T) {
	for _, port := range []uint16{80, 445, 4361, 4554, 4555, 4800, 4801, 4804} {
		if !mediaPort(port) {
			t.Fatalf("media port %d not isolated", port)
		}
	}
	for _, port := range []uint16{0, 4350, 4700, 32323, 65535} {
		if mediaPort(port) {
			t.Fatalf("control/unknown port %d moved", port)
		}
	}
	s := &Session{splitMedia: true}
	if _, err := s.DialPort(context.Background(), 4800); !errors.Is(err, session.ErrClosed) {
		t.Fatalf("missing media route: %v", err)
	}
	sentinel := errors.New("synthetic media admission failure")
	owner := &splitTestOwner{dial: func(context.Context, uint16) (net.Conn, error) { return nil, sentinel }}
	ctx, cancel := context.WithCancel(context.Background())
	r := &mediaRoute{context: ctx, cancel: cancel, owner: owner}
	s.media.Store(r)
	if _, err := s.DialPort(context.Background(), 4800); !errors.Is(err, sentinel) {
		t.Fatalf("media fallback: %v", err)
	}
	r.Close()
	if _, err := s.DialPort(context.Background(), 4800); !errors.Is(err, session.ErrClosed) {
		t.Fatalf("retired route reused: %v", err)
	}
	if owner.dials.Load() != 1 {
		t.Fatal("retired media admission touched transport")
	}
}

func TestBorrowedMediaAllocationHasNoCloudOwnership(t *testing.T) {
	parent, cancel := context.WithCancel(context.Background())
	a := cloud.Allocation{}
	f := &factory{borrowed: &a, borrowedParent: parent}
	borrower, ok := f.deviceAllocator().(borrowedMediaAllocator)
	if !ok {
		t.Fatal("secondary uses real cloud allocator")
	}
	lease, err := borrower.Allocate(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	got, ok := allocationForTunnel(lease)
	if !ok || !reflect.DeepEqual(got, a) {
		t.Fatal("allocation changed across session groups")
	}
	for i := 0; i < 2; i++ {
		if err := lease.Stop(context.Background()); err != nil {
			t.Fatal(err)
		}
	}
	if err := f.Close(); err != nil {
		t.Fatal(err)
	}
	if text := fmt.Sprintf("%+v", lease); text != "[borrowed media lease]" {
		t.Fatal("lease formatter exposes connection material")
	}
	canceled, stop := context.WithCancel(context.Background())
	stop()
	if _, err := borrower.Allocate(canceled); !errors.Is(err, context.Canceled) {
		t.Fatalf("canceled admission: %v", err)
	}
	cancel()
	if _, err := borrower.Allocate(context.Background()); !errors.Is(err, session.ErrClosed) {
		t.Fatalf("allocation outlived primary: %v", err)
	}
	if _, err := (borrowedMediaAllocator{}).Allocate(context.Background()); !errors.Is(err, session.ErrClosed) {
		t.Fatal("missing primary lifetime accepted")
	}
	if _, ok := (&factory{}).deviceAllocator().(*allocator); !ok {
		t.Fatal("default cloud ownership changed")
	}
}

func TestSplitMediaStartsOnceAndJoinsBeforePrimaryRelease(t *testing.T) {
	owner := &splitTestOwner{}
	var starts atomic.Int32
	x, s := splitTestStack(t, func(context.Context, cloud.Allocation) (mediaOwner, error) { starts.Add(1); return owner, nil })
	if err := x.startMedia(); err != nil {
		t.Fatal(err)
	}
	route := s.media.Load()
	if route == nil || route != x.media {
		t.Fatal("child not bound to its primary")
	}
	if err := x.startMedia(); err == nil || starts.Load() != 1 {
		t.Fatal("duplicate child session started")
	}
	var joins sync.WaitGroup
	for i := 0; i < 8; i++ {
		joins.Add(1)
		go func() {
			defer joins.Done()
			if err := x.close(); err != nil {
				t.Error(err)
			}
		}()
	}
	joins.Wait()
	if owner.closes.Load() != 1 || s.media.Load() != nil || route.context.Err() == nil {
		t.Fatal("primary teardown did not retire and join child exactly once")
	}
}

func TestSplitMediaCanceledConstructionCannotPublishOrLeak(t *testing.T) {
	entered, finish := make(chan struct{}), make(chan struct{})
	owner := &splitTestOwner{}
	x, s := splitTestStack(t, func(context.Context, cloud.Allocation) (mediaOwner, error) {
		close(entered)
		<-finish
		return owner, nil
	})
	result := make(chan error, 1)
	go func() { result <- x.startMedia() }()
	<-entered
	if err := x.close(); err != nil {
		t.Fatal(err)
	}
	close(finish)
	if err := <-result; err == nil {
		t.Fatal("canceled construction published media")
	}
	if s.media.Load() != nil || owner.closes.Load() != 1 {
		t.Fatal("late child leaked or replaced current route")
	}
}

func TestSplitMediaLateAdmissionClosesOldConnection(t *testing.T) {
	client, peer := net.Pipe()
	defer peer.Close()
	entered, finish := make(chan struct{}), make(chan struct{})
	owner := &splitTestOwner{
		dial:  func(context.Context, uint16) (net.Conn, error) { close(entered); <-finish; return client, nil },
		close: func() error { close(finish); return nil },
	}
	ctx, cancel := context.WithCancel(context.Background())
	route := &mediaRoute{context: ctx, cancel: cancel, owner: owner}
	result := make(chan error, 1)
	go func() {
		conn, err := route.DialPort(context.Background(), 4800)
		if conn != nil {
			conn.Close()
			result <- errors.New("late connection escaped")
			return
		}
		result <- err
	}()
	<-entered
	route.Close()
	if err := <-result; !errors.Is(err, session.ErrClosed) {
		t.Fatal(err)
	}
	peer.SetReadDeadline(time.Now().Add(time.Second))
	if _, err := peer.Read(make([]byte, 1)); !errors.Is(err, io.EOF) {
		t.Fatalf("late connection leaked: %v", err)
	}
}

func TestSplitMediaPreservesOtherGenerationAndCleanupFailure(t *testing.T) {
	sentinel := errors.New("synthetic joined cleanup failure")
	owner := &splitTestOwner{close: func() error { return sentinel }}
	x, s := splitTestStack(t, func(context.Context, cloud.Allocation) (mediaOwner, error) { return owner, nil })
	if err := x.startMedia(); err != nil {
		t.Fatal(err)
	}
	replacementCtx, cancel := context.WithCancel(context.Background())
	replacement := &mediaRoute{context: replacementCtx, cancel: cancel, owner: &splitTestOwner{}}
	defer replacement.Close()
	s.media.Store(replacement)
	if err := x.close(); !errors.Is(err, sentinel) {
		t.Fatalf("cleanup failure lost: %v", err)
	}
	if s.media.Load() != replacement {
		t.Fatal("old cleanup cleared another generation")
	}
	if owner.closes.Load() != 1 {
		t.Fatal("old child not joined")
	}
}

func TestSplitMediaRefusesOccupiedAndPartialStartup(t *testing.T) {
	owner := &splitTestOwner{}
	x, s := splitTestStack(t, func(context.Context, cloud.Allocation) (mediaOwner, error) {
		t.Fatal("occupied primary started another child")
		return nil, nil
	})
	ctx, cancel := context.WithCancel(context.Background())
	prior := &mediaRoute{context: ctx, cancel: cancel, owner: owner}
	defer prior.Close()
	s.media.Store(prior)
	if err := x.startMedia(); err == nil {
		t.Fatal("occupied media generation accepted")
	}
	s.media.Store(nil)
	partial := &splitTestOwner{}
	y, _ := splitTestStack(t, func(context.Context, cloud.Allocation) (mediaOwner, error) { return partial, session.ErrTransport })
	if err := y.startMedia(); !errors.Is(err, session.ErrTransport) {
		t.Fatal(err)
	}
	if partial.closes.Load() != 1 {
		t.Fatal("partial child leaked")
	}
	if _, err := startWithRNG(context.Background(), Config{SplitMedia: true, Idle: time.Second}, nil, nil); err == nil {
		t.Fatal("lazy primary can release allocation beneath media")
	}
}

// The lease classifier refuses arbitrary leases rather than accepting peer or
// caller supplied connection material through a structural interface.
type splitFakeLease struct{}

func (splitFakeLease) Stop(context.Context) error { return nil }
func TestSplitMediaLeaseClassifierIsClosed(t *testing.T) {
	var l sessionedge.Lease = splitFakeLease{}
	if _, ok := allocationForTunnel(l); ok {
		t.Fatal("foreign lease accepted")
	}
}

func TestComposedSplitMediaSharesOneAllocationAndJoinsBothActors(t *testing.T) {
	t.Setenv("SEESTAR_EMAIL", "fixture@example.invalid")
	t.Setenv("SEESTAR_PASSWORD", "fixture-password")
	synctest.Test(t, func(t *testing.T) {
		ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
		defer cancel()
		service := &simulatedCloud{}
		client, err := cloudhttp.NewFromEnvironment(cloudhttp.Config{Transport: service})
		if err != nil {
			t.Fatal(err)
		}
		defer client.Close()
		var wireCount atomic.Int32
		s, err := start(ctx, Config{SplitMedia: true}, func(s *Session) sessionedge.Factory {
			return &factory{s: s, cloud: client, device: proxytest.Device, verify: proxytest.Verify,
				wire: func(iotc.License) wireRunner {
					wireCount.Add(1)
					var trace []string
					return newSimulatedWire(t, &trace)
				}}
		})
		if err != nil {
			t.Fatal(err)
		}
		defer s.Close()
		control, err := s.DialPort(ctx, 4700)
		if err != nil {
			t.Fatalf("primary admission: %v", err)
		}
		defer control.Close()
		media, err := s.DialPort(ctx, 80)
		if err != nil {
			t.Fatalf("secondary admission: %v", err)
		}
		defer media.Close()
		child := media.(*stream).s
		if control.(*stream).s != s || child == s {
			t.Fatal("control and media share a transport actor")
		}
		if err := exchange(control.(*stream), 1, 0); err != nil {
			t.Fatalf("primary RPC: %v", err)
		}
		if err := exchange(media.(*stream), 2, 0); err != nil {
			t.Fatalf("secondary fixture exchange: %v", err)
		}
		if wireCount.Load() != 2 {
			t.Fatalf("native sessions = %d, want exactly two", wireCount.Load())
		}
		control.Close()
		media.Close()
		if err := s.Close(); err != nil {
			t.Fatalf("joined handback: %v", err)
		}
		if service.Logins.Load() != 1 || service.Allocs.Load() != 1 || service.Stops.Load() != 1 {
			t.Fatalf("cloud login/allocation/stop = %d/%d/%d", service.Logins.Load(), service.Allocs.Load(), service.Stops.Load())
		}
		if s.media.Load() != nil {
			t.Fatal("retired primary retains media route")
		}
		select {
		case <-child.Done():
		default:
			t.Fatal("cloud released before secondary actor joined")
		}
		synctest.Wait()
	})
}
