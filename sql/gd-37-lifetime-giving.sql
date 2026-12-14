-- Giving Days project (main Supabase) - lifetime giving, three ways, for other tools (Returned Mail).
-- Safe to run more than once. Run it BEFORE the next sync APPLY (the sync works without it, it just skips these fields).
--   lifetime_af          RE "Lifetime AF Giving"
--   lifetime_restricted  RE "Lifetime Restricted"
--   lifetime_events      RE "Lifetime Event Tickets"
-- Saved on both spouses of a household, like the other giving fields. Read through POST /api/tools/giving (tools-api.js).
alter table public.gd_donors
  add column if not exists lifetime_af numeric,
  add column if not exists lifetime_restricted numeric,
  add column if not exists lifetime_events numeric;
