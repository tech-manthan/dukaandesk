package gst

import (
	"encoding/json"
	"os"
	"testing"
	"time"
)

type cases struct {
	GSTIN []struct {
		GSTIN string `json:"gstin"`
		Valid bool   `json:"valid"`
	} `json:"gstin"`
	Compute []struct {
		Name   string      `json:"name"`
		Seller string      `json:"seller"`
		POS    string      `json:"pos"`
		Items  []LineInput `json:"items"`
		Expect Totals      `json:"expect"`
	} `json:"compute"`
	Words []struct {
		Paise int64  `json:"paise"`
		Words string `json:"words"`
	} `json:"words"`
	INR []struct {
		Paise int64  `json:"paise"`
		Text  string `json:"text"`
	} `json:"inr"`
}

// Same file is used by the TypeScript tests, so the web app and the API agree.
func load(t *testing.T) cases {
	b, err := os.ReadFile("../../../../packages/shared/testdata/gst_cases.json")
	if err != nil {
		t.Fatal(err)
	}
	var c cases
	if err := json.Unmarshal(b, &c); err != nil {
		t.Fatal(err)
	}
	return c
}

func TestSharedCases(t *testing.T) {
	c := load(t)
	for _, g := range c.GSTIN {
		if ValidGSTIN(g.GSTIN) != g.Valid {
			t.Errorf("GSTIN %s valid=%v", g.GSTIN, !g.Valid)
		}
	}
	for _, k := range c.Compute {
		got := Compute(k.Items, k.Seller, k.POS, true)
		e := k.Expect
		if got.TaxablePaise != e.TaxablePaise || got.CGSTPaise != e.CGSTPaise || got.SGSTPaise != e.SGSTPaise || got.IGSTPaise != e.IGSTPaise || got.TotalPaise != e.TotalPaise {
			t.Errorf("%s: got %+v", k.Name, got)
		}
	}
	for _, w := range c.Words {
		if AmountInWords(w.Paise) != w.Words {
			t.Errorf("words %d: %q", w.Paise, AmountInWords(w.Paise))
		}
	}
	for _, w := range c.INR {
		if FormatINR(w.Paise) != w.Text {
			t.Errorf("inr %d: %q", w.Paise, FormatINR(w.Paise))
		}
	}
}

func TestDocNumber(t *testing.T) {
	d := time.Date(2027, 2, 10, 0, 0, 0, 0, time.UTC)
	if FinancialYear(d) != "2026-27" {
		t.Fatal(FinancialYear(d))
	}
	if n := DocNumber("INV", 7, d); n != "INV/202627/0007" {
		t.Fatal(n)
	}
}
