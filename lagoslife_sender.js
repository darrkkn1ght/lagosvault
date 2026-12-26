import { getTreasury, saveTreasury } from './db.js';
import { getLatest2faCode, fetchLatestVatar2faCode } from './moniepoint_imap.js';

const BASE = 'https://vatarverse.com';
const CHUNK_MAX = 1_000_000_000_000;
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

function extractSetCookies(res) {
  const raw = res.headers.getSetCookie ? res.headers.getSetCookie() : [];
  return raw.map(c => c.split(';')[0]).filter(Boolean).join('; ');
}

export async function lookupPlayer(q, cookieOverride) {
  const clean = String(q || '').trim().replace(/^@/, '');
  if (!clean) return null;
  const t = getTreasury();
  const cookie = cookieOverride || t.cookie;
  if (!cookie) throw new Error('Treasury account not connected');

  const r = await fetch(`${BASE}/api/players?q=${encodeURIComponent(clean)}`, {
    headers: { cookie, accept: 'application/json', 'user-agent': 'Mozilla/5.0' },
    signal: AbortSignal.timeout(12000)
  });
  if (!r.ok) throw new Error(`Player lookup HTTP ${r.status}`);
  const d = await r.json();
  const list = d?.players || [];
  const exact = list.find(p => String(p.username || '').toLowerCase() === clean.toLowerCase()) || list[0];
  return exact ? { id: exact.id, username: exact.username, name: exact.name || '' } : null;
}

export async function loginTreasury({ username, password, pin, cookie, llDev, llSession, llPass, twoFaGmail, twoFaAppPass }) {
  if (twoFaGmail !== undefined || twoFaAppPass !== undefined) {
    await saveTreasury({
      twoFaGmail: String(twoFaGmail || '').trim(),
      twoFaAppPass: String(twoFaAppPass || '').trim()
    });
  }

  let cleanCookie = String(cookie || '').trim();
  if (!cleanCookie && (llSession || llPass)) {
    const parts = [];
    if (String(llDev || '').trim()) parts.push(`ll_dev=${String(llDev).trim().replace(/^ll_dev=/, '')}`);
    if (String(llSession || '').trim()) parts.push(`ll_session=${String(llSession).trim().replace(/^ll_session=/, '')}`);
    if (String(llPass || '').trim()) parts.push(`ll_pass=${String(llPass).trim().replace(/^ll_pass=/, '')}`);
    cleanCookie = parts.join('; ');
  }

  if (cleanCookie) {
    const r = await fetch(`${BASE}/api/auth/me`, {
      headers: { cookie: cleanCookie, accept: 'application/json', 'user-agent': 'Mozilla/5.0' },
      signal: AbortSignal.timeout(12000)
    });
    if (!r.ok) throw new Error('Invalid or expired session cookie');
    const me = await r.json();
    if (!me?.user?.id) throw new Error('Session cookie expired or missing ll_dev / ll_session / ll_pass');
    const sv = await fetch(`${BASE}/api/save`, {
      headers: { cookie: cleanCookie, accept: 'application/json', 'user-agent': 'Mozilla/5.0' },
      signal: AbortSignal.timeout(12000)
    }).then(x => x.json());
    return saveTreasury({
      username: me?.user?.username || username || 'treasury',
      uid: me?.user?.id || '',
      cookie: cleanCookie,
      pin: pin || getTreasury().pin || '4343',
      balance: Number(sv?.game?.money || 0)
    });
  }

  const cleanUser = String(username || '').trim().replace(/^@/, '');
  const r = await fetch(`${BASE}/api/auth/login`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json',
      origin: BASE,
      referer: `${BASE}/`,
      'user-agent': 'Mozilla/5.0'
    },
    body: JSON.stringify({ username: cleanUser, password }),
    signal: AbortSignal.timeout(15000)
  });
  const txt = await r.text();
  let data = null;
  try { data = JSON.parse(txt); } catch {}

  if (data?.code === 'two_factor' || data?.challenge) {
    const t = getTreasury();
    const since = Date.now() - 15000;
    let autoCode = null;
    for (let i = 0; i < 4; i++) {
      await sleep(4500);
      autoCode = await fetchLatestVatar2faCode({ user: t.twoFaGmail, pass: t.twoFaAppPass, sinceMs: since });
      if (autoCode) break;
    }
    if (autoCode) {
      return completeTreasury2fa({ challenge: data.challenge, code: autoCode, username: cleanUser, pin });
    }
    return { requires2fa: true, challenge: data.challenge, username: cleanUser, pin: pin || '4343' };
  }

  if (!r.ok) throw new Error(data?.error || `Login HTTP ${r.status}`);

  const newCookie = extractSetCookies(r);
  if (!newCookie) throw new Error('Login succeeded but no session cookie returned');

  const sv = await fetch(`${BASE}/api/save`, {
    headers: { cookie: newCookie, accept: 'application/json', 'user-agent': 'Mozilla/5.0' },
    signal: AbortSignal.timeout(12000)
  }).then(x => x.json());

  return saveTreasury({
    username: data?.user?.username || cleanUser,
    uid: data?.user?.id || '',
    cookie: newCookie,
    pin: pin || '4343',
    balance: Number(sv?.game?.money || 0)
  });
}

export async function completeTreasury2fa({ challenge, code, username, pin }) {
  const r = await fetch(`${BASE}/api/auth/2fa`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json',
      origin: BASE,
      referer: `${BASE}/`,
      'user-agent': 'Mozilla/5.0'
    },
    body: JSON.stringify({ action: 'login', challenge, code: String(code || '').trim().toUpperCase() }),
    signal: AbortSignal.timeout(15000)
  });
  const txt = await r.text();
  let data = null;
  try { data = JSON.parse(txt); } catch {}
  if (!r.ok) throw new Error(data?.error || `2FA HTTP ${r.status}`);

  const newCookie = extractSetCookies(r);
  if (!newCookie) throw new Error('2FA verified but no session cookie returned');

  const sv = await fetch(`${BASE}/api/save`, {
    headers: { cookie: newCookie, accept: 'application/json', 'user-agent': 'Mozilla/5.0' },
    signal: AbortSignal.timeout(12000)
  }).then(x => x.json());

  return saveTreasury({
    username: data?.user?.username || username || 'treasury',
    uid: data?.user?.id || '',
    cookie: newCookie,
    pin: pin || getTreasury().pin || '4343',
    balance: Number(sv?.game?.money || 0)
  });
}

export async function refreshTreasuryBalance() {
  const t = getTreasury();
  if (!t.cookie) return null;
  const r = await fetch(`${BASE}/api/save`, {
    headers: { cookie: t.cookie, accept: 'application/json', 'user-agent': 'Mozilla/5.0' },
    signal: AbortSignal.timeout(12000)
  });
  if (!r.ok) return null;
  const d = await r.json();
  const balance = Number(d?.game?.money || 0);
  await saveTreasury({ balance });
  return balance;
}

export async function sendLagosLifeFunds(toUid, totalGameAmount, onLog) {
  const t = getTreasury();
  if (!t.cookie) throw new Error('Treasury session not configured');

  let remaining = Math.floor(Number(totalGameAmount));
  let sentTotal = 0;
  let guardOk = false;
  let stepUpCode = '';
  let retries = 0;

  while (remaining > 0) {
    const chunk = Math.min(CHUNK_MAX, remaining);
    const body = {
      to: toUid,
      amount: chunk,
      pin: t.pin || '4343',
      ...(guardOk ? { guardOk: true } : {}),
      ...(stepUpCode ? { code: stepUpCode } : {})
    };

    const sr = await fetch(`${BASE}/api/send`, {
      method: 'POST',
      headers: {
        cookie: t.cookie,
        'content-type': 'application/json',
        accept: 'application/json',
        origin: BASE,
        referer: `${BASE}/`,
        'user-agent': 'Mozilla/5.0'
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(15000)
    });
    const txt = await sr.text();
    let data = null;
    try { data = JSON.parse(txt); } catch {}

    if (sr.ok && data?.ok !== false) {
      remaining -= chunk;
      sentTotal += chunk;
      guardOk = false;
      retries = 0;
      onLog?.(`✅ Sent ₦${chunk.toLocaleString()} (remaining: ₦${remaining.toLocaleString()})`);
      if (remaining > 0) await sleep(31200);
      continue;
    }

    if (sr.status === 409 && data?.code === 'money_guard_confirm' && !guardOk) {
      guardOk = true;
      continue;
    }

    if (sr.status === 429 && retries < 6) {
      retries++;
      const waitMs = Math.max(5000, Number(data?.retryAfterMs || 31000)) + 800;
      onLog?.(`⏳ Cooldown ${Math.ceil(waitMs / 1000)}s...`);
      await sleep(waitMs);
      continue;
    }

    if (sr.status >= 500 && retries < 3) {
      retries++;
      await sleep(3000 * retries);
      continue;
    }

    if (sr.status === 401 && /2fa|code/i.test(txt) && retries < 2) {
      retries++;
      onLog?.(`🔐 2FA requested — checking mapped Gmail IMAP...`);
      const since = Date.now() - 10000;
      await fetch(`${BASE}/api/auth/2fa`, {
        method: 'POST',
        headers: { cookie: t.cookie, 'content-type': 'application/json', origin: BASE, referer: `${BASE}/` },
        body: JSON.stringify({ action: 'send' })
      }).catch(() => null);
      for (let i = 0; i < 4; i++) {
        await sleep(4500);
        const code = await fetchLatestVatar2faCode({ user: t.twoFaGmail, pass: t.twoFaAppPass, sinceMs: since }) || getLatest2faCode(since);
        if (code) {
          stepUpCode = code;
          onLog?.(`🔑 Found 2FA code ${code}, retrying send...`);
          break;
        }
      }
      if (stepUpCode) continue;
    }

    throw new Error(data?.error || `HTTP ${sr.status}: ${txt.slice(0, 120)}`);
  }

  await refreshTreasuryBalance().catch(() => null);
  return { sentTotal };
}
