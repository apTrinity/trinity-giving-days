  -- Giving Days: remember when a gift was added to the database.
  -- created_at is the gift's own date (offline gifts from RE are stamped noon Eastern on their gift date),
  -- so it can be hours away from the moment the gift arrived. added_at is that moment; the donor wall's
  -- "Just now" badge uses it so offline gifts behave like online ones. Safe to run more than once.
  alter table public.gd_gifts add column if not exists added_at timestamptz;
  update public.gd_gifts set added_at = created_at where added_at is null;   -- existing gifts: no fake "just now"
  alter table public.gd_gifts alter column added_at set default now();
