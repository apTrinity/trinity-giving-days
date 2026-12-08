-- Giving Days: "Count gifts until" (Campaign settings). The other end of gifts_count_from.
-- Blank (null) = count up to the campaign end time (ends_at), as before. Set it later than the end time to keep
-- counting gifts that come in after Giving Days closes; ends_at itself still drives the After Giving Days page,
-- the email wording and the day counter. Safe to run more than once.
alter table public.gd_settings add column if not exists gifts_count_until timestamptz;
