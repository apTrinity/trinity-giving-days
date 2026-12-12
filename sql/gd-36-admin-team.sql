-- gd-36: Admin team list and activity log (Team page in the admin, 12/2026).
-- Run once in the MAIN Supabase project (SQL editor) BEFORE pushing the code that uses it.
-- Safe to run twice.

-- Who may sign in to the admin, and as what. Emails on ADMIN_EMAILS (Render) are always Owners
-- and do not need a row here. A removed person keeps their row (removed_at set) for the record.
create table if not exists admin_team (
  email       text primary key check (email = lower(email)),
  role        text not null check (role in ('owner', 'staff')),
  added_by    text,
  added_at    timestamptz not null default now(),
  removed_at  timestamptz,
  removed_by  text
);

-- Every change made in the admin (and every full-list download): who, when, what.
create table if not exists admin_activity (
  id      bigint generated always as identity primary key,
  at      timestamptz not null default now(),
  email   text,
  role    text,
  action  text not null,
  detail  text,
  status  int,
  ip      text
);
create index if not exists admin_activity_at_idx on admin_activity (at desc);

-- Same rule as every other table: row-level security on, no policies, so only the server
-- (service key) can read or write. The public key in the browser cannot see these tables.
alter table admin_team enable row level security;
alter table admin_activity enable row level security;
