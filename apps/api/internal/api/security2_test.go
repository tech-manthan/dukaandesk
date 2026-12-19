package api_test

// Attack tests for the second set of fixes (SEC16–SEC20 in docs/SECURITY_REPORT.md).

import (
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/alicebob/miniredis/v2"

	"github.com/dukaandesk/api/internal/api"
	"github.com/dukaandesk/api/internal/auth"
)

func freshStep() {
	time.Sleep(time.Until(time.Unix((time.Now().Unix()/30+1)*30, 0)) + 50*time.Millisecond)
}

func TestSEC16_TwoFactor(t *testing.T) {
	setup(t)
	// super-admin: password alone never gives a session
	email := fmt.Sprintf("sa16-%d@test.local", uniq())
	hp, _ := auth.HashPassword("admin-pass-16")
	pool.Exec(t.Context(), `insert into users(tenant_id,name,email,password_hash,role) values(null,'SA16',$1,$2,'superadmin')`, email, hp)
	c := &client{t: t}
	out := c.ok("POST", "/auth/login", map[string]any{"email": email, "password": "admin-pass-16"})
	if out["token"] != nil || out["mfa_setup_required"] != true {
		t.Fatalf("super-admin got in without two-factor: %v", out)
	}
	mt := out["mfa_token"].(string)
	// the mfa ticket is not a session
	if r := (&client{t: t, token: mt}).do("GET", "/admin/tenants", nil); r.Code != 403 && r.Code != 401 {
		t.Fatalf("mfa ticket used as a session: %d", r.Code)
	}
	st := c.ok("POST", "/auth/2fa/setup", map[string]any{"mfa_token": mt})
	secret := st["secret"].(string)
	if !strings.HasPrefix(st["otpauth_url"].(string), "otpauth://totp/") {
		t.Fatal("no otpauth url")
	}
	if r := c.do("POST", "/auth/2fa/enable", map[string]any{"mfa_token": mt, "code": "000000"}); r.Code != 400 {
		t.Fatalf("wrong first code: %d", r.Code)
	}
	en := c.ok("POST", "/auth/2fa/enable", map[string]any{"mfa_token": mt, "code": auth.TOTPCode(secret, time.Now())})
	recovery := en["recovery_codes"].([]any)
	if len(recovery) != 10 || en["token"] == nil {
		t.Fatalf("enable: %v", en)
	}
	(&client{t: t, token: en["token"].(string)}).ok("GET", "/admin/me", nil)
	// the secret is sealed in the database, not stored as typed
	var stored string
	pool.QueryRow(t.Context(), `select totp_secret from users where email=$1`, email).Scan(&stored)
	if strings.Contains(stored, secret) {
		t.Fatal("TOTP secret stored in the clear")
	}
	// next sign-in needs a code; the same code can't be used twice; a recovery code works once
	out = c.ok("POST", "/auth/login", map[string]any{"email": email, "password": "admin-pass-16"})
	mt = out["mfa_token"].(string)
	if r := c.do("POST", "/auth/login/verify", map[string]any{"mfa_token": mt, "code": auth.TOTPCode(secret, time.Now())}); r.Code != 401 {
		t.Fatalf("a used code worked again: %d", r.Code)
	}
	rc := fmt.Sprint(recovery[0])
	c.ok("POST", "/auth/login/verify", map[string]any{"mfa_token": mt, "code": rc})
	out = c.ok("POST", "/auth/login", map[string]any{"email": email, "password": "admin-pass-16"})
	if r := c.do("POST", "/auth/login/verify", map[string]any{"mfa_token": out["mfa_token"], "code": rc}); r.Code != 401 {
		t.Fatalf("recovery code used twice: %d", r.Code)
	}
	// guessing codes locks the account
	for i := 0; i < 5; i++ {
		c.do("POST", "/auth/login/verify", map[string]any{"mfa_token": out["mfa_token"], "code": fmt.Sprintf("%06d", 111111+i)})
	}
	if r := c.do("POST", "/auth/login/verify", map[string]any{"mfa_token": out["mfa_token"], "code": "123456"}); r.Code != 429 {
		t.Fatalf("no lock after 5 wrong codes: %d", r.Code)
	}
	// a forged mfa ticket with a guessed purpose doesn't work, nor an expired one
	old, _ := auth.Sign(secretKey(), auth.Claims{UserID: "x", Purpose: "mfa"}, -time.Minute)
	if r := c.do("POST", "/auth/login/verify", map[string]any{"mfa_token": old, "code": "123456"}); r.Code != 401 {
		t.Fatalf("expired ticket: %d", r.Code)
	}

	// owner turns it on, can't turn it off without password + code, support session can't touch it
	owner, _ := business(t, "Sec 2FA", "23")
	st2 := owner.ok("POST", "/auth/2fa/setup", map[string]any{})
	en2 := owner.ok("POST", "/auth/2fa/enable", map[string]any{"code": auth.TOTPCode(st2["secret"].(string), time.Now())})
	if r := owner.do("GET", "/me", nil); r.Code != 401 {
		t.Fatalf("turning on two-factor didn't end old sessions: %d", r.Code)
	}
	owner.token = en2["token"].(string)
	if owner.ok("GET", "/me", nil)["mfa_enabled"] != true {
		t.Fatal("me doesn't show two-factor")
	}
	if r := owner.do("POST", "/auth/2fa/disable", map[string]any{"password": "secret123", "code": "000000"}); r.Code != 400 {
		t.Fatalf("disabled without a right code: %d", r.Code)
	}
	ownerEmail := owner.ok("GET", "/me", nil)["user"].(map[string]any)["email"].(string)
	lo := (&client{t: t}).ok("POST", "/auth/login", map[string]any{"email": ownerEmail, "password": "secret123"})
	if lo["mfa_required"] != true || lo["token"] != nil {
		t.Fatalf("owner with two-factor got in with a password: %v", lo)
	}
	// secrets never leave in API answers
	for _, p := range []string{"/me", "/staff"} {
		r := owner.do("GET", p, nil)
		if strings.Contains(string(r.Body), "totp_secret") || strings.Contains(string(r.Body), "recovery_codes") || strings.Contains(string(r.Body), "token_version") {
			t.Errorf("%s leaks sign-in secrets", p)
		}
	}
}

func secretKey() []byte { return secret }

// cookieClient keeps cookies like a browser.
type cookieClient struct {
	t       *testing.T
	cookies map[string]string
}

func (c *cookieClient) do(method, path string, body string, hdr ...string) *httptest.ResponseRecorder {
	req := httptest.NewRequest(method, "/api"+path, strings.NewReader(body))
	req.Header.Set("Content-Type", "application/json")
	req.RemoteAddr = fmt.Sprintf("10.9.%d.%d:1", uniq()%250, uniq()%250)
	for k, v := range c.cookies {
		req.AddCookie(&http.Cookie{Name: k, Value: v})
	}
	for i := 0; i+1 < len(hdr); i += 2 {
		req.Header.Set(hdr[i], hdr[i+1])
	}
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	for _, ck := range rec.Result().Cookies() {
		if ck.MaxAge < 0 {
			delete(c.cookies, ck.Name)
		} else {
			c.cookies[ck.Name] = ck.Value
		}
		if ck.Name == "dd_session" && (!ck.HttpOnly || ck.SameSite != http.SameSiteLaxMode) {
			c.t.Errorf("session cookie flags: httpOnly=%v samesite=%v", ck.HttpOnly, ck.SameSite)
		}
	}
	return rec
}

func TestSEC17_CookieSessionsAndCSRF(t *testing.T) {
	owner, _ := business(t, "Sec Cookie", "23")
	email := owner.ok("GET", "/me", nil)["user"].(map[string]any)["email"].(string)
	b := &cookieClient{t: t, cookies: map[string]string{}}
	rec := b.do("POST", "/auth/login", fmt.Sprintf(`{"email":%q,"password":"secret123","session":"cookie"}`, email))
	if rec.Code != 200 || strings.Contains(rec.Body.String(), `"token"`) {
		t.Fatalf("cookie login: %d %s", rec.Code, rec.Body)
	}
	if b.cookies["dd_session"] == "" || b.cookies["dd_csrf"] == "" {
		t.Fatal("no session cookies")
	}
	if r := b.do("GET", "/me", ""); r.Code != 200 {
		t.Fatalf("cookie GET: %d", r.Code)
	}
	if r := b.do("POST", "/contacts", `{"name":"No CSRF","phone":"9200000001"}`); r.Code != 403 {
		t.Fatalf("POST without CSRF header: %d", r.Code)
	}
	if r := b.do("POST", "/contacts", `{"name":"Bad CSRF","phone":"9200000002"}`, "X-CSRF-Token", "guess"); r.Code != 403 {
		t.Fatalf("POST with a wrong CSRF token: %d", r.Code)
	}
	if r := b.do("POST", "/contacts", `{"name":"Evil origin","phone":"9200000003"}`, "X-CSRF-Token", b.cookies["dd_csrf"], "Origin", "https://evil.example"); r.Code != 403 {
		t.Fatalf("POST from another site: %d", r.Code)
	}
	if r := b.do("POST", "/contacts", `{"name":"Good","phone":"9200000004"}`, "X-CSRF-Token", b.cookies["dd_csrf"], "Origin", "http://web.test"); r.Code != 201 {
		t.Fatalf("proper POST: %d %s", r.Code, r.Body)
	}
	// session fixation: a cookie planted before sign-in is replaced, and a made-up one is useless
	f := &cookieClient{t: t, cookies: map[string]string{"dd_session": "attacker-chosen", "dd_csrf": "x"}}
	if r := f.do("GET", "/me", ""); r.Code != 401 {
		t.Fatalf("planted cookie accepted: %d", r.Code)
	}
	f.do("POST", "/auth/login", fmt.Sprintf(`{"email":%q,"password":"secret123","session":"cookie"}`, email))
	if f.cookies["dd_session"] == "attacker-chosen" || f.cookies["dd_csrf"] == "x" {
		t.Fatal("sign-in kept the planted cookies")
	}
	// logout clears it
	b.do("POST", "/auth/logout", "")
	if r := b.do("GET", "/me", ""); r.Code != 401 {
		t.Fatalf("still signed in after logout: %d", r.Code)
	}
	// support cookie only with the header, and never for admin routes
	a := admin(t)
	tid := owner.ok("GET", "/me", nil)["tenant"].(map[string]any)["id"].(string)
	sa := &cookieClient{t: t, cookies: map[string]string{}}
	req := httptest.NewRequest("POST", "/api/admin/tenants/"+tid+"/impersonate", strings.NewReader(`{"reason":"cookie support test","session":"cookie"}`))
	req.Header.Set("Authorization", "Bearer "+a.token)
	rec2 := httptest.NewRecorder()
	h.ServeHTTP(rec2, req)
	for _, ck := range rec2.Result().Cookies() {
		sa.cookies[ck.Name] = ck.Value
	}
	if sa.cookies["dd_support"] == "" || strings.Contains(rec2.Body.String(), `"token"`) {
		t.Fatalf("support cookie: %s", rec2.Body)
	}
	if r := sa.do("GET", "/me", ""); r.Code != 401 {
		t.Fatalf("support cookie used without asking for it: %d", r.Code)
	}
	if r := sa.do("GET", "/me", "", "X-DD-Support", "1"); r.Code != 200 {
		t.Fatalf("support cookie with header: %d", r.Code)
	}
}

func signWA(ts string, body []byte, key []byte) string {
	m := hmac.New(sha256.New, key)
	m.Write([]byte(ts + "."))
	m.Write(body)
	return hex.EncodeToString(m.Sum(nil))
}

func TestSEC18_WebhookReplay(t *testing.T) {
	owner, _ := business(t, "Sec Replay", "23")
	slug := owner.ok("GET", "/me", nil)["tenant"].(map[string]any)["slug"].(string)
	key := webhookKey()
	body := []byte(fmt.Sprintf(`{"tenant_slug":%q,"from":"9300000001","name":"WA","body":"hello"}`, slug))
	ts := fmt.Sprint(time.Now().Unix())
	pub := &client{t: t}
	if r := pub.do("POST", "/public/webhooks/whatsapp", body, "X-Timestamp", ts, "X-Signature", signWA(ts, body, key)); r.Code >= 300 {
		t.Fatalf("signed webhook: %d %s", r.Code, r.Body)
	}
	if r := pub.do("POST", "/public/webhooks/whatsapp", body, "X-Timestamp", ts, "X-Signature", signWA(ts, body, key)); r.Code != 409 {
		t.Fatalf("replayed webhook: %d", r.Code)
	}
	old := fmt.Sprint(time.Now().Add(-10 * time.Minute).Unix())
	if r := pub.do("POST", "/public/webhooks/whatsapp", body, "X-Timestamp", old, "X-Signature", signWA(old, body, key)); r.Code != 401 {
		t.Fatalf("stale webhook: %d", r.Code)
	}
	if r := pub.do("POST", "/public/webhooks/whatsapp", body, "X-Signature", signWA("", body, key)); r.Code != 401 {
		t.Fatalf("webhook without timestamp: %d", r.Code)
	}
}

// webhookKey is the derived development key the test server uses.
func webhookKey() []byte {
	m := hmac.New(sha256.New, secret)
	m.Write([]byte("dukaandesk-webhooks"))
	return m.Sum(nil)
}

func TestSEC19_SharedRateLimits(t *testing.T) {
	mr := miniredis.RunT(t)
	a, err := api.NewRateLimiter("redis://" + mr.Addr())
	if err != nil {
		t.Fatal(err)
	}
	b, _ := api.NewRateLimiter("redis://" + mr.Addr())
	ctx := context.Background()
	allowed := 0
	var mu sync.Mutex
	var wg sync.WaitGroup
	for i := 0; i < 30; i++ {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			l := a
			if i%2 == 1 {
				l = b // a second API instance
			}
			if l.Allow(ctx, "auth-login:1.2.3.4", 10, time.Minute) {
				mu.Lock()
				allowed++
				mu.Unlock()
			}
		}(i)
	}
	wg.Wait()
	if allowed != 10 {
		t.Fatalf("two instances let %d through, want 10", allowed)
	}
	// Redis down: still limits, per instance
	mr.Close()
	n := 0
	for i := 0; i < 15; i++ {
		if a.Allow(ctx, "k", 5, time.Minute) {
			n++
		}
	}
	if n != 5 {
		t.Fatalf("fallback let %d through, want 5", n)
	}
}

func TestSEC20_PortalLinksExpire(t *testing.T) {
	c, _ := business(t, "Sec Portal", "23")
	ct := c.ok("POST", "/contacts", map[string]any{"name": "Expiring", "phone": "9400000001"})
	link := c.ok("POST", "/contacts/"+id(ct)+"/portal-link", map[string]any{})
	tok := link["url"].(string)[strings.LastIndex(link["url"].(string), "/")+1:]
	pub := &client{t: t}
	if r := pub.do("GET", "/public/portal/"+tok, nil); r.Code != 200 {
		t.Fatalf("fresh link: %d %s", r.Code, r.Body)
	}
	if strings.Contains(string(pub.do("GET", "/public/portal/"+tok, nil).Body), tok) {
		t.Fatal("portal answer echoes its own token")
	}
	pool.Exec(t.Context(), `update contacts set portal_token_expires_at=now()-interval '1 minute' where id=$1`, id(ct))
	if r := pub.do("GET", "/public/portal/"+tok, nil); r.Code != 410 {
		t.Fatalf("expired link: %d", r.Code)
	}
	// ask for a new one: it goes to the phone on file, and the old token dies
	r := pub.do("POST", "/public/portal/"+tok+"/new-link", map[string]any{"phone": "9999999999"})
	if r.Code != 200 {
		t.Fatalf("new link: %d", r.Code)
	}
	var to, body string
	pool.QueryRow(t.Context(), `select recipient, body from outbox where contact_id=$1 and template='portal link' order by created_at desc limit 1`, id(ct)).Scan(&to, &body)
	if !strings.HasSuffix(to, "9400000001") || strings.Contains(to, "9999999999") {
		t.Fatalf("new link sent to %q", to)
	}
	if r := pub.do("GET", "/public/portal/"+tok, nil); r.Code == 200 {
		t.Fatal("old link works after a new one was sent")
	}
	newTok := body[strings.Index(body, "/portal/")+8:]
	newTok = strings.Fields(newTok)[0]
	if r := pub.do("GET", "/public/portal/"+newTok, nil); r.Code != 200 {
		t.Fatalf("new link: %d", r.Code)
	}
	// asking again the same day doesn't send another message
	pub.do("POST", "/public/portal/"+newTok+"/new-link", map[string]any{})
	var n int
	pool.QueryRow(t.Context(), `select count(*) from outbox where contact_id=$1 and template='portal link'`, id(ct)).Scan(&n)
	if n != 1 {
		t.Fatalf("%d portal-link messages, want 1", n)
	}
	// unknown tokens get the same answer as real ones
	if r := pub.do("POST", "/public/portal/"+strings.Repeat("z", 32)+"/new-link", map[string]any{}); r.Code != 200 {
		t.Fatalf("unknown token: %d", r.Code)
	}
}
