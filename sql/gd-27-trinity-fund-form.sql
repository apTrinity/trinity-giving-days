-- Trinity Fund gift form (the one embedded on trinityschoolnyc.org, public/give.html): the extra things its donors can give us.
-- Same fields as the Blackbaud (NXT) form it replaces: mailing address, a comment, and "in honor, memory, or support of someone".
-- channel says where a gift was made ('trinity-fund-page' for this form; blank for the Giving Days page).
-- Everything is optional. Until this has been run, the form still works: the gift is saved without these fields and the
-- staff email still shows them. Safe to run more than once.
alter table public.gd_gifts add column if not exists channel      text;
alter table public.gd_gifts add column if not exists address      text;
alter table public.gd_gifts add column if not exists city         text;
alter table public.gd_gifts add column if not exists state        text;
alter table public.gd_gifts add column if not exists zip          text;
alter table public.gd_gifts add column if not exists country      text;
alter table public.gd_gifts add column if not exists comments     text;
alter table public.gd_gifts add column if not exists tribute_type text check (tribute_type is null or tribute_type in ('honor', 'memory', 'support'));
alter table public.gd_gifts add column if not exists tribute_name text;
