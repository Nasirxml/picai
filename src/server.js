#!/usr/bin/env node
import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ASPECT_RATIOS, PicAIError } from './picaiClient.js';
import { AccountPool } from './pool.js';
import { ModelCatalog, buildInput, runJob, uploadImage } from './runner.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, '..');

const PORT = Number(process.env.PORT || 8787);
const HOST = process.env.HOST || '127.0.0.1';
const API_KEY = process.env.API_KEY || '';
const ACCOUNTS_DIR = process.env.ACCOUNTS_DIR || path.join(PROJECT_ROOT, 'accounts');
const INITIAL_ACCOUNTS = Number(process.env.INITIAL_ACCOUNTS ?? 50);
const REGISTER_PAUSE_MS = Number(process.env.REGISTER_PAUSE_MS || 6000);
const FILL_MAX_MINUTES = Number(process.env.FILL_MAX_MINUTES || 240);
const MAX_BODY = 30 * 1024 * 1024;

const log = (...a) => console.log(new Date().toISOString(), ...a);

const pool = await new AccountPool({
  dir: ACCOUNTS_DIR,
  autoRegister: process.env.AUTO_REGISTER !== '0',
  deleteWhenExhausted: process.env.DELETE_WHEN_EXHAUSTED !== '0',
  maxAccounts: Number(process.env.MAX_ACCOUNTS || 200),
  log: (m) => log('[pool]', m),
}).init();

async function bootstrap() {
  if (process.env.AUTO_REGISTER === '0') {
    if (pool.accounts.length) {
      const stats = await pool.refreshAll().catch(() => null);
      if (stats) log(`[pool] ${stats.total} accounts, ${stats.totalCredits} credits`);
    }
    return;
  }

  if (pool.accounts.length >= INITIAL_ACCOUNTS) {
    const stats = await pool.refreshAll().catch((err) => {
      log('[pool] refresh failed:', err.message);
      return null;
    });
    if (stats) log(`[pool] ${stats.total} accounts, ${stats.totalCredits} credits, target ${INITIAL_ACCOUNTS} reached`);
    return;
  }

  log(`[pool] filling to ${INITIAL_ACCOUNTS} accounts (have ${pool.accounts.length}, pause ${REGISTER_PAUSE_MS}ms)`);
  await pool
    .ensureSize(INITIAL_ACCOUNTS, {
      pauseMs: REGISTER_PAUSE_MS,
      maxMinutes: FILL_MAX_MINUTES,
      onProgress: (m) => log('[fill]', m),
    })
    .catch((err) => log('[fill] failed:', err.message));

  await pool.refreshAll().catch(() => null);
}

const catalog = new ModelCatalog();

// ---------------------------------------------------------------- helpers

function json(res, status, payload) {
  const body = JSON.stringify(payload, null, 2);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'Content-Type, X-Api-Key, Authorization',
    'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
  });
  res.end(body);
}

function fail(res, status, message, extra = {}) {
  json(res, status, { ok: false, error: message, ...extra });
}

async function readBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY) throw new PicAIError(`Request body over ${MAX_BODY} bytes`);
    chunks.push(chunk);
  }
  if (chunks.length === 0) return {};
  const raw = Buffer.concat(chunks).toString('utf8');
  if (!raw.trim()) return {};
  if (/^application\/x-www-form-urlencoded/.test(req.headers['content-type'] || '')) {
    return Object.fromEntries(new URLSearchParams(raw));
  }
  try {
    return JSON.parse(raw);
  } catch {
    throw new PicAIError('Body is not valid JSON');
  }
}

function authorized(req) {
  if (!API_KEY) return true;
  const key = req.headers['x-api-key'] || (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  return key === API_KEY;
}

function aspectFrom(ratio) {
  if (!ratio) return null;
  const cfg = ASPECT_RATIOS[ratio];
  if (!cfg) throw new PicAIError(`Invalid ratio '${ratio}'. Valid: ${Object.keys(ASPECT_RATIOS).join(', ')}`);
  return cfg;
}

/** Accept a hosted URL, data URL, raw base64 or a local file path and get a PicAI-hosted URL. */
async function resolveImage(body) {
  const raw = body.imageUrl || body.image_url || body.url || body.image || body.base64 || body.dataUrl || body.path;
  if (!raw) throw new PicAIError('Missing image: supply imageUrl | url | base64 | dataUrl | path');

  if (typeof raw === 'string' && /^https?:\/\//i.test(raw)) return { url: raw, uploaded: false };
  if (typeof raw === 'string' && /^data:image\//i.test(raw)) {
    const { url } = await uploadImage(pool, { dataUrl: raw });
    return { url, uploaded: true };
  }
  if (typeof raw === 'string' && raw.length > 512 && /^[A-Za-z0-9+/=\s]+$/.test(raw)) {
    const dataUrl = `data:image/png;base64,${raw.replace(/\s+/g, '')}`;
    const { url } = await uploadImage(pool, { dataUrl });
    return { url, uploaded: true };
  }
  // treat as local file path
  const abs = path.resolve(PROJECT_ROOT, String(raw));
  const buf = await fs.readFile(abs);
  const ext = path.extname(abs).toLowerCase();
  const mime =
    { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif' }[ext] ||
    'image/png';
  const { url } = await uploadImage(pool, { dataUrl: `data:${mime};base64,${buf.toString('base64')}` });
  return { url, uploaded: true, file: abs };
}

// ---------------------------------------------------------------- routes

const routes = {
  'GET /health': async () => ({ ok: true, uptimeSec: Math.round(process.uptime()) }),

  'GET /api/status': async () => {
    const stats = pool.stats();
    const tools = await catalog.tools();
    return {
      ok: true,
      pool: {
        total: stats.total,
        byStatus: stats.byStatus,
        totalCredits: stats.totalCredits,
        totalDailyRemaining: stats.totalDailyRemaining,
        target: INITIAL_ACCOUNTS,
        fill: pool.bootstrapStatus(),
      },
      tools,
      config: {
        autoRegister: pool.autoRegister,
        deleteWhenExhausted: pool.deleteWhenExhausted,
        maxAccounts: pool.maxAccounts,
        initialAccounts: INITIAL_ACCOUNTS,
        registerPauseMs: REGISTER_PAUSE_MS,
        accountsDir: pool.dir,
      },
    };
  },

  'GET /api/tools': async () => ({ ok: true, tools: await catalog.tools() }),

  'GET /api/models': async (req, url) => {
    const tool = url.searchParams.get('tool');
    if (url.searchParams.has('refresh')) await catalog.load({ force: true });
    const models = await catalog.byTool(tool);
    return { ok: true, tool: tool || 'all', count: models.length, fetchedAt: new Date(catalog.fetchedAt).toISOString(), models };
  },

  'GET /api/accounts': async () => {
    const stats = pool.stats();
    return { ok: true, ...stats };
  },

  'POST /api/accounts': async (req) => {
    const body = await readBody(req);
    const count = Math.max(1, Math.min(Number(body.count || 1), 50));
    const created = [];
    const errors = [];
    for (let i = 0; i < count; i++) {
      try {
        const acc = await pool.createOne({ domain: body.domain || null });
        created.push(pool.sanitize(acc));
      } catch (err) {
        errors.push({ index: i, error: err.message });
      }
    }
    return { ok: created.length > 0, created, errors };
  },

  'POST /api/accounts/refresh': async () => {
    const stats = await pool.refreshAll();
    return { ok: true, ...stats };
  },

  'GET /api/credits': async () => {
    const stats = await pool.refreshAll();
    return { ok: true, totalCredits: stats.totalCredits, totalDailyRemaining: stats.totalDailyRemaining, accounts: stats.accounts };
  },

  'POST /api/generate': async (req) => {
    const body = await readBody(req);
    if (!body.prompt) throw new PicAIError('Missing prompt');
    const model = body.model || body.modelId || 'flux-schnell';
    const aspect = aspectFrom(body.ratio || '1:1');
    const input = buildInput({
      tool: 'generate',
      modelId: model,
      prompt: body.prompt,
      aspectRatio: aspect,
      numImages: Number(body.numImages || 1),
    });
    const progress = [];
    const result = await runJob({
      pool,
      catalog,
      modelId: model,
      input,
      prompt: body.prompt,
      tool: 'generate',
      maxAttempts: Number(body.maxAttempts || 4),
      accountId: body.accountId || null,
      onProgress: (m) => progress.push(m),
    });
    return { ok: true, ...result, progress };
  },

  'POST /api/edit': async (req) => {
    const body = await readBody(req);
    const model = body.model || body.modelId || 'gpt-image-2-edit';
    const modelMeta = await catalog.get(model);
    if (!modelMeta) throw new PicAIError(`Unknown model: ${model}`);
    if (modelMeta.tool !== 'edit') throw new PicAIError(`Model ${model} is '${modelMeta.tool}', not an edit model`);
    if (!body.prompt) throw new PicAIError('Missing prompt');

    const { url: sourceUrl } = await resolveImage(body);
    const aspect = body.ratio ? aspectFrom(body.ratio) : null;

    const imageUrls = Array.isArray(body.imageUrls) && body.imageUrls.length > 1 ? body.imageUrls : null;
    const input = buildInput({
      tool: 'edit',
      modelId: model,
      prompt: body.prompt,
      imageUrl: sourceUrl,
      imageUrls,
      strength: body.strength !== undefined ? Number(body.strength) : undefined,
      aspectRatio: aspect,
      numImages: body.numImages ? Number(body.numImages) : undefined,
    });

    const progress = [];
    const result = await runJob({
      pool,
      catalog,
      modelId: model,
      input,
      prompt: body.prompt,
      sourceUrl,
      tool: 'edit',
      maxAttempts: Number(body.maxAttempts || 4),
      accountId: body.accountId || null,
      onProgress: (m) => progress.push(m),
    });
    return { ok: true, sourceUrl, ...result, progress };
  },

  'POST /api/run': async (req) => {
    const body = await readBody(req);
    const model = body.model || body.modelId;
    if (!model) throw new PicAIError('Missing model');
    const modelMeta = await catalog.get(model);
    if (!modelMeta) throw new PicAIError(`Unknown model: ${model}`);

    let sourceUrl = null;
    if (body.imageUrl || body.url || body.base64 || body.dataUrl || body.path) {
      sourceUrl = (await resolveImage(body)).url;
    }
    const aspect = body.ratio ? aspectFrom(body.ratio) : null;
    const input = buildInput({
      tool: modelMeta.tool,
      modelId: model,
      prompt: body.prompt,
      imageUrl: sourceUrl,
      imageUrls: body.imageUrls,
      strength: body.strength !== undefined ? Number(body.strength) : undefined,
      aspectRatio: aspect,
      numImages: body.numImages ? Number(body.numImages) : undefined,
      extra: body.input || {},
    });

    const progress = [];
    const result = await runJob({
      pool,
      catalog,
      modelId: model,
      input,
      prompt: body.prompt || '',
      sourceUrl,
      tool: modelMeta.tool,
      maxAttempts: Number(body.maxAttempts || 4),
      accountId: body.accountId || null,
      onProgress: (m) => progress.push(m),
    });
    return { ok: true, sourceUrl, ...result, progress };
  },

  'POST /api/upload': async (req) => {
    const body = await readBody(req);
    const out = await resolveImage(body);
    return { ok: true, ...out };
  },

  'POST /api/pool/fill': async (req) => {
    const body = await readBody(req);
    const target = Math.max(pool.accounts.length, Number(body.count || INITIAL_ACCOUNTS));
    if (pool.bootstrapping) return { ok: true, started: false, reason: 'already running', fill: pool.bootstrapStatus() };
    // fire-and-forget: registration is slow by design (rate limits)
    pool
      .ensureSize(target, { pauseMs: Number(body.pauseMs || REGISTER_PAUSE_MS), maxMinutes: FILL_MAX_MINUTES, onProgress: (m) => log('[fill]', m) })
      .catch((err) => log('[fill] failed:', err.message));
    await new Promise((r) => setTimeout(r, 50));
    return { ok: true, started: true, target, fill: pool.bootstrapStatus() };
  },

  'POST /api/pool/purge-exhausted': async () => {
    const purged = [];
    for (const account of [...pool.accounts]) {
      await pool.refresh(account);
      if (pool.fullySpent(account)) purged.push(await pool.purge(account, { reason: 'exhausted' }));
    }
    return { ok: true, purged, remaining: pool.accounts.length };
  },
};

// ---------------------------------------------------------------- dispatch

const server = http.createServer(async (req, res) => {
  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Headers': 'Content-Type, X-Api-Key, Authorization',
      'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
    });
    return res.end();
  }

  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const key = `${req.method} ${url.pathname.replace(/\/+$/, '') || '/'}`;
  const started = Date.now();

  // dynamic routes: DELETE /api/accounts/:id , GET /api/jobs/:id
  let handler = routes[key];
  let params = {};

  if (!handler) {
    const m = url.pathname.match(/^\/api\/accounts\/([^/]+)$/);
    if (m && req.method === 'DELETE') {
      handler = async () => {
        const account = pool.accounts.find((a) => a.id === m[1] || a.email === m[1]);
        if (!account) throw Object.assign(new PicAIError('Account not found'), { status: 404 });
        return { ok: true, purged: await pool.purge(account, { reason: 'manual' }) };
      };
      params.id = m[1];
    }
    const j = url.pathname.match(/^\/api\/jobs\/([^/]+)$/);
    if (j && req.method === 'GET') {
      handler = async () => {
        const account = await pool.acquire(0);
        if (!account) throw new PicAIError('No account available');
        const client = pool.client(account);
        const r = await client._request(`/api/fal/jobs/${encodeURIComponent(j[1])}`);
        const data = await r.json().catch(() => ({}));
        return { ok: r.ok, status: r.status, job: data };
      };
    }
  }

  if (!handler) return fail(res, 404, `No route for ${key}`);
  if (!authorized(req)) return fail(res, 401, 'Invalid API key');

  try {
    const payload = await handler(req, url, params);
    log(`${key} -> 200 (${Date.now() - started}ms)`);
    json(res, 200, payload);
  } catch (err) {
    const status = err.status || (/Unknown model|Missing|Invalid|not an edit model|No route/.test(err.message) ? 400 : 500);
    log(`${key} -> ${status}: ${err.message}`);
    fail(res, status, err.message, { type: err.name });
  }
});

server.listen(PORT, HOST, () => {
  log(`PicAI REST API on http://${HOST}:${PORT}`);
  log(`  accounts : ${pool.dir}`);
  log(`  auth     : ${API_KEY ? 'X-Api-Key required' : 'open (set API_KEY to lock)'}`);
  bootstrap().catch((err) => log('[boot]', err.message));
});