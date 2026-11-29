import { PicAIClient, PicAIError, InsufficientCreditsError } from './picaiClient.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const MODELS_TTL_MS = 5 * 60 * 1000;

/** Live model catalog with a short TTL cache (costs and tools change server-side). */
export class ModelCatalog {
  constructor({ baseUrl = 'https://picai.com', ttlMs = MODELS_TTL_MS } = {}) {
    this.baseUrl = baseUrl;
    this.ttlMs = ttlMs;
    this.models = [];
    this.fetchedAt = 0;
  }

  async load({ force = false } = {}) {
    if (!force && this.models.length && Date.now() - this.fetchedAt < this.ttlMs) {
      return this.models;
    }
    const client = new PicAIClient({ cookieSid: null, sessionFile: '/dev/null' });
    this.models = await client.listModels(null);
    this.fetchedAt = Date.now();
    return this.models;
  }

  async byTool(tool) {
    const models = await this.load();
    const list = tool ? models.filter((m) => m.tool === tool) : models;
    return list
      .slice()
      .sort((a, b) => Number(a.cost ?? 999) - Number(b.cost ?? 999) || String(a.id).localeCompare(String(b.id)));
  }

  async get(id) {
    const models = await this.load();
    return models.find((m) => m.id === id) || null;
  }

  async tools() {
    const models = await this.load();
    const map = {};
    for (const m of models) {
      map[m.tool] = map[m.tool] || { tool: m.tool, count: 0, minCost: Infinity, maxCost: 0 };
      map[m.tool].count++;
      map[m.tool].minCost = Math.min(map[m.tool].minCost, Number(m.cost ?? 0));
      map[m.tool].maxCost = Math.max(map[m.tool].maxCost, Number(m.cost ?? 0));
    }
    return Object.values(map).map((t) => ({ ...t, minCost: Number.isFinite(t.minCost) ? t.minCost : 0 }));
  }
}

/**
 * Build the `input` object the web app sends for a given tool + model.
 * Mirrors picai.com's own request builder.
 */
export function buildInput({ tool, modelId, prompt, imageUrl, imageUrls, strength, aspectRatio, numImages, extra = {} }) {
  const MULTI_IMAGE_EDIT = new Set(['nano-banana-edit', 'seedream-v4-edit', 'gpt-image-2-edit']);
  const STRENGTH_MODELS = new Set(['flux-lora-canny']);
  const SINGLE_IMAGE_TOOLS = new Set(['remove-bg', 'upscale', 'image-to-3d', 'expand', 'face-swap', 'restoration', 'portrait', 'photoshoot']);

  const input = { ...extra };

  if (tool === 'generate' || tool === 'video') {
    input.prompt = prompt;
    input.num_inference_steps = 28;
  } else if (tool === 'edit') {
    input.prompt = prompt ?? '';
    if (MULTI_IMAGE_EDIT.has(modelId)) {
      const list = imageUrls?.length ? imageUrls : imageUrl ? [imageUrl] : [];
      input.image_urls = list;
    } else {
      input.image_url = imageUrl || imageUrls?.[0];
    }
    if (STRENGTH_MODELS.has(modelId)) input.strength = strength ?? 0.85;
  } else if (SINGLE_IMAGE_TOOLS.has(tool)) {
    input.image_url = imageUrl || imageUrls?.[0];
    if (tool === 'upscale') {
      input.upscale_factor = extra.upscale_factor ?? 2;
      input.scale = extra.scale ?? 2;
    }
    if (tool === 'face-swap') {
      input.swap_image_url = extra.swap_image_url || null;
    }
  } else {
    if (prompt) input.prompt = prompt;
    if (imageUrl) input.image_url = imageUrl;
  }

  if (aspectRatio) {
    input.aspect_ratio = aspectRatio.ratio;
    input.image_size = aspectRatio.image_size;
    input.width = aspectRatio.width;
    input.height = aspectRatio.height;
  }
  if (numImages) input.num_images = numImages;

  for (const [k, v] of Object.entries(input)) if (v === undefined || v === null) delete input[k];
  return input;
}

/**
 * Run one generation job with account rotation.
 * Retries on another account when credits run out mid-flight.
 */
export async function runJob({
  pool,
  catalog,
  modelId,
  input,
  prompt = '',
  sourceUrl = null,
  tool = null,
  maxAttempts = 4,
  pollIntervalMs = 2500,
  maxWaitMs = 600000,
  onProgress = null,
  onAccount = null,
  accountId = null,
}) {
  const model = await catalog.get(modelId);
  if (!model) throw new PicAIError(`Unknown model: ${modelId}`);
  const cost = Number(model.cost ?? 0);
  const effectiveTool = tool || model.tool;

  let lastErr = null;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const pinned = accountId ? pool.accounts.find((a) => a.id === accountId || a.email === accountId) : null;
    const account = pinned || (await pool.acquire(cost));
    if (!account) {
      throw new PicAIError(
        `No account can cover ${cost} credits (model ${modelId}). Pool: ${JSON.stringify(pool.stats().byStatus || {})}`
      );
    }

    const client = pool.client(account);
    onAccount?.(account);
    onProgress?.(`attempt ${attempt} on ${account.email} (needs ${cost}, has ${account.credits}/${account.dailyRemaining}d)`);

    try {
      const res = await client._request('/api/fal/run', {
        method: 'POST',
        body: {
          modelId,
          input,
          libraryMeta: { prompt: prompt || '', ...(sourceUrl ? { sourceUrl } : {}) },
        },
      });
      const data = await res.json().catch(() => ({}));

      if (res.status === 402) {
        const err = new InsufficientCreditsError(data);
        pool._applyMe(account, { credits: err.credits, balance: err.balance, dailyRemaining: err.dailyRemaining, dailyLimit: err.dailyLimit });
        lastErr = err;
        onProgress?.(`402 on ${account.email} — rotating`);
        await pool.settle(account);
        continue;
      }
      if (!res.ok) {
        throw new PicAIError(`fal/run failed: HTTP ${res.status} ${data.detail || data.error || ''}`.trim());
      }
      if (!data.jobId) throw new PicAIError(`fal/run returned no jobId: ${JSON.stringify(data).slice(0, 200)}`);

      account.uses = Number(account.uses ?? 0) + 1;
      account.lastUsedAt = new Date().toISOString();

      const job = await pollJob(client, data.jobId, { pollIntervalMs, maxWaitMs, onProgress });
      const settle = await pool.settle(account);

      const outputs = (job.outputs || []).filter((o) => o && o.url);
      return {
        jobId: data.jobId,
        modelId,
        tool: effectiveTool,
        cost,
        account: settle.account.email,
        accountPurged: settle.purged,
        outputs,
        imageUrls: outputs.filter((o) => o.kind !== 'video').map((o) => o.url),
        videoUrls: outputs.filter((o) => o.kind === 'video').map((o) => o.url),
        credits: settle.account.credits ?? 0,
        dailyRemaining: settle.account.dailyRemaining ?? 0,
        dailyLimit: settle.account.dailyLimit ?? 0,
      };
    } catch (err) {
      lastErr = err;
      if (/HTTP 401|HTTP 403/.test(err.message)) {
        account.status = 'failed';
        account.lastError = err.message;
        await pool.save().catch(() => {});
      }
      onProgress?.(`error on ${account.email}: ${err.message}`);
    }
  }

  throw lastErr || new PicAIError('All attempts failed');
}

async function pollJob(client, jobId, { pollIntervalMs, maxWaitMs, onProgress }) {
  const deadline = Date.now() + maxWaitMs;
  let lastStatus = null;
  while (Date.now() < deadline) {
    const res = await client._request(`/api/fal/jobs/${encodeURIComponent(jobId)}`);
    if (res.status === 404) throw new PicAIError(`Job not found: ${jobId}`);
    if (!res.ok) {
      await sleep(pollIntervalMs);
      continue;
    }
    const data = await res.json().catch(() => ({}));
    if (data.status !== lastStatus) {
      onProgress?.(`job ${jobId}: ${data.status}`);
      lastStatus = data.status;
    }
    if (data.status === 'succeeded') return data;
    if (data.status === 'failed') {
      throw new PicAIError(`Job failed: ${data.error || data.errorCode || 'unknown_error'}`);
    }
    await sleep(pollIntervalMs);
  }
  throw new PicAIError(`Timed out waiting for job ${jobId}`);
}

/** Upload an image buffer/URL and return the hosted URL PicAI accepts. */
export async function uploadImage(pool, { dataUrl, jobAccountHint = null, mime = 'image/png' }) {
  const account = jobAccountHint || (await pool.acquire(0)) || (await pool.acquire(1));
  if (!account) throw new PicAIError('No account available for upload');
  const client = pool.client(account);
  const res = await client._request('/api/fal/upload', { method: 'POST', body: { dataUrl } });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.url) {
    throw new PicAIError(`upload failed: HTTP ${res.status} ${data.detail || data.error || ''}`.trim());
  }
  return { url: data.url, account: account.email, mime };
}