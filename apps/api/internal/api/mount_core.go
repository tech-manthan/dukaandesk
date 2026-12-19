package api

import (
	"context"
	"encoding/csv"
	"encoding/json"
	"fmt"
	"net/http"
	"strings"
	"time"

	"github.com/go-chi/chi/v5"

	"github.com/dukaandesk/api/internal/adapters"
	"github.com/dukaandesk/api/internal/auth"
	"github.com/dukaandesk/api/internal/gst"
)

var contactsRes = &Resource{
	Name: "contacts", Table: "contacts", Feature: "contacts", OwnerScoped: true, BranchCol: true, Event: "contact",
	Search:  []string{"name", "phone", "email", "company", "city"},
	Filters: []string{"type", "source", "tags", "owner_id", "city"},
	Order:   "t.updated_at desc",
	Cols: []Col{
		{Name: "type", Kind: "text", Enum: []string{"lead", "customer", "supplier"}}, {Name: "name", Kind: "text", Required: true},
		{Name: "company", Kind: "text"}, {Name: "phone", Kind: "text"}, {Name: "email", Kind: "text"}, {Name: "whatsapp", Kind: "text"},
		{Name: "gstin", Kind: "text"}, {Name: "state_code", Kind: "text"}, {Name: "address", Kind: "text"}, {Name: "city", Kind: "text"},
		{Name: "pincode", Kind: "text"}, {Name: "tags", Kind: "textarr"}, {Name: "source", Kind: "text"}, {Name: "birthday", Kind: "date"},
		{Name: "anniversary", Kind: "date"}, {Name: "budget_paise", Kind: "bigint"}, {Name: "custom", Kind: "json"}, {Name: "notes", Kind: "text"},
		{Name: "owner_id", Kind: "uuid"}, {Name: "branch_id", Kind: "uuid"}, {Name: "referred_by", Kind: "uuid"}, {Name: "updated_at", Kind: "ts", ReadOnly: true},
	},
}

func init() {
	contactsRes.BeforeSave = func(ctx context.Context, c *Ctx, row map[string]any, create bool) error {
		if p, ok := row["phone"].(string); ok && p != "" {
			row["phone"] = adapters.NormalizePhone(p)
		}
		if p, ok := row["whatsapp"].(string); ok && p != "" {
			row["whatsapp"] = adapters.NormalizePhone(p)
		}
		if g, ok := row["gstin"].(string); ok && g != "" {
			g = strings.ToUpper(strings.TrimSpace(g))
			if !gst.ValidGSTIN(g) {
				return BadRequest("Customer GSTIN doesn't look right")
			}
			row["gstin"] = g
			row["state_code"] = gst.StateFromGSTIN(g)
		}
		return nil
	}
}

var pipelinesRes = &Resource{
	Name: "pipelines", Table: "pipelines", Feature: "pipeline", Order: "t.is_default desc, t.created_at",
	Cols: []Col{{Name: "name", Kind: "text", Required: true}, {Name: "stages", Kind: "json", Required: true}, {Name: "is_default", Kind: "bool"}},
}

var dealsRes = &Resource{
	Name: "deals", Table: "deals", Feature: "pipeline", OwnerScoped: true, BranchCol: true, Event: "deal",
	Search: []string{"title", "source"}, Filters: []string{"stage", "status", "contact_id", "pipeline_id", "owner_id", "source"},
	Order: "t.updated_at desc",
	Cols: []Col{
		{Name: "contact_id", Kind: "uuid", Required: true}, {Name: "pipeline_id", Kind: "uuid"}, {Name: "title", Kind: "text", Required: true},
		{Name: "stage", Kind: "text"}, {Name: "value_paise", Kind: "bigint"}, {Name: "source", Kind: "text"}, {Name: "expected_close", Kind: "date"},
		{Name: "next_followup_at", Kind: "ts"}, {Name: "custom", Kind: "json"}, {Name: "owner_id", Kind: "uuid"}, {Name: "branch_id", Kind: "uuid"},
		{Name: "updated_at", Kind: "ts", ReadOnly: true},
	},
}

var tasksRes = &Resource{
	Name: "tasks", Table: "tasks", Feature: "followups", OwnerScoped: true, Event: "task",
	Search: []string{"title", "notes"}, Filters: []string{"status", "contact_id", "deal_id", "assignee_id"},
	Order: "t.due_at asc",
	Cols: []Col{
		{Name: "title", Kind: "text", Required: true}, {Name: "notes", Kind: "text"}, {Name: "due_at", Kind: "ts", Required: true},
		{Name: "contact_id", Kind: "uuid"}, {Name: "deal_id", Kind: "uuid"}, {Name: "assignee_id", Kind: "uuid"}, {Name: "owner_id", Kind: "uuid"},
		{Name: "remind_via", Kind: "textarr"}, {Name: "status", Kind: "text", Enum: []string{"open", "done", "cancelled"}},
		{Name: "updated_at", Kind: "ts", ReadOnly: true},
	},
}

var branchesRes = &Resource{
	Name: "branches", Table: "branches", Feature: "multi_branch", Order: "t.name",
	Cols: []Col{{Name: "name", Kind: "text", Required: true}, {Name: "address", Kind: "text"}, {Name: "gstin", Kind: "text"}, {Name: "state_code", Kind: "text"}},
}

var templatesRes = &Resource{
	Name: "message-templates", Table: "message_templates", Feature: "contacts", Order: "t.name",
	Cols: []Col{{Name: "name", Kind: "text", Required: true}, {Name: "body", Kind: "text", Required: true},
		{Name: "channel", Kind: "text", Enum: []string{"whatsapp", "sms", "email"}}, {Name: "language", Kind: "text"}},
}

func (s *Server) defaultPipeline(ctx context.Context, tid string) (string, []Stage, error) {
	var id string
	var sb []byte
	err := s.DB.QueryRow(ctx, `select id, stages from pipelines where tenant_id=$1 and deleted_at is null order by is_default desc, created_at limit 1`, tid).Scan(&id, &sb)
	var st []Stage
	json.Unmarshal(sb, &st)
	return id, st, err
}

func (s *Server) pipelineStages(ctx context.Context, tid, pid string) ([]Stage, error) {
	var sb []byte
	if err := s.DB.QueryRow(ctx, `select stages from pipelines where id=$1 and tenant_id=$2`, pid, tid).Scan(&sb); err != nil {
		return nil, err
	}
	var st []Stage
	json.Unmarshal(sb, &st)
	return st, nil
}

func (s *Server) mountCore(rt *router) {
	// 1. Contacts
	rt.mountResource(contactsRes)
	rt.handle("POST", "/contacts/import", "contacts", "Import contacts from CSV (Excel 'Save as CSV') or a phone vCard export", func(w http.ResponseWriter, r *http.Request) (any, error) {
		var in struct {
			Format string           `json:"format"` // csv | vcf | rows
			Data   string           `json:"data"`
			Rows   []map[string]any `json:"rows"`
			Tags   []string         `json:"tags"`
			Type   string           `json:"type"`
		}
		if err := readJSON(r, &in); err != nil {
			return nil, err
		}
		rows := in.Rows
		var err error
		switch in.Format {
		case "csv":
			rows, err = parseCSVContacts(in.Data)
		case "vcf":
			rows = parseVCF(in.Data)
		}
		if err != nil {
			return nil, err
		}
		return s.importContacts(r.Context(), C(r), rows, in.Tags, in.Type)
	}, body(map[string]any{"format": "csv", "data": "name,phone,email\nRamesh,9876543210,"}))
	rt.handle("GET", "/contacts/{id}/timeline", "contacts", "Everything that happened with a contact, newest first", func(w http.ResponseWriter, r *http.Request) (any, error) {
		c := C(r)
		if _, err := s.getResource(r.Context(), c, contactsRes, chi.URLParam(r, "id")); err != nil {
			return nil, err
		}
		return s.qlist(r.Context(), `select a.*, u.name as user_name from activities a left join users u on u.id=a.user_id where a.tenant_id=$1 and a.contact_id=$2 order by a.created_at desc limit 200`, c.TID(), chi.URLParam(r, "id"))
	})
	rt.handle("POST", "/contacts/{id}/notes", "contacts", "Add a note to a contact", func(w http.ResponseWriter, r *http.Request) (any, error) {
		c := C(r)
		id := chi.URLParam(r, "id")
		if _, err := s.getResource(r.Context(), c, contactsRes, id); err != nil {
			return nil, err
		}
		var in struct{ Body string }
		if err := readJSON(r, &in); err != nil {
			return nil, err
		}
		if strings.TrimSpace(in.Body) == "" {
			return nil, BadRequest("Note is empty")
		}
		s.logActivity(r.Context(), c, id, nil, "note", in.Body, nil)
		s.rescoreContact(r.Context(), c, id)
		return map[string]bool{"ok": true}, nil
	})
	rt.handle("POST", "/contacts/{id}/convert", "contacts", "Turn a lead into a customer", func(w http.ResponseWriter, r *http.Request) (any, error) {
		c := C(r)
		id := chi.URLParam(r, "id")
		out, err := s.saveResource(r.Context(), c, contactsRes, id, map[string]any{"type": "customer"})
		if err == nil {
			s.logActivity(r.Context(), c, id, nil, "system", "Became a customer", nil)
		}
		return out, err
	})
	rt.handle("GET", "/contacts/duplicates", "contacts", "Contacts that share a phone number", func(w http.ResponseWriter, r *http.Request) (any, error) {
		return s.qlist(r.Context(), `select phone, count(*) as count, jsonb_agg(jsonb_build_object('id',id,'name',name)) as contacts from contacts where tenant_id=$1 and deleted_at is null and phone is not null group by phone having count(*)>1`, C(r).TID())
	})
	rt.mountResource(templatesRes)

	// 2. Pipeline
	rt.mountResource(pipelinesRes)
	dealsRes.BeforeSave = func(ctx context.Context, c *Ctx, row map[string]any, create bool) error {
		if !create {
			delete(row, "stage") // stage changes go through /deals/{id}/move so history and events are kept
			return nil
		}
		if _, err := s.getResource(ctx, c, contactsRes, str(row["contact_id"])); err != nil {
			return BadRequest("Contact not found")
		}
		pid := str(row["pipeline_id"])
		var stages []Stage
		var err error
		if pid == "" {
			pid, stages, err = s.defaultPipeline(ctx, c.TID())
			row["pipeline_id"] = pid
		} else {
			stages, err = s.pipelineStages(ctx, c.TID(), pid)
		}
		if err != nil || len(stages) == 0 {
			return BadRequest("Set up a pipeline first")
		}
		st := str(row["stage"])
		ok := false
		for _, x := range stages {
			if x.Key == st {
				ok = true
			}
		}
		if !ok {
			row["stage"] = stages[0].Key
		}
		if str(row["source"]) == "" {
			var src *string
			s.DB.QueryRow(ctx, `select source from contacts where id::text=$1`, str(row["contact_id"])).Scan(&src)
			if src != nil {
				row["source"] = *src
			}
		}
		return nil
	}
	dealsRes.AfterSave = func(ctx context.Context, c *Ctx, d map[string]any, create bool) {
		if create {
			var status string
			if s.DB.QueryRow(ctx, `update deals set status=case when stage in (select x->>'key' from pipelines p, jsonb_array_elements(p.stages) x where p.id=deals.pipeline_id and x->>'kind'='won') then 'won'
				when stage in (select x->>'key' from pipelines p, jsonb_array_elements(p.stages) x where p.id=deals.pipeline_id and x->>'kind'='lost') then 'lost' else status end,
				closed_at=case when status='open' then closed_at else coalesce(closed_at, now()) end where id::text=$1 returning status`, str(d["id"])).Scan(&status) == nil {
				d["status"] = status
			}
			s.logActivity(ctx, c, d["contact_id"], d["id"], "deal", "New deal: "+str(d["title"]), nil)
		}
	}
	rt.mountResource(dealsRes)
	rt.handle("GET", "/pipeline/board", "pipeline", "Deals grouped by stage for the drag-and-drop board", func(w http.ResponseWriter, r *http.Request) (any, error) {
		c := C(r)
		pid := r.URL.Query().Get("pipeline_id")
		var stages []Stage
		var err error
		if pid == "" {
			pid, stages, err = s.defaultPipeline(r.Context(), c.TID())
		} else {
			stages, err = s.pipelineStages(r.Context(), c.TID(), pid)
		}
		if err != nil {
			return nil, err
		}
		args := []any{}
		where := s.scope(c, dealsRes, "t", &args)
		args = append(args, pid)
		deals, err := s.qlist(r.Context(), fmt.Sprintf(`select t.*, ct.name as contact_name, ct.phone as contact_phone, ct.score as contact_score, u.name as owner_name
			from deals t join contacts ct on ct.id=t.contact_id left join users u on u.id=t.owner_id
			where %s and t.pipeline_id=$%d order by t.updated_at desc limit 1000`, where, len(args)), args...)
		if err != nil {
			return nil, err
		}
		return map[string]any{"pipeline_id": pid, "stages": stages, "deals": deals}, nil
	})
	rt.handle("POST", "/deals/{id}/move", "pipeline", "Move a deal to another stage (won and lost stages close it)", func(w http.ResponseWriter, r *http.Request) (any, error) {
		var in struct {
			Stage      string `json:"stage"`
			LostReason string `json:"lost_reason"`
		}
		if err := readJSON(r, &in); err != nil {
			return nil, err
		}
		out, err := s.moveDeal(r.Context(), C(r), chi.URLParam(r, "id"), in.Stage, in.LostReason)
		if err != nil {
			return nil, err
		}
		return withStatus(200, out), nil
	}, body(map[string]string{"stage": "won"}))

	// 3. Follow-ups
	rt.mountResource(tasksRes)
	rt.handle("GET", "/tasks/today", "followups", "Overdue and today's follow-ups for you", func(w http.ResponseWriter, r *http.Request) (any, error) {
		c := C(r)
		return s.qlist(r.Context(), `select t.*, ct.name as contact_name, ct.phone as contact_phone from tasks t left join contacts ct on ct.id=t.contact_id
			where t.tenant_id=$1 and t.deleted_at is null and t.status='open' and (t.assignee_id=$2 or (t.assignee_id is null and t.owner_id=$2))
			and t.due_at < date_trunc('day', now() at time zone 'Asia/Kolkata') at time zone 'Asia/Kolkata' + interval '1 day' order by t.due_at`, c.TID(), c.UID())
	})
	rt.handle("POST", "/tasks/{id}/done", "followups", "Mark a follow-up done", func(w http.ResponseWriter, r *http.Request) (any, error) {
		c := C(r)
		out, err := s.saveResource(r.Context(), c, tasksRes, chi.URLParam(r, "id"), map[string]any{"status": "done"})
		if err != nil {
			return nil, err
		}
		s.DB.Exec(r.Context(), `update tasks set completed_at=now() where id=$1`, out["id"])
		if out["contact_id"] != nil {
			s.logActivity(r.Context(), c, out["contact_id"], out["deal_id"], "task", "Done: "+str(out["title"]), nil)
		}
		s.Emit(r.Context(), c, "task.completed", out)
		return withStatus(200, out), nil
	})

	// 8. Staff and roles
	rt.handle("GET", "/staff", "", "Team members (everyone can see names; staff module adds roles and targets)", func(w http.ResponseWriter, r *http.Request) (any, error) {
		return s.qlist(r.Context(), `select id, name, email, phone, role, branch_id, target_paise, permissions, language, active, last_login_at, totp_enabled as mfa_enabled from users where tenant_id=$1 order by created_at`, C(r).TID())
	})
	rt.handle("POST", "/staff", "staff", "Add a team member", func(w http.ResponseWriter, r *http.Request) (any, error) {
		var in struct {
			Name        string          `json:"name"`
			Email       string          `json:"email"`
			Phone       string          `json:"phone"`
			Password    string          `json:"password"`
			Role        string          `json:"role"`
			BranchID    *string         `json:"branch_id"`
			TargetPaise int64           `json:"target_paise"`
			Permissions map[string]bool `json:"permissions"`
		}
		if err := readJSON(r, &in); err != nil {
			return nil, err
		}
		c := C(r)
		if !auth.ValidRole(in.Role) || in.Role == "owner" {
			return nil, BadRequest("Role must be admin, manager, sales or staff")
		}
		if in.Role == "admin" && c.User.Role != "owner" {
			return nil, Forbidden("Only the owner can add an admin")
		}
		if msg := weakPassword(in.Password); msg != "" {
			return nil, BadRequest(msg)
		}
		if err := s.checkBranch(r.Context(), c, in.BranchID); err != nil {
			return nil, err
		}
		if err := checkPermissions(in.Permissions); err != nil {
			return nil, err
		}
		var plan struct{ max, count int }
		s.DB.QueryRow(r.Context(), `select p.max_users, (select count(*) from users where tenant_id=$1 and active) from tenants t join plans p on p.code=t.plan_code where t.id=$1`, c.TID()).Scan(&plan.max, &plan.count)
		if plan.count >= plan.max {
			return nil, Err(402, "upgrade_needed", fmt.Sprintf("Your plan allows %d users", plan.max))
		}
		h, _ := auth.HashPassword(in.Password)
		perms, _ := json.Marshal(in.Permissions)
		if in.Permissions == nil {
			perms = []byte("{}")
		}
		out, err := s.qjson(r.Context(), `insert into users(tenant_id,name,email,phone,password_hash,role,branch_id,target_paise,permissions) values($1,$2,lower($3),nullif($4,''),$5,$6,$7,$8,$9::text::jsonb) returning to_jsonb(users.*) - 'password_hash' - 'failed_logins' - 'locked_until' - 'token_version' - 'totp_secret' - 'recovery_codes' - 'totp_last_step'`,
			c.TID(), in.Name, in.Email, in.Phone, h, in.Role, in.BranchID, in.TargetPaise, string(perms))
		if err == nil {
			s.Audit(r.Context(), c, "staff.added", "user", in.Email, map[string]any{"role": in.Role})
		}
		return out, err
	}, needs(auth.ActStaff))
	rt.handle("PATCH", "/staff/{id}", "staff", "Change a team member's role, branch, target, permissions or switch them off", func(w http.ResponseWriter, r *http.Request) (any, error) {
		var in struct {
			Name        *string         `json:"name"`
			Role        *string         `json:"role"`
			BranchID    *string         `json:"branch_id"`
			TargetPaise *int64          `json:"target_paise"`
			Active      *bool           `json:"active"`
			Permissions json.RawMessage `json:"permissions"`
		}
		if err := readJSON(r, &in); err != nil {
			return nil, err
		}
		c := C(r)
		id := chi.URLParam(r, "id")
		var role string
		if err := s.DB.QueryRow(r.Context(), `select role from users where id=$1 and tenant_id=$2`, id, c.TID()).Scan(&role); err != nil {
			return nil, err
		}
		if role == "owner" && (in.Role != nil || (in.Active != nil && !*in.Active)) {
			return nil, Forbidden("The owner's role can't be changed here")
		}
		if in.Role != nil && (!auth.ValidRole(*in.Role) || *in.Role == "owner") {
			return nil, BadRequest("Bad role")
		}
		perms := "null"
		if len(in.Permissions) > 0 && string(in.Permissions) != "null" {
			var pm map[string]bool
			if err := json.Unmarshal(in.Permissions, &pm); err != nil {
				return nil, BadRequest("permissions must be {action: true/false}")
			}
			if err := checkPermissions(pm); err != nil {
				return nil, err
			}
			perms = string(in.Permissions)
		}
		if err := s.checkBranch(r.Context(), c, in.BranchID); err != nil {
			return nil, err
		}
		if id == c.UID() && (in.Role != nil || len(in.Permissions) > 0 || in.Active != nil) {
			return nil, Forbidden("You can't change your own role, permissions or access")
		}
		if role == "admin" && c.User.Role != "owner" && (in.Role != nil || in.Active != nil || len(in.Permissions) > 0) {
			return nil, Forbidden("Only the owner can change an admin")
		}
		if in.Role != nil && *in.Role == "admin" && c.User.Role != "owner" {
			return nil, Forbidden("Only the owner can make someone an admin")
		}
		out, err := s.qjson(r.Context(), `update users set name=coalesce($3,name), role=coalesce($4,role), branch_id=coalesce($5::text::uuid,branch_id),
			target_paise=coalesce($6,target_paise), active=coalesce($7,active), permissions=coalesce($8::text::jsonb, permissions)
			where id=$1 and tenant_id=$2 returning to_jsonb(users.*) - 'password_hash' - 'failed_logins' - 'locked_until' - 'token_version' - 'totp_secret' - 'recovery_codes' - 'totp_last_step'`, id, c.TID(), in.Name, in.Role, in.BranchID, in.TargetPaise, in.Active, perms)
		if err == nil {
			s.Audit(r.Context(), c, "staff.updated", "user", id, nil)
		}
		return out, err
	}, needs(auth.ActStaff))
	rt.handle("GET", "/staff/performance", "staff", "Each person's leads, won deals, sales and target this month", func(w http.ResponseWriter, r *http.Request) (any, error) {
		return s.qlist(r.Context(), `select u.id, u.name, u.role, u.target_paise,
			(select count(*) from contacts c where c.owner_id=u.id and c.deleted_at is null and c.created_at >= date_trunc('month', now())) as new_leads,
			(select count(*) from deals d where d.owner_id=u.id and d.status='won' and d.closed_at >= date_trunc('month', now())) as won_deals,
			(select coalesce(sum(value_paise),0) from deals d where d.owner_id=u.id and d.status='won' and d.closed_at >= date_trunc('month', now())) as won_value_paise,
			(select count(*) from tasks t where t.assignee_id=u.id and t.status='open' and t.due_at < now()) as overdue_tasks
			from users u where u.tenant_id=$1 and u.active order by won_value_paise desc`, C(r).TID())
	}, needs(auth.ActReports))

	// 28. Multi-branch
	rt.mountResource(branchesRes)

	// 26. Industry templates
	rt.handle("GET", "/templates/industries", "", "Industry templates you can apply", func(w http.ResponseWriter, r *http.Request) (any, error) {
		return Industries, nil
	})
	rt.handle("POST", "/templates/apply", "industry_templates", "Apply an industry template: pipeline stages, custom fields, message templates, services", func(w http.ResponseWriter, r *http.Request) (any, error) {
		var in struct{ Industry string }
		if err := readJSON(r, &in); err != nil {
			return nil, err
		}
		c := C(r)
		if err := s.applyIndustry(r.Context(), c.TID(), in.Industry, false); err != nil {
			return nil, err
		}
		s.Audit(r.Context(), c, "template.applied", "tenant", c.TID(), map[string]any{"industry": in.Industry})
		return map[string]any{"ok": true, "industry": industryByKey(in.Industry)}, nil
	}, needs(auth.ActSettings))

	// 13. Languages and offline sync
	rt.handle("GET", "/i18n/{lang}", "", "Interface strings for a language (en, hi, mr, gu, ta, te, bn)", func(w http.ResponseWriter, r *http.Request) (any, error) {
		lang := chi.URLParam(r, "lang")
		if !C(r).Flags["languages_offline"] && lang != "en" {
			return nil, &HTTPError{Status: 403, Code: "feature_off", Feature: "languages_offline", Message: "Languages are not switched on for this business"}
		}
		return Strings(lang), nil
	})
	rt.handle("POST", "/sync", "languages_offline", "Apply queued offline changes from the mobile app (each op has a unique op_id, safe to resend)", func(w http.ResponseWriter, r *http.Request) (any, error) {
		var in struct {
			Ops []SyncOp `json:"ops"`
		}
		if err := readJSON(r, &in); err != nil {
			return nil, err
		}
		if len(in.Ops) > maxSyncOps {
			return nil, BadRequest(fmt.Sprintf("Send at most %d changes at a time", maxSyncOps))
		}
		return withStatus(200, s.applySync(r.Context(), C(r), in.Ops)), nil
	}, body(map[string]any{"ops": []SyncOp{{OpID: "uuid", Entity: "contacts", Action: "create", Data: map[string]any{"name": "Ravi"}}}}))
	rt.handle("GET", "/sync/pull", "languages_offline", "Changes since a time, for the offline copy on the phone", func(w http.ResponseWriter, r *http.Request) (any, error) {
		since := r.URL.Query().Get("since")
		if since == "" {
			since = "1970-01-01T00:00:00Z"
		}
		ts, err := time.Parse(time.RFC3339, since)
		if err != nil {
			return nil, BadRequest("since must be an RFC 3339 time")
		}
		c := C(r)
		out := map[string]any{"server_time": s.Now().UTC().Format(time.RFC3339)}
		for _, res := range syncResources {
			if res.Feature != "" && !c.Flags[res.Feature] {
				continue
			}
			args := []any{}
			where := strings.Replace(s.scope(c, res, "t", &args), "t.deleted_at is null", "true", 1)
			args = append(args, ts)
			ch := fmt.Sprintf("coalesce(t.%s, t.created_at)", map[bool]string{true: "updated_at", false: "created_at"}[res.has("updated_at")])
			items, err := s.qlist(r.Context(), fmt.Sprintf(`select t.* from %s t where %s and (%s > $%d or t.deleted_at > $%d) limit 2000`, res.Table, where, ch, len(args), len(args)), args...)
			if err != nil {
				return nil, err
			}
			out[res.Name] = items
		}
		return out, nil
	})
}

var syncResources = []*Resource{contactsRes, dealsRes, tasksRes}

func init() {
	syncResources = append(syncResources, visitsRes, callsRes, khataRes, productsRes)
}

type SyncOp struct {
	OpID   string         `json:"op_id"`
	Entity string         `json:"entity"` // contacts, deals, tasks, visits, calls, khata, notes
	Action string         `json:"action"` // create, update, delete
	ID     string         `json:"id,omitempty"`
	Data   map[string]any `json:"data"`
}

// applySync applies offline ops in order. An op already applied returns its first result,
// so the phone can resend safely after a bad connection.
func (s *Server) applySync(ctx context.Context, c *Ctx, ops []SyncOp) map[string]any {
	results := []map[string]any{}
	if len(ops) > maxSyncOps {
		return map[string]any{"error": "too_many", "message": fmt.Sprintf("Send at most %d changes at a time", maxSyncOps)}
	}
	for _, op := range ops {
		if op.OpID == "" {
			results = append(results, map[string]any{"op_id": "", "ok": false, "error": "op_id missing"})
			continue
		}
		var prev []byte
		if err := s.DB.QueryRow(ctx, `select result from sync_ops where tenant_id=$1 and op_id=$2`, c.TID(), op.OpID).Scan(&prev); err == nil {
			m := map[string]any{}
			json.Unmarshal(prev, &m)
			m["duplicate"] = true
			results = append(results, m)
			continue
		}
		res := map[string]any{"op_id": op.OpID}
		out, err := s.applyOp(ctx, c, op)
		if err != nil {
			res["ok"] = false
			res["error"] = publicError(err)
		} else {
			res["ok"] = true
			res["record"] = out
		}
		rb, _ := json.Marshal(res)
		if res["ok"] != true {
			// Failed ops are not remembered, so the client can fix the data and resend the same op_id.
			results = append(results, res)
			continue
		}
		s.DB.Exec(ctx, `insert into sync_ops(op_id,tenant_id,user_id,result) values($1,$2,$3,$4::text::jsonb) on conflict do nothing`, op.OpID, c.TID(), c.UID(), string(rb))
		results = append(results, res)
	}
	return map[string]any{"results": results, "server_time": s.Now().UTC().Format(time.RFC3339)}
}

func (s *Server) applyOp(ctx context.Context, c *Ctx, op SyncOp) (map[string]any, error) {
	if op.Entity == "notes" {
		cid := str(op.Data["contact_id"])
		if _, err := s.getResource(ctx, c, contactsRes, cid); err != nil {
			return nil, err
		}
		s.logActivity(ctx, c, cid, nil, "note", str(op.Data["body"]), map[string]any{"offline": true})
		return map[string]any{"contact_id": cid}, nil
	}
	var res *Resource
	for _, r := range syncResources {
		if r.Name == op.Entity {
			res = r
		}
	}
	if res == nil {
		return nil, BadRequest("unknown entity " + op.Entity)
	}
	if res.Feature != "" && !c.Flags[res.Feature] {
		return nil, Forbidden(res.Feature + " is off")
	}
	if op.Data == nil {
		op.Data = map[string]any{}
	}
	stripInternal(op.Data)
	switch op.Action {
	case "create":
		// A client-made id lets the phone link records created offline (e.g. a task for a new contact).
		if op.ID != "" && op.Data["id"] == nil {
			op.Data["id"] = op.ID
		}
		out, err := s.saveResource(ctx, c, res, "", op.Data)
		if err == nil && res == khataRes {
			s.afterKhata(ctx, c, out)
		}
		return out, err
	case "update":
		return s.saveResource(ctx, c, res, op.ID, op.Data)
	case "delete":
		if !c.Can(auth.ActDelete) && res != tasksRes {
			return nil, Forbidden("Your role can't delete")
		}
		return map[string]any{"id": op.ID}, s.deleteResource(ctx, c, res, op.ID)
	}
	return nil, BadRequest("unknown action " + op.Action)
}

func (s *Server) moveDeal(ctx context.Context, c *Ctx, id, stage, lostReason string) (map[string]any, error) {
	deal, err := s.getResource(ctx, c, dealsRes, id)
	if err != nil {
		return nil, err
	}
	stages, err := s.pipelineStages(ctx, c.TID(), str(deal["pipeline_id"]))
	if err != nil {
		return nil, err
	}
	var target *Stage
	for i := range stages {
		if stages[i].Key == stage {
			target = &stages[i]
		}
	}
	if target == nil {
		return nil, BadRequest("No such stage in this pipeline")
	}
	status := "open"
	switch target.Kind {
	case "won":
		status = "won"
	case "lost":
		status = "lost"
	}
	out, err := s.qmap(ctx, `update deals set stage=$3, status=$4, lost_reason=nullif($5,''), closed_at = case when $4='open' then null else now() end, updated_at=now()
		where id=$1 and tenant_id=$2 returning to_jsonb(deals.*)`, id, c.TID(), stage, status, lostReason)
	if err != nil {
		return nil, err
	}
	s.logActivity(ctx, c, deal["contact_id"], id, "stage", fmt.Sprintf("%s moved from %s to %s", str(deal["title"]), str(deal["stage"]), target.Name), map[string]any{"from": deal["stage"], "to": stage})
	out["previous_stage"] = deal["stage"]
	s.Emit(ctx, c, "deal.stage_changed", out)
	if status == "won" {
		s.DB.Exec(ctx, `update contacts set type='customer' where id=$1 and type='lead'`, deal["contact_id"])
		s.Emit(ctx, c, "deal.won", out)
	} else if status == "lost" {
		s.Emit(ctx, c, "deal.lost", out)
	}
	s.rescoreContact(ctx, c, str(deal["contact_id"]))
	return out, nil
}

func (s *Server) importContacts(ctx context.Context, c *Ctx, rows []map[string]any, tags []string, typ string) (map[string]any, error) {
	created, skipped := 0, 0
	errs := []string{}
	for i, row := range rows {
		name := strings.TrimSpace(str(row["name"]))
		if name == "" {
			skipped++
			continue
		}
		in := map[string]any{}
		for k, v := range row {
			if contactsRes.has(k) && v != nil && v != "" {
				in[k] = v
			}
		}
		if p := str(in["phone"]); p != "" {
			var exists bool
			s.DB.QueryRow(ctx, `select exists(select 1 from contacts where tenant_id=$1 and phone=$2 and deleted_at is null)`, c.TID(), adapters.NormalizePhone(p)).Scan(&exists)
			if exists {
				skipped++
				continue
			}
		}
		if len(tags) > 0 {
			t := []any{}
			for _, x := range tags {
				t = append(t, x)
			}
			in["tags"] = t
		}
		if typ != "" {
			in["type"] = typ
		}
		if in["source"] == nil {
			in["source"] = "import"
		}
		if _, err := s.saveResource(ctx, c, contactsRes, "", in); err != nil {
			errs = append(errs, fmt.Sprintf("row %d: %v", i+1, err))
			continue
		}
		created++
	}
	return map[string]any{"created": created, "skipped_duplicates_or_blank": skipped, "errors": errs}, nil
}

func parseCSVContacts(data string) ([]map[string]any, error) {
	rd := csv.NewReader(strings.NewReader(strings.TrimPrefix(data, "\ufeff")))
	rd.FieldsPerRecord = -1
	recs, err := rd.ReadAll()
	if err != nil {
		return nil, BadRequest("CSV could not be read: " + err.Error())
	}
	if len(recs) < 1 {
		return nil, nil
	}
	alias := map[string]string{"mobile": "phone", "phone number": "phone", "contact": "phone", "mobile number": "phone", "full name": "name", "customer name": "name",
		"e-mail": "email", "email address": "email", "firm": "company", "company name": "company", "gst": "gstin", "gst number": "gstin", "remarks": "notes", "pin": "pincode", "pin code": "pincode"}
	head := []string{}
	for _, h := range recs[0] {
		k := strings.ToLower(strings.TrimSpace(h))
		if a, ok := alias[k]; ok {
			k = a
		}
		head = append(head, k)
	}
	out := []map[string]any{}
	for _, rec := range recs[1:] {
		m := map[string]any{}
		for i, v := range rec {
			if i < len(head) {
				m[head[i]] = strings.TrimSpace(v)
			}
		}
		if t, ok := m["tags"].(string); ok {
			arr := []any{}
			for _, x := range strings.Split(t, ";") {
				if x = strings.TrimSpace(x); x != "" {
					arr = append(arr, x)
				}
			}
			m["tags"] = arr
		}
		out = append(out, m)
	}
	return out, nil
}

func parseVCF(data string) []map[string]any {
	out := []map[string]any{}
	var cur map[string]any
	for _, line := range strings.Split(strings.ReplaceAll(data, "\r\n", "\n"), "\n") {
		l := strings.TrimSpace(line)
		switch {
		case strings.EqualFold(l, "BEGIN:VCARD"):
			cur = map[string]any{}
		case strings.EqualFold(l, "END:VCARD"):
			if cur != nil {
				out = append(out, cur)
			}
			cur = nil
		case cur != nil:
			k, v, ok := strings.Cut(l, ":")
			if !ok {
				continue
			}
			key := strings.ToUpper(strings.Split(k, ";")[0])
			switch key {
			case "FN":
				cur["name"] = v
			case "TEL":
				if cur["phone"] == nil {
					cur["phone"] = v
				}
			case "EMAIL":
				cur["email"] = v
			case "ORG":
				cur["company"] = strings.Trim(v, ";")
			}
		}
	}
	return out
}

func checkPermissions(p map[string]bool) error {
	for k := range p {
		switch k {
		case auth.ActSettings, auth.ActStaff, auth.ActDelete, auth.ActViewAll, auth.ActReports, auth.ActExport:
		default:
			return BadRequest("Unknown permission " + k)
		}
	}
	return nil
}

func (s *Server) checkBranch(ctx context.Context, c *Ctx, id *string) error {
	if id == nil || *id == "" {
		return nil
	}
	var ok bool
	s.DB.QueryRow(ctx, `select exists(select 1 from branches where id::text=$1 and tenant_id=$2 and deleted_at is null)`, *id, c.TID()).Scan(&ok)
	if !ok {
		return BadRequest("Branch not found")
	}
	return nil
}

// maxSyncOps caps one /sync call so a single request can't tie up the server.
const maxSyncOps = 500
