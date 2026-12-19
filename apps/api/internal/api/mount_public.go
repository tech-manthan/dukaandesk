package api

import (
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"html/template"
	"io"
	"net/http"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/go-chi/chi/v5"

	"github.com/dukaandesk/api/internal/adapters"
	"github.com/dukaandesk/api/internal/gst"
)

// limiter is a small per-key rate limit for public forms (n requests per window).
type limiter struct {
	mu     sync.Mutex
	hits   map[string][]time.Time
	n      int
	window time.Duration
}

func newLimiter(n int, window time.Duration) *limiter {
	return &limiter{hits: map[string][]time.Time{}, n: n, window: window}
}

func (l *limiter) allow(key string, now time.Time) bool {
	l.mu.Lock()
	defer l.mu.Unlock()
	if len(l.hits) > 50000 { // keep memory bounded when many addresses hit us
		for k, ts := range l.hits {
			if len(ts) == 0 || now.Sub(ts[len(ts)-1]) >= l.window {
				delete(l.hits, k)
			}
		}
	}
	keep := l.hits[key][:0]
	for _, t := range l.hits[key] {
		if now.Sub(t) < l.window {
			keep = append(keep, t)
		}
	}
	if len(keep) >= l.n {
		l.hits[key] = keep
		return false
	}
	l.hits[key] = append(keep, now)
	return true
}

func (s *Server) limited(r *http.Request, bucket string) error {
	n := 20
	if strings.HasPrefix(bucket, "auth") {
		n = 10
	} else if strings.HasPrefix(bucket, "hook") {
		n = 120 // lead sources push in bursts
	}
	if !s.Limiter.Allow(r.Context(), bucket+":"+s.clientIP(r), n, time.Minute) {
		return Err(429, "too_many", "Too many tries. Please wait a minute.")
	}
	return nil
}

// tenantBySlug loads a business and its flags for public pages.
func (s *Server) tenantBySlug(ctx context.Context, slug string) (*Ctx, error) {
	var tid string
	if err := s.DB.QueryRow(ctx, `select id from tenants where slug=$1 and status<>'suspended'`, slug).Scan(&tid); err != nil {
		return nil, NotFound()
	}
	return s.systemCtx(ctx, tid)
}

func publicTenant(t *Tenant) map[string]any {
	return map[string]any{"name": t.Name, "slug": t.Slug, "address": t.Address, "phone": t.Phone, "branding": t.Branding, "industry": t.Industry}
}

// portalCtx finds the customer from a portal token.
func (s *Server) portalCtx(ctx context.Context, token string) (*Ctx, map[string]any, error) {
	if len(token) < 16 {
		return nil, nil, NotFound()
	}
	contact, err := s.qmap(ctx, `select to_jsonb(c) || jsonb_build_object('_link_valid', coalesce(c.portal_token_expires_at > now(), false)) from contacts c where portal_token=$1 and deleted_at is null`, token)
	if err != nil {
		return nil, nil, NotFound()
	}
	valid := contact["_link_valid"] == true
	delete(contact, "_link_valid")
	delete(contact, "portal_token")
	c, err := s.systemCtx(ctx, str(contact["tenant_id"]))
	if err != nil {
		return nil, nil, NotFound()
	}
	if c.Tenant.Status == "suspended" {
		return nil, nil, NotFound()
	}
	if !c.Flags["customer_portal"] {
		return nil, nil, Err(403, "feature_off", "This business has not switched on the customer portal")
	}
	if !valid {
		return nil, nil, Err(410, "link_expired", "This link has expired. Ask for a new one and we'll send it to your phone.")
	}
	return c, contact, nil
}

func (s *Server) portalDoc(ctx context.Context, c *Ctx, contact map[string]any, id string) (map[string]any, error) {
	return s.qmap(ctx, `select to_jsonb(d) from documents d where id::text=$1 and tenant_id=$2 and contact_id=$3 and deleted_at is null and status<>'draft'`, id, c.TID(), contact["id"])
}

func verifySig(secret []byte, body []byte, sig string) bool {
	h := hmac.New(sha256.New, secret)
	h.Write(body)
	return hmac.Equal([]byte(hex.EncodeToString(h.Sum(nil))), []byte(sig))
}

func (s *Server) mountPublic(rt *router) {
	rt.handle("GET", "/public/plans", "", "Plans and prices for the sign-up page", func(w http.ResponseWriter, r *http.Request) (any, error) {
		return s.qlist(r.Context(), `select code, name, price_paise, max_users, max_contacts, features from plans where active order by price_paise`)
	}, public)
	rt.handle("GET", "/public/industries", "", "Industry templates for the sign-up page", func(w http.ResponseWriter, r *http.Request) (any, error) {
		return Industries, nil
	}, public)
	rt.handle("GET", "/public/i18n/{lang}", "", "App words in a language (for screens before sign-in)", func(w http.ResponseWriter, r *http.Request) (any, error) {
		return Strings(chi.URLParam(r, "lang")), nil
	}, public)

	// 19. Customer portal
	rt.handle("POST", "/public/portal/{token}/new-link", "", "Ask for a fresh portal link; it goes to the phone number the business has, never to one given here", func(w http.ResponseWriter, r *http.Request) (any, error) {
		if err := s.limited(r, "portal-link"); err != nil {
			return nil, err
		}
		tok := chi.URLParam(r, "token")
		ok := map[string]any{"ok": true, "message": "If this link was yours, a new one is on its way to your phone."}
		if len(tok) < 16 {
			return withStatus(200, ok), nil
		}
		contact, err := s.qmap(r.Context(), `select to_jsonb(c) from contacts c where portal_token=$1 and deleted_at is null and (portal_token_expires_at is null or portal_token_expires_at > now() - interval '180 days')`, tok)
		if err != nil {
			return withStatus(200, ok), nil
		}
		c, err := s.systemCtx(r.Context(), str(contact["tenant_id"]))
		if err != nil || c.Tenant.Status == "suspended" || !c.Flags["customer_portal"] {
			return withStatus(200, ok), nil
		}
		// at most one new link a day per customer, so this can't be used to spam them
		var recent bool
		s.DB.QueryRow(r.Context(), `select exists(select 1 from outbox where contact_id::text=$1 and template='portal link' and created_at > now() - interval '1 day')`, str(contact["id"])).Scan(&recent)
		if !recent {
			s.sendPortalLink(r.Context(), c, contact)
		}
		return withStatus(200, ok), nil
	}, public)
	rt.handle("GET", "/public/portal/{token}", "", "Customer portal: invoices, quotes, payments, tickets, bookings and points", func(w http.ResponseWriter, r *http.Request) (any, error) {
		c, contact, err := s.portalCtx(r.Context(), chi.URLParam(r, "token"))
		if err != nil {
			return nil, err
		}
		ctx := r.Context()
		out := map[string]any{"business": publicTenant(c.Tenant), "flags": c.Flags,
			"customer": map[string]any{"name": contact["name"], "phone": contact["phone"], "email": contact["email"], "loyalty_points": contact["loyalty_points"], "referral_code": contact["referral_code"]}}
		if c.Flags["invoicing"] {
			out["documents"], _ = s.qlist(ctx, `select id, kind, number, issue_date, due_date, total_paise, paid_paise, status from documents where tenant_id=$1 and contact_id=$2 and deleted_at is null and status<>'draft' order by issue_date desc`, c.TID(), contact["id"])
		}
		if c.Flags["payments"] {
			out["payments"], _ = s.qlist(ctx, `select p.amount_paise, p.method, p.paid_at, d.number from payments p left join documents d on d.id=p.document_id where p.tenant_id=$1 and p.contact_id=$2 and p.status='paid' order by p.paid_at desc`, c.TID(), contact["id"])
		}
		if c.Flags["tickets"] {
			out["tickets"], _ = s.qlist(ctx, `select id, number, subject, status, created_at, resolved_at from tickets where tenant_id=$1 and contact_id=$2 and deleted_at is null order by created_at desc`, c.TID(), contact["id"])
		}
		if c.Flags["appointments"] {
			out["appointments"], _ = s.qlist(ctx, `select a.id, a.starts_at, a.status, sv.name as service from appointments a left join appointment_services sv on sv.id=a.service_id where a.tenant_id=$1 and a.contact_id=$2 and a.deleted_at is null and a.starts_at > now() - interval '30 days' order by a.starts_at`, c.TID(), contact["id"])
		}
		if c.Flags["khata"] {
			out["khata_balance_paise"] = s.khataBalance(ctx, c.TID(), str(contact["id"]))
		}
		if c.Flags["renewals"] {
			out["contracts"], _ = s.qlist(ctx, `select title, kind, start_date, end_date, status from contracts where tenant_id=$1 and contact_id=$2 and deleted_at is null order by end_date desc`, c.TID(), contact["id"])
		}
		return out, nil
	}, public)
	rt.handle("GET", "/public/portal/{token}/documents/{id}", "", "Printable invoice or quote for the customer", func(w http.ResponseWriter, r *http.Request) (any, error) {
		c, contact, err := s.portalCtx(r.Context(), chi.URLParam(r, "token"))
		if err != nil {
			return nil, err
		}
		doc, err := s.portalDoc(r.Context(), c, contact, chi.URLParam(r, "id"))
		if err != nil {
			return nil, err
		}
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		return nil, s.renderDocument(w, c.Tenant, doc, contact)
	}, public)
	rt.handle("POST", "/public/portal/{token}/documents/{id}/pay", "", "Customer asks for a UPI pay link for an invoice", func(w http.ResponseWriter, r *http.Request) (any, error) {
		c, contact, err := s.portalCtx(r.Context(), chi.URLParam(r, "token"))
		if err != nil {
			return nil, err
		}
		if !c.Flags["payments"] {
			return nil, Err(403, "feature_off", "Online payment is not on for this business")
		}
		doc, err := s.portalDoc(r.Context(), c, contact, chi.URLParam(r, "id"))
		if err != nil {
			return nil, err
		}
		if str(doc["kind"]) != "invoice" || str(doc["status"]) == "cancelled" {
			return nil, BadRequest("Only invoices can be paid")
		}
		p, err := s.createPaymentLink(r.Context(), c.Tenant, doc, contact)
		if err != nil {
			return nil, err
		}
		return map[string]any{"url": p["link_url"], "upi_uri": p["upi_uri"], "amount_paise": p["amount_paise"]}, nil
	}, public)
	rt.handle("POST", "/public/portal/{token}/documents/{id}/accept", "", "Customer accepts a quote", func(w http.ResponseWriter, r *http.Request) (any, error) {
		c, contact, err := s.portalCtx(r.Context(), chi.URLParam(r, "token"))
		if err != nil {
			return nil, err
		}
		doc, err := s.portalDoc(r.Context(), c, contact, chi.URLParam(r, "id"))
		if err != nil {
			return nil, err
		}
		if str(doc["kind"]) != "quote" || (str(doc["status"]) != "sent" && str(doc["status"]) != "draft") {
			return nil, BadRequest("This quote can't be accepted now")
		}
		s.DB.Exec(r.Context(), `update documents set status='accepted' where id=$1`, doc["id"])
		s.logActivity(r.Context(), c, contact["id"], nil, "quote", "Customer accepted quote "+str(doc["number"])+" in the portal", nil)
		s.Notify(r.Context(), c.TID(), contact["owner_id"], "Quote accepted: "+str(doc["number"]), str(contact["name"]), "/documents/"+str(doc["id"]))
		return withStatus(200, map[string]any{"ok": true}), nil
	}, public)
	rt.handle("POST", "/public/portal/{token}/tickets", "", "Customer raises a complaint from the portal", func(w http.ResponseWriter, r *http.Request) (any, error) {
		if err := s.limited(r, "ticket"); err != nil {
			return nil, err
		}
		c, contact, err := s.portalCtx(r.Context(), chi.URLParam(r, "token"))
		if err != nil {
			return nil, err
		}
		if !c.Flags["tickets"] {
			return nil, Err(403, "feature_off", "Complaints are not on for this business")
		}
		var in struct {
			Subject     string `json:"subject"`
			Description string `json:"description"`
		}
		if err := readJSON(r, &in); err != nil {
			return nil, err
		}
		if strings.TrimSpace(in.Subject) == "" {
			return nil, BadRequest("Please say what the problem is")
		}
		c.User.ID = str(contact["owner_id"])
		if c.User.ID == "" {
			s.DB.QueryRow(r.Context(), `select id from users where tenant_id=$1 and role='owner' limit 1`, c.TID()).Scan(&c.User.ID)
		}
		t, err := s.saveResource(r.Context(), c, ticketsRes, "", map[string]any{"contact_id": contact["id"], "subject": in.Subject, "description": in.Description})
		if err != nil {
			return nil, err
		}
		s.Notify(r.Context(), c.TID(), nil, "New complaint "+str(t["number"]), str(contact["name"])+": "+in.Subject, "/tickets/"+str(t["id"]))
		s.Emit(r.Context(), c, "ticket.created", t)
		return map[string]any{"number": t["number"], "status": t["status"]}, nil
	}, public)

	// 20. Public booking page
	rt.handle("GET", "/public/book/{slug}", "", "Booking page: business and its services", func(w http.ResponseWriter, r *http.Request) (any, error) {
		c, err := s.tenantBySlug(r.Context(), chi.URLParam(r, "slug"))
		if err != nil {
			return nil, err
		}
		if !c.Flags["appointments"] {
			return nil, Err(403, "feature_off", "This business does not take online bookings")
		}
		svcs, _ := s.qlist(r.Context(), `select id, name, duration_min, price_paise from appointment_services where tenant_id=$1 and active and deleted_at is null order by name`, c.TID())
		return map[string]any{"business": publicTenant(c.Tenant), "services": svcs}, nil
	}, public)
	rt.handle("GET", "/public/book/{slug}/slots", "", "Free slots (?service_id=&date=YYYY-MM-DD)", func(w http.ResponseWriter, r *http.Request) (any, error) {
		c, err := s.tenantBySlug(r.Context(), chi.URLParam(r, "slug"))
		if err != nil {
			return nil, err
		}
		if !c.Flags["appointments"] {
			return nil, Err(403, "feature_off", "This business does not take online bookings")
		}
		slots, _, err := s.slotsFor(r.Context(), c.TID(), r.URL.Query().Get("service_id"), r.URL.Query().Get("date"))
		for i := range slots {
			slots[i].StaffID = "" // don't show staff ids publicly
		}
		return slots, err
	}, public)
	rt.handle("POST", "/public/book/{slug}", "", "Book a slot as a customer (name and phone)", func(w http.ResponseWriter, r *http.Request) (any, error) {
		if err := s.limited(r, "book"); err != nil {
			return nil, err
		}
		c, err := s.tenantBySlug(r.Context(), chi.URLParam(r, "slug"))
		if err != nil {
			return nil, err
		}
		if !c.Flags["appointments"] {
			return nil, Err(403, "feature_off", "This business does not take online bookings")
		}
		var in struct {
			ServiceID string    `json:"service_id"`
			StartsAt  time.Time `json:"starts_at"`
			Name      string    `json:"name"`
			Phone     string    `json:"phone"`
			Notes     string    `json:"notes"`
		}
		if err := readJSON(r, &in); err != nil {
			return nil, err
		}
		phone := adapters.NormalizePhone(in.Phone)
		if strings.TrimSpace(in.Name) == "" || len(phone) < 13 {
			return nil, BadRequest("Please give your name and a 10-digit mobile number")
		}
		lead, err := s.ingestLeadQuiet(r.Context(), c, map[string]any{"name": in.Name, "phone": phone, "source": "Booking page", "type": "lead"})
		if err != nil {
			return nil, err
		}
		appt, err := s.book(r.Context(), c, in.ServiceID, str(lead["id"]), in.StartsAt, "", in.Notes, "online")
		if err != nil {
			return nil, err
		}
		return map[string]any{"id": appt["id"], "starts_at": appt["starts_at"], "ends_at": appt["ends_at"], "status": appt["status"]}, nil
	}, public)

	// Lead capture forms
	rt.handle("GET", "/public/forms/{key}", "", "Lead form definition", func(w http.ResponseWriter, r *http.Request) (any, error) {
		f, err := s.qmap(r.Context(), `select to_jsonb(f) from web_forms f where public_key=$1 and active and deleted_at is null`, chi.URLParam(r, "key"))
		if err != nil {
			return nil, NotFound()
		}
		c, err := s.systemCtx(r.Context(), str(f["tenant_id"]))
		if err != nil || c.Tenant.Status == "suspended" {
			return nil, NotFound()
		}
		return map[string]any{"name": f["name"], "fields": f["fields"], "business": publicTenant(c.Tenant)}, nil
	}, public)
	rt.handle("POST", "/public/forms/{key}", "", "Submit a lead form", func(w http.ResponseWriter, r *http.Request) (any, error) {
		if err := s.limited(r, "form"); err != nil {
			return nil, err
		}
		f, err := s.qmap(r.Context(), `select to_jsonb(f) from web_forms f where public_key=$1 and active and deleted_at is null`, chi.URLParam(r, "key"))
		if err != nil {
			return nil, NotFound()
		}
		in := map[string]any{}
		if err := readJSON(r, &in); err != nil {
			return nil, err
		}
		if str(in["website"]) != "" { // honeypot: bots fill hidden fields
			return map[string]any{"ok": true}, nil
		}
		c, err := s.systemCtx(r.Context(), str(f["tenant_id"]))
		if err != nil || c.Tenant.Status == "suspended" {
			return nil, NotFound()
		}
		fields := LeadFromPayload("website", in)
		fields["source"] = "Form: " + str(f["name"])
		if str(fields["phone"]) == "" && str(fields["email"]) == "" {
			return nil, BadRequest("Please give a phone number or email")
		}
		var tags []string
		if l, ok := f["default_tags"].([]any); ok {
			for _, t := range l {
				tags = append(tags, fmt.Sprint(t))
			}
		}
		if _, err := s.ingestLead(r.Context(), c, fields, tags); err != nil {
			return nil, err
		}
		return map[string]any{"ok": true, "message": "Thank you! " + c.Tenant.Name + " will contact you soon."}, nil
	}, public)

	// Webhooks
	rt.handle("POST", "/public/webhooks/leads/{provider}/{key}", "", "Lead push from IndiaMART, JustDial or any website/ads tool", func(w http.ResponseWriter, r *http.Request) (any, error) {
		if err := s.limited(r, "hook-leads"); err != nil {
			return nil, err
		}
		var tid string
		var enabled bool
		if err := s.DB.QueryRow(r.Context(), `select i.tenant_id, i.enabled and t.status<>'suspended' from integrations i join tenants t on t.id=i.tenant_id where i.provider=$1 and i.webhook_key=$2`, chi.URLParam(r, "provider"), chi.URLParam(r, "key")).Scan(&tid, &enabled); err != nil || !enabled {
			return nil, NotFound()
		}
		c, err := s.systemCtx(r.Context(), tid)
		if err != nil {
			return nil, err
		}
		if !c.Flags["integrations"] {
			return nil, Err(403, "feature_off", "Integrations are off for this business")
		}
		raw, _ := io.ReadAll(http.MaxBytesReader(w, r.Body, 1<<20))
		var body any
		if err := json.Unmarshal(raw, &body); err != nil {
			return nil, BadRequest("Send JSON")
		}
		var list []map[string]any
		switch b := body.(type) {
		case []any:
			for _, x := range b {
				if m, ok := x.(map[string]any); ok {
					list = append(list, m)
				}
			}
		case map[string]any:
			list = append(list, b)
		}
		n := 0
		for _, m := range list {
			if _, err := s.ingestLead(r.Context(), c, LeadFromPayload(chi.URLParam(r, "provider"), m), nil); err == nil {
				n++
			}
		}
		s.DB.Exec(r.Context(), `update integrations set last_sync_at=now() where tenant_id=$1 and provider=$2`, tid, chi.URLParam(r, "provider"))
		return withStatus(200, map[string]any{"received": len(list), "created": n}), nil
	}, public)
	rt.handle("POST", "/public/webhooks/whatsapp", "", "Incoming WhatsApp message. X-Timestamp: unix seconds; X-Signature: hex HMAC-SHA256 of \"<timestamp>.<body>\". Older than 5 minutes or seen before is refused.", func(w http.ResponseWriter, r *http.Request) (any, error) {
		raw, _ := io.ReadAll(http.MaxBytesReader(w, r.Body, 1<<20))
		ts := r.Header.Get("X-Timestamp")
		sig := r.Header.Get("X-Signature")
		if err := s.checkWebhook("whatsapp", s.Cfg.WebhookSecret, ts, raw, sig); err != nil {
			return nil, err
		}
		var in struct {
			TenantSlug string `json:"tenant_slug"`
			From       string `json:"from"`
			Name       string `json:"name"`
			Body       string `json:"body"`
		}
		if err := json.Unmarshal(raw, &in); err != nil {
			return nil, BadRequest("Send JSON")
		}
		c, err := s.tenantBySlug(r.Context(), in.TenantSlug)
		if err != nil {
			return nil, err
		}
		return s.inboundWhatsApp(r.Context(), c, in.From, in.Name, in.Body)
	}, public)
	rt.handle("POST", "/public/webhooks/payments", "", "Payment status from the payment provider (signed with X-Signature)", func(w http.ResponseWriter, r *http.Request) (any, error) {
		raw, _ := io.ReadAll(http.MaxBytesReader(w, r.Body, 1<<20))
		if !s.Ad.Payments.VerifyWebhook(raw, r.Header.Get("X-Signature")) {
			return nil, Err(401, "bad_signature", "Signature doesn't match")
		}
		var in struct {
			ProviderRef string `json:"provider_ref"`
			Status      string `json:"status"`
		}
		if err := json.Unmarshal(raw, &in); err != nil {
			return nil, BadRequest("Send JSON")
		}
		var id, tid string
		if err := s.DB.QueryRow(r.Context(), `select id, tenant_id from payments where provider_ref=$1`, in.ProviderRef).Scan(&id, &tid); err != nil {
			return nil, NotFound()
		}
		if in.Status != "paid" {
			s.DB.Exec(r.Context(), `update payments set status='failed' where id=$1 and status='pending'`, id)
			return withStatus(200, map[string]any{"ok": true}), nil
		}
		p, err := s.applyPayment(r.Context(), tid, id)
		return withStatus(200, p), err
	}, public)

	// Mock checkout page so the payment flow works end to end without a real gateway.
	rt.handle("GET", "/public/mock-checkout/{ref}", "", "Test checkout page for the mock UPI provider", func(w http.ResponseWriter, r *http.Request) (any, error) {
		if _, ok := s.Ad.Payments.(adapters.MockPayments); !ok || s.Cfg.Production {
			return nil, NotFound()
		}
		p, err := s.qmap(r.Context(), `select to_jsonb(p) || jsonb_build_object('business', t.name, 'number', d.number) from payments p join tenants t on t.id=p.tenant_id left join documents d on d.id=p.document_id where p.provider_ref=$1`, chi.URLParam(r, "ref"))
		if err != nil {
			return nil, NotFound()
		}
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		return nil, mockCheckoutTpl.Execute(w, map[string]any{"P": p, "Amount": gst.FormatINR(int64(num(p["amount_paise"]))), "Ref": chi.URLParam(r, "ref")})
	}, public)
	rt.handle("POST", "/public/mock-checkout/{ref}/pay", "", "Complete a test payment (mock provider only)", func(w http.ResponseWriter, r *http.Request) (any, error) {
		mp, ok := s.Ad.Payments.(adapters.MockPayments)
		if !ok || s.Cfg.Production {
			return nil, NotFound()
		}
		var id, tid string
		if err := s.DB.QueryRow(r.Context(), `select id, tenant_id from payments where provider_ref=$1`, chi.URLParam(r, "ref")).Scan(&id, &tid); err != nil {
			return nil, NotFound()
		}
		_ = mp
		p, err := s.applyPayment(r.Context(), tid, id)
		if err != nil {
			return nil, err
		}
		if strings.Contains(r.Header.Get("Accept"), "text/html") || r.Header.Get("Content-Type") == "application/x-www-form-urlencoded" {
			w.Header().Set("Content-Type", "text/html; charset=utf-8")
			fmt.Fprintf(w, `<!doctype html><meta name="viewport" content="width=device-width"><body style="font-family:Mukta,Arial;text-align:center;padding:40px"><h2 style="color:#0E7A3F">Payment done</h2><p>%s paid. You can close this page.</p></body>`, template.HTMLEscapeString(gst.FormatINR(int64(num(p["amount_paise"])))))
			return nil, nil
		}
		return withStatus(200, p), nil
	}, public)
}

var mockCheckoutTpl = template.Must(template.New("co").Parse(`<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Pay {{.Amount}}</title>
<style>body{font-family:Mukta,Arial,sans-serif;background:#FFF9EE;margin:0;padding:24px;color:#121C1B}.card{max-width:380px;margin:0 auto;background:#fff;border-radius:12px;padding:24px;box-shadow:0 2px 12px #0001}
h1{font-size:28px;margin:8px 0}.muted{color:#4D5A59}button{width:100%;padding:14px;border:0;border-radius:8px;background:#0B6E69;color:#fff;font-size:16px;font-weight:600;margin-top:16px}
.tag{display:inline-block;background:#F5A524;color:#121C1B;border-radius:4px;padding:2px 8px;font-size:12px;font-weight:600}a{color:#0B6E69;word-break:break-all}</style></head><body><div class="card">
<span class="tag">TEST PAYMENT</span><p class="muted">{{.P.business}}{{if .P.number}} · Invoice {{.P.number}}{{end}}</p><h1>{{.Amount}}</h1>
{{if eq .P.status "paid"}}<p><b>Already paid.</b></p>{{else}}
<p class="muted">This is the mock UPI provider. With a real gateway, this page is the gateway's own checkout.</p>
<p class="muted">UPI link: <a href="{{.P.upi_uri}}">{{.P.upi_uri}}</a></p>
<form method="post" action="/api/public/mock-checkout/{{.Ref}}/pay"><button type="submit">Pay now (test)</button></form>{{end}}
</div></body></html>`))

// ingestLeadQuiet finds or creates a contact without opening a deal (used by bookings).
func (s *Server) ingestLeadQuiet(ctx context.Context, c *Ctx, fields map[string]any) (map[string]any, error) {
	if ph := str(fields["phone"]); ph != "" {
		if m, err := s.qmap(ctx, `select to_jsonb(c) from contacts c where tenant_id=$1 and phone=$2 and deleted_at is null limit 1`, c.TID(), adapters.NormalizePhone(ph)); err == nil {
			return m, nil
		}
	}
	return s.saveResource(ctx, c, contactsRes, "", fields)
}

// inboundWhatsApp stores a customer's message, creating a lead for unknown numbers.
func (s *Server) inboundWhatsApp(ctx context.Context, c *Ctx, from, name, body string) (map[string]any, error) {
	phone := adapters.NormalizePhone(from)
	if phone == "" || strings.TrimSpace(body) == "" {
		return nil, BadRequest("from and body are needed")
	}
	contact, err := s.qmap(ctx, `select to_jsonb(c) from contacts c where tenant_id=$1 and (phone=$2 or whatsapp=$2) and deleted_at is null limit 1`, c.TID(), phone)
	created := false
	if err != nil {
		contact, err = s.saveResource(ctx, c, contactsRes, "", map[string]any{"name": coalesce(name, phone), "phone": phone, "whatsapp": phone, "source": "WhatsApp", "type": "lead"})
		if err != nil {
			return nil, err
		}
		created = true
	}
	msg, err := s.qmap(ctx, `insert into messages (tenant_id, contact_id, channel, direction, body, status) values ($1,$2,'whatsapp','in',$3,'received') returning to_jsonb(messages.*)`, c.TID(), contact["id"], body)
	if err != nil {
		return nil, err
	}
	s.DB.Exec(ctx, `update contacts set last_reply_at=now() where id=$1`, contact["id"])
	s.logActivity(ctx, c, contact["id"], nil, "whatsapp_in", body, nil)
	s.rescoreContact(ctx, c, str(contact["id"]))
	s.Notify(ctx, c.TID(), contact["owner_id"], "WhatsApp from "+str(contact["name"]), body, "/inbox/"+str(contact["id"]))
	return map[string]any{"message": msg, "contact_id": contact["id"], "new_contact": created}, nil
}

// checkWebhook verifies a signed, timestamped webhook and refuses replays: the
// timestamp must be within 5 minutes and each signature is accepted only once.
func (s *Server) checkWebhook(provider string, secret []byte, ts string, body []byte, sig string) error {
	n, err := strconv.ParseInt(ts, 10, 64)
	if err != nil {
		return Err(401, "bad_signature", "X-Timestamp missing")
	}
	if d := s.Now().Unix() - n; d > 300 || d < -300 {
		return Err(401, "stale", "Webhook is too old or from the future")
	}
	if !verifySig(secret, append([]byte(ts+"."), body...), sig) {
		return Err(401, "bad_signature", "Signature doesn't match")
	}
	tag, err := s.DB.Exec(context.Background(), `insert into webhook_replays(id) values($1) on conflict do nothing`, provider+":"+sig)
	if err != nil {
		return err
	}
	if tag.RowsAffected() == 0 {
		return Err(409, "replayed", "This webhook was already received")
	}
	return nil
}
