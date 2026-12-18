package api

import (
	"context"
	"encoding/json"
	"fmt"
	"regexp"
	"slices"
	"strings"
	"time"

	"github.com/dukaandesk/api/internal/adapters"
)

// Events that automations can listen to.
var AutomationTriggers = []string{
	"contact.created", "contact.updated", "deal.created", "deal.stage_changed", "deal.won", "deal.lost",
	"document.created", "invoice.created", "payment.received", "ticket.created", "ticket.resolved",
	"appointment.booked", "task.completed", "khata.entry", "visit.checked_in",
}

var AutomationActions = []string{"send_whatsapp", "send_sms", "create_task", "add_tag", "notify_owner", "add_points", "set_contact_type"}

type Condition struct {
	Field string `json:"field"`
	Op    string `json:"op"` // eq, ne, gt, lt, contains, in
	Value any    `json:"value"`
}

type Action struct {
	Type   string         `json:"type"`
	Params map[string]any `json:"params"`
}

// Emit records an event, writes the audit log and runs matching automations.
// Automations never fail the request that caused them.
func (s *Server) Emit(ctx context.Context, c *Ctx, event string, payload map[string]any) {
	if c.Tenant == nil {
		return
	}
	id := str(payload["id"])
	entity := strings.Split(event, ".")[0]
	s.Audit(ctx, c, event, entity, id, nil)
	if !c.Flags["automations"] || ctx.Value(noAutomations{}) != nil {
		return
	}
	rows, err := s.DB.Query(ctx, `select id, conditions, actions from automations where tenant_id=$1 and trigger=$2 and active and deleted_at is null`, c.TID(), event)
	if err != nil {
		return
	}
	type rule struct {
		id   string
		cond []Condition
		act  []Action
	}
	var rules []rule
	for rows.Next() {
		var r rule
		var cb, ab []byte
		rows.Scan(&r.id, &cb, &ab)
		json.Unmarshal(cb, &r.cond)
		json.Unmarshal(ab, &r.act)
		rules = append(rules, r)
	}
	rows.Close()
	if len(rules) == 0 {
		return
	}
	// Actions should not trigger more automations (no loops).
	actx := context.WithValue(ctx, noAutomations{}, true)
	for _, r := range rules {
		if !MatchConditions(r.cond, payload) {
			continue
		}
		for _, a := range r.act {
			if err := s.runAction(actx, c, a, payload); err != nil {
				s.Log.Warn("automation action failed", "automation", r.id, "action", a.Type, "err", err)
			}
		}
		s.DB.Exec(ctx, `update automations set run_count=run_count+1, last_run_at=now() where id=$1`, r.id)
	}
}

type noAutomations struct{}

func MatchConditions(conds []Condition, p map[string]any) bool {
	for _, c := range conds {
		v := lookup(p, c.Field)
		switch c.Op {
		case "eq", "":
			if fmt.Sprint(v) != fmt.Sprint(c.Value) {
				return false
			}
		case "ne":
			if fmt.Sprint(v) == fmt.Sprint(c.Value) {
				return false
			}
		case "gt":
			if num(v) <= num(c.Value) {
				return false
			}
		case "lt":
			if num(v) >= num(c.Value) {
				return false
			}
		case "contains":
			switch arr := v.(type) {
			case []any:
				found := false
				for _, x := range arr {
					if fmt.Sprint(x) == fmt.Sprint(c.Value) {
						found = true
					}
				}
				if !found {
					return false
				}
			default:
				if !strings.Contains(strings.ToLower(fmt.Sprint(v)), strings.ToLower(fmt.Sprint(c.Value))) {
					return false
				}
			}
		case "in":
			list, _ := c.Value.([]any)
			ok := false
			for _, x := range list {
				if fmt.Sprint(x) == fmt.Sprint(v) {
					ok = true
				}
			}
			if !ok {
				return false
			}
		default:
			return false
		}
	}
	return true
}

func lookup(p map[string]any, path string) any {
	var cur any = p
	for _, part := range strings.Split(path, ".") {
		m, ok := cur.(map[string]any)
		if !ok {
			return nil
		}
		cur = m[part]
	}
	return cur
}

var varRe = regexp.MustCompile(`\{\{\s*([a-zA-Z0-9_.]+)\s*\}\}`)

// Render fills {{name}}, {{business}}, {{amount}} style variables.
func Render(tpl string, vars map[string]any) string {
	return varRe.ReplaceAllStringFunc(tpl, func(m string) string {
		k := varRe.FindStringSubmatch(m)[1]
		if v := lookup(vars, k); v != nil {
			return fmt.Sprint(v)
		}
		return ""
	})
}

func (s *Server) contactIDOf(p map[string]any) string {
	if str(p["contact_id"]) != "" {
		return str(p["contact_id"])
	}
	if _, isContact := p["phone"]; isContact && p["type"] != nil {
		return str(p["id"])
	}
	return ""
}

func (s *Server) runAction(ctx context.Context, c *Ctx, a Action, p map[string]any) error {
	cid := s.contactIDOf(p)
	var contact map[string]any
	if cid != "" {
		contact, _ = s.qmap(ctx, `select to_jsonb(c) from contacts c where id=$1 and tenant_id=$2`, cid, c.TID())
	}
	vars := map[string]any{"business": c.Tenant.Name, "record": p}
	if contact != nil {
		vars["name"] = contact["name"]
		vars["contact"] = contact
	}
	switch a.Type {
	case "send_whatsapp", "send_sms":
		if contact == nil {
			return fmt.Errorf("no contact on this event")
		}
		ch := "whatsapp"
		if a.Type == "send_sms" {
			ch = "sms"
		}
		_, err := s.SendToContact(ctx, c, contact, ch, Render(str(a.Params["body"]), vars), "automation")
		return err
	case "create_task":
		days := int(num(a.Params["in_days"]))
		due := s.Now().AddDate(0, 0, days)
		assignee := any(nil)
		if contact != nil && contact["owner_id"] != nil {
			assignee = contact["owner_id"]
		}
		var ncid any
		if cid != "" {
			ncid = cid
		}
		_, err := s.DB.Exec(ctx, `insert into tasks(tenant_id, contact_id, title, due_at, assignee_id, owner_id) values($1,$2,$3,$4,$5,$5)`,
			c.TID(), ncid, Render(str(a.Params["title"]), vars), due, assignee)
		return err
	case "add_tag":
		if cid == "" {
			return fmt.Errorf("no contact")
		}
		_, err := s.DB.Exec(ctx, `update contacts set tags = array(select distinct unnest(tags || $3::text[])) where id=$1 and tenant_id=$2`, cid, c.TID(), []string{str(a.Params["tag"])})
		return err
	case "set_contact_type":
		if cid == "" {
			return fmt.Errorf("no contact")
		}
		_, err := s.DB.Exec(ctx, `update contacts set type=$3 where id=$1 and tenant_id=$2`, cid, c.TID(), str(a.Params["type"]))
		return err
	case "notify_owner":
		var uid any
		if contact != nil {
			uid = contact["owner_id"]
		}
		return s.Notify(ctx, c.TID(), uid, Render(str(a.Params["title"]), vars), Render(str(a.Params["body"]), vars), "")
	case "add_points":
		if cid == "" {
			return fmt.Errorf("no contact")
		}
		return s.addPoints(ctx, c.TID(), cid, int(num(a.Params["points"])), "Automation", "")
	}
	return fmt.Errorf("unknown action %s", a.Type)
}

// Notify creates an in-app notification. A nil user notifies the business owners.
func (s *Server) Notify(ctx context.Context, tid string, uid any, title, body, link string) error {
	if uid == nil || uid == "" {
		_, err := s.DB.Exec(ctx, `insert into notifications(tenant_id,user_id,title,body,link) select $1, id, $2, $3, $4 from users where tenant_id=$1 and role in ('owner','admin') and active`, tid, title, body, link)
		return err
	}
	_, err := s.DB.Exec(ctx, `insert into notifications(tenant_id,user_id,title,body,link) values($1,$2,$3,$4,$5)`, tid, uid, title, body, link)
	return err
}

// SendToContact sends through the channel's adapter, records the outbox, the chat thread
// and the contact timeline. The caller has already checked the module flag where relevant.
func (s *Server) SendToContact(ctx context.Context, c *Ctx, contact map[string]any, channel, body, template string) (map[string]any, error) {
	if strings.TrimSpace(body) == "" {
		return nil, BadRequest("Message is empty")
	}
	to := str(contact["whatsapp"])
	switch channel {
	case "whatsapp":
		if to == "" {
			to = str(contact["phone"])
		}
	case "sms":
		to = str(contact["phone"])
	case "email":
		to = str(contact["email"])
	}
	cid := str(contact["id"])
	res, err := s.Ad.Channel(channel).Send(ctx, adapters.Message{Channel: channel, To: to, Body: body, Template: template, TenantID: c.TID(), ContactID: cid})
	status, errText := "sent", ""
	if err != nil {
		status, errText = "failed", err.Error()
	}
	var uid any
	if c.User != nil {
		uid = c.User.ID
	}
	s.DB.Exec(ctx, `insert into outbox(tenant_id,channel,recipient,contact_id,template,body,status,provider,provider_ref,error) values($1,$2,$3,$4,$5,$6,$7,$8,$9,nullif($10,''))`,
		c.TID(), channel, to, cid, template, body, status, coalesce(res.Provider, "none"), res.ProviderRef, errText)
	m, merr := s.qmap(ctx, `insert into messages(tenant_id,contact_id,channel,direction,body,template,status,user_id) values($1,$2,$3,'out',$4,$5,$6,$7) returning to_jsonb(messages.*)`,
		c.TID(), cid, channel, body, nullable(template), status, uid)
	if merr != nil {
		return nil, merr
	}
	s.DB.Exec(ctx, `insert into activities(tenant_id,contact_id,user_id,type,body,meta) values($1,$2,$3,$4,$5,$6::text::jsonb)`,
		c.TID(), cid, uid, channel, body, fmt.Sprintf(`{"status":%q}`, status))
	s.DB.Exec(ctx, `update contacts set last_contacted_at=now() where id=$1`, cid)
	if err != nil {
		return m, Err(502, "send_failed", err.Error())
	}
	return m, nil
}

func coalesce(a, b string) string {
	if a == "" {
		return b
	}
	return a
}

func nullable(s string) any {
	if s == "" {
		return nil
	}
	return s
}

func (s *Server) logActivity(ctx context.Context, c *Ctx, contactID, dealID any, typ, body string, meta map[string]any) {
	mb, _ := json.Marshal(meta)
	if meta == nil {
		mb = []byte("{}")
	}
	var uid any
	if c.User != nil {
		uid = c.User.ID
	}
	s.DB.Exec(ctx, `insert into activities(tenant_id,contact_id,deal_id,user_id,type,body,meta) values($1,$2,$3,$4,$5,$6,$7::text::jsonb)`, c.TID(), contactID, dealID, uid, typ, body, string(mb))
}

func validTrigger(t string) bool { return slices.Contains(AutomationTriggers, t) }

func sinceDays(t time.Time, now time.Time) float64 { return now.Sub(t).Hours() / 24 }
