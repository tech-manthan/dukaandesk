package api

import (
	"context"
	"encoding/base64"
	"fmt"
	"net/http"
	"strings"
	"time"

	"github.com/go-chi/chi/v5"

	"github.com/dukaandesk/api/internal/adapters"
	"github.com/dukaandesk/api/internal/auth"
)

var visitsRes = &Resource{
	Name: "visits", Table: "visits", Feature: "field_visits", OwnerScoped: true, Event: "visit",
	Filters: []string{"contact_id", "user_id"}, Search: []string{"purpose", "notes"}, Order: "t.check_in_at desc",
	Cols: []Col{{Name: "contact_id", Kind: "uuid"}, {Name: "check_in_at", Kind: "ts"}, {Name: "check_in_lat", Kind: "float"}, {Name: "check_in_lng", Kind: "float"},
		{Name: "check_out_at", Kind: "ts"}, {Name: "purpose", Kind: "text"}, {Name: "notes", Kind: "text"}, {Name: "photos", Kind: "textarr"},
		{Name: "owner_id", Kind: "uuid"}, {Name: "user_id", Kind: "uuid"}, {Name: "updated_at", Kind: "ts", ReadOnly: true}},
}

var callsRes = &Resource{
	Name: "calls", Table: "calls", Feature: "calls", OwnerScoped: true, Event: "call",
	Filters: []string{"contact_id", "direction", "outcome"}, Search: []string{"notes", "outcome"}, Order: "t.started_at desc",
	Cols: []Col{{Name: "contact_id", Kind: "uuid"}, {Name: "direction", Kind: "text", Enum: []string{"in", "out", "missed"}}, {Name: "duration_sec", Kind: "int"},
		{Name: "outcome", Kind: "text"}, {Name: "notes", Kind: "text"}, {Name: "started_at", Kind: "ts"}, {Name: "owner_id", Kind: "uuid"}, {Name: "user_id", Kind: "uuid"},
		{Name: "updated_at", Kind: "ts", ReadOnly: true}},
}

var campaignsRes = &Resource{
	Name: "campaigns", Table: "campaigns", Feature: "campaigns", Search: []string{"name"}, Filters: []string{"status", "kind", "channel"},
	Cols: []Col{{Name: "name", Kind: "text", Required: true}, {Name: "channel", Kind: "text", Enum: []string{"whatsapp", "sms", "email"}},
		{Name: "kind", Kind: "text", Enum: []string{"custom", "festival", "birthday", "anniversary"}}, {Name: "audience", Kind: "json"},
		{Name: "body", Kind: "text", Required: true}, {Name: "scheduled_at", Kind: "ts"}, {Name: "status", Kind: "text", Enum: []string{"draft", "scheduled", "active", "cancelled"}}},
}

func (s *Server) mountSales(rt *router) {
	// 4. WhatsApp inbox
	rt.handle("GET", "/inbox", "whatsapp", "Conversations, newest first, with unread counts", func(w http.ResponseWriter, r *http.Request) (any, error) {
		c := C(r)
		args := []any{}
		where := s.scope(c, contactsRes, "ct", &args)
		return s.qlist(r.Context(), fmt.Sprintf(`select ct.id as contact_id, ct.name, ct.phone, ct.whatsapp, m.body as last_body, m.direction as last_direction, m.created_at as last_at,
			(select count(*) from messages u where u.contact_id=ct.id and u.direction='in' and u.read_at is null) as unread
			from contacts ct join lateral (select * from messages mm where mm.contact_id=ct.id and mm.channel='whatsapp' order by mm.created_at desc limit 1) m on true
			where %s order by m.created_at desc limit 200`, where), args...)
	})
	rt.handle("GET", "/contacts/{id}/messages", "whatsapp", "Chat with one contact (marks incoming messages read)", func(w http.ResponseWriter, r *http.Request) (any, error) {
		c := C(r)
		id := chi.URLParam(r, "id")
		if _, err := s.getResource(r.Context(), c, contactsRes, id); err != nil {
			return nil, err
		}
		s.DB.Exec(r.Context(), `update messages set read_at=now() where tenant_id=$1 and contact_id=$2 and direction='in' and read_at is null`, c.TID(), id)
		return s.qlist(r.Context(), `select * from messages where tenant_id=$1 and contact_id=$2 order by created_at limit 500`, c.TID(), id)
	})
	rt.handle("POST", "/contacts/{id}/messages", "whatsapp", "Send a WhatsApp message or template to a contact", func(w http.ResponseWriter, r *http.Request) (any, error) {
		c := C(r)
		var in struct {
			Body       string `json:"body"`
			TemplateID string `json:"template_id"`
		}
		if err := readJSON(r, &in); err != nil {
			return nil, err
		}
		contact, err := s.getResource(r.Context(), c, contactsRes, chi.URLParam(r, "id"))
		if err != nil {
			return nil, err
		}
		body, tname := in.Body, ""
		if in.TemplateID != "" {
			t, err := s.qmap(r.Context(), `select to_jsonb(t) from message_templates t where id=$1 and tenant_id=$2`, in.TemplateID, c.TID())
			if err != nil {
				return nil, err
			}
			body, tname = Render(str(t["body"]), map[string]any{"name": contact["name"], "business": c.Tenant.Name}), str(t["name"])
		}
		return s.SendToContact(r.Context(), c, contact, "whatsapp", body, tname)
	}, body(map[string]string{"body": "Hello"}))
	rt.handle("POST", "/broadcasts", "whatsapp", "Send one WhatsApp message to every contact with a tag (or all customers)", func(w http.ResponseWriter, r *http.Request) (any, error) {
		var in struct {
			Body string   `json:"body"`
			Tags []string `json:"tags"`
			Type string   `json:"type"`
		}
		if err := readJSON(r, &in); err != nil {
			return nil, err
		}
		return s.sendToAudience(r.Context(), C(r), "whatsapp", in.Body, map[string]any{"tags": in.Tags, "type": in.Type}, "broadcast")
	}, needs(auth.ActViewAll))

	// 9. Field visits
	visitsRes.AfterSave = func(ctx context.Context, c *Ctx, v map[string]any, create bool) {
		if create && v["contact_id"] != nil {
			s.logActivity(ctx, c, v["contact_id"], nil, "visit", "Visit: "+str(v["purpose"]), map[string]any{"lat": v["check_in_lat"], "lng": v["check_in_lng"]})
		}
	}
	rt.mountResource(visitsRes)
	rt.handle("POST", "/visits/checkin", "field_visits", "Check in at a customer's place with location", func(w http.ResponseWriter, r *http.Request) (any, error) {
		in := map[string]any{}
		if err := readJSON(r, &in); err != nil {
			return nil, err
		}
		c := C(r)
		in["user_id"] = c.UID()
		in["check_in_at"] = s.Now().UTC().Format(time.RFC3339)
		out, err := s.saveResource(r.Context(), c, visitsRes, "", in)
		if err == nil {
			s.Emit(r.Context(), c, "visit.checked_in", out)
		}
		return out, err
	}, body(map[string]any{"contact_id": "uuid", "check_in_lat": 22.7196, "check_in_lng": 75.8577, "purpose": "Demo"}))
	rt.handle("POST", "/visits/{id}/checkout", "field_visits", "Check out of a visit with notes and photos", func(w http.ResponseWriter, r *http.Request) (any, error) {
		in := map[string]any{}
		if err := readJSON(r, &in); err != nil {
			return nil, err
		}
		in["check_out_at"] = s.Now().UTC().Format(time.RFC3339)
		out, err := s.saveResource(r.Context(), C(r), visitsRes, chi.URLParam(r, "id"), in)
		return withStatus(200, out), err
	})
	rt.handle("GET", "/visits/map", "field_visits", "Today's check-ins for the team, for a map", func(w http.ResponseWriter, r *http.Request) (any, error) {
		return s.qlist(r.Context(), `select v.id, v.check_in_at, v.check_out_at, v.check_in_lat, v.check_in_lng, v.purpose, u.name as user_name, ct.name as contact_name
			from visits v left join users u on u.id=v.user_id left join contacts ct on ct.id=v.contact_id
			where v.tenant_id=$1 and v.deleted_at is null and v.check_in_at >= now() - interval '1 day' order by v.check_in_at desc`, C(r).TID())
	}, needs(auth.ActViewAll))

	// 10. Calls
	callsRes.AfterSave = func(ctx context.Context, c *Ctx, v map[string]any, create bool) {
		if create && v["contact_id"] != nil {
			s.logActivity(ctx, c, v["contact_id"], nil, "call", fmt.Sprintf("%s call, %ds. %s %s", str(v["direction"]), int(num(v["duration_sec"])), str(v["outcome"]), str(v["notes"])), nil)
			s.DB.Exec(ctx, `update contacts set last_contacted_at=now() where id=$1`, v["contact_id"])
			s.rescoreContact(ctx, c, str(v["contact_id"]))
		}
	}
	rt.mountResource(callsRes)
	rt.handle("POST", "/contacts/{id}/call", "calls", "Click to call: gives the phone link and starts a call log", func(w http.ResponseWriter, r *http.Request) (any, error) {
		c := C(r)
		contact, err := s.getResource(r.Context(), c, contactsRes, chi.URLParam(r, "id"))
		if err != nil {
			return nil, err
		}
		p := str(contact["phone"])
		if p == "" {
			return nil, BadRequest("This contact has no phone number")
		}
		out, err := s.saveResource(r.Context(), c, callsRes, "", map[string]any{"contact_id": contact["id"], "direction": "out", "user_id": c.UID(), "outcome": "dialled"})
		if err != nil {
			return nil, err
		}
		return map[string]any{"tel": "tel:" + p, "call": out}, nil
	})

	// 11. Campaigns
	rt.mountResource(campaignsRes)
	rt.handle("POST", "/campaigns/{id}/send", "campaigns", "Send a campaign now to its audience", func(w http.ResponseWriter, r *http.Request) (any, error) {
		c := C(r)
		camp, err := s.getResource(r.Context(), c, campaignsRes, chi.URLParam(r, "id"))
		if err != nil {
			return nil, err
		}
		aud, _ := camp["audience"].(map[string]any)
		res, err := s.sendToAudience(r.Context(), c, str(camp["channel"]), str(camp["body"]), aud, "campaign:"+str(camp["name"]))
		if err != nil {
			return nil, err
		}
		s.DB.Exec(r.Context(), `update campaigns set status='sent', sent_at=now(), stats=$2::text::jsonb where id=$1`, camp["id"], jsonStr(res))
		return withStatus(200, res), nil
	}, needs(auth.ActViewAll))
	rt.handle("POST", "/campaigns/preview-audience", "campaigns", "How many contacts an audience filter reaches", func(w http.ResponseWriter, r *http.Request) (any, error) {
		aud := map[string]any{}
		if err := readJSON(r, &aud); err != nil {
			return nil, err
		}
		ids, err := s.audienceContacts(r.Context(), C(r), aud)
		return withStatus(200, map[string]any{"count": len(ids)}), err
	})

	// 12. Reports
	rt.handle("GET", "/reports/dashboard", "reports", "Owner dashboard: pipeline, sales by person, sources, conversion, dues, today's cash", func(w http.ResponseWriter, r *http.Request) (any, error) {
		return s.dashboard(r.Context(), C(r), r.URL.Query().Get("from"), r.URL.Query().Get("to"), r.URL.Query().Get("branch_id"))
	})
	rt.handle("GET", "/reports/sales", "reports", "Invoiced sales per day for a date range", func(w http.ResponseWriter, r *http.Request) (any, error) {
		from, to := dateRange(r.URL.Query().Get("from"), r.URL.Query().Get("to"))
		return s.qlist(r.Context(), `select issue_date as day, count(*) as invoices, sum(total_paise) as total_paise, sum(cgst_paise+sgst_paise+igst_paise) as tax_paise
			from documents where tenant_id=$1 and kind='invoice' and deleted_at is null and status<>'cancelled' and issue_date between $2::text::date and $3::text::date group by issue_date order by issue_date`, C(r).TID(), from, to)
	}, needs(auth.ActReports))
	rt.handle("GET", "/reports/gst", "invoicing", "GST summary for a period (output tax by rate, for GSTR-1 / 3B prep)", func(w http.ResponseWriter, r *http.Request) (any, error) {
		from, to := dateRange(r.URL.Query().Get("from"), r.URL.Query().Get("to"))
		return s.qlist(r.Context(), `select (i->>'gstRate')::numeric as rate, sum((i->>'taxablePaise')::bigint) as taxable_paise, sum((i->>'cgstPaise')::bigint) as cgst_paise,
			sum((i->>'sgstPaise')::bigint) as sgst_paise, sum((i->>'igstPaise')::bigint) as igst_paise
			from documents d, jsonb_array_elements(d.items) i where d.tenant_id=$1 and d.kind='invoice' and d.deleted_at is null and d.status<>'cancelled'
			and d.issue_date between $2::text::date and $3::text::date group by 1 order by 1`, C(r).TID(), from, to)
	}, needs(auth.ActReports))

	// 15. AI assistant
	rt.handle("POST", "/ai/{task}", "ai_assistant", "AI writes a reply or follow-up, sums up a customer, or suggests the next action (task: reply, followup, summary, next_action)", func(w http.ResponseWriter, r *http.Request) (any, error) {
		var in struct {
			ContactID string `json:"contact_id"`
			Intent    string `json:"intent"`
			Language  string `json:"language"`
		}
		if err := readJSON(r, &in); err != nil {
			return nil, err
		}
		c := C(r)
		contact, err := s.getResource(r.Context(), c, contactsRes, in.ContactID)
		if err != nil {
			return nil, err
		}
		var hist []string
		rows, _ := s.DB.Query(r.Context(), `select type || ': ' || coalesce(body,'') from (select * from activities where tenant_id=$1 and contact_id=$2 order by created_at desc limit 20) a order by created_at`, c.TID(), in.ContactID)
		for rows != nil && rows.Next() {
			var h string
			rows.Scan(&h)
			hist = append(hist, h)
		}
		if rows != nil {
			rows.Close()
		}
		if in.Language == "" {
			in.Language = c.User.Language
		}
		text, err := s.Ad.AI.Generate(r.Context(), adapters.AIRequest{Task: chi.URLParam(r, "task"), Business: c.Tenant.Name, Contact: contact, History: hist, Intent: in.Intent, Language: in.Language})
		if err != nil {
			return nil, BadRequest(err.Error())
		}
		return withStatus(200, map[string]any{"text": text, "task": chi.URLParam(r, "task")}), nil
	}, body(map[string]string{"contact_id": "uuid", "intent": "price", "language": "hi"}))

	// 16. Lead scoring
	rt.handle("GET", "/leads/hot", "lead_scoring", "Leads with the highest score", func(w http.ResponseWriter, r *http.Request) (any, error) {
		c := C(r)
		args := []any{}
		where := s.scope(c, contactsRes, "t", &args)
		return s.qlist(r.Context(), fmt.Sprintf(`select t.* from contacts t where %s and t.type='lead' and t.score >= 60 order by t.score desc limit 50`, where), args...)
	})
	rt.handle("POST", "/scoring/recompute", "lead_scoring", "Recompute every lead's score", func(w http.ResponseWriter, r *http.Request) (any, error) {
		c := C(r)
		rows, err := s.DB.Query(r.Context(), `select id from contacts where tenant_id=$1 and deleted_at is null and type='lead'`, c.TID())
		if err != nil {
			return nil, err
		}
		var ids []string
		for rows.Next() {
			var id string
			rows.Scan(&id)
			ids = append(ids, id)
		}
		rows.Close()
		for _, id := range ids {
			s.rescoreContact(r.Context(), c, id)
		}
		return withStatus(200, map[string]any{"rescored": len(ids)}), nil
	}, needs(auth.ActViewAll))

	// 17. Voice notes
	rt.handle("POST", "/voice-notes", "voice_notes", "Upload a voice note (base64 audio); it becomes a task, a new lead or a note", func(w http.ResponseWriter, r *http.Request) (any, error) {
		var in struct {
			AudioBase64 string `json:"audio_base64"`
			Mime        string `json:"mime"`
			Language    string `json:"language"`
			ContactID   string `json:"contact_id"`
			// TranscriptHint lets a phone's own speech recognition send text directly.
			TranscriptHint string `json:"transcript_hint"`
		}
		if err := readJSON(r, &in); err != nil {
			return nil, err
		}
		audio, _ := base64.StdEncoding.DecodeString(in.AudioBase64)
		text, err := s.Ad.Transcriber.Transcribe(r.Context(), audio, in.Mime, in.TranscriptHint)
		if err != nil {
			return nil, BadRequest(err.Error())
		}
		return s.handleVoice(r.Context(), C(r), text, in.ContactID)
	})

	// 18. Business card scanner
	rt.handle("POST", "/card-scan", "card_scanner", "Read a visiting card photo (base64) and create the contact (set preview to only read it)", func(w http.ResponseWriter, r *http.Request) (any, error) {
		var in struct {
			ImageBase64 string `json:"image_base64"`
			Mime        string `json:"mime"`
			Preview     bool   `json:"preview"`
			TextHint    string `json:"text_hint"`
		}
		if err := readJSON(r, &in); err != nil {
			return nil, err
		}
		text := in.TextHint
		if text == "" {
			img, err := base64.StdEncoding.DecodeString(in.ImageBase64)
			if err != nil {
				return nil, BadRequest("Image must be base64")
			}
			text, err = s.Ad.OCR.Read(r.Context(), img, in.Mime)
			if err != nil {
				return nil, BadRequest(err.Error())
			}
		}
		f := adapters.ParseCard(text)
		if in.Preview || f.Name == "" {
			return withStatus(200, map[string]any{"fields": f, "text": text, "created": false}), nil
		}
		notes := strings.TrimSpace(strings.Join([]string{f.Title, f.Website}, " "))
		contact, err := s.saveResource(r.Context(), C(r), contactsRes, "", map[string]any{"name": f.Name, "company": nullStr(f.Company), "phone": nullStr(f.Phone),
			"email": nullStr(f.Email), "address": nullStr(f.Address), "pincode": nullStr(f.Pincode), "source": "visiting card", "notes": nullStr(notes)})
		if err != nil {
			return nil, err
		}
		return map[string]any{"fields": f, "contact": contact, "created": true}, nil
	})
}

func nullStr(s string) any {
	if s == "" {
		return nil
	}
	return s
}

func (s *Server) handleVoice(ctx context.Context, c *Ctx, text, contactID string) (any, error) {
	loc, _ := time.LoadLocation("Asia/Kolkata")
	v := adapters.ParseVoice(text, s.Now(), loc)
	out := map[string]any{"transcript": text, "intent": v}
	switch {
	case v.Kind == "lead":
		contact, err := s.saveResource(ctx, c, contactsRes, "", map[string]any{"name": coalesce(v.Name, "New lead"), "phone": nullStr(v.Phone), "source": "voice note", "notes": text})
		if err != nil {
			return nil, err
		}
		out["contact"] = contact
	case v.Kind == "task" && c.Flags["followups"]:
		row := map[string]any{"title": v.Title, "due_at": v.Due.UTC().Format(time.RFC3339), "notes": text, "assignee_id": c.UID()}
		if contactID != "" {
			row["contact_id"] = contactID
		}
		task, err := s.saveResource(ctx, c, tasksRes, "", row)
		if err != nil {
			return nil, err
		}
		out["task"] = task
	default:
		if contactID == "" {
			out["note"] = "Saved as text only, pick a contact to attach it"
			return out, nil
		}
		if _, err := s.getResource(ctx, c, contactsRes, contactID); err != nil {
			return nil, err
		}
		s.logActivity(ctx, c, contactID, nil, "note", text, map[string]any{"voice": true})
		out["note"] = "Added to contact timeline"
	}
	return out, nil
}

// rescoreContact scores a lead 0-100 from activity, budget and reply speed (feature 16).
func (s *Server) rescoreContact(ctx context.Context, c *Ctx, id string) {
	if !c.Flags["lead_scoring"] || id == "" {
		return
	}
	var acts30, replies int
	var budget *int64
	var lastReply, lastContact, created *time.Time
	var openValue int64
	var stageProb int
	s.DB.QueryRow(ctx, `select (select count(*) from activities a where a.contact_id=c.id and a.created_at > now()-interval '30 days'),
		(select count(*) from messages m where m.contact_id=c.id and m.direction='in'), c.budget_paise, c.last_reply_at, c.last_contacted_at, c.created_at,
		coalesce((select sum(value_paise) from deals d where d.contact_id=c.id and d.status='open' and d.deleted_at is null),0),
		coalesce((select max((st->>'probability')::int) from deals d join pipelines p on p.id=d.pipeline_id, jsonb_array_elements(p.stages) st where d.contact_id=c.id and d.status='open' and st->>'key'=d.stage),0)
		from contacts c where c.id=$1 and c.tenant_id=$2`, id, c.TID()).Scan(&acts30, &replies, &budget, &lastReply, &lastContact, &created, &openValue, &stageProb)
	score := ScoreLead(LeadSignals{Activities30d: acts30, Replies: replies, BudgetPaise: budget, OpenDealPaise: openValue, StageProbability: stageProb, LastReply: lastReply, LastContacted: lastContact, Created: created}, s.Now())
	s.DB.Exec(ctx, `update contacts set score=$3 where id=$1 and tenant_id=$2`, id, c.TID(), score)
}

type LeadSignals struct {
	Activities30d    int
	Replies          int
	BudgetPaise      *int64
	OpenDealPaise    int64
	StageProbability int
	LastReply        *time.Time
	LastContacted    *time.Time
	Created          *time.Time
}

// ScoreLead weights: engagement 30, budget/deal size 25, pipeline stage 25, reply speed/recency 20.
func ScoreLead(sg LeadSignals, now time.Time) int {
	score := 0.0
	score += minf(float64(sg.Activities30d)*5, 20) + minf(float64(sg.Replies)*2.5, 10)
	val := sg.OpenDealPaise
	if sg.BudgetPaise != nil && *sg.BudgetPaise > val {
		val = *sg.BudgetPaise
	}
	switch {
	case val >= 50000000: // ₹5 lakh
		score += 25
	case val >= 10000000:
		score += 20
	case val >= 2500000:
		score += 14
	case val > 0:
		score += 8
	}
	score += float64(sg.StageProbability) / 4
	if sg.LastReply != nil {
		d := sinceDays(*sg.LastReply, now)
		switch {
		case d <= 1:
			score += 20
		case d <= 3:
			score += 15
		case d <= 7:
			score += 10
		case d <= 30:
			score += 4
		}
	} else if sg.Created != nil && sinceDays(*sg.Created, now) <= 2 {
		score += 8 // brand-new leads are warm
	}
	if score > 100 {
		score = 100
	}
	return int(score + 0.5)
}

func minf(a, b float64) float64 {
	if a < b {
		return a
	}
	return b
}

// audienceContacts resolves {"tags":[..],"type":"customer","city":"Indore","ids":[...]}.
func (s *Server) audienceContacts(ctx context.Context, c *Ctx, aud map[string]any) ([]map[string]any, error) {
	args := []any{c.TID()}
	where := "tenant_id=$1 and deleted_at is null"
	if tags, ok := aud["tags"].([]any); ok && len(tags) > 0 {
		t := []string{}
		for _, x := range tags {
			t = append(t, fmt.Sprint(x))
		}
		args = append(args, t)
		where += fmt.Sprintf(" and tags && $%d::text[]", len(args))
	}
	if tags, ok := aud["tags"].([]string); ok && len(tags) > 0 {
		args = append(args, tags)
		where += fmt.Sprintf(" and tags && $%d::text[]", len(args))
	}
	if t := str(aud["type"]); t != "" {
		args = append(args, t)
		where += fmt.Sprintf(" and type=$%d", len(args))
	}
	if city := str(aud["city"]); city != "" {
		args = append(args, city)
		where += fmt.Sprintf(" and city ilike $%d", len(args))
	}
	if ids, ok := aud["ids"].([]any); ok && len(ids) > 0 {
		t := []string{}
		for _, x := range ids {
			t = append(t, fmt.Sprint(x))
		}
		args = append(args, t)
		where += fmt.Sprintf(" and id::text = any($%d::text[])", len(args))
	}
	rows, err := s.DB.Query(ctx, `select to_jsonb(c) from contacts c where `+where+` limit 5000`, args...)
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

func (s *Server) sendToAudience(ctx context.Context, c *Ctx, channel, body string, aud map[string]any, label string) (map[string]any, error) {
	if strings.TrimSpace(body) == "" {
		return nil, BadRequest("Message is empty")
	}
	contacts, err := s.audienceContacts(ctx, c, aud)
	if err != nil {
		return nil, err
	}
	sent, failed := 0, 0
	for _, ct := range contacts {
		msg := Render(body, map[string]any{"name": ct["name"], "business": c.Tenant.Name})
		if _, err := s.SendToContact(ctx, c, ct, channel, msg, label); err != nil {
			failed++
		} else {
			sent++
		}
	}
	s.Audit(ctx, c, "broadcast.sent", "campaign", label, map[string]any{"sent": sent, "failed": failed})
	return map[string]any{"audience": len(contacts), "sent": sent, "failed": failed}, nil
}

func dateRange(from, to string) (string, string) {
	now := time.Now().In(ist())
	if _, err := time.Parse("2006-01-02", to); err != nil {
		to = ""
	}
	if _, err := time.Parse("2006-01-02", from); err != nil {
		from = ""
	}
	if to == "" {
		to = now.Format("2006-01-02")
	}
	if from == "" {
		from = now.AddDate(0, 0, -30).Format("2006-01-02")
	}
	return from, to
}

func (s *Server) dashboard(ctx context.Context, c *Ctx, from, to, branch string) (any, error) {
	from, to = dateRange(from, to)
	all := c.Can(auth.ActReports)
	args := []any{c.TID(), from, to}
	own := ""
	if !all {
		args = append(args, c.UID())
		own = fmt.Sprintf(" and owner_id = $%d::text::uuid", len(args))
	}
	br := ""
	if branch != "" && c.Flags["multi_branch"] {
		args = append(args, branch)
		br = fmt.Sprintf(" and branch_id = $%d::text::uuid", len(args))
	}
	// Declare every argument up front so each query may use only some of them.
	decl := []string{"$1::uuid as a1", "$2::text as a2", "$3::text as a3"}
	for i := 4; i <= len(args); i++ {
		decl = append(decl, fmt.Sprintf("$%d::text as a%d", i, i))
	}
	prefix := "with _args as (select " + strings.Join(decl, ", ") + ") "
	q := func(sql string) any {
		v, err := s.qjson(ctx, prefix+strings.ReplaceAll(strings.ReplaceAll(sql, "{own}", own), "{br}", br), args...)
		if err != nil {
			s.Log.Warn("dashboard query", "err", err)
			return nil
		}
		return v
	}
	out := map[string]any{"from": from, "to": to}
	out["contacts"] = q(`select jsonb_build_object('total', count(*), 'leads', count(*) filter (where type='lead'), 'customers', count(*) filter (where type='customer'),
		'new_in_range', count(*) filter (where created_at::date between $2::text::date and $3::text::date)) from contacts where tenant_id=$1 and deleted_at is null {own} {br}`)
	if c.Flags["pipeline"] {
		out["pipeline"] = q(`select jsonb_build_object('open_count', count(*) filter (where status='open'), 'open_value_paise', coalesce(sum(value_paise) filter (where status='open'),0),
			'won_count', count(*) filter (where status='won' and closed_at::date between $2::text::date and $3::text::date),
			'won_value_paise', coalesce(sum(value_paise) filter (where status='won' and closed_at::date between $2::text::date and $3::text::date),0),
			'lost_count', count(*) filter (where status='lost' and closed_at::date between $2::text::date and $3::text::date)) from deals where tenant_id=$1 and deleted_at is null {own} {br}`)
		out["by_stage"] = q(`select coalesce(jsonb_agg(x),'[]') from (select stage, count(*) as count, sum(value_paise) as value_paise from deals where tenant_id=$1 and status='open' and deleted_at is null {own} {br} group by stage) x`)
		out["sources"] = q(`select coalesce(jsonb_agg(x order by x.count desc),'[]') from (select coalesce(source,'unknown') as source, count(*) as count, count(*) filter (where status='won') as won,
			round(100.0 * count(*) filter (where status='won') / nullif(count(*),0), 1) as conversion_pct from deals where tenant_id=$1 and deleted_at is null and created_at::date between $2::text::date and $3::text::date {own} {br} group by 1) x`)
	}
	if all {
		out["sales_by_person"] = q(`select coalesce(jsonb_agg(x order by x.won_value_paise desc),'[]') from (select u.id, u.name, u.target_paise,
			coalesce(sum(d.value_paise) filter (where d.status='won' and d.closed_at::date between $2::text::date and $3::text::date),0) as won_value_paise,
			count(d.id) filter (where d.status='won' and d.closed_at::date between $2::text::date and $3::text::date) as won_count,
			count(d.id) filter (where d.status='open') as open_count
			from users u left join deals d on d.owner_id=u.id and d.deleted_at is null where u.tenant_id=$1 and u.active group by u.id) x`)
	}
	if c.Flags["invoicing"] && all {
		out["dues"] = q(`select jsonb_build_object('outstanding_paise', coalesce(sum(total_paise-paid_paise),0), 'invoices', count(*),
			'overdue_paise', coalesce(sum(total_paise-paid_paise) filter (where due_date < current_date),0)) from documents where tenant_id=$1 and kind='invoice' and deleted_at is null and status not in ('paid','cancelled','draft') {br}`)
		out["invoiced"] = q(`select jsonb_build_object('total_paise', coalesce(sum(total_paise),0), 'count', count(*)) from documents where tenant_id=$1 and kind='invoice' and deleted_at is null and status<>'cancelled' and issue_date between $2::text::date and $3::text::date {br}`)
	}
	if c.Flags["khata"] && all {
		out["khata_outstanding_paise"] = q(`select to_jsonb(coalesce(sum(case when kind='gave' then amount_paise else -amount_paise end),0)) from khata_entries where tenant_id=$1 and deleted_at is null`)
	}
	if c.Flags["cashbook"] && all {
		out["today_cash"] = q(`select jsonb_build_object('in_paise', coalesce(sum(amount_paise) filter (where direction='in'),0), 'out_paise', coalesce(sum(amount_paise) filter (where direction='out'),0))
			from cashbook where tenant_id=$1 and deleted_at is null and entry_date = (now() at time zone 'Asia/Kolkata')::date {br}`)
	}
	if c.Flags["followups"] {
		args2 := []any{c.TID(), c.UID()}
		v, _ := s.qjson(ctx, `select jsonb_build_object('overdue', count(*) filter (where due_at < now()), 'today', count(*) filter (where (due_at at time zone 'Asia/Kolkata')::date = (now() at time zone 'Asia/Kolkata')::date)) from tasks where tenant_id=$1 and status='open' and deleted_at is null and (assignee_id=$2 or owner_id=$2)`, args2...)
		out["my_followups"] = v
	}
	if c.Flags["lead_scoring"] {
		out["hot_leads"] = q(`select coalesce(jsonb_agg(x),'[]') from (select id, name, phone, score from contacts where tenant_id=$1 and type='lead' and deleted_at is null and score>=60 {own} {br} order by score desc limit 5) x`)
	}
	return out, nil
}

func jsonStr(v any) string {
	b, _ := jsonMarshal(v)
	return string(b)
}
