package api

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"time"

	"github.com/dukaandesk/api/internal/auth"
	"github.com/dukaandesk/api/internal/flags"
	"github.com/dukaandesk/api/internal/gst"
)

// SeedPlatform puts the plans from the feature catalog in the database and
// makes sure a super-admin exists. It is safe to run again.
func (s *Server) SeedPlatform(ctx context.Context, adminEmail, adminPassword string) error {
	for _, p := range flags.Plans() {
		if _, err := s.DB.Exec(ctx, `insert into plans(code,name,price_paise,max_users,max_contacts,features) values($1,$2,$3,$4,$5,$6)
			on conflict (code) do nothing`, p.Code, p.Name, p.PricePaise, p.MaxUsers, p.MaxContacts, p.Features); err != nil {
			return fmt.Errorf("plan %s: %w", p.Code, err)
		}
	}
	if adminEmail == "" {
		return nil
	}
	var exists bool
	s.DB.QueryRow(ctx, `select exists(select 1 from users where email=lower($1))`, adminEmail).Scan(&exists)
	if exists {
		return nil
	}
	h, err := auth.HashPassword(adminPassword)
	if err != nil {
		return err
	}
	_, err = s.DB.Exec(ctx, `insert into users(tenant_id,name,email,password_hash,role) values(null,'Platform admin',lower($1),$2,'superadmin')`, adminEmail, h)
	return err
}

// validGSTIN finishes a 14-character GSTIN with its check character.
func validGSTIN(first14 string) string {
	for _, ch := range "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ" {
		if g := first14 + string(ch); gst.ValidGSTIN(g) {
			return g
		}
	}
	return ""
}

type seeder struct {
	h     http.Handler
	token string
	err   error
}

func (sd *seeder) call(method, path string, body any) map[string]any {
	if sd.err != nil {
		return nil
	}
	var buf bytes.Buffer
	if body != nil {
		json.NewEncoder(&buf).Encode(body)
	}
	req := httptest.NewRequest(method, "/api"+path, &buf)
	req.Header.Set("Content-Type", "application/json")
	if sd.token != "" {
		req.Header.Set("Authorization", "Bearer "+sd.token)
	}
	rec := httptest.NewRecorder()
	sd.h.ServeHTTP(rec, req)
	if rec.Code >= 300 {
		sd.err = fmt.Errorf("%s %s: %d %s", method, path, rec.Code, strings.TrimSpace(rec.Body.String()))
		return nil
	}
	out := map[string]any{}
	json.Unmarshal(rec.Body.Bytes(), &out)
	return out
}

// SeedDemo makes the sample business from the design, Gupta Electronics in
// Indore on the Pro plan, through the real API so every rule runs.
// Owner sign-in: owner@gupta.demo / demo12345 (staff: rahul@gupta.demo, priya@gupta.demo).
func (s *Server) SeedDemo(ctx context.Context) (string, error) {
	var exists bool
	s.DB.QueryRow(ctx, `select exists(select 1 from users where email='owner@gupta.demo')`).Scan(&exists)
	if exists {
		return "already seeded", nil
	}
	sd := &seeder{h: s.Handler()}
	gstin := validGSTIN("23AAKFG4521M1Z")
	out := sd.call("POST", "/auth/signup", SignupReq{Business: "Gupta Electronics", Name: "Rajesh Gupta", Email: "owner@gupta.demo", Phone: "9826012345",
		Password: "demo12345", Industry: "retail", GSTIN: gstin, Language: "en"})
	if sd.err != nil {
		return "", sd.err
	}
	sd.token = str(out["token"])
	tid := str(out["tenant_id"])
	s.DB.Exec(ctx, `update tenants set plan_code='pro', status='active', trial_ends_at=null, address='12, MG Road, near Rajwada, Indore, Madhya Pradesh 452001',
		settings = settings || '{"upi_vpa":"guptaelectronics@okaxis","invoice_prefix":"GE","bank":"HDFC Bank, Indore"}'::jsonb where id=$1`, tid)

	branch := sd.call("POST", "/branches", map[string]any{"name": "MG Road (main)", "address": "12, MG Road, Indore", "state_code": "23"})
	branch2 := sd.call("POST", "/branches", map[string]any{"name": "Vijay Nagar", "address": "Scheme 54, Vijay Nagar, Indore", "state_code": "23"})
	rahul := sd.call("POST", "/staff", map[string]any{"name": "Rahul Verma", "email": "rahul@gupta.demo", "phone": "9893011111", "password": "demo12345", "role": "sales", "target_paise": 50000000, "branch_id": str(branch["id"])})
	priya := sd.call("POST", "/staff", map[string]any{"name": "Priya Sharma", "email": "priya@gupta.demo", "phone": "9893022222", "password": "demo12345", "role": "manager", "target_paise": 80000000, "branch_id": str(branch2["id"])})
	sd.call("POST", "/staff", map[string]any{"name": "Sunil Yadav", "email": "sunil@gupta.demo", "password": "demo12345", "role": "staff", "branch_id": str(branch["id"])})

	type prod struct {
		name, sku, hsn string
		price          int64
		rate           float64
		stock, low     int
		kind           string
	}
	prods := []prod{
		{"Samsung 1.5 ton 5-star inverter AC", "AC-SAM-15", "8415", 4299000, 28, 6, 2, "product"},
		{"LG 260 L double door fridge", "FR-LG-260", "8418", 2849000, 18, 4, 2, "product"},
		{"Sony Bravia 55 inch 4K TV", "TV-SONY-55", "8528", 6499000, 18, 3, 1, "product"},
		{"Bajaj 1200 mm ceiling fan", "FAN-BAJ-48", "8414", 249900, 18, 25, 5, "product"},
		{"Havells 15 L water heater", "WH-HAV-15", "8516", 899000, 18, 8, 2, "product"},
		{"Philips LED bulb 9W (pack of 4)", "LED-PH-9", "8539", 39900, 12, 60, 10, "product"},
		{"AC installation", "SVC-AC-INST", "998714", 150000, 18, 0, 0, "service"},
		{"AC annual maintenance (AMC)", "SVC-AC-AMC", "998714", 249900, 18, 0, 0, "service"},
	}
	pid := map[string]string{}
	for _, p := range prods {
		row := map[string]any{"name": p.name, "sku": p.sku, "hsn": p.hsn, "price_paise": p.price, "gst_rate": p.rate, "kind": p.kind, "unit": "pcs"}
		if p.kind == "product" {
			row["stock"] = p.stock
			row["low_stock_at"] = p.low
		} else {
			row["unit"] = "job"
		}
		pid[p.sku] = str(sd.call("POST", "/products", row)["id"])
	}

	type ct struct{ name, phone, typ, source, city, tags, state, gstin, company, bday string }
	cts := []ct{
		{"Amit Jain", "9826100001", "customer", "walk_in", "Indore", "vip", "23", "", "", "1985-12-19"},
		{"Neha Patidar", "9826100002", "lead", "whatsapp", "Indore", "ac", "23", "", "", ""},
		{"Sharma Traders", "9826100003", "customer", "referral", "Bhopal", "b2b", "", validGSTIN("23AABFS1234K1Z"), "Sharma Traders", ""},
		{"Vikas Choudhary", "9826100004", "lead", "indiamart", "Ujjain", "tv", "23", "", "", ""},
		{"Pooja Malviya", "9826100005", "lead", "justdial", "Indore", "fridge", "23", "", "", ""},
		{"Hotel Shreemaya", "9826100006", "customer", "field_visit", "Indore", "b2b,amc", "", validGSTIN("23AAACH7788L1Z"), "Shreemaya Hotels Pvt Ltd", ""},
		{"Rohit Mehta", "9822100007", "lead", "website", "Pune", "ac", "27", "", "", ""},
		{"Kavita Soni", "9826100008", "customer", "walk_in", "Indore", "", "23", "", "", ""},
	}
	cid := map[string]string{}
	for _, c := range cts {
		row := map[string]any{"name": c.name, "phone": c.phone, "type": c.typ, "source": c.source, "city": c.city, "state_code": c.state}
		if c.tags != "" {
			row["tags"] = strings.Split(c.tags, ",")
		}
		if c.gstin != "" {
			row["gstin"] = c.gstin
			row["company"] = c.company
		}
		if c.bday != "" {
			row["birthday"] = c.bday
		}
		if c.typ == "lead" {
			row["owner_id"] = str(rahul["id"])
			row["budget_paise"] = 5000000
		}
		cid[c.name] = str(sd.call("POST", "/contacts", row)["id"])
	}
	deals := []struct {
		contact, title, stage string
		value                 int64
	}{
		{"Neha Patidar", "2 ACs for new flat", "quotation", 8598000},
		{"Vikas Choudhary", "55 inch TV for living room", "interested", 6499000},
		{"Pooja Malviya", "Double door fridge", "new", 2849000},
		{"Rohit Mehta", "Office ACs (4 units)", "negotiation", 17196000},
		{"Hotel Shreemaya", "AMC for 20 ACs", "won", 4998000},
	}
	for _, d := range deals {
		sd.call("POST", "/deals", map[string]any{"contact_id": cid[d.contact], "title": d.title, "stage": d.stage, "value_paise": d.value, "owner_id": str(rahul["id"])})
	}
	now := time.Now()
	sd.call("POST", "/tasks", map[string]any{"title": "Call Neha about AC quotation", "due_at": now.Add(2 * time.Hour).Format(time.RFC3339), "contact_id": cid["Neha Patidar"], "assignee_id": str(rahul["id"]), "remind_via": []string{"app", "whatsapp"}})
	sd.call("POST", "/tasks", map[string]any{"title": "Demo TV at Vikas's home", "due_at": now.Add(26 * time.Hour).Format(time.RFC3339), "contact_id": cid["Vikas Choudhary"], "assignee_id": str(rahul["id"])})
	sd.call("POST", "/tasks", map[string]any{"title": "Collect cheque from Sharma Traders", "due_at": now.Add(-3 * time.Hour).Format(time.RFC3339), "contact_id": cid["Sharma Traders"], "assignee_id": str(priya["id"])})

	inv1 := sd.call("POST", "/documents", map[string]any{"kind": "invoice", "contact_id": cid["Amit Jain"], "status": "issued",
		"items": []map[string]any{{"productId": pid["AC-SAM-15"], "qty": 1}, {"productId": pid["SVC-AC-INST"], "qty": 1}}})
	if sd.err != nil {
		return "", sd.err
	}
	sd.call("POST", "/payments", map[string]any{"document_id": str(inv1["id"]), "amount_paise": num(inv1["total_paise"]), "method": "upi"})
	inv2 := sd.call("POST", "/documents", map[string]any{"kind": "invoice", "contact_id": cid["Sharma Traders"], "status": "issued",
		"items": []map[string]any{{"productId": pid["FAN-BAJ-48"], "qty": 10, "discountPct": 5}, {"productId": pid["LED-PH-9"], "qty": 20}}})
	sd.call("POST", "/payments", map[string]any{"document_id": str(inv2["id"]), "amount_paise": 1000000, "method": "cash"})
	sd.call("POST", "/documents", map[string]any{"kind": "invoice", "contact_id": cid["Rohit Mehta"], "status": "issued",
		"items": []map[string]any{{"productId": pid["WH-HAV-15"], "qty": 1}}})
	sd.call("POST", "/documents", map[string]any{"kind": "quote", "contact_id": cid["Neha Patidar"], "status": "sent",
		"items": []map[string]any{{"productId": pid["AC-SAM-15"], "qty": 2, "discountPct": 3}, {"productId": pid["SVC-AC-INST"], "qty": 2}}})

	sd.call("POST", "/khata", map[string]any{"contact_id": cid["Kavita Soni"], "kind": "gave", "amount_paise": 450000, "note": "Mixer on credit"})
	sd.call("POST", "/khata", map[string]any{"contact_id": cid["Kavita Soni"], "kind": "got", "amount_paise": 200000, "note": "Part payment"})
	sd.call("POST", "/cashbook", map[string]any{"direction": "out", "amount_paise": 1200000, "category": "Rent", "mode": "bank", "note": "Shop rent December"})
	sd.call("POST", "/cashbook", map[string]any{"direction": "out", "amount_paise": 85000, "category": "Electricity", "mode": "upi"})
	sd.call("POST", "/coupons", map[string]any{"code": "DIWALI10", "kind": "percent", "value": 10, "min_order_paise": 1000000, "max_uses": 100})

	svc := sd.call("POST", "/appointment-services", map[string]any{"name": "AC service visit", "duration_min": 60, "price_paise": 59900})
	if str(svc["id"]) != "" {
		tomorrow := now.In(ist()).AddDate(0, 0, 1)
		for tomorrow.Weekday() == time.Saturday || tomorrow.Weekday() == time.Sunday {
			tomorrow = tomorrow.AddDate(0, 0, 1)
		}
		start := time.Date(tomorrow.Year(), tomorrow.Month(), tomorrow.Day(), 11, 0, 0, 0, ist())
		sd.call("POST", "/appointments", map[string]any{"service_id": str(svc["id"]), "contact_id": cid["Amit Jain"], "starts_at": start.Format(time.RFC3339)})
	}
	sd.call("POST", "/tickets", map[string]any{"contact_id": cid["Hotel Shreemaya"], "subject": "Room 204 AC not cooling", "priority": "high"})
	sd.call("POST", "/contracts", map[string]any{"contact_id": cid["Hotel Shreemaya"], "kind": "amc", "title": "AMC 20 ACs", "start_date": now.AddDate(-1, 0, 10).Format("2006-01-02"),
		"end_date": now.AddDate(0, 0, 10).Format("2006-01-02"), "amount_paise": 4998000, "remind_days_before": 30})
	sd.call("POST", "/campaigns", map[string]any{"name": "Birthday wishes", "kind": "birthday", "channel": "whatsapp", "status": "active",
		"body": "Happy birthday {{name}}! Enjoy 10% off at {{business}} this week with code DIWALI10."})
	sd.call("POST", "/automations", map[string]any{"name": "Thank customers after payment", "trigger": "payment.received",
		"actions": []map[string]any{{"type": "send_whatsapp", "params": map[string]any{"body": "Thank you {{contact.name}}, we received your payment. - {{business}}"}}}})
	sd.call("POST", "/web-forms", map[string]any{"name": "Website enquiry", "fields": []map[string]any{{"key": "name", "label": "Name", "required": true}, {"key": "phone", "label": "Phone", "required": true}, {"key": "interest", "label": "What are you looking for?"}}, "default_tags": []string{"website"}})
	sd.call("POST", "/visits/checkin", map[string]any{"contact_id": cid["Hotel Shreemaya"], "check_in_lat": 22.7196, "check_in_lng": 75.8577, "purpose": "AMC check"})
	if sd.err != nil {
		return "", sd.err
	}
	return "Gupta Electronics (owner@gupta.demo / demo12345)", nil
}
