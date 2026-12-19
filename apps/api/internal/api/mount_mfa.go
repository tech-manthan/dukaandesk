package api

import (
	"context"
	"encoding/json"
	"net/http"
	"slices"

	"github.com/dukaandesk/api/internal/adapters"
	"github.com/dukaandesk/api/internal/auth"
)

// userJSON is the user row as sent to clients, without secrets.
const userJSON = `to_jsonb(u) - 'password_hash' - 'failed_logins' - 'locked_until' - 'token_version' - 'totp_secret' - 'recovery_codes' - 'totp_last_step'`

func (s *Server) totpKey() []byte {
	return append([]byte("totp-seal:"), s.Cfg.JWTSecret...)
}

func (s *Server) mfaEnabled(ctx context.Context, uid string) bool {
	var on bool
	s.DB.QueryRow(ctx, `select totp_enabled from users where id::text=$1`, uid).Scan(&on)
	return on
}

func (s *Server) finishLogin(ctx context.Context, w http.ResponseWriter, r *http.Request, u *User, mode string, remember bool, method string) (any, error) {
	out, err := s.issueSession(ctx, w, u, mode, remember)
	if err != nil {
		return nil, err
	}
	s.DB.Exec(ctx, `update users set last_login_at=now(), failed_logins=0, locked_until=null where id=$1`, u.ID)
	var t *Tenant
	if u.TenantID != nil {
		t = &Tenant{ID: *u.TenantID}
	}
	s.Audit(ctx, &Ctx{User: u, Tenant: t, IP: s.clientIP(r)}, "user.login", "user", u.ID, map[string]any{"method": method})
	return withStatus(200, out), nil
}

// mfaUser reads the short-lived ticket from the password step.
func (s *Server) mfaUser(ctx context.Context, tok string) (*User, error) {
	cl, err := auth.Parse(s.Cfg.JWTSecret, tok)
	if err != nil || cl.Purpose != "mfa" {
		return nil, Err(401, "mfa_expired", "Sign in again")
	}
	var ub []byte
	var ver int
	if err := s.DB.QueryRow(ctx, `select `+userJSON+`, token_version from users u where id=$1 and active`, cl.UserID).Scan(&ub, &ver); err != nil || ver != cl.Ver {
		return nil, Err(401, "mfa_expired", "Sign in again")
	}
	u := &User{}
	json.Unmarshal(ub, u)
	return u, nil
}

// checkSecondFactor accepts a TOTP code (once per 30-second step) or an unused recovery code.
func (s *Server) checkSecondFactor(ctx context.Context, uid, code string, pending bool) (bool, string) {
	var sealed *string
	var last int64
	var rec []string
	if err := s.DB.QueryRow(ctx, `select totp_secret, totp_last_step, recovery_codes from users where id::text=$1`, uid).Scan(&sealed, &last, &rec); err != nil || sealed == nil {
		return false, ""
	}
	secret, err := auth.Open(s.totpKey(), *sealed)
	if err != nil {
		return false, ""
	}
	if step, ok := auth.VerifyTOTP(secret, code, s.Now(), last); ok {
		// the update only succeeds once per step, so two racing requests can't both use one code
		tag, err := s.DB.Exec(ctx, `update users set totp_last_step=$2 where id::text=$1 and totp_last_step < $2`, uid, step)
		return err == nil && tag.RowsAffected() == 1, "totp"
	}
	if pending {
		return false, ""
	}
	h := auth.HashRecoveryCode(code)
	if slices.Contains(rec, h) {
		tag, err := s.DB.Exec(ctx, `update users set recovery_codes=array_remove(recovery_codes,$2) where id::text=$1 and $2 = any(recovery_codes)`, uid, h)
		return err == nil && tag.RowsAffected() == 1, "recovery_code"
	}
	return false, ""
}

// mfaFailed counts a wrong code like a wrong password: 5 in a row lock the account for 15 minutes.
func (s *Server) mfaFailed(ctx context.Context, uid string) {
	s.DB.Exec(ctx, `update users set failed_logins=failed_logins+1, locked_until=case when failed_logins+1 >= 5 then now()+interval '15 minutes' else locked_until end where id::text=$1`, uid)
}

func (s *Server) mfaLocked(ctx context.Context, uid string) bool {
	var locked bool
	s.DB.QueryRow(ctx, `select coalesce(locked_until > now(), false) from users where id::text=$1`, uid).Scan(&locked)
	return locked
}

// sessionUser is the signed-in user (cookie or bearer), or the holder of an mfa ticket.
func (s *Server) sessionUser(r *http.Request, mfaTok string) (*User, bool, error) {
	if mfaTok != "" {
		u, err := s.mfaUser(r.Context(), mfaTok)
		return u, true, err
	}
	tok, herr := s.credential(r)
	if herr != nil {
		return nil, false, herr
	}
	cl, err := auth.Parse(s.Cfg.JWTSecret, tok)
	if err != nil || cl.Purpose != "" || cl.ImpersonatedBy != "" {
		return nil, false, Err(401, "unauthorized", "Please sign in")
	}
	var ub []byte
	var ver int
	if err := s.DB.QueryRow(r.Context(), `select `+userJSON+`, token_version from users u where id=$1 and active`, cl.UserID).Scan(&ub, &ver); err != nil || ver != cl.Ver {
		return nil, false, Err(401, "unauthorized", "Please sign in")
	}
	u := &User{}
	json.Unmarshal(ub, u)
	return u, false, nil
}

func (s *Server) mountMFA(rt *router) {
	rt.handle("POST", "/auth/login/verify", "", "Finish signing in with a code from the authenticator app (or a recovery code)", func(w http.ResponseWriter, r *http.Request) (any, error) {
		var in struct {
			MFAToken string `json:"mfa_token"`
			Code     string `json:"code"`
			Session  string `json:"session"`
			Remember bool   `json:"remember"`
		}
		if err := readJSON(r, &in); err != nil {
			return nil, err
		}
		if err := s.limited(r, "auth-mfa"); err != nil {
			return nil, err
		}
		u, err := s.mfaUser(r.Context(), in.MFAToken)
		if err != nil {
			return nil, err
		}
		if s.mfaLocked(r.Context(), u.ID) {
			return nil, Err(429, "locked", "Too many wrong codes. Try again in 15 minutes.")
		}
		if !s.mfaEnabled(r.Context(), u.ID) {
			return nil, Err(401, "mfa_setup_required", "Set up two-factor sign-in first")
		}
		ok, method := s.checkSecondFactor(r.Context(), u.ID, in.Code, false)
		if !ok {
			s.mfaFailed(r.Context(), u.ID)
			return nil, Err(401, "bad_code", "That code isn't right")
		}
		s.cancelOpenResets(r.Context(), u.ID)
		return s.finishLogin(r.Context(), w, r, u, sessionMode(in.Session), in.Remember, method)
	}, public)

	rt.handle("POST", "/auth/2fa/setup", "", "Start two-factor setup: a new authenticator secret and its QR address (signed in, or with the mfa_token a super-admin gets at first sign-in)", func(w http.ResponseWriter, r *http.Request) (any, error) {
		var in struct {
			MFAToken string `json:"mfa_token"`
		}
		readJSON(r, &in)
		if err := s.limited(r, "auth-mfa"); err != nil {
			return nil, err
		}
		u, _, err := s.sessionUser(r, in.MFAToken)
		if err != nil {
			return nil, err
		}
		if s.mfaEnabled(r.Context(), u.ID) {
			return nil, Err(409, "mfa_on", "Two-factor sign-in is already on")
		}
		secret := auth.NewTOTPSecret()
		sealed, err := auth.Seal(s.totpKey(), secret)
		if err != nil {
			return nil, err
		}
		s.DB.Exec(r.Context(), `update users set totp_secret=$2, totp_last_step=0 where id=$1 and not totp_enabled`, u.ID, sealed)
		return withStatus(200, map[string]any{"secret": secret, "otpauth_url": auth.TOTPURI(secret, u.Email, "DukaanDesk")}), nil
	}, public)

	rt.handle("POST", "/auth/2fa/enable", "", "Turn on two-factor sign-in with the first code from the app; returns one-time recovery codes", func(w http.ResponseWriter, r *http.Request) (any, error) {
		var in struct {
			MFAToken string `json:"mfa_token"`
			Code     string `json:"code"`
			Session  string `json:"session"`
			Remember bool   `json:"remember"`
		}
		if err := readJSON(r, &in); err != nil {
			return nil, err
		}
		if err := s.limited(r, "auth-mfa"); err != nil {
			return nil, err
		}
		u, viaTicket, err := s.sessionUser(r, in.MFAToken)
		if err != nil {
			return nil, err
		}
		if s.mfaEnabled(r.Context(), u.ID) {
			return nil, Err(409, "mfa_on", "Two-factor sign-in is already on")
		}
		if ok, _ := s.checkSecondFactor(r.Context(), u.ID, in.Code, true); !ok {
			s.mfaFailed(r.Context(), u.ID)
			return nil, Err(400, "bad_code", "That code isn't right. Check the time on your phone and try the newest code.")
		}
		codes, hashes := auth.RecoveryCodes(10)
		// Turning it on signs out every other session.
		s.DB.Exec(r.Context(), `update users set totp_enabled=true, recovery_codes=$2, token_version=token_version+1 where id=$1`, u.ID, hashes)
		s.Audit(r.Context(), &Ctx{User: u, Tenant: tenantOf(u), IP: s.clientIP(r)}, "user.mfa_enabled", "user", u.ID, nil)
		mode := sessionMode(in.Session)
		if !viaTicket && r.Header.Get("Authorization") == "" {
			mode = "cookie"
		}
		out, err := s.issueSession(r.Context(), w, u, mode, in.Remember)
		if err != nil {
			return nil, err
		}
		out["recovery_codes"] = codes
		return withStatus(200, out), nil
	}, public)

	rt.handle("POST", "/auth/2fa/disable", "", "Turn off two-factor sign-in (needs your password and a current code; not allowed for super-admins)", func(w http.ResponseWriter, r *http.Request) (any, error) {
		var in struct {
			Password string `json:"password"`
			Code     string `json:"code"`
			Remember bool   `json:"remember"`
		}
		if err := readJSON(r, &in); err != nil {
			return nil, err
		}
		c := C(r)
		if c.ImpersonatedBy != "" {
			return nil, Forbidden("Support sessions can't change sign-in settings")
		}
		if c.User.Role == "superadmin" {
			return nil, Forbidden("Super-admins must keep two-factor sign-in on")
		}
		if c.Tenant != nil && c.Tenant.RequireMFA {
			return nil, Forbidden("Your business requires two-factor sign-in for everyone")
		}
		if err := s.limited(r, "auth-mfa"); err != nil {
			return nil, err
		}
		var hash string
		s.DB.QueryRow(r.Context(), `select password_hash from users where id=$1`, c.UID()).Scan(&hash)
		if !auth.CheckPassword(hash, in.Password) {
			return nil, BadRequest("Password is wrong")
		}
		if ok, _ := s.checkSecondFactor(r.Context(), c.UID(), in.Code, false); !ok {
			s.mfaFailed(r.Context(), c.UID())
			return nil, BadRequest("That code isn't right")
		}
		s.DB.Exec(r.Context(), `update users set totp_enabled=false, totp_secret=null, recovery_codes='{}', token_version=token_version+1 where id=$1`, c.UID())
		s.Audit(r.Context(), c, "user.mfa_disabled", "user", c.UID(), nil)
		mode := "token"
		if r.Header.Get("Authorization") == "" {
			mode = "cookie"
		}
		out, err := s.issueSession(r.Context(), w, c.User, mode, in.Remember)
		return withStatus(200, out), err
	}, anyUser)

	rt.handle("POST", "/auth/2fa/recovery-codes", "", "Replace your recovery codes (needs a current code)", func(w http.ResponseWriter, r *http.Request) (any, error) {
		var in struct {
			Code string `json:"code"`
		}
		if err := readJSON(r, &in); err != nil {
			return nil, err
		}
		c := C(r)
		if c.ImpersonatedBy != "" {
			return nil, Forbidden("Support sessions can't change sign-in settings")
		}
		if ok, _ := s.checkSecondFactor(r.Context(), c.UID(), in.Code, false); !ok {
			s.mfaFailed(r.Context(), c.UID())
			return nil, BadRequest("That code isn't right")
		}
		codes, hashes := auth.RecoveryCodes(10)
		s.DB.Exec(r.Context(), `update users set recovery_codes=$2 where id=$1`, c.UID(), hashes)
		return withStatus(200, map[string]any{"recovery_codes": codes}), nil
	}, anyUser)

	rt.handle("GET", "/auth/csrf", "", "The CSRF token for this browser's cookie session (call after a page reload)", func(w http.ResponseWriter, r *http.Request) (any, error) {
		if _, err := r.Cookie(sessionCookie); err != nil {
			return nil, Err(401, "unauthorized", "Please sign in")
		}
		if ck, err := r.Cookie(csrfCookie); err == nil && ck.Value != "" {
			return map[string]any{"csrf_token": ck.Value}, nil
		}
		v := adapters.RandToken(16)
		s.setCookie(w, csrfCookie, v, 0, false)
		return map[string]any{"csrf_token": v}, nil
	}, public)

	rt.handle("POST", "/auth/logout", "", "Sign out of this browser (clears the session cookies)", func(w http.ResponseWriter, r *http.Request) (any, error) {
		s.clearCookies(w, sessionCookie, supportCookie, csrfCookie)
		return withStatus(200, map[string]bool{"ok": true}), nil
	}, public)

	rt.handle("POST", "/auth/support/exit", "", "Leave a support session (clears the support cookie)", func(w http.ResponseWriter, r *http.Request) (any, error) {
		s.clearCookies(w, supportCookie)
		return withStatus(200, map[string]bool{"ok": true}), nil
	}, public)

	// A super-admin's own MFA status (they use /admin routes, not /me).
	rt.handle("GET", "/admin/me", "", "The signed-in super-admin", func(w http.ResponseWriter, r *http.Request) (any, error) {
		c := C(r)
		return map[string]any{"user": c.User, "mfa_enabled": s.mfaEnabled(r.Context(), c.UID())}, nil
	}, superadmin)
}

func tenantOf(u *User) *Tenant {
	if u.TenantID == nil {
		return nil
	}
	return &Tenant{ID: *u.TenantID}
}
