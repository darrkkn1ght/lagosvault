import fs from 'node:fs';
import path from 'node:path';
import pg from 'pg';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = path.join(__dirname, 'data');
const STORE_PATH = path.join(DATA_DIR, 'store.json');

const DEFAULT_SETTINGS = {
  storeName: process.env.STORE_NAME || 'LagosVault',
  ratePerT: 1000,
  bulkMinT: 20,
  bulkRatePerT: 850,
  minOrderB: 100,
  maxOrderT: 500
};

let pool = null;
let state = {
  orders: [],
  treasury: { username: '', uid: '', cookie: '', pin: '4343', balance: 0, updatedAt: 0 },
  settings: { ...DEFAULT_SETTINGS },
  processedEmails: []
};

function loadJsonStore() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  if (fs.existsSync(STORE_PATH)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(STORE_PATH, 'utf8'));
      state = {
        orders: Array.isArray(parsed.orders) ? parsed.orders : [],
        treasury: parsed.treasury || state.treasury,
        settings: { ...DEFAULT_SETTINGS, ...(parsed.settings || {}) },
        processedEmails: Array.isArray(parsed.processedEmails) ? parsed.processedEmails : []
      };
    } catch {}
  }
}

function saveJsonStore() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const tmp = STORE_PATH + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2));
  fs.renameSync(tmp, STORE_PATH);
}

export async function initDb() {
  const url = process.env.DATABASE_URL;
  if (url) {
    pool = new pg.Pool({
      connectionString: url,
      ssl: url.includes('localhost') ? false : { rejectUnauthorized: false },
      max: 5
    });
    await pool.query(`
      CREATE TABLE IF NOT EXISTS lv_kv (
        k TEXT PRIMARY KEY,
        v JSONB NOT NULL,
        updated_at BIGINT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS lv_orders (
        ref TEXT PRIMARY KEY,
        data JSONB NOT NULL,
        created_at BIGINT NOT NULL
      );
    `);
    const kv = await pool.query('SELECT k, v FROM lv_kv');
    for (const row of kv.rows) {
      if (row.k === 'treasury') state.treasury = row.v;
      if (row.k === 'settings') state.settings = { ...DEFAULT_SETTINGS, ...row.v };
      if (row.k === 'processedEmails') state.processedEmails = Array.isArray(row.v) ? row.v : [];
    }
    const ords = await pool.query('SELECT data FROM lv_orders ORDER BY created_at DESC LIMIT 500');
    state.orders = ords.rows.map(r => r.data);
    console.log('🗄️ LagosVault connected to Postgres');
  } else {
    loadJsonStore();
    console.log('💾 LagosVault using local JSON store (data/store.json)');
  }
}

async function persistKv(key, val) {
  if (pool) {
    await pool.query(
      `INSERT INTO lv_kv (k, v, updated_at) VALUES ($1, $2::jsonb, $3)
       ON CONFLICT (k) DO UPDATE SET v = EXCLUDED.v, updated_at = EXCLUDED.updated_at`,
      [key, JSON.stringify(val), Date.now()]
    );
  } else {
    saveJsonStore();
  }
}

export function getSettings() {
  return state.settings;
}

export async function saveSettings(next) {
  state.settings = { ...state.settings, ...next };
  await persistKv('settings', state.settings);
  return state.settings;
}

export function getTreasury() {
  return state.treasury;
}

export async function saveTreasury(next) {
  state.treasury = { ...state.treasury, ...next, updatedAt: Date.now() };
  await persistKv('treasury', state.treasury);
  return state.treasury;
}

export function listOrders() {
  return state.orders;
}

export function getOrderByRef(ref) {
  return state.orders.find(o => o.ref === ref) || null;
}

export function getPendingOrders() {
  const now = Date.now();
  return state.orders.filter(o => o.status === 'PENDING' && o.expiresAt > now);
}

export async function saveOrder(order) {
  const idx = state.orders.findIndex(o => o.ref === order.ref);
  if (idx >= 0) state.orders[idx] = order;
  else state.orders.unshift(order);
  if (state.orders.length > 500) state.orders = state.orders.slice(0, 500);

  if (pool) {
    await pool.query(
      `INSERT INTO lv_orders (ref, data, created_at) VALUES ($1, $2::jsonb, $3)
       ON CONFLICT (ref) DO UPDATE SET data = EXCLUDED.data`,
      [order.ref, JSON.stringify(order), order.createdAt]
    );
  } else {
    saveJsonStore();
  }
  return order;
}

export function isEmailProcessed(id) {
  return state.processedEmails.includes(id);
}

export async function markEmailProcessed(id) {
  if (!id || state.processedEmails.includes(id)) return;
  state.processedEmails.unshift(id);
  if (state.processedEmails.length > 1000) state.processedEmails = state.processedEmails.slice(0, 1000);
  await persistKv('processedEmails', state.processedEmails);
}
