package netbird

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net"
	"os"
	"time"

	"github.com/netbirdio/netbird/client/embed"

	"github.com/davidliyutong/browsed/nb-ingress/internal/config"
)

// Overlay represents the NetBird userspace networking overlay exposed to the ingress server.
// All inbound connections MUST originate from this overlay; nb-ingress never binds host interfaces.
type Overlay interface {
	Start(ctx context.Context) error
	ListenTCP(address string) (net.Listener, error)
	Stop(ctx context.Context) error
}

// EmbedOverlay wraps NetBird's userspace embedded client.
type EmbedOverlay struct {
	client *embed.Client
}

// BuildEmbedOptions translates ingress Config into NetBird embed.Options with
// userspace networking and persistent peer config/state paths enforced.
func BuildEmbedOptions(cfg config.Config, logOutput io.Writer) embed.Options {
	return embed.Options{
		DeviceName:     cfg.Hostname,
		SetupKey:       cfg.SetupKey,
		PrivateKey:     cfg.PersistedPrivateKey,
		ManagementURL:  cfg.ManagementURL,
		ConfigPath:     cfg.ConfigPath,
		StatePath:      cfg.StatePath,
		NoUserspace:    false, // Userspace netstack ONLY; never create host TUN or bind eth0.
		BlockInbound:   false, // Must accept inbound HTTP/WS connections on the NetBird overlay.
		BlockLANAccess: true,  // Never allow routing into the container host's LAN.
		LogOutput:      logOutput,
		LogLevel:       cfg.LogLevel,
	}
}

// NewEmbedOverlay constructs a userspace NetBird embedded client configured for persistent identity.
func NewEmbedOverlay(cfg config.Config, logOutput io.Writer) (*EmbedOverlay, error) {
	if cfg.StateDir == "" || cfg.ConfigPath == "" || cfg.StatePath == "" {
		return nil, errors.New("netbird state directory, config path, and state path must be configured")
	}

	if err := os.MkdirAll(cfg.StateDir, 0o700); err != nil {
		return nil, fmt.Errorf("create netbird state directory %q: %w", cfg.StateDir, err)
	}

	if logOutput == nil {
		logOutput = os.Stderr
	}

	client, err := embed.New(BuildEmbedOptions(cfg, logOutput))
	if err != nil {
		return nil, fmt.Errorf("initialize netbird embed client: %w", err)
	}

	return &EmbedOverlay{client: client}, nil
}

// Start joins the NetBird overlay and blocks until the embedded engine is up or ctx expires.
func (e *EmbedOverlay) Start(ctx context.Context) error {
	if e == nil || e.client == nil {
		return errors.New("netbird client is not initialized")
	}

	errCh := make(chan error, 1)
	go func() {
		errCh <- e.client.Start(ctx)
	}()

	select {
	case err := <-errCh:
		if err != nil {
			return fmt.Errorf("start netbird client: %w", err)
		}
		return nil
	case <-ctx.Done():
		// NetBird's embed.Client.Start runs initial authClient.Login on an internal
		// background context with a multi-minute retry loop, so wait on ctx.Done()
		// directly to guarantee timely fail-closed exit on timeout or SIGTERM.
		go func() {
			if err := <-errCh; err == nil {
				stopCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
				defer cancel()
				_ = e.client.Stop(stopCtx)
			}
		}()
		return fmt.Errorf("start netbird client: %w", ctx.Err())
	}
}

// ListenTCP opens a TCP listener exclusively on the NetBird userspace netstack.
func (e *EmbedOverlay) ListenTCP(address string) (net.Listener, error) {
	if e == nil || e.client == nil {
		return nil, errors.New("netbird client is not initialized")
	}
	ln, err := e.client.ListenTCP(address)
	if err != nil {
		return nil, fmt.Errorf("netbird ListenTCP(%q): %w", address, err)
	}
	return ln, nil
}

// Stop gracefully tears down the embedded NetBird client.
func (e *EmbedOverlay) Stop(ctx context.Context) error {
	if e == nil || e.client == nil {
		return nil
	}
	if err := e.client.Stop(ctx); err != nil && !errors.Is(err, embed.ErrClientNotStarted) {
		return fmt.Errorf("stop netbird client: %w", err)
	}
	return nil
}
