package api_test

// Attack tests from the security review (docs/SECURITY_REPORT.md). Each test is
// named after the finding it guards (SEC-xx).

import (
	"encoding/base64"
	"fmt"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/golang-jwt/jwt/v5"

	"github.com/dukaandesk/api/internal/auth"
)

func id(m map[string]any) string { return fmt.Sprint(m["id"]) }

func TestSEC01_CrossBusinessLinksRejected(t *testing.T) {
	a, _ := business(t, "Sec A", "23")
	b, _ := business(t, "Sec B", "23")
	foreign := a.ok("POST", "/contacts", map[string]any{"name": "A's customer", "phone": "9100000001"})
	aDeal := a.ok("POST", "/deals", map[string]any{"contact_id": id(foreign), "title": "A deal"})
	aStaff := a.ok("GET", "/me", nil)["user"].(map[string]any)["id"]
	mine := b.ok("POST", "/contacts", map[string]any{"name": "B's customer", "phone": "9100000002"})

	cases := []struct {
		name string
		r    resp
	}{
		{"task for another business's contact", b.do("POST", "/tasks", map[string]any{"title": "x", "due_at": time.Now().Format(time.RFC3339), "contact_id": id(foreign)})},
		{"task assigned to another business's user", b.do("POST", "/tasks", map[string]any{"title": "x", "due_at": time.Now().Format(time.RFC3339), "assignee_id": aStaff})},
		{"khata on another business's contact", b.do("POST", "/khata", map[string]any{"contact_id": id(foreign), "kind": "gave", "amount_paise": 100})},
		{"payment for another business's contact", b.do("POST", "/payments", map[string]any{"contact_id": id(foreign), "amount_paise": 100, "method": "cash"})},
		{"invoice linked to another business's deal", b.do("POST", "/documents", map[string]any{"kind": "invoice", "contact_id": id(mine), "deal_id": id(aDeal), "items": []map[string]any{{"name": "x", "qty": 1, "ratePaise": 100, "gstRate": 18}}})},
		{"ticket for another business's contact", b.do("POST", "/tickets", map[string]any{"contact_id": id(foreign), "subject": "x"})},
		{"visit at another business's contact", b.do("POST", "/visits/checkin", map[string]any{"contact_id": id(foreign)})},
		{"sync op on another business's contact", b.do("POST", "/sync", map[string]any{"ops": []map[string]any{{"op_id": "sec01", "entity": "khata", "action": "create", "data": map[string]any{"contact_id": id(foreign), "kind": "gave", "amount_paise": 5}}}})},
	}
	for _, c := range cases {
		if c.r.Code < 400 && !strings.Contains(string(c.r.Body), `"ok":false`) {
			t.Errorf("%s was accepted: %d %s", c.name, c.r.Code, c.r.Body)
		}
	}
}

func TestSEC02_ClientCantSetReadOnlyColumns(t *testing.T) {
	c, _ := business(t, "Sec Mass", "23")
	ct := c.ok("POST", "/contacts", map[string]any{"name": "M", "phone": "9100000003"})
	forged := "00000000-0000-0000-0000-000000000001"
	k := c.ok("POST", "/khata", map[string]any{"contact_id": id(ct), "kind": "gave", "amount_paise": 100, "__internal_created_by": true, "created_by": forged})
	if k["created_by"] == forged {
		t.Fatal("client set created_by")
	}
	out := c.ok("POST", "/sync", map[string]any{"ops": []map[string]any{{"op_id": "sec02", "entity": "khata", "action": "create",
		"data": map[string]any{"contact_id": id(ct), "kind": "gave", "amount_paise": 100, "__internal_created_by": true, "created_by": forged}}}})
	if strings.Contains(fmt.Sprint(out), forged) {
		t.Fatal("sync let the client set created_by")
	}
}

func TestSEC03_TokensRevokedAndTamperProof(t *testing.T) {
	c, tid := business(t, "Sec Tok", "23")
	_, other := business(t, "Sec Tok Other", "23")
	me := c.ok("GET", "/me", nil)
	uid := me["user"].(map[string]any)["id"].(string)
	pub := &client{t: t}

	// alg=none
	none := jwt.NewWithClaims(jwt.SigningMethodNone, auth.Claims{UserID: uid, TenantID: tid, Role: "owner"})
	ns, _ := none.SignedString(jwt.UnsafeAllowNoneSignatureType)
	// wrong secret
	wrong, _ := auth.Sign([]byte("not-the-secret"), auth.Claims{UserID: uid, TenantID: tid, Role: "owner"}, time.Hour)
	// right secret but pointing the user at another business
	cross, _ := auth.Sign(secret, auth.Claims{UserID: uid, TenantID: other, Role: "owner"}, time.Hour)
	// expired
	old, _ := auth.Sign(secret, auth.Claims{UserID: uid, TenantID: tid, Role: "owner"}, -time.Minute)
	for name, tok := range map[string]string{"none": ns, "wrong secret": wrong, "other business": cross, "expired": old} {
		pub.token = tok
		if r := pub.do("GET", "/me", nil); r.Code != 401 {
			t.Errorf("%s token accepted: %d", name, r.Code)
		}
	}
	// change password signs out other devices
	oldToken := c.token
	out := c.ok("POST", "/auth/change-password", map[string]any{"current": "secret123", "new": "brand-new-pass-9"})
	if r := (&client{t: t, token: oldToken}).do("GET", "/me", nil); r.Code != 401 {
		t.Fatalf("old token still works after password change: %d", r.Code)
	}
	c.token = out["token"].(string)
	c.ok("GET", "/me", nil)
	c.ok("POST", "/auth/logout-all", map[string]any{})
	if r := c.do("GET", "/me", nil); r.Code != 401 {
		t.Fatalf("logout-all didn't sign out: %d", r.Code)
	}
}

func TestSEC04_TokenNotAcceptedInAddressExceptPrint(t *testing.T) {
	c, _ := business(t, "Sec Query", "23")
	pub := &client{t: t}
	if r := pub.do("GET", "/contacts?token="+c.token, nil); r.Code != 401 {
		t.Fatalf("token in the address worked for an API call: %d", r.Code)
	}
}

func TestSEC05_LoginBruteForce(t *testing.T) {
	c, _ := business(t, "Sec Brute", "23")
	email := c.ok("GET", "/me", nil)["user"].(map[string]any)["email"].(string)
	// account lockout: 5 wrong passwords, then even the right one is refused for a while
	for i := 0; i < 5; i++ {
		(&client{t: t}).do("POST", "/auth/login", map[string]any{"email": email, "password": "wrong-" + fmt.Sprint(i)})
	}
	if r := (&client{t: t}).do("POST", "/auth/login", map[string]any{"email": email, "password": "secret123"}); r.Code != 429 {
		t.Fatalf("no lockout after 5 wrong passwords: %d", r.Code)
	}
	// per-address limit, and X-Forwarded-For doesn't get round it
	fixed := &client{t: t, ip: "203.0.113.9"}
	got429 := false
	for i := 0; i < 15; i++ {
		r := fixed.do("POST", "/auth/login", map[string]any{"email": fmt.Sprintf("nobody%d@x.test", i), "password": "x"}, "X-Forwarded-For", fmt.Sprintf("1.2.3.%d", i))
		if r.Code == 429 {
			got429 = true
		}
	}
	if !got429 {
		t.Fatal("no rate limit on login from one address (spoofed X-Forwarded-For bypassed it)")
	}
}

func TestSEC06_WeakPasswordsRefused(t *testing.T) {
	setup(t)
	r := (&client{t: t}).do("POST", "/auth/signup", map[string]any{"business": "Weak", "name": "W", "email": "weak@x.test", "password": "password123"})
	if r.Code != 400 {
		t.Fatalf("common password accepted: %d", r.Code)
	}
}

func TestSEC07_UploadsCantCarryPages(t *testing.T) {
	c, _ := business(t, "Sec Files", "23")
	html := base64.StdEncoding.EncodeToString([]byte("<html><script>alert(1)</script></html>"))
	if r := c.do("POST", "/files", map[string]any{"name": "photo.png", "base64": html}); r.Code != 400 {
		t.Fatalf("HTML uploaded as a photo: %d %s", r.Code, r.Body)
	}
	if r := c.do("POST", "/files", map[string]any{"name": "x.html", "base64": html}); r.Code != 400 {
		t.Fatalf("HTML file accepted: %d", r.Code)
	}
	png := append([]byte("\x89PNG\r\n\x1a\n"), make([]byte, 32)...)
	up := c.ok("POST", "/files", map[string]any{"name": "a.png", "base64": base64.StdEncoding.EncodeToString(png)})
	req := httptest.NewRequest("GET", fmt.Sprint(up["url"]), nil)
	req.Header.Set("Authorization", "Bearer "+c.token)
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	if rec.Code != 200 || rec.Header().Get("Content-Type") != "image/png" || rec.Header().Get("X-Content-Type-Options") != "nosniff" {
		t.Fatalf("file served as %d %q nosniff=%q", rec.Code, rec.Header().Get("Content-Type"), rec.Header().Get("X-Content-Type-Options"))
	}
	// another business can't read it
	o, _ := business(t, "Sec Files Other", "23")
	req2 := httptest.NewRequest("GET", fmt.Sprint(up["url"]), nil)
	req2.Header.Set("Authorization", "Bearer "+o.token)
	rec2 := httptest.NewRecorder()
	h.ServeHTTP(rec2, req2)
	if rec2.Code != 404 {
		t.Fatalf("another business read the file: %d", rec2.Code)
	}
}

func TestSEC08_CSVFormulaInjection(t *testing.T) {
	c, _ := business(t, "Sec CSV", "23")
	c.ok("POST", "/contacts", map[string]any{"name": `=HYPERLINK("http://evil.example","click")`, "phone": "9100000004"})
	r := c.do("GET", "/exports/contacts.csv", nil)
	if r.Code != 200 {
		t.Fatalf("export: %d", r.Code)
	}
	if strings.Contains(string(r.Body), "\n=HYPERLINK") || strings.Contains(string(r.Body), ",=HYPERLINK") || strings.HasPrefix(strings.TrimPrefix(string(r.Body), "\xEF\xBB\xBF"), "=") {
		t.Fatalf("formula left live in CSV: %s", r.Body)
	}
}

func TestSEC09_StaffCantEscalate(t *testing.T) {
	owner, _ := business(t, "Sec Esc", "23")
	adminEmail := fmt.Sprintf("adm%d@esc.test", uniq())
	owner.ok("POST", "/staff", map[string]any{"name": "Adm", "email": adminEmail, "password": "secret123", "role": "admin"})
	adm := &client{t: t}
	adm.token = adm.ok("POST", "/auth/login", map[string]any{"email": adminEmail, "password": "secret123"})["token"].(string)
	admID := adm.ok("GET", "/me", nil)["user"].(map[string]any)["id"].(string)
	if r := adm.do("POST", "/staff", map[string]any{"name": "x", "email": fmt.Sprintf("x%d@esc.test", uniq()), "password": "secret123", "role": "admin"}); r.Code != 403 {
		t.Errorf("admin made another admin: %d", r.Code)
	}
	if r := adm.do("PATCH", "/staff/"+admID, map[string]any{"permissions": map[string]bool{"settings": true}}); r.Code != 403 {
		t.Errorf("user changed own permissions: %d", r.Code)
	}
	sales := owner.staff("sales")
	sid := sales.ok("GET", "/me", nil)["user"].(map[string]any)["id"].(string)
	if r := owner.do("PATCH", "/staff/"+sid, map[string]any{"permissions": map[string]bool{"superpower": true}}); r.Code != 400 {
		t.Errorf("unknown permission accepted: %d", r.Code)
	}
	if r := sales.do("PATCH", "/staff/"+sid, map[string]any{"role": "admin"}); r.Code != 403 {
		t.Errorf("sales promoted themselves: %d", r.Code)
	}
	if r := owner.do("PATCH", "/staff/"+sid, map[string]any{"role": "superadmin"}); r.Code != 400 {
		t.Errorf("superadmin role handed out: %d", r.Code)
	}
}

func TestSEC10_SalesSeeOnlyTheirCustomersMoney(t *testing.T) {
	owner, _ := business(t, "Sec Money", "23")
	sales := owner.staff("sales")
	ct := owner.ok("POST", "/contacts", map[string]any{"name": "Owner Only Customer", "phone": "9100000005"})
	owner.ok("POST", "/khata", map[string]any{"contact_id": id(ct), "kind": "gave", "amount_paise": 1000})
	owner.ok("POST", "/documents", map[string]any{"kind": "invoice", "contact_id": id(ct), "status": "issued", "items": []map[string]any{{"name": "x", "qty": 1, "ratePaise": 1000, "gstRate": 18}}})
	for _, p := range []string{"/khata/balances", "/dues", "/payments", "/documents", "/khata"} {
		if r := sales.do("GET", p, nil); strings.Contains(string(r.Body), "Owner Only Customer") || strings.Contains(string(r.Body), id(ct)) {
			t.Errorf("sales sees the owner's customer in %s", p)
		}
	}
}

func TestSEC11_CORSAndHeaders(t *testing.T) {
	setup(t)
	r := httptest.NewRequest("OPTIONS", "/api/me", nil)
	r.Header.Set("Origin", "https://evil.example")
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, r)
	if rec.Header().Get("Access-Control-Allow-Origin") != "" {
		t.Fatal("CORS allowed an unknown site")
	}
	r2 := httptest.NewRequest("GET", "/api/public/plans", nil)
	r2.Header.Set("Origin", "http://web.test")
	rec2 := httptest.NewRecorder()
	h.ServeHTTP(rec2, r2)
	if rec2.Header().Get("Access-Control-Allow-Origin") != "http://web.test" {
		t.Fatal("CORS refused the web app's own origin")
	}
	for _, k := range []string{"X-Content-Type-Options", "X-Frame-Options", "Content-Security-Policy", "Referrer-Policy"} {
		if rec2.Header().Get(k) == "" {
			t.Errorf("missing %s", k)
		}
	}
}

func TestSEC12_InjectionAndBadInput(t *testing.T) {
	c, _ := business(t, "Sec Inject", "23")
	c.ok("POST", "/contacts", map[string]any{"name": "<script>alert(1)</script>", "phone": "9100000006"})
	for _, p := range []string{
		"/contacts?q=%27%20or%201%3D1%20--",
		"/contacts?type=lead%27%3B%20drop%20table%20contacts%3B--",
		"/contacts?offset=-5&limit=99999",
		"/reports/sales?from=2026-01-01%27&to=x",
		"/search?q=%25%27%29%20union%20select%20password_hash%20from%20users--",
	} {
		r := c.do("GET", p, nil)
		if r.Code >= 500 || strings.Contains(string(r.Body), "$2a$") {
			t.Errorf("%s: %d %s", p, r.Code, r.Body)
		}
	}
	// stored XSS in the invoice print page is escaped
	ct := c.ok("GET", "/contacts?q=script", nil)["items"].([]any)[0].(map[string]any)
	inv := c.ok("POST", "/documents", map[string]any{"kind": "invoice", "contact_id": ct["id"], "status": "issued", "notes": "<img src=x onerror=alert(1)>", "items": []map[string]any{{"name": "<b>TV</b>", "qty": 1, "ratePaise": 100, "gstRate": 18}}})
	page := c.do("GET", "/documents/"+id(inv)+"/print", nil)
	if strings.Contains(string(page.Body), "<script>alert") || strings.Contains(string(page.Body), "<img src=x") || strings.Contains(string(page.Body), "<b>TV</b>") {
		t.Fatal("print page doesn't escape customer text")
	}
	// negative and absurd amounts
	for _, it := range []map[string]any{{"name": "x", "qty": -1, "ratePaise": 100, "gstRate": 18}, {"name": "x", "qty": 1, "ratePaise": -100, "gstRate": 18}, {"name": "x", "qty": 1, "ratePaise": 100, "gstRate": 7}, {"name": "x", "qty": 1, "ratePaise": 100, "gstRate": 18, "discountPct": 150}} {
		if r := c.do("POST", "/documents", map[string]any{"kind": "invoice", "contact_id": ct["id"], "items": []map[string]any{it}}); r.Code != 400 {
			t.Errorf("bad line %v accepted: %d", it, r.Code)
		}
	}
	if r := c.do("POST", "/contacts", []byte(`{"name":`+strings.Repeat(`"x`, 1)+`}`)); r.Code != 400 {
		t.Errorf("broken JSON: %d", r.Code)
	}
	big := strings.Repeat("a", 2<<20)
	if r := c.do("POST", "/contacts", map[string]any{"name": big}); r.Code != 413 {
		t.Errorf("2 MB body: %d", r.Code)
	}
}

func TestSEC13_PublicPagesStayInTheirLane(t *testing.T) {
	c, tid := business(t, "Sec Public", "23")
	pub := &client{t: t}
	ct := c.ok("POST", "/contacts", map[string]any{"name": "Portal One", "phone": "9100000007"})
	other := c.ok("POST", "/contacts", map[string]any{"name": "Portal Two", "phone": "9100000008"})
	inv := c.ok("POST", "/documents", map[string]any{"kind": "invoice", "contact_id": id(other), "status": "issued", "items": []map[string]any{{"name": "x", "qty": 1, "ratePaise": 1000, "gstRate": 18}}})
	sent := c.ok("POST", "/documents/"+id(inv)+"/send", map[string]any{"channel": "whatsapp"})
	_ = sent
	// portal of contact one can't open contact two's invoice
	c.ok("POST", "/documents", map[string]any{"kind": "invoice", "contact_id": id(ct), "status": "issued", "items": []map[string]any{{"name": "x", "qty": 1, "ratePaise": 1000, "gstRate": 18}}})
	var tok string
	pool.QueryRow(t.Context(), `select coalesce(portal_token,'') from contacts where id=$1`, id(ct)).Scan(&tok)
	if tok == "" {
		tok = strings.Repeat("b", 32)
		pool.Exec(t.Context(), `update contacts set portal_token=$2 where id=$1`, id(ct), tok)
	}
	if r := pub.do("GET", "/public/portal/"+tok+"/documents/"+id(inv), nil); r.Code != 404 {
		t.Fatalf("portal opened another customer's invoice: %d", r.Code)
	}
	if r := pub.do("POST", "/public/webhooks/leads/indiamart/wrong-key", map[string]any{"name": "x", "phone": "9100000009"}); r.Code != 404 {
		t.Fatalf("lead webhook with a wrong key: %d", r.Code)
	}
	if r := pub.do("POST", "/public/webhooks/whatsapp", []byte(`{"from":"9100000010","body":"hi"}`)); r.Code != 401 {
		t.Fatalf("unsigned WhatsApp webhook: %d", r.Code)
	}
	// suspended business: no API, no public pages
	a := admin(t)
	slug := c.ok("GET", "/me", nil)["tenant"].(map[string]any)["slug"].(string)
	a.ok("PATCH", "/admin/tenants/"+tid, map[string]any{"status": "suspended"})
	if r := c.do("GET", "/contacts", nil); r.Code != 402 {
		t.Errorf("suspended business still works: %d", r.Code)
	}
	if r := pub.do("GET", "/public/book/"+slug, nil); r.Code != 404 {
		t.Errorf("suspended booking page: %d", r.Code)
	}
	if r := pub.do("GET", "/public/portal/"+tok, nil); r.Code != 404 {
		t.Errorf("suspended portal: %d", r.Code)
	}
	a.ok("PATCH", "/admin/tenants/"+tid, map[string]any{"status": "active"})
}

func TestSEC14_FeatureFlagsHoldEverywhere(t *testing.T) {
	c, _ := business(t, "Sec Flags", "23")
	c.ok("PUT", "/flags/catalogue", map[string]any{"enabled": false})
	out := c.ok("POST", "/sync", map[string]any{"ops": []map[string]any{{"op_id": "sec14", "entity": "products", "action": "create", "data": map[string]any{"name": "x", "price_paise": 1}}}})
	if !strings.Contains(fmt.Sprint(out), "ok:false") {
		t.Fatalf("sync created a product with the catalogue off: %v", out)
	}
	for _, p := range []string{"/products", "/products-low-stock"} {
		if r := c.do("GET", p, nil); r.Code != 403 {
			t.Errorf("%s with catalogue off: %d", p, r.Code)
		}
	}
	// a Starter business can't switch on a Pro module
	c.ok("PUT", "/flags/catalogue", map[string]any{"enabled": true})
	a := admin(t)
	tid := c.ok("GET", "/me", nil)["tenant"].(map[string]any)["id"].(string)
	a.ok("PATCH", "/admin/tenants/"+tid, map[string]any{"plan_code": "starter", "status": "active"})
	if r := c.do("PUT", "/flags/automations", map[string]any{"enabled": true}); r.Code != 402 {
		t.Errorf("starter switched on automations: %d", r.Code)
	}
	if r := c.do("GET", "/automations", nil); r.Code != 403 {
		t.Errorf("starter reached automations: %d", r.Code)
	}
}

func TestSEC15_SupportSessionEndsWithAdmin(t *testing.T) {
	_, tid := business(t, "Sec Imp", "23")
	setup(t)
	email := fmt.Sprintf("sa%d@test.local", uniq())
	h2, _ := auth.HashPassword("admin-pass-1")
	pool.Exec(t.Context(), `insert into users(tenant_id,name,email,password_hash,role) values(null,'SA2',$1,$2,'superadmin')`, email, h2)
	sa := &client{t: t}
	sa.token = sa.ok("POST", "/auth/login", map[string]any{"email": email, "password": "admin-pass-1"})["token"].(string)
	imp := sa.ok("POST", "/admin/tenants/"+tid+"/impersonate", map[string]any{"reason": "testing support"})
	ic := &client{t: t, token: imp["token"].(string)}
	ic.ok("GET", "/me", nil)
	if r := ic.do("POST", "/auth/change-password", map[string]any{"current": "secret123", "new": "taken-over-123"}); r.Code != 403 {
		t.Errorf("support session changed the owner's password: %d", r.Code)
	}
	pool.Exec(t.Context(), `update users set active=false where email=$1`, email)
	if r := ic.do("GET", "/me", nil); r.Code != 401 {
		t.Fatalf("support session outlived the admin's access: %d", r.Code)
	}
}
