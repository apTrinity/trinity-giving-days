-- Giving Days project (main Supabase) - SKY API call log.
-- One row per call this server makes to api.sky.blackbaud.com, written in small batches in the background
-- (sky-usage.js). The admin page /admin-sky-usage.html reads it through sky_usage_summary() below.
-- Safe to run any time; touches only new objects. Service role only, like the other gd tables.

create table if not exists public.sky_call_log (
  id          bigint generated always as identity primary key,
  at          timestamptz not null default now(),
  app         text not null default 'giving-platform',   -- which tool made the call (other apps can log here later)
  source      text not null,                              -- the job or page that caused it, e.g. 'job: parents offline sync'
  caller      text,                                       -- file:line of the code that called skyRequest
  method      text not null,
  endpoint    text not null,                              -- path with record IDs replaced by {id}, no query string
  api         text not null,                              -- 'standard' or 'payments' (which subscription key)
  status      int,                                        -- HTTP status; null if Blackbaud could not be reached
  ms          int,                                        -- how long the call took
  instance    text                                        -- which copy of the server (Render vs a laptop)
);

create index if not exists sky_call_log_at_idx on public.sky_call_log (at desc);

alter table public.sky_call_log enable row level security;
grant select, insert, delete on public.sky_call_log to service_role;
grant usage, select on sequence public.sky_call_log_id_seq to service_role;

-- Everything the dashboard needs in one round trip. p_days = how far back the chart and endpoint list go.
create or replace function public.sky_usage_summary(p_days int default 30, p_tz text default 'America/New_York')
returns jsonb
language sql
stable
security invoker
set search_path = public
as $$
  with win as (
    select * from sky_call_log where at >= now() - make_interval(days => greatest(1, least(p_days, 366)))
  )
  select jsonb_build_object(
    'generated_at', now(),
    'totals', jsonb_build_object(
      'last_15_min', (select count(*) from sky_call_log where at >= now() - interval '15 minutes'),
      'last_hour',   (select count(*) from sky_call_log where at >= now() - interval '1 hour'),
      'today',       (select count(*) from sky_call_log where at >= date_trunc('day', now() at time zone p_tz) at time zone p_tz),
      'last_24h',    (select count(*) from sky_call_log where at >= now() - interval '24 hours' and api = 'standard'),
      'window',      (select count(*) from win),
      'errors',      (select count(*) from win where status is null or status >= 400)
    ),
    'daily', coalesce((
      select jsonb_agg(d order by d->>'day', d->>'source') from (
        select jsonb_build_object('day', to_char(at at time zone p_tz, 'YYYY-MM-DD'), 'source', source, 'calls', count(*)) d
        from win group by to_char(at at time zone p_tz, 'YYYY-MM-DD'), source
      ) x), '[]'::jsonb),
    'recent', coalesce((
      select jsonb_agg(r order by (r->>'calls')::int desc) from (
        select jsonb_build_object('source', source, 'calls', count(*),
                 'errors', count(*) filter (where status is null or status >= 400), 'last_at', max(at)) r
        from sky_call_log where at >= now() - interval '15 minutes' group by source
      ) x), '[]'::jsonb),
    'sources', coalesce((
      select jsonb_agg(s order by (s->>'calls')::int desc) from (
        select jsonb_build_object('source', source, 'calls', count(*),
                 'errors', count(*) filter (where status is null or status >= 400), 'avg_ms', round(avg(ms))) s
        from win group by source
      ) x), '[]'::jsonb),
    'endpoints', coalesce((
      select jsonb_agg(e order by (e->>'calls')::int desc) from (
        select jsonb_build_object('method', method, 'endpoint', endpoint, 'api', api, 'calls', count(*),
                 'top_source', mode() within group (order by source)) e
        from win group by method, endpoint, api order by count(*) desc limit 15
      ) x), '[]'::jsonb)
  );
$$;

revoke all on function public.sky_usage_summary(int, text) from public, anon, authenticated;
grant execute on function public.sky_usage_summary(int, text) to service_role;
