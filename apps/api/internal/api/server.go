// Package api is the HTTP API of the Mini CRM. Every business route is tied to one of the
// 30 feature modules; a route answers 403 feature_off when that module is off for the business.
package api

import (
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/dukaandesk/api/internal/adapters"
	"github.com/dukaandesk/api/internal/auth"
	"github.com/dukaandesk/api/internal/flags"
)

type Config struct {
	JWTSecret     []byte
	WebhookSecret []byte // signs incoming provider webhooks; never the same as JWTSecret
	APIBaseURL    string // where this API is reachable, for webhook URLs
	TrustProxy    bool   // believe X-Forwarded-For (only behind our own proxy)
	Production    bool   // APP_ENV=production: test-only pages such as the mock checkout are off
	PublicBaseURL string // where the web app runs, for portal, booking and payment links
	BackupDir     string
	DataRegion    string
	CORSOrigins   []string
	MFAResetDelay time.Duration // how long a support reset of two-factor waits so the person can cancel (default 24h)
}

type Server struct {
	DB       *pgxpool.Pool
	Cfg      Config
	Ad       *adapters.Set
	Now      func() time.Time
	Log      *slog.Logger
	registry []RouteInfo
	Limiter  RateLimiter // shared rate limits (Redis) or per instance (memory)
	bg       sync.WaitGroup
}

// Background runs work after the response has gone, so answers take the same time
// whether or not an account exists. WaitBackground lets tests and shutdown wait for it.
func (s *Server) Background(f func(ctx context.Context)) {
	s.bg.Add(1)
	go func() {
		defer s.bg.Done()
		ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
		defer cancel()
		f(ctx)
	}()
}

func (s *Server) WaitBackground() { s.bg.Wait() }

func New(db *pgxpool.Pool, cfg Config, ad *adapters.Set) *Server {
	if cfg.PublicBaseURL == "" {
		cfg.PublicBaseURL = "http://localhost:3000"
	}
	if cfg.APIBaseURL == "" {
		cfg.APIBaseURL = "http://localhost:8080"
	}
	if len(cfg.WebhookSecret) == 0 {
		m := hmac.New(sha256.New, cfg.JWTSecret)
		m.Write([]byte("dukaandesk-webhooks"))
		cfg.WebhookSecret = m.Sum(nil)
	}
	if cfg.MFAResetDelay == 0 {
		cfg.MFAResetDelay = 24 * time.Hour
	}
	if cfg.DataRegion == "" {
		cfg.DataRegion = "ap-south-1 (Mumbai, India)"
	}
	mem, _ := NewRateLimiter("")
	return &Server{DB: db, Cfg: cfg, Ad: ad, Now: time.Now, Log: slog.Default(), Limiter: mem}
}

// ---- request context ----

type Tenant struct {
	ID         string          `json:"id"`
	Name       string          `json:"name"`
	Slug       string          `json:"slug"`
	PlanCode   string          `json:"plan_code"`
	Industry   *string         `json:"industry"`
	GSTIN      *string         `json:"gstin"`
	StateCode  string          `json:"state_code"`
	Address    *string         `json:"address"`
	Phone      *string         `json:"phone"`
	Email      *string         `json:"email"`
	Branding   json.RawMessage `json:"branding"`
	Settings   json.RawMessage `json:"settings"`
	Status     string          `json:"status"`
	RequireMFA bool            `json:"require_mfa"`
}

type User struct {
	ID          string          `json:"id"`
	TenantID    *string         `json:"tenant_id"`
	BranchID    *string         `json:"branch_id"`
	Name        string          `json:"name"`
	Email       string          `json:"email"`
	Phone       *string         `json:"phone"`
	Role        string          `json:"role"`
	Permissions map[string]bool `json:"permissions"`
	Language    string          `json:"language"`
}

type Ctx struct {
	User           *User
	Tenant         *Tenant
	Flags          map[string]bool
	ImpersonatedBy string
	IP             string
}

type ctxKey struct{}

func C(r *http.Request) *Ctx {
	c, _ := r.Context().Value(ctxKey{}).(*Ctx)
	if c == nil {
		return &Ctx{}
	}
	return c
}

func (c *Ctx) Can(action string) bool {
	if c.User == nil {
		return false
	}
	return auth.Can(c.User.Role, c.User.Permissions, action)
}
func (c *Ctx) TID() string { return c.Tenant.ID }
func (c *Ctx) UID() string { return c.User.ID }

// ---- errors and JSON ----

type HTTPError struct {
	Status  int    `json:"-"`
	Code    string `json:"error"`
	Message string `json:"message"`
	Feature string `json:"feature,omitempty"`
}

func (e *HTTPError) Error() string { return e.Message }

func Err(status int, code, msg string) *HTTPError {
	return &HTTPError{Status: status, Code: code, Message: msg}
}
func BadRequest(msg string) *HTTPError { return Err(400, "bad_request", msg) }
func NotFound() *HTTPError             { return Err(404, "not_found", "Not found") }
func Forbidden(msg string) *HTTPError  { return Err(403, "forbidden", msg) }

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	switch b := v.(type) {
	case json.RawMessage:
		w.Write(b)
	case []byte:
		w.Write(b)
	default:
		json.NewEncoder(w).Encode(v)
	}
}

// publicError turns an error into text that is safe to show to a client.
func publicError(err error) string {
	var he *HTTPError
	if errors.As(err, &he) {
		return he.Message
	}
	if errors.Is(err, pgx.ErrNoRows) {
		return "Not found"
	}
	var pe *pgconn.PgError
	if errors.As(err, &pe) {
		switch pe.Code {
		case "23505":
			return "Already exists"
		case "23503":
			return "Linked record not found"
		case "23514", "22P02", "22007", "22008", "23502":
			return "Invalid value"
		}
	}
	return "Something went wrong"
}

func (s *Server) fail(w http.ResponseWriter, r *http.Request, err error) {
	var he *HTTPError
	if errors.As(err, &he) {
		writeJSON(w, he.Status, he)
		return
	}
	if errors.Is(err, pgx.ErrNoRows) {
		writeJSON(w, 404, NotFound())
		return
	}
	var pe *pgconn.PgError
	if errors.As(err, &pe) {
		switch pe.Code {
		case "23505":
			writeJSON(w, 409, Err(409, "conflict", "Already exists: "+pe.ConstraintName))
			return
		case "23503":
			writeJSON(w, 400, BadRequest("Linked record not found"))
			return
		case "23514", "22P02", "22007", "22008", "23502":
			writeJSON(w, 400, BadRequest("Invalid value: "+pe.Message))
			return
		}
	}
	s.Log.Error("request failed", "path", r.URL.Path, "err", err)
	writeJSON(w, 500, Err(500, "internal", "Something went wrong"))
}

func readJSON(r *http.Request, v any) error {
	if r.Body == nil {
		return BadRequest("Body required")
	}
	limit := int64(1 << 20)
	p := r.URL.Path
	if strings.HasSuffix(p, "/files") || strings.HasSuffix(p, "/voice-notes") || strings.HasSuffix(p, "/card-scan") || strings.HasSuffix(p, "/contacts/import") || strings.HasSuffix(p, "/sync") {
		limit = 12 << 20
	}
	dec := json.NewDecoder(http.MaxBytesReader(nil, r.Body, limit))
	if err := dec.Decode(v); err != nil {
		var mbe *http.MaxBytesError
		if errors.As(err, &mbe) {
			return Err(413, "too_large", "That request is too big")
		}
		return BadRequest("That isn't valid JSON")
	}
	// Keys starting with __internal_ are markers that trusted server code sets on a row
	// (for read-only columns). They must never come from a client.
	if m, ok := v.(*map[string]any); ok {
		stripInternal(*m)
	}
	return nil
}

// H is a handler that returns a value to send as JSON (or an error).
type H func(w http.ResponseWriter, r *http.Request) (any, error)

func (s *Server) wrap(h H) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		v, err := h(w, r)
		if err != nil {
			s.fail(w, r, err)
			return
		}
		if v == nil {
			return // handler wrote its own response
		}
		status := 200
		if r.Method == http.MethodPost {
			status = 201
		}
		if sv, ok := v.(statusValue); ok {
			status, v = sv.status, sv.v
		}
		writeJSON(w, status, v)
	}
}

type statusValue struct {
	status int
	v      any
}

func withStatus(status int, v any) statusValue { return statusValue{status, v} }

// ---- route registry (feeds the generated OpenAPI document) ----

type RouteInfo struct {
	Method  string `json:"method"`
	Path    string `json:"path"`
	Feature string `json:"feature,omitempty"`
	Summary string `json:"summary"`
	Auth    string `json:"auth"` // user | public | superadmin
	Action  string `json:"action,omitempty"`
	Body    any    `json:"-"`
}

type router struct {
	s *Server
	r chi.Router
}

// handle registers a route. Feature "" means always available to signed-in users.
func (rt *router) handle(method, path, feature, summary string, h H, opts ...func(*RouteInfo)) {
	ri := RouteInfo{Method: method, Path: path, Feature: feature, Summary: summary, Auth: "user"}
	for _, o := range opts {
		o(&ri)
	}
	if feature != "" && !flags.IsKey(feature) {
		panic("unknown feature " + feature)
	}
	rt.s.registry = append(rt.s.registry, ri)
	var hf http.Handler = rt.s.wrap(h)
	switch ri.Auth {
	case "user":
		hf = rt.s.requireUser(feature, ri.Action, hf)
	case "any":
		hf = rt.s.requireAnyUser(hf)
	case "superadmin":
		hf = rt.s.requireSuperAdmin(hf)
	}
	rt.r.Method(method, path, hf)
}

func public(ri *RouteInfo)              { ri.Auth = "public" }
func anyUser(ri *RouteInfo)             { ri.Auth = "any" } // business users and super-admins
func superadmin(ri *RouteInfo)          { ri.Auth = "superadmin" }
func needs(a string) func(*RouteInfo)   { return func(ri *RouteInfo) { ri.Action = a } }
func body(example any) func(*RouteInfo) { return func(ri *RouteInfo) { ri.Body = example } }

func (s *Server) Routes() []RouteInfo { return s.registry }

// ---- middleware ----

func (s *Server) cors(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		origin := r.Header.Get("Origin")
		allowed := false
		for _, o := range s.corsOrigins() {
			if o == origin {
				allowed = true
			}
		}
		if origin != "" && allowed {
			w.Header().Set("Access-Control-Allow-Origin", origin)
			w.Header().Set("Vary", "Origin")
			w.Header().Set("Access-Control-Allow-Headers", "Authorization, Content-Type, Idempotency-Key, X-CSRF-Token, X-DD-Support")
			w.Header().Set("Access-Control-Allow-Credentials", "true")
			w.Header().Set("Access-Control-Allow-Methods", "GET, POST, PUT, PATCH, DELETE, OPTIONS")
		}
		if r.Method == http.MethodOptions {
			w.WriteHeader(204)
			return
		}
		next.ServeHTTP(w, r)
	})
}

// corsOrigins is the allow-list: CORS_ORIGINS if set, otherwise the web app's
// own origin, the desktop app and local development.
func (s *Server) corsOrigins() []string {
	if len(s.Cfg.CORSOrigins) > 0 {
		return s.Cfg.CORSOrigins
	}
	out := []string{"tauri://localhost", "http://tauri.localhost", "https://tauri.localhost", "http://localhost:3000", "http://127.0.0.1:3000"}
	if u, err := url.Parse(s.Cfg.PublicBaseURL); err == nil && u.Scheme != "" && u.Host != "" {
		out = append(out, u.Scheme+"://"+u.Host)
	}
	return out
}

func bearer(r *http.Request) string {
	h := r.Header.Get("Authorization")
	if strings.HasPrefix(h, "Bearer ") {
		return strings.TrimPrefix(h, "Bearer ")
	}
	// A token in the address is accepted only for print and download links opened in a new tab.
	p := r.URL.Path
	if r.Method == http.MethodGet && (strings.HasSuffix(p, "/print") || strings.HasSuffix(p, "/download") || strings.Contains(p, "/exports/")) {
		return r.URL.Query().Get("token")
	}
	return ""
}

// clientIP is the caller's address. X-Forwarded-For is only believed when the API
// runs behind a proxy we trust (TRUST_PROXY=1), otherwise anyone could fake it to
// dodge rate limits or hide in the audit log.
func (s *Server) clientIP(r *http.Request) string {
	if s.Cfg.TrustProxy {
		if f := r.Header.Get("X-Forwarded-For"); f != "" {
			parts := strings.Split(f, ",")
			return strings.TrimSpace(parts[len(parts)-1])
		}
	}
	host, _, err := net.SplitHostPort(r.RemoteAddr)
	if err != nil {
		return r.RemoteAddr
	}
	return host
}

func (s *Server) loadCtx(ctx context.Context, claims *auth.Claims) (*Ctx, error) {
	c := &Ctx{ImpersonatedBy: claims.ImpersonatedBy}
	if claims.Purpose != "" {
		return nil, Err(401, "unauthorized", "Please sign in")
	}
	var ub []byte
	var ver int
	var mfa bool
	err := s.DB.QueryRow(ctx, `select to_jsonb(u) - 'password_hash' - 'failed_logins' - 'locked_until' - 'token_version' - 'totp_secret' - 'recovery_codes' - 'totp_last_step', token_version, totp_enabled from users u where id=$1 and active`, claims.UserID).Scan(&ub, &ver, &mfa)
	if err != nil || ver != claims.Ver {
		return nil, Err(401, "unauthorized", "Please sign in again")
	}
	if claims.Role == "superadmin" && !mfa {
		return nil, Err(401, "mfa_setup_required", "Set up two-factor sign-in first")
	}
	if claims.ImpersonatedBy != "" {
		var ok bool
		s.DB.QueryRow(ctx, `select exists(select 1 from users where id::text=$1 and role='superadmin' and active)`, claims.ImpersonatedBy).Scan(&ok)
		if !ok {
			return nil, Err(401, "unauthorized", "Please sign in again")
		}
	}
	c.User = &User{}
	if err := json.Unmarshal(ub, c.User); err != nil {
		return nil, err
	}
	tid := ""
	if c.User.TenantID != nil {
		tid = *c.User.TenantID
	}
	if claims.TenantID != tid {
		return nil, Err(401, "unauthorized", "Please sign in again")
	}
	if tid != "" {
		t, fl, err := s.tenantWithFlags(ctx, tid)
		if err != nil {
			return nil, err
		}
		if t.Status == "suspended" && claims.ImpersonatedBy == "" {
			return nil, Err(402, "suspended", "This business account is suspended. Contact support.")
		}
		if t.RequireMFA && !mfa && claims.ImpersonatedBy == "" {
			return nil, Err(401, "mfa_setup_required", "Your business asks everyone to set up two-factor sign-in")
		}
		c.Tenant, c.Flags = t, fl
	}
	return c, nil
}

func (s *Server) tenantWithFlags(ctx context.Context, tid string) (*Tenant, map[string]bool, error) {
	var tb []byte
	var planFeatures []string
	err := s.DB.QueryRow(ctx, `select to_jsonb(t), p.features from tenants t join plans p on p.code=t.plan_code where t.id=$1`, tid).Scan(&tb, &planFeatures)
	if err != nil {
		return nil, nil, err
	}
	t := &Tenant{}
	if err := json.Unmarshal(tb, t); err != nil {
		return nil, nil, err
	}
	overrides := map[string]bool{}
	rows, err := s.DB.Query(ctx, `select feature_key, enabled from tenant_flags where tenant_id=$1`, tid)
	if err != nil {
		return nil, nil, err
	}
	for rows.Next() {
		var k string
		var v bool
		rows.Scan(&k, &v)
		overrides[k] = v
	}
	rows.Close()
	global, err := s.globalFlags(ctx)
	if err != nil {
		return nil, nil, err
	}
	return t, flags.Resolve(flags.Inputs{TenantID: tid, PlanFeatures: planFeatures, Overrides: overrides, Global: global}), nil
}

func (s *Server) globalFlags(ctx context.Context) (map[string]flags.Global, error) {
	global := map[string]flags.Global{}
	rows, err := s.DB.Query(ctx, `select feature_key, enabled, rollout_percent from global_flags`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	for rows.Next() {
		var k string
		var g flags.Global
		rows.Scan(&k, &g.Enabled, &g.RolloutPercent)
		global[k] = g
	}
	return global, nil
}

func (s *Server) requireUser(feature, action string, next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		tok, herr := s.credential(r)
		if herr != nil {
			writeJSON(w, herr.Status, herr)
			return
		}
		claims, err := auth.Parse(s.Cfg.JWTSecret, tok)
		if err != nil {
			writeJSON(w, 401, Err(401, "unauthorized", "Please sign in"))
			return
		}
		c, err := s.loadCtx(r.Context(), claims)
		if err != nil {
			s.fail(w, r, err)
			return
		}
		if c.Tenant == nil {
			writeJSON(w, 403, Forbidden("Open a business first"))
			return
		}
		c.IP = s.clientIP(r)
		if feature != "" && !c.Flags[feature] {
			f, _ := flags.Get(feature)
			writeJSON(w, 403, &HTTPError{Status: 403, Code: "feature_off", Feature: feature, Message: fmt.Sprintf("%s is not switched on for this business", f.Name)})
			return
		}
		if action != "" && !c.Can(action) {
			writeJSON(w, 403, Forbidden("Your role can't do this"))
			return
		}
		next.ServeHTTP(w, r.WithContext(context.WithValue(r.Context(), ctxKey{}, c)))
	})
}

// requireAnyUser lets any signed-in person through (with or without a business), for
// their own account settings.
func (s *Server) requireAnyUser(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		tok, herr := s.credential(r)
		if herr != nil {
			writeJSON(w, herr.Status, herr)
			return
		}
		claims, err := auth.Parse(s.Cfg.JWTSecret, tok)
		if err != nil {
			writeJSON(w, 401, Err(401, "unauthorized", "Please sign in"))
			return
		}
		c, err := s.loadCtx(r.Context(), claims)
		if err != nil {
			s.fail(w, r, err)
			return
		}
		c.IP = s.clientIP(r)
		next.ServeHTTP(w, r.WithContext(context.WithValue(r.Context(), ctxKey{}, c)))
	})
}

func (s *Server) requireSuperAdmin(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		tok, herr := s.credential(r)
		if herr != nil {
			writeJSON(w, herr.Status, herr)
			return
		}
		claims, err := auth.Parse(s.Cfg.JWTSecret, tok)
		if err != nil {
			writeJSON(w, 401, Err(401, "unauthorized", "Please sign in"))
			return
		}
		if claims.Role != "superadmin" || claims.ImpersonatedBy != "" {
			writeJSON(w, 403, Forbidden("Super-admin only"))
			return
		}
		c, err := s.loadCtx(r.Context(), claims)
		if err != nil {
			s.fail(w, r, err)
			return
		}
		if c.User.Role != "superadmin" {
			writeJSON(w, 403, Forbidden("Super-admin only"))
			return
		}
		c.IP = s.clientIP(r)
		next.ServeHTTP(w, r.WithContext(context.WithValue(r.Context(), ctxKey{}, c)))
	})
}

// Audit writes an activity-log line. It never fails the request.
func (s *Server) Audit(ctx context.Context, c *Ctx, action, entity, entityID string, meta any) {
	var tid, uid any
	if c.Tenant != nil && c.Tenant.ID != "" {
		tid = c.Tenant.ID
	}
	if c.User != nil && c.User.ID != "" {
		uid = c.User.ID
	}
	m := map[string]any{}
	if meta != nil {
		b, _ := json.Marshal(meta)
		json.Unmarshal(b, &m)
	}
	if c.ImpersonatedBy != "" {
		m["impersonated_by"] = c.ImpersonatedBy
	}
	mb, _ := json.Marshal(m)
	if _, err := s.DB.Exec(ctx, `insert into audit_log(tenant_id,user_id,action,entity,entity_id,meta,ip) values($1,$2,$3,$4,$5,$6::text::jsonb,$7)`, tid, uid, action, entity, entityID, string(mb), c.IP); err != nil {
		s.Log.Warn("audit failed", "err", err)
	}
}

// Handler builds the full HTTP handler.
func (s *Server) Handler() http.Handler {
	r := chi.NewRouter()
	r.Use(s.cors)
	r.Use(func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
			h := w.Header()
			h.Set("X-Content-Type-Options", "nosniff")
			h.Set("Referrer-Policy", "no-referrer")
			h.Set("X-Frame-Options", "DENY")
			h.Set("Cross-Origin-Resource-Policy", "same-site")
			// HTML pages (invoice print, mock checkout) set their own policy; JSON gets a locked-down one.
			h.Set("Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'; img-src data:; frame-ancestors 'none'; form-action 'self'")
			if strings.HasPrefix(req.URL.Path, "/api/public/portal") || strings.HasPrefix(req.URL.Path, "/api/auth") {
				h.Set("Cache-Control", "no-store")
			}
			next.ServeHTTP(w, req)
		})
	})
	r.Use(func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
			defer func() {
				if rec := recover(); rec != nil {
					s.Log.Error("panic", "path", req.URL.Path, "err", rec)
					writeJSON(w, 500, Err(500, "internal", "Something went wrong"))
				}
			}()
			next.ServeHTTP(w, req)
		})
	})
	s.registry = nil
	api := chi.NewRouter()
	rt := &router{s: s, r: api}
	s.mountAll(rt)
	api.Get("/openapi.json", func(w http.ResponseWriter, req *http.Request) { writeJSON(w, 200, s.OpenAPI()) })
	api.Get("/health", func(w http.ResponseWriter, req *http.Request) {
		err := s.DB.Ping(req.Context())
		writeJSON(w, 200, map[string]any{"ok": err == nil, "time": s.Now().UTC()})
	})
	r.Mount("/api", api)
	return r
}

func (s *Server) mountAll(rt *router) {
	s.mountAuth(rt)
	s.mountCore(rt)
	s.mountSales(rt)
	s.mountMoney(rt)
	s.mountService(rt)
	s.mountGrowth(rt)
	s.mountPlatform(rt)
	s.mountPublic(rt)
	s.mountAdmin(rt)
	s.mountMFA(rt)
	s.mountRecovery(rt)
}
