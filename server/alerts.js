// Telegram air-quality alerts.
// Fires when a sensor goes over its limit, repeats at most every 15 min while it stays high,
// and sends "back to normal" once it drops below 90% of the limit (the gap stops flapping).

const LIMITS = {
  pm25: { limit: 60,   label: 'PM2.5', unit: 'µg/m³' },
  pm10: { limit: 100,  label: 'PM10',  unit: 'µg/m³' },
  co2:  { limit: 1500, label: 'CO₂',   unit: 'ppm' },
  iaq:  { limit: 200,  label: 'IAQ',   unit: '' },
};
const COOLDOWN_MS = 15 * 60 * 1000;
const NORMAL_RATIO = 0.9;

let state = null;              // "device|sensor" -> { active, last }
let queue = Promise.resolve(); // run checks one at a time

async function loadState(db) {
  const { data, error } = await db.from('alert_state').select('*');
  if (error) throw error;
  state = new Map(data.map(r => [`${r.device_id}|${r.sensor}`,
    { active: r.active, last: r.last_alert_at ? Date.parse(r.last_alert_at) : 0 }]));
}

async function sendTelegram(text) {
  const token = process.env.TELEGRAM_BOT_TOKEN, chat = process.env.TELEGRAM_CHAT_ID;
  if (!token || !chat) { console.log('[alert - Telegram not configured]', text); return; }
  const r = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ chat_id: chat, text }),
  });
  if (!r.ok) console.error('Telegram error', r.status, await r.text());
}

async function run(db, row) {
  if (!state) await loadState(db);
  const now = Date.now();
  for (const [sensor, { limit, label, unit }] of Object.entries(LIMITS)) {
    const v = row[sensor];
    if (v == null) continue;
    const key = `${row.device_id}|${sensor}`;
    const s = state.get(key) ?? { active: false, last: 0 };
    const value = `${Math.round(v * 10) / 10}${unit ? ' ' + unit : ''}`;
    let msg;
    if (v > limit && now - s.last >= COOLDOWN_MS) {
      msg = `${s.active ? '⚠️ Still high' : '🚨 High'} ${label}: ${value} (limit ${limit})`;
      s.active = true;
      s.last = now;
    } else if (s.active && v < limit * NORMAL_RATIO) {
      msg = `✅ ${label} back to normal: ${value}`;
      s.active = false;
    } else continue;

    state.set(key, s);
    const { error } = await db.from('alert_state').upsert({
      device_id: row.device_id, sensor, active: s.active,
      last_alert_at: s.last ? new Date(s.last).toISOString() : null,
    });
    if (error) console.error('alert_state save failed:', error.message);
    await sendTelegram(`${msg}\nDevice: ${row.device_id}`);
  }
}

export function checkAlerts(db, row) {
  queue = queue.then(() => run(db, row)).catch(e => console.error('alert check failed:', e.message));
  return queue;
}
