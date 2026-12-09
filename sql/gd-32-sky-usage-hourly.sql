-- Giving Days project (main Supabase) - hourly view for the SKY API usage page.
-- Needs gd-31-sky-call-log.sql first. Safe to run any time; only (re)creates this one function.

create or replace function public.sky_usage_hourly(p_hours int default 24, p_tz text default 'America/New_York')
returns jsonb
language sql
stable
security invoker
set search_path = public
as $$
  select coalesce(jsonb_agg(h order by h->>'hour', h->>'source'), '[]'::jsonb) from (
    select jsonb_build_object('hour', to_char(at at time zone p_tz, 'YYYY-MM-DD HH24'), 'source', source, 'calls', count(*)) h
    from sky_call_log
    where at >= date_trunc('hour', now()) - make_interval(hours => greatest(1, least(p_hours, 336)) - 1)
    group by to_char(at at time zone p_tz, 'YYYY-MM-DD HH24'), source
  ) x;
$$;

revoke all on function public.sky_usage_hourly(int, text) from public, anon, authenticated;
grant execute on function public.sky_usage_hourly(int, text) to service_role;
