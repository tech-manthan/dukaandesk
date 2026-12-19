-- Two-factor sign-in, expiring portal links and webhook replay protection.
alter table users add column if not exists totp_secret text;          -- AES-GCM sealed, base64
alter table users add column if not exists totp_enabled boolean not null default false;
alter table users add column if not exists totp_last_step bigint not null default 0;  -- stops a code being used twice
alter table users add column if not exists recovery_codes text[] not null default '{}'; -- sha256 hex of unused codes

alter table contacts add column if not exists portal_token_expires_at timestamptz;

create table if not exists webhook_replays (
  id text primary key,                  -- provider + signature, or provider + message id
  received_at timestamptz not null default now()
);
create index if not exists webhook_replays_time_idx on webhook_replays(received_at);

-- Links made before expiry existed keep working for 30 more days.
update contacts set portal_token_expires_at = now() + interval '30 days' where portal_token is not null and portal_token_expires_at is null;
