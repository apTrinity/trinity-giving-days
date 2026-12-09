-- Giving platform (main Supabase) - pledges paid automatically (EFT? = Yes in RE query 15639).
-- These pledges are shown in their own "Auto-pay" view on the Pledges tab and never get reminder emails.
-- Safe to run any time; adds one column with a default.
alter table public.gd_pledges add column if not exists auto_pay boolean not null default false;
