package proxy

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"net"
	"net/http"
	"net/http/httputil"
	"net/netip"
	"strings"
	"time"

	"github.com/davidliyutong/browsed/nb-ingress/internal/config"
)

const (
	// HeaderNetBirdPeerIP carries the authenticated WireGuard peer IP observed
	// on the NetBird userspace listener. Client-supplied values are always stripped.
	HeaderNetBirdPeerIP = "X-NetBird-Peer-IP"
)

// Options configures the reverse proxy handler.
type Options struct {
	Upstream          config.UpstreamConfig
	TrustedProxyCIDRs []netip.Prefix
	Logger            *slog.Logger
}

// New builds an httputil.ReverseProxy targeting either a Unix domain socket or an HTTP(S) upstream,
// with immediate flushing (FlushInterval: -1), bidirectional WebSocket upgrade support, and
// trusted-proxy-aware header forwarding.
func New(opts Options) (*httputil.ReverseProxy, error) {
	if opts.Upstream.TargetURL == nil {
		return nil, errors.New("upstream target URL is required")
	}

	logger := opts.Logger
	if logger == nil {
		logger = slog.Default()
	}

	transport, err := newTransport(opts.Upstream)
	if err != nil {
		return nil, err
	}

	target := opts.Upstream.TargetURL
	trustedCIDRs := append([]netip.Prefix(nil), opts.TrustedProxyCIDRs...)

	rp := &httputil.ReverseProxy{
		Transport:     transport,
		FlushInterval: -1,
		ErrorLog:      slog.NewLogLogger(logger.Handler(), slog.LevelWarn),
		Rewrite: func(pr *httputil.ProxyRequest) {
			pr.SetURL(target)
			if pr.In.Host != "" {
				pr.Out.Host = pr.In.Host
			}
			applyForwardingHeaders(pr, trustedCIDRs)
		},
		ErrorHandler: func(w http.ResponseWriter, r *http.Request, err error) {
			if errors.Is(err, context.Canceled) {
				logger.Debug("proxy request canceled by client",
					"method", r.Method,
					"path", r.URL.Path,
					"remote_addr", r.RemoteAddr,
				)
				return
			}
			logger.Warn("upstream proxy error",
				"method", r.Method,
				"path", r.URL.Path,
				"remote_addr", r.RemoteAddr,
				"err", err,
			)
			http.Error(w, http.StatusText(http.StatusBadGateway), http.StatusBadGateway)
		},
	}

	return rp, nil
}

func newTransport(upstream config.UpstreamConfig) (*http.Transport, error) {
	dialer := &net.Dialer{
		Timeout:   10 * time.Second,
		KeepAlive: 30 * time.Second,
	}

	var dialContext func(ctx context.Context, network, addr string) (net.Conn, error)
	switch upstream.Kind {
	case config.UpstreamUnix:
		if upstream.SocketPath == "" {
			return nil, errors.New("unix upstream socket path is required")
		}
		socketPath := upstream.SocketPath
		dialContext = func(ctx context.Context, _, _ string) (net.Conn, error) {
			return dialer.DialContext(ctx, "unix", socketPath)
		}
	case config.UpstreamHTTP:
		dialContext = dialer.DialContext
	default:
		return nil, fmt.Errorf("unsupported upstream kind %q", upstream.Kind)
	}

	return &http.Transport{
		DialContext:           dialContext,
		ForceAttemptHTTP2:     false, // Keep HTTP/1.1 for UDS and RFC 6455 WebSocket upgrades.
		DisableCompression:    true,  // Transparently preserve upstream encoding and Content-Length.
		TLSHandshakeTimeout:   10 * time.Second,
		MaxIdleConns:          100,
		MaxIdleConnsPerHost:   100,
		IdleConnTimeout:       90 * time.Second,
		ExpectContinueTimeout: 1 * time.Second,
	}, nil
}

// applyForwardingHeaders sets X-NetBird-Peer-IP unconditionally from the remote peer
// address and handles X-Forwarded-For / X-Forwarded-Proto / X-Forwarded-Host based on
// whether the peer IP matches TrustedProxyCIDRs.
//
// Note: httputil.ReverseProxy removes Forwarded, X-Forwarded-For, X-Forwarded-Host,
// and X-Forwarded-Proto from pr.Out.Header before calling Rewrite.
func applyForwardingHeaders(pr *httputil.ProxyRequest, trustedCIDRs []netip.Prefix) {
	pr.Out.Header.Del(HeaderNetBirdPeerIP)

	peerIP, hasPeerIP := extractPeerIP(pr.In.RemoteAddr)
	if hasPeerIP {
		pr.Out.Header.Set(HeaderNetBirdPeerIP, peerIP.String())
	}

	inProto := "http"
	if pr.In.TLS != nil {
		inProto = "https"
	}

	trusted := hasPeerIP && config.ContainsTrustedProxy(trustedCIDRs, peerIP)
	if trusted {
		var xffParts []string
		for _, raw := range pr.In.Header.Values("X-Forwarded-For") {
			for _, seg := range strings.Split(raw, ",") {
				trimmed := strings.TrimSpace(seg)
				if trimmed == "" {
					continue
				}
				addr, err := netip.ParseAddr(trimmed)
				if err != nil {
					continue
				}
				xffParts = append(xffParts, addr.WithZone("").Unmap().String())
			}
		}
		xffParts = append(xffParts, peerIP.String())
		pr.Out.Header.Set("X-Forwarded-For", strings.Join(xffParts, ", "))

		if proto := firstForwardedToken(pr.In.Header, "X-Forwarded-Proto"); proto != "" {
			pr.Out.Header.Set("X-Forwarded-Proto", strings.ToLower(proto))
		} else {
			pr.Out.Header.Set("X-Forwarded-Proto", inProto)
		}

		if host := firstForwardedToken(pr.In.Header, "X-Forwarded-Host"); host != "" {
			pr.Out.Header.Set("X-Forwarded-Host", host)
		} else if pr.In.Host != "" {
			pr.Out.Header.Set("X-Forwarded-Host", pr.In.Host)
		}
		return
	}

	if hasPeerIP {
		pr.Out.Header.Set("X-Forwarded-For", peerIP.String())
	}
	pr.Out.Header.Set("X-Forwarded-Proto", inProto)
	if pr.In.Host != "" {
		pr.Out.Header.Set("X-Forwarded-Host", pr.In.Host)
	}
}

func extractPeerIP(remoteAddr string) (netip.Addr, bool) {
	remoteAddr = strings.TrimSpace(remoteAddr)
	if remoteAddr == "" {
		return netip.Addr{}, false
	}

	host := remoteAddr
	if h, _, err := net.SplitHostPort(remoteAddr); err == nil {
		host = h
	}
	// Strip optional IPv6 zone identifier so prefix matching works consistently.
	addr, err := netip.ParseAddr(host)
	if err != nil {
		return netip.Addr{}, false
	}
	return addr.WithZone("").Unmap(), true
}

func firstForwardedToken(h http.Header, key string) string {
	for _, val := range h.Values(key) {
		for _, seg := range strings.Split(val, ",") {
			if trimmed := strings.TrimSpace(seg); trimmed != "" {
				return trimmed
			}
		}
	}
	return ""
}
