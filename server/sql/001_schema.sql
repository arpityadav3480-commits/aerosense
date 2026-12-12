-- AeroSense database setup. Run once in Supabase: SQL Editor -> New query -> paste -> Run.
-- Safe to re-run.

-- 1. Raw readings from the ESP32 (every 5 s, kept 30 days)
create table if not exists public.readings (
  id          bigint generated always as identity primary key,
  device_id   text        not null default 'aerosense-01',
  created_at  timestamptz not null default now(),
  temperature real,   -- °C
  humidity    real,   -- %
  pressure    real,   -- hPa
  gas_kohm    real,   -- kΩ
  iaq         real,
  co2         real,   -- ppm (estimated)
  pm25        real,   -- µg/m³
  pm10        real    -- µg/m³
);
create index if not exists readings_device_time on public.readings (device_id, created_at desc);

-- 2. One-minute averages (kept forever)
create table if not exists public.readings_1min (
  device_id   text        not null,
  minute      timestamptz not null,
  samples     int         not null,
  temperature real, humidity real, pressure real, gas_kohm real,
  iaq real, co2 real, pm25 real, pm10 real,
  primary key (device_id, minute)
);

-- 3. Alert memory (so the 15-min cooldown survives server restarts)
create table if not exists public.alert_state (
  device_id     text    not null,
  sensor        text    not null,
  active        boolean not null default false,
  last_alert_at timestamptz,
  primary key (device_id, sensor)
);

-- Security: RLS on, no public policies -> only the server's secret key can touch data.
alter table public.readings      enable row level security;
alter table public.readings_1min enable row level security;
alter table public.alert_state   enable row level security;

grant select, insert, update, delete on public.readings, public.readings_1min, public.alert_state to service_role;
grant usage, select on all sequences in schema public to service_role;

-- 4. Nightly job: build 1-minute averages, then delete raw rows older than 30 days.
--    Looks back 2 days so one missed night is still covered; re-running is harmless.
create or replace function public.rollup_readings() returns void
language sql as $$
  insert into public.readings_1min
    (device_id, minute, samples, temperature, humidity, pressure, gas_kohm, iaq, co2, pm25, pm10)
  select device_id, date_trunc('minute', created_at), count(*),
         avg(temperature), avg(humidity), avg(pressure), avg(gas_kohm),
         avg(iaq), avg(co2), avg(pm25), avg(pm10)
  from public.readings
  where created_at >= now() - interval '2 days'
    and created_at <  date_trunc('minute', now())
  group by 1, 2
  on conflict (device_id, minute) do update set
    samples = excluded.samples, temperature = excluded.temperature,
    humidity = excluded.humidity, pressure = excluded.pressure,
    gas_kohm = excluded.gas_kohm, iaq = excluded.iaq, co2 = excluded.co2,
    pm25 = excluded.pm25, pm10 = excluded.pm10;

  delete from public.readings where created_at < now() - interval '30 days';
$$;

create extension if not exists pg_cron with schema pg_catalog;
-- 18:30 UTC = 00:00 IST
select cron.schedule('aerosense-rollup', '30 18 * * *', 'select public.rollup_readings()');
