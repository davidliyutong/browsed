package server

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"net"
	"net/http"
	"time"

	"github.com/davidliyutong/browsed/nb-ingress/internal/config"
	"github.com/davidliyutong/browsed/nb-ingress/internal/netbird"
	"github.com/davidliyutong/browsed/nb-ingress/internal/proxy"
)

const (
	defaultReadHeaderTimeout = 15 * time.Second
	defaultIdleTimeout       = 120 * time.Second
)

// Server wraps the HTTP reverse-proxy server and manages graceful shutdown
// across both standard HTTP requests and hijacked WebSocket streams.
type Server struct {
	handler         http.Handler
	shutdownTimeout time.Duration
	logger          *slog.Logger
}

// New constructs a Server with an explicit HTTP handler (useful for tests or middleware composition).
func New(handler http.Handler, shutdownTimeout time.Duration, logger *slog.Logger) (*Server, error) {
	if handler == nil {
		return nil, errors.New("http handler is required")
	}
	if shutdownTimeout <= 0 {
		shutdownTimeout = config.DefaultShutdownTimeout
	}
	if logger == nil {
		logger = slog.Default()
	}
	return &Server{
		handler:         handler,
		shutdownTimeout: shutdownTimeout,
		logger:          logger,
	}, nil
}

// NewFromConfig builds the reverse proxy from cfg and wraps it in a Server.
func NewFromConfig(cfg config.Config, logger *slog.Logger) (*Server, error) {
	if logger == nil {
		logger = slog.Default()
	}
	rp, err := proxy.New(proxy.Options{
		Upstream:          cfg.Upstream,
		TrustedProxyCIDRs: cfg.TrustedProxyCIDRs,
		Logger:            logger,
	})
	if err != nil {
		return nil, fmt.Errorf("create reverse proxy: %w", err)
	}
	return New(rp, cfg.ShutdownTimeout, logger)
}

// Serve accepts connections on the provided listener until ctx is canceled or
// the listener returns an unexpected error. On context cancellation it drains
// active HTTP requests, cancels hijacked WebSocket contexts, and returns cleanly.
func (s *Server) Serve(ctx context.Context, ln net.Listener) error {
	if ln == nil {
		return errors.New("listener is required")
	}

	connCtx, connCancel := context.WithCancel(context.Background())
	defer connCancel()

	httpSrv := &http.Server{
		Handler:           s.handler,
		ReadHeaderTimeout: defaultReadHeaderTimeout,
		IdleTimeout:       defaultIdleTimeout,
		BaseContext:       func(net.Listener) context.Context { return connCtx },
		ErrorLog:          slog.NewLogLogger(s.logger.Handler(), slog.LevelWarn),
	}

	serveErrCh := make(chan error, 1)
	go func() {
		err := httpSrv.Serve(ln)
		if err != nil && !errors.Is(err, http.ErrServerClosed) {
			serveErrCh <- err
			return
		}
		serveErrCh <- nil
	}()

	select {
	case err := <-serveErrCh:
		connCancel()
		if err != nil {
			return fmt.Errorf("http server exited unexpectedly: %w", err)
		}
		return nil

	case <-ctx.Done():
		s.logger.Info("shutting down HTTP ingress server")
		shutdownCtx, cancel := context.WithTimeout(context.Background(), s.shutdownTimeout)
		defer cancel()

		shutdownErr := httpSrv.Shutdown(shutdownCtx)
		// Signal hijacked connections (WebSockets) to close their upstream sockets
		// after regular HTTP requests have drained.
		connCancel()
		if shutdownErr != nil {
			_ = httpSrv.Close()
		}

		serveErr := <-serveErrCh
		return errors.Join(shutdownErr, serveErr)
	}
}

// Run starts the NetBird overlay, binds ListenTCP exclusively on the overlay,
// serves proxied traffic until ctx is canceled, and gracefully drains both the
// HTTP server and the NetBird overlay.
//
// Fail-closed guarantee: if overlay is nil or fails to Start or ListenTCP, Run
// returns an error immediately and NEVER falls back to binding eth0 or host interfaces.
func Run(ctx context.Context, cfg config.Config, overlay netbird.Overlay, logger *slog.Logger) error {
	if logger == nil {
		logger = slog.Default()
	}
	if overlay == nil {
		return errors.New("netbird overlay is required (fail-closed: refusing to bind host interfaces)")
	}

	srv, err := NewFromConfig(cfg, logger)
	if err != nil {
		return err
	}

	startTimeout := cfg.StartTimeout
	if startTimeout <= 0 {
		startTimeout = config.DefaultStartTimeout
	}
	shutdownTimeout := cfg.ShutdownTimeout
	if shutdownTimeout <= 0 {
		shutdownTimeout = config.DefaultShutdownTimeout
	}

	logger.Info("starting userspace NetBird overlay",
		"hostname", cfg.Hostname,
		"state_dir", cfg.StateDir,
		"listen_addr", cfg.ListenAddr,
		"upstream", cfg.Upstream.Raw,
		"trusted_proxy_cidrs", len(cfg.TrustedProxyCIDRs),
	)

	startCtx, startCancel := context.WithTimeout(ctx, startTimeout)
	err = overlay.Start(startCtx)
	startCancel()
	if err != nil {
		return fmt.Errorf("start netbird overlay: %w", err)
	}

	stopOverlay := func() error {
		stopCtx, stopCancel := context.WithTimeout(context.Background(), shutdownTimeout)
		defer stopCancel()
		if stopErr := overlay.Stop(stopCtx); stopErr != nil {
			return fmt.Errorf("stop netbird overlay: %w", stopErr)
		}
		return nil
	}

	ln, err := overlay.ListenTCP(cfg.ListenAddr)
	if err != nil {
		stopErr := stopOverlay()
		return errors.Join(fmt.Errorf("bind netbird overlay listener %q: %w", cfg.ListenAddr, err), stopErr)
	}
	defer func() { _ = ln.Close() }()

	logger.Info("nb-ingress listening exclusively on NetBird userspace overlay",
		"overlay_addr", ln.Addr().String(),
		"upstream", cfg.Upstream.Raw,
	)

	serveErr := srv.Serve(ctx, ln)
	logger.Info("stopping userspace NetBird overlay")
	stopErr := stopOverlay()

	return errors.Join(serveErr, stopErr)
}
