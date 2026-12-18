package api

import (
	"context"
	"encoding/json"
	"fmt"
	"github.com/google/uuid"
	"net/http"
	"slices"
	"strconv"
	"strings"

	"github.com/go-chi/chi/v5"
)

// Column kinds map JSON values to SQL casts. Values are sent as text and cast in SQL,
// so one code path handles every type safely with bound parameters.
type Col struct {
	Name     string
	Kind     string // text,int,bigint,num,float,bool,date,ts,uuid,json,textarr,uuidarr
	Required bool
	ReadOnly bool // set by the server, not by the client
	Enum     []string
}

func (c Col) cast() string {
	switch c.Kind {
	case "textarr":
		return "::text[]"
	case "uuidarr":
		return "::text[]::uuid[]"
	case "int", "bigint":
		return "::text::bigint"
	case "num":
		return "::text::numeric"
	case "float":
		return "::text::double precision"
	case "bool":
		return "::text::boolean"
	case "date":
		return "::text::date"
	case "ts":
		return "::text::timestamptz"
	case "uuid":
		return "::text::uuid"
	case "json":
		return "::text::jsonb"
	}
	return "::text"
}

// sqlValue turns a decoded JSON value into a text parameter (or []string for arrays).
func (c Col) sqlValue(v any) (any, error) {
	if v == nil {
		return nil, nil
	}
	switch c.Kind {
	case "textarr", "uuidarr":
		arr, ok := v.([]any)
		if !ok {
			return nil, BadRequest(c.Name + " must be a list")
		}
		out := make([]string, 0, len(arr))
		for _, x := range arr {
			out = append(out, fmt.Sprint(x))
		}
		return out, nil
	case "json":
		b, _ := json.Marshal(v)
		return string(b), nil
	case "bool":
		if b, ok := v.(bool); ok {
			return strconv.FormatBool(b), nil
		}
		return nil, BadRequest(c.Name + " must be true or false")
	case "int", "bigint":
		switch n := v.(type) {
		case float64:
			return strconv.FormatInt(int64(n), 10), nil
		case string:
			if _, err := strconv.ParseInt(n, 10, 64); err != nil {
				return nil, BadRequest(c.Name + " must be a whole number")
			}
			return n, nil
		}
		return nil, BadRequest(c.Name + " must be a number")
	case "num", "float":
		switch n := v.(type) {
		case float64:
			return strconv.FormatFloat(n, 'f', -1, 64), nil
		case string:
			return n, nil
		}
		return nil, BadRequest(c.Name + " must be a number")
	}
	s, ok := v.(string)
	if !ok {
		s = fmt.Sprint(v)
	}
	if len(c.Enum) > 0 && !slices.Contains(c.Enum, s) {
		return nil, BadRequest(fmt.Sprintf("%s must be one of %s", c.Name, strings.Join(c.Enum, ", ")))
	}
	if c.Kind == "text" && s == "" {
		return nil, nil
	}
	return s, nil
}

type Resource struct {
	Name        string // URL segment, e.g. "contacts"
	Table       string
	Feature     string
	Cols        []Col
	Search      []string // columns searched by ?q=
	Filters     []string // columns that can be filtered by ?col=value
	OwnerScoped bool     // sales staff only see rows they own
	// ContactScoped: staff without view_all only see rows of contacts they own (or rows they made).
	ContactScoped bool
	BranchCol     bool // has branch_id; managers in a branch see their branch
	Order         string
	Event         string // emitted as <Event>.created / .updated
	DeleteAct     string // permission needed to delete; default ActDelete
	// Hooks
	BeforeSave func(ctx context.Context, c *Ctx, row map[string]any, create bool) error
	AfterSave  func(ctx context.Context, c *Ctx, saved map[string]any, create bool)
}

func (res *Resource) col(name string) (Col, bool) {
	for _, c := range res.Cols {
		if c.Name == name {
			return c, true
		}
	}
	return Col{}, false
}

func (res *Resource) has(name string) bool { _, ok := res.col(name); return ok }

// scope adds tenant, soft-delete, owner and branch conditions.
func (s *Server) scope(c *Ctx, res *Resource, alias string, args *[]any) string {
	*args = append(*args, c.TID())
	w := []string{fmt.Sprintf("%s.tenant_id = $%d", alias, len(*args)), alias + ".deleted_at is null"}
	if res.OwnerScoped && !c.Can("view_all") {
		*args = append(*args, c.UID())
		if res.has("assignee_id") {
			w = append(w, fmt.Sprintf("(%s.owner_id = $%d or %s.assignee_id = $%d)", alias, len(*args), alias, len(*args)))
		} else {
			w = append(w, fmt.Sprintf("(%s.owner_id = $%d)", alias, len(*args)))
		}
	}
	if res.ContactScoped && !c.Can("view_all") {
		*args = append(*args, c.UID())
		cond := fmt.Sprintf("%s.contact_id in (select id from contacts where owner_id = $%d)", alias, len(*args))
		if res.has("created_by") {
			cond = fmt.Sprintf("(%s or %s.created_by = $%d)", cond, alias, len(*args))
		}
		if !res.has("contact_id") {
			cond = fmt.Sprintf("%s.created_by = $%d", alias, len(*args))
		}
		w = append(w, cond)
	}
	if res.BranchCol && c.Flags["multi_branch"] && c.User.BranchID != nil && c.User.Role != "owner" && c.User.Role != "admin" {
		*args = append(*args, *c.User.BranchID)
		w = append(w, fmt.Sprintf("(%s.branch_id = $%d or %s.branch_id is null)", alias, len(*args), alias))
	}
	return strings.Join(w, " and ")
}

func (s *Server) listResource(ctx context.Context, c *Ctx, res *Resource, q map[string][]string) (map[string]any, error) {
	args := []any{}
	where := s.scope(c, res, "t", &args)
	if qs := strings.TrimSpace(first(q["q"])); qs != "" && len(res.Search) > 0 {
		args = append(args, "%"+qs+"%")
		parts := []string{}
		for _, col := range res.Search {
			parts = append(parts, fmt.Sprintf("t.%s::text ilike $%d", col, len(args)))
		}
		where += " and (" + strings.Join(parts, " or ") + ")"
	}
	for _, f := range res.Filters {
		v := first(q[f])
		if v == "" {
			continue
		}
		col, _ := res.col(f)
		if col.Kind == "textarr" {
			args = append(args, v)
			where += fmt.Sprintf(" and $%d = any(t.%s)", len(args), f)
			continue
		}
		args = append(args, v)
		where += fmt.Sprintf(" and t.%s::text = $%d", f, len(args))
	}
	limit, _ := strconv.Atoi(first(q["limit"]))
	if limit <= 0 || limit > 500 {
		limit = 100
	}
	offset, _ := strconv.Atoi(first(q["offset"]))
	if offset < 0 {
		offset = 0
	}
	order := res.Order
	if order == "" {
		order = "t.created_at desc"
	}
	var total int64
	if err := s.DB.QueryRow(ctx, fmt.Sprintf(`select count(*) from %s t where %s`, res.Table, where), args...).Scan(&total); err != nil {
		return nil, err
	}
	sql := fmt.Sprintf(`select coalesce(jsonb_agg(to_jsonb(x)), '[]') from (select t.* from %s t where %s order by %s limit %d offset %d) x`, res.Table, where, order, limit, offset)
	var items json.RawMessage
	if err := s.DB.QueryRow(ctx, sql, args...).Scan(&items); err != nil {
		return nil, err
	}
	return map[string]any{"items": items, "total": total, "limit": limit, "offset": offset}, nil
}

func (s *Server) getResource(ctx context.Context, c *Ctx, res *Resource, id string) (map[string]any, error) {
	args := []any{id}
	where := s.scope(c, res, "t", &args)
	var b []byte
	err := s.DB.QueryRow(ctx, fmt.Sprintf(`select to_jsonb(t) from %s t where t.id::text = $1 and %s`, res.Table, where), args...).Scan(&b)
	if err != nil {
		return nil, err
	}
	m := map[string]any{}
	json.Unmarshal(b, &m)
	return m, nil
}

func (s *Server) saveResource(ctx context.Context, c *Ctx, res *Resource, id string, in map[string]any) (map[string]any, error) {
	create := id == ""
	if create {
		if res.has("owner_id") {
			if _, ok := in["owner_id"]; !ok || !c.Can("view_all") {
				in["owner_id"] = c.UID()
			}
		}
		if res.BranchCol && in["branch_id"] == nil && c.User.BranchID != nil {
			in["branch_id"] = *c.User.BranchID
		}
	}
	if res.BeforeSave != nil {
		if err := res.BeforeSave(ctx, c, in, create); err != nil {
			return nil, err
		}
	}
	cols, vals := []string{}, []any{}
	if create {
		// A client-made uuid lets the phone and desktop link records created offline.
		if cid := str(in["id"]); cid != "" {
			if _, err := uuid.Parse(cid); err != nil {
				return nil, BadRequest("id must be a UUID")
			}
			cols = append(cols, "id")
			vals = append(vals, cid)
		}
	}
	if err := s.checkRefs(ctx, c, res, in); err != nil {
		return nil, err
	}
	for _, col := range res.Cols {
		v, present := in[col.Name]
		if !present {
			if create && col.Required {
				return nil, BadRequest(col.Name + " is required")
			}
			continue
		}
		if col.ReadOnly {
			if _, internal := in["__internal_"+col.Name]; !internal {
				continue
			}
		}
		sv, err := col.sqlValue(v)
		if err != nil {
			return nil, err
		}
		if sv == nil && col.Required {
			return nil, BadRequest(col.Name + " is required")
		}
		cols = append(cols, col.Name)
		vals = append(vals, sv)
	}
	var b []byte
	if create {
		ph := []string{"$1"}
		names := []string{"tenant_id"}
		args := []any{c.TID()}
		for i, n := range cols {
			cast := "::uuid"
			if col, ok := res.col(n); ok {
				cast = col.cast()
			}
			names = append(names, n)
			args = append(args, vals[i])
			ph = append(ph, fmt.Sprintf("$%d%s", len(args), cast))
		}
		sql := fmt.Sprintf(`insert into %s (%s) values (%s) returning to_jsonb(%s.*)`, res.Table, strings.Join(names, ","), strings.Join(ph, ","), res.Table)
		if err := s.DB.QueryRow(ctx, sql, args...).Scan(&b); err != nil {
			return nil, err
		}
	} else {
		if _, err := s.getResource(ctx, c, res, id); err != nil {
			return nil, err
		}
		if len(cols) == 0 {
			return s.getResource(ctx, c, res, id)
		}
		args := []any{id, c.TID()}
		sets := []string{}
		for i, n := range cols {
			col, _ := res.col(n)
			args = append(args, vals[i])
			sets = append(sets, fmt.Sprintf("%s = $%d%s", n, len(args), col.cast()))
		}
		if res.has("updated_at") {
			sets = append(sets, "updated_at = now()")
		}
		sql := fmt.Sprintf(`update %s set %s where id::text = $1 and tenant_id = $2 returning to_jsonb(%s.*)`, res.Table, strings.Join(sets, ","), res.Table)
		if err := s.DB.QueryRow(ctx, sql, args...).Scan(&b); err != nil {
			return nil, err
		}
	}
	out := map[string]any{}
	json.Unmarshal(b, &out)
	if res.AfterSave != nil {
		res.AfterSave(ctx, c, out, create)
	}
	if res.Event != "" {
		ev := res.Event + ".updated"
		if create {
			ev = res.Event + ".created"
		}
		s.Emit(ctx, c, ev, out)
	}
	return out, nil
}

func (s *Server) deleteResource(ctx context.Context, c *Ctx, res *Resource, id string) error {
	if _, err := s.getResource(ctx, c, res, id); err != nil {
		return err
	}
	_, err := s.DB.Exec(ctx, fmt.Sprintf(`update %s set deleted_at = now() where id::text = $1 and tenant_id = $2`, res.Table), id, c.TID())
	if err == nil {
		s.Audit(ctx, c, "delete", res.Table, id, nil)
	}
	return err
}

// mountResource registers list/get/create/update/delete for a resource.
func (rt *router) mountResource(res *Resource) {
	s := rt.s
	base := "/" + res.Name
	label := strings.ReplaceAll(res.Name, "-", " ")
	rt.handle("GET", base, res.Feature, "List "+label, func(w http.ResponseWriter, r *http.Request) (any, error) {
		return s.listResource(r.Context(), C(r), res, r.URL.Query())
	})
	rt.handle("GET", base+"/{id}", res.Feature, "Get one of "+label, func(w http.ResponseWriter, r *http.Request) (any, error) {
		return s.getResource(r.Context(), C(r), res, chi.URLParam(r, "id"))
	})
	rt.handle("POST", base, res.Feature, "Create "+label, func(w http.ResponseWriter, r *http.Request) (any, error) {
		in := map[string]any{}
		if err := readJSON(r, &in); err != nil {
			return nil, err
		}
		stripInternal(in)
		return s.saveResource(r.Context(), C(r), res, "", in)
	}, body(resExample(res)))
	rt.handle("PATCH", base+"/{id}", res.Feature, "Update "+label, func(w http.ResponseWriter, r *http.Request) (any, error) {
		in := map[string]any{}
		if err := readJSON(r, &in); err != nil {
			return nil, err
		}
		stripInternal(in)
		if !C(r).Can("view_all") {
			delete(in, "owner_id") // only managers and owners can reassign
		}
		return s.saveResource(r.Context(), C(r), res, chi.URLParam(r, "id"), in)
	}, body(resExample(res)))
	del := res.DeleteAct
	if del == "" {
		del = "delete"
	}
	rt.handle("DELETE", base+"/{id}", res.Feature, "Delete one of "+label, func(w http.ResponseWriter, r *http.Request) (any, error) {
		if err := s.deleteResource(r.Context(), C(r), res, chi.URLParam(r, "id")); err != nil {
			return nil, err
		}
		return map[string]any{"ok": true}, nil
	}, needs(del))
}

func stripInternal(in map[string]any) {
	for k := range in {
		if strings.HasPrefix(k, "__internal_") {
			delete(in, k)
		}
	}
}

func first(v []string) string {
	if len(v) > 0 {
		return v[0]
	}
	return ""
}

// ---- small query helpers ----

// qjson runs a query whose single column is JSON and returns it raw.
func (s *Server) qjson(ctx context.Context, sql string, args ...any) (json.RawMessage, error) {
	var b json.RawMessage
	err := s.DB.QueryRow(ctx, sql, args...).Scan(&b)
	if b == nil && err == nil {
		b = json.RawMessage("null")
	}
	return b, err
}

// qlist wraps a select in jsonb_agg so a list comes back as one JSON array.
func (s *Server) qlist(ctx context.Context, sql string, args ...any) (json.RawMessage, error) {
	return s.qjson(ctx, `select coalesce(jsonb_agg(to_jsonb(x)), '[]') from (`+sql+`) x`, args...)
}

func (s *Server) qmap(ctx context.Context, sql string, args ...any) (map[string]any, error) {
	b, err := s.qjson(ctx, sql, args...)
	if err != nil {
		return nil, err
	}
	m := map[string]any{}
	json.Unmarshal(b, &m)
	return m, nil
}

func str(v any) string {
	if v == nil {
		return ""
	}
	if s, ok := v.(string); ok {
		return s
	}
	return fmt.Sprint(v)
}

func num(v any) float64 {
	switch n := v.(type) {
	case float64:
		return n
	case int64:
		return float64(n)
	case int:
		return float64(n)
	case string:
		f, _ := strconv.ParseFloat(n, 64)
		return f
	}
	return 0
}

// refTables maps reference columns to the table they point at, so a record can
// only link to rows of the same business.
var refTables = map[string]string{
	"contact_id": "contacts", "referred_by": "contacts", "deal_id": "deals", "pipeline_id": "pipelines",
	"owner_id": "users", "assignee_id": "users", "user_id": "users", "staff_id": "users", "created_by": "users",
	"branch_id": "branches", "service_id": "appointment_services", "document_id": "documents", "product_id": "products",
}

func (s *Server) checkRefs(ctx context.Context, c *Ctx, res *Resource, in map[string]any) error {
	for _, col := range res.Cols {
		table, ok := refTables[col.Name]
		if !ok || col.Kind != "uuid" {
			continue
		}
		v := str(in[col.Name])
		if v == "" {
			continue
		}
		if _, err := uuid.Parse(v); err != nil {
			return BadRequest(col.Name + " must be a UUID")
		}
		var okRow bool
		s.DB.QueryRow(ctx, `select exists(select 1 from `+table+` where id=$1::uuid and tenant_id=$2)`, v, c.TID()).Scan(&okRow)
		if !okRow {
			return BadRequest(col.Name + " not found")
		}
	}
	return nil
}
