package server

import (
	"context"
	"errors"
	"io"
	"log/slog"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"sync/atomic"
	"testing"
	"time"

	"github.com/coder/websocket"

	"github.com/davidliyutong/browsed/nb-ingress/internal/config"
)

type fakeOverlay struct {
	startErr    error
	listenErr   error
	stopErr     error
	listener    net.Listener
	startCalls  atomic.Int32
	listenCalls atomic.Int32
	stopCalls   atomic.Int32
	listenAddr  atomic.Value
	readyCh     chan struct{}
}

func (f *fakeOverlay) Start(ctx context.Context) error {
	f.startCalls.Add(1)
	return f.startErr
}

func (f *fakeOverlay) ListenTCP(address string) (net.Listener, error) {
	f.listenCalls.Add(1)
	f.listenAddr.Store(address)
	if f.listenErr != nil {
		return nil, f.listenErr
	}
	if f.readyCh != nil {
		close(f.readyCh)
	}
	return f.listener, nil
}

func (f *fakeOverlay) Stop(ctx context.Context) error {
	f.stopCalls.Add(1)
	return f.stopErr
}

func discardLogger() *slog.Logger {
	return slog.New(slog.NewTextHandler(io.Discard, nil))
}

func shortTempSocketPath(t *testing.T) string {
	t.Helper()
	dir, err := os.MkdirTemp("", "nbs-*")
	if err != nil {
		t.Fatalf("create temp dir: %v", err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(dir) })
	return filepath.Join(dir, "console.sock")
}

func makeTestConfig(t *testing.T, upstreamRaw string) config.Config {
	t.Helper()
	upstream, err := config.ParseUpstream(upstreamRaw)
	if err != nil {
		t.Fatalf("ParseUpstream: %v", err)
	}
	dir := t.TempDir()
	return config.Config{
		SetupKey:        "test-key",
		Hostname:        "browsed-console",
		StateDir:        dir,
		ConfigPath:      filepath.Join(dir, "config.json"),
		StatePath:       filepath.Join(dir, "state.json"),
		ListenAddr:      ":80",
		Upstream:        upstream,
		LogLevel:        "info",
		StartTimeout:    5 * time.Second,
		ShutdownTimeout: 5 * time.Second,
	}
}

func TestRunFailClosedErrors(t *testing.T) {
	cfg := makeTestConfig(t, "unix:///tmp/unused.sock")

	t.Run("nil overlay fails closed", func(t *testing.T) {
		err := Run(context.Background(), cfg, nil, discardLogger())
		if err == nil {
			t.Fatal("expected error when overlay is nil")
		}
	})

	t.Run("overlay Start error fails closed without calling ListenTCP", func(t *testing.T) {
		ov := &fakeOverlay{startErr: errors.New("management unreachable")}
		err := Run(context.Background(), cfg, ov, discardLogger())
		if err == nil {
			t.Fatal("expected error when overlay.Start fails")
		}
		if ov.startCalls.Load() != 1 {
			t.Errorf("startCalls = %d, want 1", ov.startCalls.Load())
		}
		if ov.listenCalls.Load() != 0 {
			t.Errorf("listenCalls = %d, want 0 (must not bind after Start failure)", ov.listenCalls.Load())
		}
	})

	t.Run("overlay ListenTCP error fails closed and stops overlay", func(t *testing.T) {
		ov := &fakeOverlay{listenErr: errors.New("overlay port bind failed")}
		err := Run(context.Background(), cfg, ov, discardLogger())
		if err == nil {
			t.Fatal("expected error when overlay.ListenTCP fails")
		}
		if ov.startCalls.Load() != 1 {
			t.Errorf("startCalls = %d, want 1", ov.startCalls.Load())
		}
		if ov.listenCalls.Load() != 1 {
			t.Errorf("listenCalls = %d, want 1", ov.listenCalls.Load())
		}
		if ov.stopCalls.Load() != 1 {
			t.Errorf("stopCalls = %d, want 1 (must stop overlay on ListenTCP error)", ov.stopCalls.Load())
		}
	})
}

func TestRunGracefulShutdownDrainsHTTPAndClosesWebSocketAndStopsOverlay(t *testing.T) {
	// Start a real UDS upstream with a slow HTTP endpoint and a long-lived WebSocket endpoint.
	sockPath := shortTempSocketPath(t)
	udsLn, err := net.Listen("unix", sockPath)
	if err != nil {
		t.Fatalf("listen unix: %v", err)
	}

	slowStarted := make(chan struct{})
	releaseSlow := make(chan struct{})
	wsConnected := make(chan struct{})

	mux := http.NewServeMux()
	mux.HandleFunc("/api/slow", func(w http.ResponseWriter, r *http.Request) {
		close(slowStarted)
		<-releaseSlow
		w.WriteHeader(http.StatusOK)
		_, _ = io.WriteString(w, "drained-ok")
	})
	mux.HandleFunc("/api/browsers/b1/ws/control", func(w http.ResponseWriter, r *http.Request) {
		c, err := websocket.Accept(w, r, &websocket.AcceptOptions{InsecureSkipVerify: true})
		if err != nil {
			return
		}
		defer c.CloseNow()
		close(wsConnected)
		// Block reading until connection is closed by shutdown.
		_, _, _ = c.Read(r.Context())
	})

	upstreamSrv := &http.Server{Handler: mux}
	go func() {
		_ = upstreamSrv.Serve(udsLn)
	}()
	t.Cleanup(func() {
		ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer cancel()
		_ = upstreamSrv.Shutdown(ctx)
		_ = udsLn.Close()
	})

	// Inject a local loopback listener through fakeOverlay to simulate NetBird ListenTCP.
	overlayLn, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("listen test overlay: %v", err)
	}
	overlayAddr := overlayLn.Addr().String()

	ov := &fakeOverlay{
		listener: overlayLn,
		readyCh:  make(chan struct{}),
	}

	cfg := makeTestConfig(t, "unix://"+sockPath)
	cfg.ListenAddr = ":80"
	cfg.ShutdownTimeout = 5 * time.Second

	runCtx, cancelRun := context.WithCancel(context.Background())
	runErrCh := make(chan error, 1)
	go func() {
		runErrCh <- Run(runCtx, cfg, ov, discardLogger())
	}()

	select {
	case <-ov.readyCh:
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for overlay.ListenTCP")
	}

	if gotAddr, _ := ov.listenAddr.Load().(string); gotAddr != ":80" {
		t.Errorf("ListenTCP called with %q, want :80", gotAddr)
	}

	// 1. Open an active WebSocket connection.
	wsCtx, wsCancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer wsCancel()
	wsConn, _, err := websocket.Dial(wsCtx, "ws://"+overlayAddr+"/api/browsers/b1/ws/control", nil)
	if err != nil {
		t.Fatalf("dial ws: %v", err)
	}
	defer wsConn.CloseNow()

	select {
	case <-wsConnected:
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for upstream ws accept")
	}

	// 2. Start an in-flight slow HTTP request.
	slowResultCh := make(chan string, 1)
	slowErrCh := make(chan error, 1)
	go func() {
		resp, err := http.Get("http://" + overlayAddr + "/api/slow")
		if err != nil {
			slowErrCh <- err
			return
		}
		defer resp.Body.Close()
		body, err := io.ReadAll(resp.Body)
		if err != nil {
			slowErrCh <- err
			return
		}
		slowResultCh <- string(body)
	}()

	select {
	case <-slowStarted:
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for slow HTTP request to reach upstream")
	}

	// 3. Trigger graceful shutdown (simulating SIGTERM/SIGINT).
	cancelRun()

	// Give Shutdown a brief moment to start draining while slow request is still in-flight,
	// then let the in-flight request finish.
	time.Sleep(50 * time.Millisecond)
	close(releaseSlow)

	// In-flight HTTP request MUST complete cleanly.
	select {
	case err := <-slowErrCh:
		t.Fatalf("in-flight HTTP request failed during graceful shutdown: %v", err)
	case body := <-slowResultCh:
		if body != "drained-ok" {
			t.Fatalf("in-flight HTTP body = %q, want drained-ok", body)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for in-flight HTTP request to drain")
	}

	// Run() MUST finish cleanly and stop the overlay.
	select {
	case err := <-runErrCh:
		if err != nil {
			t.Fatalf("Run() returned unexpected error on graceful shutdown: %v", err)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for Run() graceful shutdown")
	}

	if ov.stopCalls.Load() != 1 {
		t.Errorf("overlay.Stop calls = %d, want 1", ov.stopCalls.Load())
	}

	// Hijacked WebSocket MUST also be torn down cleanly by shutdown.
	readCtx, readCancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer readCancel()
	if _, _, err := wsConn.Read(readCtx); err == nil {
		t.Fatal("expected WebSocket to close during graceful shutdown")
	}
}
