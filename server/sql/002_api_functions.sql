-- AeroSense API functions. Run once in Supabase: SQL Editor -> New query -> paste -> Run.
-- Safe to re-run.

-- All readings for a device in a time range: raw 5 s rows where they still exist,
-- 1-minute averages for anything older than the oldest raw row.
create or replace function public.readings_between(p_device text, p_from timestamptz, p_to timestamptz)
returns table (ts timestamptz, n int, temperature real, humidity real, pressure real,
               gas_kohm real, iaq real, co2 real, pm25 real, pm10 real)
language sql stable as $$
  select created_at, 1, temperature, humidity, pressure, gas_kohm, iaq, co2, pm25, pm10
  from public.readings
  where device_id = p_device and created_at >= p_from and created_at < p_to
  union all
  select minute, samples, temperature, humidity, pressure, gas_kohm, iaq, co2, pm25, pm10
  from public.readings_1min
  where device_id = p_device and minute >= p_from and minute < p_to
    and minute < coalesce((select date_trunc('minute', min(created_at)) from public.readings
                           where device_id = p_device), 'infinity');
$$;

-- Readings averaged into fixed time buckets (keeps chart responses small).
create or replace function public.history_buckets(p_device text, p_from timestamptz, p_to timestamptz,
                                                  p_bucket_seconds int)
returns table (t timestamptz, samples bigint, temperature real, humidity real, pressure real,
               gas_kohm real, iaq real, co2 real, pm25 real, pm10 real)
language sql stable as $$
  select to_timestamp(floor(extract(epoch from ts) / p_bucket_seconds) * p_bucket_seconds),
         sum(n),
         round(avg(temperature)::numeric, 2)::real, round(avg(humidity)::numeric, 2)::real,
         round(avg(pressure)::numeric, 2)::real,    round(avg(gas_kohm)::numeric, 2)::real,
         round(avg(iaq)::numeric, 1)::real,         round(avg(co2)::numeric, 0)::real,
         round(avg(pm25)::numeric, 1)::real,        round(avg(pm10)::numeric, 1)::real
  from public.readings_between(p_device, p_from, p_to)
  group by 1
  order by 1;
$$;

-- Min / max / average per sensor over a time range.
-- (For data older than 30 days, min/max are of 1-minute averages.)
create or replace function public.reading_stats(p_device text, p_from timestamptz, p_to timestamptz)
returns jsonb
language sql stable as $$
  select jsonb_build_object(
    'samples', coalesce(sum(n), 0),
    'temperature', jsonb_build_object('min', min(temperature), 'max', max(temperature), 'avg', round(avg(temperature)::numeric, 2)),
    'humidity',    jsonb_build_object('min', min(humidity),    'max', max(humidity),    'avg', round(avg(humidity)::numeric, 2)),
    'pressure',    jsonb_build_object('min', min(pressure),    'max', max(pressure),    'avg', round(avg(pressure)::numeric, 2)),
    'gas_kohm',    jsonb_build_object('min', min(gas_kohm),    'max', max(gas_kohm),    'avg', round(avg(gas_kohm)::numeric, 2)),
    'iaq',         jsonb_build_object('min', min(iaq),         'max', max(iaq),         'avg', round(avg(iaq)::numeric, 1)),
    'co2',         jsonb_build_object('min', min(co2),         'max', max(co2),         'avg', round(avg(co2)::numeric, 0)),
    'pm25',        jsonb_build_object('min', min(pm25),        'max', max(pm25),        'avg', round(avg(pm25)::numeric, 1)),
    'pm10',        jsonb_build_object('min', min(pm10),        'max', max(pm10),        'avg', round(avg(pm10)::numeric, 1)))
  from public.readings_between(p_device, p_from, p_to);
$$;

-- Only the server may call these.
revoke execute on function public.readings_between(text, timestamptz, timestamptz) from public, anon, authenticated;
revoke execute on function public.history_buckets(text, timestamptz, timestamptz, int) from public, anon, authenticated;
revoke execute on function public.reading_stats(text, timestamptz, timestamptz) from public, anon, authenticated;
grant execute on function public.readings_between(text, timestamptz, timestamptz) to service_role;
grant execute on function public.history_buckets(text, timestamptz, timestamptz, int) to service_role;
grant execute on function public.reading_stats(text, timestamptz, timestamptz) to service_role;
