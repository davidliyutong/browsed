package config

import (
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/netip"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"
)

const (
	DefaultHostname        = "browsed-console"
	DefaultStateDir        = "/var/lib/netbird"
	DefaultListenAddr      = ":80"
	DefaultUpstreamURL     = "unix:///run/console/http.sock"
	DefaultLogLevel        = "info"
	DefaultStartTimeout    = 60 * time.Second
	DefaultShutdownTimeout = 15 * time.Second
)

// UpstreamKind identifies how nb-ingress connects to the console backend.
type UpstreamKind string

const (
	UpstreamUnix UpstreamKind = "unix"
	UpstreamHTTP UpstreamKind = "http"
)

// UpstreamConfig holds a validated upstream target for the reverse proxy.
type UpstreamConfig struct {
	Raw        string
	Kind       UpstreamKind
	SocketPath string
	TargetURL  *url.URL
}

// Config holds the validated runtime configuration for nb-ingress.
type Config struct {
	SetupKey            string
	PersistedPrivateKey string
	ManagementURL       string
	Hostname            string
	StateDir            string
	ConfigPath          string
	StatePath           string
	ListenAddr          string
	Upstream            UpstreamConfig
	TrustedProxyCIDRs   []netip.Prefix
	LogLevel            string
	StartTimeout        time.Duration
	ShutdownTimeout     time.Duration
}

// EnvSource abstracts environment access so tests can exercise config loading
// without mutating process-global state concurrently.
type EnvSource struct {
	Getenv   func(string) string
	Unsetenv func(string) error
	ReadFile func(string) ([]byte, error)
}

func defaultEnvSource() EnvSource {
	return EnvSource{
		Getenv:   os.Getenv,
		Unsetenv: os.Unsetenv,
		ReadFile: os.ReadFile,
	}
}

// LoadFromEnv loads and validates nb-ingress configuration from the process environment.
// It clears NB_SETUP_KEY from the process environment after reading so credentials do not
// linger in environment variables.
func LoadFromEnv() (Config, error) {
	return Load(defaultEnvSource())
}

// Load parses and validates nb-ingress configuration from the given EnvSource.
func Load(env EnvSource) (Config, error) {
	if env.Getenv == nil {
		env.Getenv = os.Getenv
	}
	if env.Unsetenv == nil {
		env.Unsetenv = os.Unsetenv
	}
	if env.ReadFile == nil {
		env.ReadFile = os.ReadFile
	}

	stateDir := strings.TrimSpace(env.Getenv("NB_STATE_DIR"))
	if stateDir == "" {
		stateDir = DefaultStateDir
	}
	stateDir = filepath.Clean(stateDir)
	configPath := filepath.Join(stateDir, "config.json")
	statePath := filepath.Join(stateDir, "state.json")

	// Read setup key, preferring NB_SETUP_KEY_FILE over NB_SETUP_KEY.
	// Always clear NB_SETUP_KEY from the environment after reading (even if whitespace-only).
	setupKeyFile := strings.TrimSpace(env.Getenv("NB_SETUP_KEY_FILE"))
	rawEnvVal := env.Getenv("NB_SETUP_KEY")
	rawEnvSetupKey := strings.TrimSpace(rawEnvVal)
	if rawEnvVal != "" {
		if err := env.Unsetenv("NB_SETUP_KEY"); err != nil {
			return Config{}, fmt.Errorf("clear NB_SETUP_KEY from environment: %w", err)
		}
	}

	var setupKey string
	var persistedPrivateKey string
	switch {
	case setupKeyFile != "":
		data, err := env.ReadFile(setupKeyFile)
		if err != nil {
			return Config{}, fmt.Errorf("read NB_SETUP_KEY_FILE %q: %w", setupKeyFile, err)
		}
		setupKey = strings.TrimSpace(string(data))
		if setupKey == "" {
			return Config{}, fmt.Errorf("NB_SETUP_KEY_FILE %q is empty", setupKeyFile)
		}
	case rawEnvSetupKey != "":
		setupKey = rawEnvSetupKey
	default:
		key, err := readPersistedPrivateKey(configPath, env.ReadFile)
		if err != nil {
			return Config{}, fmt.Errorf("NB_SETUP_KEY_FILE or NB_SETUP_KEY is required (no usable persisted NetBird identity at %q: %w)", configPath, err)
		}
		persistedPrivateKey = key
	}

	managementURL := strings.TrimSpace(env.Getenv("NB_MANAGEMENT_URL"))
	if managementURL != "" {
		if err := validateManagementURL(managementURL); err != nil {
			return Config{}, fmt.Errorf("invalid NB_MANAGEMENT_URL: %w", err)
		}
	}

	hostname := strings.TrimSpace(env.Getenv("NB_HOSTNAME"))
	if hostname == "" {
		hostname = DefaultHostname
	}
	if err := validateHostname(hostname); err != nil {
		return Config{}, fmt.Errorf("invalid NB_HOSTNAME: %w", err)
	}

	listenAddr := strings.TrimSpace(env.Getenv("INGRESS_LISTEN_ADDR"))
	if listenAddr == "" {
		listenAddr = DefaultListenAddr
	}
	if err := validateListenAddr(listenAddr); err != nil {
		return Config{}, fmt.Errorf("invalid INGRESS_LISTEN_ADDR: %w", err)
	}

	rawUpstream := strings.TrimSpace(env.Getenv("UPSTREAM_URL"))
	if rawUpstream == "" {
		rawUpstream = DefaultUpstreamURL
	}
	upstream, err := ParseUpstream(rawUpstream)
	if err != nil {
		return Config{}, fmt.Errorf("invalid UPSTREAM_URL: %w", err)
	}

	trustedCIDRs, err := ParseTrustedProxyCIDRs(env.Getenv("TRUSTED_PROXY_CIDRS"))
	if err != nil {
		return Config{}, fmt.Errorf("invalid TRUSTED_PROXY_CIDRS: %w", err)
	}

	logLevel := strings.ToLower(strings.TrimSpace(env.Getenv("NB_LOG_LEVEL")))
	if logLevel == "" {
		logLevel = DefaultLogLevel
	}
	if err := validateLogLevel(logLevel); err != nil {
		return Config{}, fmt.Errorf("invalid NB_LOG_LEVEL: %w", err)
	}

	startTimeout, err := parsePositiveDuration(env.Getenv("NB_START_TIMEOUT"), DefaultStartTimeout)
	if err != nil {
		return Config{}, fmt.Errorf("invalid NB_START_TIMEOUT: %w", err)
	}

	shutdownTimeout, err := parsePositiveDuration(env.Getenv("SHUTDOWN_TIMEOUT"), DefaultShutdownTimeout)
	if err != nil {
		return Config{}, fmt.Errorf("invalid SHUTDOWN_TIMEOUT: %w", err)
	}

	return Config{
		SetupKey:            setupKey,
		PersistedPrivateKey: persistedPrivateKey,
		ManagementURL:       managementURL,
		Hostname:            hostname,
		StateDir:            stateDir,
		ConfigPath:          configPath,
		StatePath:           statePath,
		ListenAddr:          listenAddr,
		Upstream:            upstream,
		TrustedProxyCIDRs:   trustedCIDRs,
		LogLevel:            logLevel,
		StartTimeout:        startTimeout,
		ShutdownTimeout:     shutdownTimeout,
	}, nil
}

// ParseUpstream validates and parses a unix:// or http(s):// upstream URL.
func ParseUpstream(raw string) (UpstreamConfig, error) {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return UpstreamConfig{}, errors.New("upstream URL must not be empty")
	}

	u, err := url.Parse(raw)
	if err != nil {
		return UpstreamConfig{}, fmt.Errorf("parse URL %q: %w", raw, err)
	}

	switch u.Scheme {
	case "unix":
		if u.Host != "" {
			return UpstreamConfig{}, fmt.Errorf("unix upstream %q must use an absolute path like unix:///run/console/http.sock", raw)
		}
		if u.RawQuery != "" || u.Fragment != "" {
			return UpstreamConfig{}, fmt.Errorf("unix upstream %q must not include query or fragment", raw)
		}
		sockPath := u.Path
		if sockPath == "" {
			sockPath = u.Opaque
		}
		if sockPath == "" || !filepath.IsAbs(sockPath) {
			return UpstreamConfig{}, fmt.Errorf("unix upstream %q must specify an absolute socket path", raw)
		}
		return UpstreamConfig{
			Raw:        raw,
			Kind:       UpstreamUnix,
			SocketPath: filepath.Clean(sockPath),
			TargetURL: &url.URL{
				Scheme: "http",
				Host:   "unix",
			},
		}, nil

	case "http", "https":
		if u.Host == "" || u.Hostname() == "" {
			return UpstreamConfig{}, fmt.Errorf("http upstream %q must include a host", raw)
		}
		if u.Fragment != "" {
			return UpstreamConfig{}, fmt.Errorf("http upstream %q must not include a fragment", raw)
		}
		if portStr := u.Port(); portStr != "" {
			if err := validatePort(portStr); err != nil {
				return UpstreamConfig{}, fmt.Errorf("http upstream %q: %w", raw, err)
			}
		}
		return UpstreamConfig{
			Raw:       raw,
			Kind:      UpstreamHTTP,
			TargetURL: u,
		}, nil

	default:
		return UpstreamConfig{}, fmt.Errorf("unsupported scheme %q (expected unix, http, or https)", u.Scheme)
	}
}

// ParseTrustedProxyCIDRs parses a comma-separated list of CIDRs (or single IP addresses).
func ParseTrustedProxyCIDRs(raw string) ([]netip.Prefix, error) {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return nil, nil
	}

	parts := strings.Split(raw, ",")
	prefixes := make([]netip.Prefix, 0, len(parts))
	for _, part := range parts {
		token := strings.TrimSpace(part)
		if token == "" {
			continue
		}
		if strings.Contains(token, "/") {
			p, err := netip.ParsePrefix(token)
			if err != nil {
				return nil, fmt.Errorf("parse CIDR %q: %w", token, err)
			}
			// Normalize IPv4-mapped IPv6 prefixes (only when prefix length >= 96, otherwise
			// unmapping would silently widen an IPv6 prefix into 0.0.0.0/0!) and mask host bits.
			addr := p.Addr()
			if addr.Is4In6() && p.Bits() >= 96 {
				p = netip.PrefixFrom(addr.Unmap(), p.Bits()-96)
			}
			prefixes = append(prefixes, p.Masked())
			continue
		}

		addr, err := netip.ParseAddr(token)
		if err != nil {
			return nil, fmt.Errorf("parse IP/CIDR %q: %w", token, err)
		}
		addr = addr.Unmap()
		prefixes = append(prefixes, netip.PrefixFrom(addr, addr.BitLen()))
	}
	return prefixes, nil
}

// ContainsTrustedProxy reports whether addr matches any configured trusted proxy CIDR.
func ContainsTrustedProxy(prefixes []netip.Prefix, addr netip.Addr) bool {
	if !addr.IsValid() || len(prefixes) == 0 {
		return false
	}
	addr = addr.Unmap()
	for _, prefix := range prefixes {
		if prefix.Contains(addr) {
			return true
		}
	}
	return false
}

type persistedNetBirdConfig struct {
	PrivateKey string `json:"PrivateKey"`
}

func readPersistedPrivateKey(configPath string, readFile func(string) ([]byte, error)) (string, error) {
	data, err := readFile(configPath)
	if err != nil {
		return "", err
	}
	var cfg persistedNetBirdConfig
	if err := json.Unmarshal(data, &cfg); err != nil {
		return "", fmt.Errorf("parse persisted config: %w", err)
	}
	key := strings.TrimSpace(cfg.PrivateKey)
	if key == "" {
		return "", errors.New("persisted config has empty PrivateKey")
	}
	return key, nil
}

func validateManagementURL(raw string) error {
	u, err := url.Parse(raw)
	if err != nil {
		return err
	}
	if u.Scheme != "http" && u.Scheme != "https" {
		return fmt.Errorf("unsupported scheme %q (expected http or https)", u.Scheme)
	}
	if u.Host == "" || u.Hostname() == "" {
		return errors.New("host is required")
	}
	if u.Fragment != "" {
		return errors.New("must not include a fragment")
	}
	if portStr := u.Port(); portStr != "" {
		if err := validatePort(portStr); err != nil {
			return err
		}
	}
	return nil
}

func validateHostname(hostname string) error {
	if hostname == "" {
		return errors.New("hostname must not be empty")
	}
	if len(hostname) > 253 {
		return fmt.Errorf("hostname %q exceeds 253 bytes", hostname)
	}
	for _, r := range hostname {
		if r <= 0x20 || r == 0x7f {
			return fmt.Errorf("hostname %q contains whitespace or control characters", hostname)
		}
	}
	return nil
}

func validateListenAddr(addr string) error {
	_, portStr, err := net.SplitHostPort(addr)
	if err != nil {
		return fmt.Errorf("must be host:port or :port (%w)", err)
	}
	return validatePort(portStr)
}

func validatePort(portStr string) error {
	port, err := strconv.Atoi(portStr)
	if err != nil || port < 1 || port > 65535 {
		return fmt.Errorf("invalid TCP port %q (expected 1..65535)", portStr)
	}
	return nil
}

func validateLogLevel(level string) error {
	switch level {
	case "panic", "fatal", "error", "warn", "warning", "info", "debug", "trace":
		return nil
	default:
		return fmt.Errorf("unsupported log level %q", level)
	}
}

func parsePositiveDuration(raw string, fallback time.Duration) (time.Duration, error) {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return fallback, nil
	}
	d, err := time.ParseDuration(raw)
	if err != nil {
		return 0, err
	}
	if d <= 0 {
		return 0, fmt.Errorf("duration must be positive, got %s", d)
	}
	return d, nil
}
