package api

import (
	"context"
	"encoding/json"
	"time"

	"github.com/dukaandesk/api/internal/adapters"
)

// qmaps runs a query whose single column is jsonb and returns one map per row.
// Unlike qlist it works with update ... returning.
func (s *Server) qmaps(ctx context.Context, sql string, args ...any) ([]map[string]any, error) {
	rows, err := s.DB.Query(ctx, sql, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []map[string]any{}
	for rows.Next() {
		var b []byte
		if err := rows.Scan(&b); err != nil {
			return nil, err
		}
		m := map[string]any{}
		json.Unmarshal(b, &m)
		out = append(out, m)
	}
	return out, rows.Err()
}

// JobReport says what one pass of the background jobs did.
type JobReport struct {
	TaskReminders    int `json:"task_reminders"`
	DuesReminders    int `json:"dues_reminders"`
	RenewalReminders int `json:"renewal_reminders"`
	CampaignsSent    int `json:"campaigns_sent"`
	GreetingsSent    int `json:"greetings_sent"`
	Backups          int `json:"backups"`
	TrialsEnded      int `json:"trials_ended"`
}

// RunJobs runs every scheduled job once for every active business. It is safe
// to run often: each job remembers what it already did.
func (s *Server) RunJobs(ctx context.Context, now time.Time) JobReport {
	rep := JobReport{}
	// trials that ran out drop to the Starter plan
	if tag, err := s.DB.Exec(ctx, `update tenants set status='active', plan_code='starter' where status='trial' and trial_ends_at < $1`, now); err == nil {
		rep.TrialsEnded = int(tag.RowsAffected())
	}
	s.DB.Exec(ctx, `delete from webhook_replays where received_at < now() - interval '1 day'`)
	s.DB.Exec(ctx, `delete from password_resets where created_at < now() - interval '7 days'`)
	s.DB.Exec(ctx, `update mfa_resets set status='failed', code_hash=null where status='pending' and code_expires_at < now()`)
	rows, err := s.DB.Query(ctx, `select id from tenants where status<>'suspended'`)
	if err != nil {
		s.Log.Error("jobs: tenants", "err", err)
		return rep
	}
	var ids []string
	for rows.Next() {
		var id string
		rows.Scan(&id)
		ids = append(ids, id)
	}
	rows.Close()
	loc := ist()
	local := now.In(loc)
	for _, tid := range ids {
		c, err := s.systemCtx(ctx, tid)
		if err != nil {
			continue
		}
		if c.Flags["followups"] {
			rep.TaskReminders += s.taskReminders(ctx, c, now)
		}
		if c.Flags["payments"] && local.Hour() >= 10 {
			if n, err := s.remindDues(ctx, c, nil, true); err == nil {
				rep.DuesReminders += n
			}
		}
		if c.Flags["renewals"] && local.Hour() >= 10 {
			rep.RenewalReminders += s.remindRenewals(ctx, c)
		}
		if c.Flags["campaigns"] {
			rep.CampaignsSent += s.scheduledCampaigns(ctx, c, now)
			if local.Hour() >= 9 {
				rep.GreetingsSent += s.greetings(ctx, c, local)
			}
		}
		if c.Flags["data_safety"] && local.Hour() >= 2 {
			var done bool
			s.DB.QueryRow(ctx, `select exists(select 1 from backups where tenant_id=$1 and created_at >= $2)`, tid, time.Date(local.Year(), local.Month(), local.Day(), 0, 0, 0, 0, loc)).Scan(&done)
			if !done {
				if _, err := s.Backup(ctx, tid); err == nil {
					rep.Backups++
				} else {
					s.Log.Warn("jobs: backup", "tenant", tid, "err", err)
				}
			}
		}
	}
	return rep
}

// taskReminders tells the assignee about follow-ups due in the next 15 minutes
// (or overdue and never reminded), on the app and on WhatsApp if the task asks.
func (s *Server) taskReminders(ctx context.Context, c *Ctx, now time.Time) int {
	rows, err := s.DB.Query(ctx, `update tasks set reminded_at=$2 where tenant_id=$1 and status='open' and deleted_at is null and reminded_at is null and due_at <= $2 + interval '15 minutes'
		returning id, title, coalesce(assignee_id, owner_id), remind_via, contact_id`, c.TID(), now)
	if err != nil {
		return 0
	}
	type t struct {
		id, title string
		uid       *string
		via       []string
		contact   *string
	}
	var list []t
	for rows.Next() {
		var x t
		rows.Scan(&x.id, &x.title, &x.uid, &x.via, &x.contact)
		list = append(list, x)
	}
	rows.Close()
	for _, x := range list {
		var uid any
		if x.uid != nil {
			uid = *x.uid
		}
		s.Notify(ctx, c.TID(), uid, "Follow-up due: "+x.title, "", "/tasks/"+x.id)
		for _, v := range x.via {
			if v == "whatsapp" && x.uid != nil && c.Flags["whatsapp"] {
				var phone *string
				s.DB.QueryRow(ctx, `select phone from users where id=$1`, *x.uid).Scan(&phone)
				if phone != nil && *phone != "" {
					res, err := s.Ad.WhatsApp.Send(ctx, adapters.Message{Channel: "whatsapp", To: *phone, Body: "Reminder: " + x.title, Template: "task_reminder", TenantID: c.TID()})
					status := "sent"
					if err != nil {
						status = "failed"
					}
					s.DB.Exec(ctx, `insert into outbox(tenant_id,channel,recipient,template,body,status,provider,provider_ref) values($1,'whatsapp',$2,'task_reminder',$3,$4,$5,$6)`,
						c.TID(), *phone, "Reminder: "+x.title, status, coalesce(res.Provider, "none"), res.ProviderRef)
				}
			}
		}
	}
	return len(list)
}

func (s *Server) scheduledCampaigns(ctx context.Context, c *Ctx, now time.Time) int {
	list, err := s.qmaps(ctx, `update campaigns set status='sent', sent_at=$2 where tenant_id=$1 and status='scheduled' and deleted_at is null and scheduled_at <= $2 returning to_jsonb(campaigns.*)`, c.TID(), now)
	if err != nil {
		return 0
	}
	for _, camp := range list {
		aud, _ := camp["audience"].(map[string]any)
		res, err := s.sendToAudience(ctx, c, str(camp["channel"]), str(camp["body"]), aud, "campaign:"+str(camp["name"]))
		if err == nil {
			s.DB.Exec(ctx, `update campaigns set stats=$2::text::jsonb where id=$1`, camp["id"], jsonStr(res))
		}
	}
	return len(list)
}

// greetings sends active birthday and anniversary campaigns to today's contacts, once a day.
func (s *Server) greetings(ctx context.Context, c *Ctx, local time.Time) int {
	today := local.Format("2006-01-02")
	camps, err := s.qmaps(ctx, `select to_jsonb(campaigns.*) from campaigns where tenant_id=$1 and status='active' and kind in ('birthday','anniversary') and deleted_at is null and coalesce(stats->>'last_day','') <> $2`, c.TID(), today)
	if err != nil {
		return 0
	}
	sent := 0
	for _, camp := range camps {
		col := "birthday"
		if str(camp["kind"]) == "anniversary" {
			col = "anniversary"
		}
		contacts, _ := s.qmaps(ctx, `select to_jsonb(contacts.*) from contacts where tenant_id=$1 and deleted_at is null and `+col+` is not null and extract(month from `+col+`)=$2 and extract(day from `+col+`)=$3`,
			c.TID(), int(local.Month()), local.Day())
		for _, ct := range contacts {
			body := Render(str(camp["body"]), map[string]any{"name": ct["name"], "business": c.Tenant.Name})
			if _, err := s.SendToContact(ctx, c, ct, str(camp["channel"]), body, "campaign:"+str(camp["name"])); err == nil {
				sent++
			}
		}
		s.DB.Exec(ctx, `update campaigns set stats = stats || jsonb_build_object('last_day', $2::text, 'last_count', $3::int) where id=$1`, camp["id"], today, len(contacts))
	}
	return sent
}

// StartJobs runs the jobs every minute until ctx ends.
func (s *Server) StartJobs(ctx context.Context, every time.Duration) {
	go func() {
		t := time.NewTicker(every)
		defer t.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case now := <-t.C:
				rep := s.RunJobs(ctx, now)
				if rep != (JobReport{}) {
					s.Log.Info("jobs", "report", rep)
				}
			}
		}
	}()
}
