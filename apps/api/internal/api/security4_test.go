package api_test

// Attack tests for account recovery (SEC31–SEC34 in docs/SECURITY_REPORT.md):
// password reset, a business-wide two-factor rule, an owner resetting a team
// member's two-factor, and the support step for a lost phone.

import (
	"fmt"
	"regexp"
	"strings"
	"testing"
	"time"

	"github.com/dukaandesk/api/internal/auth"
)

var tokenIn = regexp.MustCompile(`#token=([0-9a-f]{64})`)
var codeIn = regexp.MustCompile(`code: (\d{6})`)

// enable2FA turns on two-factor for a signed-in user; returns the secret and recovery codes.
func enable2FA(t *testing.T, c *client) (string, []string) {
	t.Helper()
	st := c.ok("POST", "/auth/2fa/setup", map[string]any{})
	sec := st["secret"].(string)
	en := c.ok("POST", "/auth/2fa/enable", map[string]any{"code": auth.TOTPCode(sec, time.Now())})
	c.token = en["token"].(string)
	var codes []string
	for _, x := range en["recovery_codes"].([]any) {
		codes = append(codes, x.(string))
	}
	return sec, codes
}

func myEmail(c *client) string {
	return c.ok("GET", "/me", nil)["user"].(map[string]any)["email"].(string)
}

// resetLink asks for a reset and returns the token from the email (or "").
func resetLink(t *testing.T, email string) string {
	before := mail.Count(email)
	(&client{t: t}).ok("POST", "/auth/password/forgot", map[string]any{"email": email})
	srv.WaitBackground()
	if mail.Count(email) == before {
		return ""
	}
	m, _ := mail.Last(email)
	got := tokenIn.FindStringSubmatch(m.Body)
	if got == nil {
		t.Fatalf("no reset link in %q", m.Body)
	}
	return got[1]
}

func TestSEC31_PasswordReset(t *testing.T) {
	owner, _ := business(t, "Reset Shop", "27")
	email := myEmail(owner)
	anon := &client{t: t}

	// the answer is the same for an email with no account
	known := anon.do("POST", "/auth/password/forgot", map[string]any{"email": email})
	unknown := anon.do("POST", "/auth/password/forgot", map[string]any{"email": "nobody-" + email})
	if known.Code != 200 || unknown.Code != 200 || string(known.Body) != string(unknown.Body) {
		t.Fatalf("forgot answers differ: %d %s / %d %s", known.Code, known.Body, unknown.Code, unknown.Body)
	}
	srv.WaitBackground()
	if mail.Count("nobody-"+email) != 0 {
		t.Fatal("mail sent for an email with no account")
	}
	m, _ := mail.Last(email)
	first := tokenIn.FindStringSubmatch(m.Body)[1]

	// the link is stored only as a hash, and the outbox copy hides it
	var stored int
	pool.QueryRow(t.Context(), `select count(*) from password_resets where token_hash=$1`, first).Scan(&stored)
	var shown string
	pool.QueryRow(t.Context(), `select body from outbox where recipient=$1 and template='password reset' order by created_at desc limit 1`, email).Scan(&shown)
	if stored != 0 || strings.Contains(shown, first) || !strings.Contains(shown, "[hidden]") {
		t.Fatalf("reset token kept in the clear (rows=%d, outbox=%q)", stored, shown)
	}
	if r := admin(t).do("GET", "/admin/outbox", nil); strings.Contains(string(r.Body), first) {
		t.Fatal("super-admin can read the reset link in the outbox")
	}

	// only the newest link works
	second := resetLink(t, email)
	if second == "" || second == first {
		t.Fatal("second link not sent")
	}
	if r := anon.do("POST", "/auth/password/reset", map[string]any{"token": first, "password": "Brand-new-pass-31"}); r.Code != 400 || r.ErrCode() != "reset_invalid" {
		t.Fatalf("old link still works: %d %s", r.Code, r.Body)
	}
	// three links an hour per account; a fourth isn't sent (mail bombing)
	third := resetLink(t, email)
	if third == "" {
		t.Fatal("third link not sent")
	}
	if resetLink(t, email) != "" {
		t.Fatal("more than three reset emails in an hour")
	}

	if anon.ok("POST", "/auth/password/reset/check", map[string]any{"token": third})["valid"] != true {
		t.Fatal("fresh link reported invalid")
	}
	// weak password refused and the link isn't used up
	if r := anon.do("POST", "/auth/password/reset", map[string]any{"token": third, "password": "password"}); r.Code != 400 {
		t.Fatalf("weak password accepted: %d", r.Code)
	}
	// bad and hostile tokens
	for _, tok := range []string{"", "x", "' or 1=1 --", strings.Repeat("a", 64), strings.Repeat("0", 5000), third + "00"} {
		if r := anon.do("POST", "/auth/password/reset", map[string]any{"token": tok, "password": "Brand-new-pass-31"}); r.Code != 400 {
			t.Fatalf("token %.20q: %d %s", tok, r.Code, r.Body)
		}
	}

	// many requests at once with one link: exactly one wins
	rs := race(10, func(i int) resp {
		return anon.do("POST", "/auth/password/reset", map[string]any{"token": third, "password": fmt.Sprintf("Race-pass-%02d-x", i)})
	})
	wins, winner := 0, -1
	for i, r := range rs {
		if r.Code == 200 {
			wins++
			winner = i
		}
	}
	if wins != 1 {
		t.Fatalf("one reset link used %d times", wins)
	}
	// every device is signed out, the old password is gone, the new one works
	if r := owner.do("GET", "/me", nil); r.Code != 401 {
		t.Fatalf("old session still works after reset: %d", r.Code)
	}
	if r := anon.do("POST", "/auth/login", map[string]any{"email": email, "password": "secret123"}); r.Code != 401 {
		t.Fatal("old password still works")
	}
	anon.ok("POST", "/auth/login", map[string]any{"email": email, "password": fmt.Sprintf("Race-pass-%02d-x", winner)})
	if r := anon.do("POST", "/auth/password/reset", map[string]any{"token": third, "password": "Another-pass-31"}); r.Code != 400 {
		t.Fatal("used link works again")
	}
	if n, _ := mail.Last(email); !strings.Contains(n.Body, "password for your DukaanDesk account was just changed") {
		t.Fatalf("no notice after the change: %q", n.Body)
	}

	// an expired link fails
	other, _ := business(t, "Reset Shop Two", "27")
	email2 := myEmail(other)
	tok := resetLink(t, email2)
	pool.Exec(t.Context(), `update password_resets set expires_at=now()-interval '1 second' where user_id=(select id from users where email=$1)`, email2)
	if r := anon.do("POST", "/auth/password/reset", map[string]any{"token": tok, "password": "Brand-new-pass-31"}); r.Code != 400 {
		t.Fatalf("expired link works: %d", r.Code)
	}

	// a switched-off team member can't come back with a reset
	staffEmail := fmt.Sprintf("gone%d@staff.test", uniq())
	st := other.ok("POST", "/staff", map[string]any{"name": "Gone", "email": staffEmail, "password": "secret123", "role": "sales"})
	tok = resetLink(t, staffEmail)
	other.ok("PATCH", "/staff/"+id(st), map[string]any{"active": false})
	if r := anon.do("POST", "/auth/password/reset", map[string]any{"token": tok, "password": "Brand-new-pass-31"}); r.Code != 400 {
		t.Fatalf("inactive user reset their password: %d", r.Code)
	}

	// a reset never removes two-factor
	third3, _ := business(t, "Reset Shop Three", "27")
	email3 := myEmail(third3)
	enable2FA(t, third3)
	tok = resetLink(t, email3)
	out := anon.ok("POST", "/auth/password/reset", map[string]any{"token": tok, "password": "Brand-new-pass-31"})
	if out["mfa_enabled"] != true || out["token"] != nil {
		t.Fatalf("reset answer: %v", out)
	}
	login := anon.ok("POST", "/auth/login", map[string]any{"email": email3, "password": "Brand-new-pass-31"})
	if login["token"] != nil || login["mfa_required"] != true {
		t.Fatalf("password reset skipped two-factor: %v", login)
	}
}

func TestSEC32_RequireTwoFactorForEveryone(t *testing.T) {
	owner, _ := business(t, "Strict Shop", "27")
	adm := owner.staff("admin")
	sales := owner.staff("sales")

	if r := owner.do("PUT", "/security/require-2fa", map[string]any{"on": true}); r.Code != 409 {
		t.Fatalf("owner without two-factor could require it: %d %s", r.Code, r.Body)
	}
	if r := adm.do("PUT", "/security/require-2fa", map[string]any{"on": true}); r.Code != 403 {
		t.Fatalf("admin changed the rule: %d", r.Code)
	}
	_, codes := enable2FA(t, owner)
	if r := owner.do("PUT", "/security/require-2fa", map[string]any{"on": true, "code": "123456"}); r.Code != 400 {
		t.Fatalf("wrong code accepted: %d", r.Code)
	}
	out := owner.ok("PUT", "/security/require-2fa", map[string]any{"on": true, "code": codes[0]})
	if out["require_mfa"] != true || out["without_mfa"].(float64) < 2 {
		t.Fatalf("require: %v", out)
	}
	sec := owner.ok("GET", "/security", nil)
	if sec["require_mfa"] != true || len(sec["team"].([]any)) != 3 {
		t.Fatalf("security page: %v", sec)
	}

	// existing sessions without two-factor stop working at once
	if r := sales.do("GET", "/contacts", nil); r.Code != 401 || r.ErrCode() != "mfa_setup_required" {
		t.Fatalf("sales without two-factor still works: %d %s", r.Code, r.Body)
	}
	// and a fresh sign-in only gives a setup ticket
	staffEmail := fmt.Sprintf("late%d@staff.test", uniq())
	owner.ok("POST", "/staff", map[string]any{"name": "Late", "email": staffEmail, "password": "secret123", "role": "sales"})
	anon := &client{t: t}
	lg := anon.ok("POST", "/auth/login", map[string]any{"email": staffEmail, "password": "secret123"})
	if lg["token"] != nil || lg["mfa_setup_required"] != true {
		t.Fatalf("new staff got in without two-factor: %v", lg)
	}
	mt := lg["mfa_token"].(string)
	if r := (&client{t: t, token: mt}).do("GET", "/contacts", nil); r.Code != 401 {
		t.Fatalf("setup ticket used as a session: %d", r.Code)
	}
	st := anon.ok("POST", "/auth/2fa/setup", map[string]any{"mfa_token": mt})
	en := anon.ok("POST", "/auth/2fa/enable", map[string]any{"mfa_token": mt, "code": auth.TOTPCode(st["secret"].(string), time.Now())})
	late := &client{t: t, token: en["token"].(string)}
	late.ok("GET", "/contacts", nil)
	// nobody can switch their own two-factor off while the rule is on
	if r := late.do("POST", "/auth/2fa/disable", map[string]any{"password": "secret123", "code": en["recovery_codes"].([]any)[0]}); r.Code != 403 {
		t.Fatalf("turned two-factor off under the rule: %d %s", r.Code, r.Body)
	}

	// a support session still works, but can't loosen the rule
	tid := owner.ok("GET", "/me", nil)["tenant"].(map[string]any)["id"].(string)
	sup := admin(t).ok("POST", "/admin/tenants/"+tid+"/impersonate", map[string]any{"reason": "SEC32 check"})
	support := &client{t: t, token: sup["token"].(string)}
	support.ok("GET", "/contacts", nil)
	if r := support.do("PUT", "/security/require-2fa", map[string]any{"on": false, "code": codes[1]}); r.Code != 403 {
		t.Fatalf("support session changed the rule: %d", r.Code)
	}
	var audited int
	pool.QueryRow(t.Context(), `select count(*) from audit_log where tenant_id=$1 and action='security.require_mfa'`, tid).Scan(&audited)
	if audited != 1 {
		t.Fatalf("rule change not in the activity log: %d", audited)
	}
	owner.ok("PUT", "/security/require-2fa", map[string]any{"on": false, "code": codes[2]})
	sales.ok("GET", "/contacts", nil)
}

func TestSEC33_OwnerResetsTeamTwoFactor(t *testing.T) {
	owner, tid := business(t, "Phone Lost Shop", "27")
	_, ocodes := enable2FA(t, owner)
	mgr := owner.staff("manager")
	adm := owner.staff("admin")
	sales := owner.staff("sales")
	enable2FA(t, adm)
	_, scodes := enable2FA(t, sales)
	ids := map[string]string{}
	for _, m := range owner.do("GET", "/staff", nil).L() {
		ids[m["role"].(string)] = m["id"].(string)
	}

	if r := owner.do("POST", "/staff/"+ids["owner"]+"/reset-2fa", map[string]any{"password": "secret123", "code": ocodes[0]}); r.Code != 403 {
		t.Fatalf("owner reset their own two-factor here: %d", r.Code)
	}
	if r := adm.do("POST", "/staff/"+ids["owner"]+"/reset-2fa", map[string]any{"password": "secret123"}); r.Code != 403 {
		t.Fatalf("admin reset the owner's two-factor: %d", r.Code)
	}
	if r := mgr.do("POST", "/staff/"+ids["admin"]+"/reset-2fa", map[string]any{"password": "secret123"}); r.Code != 403 {
		t.Fatalf("manager reset an admin: %d %s", r.Code, r.Body)
	}
	if r := sales.do("POST", "/staff/"+ids["admin"]+"/reset-2fa", map[string]any{"password": "secret123", "code": scodes[0]}); r.Code != 403 {
		t.Fatalf("sales reset an admin: %d", r.Code)
	}
	// another business can't touch these people
	other, _ := business(t, "Other Phone Shop", "27")
	if r := other.do("POST", "/staff/"+ids["sales"]+"/reset-2fa", map[string]any{"password": "secret123"}); r.Code != 404 {
		t.Fatalf("cross-business reset: %d", r.Code)
	}
	// the owner needs their password and their own code
	if r := owner.do("POST", "/staff/"+ids["sales"]+"/reset-2fa", map[string]any{"password": "wrong-pass", "code": ocodes[1]}); r.Code != 400 {
		t.Fatalf("wrong password accepted: %d", r.Code)
	}
	if r := owner.do("POST", "/staff/"+ids["sales"]+"/reset-2fa", map[string]any{"password": "secret123", "code": "000000"}); r.Code != 400 {
		t.Fatalf("missing code accepted: %d", r.Code)
	}
	owner.ok("POST", "/staff/"+ids["sales"]+"/reset-2fa", map[string]any{"password": "secret123", "code": ocodes[2]})
	if r := sales.do("GET", "/contacts", nil); r.Code != 401 {
		t.Fatalf("sales still signed in after the reset: %d", r.Code)
	}
	var on bool
	var audited int
	pool.QueryRow(t.Context(), `select totp_enabled from users where id=$1`, ids["sales"]).Scan(&on)
	pool.QueryRow(t.Context(), `select count(*) from audit_log where tenant_id=$1 and action='staff.mfa_reset' and entity_id=$2`, tid, ids["sales"]).Scan(&audited)
	if on || audited != 1 {
		t.Fatalf("reset not done or not logged: on=%v audit=%d", on, audited)
	}
	// support sessions can't do it
	sup := admin(t).ok("POST", "/admin/tenants/"+tid+"/impersonate", map[string]any{"reason": "SEC33 check"})
	if r := (&client{t: t, token: sup["token"].(string)}).do("POST", "/staff/"+ids["admin"]+"/reset-2fa", map[string]any{"password": "secret123"}); r.Code != 403 {
		t.Fatalf("support session reset two-factor: %d", r.Code)
	}
}

// superAdmin makes a super-admin with two-factor and returns it with its recovery codes.
func superAdmin(t *testing.T) (*client, []string) {
	email := fmt.Sprintf("sa%d@test.local", uniq())
	hp, _ := auth.HashPassword("admin-pass-34")
	pool.Exec(t.Context(), `insert into users(tenant_id,name,email,password_hash,role) values(null,'SA',$1,$2,'superadmin')`, email, hp)
	c := &client{t: t}
	mt := c.ok("POST", "/auth/login", map[string]any{"email": email, "password": "admin-pass-34"})["mfa_token"].(string)
	st := c.ok("POST", "/auth/2fa/setup", map[string]any{"mfa_token": mt})
	en := c.ok("POST", "/auth/2fa/enable", map[string]any{"mfa_token": mt, "code": auth.TOTPCode(st["secret"].(string), time.Now())})
	var codes []string
	for _, x := range en["recovery_codes"].([]any) {
		codes = append(codes, x.(string))
	}
	return &client{t: t, token: en["token"].(string)}, codes
}

func TestSEC34_SupportResetForLostPhone(t *testing.T) {
	setup(t)
	sa, sacodes := superAdmin(t)
	next := 0
	step := func() string { next++; return sacodes[next-1] }

	owner, tid := business(t, "Lost Phone Owner", "27")
	email := myEmail(owner)
	phone := fmt.Sprintf("98%08d", uniq())
	pool.Exec(t.Context(), `update users set phone=$2 where email=$1`, email, phone)
	_, ocodes := enable2FA(t, owner)
	var uid string
	pool.QueryRow(t.Context(), `select id from users where email=$1`, email).Scan(&uid)

	// only super-admins, with a real reason and their own fresh code
	if r := owner.do("POST", "/admin/users/"+uid+"/reset-2fa", map[string]any{"reason": "owner asked for this", "code": ocodes[0]}); r.Code != 403 && r.Code != 401 {
		t.Fatalf("business user started a support reset: %d", r.Code)
	}
	if r := sa.do("POST", "/admin/users/"+uid+"/reset-2fa", map[string]any{"reason": "lost", "code": step()}); r.Code != 400 {
		t.Fatalf("short reason accepted: %d", r.Code)
	}
	if r := sa.do("POST", "/admin/users/"+uid+"/reset-2fa", map[string]any{"reason": "Owner called from the number on file", "code": "111111"}); r.Code != 400 {
		t.Fatalf("super-admin without own code: %d", r.Code)
	}
	reason := "Owner called from the number on file and confirmed GSTIN"
	started := sa.ok("POST", "/admin/users/"+uid+"/reset-2fa", map[string]any{"reason": reason, "code": step()})
	rid := started["id"].(string)
	if started["sent_to"] != "sms" || started["code"] != nil {
		t.Fatalf("start: %v", started)
	}
	// the code goes to the phone on file only; support can't read it anywhere
	sms, _ := mail.Last(phone)
	code := codeIn.FindStringSubmatch(sms.Body)[1]
	for _, p := range []string{"/admin/outbox", "/admin/mfa-resets", "/admin/audit-log"} {
		if r := sa.do("GET", p, nil); strings.Contains(string(r.Body), code) || strings.Contains(string(r.Body), "code_hash") {
			t.Fatalf("support can read the phone code at %s", p)
		}
	}
	if alert, _ := mail.Last(email); !strings.Contains(alert.Body, "started resetting two-factor") {
		t.Fatalf("owner not warned by email: %q", alert.Body)
	}
	if r := sa.do("POST", "/admin/users/"+uid+"/reset-2fa", map[string]any{"reason": reason, "code": step()}); r.Code != 409 {
		t.Fatalf("second open reset: %d", r.Code)
	}

	// 4 wrong tries still leave the 5th
	for i := 0; i < 4; i++ {
		if r := sa.do("POST", "/admin/mfa-resets/"+rid+"/verify", map[string]any{"code": "000000"}); r.Code != 400 {
			t.Fatalf("wrong code %d: %d", i, r.Code)
		}
	}
	w := sa.ok("POST", "/admin/mfa-resets/"+rid+"/verify", map[string]any{"code": code})
	if w["status"] != "waiting" {
		t.Fatalf("verify: %v", w)
	}
	// the waiting period is real
	if r := sa.do("POST", "/admin/mfa-resets/"+rid+"/complete", map[string]any{"code": step()}); r.Code != 409 || r.ErrCode() != "not_yet" {
		t.Fatalf("completed before the wait: %d %s", r.Code, r.Body)
	}
	// the person cancels with the link sent to them
	notice, _ := mail.Last(email)
	cancel := tokenIn.FindStringSubmatch(notice.Body)[1]
	var shown string
	pool.QueryRow(t.Context(), `select body from outbox where recipient=$1 and template='two-factor reset scheduled' order by created_at desc limit 1`, email).Scan(&shown)
	if strings.Contains(shown, cancel) {
		t.Fatal("cancel link kept in the outbox")
	}
	pool.Exec(t.Context(), `update mfa_resets set effective_at=now()-interval '1 second' where id=$1`, rid)
	anon := &client{t: t}
	if anon.ok("POST", "/public/mfa-reset/cancel", map[string]any{"token": strings.Repeat("b", 64)})["cancelled"] != false {
		t.Fatal("made-up cancel token worked")
	}
	if anon.ok("POST", "/public/mfa-reset/cancel", map[string]any{"token": cancel})["cancelled"] != true {
		t.Fatal("cancel link didn't work")
	}
	if r := sa.do("POST", "/admin/mfa-resets/"+rid+"/complete", map[string]any{"code": step()}); r.Code != 409 {
		t.Fatalf("cancelled reset completed: %d", r.Code)
	}

	// five wrong codes close a reset, even sent all at once
	rid2 := sa.ok("POST", "/admin/users/"+uid+"/reset-2fa", map[string]any{"reason": reason, "code": step()})["id"].(string)
	sms, _ = mail.Last(phone)
	code2 := codeIn.FindStringSubmatch(sms.Body)[1]
	race(12, func(i int) resp {
		return sa.do("POST", "/admin/mfa-resets/"+rid2+"/verify", map[string]any{"code": fmt.Sprintf("%06d", i)})
	})
	var tries int
	var status string
	pool.QueryRow(t.Context(), `select code_attempts, status from mfa_resets where id=$1`, rid2).Scan(&tries, &status)
	if tries > 5 || status != "failed" {
		t.Fatalf("code tries not capped: %d %s", tries, status)
	}
	if r := sa.do("POST", "/admin/mfa-resets/"+rid2+"/verify", map[string]any{"code": code2}); r.Code != 409 {
		t.Fatalf("closed reset reopened with the right code: %d", r.Code)
	}

	// signing in with the authenticator cancels a reset in progress
	rid3 := sa.ok("POST", "/admin/users/"+uid+"/reset-2fa", map[string]any{"reason": reason, "code": step()})["id"].(string)
	mt := anon.ok("POST", "/auth/login", map[string]any{"email": email, "password": "secret123"})["mfa_token"].(string)
	anon.ok("POST", "/auth/login/verify", map[string]any{"mfa_token": mt, "code": ocodes[1]})
	pool.QueryRow(t.Context(), `select status from mfa_resets where id=$1`, rid3).Scan(&status)
	if status != "cancelled" {
		t.Fatalf("sign-in with two-factor didn't cancel the reset: %s", status)
	}

	// an expired phone code fails
	rid4 := sa.ok("POST", "/admin/users/"+uid+"/reset-2fa", map[string]any{"reason": reason, "code": step()})["id"].(string)
	sms, _ = mail.Last(phone)
	code4 := codeIn.FindStringSubmatch(sms.Body)[1]
	pool.Exec(t.Context(), `update mfa_resets set code_expires_at=now()-interval '1 second' where id=$1`, rid4)
	if r := sa.do("POST", "/admin/mfa-resets/"+rid4+"/verify", map[string]any{"code": code4}); r.Code != 410 {
		t.Fatalf("expired code accepted: %d", r.Code)
	}

	// the full path: code read back, wait, then reset
	rid5 := sa.ok("POST", "/admin/users/"+uid+"/reset-2fa", map[string]any{"reason": reason, "code": step()})["id"].(string)
	sms, _ = mail.Last(phone)
	sa.ok("POST", "/admin/mfa-resets/"+rid5+"/verify", map[string]any{"code": codeIn.FindStringSubmatch(sms.Body)[1]})
	pool.Exec(t.Context(), `update mfa_resets set effective_at=now()-interval '1 second' where id=$1`, rid5)
	if r := sa.do("POST", "/admin/mfa-resets/"+rid5+"/complete", map[string]any{"code": "222222"}); r.Code != 400 {
		t.Fatalf("completed without the super-admin's code: %d", r.Code)
	}
	sa.ok("POST", "/admin/mfa-resets/"+rid5+"/complete", map[string]any{"code": step()})
	if r := owner.do("GET", "/me", nil); r.Code != 401 {
		t.Fatalf("owner's old sessions survived the reset: %d", r.Code)
	}
	if lg := anon.ok("POST", "/auth/login", map[string]any{"email": email, "password": "secret123"}); lg["token"] == nil {
		t.Fatalf("owner can't sign in after the reset: %v", lg)
	}
	var steps int
	pool.QueryRow(t.Context(), `select count(*) from audit_log where tenant_id=$1 and action like 'admin.mfa_reset.%'`, tid).Scan(&steps)
	if steps < 6 {
		t.Fatalf("support steps not in the business's activity log: %d", steps)
	}
	// super-admins can't be reset this way
	var said string
	pool.QueryRow(t.Context(), `select id from users where email='admin@test.local'`).Scan(&said)
	if r := sa.do("POST", "/admin/users/"+said+"/reset-2fa", map[string]any{"reason": reason, "code": "x"}); r.Code != 403 {
		t.Fatalf("super-admin reset: %d", r.Code)
	}
}
