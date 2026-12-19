package api

import (
	"context"
	"encoding/json"
	"fmt"
	"html/template"
	"math"
	"net/http"
	"slices"
	"strings"
	"time"

	"github.com/go-chi/chi/v5"

	"github.com/dukaandesk/api/internal/adapters"
	"github.com/dukaandesk/api/internal/auth"
	"github.com/dukaandesk/api/internal/gst"
)

func jsonMarshal(v any) ([]byte, error) { return json.Marshal(v) }

// settingsOf decodes the business settings.
func settingsOf(t *Tenant) map[string]any {
	m := map[string]any{}
	if t != nil {
		json.Unmarshal(t.Settings, &m)
	}
	return m
}

var productsRes = &Resource{
	Name: "products", Table: "products", Feature: "catalogue", BranchCol: true, Search: []string{"name", "sku", "hsn"}, Filters: []string{"kind", "active", "branch_id"},
	Order: "t.name",
	Cols: []Col{{Name: "name", Kind: "text", Required: true}, {Name: "sku", Kind: "text"}, {Name: "hsn", Kind: "text"}, {Name: "unit", Kind: "text"},
		{Name: "kind", Kind: "text", Enum: []string{"product", "service"}}, {Name: "price_paise", Kind: "bigint"}, {Name: "gst_rate", Kind: "num"},
		{Name: "stock", Kind: "num"}, {Name: "low_stock_at", Kind: "num"}, {Name: "active", Kind: "bool"}, {Name: "branch_id", Kind: "uuid"},
		{Name: "updated_at", Kind: "ts", ReadOnly: true}},
	BeforeSave: func(ctx context.Context, c *Ctx, row map[string]any, create bool) error {
		if r, ok := row["gst_rate"]; ok && r != nil {
			if !validGSTRate(num(r)) {
				return BadRequest("GST rate must be 0, 0.25, 3, 5, 12, 18 or 28")
			}
		}
		return nil
	},
}

func validGSTRate(r float64) bool {
	for _, x := range []float64{0, 0.1, 0.25, 1.5, 3, 5, 6, 12, 18, 28} {
		if r == x {
			return true
		}
	}
	return false
}

var documentsRes = &Resource{
	Name: "documents", Table: "documents", Feature: "invoicing", BranchCol: true, ContactScoped: true, Search: []string{"number", "notes"},
	Filters: []string{"kind", "status", "contact_id", "deal_id", "branch_id"}, Order: "t.created_at desc",
	Cols: []Col{{Name: "notes", Kind: "text"}, {Name: "terms", Kind: "text"}, {Name: "due_date", Kind: "date"}, {Name: "status", Kind: "text"}},
}

var khataRes = &Resource{
	Name: "khata", Table: "khata_entries", Feature: "khata", ContactScoped: true, Filters: []string{"contact_id", "kind"}, Search: []string{"note"}, Order: "t.entry_date desc, t.created_at desc",
	Cols: []Col{{Name: "contact_id", Kind: "uuid", Required: true}, {Name: "kind", Kind: "text", Required: true, Enum: []string{"gave", "got"}},
		{Name: "amount_paise", Kind: "bigint", Required: true}, {Name: "note", Kind: "text"}, {Name: "entry_date", Kind: "date"}, {Name: "due_date", Kind: "date"},
		{Name: "created_by", Kind: "uuid", ReadOnly: true}, {Name: "updated_at", Kind: "ts", ReadOnly: true}},
}

var cashbookRes = &Resource{
	Name: "cashbook", Table: "cashbook", Feature: "cashbook", BranchCol: true, ContactScoped: true, Filters: []string{"direction", "category", "mode", "entry_date", "branch_id"},
	Search: []string{"note", "category"}, Order: "t.entry_date desc, t.created_at desc",
	Cols: []Col{{Name: "entry_date", Kind: "date"}, {Name: "direction", Kind: "text", Required: true, Enum: []string{"in", "out"}},
		{Name: "amount_paise", Kind: "bigint", Required: true}, {Name: "category", Kind: "text"}, {Name: "mode", Kind: "text", Enum: []string{"cash", "upi", "bank", "card", "cheque"}},
		{Name: "note", Kind: "text"}, {Name: "branch_id", Kind: "uuid"}, {Name: "document_id", Kind: "uuid", ReadOnly: true}, {Name: "created_by", Kind: "uuid", ReadOnly: true}},
}

var couponsRes = &Resource{
	Name: "coupons", Table: "coupons", Feature: "loyalty", Search: []string{"code"}, Filters: []string{"active"},
	Cols: []Col{{Name: "code", Kind: "text", Required: true}, {Name: "kind", Kind: "text", Enum: []string{"percent", "flat"}}, {Name: "value", Kind: "bigint", Required: true},
		{Name: "min_order_paise", Kind: "bigint"}, {Name: "valid_till", Kind: "date"}, {Name: "max_uses", Kind: "int"}, {Name: "active", Kind: "bool"}},
	BeforeSave: func(ctx context.Context, c *Ctx, row map[string]any, create bool) error {
		if code, ok := row["code"].(string); ok {
			row["code"] = strings.ToUpper(strings.TrimSpace(code))
		}
		return nil
	},
}

// DocInput is the body for creating or replacing a quote or invoice.
type DocInput struct {
	Kind          string          `json:"kind"`
	ContactID     string          `json:"contact_id"`
	DealID        string          `json:"deal_id"`
	Items         []gst.LineInput `json:"items"`
	IssueDate     string          `json:"issue_date"`
	DueDate       string          `json:"due_date"`
	PlaceOfSupply string          `json:"place_of_supply"`
	Notes         string          `json:"notes"`
	Terms         string          `json:"terms"`
	CouponCode    string          `json:"coupon_code"`
	RedeemPoints  int             `json:"redeem_points"`
	Status        string          `json:"status"` // draft or issued (invoice) / sent (quote)
	BranchID      string          `json:"branch_id"`
}

type Priced struct {
	Totals        gst.Totals `json:"totals"`
	PlaceOfSupply string     `json:"place_of_supply"`
	SellerState   string     `json:"seller_state"`
	CouponCode    string     `json:"coupon_code,omitempty"`
	CouponOffPct  float64    `json:"coupon_off_pct,omitempty"`
	PointsUsed    int        `json:"points_used,omitempty"`
	TotalInWords  string     `json:"total_in_words"`
}

// price fills product details, applies a coupon or loyalty points as an extra line discount,
// and computes GST.
func (s *Server) price(ctx context.Context, c *Ctx, in *DocInput) (*Priced, map[string]any, error) {
	if in.ContactID == "" && in.Status != "preview" {
		return nil, nil, BadRequest("Pick a customer")
	}
	if len(in.Items) == 0 {
		return nil, nil, BadRequest("Add at least one item")
	}
	if len(in.Items) > 200 {
		return nil, nil, BadRequest("An invoice can have up to 200 items")
	}
	if in.RedeemPoints < 0 {
		return nil, nil, BadRequest("Points to redeem can't be negative")
	}
	if len(in.Notes) > 2000 || len(in.Terms) > 2000 {
		return nil, nil, BadRequest("Notes and terms can be up to 2000 characters")
	}
	contact := map[string]any{}
	if in.ContactID != "" {
		ct, err := s.getResource(ctx, c, contactsRes, in.ContactID)
		if err != nil {
			return nil, nil, err
		}
		contact = ct
	}
	for i := range in.Items {
		it := &in.Items[i]
		if it.ProductID != "" && c.Flags["catalogue"] {
			p, err := s.qmap(ctx, `select to_jsonb(p) from products p where id::text=$1 and tenant_id=$2 and deleted_at is null`, it.ProductID, c.TID())
			if err != nil {
				return nil, nil, BadRequest(fmt.Sprintf("Item %d: product not found", i+1))
			}
			if it.Name == "" {
				it.Name = str(p["name"])
			}
			if it.HSN == "" {
				it.HSN = str(p["hsn"])
			}
			if it.Unit == "" {
				it.Unit = str(p["unit"])
			}
			if it.RatePaise == 0 {
				it.RatePaise = int64(num(p["price_paise"]))
			}
			if _, set := p["gst_rate"]; set && it.GSTRate == 0 {
				it.GSTRate = num(p["gst_rate"])
			}
		}
		if strings.TrimSpace(it.Name) == "" || it.Qty <= 0 || it.RatePaise < 0 {
			return nil, nil, BadRequest(fmt.Sprintf("Item %d needs a name, a quantity above 0 and a rate", i+1))
		}
		// Keep amounts in a range where the paise maths can't overflow.
		if it.Qty > 1_000_000 || it.RatePaise > 10_000_000_000 || len(it.Name) > 300 || len(it.HSN) > 12 || len(it.Unit) > 20 {
			return nil, nil, BadRequest(fmt.Sprintf("Item %d: quantity up to 10,00,000 and rate up to ₹10 crore", i+1))
		}
		if !validGSTRate(it.GSTRate) {
			return nil, nil, BadRequest(fmt.Sprintf("Item %d: GST rate %v is not a GST slab", i+1, it.GSTRate))
		}
		if it.DiscountPct < 0 || it.DiscountPct > 100 {
			return nil, nil, BadRequest(fmt.Sprintf("Item %d: discount must be 0 to 100%%", i+1))
		}
	}
	seller := c.Tenant.StateCode
	if in.BranchID != "" {
		var bs *string
		s.DB.QueryRow(ctx, `select state_code from branches where id::text=$1 and tenant_id=$2`, in.BranchID, c.TID()).Scan(&bs)
		if bs != nil && *bs != "" {
			seller = *bs
		}
	}
	pos := in.PlaceOfSupply
	if pos == "" {
		pos = coalesce(str(contact["state_code"]), seller)
	}
	if _, ok := gst.StateCodes[pos]; !ok {
		return nil, nil, BadRequest("Place of supply must be a GST state code like 23 (Madhya Pradesh)")
	}
	out := &Priced{PlaceOfSupply: pos, SellerState: seller}
	extraPct := 0.0
	base := gst.Compute(in.Items, seller, pos, false)
	afterLine := base.TaxablePaise
	if in.CouponCode != "" {
		if !c.Flags["loyalty"] {
			return nil, nil, BadRequest("Coupons are part of Loyalty, which is off")
		}
		cp, err := s.qmap(ctx, `select to_jsonb(k) from coupons k where tenant_id=$1 and code=$2 and deleted_at is null and active`, c.TID(), strings.ToUpper(in.CouponCode))
		if err != nil {
			return nil, nil, BadRequest("Coupon not found")
		}
		if err := couponUsable(cp, afterLine, s.Now()); err != nil {
			return nil, nil, err
		}
		if str(cp["kind"]) == "flat" {
			extraPct = math.Min(100, num(cp["value"])/float64(afterLine)*100)
		} else {
			extraPct = math.Min(100, num(cp["value"]))
		}
		out.CouponCode, out.CouponOffPct = str(cp["code"]), extraPct
	}
	if in.RedeemPoints > 0 {
		if !c.Flags["loyalty"] {
			return nil, nil, BadRequest("Loyalty is off")
		}
		have := int(num(contact["loyalty_points"]))
		if in.RedeemPoints > have {
			return nil, nil, BadRequest(fmt.Sprintf("Customer has only %d points", have))
		}
		val := float64(in.RedeemPoints) * pointValue(c)
		remaining := float64(afterLine) * (1 - extraPct/100)
		if remaining > 0 {
			extraPct = math.Min(100, 100-(remaining-math.Min(val, remaining))/float64(afterLine)*100)
		}
		out.PointsUsed = in.RedeemPoints
	}
	items := make([]gst.LineInput, len(in.Items))
	copy(items, in.Items)
	if extraPct > 0 {
		for i := range items {
			d := items[i].DiscountPct
			items[i].DiscountPct = math.Round((100-(100-d)*(1-extraPct/100))*10000) / 10000
		}
	}
	out.Totals = gst.Compute(items, seller, pos, true)
	out.TotalInWords = gst.AmountInWords(out.Totals.TotalPaise)
	return out, contact, nil
}

func couponUsable(cp map[string]any, orderPaise int64, now time.Time) error {
	if vt := str(cp["valid_till"]); vt != "" {
		if d, err := time.Parse("2006-01-02", vt); err == nil && now.After(d.Add(24*time.Hour)) {
			return BadRequest("This coupon has expired")
		}
	}
	if mu := cp["max_uses"]; mu != nil && num(cp["uses"]) >= num(mu) {
		return BadRequest("This coupon has been used up")
	}
	if float64(orderPaise) < num(cp["min_order_paise"]) {
		return BadRequest("Order is below this coupon's minimum of " + gst.FormatINR(int64(num(cp["min_order_paise"]))))
	}
	return nil
}

func pointValue(c *Ctx) float64 {
	v := num(settingsOf(c.Tenant)["loyalty_point_value_paise"])
	if v <= 0 {
		v = 100
	}
	return v
}

func (s *Server) nextDocNumber(ctx context.Context, c *Ctx, kind string, d time.Time) (string, error) {
	col, prefixKey, def := "invoice_seq", "invoice_prefix", "INV"
	if kind == "quote" {
		col, prefixKey, def = "quote_seq", "quote_prefix", "QT"
	}
	var seq int
	if err := s.DB.QueryRow(ctx, fmt.Sprintf(`update tenants set %s=%s+1 where id=$1 returning %s`, col, col, col), c.TID()).Scan(&seq); err != nil {
		return "", err
	}
	prefix := coalesce(str(settingsOf(c.Tenant)[prefixKey]), def)
	return gst.DocNumber(prefix, seq, d), nil
}

func (s *Server) createDocument(ctx context.Context, c *Ctx, in DocInput, convertedFrom string) (map[string]any, error) {
	if in.Kind != "quote" && in.Kind != "invoice" {
		return nil, BadRequest("kind must be quote or invoice")
	}
	if in.BranchID == "" && c.User.BranchID != nil {
		in.BranchID = *c.User.BranchID
	}
	p, contact, err := s.price(ctx, c, &in)
	if err != nil {
		return nil, err
	}
	if in.DealID != "" {
		if _, err := s.getResource(ctx, c, dealsRes, in.DealID); err != nil {
			return nil, BadRequest("Deal not found")
		}
	}
	issue := s.Now().In(ist())
	if in.IssueDate != "" {
		if d, err := time.Parse("2006-01-02", in.IssueDate); err == nil {
			issue = d
		} else {
			return nil, BadRequest("issue_date must be YYYY-MM-DD")
		}
	}
	status := in.Status
	if in.Kind == "invoice" {
		if status == "" {
			status = "issued"
		}
		if status != "draft" && status != "issued" {
			return nil, BadRequest("A new invoice is draft or issued")
		}
	} else {
		if status == "" {
			status = "draft"
		}
		if status != "draft" && status != "sent" {
			return nil, BadRequest("A new quote is draft or sent")
		}
	}
	due := in.DueDate
	if due == "" && in.Kind == "invoice" {
		days := int(num(settingsOf(c.Tenant)["payment_terms_days"]))
		if days <= 0 {
			days = 15
		}
		due = issue.AddDate(0, 0, days).Format("2006-01-02")
	}
	// Take the coupon use and the points first, atomically, so two invoices at the same
	// moment can't both use the last coupon or spend the same points.
	release := func() {}
	if p.CouponCode != "" {
		tag, err := s.DB.Exec(ctx, `update coupons set uses=uses+1 where tenant_id=$1 and code=$2 and active and deleted_at is null and (max_uses is null or uses < max_uses)`, c.TID(), p.CouponCode)
		if err != nil || tag.RowsAffected() != 1 {
			return nil, BadRequest("This coupon has been used up")
		}
		release = func() {
			s.DB.Exec(context.Background(), `update coupons set uses=greatest(uses-1,0) where tenant_id=$1 and code=$2`, c.TID(), p.CouponCode)
		}
	}
	if p.PointsUsed > 0 {
		if err := s.addPoints(ctx, c.TID(), in.ContactID, -p.PointsUsed, "Redeemed", "pending"); err != nil {
			release()
			return nil, err
		}
		prev := release
		release = func() {
			prev()
			s.addPoints(context.Background(), c.TID(), in.ContactID, p.PointsUsed, "Returned: invoice not made", "")
		}
	}
	number, err := s.nextDocNumber(ctx, c, in.Kind, issue)
	if err != nil {
		release()
		return nil, err
	}
	items, _ := json.Marshal(p.Totals.Items)
	t := p.Totals
	var b []byte
	err = s.DB.QueryRow(ctx, `insert into documents (tenant_id, branch_id, kind, number, contact_id, deal_id, issue_date, due_date, place_of_supply, seller_state, items,
		subtotal_paise, discount_paise, taxable_paise, cgst_paise, sgst_paise, igst_paise, round_off_paise, total_paise, coupon_code, status, notes, terms, converted_from, created_by)
		values ($1, nullif($2,'')::uuid, $3, $4, $5::uuid, nullif($6,'')::uuid, $7::text::date, nullif($8,'')::date, $9, $10, $11::text::jsonb, $12, $13, $14, $15, $16, $17, $18, $19, nullif($20,''), $21, nullif($22,''), nullif($23,''), nullif($24,'')::uuid, $25)
		returning to_jsonb(documents.*)`,
		c.TID(), in.BranchID, in.Kind, number, in.ContactID, in.DealID, issue.Format("2006-01-02"), due, p.PlaceOfSupply, p.SellerState, string(items),
		t.SubtotalPaise, t.DiscountPaise, t.TaxablePaise, t.CGSTPaise, t.SGSTPaise, t.IGSTPaise, t.RoundOffPaise, t.TotalPaise, p.CouponCode, status, in.Notes, in.Terms, convertedFrom, c.UID()).Scan(&b)
	if err != nil {
		release()
		return nil, err
	}
	doc := map[string]any{}
	json.Unmarshal(b, &doc)
	if p.PointsUsed > 0 {
		s.DB.Exec(ctx, `update loyalty_ledger set reason=$3, ref=$4 where id = (select id from loyalty_ledger where tenant_id=$1 and contact_id::text=$2 and ref='pending' order by created_at desc limit 1)`,
			c.TID(), in.ContactID, "Redeemed on "+number, str(doc["id"]))
	}
	kindName := map[string]string{"quote": "Quote", "invoice": "Invoice"}[in.Kind]
	s.logActivity(ctx, c, in.ContactID, nullable(in.DealID), in.Kind, fmt.Sprintf("%s %s for %s", kindName, number, gst.FormatINR(t.TotalPaise)), map[string]any{"document_id": doc["id"]})
	if in.Kind == "invoice" && status == "issued" {
		s.issueInvoice(ctx, c, doc, contact)
	}
	s.Emit(ctx, c, "document.created", doc)
	return doc, nil
}

func ist() *time.Location {
	loc, err := time.LoadLocation("Asia/Kolkata")
	if err != nil {
		return time.FixedZone("IST", 19800)
	}
	return loc
}

// issueInvoice runs the side effects of an issued invoice: stock goes down and owners hear of low stock.
func (s *Server) issueInvoice(ctx context.Context, c *Ctx, doc, contact map[string]any) {
	if c.Flags["catalogue"] {
		var items []gst.Line
		b, _ := json.Marshal(doc["items"])
		json.Unmarshal(b, &items)
		for _, it := range items {
			if it.ProductID == "" {
				continue
			}
			var name string
			var stock float64
			var low *float64
			err := s.DB.QueryRow(ctx, `update products set stock = stock - $3, updated_at=now() where id::text=$1 and tenant_id=$2 and kind='product' returning name, stock::float8, low_stock_at::float8`,
				it.ProductID, c.TID(), it.Qty).Scan(&name, &stock, &low)
			if err == nil && low != nil && stock <= *low {
				s.Notify(ctx, c.TID(), nil, "Low stock: "+name, fmt.Sprintf("Only %v left", stock), "/catalogue")
			}
		}
	}
	if contact != nil && str(contact["type"]) == "lead" {
		s.DB.Exec(ctx, `update contacts set type='customer', updated_at=now() where id=$1`, contact["id"])
	}
	s.Emit(ctx, c, "invoice.created", doc)
}

func (s *Server) docWithContact(ctx context.Context, c *Ctx, id string) (map[string]any, map[string]any, error) {
	doc, err := s.getResource(ctx, c, documentsRes, id)
	if err != nil {
		return nil, nil, err
	}
	contact, err := s.qmap(ctx, `select to_jsonb(c) from contacts c where id=$1`, doc["contact_id"])
	return doc, contact, err
}

// ---- payments ----

func (s *Server) createPaymentLink(ctx context.Context, tenant *Tenant, doc, contact map[string]any) (map[string]any, error) {
	due := int64(num(doc["total_paise"]) - num(doc["paid_paise"]))
	if due <= 0 || (str(doc["status"]) != "issued" && str(doc["status"]) != "partial") {
		return nil, BadRequest("Nothing is due on this invoice")
	}
	// Reuse an open link for the same amount, so a customer can't be sent several links
	// for the same money (and pay twice).
	if p, err := s.qmap(ctx, `select to_jsonb(p) from payments p where tenant_id=$1 and document_id=$2 and status='pending' and provider<>'manual' and amount_paise=$3 and created_at > now() - interval '7 days' order by created_at desc limit 1`, tenant.ID, doc["id"], due); err == nil && len(p) > 0 {
		return p, nil
	}
	s.DB.Exec(ctx, `update payments set status='cancelled' where tenant_id=$1 and document_id=$2 and status='pending' and provider<>'manual'`, tenant.ID, doc["id"])
	st := settingsOf(tenant)
	link, err := s.Ad.Payments.CreateLink(ctx, adapters.PaymentLinkRequest{TenantID: tenant.ID, AmountPaise: due, Purpose: "Invoice " + str(doc["number"]),
		PayeeVPA: str(st["upi_vpa"]), PayeeName: tenant.Name, Reference: str(doc["number"]), CustomerPh: str(contact["phone"])})
	if err != nil {
		return nil, BadRequest(err.Error())
	}
	return s.qmap(ctx, `insert into payments (tenant_id, document_id, contact_id, amount_paise, method, status, provider, provider_ref, link_url, upi_uri)
		values ($1,$2,$3,$4,'upi','pending',$5,$6,$7,$8) returning to_jsonb(payments.*)`, tenant.ID, doc["id"], doc["contact_id"], due, link.Provider, link.ProviderRef, link.URL, link.UPIURI)
}

// applyPayment marks a payment paid and updates the invoice, cashbook and loyalty points.
// It is safe to call twice for the same payment.
func (s *Server) applyPayment(ctx context.Context, tid, paymentID string) (map[string]any, error) {
	tenant, fl, err := s.tenantWithFlags(ctx, tid)
	if err != nil {
		return nil, err
	}
	c := &Ctx{Tenant: tenant, Flags: fl, User: &User{Role: "owner"}}
	var b []byte
	err = s.DB.QueryRow(ctx, `update payments set status='paid', paid_at=coalesce(paid_at, now()) where id::text=$1 and tenant_id=$2 and status in ('pending','failed') returning to_jsonb(payments.*)`, paymentID, tid).Scan(&b)
	if err != nil {
		// already paid: return it unchanged
		return s.qmap(ctx, `select to_jsonb(p) from payments p where id::text=$1 and tenant_id=$2`, paymentID, tid)
	}
	pay := map[string]any{}
	json.Unmarshal(b, &pay)
	amount := int64(num(pay["amount_paise"]))
	var number string
	if pay["document_id"] != nil {
		// Only an open invoice takes a payment, and never more than is due, even when two
		// payments arrive at the same moment.
		err := s.DB.QueryRow(ctx, `update documents set paid_paise = paid_paise + $3, status = case when paid_paise + $3 >= total_paise then 'paid' else 'partial' end
			where id=$1 and tenant_id=$2 and status in ('issued','partial') and paid_paise + $3 <= total_paise returning number`, pay["document_id"], tid, amount).Scan(&number)
		if err != nil {
			if str(pay["provider"]) == "manual" {
				s.DB.Exec(ctx, `update payments set status='cancelled' where id=$1`, pay["id"])
				return nil, Err(409, "overpaid", "That's more than what's still due on this invoice")
			}
			// Money already came in through the provider: keep the record, don't touch the invoice, tell the owner.
			s.DB.QueryRow(ctx, `select number from documents where id=$1`, pay["document_id"]).Scan(&number)
			s.Notify(ctx, tid, nil, "Extra payment received "+gst.FormatINR(amount), "Invoice "+number+" was already paid or cancelled. Refund it or keep it as credit.", "/payments")
		}
	}
	if fl["cashbook"] {
		mode := str(pay["method"])
		s.DB.Exec(ctx, `insert into cashbook (tenant_id, direction, amount_paise, category, mode, note, document_id) values ($1,'in',$2,'sales',$3,$4,$5)`,
			tid, amount, mode, strings.TrimSpace("Payment "+number), pay["document_id"])
	}
	if fl["loyalty"] && pay["contact_id"] != nil {
		per := num(settingsOf(tenant)["loyalty_points_per_100"])
		if pts := int(float64(amount) / 10000 * per); pts > 0 {
			s.addPoints(ctx, tid, str(pay["contact_id"]), pts, "Earned on payment "+number, str(pay["id"]))
		}
	}
	if pay["contact_id"] != nil {
		s.logActivity(ctx, c, pay["contact_id"], nil, "payment", fmt.Sprintf("Paid %s by %s %s", gst.FormatINR(amount), str(pay["method"]), number), map[string]any{"payment_id": pay["id"]})
	}
	s.Notify(ctx, tid, nil, "Payment received "+gst.FormatINR(amount), number, "/payments")
	s.Emit(ctx, c, "payment.received", pay)
	return pay, nil
}

// ---- khata, loyalty ----

func (s *Server) afterKhata(ctx context.Context, c *Ctx, e map[string]any) {
	verb := map[string]string{"gave": "You gave", "got": "You got"}[str(e["kind"])]
	s.logActivity(ctx, c, e["contact_id"], nil, "khata", fmt.Sprintf("%s %s %s", verb, gst.FormatINR(int64(num(e["amount_paise"]))), str(e["note"])), nil)
	s.Emit(ctx, c, "khata.entry", e)
}

func (s *Server) khataBalance(ctx context.Context, tid, contactID string) int64 {
	var bal int64
	s.DB.QueryRow(ctx, `select coalesce(sum(case when kind='gave' then amount_paise else -amount_paise end),0) from khata_entries where tenant_id=$1 and contact_id::text=$2 and deleted_at is null`, tid, contactID).Scan(&bal)
	return bal
}

func (s *Server) addPoints(ctx context.Context, tid, contactID string, points int, reason, ref string) error {
	if points == 0 || contactID == "" {
		return nil
	}
	tx, err := s.DB.Begin(ctx)
	if err != nil {
		return err
	}
	defer tx.Rollback(ctx)
	var have int
	if err := tx.QueryRow(ctx, `select loyalty_points from contacts where id::text=$1 and tenant_id=$2 for update`, contactID, tid).Scan(&have); err != nil {
		return err
	}
	if have+points < 0 {
		return BadRequest(fmt.Sprintf("Only %d points available", have))
	}
	if _, err := tx.Exec(ctx, `insert into loyalty_ledger (tenant_id, contact_id, points, reason, ref) values ($1,$2::text::uuid,$3,$4,nullif($5,''))`, tid, contactID, points, reason, ref); err != nil {
		return err
	}
	if _, err := tx.Exec(ctx, `update contacts set loyalty_points = loyalty_points + $3 where id::text=$1 and tenant_id=$2`, contactID, tid, points); err != nil {
		return err
	}
	return tx.Commit(ctx)
}

func (s *Server) mountMoney(rt *router) {
	// 7. Catalogue
	rt.mountResource(productsRes)
	rt.handle("GET", "/products-low-stock", "catalogue", "Products at or below their low-stock level", func(w http.ResponseWriter, r *http.Request) (any, error) {
		return s.qlist(r.Context(), `select * from products where tenant_id=$1 and deleted_at is null and kind='product' and low_stock_at is not null and stock <= low_stock_at order by name`, C(r).TID())
	})
	rt.handle("POST", "/products/{id}/stock", "catalogue", "Add or remove stock (positive or negative quantity)", func(w http.ResponseWriter, r *http.Request) (any, error) {
		var in struct {
			Qty  float64 `json:"qty"`
			Note string  `json:"note"`
		}
		if err := readJSON(r, &in); err != nil {
			return nil, err
		}
		c := C(r)
		out, err := s.qmap(r.Context(), `update products set stock = stock + $3, updated_at=now() where id::text=$1 and tenant_id=$2 and deleted_at is null returning to_jsonb(products.*)`, chi.URLParam(r, "id"), c.TID(), in.Qty)
		if err == nil {
			s.Audit(r.Context(), c, "stock.adjust", "products", chi.URLParam(r, "id"), in)
		}
		return withStatus(200, out), err
	})

	// 5. Quotes and GST invoices
	rt.handle("GET", "/documents", "invoicing", "List quotes and invoices (?kind=invoice&status=partial)", func(w http.ResponseWriter, r *http.Request) (any, error) {
		return s.listResource(r.Context(), C(r), documentsRes, r.URL.Query())
	})
	rt.handle("GET", "/documents/{id}", "invoicing", "One quote or invoice with its customer and payments", func(w http.ResponseWriter, r *http.Request) (any, error) {
		doc, contact, err := s.docWithContact(r.Context(), C(r), chi.URLParam(r, "id"))
		if err != nil {
			return nil, err
		}
		pays, _ := s.qlist(r.Context(), `select * from payments where document_id=$1 order by created_at`, doc["id"])
		doc["contact"], doc["payments"] = contact, pays
		doc["total_in_words"] = gst.AmountInWords(int64(num(doc["total_paise"])))
		return doc, nil
	})
	rt.handle("POST", "/documents/preview", "invoicing", "Work out GST and totals without saving", func(w http.ResponseWriter, r *http.Request) (any, error) {
		var in DocInput
		if err := readJSON(r, &in); err != nil {
			return nil, err
		}
		in.Status = "preview" // a preview may be asked for before a customer is picked
		in.RedeemPoints = 0
		p, _, err := s.price(r.Context(), C(r), &in)
		return withStatus(200, p), err
	}, body(DocInput{Kind: "invoice", ContactID: "uuid", Items: []gst.LineInput{{Name: "LED TV 43in", HSN: "8528", Qty: 1, RatePaise: 2899000, GSTRate: 18}}}))
	rt.handle("POST", "/documents", "invoicing", "Create a quote or GST invoice (numbers follow the financial year)", func(w http.ResponseWriter, r *http.Request) (any, error) {
		var in DocInput
		if err := readJSON(r, &in); err != nil {
			return nil, err
		}
		return s.createDocument(r.Context(), C(r), in, "")
	}, body(DocInput{Kind: "invoice", ContactID: "uuid", Items: []gst.LineInput{{Name: "LED TV 43in", HSN: "8528", Qty: 1, RatePaise: 2899000, GSTRate: 18}}}))
	rt.handle("PATCH", "/documents/{id}", "invoicing", "Change notes, terms, due date or status (issue a draft, accept or reject a quote, cancel an invoice)", func(w http.ResponseWriter, r *http.Request) (any, error) {
		c := C(r)
		in := map[string]any{}
		if err := readJSON(r, &in); err != nil {
			return nil, err
		}
		doc, contact, err := s.docWithContact(r.Context(), c, chi.URLParam(r, "id"))
		if err != nil {
			return nil, err
		}
		next, _ := in["status"].(string)
		cur := str(doc["status"])
		if next != "" && next != cur {
			allowed := map[string][]string{
				"quote:draft": {"sent", "accepted", "rejected"}, "quote:sent": {"accepted", "rejected"}, "quote:accepted": {"rejected"},
				"invoice:draft": {"issued", "cancelled"}, "invoice:issued": {"cancelled"}, "invoice:partial": {}, "invoice:paid": {},
			}[str(doc["kind"])+":"+cur]
			ok := false
			for _, a := range allowed {
				ok = ok || a == next
			}
			if !ok {
				return nil, BadRequest(fmt.Sprintf("Can't change a %s %s to %s", cur, str(doc["kind"]), next))
			}
			if next == "cancelled" && !c.Can(auth.ActDelete) {
				return nil, Forbidden("Only owners and admins can cancel invoices")
			}
		}
		out, err := s.saveResource(r.Context(), c, documentsRes, str(doc["id"]), in)
		if err != nil {
			return nil, err
		}
		if next == "issued" && cur == "draft" {
			s.issueInvoice(r.Context(), c, out, contact)
		}
		if next != "" && next != cur {
			s.Audit(r.Context(), c, "document."+next, "documents", str(doc["id"]), map[string]any{"from": cur})
		}
		return out, nil
	})
	rt.handle("POST", "/documents/{id}/convert", "invoicing", "Turn a quote into an invoice", func(w http.ResponseWriter, r *http.Request) (any, error) {
		c := C(r)
		doc, _, err := s.docWithContact(r.Context(), c, chi.URLParam(r, "id"))
		if err != nil {
			return nil, err
		}
		if str(doc["kind"]) != "quote" || str(doc["status"]) == "converted" || str(doc["status"]) == "rejected" {
			return nil, BadRequest("Only an open quote can become an invoice")
		}
		var items []gst.LineInput
		b, _ := json.Marshal(doc["items"])
		json.Unmarshal(b, &items)
		inv, err := s.createDocument(r.Context(), c, DocInput{Kind: "invoice", ContactID: str(doc["contact_id"]), DealID: str(doc["deal_id"]), Items: items,
			PlaceOfSupply: str(doc["place_of_supply"]), Notes: str(doc["notes"]), Terms: str(doc["terms"]), BranchID: str(doc["branch_id"])}, str(doc["id"]))
		if err != nil {
			return nil, err
		}
		s.DB.Exec(r.Context(), `update documents set status='converted' where id=$1`, doc["id"])
		return inv, nil
	})
	rt.handle("GET", "/documents/{id}/print", "invoicing", "Printable GST invoice or quote (HTML, also used by the desktop app to print)", func(w http.ResponseWriter, r *http.Request) (any, error) {
		c := C(r)
		doc, contact, err := s.docWithContact(r.Context(), c, chi.URLParam(r, "id"))
		if err != nil {
			return nil, err
		}
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		return nil, s.renderDocument(w, c.Tenant, doc, contact)
	})
	rt.handle("POST", "/documents/{id}/send", "invoicing", "Send the quote or invoice to the customer on WhatsApp, with a pay link when payments are on", func(w http.ResponseWriter, r *http.Request) (any, error) {
		c := C(r)
		if !c.Flags["whatsapp"] {
			return nil, Err(403, "feature_off", "WhatsApp inbox is off, so I can't send from here. Use Print or the share link instead.")
		}
		doc, contact, err := s.docWithContact(r.Context(), c, chi.URLParam(r, "id"))
		if err != nil {
			return nil, err
		}
		link := ""
		if str(doc["kind"]) == "invoice" && c.Flags["payments"] && num(doc["total_paise"]) > num(doc["paid_paise"]) {
			if p, err := s.createPaymentLink(r.Context(), c.Tenant, doc, contact); err == nil {
				link = str(p["link_url"])
			}
		}
		view := ""
		if c.Flags["customer_portal"] {
			view = s.portalURL(r.Context(), contact)
		}
		label := map[string]string{"quote": "quote", "invoice": "invoice"}[str(doc["kind"])]
		msg := fmt.Sprintf("Namaste %s, your %s %s from %s is for %s.", str(contact["name"]), label, str(doc["number"]), c.Tenant.Name, gst.FormatINR(int64(num(doc["total_paise"]))))
		if view != "" {
			msg += " View it: " + view
		}
		if link != "" {
			msg += " Pay by UPI: " + link
		}
		out, err := s.SendToContact(r.Context(), c, contact, "whatsapp", msg, label)
		if err != nil {
			return nil, err
		}
		if str(doc["kind"]) == "quote" && str(doc["status"]) == "draft" {
			s.DB.Exec(r.Context(), `update documents set status='sent' where id=$1`, doc["id"])
		}
		return withStatus(200, map[string]any{"message": out, "payment_link": link, "portal_link": view}), nil
	})
	rt.handle("GET", "/hsn-codes", "invoicing", "Common HSN/SAC codes with their usual GST rate", func(w http.ResponseWriter, r *http.Request) (any, error) {
		return commonHSN, nil
	})

	// 6. Payments and dues
	rt.handle("POST", "/contacts/{id}/portal-link", "customer_portal", "Make a new customer page link (the old one stops working); send:true also sends it to the customer", func(w http.ResponseWriter, r *http.Request) (any, error) {
		var in struct {
			Send bool `json:"send"`
		}
		readJSON(r, &in)
		c := C(r)
		contact, err := s.getResource(r.Context(), c, contactsRes, chi.URLParam(r, "id"))
		if err != nil {
			return nil, err
		}
		if in.Send {
			link, err := s.sendPortalLink(r.Context(), c, contact)
			return withStatus(200, map[string]any{"url": link, "sent": err == nil}), nil
		}
		tok := s.rotatePortalToken(r.Context(), c.TID(), str(contact["id"]))
		s.Audit(r.Context(), c, "portal.link_rotated", "contact", str(contact["id"]), nil)
		return withStatus(200, map[string]any{"url": strings.TrimRight(s.Cfg.PublicBaseURL, "/") + "/portal/" + tok, "sent": false}), nil
	})
	rt.handle("GET", "/payments", "payments", "Payments received and pending", func(w http.ResponseWriter, r *http.Request) (any, error) {
		q := r.URL.Query()
		c := C(r)
		args := []any{c.TID()}
		where := "p.tenant_id=$1"
		if !c.Can(auth.ActViewAll) {
			args = append(args, c.UID())
			where += fmt.Sprintf(" and p.contact_id in (select id from contacts where owner_id=$%d)", len(args))
		}
		if st := q.Get("status"); st != "" {
			args = append(args, st)
			where += fmt.Sprintf(" and p.status=$%d", len(args))
		}
		if ct := q.Get("contact_id"); ct != "" {
			args = append(args, ct)
			where += fmt.Sprintf(" and p.contact_id::text=$%d", len(args))
		}
		return s.qlist(r.Context(), `select p.*, d.number, ct.name as contact_name from payments p left join documents d on d.id=p.document_id left join contacts ct on ct.id=p.contact_id where `+where+` order by p.created_at desc limit 500`, args...)
	})
	rt.handle("POST", "/documents/{id}/payment-link", "payments", "Make a UPI payment link and QR for what's due", func(w http.ResponseWriter, r *http.Request) (any, error) {
		c := C(r)
		doc, contact, err := s.docWithContact(r.Context(), c, chi.URLParam(r, "id"))
		if err != nil {
			return nil, err
		}
		if str(doc["kind"]) != "invoice" || str(doc["status"]) == "draft" || str(doc["status"]) == "cancelled" {
			return nil, BadRequest("Payment links are for issued invoices")
		}
		return s.createPaymentLink(r.Context(), c.Tenant, doc, contact)
	})
	rt.handle("POST", "/payments", "payments", "Record a payment taken by cash, UPI, bank, card or cheque", func(w http.ResponseWriter, r *http.Request) (any, error) {
		var in struct {
			DocumentID  string `json:"document_id"`
			ContactID   string `json:"contact_id"`
			AmountPaise int64  `json:"amount_paise"`
			Method      string `json:"method"`
			Reference   string `json:"reference"`
		}
		if err := readJSON(r, &in); err != nil {
			return nil, err
		}
		c := C(r)
		if in.AmountPaise <= 0 {
			return nil, BadRequest("Amount must be more than zero")
		}
		if in.DocumentID != "" {
			doc, err := s.getResource(r.Context(), c, documentsRes, in.DocumentID)
			if err != nil {
				return nil, err
			}
			if str(doc["kind"]) != "invoice" || str(doc["status"]) == "cancelled" || str(doc["status"]) == "draft" {
				return nil, BadRequest("Payments go against issued invoices")
			}
			if due := int64(num(doc["total_paise"]) - num(doc["paid_paise"])); in.AmountPaise > due {
				return nil, BadRequest("That's more than the " + gst.FormatINR(due) + " due")
			}
			in.ContactID = str(doc["contact_id"])
		} else if in.ContactID == "" {
			return nil, BadRequest("Pick an invoice or a customer")
		} else if _, err := s.getResource(r.Context(), c, contactsRes, in.ContactID); err != nil {
			return nil, BadRequest("Customer not found")
		}
		if !slices.Contains([]string{"cash", "upi", "bank", "card", "cheque"}, in.Method) && in.Method != "" {
			return nil, BadRequest("method is cash, upi, bank, card or cheque")
		}
		if in.Method == "" {
			in.Method = "cash"
		}
		ref := ""
		if in.Reference != "" {
			ref = "manual:" + c.TID() + ":" + in.Reference
		}
		var id string
		if err := s.DB.QueryRow(r.Context(), `insert into payments (tenant_id, document_id, contact_id, amount_paise, method, status, provider, provider_ref) values ($1, nullif($2,'')::uuid, $3::uuid, $4, $5, 'pending', 'manual', nullif($6,'')) returning id`,
			c.TID(), in.DocumentID, in.ContactID, in.AmountPaise, in.Method, ref).Scan(&id); err != nil {
			return nil, err
		}
		s.Audit(r.Context(), c, "payment.recorded", "payments", id, in)
		return s.applyPayment(r.Context(), c.TID(), id)
	})
	rt.handle("GET", "/dues", "payments", "Unpaid invoices with how many days they are overdue", func(w http.ResponseWriter, r *http.Request) (any, error) {
		return s.qlist(r.Context(), `select d.id, d.number, d.issue_date, d.due_date, d.total_paise, d.paid_paise, d.total_paise-d.paid_paise as due_paise, d.last_reminded_at,
			greatest(0, current_date - d.due_date) as days_overdue, ct.id as contact_id, ct.name as contact_name, ct.phone
			from documents d join contacts ct on ct.id=d.contact_id where d.tenant_id=$1 and d.kind='invoice' and d.deleted_at is null and d.status in ('issued','partial')
			and ($2 or ct.owner_id::text=$3 or d.created_by::text=$3)
			order by d.due_date nulls last`, C(r).TID(), C(r).Can(auth.ActViewAll), C(r).UID())
	})
	rt.handle("POST", "/dues/remind", "payments", "Send payment reminders with a pay link (all overdue, or the invoice ids given)", func(w http.ResponseWriter, r *http.Request) (any, error) {
		var in struct {
			DocumentIDs []string `json:"document_ids"`
		}
		readJSON(r, &in)
		n, err := s.remindDues(r.Context(), C(r), in.DocumentIDs, false)
		return withStatus(200, map[string]any{"reminded": n}), err
	})

	// 24. Khata
	khataRes.BeforeSave = func(ctx context.Context, c *Ctx, row map[string]any, create bool) error {
		if create {
			row["created_by"], row["__internal_created_by"] = c.UID(), true
			if _, err := s.getResource(ctx, c, contactsRes, str(row["contact_id"])); err != nil {
				return BadRequest("Customer not found")
			}
		}
		return nil
	}
	khataRes.AfterSave = func(ctx context.Context, c *Ctx, e map[string]any, create bool) {}
	rt.handle("POST", "/khata", "khata", "Add a khata entry: you gave (udhaar) or you got (payment)", func(w http.ResponseWriter, r *http.Request) (any, error) {
		in := map[string]any{}
		if err := readJSON(r, &in); err != nil {
			return nil, err
		}
		stripInternal(in)
		c := C(r)
		e, err := s.saveResource(r.Context(), c, khataRes, "", in)
		if err != nil {
			return nil, err
		}
		s.afterKhata(r.Context(), c, e)
		e["balance_paise"] = s.khataBalance(r.Context(), c.TID(), str(e["contact_id"]))
		return e, nil
	}, body(map[string]any{"contact_id": "uuid", "kind": "gave", "amount_paise": 150000, "note": "2 bulbs"}))
	rt.handle("GET", "/khata", "khata", "Khata entries", func(w http.ResponseWriter, r *http.Request) (any, error) {
		return s.listResource(r.Context(), C(r), khataRes, r.URL.Query())
	})
	rt.handle("DELETE", "/khata/{id}", "khata", "Remove a khata entry", func(w http.ResponseWriter, r *http.Request) (any, error) {
		return map[string]any{"ok": true}, s.deleteResource(r.Context(), C(r), khataRes, chi.URLParam(r, "id"))
	}, needs(auth.ActDelete))
	rt.handle("GET", "/khata/balances", "khata", "What each customer owes you (positive) or you owe them (negative)", func(w http.ResponseWriter, r *http.Request) (any, error) {
		return s.qlist(r.Context(), `select ct.id as contact_id, ct.name, ct.phone, sum(case when k.kind='gave' then k.amount_paise else -k.amount_paise end) as balance_paise,
			max(k.entry_date) as last_entry, min(k.due_date) filter (where k.kind='gave') as earliest_due
			from khata_entries k join contacts ct on ct.id=k.contact_id where k.tenant_id=$1 and k.deleted_at is null and ($2 or ct.owner_id::text=$3) group by ct.id having sum(case when k.kind='gave' then k.amount_paise else -k.amount_paise end) <> 0
			order by 4 desc`, C(r).TID(), C(r).Can(auth.ActViewAll), C(r).UID())
	})
	rt.handle("GET", "/contacts/{id}/khata", "khata", "One customer's khata with running balance", func(w http.ResponseWriter, r *http.Request) (any, error) {
		c := C(r)
		id := chi.URLParam(r, "id")
		if _, err := s.getResource(r.Context(), c, contactsRes, id); err != nil {
			return nil, err
		}
		entries, err := s.qjson(r.Context(), `select coalesce(jsonb_agg(x order by x.entry_date, x.created_at),'[]') from (select k.*, sum(case when kind='gave' then amount_paise else -amount_paise end) over (order by entry_date, created_at) as running_paise
			from khata_entries k where tenant_id=$1 and contact_id::text=$2 and deleted_at is null) x`, c.TID(), id)
		if err != nil {
			return nil, err
		}
		return map[string]any{"entries": entries, "balance_paise": s.khataBalance(r.Context(), c.TID(), id)}, nil
	})
	rt.handle("POST", "/contacts/{id}/khata/remind", "khata", "Send a WhatsApp reminder of what's due, with a UPI link", func(w http.ResponseWriter, r *http.Request) (any, error) {
		c := C(r)
		contact, err := s.getResource(r.Context(), c, contactsRes, chi.URLParam(r, "id"))
		if err != nil {
			return nil, err
		}
		bal := s.khataBalance(r.Context(), c.TID(), str(contact["id"]))
		if bal <= 0 {
			return nil, BadRequest("Nothing is due from this customer")
		}
		upi := adapters.UPIURI(str(settingsOf(c.Tenant)["upi_vpa"]), c.Tenant.Name, bal, "", "Khata "+c.Tenant.Name)
		msg := fmt.Sprintf("Namaste %s, %s due at %s. Pay by UPI: %s", str(contact["name"]), gst.FormatINR(bal), c.Tenant.Name, upi)
		ch := "whatsapp"
		if !c.Flags["whatsapp"] {
			ch = "sms"
		}
		out, err := s.SendToContact(r.Context(), c, contact, ch, msg, "khata reminder")
		return withStatus(200, map[string]any{"message": out, "balance_paise": bal, "upi_uri": upi}), err
	})

	// 23. Cashbook
	cashbookRes.BeforeSave = func(ctx context.Context, c *Ctx, row map[string]any, create bool) error {
		if create {
			row["created_by"], row["__internal_created_by"] = c.UID(), true
		}
		return nil
	}
	rt.mountResource(cashbookRes)
	rt.handle("GET", "/cashbook-summary", "cashbook", "Opening, in, out and closing cash for a day (?date=YYYY-MM-DD), by category and mode", func(w http.ResponseWriter, r *http.Request) (any, error) {
		c := C(r)
		day := r.URL.Query().Get("date")
		if day == "" {
			day = s.Now().In(ist()).Format("2006-01-02")
		}
		return s.qjson(r.Context(), `select jsonb_build_object('date', $2::text,
			'opening_paise', coalesce((select sum(case when direction='in' then amount_paise else -amount_paise end) from cashbook where tenant_id=$1 and deleted_at is null and entry_date < $2::text::date),0),
			'in_paise', coalesce((select sum(amount_paise) from cashbook where tenant_id=$1 and deleted_at is null and entry_date=$2::text::date and direction='in'),0),
			'out_paise', coalesce((select sum(amount_paise) from cashbook where tenant_id=$1 and deleted_at is null and entry_date=$2::text::date and direction='out'),0),
			'by_category', coalesce((select jsonb_agg(x) from (select category, direction, sum(amount_paise) as amount_paise from cashbook where tenant_id=$1 and deleted_at is null and entry_date=$2::text::date group by 1,2) x),'[]'),
			'by_mode', coalesce((select jsonb_agg(x) from (select mode, direction, sum(amount_paise) as amount_paise from cashbook where tenant_id=$1 and deleted_at is null and entry_date=$2::text::date group by 1,2) x),'[]'))`, c.TID(), day)
	})

	// 25. Loyalty, referrals and coupons
	rt.mountResource(couponsRes)
	rt.handle("POST", "/coupons/validate", "loyalty", "Check a coupon against an order amount", func(w http.ResponseWriter, r *http.Request) (any, error) {
		var in struct {
			Code        string `json:"code"`
			AmountPaise int64  `json:"amount_paise"`
		}
		if err := readJSON(r, &in); err != nil {
			return nil, err
		}
		cp, err := s.qmap(r.Context(), `select to_jsonb(k) from coupons k where tenant_id=$1 and code=$2 and deleted_at is null and active`, C(r).TID(), strings.ToUpper(in.Code))
		if err != nil {
			return nil, BadRequest("Coupon not found")
		}
		if err := couponUsable(cp, in.AmountPaise, s.Now()); err != nil {
			return nil, err
		}
		off := int64(num(cp["value"]))
		if str(cp["kind"]) == "percent" {
			off = int64(math.Floor(float64(in.AmountPaise)*num(cp["value"])/100 + 0.5))
		}
		if off > in.AmountPaise {
			off = in.AmountPaise
		}
		return withStatus(200, map[string]any{"coupon": cp, "discount_paise": off}), nil
	})
	rt.handle("GET", "/contacts/{id}/loyalty", "loyalty", "Points balance, history and referral code", func(w http.ResponseWriter, r *http.Request) (any, error) {
		c := C(r)
		contact, err := s.getResource(r.Context(), c, contactsRes, chi.URLParam(r, "id"))
		if err != nil {
			return nil, err
		}
		code := str(contact["referral_code"])
		if code == "" {
			code = strings.ToUpper(adapters.RandToken(3))
			s.DB.Exec(r.Context(), `update contacts set referral_code=$2 where id=$1`, contact["id"], code)
		}
		hist, _ := s.qlist(r.Context(), `select * from loyalty_ledger where tenant_id=$1 and contact_id=$2 order by created_at desc limit 100`, c.TID(), contact["id"])
		refs, _ := s.qlist(r.Context(), `select id, name, created_at, type from contacts where tenant_id=$1 and referred_by=$2 and deleted_at is null`, c.TID(), contact["id"])
		return map[string]any{"points": contact["loyalty_points"], "point_value_paise": pointValue(c), "history": hist, "referral_code": code, "referrals": refs}, nil
	})
	rt.handle("POST", "/loyalty/adjust", "loyalty", "Give or take points by hand", func(w http.ResponseWriter, r *http.Request) (any, error) {
		var in struct {
			ContactID string `json:"contact_id"`
			Points    int    `json:"points"`
			Reason    string `json:"reason"`
		}
		if err := readJSON(r, &in); err != nil {
			return nil, err
		}
		c := C(r)
		if _, err := s.getResource(r.Context(), c, contactsRes, in.ContactID); err != nil {
			return nil, err
		}
		if err := s.addPoints(r.Context(), c.TID(), in.ContactID, in.Points, coalesce(in.Reason, "Adjusted"), ""); err != nil {
			return nil, err
		}
		s.Audit(r.Context(), c, "loyalty.adjust", "contacts", in.ContactID, in)
		return withStatus(200, map[string]any{"ok": true}), nil
	}, needs(auth.ActViewAll))
	rt.handle("POST", "/referrals", "loyalty", "Link a new customer to whoever referred them (by referral code); both get points", func(w http.ResponseWriter, r *http.Request) (any, error) {
		var in struct {
			ContactID    string `json:"contact_id"`
			ReferralCode string `json:"referral_code"`
		}
		if err := readJSON(r, &in); err != nil {
			return nil, err
		}
		c := C(r)
		var referrer string
		if err := s.DB.QueryRow(r.Context(), `select id from contacts where tenant_id=$1 and referral_code=$2 and deleted_at is null`, c.TID(), strings.ToUpper(in.ReferralCode)).Scan(&referrer); err != nil {
			return nil, BadRequest("Referral code not found")
		}
		if referrer == in.ContactID {
			return nil, BadRequest("A customer can't refer themselves")
		}
		tag, err := s.DB.Exec(r.Context(), `update contacts set referred_by=$3 where id::text=$1 and tenant_id=$2 and referred_by is null`, in.ContactID, c.TID(), referrer)
		if err != nil {
			return nil, err
		}
		if tag.RowsAffected() == 0 {
			return nil, BadRequest("This customer already has a referrer, or wasn't found")
		}
		pts := int(num(settingsOf(c.Tenant)["referral_points"]))
		if pts <= 0 {
			pts = 50
		}
		s.addPoints(r.Context(), c.TID(), referrer, pts, "Referral bonus", in.ContactID)
		s.addPoints(r.Context(), c.TID(), in.ContactID, pts, "Welcome bonus (referred)", referrer)
		return withStatus(200, map[string]any{"referrer_id": referrer, "points_each": pts}), nil
	})
}

// remindDues sends reminders for overdue invoices. auto=true is the daily job: it skips
// invoices reminded within the last dues_reminder_days.
func (s *Server) remindDues(ctx context.Context, c *Ctx, ids []string, auto bool) (int, error) {
	every := int(num(settingsOf(c.Tenant)["dues_reminder_days"]))
	if every <= 0 {
		every = 3
	}
	args := []any{c.TID()}
	where := "d.tenant_id=$1 and d.kind='invoice' and d.deleted_at is null and d.status in ('issued','partial')"
	if len(ids) > 0 {
		args = append(args, ids)
		where += fmt.Sprintf(" and d.id::text = any($%d::text[])", len(args))
	} else {
		where += " and d.due_date < current_date"
	}
	if auto {
		args = append(args, every)
		where += fmt.Sprintf(" and (d.last_reminded_at is null or d.last_reminded_at < now() - make_interval(days => $%d))", len(args))
	}
	rows, err := s.DB.Query(ctx, `select to_jsonb(d), to_jsonb(ct) from documents d join contacts ct on ct.id=d.contact_id where `+where+` limit 500`, args...)
	if err != nil {
		return 0, err
	}
	type pair struct{ doc, contact map[string]any }
	var list []pair
	for rows.Next() {
		var p pair
		rows.Scan(&p.doc, &p.contact)
		list = append(list, p)
	}
	rows.Close()
	var tpl string
	s.DB.QueryRow(ctx, `select body from message_templates where tenant_id=$1 and name='Payment reminder' and deleted_at is null limit 1`, c.TID()).Scan(&tpl)
	if tpl == "" {
		tpl = "Namaste {{name}}, {{amount}} is due on invoice {{number}} from {{business}}. Pay here: {{link}}"
	}
	n := 0
	for _, p := range list {
		link := ""
		if pl, err := s.createPaymentLink(ctx, c.Tenant, p.doc, p.contact); err == nil {
			link = str(pl["link_url"])
		}
		msg := Render(tpl, map[string]any{"name": p.contact["name"], "amount": gst.FormatINR(int64(num(p.doc["total_paise"]) - num(p.doc["paid_paise"]))),
			"number": p.doc["number"], "business": c.Tenant.Name, "link": link})
		ch := "whatsapp"
		if !c.Flags["whatsapp"] {
			ch = "sms"
		}
		if _, err := s.SendToContact(ctx, c, p.contact, ch, msg, "payment reminder"); err == nil {
			s.DB.Exec(ctx, `update documents set last_reminded_at=now() where id=$1`, p.doc["id"])
			n++
		}
	}
	return n, nil
}

var commonHSN = []map[string]any{
	{"code": "8528", "name": "Televisions and monitors", "gst_rate": 18}, {"code": "8418", "name": "Refrigerators", "gst_rate": 18},
	{"code": "8415", "name": "Air conditioners", "gst_rate": 28}, {"code": "8516", "name": "Water heaters, irons, microwaves", "gst_rate": 18},
	{"code": "8517", "name": "Mobile phones", "gst_rate": 18}, {"code": "8471", "name": "Computers and laptops", "gst_rate": 18},
	{"code": "8539", "name": "LED bulbs and lamps", "gst_rate": 12}, {"code": "8544", "name": "Wires and cables", "gst_rate": 18},
	{"code": "1006", "name": "Rice", "gst_rate": 5}, {"code": "0401", "name": "Milk", "gst_rate": 0}, {"code": "3004", "name": "Medicines", "gst_rate": 12},
	{"code": "6109", "name": "T-shirts", "gst_rate": 5}, {"code": "9983", "name": "Professional and technical services (SAC)", "gst_rate": 18},
	{"code": "9987", "name": "Repair and maintenance services (SAC)", "gst_rate": 18}, {"code": "9992", "name": "Education services (SAC)", "gst_rate": 18},
	{"code": "9993", "name": "Health services (SAC)", "gst_rate": 0}, {"code": "9997", "name": "Salon and beauty services (SAC)", "gst_rate": 18},
	{"code": "9972", "name": "Real estate services (SAC)", "gst_rate": 18}, {"code": "9985", "name": "Travel and tour services (SAC)", "gst_rate": 5},
}

var docTpl = template.Must(template.New("doc").Funcs(template.FuncMap{
	"inr":   func(v any) string { return gst.FormatINR(int64(num(v))) },
	"words": func(v any) string { return gst.AmountInWords(int64(num(v))) },
	"state": func(code any) string { return gst.StateCodes[str(code)] + " (" + str(code) + ")" },
	"pct": func(v any) string {
		return strings.TrimSuffix(strings.TrimSuffix(fmt.Sprintf("%.2f", num(v)), "0"), ".0") + "%"
	},
	"half": func(v any) string {
		return strings.TrimSuffix(strings.TrimSuffix(fmt.Sprintf("%.2f", num(v)/2), "0"), ".0") + "%"
	},
	"gt0":  func(v any) bool { return num(v) > 0 },
	"add1": func(i int) int { return i + 1 },
}).Parse(`<!doctype html><html><head><meta charset="utf-8"><title>{{.Title}} {{.Doc.number}}</title>
<style>
@page{size:A4;margin:12mm}body{font-family:Mukta,"Noto Sans Devanagari",Arial,sans-serif;color:#121C1B;font-size:12px;margin:0}
.wrap{max-width:800px;margin:0 auto;padding:16px}h1{font-family:"Baloo 2",Arial,sans-serif;font-size:20px;margin:0;color:#0B6E69}
.top{display:flex;justify-content:space-between;border-bottom:3px solid #F5A524;padding-bottom:10px;margin-bottom:12px}
.muted{color:#5b6178}table{width:100%;border-collapse:collapse;margin-top:10px}th,td{border:1px solid #d8dbe6;padding:6px;text-align:left}
th{background:#eef1fc}td.n,th.n{text-align:right}.tot td{font-weight:600}.grid{display:flex;gap:16px}.grid>div{flex:1}
.badge{display:inline-block;background:#F5A524;color:#121C1B;border-radius:4px;padding:2px 6px;font-weight:600}
@media print{.noprint{display:none}}
</style></head><body><div class="wrap">
<div class="noprint" style="text-align:right"><button onclick="window.print()">Print</button></div>
<div class="top"><div><h1>{{.Tenant.Name}}</h1><div class="muted">{{if .Tenant.Address}}{{.Tenant.Address}}<br>{{end}}{{if .Tenant.Phone}}Phone {{.Tenant.Phone}}{{end}}</div>
{{if .Tenant.GSTIN}}<div>GSTIN <b>{{.Tenant.GSTIN}}</b></div>{{end}}</div>
<div style="text-align:right"><span class="badge">{{.Title}}</span><div>No. <b>{{.Doc.number}}</b></div><div>Date {{.Doc.issue_date}}</div>{{if .Doc.due_date}}<div>Due {{.Doc.due_date}}</div>{{end}}</div></div>
<div class="grid"><div><b>Bill to</b><br>{{.Contact.name}}{{if .Contact.company}}<br>{{.Contact.company}}{{end}}{{if .Contact.address}}<br>{{.Contact.address}}{{end}}{{if .Contact.phone}}<br>{{.Contact.phone}}{{end}}
{{if .Contact.gstin}}<br>GSTIN {{.Contact.gstin}}{{end}}</div><div><b>Place of supply</b><br>{{state .Doc.place_of_supply}}</div></div>
<table><tr><th>#</th><th>Item</th><th>HSN/SAC</th><th class="n">Qty</th><th class="n">Rate</th><th class="n">Disc.</th><th class="n">Taxable</th>
{{if .Inter}}<th class="n">IGST</th>{{else}}<th class="n">CGST</th><th class="n">SGST</th>{{end}}<th class="n">Amount</th></tr>
{{range $i, $it := .Items}}<tr><td>{{add1 $i}}</td><td>{{$it.name}}</td><td>{{$it.hsn}}</td><td class="n">{{$it.qty}} {{$it.unit}}</td><td class="n">{{inr $it.ratePaise}}</td>
<td class="n">{{if gt0 $it.discountPct}}{{pct $it.discountPct}}{{end}}</td><td class="n">{{inr $it.taxablePaise}}</td>
{{if $.Inter}}<td class="n">{{inr $it.igstPaise}}<br><span class="muted">{{pct $it.gstRate}}</span></td>{{else}}<td class="n">{{inr $it.cgstPaise}}<br><span class="muted">{{half $it.gstRate}}</span></td><td class="n">{{inr $it.sgstPaise}}<br><span class="muted">{{half $it.gstRate}}</span></td>{{end}}
<td class="n">{{inr $it.totalPaise}}</td></tr>{{end}}
</table>
<table style="width:45%;margin-left:55%"><tr><td>Taxable value</td><td class="n">{{inr .Doc.taxable_paise}}</td></tr>
{{if .Inter}}<tr><td>IGST</td><td class="n">{{inr .Doc.igst_paise}}</td></tr>{{else}}<tr><td>CGST</td><td class="n">{{inr .Doc.cgst_paise}}</td></tr><tr><td>SGST</td><td class="n">{{inr .Doc.sgst_paise}}</td></tr>{{end}}
{{if .Doc.round_off_paise}}<tr><td>Round off</td><td class="n">{{inr .Doc.round_off_paise}}</td></tr>{{end}}
<tr class="tot"><td>Total</td><td class="n">{{inr .Doc.total_paise}}</td></tr>
{{if gt0 .Doc.paid_paise}}<tr><td>Paid</td><td class="n">{{inr .Doc.paid_paise}}</td></tr><tr class="tot"><td>Balance due</td><td class="n">{{inr .Due}}</td></tr>{{end}}</table>
<p><b>Amount in words:</b> {{words .Doc.total_paise}}</p>
{{if .Doc.notes}}<p><b>Notes:</b> {{.Doc.notes}}</p>{{end}}{{if .Doc.terms}}<p><b>Terms:</b> {{.Doc.terms}}</p>{{end}}
{{if .UPI}}<p>Pay by UPI to <b>{{.UPI}}</b></p>{{end}}
<p class="muted" style="margin-top:30px">This is a computer generated {{.TitleLower}}. Made with DukaanDesk.</p>
</div></body></html>`))

func (s *Server) renderDocument(w http.ResponseWriter, t *Tenant, doc, contact map[string]any) error {
	title, lower := "Tax Invoice", "invoice"
	if str(doc["kind"]) == "quote" {
		title, lower = "Quotation", "quotation"
	}
	items, _ := doc["items"].([]any)
	inter := num(doc["igst_paise"]) > 0 || str(doc["place_of_supply"]) != str(doc["seller_state"])
	return docTpl.Execute(w, map[string]any{"Title": title, "TitleLower": lower, "Tenant": t, "Doc": doc, "Contact": contact, "Items": items, "Inter": inter,
		"Due": num(doc["total_paise"]) - num(doc["paid_paise"]), "UPI": str(settingsOf(t)["upi_vpa"])})
}

// portalURL gives the customer's portal link, making a token the first time.
// portalURL gives the customer's portal link, making a new one when there is none or
// the old one has expired. Links last portal_link_days (default 30) from when they're made.
func (s *Server) portalURL(ctx context.Context, contact map[string]any) string {
	var tok string
	var valid bool
	s.DB.QueryRow(ctx, `select coalesce(portal_token,''), coalesce(portal_token_expires_at > now(), false) from contacts where id::text=$1`, str(contact["id"])).Scan(&tok, &valid)
	if tok == "" || !valid {
		tok = s.rotatePortalToken(ctx, str(contact["tenant_id"]), str(contact["id"]))
	}
	return strings.TrimRight(s.Cfg.PublicBaseURL, "/") + "/portal/" + tok
}

func (s *Server) portalDays(ctx context.Context, tid string) int {
	var days int
	s.DB.QueryRow(ctx, `select case when settings->>'portal_link_days' ~ '^[0-9]{1,3}$' then (settings->>'portal_link_days')::int else 30 end from tenants where id::text=$1`, tid).Scan(&days)
	if days <= 0 || days > 365 {
		days = 30
	}
	return days
}

// rotatePortalToken replaces the link; the old one stops working at once.
func (s *Server) rotatePortalToken(ctx context.Context, tid, contactID string) string {
	tok := adapters.RandToken(16)
	s.DB.Exec(ctx, `update contacts set portal_token=$3, portal_token_expires_at=now() + make_interval(days => $4) where id::text=$1 and tenant_id::text=$2`,
		contactID, tid, tok, s.portalDays(ctx, tid))
	return tok
}

// sendPortalLink makes a fresh link and sends it to the customer's own number on file.
func (s *Server) sendPortalLink(ctx context.Context, c *Ctx, contact map[string]any) (string, error) {
	tok := s.rotatePortalToken(ctx, c.TID(), str(contact["id"]))
	link := strings.TrimRight(s.Cfg.PublicBaseURL, "/") + "/portal/" + tok
	ch := "whatsapp"
	if !c.Flags["whatsapp"] {
		ch = "sms"
	}
	_, err := s.SendToContact(ctx, c, contact, ch, fmt.Sprintf("Namaste %s, here is your new %s customer page link: %s (it works for %d days).",
		str(contact["name"]), c.Tenant.Name, link, s.portalDays(ctx, c.TID())), "portal link")
	return link, err
}
