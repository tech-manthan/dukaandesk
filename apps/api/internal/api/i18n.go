package api

// Interface strings (feature 13). English and Hindi are complete for the main screens;
// Marathi, Gujarati, Tamil, Telugu and Bengali cover navigation and common actions,
// and fall back to English for anything missing.

var i18n = map[string]map[string]string{
	"en": {
		"app.name": "DukaanDesk", "nav.dashboard": "Dashboard", "nav.contacts": "Contacts", "nav.pipeline": "Pipeline", "nav.followups": "Follow-ups",
		"nav.inbox": "WhatsApp", "nav.invoices": "Quotes & invoices", "nav.payments": "Payments", "nav.products": "Products", "nav.staff": "Team",
		"nav.visits": "Field visits", "nav.calls": "Calls", "nav.campaigns": "Campaigns", "nav.reports": "Reports", "nav.khata": "Khata",
		"nav.cashbook": "Cash book", "nav.appointments": "Appointments", "nav.tickets": "Tickets", "nav.renewals": "Renewals",
		"nav.loyalty": "Loyalty", "nav.automations": "Automations", "nav.integrations": "Integrations", "nav.settings": "Settings",
		"nav.branches": "Branches", "nav.data": "Data safety", "nav.today": "Today",
		"action.save": "Save", "action.cancel": "Cancel", "action.add": "Add", "action.search": "Search", "action.call": "Call",
		"action.whatsapp": "WhatsApp", "action.delete": "Delete", "action.edit": "Edit", "action.send": "Send", "action.sync": "Sync now",
		"contact.lead": "Lead", "contact.customer": "Customer", "contact.new": "New contact", "contact.name": "Name", "contact.phone": "Phone",
		"khata.gave": "You gave", "khata.got": "You got", "khata.balance": "Balance", "khata.remind": "Send reminder",
		"offline.banner": "You're offline. Changes are saved on this phone and will sync.", "offline.pending": "{{n}} changes waiting to sync",
		"dashboard.dues": "Money to collect", "dashboard.today_cash": "Today's cash", "dashboard.hot_leads": "Hot leads", "dashboard.pipeline_value": "Pipeline value",
		"login.title": "Sign in to DukaanDesk", "login.email": "Email", "login.password": "Password",
	},
	"hi": {
		"app.name": "दुकानडेस्क", "nav.dashboard": "डैशबोर्ड", "nav.contacts": "संपर्क", "nav.pipeline": "पाइपलाइन", "nav.followups": "फॉलो-अप",
		"nav.inbox": "व्हाट्सऐप", "nav.invoices": "कोटेशन और बिल", "nav.payments": "भुगतान", "nav.products": "उत्पाद", "nav.staff": "टीम",
		"nav.visits": "फील्ड विज़िट", "nav.calls": "कॉल", "nav.campaigns": "अभियान", "nav.reports": "रिपोर्ट", "nav.khata": "खाता",
		"nav.cashbook": "कैश बुक", "nav.appointments": "अपॉइंटमेंट", "nav.tickets": "टिकट", "nav.renewals": "नवीनीकरण",
		"nav.loyalty": "लॉयल्टी", "nav.automations": "ऑटोमेशन", "nav.integrations": "इंटीग्रेशन", "nav.settings": "सेटिंग्स",
		"nav.branches": "ब्रांच", "nav.data": "डेटा सुरक्षा", "nav.today": "आज",
		"action.save": "सेव करें", "action.cancel": "रद्द करें", "action.add": "जोड़ें", "action.search": "खोजें", "action.call": "कॉल करें",
		"action.whatsapp": "व्हाट्सऐप", "action.delete": "हटाएं", "action.edit": "बदलें", "action.send": "भेजें", "action.sync": "अभी सिंक करें",
		"contact.lead": "लीड", "contact.customer": "ग्राहक", "contact.new": "नया संपर्क", "contact.name": "नाम", "contact.phone": "फ़ोन",
		"khata.gave": "आपने दिए", "khata.got": "आपको मिले", "khata.balance": "बकाया", "khata.remind": "याद दिलाएं",
		"offline.banner": "आप ऑफ़लाइन हैं। बदलाव इस फ़ोन पर सेव हैं और बाद में सिंक होंगे।", "offline.pending": "{{n}} बदलाव सिंक होने बाकी",
		"dashboard.dues": "वसूली बाकी", "dashboard.today_cash": "आज का कैश", "dashboard.hot_leads": "हॉट लीड", "dashboard.pipeline_value": "पाइपलाइन मूल्य",
		"login.title": "दुकानडेस्क में साइन इन करें", "login.email": "ईमेल", "login.password": "पासवर्ड",
	},
	"mr": {"nav.dashboard": "डॅशबोर्ड", "nav.contacts": "संपर्क", "nav.followups": "पाठपुरावा", "nav.invoices": "कोटेशन आणि बिल", "nav.khata": "खाते", "nav.reports": "अहवाल", "nav.settings": "सेटिंग्ज", "action.save": "जतन करा", "action.add": "जोडा", "action.search": "शोधा", "contact.customer": "ग्राहक", "khata.balance": "बाकी"},
	"gu": {"nav.dashboard": "ડેશબોર્ડ", "nav.contacts": "સંપર્કો", "nav.followups": "ફોલો-અપ", "nav.invoices": "ક્વોટ અને બિલ", "nav.khata": "ખાતું", "nav.reports": "રિપોર્ટ", "nav.settings": "સેટિંગ્સ", "action.save": "સાચવો", "action.add": "ઉમેરો", "action.search": "શોધો", "contact.customer": "ગ્રાહક", "khata.balance": "બાકી"},
	"ta": {"nav.dashboard": "டாஷ்போர்டு", "nav.contacts": "தொடர்புகள்", "nav.followups": "பின்தொடர்தல்", "nav.invoices": "விலைப்புள்ளி & பில்", "nav.khata": "கணக்கு", "nav.reports": "அறிக்கைகள்", "nav.settings": "அமைப்புகள்", "action.save": "சேமி", "action.add": "சேர்", "action.search": "தேடு", "contact.customer": "வாடிக்கையாளர்", "khata.balance": "நிலுவை"},
	"te": {"nav.dashboard": "డాష్‌బోర్డ్", "nav.contacts": "సంప్రదింపులు", "nav.followups": "ఫాలో-అప్", "nav.invoices": "కొటేషన్ & బిల్లు", "nav.khata": "ఖాతా", "nav.reports": "నివేదికలు", "nav.settings": "సెట్టింగ్‌లు", "action.save": "సేవ్", "action.add": "జోడించు", "action.search": "వెతుకు", "contact.customer": "కస్టమర్", "khata.balance": "బాకీ"},
	"bn": {"nav.dashboard": "ড্যাশবোর্ড", "nav.contacts": "পরিচিতি", "nav.followups": "ফলো-আপ", "nav.invoices": "কোটেশন ও বিল", "nav.khata": "খাতা", "nav.reports": "রিপোর্ট", "nav.settings": "সেটিংস", "action.save": "সংরক্ষণ", "action.add": "যোগ করুন", "action.search": "খুঁজুন", "contact.customer": "গ্রাহক", "khata.balance": "বাকি"},
}

var Languages = []map[string]string{
	{"code": "en", "name": "English"}, {"code": "hi", "name": "हिन्दी"}, {"code": "mr", "name": "मराठी"}, {"code": "gu", "name": "ગુજરાતી"},
	{"code": "ta", "name": "தமிழ்"}, {"code": "te", "name": "తెలుగు"}, {"code": "bn", "name": "বাংলা"},
}

// Strings returns the language's strings with English filled in for missing keys.
func Strings(lang string) map[string]any {
	out := map[string]string{}
	for k, v := range i18n["en"] {
		out[k] = v
	}
	for k, v := range i18n[lang] {
		out[k] = v
	}
	if _, ok := i18n[lang]; !ok {
		lang = "en"
	}
	return map[string]any{"lang": lang, "strings": out, "languages": Languages}
}
