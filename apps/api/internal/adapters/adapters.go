// Package adapters hides every outside service behind an interface. Each has a mock that
// works with no account or key, so the whole product runs end to end in development.
// Real providers (WhatsApp Cloud API, Razorpay/Cashfree UPI, MSG91, an LLM, speech-to-text,
// OCR) plug in by implementing the same interface; see README "Connecting real services".
package adapters

import (
	"context"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"net/url"
	"regexp"
	"strings"
	"sync"
	"time"
)

// ---- messaging (WhatsApp, SMS, email) ----

type Message struct {
	Channel   string // whatsapp | sms | email
	To        string
	Subject   string
	Body      string
	Template  string
	TenantID  string
	ContactID string
}

type SendResult struct {
	Provider    string
	ProviderRef string
	Status      string
}

type Messenger interface {
	Send(ctx context.Context, m Message) (SendResult, error)
}

// MockMessenger pretends to deliver. The API records every message in the outbox table,
// so you can see exactly what a real provider would have been asked to send.
type MockMessenger struct{ Fail bool }

func (m MockMessenger) Send(ctx context.Context, msg Message) (SendResult, error) {
	if m.Fail {
		return SendResult{}, fmt.Errorf("mock %s provider is set to fail", msg.Channel)
	}
	if strings.TrimSpace(msg.To) == "" {
		return SendResult{}, fmt.Errorf("no %s address for this contact", msg.Channel)
	}
	return SendResult{Provider: "mock-" + msg.Channel, ProviderRef: "mock_" + randHex(8), Status: "sent"}, nil
}

// Recorder wraps another messenger and keeps a copy of each message it was asked to send.
// Tests use it to read what a real provider would have delivered (the outbox keeps
// secrets such as reset links hidden).
type Recorder struct {
	Next Messenger
	mu   sync.Mutex
	Sent []Message
}

func (r *Recorder) Send(ctx context.Context, msg Message) (SendResult, error) {
	r.mu.Lock()
	r.Sent = append(r.Sent, msg)
	r.mu.Unlock()
	if r.Next == nil {
		return MockMessenger{}.Send(ctx, msg)
	}
	return r.Next.Send(ctx, msg)
}

// Last returns the newest message sent to an address, or false.
func (r *Recorder) Last(to string) (Message, bool) {
	r.mu.Lock()
	defer r.mu.Unlock()
	for i := len(r.Sent) - 1; i >= 0; i-- {
		if r.Sent[i].To == to {
			return r.Sent[i], true
		}
	}
	return Message{}, false
}

// Count says how many messages went to an address.
func (r *Recorder) Count(to string) int {
	r.mu.Lock()
	defer r.mu.Unlock()
	n := 0
	for _, m := range r.Sent {
		if m.To == to {
			n++
		}
	}
	return n
}

// ---- payments (UPI links and QR) ----

type PaymentLinkRequest struct {
	TenantID    string
	AmountPaise int64
	Purpose     string
	PayeeVPA    string // business UPI id, e.g. guptaelectronics@okaxis
	PayeeName   string
	Reference   string
	CustomerPh  string
}

type PaymentLink struct {
	Provider    string `json:"provider"`
	ProviderRef string `json:"provider_ref"`
	URL         string `json:"url"`
	UPIURI      string `json:"upi_uri"`
}

type Payments interface {
	CreateLink(ctx context.Context, req PaymentLinkRequest) (PaymentLink, error)
	// VerifyWebhook checks the provider's signature on a callback.
	VerifyWebhook(body []byte, signature string) bool
}

type MockPayments struct {
	BaseURL string // the API's public URL, for the mock checkout page
	Secret  []byte
}

func (p MockPayments) CreateLink(ctx context.Context, r PaymentLinkRequest) (PaymentLink, error) {
	if r.AmountPaise <= 0 {
		return PaymentLink{}, fmt.Errorf("amount must be more than zero")
	}
	ref := "mockpay_" + randHex(10)
	return PaymentLink{
		Provider:    "mock-upi",
		ProviderRef: ref,
		URL:         fmt.Sprintf("%s/api/public/mock-checkout/%s", strings.TrimRight(p.BaseURL, "/"), ref),
		UPIURI:      UPIURI(r.PayeeVPA, r.PayeeName, r.AmountPaise, r.Reference, r.Purpose),
	}, nil
}

func (p MockPayments) Sign(body []byte) string {
	h := hmac.New(sha256.New, p.Secret)
	h.Write(body)
	return hex.EncodeToString(h.Sum(nil))
}

func (p MockPayments) VerifyWebhook(body []byte, sig string) bool {
	return hmac.Equal([]byte(p.Sign(body)), []byte(sig))
}

// UPIURI builds the standard upi://pay link that any UPI app (and a QR code of it) understands.
func UPIURI(vpa, name string, paise int64, ref, note string) string {
	if vpa == "" {
		vpa = "business@upi"
	}
	q := url.Values{}
	q.Set("pa", vpa)
	q.Set("pn", name)
	q.Set("am", fmt.Sprintf("%d.%02d", paise/100, paise%100))
	q.Set("cu", "INR")
	if ref != "" {
		q.Set("tr", ref)
	}
	if note != "" {
		q.Set("tn", note)
	}
	return "upi://pay?" + q.Encode()
}

// ---- AI assistant ----

type AIRequest struct {
	Task     string // reply | summary | next_action | followup
	Business string
	Contact  map[string]any
	History  []string // newest last, already in plain text
	Intent   string
	Language string
}

type AI interface {
	Generate(ctx context.Context, r AIRequest) (string, error)
}

// MockAI writes useful text from rules, so the feature works without an AI provider.
type MockAI struct{}

func (MockAI) Generate(ctx context.Context, r AIRequest) (string, error) {
	name := fmt.Sprint(r.Contact["name"])
	first := strings.Fields(name)
	n := name
	if len(first) > 0 {
		n = first[0]
	}
	hi := r.Language == "hi"
	last := ""
	if len(r.History) > 0 {
		last = r.History[len(r.History)-1]
	}
	switch r.Task {
	case "reply":
		if hi {
			return fmt.Sprintf("नमस्ते %s जी, आपके संदेश के लिए धन्यवाद। %s हम आज ही आपको पूरी जानकारी भेज देंगे। - %s", n, intentLine(r.Intent, true), r.Business), nil
		}
		return fmt.Sprintf("Hi %s, thanks for your message. %s I'll send you the full details today. - %s", n, intentLine(r.Intent, false), r.Business), nil
	case "followup":
		if hi {
			return fmt.Sprintf("नमस्ते %s जी, पिछली बातचीत के बारे में जानना चाहते थे कि आपने क्या सोचा। कोई सवाल हो तो बताइए। - %s", n, r.Business), nil
		}
		return fmt.Sprintf("Hi %s, just checking in on our last conversation. Do let me know if you have any questions. - %s", n, r.Business), nil
	case "summary":
		count := len(r.History)
		s := fmt.Sprintf("%s (%s) has %d logged interactions.", name, fmt.Sprint(r.Contact["type"]), count)
		if last != "" {
			s += " Most recent: " + truncate(last, 140)
		}
		if v, ok := r.Contact["score"]; ok {
			s += fmt.Sprintf(" Lead score %v/100.", v)
		}
		return s, nil
	case "next_action":
		switch {
		case len(r.History) == 0:
			return "Call or WhatsApp them today to introduce yourself; new leads go cold within 48 hours.", nil
		case strings.Contains(strings.ToLower(last), "quote") || strings.Contains(strings.ToLower(last), "price"):
			return "Send a quote today and set a follow-up for 2 days from now.", nil
		case strings.Contains(strings.ToLower(last), "invoice") || strings.Contains(strings.ToLower(last), "due"):
			return "Send a polite payment reminder with the UPI link.", nil
		default:
			return "Follow up on WhatsApp in 2 days and ask if they are ready to go ahead.", nil
		}
	}
	return "", fmt.Errorf("unknown AI task %q", r.Task)
}

func intentLine(intent string, hi bool) string {
	switch intent {
	case "price":
		if hi {
			return "कीमत और ऑफ़र की जानकारी नीचे है।"
		}
		return "Here is the price and current offer."
	case "availability":
		if hi {
			return "यह अभी स्टॉक में उपलब्ध है।"
		}
		return "Yes, it is in stock right now."
	case "visit":
		if hi {
			return "आप किसी भी दिन 10 से 8 बजे तक आ सकते हैं।"
		}
		return "You can visit us any day between 10 am and 8 pm."
	}
	return ""
}

// ---- speech to text (voice notes) ----

type Transcriber interface {
	Transcribe(ctx context.Context, audio []byte, mime, languageHint string) (string, error)
}

// MockTranscriber returns the hint text the client sends (handy for demos and tests),
// or a fixed sentence.
type MockTranscriber struct{}

func (MockTranscriber) Transcribe(ctx context.Context, audio []byte, mime, hint string) (string, error) {
	if hint != "" {
		return hint, nil
	}
	if len(audio) == 0 {
		return "", fmt.Errorf("no audio received")
	}
	return "Remind me tomorrow to call this customer about the quote", nil
}

// ---- OCR (visiting card scanner) ----

type OCR interface {
	Read(ctx context.Context, image []byte, mime string) (string, error)
}

type MockOCR struct{}

func (MockOCR) Read(ctx context.Context, image []byte, mime string) (string, error) {
	if len(image) == 0 {
		return "", fmt.Errorf("no image received")
	}
	return "Rohit Verma\nSales Manager\nVerma Traders Pvt Ltd\n+91 98260 12345\nrohit@vermatraders.in\nMG Road, Indore 452001", nil
}

// ---- storage for backups and uploads ----

type Storage interface {
	Put(ctx context.Context, key string, data []byte) (location string, err error)
	Get(ctx context.Context, location string) ([]byte, error)
}

type Set struct {
	WhatsApp    Messenger
	SMS         Messenger
	Email       Messenger
	Payments    Payments
	AI          AI
	Transcriber Transcriber
	OCR         OCR
	Storage     Storage
}

func (s *Set) Channel(ch string) Messenger {
	switch ch {
	case "sms":
		return s.SMS
	case "email":
		return s.Email
	}
	return s.WhatsApp
}

// Mocks returns the full mock set.
func Mocks(apiBaseURL string, secret []byte, store Storage) *Set {
	return &Set{
		WhatsApp: MockMessenger{}, SMS: MockMessenger{}, Email: MockMessenger{},
		Payments: MockPayments{BaseURL: apiBaseURL, Secret: secret},
		AI:       MockAI{}, Transcriber: MockTranscriber{}, OCR: MockOCR{}, Storage: store,
	}
}

func randHex(n int) string {
	b := make([]byte, n)
	rand.Read(b)
	return hex.EncodeToString(b)
}

func RandToken(n int) string { return randHex(n) }

func truncate(s string, n int) string {
	r := []rune(s)
	if len(r) <= n {
		return s
	}
	return string(r[:n]) + "…"
}

// ---- parsing helpers used by the card scanner and voice notes ----

var (
	phoneRe     = regexp.MustCompile(`(?:\+?91[\s-]?)?[6-9]\d{4}[\s-]?\d{5}`)
	emailRe     = regexp.MustCompile(`[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}`)
	pinRe       = regexp.MustCompile(`\b[1-9]\d{5}\b`)
	webRe       = regexp.MustCompile(`(?i)\b(?:www\.)[a-z0-9.-]+\.[a-z]{2,}\b`)
	companyHint = regexp.MustCompile(`(?i)\b(pvt|private|ltd|limited|llp|traders|enterprises|industries|solutions|agency|associates|& co|company|store|stores|mart)\b`)
	titleHint   = regexp.MustCompile(`(?i)\b(manager|director|owner|proprietor|ceo|founder|partner|sales|executive|head|engineer|consultant|md)\b`)
)

// NormalizePhone gives a 10-digit Indian mobile with +91, or the digits as given.
func NormalizePhone(p string) string {
	d := regexp.MustCompile(`\D`).ReplaceAllString(p, "")
	if len(d) == 12 && strings.HasPrefix(d, "91") {
		d = d[2:]
	}
	if len(d) == 11 && strings.HasPrefix(d, "0") {
		d = d[1:]
	}
	if len(d) == 10 {
		return "+91" + d
	}
	return d
}

type CardFields struct {
	Name    string `json:"name"`
	Title   string `json:"title,omitempty"`
	Company string `json:"company,omitempty"`
	Phone   string `json:"phone,omitempty"`
	Email   string `json:"email,omitempty"`
	Website string `json:"website,omitempty"`
	Address string `json:"address,omitempty"`
	Pincode string `json:"pincode,omitempty"`
}

// ParseCard pulls contact fields out of OCR text from a visiting card.
func ParseCard(text string) CardFields {
	var f CardFields
	var rest []string
	for _, line := range strings.Split(text, "\n") {
		l := strings.TrimSpace(line)
		if l == "" {
			continue
		}
		switch {
		case f.Email == "" && emailRe.MatchString(l):
			f.Email = strings.ToLower(emailRe.FindString(l))
		case f.Phone == "" && phoneRe.MatchString(l):
			f.Phone = NormalizePhone(phoneRe.FindString(l))
		case f.Website == "" && webRe.MatchString(l):
			f.Website = strings.ToLower(webRe.FindString(l))
		case f.Company == "" && companyHint.MatchString(l):
			f.Company = l
		case f.Title == "" && titleHint.MatchString(l) && len(strings.Fields(l)) <= 4:
			f.Title = l
		case pinRe.MatchString(l):
			f.Address = l
			f.Pincode = pinRe.FindString(l)
		default:
			rest = append(rest, l)
		}
	}
	for _, l := range rest {
		if f.Name == "" && regexp.MustCompile(`^[A-Za-z][A-Za-z.\s]{2,40}$`).MatchString(l) {
			f.Name = l
		} else if f.Address == "" {
			f.Address = l
		}
	}
	return f
}

// VoiceIntent is what a spoken note turns into.
type VoiceIntent struct {
	Kind  string    `json:"kind"` // task | lead | note
	Title string    `json:"title"`
	Due   time.Time `json:"due,omitempty"`
	Name  string    `json:"name,omitempty"`
	Phone string    `json:"phone,omitempty"`
	Text  string    `json:"text"`
}

var (
	remindRe = regexp.MustCompile(`(?i)^(?:please\s+)?(?:remind me|reminder|याद दिलाना|याद दिला(?:ना|ओ|एं)?|follow ?up)\b`)
	leadRe   = regexp.MustCompile(`(?i)^(?:new lead|naya lead|नया लीड|add lead|new customer)\b[:,\s]*`)
)

// ParseVoice turns a transcript into a task, a new lead, or a plain note.
// Understands English and common Hindi words for days: today/aaj/आज, tomorrow/kal/कल,
// day after/parso/परसों, "in N days", and weekday names.
func ParseVoice(text string, now time.Time, loc *time.Location) VoiceIntent {
	t := strings.TrimSpace(text)
	v := VoiceIntent{Kind: "note", Text: t, Title: t}
	low := strings.ToLower(t)
	if leadRe.MatchString(t) {
		rest := leadRe.ReplaceAllString(t, "")
		v.Kind = "lead"
		if p := phoneRe.FindString(rest); p != "" {
			v.Phone = NormalizePhone(p)
			rest = strings.Replace(rest, p, "", 1)
		}
		name := strings.TrimSpace(regexp.MustCompile(`(?i)\b(phone|number|mobile|नंबर)\b.*$`).ReplaceAllString(rest, ""))
		name = strings.Trim(name, " ,.-")
		v.Name = name
		v.Title = "New lead: " + name
		return v
	}
	if remindRe.MatchString(t) || strings.Contains(low, "remind") || strings.Contains(low, "call ") || strings.Contains(t, "कॉल") {
		v.Kind = "task"
		base := time.Date(now.In(loc).Year(), now.In(loc).Month(), now.In(loc).Day(), 10, 0, 0, 0, loc)
		days := 1
		switch {
		case regexp.MustCompile(`(?i)\b(today|aaj)\b|आज`).MatchString(t):
			days = 0
			base = now.In(loc).Add(2 * time.Hour)
		case regexp.MustCompile(`(?i)\b(day after tomorrow|parso|parson)\b|परसों`).MatchString(t):
			days = 2
		case regexp.MustCompile(`(?i)\b(tomorrow|kal)\b|कल`).MatchString(t):
			days = 1
		}
		if m := regexp.MustCompile(`(?i)\bin (\d+) days?\b|(\d+) din\b`).FindStringSubmatch(t); m != nil {
			fmt.Sscan(m[1]+m[2], &days)
		}
		for i, wd := range []string{"sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"} {
			if strings.Contains(low, wd) {
				d := (i - int(now.In(loc).Weekday()) + 7) % 7
				if d == 0 {
					d = 7
				}
				days = d
			}
		}
		hasTime := false
		if m := regexp.MustCompile(`(?i)\b(?:at|@)\s*(\d{1,2})(?:[:.](\d{2}))?\s*(am|pm)?\b|\b(\d{1,2})(?:[:.](\d{2}))?\s*(am|pm|baje)\b|(\d{1,2})\s*बजे`).FindStringSubmatch(t); m != nil {
			hs, ms, ap := m[1], m[2], m[3]
			if hs == "" {
				hs, ms, ap = m[4], m[5], m[6]
			}
			if hs == "" {
				hs = m[7]
			}
			var h, mi int
			fmt.Sscan(hs, &h)
			if ms != "" {
				fmt.Sscan(ms, &mi)
			}
			ap = strings.ToLower(ap)
			if ap == "pm" && h < 12 {
				h += 12
			}
			if ap == "am" && h == 12 {
				h = 0
			}
			if ap == "" || ap == "baje" {
				if h >= 1 && h <= 7 {
					h += 12 // "at 5" in a shop means 5 PM
				}
			}
			if h >= 0 && h < 24 && mi < 60 {
				base = time.Date(base.Year(), base.Month(), base.Day(), h, mi, 0, 0, loc)
				hasTime = true
			}
		}
		if days > 0 {
			v.Due = base.AddDate(0, 0, days)
		} else {
			v.Due = base
		}
		title := remindRe.ReplaceAllString(t, "")
		if hasTime {
			title = regexp.MustCompile(`(?i)\b(at|@)\s*\d{1,2}([:.]\d{2})?\s*(am|pm)?\b|\b\d{1,2}([:.]\d{2})?\s*(am|pm|baje)\b|\d{1,2}\s*बजे`).ReplaceAllString(title, "")
		}
		title = regexp.MustCompile(`(?i)^\s*(to|ki|ke)\s+`).ReplaceAllString(strings.TrimSpace(title), "")
		title = regexp.MustCompile(`(?i)\b(tomorrow|today|day after tomorrow|kal|aaj|parso)\b`).ReplaceAllString(title, "")
		title = strings.Join(strings.Fields(title), " ")
		if title == "" {
			title = t
		}
		v.Title = strings.ToUpper(title[:1]) + title[1:]
	}
	return v
}
