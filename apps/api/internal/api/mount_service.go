package api

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"sort"
	"strings"
	"time"

	"github.com/go-chi/chi/v5"

	"github.com/dukaandesk/api/internal/gst"
)

var servicesRes = &Resource{
	Name: "appointment-services", Table: "appointment_services", Feature: "appointments", Search: []string{"name"}, Order: "t.name",
	Cols: []Col{{Name: "name", Kind: "text", Required: true}, {Name: "duration_min", Kind: "int"}, {Name: "price_paise", Kind: "bigint"},
		{Name: "staff_ids", Kind: "uuidarr"}, {Name: "hours", Kind: "json"}, {Name: "active", Kind: "bool"}},
}

var appointmentsRes = &Resource{
	Name: "appointments", Table: "appointments", Feature: "appointments", Filters: []string{"status", "staff_id", "contact_id", "service_id"}, Order: "t.starts_at",
	Cols: []Col{{Name: "service_id", Kind: "uuid"}, {Name: "contact_id", Kind: "uuid"}, {Name: "staff_id", Kind: "uuid"}, {Name: "starts_at", Kind: "ts", Required: true},
		{Name: "ends_at", Kind: "ts"}, {Name: "status", Kind: "text", Enum: []string{"booked", "confirmed", "done", "cancelled", "no_show"}}, {Name: "notes", Kind: "text"},
		{Name: "source", Kind: "text", ReadOnly: true}},
}

var ticketsRes = &Resource{
	Name: "tickets", Table: "tickets", Feature: "tickets", OwnerScoped: true, Search: []string{"number", "subject", "description"},
	Filters: []string{"status", "priority", "contact_id", "assignee_id"}, Order: "t.updated_at desc",
	Cols: []Col{{Name: "number", Kind: "text", ReadOnly: true}, {Name: "contact_id", Kind: "uuid"}, {Name: "assignee_id", Kind: "uuid"}, {Name: "owner_id", Kind: "uuid"},
		{Name: "subject", Kind: "text", Required: true}, {Name: "description", Kind: "text"}, {Name: "priority", Kind: "text", Enum: []string{"low", "normal", "high", "urgent"}},
		{Name: "status", Kind: "text", Enum: []string{"open", "in_progress", "waiting", "resolved", "closed"}}, {Name: "resolved_at", Kind: "ts", ReadOnly: true},
		{Name: "updated_at", Kind: "ts", ReadOnly: true}},
}

var contractsRes = &Resource{
	Name: "contracts", Table: "contracts", Feature: "renewals", Search: []string{"title"}, Filters: []string{"status", "kind", "contact_id"}, Order: "t.end_date",
	Cols: []Col{{Name: "contact_id", Kind: "uuid", Required: true}, {Name: "product_id", Kind: "uuid"}, {Name: "kind", Kind: "text", Enum: []string{"amc", "warranty", "subscription", "insurance", "other"}},
		{Name: "title", Kind: "text", Required: true}, {Name: "start_date", Kind: "date", Required: true}, {Name: "end_date", Kind: "date", Required: true},
		{Name: "amount_paise", Kind: "bigint"}, {Name: "remind_days_before", Kind: "int"}, {Name: "status", Kind: "text", Enum: []string{"active", "renewed", "expired", "cancelled"}}},
}

type Slot struct {
	Start   time.Time `json:"start"`
	End     time.Time `json:"end"`
	StaffID string    `json:"staff_id,omitempty"`
}

var weekdayKeys = []string{"sun", "mon", "tue", "wed", "thu", "fri", "sat"}

// FreeSlots lists open slots on one day for a service, given working hours and busy times.
// A slot is free if at least one of the staff (or the shop, when no staff are set) is free.
func FreeSlots(day time.Time, loc *time.Location, hours map[string][]string, durationMin int, staff []string, busy map[string][][2]time.Time, now time.Time) []Slot {
	h := hours[weekdayKeys[day.Weekday()]]
	if len(h) != 2 || durationMin <= 0 {
		return []Slot{}
	}
	parse := func(hm string) (time.Time, bool) {
		t, err := time.ParseInLocation("2006-01-02 15:04", day.Format("2006-01-02")+" "+hm, loc)
		return t, err == nil
	}
	open, ok1 := parse(h[0])
	closeAt, ok2 := parse(h[1])
	if !ok1 || !ok2 {
		return []Slot{}
	}
	if len(staff) == 0 {
		staff = []string{""}
	}
	step := time.Duration(durationMin) * time.Minute
	if step > 30*time.Minute {
		step = 30 * time.Minute
	}
	out := []Slot{}
	for t := open; !t.Add(time.Duration(durationMin) * time.Minute).After(closeAt); t = t.Add(step) {
		end := t.Add(time.Duration(durationMin) * time.Minute)
		if t.Before(now) {
			continue
		}
		for _, st := range staff {
			free := true
			for _, b := range busy[st] {
				if t.Before(b[1]) && end.After(b[0]) {
					free = false
					break
				}
			}
			if free {
				out = append(out, Slot{Start: t, End: end, StaffID: st})
				break
			}
		}
	}
	return out
}

func (s *Server) slotsFor(ctx context.Context, tid, serviceID, date string) ([]Slot, map[string]any, error) {
	svc, err := s.qmap(ctx, `select to_jsonb(x) from appointment_services x where id::text=$1 and tenant_id=$2 and deleted_at is null and active`, serviceID, tid)
	if err != nil {
		return nil, nil, BadRequest("Service not found")
	}
	loc := ist()
	day, err := time.ParseInLocation("2006-01-02", date, loc)
	if err != nil {
		return nil, nil, BadRequest("date must be YYYY-MM-DD")
	}
	hours := map[string][]string{}
	b, _ := json.Marshal(svc["hours"])
	json.Unmarshal(b, &hours)
	var staff []string
	if l, ok := svc["staff_ids"].([]any); ok {
		for _, x := range l {
			staff = append(staff, fmt.Sprint(x))
		}
	}
	busy := map[string][][2]time.Time{}
	rows, err := s.DB.Query(ctx, `select coalesce(staff_id::text,''), starts_at, ends_at from appointments where tenant_id=$1 and deleted_at is null and status not in ('cancelled','no_show')
		and starts_at < $3 and ends_at > $2`, tid, day, day.Add(24*time.Hour))
	if err != nil {
		return nil, nil, err
	}
	for rows.Next() {
		var st string
		var a, z time.Time
		rows.Scan(&st, &a, &z)
		busy[st] = append(busy[st], [2]time.Time{a, z})
		if len(staff) == 0 && st != "" {
			busy[""] = append(busy[""], [2]time.Time{a, z})
		}
	}
	rows.Close()
	return FreeSlots(day, loc, hours, int(num(svc["duration_min"])), staff, busy, s.Now()), svc, nil
}

// book creates an appointment after checking the slot is still free.
func (s *Server) book(ctx context.Context, c *Ctx, serviceID, contactID string, start time.Time, staffID, notes, source string) (map[string]any, error) {
	// One booking at a time per business, so two people can't take the same slot together.
	conn, err := s.DB.Acquire(ctx)
	if err != nil {
		return nil, err
	}
	defer conn.Release()
	if _, err := conn.Exec(ctx, `select pg_advisory_lock(hashtext('book:' || $1))`, c.TID()); err != nil {
		return nil, err
	}
	defer conn.Exec(context.Background(), `select pg_advisory_unlock(hashtext('book:' || $1))`, c.TID())
	slots, svc, err := s.slotsFor(ctx, c.TID(), serviceID, start.In(ist()).Format("2006-01-02"))
	if err != nil {
		return nil, err
	}
	var pick *Slot
	for i := range slots {
		if slots[i].Start.Equal(start) && (staffID == "" || slots[i].StaffID == staffID || slots[i].StaffID == "") {
			pick = &slots[i]
			break
		}
	}
	if pick == nil {
		return nil, Err(409, "slot_taken", "That time is no longer free. Please pick another slot.")
	}
	if staffID == "" {
		staffID = pick.StaffID
	} else {
		var ok bool
		s.DB.QueryRow(ctx, `select exists(select 1 from users where id::text=$1 and tenant_id=$2 and active)`, staffID, c.TID()).Scan(&ok)
		if !ok {
			return nil, BadRequest("Staff member not found")
		}
	}
	appt, err := s.qmap(ctx, `insert into appointments (tenant_id, service_id, contact_id, staff_id, starts_at, ends_at, notes, source) values ($1,$2::text::uuid,$3::text::uuid,nullif($4,'')::uuid,$5,$6,nullif($7,''),$8) returning to_jsonb(appointments.*)`,
		c.TID(), serviceID, contactID, staffID, pick.Start, pick.End, notes, source)
	if err != nil {
		return nil, err
	}
	when := pick.Start.In(ist()).Format("Mon 2 Jan, 3:04 PM")
	s.logActivity(ctx, c, contactID, nil, "appointment", fmt.Sprintf("%s booked for %s", str(svc["name"]), when), map[string]any{"appointment_id": appt["id"]})
	s.Notify(ctx, c.TID(), nullable(staffID), "New booking: "+str(svc["name"]), when, "/appointments")
	if contact, err := s.qmap(ctx, `select to_jsonb(c) from contacts c where id::text=$1`, contactID); err == nil {
		ch := "whatsapp"
		if !c.Flags["whatsapp"] {
			ch = "sms"
		}
		s.SendToContact(ctx, c, contact, ch, fmt.Sprintf("Namaste %s, your %s at %s is booked for %s.", str(contact["name"]), str(svc["name"]), c.Tenant.Name, when), "booking confirmation")
	}
	s.Emit(ctx, c, "appointment.booked", appt)
	return appt, nil
}

func (s *Server) ticketNotify(ctx context.Context, c *Ctx, t map[string]any, text string) {
	if t["contact_id"] == nil {
		return
	}
	contact, err := s.qmap(ctx, `select to_jsonb(c) from contacts c where id=$1`, t["contact_id"])
	if err != nil {
		return
	}
	ch := "whatsapp"
	if !c.Flags["whatsapp"] {
		ch = "sms"
	}
	s.SendToContact(ctx, c, contact, ch, fmt.Sprintf("Namaste %s, complaint %s (%s): %s", str(contact["name"]), str(t["number"]), str(t["subject"]), text), "ticket update")
}

var ticketStatusText = map[string]string{"in_progress": "our team is working on it.", "waiting": "we are waiting for a part or for your reply.",
	"resolved": "it has been resolved. Reply if anything is still wrong.", "closed": "it is now closed. Thank you."}

func (s *Server) mountService(rt *router) {
	// 20. Appointments
	rt.mountResource(servicesRes)
	rt.handle("GET", "/appointments", "appointments", "Appointments in a date range (?from=&to=)", func(w http.ResponseWriter, r *http.Request) (any, error) {
		from, to := r.URL.Query().Get("from"), r.URL.Query().Get("to")
		if from == "" {
			from = s.Now().In(ist()).Format("2006-01-02")
		}
		if to == "" {
			t, _ := time.Parse("2006-01-02", from)
			to = t.AddDate(0, 0, 7).Format("2006-01-02")
		}
		return s.qlist(r.Context(), `select a.*, ct.name as contact_name, ct.phone, sv.name as service_name, u.name as staff_name from appointments a
			left join contacts ct on ct.id=a.contact_id left join appointment_services sv on sv.id=a.service_id left join users u on u.id=a.staff_id
			where a.tenant_id=$1 and a.deleted_at is null and (a.starts_at at time zone 'Asia/Kolkata')::date between $2::text::date and $3::text::date order by a.starts_at`, C(r).TID(), from, to)
	})
	rt.handle("GET", "/appointments/slots", "appointments", "Free slots for a service on a day (?service_id=&date=)", func(w http.ResponseWriter, r *http.Request) (any, error) {
		slots, _, err := s.slotsFor(r.Context(), C(r).TID(), r.URL.Query().Get("service_id"), r.URL.Query().Get("date"))
		return slots, err
	})
	rt.handle("POST", "/appointments", "appointments", "Book an appointment (checks the slot is free)", func(w http.ResponseWriter, r *http.Request) (any, error) {
		var in struct {
			ServiceID string    `json:"service_id"`
			ContactID string    `json:"contact_id"`
			StaffID   string    `json:"staff_id"`
			StartsAt  time.Time `json:"starts_at"`
			Notes     string    `json:"notes"`
		}
		if err := readJSON(r, &in); err != nil {
			return nil, err
		}
		c := C(r)
		if _, err := s.getResource(r.Context(), c, contactsRes, in.ContactID); err != nil {
			return nil, BadRequest("Customer not found")
		}
		return s.book(r.Context(), c, in.ServiceID, in.ContactID, in.StartsAt, in.StaffID, in.Notes, "staff")
	})
	rt.handle("PATCH", "/appointments/{id}", "appointments", "Confirm, finish, cancel or mark no-show; or change notes", func(w http.ResponseWriter, r *http.Request) (any, error) {
		in := map[string]any{}
		if err := readJSON(r, &in); err != nil {
			return nil, err
		}
		stripInternal(in)
		delete(in, "starts_at")
		delete(in, "ends_at")
		c := C(r)
		before, err := s.getResource(r.Context(), c, appointmentsRes, chi.URLParam(r, "id"))
		if err != nil {
			return nil, err
		}
		out, err := s.saveResource(r.Context(), c, appointmentsRes, str(before["id"]), in)
		if err == nil && str(out["status"]) == "cancelled" && str(before["status"]) != "cancelled" && out["contact_id"] != nil {
			if contact, e := s.qmap(r.Context(), `select to_jsonb(c) from contacts c where id=$1`, out["contact_id"]); e == nil {
				t, _ := time.Parse(time.RFC3339Nano, str(out["starts_at"]))
				s.SendToContact(r.Context(), c, contact, "whatsapp", fmt.Sprintf("Namaste %s, your appointment at %s on %s is cancelled. Reply to book another time.", str(contact["name"]), c.Tenant.Name, t.In(ist()).Format("2 Jan, 3:04 PM")), "booking cancelled")
			}
		}
		return out, err
	})
	rt.handle("DELETE", "/appointments/{id}", "appointments", "Delete an appointment", func(w http.ResponseWriter, r *http.Request) (any, error) {
		return map[string]any{"ok": true}, s.deleteResource(r.Context(), C(r), appointmentsRes, chi.URLParam(r, "id"))
	}, needs("delete"))

	// 21. Tickets
	ticketsRes.BeforeSave = func(ctx context.Context, c *Ctx, row map[string]any, create bool) error {
		if create {
			var seq int
			if err := s.DB.QueryRow(ctx, `update tenants set ticket_seq=ticket_seq+1 where id=$1 returning ticket_seq`, c.TID()).Scan(&seq); err != nil {
				return err
			}
			row["number"], row["__internal_number"] = fmt.Sprintf("TKT-%04d", seq), true
		}
		if st, ok := row["status"].(string); ok && (st == "resolved" || st == "closed") {
			row["resolved_at"], row["__internal_resolved_at"] = s.Now().UTC().Format(time.RFC3339), true
		}
		return nil
	}
	rt.handle("GET", "/tickets", "tickets", "Complaints and service requests", func(w http.ResponseWriter, r *http.Request) (any, error) {
		return s.listResource(r.Context(), C(r), ticketsRes, r.URL.Query())
	})
	rt.handle("GET", "/tickets/{id}", "tickets", "One ticket with its updates", func(w http.ResponseWriter, r *http.Request) (any, error) {
		c := C(r)
		t, err := s.getResource(r.Context(), c, ticketsRes, chi.URLParam(r, "id"))
		if err != nil {
			return nil, err
		}
		t["updates"], _ = s.qlist(r.Context(), `select * from activities where tenant_id=$1 and meta->>'ticket_id'=$2 order by created_at`, c.TID(), str(t["id"]))
		return t, nil
	})
	rt.handle("POST", "/tickets", "tickets", "Log a complaint (the customer gets the ticket number on WhatsApp)", func(w http.ResponseWriter, r *http.Request) (any, error) {
		in := map[string]any{}
		if err := readJSON(r, &in); err != nil {
			return nil, err
		}
		stripInternal(in)
		c := C(r)
		t, err := s.saveResource(r.Context(), c, ticketsRes, "", in)
		if err != nil {
			return nil, err
		}
		if t["contact_id"] != nil {
			s.logActivity(r.Context(), c, t["contact_id"], nil, "ticket", "Ticket "+str(t["number"])+": "+str(t["subject"]), map[string]any{"ticket_id": t["id"]})
		}
		s.ticketNotify(r.Context(), c, t, "we have noted it and will update you here.")
		s.Emit(r.Context(), c, "ticket.created", t)
		return t, nil
	})
	rt.handle("PATCH", "/tickets/{id}", "tickets", "Update a ticket; status changes are sent to the customer", func(w http.ResponseWriter, r *http.Request) (any, error) {
		in := map[string]any{}
		if err := readJSON(r, &in); err != nil {
			return nil, err
		}
		stripInternal(in)
		c := C(r)
		before, err := s.getResource(r.Context(), c, ticketsRes, chi.URLParam(r, "id"))
		if err != nil {
			return nil, err
		}
		if !c.Can("view_all") {
			delete(in, "owner_id")
		}
		note, _ := in["note"].(string)
		delete(in, "note")
		t, err := s.saveResource(r.Context(), c, ticketsRes, str(before["id"]), in)
		if err != nil {
			return nil, err
		}
		if st := str(t["status"]); st != str(before["status"]) {
			s.logActivity(r.Context(), c, t["contact_id"], nil, "ticket", "Status: "+strings.ReplaceAll(st, "_", " ")+". "+note, map[string]any{"ticket_id": t["id"]})
			if txt, ok := ticketStatusText[st]; ok {
				s.ticketNotify(r.Context(), c, t, txt)
			}
			if st == "resolved" {
				s.Emit(r.Context(), c, "ticket.resolved", t)
			}
		} else if note != "" {
			s.logActivity(r.Context(), c, t["contact_id"], nil, "ticket", note, map[string]any{"ticket_id": t["id"]})
		}
		return t, nil
	})
	rt.handle("DELETE", "/tickets/{id}", "tickets", "Delete a ticket", func(w http.ResponseWriter, r *http.Request) (any, error) {
		return map[string]any{"ok": true}, s.deleteResource(r.Context(), C(r), ticketsRes, chi.URLParam(r, "id"))
	}, needs("delete"))

	// 22. Renewals and AMC
	rt.mountResource(contractsRes)
	rt.handle("GET", "/renewals/upcoming", "renewals", "Contracts ending in the next N days (?days=30), and ones already lapsed", func(w http.ResponseWriter, r *http.Request) (any, error) {
		days := int(num(r.URL.Query().Get("days")))
		if days <= 0 {
			days = 30
		}
		return s.qlist(r.Context(), `select k.*, ct.name as contact_name, ct.phone, (k.end_date - current_date) as days_left from contracts k join contacts ct on ct.id=k.contact_id
			where k.tenant_id=$1 and k.deleted_at is null and k.status='active' and k.end_date <= current_date + $2::int order by k.end_date`, C(r).TID(), days)
	})
	rt.handle("POST", "/contracts/{id}/renew", "renewals", "Renew a contract for another term; can raise the renewal invoice", func(w http.ResponseWriter, r *http.Request) (any, error) {
		var in struct {
			Months      int     `json:"months"`
			AmountPaise int64   `json:"amount_paise"`
			Invoice     bool    `json:"invoice"`
			GSTRate     float64 `json:"gst_rate"`
			HSN         string  `json:"hsn"`
		}
		readJSON(r, &in)
		c := C(r)
		k, err := s.getResource(r.Context(), c, contractsRes, chi.URLParam(r, "id"))
		if err != nil {
			return nil, err
		}
		if str(k["status"]) != "active" && str(k["status"]) != "expired" {
			return nil, BadRequest("Only active or lapsed contracts can be renewed")
		}
		if in.Months <= 0 {
			in.Months = 12
		}
		if in.AmountPaise <= 0 {
			in.AmountPaise = int64(num(k["amount_paise"]))
		}
		oldEnd, _ := time.Parse("2006-01-02", str(k["end_date"]))
		start := oldEnd.AddDate(0, 0, 1)
		end := start.AddDate(0, in.Months, -1)
		nk, err := s.saveResource(r.Context(), c, contractsRes, "", map[string]any{"contact_id": k["contact_id"], "product_id": k["product_id"], "kind": k["kind"], "title": k["title"],
			"start_date": start.Format("2006-01-02"), "end_date": end.Format("2006-01-02"), "amount_paise": in.AmountPaise, "remind_days_before": k["remind_days_before"]})
		if err != nil {
			return nil, err
		}
		s.DB.Exec(r.Context(), `update contracts set status='renewed' where id=$1`, k["id"])
		out := map[string]any{"contract": nk}
		if in.Invoice && c.Flags["invoicing"] && in.AmountPaise > 0 {
			if in.GSTRate == 0 {
				in.GSTRate = 18
			}
			if in.HSN == "" {
				in.HSN = "9987"
			}
			inv, err := s.createDocument(r.Context(), c, DocInput{Kind: "invoice", ContactID: str(k["contact_id"]), Items: []gst.LineInput{{Name: str(k["title"]) + " renewal " + start.Format("Jan 2006") + " to " + end.Format("Jan 2006"),
				HSN: in.HSN, Qty: 1, Unit: "yr", RatePaise: in.AmountPaise, GSTRate: in.GSTRate}}}, "")
			if err != nil {
				return nil, err
			}
			out["invoice"] = inv
		}
		s.logActivity(r.Context(), c, k["contact_id"], nil, "renewal", fmt.Sprintf("%s renewed till %s", str(k["title"]), end.Format("2 Jan 2006")), nil)
		return out, nil
	})
}

// remindRenewals is the daily renewal job for one business.
func (s *Server) remindRenewals(ctx context.Context, c *Ctx) int {
	rows, err := s.DB.Query(ctx, `select to_jsonb(k), to_jsonb(ct) from contracts k join contacts ct on ct.id=k.contact_id where k.tenant_id=$1 and k.deleted_at is null and k.status='active'
		and k.end_date - current_date <= k.remind_days_before and (k.last_reminded_at is null or k.last_reminded_at < now() - interval '7 days')`, c.TID())
	if err != nil {
		return 0
	}
	type pr struct{ k, ct map[string]any }
	var list []pr
	for rows.Next() {
		var p pr
		rows.Scan(&p.k, &p.ct)
		list = append(list, p)
	}
	rows.Close()
	n := 0
	for _, p := range list {
		end, _ := time.Parse("2006-01-02", str(p.k["end_date"]))
		msg := fmt.Sprintf("Namaste %s, your %s with %s ends on %s. Reply YES to renew.", str(p.ct["name"]), str(p.k["title"]), c.Tenant.Name, end.Format("2 Jan 2006"))
		ch := "whatsapp"
		if !c.Flags["whatsapp"] {
			ch = "sms"
		}
		if _, err := s.SendToContact(ctx, c, p.ct, ch, msg, "renewal reminder"); err == nil {
			s.DB.Exec(ctx, `update contracts set last_reminded_at=now() where id=$1`, p.k["id"])
			s.Notify(ctx, c.TID(), nil, "Renewal due: "+str(p.k["title"]), str(p.ct["name"])+" on "+end.Format("2 Jan"), "/renewals")
			n++
		}
	}
	s.DB.Exec(ctx, `update contracts set status='expired' where tenant_id=$1 and status='active' and end_date < current_date - 30`, c.TID())
	return n
}

func sortSlots(s []Slot) { sort.Slice(s, func(i, j int) bool { return s[i].Start.Before(s[j].Start) }) }
