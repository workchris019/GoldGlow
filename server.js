require('dotenv').config({ quiet: true });
const express = require('express');
const crypto = require('crypto');
const path = require('path');
const { MongoClient } = require('mongodb');

for (const name of ['MONGODB_URI', 'DASHBOARD_PASSWORD', 'SESSION_SECRET', 'EA_KEY']) {
  if (!process.env[name]) throw new Error(`Missing ${name} in environment`);
}
const { MONGODB_URI, DASHBOARD_PASSWORD, SESSION_SECRET, EA_KEY } = process.env;

// name: [default, min, max, whole number]
const RULES = {
  strategy: [1, 1, 3, true], // 1 = EMA crossover, 2 = hourly bias, 3 = burst
  lots: [0.01, 0.01, 1, false],
  takeProfit: [20, 1, 1000000, false],
  stopLoss: [20, 1, 1000000, false],
  maxSpread: [2.5, 0.1, 100000, false],
  balance1: [5, 0, 1e6, false],
  balance2: [10, 0, 1e6, false],
  maxTrades: [3, 1, 10, true],
  dailyLosses: [2, 1, 20, true],
  fastEMA: [9, 1, 200, true],
  slowEMA: [21, 2, 500, true],
  trendEMA: [200, 2, 500, true],
};
const DEFAULTS = Object.fromEntries(Object.entries(RULES).map(([k, r]) => [k, r[0]]));
DEFAULTS.useTrend = true;

const app = express();
app.set('trust proxy', 1);
app.use(express.json({ limit: '100kb' }));
app.use(express.static(path.join(__dirname, 'public')));

let bot, trades, cache, live; // live = latest EA report, kept in memory // cache = latest bot state kept in memory

const hash = (s) => crypto.createHash('sha256').update(String(s)).digest();
const same = (a, b) => crypto.timingSafeEqual(hash(a), hash(b));
const sign = (s) => crypto.createHmac('sha256', SESSION_SECRET).update(s).digest('hex');
const getBot = async () => {
  const doc = await bot.findOne({ _id: 'main' });
  doc.settings = { ...DEFAULTS, ...doc.settings }; // fill in newly added settings
  return doc;
};

// Login: 5 wrong passwords locks that address for 15 minutes
const fails = new Map();
app.post('/api/login', (req, res) => {
  const f = fails.get(req.ip);
  if (f && f.count >= 5 && Date.now() < f.until) {
    return res.status(429).json({ error: 'Too many attempts. Try again later.' });
  }
  if (!same(req.body?.password ?? '', DASHBOARD_PASSWORD)) {
    const count = f && Date.now() < f.until ? f.count + 1 : 1;
    fails.set(req.ip, { count, until: Date.now() + 15 * 60 * 1000 });
    return res.status(401).json({ error: 'Wrong password' });
  }
  fails.delete(req.ip);
  const expires = String(Date.now() + 12 * 60 * 60 * 1000);
  res.json({ token: `${expires}.${sign(expires)}` });
});

function user(req, res, next) {
  const token = (req.get('authorization') || '').replace('Bearer ', '');
  const [expires, sig] = token.split('.');
  if (!sig || !same(sig, sign(expires)) || Date.now() > Number(expires)) {
    return res.status(401).json({ error: 'Please log in' });
  }
  next();
}

app.get('/api/status', user, async (req, res) => {
  const doc = { ...(await getBot()), ...live };
  const history = await trades.find({}, { projection: { _id: 0 } })
    .sort({ time: -1 }).limit(50).toArray();
  const online = Boolean(doc.lastSeen) && Date.now() - doc.lastSeen.getTime() < 30000;
  res.json({ ...doc, online, killPending: doc.killAck < doc.killId, history });
});

app.put('/api/settings', user, async (req, res) => {
  const settings = { ...(await getBot()).settings };
  for (const [key, value] of Object.entries(req.body || {})) {
    if (key === 'useTrend' && typeof value === 'boolean') {
      settings.useTrend = value;
      continue;
    }
    const rule = Object.hasOwn(RULES, key) ? RULES[key] : null;
    if (!rule || typeof value !== 'number' || !(value >= rule[1] && value <= rule[2]) ||
        (rule[3] && !Number.isInteger(value))) {
      return res.status(400).json({ error: `Invalid setting: ${key}` });
    }
    settings[key] = value;
  }
  if (settings.fastEMA >= settings.slowEMA) {
    return res.status(400).json({ error: 'Fast EMA must be smaller than slow EMA' });
  }
  if (settings.balance1 > settings.balance2) {
    return res.status(400).json({ error: 'First balance level must not exceed the second' });
  }
  await bot.updateOne({ _id: 'main' }, { $set: { settings } });
  cache = await getBot();
  res.json({ settings });
});

app.post('/api/command/:name', user, async (req, res) => {
  const doc = await getBot();
  let update;
  if (req.params.name === 'start') {
    if (doc.killAck < doc.killId) {
      return res.status(409).json({ error: 'Waiting for the EA to finish Kill' });
    }
    update = { $set: { running: true } };
  } else if (req.params.name === 'stop') {
    update = { $set: { running: false } };
  } else if (req.params.name === 'kill') {
    update = { $set: { running: false }, $inc: { killId: 1 } };
  } else {
    return res.status(404).json({ error: 'Unknown command' });
  }
  await bot.updateOne({ _id: 'main' }, update);
  cache = await getBot();
  res.json({ ok: true });
});

// The EA sends its status here and gets commands back as key=value lines
app.post('/api/ea/sync', async (req, res) => {
  if (!same(req.get('x-ea-key') || '', EA_KEY)) return res.sendStatus(401);
  const { balance, equity, positions, closed, killAck } = req.body || {};
  if (!Number.isFinite(balance) || !Number.isFinite(equity)) return res.sendStatus(400);

  live = { lastSeen: new Date(), balance, equity, positions: Array.isArray(positions) ? positions.slice(0, 20) : [] };
  // Answer from memory so a slow database never delays the EA
  const doc = cache;
  (async () => {
    try {
      const set = {
        lastSeen: new Date(), balance, equity,
        positions: Array.isArray(positions) ? positions.slice(0, 20) : [],
      };
      const update = { $set: set };
      if (Number.isInteger(killAck)) update.$max = { killAck };
      await bot.updateOne({ _id: 'main' }, update);
      for (const t of Array.isArray(closed) ? closed.slice(0, 50) : []) {
        if (!Number.isInteger(t?.ticket) || !Number.isFinite(t.profit)) continue;
        await trades.updateOne(
          { ticket: t.ticket },
          { $set: { ticket: t.ticket, profit: t.profit, side: String(t.side), time: Number(t.time) } },
          { upsert: true }
        );
      }
    } catch (err) { console.error('Save failed:', err.message); }
  })();
  const lines = { running: doc.running, killId: doc.killId, ...doc.settings };
  res.type('text/plain').send(
    Object.entries(lines).map(([k, v]) => `${k}=${Number(v)}`).join('\n')
  );
});

(async () => {
  const client = new MongoClient(MONGODB_URI);
  await client.connect();
  const db = client.db('goldglow');
  bot = db.collection('bot');
  trades = db.collection('trades');
  await bot.updateOne(
    { _id: 'main' },
    { $setOnInsert: { running: false, killId: 0, killAck: 0, settings: DEFAULTS } },
    { upsert: true }
  );
  cache = await getBot();
  const port = process.env.PORT || 5000;
  app.listen(port, () => console.log(`GoldGlow running on port ${port}`));
})().catch((err) => { console.error(err.message); process.exit(1); });