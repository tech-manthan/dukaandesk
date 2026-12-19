package api_test

// Second-round (advanced) attack tests: automated sweeps over every route in the
// registry, race conditions and business-logic abuse. SEC21–SEC30 in the report.

import (
	"fmt"
	"strings"
	"sync"
	"testing"
	"time"
)

func fill(path, val string) string {
	out := []byte{}
	for i := 0; i < len(path); i++ {
		if path[i] == '{' {
			j := strings.IndexByte(path[i:], '}')
			out = append(out, val...)
			i += j
			continue
		}
		out = append(out, path[i])
	}
	return string(out)
}

// victim builds a business full of records whose text all carries the marker.
func victim(t *testing.T, marker, phone string) (*client, []string) {
	a, _ := business(t, "Victim "+marker, "23")
	ids := []string{}
	add := func(m map[string]any) {
		if v := fmt.Sprint(m["id"]); v != "" && v != "<nil>" {
			ids = append(ids, v)
		}
	}
	ct := a.ok("POST", "/contacts", map[string]any{"name": marker + " customer", "phone": phone, "email": strings.ToLower(marker) + "@victim.test"})
	add(ct)
	add(a.ok("POST", "/deals", map[string]any{"contact_id": id(ct), "title": marker + " deal", "value_paise": 1000}))
	add(a.ok("POST", "/tasks", map[string]any{"title": marker + " task", "due_at": time.Now().Add(time.Hour).Format(time.RFC3339), "contact_id": id(ct)}))
	prod := a.ok("POST", "/products", map[string]any{"name": marker + " product", "price_paise": 10000, "gst_rate": 18, "stock": 5})
	add(prod)
	inv := a.ok("POST", "/documents", map[string]any{"kind": "invoice", "contact_id": id(ct), "status": "issued", "notes": marker, "items": []map[string]any{{"name": marker + " item", "qty": 1, "ratePaise": 10000, "gstRate": 18}}})
	add(inv)
	add(a.ok("POST", "/documents", map[string]any{"kind": "quote", "contact_id": id(ct), "items": []map[string]any{{"name": marker + " q", "qty": 1, "ratePaise": 100, "gstRate": 18}}}))
	add(a.ok("POST", "/khata", map[string]any{"contact_id": id(ct), "kind": "gave", "amount_paise": 500, "note": marker}))
	add(a.ok("POST", "/cashbook", map[string]any{"direction": "out", "amount_paise": 100, "category": marker}))
	add(a.ok("POST", "/tickets", map[string]any{"contact_id": id(ct), "subject": marker + " ticket"}))
	add(a.ok("POST", "/contracts", map[string]any{"contact_id": id(ct), "kind": "amc", "title": marker + " amc", "start_date": "2026-01-01", "end_date": "2027-01-01", "amount_paise": 100}))
	svc := a.ok("POST", "/appointment-services", map[string]any{"name": marker + " svc", "duration_min": 30})
	add(svc)
	add(a.ok("POST", "/campaigns", map[string]any{"name": marker + " camp", "body": marker}))
	add(a.ok("POST", "/coupons", map[string]any{"code": strings.ToUpper(marker) + "10", "kind": "percent", "value": 10}))
	add(a.ok("POST", "/automations", map[string]any{"name": marker + " auto", "trigger": "contact.created", "actions": []map[string]any{{"type": "notify_owner", "params": map[string]any{"body": marker}}}}))
	add(a.ok("POST", "/web-forms", map[string]any{"name": marker + " form", "fields": []map[string]any{{"key": "name"}}}))
	add(a.ok("POST", "/visits/checkin", map[string]any{"contact_id": id(ct), "purpose": marker}))
	add(a.ok("POST", "/calls", map[string]any{"contact_id": id(ct), "direction": "out", "notes": marker}))
	add(a.ok("POST", "/branches", map[string]any{"name": marker + " branch"}))
	pay := a.ok("POST", "/documents/"+id(inv)+"/payment-link", map[string]any{})
	add(pay)
	me := a.ok("GET", "/me", nil)
	ids = append(ids, me["user"].(map[string]any)["id"].(string), me["tenant"].(map[string]any)["id"].(string))
	return a, ids
}

func TestSEC21_IDORSweepEveryRoute(t *testing.T) {
	setup(t)
	a, ids := victim(t, "ZZQX", "9876501234")
	b, _ := business(t, "Attacker sweep", "23")
	before := a.ok("GET", "/contacts?q=ZZQX", nil)["total"]
	tried, leaks := 0, []string{}
	for _, rt := range srv.Routes() {
		if rt.Auth == "superadmin" || rt.Auth == "public" || !strings.Contains(rt.Path, "{") {
			continue
		}
		for _, v := range ids {
			p := fill(rt.Path, v)
			var body any
			if rt.Method != "GET" && rt.Method != "DELETE" {
				body = map[string]any{"name": "pwned", "status": "cancelled", "amount_paise": 1, "contact_id": ids[0]}
			}
			r := b.do(rt.Method, p, body)
			tried++
			if strings.Contains(string(r.Body), "ZZQX") || strings.Contains(string(r.Body), "9876501234") {
				leaks = append(leaks, fmt.Sprintf("%s %s → %d", rt.Method, p, r.Code))
			}
		}
	}
	if len(leaks) > 0 {
		t.Fatalf("another business's data came back:\n%s", strings.Join(leaks, "\n"))
	}
	after := a.ok("GET", "/contacts?q=ZZQX", nil)["total"]
	if fmt.Sprint(before) != fmt.Sprint(after) {
		t.Fatalf("victim's contacts changed: %v → %v", before, after)
	}
	for _, p := range []string{"/deals?q=ZZQX", "/tasks?q=ZZQX", "/products?q=ZZQX", "/tickets?q=ZZQX", "/campaigns?q=ZZQX"} {
		if r := a.ok("GET", p, nil); fmt.Sprint(r["total"]) == "0" {
			t.Errorf("victim lost records in %s", p)
		}
	}
	docs := a.ok("GET", "/documents", nil)["items"].([]any)
	for _, d := range docs {
		if d.(map[string]any)["status"] == "cancelled" {
			t.Error("victim's invoice was cancelled by another business")
		}
	}
	t.Logf("IDOR sweep: %d requests across %d routes", tried, len(srv.Routes()))
}

func TestSEC22_FeatureFlagSweepEveryRoute(t *testing.T) {
	c, tid := business(t, "Flags off sweep", "23")
	a := admin(t)
	a.ok("PATCH", "/admin/tenants/"+tid, map[string]any{"plan_code": "starter", "status": "active"})
	me := c.ok("GET", "/me", nil)
	for k, on := range me["flags"].(map[string]any) {
		if on == true && k != "super_admin" {
			a.ok("PUT", "/admin/tenants/"+tid+"/flags/"+k, map[string]any{"enabled": false})
		}
	}
	fl := c.ok("GET", "/me", nil)["flags"].(map[string]any)
	bad := []string{}
	n := 0
	for _, rt := range srv.Routes() {
		if rt.Auth != "user" || rt.Feature == "" || fl[rt.Feature] == true {
			continue
		}
		p := fill(rt.Path, "00000000-0000-0000-0000-000000000000")
		r := c.do(rt.Method, p, map[string]any{})
		n++
		if r.Code != 403 {
			bad = append(bad, fmt.Sprintf("%s %s (%s) → %d", rt.Method, p, rt.Feature, r.Code))
		}
	}
	if len(bad) > 0 {
		t.Fatalf("routes of switched-off modules answered:\n%s", strings.Join(bad, "\n"))
	}
	// public pages of switched-off modules stay closed too
	slug := c.ok("GET", "/me", nil)["tenant"].(map[string]any)["slug"].(string)
	if r := (&client{t: t}).do("GET", "/public/book/"+slug, nil); r.Code < 400 {
		t.Errorf("booking page with appointments off: %d", r.Code)
	}
	t.Logf("flag sweep: %d routes checked", n)
}

func TestSEC23_FuzzEveryRouteNo500(t *testing.T) {
	setup(t)
	b, _ := business(t, "Fuzz", "23")
	bodies := []any{nil, map[string]any{}, []any{}, "x", 12345678901234567890.0, map[string]any{"id": map[string]any{"$gt": ""}, "name": strings.Repeat("ठ", 5000)},
		map[string]any{"items": "nope", "kind": 7, "amount_paise": -1e18, "starts_at": "yesterday", "data": []any{nil}, "ops": "x"},
		[]byte(`{"a":`), []byte(`{"__proto__":{"x":1},"constructor":{"prototype":{}}}`)}
	vals := []string{"..%2F..%2Fetc%2Fpasswd", "1%27%20or%20%271%27=%271", "00000000-0000-0000-0000-000000000000", "%00", strings.Repeat("9", 40)}
	bad := []string{}
	pub := &client{t: t}
	for _, rt := range srv.Routes() {
		if rt.Auth == "superadmin" {
			continue
		}
		cl := b
		if rt.Auth == "public" {
			cl = pub
		}
		for _, v := range vals {
			p := fill(rt.Path, v) + "?limit=-1&offset=abc&from=2026-13-45&q=%25%27"
			for _, body := range bodies {
				if rt.Method == "GET" && body != nil {
					continue
				}
				r := cl.do(rt.Method, p, body)
				if r.Code >= 500 {
					bad = append(bad, fmt.Sprintf("%s %s %v → %d %s", rt.Method, p, body, r.Code, r.Body))
				}
			}
		}
	}
	if len(bad) > 0 {
		if len(bad) > 30 {
			bad = bad[:30]
		}
		t.Fatalf("server errors:\n%s", strings.Join(bad, "\n"))
	}
}

func race(n int, f func(i int) resp) []resp {
	out := make([]resp, n)
	var wg sync.WaitGroup
	start := make(chan struct{})
	for i := 0; i < n; i++ {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			<-start
			out[i] = f(i)
		}(i)
	}
	close(start)
	wg.Wait()
	return out
}

func TestSEC24_RacePaymentsCantOverpay(t *testing.T) {
	c, _ := business(t, "Race Pay", "23")
	ct := c.ok("POST", "/contacts", map[string]any{"name": "Racer", "phone": "9500000001"})
	inv := c.ok("POST", "/documents", map[string]any{"kind": "invoice", "contact_id": id(ct), "status": "issued", "items": []map[string]any{{"name": "x", "qty": 1, "ratePaise": 100000, "gstRate": 18}}})
	total := inv["total_paise"].(float64)
	race(8, func(i int) resp {
		return c.do("POST", "/payments", map[string]any{"document_id": id(inv), "amount_paise": total, "method": "cash"})
	})
	doc := c.ok("GET", "/documents/"+id(inv), nil)
	if doc["paid_paise"].(float64) > total {
		t.Fatalf("invoice overpaid: paid %v of %v", doc["paid_paise"], total)
	}
	var n int
	pool.QueryRow(t.Context(), `select count(*) from payments where document_id=$1 and status='paid'`, id(inv)).Scan(&n)
	if n != 1 {
		t.Fatalf("%d payments taken for one full invoice", n)
	}
	var cash int
	pool.QueryRow(t.Context(), `select count(*) from cashbook where document_id=$1`, id(inv)).Scan(&cash)
	if cash != 1 {
		t.Fatalf("%d cash book entries for one payment", cash)
	}
	// a cancelled invoice can't be paid, and its old links stop
	inv2 := c.ok("POST", "/documents", map[string]any{"kind": "invoice", "contact_id": id(ct), "status": "issued", "items": []map[string]any{{"name": "x", "qty": 1, "ratePaise": 1000, "gstRate": 18}}})
	l1 := c.ok("POST", "/documents/"+id(inv2)+"/payment-link", map[string]any{})
	l2 := c.ok("POST", "/documents/"+id(inv2)+"/payment-link", map[string]any{})
	if l1["provider_ref"] != l2["provider_ref"] {
		t.Error("two open payment links for the same money")
	}
	c.ok("PATCH", "/documents/"+id(inv2), map[string]any{"status": "cancelled"})
	body := []byte(fmt.Sprintf(`{"provider_ref":%q,"status":"paid"}`, l1["provider_ref"]))
	r := (&client{t: t}).do("POST", "/public/mock-checkout/"+fmt.Sprint(l1["provider_ref"])+"/pay", nil)
	_ = body
	_ = r
	d2 := c.ok("GET", "/documents/"+id(inv2), nil)
	if d2["status"] != "cancelled" {
		t.Fatalf("cancelled invoice became %v after a payment", d2["status"])
	}
}

func TestSEC25_RaceCouponsAndPoints(t *testing.T) {
	c, _ := business(t, "Race Coupon", "23")
	ct := c.ok("POST", "/contacts", map[string]any{"name": "Coupon racer", "phone": "9500000002"})
	c.ok("POST", "/coupons", map[string]any{"code": "ONCE", "kind": "percent", "value": 50, "max_uses": 1})
	res := race(8, func(i int) resp {
		return c.do("POST", "/documents", map[string]any{"kind": "invoice", "contact_id": id(ct), "status": "issued", "coupon_code": "ONCE", "items": []map[string]any{{"name": "x", "qty": 1, "ratePaise": 10000, "gstRate": 18}}})
	})
	ok := 0
	for _, r := range res {
		if r.Code == 201 {
			ok++
		}
	}
	var uses int
	pool.QueryRow(t.Context(), `select uses from coupons where code='ONCE' and tenant_id=(select tenant_id from contacts where id=$1)`, id(ct)).Scan(&uses)
	if ok != 1 || uses != 1 {
		t.Fatalf("single-use coupon used %d times (uses=%d)", ok, uses)
	}
	// points: 100 points, ten invoices each redeeming 100 at the same moment
	c.ok("POST", "/loyalty/adjust", map[string]any{"contact_id": id(ct), "points": 100, "reason": "gift"})
	race(10, func(i int) resp {
		return c.do("POST", "/documents", map[string]any{"kind": "invoice", "contact_id": id(ct), "status": "issued", "redeem_points": 100, "items": []map[string]any{{"name": "x", "qty": 1, "ratePaise": 100000, "gstRate": 18}}})
	})
	var pts int
	pool.QueryRow(t.Context(), `select loyalty_points from contacts where id=$1`, id(ct)).Scan(&pts)
	if pts < 0 {
		t.Fatalf("points went negative: %d", pts)
	}
	var redeemed int
	pool.QueryRow(t.Context(), `select count(*) from documents d where d.contact_id=$1 and d.discount_paise > 0`, id(ct)).Scan(&redeemed)
	if redeemed > 2 { // one coupon invoice + one points invoice
		t.Fatalf("%d discounted invoices; points were spent more than once", redeemed)
	}
}

func TestSEC26_RaceDoubleBooking(t *testing.T) {
	c, _ := business(t, "Race Book", "23")
	slug := c.ok("GET", "/me", nil)["tenant"].(map[string]any)["slug"].(string)
	hours := map[string]any{}
	for _, d := range []string{"mon", "tue", "wed", "thu", "fri", "sat", "sun"} {
		hours[d] = []string{"10:00", "18:00"}
	}
	svc := c.ok("POST", "/appointment-services", map[string]any{"name": "One chair", "duration_min": 30, "hours": hours})
	day := time.Now().AddDate(0, 0, 3).Format("2006-01-02")
	sl := (&client{t: t}).do("GET", fmt.Sprintf("/public/book/%s/slots?service_id=%s&date=%s", slug, id(svc), day), nil)
	var start string
	if l := sl.L(); len(l) > 0 {
		start = fmt.Sprint(l[0]["start"])
	} else if m := sl.M(); m["slots"] != nil {
		start = fmt.Sprint(m["slots"].([]any)[0].(map[string]any)["start"])
	}
	res := race(8, func(i int) resp {
		return (&client{t: t}).do("POST", "/public/book/"+slug, map[string]any{"service_id": id(svc), "starts_at": start, "name": fmt.Sprint("Racer ", i), "phone": fmt.Sprintf("95000001%02d", i)})
	})
	ok := 0
	for _, r := range res {
		if r.Code < 300 {
			ok++
		}
	}
	if ok != 1 {
		t.Fatalf("one slot booked %d times", ok)
	}
}

func TestSEC27_AmountTampering(t *testing.T) {
	c, _ := business(t, "Tamper", "23")
	ct := c.ok("POST", "/contacts", map[string]any{"name": "T", "phone": "9500000003"})
	inv := c.ok("POST", "/documents", map[string]any{"kind": "invoice", "contact_id": id(ct), "status": "issued",
		"total_paise": 1, "paid_paise": 999999, "cgst_paise": 0, "items": []map[string]any{{"name": "TV", "qty": 1, "ratePaise": 100000, "gstRate": 18, "taxablePaise": 1, "totalPaise": 1}}})
	if inv["total_paise"].(float64) != 118000 || inv["paid_paise"].(float64) != 0 {
		t.Fatalf("client-sent totals were trusted: total %v paid %v", inv["total_paise"], inv["paid_paise"])
	}
	for _, body := range []map[string]any{{"total_paise": 1}, {"paid_paise": 118000}, {"status": "paid"}, {"items": []any{}}, {"number": "INV/X/1"}} {
		c.do("PATCH", "/documents/"+id(inv), body)
	}
	d := c.ok("GET", "/documents/"+id(inv), nil)
	if d["total_paise"].(float64) != 118000 || d["paid_paise"].(float64) != 0 || d["status"] != "issued" || !strings.HasPrefix(fmt.Sprint(d["number"]), "INV/") {
		t.Fatalf("invoice fields changed by PATCH: %v", d)
	}
	for _, amt := range []any{0, -100, 1.5, "100", 1e15} {
		if r := c.do("POST", "/payments", map[string]any{"document_id": id(inv), "amount_paise": amt, "method": "cash"}); r.Code < 400 {
			t.Errorf("payment of %v accepted: %d", amt, r.Code)
		}
	}
	if r := c.do("POST", "/payments", map[string]any{"document_id": id(inv), "amount_paise": 100, "method": "crypto"}); r.Code != 400 {
		t.Errorf("unknown payment method: %d", r.Code)
	}
	// stock can't be driven to absurd values through an invoice
	p := c.ok("POST", "/products", map[string]any{"name": "Fan", "price_paise": 100, "gst_rate": 18, "stock": 2})
	if r := c.do("POST", "/documents", map[string]any{"kind": "invoice", "contact_id": id(ct), "status": "issued", "items": []map[string]any{{"productId": id(p), "qty": 1e12}}}); r.Code < 400 {
		t.Errorf("invoice for 10^12 fans accepted: %d", r.Code)
	}
}

func TestSEC28_SyncPullAndConflicts(t *testing.T) {
	owner, _ := business(t, "Sync abuse", "23")
	sales := owner.staff("sales")
	owner.ok("POST", "/contacts", map[string]any{"name": "Owner secret lead", "phone": "9500000004"})
	pull := sales.ok("GET", "/sync/pull?since=2000-01-01T00:00:00Z", nil)
	if strings.Contains(fmt.Sprint(pull), "Owner secret lead") {
		t.Fatal("sync pull gives sales the owner's contacts")
	}
	mine := sales.ok("POST", "/contacts", map[string]any{"name": "Sales lead", "phone": "9500000005"})
	// a stale offline edit can't flip ownership to someone else or change read-only fields
	out := sales.ok("POST", "/sync", map[string]any{"ops": []map[string]any{{"op_id": "sec28-1", "entity": "contacts", "action": "update", "id": id(mine),
		"data": map[string]any{"owner_id": "00000000-0000-0000-0000-000000000001", "tenant_id": "00000000-0000-0000-0000-000000000002", "score": 100, "deleted_at": nil}}}})
	_ = out
	got := sales.ok("GET", "/contacts/"+id(mine), nil)
	if got["owner_id"] == "00000000-0000-0000-0000-000000000001" || got["tenant_id"] == "00000000-0000-0000-0000-000000000002" {
		t.Fatal("sync changed owner or business of a record")
	}
	// huge batches are refused rather than locking the server
	ops := []map[string]any{}
	for i := 0; i < 2000; i++ {
		ops = append(ops, map[string]any{"op_id": fmt.Sprint("bulk-", i), "entity": "tasks", "action": "create", "data": map[string]any{"title": "x", "due_at": time.Now().Format(time.RFC3339)}})
	}
	if r := sales.do("POST", "/sync", map[string]any{"ops": ops}); r.Code != 400 && r.Code != 413 {
		t.Fatalf("2000-op batch: %d", r.Code)
	}
}

func TestSEC29_ProductionTurnsOffTestPages(t *testing.T) {
	setup(t)
	c, _ := business(t, "Prod mock", "23")
	ct := c.ok("POST", "/contacts", map[string]any{"name": "P", "phone": "9500000006"})
	inv := c.ok("POST", "/documents", map[string]any{"kind": "invoice", "contact_id": id(ct), "status": "issued", "items": []map[string]any{{"name": "x", "qty": 1, "ratePaise": 1000, "gstRate": 18}}})
	l := c.ok("POST", "/documents/"+id(inv)+"/payment-link", map[string]any{})
	srv.Cfg.Production = true
	defer func() { srv.Cfg.Production = false }()
	if r := (&client{t: t}).do("POST", "/public/mock-checkout/"+fmt.Sprint(l["provider_ref"])+"/pay", nil); r.Code != 404 {
		t.Fatalf("mock checkout works in production: %d", r.Code)
	}
	if d := c.ok("GET", "/documents/"+id(inv), nil); d["status"] == "paid" {
		t.Fatal("invoice paid through the mock checkout in production")
	}
}

func TestSEC30_SettingsInjection(t *testing.T) {
	c, _ := business(t, "Settings abuse", "23")
	_, otherTid := business(t, "Settings other", "23")
	var otherUser string
	pool.QueryRow(t.Context(), `select id from users where tenant_id=$1 limit 1`, otherTid).Scan(&otherUser)
	for _, bad := range []map[string]any{
		{"settings": map[string]any{"lead_owner_id": otherUser}},
		{"settings": map[string]any{"portal_link_days": "1; drop table contacts"}},
		{"settings": map[string]any{"invoice_prefix": "<script>"}},
		{"settings": map[string]any{"upi_vpa": "x@y&am=1&pa=evil@upi"}},
		{"branding": map[string]any{"colour": "red;background:url(http://evil.example)"}},
		{"settings": strings.Repeat("a", 20000)},
	} {
		if r := c.do("PATCH", "/settings", bad); r.Code != 400 {
			t.Errorf("settings %v accepted: %d", bad, r.Code)
		}
	}
}
