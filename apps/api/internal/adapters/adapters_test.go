package adapters

import (
	"strings"
	"testing"
	"time"
)

func TestParseCard(t *testing.T) {
	f := ParseCard("Rohit Verma\nSales Manager\nVerma Traders Pvt Ltd\n+91 98260 12345\nrohit@vermatraders.in\nMG Road, Indore 452001")
	if f.Name != "Rohit Verma" || f.Phone != "+919826012345" || f.Email != "rohit@vermatraders.in" || f.Company != "Verma Traders Pvt Ltd" || f.Pincode != "452001" || f.Title != "Sales Manager" {
		t.Fatalf("%+v", f)
	}
}

func TestParseVoice(t *testing.T) {
	loc, _ := time.LoadLocation("Asia/Kolkata")
	now := time.Date(2026, 12, 18, 15, 0, 0, 0, loc) // Friday
	v := ParseVoice("Remind me tomorrow to call Sharma ji about the AC quote", now, loc)
	if v.Kind != "task" || v.Due.Day() != 19 || !strings.Contains(v.Title, "Sharma") {
		t.Fatalf("%+v", v)
	}
	v = ParseVoice("New lead Ramesh Patel phone 98765 43210", now, loc)
	if v.Kind != "lead" || v.Name != "Ramesh Patel" || v.Phone != "+919876543210" {
		t.Fatalf("%+v", v)
	}
	v = ParseVoice("कल याद दिलाना शर्मा जी को कॉल करना है", now, loc)
	if v.Kind != "task" || v.Due.Day() != 19 {
		t.Fatalf("hindi %+v", v)
	}
	v = ParseVoice("remind me monday to send catalogue", now, loc)
	if v.Due.Weekday() != time.Monday {
		t.Fatalf("weekday %+v", v)
	}
	v = ParseVoice("Customer liked the red model", now, loc)
	if v.Kind != "note" {
		t.Fatalf("%+v", v)
	}
}

func TestUPIURI(t *testing.T) {
	u := UPIURI("gupta@okaxis", "Gupta Electronics", 123450, "INV-1", "Invoice")
	if !strings.HasPrefix(u, "upi://pay?") || !strings.Contains(u, "am=1234.50") || !strings.Contains(u, "pa=gupta%40okaxis") {
		t.Fatal(u)
	}
	p := MockPayments{Secret: []byte("s")}
	sig := p.Sign([]byte(`{"a":1}`))
	if !p.VerifyWebhook([]byte(`{"a":1}`), sig) || p.VerifyWebhook([]byte(`{"a":2}`), sig) {
		t.Fatal("signature")
	}
}

func TestParseVoiceTime(t *testing.T) {
	loc, _ := time.LoadLocation("Asia/Kolkata")
	now := time.Date(2026, 12, 19, 9, 0, 0, 0, loc)
	v := ParseVoice("Remind me tomorrow at 11 to call Rohit about the quote", now, loc)
	if v.Kind != "task" || v.Due.Hour() != 11 || v.Due.Day() != 20 {
		t.Fatalf("due %v kind %s", v.Due, v.Kind)
	}
	if strings.Contains(strings.ToLower(v.Title), "at 11") {
		t.Fatalf("title %q", v.Title)
	}
	v = ParseVoice("kal 5 baje Amit ko call karna", now, loc)
	if v.Due.Hour() != 17 {
		t.Fatalf("5 baje: %v", v.Due)
	}
	v = ParseVoice("remind me today at 4:30 pm to send quote", now, loc)
	if v.Due.Hour() != 16 || v.Due.Minute() != 30 || v.Due.Day() != 19 {
		t.Fatalf("4:30 pm: %v", v.Due)
	}
}
