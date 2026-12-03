-- Giving Days: the name the donor typed as the cardholder ("Name on card" on the gift form).
-- Blackbaud's card window has no name field of its own, so this is the only record of who the donor says paid.
-- The admin shows it next to the donor's name and flags gifts where the two differ. Safe to run more than once.
alter table public.gd_gifts add column if not exists card_name text;
