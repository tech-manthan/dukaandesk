package api

// Account recovery: password reset by email, a business-wide two-factor requirement,
// an owner resetting a team member's two-factor, and the support step for an owner
// who lost both their phone and their recovery codes.

import (
	"context"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"math/big"
	"net/http"
	"regexp"
	"strings"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"

	"github.com/dukaandesk/api/internal/adapters"
	"github.com/dukaandesk/api/internal/auth"
)

const (
	resetTTL        = 30 * time.Minute // a password reset link works this long
	resetsPerHour   = 3                // links one account can be sent per hour
	mfaCodeTTL      = 30 * time.Minute // the support code sent to the phone on file
	mfaCodeAttempts = 5
)

var hexToken = regexp.MustCompile(`^[0-9a-f]{64}$`)

func hashToken(t string) string {
	h := sha256.Sum256([]byte(t))
	return hex.EncodeToString(h[:])
}

// codeHash keys the 6-digit support code with the server secret and the request id,
// so a copy of the database alone can't be used to work the code out.
func (s *Server) codeHash(id, code string) string {
	m := hmac.New(sha256.New, append([]byte("mfa-reset:"), s.Cfg.JWTSecret...))
	m.Write([]byte(id + ":" + code))
	return hex.EncodeToString(m.Sum(nil))
}

func sixDigits() string {
	n, _ := rand.Int(rand.Reader, big.NewInt(1000000))
	return fmt.Sprintf("%06d", n.Int64())
}

// sendToUser delivers a message to one of our own users (not a customer). The outbox
// keeps a copy with secrets hidden, because super-admins and logs can read the outbox.
func (s *Server) sendToUser(ctx context.Context, tenantID *string, channel, to, template, body, secret string) error {
	to = strings.TrimSpace(to)
	if to == "" {
		return errors.New("no address")
	}
	res, err := s.Ad.Channel(channel).Send(ctx, adapters.Message{Channel: channel, To: to, Subject: "DukaanDesk", Body: body, Template: template, TenantID: deref(tenantID)})
	status, errText := "sent", ""
	if err != nil {
		status, errText = "failed", err.Error()
	}
	shown := body
	if secret != "" {
		shown = strings.ReplaceAll(body, secret, "[hidden]")
	}
	var tid any
	if tenantID != nil {
		tid = *tenantID
	}
	s.DB.Exec(ctx, `insert into outbox(tenant_id,channel,recipient,template,body,status,provider,provider_ref,error) values($1,$2,$3,$4,$5,$6,$7,$8,nullif($9,''))`,
		tid, channel, to, template, shown, status, coalesce(res.Provider, "none"), res.ProviderRef, errText)
	return err
}

func deref(p *string) string {
	if p == nil {
		return ""
	}
	return *p
}

// stepUp checks the caller's own password and, when they have two-factor on, a current code.
func (s *Server) stepUp(ctx context.Context, uid, password, code string, needPassword bool) error {
	if s.mfaLocked(ctx, uid) {
		return Err(429, "locked", "Too many wrong codes. Try again in 15 minutes.")
	}
	if needPassword {
		var hash string
		s.DB.QueryRow(ctx, `select password_hash from users where id::text=$1`, uid).Scan(&hash)
		if !auth.CheckPassword(hash, password) {
			s.mfaFailed(ctx, uid)
			return Err(400, "bad_password", "Your password is wrong")
		}
	}
	if s.mfaEnabled(ctx, uid) {
		if ok, _ := s.checkSecondFactor(ctx, uid, code, false); !ok {
			s.mfaFailed(ctx, uid)
			return Err(400, "bad_code", "That code isn't right")
		}
	}
	return nil
}

// clearMFA turns two-factor off for a user and signs them out everywhere.
func (s *Server) clearMFA(ctx context.Context, uid string) {
	s.DB.Exec(ctx, `update users set totp_enabled=false, totp_secret=null, totp_last_step=0, recovery_codes='{}', token_version=token_version+1 where id::text=$1`, uid)
}

type recoveryUser struct {
	ID, Name, Email, Role string
	Phone, TenantID       *string
	MFA                   bool
}

func (s *Server) recoveryUser(ctx context.Context, where string, arg any) (*recoveryUser, error) {
	u := &recoveryUser{}
	err := s.DB.QueryRow(ctx, `select id::text, name, email, phone, role, tenant_id::text, totp_enabled from users where active and `+where, arg).
		Scan(&u.ID, &u.Name, &u.Email, &u.Phone, &u.Role, &u.TenantID, &u.MFA)
	return u, err
}

// sendPasswordReset runs after the response, so the answer looks and takes the same
// whether or not the email has an account.
func (s *Server) sendPasswordReset(ctx context.Context, email, ip string) {
	u, err := s.recoveryUser(ctx, `email=$1`, email)
	if err != nil {
		return
	}
	var recent int
	s.DB.QueryRow(ctx, `select count(*) from password_resets where user_id::text=$1 and created_at > now() - interval '1 hour'`, u.ID).Scan(&recent)
	if recent >= resetsPerHour {
		return
	}
	tok := adapters.RandToken(32)
	tx, err := s.DB.Begin(ctx)
	if err != nil {
		return
	}
	defer tx.Rollback(ctx)
	// only the newest link works
	tx.Exec(ctx, `update password_resets set used_at=now() where user_id::text=$1 and used_at is null`, u.ID)
	if _, err := tx.Exec(ctx, `insert into password_resets(user_id,token_hash,ip,expires_at) values($1::text::uuid,$2,$3,now()+$4::interval)`, u.ID, hashToken(tok), ip, fmt.Sprintf("%d seconds", int(resetTTL.Seconds()))); err != nil {
		return
	}
	if tx.Commit(ctx) != nil {
		return
	}
	// The token is in the fragment, so it never reaches a server log or a Referer header.
	link := strings.TrimRight(s.Cfg.PublicBaseURL, "/") + "/reset-password#token=" + tok
	s.sendToUser(ctx, u.TenantID, "email", u.Email, "password reset", fmt.Sprintf(
		"Hi %s,\n\nSomeone asked to reset the password for your DukaanDesk account. To choose a new one, open this link within 30 minutes:\n%s\n\nIf you didn't ask, ignore this email and your password stays the same.", u.Name, link), tok)
	s.Audit(ctx, &Ctx{User: &User{ID: u.ID}, Tenant: tenantOf(&User{TenantID: u.TenantID}), IP: ip}, "user.password_reset_requested", "user", u.ID, nil)
}

func (s *Server) mountRecovery(rt *router) {
	// ---- password reset ----
	rt.handle("POST", "/auth/password/forgot", "", "Email a link to choose a new password (the answer is the same whether or not the email has an account)", func(w http.ResponseWriter, r *http.Request) (any, error) {
		var in struct {
			Email string `json:"email"`
		}
		if err := readJSON(r, &in); err != nil {
			return nil, err
		}
		if err := s.limited(r, "auth-reset"); err != nil {
			return nil, err
		}
		email := strings.ToLower(strings.TrimSpace(in.Email))
		if email != "" && len(email) <= 200 && strings.Contains(email, "@") {
			ip := s.clientIP(r)
			s.Background(func(ctx context.Context) { s.sendPasswordReset(ctx, email, ip) })
		}
		return withStatus(200, map[string]any{"ok": true, "message": "If that email has a DukaanDesk account, a reset link is on its way. It works for 30 minutes."}), nil
	}, public, body(map[string]string{"email": ""}))

	rt.handle("POST", "/auth/password/reset/check", "", "Say whether a password reset link still works", func(w http.ResponseWriter, r *http.Request) (any, error) {
		var in struct {
			Token string `json:"token"`
		}
		if err := readJSON(r, &in); err != nil {
			return nil, err
		}
		if err := s.limited(r, "auth-reset"); err != nil {
			return nil, err
		}
		var ok bool
		if hexToken.MatchString(in.Token) {
			s.DB.QueryRow(r.Context(), `select exists(select 1 from password_resets p join users u on u.id=p.user_id where p.token_hash=$1 and p.used_at is null and p.expires_at > now() and u.active)`, hashToken(in.Token)).Scan(&ok)
		}
		return map[string]any{"valid": ok}, nil
	}, public)

	rt.handle("POST", "/auth/password/reset", "", "Choose a new password with the link from the email. Signs out every device; two-factor stays on.", func(w http.ResponseWriter, r *http.Request) (any, error) {
		var in struct {
			Token    string `json:"token"`
			Password string `json:"password"`
		}
		if err := readJSON(r, &in); err != nil {
			return nil, err
		}
		if err := s.limited(r, "auth-reset"); err != nil {
			return nil, err
		}
		bad := Err(400, "reset_invalid", "This reset link has run out or was already used. Ask for a new one.")
		if !hexToken.MatchString(in.Token) {
			return nil, bad
		}
		if msg := weakPassword(in.Password); msg != "" {
			return nil, BadRequest(msg)
		}
		hash, err := auth.HashPassword(in.Password)
		if err != nil {
			return nil, err
		}
		tx, err := s.DB.Begin(r.Context())
		if err != nil {
			return nil, err
		}
		defer tx.Rollback(r.Context())
		var uid string
		// using the link and changing the password happen together, and only once
		err = tx.QueryRow(r.Context(), `update password_resets p set used_at=now() from users u
			where p.token_hash=$1 and p.used_at is null and p.expires_at > now() and u.id=p.user_id and u.active returning p.user_id::text`, hashToken(in.Token)).Scan(&uid)
		if err != nil {
			return nil, bad
		}
		tx.Exec(r.Context(), `update users set password_hash=$2, token_version=token_version+1 where id::text=$1`, uid, hash)
		tx.Exec(r.Context(), `update password_resets set used_at=now() where user_id::text=$1 and used_at is null`, uid)
		if err := tx.Commit(r.Context()); err != nil {
			return nil, err
		}
		u, _ := s.recoveryUser(r.Context(), `id::text=$1`, uid)
		ip := s.clientIP(r)
		s.Audit(r.Context(), &Ctx{User: &User{ID: uid}, Tenant: tenantOf(&User{TenantID: u.TenantID}), IP: ip}, "user.password_reset", "user", uid, nil)
		s.Background(func(ctx context.Context) {
			s.sendToUser(ctx, u.TenantID, "email", u.Email, "password changed", fmt.Sprintf(
				"Hi %s,\n\nThe password for your DukaanDesk account was just changed with a reset link, and every device was signed out. If this wasn't you, contact support now.", u.Name), "")
		})
		return withStatus(200, map[string]any{"ok": true, "mfa_enabled": u.MFA}), nil
	}, public)

	// ---- business-wide two-factor ----
	rt.handle("GET", "/security", "", "Two-factor status for the business: whether it's required and who has it on", func(w http.ResponseWriter, r *http.Request) (any, error) {
		c := C(r)
		team, err := s.qmaps(r.Context(), `select jsonb_build_object('id',id,'name',name,'role',role,'mfa_enabled',totp_enabled) from users where tenant_id=$1 and active order by created_at`, c.TID())
		if err != nil {
			return nil, err
		}
		without := 0
		for _, m := range team {
			if m["mfa_enabled"] != true {
				without++
			}
		}
		return map[string]any{"require_mfa": c.Tenant.RequireMFA, "mfa_enabled": s.mfaEnabled(r.Context(), c.UID()), "team": team, "without_mfa": without}, nil
	})

	rt.handle("PUT", "/security/require-2fa", "", "Owner only: require two-factor sign-in for everyone in the business (needs your own code)", func(w http.ResponseWriter, r *http.Request) (any, error) {
		var in struct {
			On   bool   `json:"on"`
			Code string `json:"code"`
		}
		if err := readJSON(r, &in); err != nil {
			return nil, err
		}
		c := C(r)
		if c.ImpersonatedBy != "" {
			return nil, Forbidden("Support sessions can't change sign-in settings")
		}
		if c.User.Role != "owner" {
			return nil, Forbidden("Only the owner can change this")
		}
		if err := s.limited(r, "auth-mfa"); err != nil {
			return nil, err
		}
		if !s.mfaEnabled(r.Context(), c.UID()) {
			return nil, Err(409, "mfa_off", "Turn on two-factor sign-in for yourself first")
		}
		if err := s.stepUp(r.Context(), c.UID(), "", in.Code, false); err != nil {
			return nil, err
		}
		s.DB.Exec(r.Context(), `update tenants set require_mfa=$2 where id=$1`, c.TID(), in.On)
		s.Audit(r.Context(), c, "security.require_mfa", "tenant", c.TID(), map[string]any{"on": in.On})
		var without int
		s.DB.QueryRow(r.Context(), `select count(*) from users where tenant_id=$1 and active and not totp_enabled`, c.TID()).Scan(&without)
		return withStatus(200, map[string]any{"require_mfa": in.On, "without_mfa": without}), nil
	})

	rt.handle("POST", "/staff/{id}/reset-2fa", "", "Turn off a team member's two-factor after they lose their phone (needs your password, and your code if you use two-factor)", func(w http.ResponseWriter, r *http.Request) (any, error) {
		var in struct {
			Password string `json:"password"`
			Code     string `json:"code"`
		}
		if err := readJSON(r, &in); err != nil {
			return nil, err
		}
		c := C(r)
		if c.ImpersonatedBy != "" {
			return nil, Forbidden("Support sessions can't change sign-in settings")
		}
		id := chi.URLParam(r, "id")
		if id == c.UID() {
			return nil, Forbidden("Use your recovery codes, or ask support, to reset your own two-factor")
		}
		var role string
		var on bool
		if err := s.DB.QueryRow(r.Context(), `select role, totp_enabled from users where id::text=$1 and tenant_id=$2`, id, c.TID()).Scan(&role, &on); err != nil {
			return nil, NotFound()
		}
		if role == "owner" {
			return nil, Forbidden("The owner's two-factor can only be reset by DukaanDesk support")
		}
		if role == "admin" && c.User.Role != "owner" {
			return nil, Forbidden("Only the owner can reset an admin's two-factor")
		}
		if err := s.limited(r, "auth-mfa"); err != nil {
			return nil, err
		}
		if err := s.stepUp(r.Context(), c.UID(), in.Password, in.Code, true); err != nil {
			return nil, err
		}
		if !on {
			return nil, Err(409, "mfa_off", "Two-factor is already off for this person")
		}
		s.clearMFA(r.Context(), id)
		s.Audit(r.Context(), c, "staff.mfa_reset", "user", id, nil)
		if u, err := s.recoveryUser(r.Context(), `id::text=$1`, id); err == nil {
			by := c.User.Name
			s.Background(func(ctx context.Context) {
				s.sendToUser(ctx, u.TenantID, "email", u.Email, "two-factor reset", fmt.Sprintf(
					"Hi %s,\n\n%s turned off two-factor sign-in on your DukaanDesk account so you can set it up again on a new phone. Every device was signed out.", u.Name, by), "")
			})
		}
		return withStatus(200, map[string]any{"ok": true, "require_mfa": c.Tenant.RequireMFA}), nil
	}, needs(auth.ActStaff))

	// ---- support reset for an owner who lost their phone ----
	rt.handle("POST", "/admin/users/{id}/reset-2fa", "", "Start a support reset of two-factor: sends a code to the phone on file, which the person reads back to you (needs your own code)", func(w http.ResponseWriter, r *http.Request) (any, error) {
		var in struct {
			Reason string `json:"reason"`
			Code   string `json:"code"`
		}
		if err := readJSON(r, &in); err != nil {
			return nil, err
		}
		c := C(r)
		in.Reason = strings.TrimSpace(in.Reason)
		if len(in.Reason) < 10 || len(in.Reason) > 500 {
			return nil, BadRequest("Write how the person reached you and how you checked who they are (10 to 500 characters); it goes in the business's activity log")
		}
		if err := s.limited(r, "auth-mfa"); err != nil {
			return nil, err
		}
		u, err := s.recoveryUser(r.Context(), `id::text=$1`, chi.URLParam(r, "id"))
		if err != nil {
			return nil, NotFound()
		}
		if u.Role == "superadmin" {
			return nil, Forbidden("A super-admin's two-factor can't be reset here")
		}
		if !u.MFA {
			return nil, Err(409, "mfa_off", "Two-factor is already off for this person")
		}
		if err := s.stepUp(r.Context(), c.UID(), "", in.Code, false); err != nil {
			return nil, err
		}
		id := uuid.NewString()
		code := sixDigits()
		channel, to := "email", u.Email
		if u.Phone != nil && strings.TrimSpace(*u.Phone) != "" {
			channel, to = "sms", *u.Phone
		}
		_, err = s.DB.Exec(r.Context(), `insert into mfa_resets(id,user_id,tenant_id,requested_by,reason,code_hash,code_expires_at,sent_to) values($1,$2::text::uuid,$3::text::uuid,$4,$5,$6,now()+$7::interval,$8)`,
			id, u.ID, u.TenantID, c.UID(), in.Reason, s.codeHash(id, code), fmt.Sprintf("%d seconds", int(mfaCodeTTL.Seconds())), channel)
		var pe *pgconn.PgError
		if errors.As(err, &pe) && pe.Code == "23505" {
			return nil, Err(409, "reset_open", "There's already an open reset for this person")
		}
		if err != nil {
			return nil, err
		}
		s.adminAudit(r.Context(), c, deref(u.TenantID), "admin.mfa_reset.started", map[string]any{"user": u.ID, "reason": in.Reason, "sent_to": channel})
		s.sendToUser(r.Context(), u.TenantID, channel, to, "two-factor reset code", fmt.Sprintf(
			"DukaanDesk support code: %s. Read it to the support person on your call only if YOU asked to reset two-factor sign-in. It works for 30 minutes.", code), code)
		if channel == "sms" {
			s.sendToUser(r.Context(), u.TenantID, "email", u.Email, "two-factor reset started", fmt.Sprintf(
				"Hi %s,\n\nDukaanDesk support started resetting two-factor sign-in on your account and sent a code to your phone. If you didn't ask for this, don't share the code; signing in with your authenticator app cancels the reset.", u.Name), "")
		}
		return withStatus(201, map[string]any{"id": id, "status": "pending", "sent_to": channel, "code_expires_in": int(mfaCodeTTL.Seconds())}), nil
	}, superadmin, body(map[string]string{"reason": "", "code": ""}))

	rt.handle("POST", "/admin/mfa-resets/{id}/verify", "", "Enter the code the person read back; starts the waiting period they can cancel in", func(w http.ResponseWriter, r *http.Request) (any, error) {
		var in struct {
			Code string `json:"code"`
		}
		if err := readJSON(r, &in); err != nil {
			return nil, err
		}
		c := C(r)
		if err := s.limited(r, "auth-mfa"); err != nil {
			return nil, err
		}
		id := chi.URLParam(r, "id")
		if _, err := uuid.Parse(id); err != nil {
			return nil, NotFound()
		}
		// each try is counted before the code is compared, so racing requests can't get extra tries
		var tries int
		var expired bool
		var stored, uid string
		err := s.DB.QueryRow(r.Context(), `update mfa_resets set code_attempts=code_attempts+1 where id=$1 and status='pending' and code_attempts < $2
			returning code_attempts, code_expires_at < now(), coalesce(code_hash,''), user_id::text`, id, mfaCodeAttempts).Scan(&tries, &expired, &stored, &uid)
		if errors.Is(err, pgx.ErrNoRows) {
			s.DB.Exec(r.Context(), `update mfa_resets set status='failed', code_hash=null where id=$1 and status='pending'`, id)
			return nil, Err(409, "reset_closed", "This reset isn't waiting for a code. Start a new one.")
		}
		if err != nil {
			return nil, err
		}
		if expired {
			s.DB.Exec(r.Context(), `update mfa_resets set status='failed', code_hash=null where id=$1`, id)
			return nil, Err(410, "code_expired", "The code ran out. Start a new reset.")
		}
		if !hmac.Equal([]byte(stored), []byte(s.codeHash(id, strings.TrimSpace(in.Code)))) {
			if tries >= mfaCodeAttempts {
				s.DB.Exec(r.Context(), `update mfa_resets set status='failed', code_hash=null where id=$1`, id)
				s.adminAudit(r.Context(), c, "", "admin.mfa_reset.failed", map[string]any{"reset": id, "user": uid})
				return nil, Err(400, "bad_code", "That code isn't right, and this reset is now closed")
			}
			return nil, Err(400, "bad_code", fmt.Sprintf("That code isn't right. %d tries left.", mfaCodeAttempts-tries))
		}
		cancel := adapters.RandToken(32)
		var effective time.Time
		var tid *string
		err = s.DB.QueryRow(r.Context(), `update mfa_resets set status='waiting', verified_at=now(), code_hash=null, cancel_hash=$2, effective_at=now()+$3::interval
			where id=$1 and status='pending' returning effective_at, tenant_id::text`, id, hashToken(cancel), fmt.Sprintf("%d seconds", int(s.Cfg.MFAResetDelay.Seconds()))).Scan(&effective, &tid)
		if err != nil {
			return nil, Err(409, "reset_closed", "This reset isn't waiting for a code. Start a new one.")
		}
		s.adminAudit(r.Context(), c, deref(tid), "admin.mfa_reset.verified", map[string]any{"reset": id, "user": uid, "effective_at": effective})
		if u, err := s.recoveryUser(r.Context(), `id::text=$1`, uid); err == nil {
			link := strings.TrimRight(s.Cfg.PublicBaseURL, "/") + "/cancel-reset#token=" + cancel
			msg := fmt.Sprintf("DukaanDesk support will turn off two-factor sign-in on your account after %s. If you didn't ask for this, cancel it here: %s",
				effective.In(ist()).Format("2 Jan 3:04 PM IST"), link)
			s.sendToUser(r.Context(), u.TenantID, "email", u.Email, "two-factor reset scheduled", "Hi "+u.Name+",\n\n"+msg, cancel)
			if u.Phone != nil && *u.Phone != "" {
				s.sendToUser(r.Context(), u.TenantID, "sms", *u.Phone, "two-factor reset scheduled", msg, cancel)
			}
		}
		return withStatus(200, map[string]any{"id": id, "status": "waiting", "effective_at": effective}), nil
	}, superadmin)

	rt.handle("POST", "/admin/mfa-resets/{id}/complete", "", "After the waiting period: turn off the person's two-factor so they can set it up again (needs your own code)", func(w http.ResponseWriter, r *http.Request) (any, error) {
		var in struct {
			Code string `json:"code"`
		}
		if err := readJSON(r, &in); err != nil {
			return nil, err
		}
		c := C(r)
		if err := s.limited(r, "auth-mfa"); err != nil {
			return nil, err
		}
		id := chi.URLParam(r, "id")
		if _, err := uuid.Parse(id); err != nil {
			return nil, NotFound()
		}
		if err := s.stepUp(r.Context(), c.UID(), "", in.Code, false); err != nil {
			return nil, err
		}
		var uid string
		var tid *string
		err := s.DB.QueryRow(r.Context(), `update mfa_resets set status='done', completed_at=now(), completed_by=$2
			where id=$1 and status='waiting' and effective_at <= now() returning user_id::text, tenant_id::text`, id, c.UID()).Scan(&uid, &tid)
		if err != nil {
			var status string
			var eff *time.Time
			if s.DB.QueryRow(r.Context(), `select status, effective_at from mfa_resets where id=$1`, id).Scan(&status, &eff) != nil {
				return nil, NotFound()
			}
			if status == "waiting" && eff != nil {
				return nil, Err(409, "not_yet", "The waiting period runs until "+eff.In(ist()).Format("2 Jan 3:04 PM IST")+", so the person has time to cancel")
			}
			return nil, Err(409, "reset_closed", "This reset is "+status)
		}
		s.clearMFA(r.Context(), uid)
		s.adminAudit(r.Context(), c, deref(tid), "admin.mfa_reset.completed", map[string]any{"reset": id, "user": uid})
		if u, err := s.recoveryUser(r.Context(), `id::text=$1`, uid); err == nil {
			s.sendToUser(r.Context(), u.TenantID, "email", u.Email, "two-factor reset done", "Hi "+u.Name+",\n\nDukaanDesk support turned off two-factor sign-in on your account and signed out every device. Sign in with your password and set two-factor up again on your new phone.", "")
		}
		return withStatus(200, map[string]any{"id": id, "status": "done"}), nil
	}, superadmin)

	rt.handle("POST", "/admin/mfa-resets/{id}/cancel", "", "Cancel an open support reset", func(w http.ResponseWriter, r *http.Request) (any, error) {
		c := C(r)
		var tid *string
		err := s.DB.QueryRow(r.Context(), `update mfa_resets set status='cancelled', cancelled_at=now(), cancelled_how='support', code_hash=null
			where id::text=$1 and status in ('pending','waiting') returning tenant_id::text`, chi.URLParam(r, "id")).Scan(&tid)
		if err != nil {
			return nil, Err(409, "reset_closed", "This reset isn't open")
		}
		s.adminAudit(r.Context(), c, deref(tid), "admin.mfa_reset.cancelled", map[string]any{"reset": chi.URLParam(r, "id")})
		return withStatus(200, map[string]any{"status": "cancelled"}), nil
	}, superadmin)

	rt.handle("GET", "/admin/mfa-resets", "", "Support resets of two-factor (?status=pending|waiting|done|cancelled|failed)", func(w http.ResponseWriter, r *http.Request) (any, error) {
		st := r.URL.Query().Get("status")
		return s.qlist(r.Context(), `select m.id, m.status, m.reason, m.sent_to, m.code_attempts, m.code_expires_at, m.effective_at, m.created_at, m.verified_at, m.completed_at, m.cancelled_at, m.cancelled_how,
			u.id as user_id, u.name as user_name, u.email as user_email, t.id as tenant_id, t.name as tenant_name, a.email as requested_by, b.email as completed_by
			from mfa_resets m join users u on u.id=m.user_id left join tenants t on t.id=m.tenant_id join users a on a.id=m.requested_by left join users b on b.id=m.completed_by
			where ($1='' or m.status=$1) order by m.created_at desc limit 200`, st)
	}, superadmin)

	rt.handle("POST", "/public/mfa-reset/cancel", "", "Cancel a support reset of your two-factor with the link from the email or text", func(w http.ResponseWriter, r *http.Request) (any, error) {
		var in struct {
			Token string `json:"token"`
		}
		if err := readJSON(r, &in); err != nil {
			return nil, err
		}
		if err := s.limited(r, "auth-reset"); err != nil {
			return nil, err
		}
		if !hexToken.MatchString(in.Token) {
			return map[string]any{"cancelled": false}, nil
		}
		var uid string
		var tid *string
		err := s.DB.QueryRow(r.Context(), `update mfa_resets set status='cancelled', cancelled_at=now(), cancelled_how='link'
			where cancel_hash=$1 and status in ('pending','waiting') returning user_id::text, tenant_id::text`, hashToken(in.Token)).Scan(&uid, &tid)
		if err != nil {
			return map[string]any{"cancelled": false}, nil
		}
		s.Audit(r.Context(), &Ctx{User: &User{ID: uid}, Tenant: tenantOf(&User{TenantID: tid}), IP: s.clientIP(r)}, "user.mfa_reset_cancelled", "user", uid, map[string]any{"how": "link"})
		return withStatus(200, map[string]any{"cancelled": true}), nil
	}, public)
}

// cancelOpenResets runs when someone signs in with their second factor: they still
// have it, so a support reset in their name is cancelled.
func (s *Server) cancelOpenResets(ctx context.Context, uid string) {
	s.DB.Exec(ctx, `update mfa_resets set status='cancelled', cancelled_at=now(), cancelled_how='signed_in_with_2fa', code_hash=null where user_id::text=$1 and status in ('pending','waiting')`, uid)
}
