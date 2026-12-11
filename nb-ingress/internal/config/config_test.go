package config

import (
	"net/netip"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

type mapEnv struct {
	vals    map[string]string
	unset   []string
	files   map[string][]byte
	readErr map[string]error
}

func (m *mapEnv) source() EnvSource {
	return EnvSource{
		Getenv: func(k string) string {
			return m.vals[k]
		},
		Unsetenv: func(k string) error {
			m.unset = append(m.unset, k)
			delete(m.vals, k)
			return nil
		},
		ReadFile: func(path string) ([]byte, error) {
			if err, ok := m.readErr[path]; ok {
				return nil, err
			}
			if data, ok := m.files[path]; ok {
				return data, nil
			}
			return nil, os.ErrNotExist
		},
	}
}

func TestLoadDefaultsAndClearEnv(t *testing.T) {
	env := &mapEnv{
		vals: map[string]string{
			"NB_SETUP_KEY": "  TEST-SETUP-KEY-123  ",
		},
	}

	cfg, err := Load(env.source())
	if err != nil {
		t.Fatalf("Load() unexpected error: %v", err)
	}

	if cfg.SetupKey != "TEST-SETUP-KEY-123" {
		t.Errorf("SetupKey = %q, want %q", cfg.SetupKey, "TEST-SETUP-KEY-123")
	}
	if cfg.PersistedPrivateKey != "" {
		t.Errorf("PersistedPrivateKey = %q, want empty", cfg.PersistedPrivateKey)
	}
	if _, stillSet := env.vals["NB_SETUP_KEY"]; stillSet {
		t.Errorf("NB_SETUP_KEY was not cleared from env")
	}
	if cfg.Hostname != DefaultHostname {
		t.Errorf("Hostname = %q, want %q", cfg.Hostname, DefaultHostname)
	}
	if cfg.StateDir != DefaultStateDir {
		t.Errorf("StateDir = %q, want %q", cfg.StateDir, DefaultStateDir)
	}
	if cfg.ConfigPath != filepath.Join(DefaultStateDir, "config.json") {
		t.Errorf("ConfigPath = %q, want %q", cfg.ConfigPath, filepath.Join(DefaultStateDir, "config.json"))
	}
	if cfg.StatePath != filepath.Join(DefaultStateDir, "state.json") {
		t.Errorf("StatePath = %q, want %q", cfg.StatePath, filepath.Join(DefaultStateDir, "state.json"))
	}
	if cfg.ListenAddr != DefaultListenAddr {
		t.Errorf("ListenAddr = %q, want %q", cfg.ListenAddr, DefaultListenAddr)
	}
	if cfg.Upstream.Kind != UpstreamUnix || cfg.Upstream.SocketPath != "/run/console/http.sock" {
		t.Errorf("Upstream = %+v, want unix:///run/console/http.sock", cfg.Upstream)
	}
	if len(cfg.TrustedProxyCIDRs) != 0 {
		t.Errorf("TrustedProxyCIDRs = %v, want empty", cfg.TrustedProxyCIDRs)
	}
	if cfg.LogLevel != DefaultLogLevel {
		t.Errorf("LogLevel = %q, want %q", cfg.LogLevel, DefaultLogLevel)
	}
	if cfg.StartTimeout != DefaultStartTimeout || cfg.ShutdownTimeout != DefaultShutdownTimeout {
		t.Errorf("timeouts = (%s, %s), want (%s, %s)", cfg.StartTimeout, cfg.ShutdownTimeout, DefaultStartTimeout, DefaultShutdownTimeout)
	}
}

func TestLoadFromEnvClearsProcessEnv(t *testing.T) {
	t.Setenv("NB_SETUP_KEY", "process-secret-key")
	t.Setenv("NB_SETUP_KEY_FILE", "")
	t.Setenv("NB_STATE_DIR", t.TempDir())
	t.Setenv("NB_MANAGEMENT_URL", "")
	t.Setenv("NB_HOSTNAME", "")
	t.Setenv("INGRESS_LISTEN_ADDR", "")
	t.Setenv("UPSTREAM_URL", "")
	t.Setenv("TRUSTED_PROXY_CIDRS", "")

	cfg, err := LoadFromEnv()
	if err != nil {
		t.Fatalf("LoadFromEnv() unexpected error: %v", err)
	}
	if cfg.SetupKey != "process-secret-key" {
		t.Errorf("SetupKey = %q, want %q", cfg.SetupKey, "process-secret-key")
	}
	if got := os.Getenv("NB_SETUP_KEY"); got != "" {
		t.Errorf("process env NB_SETUP_KEY = %q, want cleared empty string", got)
	}
}

func TestLoadPrefersSetupKeyFileAndClearsEnv(t *testing.T) {
	dir := t.TempDir()
	keyFile := filepath.Join(dir, "setup-key")
	if err := os.WriteFile(keyFile, []byte("file-secret-key\n"), 0o600); err != nil {
		t.Fatalf("write key file: %v", err)
	}

	t.Setenv("NB_SETUP_KEY", "env-secret-should-be-ignored")
	t.Setenv("NB_SETUP_KEY_FILE", keyFile)
	t.Setenv("NB_STATE_DIR", dir)

	cfg, err := LoadFromEnv()
	if err != nil {
		t.Fatalf("LoadFromEnv() unexpected error: %v", err)
	}
	if cfg.SetupKey != "file-secret-key" {
		t.Errorf("SetupKey = %q, want %q", cfg.SetupKey, "file-secret-key")
	}
	if got := os.Getenv("NB_SETUP_KEY"); got != "" {
		t.Errorf("NB_SETUP_KEY should be cleared even when NB_SETUP_KEY_FILE is used, got %q", got)
	}
}

func TestLoadSetupKeyFileErrors(t *testing.T) {
	t.Run("missing file fails closed", func(t *testing.T) {
		env := &mapEnv{
			vals: map[string]string{
				"NB_SETUP_KEY_FILE": "/run/secrets/does-not-exist",
			},
		}
		if _, err := Load(env.source()); err == nil {
			t.Fatal("expected error for missing NB_SETUP_KEY_FILE, got nil")
		}
	})

	t.Run("empty file fails closed", func(t *testing.T) {
		env := &mapEnv{
			vals: map[string]string{
				"NB_SETUP_KEY_FILE": "/run/secrets/empty",
			},
			files: map[string][]byte{
				"/run/secrets/empty": []byte("   \n\t "),
			},
		}
		if _, err := Load(env.source()); err == nil {
			t.Fatal("expected error for empty NB_SETUP_KEY_FILE, got nil")
		}
	})
}

func TestLoadPersistedIdentityFallback(t *testing.T) {
	t.Run("no setup key and no persisted config fails closed", func(t *testing.T) {
		env := &mapEnv{
			vals: map[string]string{
				"NB_STATE_DIR": "/var/lib/netbird",
			},
		}
		_, err := Load(env.source())
		if err == nil {
			t.Fatal("expected fail-closed error when no setup key or persisted config exists")
		}
		if !strings.Contains(err.Error(), "NB_SETUP_KEY") {
			t.Errorf("error %q should mention NB_SETUP_KEY", err.Error())
		}
	})

	t.Run("corrupt persisted config fails closed", func(t *testing.T) {
		env := &mapEnv{
			vals: map[string]string{
				"NB_STATE_DIR": "/var/lib/netbird",
			},
			files: map[string][]byte{
				"/var/lib/netbird/config.json": []byte("{not-json"),
			},
		}
		if _, err := Load(env.source()); err == nil {
			t.Fatal("expected fail-closed error for corrupt persisted config")
		}
	})

	t.Run("empty PrivateKey in persisted config fails closed", func(t *testing.T) {
		env := &mapEnv{
			vals: map[string]string{
				"NB_STATE_DIR": "/var/lib/netbird",
			},
			files: map[string][]byte{
				"/var/lib/netbird/config.json": []byte(`{"PrivateKey":""}`),
			},
		}
		if _, err := Load(env.source()); err == nil {
			t.Fatal("expected fail-closed error for empty PrivateKey")
		}
	})

	t.Run("valid persisted config allows restart without setup key", func(t *testing.T) {
		env := &mapEnv{
			vals: map[string]string{
				"NB_STATE_DIR": "/data/nb",
			},
			files: map[string][]byte{
				"/data/nb/config.json": []byte(`{"PrivateKey":"persisted-wg-key-base64"}`),
			},
		}
		cfg, err := Load(env.source())
		if err != nil {
			t.Fatalf("Load() unexpected error: %v", err)
		}
		if cfg.SetupKey != "" {
			t.Errorf("SetupKey = %q, want empty", cfg.SetupKey)
		}
		if cfg.PersistedPrivateKey != "persisted-wg-key-base64" {
			t.Errorf("PersistedPrivateKey = %q, want %q", cfg.PersistedPrivateKey, "persisted-wg-key-base64")
		}
		if cfg.ConfigPath != "/data/nb/config.json" || cfg.StatePath != "/data/nb/state.json" {
			t.Errorf("paths = (%q, %q)", cfg.ConfigPath, cfg.StatePath)
		}
	})
}

func TestLoadCustomValues(t *testing.T) {
	env := &mapEnv{
		vals: map[string]string{
			"NB_SETUP_KEY":        "k1",
			"NB_MANAGEMENT_URL":   "https://nb.internal.example.com:443",
			"NB_HOSTNAME":         "browsed-eu-west",
			"NB_STATE_DIR":        "/custom/state/",
			"INGRESS_LISTEN_ADDR": ":8080",
			"UPSTREAM_URL":        "http://127.0.0.1:3000/base",
			"TRUSTED_PROXY_CIDRS": "100.64.0.0/10, 10.2.3.4, fd7a:115c:a1e0::/48",
			"NB_LOG_LEVEL":        "DEBUG",
			"NB_START_TIMEOUT":    "45s",
			"SHUTDOWN_TIMEOUT":    "5s",
		},
	}

	cfg, err := Load(env.source())
	if err != nil {
		t.Fatalf("Load() unexpected error: %v", err)
	}
	if cfg.ManagementURL != "https://nb.internal.example.com:443" {
		t.Errorf("ManagementURL = %q", cfg.ManagementURL)
	}
	if cfg.Hostname != "browsed-eu-west" {
		t.Errorf("Hostname = %q", cfg.Hostname)
	}
	if cfg.StateDir != "/custom/state" || cfg.ConfigPath != "/custom/state/config.json" || cfg.StatePath != "/custom/state/state.json" {
		t.Errorf("state paths = (%q, %q, %q)", cfg.StateDir, cfg.ConfigPath, cfg.StatePath)
	}
	if cfg.ListenAddr != ":8080" {
		t.Errorf("ListenAddr = %q", cfg.ListenAddr)
	}
	if cfg.Upstream.Kind != UpstreamHTTP || cfg.Upstream.TargetURL.String() != "http://127.0.0.1:3000/base" {
		t.Errorf("Upstream = %+v", cfg.Upstream)
	}
	if len(cfg.TrustedProxyCIDRs) != 3 {
		t.Fatalf("TrustedProxyCIDRs len = %d, want 3", len(cfg.TrustedProxyCIDRs))
	}
	if !ContainsTrustedProxy(cfg.TrustedProxyCIDRs, netip.MustParseAddr("100.64.12.34")) {
		t.Error("expected 100.64.12.34 to match 100.64.0.0/10")
	}
	if !ContainsTrustedProxy(cfg.TrustedProxyCIDRs, netip.MustParseAddr("::ffff:10.2.3.4")) {
		t.Error("expected IPv4-mapped ::ffff:10.2.3.4 to match 10.2.3.4/32")
	}
	if !ContainsTrustedProxy(cfg.TrustedProxyCIDRs, netip.MustParseAddr("fd7a:115c:a1e0::42")) {
		t.Error("expected fd7a:115c:a1e0::42 to match IPv6 CIDR")
	}
	if ContainsTrustedProxy(cfg.TrustedProxyCIDRs, netip.MustParseAddr("192.168.1.1")) {
		t.Error("did not expect 192.168.1.1 to match trusted CIDRs")
	}
	if cfg.LogLevel != "debug" {
		t.Errorf("LogLevel = %q, want debug", cfg.LogLevel)
	}
	if cfg.StartTimeout != 45*time.Second || cfg.ShutdownTimeout != 5*time.Second {
		t.Errorf("timeouts = (%s, %s)", cfg.StartTimeout, cfg.ShutdownTimeout)
	}
}

func TestLoadValidationErrors(t *testing.T) {
	cases := []struct {
		name string
		env  map[string]string
	}{
		{
			name: "invalid management URL scheme",
			env:  map[string]string{"NB_SETUP_KEY": "k", "NB_MANAGEMENT_URL": "ftp://mgmt.example.com"},
		},
		{
			name: "management URL missing host",
			env:  map[string]string{"NB_SETUP_KEY": "k", "NB_MANAGEMENT_URL": "https://"},
		},
		{
			name: "management URL invalid port",
			env:  map[string]string{"NB_SETUP_KEY": "k", "NB_MANAGEMENT_URL": "https://mgmt.example.com:99999"},
		},
		{
			name: "management URL with fragment",
			env:  map[string]string{"NB_SETUP_KEY": "k", "NB_MANAGEMENT_URL": "https://mgmt.example.com#frag"},
		},
		{
			name: "hostname exceeds 253 bytes",
			env:  map[string]string{"NB_SETUP_KEY": "k", "NB_HOSTNAME": strings.Repeat("a", 254)},
		},
		{
			name: "hostname with space",
			env:  map[string]string{"NB_SETUP_KEY": "k", "NB_HOSTNAME": "bad host"},
		},
		{
			name: "listen addr missing colon",
			env:  map[string]string{"NB_SETUP_KEY": "k", "INGRESS_LISTEN_ADDR": "80"},
		},
		{
			name: "listen addr port zero",
			env:  map[string]string{"NB_SETUP_KEY": "k", "INGRESS_LISTEN_ADDR": ":0"},
		},
		{
			name: "listen addr port out of range",
			env:  map[string]string{"NB_SETUP_KEY": "k", "INGRESS_LISTEN_ADDR": ":70000"},
		},
		{
			name: "upstream unsupported scheme",
			env:  map[string]string{"NB_SETUP_KEY": "k", "UPSTREAM_URL": "tcp://127.0.0.1:8080"},
		},
		{
			name: "upstream unix relative path",
			env:  map[string]string{"NB_SETUP_KEY": "k", "UPSTREAM_URL": "unix://run/console/http.sock"},
		},
		{
			name: "upstream unix empty path",
			env:  map[string]string{"NB_SETUP_KEY": "k", "UPSTREAM_URL": "unix://"},
		},
		{
			name: "upstream unix with query",
			env:  map[string]string{"NB_SETUP_KEY": "k", "UPSTREAM_URL": "unix:///run/console/http.sock?foo=bar"},
		},
		{
			name: "upstream http missing host",
			env:  map[string]string{"NB_SETUP_KEY": "k", "UPSTREAM_URL": "http://"},
		},
		{
			name: "upstream http invalid port",
			env:  map[string]string{"NB_SETUP_KEY": "k", "UPSTREAM_URL": "http://127.0.0.1:99999"},
		},
		{
			name: "invalid trusted proxy CIDR",
			env:  map[string]string{"NB_SETUP_KEY": "k", "TRUSTED_PROXY_CIDRS": "100.64.0.0/10,not-a-cidr"},
		},
		{
			name: "invalid trusted proxy prefix length",
			env:  map[string]string{"NB_SETUP_KEY": "k", "TRUSTED_PROXY_CIDRS": "100.64.0.0/99"},
		},
		{
			name: "invalid log level",
			env:  map[string]string{"NB_SETUP_KEY": "k", "NB_LOG_LEVEL": "verbose"},
		},
		{
			name: "non-positive start timeout",
			env:  map[string]string{"NB_SETUP_KEY": "k", "NB_START_TIMEOUT": "0s"},
		},
		{
			name: "negative shutdown timeout",
			env:  map[string]string{"NB_SETUP_KEY": "k", "SHUTDOWN_TIMEOUT": "-5s"},
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			env := &mapEnv{vals: tc.env}
			if _, err := Load(env.source()); err == nil {
				t.Fatalf("expected error for case %q, got nil", tc.name)
			}
		})
	}
}

func TestParseTrustedProxyCIDRsShort4In6DoesNotWidenToAllIPv4(t *testing.T) {
	prefixes, err := ParseTrustedProxyCIDRs("::ffff:100.64.0.0/80, ::ffff:100.64.0.0/106")
	if err != nil {
		t.Fatalf("ParseTrustedProxyCIDRs: %v", err)
	}
	if len(prefixes) != 2 {
		t.Fatalf("len(prefixes) = %d, want 2", len(prefixes))
	}
	// ::ffff:100.64.0.0/80 must stay an IPv6 /80 prefix and NEVER become 0.0.0.0/0.
	if ContainsTrustedProxy(prefixes, netip.MustParseAddr("192.0.2.1")) {
		t.Fatal("unrelated IPv4 192.0.2.1 matched ::ffff:100.64.0.0/80 — CIDR widened to 0.0.0.0/0!")
	}
	// ::ffff:100.64.0.0/106 normalizes cleanly to 100.64.0.0/10.
	if !ContainsTrustedProxy(prefixes, netip.MustParseAddr("100.64.5.6")) {
		t.Fatal("expected 100.64.5.6 to match ::ffff:100.64.0.0/106")
	}
}

func TestLoadClearsWhitespaceOnlySetupKeyEnv(t *testing.T) {
	env := &mapEnv{
		vals: map[string]string{
			"NB_SETUP_KEY": "   ",
			"NB_STATE_DIR": "/data/nb",
		},
		files: map[string][]byte{
			"/data/nb/config.json": []byte(`{"PrivateKey":"persisted-key"}`),
		},
	}
	if _, err := Load(env.source()); err != nil {
		t.Fatalf("Load() unexpected error: %v", err)
	}
	if _, stillSet := env.vals["NB_SETUP_KEY"]; stillSet {
		t.Fatal("whitespace-only NB_SETUP_KEY was not cleared from env")
	}
}
