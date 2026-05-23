const http = require('http');
const fs = require('fs');
const path = require('path');

const PORT = process.env.PORT || 3000;
const ALERTS_PATH = path.join(__dirname, 'alerts.json');
const lastAlertAt = new Map();

const SYMBOLS = [
  { key: 'WTI',    symbol: 'CL=F', name: 'WTI Crude (สหรัฐ)',          region: 'world', unit: 'USD/บาร์เรล' },
  { key: 'BRENT',  symbol: 'BZ=F', name: 'Brent Crude (เหนือทะเล)',     region: 'world', unit: 'USD/บาร์เรล' },
  { key: 'GAS',    symbol: 'RB=F', name: 'RBOB Gasoline',               region: 'world', unit: 'USD/แกลลอน' },
  { key: 'GASOIL', symbol: 'HO=F', name: 'Heating Oil / Gasoil',        region: 'sg',    unit: 'USD/แกลลอน' },
  { key: 'NG',     symbol: 'NG=F', name: 'Natural Gas',                 region: 'world', unit: 'USD/MMBtu' },
];

const SG_REFERENCE = {
  note: 'สิงคโปร์เป็นศูนย์กลางการค้าน้ำมันของเอเชีย ราคาอ้างอิงหลักคือ Brent และ MOPS (Mean of Platts Singapore) สำหรับผลิตภัณฑ์กลั่น',
  benchmark: 'BRENT',
};

async function fetchYahoo(symbol) {
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?interval=1d&range=5d`;
  const res = await fetch(url, {
    headers: {
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
      'Accept': 'application/json',
    },
  });
  if (!res.ok) throw new Error(`Yahoo ${symbol}: HTTP ${res.status}`);
  const data = await res.json();
  const result = data?.chart?.result?.[0];
  if (!result) throw new Error(`Yahoo ${symbol}: no data`);
  const meta = result.meta || {};
  const price = meta.regularMarketPrice;
  const prev = meta.chartPreviousClose ?? meta.previousClose;
  const change = (typeof price === 'number' && typeof prev === 'number') ? price - prev : null;
  const changePct = (change !== null && prev) ? (change / prev) * 100 : null;
  return {
    price,
    previousClose: prev,
    change,
    changePct,
    currency: meta.currency || 'USD',
    marketState: meta.marketState || 'UNKNOWN',
    time: meta.regularMarketTime ? new Date(meta.regularMarketTime * 1000).toISOString() : null,
  };
}

async function getAllPrices() {
  const results = await Promise.allSettled(SYMBOLS.map(s => fetchYahoo(s.symbol)));
  return SYMBOLS.map((meta, i) => {
    const r = results[i];
    if (r.status === 'fulfilled') return { ...meta, ...r.value, ok: true };
    return { ...meta, ok: false, error: String(r.reason?.message || r.reason) };
  });
}

const DEFAULT_RULES = {
  thresholdPct: 1.0,
  checkIntervalMinutes: 5,
  cooldownHours: 6,
  watchSymbols: ['WTI', 'BRENT', 'GASOIL'],
};

function isPlaceholder(v) {
  return !v || String(v).startsWith('PASTE_');
}

// Config resolution order (so the same code runs on cloud + local):
//   1. Environment variables (TELEGRAM_BOT_TOKEN / TELEGRAM_CHAT_ID) — used on Koyeb
//   2. alerts.json on disk — used on the home machine (gitignored, holds the real token)
// Rules can be overridden via ALERT_* env vars; otherwise DEFAULT_RULES apply.
function loadAlertsConfig() {
  let token = process.env.TELEGRAM_BOT_TOKEN;
  let chatId = process.env.TELEGRAM_CHAT_ID;
  let rules = { ...DEFAULT_RULES };

  try {
    const fileCfg = JSON.parse(fs.readFileSync(ALERTS_PATH, 'utf-8'));
    if (isPlaceholder(token) && !isPlaceholder(fileCfg?.telegram?.botToken)) {
      token = fileCfg.telegram.botToken;
    }
    if (isPlaceholder(chatId) && !isPlaceholder(fileCfg?.telegram?.chatId)) {
      chatId = fileCfg.telegram.chatId;
    }
    if (fileCfg?.rules) rules = { ...rules, ...fileCfg.rules };
  } catch (err) {
    /* no alerts.json — fine, env vars may still provide everything */
  }

  if (process.env.ALERT_THRESHOLD_PCT) rules.thresholdPct = Number(process.env.ALERT_THRESHOLD_PCT);
  if (process.env.ALERT_COOLDOWN_HOURS) rules.cooldownHours = Number(process.env.ALERT_COOLDOWN_HOURS);
  if (process.env.ALERT_CHECK_INTERVAL_MIN) rules.checkIntervalMinutes = Number(process.env.ALERT_CHECK_INTERVAL_MIN);
  if (process.env.ALERT_WATCH_SYMBOLS) {
    rules.watchSymbols = process.env.ALERT_WATCH_SYMBOLS.split(',').map(s => s.trim()).filter(Boolean);
  }

  if (isPlaceholder(token) || isPlaceholder(chatId)) return null;
  return { telegram: { botToken: token, chatId }, rules };
}

async function sendTelegram(text, cfg) {
  const { botToken, chatId } = cfg.telegram;
  const url = `https://api.telegram.org/bot${botToken}/sendMessage`;
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      chat_id: chatId,
      text,
      parse_mode: 'HTML',
      disable_web_page_preview: true,
    }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.ok) throw new Error(data.description || `HTTP ${res.status}`);
  return data;
}

function fmt2(n) {
  if (n === null || n === undefined || Number.isNaN(n)) return '—';
  return Number(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

async function checkAndAlert() {
  const cfg = loadAlertsConfig();
  if (!cfg) return { ok: false, reason: 'alerts not configured' };
  const rules = cfg.rules || {};
  const threshold = Number(rules.thresholdPct ?? 1.0);
  const cooldownMs = Number(rules.cooldownHours ?? 6) * 3600 * 1000;
  const watch = new Set(rules.watchSymbols || []);

  let prices;
  try { prices = await getAllPrices(); }
  catch (err) { console.error('[alert] fetch fail:', err.message); return { ok: false, reason: 'fetch fail: ' + err.message }; }

  const now = Date.now();
  const triggered = [];
  for (const p of prices) {
    if (!p.ok) continue;
    if (watch.size && !watch.has(p.key)) continue;
    if (typeof p.changePct !== 'number') continue;
    if (Math.abs(p.changePct) < threshold) continue;
    const last = lastAlertAt.get(p.key) || 0;
    if (now - last < cooldownMs) continue;
    triggered.push(p);
    lastAlertAt.set(p.key, now);
  }
  if (!triggered.length) return { ok: true, triggered: [] };

  const ups = triggered.filter(p => p.changePct > 0);
  const downs = triggered.filter(p => p.changePct < 0);
  const lines = triggered.map(p => {
    const up = p.changePct > 0;
    const icon = up ? '🟢' : '🔴';
    const arrow = up ? '▲' : '▼';
    const sign = up ? '+' : '';
    return `${icon} <b>${p.name}</b>\n   ${fmt2(p.price)} ${p.unit}  (${arrow} ${fmt2(p.change)} / ${sign}${fmt2(p.changePct)}%)`;
  });
  const header = ups.length && downs.length
    ? '🛢️ ราคาน้ำมันเคลื่อนไหว'
    : ups.length
      ? '🛢️ ราคาน้ำมันขึ้น'
      : '🛢️ ราคาน้ำมันลง';
  const msg = `<b>${header}</b>\n\n${lines.join('\n\n')}\n\n<i>${new Date().toLocaleString('th-TH', { hour12: false })}</i>`;
  try {
    await sendTelegram(msg, cfg);
    console.log(`[alert] sent: ${triggered.map(t => t.key).join(', ')}`);
    return { ok: true, triggered: triggered.map(t => t.key), sent: true };
  } catch (err) {
    console.error('[alert] telegram send fail:', err.message);
    return { ok: false, reason: 'telegram: ' + err.message, triggered: triggered.map(t => t.key) };
  }
}

function startAlertLoop() {
  const cfg = loadAlertsConfig();
  if (!cfg) {
    console.log('[alert] alerts.json not configured — alert loop disabled');
    return;
  }
  const everyMin = Number(cfg.rules?.checkIntervalMinutes ?? 5);
  console.log(`[alert] checking every ${everyMin} min — threshold +${cfg.rules?.thresholdPct ?? 1}%`);
  checkAndAlert();
  setInterval(checkAndAlert, everyMin * 60 * 1000);
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js':   'application/javascript; charset=utf-8',
  '.css':  'text/css; charset=utf-8',
  '.svg':  'image/svg+xml',
  '.ico':  'image/x-icon',
};

function serveStatic(req, res) {
  let rel = req.url.split('?')[0];
  if (rel === '/') rel = '/index.html';
  const filePath = path.join(__dirname, 'public', rel);
  if (!filePath.startsWith(path.join(__dirname, 'public'))) {
    res.writeHead(403).end('Forbidden');
    return;
  }
  fs.readFile(filePath, (err, data) => {
    if (err) {
      res.writeHead(404, { 'Content-Type': 'text/plain' }).end('Not Found');
      return;
    }
    const ext = path.extname(filePath).toLowerCase();
    res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream' });
    res.end(data);
  });
}

const server = http.createServer(async (req, res) => {
  // External cron trigger (e.g. cron-job.org) — runs the alert check on demand.
  // On a sleeping free host this both wakes the service and drives the alert loop.
  // Optionally protect with CRON_SECRET env var: call /api/cron/check?key=SECRET
  if (req.url.startsWith('/api/cron/check')) {
    const secret = process.env.CRON_SECRET;
    if (secret) {
      const u = new URL(req.url, 'http://localhost');
      const provided = u.searchParams.get('key') || req.headers['x-cron-key'];
      if (provided !== secret) {
        res.writeHead(403, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'forbidden' }));
        return;
      }
    }
    const result = await checkAndAlert();
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify({ ranAt: new Date().toISOString(), ...result }));
    return;
  }

  if (req.url.startsWith('/api/alerts/test')) {
    const cfg = loadAlertsConfig();
    if (!cfg) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: 'alerts.json not configured' }));
      return;
    }
    try {
      await sendTelegram('✅ <b>ทดสอบการแจ้งเตือน</b>\nระบบเชื่อมต่อ Telegram สำเร็จ', cfg);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    } catch (err) {
      res.writeHead(502, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: String(err.message || err) }));
    }
    return;
  }

  if (req.url.startsWith('/api/alerts/status')) {
    const cfg = loadAlertsConfig();
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      enabled: !!cfg,
      rules: cfg?.rules || null,
      lastAlerts: Object.fromEntries(
        Array.from(lastAlertAt.entries()).map(([k, t]) => [k, new Date(t).toISOString()])
      ),
    }));
    return;
  }

  if (req.url.startsWith('/api/prices')) {
    try {
      const prices = await getAllPrices();
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
      });
      res.end(JSON.stringify({
        fetchedAt: new Date().toISOString(),
        prices,
        reference: SG_REFERENCE,
      }));
    } catch (err) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: String(err.message || err) }));
    }
    return;
  }
  serveStatic(req, res);
});

server.listen(PORT, () => {
  console.log(`Oil price webapp running on http://localhost:${PORT}`);
  startAlertLoop();
});
