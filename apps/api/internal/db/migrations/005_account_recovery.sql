-- Password reset, a business-wide two-factor requirement, and the support step for a lost phone.

create table if not exists password_resets (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references users(id) on delete cascade,
  token_hash text not null unique,      -- sha256 hex; the token itself is only in the email
  ip text,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null,
  used_at timestamptz
);
create index if not exists password_resets_user_idx on password_resets(user_id, created_at);

alter table tenants add column if not exists require_mfa boolean not null default false;

create table if not exists mfa_resets (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references users(id) on delete cascade,
  tenant_id uuid references tenants(id) on delete cascade,
  requested_by uuid not null references users(id),
  reason text not null,
  -- pending: waiting for the code sent to the phone on file
  -- waiting: code checked, the delay is running and the person can cancel
  -- done, cancelled, failed (too many wrong codes or the code ran out)
  status text not null default 'pending',
  code_hash text,
  code_attempts int not null default 0,
  code_expires_at timestamptz,
  sent_to text,                         -- 'sms' or 'email', never the number itself
  cancel_hash text unique,
  effective_at timestamptz,
  verified_at timestamptz,
  completed_at timestamptz,
  completed_by uuid references users(id),
  cancelled_at timestamptz,
  cancelled_how text,
  created_at timestamptz not null default now()
);
create unique index if not exists mfa_resets_open_idx on mfa_resets(user_id) where status in ('pending','waiting');
