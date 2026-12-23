import 'dotenv/config';
import express from 'express';
import cors from 'cors';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import {
  initDb,
  getSettings,
  saveSettings,
  getTreasury,
  listOrders,
  getOrderByRef,
  getPendingOrders,
  saveOrder
} from './db.js';
import { checkMoniepointInbox, getImapStatus } from './moniepoint_imap.js';
import { lookupPlayer, loginTreasury, completeTreasury2fa, refreshTreasuryBalance, sendLagosLifeFunds } from './lagoslife_sender.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const app = express();
app.use(cors());
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

const deliveringRefs = new Set();

function calcPriceNgn(gameAmount, settings) {
  const amountT = gameAmount / 1e12;
  const isBulk = amountT >= settings.bulkMinT;
  const rate = isBulk ? settings.bulkRatePerT : settings.ratePerT;
  return { basePriceNgn: Math.max(100, Math.round(amountT * rate)), rate, isBulk };
}

function pickUniqueExpectedNgn(basePriceNgn) {
  const used = new Set(getPendingOrders().map(o => Number(o.expectedNgn)));
  for (let suffix = 1; suffix <= 99; suffix++) {
    const candidate = basePriceNgn + suffix;
    if (!used.has(candidate)) return { expectedNgn: candidate, uniqueSuffix: suffix };
  }
  const fallback = Math.floor(100 + Math.random() * 899);
  return { expectedNgn: basePriceNgn + fallback, uniqueSuffix: fallback };
}

async function fulfillOrder(ref) {
  if (deliveringRefs.has(ref)) return;
  const order = getOrderByRef(ref);
  if (!order || order.status === 'DELIVERED' || order.status === 'DELIVERING') return;

  deliveringRefs.add(ref);
  try {
    order.status = 'DELIVERING';
    order.error = '';
    order.txLogs = order.txLogs || [];
    order.txLogs.push(`[${new Date().toLocaleTimeString()}] 🚀 Starting automated delivery of ₦${order.gameAmount.toLocaleString()} to @${order.username}`);
    await saveOrder(order);

    await sendLagosLifeFunds(order.uid, order.gameAmount, async (msg) => {
      order.txLogs.push(`[${new Date().toLocaleTimeString()}] ${msg}`);
      await saveOrder(order);
    });

    order.status = 'DELIVERED';
    order.deliveredAt = Date.now();
    order.txLogs.push(`[${new Date().toLocaleTimeString()}] 🎉 Delivered successfully!`);
    await saveOrder(order);
  } catch (e) {
    order.status = 'FAILED';
    order.error = e.message;
    order.txLogs.push(`[${new Date().toLocaleTimeString()}] ❌ Delivery failed: ${e.message}`);
    await saveOrder(order);
  } finally {
    deliveringRefs.delete(ref);
  }
}

async function handleMatchedAlert(order, parsedAlert, emailMsgId) {
  order.status = 'PAID';
  order.paidAt = Date.now();
  order.senderName = parsedAlert.senderName;
  order.narration = parsedAlert.narration;
  order.emailMsgId = emailMsgId;
  order.txLogs = order.txLogs || [];
  order.txLogs.push(`[${new Date().toLocaleTimeString()}] 💰 Moniepoint payment confirmed: ₦${parsedAlert.amount.toLocaleString()} (${parsedAlert.senderName})`);
  await saveOrder(order);
  fulfillOrder(order.ref);
}

// Public Config (never exposes treasury balance!)
app.get('/api/config', (req, res) => {
  const s = getSettings();
  const t = getTreasury();
  res.json({
    storeName: s.storeName,
    ratePerT: s.ratePerT,
    bulkMinT: s.bulkMinT,
    bulkRatePerT: s.bulkRatePerT,
    minOrderB: s.minOrderB,
    maxOrderT: s.maxOrderT,
    bank: {
      bankName: process.env.MONIEPOINT_BANK || 'Moniepoint MFB',
      accountNumber: process.env.MONIEPOINT_ACCOUNT_NUMBER || '',
      accountName: process.env.MONIEPOINT_ACCOUNT_NAME || ''
    },
    operational: Boolean(t.cookie && t.balance > 0)
  });
});

app.get('/api/player', async (req, res) => {
  try {
    const p = await lookupPlayer(req.query.q);
    if (!p) return res.status(404).json({ error: 'Lagos Life player not found' });
    res.json({ player: p });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.post('/api/orders', async (req, res) => {
  try {
    const s = getSettings();
    const t = getTreasury();
    if (!t.cookie) return res.status(503).json({ error: 'Automated delivery is currently offline. Please try again shortly.' });

    const username = String(req.body?.username || '').trim().replace(/^@/, '');
    const gameAmount = Math.floor(Number(req.body?.gameAmount || 0));
    const minGame = s.minOrderB * 1e9;
    const maxGame = s.maxOrderT * 1e12;
    if (!username) return res.status(400).json({ error: 'Enter your Lagos Life username' });
    if (!Number.isFinite(gameAmount) || gameAmount < minGame || gameAmount > maxGame) {
      return res.status(400).json({ error: `Amount must be between ₦${s.minOrderB}B and ₦${s.maxOrderT}T` });
    }

    const player = await lookupPlayer(username);
    if (!player) return res.status(404).json({ error: `Player @${username} not found on Lagos Life` });

    const { basePriceNgn, rate, isBulk } = calcPriceNgn(gameAmount, s);
    const { expectedNgn, uniqueSuffix } = pickUniqueExpectedNgn(basePriceNgn);
    const ref = 'LV-' + crypto.randomBytes(3).toString('hex').toUpperCase();
    const now = Date.now();

    const order = await saveOrder({
      ref,
      username: player.username,
      uid: player.id,
      playerName: player.name,
      gameAmount,
      basePriceNgn,
      uniqueSuffix,
      expectedNgn,
      rateUsed: rate,
      isBulk,
      status: 'PENDING',
      createdAt: now,
      expiresAt: now + 20 * 60 * 1000,
      txLogs: [`[${new Date().toLocaleTimeString()}] 🧾 Order created — awaiting ₦${expectedNgn.toLocaleString()} transfer to Moniepoint`]
    });

    res.json({ order });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.get('/api/orders/:ref', async (req, res) => {
  const order = getOrderByRef(req.params.ref);
  if (!order) return res.status(404).json({ error: 'Order not found' });
  if (order.status === 'PENDING' && Date.now() > order.expiresAt) {
    order.status = 'EXPIRED';
    await saveOrder(order);
  }
  res.json({ order });
});

app.post('/api/orders/:ref/check', async (req, res) => {
  const order = getOrderByRef(req.params.ref);
  if (!order) return res.status(404).json({ error: 'Order not found' });
  if (order.status === 'PENDING') {
    await checkMoniepointInbox(handleMatchedAlert);
  }
  res.json({ order: getOrderByRef(req.params.ref) });
});

// Admin Middleware
function requireAdmin(req, res, next) {
  const pass = process.env.ADMIN_PASSWORD || 'admin123';
  const provided = req.headers['x-admin-password'] || req.query.password || '';
  if (provided !== pass) return res.status(401).json({ error: 'Invalid admin password' });
  next();
}

app.get('/admin', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'admin.html'));
});

app.get('/api/admin/overview', requireAdmin, async (req, res) => {
  if (req.query.refresh === '1') await refreshTreasuryBalance().catch(() => null);
  const t = getTreasury();
  res.json({
    orders: listOrders().slice(0, 100),
    treasury: { username: t.username, balance: t.balance, connected: Boolean(t.cookie), updatedAt: t.updatedAt },
    imap: getImapStatus(),
    settings: getSettings()
  });
});

app.post('/api/admin/treasury/login', requireAdmin, async (req, res) => {
  try {
    const t = await loginTreasury(req.body || {});
    if (t?.requires2fa) {
      return res.json({ ok: false, requires2fa: true, challenge: t.challenge, username: t.username, pin: t.pin });
    }
    res.json({ ok: true, treasury: { username: t.username, balance: t.balance, connected: true } });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

app.post('/api/admin/treasury/2fa', requireAdmin, async (req, res) => {
  try {
    const t = await completeTreasury2fa(req.body || {});
    res.json({ ok: true, treasury: { username: t.username, balance: t.balance, connected: true } });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

app.post('/api/admin/settings', requireAdmin, async (req, res) => {
  const s = await saveSettings({
    storeName: req.body?.storeName || getSettings().storeName,
    ratePerT: Number(req.body?.ratePerT || getSettings().ratePerT),
    bulkMinT: Number(req.body?.bulkMinT || getSettings().bulkMinT),
    bulkRatePerT: Number(req.body?.bulkRatePerT || getSettings().bulkRatePerT),
    minOrderB: Number(req.body?.minOrderB || getSettings().minOrderB),
    maxOrderT: Number(req.body?.maxOrderT || getSettings().maxOrderT)
  });
  res.json({ ok: true, settings: s });
});

app.post('/api/admin/orders/:ref/approve', requireAdmin, async (req, res) => {
  const order = getOrderByRef(req.params.ref);
  if (!order) return res.status(404).json({ error: 'Order not found' });
  order.status = 'PAID';
  order.paidAt = Date.now();
  order.txLogs = order.txLogs || [];
  order.txLogs.push(`[${new Date().toLocaleTimeString()}] ✅ Manually approved by admin`);
  await saveOrder(order);
  fulfillOrder(order.ref);
  res.json({ ok: true, order });
});

app.post('/api/admin/orders/:ref/retry', requireAdmin, async (req, res) => {
  const order = getOrderByRef(req.params.ref);
  if (!order) return res.status(404).json({ error: 'Order not found' });
  fulfillOrder(order.ref);
  res.json({ ok: true, order });
});

await initDb();
const PORT = Number(process.env.PORT || 3100);
app.listen(PORT, () => {
  console.log(`⚡ ${getSettings().storeName} running on http://localhost:${PORT}`);
  console.log(`🛠️  Admin dashboard: http://localhost:${PORT}/admin`);
  // Poll Gmail IMAP every 12s while there are pending orders
  setInterval(async () => {
    if (getPendingOrders().length > 0) {
      await checkMoniepointInbox(handleMatchedAlert);
    }
  }, 12000);
});
