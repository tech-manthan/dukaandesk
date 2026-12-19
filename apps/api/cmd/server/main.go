// Command server runs the DukaanDesk API.
//
//	server            start the API on $PORT (default 8080), running migrations first
//	server migrate    apply database migrations and seed plans + super-admin
//	server seed       add the Gupta Electronics demo business
//	server jobs       run the background jobs once and print what they did
//	server openapi    print the OpenAPI document
package main

import (
	"context"
	"encoding/json"
	"fmt"
	"log/slog"
	"net/http"
	"os"
	"os/signal"
	"strconv"
	"strings"
	"syscall"
	"time"

	"github.com/dukaandesk/api/internal/adapters"
	"github.com/dukaandesk/api/internal/api"
	"github.com/dukaandesk/api/internal/db"
)

func env(k, def string) string {
	if v := os.Getenv(k); v != "" {
		return v
	}
	return def
}

func main() {
	slog.SetDefault(slog.New(slog.NewTextHandler(os.Stderr, nil)))
	cmd := "serve"
	if len(os.Args) > 1 {
		cmd = os.Args[1]
	}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	port := env("PORT", "8080")
	apiBase := env("API_BASE_URL", "http://localhost:"+port)
	secret := env("JWT_SECRET", "dev-only-secret-change-me")
	if secret == "dev-only-secret-change-me" && cmd == "serve" {
		if os.Getenv("APP_ENV") == "production" {
			slog.Error("JWT_SECRET must be set in production")
			os.Exit(1)
		}
		slog.Warn("JWT_SECRET is not set; using the development secret")
	}
	whSecret := env("WEBHOOK_SECRET", "dev-only-webhook-secret-change-me")
	if os.Getenv("APP_ENV") == "production" {
		for _, k := range []string{"JWT_SECRET", "WEBHOOK_SECRET", "SUPERADMIN_PASSWORD", "CORS_ORIGINS", "PUBLIC_BASE_URL", "API_BASE_URL"} {
			if os.Getenv(k) == "" {
				slog.Error("must be set in production", "var", k)
				os.Exit(1)
			}
		}
		if os.Getenv("ALLOW_MOCK_PROVIDERS") != "1" {
			slog.Error("production needs real WhatsApp, SMS and payment adapters; set ALLOW_MOCK_PROVIDERS=1 only for a staging copy")
			os.Exit(1)
		}
		if len(secret) < 32 || len(whSecret) < 32 {
			slog.Error("JWT_SECRET and WEBHOOK_SECRET need at least 32 characters")
			os.Exit(1)
		}
	}
	cfg := api.Config{
		JWTSecret:     []byte(secret),
		WebhookSecret: []byte(whSecret),
		APIBaseURL:    apiBase,
		TrustProxy:    os.Getenv("TRUST_PROXY") == "1",
		Production:    os.Getenv("APP_ENV") == "production",
		PublicBaseURL: env("PUBLIC_BASE_URL", "http://localhost:3000"),
		BackupDir:     env("BACKUP_DIR", "./data/backups"),
		DataRegion:    os.Getenv("DATA_REGION"),
	}
	if o := os.Getenv("CORS_ORIGINS"); o != "" {
		cfg.CORSOrigins = strings.Split(o, ",")
	}
	// How long a support reset of two-factor waits so the person can cancel it.
	if v := os.Getenv("MFA_RESET_DELAY_HOURS"); v != "" {
		h, err := strconv.ParseFloat(v, 64)
		if err != nil || h <= 0 {
			slog.Error("MFA_RESET_DELAY_HOURS must be a number of hours above 0")
			os.Exit(1)
		}
		if cfg.Production && h < 1 {
			slog.Error("MFA_RESET_DELAY_HOURS must be at least 1 in production")
			os.Exit(1)
		}
		cfg.MFAResetDelay = time.Duration(h * float64(time.Hour))
	}
	ad := adapters.Mocks(apiBase, []byte(whSecret), adapters.LocalStorage{Dir: env("FILES_DIR", "./data/files")})

	if cmd == "openapi" {
		s := api.New(nil, cfg, ad)
		s.Handler()
		b, err := json.MarshalIndent(s.OpenAPI(), "", "  ")
		if err != nil {
			slog.Error("openapi", "err", err)
			os.Exit(1)
		}
		fmt.Println(string(b))
		return
	}

	pool, err := db.Connect(ctx, env("DATABASE_URL", "postgres://postgres@localhost:5432/minicrm?sslmode=disable"))
	if err != nil {
		slog.Error("database", "err", err)
		os.Exit(1)
	}
	defer pool.Close()
	s := api.New(pool, cfg, ad)
	if u := os.Getenv("REDIS_URL"); u != "" {
		rl, err := api.NewRateLimiter(u)
		if err != nil {
			slog.Error("REDIS_URL", "err", err)
			os.Exit(1)
		}
		s.Limiter = rl
		slog.Info("rate limits shared through Redis")
	}

	migrate := func() {
		applied, err := db.Migrate(ctx, pool)
		if err != nil {
			slog.Error("migrate", "err", err)
			os.Exit(1)
		}
		if len(applied) > 0 {
			slog.Info("migrations applied", "names", applied)
		}
		if err := s.SeedPlatform(ctx, env("SUPERADMIN_EMAIL", "admin@dukaandesk.local"), env("SUPERADMIN_PASSWORD", "admin12345")); err != nil {
			slog.Error("seed platform", "err", err)
			os.Exit(1)
		}
	}

	switch cmd {
	case "migrate":
		migrate()
		fmt.Println("database is up to date")
	case "seed":
		if os.Getenv("APP_ENV") == "production" {
			slog.Error("the demo seed is for development only")
			os.Exit(1)
		}
		migrate()
		msg, err := s.SeedDemo(ctx)
		if err != nil {
			slog.Error("seed", "err", err)
			os.Exit(1)
		}
		fmt.Println("demo:", msg)
	case "jobs":
		b, _ := json.Marshal(s.RunJobs(ctx, time.Now()))
		fmt.Println(string(b))
	case "serve":
		migrate()
		if os.Getenv("JOBS") != "off" {
			s.StartJobs(ctx, time.Minute)
		}
		srv := &http.Server{Addr: ":" + port, Handler: s.Handler(), ReadHeaderTimeout: 10 * time.Second}
		go func() {
			<-ctx.Done()
			c, cancel := context.WithTimeout(context.Background(), 10*time.Second)
			defer cancel()
			srv.Shutdown(c)
		}()
		slog.Info("DukaanDesk API listening", "addr", srv.Addr, "openapi", apiBase+"/api/openapi.json")
		if err := srv.ListenAndServe(); err != nil && err != http.ErrServerClosed {
			slog.Error("server", "err", err)
			os.Exit(1)
		}
	default:
		fmt.Fprintln(os.Stderr, "usage: server [serve|migrate|seed|jobs|openapi]")
		os.Exit(2)
	}
}
