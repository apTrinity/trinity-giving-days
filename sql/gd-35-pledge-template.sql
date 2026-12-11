-- Giving platform (main Supabase) - the pledge reminder email template staff edit in the admin
-- (Pledges -> More -> Edit email template): subject, wording, links and special funds.
-- Empty (null) means the built-in wording, so nothing changes until someone saves a template.
-- Safe to run any time; adds one column.
alter table public.gd_settings add column if not exists pledge_template jsonb;
