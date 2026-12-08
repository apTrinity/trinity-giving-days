-- Monthly (recurring) gifts from the Trinity Fund page (public/give.html), when GD_RECURRING=on on Render.
-- The donor's first payment is an ordinary row in gd_gifts (it flows to RE through the usual CSV import). This table holds the
-- REST of the monthly gift: the amount, the date of the next payment, the donor's saved-card token from Blackbaud (a secret,
-- never sent to a browser) and where the RE recurring gift stands. Staff create the RE recurring gift from the admin "Monthly" tab
-- (or automatically when GD_RECURRING_AUTO=on); RE and Blackbaud then charge the card on the schedule.
-- Safe to run more than once. Run it BEFORE switching GD_RECURRING on.

create table if not exists public.gd_recurring (
  id             uuid primary key default gen_random_uuid(),
  gift_id        uuid references public.gd_gifts(id) on delete set null,   -- the first payment
  transaction_id text not null unique,                                      -- the first payment's Blackbaud transaction (stops it being recorded twice)
  frequency      text not null default 'MONTHLY' check (frequency in ('MONTHLY')),
  amount         numeric not null check (amount > 0),
  start_date     date not null,                                             -- the first scheduled payment AFTER the one already taken
  first_name     text,
  last_name      text,
  email          text,
  anonymous      boolean not null default false,
  donor_id       uuid references public.gd_donors(id) on delete set null,
  constituent_id text,                                                      -- RE system record id the gift is created on; blank until known
  account_token  text,                                                      -- Blackbaud saved-card token: SECRET, server side only
  status         text not null default 'needs_review'
                 check (status in ('needs_review', 'ready', 'creating', 'created', 'check_in_re', 'failed', 'cancelled', 'no_token', 'test')),
  re_gift_id     text,                                                      -- the RE recurring gift, once created
  note           text,
  is_test        boolean not null default false,
  created_at     timestamptz not null default now(),
  updated_at     timestamptz not null default now()
);
create index if not exists gd_recurring_status_idx on public.gd_recurring (status);

alter table public.gd_recurring enable row level security;
revoke all on public.gd_recurring from anon, authenticated;
grant select, insert, update, delete on public.gd_recurring to service_role;

-- Which monthly gift a first payment belongs to (the admin and the RE export mark it).
alter table public.gd_gifts add column if not exists recurring_id uuid references public.gd_recurring(id) on delete set null;
