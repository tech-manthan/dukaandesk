import type { FeatureKey } from './features';

export interface PlanDef {
  code: 'starter' | 'growth' | 'pro';
  name: string;
  /** Monthly price in paise. Sample prices only, set real ones in the super-admin panel. */
  pricePaise: number;
  maxUsers: number;
  maxContacts: number;
  features: FeatureKey[];
}

const STARTER: FeatureKey[] = ['contacts', 'pipeline', 'followups', 'invoicing', 'payments', 'catalogue', 'reports', 'languages_offline', 'khata', 'industry_templates'];
const GROWTH: FeatureKey[] = [...STARTER, 'whatsapp', 'staff', 'calls', 'campaigns', 'ai_assistant', 'lead_scoring', 'customer_portal', 'appointments', 'tickets', 'renewals', 'cashbook', 'field_visits'];
const PRO: FeatureKey[] = [...GROWTH, 'integrations', 'voice_notes', 'card_scanner', 'loyalty', 'automations', 'multi_branch', 'data_safety'];

export const PLANS: PlanDef[] = [
  { code: 'starter', name: 'Starter', pricePaise: 49900, maxUsers: 2, maxContacts: 1000, features: STARTER },
  { code: 'growth', name: 'Growth', pricePaise: 149900, maxUsers: 10, maxContacts: 10000, features: GROWTH },
  { code: 'pro', name: 'Pro', pricePaise: 399900, maxUsers: 50, maxContacts: 100000, features: PRO },
];
export const planByCode = (c: string) => PLANS.find((p) => p.code === c);
