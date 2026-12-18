package api

import (
	"bytes"
	"compress/gzip"
	"context"
	"encoding/base64"
	"encoding/csv"
	"encoding/json"
	"encoding/xml"
	"fmt"
	"io"
	"net/http"
	"path"
	"slices"
	"strings"
	"time"

	"github.com/go-chi/chi/v5"

	"github.com/dukaandesk/api/internal/adapters"
	"github.com/dukaandesk/api/internal/auth"
	"github.com/dukaandesk/api/internal/gst"
)

var automationsRes = &Resource{
	Name: "automations", Table: "automations", Feature: "automations", Search: []string{"name"}, Filters: []string{"trigger", "active"},
	Cols: []Col{{Name: "name", Kind: "text", Required: true}, {Name: "trigger", Kind: "text", Required: true}, {Name: "conditions", Kind: "json"},
		{Name: "actions", Kind: "json", Required: true}, {Name: "active", Kind: "bool"}},
	BeforeSave: func(ctx context.Context, c *Ctx, row map[string]any, create bool) error {
		if t, ok := row["trigger"]; ok && !validTrigger(str(t)) {
			return BadRequest("Unknown trigger " + str(t))
		}
		if a, ok := row["actions"]; ok {
			var acts []Action
			b, _ := json.Marshal(a)
			if err := json.Unmarshal(b, &acts); err != nil || len(acts) == 0 {
				return BadRequest("Add at least one action")
			}
			for _, x := range acts {
				if !slices.Contains(AutomationActions, x.Type) {
					return BadRequest("Unknown action " + x.Type)
				}
			}
		}
		if cnd, ok := row["conditions"]; ok && cnd != nil {
			var cs []Condition
			b, _ := json.Marshal(cnd)
			if err := json.Unmarshal(b, &cs); err != nil {
				return BadRequest("Conditions must be a list of {field, op, value}")
			}
		}
		return nil
	},
}

var webFormsRes = &Resource{
	Name: "web-forms", Table: "web_forms", Feature: "contacts", Search: []string{"name"},
	Cols: []Col{{Name: "name", Kind: "text", Required: true}, {Name: "fields", Kind: "json"}, {Name: "default_tags", Kind: "textarr"}, {Name: "active", Kind: "bool"},
		{Name: "public_key", Kind: "text", ReadOnly: true}},
}

// Ready-made automations shown in the builder.
var AutomationRecipes = []map[string]any{
	{"name": "Thank customers after payment", "trigger": "payment.received", "actions": []map[string]any{{"type": "send_whatsapp", "params": map[string]any{"body": "Thank you {{name}}! We got your payment. – {{business}}"}}}},
	{"name": "Follow up new leads next day", "trigger": "contact.created", "conditions": []map[string]any{{"field": "type", "op": "eq", "value": "lead"}},
		"actions": []map[string]any{{"type": "create_task", "params": map[string]any{"title": "Call {{name}}", "in_days": 1}}}},
	{"name": "Ask for a review when a ticket is resolved", "trigger": "ticket.resolved", "actions": []map[string]any{{"type": "send_whatsapp", "params": map[string]any{"body": "Hi {{name}}, glad we could help. Would you rate us on Google?"}}}},
	{"name": "Tag big deals as VIP", "trigger": "deal.won", "conditions": []map[string]any{{"field": "value_paise", "op": "gt", "value": 10000000}},
		"actions": []map[string]any{{"type": "add_tag", "params": map[string]any{"tag": "VIP"}}, {"type": "notify_owner", "params": map[string]any{"title": "Big deal won", "body": "{{name}}"}}}},
}

var IntegrationProviders = []map[string]string{
	{"key": "indiamart", "name": "IndiaMART", "kind": "leads"}, {"key": "justdial", "name": "JustDial", "kind": "leads"},
	{"key": "website", "name": "Website / Facebook lead ads (webhook)", "kind": "leads"}, {"key": "tally", "name": "Tally Prime", "kind": "accounting"},
	{"key": "zoho", "name": "Zoho Books", "kind": "accounting"}, {"key": "google_contacts", "name": "Google Contacts (vCard import)", "kind": "contacts"},
}

func providerKnown(p string) bool {
	for _, x := range IntegrationProviders {
		if x["key"] == p {
			return true
		}
	}
	return false
}

// LeadFromPayload maps IndiaMART, JustDial and generic webhook bodies to contact fields.
func LeadFromPayload(provider string, p map[string]any) map[string]any {
	pick := func(keys ...string) string {
		for _, k := range keys {
			for pk, v := range p {
				if strings.EqualFold(pk, k) && str(v) != "" {
					return strings.TrimSpace(str(v))
				}
			}
		}
		return ""
	}
	if resp, ok := p["RESPONSE"].(map[string]any); ok { // IndiaMART push API wraps the lead
		p = resp
	}
	name := pick("SENDER_NAME", "name", "full_name", "leadname", "customer_name")
	phone := pick("SENDER_MOBILE", "mobile", "phone", "phone_number", "leadmobile")
	email := pick("SENDER_EMAIL", "email", "leademail")
	city := pick("SENDER_CITY", "city", "area")
	msg := strings.TrimSpace(pick("SUBJECT", "category", "product") + " " + pick("QUERY_MESSAGE", "message", "requirement", "enquiry"))
	src := map[string]string{"indiamart": "IndiaMART", "justdial": "JustDial", "website": "Website"}[provider]
	if src == "" {
		src = provider
	}
	return map[string]any{"name": coalesce(name, "Lead from "+src), "phone": nullStr(phone), "email": nullStr(email), "city": nullStr(city), "notes": nullStr(msg), "source": src, "type": "lead"}
}

// ingestLead creates (or finds by phone) the contact, opens a deal and assigns it.
func (s *Server) ingestLead(ctx context.Context, c *Ctx, fields map[string]any, tags []string) (map[string]any, error) {
	if len(tags) > 0 {
		fields["tags"] = tags
	}
	var existing map[string]any
	if ph := str(fields["phone"]); ph != "" {
		existing, _ = s.qmap(ctx, `select to_jsonb(c) from contacts c where tenant_id=$1 and phone=$2 and deleted_at is null limit 1`, c.TID(), adapters.NormalizePhone(ph))
	}
	contact := existing
	var err error
	if contact == nil {
		contact, err = s.saveResource(ctx, c, contactsRes, "", fields)
		if err != nil {
			return nil, err
		}
	} else {
		s.logActivity(ctx, c, contact["id"], nil, "enquiry", "New enquiry from "+str(fields["source"])+": "+str(fields["notes"]), nil)
	}
	out := map[string]any{"contact": contact, "duplicate": existing != nil}
	if c.Flags["pipeline"] {
		deal, err := s.saveResource(ctx, c, dealsRes, "", map[string]any{"contact_id": contact["id"], "title": coalesce(str(fields["notes"]), "Enquiry from "+str(fields["source"])), "source": fields["source"], "owner_id": contact["owner_id"]})
		if err == nil {
			out["deal"] = deal
		}
	}
	s.Notify(ctx, c.TID(), contact["owner_id"], "New lead: "+str(contact["name"]), str(fields["source"])+" "+str(fields["notes"]), "/contacts/"+str(contact["id"]))
	return out, nil
}

// leadOwner picks who gets new leads: the setting lead_owner_id, else the owner.
func (s *Server) systemCtx(ctx context.Context, tid string) (*Ctx, error) {
	tenant, fl, err := s.tenantWithFlags(ctx, tid)
	if err != nil {
		return nil, err
	}
	u := &User{Role: "owner"}
	want := str(settingsOf(tenant)["lead_owner_id"])
	q := `select id, name, email, role, language from users where tenant_id=$1 and active and role='owner' order by created_at limit 1`
	args := []any{tid}
	if want != "" {
		q = `select id, name, email, role, language from users where tenant_id=$1 and active and id::text=$2`
		args = append(args, want)
	}
	if err := s.DB.QueryRow(ctx, q, args...).Scan(&u.ID, &u.Name, &u.Email, &u.Role, &u.Language); err != nil {
		s.DB.QueryRow(ctx, `select id, name, email, role, language from users where tenant_id=$1 and active order by created_at limit 1`, tid).Scan(&u.ID, &u.Name, &u.Email, &u.Role, &u.Language)
		u.Role = "owner"
	}
	u.TenantID = &tid
	return &Ctx{Tenant: tenant, Flags: fl, User: u}, nil
}

// ---- Tally export ----

type tallyEnvelope struct {
	XMLName xml.Name `xml:"ENVELOPE"`
	Header  struct {
		TallyRequest string `xml:"TALLYREQUEST"`
	} `xml:"HEADER"`
	Body struct {
		ImportData struct {
			RequestDesc struct {
				ReportName string `xml:"REPORTNAME"`
			} `xml:"REQUESTDESC"`
			RequestData struct {
				Messages []tallyMsg `xml:"TALLYMESSAGE"`
			} `xml:"REQUESTDATA"`
		} `xml:"IMPORTDATA"`
	} `xml:"BODY"`
}

type tallyMsg struct {
	Voucher tallyVoucher `xml:"VOUCHER"`
}

type tallyVoucher struct {
	VchType     string        `xml:"VCHTYPE,attr"`
	Action      string        `xml:"ACTION,attr"`
	Date        string        `xml:"DATE"`
	VoucherType string        `xml:"VOUCHERTYPENAME"`
	Number      string        `xml:"VOUCHERNUMBER"`
	PartyLedger string        `xml:"PARTYLEDGERNAME"`
	PartyGSTIN  string        `xml:"PARTYGSTIN,omitempty"`
	PlaceOfSup  string        `xml:"PLACEOFSUPPLY"`
	Narration   string        `xml:"NARRATION"`
	Entries     []tallyLedger `xml:"ALLLEDGERENTRIES.LIST"`
}

type tallyLedger struct {
	Ledger   string `xml:"LEDGERNAME"`
	Positive string `xml:"ISDEEMEDPOSITIVE"`
	Amount   string `xml:"AMOUNT"`
}

func rupees(paise int64) string { return fmt.Sprintf("%.2f", float64(paise)/100) }

// TallyXML builds Tally Prime sales vouchers (party debit, sales and GST ledgers credit).
func TallyXML(docs []map[string]any) ([]byte, error) {
	var env tallyEnvelope
	env.Header.TallyRequest = "Import Data"
	env.Body.ImportData.RequestDesc.ReportName = "Vouchers"
	for _, d := range docs {
		ct, _ := d["contact"].(map[string]any)
		date := strings.ReplaceAll(str(d["issue_date"]), "-", "")
		v := tallyVoucher{VchType: "Sales", Action: "Create", Date: date, VoucherType: "Sales", Number: str(d["number"]), PartyLedger: str(ct["name"]),
			PartyGSTIN: str(ct["gstin"]), PlaceOfSup: gst.StateCodes[str(d["place_of_supply"])], Narration: "DukaanDesk invoice " + str(d["number"])}
		total := int64(num(d["total_paise"]))
		v.Entries = append(v.Entries, tallyLedger{str(ct["name"]), "Yes", "-" + rupees(total)})
		v.Entries = append(v.Entries, tallyLedger{"Sales", "No", rupees(int64(num(d["taxable_paise"])))})
		for _, l := range []struct{ name, key string }{{"Output CGST", "cgst_paise"}, {"Output SGST", "sgst_paise"}, {"Output IGST", "igst_paise"}} {
			if a := int64(num(d[l.key])); a != 0 {
				v.Entries = append(v.Entries, tallyLedger{l.name, "No", rupees(a)})
			}
		}
		if ro := int64(num(d["round_off_paise"])); ro != 0 {
			v.Entries = append(v.Entries, tallyLedger{"Round Off", "No", rupees(ro)})
		}
		env.Body.ImportData.RequestData.Messages = append(env.Body.ImportData.RequestData.Messages, tallyMsg{v})
	}
	b, err := xml.MarshalIndent(env, "", "  ")
	return append([]byte(xml.Header), b...), err
}

func (s *Server) invoicesForExport(ctx context.Context, tid, from, to string) ([]map[string]any, error) {
	rows, err := s.DB.Query(ctx, `select to_jsonb(d) || jsonb_build_object('contact', to_jsonb(ct)) from documents d join contacts ct on ct.id=d.contact_id
		where d.tenant_id=$1 and d.kind='invoice' and d.deleted_at is null and d.status not in ('draft','cancelled') and d.issue_date between $2::text::date and $3::text::date order by d.issue_date, d.number`, tid, from, to)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []map[string]any
	for rows.Next() {
		var m map[string]any
		rows.Scan(&m)
		out = append(out, m)
	}
	return out, nil
}

func writeCSV(w http.ResponseWriter, name string, header []string, rows [][]string) {
	w.Header().Set("Content-Type", "text/csv; charset=utf-8")
	w.Header().Set("Content-Disposition", `attachment; filename="`+name+`"`)
	w.Write([]byte("\xEF\xBB\xBF")) // BOM so Excel reads Hindi names
	cw := csv.NewWriter(w)
	cw.Write(header)
	for _, row := range rows {
		for i, v := range row {
			// Stop spreadsheet formula injection: a cell that starts like a formula is made plain text.
			if v != "" && strings.ContainsRune("=+-@\t\r", rune(v[0])) {
				row[i] = "'" + v
			}
		}
		cw.Write(row)
	}
	cw.Flush()
}

// ---- backups ----

var backupTables = []string{"contacts", "pipelines", "deals", "activities", "tasks", "messages", "message_templates", "products", "documents", "payments", "visits", "calls",
	"campaigns", "appointment_services", "appointments", "tickets", "contracts", "cashbook", "khata_entries", "loyalty_ledger", "coupons", "automations", "web_forms", "branches"}

func (s *Server) exportTenant(ctx context.Context, tid string) (map[string]any, error) {
	out := map[string]any{"format": "dukaandesk-backup-v1", "tenant_id": tid, "created_at": s.Now().UTC()}
	t, err := s.qmap(ctx, `select to_jsonb(t) from tenants t where id=$1`, tid)
	if err != nil {
		return nil, err
	}
	out["tenant"] = t
	data := map[string]json.RawMessage{}
	for _, tb := range backupTables {
		raw, err := s.qjson(ctx, fmt.Sprintf(`select coalesce(jsonb_agg(to_jsonb(x)),'[]') from %s x where tenant_id=$1`, tb), tid)
		if err != nil {
			return nil, err
		}
		data[tb] = raw
	}
	users, _ := s.qjson(ctx, `select coalesce(jsonb_agg(jsonb_build_object('id',id,'name',name,'email',email,'phone',phone,'role',role)),'[]') from users where tenant_id=$1`, tid)
	data["users"] = users
	out["data"] = data
	return out, nil
}

func (s *Server) Backup(ctx context.Context, tid string) (map[string]any, error) {
	dump, err := s.exportTenant(ctx, tid)
	if err != nil {
		return nil, err
	}
	var buf bytes.Buffer
	gz := gzip.NewWriter(&buf)
	json.NewEncoder(gz).Encode(dump)
	gz.Close()
	key := path.Join("backups", tid, s.Now().UTC().Format("20060102-150405")+".json.gz")
	loc, err := s.Ad.Storage.Put(ctx, key, buf.Bytes())
	if err != nil {
		return nil, err
	}
	return s.qmap(ctx, `insert into backups (tenant_id, location, size_bytes, region) values ($1,$2,$3,$4) returning to_jsonb(backups.*)`, tid, loc, buf.Len(), s.Cfg.DataRegion)
}

func (s *Server) mountGrowth(rt *router) {
	// 27. Automations
	rt.handle("GET", "/automations/catalog", "automations", "Triggers, actions and ready-made recipes for the builder", func(w http.ResponseWriter, r *http.Request) (any, error) {
		return map[string]any{"triggers": AutomationTriggers, "actions": AutomationActions, "ops": []string{"eq", "ne", "gt", "lt", "contains", "in"}, "recipes": AutomationRecipes}, nil
	})
	rt.mountResource(automationsRes)
	rt.handle("POST", "/automations/{id}/test", "automations", "Check whether a sample record would trigger this automation (nothing is sent)", func(w http.ResponseWriter, r *http.Request) (any, error) {
		sample := map[string]any{}
		readJSON(r, &sample)
		a, err := s.getResource(r.Context(), C(r), automationsRes, chi.URLParam(r, "id"))
		if err != nil {
			return nil, err
		}
		var conds []Condition
		var acts []Action
		b, _ := json.Marshal(a["conditions"])
		json.Unmarshal(b, &conds)
		b, _ = json.Marshal(a["actions"])
		json.Unmarshal(b, &acts)
		match := MatchConditions(conds, sample)
		would := []string{}
		if match {
			for _, x := range acts {
				line := x.Type
				if body := str(x.Params["body"]); body != "" {
					line += ": " + Render(body, map[string]any{"name": coalesce(str(sample["name"]), "Customer"), "business": C(r).Tenant.Name, "record": sample})
				}
				would = append(would, line)
			}
		}
		return withStatus(200, map[string]any{"matches": match, "would_run": would}), nil
	})

	// Lead forms (web)
	rt.mountResource(webFormsRes)

	// 14. Integrations
	rt.handle("GET", "/integrations", "integrations", "Lead sources and accounting tools, with their webhook addresses", func(w http.ResponseWriter, r *http.Request) (any, error) {
		c := C(r)
		rows, err := s.DB.Query(r.Context(), `select provider, config, webhook_key, enabled, last_sync_at from integrations where tenant_id=$1`, c.TID())
		if err != nil {
			return nil, err
		}
		have := map[string]map[string]any{}
		for rows.Next() {
			var p, key string
			var cfg map[string]any
			var en bool
			var last *time.Time
			rows.Scan(&p, &cfg, &key, &en, &last)
			have[p] = map[string]any{"config": cfg, "webhook_key": key, "enabled": en, "last_sync_at": last}
		}
		rows.Close()
		out := []map[string]any{}
		for _, pr := range IntegrationProviders {
			m := map[string]any{"key": pr["key"], "name": pr["name"], "kind": pr["kind"], "connected": false}
			if h, ok := have[pr["key"]]; ok {
				for k, v := range h {
					m[k] = v
				}
				m["connected"] = h["enabled"]
				if pr["kind"] == "leads" {
					m["webhook_url"] = fmt.Sprintf("%s/api/public/webhooks/leads/%s/%s", strings.TrimRight(s.Cfg.APIBaseURL, "/"), pr["key"], h["webhook_key"])
				}
			}
			out = append(out, m)
		}
		return out, nil
	})
	rt.handle("PUT", "/integrations/{provider}", "integrations", "Connect or disconnect a provider (config holds non-secret settings; real API keys go in server env)", func(w http.ResponseWriter, r *http.Request) (any, error) {
		var in struct {
			Enabled *bool          `json:"enabled"`
			Config  map[string]any `json:"config"`
		}
		if err := readJSON(r, &in); err != nil {
			return nil, err
		}
		p := chi.URLParam(r, "provider")
		if !providerKnown(p) {
			return nil, NotFound()
		}
		en := true
		if in.Enabled != nil {
			en = *in.Enabled
		}
		if in.Config == nil {
			in.Config = map[string]any{}
		}
		for k := range in.Config {
			if strings.Contains(strings.ToLower(k), "secret") || strings.Contains(strings.ToLower(k), "password") {
				return nil, BadRequest("Keep secrets and passwords in the server's environment, not here")
			}
		}
		c := C(r)
		cb, _ := json.Marshal(in.Config)
		out, err := s.qmap(r.Context(), `insert into integrations (tenant_id, provider, config, enabled) values ($1,$2,$3::text::jsonb,$4)
			on conflict (tenant_id, provider) do update set config=excluded.config, enabled=excluded.enabled returning to_jsonb(integrations.*)`, c.TID(), p, string(cb), en)
		if err == nil {
			s.Audit(r.Context(), c, "integration."+map[bool]string{true: "connected", false: "disconnected"}[en], "integrations", p, nil)
		}
		return withStatus(200, out), err
	}, needs(auth.ActSettings))
	rt.handle("POST", "/integrations/{provider}/rotate-key", "integrations", "Make a new webhook address (the old one stops working)", func(w http.ResponseWriter, r *http.Request) (any, error) {
		if !providerKnown(chi.URLParam(r, "provider")) {
			return nil, NotFound()
		}
		return s.qmap(r.Context(), `insert into integrations (tenant_id, provider) values ($1,$2)
			on conflict (tenant_id, provider) do update set webhook_key=encode(gen_random_bytes(12),'hex') returning to_jsonb(integrations.*)`, C(r).TID(), chi.URLParam(r, "provider"))
	}, needs(auth.ActSettings))
	rt.handle("GET", "/exports/tally", "integrations", "Sales vouchers as Tally Prime XML (?from=&to=)", func(w http.ResponseWriter, r *http.Request) (any, error) {
		c := C(r)
		from, to := dateRange(r.URL.Query().Get("from"), r.URL.Query().Get("to"))
		docs, err := s.invoicesForExport(r.Context(), c.TID(), from, to)
		if err != nil {
			return nil, err
		}
		x, err := TallyXML(docs)
		if err != nil {
			return nil, err
		}
		s.DB.Exec(r.Context(), `insert into integrations (tenant_id, provider, last_sync_at) values ($1,'tally',now()) on conflict (tenant_id, provider) do update set last_sync_at=now()`, c.TID())
		w.Header().Set("Content-Type", "application/xml")
		w.Header().Set("Content-Disposition", fmt.Sprintf(`attachment; filename="tally-sales-%s-to-%s.xml"`, from, to))
		w.Write(x)
		return nil, nil
	}, needs(auth.ActExport))
	rt.handle("GET", "/exports/zoho-invoices", "integrations", "Invoices as a Zoho Books import CSV (?from=&to=)", func(w http.ResponseWriter, r *http.Request) (any, error) {
		c := C(r)
		from, to := dateRange(r.URL.Query().Get("from"), r.URL.Query().Get("to"))
		docs, err := s.invoicesForExport(r.Context(), c.TID(), from, to)
		if err != nil {
			return nil, err
		}
		rows := [][]string{}
		for _, d := range docs {
			ct, _ := d["contact"].(map[string]any)
			items, _ := d["items"].([]any)
			for _, it := range items {
				m, _ := it.(map[string]any)
				rows = append(rows, []string{str(d["issue_date"]), str(d["number"]), str(ct["name"]), str(ct["gstin"]), gst.StateCodes[str(d["place_of_supply"])], str(m["name"]), str(m["hsn"]),
					fmt.Sprint(m["qty"]), rupees(int64(num(m["ratePaise"]))), fmt.Sprint(m["discountPct"]), fmt.Sprintf("GST%v", m["gstRate"]), rupees(int64(num(m["totalPaise"])))})
			}
		}
		writeCSV(w, "zoho-invoices.csv", []string{"Invoice Date", "Invoice Number", "Customer Name", "GST Identification Number (GSTIN)", "Place of Supply", "Item Name", "HSN/SAC", "Quantity", "Item Price", "Discount(%)", "Item Tax", "Item Total"}, rows)
		return nil, nil
	}, needs(auth.ActExport))

	// 29. Data safety
	rt.handle("GET", "/exports/contacts.csv", "", "All contacts as a CSV file", func(w http.ResponseWriter, r *http.Request) (any, error) {
		c := C(r)
		if !c.Flags["contacts"] {
			return nil, Forbidden("Contacts are off")
		}
		rs, err := s.DB.Query(r.Context(), `select name, coalesce(phone,''), coalesce(email,''), coalesce(company,''), type, coalesce(city,''), coalesce(gstin,''), array_to_string(tags,';'), coalesce(source,''), created_at::date::text
			from contacts where tenant_id=$1 and deleted_at is null order by name`, c.TID())
		if err != nil {
			return nil, err
		}
		rows := [][]string{}
		for rs.Next() {
			v := make([]string, 10)
			ptr := make([]any, 10)
			for i := range v {
				ptr[i] = &v[i]
			}
			rs.Scan(ptr...)
			rows = append(rows, v)
		}
		rs.Close()
		s.Audit(r.Context(), c, "export.contacts", "contacts", "", map[string]any{"rows": len(rows)})
		writeCSV(w, "contacts.csv", []string{"Name", "Phone", "Email", "Company", "Type", "City", "GSTIN", "Tags", "Source", "Added"}, rows)
		return nil, nil
	}, needs(auth.ActExport))
	rt.handle("GET", "/audit-log", "data_safety", "Who did what, newest first (?user_id=&entity=)", func(w http.ResponseWriter, r *http.Request) (any, error) {
		q := r.URL.Query()
		args := []any{C(r).TID()}
		where := "a.tenant_id=$1"
		if u := q.Get("user_id"); u != "" {
			args = append(args, u)
			where += fmt.Sprintf(" and a.user_id::text=$%d", len(args))
		}
		if e := q.Get("entity"); e != "" {
			args = append(args, e)
			where += fmt.Sprintf(" and a.entity=$%d", len(args))
		}
		return s.qlist(r.Context(), `select a.*, u.name as user_name from audit_log a left join users u on u.id=a.user_id where `+where+` order by a.id desc limit 300`, args...)
	}, needs(auth.ActSettings))
	rt.handle("GET", "/backups", "data_safety", "Backups of this business (kept in India)", func(w http.ResponseWriter, r *http.Request) (any, error) {
		return s.qlist(r.Context(), `select * from backups where tenant_id=$1 order by created_at desc limit 60`, C(r).TID())
	}, needs(auth.ActSettings))
	rt.handle("POST", "/backups", "data_safety", "Take a backup now", func(w http.ResponseWriter, r *http.Request) (any, error) {
		c := C(r)
		b, err := s.Backup(r.Context(), c.TID())
		if err == nil {
			s.Audit(r.Context(), c, "backup.created", "backups", str(b["id"]), nil)
		}
		return b, err
	}, needs(auth.ActSettings))
	rt.handle("GET", "/backups/{id}/download", "data_safety", "Download a backup (gzipped JSON)", func(w http.ResponseWriter, r *http.Request) (any, error) {
		c := C(r)
		var loc string
		if err := s.DB.QueryRow(r.Context(), `select location from backups where id::text=$1 and tenant_id=$2`, chi.URLParam(r, "id"), c.TID()).Scan(&loc); err != nil {
			return nil, err
		}
		data, err := s.Ad.Storage.Get(r.Context(), loc)
		if err != nil {
			return nil, err
		}
		s.Audit(r.Context(), c, "backup.downloaded", "backups", chi.URLParam(r, "id"), nil)
		w.Header().Set("Content-Type", "application/gzip")
		w.Header().Set("Content-Disposition", `attachment; filename="dukaandesk-backup.json.gz"`)
		w.Write(data)
		return nil, nil
	}, needs(auth.ActExport))
	rt.handle("GET", "/data-safety", "data_safety", "Where data is kept, last backup, and protection settings", func(w http.ResponseWriter, r *http.Request) (any, error) {
		c := C(r)
		last, _ := s.qjson(r.Context(), `select to_jsonb(b) from backups b where tenant_id=$1 order by created_at desc limit 1`, c.TID())
		return map[string]any{"region": s.Cfg.DataRegion, "last_backup": last, "backup_schedule": "Daily at 2:00 AM IST", "encryption": "TLS in transit; disk encryption at rest on the database host", "export": "/api/exports/contacts.csv"}, nil
	})

	// Files (visit photos, voice notes)
	rt.handle("POST", "/files", "", "Upload a small file as base64 (photos, audio); returns its location", func(w http.ResponseWriter, r *http.Request) (any, error) {
		var in struct {
			Name   string `json:"name"`
			Base64 string `json:"base64"`
		}
		if err := readJSON(r, &in); err != nil {
			return nil, err
		}
		data, err := base64.StdEncoding.DecodeString(in.Base64)
		if err != nil || len(data) == 0 {
			return nil, BadRequest("File must be base64")
		}
		if len(data) > 8<<20 {
			return nil, BadRequest("File is over 8 MB")
		}
		ext := strings.ToLower(path.Ext(in.Name))
		if _, ok := fileTypes[ext]; !ok {
			return nil, BadRequest("Only photos, audio and PDF files")
		}
		if !contentMatches(ext, data) {
			return nil, BadRequest("The file doesn't match its type")
		}
		key := path.Join("files", C(r).TID(), adapters.RandToken(12)+ext)
		loc, err := s.Ad.Storage.Put(r.Context(), key, data)
		return map[string]any{"location": loc, "key": key, "url": "/api/files/" + strings.TrimPrefix(key, "files/")}, err
	})
	rt.handle("GET", "/files/{tid}/{name}", "", "Download an uploaded file", func(w http.ResponseWriter, r *http.Request) (any, error) {
		c := C(r)
		if chi.URLParam(r, "tid") != c.TID() {
			return nil, NotFound()
		}
		name := path.Base(chi.URLParam(r, "name"))
		data, err := s.Ad.Storage.Get(r.Context(), "file://"+path.Join("files", c.TID(), name))
		if err != nil {
			return nil, NotFound()
		}
		ct, ok := fileTypes[strings.ToLower(path.Ext(name))]
		if !ok {
			return nil, NotFound()
		}
		w.Header().Set("Content-Type", ct)
		w.Header().Set("X-Content-Type-Options", "nosniff")
		w.Header().Set("Content-Security-Policy", "default-src 'none'; sandbox")
		w.Header().Set("Cache-Control", "private, max-age=3600")
		if !strings.HasPrefix(ct, "image/") {
			w.Header().Set("Content-Disposition", `attachment; filename="`+name+`"`)
		}
		io.Copy(w, bytes.NewReader(data))
		return nil, nil
	})
}

var fileTypes = map[string]string{".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".png": "image/png", ".webp": "image/webp",
	".m4a": "audio/mp4", ".aac": "audio/aac", ".mp3": "audio/mpeg", ".ogg": "audio/ogg", ".wav": "audio/wav", ".pdf": "application/pdf"}

// contentMatches checks the first bytes so a page can't be uploaded as a "photo".
func contentMatches(ext string, b []byte) bool {
	has := func(off int, sig string) bool { return len(b) >= off+len(sig) && string(b[off:off+len(sig)]) == sig }
	switch ext {
	case ".jpg", ".jpeg":
		return has(0, "\xff\xd8\xff")
	case ".png":
		return has(0, "\x89PNG")
	case ".webp":
		return has(0, "RIFF") && has(8, "WEBP")
	case ".pdf":
		return has(0, "%PDF-")
	case ".wav":
		return has(0, "RIFF") && has(8, "WAVE")
	case ".ogg":
		return has(0, "OggS")
	case ".m4a":
		return has(4, "ftyp")
	case ".mp3":
		return has(0, "ID3") || (len(b) > 1 && b[0] == 0xff && b[1]&0xe0 == 0xe0)
	case ".aac":
		return len(b) > 1 && b[0] == 0xff && b[1]&0xf0 == 0xf0
	}
	return false
}
