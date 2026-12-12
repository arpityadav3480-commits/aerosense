# AeroSense IoT

Air quality monitor built on an ESP32 with a BME680 (temperature, humidity, pressure, gas) and a
PMS7003 (PM2.5 / PM10), plus its own cloud API, a live web dashboard and Telegram alerts.

- **Dashboard:** https://arpityadav3480-commits.github.io/aerosense/
- **API:** https://aerosense-api-10i6.onrender.com
- **Backup feed:** [ThingSpeak channel 3462136](https://thingspeak.com/channels/3462136)

## How it works

```
ESP32 ─┬─ HTTPS POST every 5 s ──▶ AeroSense API (Node.js + Express on Render)
       │                              ├──▶ Supabase PostgreSQL (storage)
       │                              └──▶ Telegram bot (air-quality alerts)
       └─ every 20 s ──▶ ThingSpeak (backup copy)

Dashboard (GitHub Pages) ◀── live stream + REST endpoints from the API
                         ◀── ThingSpeak, only if the API is unreachable
```

1. The ESP32 reads its sensors every 2 s and sends a JSON reading to `POST /api/ingest` every 5 s,
   authenticated with a secret device key.
2. The API validates the reading, stores it in Supabase, pushes it to every open dashboard
   (Server-Sent Events) and checks the alert limits.
3. The dashboard shows each new reading the moment it arrives, with charts, history, 24-hour
   statistics and CSV downloads.

## API reference

Base URL: `https://aerosense-api-10i6.onrender.com`. All read endpoints are public, need no key and
return JSON unless noted. Each accepts `?device=<id>` (default `aerosense-01`).

| Request | Returns |
|---|---|
| `GET /api/latest` | Latest reading |
| `GET /api/readings?limit=50` | Last N raw readings, oldest first (max 1000; `&after=<id>` for only newer ones) |
| `GET /api/history?hours=24` | Readings averaged into time buckets for charts (or `?from=…&to=…`, `&points=`) |
| `GET /api/stats?hours=24` | Min / max / average per sensor |
| `GET /api/export.csv?hours=24` | CSV download (`&every=<seconds>` for the resolution) |
| `GET /api/stream` | Live readings as they arrive (Server-Sent Events, event name `reading`) |
| `GET /api/health` | Server and database status |
| `POST /api/ingest` | Device upload. Needs the `x-device-key` header |

### Reading fields

| Key | Meaning | Unit |
|---|---|---|
| `id` | Reading number | – |
| `device_id` | Device that sent it | – |
| `created_at` | Time received | UTC |
| `temperature` | Temperature | °C |
| `humidity` | Relative humidity | % |
| `pressure` | Pressure | hPa |
| `gas_kohm` | Gas resistance | kΩ |
| `iaq` | Indoor air quality index (estimated) | 0–500 |
| `co2` | CO2 equivalent (estimated) | ppm |
| `pm25` | PM2.5 | µg/m³ |
| `pm10` | PM10 | µg/m³ |

`iaq` and `co2` are `null` for the first 5 minutes after power-on (gas sensor warm-up). `pm25` and
`pm10` are `null` while the PMS7003 is not sending data. IAQ and CO2 are estimated on the ESP32 from
gas resistance and humidity; they are not Bosch BSEC output.

### Examples

```js
const API = "https://aerosense-api-10i6.onrender.com/api";
const d = await (await fetch(API + "/latest")).json();
console.log(d.temperature, d.pm25);

new EventSource(API + "/stream")
  .addEventListener("reading", e => console.log(JSON.parse(e.data)));
```

```python
import requests
d = requests.get("https://aerosense-api-10i6.onrender.com/api/latest").json()
print(d["temperature"], d["pm25"])
```

## Data storage

- Every 5-second reading is kept for **30 days** in the `readings` table.
- A nightly job (`pg_cron`, 00:00 IST) saves **1-minute averages permanently** in `readings_1min`,
  then deletes raw rows older than 30 days. `history`, `stats` and CSV use whichever table covers
  the requested dates, so old charts keep working.
- Row Level Security is on with no public policies: only the API server's secret key can read or
  write the database.

## Telegram alerts

The API sends a Telegram message when a reading goes over a limit:

| Sensor | Limit |
|---|---|
| PM2.5 | 60 µg/m³ (India NAAQS 24 h) |
| PM10 | 100 µg/m³ |
| CO2 | 1500 ppm |
| IAQ | 200 |

While a value stays high it repeats at most every 15 minutes, and sends "back to normal" once the
value drops below 90 % of the limit. Alert state is stored in the database, so it survives restarts.

## Repository layout

```
index.html                  dashboard (served by GitHub Pages)
server/server.js            API routes
server/alerts.js            Telegram alert logic
server/sql/001_schema.sql   tables, security, nightly job
server/sql/002_api_functions.sql  history / stats functions
```

The ESP32 firmware (`AeroSense.ino`) is not in this repository because it contains the Wi-Fi
password and device keys.

## Running your own copy

1. **Supabase:** create a project. In SQL Editor, run `server/sql/001_schema.sql` and then
   `server/sql/002_api_functions.sql`.
2. **Telegram (optional):** create a bot with @BotFather, send it a message, and note the bot token
   and your chat ID.
3. **Environment:** create `server/.env` (it is git-ignored):
   ```
   SUPABASE_URL=https://<project>.supabase.co
   SUPABASE_SECRET_KEY=<Supabase secret / service_role key>
   DEVICE_KEY=<long random string, also put in the firmware>
   TELEGRAM_BOT_TOKEN=<optional>
   TELEGRAM_CHAT_ID=<optional>
   ```
4. **Run locally:** `cd server && npm install && npm start`, then open http://localhost:3000.
5. **Deploy on Render:** create a Web Service from this repo with root directory `server`, build
   command `npm ci`, start command `npm start`, add the same environment variables, and set the
   health check path to `/api/health`. Requires Node.js 22.12 or newer.
6. **Firmware:** set `API_URL` and `DEVICE_KEY` in `AeroSense.ino` and flash the ESP32.

Never commit `.env` or the firmware file: they hold the secret keys.
