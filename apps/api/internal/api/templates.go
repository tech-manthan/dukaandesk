package api

// Industry templates (feature 26): each sets pipeline stages, custom fields, message
// templates, appointment services and starter tags for one kind of business.

type Stage struct {
	Key         string `json:"key"`
	Name        string `json:"name"`
	Probability int    `json:"probability"`
	Kind        string `json:"kind,omitempty"` // won | lost
}

type CustomField struct {
	Key     string   `json:"key"`
	Label   string   `json:"label"`
	Type    string   `json:"type"` // text, number, date, select
	Options []string `json:"options,omitempty"`
}

type Industry struct {
	Key          string             `json:"key"`
	Name         string             `json:"name"`
	NameHi       string             `json:"nameHi"`
	Stages       []Stage            `json:"stages"`
	CustomFields []CustomField      `json:"customFields"`
	Templates    []map[string]string `json:"templates"`
	Services     []map[string]any   `json:"services"`
	Tags         []string           `json:"tags"`
	Suggested    []string           `json:"suggestedFeatures"`
}

func won() Stage  { return Stage{Key: "won", Name: "Won", Probability: 100, Kind: "won"} }
func lost() Stage { return Stage{Key: "lost", Name: "Lost", Probability: 0, Kind: "lost"} }

var commonTemplates = []map[string]string{
	{"name": "Thank you", "body": "Thank you {{name}} for choosing {{business}}! We look forward to serving you again."},
	{"name": "Payment reminder", "body": "Namaste {{name}}, a gentle reminder that {{amount}} is due for {{number}}. You can pay by UPI here: {{link}} - {{business}}"},
	{"name": "Diwali offer", "body": "Happy Diwali {{name}}! Enjoy our festive offers this week at {{business}}."},
	{"name": "Birthday wish", "body": "Happy birthday {{name}}! Wishing you a wonderful year ahead. - {{business}}"},
}

var Industries = []Industry{
	{Key: "retail", Name: "Retail shop", NameHi: "रिटेल दुकान",
		Stages:       []Stage{{"enquiry", "Enquiry", 10, ""}, {"demo", "Showed product", 40, ""}, {"negotiation", "Price talk", 60, ""}, won(), lost()},
		CustomFields: []CustomField{{Key: "interested_in", Label: "Interested in", Type: "text"}, {Key: "budget_range", Label: "Budget", Type: "select", Options: []string{"Under ₹10k", "₹10k-50k", "Above ₹50k"}}},
		Templates:    commonTemplates, Tags: []string{"walk-in", "regular", "wholesale"},
		Suggested:    []string{"khata", "catalogue", "invoicing", "loyalty", "campaigns"}},
	{Key: "real_estate", Name: "Real estate", NameHi: "रियल एस्टेट",
		Stages:       []Stage{{"new", "New enquiry", 10, ""}, {"site_visit", "Site visit", 30, ""}, {"shortlisted", "Shortlisted", 50, ""}, {"token", "Token paid", 80, ""}, {"registry", "Registry", 95, ""}, won(), lost()},
		CustomFields: []CustomField{{Key: "property_type", Label: "Property type", Type: "select", Options: []string{"Flat", "Plot", "Villa", "Shop", "Office"}}, {Key: "bhk", Label: "BHK", Type: "select", Options: []string{"1", "2", "3", "4+"}}, {Key: "location", Label: "Preferred location", Type: "text"}},
		Templates:    append([]map[string]string{{"name": "Site visit", "body": "Hi {{name}}, your site visit is confirmed. Our executive will call you before reaching. - {{business}}"}}, commonTemplates...),
		Tags:         []string{"investor", "end-user", "nri"}, Suggested: []string{"field_visits", "pipeline", "whatsapp", "lead_scoring", "integrations"}},
	{Key: "education", Name: "Coaching and education", NameHi: "कोचिंग और शिक्षा",
		Stages:       []Stage{{"enquiry", "Enquiry", 10, ""}, {"counselling", "Counselling", 30, ""}, {"demo_class", "Demo class", 50, ""}, {"fee_discussion", "Fee discussion", 70, ""}, Stage{Key: "won", Name: "Admitted", Probability: 100, Kind: "won"}, lost()},
		CustomFields: []CustomField{{Key: "course", Label: "Course", Type: "text"}, {Key: "class", Label: "Class / grade", Type: "text"}, {Key: "parent_name", Label: "Parent name", Type: "text"}},
		Templates:    commonTemplates, Tags: []string{"school", "college", "working"},
		Services:     []map[string]any{{"name": "Demo class", "duration_min": 60, "price_paise": 0}, {"name": "Counselling session", "duration_min": 30, "price_paise": 0}},
		Suggested:    []string{"appointments", "payments", "campaigns", "followups"}},
	{Key: "clinic", Name: "Clinic and healthcare", NameHi: "क्लिनिक",
		Stages:       []Stage{{"enquiry", "Enquiry", 20, ""}, {"booked", "Appointment booked", 60, ""}, {"visited", "Visited", 90, ""}, won(), lost()},
		CustomFields: []CustomField{{Key: "age", Label: "Age", Type: "number"}, {Key: "blood_group", Label: "Blood group", Type: "select", Options: []string{"A+", "A-", "B+", "B-", "O+", "O-", "AB+", "AB-"}}},
		Templates:    append([]map[string]string{{"name": "Appointment reminder", "body": "Hi {{name}}, reminder of your appointment tomorrow at {{business}}."}}, commonTemplates...),
		Services:     []map[string]any{{"name": "Consultation", "duration_min": 15, "price_paise": 50000}, {"name": "Follow-up visit", "duration_min": 10, "price_paise": 30000}},
		Tags:         []string{"new-patient", "regular"}, Suggested: []string{"appointments", "renewals", "customer_portal"}},
	{Key: "travel", Name: "Travel agency", NameHi: "ट्रैवल एजेंसी",
		Stages:       []Stage{{"enquiry", "Enquiry", 10, ""}, {"itinerary", "Itinerary sent", 40, ""}, {"advance", "Advance paid", 80, ""}, won(), lost()},
		CustomFields: []CustomField{{Key: "destination", Label: "Destination", Type: "text"}, {Key: "travel_date", Label: "Travel date", Type: "date"}, {Key: "pax", Label: "Travellers", Type: "number"}},
		Templates:    commonTemplates, Tags: []string{"honeymoon", "family", "corporate", "pilgrimage"},
		Suggested:    []string{"invoicing", "payments", "whatsapp", "campaigns"}},
	{Key: "services", Name: "Service business", NameHi: "सर्विस व्यवसाय",
		Stages:       []Stage{{"enquiry", "Enquiry", 10, ""}, {"inspection", "Inspection", 30, ""}, {"quote_sent", "Quote sent", 50, ""}, {"scheduled", "Job scheduled", 80, ""}, won(), lost()},
		CustomFields: []CustomField{{Key: "service_type", Label: "Service", Type: "text"}, {Key: "address_landmark", Label: "Landmark", Type: "text"}},
		Templates:    commonTemplates, Tags: []string{"amc", "one-time"},
		Services:     []map[string]any{{"name": "Service visit", "duration_min": 60, "price_paise": 49900}},
		Suggested:    []string{"tickets", "renewals", "field_visits", "appointments"}},
	{Key: "salon", Name: "Salon and spa", NameHi: "सैलून और स्पा",
		Stages:       []Stage{{"enquiry", "Enquiry", 20, ""}, {"booked", "Booked", 70, ""}, won(), lost()},
		CustomFields: []CustomField{{Key: "preferred_stylist", Label: "Preferred stylist", Type: "text"}},
		Templates:    commonTemplates, Tags: []string{"bridal", "regular"},
		Services:     []map[string]any{{"name": "Haircut", "duration_min": 30, "price_paise": 30000}, {"name": "Facial", "duration_min": 60, "price_paise": 120000}},
		Suggested:    []string{"appointments", "loyalty", "campaigns"}},
	{Key: "general", Name: "Other business", NameHi: "अन्य व्यवसाय",
		Stages:       []Stage{{"new", "New", 10, ""}, {"contacted", "Contacted", 30, ""}, {"quote", "Quote sent", 60, ""}, {"negotiation", "Negotiation", 80, ""}, won(), lost()},
		Templates:    commonTemplates, Suggested: []string{"contacts", "pipeline", "followups", "invoicing"}},
}

func industryByKey(k string) *Industry {
	for i := range Industries {
		if Industries[i].Key == k {
			return &Industries[i]
		}
	}
	return nil
}
