-- Giving platform (main Supabase) - pledge reminders (admin Pledges tab, giving-days-pledges.js).
-- Replaces the Google Sheets "trinity-pledge-reminders" tool.
-- Safe to run any time; touches only new objects. Service role only, like the other gd tables.

-- One row per open pledge (RE gift), refreshed from RE query 15639. The RE columns are overwritten on every refresh;
-- the staff columns (status, notes, sent_at, sent_by, action_logged_at) are never touched by a refresh, so a
-- pledge's "Sent" status survives even when its RE data changes (the Sheet's status snapshot, keyed by gift ID).
create table if not exists public.gd_pledges (
  gift_id               text primary key,            -- RE gift ID (lookup ID shown in RE)
  gift_system_id        text,
  constituent_system_id text not null,
  constituent_id        text,                        -- RE constituent ID (lookup ID)
  name                  text,
  spouse                text,
  addressee             text,                        -- chosen addressee (alumni rule applied)
  salutation            text,                        -- chosen salutation (alumni rule applied)
  primary_code          text,                        -- highest constituency code in Trinity's hierarchy
  codes                 text[],
  email1                text,
  email2                text,
  address               text,
  fundraiser            text,
  gift_date             date,
  amount                numeric(12,2),
  balance               numeric(12,2),               -- whole pledge balance
  due_fy                numeric(12,2),               -- unpaid installments due this fiscal year
  next_due_date         date,
  next_due_amount       numeric(12,2),
  frequency             text,
  campaign              text,
  fund                  text,
  appeal                text,
  reference             text,
  installments          jsonb not null default '[]', -- [{date, amount, balance}]
  in_query              boolean not null default true,  -- false = no longer returned by the query (usually paid in full)
  paid_auto             boolean not null default false, -- status was set to Paid by a refresh (not by staff)
  status                text not null default 'Awaiting Status',
  notes                 text,
  sent_at               timestamptz,
  sent_by               text,
  action_logged_at      timestamptz,                 -- RE Action "Pledge Reminder" logged
  first_seen_at         timestamptz not null default now(),
  refreshed_at          timestamptz not null default now()
);
create index if not exists gd_pledges_constituent_idx on public.gd_pledges (constituent_system_id);

-- Every reminder email sent (or test copy), in place of the Gmail Sent folder.
create table if not exists public.gd_pledge_sends (
  id                    bigint generated always as identity primary key,
  at                    timestamptz not null default now(),
  by                    text,
  constituent_system_id text,
  gift_ids              text[],
  to_email              text,
  cc_email              text,
  subject               text,
  html                  text,
  is_test               boolean not null default false,
  ok                    boolean not null default false,
  error                 text,
  action_ok             boolean,
  action_error          text
);
create index if not exists gd_pledge_sends_at_idx on public.gd_pledge_sends (at desc);

alter table public.gd_pledges enable row level security;
alter table public.gd_pledge_sends enable row level security;
grant select, insert, update, delete on public.gd_pledges to service_role;
grant select, insert, update, delete on public.gd_pledge_sends to service_role;
grant usage, select on sequence public.gd_pledge_sends_id_seq to service_role;
