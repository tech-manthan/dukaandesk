package api_test

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/dukaandesk/api/internal/adapters"
	"github.com/dukaandesk/api/internal/api"
	"github.com/dukaandesk/api/internal/auth"
	"github.com/dukaandesk/api/internal/db"
)

// These tests run against a real PostgreSQL database. Set TEST_DATABASE_URL,
// or have postgres://postgres:postgres@localhost:5432/minicrm_test available.
// The test database is wiped at the start of each run.

var (
	once   sync.Once
	pool   *pgxpool.Pool
	srv    *api.Server
	h      http.Handler
	setupE error
	secret = []byte("test-secret")
	mail   = &adapters.Recorder{} // every email and text the API sends to people
)

func setup(t *testing.T) {
	t.Helper()
	once.Do(func() {
		ctx := context.Background()
		url := os.Getenv("TEST_DATABASE_URL")
		if url == "" {
			url = "postgres://postgres:postgres@localhost:5432/minicrm_test?sslmode=disable"
		}
		pool, setupE = db.Connect(ctx, url)
		if setupE != nil {
			return
		}
		if _, setupE = pool.Exec(ctx, `drop schema public cascade; create schema public;`); setupE != nil {
			return
		}
		if _, setupE = db.Migrate(ctx, pool); setupE != nil {
			return
		}
		dir, _ := os.MkdirTemp("", "dd-files")
		ad := adapters.Mocks("http://api.test/api", secret, adapters.LocalStorage{Dir: dir})
		ad.Email, ad.SMS = mail, mail
		srv = api.New(pool, api.Config{JWTSecret: secret, PublicBaseURL: "http://web.test", BackupDir: dir}, ad)
		setupE = srv.SeedPlatform(ctx, "admin@test.local", "admin12345")
		h = srv.Handler()
	})
	if setupE != nil {
		t.Skipf("database not available: %v", setupE)
	}
}

type client struct {
	t     *testing.T
	token string
	ip    string // fixed caller address; empty means a fresh one per request
}

type resp struct {
	Code int
	Body []byte
}

func (r resp) M() map[string]any {
	m := map[string]any{}
	json.Unmarshal(r.Body, &m)
	return m
}
func (r resp) L() []map[string]any {
	var l []map[string]any
	json.Unmarshal(r.Body, &l)
	return l
}
func (r resp) ErrCode() string {
	m := r.M()
	if e, ok := m["error"].(string); ok {
		return e
	}
	if e, ok := m["error"].(map[string]any); ok {
		return fmt.Sprint(e["code"])
	}
	return ""
}

func (c *client) do(method, path string, body any, hdr ...string) resp {
	c.t.Helper()
	var buf bytes.Buffer
	switch b := body.(type) {
	case nil:
	case []byte:
		buf.Write(b)
	default:
		json.NewEncoder(&buf).Encode(b)
	}
	req := httptest.NewRequest(method, "/api"+path, &buf)
	req.Header.Set("Content-Type", "application/json")
	if c.ip != "" {
		req.RemoteAddr = c.ip + ":1234"
	} else {
		k := uniq()
		req.RemoteAddr = fmt.Sprintf("10.%d.%d.%d:1234", k/65536%256, k/256%256, k%256)
	}
	if c.token != "" {
		req.Header.Set("Authorization", "Bearer "+c.token)
	}
	for i := 0; i+1 < len(hdr); i += 2 {
		req.Header.Set(hdr[i], hdr[i+1])
	}
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	return resp{rec.Code, rec.Body.Bytes()}
}

func (c *client) ok(method, path string, body any) map[string]any {
	c.t.Helper()
	r := c.do(method, path, body)
	if r.Code >= 300 {
		c.t.Fatalf("%s %s: %d %s", method, path, r.Code, r.Body)
	}
	return r.M()
}

var n int
var nmu sync.Mutex

func uniq() int {
	nmu.Lock()
	defer nmu.Unlock()
	n++
	return n
}

// business signs up a new business and returns the owner's client.
func business(t *testing.T, name, gstinOrState string) (*client, string) {
	t.Helper()
	setup(t)
	c := &client{t: t}
	in := map[string]any{"business": name, "name": "Owner " + name, "email": fmt.Sprintf("o%d@%s.test", uniq(), strings.ToLower(strings.ReplaceAll(name, " ", ""))), "password": "secret123", "industry": "retail"}
	if len(gstinOrState) == 2 {
		in["state_code"] = gstinOrState
	} else if gstinOrState != "" {
		in["gstin"] = gstinOrState
	}
	out := c.ok("POST", "/auth/signup", in)
	c.token = out["token"].(string)
	return c, out["tenant_id"].(string)
}

func (c *client) staff(role string) *client {
	c.t.Helper()
	email := fmt.Sprintf("%s%d@staff.test", role, uniq())
	c.ok("POST", "/staff", map[string]any{"name": "S " + role, "email": email, "password": "secret123", "role": role})
	nc := &client{t: c.t}
	out := nc.ok("POST", "/auth/login", map[string]any{"email": email, "password": "secret123"})
	nc.token = out["token"].(string)
	return nc
}

var (
	adminOnce  sync.Once
	adminToken string
)

// loginWithMFA signs in a super-admin (or any user with two-factor on), setting up
// two-factor on first sign-in. secret is filled in when setup happens.
func loginWithMFA(t *testing.T, email, password string, secret *string) string {
	c := &client{t: t}
	out := c.ok("POST", "/auth/login", map[string]any{"email": email, "password": password})
	mt, _ := out["mfa_token"].(string)
	if out["mfa_setup_required"] == true {
		st := c.ok("POST", "/auth/2fa/setup", map[string]any{"mfa_token": mt})
		*secret = st["secret"].(string)
		en := c.ok("POST", "/auth/2fa/enable", map[string]any{"mfa_token": mt, "code": auth.TOTPCode(*secret, time.Now())})
		return en["token"].(string)
	}
	if out["mfa_required"] == true {
		// wait for a fresh 30-second step so the code hasn't been used yet
		time.Sleep(time.Until(time.Unix((time.Now().Unix()/30+1)*30, 0)) + 50*time.Millisecond)
		v := c.ok("POST", "/auth/login/verify", map[string]any{"mfa_token": mt, "code": auth.TOTPCode(*secret, time.Now())})
		return v["token"].(string)
	}
	return out["token"].(string)
}

func admin(t *testing.T) *client {
	setup(t)
	adminOnce.Do(func() {
		var secret string
		adminToken = loginWithMFA(t, "admin@test.local", "admin12345", &secret)
	})
	return &client{t: t, token: adminToken}
}

func TestSignupMeAndFlags(t *testing.T) {
	c, _ := business(t, "Signup Shop", "23")
	me := c.ok("GET", "/me", nil)
	fl := me["flags"].(map[string]any)
	if fl["automations"] != true || fl["contacts"] != true {
		t.Fatalf("trial should be Pro with every module on: %v", fl)
	}
	if fl["super_admin"] == true {
		t.Fatal("businesses never get the super-admin module")
	}
	if r := (&client{t: t}).do("GET", "/me", nil); r.Code != 401 {
		t.Fatalf("no token: %d", r.Code)
	}
	if r := (&client{t: t, token: "garbage"}).do("GET", "/me", nil); r.Code != 401 {
		t.Fatalf("bad token: %d", r.Code)
	}
	if r := (&client{t: t}).do("POST", "/auth/login", map[string]any{"email": "nobody@x.test", "password": "x"}); r.Code != 401 {
		t.Fatalf("bad login: %d", r.Code)
	}
}

func TestFeatureFlagOffBlocksRoutes(t *testing.T) {
	c, _ := business(t, "Flag Shop", "23")
	c.ok("POST", "/contacts", map[string]any{"name": "A", "phone": "9000000001"})
	c.ok("PUT", "/flags/khata", map[string]any{"enabled": false})
	r := c.do("GET", "/khata/balances", nil)
	if r.Code != 403 || r.ErrCode() != "feature_off" {
		t.Fatalf("khata off: %d %s", r.Code, r.Body)
	}
	// switching off invoicing also switches off payments and the customer portal
	out := c.ok("PUT", "/flags/invoicing", map[string]any{"enabled": false})
	if out["flags"].(map[string]any)["payments"] == true {
		t.Fatal("payments depends on invoicing")
	}
	if r := c.do("GET", "/payments", nil); r.Code != 403 {
		t.Fatalf("payments should be off: %d", r.Code)
	}
	c.ok("PUT", "/flags/invoicing", map[string]any{"enabled": true})
	if r := c.do("GET", "/payments", nil); r.Code != 200 {
		t.Fatalf("payments back on: %d %s", r.Code, r.Body)
	}
}

func TestTenantIsolation(t *testing.T) {
	a, _ := business(t, "Shop A", "23")
	b, _ := business(t, "Shop B", "23")
	ct := a.ok("POST", "/contacts", map[string]any{"name": "Secret Customer", "phone": "9111111111"})
	id := ct["id"].(string)
	for _, r := range []resp{
		b.do("GET", "/contacts/"+id, nil),
		b.do("PATCH", "/contacts/"+id, map[string]any{"name": "pwned"}),
		b.do("DELETE", "/contacts/"+id, nil),
		b.do("GET", "/contacts/"+id+"/timeline", nil),
	} {
		if r.Code != 404 && r.Code != 403 {
			t.Fatalf("shop B reached shop A's contact: %d %s", r.Code, r.Body)
		}
	}
	list := b.do("GET", "/contacts?q=Secret", nil)
	if strings.Contains(string(list.Body), "Secret Customer") {
		t.Fatal("shop B can list shop A's contact")
	}
	// B can't attach A's contact to its own invoice or deal
	if r := b.do("POST", "/documents", map[string]any{"kind": "invoice", "contact_id": id, "items": []map[string]any{{"name": "x", "qty": 1, "ratePaise": 100, "gstRate": 18}}}); r.Code < 400 {
		t.Fatalf("invoice for another shop's contact: %d %s", r.Code, r.Body)
	}
	if r := b.do("POST", "/deals", map[string]any{"contact_id": id, "title": "steal"}); r.Code < 400 {
		t.Fatalf("deal for another shop's contact: %d %s", r.Code, r.Body)
	}
	got := a.ok("GET", "/contacts/"+id, nil)
	if got["name"] != "Secret Customer" {
		t.Fatalf("contact changed: %v", got["name"])
	}
}

func TestRoles(t *testing.T) {
	owner, _ := business(t, "Role Shop", "23")
	sales := owner.staff("sales")
	if r := sales.do("PUT", "/flags/khata", map[string]any{"enabled": false}); r.Code != 403 {
		t.Fatalf("sales changed flags: %d", r.Code)
	}
	if r := sales.do("POST", "/staff", map[string]any{"name": "x", "email": "x@y.test", "password": "secret123", "role": "admin"}); r.Code != 403 {
		t.Fatalf("sales added staff: %d", r.Code)
	}
	if r := sales.do("GET", "/admin/tenants", nil); r.Code != 403 {
		t.Fatalf("sales reached super-admin: %d", r.Code)
	}
	if r := owner.do("GET", "/admin/tenants", nil); r.Code != 403 {
		t.Fatalf("owner reached super-admin: %d", r.Code)
	}
	// sales only sees their own leads
	owner.ok("POST", "/contacts", map[string]any{"name": "Owner Lead", "phone": "9222222222"})
	mine := sales.ok("POST", "/contacts", map[string]any{"name": "Sales Lead", "phone": "9333333333"})
	list := sales.do("GET", "/contacts", nil)
	if strings.Contains(string(list.Body), "Owner Lead") || !strings.Contains(string(list.Body), "Sales Lead") {
		t.Fatalf("sales scoping wrong: %s", list.Body)
	}
	if r := sales.do("DELETE", "/contacts/"+mine["id"].(string), nil); r.Code != 403 {
		t.Fatalf("sales deleted a contact: %d", r.Code)
	}
}

func TestGSTInvoiceIntraAndInterState(t *testing.T) {
	c, _ := business(t, "GST Shop", "23")
	local := c.ok("POST", "/contacts", map[string]any{"name": "Local", "phone": "9444444441", "state_code": "23"})
	other := c.ok("POST", "/contacts", map[string]any{"name": "Pune", "phone": "9444444442", "state_code": "27"})
	item := []map[string]any{{"name": "AC", "hsn": "8415", "qty": 1, "ratePaise": 4299000, "gstRate": 28}}
	inv := c.ok("POST", "/documents", map[string]any{"kind": "invoice", "contact_id": local["id"], "items": item, "status": "issued"})
	if inv["cgst_paise"].(float64) == 0 || inv["igst_paise"].(float64) != 0 {
		t.Fatalf("intra-state should be CGST+SGST: %v", inv)
	}
	if inv["total_paise"].(float64) != 5502700 {
		t.Fatalf("total: %v", inv["total_paise"])
	}
	if !strings.HasPrefix(inv["number"].(string), "INV/") {
		t.Fatalf("number: %v", inv["number"])
	}
	inv2 := c.ok("POST", "/documents", map[string]any{"kind": "invoice", "contact_id": other["id"], "items": item, "status": "issued"})
	if inv2["igst_paise"].(float64) != 1203720 || inv2["cgst_paise"].(float64) != 0 {
		t.Fatalf("inter-state should be IGST: %v", inv2)
	}
	if inv2["number"] == inv["number"] {
		t.Fatal("invoice numbers repeat")
	}
	page := c.do("GET", "/documents/"+inv["id"].(string)+"/print", nil)
	if page.Code != 200 || !bytes.Contains(page.Body, []byte("CGST")) {
		t.Fatalf("print: %d", page.Code)
	}
}

func TestPaymentLinkWebhookIsIdempotent(t *testing.T) {
	c, _ := business(t, "Pay Shop", "23")
	ct := c.ok("POST", "/contacts", map[string]any{"name": "Payer", "phone": "9555555555"})
	inv := c.ok("POST", "/documents", map[string]any{"kind": "invoice", "contact_id": ct["id"], "status": "issued", "items": []map[string]any{{"name": "Fan", "qty": 1, "ratePaise": 100000, "gstRate": 18}}})
	link := c.ok("POST", "/documents/"+inv["id"].(string)+"/payment-link", map[string]any{})
	ref := fmt.Sprint(link["provider_ref"])
	if ref == "" || ref == "<nil>" {
		t.Fatalf("no provider ref: %v", link)
	}
	body := []byte(fmt.Sprintf(`{"provider_ref":%q,"status":"paid"}`, ref))
	pub := &client{t: t}
	if r := pub.do("POST", "/public/webhooks/payments", body, "X-Signature", "bad"); r.Code != 401 {
		t.Fatalf("unsigned webhook accepted: %d", r.Code)
	}
	sig := adapters.MockPayments{Secret: secret}.Sign(body)
	for i := 0; i < 3; i++ {
		if r := pub.do("POST", "/public/webhooks/payments", body, "X-Signature", sig); r.Code != 200 {
			t.Fatalf("webhook: %d %s", r.Code, r.Body)
		}
	}
	doc := c.ok("GET", "/documents/"+inv["id"].(string), nil)
	if doc["status"] != "paid" || doc["paid_paise"] != doc["total_paise"] {
		t.Fatalf("doc after payment: %v %v %v", doc["status"], doc["paid_paise"], doc["total_paise"])
	}
	cash := c.do("GET", "/cashbook", nil)
	if strings.Count(string(cash.Body), inv["id"].(string)) != 1 {
		t.Fatalf("cashbook should have exactly one entry for the payment: %s", cash.Body)
	}
}

func TestKhataBalance(t *testing.T) {
	c, _ := business(t, "Khata Shop", "23")
	ct := c.ok("POST", "/contacts", map[string]any{"name": "Udhaar", "phone": "9666666666"})
	c.ok("POST", "/khata", map[string]any{"contact_id": ct["id"], "kind": "gave", "amount_paise": 50000})
	out := c.ok("POST", "/khata", map[string]any{"contact_id": ct["id"], "kind": "got", "amount_paise": 20000})
	if out["balance_paise"].(float64) != 30000 {
		t.Fatalf("balance: %v", out["balance_paise"])
	}
	if r := c.do("POST", "/khata", map[string]any{"contact_id": ct["id"], "kind": "gave", "amount_paise": -5}); r.Code != 400 {
		t.Fatalf("negative amount accepted: %d", r.Code)
	}
}

func TestOfflineSyncIsIdempotent(t *testing.T) {
	c, _ := business(t, "Sync Shop", "23")
	ops := map[string]any{"ops": []map[string]any{{"op_id": "op-1", "entity": "contacts", "action": "create", "data": map[string]any{"name": "Offline Lead", "phone": "9777777777"}}}}
	c.ok("POST", "/sync", ops)
	c.ok("POST", "/sync", ops)
	list := c.do("GET", "/contacts?q=Offline", nil)
	if strings.Count(string(list.Body), "Offline Lead") != 1 {
		t.Fatalf("resent op created a duplicate: %s", list.Body)
	}
	pull := c.ok("GET", "/sync/pull?since="+time.Now().Add(-time.Hour).UTC().Format(time.RFC3339), nil)
	if !strings.Contains(fmt.Sprint(pull), "Offline Lead") {
		t.Fatalf("pull misses the contact: %v", pull)
	}
	// sync can't reach another business's rows or unknown tables
	bad := map[string]any{"ops": []map[string]any{{"op_id": "op-2", "entity": "users", "action": "create", "data": map[string]any{"name": "x"}}}}
	r := c.do("POST", "/sync", bad)
	if r.Code == 200 && !strings.Contains(string(r.Body), "error") {
		t.Fatalf("sync into users table: %s", r.Body)
	}
}

func TestPublicBookingPortalAndLeadForm(t *testing.T) {
	c, _ := business(t, "Book Shop", "23")
	me := c.ok("GET", "/me", nil)
	slug := me["tenant"].(map[string]any)["slug"].(string)
	svc := c.ok("POST", "/appointment-services", map[string]any{"name": "Demo", "duration_min": 30, "price_paise": 0,
		"hours": map[string]any{"mon": []string{"10:00", "18:00"}, "tue": []string{"10:00", "18:00"}, "wed": []string{"10:00", "18:00"}, "thu": []string{"10:00", "18:00"}, "fri": []string{"10:00", "18:00"}, "sat": []string{"10:00", "18:00"}, "sun": []string{"10:00", "18:00"}}})
	pub := &client{t: t}
	day := time.Now().AddDate(0, 0, 2).Format("2006-01-02")
	slots := pub.do("GET", fmt.Sprintf("/public/book/%s/slots?service_id=%s&date=%s", slug, svc["id"], day), nil)
	if slots.Code != 200 {
		t.Fatalf("slots: %d %s", slots.Code, slots.Body)
	}
	var list []map[string]any
	json.Unmarshal(slots.Body, &list)
	if len(list) == 0 {
		var m map[string]any
		json.Unmarshal(slots.Body, &m)
		if l, ok := m["slots"].([]any); ok {
			for _, x := range l {
				list = append(list, x.(map[string]any))
			}
		}
	}
	if len(list) == 0 {
		t.Fatalf("no slots: %s", slots.Body)
	}
	start := list[0]["start"]
	book := map[string]any{"service_id": svc["id"], "starts_at": start, "name": "Walk In", "phone": "9888888888"}
	if r := pub.do("POST", "/public/book/"+slug, book); r.Code != 201 && r.Code != 200 {
		t.Fatalf("book: %d %s", r.Code, r.Body)
	}
	if r := pub.do("POST", "/public/book/"+slug, book); r.Code != 409 {
		t.Fatalf("double booking: %d %s", r.Code, r.Body)
	}
	// portal: a wrong token finds nothing
	if r := pub.do("GET", "/public/portal/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", nil); r.Code != 404 {
		t.Fatalf("portal guess: %d", r.Code)
	}
	// lead form
	form := c.ok("POST", "/web-forms", map[string]any{"name": "Site", "fields": []map[string]any{{"key": "name"}, {"key": "phone"}}})
	key := form["public_key"].(string)
	if r := pub.do("POST", "/public/forms/"+key, map[string]any{"name": "Form Lead", "phone": "9999999990"}); r.Code >= 300 {
		t.Fatalf("form: %d %s", r.Code, r.Body)
	}
	if r := pub.do("POST", "/public/forms/"+key, map[string]any{"name": "Bot", "phone": "9999999991", "website": "spam"}); r.Code >= 300 {
		t.Fatalf("honeypot should quietly accept: %d", r.Code)
	}
	l := c.do("GET", "/contacts?q=Bot", nil)
	if strings.Contains(string(l.Body), "9999999991") {
		t.Fatal("honeypot submission was saved")
	}
}

func TestSuperAdmin(t *testing.T) {
	_, tid := business(t, "Admin Target", "23")
	a := admin(t)
	list := a.ok("GET", "/admin/overview", nil)
	if list["feature_usage"] == nil {
		t.Fatalf("overview: %v", list)
	}
	a.ok("PUT", "/admin/tenants/"+tid+"/flags/loyalty", map[string]any{"enabled": false})
	d := a.ok("GET", "/admin/tenants/"+tid, nil)
	found := false
	for _, f := range d["flags"].([]any) {
		m := f.(map[string]any)
		if m["key"] == "loyalty" {
			found = true
			if m["on"] != false || m["source"] != "override_off" {
				t.Fatalf("override: %v", m)
			}
		}
	}
	if !found {
		t.Fatal("loyalty flag missing")
	}
	if r := a.do("POST", "/admin/tenants/"+tid+"/impersonate", map[string]any{}); r.Code != 400 {
		t.Fatalf("impersonate without reason: %d", r.Code)
	}
	imp := a.ok("POST", "/admin/tenants/"+tid+"/impersonate", map[string]any{"reason": "support ticket 12"})
	ic := &client{t: t, token: imp["token"].(string)}
	me := ic.ok("GET", "/me", nil)
	if me["tenant"].(map[string]any)["id"] != tid {
		t.Fatalf("impersonation lands in the wrong business")
	}
	// global switch off
	a.ok("PUT", "/admin/flags/tickets", map[string]any{"enabled": false})
	if r := ic.do("GET", "/tickets", nil); r.Code != 403 {
		t.Fatalf("global switch: %d", r.Code)
	}
	a.ok("PUT", "/admin/flags/tickets", map[string]any{"enabled": true})
	if r := a.do("PUT", "/admin/flags/super_admin", map[string]any{"enabled": false}); r.Code != 400 {
		t.Fatalf("super-admin can be switched off: %d", r.Code)
	}
}

func TestOpenAPI(t *testing.T) {
	setup(t)
	r := (&client{t: t}).do("GET", "/openapi.json", nil)
	if r.Code != 200 {
		t.Fatalf("openapi: %d", r.Code)
	}
	m := r.M()
	if len(m["paths"].(map[string]any)) < 100 {
		t.Fatal("too few paths")
	}
}

func TestDemoSeed(t *testing.T) {
	setup(t)
	msg, err := srv.SeedDemo(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(msg, "Gupta") {
		t.Fatal(msg)
	}
	rep := srv.RunJobs(context.Background(), time.Now())
	_ = rep
}
