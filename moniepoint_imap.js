import { ImapFlow } from 'imapflow';
import { getPendingOrders, isEmailProcessed, markEmailProcessed } from './db.js';

let lastCheckAt = 0;
let lastError = '';
let isChecking = false;
const recent2faCodes = []; // { code, at }

function htmlToLines(raw) {
  return String(raw || '')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<\/(?:p|div|tr|li|h\d|td|th|br)>/gi, '\n')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/\r/g, '')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{2,}/g, '\n')
    .trim();
}

export function parseMoniepointAlert(rawBody) {
  const text = htmlToLines(rawBody);
  if (!/credit transaction occurred|credit amount/i.test(text)) return null;

  const amtMatch = text.match(/Credit Amount[\s\n:]*[₦N]?\s*([0-9,]+\.\d{2}|[0-9,]+)/i);
  if (!amtMatch) return null;
  const amount = Math.round(Number(amtMatch[1].replace(/,/g, '')));
  if (!Number.isFinite(amount) || amount <= 0) return null;

  const acctMatch = text.match(/Account Number[\s\n:]*(\d{8,12})/i);
  const senderMatch = text.match(/Sender'?s Name[\s\n:]*(?:from\s+)?([^\n]+)/i);
  const narMatch = text.match(/Narration[\s\n:]*([^\n]+)/i);

  return {
    amount,
    accountNumber: acctMatch ? acctMatch[1].trim() : '',
    senderName: senderMatch ? senderMatch[1].trim() : '',
    narration: narMatch ? narMatch[1].trim() : ''
  };
}

export function getLatest2faCode(sinceMs = Date.now() - 120000) {
  const match = recent2faCodes.find(c => c.at >= sinceMs);
  return match ? match.code : null;
}

export async function fetchLatestVatar2faCode({ user, pass, sinceMs = Date.now() - 180000 } = {}) {
  const gUser = (user || process.env.GMAIL_USER || '').trim();
  const gPass = (pass || process.env.GMAIL_APP_PASSWORD || '').replace(/\s+/g, '');
  if (!gUser || !gPass) return null;

  const client = new ImapFlow({
    host: 'imap.gmail.com',
    port: 993,
    secure: true,
    auth: { user: gUser, pass: gPass },
    logger: false
  });

  try {
    await client.connect();
    const lock = await client.getMailboxLock('INBOX');
    try {
      const total = client.mailbox.exists || 0;
      if (total > 0) {
        const start = Math.max(1, total - 14);
        const found = [];
        for await (const msg of client.fetch(`${start}:${total}`, { envelope: true, source: true })) {
          const fromAddr = (msg.envelope?.from?.[0]?.address || '').toLowerCase();
          const subj = String(msg.envelope?.subject || '');
          const at = msg.envelope?.date ? new Date(msg.envelope.date).getTime() : Date.now();
          if (at < sinceMs) continue;
          if (!/vatar|lagos\s*life/i.test(fromAddr + ' ' + subj)) continue;
          const raw = msg.source ? msg.source.toString('utf8') : '';
          const clean = htmlToLines(raw);
          const codeM = clean.match(/\b([A-Z0-9]{6}|\d{6})\b/);
          if (codeM) found.push({ code: codeM[1], at });
        }
        found.sort((a, b) => b.at - a.at);
        if (found[0]) return found[0].code;
      }
    } finally {
      lock.release();
    }
    await client.logout().catch(() => {});
  } catch {}
  return null;
}

export function getImapStatus() {
  return {
    configured: Boolean(process.env.GMAIL_USER && process.env.GMAIL_APP_PASSWORD),
    gmailUser: process.env.GMAIL_USER || '',
    lastCheckAt,
    lastError,
    isChecking
  };
}

export async function checkMoniepointInbox(onMatchedOrder) {
  const user = process.env.GMAIL_USER;
  const pass = (process.env.GMAIL_APP_PASSWORD || '').replace(/\s+/g, '');
  if (!user || !pass) return { ok: false, reason: 'GMAIL_NOT_CONFIGURED' };
  if (isChecking) return { ok: true, skipped: true };

  isChecking = true;
  const client = new ImapFlow({
    host: 'imap.gmail.com',
    port: 993,
    secure: true,
    auth: { user, pass },
    logger: false
  });

  try {
    await client.connect();
    const lock = await client.getMailboxLock('INBOX');
    try {
      // Check last 25 messages in INBOX
      const total = client.mailbox.exists || 0;
      if (total > 0) {
        const start = Math.max(1, total - 24);
        const pending = getPendingOrders();

        for await (const msg of client.fetch(`${start}:${total}`, { envelope: true, source: true })) {
          const msgId = msg.envelope?.messageId || `uid_${msg.uid}`;
          const fromAddr = (msg.envelope?.from?.[0]?.address || '').toLowerCase();
          const subj = String(msg.envelope?.subject || '');
          const raw = msg.source ? msg.source.toString('utf8') : '';

          // Capture Lagos Life / Vatar 2FA codes if any
          if (/vatar|lagos\s*life/i.test(fromAddr + ' ' + subj)) {
            const clean = htmlToLines(raw);
            const codeM = clean.match(/\b(\d{6})\b/);
            if (codeM) {
              const at = msg.envelope?.date ? new Date(msg.envelope.date).getTime() : Date.now();
              if (!recent2faCodes.some(c => c.code === codeM[1])) {
                recent2faCodes.unshift({ code: codeM[1], at });
                if (recent2faCodes.length > 20) recent2faCodes.pop();
              }
            }
          }

          if (isEmailProcessed(msgId)) continue;
          if (!fromAddr.includes('moniepoint') && !/credit transaction/i.test(raw)) continue;

          const parsed = parseMoniepointAlert(raw);
          if (!parsed) continue;

          // Match exact unique Naira amount against PENDING non-expired orders
          const matched = pending.find(o => Number(o.expectedNgn) === parsed.amount);
          if (matched) {
            await markEmailProcessed(msgId);
            console.log(`💰 Moniepoint alert matched order ${matched.ref}: ₦${parsed.amount.toLocaleString()} from ${parsed.senderName}`);
            await onMatchedOrder(matched, parsed, msgId);
          }
        }
      }
    } finally {
      lock.release();
    }
    lastCheckAt = Date.now();
    lastError = '';
    await client.logout().catch(() => {});
    return { ok: true };
  } catch (e) {
    lastError = e.message;
    return { ok: false, error: e.message };
  } finally {
    isChecking = false;
  }
}
