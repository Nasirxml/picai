import { PicAIError } from './picaiClient.js';

export const DEFAULT_TEMPMAIL_BASE = process.env.TEMPMAIL_BASE || 'https://email.gue.lol';

/** Mail domains accepted by the Tempmailo worker (scraped from the frontend bundle). */
export const MAIL_DOMAINS = [
  'nbteam.dev',
  'dracinku.app',
  'dracinku.my.id',
  'pastego.my.id',
  'dramastream.site',
];

const USER_AGENT =
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function randomLocalPart(length = 10) {
  const alphabet = 'abcdefghijklmnopqrstuvwxyz0123456789';
  let out = '';
  for (let i = 0; i < length; i++) out += alphabet[Math.floor(Math.random() * alphabet.length)];
  return out;
}

export class TempMailClient {
  /**
   * @param {object} [options]
   * @param {string} [options.baseUrl] Tempmailo edge base URL
   * @param {number} [options.timeoutMs] Per-request timeout
   */
  constructor({ baseUrl = DEFAULT_TEMPMAIL_BASE, timeoutMs = 20000 } = {}) {
    this.baseUrl = baseUrl.replace(/\/+$/, '');
    this.timeoutMs = timeoutMs;
  }

  async _fetch(pathname, init = {}) {
    const url = pathname.startsWith('http') ? pathname : `${this.baseUrl}${pathname}`;
    const res = await fetch(url, {
      ...init,
      headers: {
        'User-Agent': USER_AGENT,
        Accept: 'application/json, text/plain, */*',
        ...(init.headers || {}),
      },
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    if (!res.ok) {
      throw new PicAIError(`Tempmail ${init.method || 'GET'} ${pathname} failed: HTTP ${res.status}`);
    }
    return res;
  }

  /** @returns {Promise<Array<object>>} up to 50 latest previews */
  async listInbox(address) {
    const res = await this._fetch(`/api/emails?address=${encodeURIComponent(address)}`);
    const data = await safeJsonArray(res);
    return data;
  }

  /** @returns {Promise<object>} full message with html_body / text_body */
  async getEmail(id) {
    const res = await this._fetch(`/api/emails/${encodeURIComponent(id)}`);
    return safeJsonObject(res);
  }

  async deleteEmail(id) {
    await this._fetch(`/api/emails/${encodeURIComponent(id)}`, { method: 'DELETE' });
  }

  /**
   * Poll the inbox until an email matching `match` shows up.
   * @param {string} address
   * @param {object} [options]
   * @param {number} [options.timeoutMs]
   * @param {number} [options.intervalMs]
   * @param {(email: object) => boolean} [options.match]
   * @param {(msg: string) => void} [options.onStatus]
   * @returns {Promise<object>} full email detail
   */
  async waitForEmail(address, {
    timeoutMs = 180000,
    intervalMs = 3000,
    match = () => true,
    onStatus = null,
    seenIds = new Set(),
  } = {}) {
    const deadline = Date.now() + timeoutMs;
    const start = Date.now();
    let cycles = 0;

    while (Date.now() < deadline) {
      cycles++;
      let previews = [];
      try {
        previews = await this.listInbox(address);
      } catch (err) {
        onStatus?.(`inbox poll error (${err.message}) — retrying`);
        await sleep(intervalMs);
        continue;
      }

      const fresh = previews.filter((p) => p && p.id && !seenIds.has(p.id)).map((p) => p);
      if (fresh.length > 0) {
        onStatus?.(`${fresh.length} new message(s): ${fresh.map((f) => f.subject).join(' | ')}`);
        // newest first by created_at
        fresh.sort((a, b) => String(b.created_at || '').localeCompare(String(a.created_at || '')));
        for (const preview of fresh) {
          seenIds.add(preview.id);
          const detail = await this.getEmail(preview.id).catch(() => ({ ...preview }));
          const merged = { ...preview, ...detail };
          if (match(merged)) return merged;
        }
      }

      if (cycles === 1) onStatus?.(`mailbox live: ${address} — waiting for delivery`);
      await sleep(intervalMs);
    }

    throw new PicAIError(
      `Timed out after ${Math.round((Date.now() - start) / 1000)}s waiting for mail at ${address}`
    );
  }
}

/** Pull an OTP code out of a message (subject first, then bodies). */
export function extractOtp(message, { minLength = 4, maxLength = 8 } = {}) {
  // "297345 is your PicAI sign-in code"
  const re = new RegExp(`\\b(\\d{${minLength},${maxLength}})\\b`);
  const subject = String(message?.subject || '');
  const text = String(message?.text_body || '');
  const html = stripHtml(String(message?.html_body || ''));

  for (const source of [subject, text, html]) {
    if (!source) continue;
    const m = source.match(re);
    if (m) return m[1];
  }

  return null;
}

/** Extract every plausible code (for retries when first guess is rejected). */
export function extractOtpCandidates(message) {
  const subject = String(message?.subject || '');
  const text = String(message?.text_body || '');
  const html = stripHtml(String(message?.html_body || ''));
  const seen = new Set();
  const out = [];
  for (const source of [subject, text, html]) {
    if (!source) continue;
    const re = /\b(\d{4,8})\b/g;
    let m;
    while ((m = re.exec(source)) !== null) {
      if (!seen.has(m[1])) {
        seen.add(m[1]);
        out.push(m[1]);
      }
    }
  }
  return out;
}

export function stripHtml(html) {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/\s+/g, ' ')
    .trim();
}

async function safeJsonArray(res) {
  try {
    const data = await res.json();
    return Array.isArray(data) ? data : [];
  } catch {
    return [];
  }
}

async function safeJsonObject(res) {
  try {
    const data = await res.json();
    return data && typeof data === 'object' ? data : {};
  } catch {
    return {};
  }
}