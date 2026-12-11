package netbird

import (
	"context"
	"encoding/json"
	"io"
	"os"
	"path/filepath"
	"testing"

	"github.com/davidliyutong/browsed/nb-ingress/internal/config"
)

func TestBuildEmbedOptionsEnforcesUserspaceAndPersistence(t *testing.T) {
	cfg := config.Config{
		SetupKey:      "TEST-SETUP-KEY",
		ManagementURL: "https://mgmt.example.com:443",
		Hostname:      "browsed-console",
		StateDir:      "/var/lib/netbird",
		ConfigPath:    "/var/lib/netbird/config.json",
		StatePath:     "/var/lib/netbird/state.json",
		LogLevel:      "info",
	}

	opts := BuildEmbedOptions(cfg, io.Discard)
	if opts.DeviceName != "browsed-console" {
		t.Errorf("DeviceName = %q, want browsed-console", opts.DeviceName)
	}
	if opts.SetupKey != "TEST-SETUP-KEY" {
		t.Errorf("SetupKey = %q, want TEST-SETUP-KEY", opts.SetupKey)
	}
	if opts.ManagementURL != "https://mgmt.example.com:443" {
		t.Errorf("ManagementURL = %q", opts.ManagementURL)
	}
	if opts.ConfigPath != "/var/lib/netbird/config.json" {
		t.Errorf("ConfigPath = %q", opts.ConfigPath)
	}
	if opts.StatePath != "/var/lib/netbird/state.json" {
		t.Errorf("StatePath = %q", opts.StatePath)
	}
	if opts.NoUserspace {
		t.Error("NoUserspace must be false so nb-ingress stays in userspace netstack mode")
	}
	if opts.BlockInbound {
		t.Error("BlockInbound must be false so inbound NetBird overlay traffic can reach ListenTCP")
	}
	if !opts.BlockLANAccess {
		t.Error("BlockLANAccess must be true so nb-ingress never routes into host LAN")
	}
}

func TestNewEmbedOverlayRequiresPersistentPaths(t *testing.T) {
	_, err := NewEmbedOverlay(config.Config{
		SetupKey: "TEST-KEY",
		Hostname: "browsed-console",
	}, io.Discard)
	if err == nil {
		t.Fatal("expected error when StateDir/ConfigPath/StatePath are empty")
	}
}

func TestNewEmbedOverlayPersistsIdentityAndReloadsWithoutSetupKey(t *testing.T) {
	stateDir := filepath.Join(t.TempDir(), "nb-state")
	cfg := config.Config{
		SetupKey:      "A2C8E62B-38F5-4553-B31E-DD66C696CEBB",
		ManagementURL: "https://mgmt.example.com:443",
		Hostname:      "browsed-test",
		StateDir:      stateDir,
		ConfigPath:    filepath.Join(stateDir, "config.json"),
		StatePath:     filepath.Join(stateDir, "state.json"),
		LogLevel:      "warn",
	}

	overlay, err := NewEmbedOverlay(cfg, io.Discard)
	if err != nil {
		t.Fatalf("NewEmbedOverlay() initial creation failed: %v", err)
	}

	// ListenTCP before Start must fail closed rather than binding host interfaces.
	if _, err := overlay.ListenTCP(":80"); err == nil {
		t.Fatal("expected ListenTCP on unstarted overlay to fail closed")
	}
	// Stop on unstarted overlay must be a no-op.
	if err := overlay.Stop(context.Background()); err != nil {
		t.Fatalf("Stop on unstarted overlay returned unexpected error: %v", err)
	}

	// Verify config.json was persisted with a generated WireGuard PrivateKey.
	raw, err := os.ReadFile(cfg.ConfigPath)
	if err != nil {
		t.Fatalf("expected persisted config at %q: %v", cfg.ConfigPath, err)
	}
	var first struct {
		PrivateKey string `json:"PrivateKey"`
	}
	if err := json.Unmarshal(raw, &first); err != nil {
		t.Fatalf("parse persisted config: %v", err)
	}
	if first.PrivateKey == "" {
		t.Fatal("expected non-empty PrivateKey in persisted config.json")
	}

	// Simulate restart after removing NB_SETUP_KEY: config.Load must pick up the persisted identity.
	reloadedCfg, err := config.Load(config.EnvSource{
		Getenv: func(k string) string {
			switch k {
			case "NB_STATE_DIR":
				return stateDir
			case "NB_MANAGEMENT_URL":
				return "https://mgmt.example.com:443"
			default:
				return ""
			}
		},
		Unsetenv: func(string) error { return nil },
		ReadFile: os.ReadFile,
	})
	if err != nil {
		t.Fatalf("config.Load() on persisted state failed: %v", err)
	}
	if reloadedCfg.PersistedPrivateKey != first.PrivateKey {
		t.Fatalf("reloaded PrivateKey = %q, want %q", reloadedCfg.PersistedPrivateKey, first.PrivateKey)
	}

	if _, err := NewEmbedOverlay(reloadedCfg, io.Discard); err != nil {
		t.Fatalf("NewEmbedOverlay() with persisted identity failed: %v", err)
	}

	// Verify peer identity did not change across restart.
	rawAfter, err := os.ReadFile(cfg.ConfigPath)
	if err != nil {
		t.Fatalf("read persisted config after restart: %v", err)
	}
	var second struct {
		PrivateKey string `json:"PrivateKey"`
	}
	if err := json.Unmarshal(rawAfter, &second); err != nil {
		t.Fatalf("parse persisted config after restart: %v", err)
	}
	if second.PrivateKey != first.PrivateKey {
		t.Fatalf("PrivateKey changed across restart: got %q, want %q", second.PrivateKey, first.PrivateKey)
	}
}
