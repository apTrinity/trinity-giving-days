-- gd-25: the "Giving Days has ended" page (giving-days-ended.js).
-- One column holds everything the admin can edit on that page (wording, video, title card, thank-you section)
-- and whether it switches on by itself at the end time. Empty = the built-in defaults.
-- Safe to run more than once. Run it in Supabase (SQL editor) BEFORE the matching push.

alter table gd_settings add column if not exists ended_page jsonb not null default '{}'::jsonb;
