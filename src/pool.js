import fs from 'node:fs/promises';
import path from 'node:path';
import { PicAIClient, PicAIError, InsufficientCreditsError } from './picaiClient.js';
import { autoRegister } from './autoRegister.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export const ACCOUNT_STATUS = {
  ACTIVE: 'active',
  DEAD: 'dead', // fully spent, purged server-side
  FAILED: 'failed', // could not be verified / removed manually
};

export class AccountPool {
  /**
   * @param {object} opts
   * @param {string} [opts.dir]            Dir for pool.json + per-account session files
   * @param {boolean} [opts.autoRegister]  Create new accounts on demand
   * @param {boolean} [opts.deleteWhenExhausted] Purge fully spent accounts
   * @param {number} [opts.maxAccounts]    Hard cap on pool size
   */
  constructor({
    dir = path.resolve('accounts'),
    autoRegister: autoReg = true,
    deleteWhenExhausted = true,
    maxAccounts = 200,
    createTimeoutMs = 240000,
    log = () => {},
  } = {}) {
    this.dir = path.resolve(dir);
    this.poolFile = path.join(this.dir, 'pool.json');
    this.autoRegister = autoReg;
    this.deleteWhenExhausted = deleteWhenExhausted;
    this.maxAccounts = maxAccounts;
    this.createTimeoutMs = createTimeoutMs;
    this.log = log;
    this.accounts = [];
    this.creating = null; // dedupe concurrent creations
    this.bootstrapping = null;
    this.bootstrap = null;
    this._lock = Promise.resolve();
  }

  async init() {
    await fs.mkdir(this.dir, { recursive: true });
    try {
      const raw = await fs.readFile(this.poolFile, 'utf8');
      const data = JSON.parse(raw);
      this.accounts = Array.isArray(data.accounts) ? data.accounts : [];
    } catch {
      this.accounts = [];
    }
    return this;
  }

  /** Serialized mutation so concurrent requests never clobber pool.json. */
  _withLock(fn) {
    const run = this._lock.then(fn, fn);
    this._lock = run.catch(() => {});
    return run;
  }

  async save() {
    await fs.mkdir(this.dir, { recursive: true });
    const tmp = `${this.poolFile}.tmp`;
    await fs.writeFile(tmp, JSON.stringify({ accounts: this.accounts }, null, 2) + '\n', {
      encoding: 'utf8',
      mode: 0o600,
    });
    await fs.rename(tmp, this.poolFile);
    try {
      await fs.chmod(this.poolFile, 0o600);
    } catch {
      /* ignore */
    }
  }

  client(account) {
    return new PicAIClient({
      cookieSid: account.sid,
      sessionFile: path.join(this.dir, `${account.id}.session.json`),
    });
  }

  /** Re-read live credits for one account. */
  async refresh(account) {
    const client = this.client(account);
    try {
      const me = await client.getMe();
      this._applyMe(account, me);
      account.status = account.status === ACCOUNT_STATUS.DEAD ? account.status : ACCOUNT_STATUS.ACTIVE;
      account.lastError = null;
      return account;
    } catch (err) {
      if (/HTTP 401|HTTP 403/.test(err.message)) {
        account.status = ACCOUNT_STATUS.FAILED;
        account.lastError = err.message;
      } else {
        account.lastError = err.message;
      }
      return account;
    }
  }

  _applyMe(account, me) {
    account.credits = Number(me?.credits ?? 0);
    account.balance = Number(me?.balance ?? 0);
    account.dailyRemaining = Number(me?.dailyRemaining ?? 0);
    account.dailyLimit = Number(me?.dailyLimit ?? 0);
    account.subscriptionBalance = Number(me?.subscriptionBalance ?? 0);
    account.bankBalance = Number(me?.bankBalance ?? 0);
    account.email = me?.user?.email || account.email;
    account.userId = me?.user?.id ?? account.userId ?? null;
  }

  async refreshAll({ onlyActive = true } = {}) {
    const targets = this.accounts.filter((a) => !onlyActive || a.status === ACCOUNT_STATUS.ACTIVE);
    await Promise.all(targets.map((a) => this.refresh(a)));
    await this._withLock(() => this.save());
    return this.stats();
  }

  /**
   * Account can pay `cost` right now.
   * NOTE: `dailyRemaining` is NOT a gate — verified live: an 8-credit job ran on an
   * account with dailyRemaining 2 (HTTP 200, dailyRemaining clamped to 0). Only the
   * paid `credits` balance determines affordability.
   */
  usable(account, cost) {
    return account.status === ACCOUNT_STATUS.ACTIVE && Number(account.credits ?? 0) >= cost;
  }

  fullySpent(account) {
    return Number(account.credits ?? 0) <= 0;
  }

  /** Best candidate: most daily headroom, least recently used. */
  pick(cost) {
    const candidates = this.accounts.filter((a) => this.usable(a, cost));
    candidates.sort(
      (a, b) =>
        Number(b.dailyRemaining ?? 0) - Number(a.dailyRemaining ?? 0) ||
        Number(b.credits ?? 0) - Number(a.credits ?? 0) ||
        String(a.lastUsedAt || '').localeCompare(String(b.lastUsedAt || ''))
    );
    return candidates[0] || null;
  }

  /** Create one verified account and add it to the pool. */
  async createOne({ domain = null, maxRateLimitWaitS = 1800 } = {}) {
    if (this.accounts.length >= this.maxAccounts) {
      throw new PicAIError(`Pool at capacity (${this.maxAccounts}).`);
    }
    if (this.creating) return this.creating;

    this.creating = (async () => {
      this.log('registering new account...');
      const res = await autoRegister({
        domain,
        tempBase: process.env.TEMPMAIL_BASE,
        sessionFile: path.join(this.dir, `pending-${Date.now()}.session.json`),
        pickupTimeoutMs: this.createTimeoutMs,
        maxRateLimitWaitS,
        onStatus: (m) => this.log(`  ${m}`),
      });
      const id = res.email.split('@')[0];
      await fs.rename(res.sessionFile, path.join(this.dir, `${id}.session.json`)).catch(() => {});

      const account = {
        id,
        email: res.email,
        sid: res.sid,
        status: ACCOUNT_STATUS.ACTIVE,
        createdAt: new Date().toISOString(),
        lastUsedAt: null,
        uses: 0,
        lastError: null,
      };
      this._applyMe(account, res.me);
      await this._withLock(async () => {
        this.accounts.push(account);
        await this.save();
      });
      this.log(`registered ${account.email} — credits ${account.credits}, daily ${account.dailyRemaining}/${account.dailyLimit}`);
      return account;
    })();

    try {
      return await this.creating;
    } finally {
      this.creating = null;
    }
  }

  /**
   * Get an account able to pay `cost`, registering fresh ones when allowed.
   * @returns {Promise<object|null>}
   */
  async acquire(cost = 1, { maxNew = 3 } = {}) {
    let account = this.pick(cost);
    if (account) return account;
    if (!this.autoRegister) return null;

    for (let i = 0; i < maxNew; i++) {
      try {
        await this.createOne({ maxRateLimitWaitS: 0 });
        this.lastCreateError = null;
      } catch (err) {
        this.lastCreateError = err;
        this.log(`create failed (${i + 1}/${maxNew}): ${err.message}`);
        if (err.retryAfterS) {
          throw new PicAIError(
            `Registration rate-limited — server asks to wait ${err.retryAfterS}s. ` +
              `Pool has ${this.accounts.length} accounts; fill continues in background.`
          );
        }
        if (i < maxNew - 1) await sleep(15000 * (i + 1));
      }
      account = this.pick(cost);
      if (account) return account;
    }
    return null;
  }

  /** Server-side purge of a spent account, then drop it locally. */
  async purge(account, { reason = 'exhausted' } = {}) {
    const client = this.client(account);
    let remote = false;
    try {
      const res = await client._request('/api/me/delete', { method: 'POST', body: {} });
      remote = res.ok;
      if (!res.ok && res.status !== 401) {
        this.log(`purge ${account.email}: server returned HTTP ${res.status}`);
      }
    } catch (err) {
      this.log(`purge ${account.email}: ${err.message}`);
    }

    account.status = ACCOUNT_STATUS.DEAD;
    account.purgedAt = new Date().toISOString();
    account.purgeReason = reason;
    account.remotePurged = remote;
    account.sid = null;

    await this._withLock(async () => {
      this.accounts = this.accounts.filter((a) => a.id !== account.id);
      await this.save();
    });
    await fs.unlink(path.join(this.dir, `${account.id}.session.json`)).catch(() => {});
    this.log(`purged ${account.email} (${reason}, remote=${remote})`);
    return { email: account.email, remotePurged: remote };
  }

  /** Post-job bookkeeping: refresh balance and purge if fully spent. */
  async settle(account) {
    await this.refresh(account);
    if (this.deleteWhenExhausted && this.fullySpent(account)) {
      await this.purge(account, { reason: 'exhausted' });
      return { purged: true, account };
    }
    await this._withLock(() => this.save());
    return { purged: false, account };
  }

  /**
   * Grow the pool until it holds `target` accounts.
   * Registration is throttled: PicAI rate-limits OTP requests, so a hard burst
   * burns through the retries. Sequential + pause + escalating backoff.
   */
  async ensureSize(target, { pauseMs = 6000, maxMinutes = 120, onProgress = null } = {}) {
    if (this.bootstrapping) return this.bootstrapping;

    this.bootstrap = {
      target,
      created: 0,
      failed: 0,
      startedAt: new Date().toISOString(),
      finishedAt: null,
      done: false,
      aborted: null,
      lastError: null,
    };

    this.bootstrapping = (async () => {
      const deadline = Date.now() + maxMinutes * 60_000;
      let consecutiveFails = 0;

      while (this.accounts.length < target && Date.now() < deadline) {
        try {
          await this.createOne({ maxRateLimitWaitS: 0 });
          consecutiveFails = 0;
          this.bootstrap.created++;
          this.bootstrap.lastError = null;
        } catch (err) {
          consecutiveFails++;
          this.bootstrap.failed++;
          this.bootstrap.lastError = err.message;
          const rateLimited = Boolean(err.retryAfterS) || /rate_limited|rate limit|too many/i.test(err.message);
          if (consecutiveFails >= (rateLimited ? 12 : 6)) {
            this.bootstrap.aborted = `stopped after ${consecutiveFails} consecutive failures: ${err.message}`;
            this.log(`[fill] ${this.bootstrap.aborted}`);
            break;
          }
          const waitS = err.retryAfterS
            ? Math.min(err.retryAfterS + 5, 1800)
            : Math.min(30 * consecutiveFails, 180);
          this.log(`[fill] ${err.message} — retry in ${waitS}s`);
          onProgress?.(`cooldown ${waitS}s after: ${err.message}`);
          await sleep(waitS * 1000);
          continue;
        }

        onProgress?.(`${this.accounts.length}/${target} accounts`);
        if (this.accounts.length < target) await sleep(pauseMs);
      }

      this.bootstrap.done = true;
      this.bootstrap.finishedAt = new Date().toISOString();
      this.log(
        `[fill] finished: ${this.accounts.length}/${target} accounts ` +
          `(created ${this.bootstrap.created}, failed ${this.bootstrap.failed})`
      );
      return this.bootstrap;
    })();

    try {
      return await this.bootstrapping;
    } finally {
      this.bootstrapping = null;
    }
  }

  /** Progress snapshot for the API. */
  bootstrapStatus() {
    return {
      running: Boolean(this.bootstrapping),
      ...(this.bootstrap || {}),
      current: this.accounts.length,
    };
  }

  stats() {
    const byStatus = {};
    let credits = 0;
    let daily = 0;
    for (const a of this.accounts) {
      byStatus[a.status] = (byStatus[a.status] || 0) + 1;
      credits += Number(a.credits ?? 0);
      daily += Number(a.dailyRemaining ?? 0);
    }
    return {
      total: this.accounts.length,
      byStatus,
      totalCredits: credits,
      totalDailyRemaining: daily,
      accounts: this.accounts.map((a) => this.sanitize(a)),
    };
  }

  sanitize(account) {
    return {
      id: account.id,
      email: account.email,
      status: account.status,
      credits: account.credits ?? 0,
      balance: account.balance ?? 0,
      dailyRemaining: account.dailyRemaining ?? 0,
      dailyLimit: account.dailyLimit ?? 0,
      uses: account.uses ?? 0,
      createdAt: account.createdAt,
      lastUsedAt: account.lastUsedAt,
      lastError: account.lastError ?? null,
    };
  }
}