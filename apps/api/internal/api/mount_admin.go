package api

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"slices"
	"strings"

	"github.com/go-chi/chi/v5"

	"github.com/dukaandesk/api/internal/auth"
	"github.com/dukaandesk/api/internal/flags"
)

// mountPlatform holds signed-in routes that span modules: search and branch reports.
func (s *Server) mountPlatform(rt *router) {
	rt.handle("GET", "/search", "", "Search contacts, deals, invoices and tickets at once (?q=)", func(w http.ResponseWriter, r *http.Request) (any, error) {
		c := C(r)
		q := strings.TrimSpace(r.URL.Query().Get("q"))
		if len(q) < 2 {
			return map[string]any{"results": []any{}}, nil
		}
		like := "%" + q + "%"
		out := map[string]any{}
		if c.Flags["contacts"] {
			args := []any{}
			where := s.scope(c, contactsRes, "t", &args)
			args = append(args, like)
			out["contacts"], _ = s.qlist(r.Context(), fmt.Sprintf(`select t.id, t.name, t.phone, t.type from contacts t where %s and (t.name ilike $%d or t.phone ilike $%d or t.company ilike $%d) order by t.name limit 8`, where, len(args), len(args), len(args)), args...)
		}
		if c.Flags["pipeline"] {
			args := []any{}
			where := s.scope(c, dealsRes, "t", &args)
			args = append(args, like)
			out["deals"], _ = s.qlist(r.Context(), fmt.Sprintf(`select t.id, t.title, t.stage, t.value_paise from deals t where %s and t.title ilike $%d limit 8`, where, len(args)), args...)
		}
		if c.Flags["invoicing"] {
			out["documents"], _ = s.qlist(r.Context(), `select id, kind, number, total_paise, status from documents where tenant_id=$1 and deleted_at is null and number ilike $2 limit 8`, c.TID(), like)
		}
		if c.Flags["tickets"] {
			out["tickets"], _ = s.qlist(r.Context(), `select id, number, subject, status from tickets where tenant_id=$1 and deleted_at is null and (number ilike $2 or subject ilike $2) limit 8`, c.TID(), like)
		}
		return out, nil
	})
	// 28. Multi-branch
	rt.handle("GET", "/reports/branches", "multi_branch", "Each branch's sales, dues, cash and team for comparison", func(w http.ResponseWriter, r *http.Request) (any, error) {
		from, to := dateRange(r.URL.Query().Get("from"), r.URL.Query().Get("to"))
		return s.qlist(r.Context(), `select b.id, b.name,
			coalesce((select sum(total_paise) from documents d where d.branch_id=b.id and d.kind='invoice' and d.deleted_at is null and d.status<>'cancelled' and d.issue_date between $2::text::date and $3::text::date),0) as sales_paise,
			coalesce((select sum(total_paise-paid_paise) from documents d where d.branch_id=b.id and d.kind='invoice' and d.deleted_at is null and d.status in ('issued','partial')),0) as dues_paise,
			coalesce((select sum(case when direction='in' then amount_paise else -amount_paise end) from cashbook k where k.branch_id=b.id and k.deleted_at is null and k.entry_date between $2::text::date and $3::text::date),0) as net_cash_paise,
			(select count(*) from deals d where d.branch_id=b.id and d.status='won' and d.closed_at::date between $2::text::date and $3::text::date) as deals_won,
			(select count(*) from users u where u.branch_id=b.id and u.active) as staff
			from branches b where b.tenant_id=$1 and b.deleted_at is null order by b.name`, C(r).TID(), from, to)
	}, needs(auth.ActReports))
}

// ---- 30. Super-admin ----

func (s *Server) mountAdmin(rt *router) {
	rt.handle("GET", "/admin/overview", "", "Platform numbers: businesses by plan and status, monthly revenue, sign-ups, feature use", func(w http.ResponseWriter, r *http.Request) (any, error) {
		ctx := r.Context()
		out := map[string]any{}
		out["by_plan"], _ = s.qlist(ctx, `select plan_code, count(*) as count from tenants group by 1 order by 1`)
		out["by_status"], _ = s.qlist(ctx, `select status, count(*) as count from tenants group by 1 order by 1`)
		out["mrr_paise"], _ = s.qjson(ctx, `select to_jsonb(coalesce(sum(p.price_paise),0)) from tenants t join plans p on p.code=t.plan_code where t.status='active'`)
		out["signups_30d"], _ = s.qlist(ctx, `select created_at::date as day, count(*) as count from tenants where created_at > now() - interval '30 days' group by 1 order by 1`)
		out["totals"], _ = s.qjson(ctx, `select jsonb_build_object('tenants',(select count(*) from tenants),'users',(select count(*) from users where tenant_id is not null),
			'contacts',(select count(*) from contacts where deleted_at is null),'invoices',(select count(*) from documents where kind='invoice' and deleted_at is null),
			'messages_7d',(select count(*) from outbox where created_at > now() - interval '7 days'))`)
		usage, err := s.featureUsage(ctx)
		if err != nil {
			return nil, err
		}
		out["feature_usage"] = usage
		return out, nil
	}, superadmin)
	rt.handle("GET", "/admin/tenants", "", "All businesses with plan, status and usage (?q=&plan=&status=)", func(w http.ResponseWriter, r *http.Request) (any, error) {
		q := r.URL.Query()
		args := []any{}
		where := "true"
		if v := q.Get("q"); v != "" {
			args = append(args, "%"+v+"%")
			where += fmt.Sprintf(" and (t.name ilike $%d or t.slug ilike $%d or t.email ilike $%d or t.gstin ilike $%d)", len(args), len(args), len(args), len(args))
		}
		if v := q.Get("plan"); v != "" {
			args = append(args, v)
			where += fmt.Sprintf(" and t.plan_code=$%d", len(args))
		}
		if v := q.Get("status"); v != "" {
			args = append(args, v)
			where += fmt.Sprintf(" and t.status=$%d", len(args))
		}
		return s.qlist(r.Context(), `select t.id, t.name, t.slug, t.plan_code, t.status, t.industry, t.state_code, t.trial_ends_at, t.created_at,
			(select count(*) from users u where u.tenant_id=t.id and u.active) as users,
			(select count(*) from contacts c where c.tenant_id=t.id and c.deleted_at is null) as contacts,
			(select count(*) from documents d where d.tenant_id=t.id and d.kind='invoice' and d.deleted_at is null) as invoices,
			(select max(created_at) from audit_log a where a.tenant_id=t.id) as last_active
			from tenants t where `+where+` order by t.created_at desc limit 500`, args...)
	}, superadmin)
	rt.handle("GET", "/admin/tenants/{id}", "", "One business: details, owner, flags and where each flag comes from", func(w http.ResponseWriter, r *http.Request) (any, error) {
		ctx := r.Context()
		id := chi.URLParam(r, "id")
		t, fl, err := s.tenantWithFlags(ctx, id)
		if err != nil {
			return nil, err
		}
		overrides := map[string]bool{}
		rows, _ := s.DB.Query(ctx, `select feature_key, enabled from tenant_flags where tenant_id=$1`, id)
		for rows != nil && rows.Next() {
			var k string
			var v bool
			rows.Scan(&k, &v)
			overrides[k] = v
		}
		if rows != nil {
			rows.Close()
		}
		var planFeatures []string
		s.DB.QueryRow(ctx, `select features from plans where code=$1`, t.PlanCode).Scan(&planFeatures)
		global, _ := s.globalFlags(ctx)
		detail := []map[string]any{}
		for _, f := range flags.All() {
			src := "off"
			switch {
			case f.Platform:
				src = "platform"
			case func() bool { v, ok := overrides[f.Key]; return ok && v }():
				src = "override_on"
			case func() bool { v, ok := overrides[f.Key]; return ok && !v }():
				src = "override_off"
			case slices.Contains(planFeatures, f.Key):
				src = "plan"
			}
			g, gok := global[f.Key]
			detail = append(detail, map[string]any{"key": f.Key, "no": f.No, "name": f.Name, "on": fl[f.Key], "source": src, "depends_on": f.DependsOn,
				"global_enabled": !gok || g.Enabled, "rollout_percent": map[bool]int{true: g.RolloutPercent, false: 100}[gok], "in_rollout": !gok || flags.RolloutBucket(id, f.Key) < g.RolloutPercent})
		}
		users, _ := s.qlist(ctx, `select id, name, email, phone, role, active, created_at, totp_enabled as mfa_enabled from users where tenant_id=$1 order by created_at`, id)
		subs, _ := s.qlist(ctx, `select * from subscriptions where tenant_id=$1 order by period_start desc limit 24`, id)
		return map[string]any{"tenant": t, "flags": detail, "users": users, "subscriptions": subs}, nil
	}, superadmin)
	rt.handle("PATCH", "/admin/tenants/{id}", "", "Change a business's plan, status or trial end", func(w http.ResponseWriter, r *http.Request) (any, error) {
		var in struct {
			PlanCode    *string `json:"plan_code"`
			Status      *string `json:"status"`
			TrialEndsAt *string `json:"trial_ends_at"`
		}
		if err := readJSON(r, &in); err != nil {
			return nil, err
		}
		id := chi.URLParam(r, "id")
		c := C(r)
		if in.PlanCode != nil {
			if _, err := s.DB.Exec(r.Context(), `update tenants set plan_code=$2 where id::text=$1`, id, *in.PlanCode); err != nil {
				return nil, err
			}
		}
		if in.Status != nil {
			if !slices.Contains([]string{"active", "trial", "suspended"}, *in.Status) {
				return nil, BadRequest("status must be active, trial or suspended")
			}
			s.DB.Exec(r.Context(), `update tenants set status=$2 where id::text=$1`, id, *in.Status)
		}
		if in.TrialEndsAt != nil {
			if _, err := s.DB.Exec(r.Context(), `update tenants set trial_ends_at=nullif($2,'')::timestamptz where id::text=$1`, id, *in.TrialEndsAt); err != nil {
				return nil, err
			}
		}
		s.adminAudit(r.Context(), c, id, "admin.tenant.update", in)
		return s.qmap(r.Context(), `select to_jsonb(t) from tenants t where id::text=$1`, id)
	}, superadmin)
	rt.handle("PUT", "/admin/tenants/{id}/flags/{key}", "", "Force a module on or off for one business ({\"enabled\": true|false|null}; null goes back to the plan)", func(w http.ResponseWriter, r *http.Request) (any, error) {
		var in struct {
			Enabled *bool `json:"enabled"`
		}
		if err := readJSON(r, &in); err != nil {
			return nil, err
		}
		id, key := chi.URLParam(r, "id"), chi.URLParam(r, "key")
		if f, ok := flags.Get(key); !ok || f.Platform {
			return nil, BadRequest("Unknown business module " + key)
		}
		var err error
		if in.Enabled == nil {
			_, err = s.DB.Exec(r.Context(), `delete from tenant_flags where tenant_id::text=$1 and feature_key=$2`, id, key)
		} else {
			_, err = s.DB.Exec(r.Context(), `insert into tenant_flags (tenant_id, feature_key, enabled) values ($1::text::uuid,$2,$3) on conflict (tenant_id, feature_key) do update set enabled=excluded.enabled`, id, key, *in.Enabled)
		}
		if err != nil {
			return nil, err
		}
		s.adminAudit(r.Context(), C(r), id, "admin.flag."+key, in)
		_, fl, err := s.tenantWithFlags(r.Context(), id)
		return withStatus(200, map[string]any{"flags": fl}), err
	}, superadmin)
	rt.handle("POST", "/admin/tenants/{id}/impersonate", "", "Open a business as its owner for support (logged, 1 hour)", func(w http.ResponseWriter, r *http.Request) (any, error) {
		c := C(r)
		id := chi.URLParam(r, "id")
		var in struct {
			Reason  string `json:"reason"`
			Session string `json:"session"` // "cookie": the web app gets an httpOnly support cookie instead of a token
		}
		readJSON(r, &in)
		if strings.TrimSpace(in.Reason) == "" {
			return nil, BadRequest("Write why you are opening this account; it goes in the business's activity log")
		}
		u := &User{}
		if err := s.DB.QueryRow(r.Context(), `select id, role from users where tenant_id::text=$1 and role='owner' and active order by created_at limit 1`, id).Scan(&u.ID, &u.Role); err != nil {
			return nil, BadRequest("This business has no active owner")
		}
		var ver int
		s.DB.QueryRow(r.Context(), `select token_version from users where id=$1`, u.ID).Scan(&ver)
		tok, err := auth.Sign(s.Cfg.JWTSecret, auth.Claims{UserID: u.ID, TenantID: id, Role: u.Role, ImpersonatedBy: c.UID(), Ver: ver}, 3600e9)
		if err != nil {
			return nil, err
		}
		s.adminAudit(r.Context(), c, id, "admin.impersonate", map[string]any{"reason": in.Reason, "as_user": u.ID})
		if sessionMode(in.Session) == "cookie" {
			s.setCookie(w, supportCookie, tok, 3600, true)
			return map[string]any{"session": "cookie", "expires_in": 3600}, nil
		}
		return map[string]any{"token": tok, "expires_in": 3600}, nil
	}, superadmin)
	rt.handle("GET", "/admin/flags", "", "Platform switches for each module: on/off and rollout percent", func(w http.ResponseWriter, r *http.Request) (any, error) {
		global, err := s.globalFlags(r.Context())
		if err != nil {
			return nil, err
		}
		out := []map[string]any{}
		for _, f := range flags.All() {
			g, ok := global[f.Key]
			if !ok {
				g = flags.Global{Enabled: true, RolloutPercent: 100}
			}
			out = append(out, map[string]any{"key": f.Key, "no": f.No, "name": f.Name, "description": f.Description, "depends_on": f.DependsOn, "platform": f.Platform,
				"v1": f.V1, "enabled": g.Enabled, "rollout_percent": g.RolloutPercent})
		}
		return out, nil
	}, superadmin)
	rt.handle("PUT", "/admin/flags/{key}", "", "Switch a module on or off for everyone, or roll it out to a percent of businesses", func(w http.ResponseWriter, r *http.Request) (any, error) {
		var in struct {
			Enabled        *bool `json:"enabled"`
			RolloutPercent *int  `json:"rollout_percent"`
		}
		if err := readJSON(r, &in); err != nil {
			return nil, err
		}
		key := chi.URLParam(r, "key")
		f, ok := flags.Get(key)
		if !ok {
			return nil, NotFound()
		}
		if f.Platform && in.Enabled != nil && !*in.Enabled {
			return nil, BadRequest("The super-admin module can't be switched off")
		}
		if in.RolloutPercent != nil && (*in.RolloutPercent < 0 || *in.RolloutPercent > 100) {
			return nil, BadRequest("Rollout is 0 to 100")
		}
		out, err := s.qmap(r.Context(), `insert into global_flags (feature_key, enabled, rollout_percent) values ($1, coalesce($2, true), coalesce($3, 100))
			on conflict (feature_key) do update set enabled=coalesce($2, global_flags.enabled), rollout_percent=coalesce($3, global_flags.rollout_percent), updated_at=now()
			returning to_jsonb(global_flags.*)`, key, in.Enabled, in.RolloutPercent)
		if err == nil {
			s.adminAudit(r.Context(), C(r), "", "admin.global_flag."+key, in)
		}
		return withStatus(200, out), err
	}, superadmin)
	rt.handle("GET", "/admin/plans", "", "Plans with prices, limits and modules", func(w http.ResponseWriter, r *http.Request) (any, error) {
		return s.qlist(r.Context(), `select p.*, (select count(*) from tenants t where t.plan_code=p.code) as tenants from plans p order by price_paise`)
	}, superadmin)
	rt.handle("PUT", "/admin/plans/{code}", "", "Change a plan's price, limits or modules", func(w http.ResponseWriter, r *http.Request) (any, error) {
		var in struct {
			Name        *string  `json:"name"`
			PricePaise  *int64   `json:"price_paise"`
			MaxUsers    *int     `json:"max_users"`
			MaxContacts *int     `json:"max_contacts"`
			Features    []string `json:"features"`
			Active      *bool    `json:"active"`
		}
		if err := readJSON(r, &in); err != nil {
			return nil, err
		}
		for _, k := range in.Features {
			if f, ok := flags.Get(k); !ok || f.Platform {
				return nil, BadRequest("Unknown module " + k)
			}
		}
		var feats any
		if in.Features != nil {
			feats = in.Features
		}
		out, err := s.qmap(r.Context(), `update plans set name=coalesce($2,name), price_paise=coalesce($3,price_paise), max_users=coalesce($4,max_users), max_contacts=coalesce($5,max_contacts),
			features=coalesce($6::text[],features), active=coalesce($7,active) where code=$1 returning to_jsonb(plans.*)`, chi.URLParam(r, "code"), in.Name, in.PricePaise, in.MaxUsers, in.MaxContacts, feats, in.Active)
		if err == nil {
			s.adminAudit(r.Context(), C(r), "", "admin.plan."+chi.URLParam(r, "code"), in)
		}
		return withStatus(200, out), err
	}, superadmin)
	rt.handle("GET", "/admin/subscriptions", "", "Subscription bills (?status=due)", func(w http.ResponseWriter, r *http.Request) (any, error) {
		st := r.URL.Query().Get("status")
		return s.qlist(r.Context(), `select s.*, t.name as tenant_name from subscriptions s join tenants t on t.id=s.tenant_id where ($1='' or s.status=$1) order by s.period_start desc limit 500`, st)
	}, superadmin)
	rt.handle("POST", "/admin/subscriptions/{id}/mark", "", "Mark a subscription bill paid or waived", func(w http.ResponseWriter, r *http.Request) (any, error) {
		var in struct {
			Status string `json:"status"`
		}
		readJSON(r, &in)
		if in.Status != "paid" && in.Status != "waived" && in.Status != "due" {
			return nil, BadRequest("status is paid, waived or due")
		}
		out, err := s.qmap(r.Context(), `update subscriptions set status=$2 where id::text=$1 returning to_jsonb(subscriptions.*)`, chi.URLParam(r, "id"), in.Status)
		if err == nil {
			s.adminAudit(r.Context(), C(r), str(out["tenant_id"]), "admin.subscription."+in.Status, nil)
		}
		return withStatus(200, out), err
	}, superadmin)
	rt.handle("GET", "/admin/audit-log", "", "Platform activity log (super-admin actions and sign-ins)", func(w http.ResponseWriter, r *http.Request) (any, error) {
		return s.qlist(r.Context(), `select a.*, t.name as tenant_name, u.email as user_email from audit_log a left join tenants t on t.id=a.tenant_id left join users u on u.id=a.user_id
			where a.action like 'admin.%' or a.action like 'auth.%' or a.action like 'user.login%' or a.action like 'tenant.signup%' order by a.id desc limit 300`)
	}, superadmin)
	rt.handle("GET", "/admin/outbox", "", "Messages sent through the WhatsApp, SMS and email adapters (mock or real)", func(w http.ResponseWriter, r *http.Request) (any, error) {
		return s.qlist(r.Context(), `select o.*, t.name as tenant_name from outbox o left join tenants t on t.id=o.tenant_id order by o.created_at desc limit 200`)
	}, superadmin)
}

func (s *Server) adminAudit(ctx context.Context, c *Ctx, tenantID, action string, meta any) {
	m := map[string]any{}
	b, _ := json.Marshal(meta)
	json.Unmarshal(b, &m)
	m["admin"] = c.User.Email
	mb, _ := json.Marshal(m)
	var tid any
	if tenantID != "" {
		tid = tenantID
	}
	if _, err := s.DB.Exec(ctx, `insert into audit_log(tenant_id,user_id,action,entity,entity_id,meta,ip) values($1::text::uuid,$2,$3,'tenant',$4,$5::text::jsonb,$6)`, tid, c.User.ID, action, tenantID, string(mb), c.IP); err != nil {
		s.Log.Warn("admin audit", "err", err)
	}
}

// featureUsage counts, for each module, how many businesses have it on.
func (s *Server) featureUsage(ctx context.Context) ([]map[string]any, error) {
	rows, err := s.DB.Query(ctx, `select id from tenants where status<>'suspended'`)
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
	count := map[string]int{}
	for _, id := range ids {
		_, fl, err := s.tenantWithFlags(ctx, id)
		if err != nil {
			continue
		}
		for k, v := range fl {
			if v {
				count[k]++
			}
		}
	}
	out := []map[string]any{}
	for _, f := range flags.All() {
		out = append(out, map[string]any{"key": f.Key, "name": f.Name, "tenants_on": count[f.Key], "of": len(ids)})
	}
	return out, nil
}
