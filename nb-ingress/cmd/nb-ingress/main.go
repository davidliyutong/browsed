package main

import (
	"context"
	"log/slog"
	"os"
	"os/signal"
	"syscall"

	"github.com/davidliyutong/browsed/nb-ingress/internal/config"
	"github.com/davidliyutong/browsed/nb-ingress/internal/netbird"
	"github.com/davidliyutong/browsed/nb-ingress/internal/server"
)

var version = "dev"

func main() {
	logger := slog.New(slog.NewTextHandler(os.Stderr, &slog.HandlerOptions{
		Level: slog.LevelInfo,
	}))

	cfg, err := config.LoadFromEnv()
	if err != nil {
		logger.Error("failed to load configuration", "version", version, "err", err)
		os.Exit(1)
	}

	logger = slog.New(slog.NewTextHandler(os.Stderr, &slog.HandlerOptions{
		Level: parseSlogLevel(cfg.LogLevel),
	}))

	overlay, err := netbird.NewEmbedOverlay(cfg, os.Stderr)
	if err != nil {
		logger.Error("failed to initialize NetBird embed client", "version", version, "err", err)
		os.Exit(1)
	}

	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()

	logger.Info("nb-ingress starting", "version", version)
	if err := server.Run(ctx, cfg, overlay, logger); err != nil {
		logger.Error("nb-ingress exited with error", "err", err)
		os.Exit(1)
	}
	logger.Info("nb-ingress stopped cleanly")
}

func parseSlogLevel(level string) slog.Level {
	switch level {
	case "debug", "trace":
		return slog.LevelDebug
	case "warn", "warning":
		return slog.LevelWarn
	case "error", "fatal", "panic":
		return slog.LevelError
	default:
		return slog.LevelInfo
	}
}
