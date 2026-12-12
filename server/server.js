// AeroSense API - receives readings from the ESP32 and serves them to the dashboard / anyone.
import express from 'express';
import { createClient } from '@supabase/supabase-js';
import { timingSafeEqual } from 'node:crypto';
import { checkAlerts } from './alerts.js';

const { SUPABASE_URL, SUPABASE_SECRET_KEY, DEVICE_KEY, PORT = 3000 } = process.env;
if (!SUPABASE_URL || !SUPABASE_SECRET_KEY || !DEVICE_KEY) {
  console.error('Missing SUPABASE_URL, SUPABASE_SECRET_KEY or DEVICE_KEY');
  process.exit(1);
}

const db = createClient(SUPABASE_URL.replace(/\/(rest\/v1\/?)?$/, ''), SUPABASE_SECRET_KEY,
  { auth: { persistSession: false } });

const FIELDS = ['temperature', 'humidity', 'pressure', 'gas_kohm', 'iaq', 'co2', 'pm25', 'pm10'];
const DEFAULT_DEVICE = 'aerosense-01';
const deviceKey = Buffer.from(DEVICE_KEY);

const app = express();
app.use(express.json({ limit: '4kb' }));
app.use((req, res, next) => {
  res.set('Access-Control-Allow-Origin', '*');
  res.set('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
});

// ---------- helpers ----------
const wrap = fn => (req, res) => fn(req, res).catch(err => {
  console.error(req.path, err.message ?? err);
  if (res.headersSent) return res.end();
  res.status(500).json({ error: 'Server error' });
});

const deviceOf = req => String(req.query.device || DEFAULT_DEVICE);

// ?from=&to= (ISO dates) or ?hours=N (default 24) ending now
function rangeOf(req) {
  const to = req.query.to ? new Date(req.query.to) : new Date();
  const from = req.query.from ? new Date(req.query.from)
    : new Date(to - (Number(req.query.hours) || 24) * 3600e3);
  return isNaN(from) || isNaN(to) || from >= to ? null : { from, to };
}

function keyOk(k) {
  const b = Buffer.from(String(k ?? ''));
  return b.length === deviceKey.length && timingSafeEqual(b, deviceKey);
}

const history = (device, from, to, bucket) => db.rpc('history_buckets', {
  p_device: device, p_from: from.toISOString(), p_to: to.toISOString(), p_bucket_seconds: bucket,
});

// ---------- live stream (Server-Sent Events) ----------
const clients = new Set();
function broadcast(row) {
  const msg = `event: reading\ndata: ${JSON.stringify(row)}\n\n`;
  for (const c of clients) if (c.device === row.device_id) c.res.write(msg);
}
setInterval(() => { for (const c of clients) c.res.write(': ping\n\n'); }, 25000);

// ---------- routes ----------
app.get('/', (req, res) => res.json({
  name: 'AeroSense API',
  endpoints: {
    'GET /api/latest': 'newest reading',
    'GET /api/readings?limit=100': 'last N raw readings, oldest first (max 1000; &after=<id> for only newer ones)',
    'GET /api/history?hours=24': 'readings averaged for charts (or ?from=&to=, &points=)',
    'GET /api/stats?hours=24': 'min / max / average per sensor',
    'GET /api/export.csv?hours=24': 'CSV download (&every=seconds)',
    'GET /api/stream': 'live readings (Server-Sent Events)',
    'GET /api/health': 'server and database status',
    'POST /api/ingest': 'device upload (needs x-device-key header)',
  },
  note: 'All GET endpoints accept ?device=<id> (default aerosense-01).',
}));

app.post('/api/ingest', wrap(async (req, res) => {
  if (!keyOk(req.get('x-device-key'))) return res.status(401).json({ error: 'Bad device key' });
  const body = req.body ?? {};
  const row = {
    device_id: typeof body.device_id === 'string' && body.device_id ? body.device_id.slice(0, 40) : DEFAULT_DEVICE,
  };
  for (const f of FIELDS) {
    const v = body[f];
    if (v == null) continue;
    if (typeof v !== 'number' || !Number.isFinite(v)) return res.status(400).json({ error: `${f} must be a number` });
    row[f] = v;
  }
  const { data, error } = await db.from('readings').insert(row).select().single();
  if (error) throw error;
  res.status(201).json({ ok: true, id: data.id });
  broadcast(data);
  checkAlerts(db, data);
}));

app.get('/api/latest', wrap(async (req, res) => {
  const { data, error } = await db.from('readings').select('*').eq('device_id', deviceOf(req))
    .order('created_at', { ascending: false }).limit(1).maybeSingle();
  if (error) throw error;
  if (!data) return res.status(404).json({ error: 'No readings yet' });
  res.json(data);
}));

app.get('/api/readings', wrap(async (req, res) => {
  const limit = Math.min(Math.max(parseInt(req.query.limit) || 100, 1), 1000);
  const after = parseInt(req.query.after) || 0;
  let q = db.from('readings').select('*').eq('device_id', deviceOf(req));
  q = after > 0 ? q.gt('id', after).order('id', { ascending: true })
                : q.order('id', { ascending: false });
  const { data, error } = await q.limit(limit);
  if (error) throw error;
  if (!after) data.reverse();
  res.json({ device: deviceOf(req), count: data.length, readings: data });
}));

app.get('/api/history', wrap(async (req, res) => {
  const r = rangeOf(req);
  if (!r) return res.status(400).json({ error: 'Bad time range' });
  const points = Math.min(Math.max(Number(req.query.points) || 720, 10), 900);
  const bucket = Math.max(5, Math.ceil((r.to - r.from) / 1000 / points));
  const { data, error } = await history(deviceOf(req), r.from, r.to, bucket);
  if (error) throw error;
  res.json({ device: deviceOf(req), from: r.from, to: r.to, bucket_seconds: bucket, count: data.length, readings: data });
}));

app.get('/api/stats', wrap(async (req, res) => {
  const r = rangeOf(req);
  if (!r) return res.status(400).json({ error: 'Bad time range' });
  const { data, error } = await db.rpc('reading_stats', {
    p_device: deviceOf(req), p_from: r.from.toISOString(), p_to: r.to.toISOString(),
  });
  if (error) throw error;
  res.json({ device: deviceOf(req), from: r.from, to: r.to, ...data });
}));

app.get('/api/export.csv', wrap(async (req, res) => {
  const r = rangeOf(req);
  if (!r) return res.status(400).json({ error: 'Bad time range' });
  const MAX_ROWS = 50000, PAGE = 1000; // Supabase returns at most 1000 rows per request
  const sec = (r.to - r.from) / 1000;
  const bucket = Math.ceil(Math.max(Number(req.query.every) || (sec <= 86400 ? 5 : 60), 5, sec / MAX_ROWS));
  const device = deviceOf(req);

  res.set('Content-Type', 'text/csv; charset=utf-8');
  res.set('Content-Disposition',
    `attachment; filename="aerosense_${device.replace(/[^\w-]/g, '')}_${r.from.toISOString().slice(0, 10)}.csv"`);
  res.write(`time,samples,${FIELDS.join(',')}\n`);

  // fetch in windows of PAGE buckets, aligned so no bucket is split between windows
  const step = PAGE * bucket * 1000;
  for (let t = Math.floor(r.from / (bucket * 1000)) * bucket * 1000; t < r.to; t += step) {
    const { data, error } = await history(device, new Date(Math.max(t, r.from)), new Date(Math.min(t + step, r.to)), bucket);
    if (error) throw error;
    for (const row of data) res.write(`${row.t},${row.samples},${FIELDS.map(f => row[f] ?? '').join(',')}\n`);
  }
  res.end();
}));

app.get('/api/stream', (req, res) => {
  res.set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
  res.flushHeaders();
  res.write('retry: 5000\n\n');
  const client = { res, device: deviceOf(req) };
  clients.add(client);
  req.on('close', () => clients.delete(client));
});

app.get('/api/health', wrap(async (req, res) => {
  const { data, error } = await db.from('readings').select('created_at')
    .order('created_at', { ascending: false }).limit(1).maybeSingle();
  res.status(error ? 503 : 200).json({
    ok: !error, database: error ? 'unreachable' : 'ok',
    last_reading_at: data?.created_at ?? null, uptime_s: Math.round(process.uptime()),
  });
}));

app.use((req, res) => res.status(404).json({ error: 'Not found - see / for endpoints' }));

app.listen(PORT, () => console.log(`AeroSense API on http://localhost:${PORT}`));
