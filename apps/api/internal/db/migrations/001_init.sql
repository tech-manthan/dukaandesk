-- Mini CRM schema. Every business table carries tenant_id; every query filters on it.
create extension if not exists pgcrypto;

create table plans (
  code text primary key,
  name text not null,
  price_paise bigint not null default 0,
  max_users int not null default 1,
  max_contacts int not null default 1000,
  features text[] not null default '{}',
  active boolean not null default true
);

create table global_flags (
  feature_key text primary key,
  enabled boolean not null default true,
  rollout_percent int not null default 100 check (rollout_percent between 0 and 100),
  updated_at timestamptz not null default now()
);

create table tenants (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  slug text not null unique,
  plan_code text not null references plans(code),
  industry text,
  gstin text,
  state_code text not null default '07',
  address text,
  phone text,
  email text,
  branding jsonb not null default '{}',
  settings jsonb not null default '{}',
  status text not null default 'active' check (status in ('active','trial','suspended')),
  trial_ends_at timestamptz,
  invoice_seq int not null default 0,
  quote_seq int not null default 0,
  ticket_seq int not null default 0,
  created_at timestamptz not null default now()
);

create table tenant_flags (
  tenant_id uuid not null references tenants(id) on delete cascade,
  feature_key text not null,
  enabled boolean not null,
  updated_at timestamptz not null default now(),
  primary key (tenant_id, feature_key)
);

create table branches (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references tenants(id) on delete cascade,
  name text not null,
  address text,
  gstin text,
  state_code text,
  created_at timestamptz not null default now()
);

create table users (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid references tenants(id) on delete cascade,
  branch_id uuid references branches(id) on delete set null,
  name text not null,
  email text not null unique,
  phone text,
  password_hash text not null,
  role text not null check (role in ('superadmin','owner','admin','manager','sales','staff')),
  permissions jsonb not null default '{}',
  target_paise bigint not null default 0,
  language text not null default 'en',
  active boolean not null default true,
  last_login_at timestamptz,
  created_at timestamptz not null default now()
);

create table contacts (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references tenants(id) on delete cascade,
  branch_id uuid references branches(id) on delete set null,
  owner_id uuid references users(id) on delete set null,
  type text not null default 'lead' check (type in ('lead','customer','supplier')),
  name text not null,
  company text,
  phone text,
  email text,
  whatsapp text,
  gstin text,
  state_code text,
  address text,
  city text,
  pincode text,
  tags text[] not null default '{}',
  source text,
  birthday date,
  anniversary date,
  budget_paise bigint,
  custom jsonb not null default '{}',
  notes text,
  score int not null default 0,
  loyalty_points int not null default 0,
  referred_by uuid references contacts(id) on delete set null,
  referral_code text,
  portal_token text unique,
  last_contacted_at timestamptz,
  last_reply_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  deleted_at timestamptz
);
create index contacts_tenant_idx on contacts(tenant_id) where deleted_at is null;
create index contacts_phone_idx on contacts(tenant_id, phone);

create table pipelines (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references tenants(id) on delete cascade,
  name text not null,
  stages jsonb not null,
  is_default boolean not null default false,
  created_at timestamptz not null default now()
);

create table deals (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references tenants(id) on delete cascade,
  branch_id uuid references branches(id) on delete set null,
  contact_id uuid not null references contacts(id) on delete cascade,
  pipeline_id uuid references pipelines(id) on delete set null,
  owner_id uuid references users(id) on delete set null,
  title text not null,
  stage text not null,
  value_paise bigint not null default 0,
  source text,
  expected_close date,
  next_followup_at timestamptz,
  status text not null default 'open' check (status in ('open','won','lost')),
  lost_reason text,
  custom jsonb not null default '{}',
  closed_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  deleted_at timestamptz
);
create index deals_tenant_idx on deals(tenant_id, stage);

create table activities (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references tenants(id) on delete cascade,
  contact_id uuid references contacts(id) on delete cascade,
  deal_id uuid references deals(id) on delete cascade,
  user_id uuid references users(id) on delete set null,
  type text not null,
  body text,
  meta jsonb not null default '{}',
  created_at timestamptz not null default now()
);
create index activities_contact_idx on activities(tenant_id, contact_id, created_at desc);

create table tasks (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references tenants(id) on delete cascade,
  contact_id uuid references contacts(id) on delete cascade,
  deal_id uuid references deals(id) on delete cascade,
  assignee_id uuid references users(id) on delete set null,
  owner_id uuid references users(id) on delete set null,
  title text not null,
  notes text,
  due_at timestamptz not null,
  remind_via text[] not null default '{app}',
  status text not null default 'open' check (status in ('open','done','cancelled')),
  reminded_at timestamptz,
  completed_at timestamptz,
  created_at timestamptz not null default now(),
  deleted_at timestamptz
);
create index tasks_due_idx on tasks(tenant_id, status, due_at);

create table notifications (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references tenants(id) on delete cascade,
  user_id uuid references users(id) on delete cascade,
  title text not null,
  body text,
  link text,
  read_at timestamptz,
  created_at timestamptz not null default now()
);

-- Every message sent through an adapter (WhatsApp, SMS, email). Mock adapters only record here.
create table outbox (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid references tenants(id) on delete cascade,
  channel text not null,
  recipient text not null,
  contact_id uuid references contacts(id) on delete set null,
  template text,
  body text not null,
  status text not null default 'sent',
  provider text not null,
  provider_ref text,
  error text,
  created_at timestamptz not null default now()
);

create table messages (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references tenants(id) on delete cascade,
  contact_id uuid not null references contacts(id) on delete cascade,
  channel text not null default 'whatsapp',
  direction text not null check (direction in ('in','out')),
  body text not null,
  template text,
  status text not null default 'sent',
  user_id uuid references users(id) on delete set null,
  read_at timestamptz,
  created_at timestamptz not null default now()
);
create index messages_contact_idx on messages(tenant_id, contact_id, created_at);

create table message_templates (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references tenants(id) on delete cascade,
  channel text not null default 'whatsapp',
  name text not null,
  language text not null default 'en',
  body text not null,
  created_at timestamptz not null default now()
);

create table products (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references tenants(id) on delete cascade,
  branch_id uuid references branches(id) on delete set null,
  name text not null,
  sku text,
  hsn text,
  unit text not null default 'pcs',
  kind text not null default 'product' check (kind in ('product','service')),
  price_paise bigint not null default 0,
  gst_rate numeric(5,2) not null default 18,
  stock numeric(14,3) not null default 0,
  low_stock_at numeric(14,3),
  active boolean not null default true,
  created_at timestamptz not null default now(),
  deleted_at timestamptz
);

create table documents (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references tenants(id) on delete cascade,
  branch_id uuid references branches(id) on delete set null,
  kind text not null check (kind in ('quote','invoice')),
  number text not null,
  contact_id uuid not null references contacts(id),
  deal_id uuid references deals(id) on delete set null,
  issue_date date not null default current_date,
  due_date date,
  place_of_supply text not null,
  seller_state text not null,
  items jsonb not null,
  subtotal_paise bigint not null default 0,
  discount_paise bigint not null default 0,
  taxable_paise bigint not null default 0,
  cgst_paise bigint not null default 0,
  sgst_paise bigint not null default 0,
  igst_paise bigint not null default 0,
  round_off_paise bigint not null default 0,
  total_paise bigint not null default 0,
  paid_paise bigint not null default 0,
  coupon_code text,
  status text not null default 'draft',
  notes text,
  terms text,
  converted_from uuid references documents(id),
  last_reminded_at timestamptz,
  created_by uuid references users(id) on delete set null,
  created_at timestamptz not null default now(),
  deleted_at timestamptz,
  unique (tenant_id, kind, number)
);

create table payments (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references tenants(id) on delete cascade,
  document_id uuid references documents(id) on delete set null,
  contact_id uuid references contacts(id) on delete set null,
  amount_paise bigint not null check (amount_paise > 0),
  method text not null check (method in ('upi','cash','bank','card','cheque')),
  status text not null default 'pending' check (status in ('pending','paid','failed','cancelled')),
  provider text,
  provider_ref text unique,
  link_url text,
  upi_uri text,
  paid_at timestamptz,
  created_at timestamptz not null default now()
);

create table visits (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references tenants(id) on delete cascade,
  user_id uuid references users(id) on delete set null,
  owner_id uuid references users(id) on delete set null,
  contact_id uuid references contacts(id) on delete set null,
  check_in_at timestamptz not null default now(),
  check_in_lat double precision,
  check_in_lng double precision,
  check_out_at timestamptz,
  purpose text,
  notes text,
  photos text[] not null default '{}',
  created_at timestamptz not null default now(),
  deleted_at timestamptz
);

create table calls (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references tenants(id) on delete cascade,
  contact_id uuid references contacts(id) on delete set null,
  user_id uuid references users(id) on delete set null,
  owner_id uuid references users(id) on delete set null,
  direction text not null default 'out' check (direction in ('in','out','missed')),
  duration_sec int not null default 0,
  outcome text,
  notes text,
  started_at timestamptz not null default now(),
  created_at timestamptz not null default now(),
  deleted_at timestamptz
);

create table campaigns (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references tenants(id) on delete cascade,
  name text not null,
  channel text not null default 'whatsapp' check (channel in ('whatsapp','sms','email')),
  kind text not null default 'custom' check (kind in ('custom','festival','birthday','anniversary')),
  audience jsonb not null default '{}',
  body text not null,
  scheduled_at timestamptz,
  status text not null default 'draft' check (status in ('draft','scheduled','sent','active','cancelled')),
  stats jsonb not null default '{}',
  sent_at timestamptz,
  created_at timestamptz not null default now(),
  deleted_at timestamptz
);

create table appointment_services (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references tenants(id) on delete cascade,
  name text not null,
  duration_min int not null default 30,
  price_paise bigint not null default 0,
  staff_ids uuid[] not null default '{}',
  -- {"mon":["10:00","19:00"], ...}
  hours jsonb not null default '{"mon":["10:00","19:00"],"tue":["10:00","19:00"],"wed":["10:00","19:00"],"thu":["10:00","19:00"],"fri":["10:00","19:00"],"sat":["10:00","17:00"]}',
  active boolean not null default true,
  created_at timestamptz not null default now(),
  deleted_at timestamptz
);

create table appointments (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references tenants(id) on delete cascade,
  service_id uuid references appointment_services(id) on delete set null,
  contact_id uuid references contacts(id) on delete set null,
  staff_id uuid references users(id) on delete set null,
  starts_at timestamptz not null,
  ends_at timestamptz not null,
  status text not null default 'booked' check (status in ('booked','confirmed','done','cancelled','no_show')),
  notes text,
  source text not null default 'staff',
  created_at timestamptz not null default now(),
  deleted_at timestamptz
);

create table tickets (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references tenants(id) on delete cascade,
  number text not null,
  contact_id uuid references contacts(id) on delete set null,
  assignee_id uuid references users(id) on delete set null,
  owner_id uuid references users(id) on delete set null,
  subject text not null,
  description text,
  priority text not null default 'normal' check (priority in ('low','normal','high','urgent')),
  status text not null default 'open' check (status in ('open','in_progress','waiting','resolved','closed')),
  resolved_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  deleted_at timestamptz
);

create table contracts (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references tenants(id) on delete cascade,
  contact_id uuid not null references contacts(id) on delete cascade,
  product_id uuid references products(id) on delete set null,
  kind text not null default 'amc' check (kind in ('amc','warranty','subscription','insurance','other')),
  title text not null,
  start_date date not null,
  end_date date not null,
  amount_paise bigint not null default 0,
  remind_days_before int not null default 15,
  status text not null default 'active' check (status in ('active','renewed','expired','cancelled')),
  last_reminded_at timestamptz,
  created_at timestamptz not null default now(),
  deleted_at timestamptz
);

create table cashbook (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references tenants(id) on delete cascade,
  branch_id uuid references branches(id) on delete set null,
  entry_date date not null default current_date,
  direction text not null check (direction in ('in','out')),
  amount_paise bigint not null check (amount_paise > 0),
  category text not null default 'general',
  mode text not null default 'cash',
  note text,
  document_id uuid references documents(id) on delete set null,
  created_by uuid references users(id) on delete set null,
  created_at timestamptz not null default now(),
  deleted_at timestamptz
);

-- Khata: "gave" means credit given to the customer (they owe more); "got" means money received.
create table khata_entries (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references tenants(id) on delete cascade,
  contact_id uuid not null references contacts(id) on delete cascade,
  kind text not null check (kind in ('gave','got')),
  amount_paise bigint not null check (amount_paise > 0),
  note text,
  entry_date date not null default current_date,
  due_date date,
  created_by uuid references users(id) on delete set null,
  created_at timestamptz not null default now(),
  deleted_at timestamptz
);
create index khata_contact_idx on khata_entries(tenant_id, contact_id);

create table loyalty_ledger (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references tenants(id) on delete cascade,
  contact_id uuid not null references contacts(id) on delete cascade,
  points int not null,
  reason text not null,
  ref text,
  created_at timestamptz not null default now()
);

create table coupons (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references tenants(id) on delete cascade,
  code text not null,
  kind text not null default 'percent' check (kind in ('percent','flat')),
  value bigint not null,
  min_order_paise bigint not null default 0,
  valid_till date,
  max_uses int,
  uses int not null default 0,
  active boolean not null default true,
  created_at timestamptz not null default now(),
  deleted_at timestamptz,
  unique (tenant_id, code)
);

create table automations (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references tenants(id) on delete cascade,
  name text not null,
  trigger text not null,
  conditions jsonb not null default '[]',
  actions jsonb not null default '[]',
  active boolean not null default true,
  run_count int not null default 0,
  last_run_at timestamptz,
  created_at timestamptz not null default now(),
  deleted_at timestamptz
);

create table web_forms (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references tenants(id) on delete cascade,
  name text not null,
  public_key text not null unique default encode(gen_random_bytes(12),'hex'),
  fields jsonb not null default '["name","phone","email","message"]',
  default_tags text[] not null default '{}',
  active boolean not null default true,
  created_at timestamptz not null default now(),
  deleted_at timestamptz
);

create table integrations (
  tenant_id uuid not null references tenants(id) on delete cascade,
  provider text not null,
  config jsonb not null default '{}',
  webhook_key text not null default encode(gen_random_bytes(12),'hex'),
  enabled boolean not null default true,
  last_sync_at timestamptz,
  primary key (tenant_id, provider)
);

create table audit_log (
  id bigserial primary key,
  tenant_id uuid references tenants(id) on delete cascade,
  user_id uuid,
  action text not null,
  entity text,
  entity_id text,
  meta jsonb not null default '{}',
  ip text,
  created_at timestamptz not null default now()
);
create index audit_tenant_idx on audit_log(tenant_id, created_at desc);

create table backups (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references tenants(id) on delete cascade,
  location text not null,
  size_bytes bigint not null default 0,
  region text not null default 'ap-south-1 (Mumbai)',
  status text not null default 'done',
  created_at timestamptz not null default now()
);

-- Idempotency for offline mobile sync: each queued operation has a client-made id.
create table sync_ops (
  op_id text not null,
  tenant_id uuid not null references tenants(id) on delete cascade,
  user_id uuid,
  result jsonb not null default '{}',
  applied_at timestamptz not null default now(),
  primary key (tenant_id, op_id)
);

create table subscriptions (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references tenants(id) on delete cascade,
  plan_code text not null references plans(code),
  amount_paise bigint not null,
  period_start date not null,
  period_end date not null,
  status text not null default 'due' check (status in ('due','paid','waived')),
  created_at timestamptz not null default now()
);
