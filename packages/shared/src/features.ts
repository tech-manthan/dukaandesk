// The 30 modules of the Mini CRM. Every business-facing module is a feature flag.
// A flag is effective for a business when: the platform has it switched on (global),
// the business's plan includes it or an override switches it on, no override switches
// it off, and every feature it depends on is effective too.

export type FeatureKey =
  | 'contacts' | 'pipeline' | 'followups' | 'whatsapp' | 'invoicing' | 'payments'
  | 'catalogue' | 'staff' | 'field_visits' | 'calls' | 'campaigns' | 'reports'
  | 'languages_offline' | 'integrations' | 'ai_assistant' | 'lead_scoring' | 'voice_notes'
  | 'card_scanner' | 'customer_portal' | 'appointments' | 'tickets' | 'renewals'
  | 'cashbook' | 'khata' | 'loyalty' | 'industry_templates' | 'automations'
  | 'multi_branch' | 'data_safety' | 'super_admin';

export interface FeatureDef {
  no: number;
  key: FeatureKey;
  name: string;
  nameHi: string;
  description: string;
  dependsOn: FeatureKey[];
  /** Platform-level module that is never switched per business. */
  platform?: boolean;
  /** Part of the suggested first version. */
  v1?: boolean;
  /** Surfaces where the module shows. */
  surfaces: Array<'web' | 'desktop' | 'mobile' | 'portal' | 'admin'>;
}

const ALL: FeatureDef['surfaces'] = ['web', 'desktop', 'mobile'];

export const FEATURES: FeatureDef[] = [
  { no: 1, key: 'contacts', name: 'Contacts', nameHi: 'संपर्क', description: 'Customers and leads with tags, notes, custom fields, Excel/phone import', dependsOn: [], v1: true, surfaces: ALL },
  { no: 2, key: 'pipeline', name: 'Leads pipeline', nameHi: 'लीड पाइपलाइन', description: 'Stages, source, value and next follow-up date for each deal', dependsOn: ['contacts'], v1: true, surfaces: ALL },
  { no: 3, key: 'followups', name: 'Follow-ups and reminders', nameHi: 'फॉलो-अप और रिमाइंडर', description: 'Tasks with in-app and WhatsApp alerts', dependsOn: ['contacts'], v1: true, surfaces: ALL },
  { no: 4, key: 'whatsapp', name: 'WhatsApp inbox', nameHi: 'व्हाट्सऐप इनबॉक्स', description: 'Chats, templates and broadcasts logged against the contact', dependsOn: ['contacts'], v1: true, surfaces: ALL },
  { no: 5, key: 'invoicing', name: 'Quotes and GST invoices', nameHi: 'कोटेशन और GST बिल', description: 'Branded quotes and invoices with GSTIN, HSN, CGST/SGST/IGST', dependsOn: ['contacts'], v1: true, surfaces: ALL },
  { no: 6, key: 'payments', name: 'Payments', nameHi: 'भुगतान', description: 'UPI links and QR, part payments, automatic dues reminders', dependsOn: ['invoicing'], v1: true, surfaces: ALL },
  { no: 7, key: 'catalogue', name: 'Products and services', nameHi: 'उत्पाद और सेवाएं', description: 'Catalogue with prices, HSN, GST rate and stock', dependsOn: [], surfaces: ALL },
  { no: 8, key: 'staff', name: 'Staff and roles', nameHi: 'स्टाफ और भूमिकाएं', description: 'Salespeople with own leads, targets and permissions', dependsOn: [], surfaces: ['web', 'desktop'] },
  { no: 9, key: 'field_visits', name: 'Field visits', nameHi: 'फील्ड विज़िट', description: 'Check-in with location, visit notes and photos', dependsOn: ['contacts'], surfaces: ALL },
  { no: 10, key: 'calls', name: 'Calls', nameHi: 'कॉल', description: 'Click to call, call logs and notes after a call', dependsOn: ['contacts'], surfaces: ALL },
  { no: 11, key: 'campaigns', name: 'Campaigns', nameHi: 'अभियान', description: 'Festival offers and birthday wishes by WhatsApp, SMS or email', dependsOn: ['contacts'], surfaces: ['web', 'desktop'] },
  { no: 12, key: 'reports', name: 'Reports', nameHi: 'रिपोर्ट', description: 'Sales by person, lead sources, conversion and dues dashboard', dependsOn: [], v1: true, surfaces: ALL },
  { no: 13, key: 'languages_offline', name: 'Languages and offline', nameHi: 'भाषाएं और ऑफ़लाइन', description: 'Hindi and regional languages, offline mobile with sync', dependsOn: [], surfaces: ALL },
  { no: 14, key: 'integrations', name: 'Integrations', nameHi: 'इंटीग्रेशन', description: 'Tally and Zoho Books export, web forms, IndiaMART and JustDial leads', dependsOn: ['contacts'], surfaces: ['web', 'desktop'] },
  { no: 15, key: 'ai_assistant', name: 'AI assistant', nameHi: 'AI सहायक', description: 'Writes replies and follow-ups, sums up history, suggests next action', dependsOn: ['contacts'], v1: true, surfaces: ALL },
  { no: 16, key: 'lead_scoring', name: 'Lead scoring', nameHi: 'लीड स्कोरिंग', description: 'Hot leads by activity, budget and reply speed', dependsOn: ['pipeline'], surfaces: ALL },
  { no: 17, key: 'voice_notes', name: 'Voice notes to CRM', nameHi: 'वॉइस नोट से CRM', description: 'Speak in Hindi or English, becomes a note, task or lead', dependsOn: ['contacts'], surfaces: ['mobile', 'web'] },
  { no: 18, key: 'card_scanner', name: 'Business card scanner', nameHi: 'विज़िटिंग कार्ड स्कैनर', description: 'Snap a visiting card and the contact is created', dependsOn: ['contacts'], surfaces: ['mobile', 'web'] },
  { no: 19, key: 'customer_portal', name: 'Customer portal', nameHi: 'ग्राहक पोर्टल', description: 'Customers see quotes, invoices and dues and pay from one link', dependsOn: ['invoicing'], surfaces: ['portal', 'web'] },
  { no: 20, key: 'appointments', name: 'Appointments', nameHi: 'अपॉइंटमेंट', description: 'Booking links and slots for service businesses', dependsOn: ['contacts'], surfaces: ['portal', 'web', 'desktop', 'mobile'] },
  { no: 21, key: 'tickets', name: 'Support tickets', nameHi: 'सपोर्ट टिकट', description: 'Complaints and service requests with WhatsApp status updates', dependsOn: ['contacts'], surfaces: ALL },
  { no: 22, key: 'renewals', name: 'AMC and renewals', nameHi: 'AMC और नवीनीकरण', description: 'Reminders before warranties, contracts and subscriptions expire', dependsOn: ['contacts'], surfaces: ALL },
  { no: 23, key: 'cashbook', name: 'Expenses and daily cash book', nameHi: 'खर्च और रोज़ का कैश बुक', description: 'Money in and out, profit for the day', dependsOn: [], surfaces: ALL },
  { no: 24, key: 'khata', name: 'Khata ledger', nameHi: 'खाता बही', description: 'Credit to regular customers with running balance and reminders', dependsOn: ['contacts'], v1: true, surfaces: ALL },
  { no: 25, key: 'loyalty', name: 'Loyalty and referrals', nameHi: 'लॉयल्टी और रेफ़रल', description: 'Points, coupons and referral rewards', dependsOn: ['contacts'], surfaces: ['web', 'desktop', 'portal'] },
  { no: 26, key: 'industry_templates', name: 'Industry templates', nameHi: 'उद्योग टेम्पलेट', description: 'Ready setups for retail, real estate, education, clinics, travel, services', dependsOn: [], v1: true, surfaces: ['web', 'desktop'] },
  { no: 27, key: 'automations', name: 'Automations', nameHi: 'ऑटोमेशन', description: 'When this happens, do that rules', dependsOn: [], surfaces: ['web', 'desktop'] },
  { no: 28, key: 'multi_branch', name: 'Multi-branch', nameHi: 'मल्टी-ब्रांच', description: 'One owner dashboard across shops with separate teams and stock', dependsOn: ['staff'], surfaces: ['web', 'desktop'] },
  { no: 29, key: 'data_safety', name: 'Data safety', nameHi: 'डेटा सुरक्षा', description: 'Daily backups, activity log, data stored in India', dependsOn: [], surfaces: ['web', 'desktop'] },
  { no: 30, key: 'super_admin', name: 'Super-admin panel', nameHi: 'सुपर-एडमिन पैनल', description: 'Switch flags per business, manage plans and billing, see usage', dependsOn: [], platform: true, v1: true, surfaces: ['admin'] },
];

export const FEATURE_KEYS = FEATURES.map((f) => f.key);
export const BUSINESS_FEATURES = FEATURES.filter((f) => !f.platform);
export const featureByKey = (k: string) => FEATURES.find((f) => f.key === k);

export interface FlagInputs {
  planFeatures: string[];
  overrides: Record<string, boolean>;
  /** Platform switches: feature -> { enabled, rolloutPercent } */
  global?: Record<string, { enabled: boolean; rolloutPercent?: number }>;
  tenantId?: string;
}

/** Stable 0..99 bucket for percentage rollouts. */
export function rolloutBucket(tenantId: string, key: string): number {
  let h = 2166136261;
  const s = `${tenantId}:${key}`;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0) % 100;
}

export type FlagMap = Record<FeatureKey, boolean>;

export function resolveFlags(input: FlagInputs): FlagMap {
  const raw: Record<string, boolean> = {};
  for (const f of BUSINESS_FEATURES) {
    let on = input.planFeatures.includes(f.key);
    if (f.key in input.overrides) on = input.overrides[f.key];
    const g = input.global?.[f.key];
    if (g) {
      if (!g.enabled) on = false;
      else if (g.rolloutPercent !== undefined && g.rolloutPercent < 100 && input.tenantId) {
        if (rolloutBucket(input.tenantId, f.key) >= g.rolloutPercent) on = false;
      }
    }
    raw[f.key] = on;
  }
  // Dependencies: a feature is only on when everything it needs is on (transitively).
  const memo: Record<string, boolean> = {};
  const eff = (k: string, seen: Set<string>): boolean => {
    if (k in memo) return memo[k];
    if (seen.has(k)) return false;
    seen.add(k);
    const def = featureByKey(k);
    const ok = !!raw[k] && (def?.dependsOn ?? []).every((d) => eff(d, seen));
    memo[k] = ok;
    return ok;
  };
  const out = {} as FlagMap;
  for (const f of BUSINESS_FEATURES) out[f.key] = eff(f.key, new Set());
  out.super_admin = false;
  return out;
}

/** Features that would switch off if `key` were switched off. */
export function dependents(key: FeatureKey): FeatureKey[] {
  const out = new Set<FeatureKey>();
  const walk = (k: FeatureKey) => {
    for (const f of FEATURES) if (f.dependsOn.includes(k) && !out.has(f.key)) { out.add(f.key); walk(f.key); }
  };
  walk(key);
  return [...out];
}
