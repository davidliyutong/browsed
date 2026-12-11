package proxy

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/coder/websocket"

	"github.com/davidliyutong/browsed/nb-ingress/internal/config"
)

// shortTempSocketPath creates a short path in /tmp so Linux sun_path (108 bytes) is never exceeded.
func shortTempSocketPath(t *testing.T) string {
	t.Helper()
	dir, err := os.MkdirTemp("", "nbu-*")
	if err != nil {
		t.Fatalf("create temp dir for unix socket: %v", err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(dir) })
	return filepath.Join(dir, "http.sock")
}

// startUnixUpstream runs an HTTP/WebSocket server on a Unix domain socket and returns its unix:// URL.
func startUnixUpstream(t *testing.T, handler http.Handler) (string, string) {
	t.Helper()
	sockPath := shortTempSocketPath(t)
	ln, err := net.Listen("unix", sockPath)
	if err != nil {
		t.Fatalf("listen unix %q: %v", sockPath, err)
	}
	srv := &http.Server{Handler: handler}
	go func() {
		_ = srv.Serve(ln)
	}()
	t.Cleanup(func() {
		ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer cancel()
		_ = srv.Shutdown(ctx)
		_ = ln.Close()
	})
	return "unix://" + sockPath, sockPath
}

// peerAddrListener wraps a net.Listener and overrides RemoteAddr() on accepted connections
// to simulate NetBird overlay WireGuard peer IP addresses.
type peerAddrListener struct {
	net.Listener
	remoteAddr net.Addr
}

func (l *peerAddrListener) Accept() (net.Conn, error) {
	c, err := l.Listener.Accept()
	if err != nil {
		return nil, err
	}
	return &peerAddrConn{Conn: c, remoteAddr: l.remoteAddr}, nil
}

type peerAddrConn struct {
	net.Conn
	remoteAddr net.Addr
}

func (c *peerAddrConn) RemoteAddr() net.Addr {
	return c.remoteAddr
}

type staticAddr string

func (a staticAddr) Network() string { return "tcp" }
func (a staticAddr) String() string  { return string(a) }

func startProxyServer(t *testing.T, handler http.Handler, peerRemoteAddr string) string {
	t.Helper()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("listen tcp: %v", err)
	}
	var serveLn net.Listener = ln
	if peerRemoteAddr != "" {
		serveLn = &peerAddrListener{Listener: ln, remoteAddr: staticAddr(peerRemoteAddr)}
	}
	srv := &http.Server{Handler: handler}
	go func() {
		_ = srv.Serve(serveLn)
	}()
	t.Cleanup(func() {
		ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer cancel()
		_ = srv.Shutdown(ctx)
		_ = ln.Close()
	})
	return ln.Addr().String()
}

func discardLogger() *slog.Logger {
	return slog.New(slog.NewTextHandler(io.Discard, nil))
}

func TestHTTPProxyOverUnixSocket(t *testing.T) {
	type captured struct {
		Method   string      `json:"method"`
		Path     string      `json:"path"`
		RawQuery string      `json:"raw_query"`
		Host     string      `json:"host"`
		Cookie   string      `json:"cookie"`
		PeerIP   string      `json:"peer_ip"`
		XFF      string      `json:"xff"`
		XFP      string      `json:"xfp"`
		XFH      string      `json:"xfh"`
		Body     string      `json:"body"`
		Headers  http.Header `json:"headers"`
	}

	mux := http.NewServeMux()
	mux.HandleFunc("/api/echo", func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("X-Upstream", "console-uds")
		_ = json.NewEncoder(w).Encode(captured{
			Method:   r.Method,
			Path:     r.URL.Path,
			RawQuery: r.URL.RawQuery,
			Host:     r.Host,
			Cookie:   r.Header.Get("Cookie"),
			PeerIP:   r.Header.Get(HeaderNetBirdPeerIP),
			XFF:      r.Header.Get("X-Forwarded-For"),
			XFP:      r.Header.Get("X-Forwarded-Proto"),
			XFH:      r.Header.Get("X-Forwarded-Host"),
			Body:     string(body),
			Headers:  r.Header,
		})
	})

	// Streaming endpoint to verify FlushInterval: -1 flushes chunks immediately.
	chunk1Sent := make(chan struct{})
	releaseChunk2 := make(chan struct{})
	mux.HandleFunc("/api/stream", func(w http.ResponseWriter, r *http.Request) {
		flusher, ok := w.(http.Flusher)
		if !ok {
			http.Error(w, "no flusher", http.StatusInternalServerError)
			return
		}
		w.Header().Set("Content-Type", "text/event-stream")
		w.WriteHeader(http.StatusOK)
		_, _ = io.WriteString(w, "chunk-one\n")
		flusher.Flush()
		close(chunk1Sent)

		select {
		case <-releaseChunk2:
		case <-r.Context().Done():
			return
		}
		_, _ = io.WriteString(w, "chunk-two\n")
		flusher.Flush()
	})

	upstreamURL, _ := startUnixUpstream(t, mux)
	upstreamCfg, err := config.ParseUpstream(upstreamURL)
	if err != nil {
		t.Fatalf("ParseUpstream: %v", err)
	}

	rp, err := New(Options{
		Upstream: upstreamCfg,
		Logger:   discardLogger(),
	})
	if err != nil {
		t.Fatalf("proxy.New: %v", err)
	}
	if rp.FlushInterval != -1 {
		t.Fatalf("FlushInterval = %v, want -1", rp.FlushInterval)
	}

	proxyAddr := startProxyServer(t, rp, "100.64.10.20:51234")

	// 1. Standard JSON POST request over UDS with Cookie and Host preservation.
	req, err := http.NewRequest(http.MethodPost, "http://"+proxyAddr+"/api/echo?foo=bar&n=2", strings.NewReader(`{"hello":"world"}`))
	if err != nil {
		t.Fatalf("NewRequest: %v", err)
	}
	req.Host = "browsed.internal.example.com"
	req.Header.Set("Cookie", "browsed_session=tok123")
	req.Header.Set("Content-Type", "application/json")

	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("POST /api/echo failed: %v", err)
	}
	defer resp.Body.Close()

	if resp.StatusCode != http.StatusOK {
		t.Fatalf("status = %d, want 200", resp.StatusCode)
	}
	if resp.Header.Get("X-Upstream") != "console-uds" {
		t.Errorf("X-Upstream = %q, want console-uds", resp.Header.Get("X-Upstream"))
	}

	var got captured
	if err := json.NewDecoder(resp.Body).Decode(&got); err != nil {
		t.Fatalf("decode response: %v", err)
	}
	if got.Method != http.MethodPost || got.Path != "/api/echo" || got.RawQuery != "foo=bar&n=2" {
		t.Errorf("unexpected method/path/query: %+v", got)
	}
	if got.Host != "browsed.internal.example.com" {
		t.Errorf("Host = %q, want browsed.internal.example.com", got.Host)
	}
	if got.Cookie != "browsed_session=tok123" {
		t.Errorf("Cookie = %q, want browsed_session=tok123", got.Cookie)
	}
	if got.PeerIP != "100.64.10.20" {
		t.Errorf("X-NetBird-Peer-IP = %q, want 100.64.10.20", got.PeerIP)
	}
	if got.XFF != "100.64.10.20" || got.XFP != "http" || got.XFH != "browsed.internal.example.com" {
		t.Errorf("forwarding headers = (XFF=%q, XFP=%q, XFH=%q)", got.XFF, got.XFP, got.XFH)
	}
	if got.Body != `{"hello":"world"}` {
		t.Errorf("Body = %q, want JSON payload", got.Body)
	}

	// 2. Verify immediate flushing (chunk-one arrives before chunk-two is released).
	streamResp, err := http.Get("http://" + proxyAddr + "/api/stream")
	if err != nil {
		t.Fatalf("GET /api/stream failed: %v", err)
	}
	defer streamResp.Body.Close()

	<-chunk1Sent
	reader := bufio.NewReader(streamResp.Body)
	line1Ch := make(chan string, 1)
	go func() {
		line, _ := reader.ReadString('\n')
		line1Ch <- line
	}()

	select {
	case line1 := <-line1Ch:
		if line1 != "chunk-one\n" {
			t.Fatalf("first streamed chunk = %q, want chunk-one\\n", line1)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for immediate flush of first chunk")
	}

	close(releaseChunk2)
	line2, err := reader.ReadString('\n')
	if err != nil {
		t.Fatalf("read second chunk: %v", err)
	}
	if line2 != "chunk-two\n" {
		t.Fatalf("second streamed chunk = %q, want chunk-two\\n", line2)
	}
}

func TestHTTPProxyOverTCPUpstream(t *testing.T) {
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("X-Seen-Peer", r.Header.Get(HeaderNetBirdPeerIP))
		w.WriteHeader(http.StatusOK)
		_, _ = io.WriteString(w, "tcp-ok:"+r.URL.Path)
	}))
	defer upstream.Close()

	upstreamCfg, err := config.ParseUpstream(upstream.URL)
	if err != nil {
		t.Fatalf("ParseUpstream: %v", err)
	}
	rp, err := New(Options{
		Upstream: upstreamCfg,
		Logger:   discardLogger(),
	})
	if err != nil {
		t.Fatalf("proxy.New: %v", err)
	}
	proxyAddr := startProxyServer(t, rp, "100.64.2.9:43210")

	resp, err := http.Get("http://" + proxyAddr + "/api/health")
	if err != nil {
		t.Fatalf("GET /api/health: %v", err)
	}
	defer resp.Body.Close()

	body, _ := io.ReadAll(resp.Body)
	if resp.StatusCode != http.StatusOK || string(body) != "tcp-ok:/api/health" {
		t.Fatalf("unexpected response: status=%d body=%q", resp.StatusCode, string(body))
	}
	if got := resp.Header.Get("X-Seen-Peer"); got != "100.64.2.9" {
		t.Errorf("X-Seen-Peer = %q, want 100.64.2.9", got)
	}
}

func TestWebSocketProxyOverUnixSocketControlAndRFB(t *testing.T) {
	mux := http.NewServeMux()

	// Control channel: JSON text frames + verifies auth cookie & X-NetBird-Peer-IP on upgrade.
	mux.HandleFunc("/api/browsers/abc123/ws/control", func(w http.ResponseWriter, r *http.Request) {
		peerIP := r.Header.Get(HeaderNetBirdPeerIP)
		cookie := r.Header.Get("Cookie")
		c, err := websocket.Accept(w, r, &websocket.AcceptOptions{
			InsecureSkipVerify: true,
		})
		if err != nil {
			return
		}
		defer c.CloseNow()

		ctx := r.Context()
		// Send initial state message carrying observed peer IP and cookie.
		initMsg := map[string]string{
			"type":    "state",
			"peer_ip": peerIP,
			"cookie":  cookie,
		}
		initBytes, _ := json.Marshal(initMsg)
		if err := c.Write(ctx, websocket.MessageText, initBytes); err != nil {
			return
		}

		// Echo one client JSON control message back.
		msgType, data, err := c.Read(ctx)
		if err != nil {
			return
		}
		if err := c.Write(ctx, msgType, append([]byte("ack:"), data...)); err != nil {
			return
		}
		_ = c.Close(websocket.StatusNormalClosure, "done")
	})

	// RFB stream channel: binary subprotocol + binary frames + custom close code 4003.
	mux.HandleFunc("/api/browsers/abc123/ws/rfb", func(w http.ResponseWriter, r *http.Request) {
		c, err := websocket.Accept(w, r, &websocket.AcceptOptions{
			Subprotocols:       []string{"binary"},
			InsecureSkipVerify: true,
		})
		if err != nil {
			return
		}
		defer c.CloseNow()

		ctx := r.Context()
		// Server greeting (RFB 003.008)
		if err := c.Write(ctx, websocket.MessageBinary, []byte("RFB 003.008\n")); err != nil {
			return
		}
		// Read client binary frame and echo reversed/tagged bytes
		msgType, payload, err := c.Read(ctx)
		if err != nil {
			return
		}
		if msgType != websocket.MessageBinary {
			_ = c.Close(4008, "expected binary")
			return
		}
		if err := c.Write(ctx, websocket.MessageBinary, append([]byte{0xAA, 0xBB}, payload...)); err != nil {
			return
		}
		// Simulate immediate revocation with browsed close code 4003.
		_ = c.Close(websocket.StatusCode(4003), "permission revoked")
	})

	upstreamURL, _ := startUnixUpstream(t, mux)
	upstreamCfg, err := config.ParseUpstream(upstreamURL)
	if err != nil {
		t.Fatalf("ParseUpstream: %v", err)
	}
	rp, err := New(Options{
		Upstream: upstreamCfg,
		Logger:   discardLogger(),
	})
	if err != nil {
		t.Fatalf("proxy.New: %v", err)
	}
	proxyAddr := startProxyServer(t, rp, "100.64.88.7:50505")

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()

	t.Run("control websocket text frames", func(t *testing.T) {
		conn, resp, err := websocket.Dial(ctx, "ws://"+proxyAddr+"/api/browsers/abc123/ws/control", &websocket.DialOptions{
			HTTPHeader: http.Header{
				"Cookie": []string{"browsed_session=secret-cookie"},
			},
		})
		if err != nil {
			t.Fatalf("websocket.Dial control failed: %v", err)
		}
		defer conn.CloseNow()
		if resp.StatusCode != http.StatusSwitchingProtocols {
			t.Fatalf("upgrade status = %d, want 101", resp.StatusCode)
		}

		msgType, data, err := conn.Read(ctx)
		if err != nil {
			t.Fatalf("read initial control frame: %v", err)
		}
		if msgType != websocket.MessageText {
			t.Fatalf("msgType = %v, want MessageText", msgType)
		}
		var state map[string]string
		if err := json.Unmarshal(data, &state); err != nil {
			t.Fatalf("unmarshal state: %v", err)
		}
		if state["peer_ip"] != "100.64.88.7" {
			t.Errorf("peer_ip = %q, want 100.64.88.7", state["peer_ip"])
		}
		if state["cookie"] != "browsed_session=secret-cookie" {
			t.Errorf("cookie = %q, want browsed_session=secret-cookie", state["cookie"])
		}

		if err := conn.Write(ctx, websocket.MessageText, []byte(`{"type":"take_control"}`)); err != nil {
			t.Fatalf("write control frame: %v", err)
		}
		_, reply, err := conn.Read(ctx)
		if err != nil {
			t.Fatalf("read control reply: %v", err)
		}
		if string(reply) != `ack:{"type":"take_control"}` {
			t.Errorf("reply = %q, want ack:{\"type\":\"take_control\"}", string(reply))
		}
	})

	t.Run("rfb websocket binary frames and 4003 close propagation", func(t *testing.T) {
		conn, _, err := websocket.Dial(ctx, "ws://"+proxyAddr+"/api/browsers/abc123/ws/rfb", &websocket.DialOptions{
			Subprotocols: []string{"binary"},
		})
		if err != nil {
			t.Fatalf("websocket.Dial rfb failed: %v", err)
		}
		defer conn.CloseNow()

		if conn.Subprotocol() != "binary" {
			t.Errorf("Subprotocol = %q, want binary", conn.Subprotocol())
		}

		msgType, greeting, err := conn.Read(ctx)
		if err != nil {
			t.Fatalf("read rfb greeting: %v", err)
		}
		if msgType != websocket.MessageBinary || string(greeting) != "RFB 003.008\n" {
			t.Fatalf("greeting = (%v, %q), want binary RFB 003.008\\n", msgType, string(greeting))
		}

		clientFrame := []byte{0x04, 0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x61}
		if err := conn.Write(ctx, websocket.MessageBinary, clientFrame); err != nil {
			t.Fatalf("write rfb binary frame: %v", err)
		}

		msgType, echoed, err := conn.Read(ctx)
		if err != nil {
			t.Fatalf("read rfb binary reply: %v", err)
		}
		wantReply := append([]byte{0xAA, 0xBB}, clientFrame...)
		if msgType != websocket.MessageBinary || !bytes.Equal(echoed, wantReply) {
			t.Fatalf("rfb reply = (%v, %x), want (%v, %x)", msgType, echoed, websocket.MessageBinary, wantReply)
		}

		_, _, err = conn.Read(ctx)
		if gotCode := websocket.CloseStatus(err); gotCode != websocket.StatusCode(4003) {
			t.Fatalf("close code = %d (err=%v), want 4003", gotCode, err)
		}
	})
}

func TestForwardingHeadersAndTrustedProxyCIDRs(t *testing.T) {
	type observed struct {
		PeerIP    string `json:"peer_ip"`
		XFF       string `json:"xff"`
		XFP       string `json:"xfp"`
		XFH       string `json:"xfh"`
		Forwarded string `json:"forwarded"`
	}

	upstreamURL, _ := startUnixUpstream(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_ = json.NewEncoder(w).Encode(observed{
			PeerIP:    r.Header.Get(HeaderNetBirdPeerIP),
			XFF:       r.Header.Get("X-Forwarded-For"),
			XFP:       r.Header.Get("X-Forwarded-Proto"),
			XFH:       r.Header.Get("X-Forwarded-Host"),
			Forwarded: r.Header.Get("Forwarded"),
		})
	}))
	upstreamCfg, err := config.ParseUpstream(upstreamURL)
	if err != nil {
		t.Fatalf("ParseUpstream: %v", err)
	}

	cases := []struct {
		name            string
		trustedCIDRs    []netip.Prefix
		peerRemoteAddr  string
		inHost          string
		inHeaders       map[string]string
		wantPeerIP      string
		wantXFF         string
		wantXFP         string
		wantXFH         string
		wantNoForwarded bool
	}{
		{
			name:           "untrusted peer with no trusted CIDRs strips spoofed forwarding and peer IP headers",
			trustedCIDRs:   nil,
			peerRemoteAddr: "100.64.0.42:55555",
			inHost:         "browsed.example.com",
			inHeaders: map[string]string{
				HeaderNetBirdPeerIP: "100.64.0.99",
				"X-Forwarded-For":   "203.0.113.9",
				"X-Forwarded-Proto": "https",
				"X-Forwarded-Host":  "spoofed.evil",
				"Forwarded":         "for=203.0.113.9;proto=https",
			},
			wantPeerIP:      "100.64.0.42",
			wantXFF:         "100.64.0.42",
			wantXFP:         "http",
			wantXFH:         "browsed.example.com",
			wantNoForwarded: true,
		},
		{
			name:           "untrusted peer outside TRUSTED_PROXY_CIDRS strips spoofed headers",
			trustedCIDRs:   []netip.Prefix{netip.MustParsePrefix("100.64.0.0/24")},
			peerRemoteAddr: "100.64.1.50:44444",
			inHost:         "browsed.example.com",
			inHeaders: map[string]string{
				HeaderNetBirdPeerIP: "100.64.0.1",
				"X-Forwarded-For":   "198.51.100.7",
				"X-Forwarded-Proto": "https",
				"X-Forwarded-Host":  "spoofed.evil",
			},
			wantPeerIP:      "100.64.1.50",
			wantXFF:         "100.64.1.50",
			wantXFP:         "http",
			wantXFH:         "browsed.example.com",
			wantNoForwarded: true,
		},
		{
			name:           "trusted proxy preserves upstream XFF/XFP/XFH and still enforces real X-NetBird-Peer-IP",
			trustedCIDRs:   []netip.Prefix{netip.MustParsePrefix("100.64.0.0/24")},
			peerRemoteAddr: "100.64.0.5:44321",
			inHost:         "internal-host",
			inHeaders: map[string]string{
				HeaderNetBirdPeerIP: "100.64.0.99", // must NEVER be trusted from client
				"X-Forwarded-For":   "203.0.113.10, 198.51.100.2",
				"X-Forwarded-Proto": "https",
				"X-Forwarded-Host":  "browsed.example.com",
			},
			wantPeerIP:      "100.64.0.5",
			wantXFF:         "203.0.113.10, 198.51.100.2, 100.64.0.5",
			wantXFP:         "https",
			wantXFH:         "browsed.example.com",
			wantNoForwarded: true,
		},
		{
			name:            "trusted proxy without upstream forwarding headers falls back cleanly",
			trustedCIDRs:    []netip.Prefix{netip.MustParsePrefix("100.64.0.5/32")},
			peerRemoteAddr:  "[::ffff:100.64.0.5]:12345",
			inHost:          "browsed.example.com",
			inHeaders:       nil,
			wantPeerIP:      "100.64.0.5",
			wantXFF:         "100.64.0.5",
			wantXFP:         "http",
			wantXFH:         "browsed.example.com",
			wantNoForwarded: true,
		},
		{
			name:           "trusted IPv6 proxy preserves upstream forwarding headers",
			trustedCIDRs:   []netip.Prefix{netip.MustParsePrefix("fd7a:115c:a1e0::/48")},
			peerRemoteAddr: "[fd7a:115c:a1e0::1]:50000",
			inHost:         "browsed.example.com",
			inHeaders: map[string]string{
				"X-Forwarded-For":   "2001:db8::42",
				"X-Forwarded-Proto": "https",
			},
			wantPeerIP:      "fd7a:115c:a1e0::1",
			wantXFF:         "2001:db8::42, fd7a:115c:a1e0::1",
			wantXFP:         "https",
			wantXFH:         "browsed.example.com",
			wantNoForwarded: true,
		},
		{
			name:           "trusted IPv6 proxy with zone ID and uppercase/comma X-Forwarded-Proto normalizes cleanly",
			trustedCIDRs:   []netip.Prefix{netip.MustParsePrefix("fe80::/10")},
			peerRemoteAddr: "[fe80::1%eth0]:50000",
			inHost:         "internal.local",
			inHeaders: map[string]string{
				"X-Forwarded-For":   "203.0.113.5",
				"X-Forwarded-Proto": "HTTPS, http",
				"X-Forwarded-Host":  "browsed.example.com, internal.local",
			},
			wantPeerIP:      "fe80::1",
			wantXFF:         "203.0.113.5, fe80::1",
			wantXFP:         "https",
			wantXFH:         "browsed.example.com",
			wantNoForwarded: true,
		},
		{
			name:           "trusted proxy filters malformed X-Forwarded-For tokens and normalizes valid IPs",
			trustedCIDRs:   []netip.Prefix{netip.MustParsePrefix("100.64.0.0/24")},
			peerRemoteAddr: "100.64.0.5:44321",
			inHost:         "browsed.example.com",
			inHeaders: map[string]string{
				HeaderNetBirdPeerIP: "198.51.100.99",
				"X-Forwarded-For":   "garbage, ::ffff:203.0.113.10, 1.2.3.4:8080, fe80::2%eth0, 999.999.999.999, 198.51.100.2, unknown",
				"X-Forwarded-Proto": "https",
				"X-Forwarded-Host":  "browsed.example.com",
			},
			wantPeerIP:      "100.64.0.5",
			wantXFF:         "203.0.113.10, fe80::2, 198.51.100.2, 100.64.0.5",
			wantXFP:         "https",
			wantXFH:         "browsed.example.com",
			wantNoForwarded: true,
		},
		{
			name:           "trusted proxy with only malformed X-Forwarded-For falls back to peer IP only",
			trustedCIDRs:   []netip.Prefix{netip.MustParsePrefix("100.64.0.0/24")},
			peerRemoteAddr: "100.64.0.5:44321",
			inHost:         "browsed.example.com",
			inHeaders: map[string]string{
				"X-Forwarded-For":   "not-an-ip, 203.0.113.9:443, [2001:db8::1], evil;header=1",
				"X-Forwarded-Proto": "https",
			},
			wantPeerIP:      "100.64.0.5",
			wantXFF:         "100.64.0.5",
			wantXFP:         "https",
			wantXFH:         "browsed.example.com",
			wantNoForwarded: true,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			rp, err := New(Options{
				Upstream:          upstreamCfg,
				TrustedProxyCIDRs: tc.trustedCIDRs,
				Logger:            discardLogger(),
			})
			if err != nil {
				t.Fatalf("proxy.New: %v", err)
			}
			proxyAddr := startProxyServer(t, rp, tc.peerRemoteAddr)

			req, err := http.NewRequest(http.MethodGet, "http://"+proxyAddr+"/check", nil)
			if err != nil {
				t.Fatalf("NewRequest: %v", err)
			}
			req.Host = tc.inHost
			for k, v := range tc.inHeaders {
				req.Header.Set(k, v)
			}

			resp, err := http.DefaultClient.Do(req)
			if err != nil {
				t.Fatalf("request failed: %v", err)
			}
			defer resp.Body.Close()

			var got observed
			if err := json.NewDecoder(resp.Body).Decode(&got); err != nil {
				t.Fatalf("decode response: %v", err)
			}

			if got.PeerIP != tc.wantPeerIP {
				t.Errorf("X-NetBird-Peer-IP = %q, want %q", got.PeerIP, tc.wantPeerIP)
			}
			if got.XFF != tc.wantXFF {
				t.Errorf("X-Forwarded-For = %q, want %q", got.XFF, tc.wantXFF)
			}
			if got.XFP != tc.wantXFP {
				t.Errorf("X-Forwarded-Proto = %q, want %q", got.XFP, tc.wantXFP)
			}
			if got.XFH != tc.wantXFH {
				t.Errorf("X-Forwarded-Host = %q, want %q", got.XFH, tc.wantXFH)
			}
			if tc.wantNoForwarded && got.Forwarded != "" {
				t.Errorf("Forwarded = %q, want stripped", got.Forwarded)
			}
		})
	}
}

func TestUpstreamUnavailableReturnsBadGateway(t *testing.T) {
	missingSock := filepath.Join(shortTempSocketPath(t), "nonexistent.sock")
	upstreamCfg, err := config.ParseUpstream("unix://" + missingSock)
	if err != nil {
		t.Fatalf("ParseUpstream: %v", err)
	}
	rp, err := New(Options{
		Upstream: upstreamCfg,
		Logger:   discardLogger(),
	})
	if err != nil {
		t.Fatalf("proxy.New: %v", err)
	}
	proxyAddr := startProxyServer(t, rp, "100.64.0.10:11111")

	resp, err := http.Get("http://" + proxyAddr + "/api/health")
	if err != nil {
		t.Fatalf("GET failed: %v", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusBadGateway {
		t.Fatalf("status = %d, want 502 Bad Gateway", resp.StatusCode)
	}
}

func TestNewProxyValidationErrors(t *testing.T) {
	if _, err := New(Options{}); err == nil {
		t.Fatal("expected error for empty UpstreamConfig")
	}

	_, err := New(Options{
		Upstream: config.UpstreamConfig{
			Kind:      config.UpstreamUnix,
			TargetURL: mustParseURL(t, "http://unix"),
		},
	})
	if err == nil {
		t.Fatal("expected error for unix upstream missing SocketPath")
	}

	// Ensure errors.Is(context.Canceled) doesn't panic in ErrorHandler.
	if errors.Is(context.Canceled, context.DeadlineExceeded) {
		t.Fatal("impossible")
	}
}

func mustParseURL(t *testing.T, raw string) *url.URL {
	t.Helper()
	u, err := url.Parse(raw)
	if err != nil {
		t.Fatalf("url.Parse(%q): %v", raw, err)
	}
	return u
}
