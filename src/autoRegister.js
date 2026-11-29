#!/usr/bin/env node
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { PicAIClient, PicAIError } from './picaiClient.js';
import {
  DEFAULT_TEMPMAIL_BASE,
  MAIL_DOMAINS,
  TempMailClient,
  extractOtp,
  extractOtpCandidates,
  randomLocalPart,
} from './tempMail.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, '..');

const log = (...a) => console.log(...a);
const warn = (...a) => console.error(...a);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Full headless registration: temp mailbox -> PicAI OTP -> verified session.
 * @param {object} opts
 * @param {string} [opts.localPart]  Mailbox username (random if omitted)
 * @param {string} [opts.domain]     Mail domain (random from MAIL_DOMAINS if omitted)
 * @param {string} [opts.email]      Full address override (skips localPart/domain)
 * @param {string} [opts.tempBase]   Tempmailo edge base URL
 * @param {number} [opts.pickupTimeoutMs]
 * @param {number} [opts.pollIntervalMs]
 * @param {boolean} [opts.reuseMailbox] Reuse the address for the OTP retry pass
 * @returns {Promise<{email:string, sid:string|null, me:object, sessionFile:string|null, mailboxEmail:object|null}>}
 */
export async function autoRegister({
  localPart = null,
  domain = null,
  email = null,
  tempBase = DEFAULT_TEMPMAIL_BASE,
  sessionFile = null,
  saveSession = true,
  pickupTimeoutMs = 180000,
  pollIntervalMs = 3000,
  maxRateLimitWaitS = 1800,
  onStatus = null,
} = {}) {
  const address =
    email ||
    `${localPart || randomLocalPart() }@${domain || MAIL_DOMAINS[Math.floor(Math.random() * MAIL_DOMAINS.length)]}`;

  const mail = new TempMailClient({ baseUrl: tempBase });
  const client = new PicAIClient({
    sessionFile: sessionFile || path.join(PROJECT_ROOT, '.picai_session.json'),
  });

  onStatus?.(`mailbox  ${address}`);
  await mail.listInbox(address); // warm-up / liveness check

  onStatus?.('requesting PicAI OTP...');
  let otpReq = null;
  for (let attempt = 1; attempt <= 4; attempt++) {
    try {
      otpReq = await client.requestEmailAuth(address);
      break;
    } catch (err) {
      const rateLimited = Boolean(err.retryAfterS) || /rate_limited|rate limit|too many/i.test(err.message);
      // <= 0 means "don't wait here" — the caller (pool.fill) owns the cooldown clock.
      if (!rateLimited || attempt === 4 || maxRateLimitWaitS <= 0) throw err;
      const waitS = err.retryAfterS ? Math.min(err.retryAfterS + 5, maxRateLimitWaitS) : 20 * attempt;
      onStatus?.(
        `rate-limited${err.retryAfterS ? ` (server retryAfterS=${err.retryAfterS})` : ''} — sleeping ${waitS}s, attempt ${attempt}/3`
      );
      await sleep(waitS * 1000);
    }
  }
  if (otpReq) onStatus?.('OTP requested');

  const seenIds = new Set();
  const message = await mail.waitForEmail(address, {
    timeoutMs: pickupTimeoutMs,
    intervalMs: pollIntervalMs,
    onStatus,
    seenIds,
    match: (m) => /picai/i.test(String(m.from_address || '')) || /code|verify|sign/i.test(String(m.subject || '')),
  });

  onStatus?.(`mail     subject="${message.subject}"`);
  const candidates = extractOtpCandidates(message);
  const primary = extractOtp(message);
  const ordered = primary ? [primary, ...candidates.filter((c) => c !== primary)] : candidates;
  if (ordered.length === 0) throw new PicAIError(`No OTP found in mail: ${message.subject}`);

  let lastErr = null;
  for (const code of ordered.slice(0, 3)) {
    try {
      onStatus?.(`verifying code ${code}...`);
      const me = await client.verifyEmailAuth(address, code).catch(async (err) => {
        // A failed verify can leave the client holding a guest session; retry is safe.
        throw err;
      });
      if (saveSession) await client._saveSession();
      const sid = client.sid;
      onStatus?.(`verified ${me.user?.email || address} — credits ${me.credits ?? 0}`);
      return { email: address, sid, me, sessionFile: saveSession ? client.sessionFile : null, mailboxEmail: message };
    } catch (err) {
      lastErr = err;
      onStatus?.(`code ${code} rejected: ${err.message}`);
      await sleep(500);
    }
  }

  throw lastErr || new PicAIError('Verification failed for all extracted codes');
}

/** Run N registrations sequentially with pacing, persisting results to JSONL. */
export async function autoRegisterBatch({
  count = 5,
  domain = null,
  prefix = 'rat',
  tempBase = DEFAULT_TEMPMAIL_BASE,
  outDir = path.join(PROJECT_ROOT, 'accounts'),
  pauseMs = 4000,
  pickupTimeoutMs = 180000,
  onStatus = null,
  onAccount = null,
} = {}) {
  await fs.mkdir(outDir, { recursive: true });
  const results = [];
  const logFile = path.join(outDir, 'accounts.jsonl');

  for (let i = 0; i < count; i++) {
    const tag = `[${i + 1}/${count}]`;
    const localPart = `${prefix}${randomLocalPart(9)}`;
    try {
      const res = await autoRegister({
        localPart,
        domain,
        tempBase,
        sessionFile: path.join(outDir, `${localPart}.session.json`),
        pickupTimeoutMs,
        onStatus: (m) => onStatus?.(`${tag} ${m}`),
      });
      const record = {
        email: res.email,
        sid: res.sid,
        credits: res.me?.credits ?? null,
        dailyRemaining: res.me?.dailyRemaining ?? null,
        dailyLimit: res.me?.dailyLimit ?? null,
        sessionFile: res.sessionFile,
        createdAt: new Date().toISOString(),
      };
      await fs.appendFile(logFile, JSON.stringify(record) + '\n', { encoding: 'utf8', mode: 0o600 });
      results.push(record);
      onAccount?.(record);
      log(`${tag} OK ${record.email} — credits ${record.credits ?? '?'} (daily ${record.dailyRemaining ?? '?'}/${record.dailyLimit ?? '?'})`);
    } catch (err) {
      const record = { email: `${localPart}@${domain || '?'}`, error: err.message, createdAt: new Date().toISOString() };
      results.push(record);
      await fs.appendFile(logFile, JSON.stringify(record) + '\n', { encoding: 'utf8', mode: 0o600 }).catch(() => {});
      warn(`${tag} FAIL ${record.email} — ${err.message}`);
    }
    if (i < count - 1) await sleep(pauseMs);
  }

  return { results, logFile };
}

function printHelp() {
  log(`Usage:
  node src/autoRegister.js [options]

Options:
      --count <n>          Jumlah akun yang dibuat (default: 1)
      --prefix <p>         Prefix username mailbox (default: rat)
      --domain <d>         Mail domain (default: random). Pilihan: ${MAIL_DOMAINS.join(', ')}
      --email <addr>       Pakai alamat tertentu (skip random)
      --temp-base <url>    Base URL Tempmailo edge (default: ${DEFAULT_TEMPMAIL_BASE})
  -o, --out <dir>          Folder simpan session + accounts.jsonl (default: ./accounts)
      --pause <ms>         Jeda antar akun (default: 4000)
      --pickup-timeout <s> Timeout tunggu email OTP dalam detik (default: 180)
      --poll <ms>          Interval polling inbox (default: 3000)
      --no-save            Jangan tulis session file
  -q, --quiet              Ringkas, tanpa log progres
  -h, --help               Tampilkan bantuan

Contoh:
  node src/autoRegister.js --count 5
  node src/autoRegister.js --count 3 --domain nbteam.dev --out ./accounts
  node src/autoRegister.js --email ratabc@pastego.my.id

Hasil:
  accounts/<username>.session.json  -> { "picai_sid": "..." }
  accounts/accounts.jsonl           -> log semua akun (email, sid, credits)
`);
}

async function main() {
  let parsed;
  try {
    parsed = parseArgs({
      allowPositionals: false,
      options: {
        count: { type: 'string', default: '1' },
        prefix: { type: 'string', default: 'rat' },
        domain: { type: 'string' },
        email: { type: 'string' },
        'temp-base': { type: 'string', default: DEFAULT_TEMPMAIL_BASE },
        out: { type: 'string', short: 'o', default: path.join(PROJECT_ROOT, 'accounts') },
        pause: { type: 'string', default: '4000' },
        'pickup-timeout': { type: 'string', default: '180' },
        poll: { type: 'string', default: '3000' },
        'no-save': { type: 'boolean', default: false },
        quiet: { type: 'boolean', short: 'q', default: false },
        help: { type: 'boolean', short: 'h', default: false },
      },
    });
  } catch (err) {
    warn(`Argument error: ${err.message}`);
    return 1;
  }

  const { values } = parsed;
  if (values.help) {
    printHelp();
    return 0;
  }

  const count = Number.parseInt(values.count, 10);
  if (!Number.isInteger(count) || count < 1) {
    warn('Error: --count harus integer >= 1.');
    return 1;
  }
  if (values.domain && !MAIL_DOMAINS.includes(values.domain)) {
    warn(`Warning: '${values.domain}' tidak ada di daftar domain dikenal (${MAIL_DOMAINS.join(', ')}). Delivery mungkin gagal.`);
  }

  const onStatus = values.quiet ? null : (m) => log(`  · ${m}`);

  if (count === 1 && values.email) {
    try {
      const res = await autoRegister({
        email: values.email,
        tempBase: values['temp-base'],
        sessionFile: path.join(values.out, `${values.email.split('@')[0]}.session.json`),
        saveSession: !values['no-save'],
        pickupTimeoutMs: Number.parseInt(values['pickup-timeout'], 10) * 1000,
        pollIntervalMs: Number.parseInt(values.poll, 10),
        onStatus,
      });
      log('');
      log('OK');
      log(`Email   : ${res.email}`);
      log(`Credits : ${res.me?.credits ?? '?'} (daily ${res.me?.dailyRemaining ?? '?'}/${res.me?.dailyLimit ?? '?'})`);
      if (res.sessionFile) log(`Session : ${res.sessionFile}`);
      return 0;
    } catch (err) {
      warn(`Error: ${err.message}`);
      return 1;
    }
  }

  const { results, logFile } = await autoRegisterBatch({
    count,
    domain: values.domain || null,
    prefix: values.prefix,
    tempBase: values['temp-base'],
    outDir: path.resolve(values.out),
    pauseMs: Number.parseInt(values.pause, 10),
    pickupTimeoutMs: Number.parseInt(values['pickup-timeout'], 10) * 1000,
    onStatus,
  });

  const ok = results.filter((r) => !r.error);
  const fail = results.filter((r) => r.error);
  log('');
  log(`Selesai: ${ok.length}/${results.length} akun berhasil.`);
  for (const r of ok) log(`  OK   ${r.email}  credits=${r.credits ?? '?'}`);
  for (const r of fail) log(`  FAIL ${r.email}  ${r.error}`);
  log(`Log: ${logFile}`);
  return fail.length === 0 ? 0 : 1;
}

const invokedDirectly = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (invokedDirectly) {
  process.exitCode = await main();
}