-- Security hardening: revocable sessions and login lockout.
alter table users add column if not exists token_version int not null default 0;
alter table users add column if not exists failed_logins int not null default 0;
alter table users add column if not exists locked_until timestamptz;
