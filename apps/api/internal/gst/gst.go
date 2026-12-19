// Package gst does Indian GST maths, GSTIN checks, invoice numbering and amounts in words.
// It mirrors packages/shared/src/gst.ts and money.ts; both are tested with the same cases.
package gst

import (
	"fmt"
	"math"
	"regexp"
	"strconv"
	"strings"
	"time"
)

var StateCodes = map[string]string{
	"01": "Jammu and Kashmir", "02": "Himachal Pradesh", "03": "Punjab", "04": "Chandigarh", "05": "Uttarakhand",
	"06": "Haryana", "07": "Delhi", "08": "Rajasthan", "09": "Uttar Pradesh", "10": "Bihar", "11": "Sikkim",
	"12": "Arunachal Pradesh", "13": "Nagaland", "14": "Manipur", "15": "Mizoram", "16": "Tripura", "17": "Meghalaya",
	"18": "Assam", "19": "West Bengal", "20": "Jharkhand", "21": "Odisha", "22": "Chhattisgarh", "23": "Madhya Pradesh",
	"24": "Gujarat", "26": "Dadra and Nagar Haveli and Daman and Diu", "27": "Maharashtra", "29": "Karnataka", "30": "Goa",
	"31": "Lakshadweep", "32": "Kerala", "33": "Tamil Nadu", "34": "Puducherry", "35": "Andaman and Nicobar Islands",
	"36": "Telangana", "37": "Andhra Pradesh", "38": "Ladakh", "97": "Other Territory",
}

const gstinChars = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ"

var gstinRe = regexp.MustCompile(`^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$`)

func Checksum(first14 string) byte {
	sum := 0
	for i := 0; i < 14; i++ {
		v := strings.IndexByte(gstinChars, first14[i])
		f := 1
		if i%2 == 1 {
			f = 2
		}
		p := v * f
		sum += p/36 + p%36
	}
	return gstinChars[(36-sum%36)%36]
}

func ValidGSTIN(g string) bool {
	g = strings.ToUpper(strings.TrimSpace(g))
	if !gstinRe.MatchString(g) {
		return false
	}
	if _, ok := StateCodes[g[:2]]; !ok {
		return false
	}
	return Checksum(g[:14]) == g[14]
}

func StateFromGSTIN(g string) string {
	if len(g) >= 2 {
		return g[:2]
	}
	return ""
}

type LineInput struct {
	Name        string  `json:"name"`
	HSN         string  `json:"hsn,omitempty"`
	Qty         float64 `json:"qty"`
	Unit        string  `json:"unit,omitempty"`
	RatePaise   int64   `json:"ratePaise"`
	DiscountPct float64 `json:"discountPct,omitempty"`
	GSTRate     float64 `json:"gstRate"`
	ProductID   string  `json:"productId,omitempty"`
}

type Line struct {
	LineInput
	TaxablePaise int64 `json:"taxablePaise"`
	CGSTPaise    int64 `json:"cgstPaise"`
	SGSTPaise    int64 `json:"sgstPaise"`
	IGSTPaise    int64 `json:"igstPaise"`
	TotalPaise   int64 `json:"totalPaise"`
}

type HSNRow struct {
	HSN          string  `json:"hsn"`
	Rate         float64 `json:"rate"`
	TaxablePaise int64   `json:"taxablePaise"`
	TaxPaise     int64   `json:"taxPaise"`
}

type Totals struct {
	Items         []Line   `json:"items"`
	InterState    bool     `json:"interState"`
	SubtotalPaise int64    `json:"subtotalPaise"`
	DiscountPaise int64    `json:"discountPaise"`
	TaxablePaise  int64    `json:"taxablePaise"`
	CGSTPaise     int64    `json:"cgstPaise"`
	SGSTPaise     int64    `json:"sgstPaise"`
	IGSTPaise     int64    `json:"igstPaise"`
	RoundOffPaise int64    `json:"roundOffPaise"`
	TotalPaise    int64    `json:"totalPaise"`
	HSNSummary    []HSNRow `json:"hsnSummary"`
}

// jsRound matches JavaScript Math.round (half rounds up, towards +inf).
func jsRound(x float64) int64 { return int64(math.Floor(x + 0.5)) }

// Compute splits tax into CGST+SGST for intra-state supply and IGST for inter-state supply.
func Compute(items []LineInput, sellerState, placeOfSupply string, roundOff bool) Totals {
	t := Totals{InterState: sellerState != "" && placeOfSupply != "" && sellerState != placeOfSupply}
	idx := map[string]int{}
	for _, it := range items {
		gross := jsRound(it.Qty * float64(it.RatePaise))
		disc := jsRound(float64(gross) * it.DiscountPct / 100)
		tx := gross - disc
		tax := jsRound(float64(tx) * it.GSTRate / 100)
		var c, s, i int64
		if t.InterState {
			i = tax
		} else {
			c = int64(math.Floor(float64(tax) / 2))
			s = tax - c
		}
		t.SubtotalPaise += gross
		t.DiscountPaise += disc
		t.TaxablePaise += tx
		t.CGSTPaise += c
		t.SGSTPaise += s
		t.IGSTPaise += i
		k := fmt.Sprintf("%s|%v", it.HSN, it.GSTRate)
		if n, ok := idx[k]; ok {
			t.HSNSummary[n].TaxablePaise += tx
			t.HSNSummary[n].TaxPaise += tax
		} else {
			idx[k] = len(t.HSNSummary)
			t.HSNSummary = append(t.HSNSummary, HSNRow{HSN: it.HSN, Rate: it.GSTRate, TaxablePaise: tx, TaxPaise: tax})
		}
		t.Items = append(t.Items, Line{LineInput: it, TaxablePaise: tx, CGSTPaise: c, SGSTPaise: s, IGSTPaise: i, TotalPaise: tx + tax})
	}
	exact := t.TaxablePaise + t.CGSTPaise + t.SGSTPaise + t.IGSTPaise
	total := exact
	if roundOff {
		total = jsRound(float64(exact)/100) * 100
	}
	t.RoundOffPaise = total - exact
	t.TotalPaise = total
	if t.Items == nil {
		t.Items = []Line{}
		t.HSNSummary = []HSNRow{}
	}
	return t
}

// FinancialYear gives "2026-27" (April to March).
func FinancialYear(d time.Time) string {
	y := d.Year()
	if d.Month() < time.April {
		y--
	}
	return fmt.Sprintf("%d-%02d", y, (y+1)%100)
}

// DocNumber gives e.g. INV/202627/0001, at most 16 characters as GST rules require.
func DocNumber(prefix string, seq int, d time.Time) string {
	fy := strings.Replace(FinancialYear(d), "-", "", 1)
	s := fmt.Sprintf("%s/%s/%04d", prefix, fy, seq)
	if len(s) > 16 {
		s = s[:16]
	}
	return s
}

// FormatINR uses Indian grouping: ₹12,34,567.89
func FormatINR(paise int64) string {
	neg := paise < 0
	if neg {
		paise = -paise
	}
	r := fmt.Sprint(paise / 100)
	if len(r) > 3 {
		head, last := r[:len(r)-3], r[len(r)-3:]
		var parts []string
		for len(head) > 2 {
			parts = append([]string{head[len(head)-2:]}, parts...)
			head = head[:len(head)-2]
		}
		if head != "" {
			parts = append([]string{head}, parts...)
		}
		r = strings.Join(parts, ",") + "," + last
	}
	s := fmt.Sprintf("₹%s.%02d", r, paise%100)
	if neg {
		s = "-" + s
	}
	return s
}

var ones = []string{"", "One", "Two", "Three", "Four", "Five", "Six", "Seven", "Eight", "Nine", "Ten", "Eleven", "Twelve", "Thirteen", "Fourteen", "Fifteen", "Sixteen", "Seventeen", "Eighteen", "Nineteen"}
var tens = []string{"", "", "Twenty", "Thirty", "Forty", "Fifty", "Sixty", "Seventy", "Eighty", "Ninety"}

func two(n int64) string {
	if n < 20 {
		return ones[n]
	}
	s := tens[n/10]
	if n%10 != 0 {
		s += " " + ones[n%10]
	}
	return s
}
func three(n int64) string {
	var p []string
	if n/100 > 0 {
		p = append(p, ones[n/100]+" Hundred")
	}
	if n%100 > 0 {
		p = append(p, two(n%100))
	}
	return strings.Join(p, " ")
}

// AmountInWords: "Rupees One Lakh Twenty Thousand Only".
func AmountInWords(paise int64) string {
	if paise < 0 {
		paise = -paise
	}
	n, p := paise/100, paise%100
	if n == 0 && p == 0 {
		return "Rupees Zero Only"
	}
	var parts []string
	if c := n / 10000000; c > 0 {
		if c >= 1000 {
			// beyond 999 crore, say the crores in digits rather than index past the word tables
			parts = append(parts, strconv.FormatInt(c, 10)+" Crore")
		} else if c >= 100 {
			parts = append(parts, three(c)+" Crore")
		} else {
			parts = append(parts, two(c)+" Crore")
		}
	}
	n %= 10000000
	if l := n / 100000; l > 0 {
		parts = append(parts, two(l)+" Lakh")
	}
	n %= 100000
	if th := n / 1000; th > 0 {
		parts = append(parts, two(th)+" Thousand")
	}
	n %= 1000
	if n > 0 {
		parts = append(parts, three(n))
	}
	w := "Zero"
	if len(parts) > 0 {
		w = strings.Join(parts, " ")
	}
	out := "Rupees " + w
	if p > 0 {
		out += " and " + two(p) + " Paise"
	}
	return out + " Only"
}
