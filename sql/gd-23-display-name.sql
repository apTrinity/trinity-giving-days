-- Giving Days project (main Supabase) - an optional "name on the donor wall" for a gift, set by hand in the admin gift window.
-- Safe to run more than once. Run it in the Supabase SQL editor BEFORE using that field (everything else works without it).
-- Empty = the wall shows the donor's RE Addressee (or the name typed on the form for an unlinked gift).
alter table public.gd_gifts add column if not exists display_name text;
