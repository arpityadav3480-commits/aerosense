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

## Hardware

| Part | Measures / does | Connection |
|---|---|---|
| ESP32 DevKit (ESP32-WROOM-32) | Reads the sensors, runs the logic, Wi-Fi, local web page, HTTPS uploads | – |
| Bosch BME680 | Temperature, humidity, pressure, gas resistance (VOCs) | I2C, address 0x77 or 0x76 |
| Plantower PMS7003 | PM1.0, PM2.5, PM10 (laser particle counter) | UART2, 9600 baud |
| SSD1306 OLED 0.96″ | 128×64 screen: readings, device IP, upload status | I2C, address 0x3C |

### Wiring

| Module pin | ESP32 pin |
|---|---|
| BME680 SDA, OLED SDA | GPIO 21 |
| BME680 SCL, OLED SCL | GPIO 22 |
| BME680 / OLED VCC | 3.3 V |
| PMS7003 TX | GPIO 16 (UART2 RX) |
| PMS7003 RX | GPIO 17 (UART2 TX) |
| PMS7003 VCC | 5 V (its fan and laser need 5 V; data pins are 3.3 V logic) |
| All GND | GND |

The BME680 and the OLED share the two I2C wires. The PMS7003 gets the ESP32's second hardware
serial port, so no bytes are lost while Wi-Fi is busy.

## Firmware

Arduino sketch `AeroSense.ino`, built with the Espressif ESP32 Arduino core 4.0.0
(`esp32:esp32:esp32`). Libraries: Adafruit BME680, Adafruit Unified Sensor, Adafruit GFX,
Adafruit SSD1306, and the core's WiFi, WebServer, HTTPClient and WiFiClientSecure.

The main loop has no long `delay()` calls; each task runs when its own `millis()` interval has passed:

| Task | Every | Notes |
|---|---|---|
| Read sensors, refresh OLED | 2 s | BME680 oversampling T 8×, P 4×, H 2×, IIR filter 3; gas heater 320 °C for 150 ms |
| Upload to the AeroSense API | 5 s | JSON over HTTPS; one connection kept open and reused (a new TLS handshake takes 1–2 s) |
| Upload to ThingSpeak | 20 s | HTTP GET, 8 fields (free tier allows one update per 15 s) |
| Wi-Fi check | 5 s | Reconnects if the network dropped |
| OLED screen switch | 30 s / 5 s | Readings screen, then IP / channel screen |

- **PMS7003:** 32-byte frames starting `0x42 0x4D` are checked against their checksum; only valid
  frames are used. No valid frame for 5 s means the sensor is treated as disconnected and PM is sent
  as `null`.
- **IAQ and CO2 estimate:** a gas-resistance baseline rises quickly toward clean-air readings and
  falls very slowly. `IAQ = (1 − (0.75 × min(gas / baseline, 1) + humidity score)) × 500`, where the
  humidity score is 0.25 at 38–42 % RH and lower further away. `CO2 ≈ 400 + 4 × IAQ`. Both are `null`
  for the first 5 minutes while the gas heater settles.
- **Local dashboard:** the ESP32 serves its own page at `http://<device-ip>/` (the IP is shown on the
  OLED). It works on the same Wi-Fi even without internet.
- **OLED status line:** `API:OK TS:OK PM:on` shows each upload's and the PM sensor's state at a glance.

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

## Technology choices

| Layer | Technology | Why |
|---|---|---|
| Microcontroller | ESP32 | Built-in Wi-Fi, enough RAM for HTTPS, cheap, Arduino support |
| Device → cloud | HTTPS + JSON | Encrypted, universal, easy to debug |
| API server | Node.js 22 + Express 5 | Same language as the dashboard; non-blocking I/O suits many open live streams |
| Hosting | Render (free, Singapore) | Free, automatic HTTPS, deploys from Git; close to India and the Tokyo database |
| Database | Supabase PostgreSQL + `pg_cron` | SQL suits time-series averages and ranges; free hosted instance with RLS and scheduling |
| Live updates | Server-Sent Events | One-way push built into every browser, auto-reconnect; simpler than WebSockets, faster than polling |
| Alerts | Telegram Bot API | Free, instant phone notification, one HTTPS call |
| Dashboard | HTML, CSS, plain JavaScript, `<canvas>` charts | No framework or build step; one small file |
| Dashboard hosting | GitHub Pages | Free HTTPS hosting, redeploys on every push to `main` |
| Backup | ThingSpeak | Keeps recording if Render or Supabase is down |

## Security

- Only requests with the device key can write; the key is compared with `crypto.timingSafeEqual`.
- Every sensor field must be a finite number or `null`; bodies over 4 KB are refused.
- Row Level Security is on with no public policies, so Supabase's public key can read nothing; only
  the server's secret key has access to the tables and SQL functions.
- Read endpoints allow any website (CORS `*`) on purpose: the readings are public data.
- Secrets live only in Render's environment variables, the git-ignored `server/.env` and the
  firmware, which is not in this repository.

## Known limitations

- IAQ and CO2 are estimates from gas resistance and humidity, not Bosch BSEC output or a real CO2
  sensor. They show trends, not calibrated values.
- The ESP32 encrypts uploads but does not verify the server's certificate (`setInsecure()`);
  pinning the root CA with `setCACert()` is the fix.
- Render's free tier sleeps without traffic. While the device uploads every 5 s it stays awake; after
  the device has been off, the first request can take up to about a minute, and the dashboard shows
  ThingSpeak data meanwhile.
- History imported from ThingSpeak (Aug–Dec 2026, as 1-minute averages) still contains a few early
  test outliers.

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
