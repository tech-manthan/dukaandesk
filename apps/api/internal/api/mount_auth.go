package api

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"regexp"
	"strings"
	"time"

	"github.com/go-chi/chi/v5"

	"github.com/dukaandesk/api/internal/adapters"
	"github.com/dukaandesk/api/internal/auth"
	"github.com/dukaandesk/api/internal/flags"
	"github.com/dukaandesk/api/internal/gst"
)

var slugRe = regexp.MustCompile(`[^a-z0-9]+`)

func slugify(s string) string {
	s = strings.Trim(slugRe.ReplaceAllString(strings.ToLower(s), "-"), "-")
	if s == "" {
		s = "business"
	}
	if len(s) > 40 {
		s = s[:40]
	}
	return s
}

type SignupReq struct {
	Business  string `json:"business"`
	Name      string `json:"name"`
	Email     string `json:"email"`
	Phone     string `json:"phone"`
	Password  string `json:"password"`
	Industry  string `json:"industry"`
	StateCode string `json:"state_code"`
	GSTIN     string `json:"gstin"`
	Plan      string `json:"plan"`
	Language  string `json:"language"`
	Session   string `json:"session"` // "cookie" for the web app
}

func (s *Server) token(u *User, tid, imp string) (string, error) {
	var ver int
	s.DB.QueryRow(context.Background(), `select token_version from users where id=$1`, u.ID).Scan(&ver)
	return auth.Sign(s.Cfg.JWTSecret, auth.Claims{UserID: u.ID, TenantID: tid, Role: u.Role, ImpersonatedBy: imp, Ver: ver}, 30*24*time.Hour)
}

// Signup creates a business on a 14-day Pro trial with an owner, then applies its industry template.
func (s *Server) Signup(ctx context.Context, in SignupReq) (map[string]any, error) {
	in.Email = strings.ToLower(strings.TrimSpace(in.Email))
	if in.Business == "" || in.Name == "" || in.Email == "" {
		return nil, BadRequest("Business name, your name, email and a password of 8+ characters are needed")
	}
	if msg := weakPassword(in.Password); msg != "" {
		return nil, BadRequest(msg)
	}
	if len(in.Business) > 120 || len(in.Name) > 120 || len(in.Email) > 200 || !strings.Contains(in.Email, "@") {
		return nil, BadRequest("Check the business name, your name and email")
	}
	if in.GSTIN != "" {
		in.GSTIN = strings.ToUpper(strings.TrimSpace(in.GSTIN))
		if !gst.ValidGSTIN(in.GSTIN) {
			return nil, BadRequest("That GSTIN doesn't look right")
		}
		in.StateCode = gst.StateFromGSTIN(in.GSTIN)
	}
	if in.StateCode == "" {
		in.StateCode = "07"
	}
	if _, ok := gst.StateCodes[in.StateCode]; !ok {
		return nil, BadRequest("Unknown state code")
	}
	if in.Industry == "" || industryByKey(in.Industry) == nil {
		in.Industry = "general"
	}
	plan, status := "pro", "trial"
	if in.Plan != "" {
		var ok bool
		s.DB.QueryRow(ctx, `select exists(select 1 from plans where code=$1 and active)`, in.Plan).Scan(&ok)
		if !ok {
			return nil, BadRequest("Unknown plan")
		}
		plan = in.Plan
	}
	if in.Language == "" {
		in.Language = "en"
	}
	hash, err := auth.HashPassword(in.Password)
	if err != nil {
		return nil, err
	}
	tx, err := s.DB.Begin(ctx)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback(ctx)
	slug := slugify(in.Business)
	var exists bool
	tx.QueryRow(ctx, `select exists(select 1 from tenants where slug=$1)`, slug).Scan(&exists)
	if exists {
		slug = slug + "-" + adapters.RandToken(2)
	}
	settings, _ := json.Marshal(map[string]any{
		"language": in.Language, "invoice_prefix": "INV", "quote_prefix": "QT", "timezone": "Asia/Kolkata",
		"upi_vpa": "", "loyalty_points_per_100": 1, "loyalty_point_value_paise": 100,
		"custom_fields": industryByKey(in.Industry).CustomFields, "dues_reminder_days": 3,
	})
	var tid string
	err = tx.QueryRow(ctx, `insert into tenants(name,slug,plan_code,industry,gstin,state_code,phone,email,status,trial_ends_at,settings)
		values($1,$2,$3,$4,nullif($5,''),$6,nullif($7,''),$8,$9,now()+interval '14 days',$10::text::jsonb) returning id`,
		in.Business, slug, plan, in.Industry, in.GSTIN, in.StateCode, in.Phone, in.Email, status, string(settings)).Scan(&tid)
	if err != nil {
		return nil, err
	}
	var ub []byte
	err = tx.QueryRow(ctx, `insert into users(tenant_id,name,email,phone,password_hash,role,language) values($1,$2,$3,nullif($4,''),$5,'owner',$6) returning to_jsonb(users.*) - 'password_hash' - 'failed_logins' - 'locked_until' - 'token_version' - 'totp_secret' - 'recovery_codes' - 'totp_last_step'`,
		tid, in.Name, in.Email, in.Phone, hash, in.Language).Scan(&ub)
	if err != nil {
		return nil, err
	}
	if err := tx.Commit(ctx); err != nil {
		return nil, err
	}
	u := &User{}
	json.Unmarshal(ub, u)
	if err := s.applyIndustry(ctx, tid, in.Industry, true); err != nil {
		return nil, err
	}
	tok, err := s.token(u, tid, "")
	if err != nil {
		return nil, err
	}
	s.Audit(ctx, &Ctx{User: u, Tenant: &Tenant{ID: tid}}, "tenant.signup", "tenant", tid, map[string]any{"industry": in.Industry})
	return map[string]any{"token": tok, "user": u, "tenant_id": tid, "slug": slug}, nil
}

// applyIndustry sets pipeline, templates and services from an industry template.
func (s *Server) applyIndustry(ctx context.Context, tid, key string, first bool) error {
	ind := industryByKey(key)
	if ind == nil {
		return BadRequest("Unknown industry")
	}
	stages, _ := json.Marshal(ind.Stages)
	if first {
		if _, err := s.DB.Exec(ctx, `insert into pipelines(tenant_id,name,stages,is_default) values($1,'Sales',$2::text::jsonb,true)`, tid, string(stages)); err != nil {
			return err
		}
	} else {
		if _, err := s.DB.Exec(ctx, `insert into pipelines(tenant_id,name,stages,is_default) values($1,$2,$3::text::jsonb,false)`, tid, ind.Name+" pipeline", string(stages)); err != nil {
			return err
		}
	}
	for _, t := range ind.Templates {
		s.DB.Exec(ctx, `insert into message_templates(tenant_id,name,body) select $1,$2,$3 where not exists (select 1 from message_templates where tenant_id=$1 and name=$2)`, tid, t["name"], t["body"])
	}
	for _, sv := range ind.Services {
		s.DB.Exec(ctx, `insert into appointment_services(tenant_id,name,duration_min,price_paise) select $1,$2,$3,$4 where not exists (select 1 from appointment_services where tenant_id=$1 and name=$2)`, tid, sv["name"], sv["duration_min"], sv["price_paise"])
	}
	cf, _ := json.Marshal(ind.CustomFields)
	if ind.CustomFields == nil {
		cf = []byte("[]")
	}
	_, err := s.DB.Exec(ctx, `update tenants set industry=$2, settings = jsonb_set(settings, '{custom_fields}', $3::text::jsonb) where id=$1`, tid, key, string(cf))
	return err
}

func (s *Server) mountAuth(rt *router) {
	rt.handle("POST", "/auth/signup", "", "Create a business and its owner account (14-day Pro trial)", func(w http.ResponseWriter, r *http.Request) (any, error) {
		var in SignupReq
		if err := readJSON(r, &in); err != nil {
			return nil, err
		}
		if err := s.limited(r, "auth-signup"); err != nil {
			return nil, err
		}
		in.Plan = "" // plan is chosen later in billing, signups always start on trial
		out, err := s.Signup(r.Context(), in)
		if err != nil || sessionMode(in.Session) != "cookie" {
			return out, err
		}
		out["csrf_token"] = s.startCookieSession(w, str(out["token"]), false)
		out["session"] = "cookie"
		delete(out, "token")
		return out, nil
	}, public, body(SignupReq{}))

	rt.handle("POST", "/auth/login", "", "Sign in with email and password", func(w http.ResponseWriter, r *http.Request) (any, error) {
		var in struct {
			Email    string `json:"email"`
			Password string `json:"password"`
			Session  string `json:"session"`  // "cookie" for the web app; otherwise a bearer token comes back
			Remember bool   `json:"remember"` // cookie lasts 30 days instead of the browser session
		}
		if err := readJSON(r, &in); err != nil {
			return nil, err
		}
		if err := s.limited(r, "auth-login"); err != nil {
			return nil, err
		}
		email := strings.ToLower(strings.TrimSpace(in.Email))
		var hash string
		var ub []byte
		var locked bool
		var mfa, required bool
		err := s.DB.QueryRow(r.Context(), `select password_hash, `+userJSON+`, coalesce(locked_until > now(), false), totp_enabled,
			coalesce((select require_mfa from tenants t where t.id=u.tenant_id), false) from users u where email=$1 and active`, email).Scan(&hash, &ub, &locked, &mfa, &required)
		if err != nil {
			auth.CheckPassword(dummyHash, in.Password) // same work as a real check, so timing doesn't reveal which emails exist
			return nil, Err(401, "bad_login", "Email or password is wrong")
		}
		if locked {
			return nil, Err(429, "locked", "Too many wrong passwords. Try again in 15 minutes.")
		}
		if !auth.CheckPassword(hash, in.Password) {
			s.DB.Exec(r.Context(), `update users set failed_logins=failed_logins+1, locked_until=case when failed_logins+1 >= 5 then now()+interval '15 minutes' else locked_until end where email=$1`, email)
			return nil, Err(401, "bad_login", "Email or password is wrong")
		}
		s.DB.Exec(r.Context(), `update users set failed_logins=0, locked_until=null where email=$1`, email)
		u := &User{}
		json.Unmarshal(ub, u)
		if mfa || required || u.Role == "superadmin" {
			// Password was right; the second factor (or setting it up, for super-admins) comes next.
			mt, err := s.mfaToken(u)
			if err != nil {
				return nil, err
			}
			key := "mfa_required"
			if !mfa {
				key = "mfa_setup_required"
			}
			return withStatus(200, map[string]any{key: true, "mfa_token": mt}), nil
		}
		return s.finishLogin(r.Context(), w, r, u, sessionMode(in.Session), in.Remember, "password")
	}, public, body(map[string]string{"email": "", "password": ""}))

	rt.handle("GET", "/me", "", "Current user, business, effective feature flags and module catalog", func(w http.ResponseWriter, r *http.Request) (any, error) {
		c := C(r)
		var trialEnds *time.Time
		s.DB.QueryRow(r.Context(), `select trial_ends_at from tenants where id=$1`, c.TID()).Scan(&trialEnds)
		return map[string]any{
			"user": c.User, "tenant": c.Tenant, "flags": c.Flags, "trial_ends_at": trialEnds,
			"impersonated_by": c.ImpersonatedBy, "catalog": json.RawMessage(flags.CatalogJSON()), "mfa_enabled": s.mfaEnabled(r.Context(), c.UID()),
			"permissions": map[string]bool{"settings": c.Can(auth.ActSettings), "staff": c.Can(auth.ActStaff), "delete": c.Can(auth.ActDelete), "view_all": c.Can(auth.ActViewAll), "reports": c.Can(auth.ActReports), "export": c.Can(auth.ActExport)},
		}, nil
	})

	rt.handle("POST", "/auth/change-password", "", "Change your password", func(w http.ResponseWriter, r *http.Request) (any, error) {
		var in struct {
			Current  string `json:"current"`
			New      string `json:"new"`
			Remember bool   `json:"remember"`
		}
		if err := readJSON(r, &in); err != nil {
			return nil, err
		}
		c := C(r)
		if err := s.limited(r, "auth-password"); err != nil {
			return nil, err
		}
		if c.ImpersonatedBy != "" {
			return nil, Forbidden("Support sessions can't change the owner's password")
		}
		var hash string
		s.DB.QueryRow(r.Context(), `select password_hash from users where id=$1`, c.UID()).Scan(&hash)
		if !auth.CheckPassword(hash, in.Current) {
			return nil, BadRequest("Current password is wrong")
		}
		if msg := weakPassword(in.New); msg != "" {
			return nil, BadRequest(msg)
		}
		h, _ := auth.HashPassword(in.New)
		s.DB.Exec(r.Context(), `update users set password_hash=$2, token_version=token_version+1 where id=$1`, c.UID(), h)
		s.Audit(r.Context(), c, "user.password_changed", "user", c.UID(), nil)
		// Other devices are signed out; this one gets a fresh session.
		mode := "token"
		if r.Header.Get("Authorization") == "" {
			mode = "cookie"
		}
		out, err := s.issueSession(r.Context(), w, c.User, mode, in.Remember)
		if err != nil {
			return nil, err
		}
		out["ok"] = true
		return withStatus(200, out), nil
	}, anyUser)
	rt.handle("POST", "/auth/logout-all", "", "Sign out on every device", func(w http.ResponseWriter, r *http.Request) (any, error) {
		c := C(r)
		s.DB.Exec(r.Context(), `update users set token_version=token_version+1 where id=$1`, c.UID())
		s.Audit(r.Context(), c, "user.logout_all", "user", c.UID(), nil)
		return withStatus(200, map[string]bool{"ok": true}), nil
	}, anyUser)

	// ---- business settings ----
	rt.handle("GET", "/settings", "", "Business profile, branding and settings", func(w http.ResponseWriter, r *http.Request) (any, error) {
		return s.qjson(r.Context(), `select to_jsonb(t) - 'invoice_seq' - 'quote_seq' - 'ticket_seq' from tenants t where id=$1`, C(r).TID())
	})
	rt.handle("PATCH", "/settings", "", "Change business profile, branding (logo, colours) and settings", func(w http.ResponseWriter, r *http.Request) (any, error) {
		var in struct {
			Name      *string         `json:"name"`
			GSTIN     *string         `json:"gstin"`
			StateCode *string         `json:"state_code"`
			Address   *string         `json:"address"`
			Phone     *string         `json:"phone"`
			Email     *string         `json:"email"`
			Branding  json.RawMessage `json:"branding"`
			Settings  json.RawMessage `json:"settings"`
		}
		if err := readJSON(r, &in); err != nil {
			return nil, err
		}
		c := C(r)
		if in.GSTIN != nil && *in.GSTIN != "" {
			g := strings.ToUpper(*in.GSTIN)
			if !gst.ValidGSTIN(g) {
				return nil, BadRequest("That GSTIN doesn't look right")
			}
			in.GSTIN = &g
			st := gst.StateFromGSTIN(g)
			in.StateCode = &st
		}
		if in.StateCode != nil {
			if _, ok := gst.StateCodes[*in.StateCode]; !ok {
				return nil, BadRequest("Unknown state code")
			}
		}
		br, st := "{}", "{}"
		if len(in.Branding) > 0 && string(in.Branding) != "null" {
			if err := checkBranding(in.Branding); err != nil {
				return nil, err
			}
			br = string(in.Branding)
		}
		if len(in.Settings) > 0 && string(in.Settings) != "null" {
			clean, err := s.checkSettings(r.Context(), c, in.Settings)
			if err != nil {
				return nil, err
			}
			st = clean
		}
		for _, p := range []*string{in.Name, in.Address, in.Phone, in.Email} {
			if p != nil && len(*p) > 300 {
				return nil, BadRequest("A field is too long")
			}
		}
		_, err := s.DB.Exec(r.Context(), `update tenants set
			name=coalesce($2,name), gstin=coalesce(nullif($3,''),gstin), state_code=coalesce($4,state_code), address=coalesce($5,address),
			phone=coalesce($6,phone), email=coalesce($7,email), branding = branding || $8::text::jsonb, settings = settings || $9::text::jsonb
			where id=$1`, c.TID(), in.Name, in.GSTIN, in.StateCode, in.Address, in.Phone, in.Email, br, st)
		if err != nil {
			return nil, err
		}
		s.Audit(r.Context(), c, "settings.updated", "tenant", c.TID(), nil)
		return s.qjson(r.Context(), `select to_jsonb(t) - 'invoice_seq' - 'quote_seq' - 'ticket_seq' from tenants t where id=$1`, c.TID())
	}, needs(auth.ActSettings))

	// The owner can switch off modules their plan includes, and switch them back on.
	// Switching on a module outside the plan needs a plan change (super-admin or billing).
	rt.handle("GET", "/flags", "", "Modules for this business: in plan, switched on, depends on", func(w http.ResponseWriter, r *http.Request) (any, error) {
		c := C(r)
		var planFeatures []string
		s.DB.QueryRow(r.Context(), `select features from plans where code=$1`, c.Tenant.PlanCode).Scan(&planFeatures)
		out := []map[string]any{}
		for _, f := range flags.All() {
			if f.Platform {
				continue
			}
			in := false
			for _, p := range planFeatures {
				if p == f.Key {
					in = true
				}
			}
			out = append(out, map[string]any{"key": f.Key, "no": f.No, "name": f.Name, "nameHi": f.NameHi, "description": f.Description, "dependsOn": f.DependsOn, "inPlan": in, "enabled": c.Flags[f.Key]})
		}
		return out, nil
	})
	rt.handle("PUT", "/flags/{key}", "", "Switch a module on or off for this business (within the plan)", func(w http.ResponseWriter, r *http.Request) (any, error) {
		c := C(r)
		key := chi.URLParam(r, "key")
		f, ok := flags.Get(key)
		if !ok || f.Platform {
			return nil, NotFound()
		}
		var in struct {
			Enabled bool `json:"enabled"`
		}
		if err := readJSON(r, &in); err != nil {
			return nil, err
		}
		var inPlan bool
		s.DB.QueryRow(r.Context(), `select $2 = any(features) from plans where code=$1`, c.Tenant.PlanCode, key).Scan(&inPlan)
		if in.Enabled && !inPlan {
			return nil, Err(402, "upgrade_needed", f.Name+" is not in your plan. Upgrade to switch it on.")
		}
		if in.Enabled {
			s.DB.Exec(r.Context(), `delete from tenant_flags where tenant_id=$1 and feature_key=$2`, c.TID(), key)
		} else {
			s.DB.Exec(r.Context(), `insert into tenant_flags(tenant_id,feature_key,enabled) values($1,$2,false) on conflict (tenant_id,feature_key) do update set enabled=false, updated_at=now()`, c.TID(), key)
		}
		s.Audit(r.Context(), c, "flag.changed", "feature", key, map[string]any{"enabled": in.Enabled})
		_, fl, err := s.tenantWithFlags(r.Context(), c.TID())
		if err != nil {
			return nil, err
		}
		return withStatus(200, map[string]any{"flags": fl, "switched_off_too": offDependents(key, in.Enabled, fl)}), nil
	}, needs(auth.ActSettings))

	// ---- notifications ----
	rt.handle("GET", "/notifications", "", "Your in-app notifications", func(w http.ResponseWriter, r *http.Request) (any, error) {
		c := C(r)
		return s.qlist(r.Context(), `select * from notifications where tenant_id=$1 and user_id=$2 order by created_at desc limit 100`, c.TID(), c.UID())
	})
	rt.handle("POST", "/notifications/read", "", "Mark notifications read", func(w http.ResponseWriter, r *http.Request) (any, error) {
		c := C(r)
		s.DB.Exec(r.Context(), `update notifications set read_at=now() where tenant_id=$1 and user_id=$2 and read_at is null`, c.TID(), c.UID())
		return withStatus(200, map[string]bool{"ok": true}), nil
	})
}

func offDependents(key string, enabled bool, fl map[string]bool) []string {
	if enabled {
		return nil
	}
	var out []string
	for _, d := range flags.Dependents(key) {
		if !fl[d] {
			out = append(out, d)
		}
	}
	return out
}

var dummyHash, _ = auth.HashPassword("dukaandesk-timing-equaliser")

var commonPasswords = map[string]bool{"12345678": true, "123456789": true, "1234567890": true, "password": true, "password1": true, "password123": true,
	"qwerty123": true, "11111111": true, "00000000": true, "iloveyou": true, "abcd1234": true, "admin123": true, "admin1234": true, "india123": true, "welcome1": true, "12341234": true}

// weakPassword returns why a password is not allowed, or "".
func weakPassword(pw string) string {
	if len(pw) < 8 {
		return "Password needs 8+ characters"
	}
	if len(pw) > 72 {
		return "Password can be at most 72 characters"
	}
	if commonPasswords[strings.ToLower(pw)] {
		return "That password is too common. Pick another one."
	}
	return ""
}

var prefixRe = regexp.MustCompile(`^[A-Za-z0-9-]{1,10}$`)
var vpaRe = regexp.MustCompile(`^[a-zA-Z0-9._-]{2,64}@[a-zA-Z0-9.-]{2,32}$`)
var hexColour = regexp.MustCompile(`^#[0-9a-fA-F]{6}$`)

// checkSettings validates the keys the server acts on and refuses anything that
// isn't plain data. It returns the JSON to merge into the business's settings.
func (s *Server) checkSettings(ctx context.Context, c *Ctx, raw json.RawMessage) (string, error) {
	if len(raw) > 16<<10 {
		return "", BadRequest("Settings are too big")
	}
	m := map[string]any{}
	if err := json.Unmarshal(raw, &m); err != nil {
		return "", BadRequest("settings must be an object")
	}
	intIn := func(k string, lo, hi float64) error {
		v, ok := m[k]
		if !ok || v == nil {
			return nil
		}
		f, isNum := v.(float64)
		if !isNum || f != float64(int64(f)) || f < lo || f > hi {
			return BadRequest(fmt.Sprintf("%s must be a whole number from %v to %v", k, lo, hi))
		}
		return nil
	}
	for k, r := range map[string][2]float64{"portal_link_days": {1, 365}, "dues_reminder_days": {1, 60}, "payment_terms_days": {0, 365},
		"loyalty_points_per_100": {0, 100}, "loyalty_point_value_paise": {0, 10000}, "referral_points": {0, 100000}} {
		if err := intIn(k, r[0], r[1]); err != nil {
			return "", err
		}
	}
	for _, k := range []string{"invoice_prefix", "quote_prefix"} {
		if v, ok := m[k]; ok && v != nil {
			if str, ok := v.(string); !ok || !prefixRe.MatchString(str) {
				return "", BadRequest(k + " can have letters, numbers and - (up to 10)")
			}
		}
	}
	if v, ok := m["upi_vpa"]; ok && v != nil && v != "" {
		if str, ok := v.(string); !ok || !vpaRe.MatchString(str) {
			return "", BadRequest("UPI ID looks wrong (like name@bank)")
		}
	}
	if v, ok := m["lead_owner_id"]; ok && v != nil && v != "" {
		var okU bool
		s.DB.QueryRow(ctx, `select exists(select 1 from users where id::text=$1 and tenant_id=$2 and active)`, fmt.Sprint(v), c.TID()).Scan(&okU)
		if !okU {
			return "", BadRequest("lead_owner_id must be someone in your team")
		}
	}
	if v, ok := m["language"]; ok && v != nil {
		if _, ok := v.(string); !ok {
			return "", BadRequest("language must be text")
		}
	}
	b, _ := json.Marshal(m)
	return string(b), nil
}

func checkBranding(raw json.RawMessage) error {
	if len(raw) > 8<<10 {
		return BadRequest("Branding is too big")
	}
	m := map[string]any{}
	if err := json.Unmarshal(raw, &m); err != nil {
		return BadRequest("branding must be an object")
	}
	for k, v := range m {
		str, ok := v.(string)
		if v != nil && !ok {
			return BadRequest("branding values are text")
		}
		if strings.Contains(strings.ToLower(k), "colo") && str != "" && !hexColour.MatchString(str) {
			return BadRequest("Colours look like #0B6E69")
		}
		if len(str) > 500 {
			return BadRequest("A branding value is too long")
		}
	}
	return nil
}
