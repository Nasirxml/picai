import fs from 'node:fs/promises';
import path from 'node:path';

export const BASE_URL = 'https://picai.com';

export const ASPECT_RATIOS = {
  '1:1': { id: '1_1', ratio: '1:1', width: 1024, height: 1024, image_size: 'square_hd' },
  '16:9': { id: '16_9', ratio: '16:9', width: 1024, height: 576, image_size: 'landscape_16_9' },
  '9:16': { id: '9_16', ratio: '9:16', width: 576, height: 1024, image_size: 'portrait_16_9' },
  '4:3': { id: '4_3', ratio: '4:3', width: 1152, height: 864, image_size: 'landscape_4_3' },
  '3:4': { id: '3_4', ratio: '3:4', width: 864, height: 1152, image_size: 'portrait_4_3' },
  '3:2': { id: '3_2', ratio: '3:2', width: 1152, height: 768, image_size: 'landscape_4_3' },
  '2:3': { id: '2_3', ratio: '2:3', width: 768, height: 1152, image_size: 'portrait_4_3' },
};

export const STYLES = {
  none: '',
  photo: 'photorealistic, highly detailed, sharp focus, professional photography, natural lighting',
  cinematic: 'cinematic lighting, film still, dramatic composition, shallow depth of field, 35mm film grain',
  anime: 'anime style, cel-shaded, vibrant colors, clean line art, studio-ghibli inspired',
  oil: 'oil painting, thick brush strokes, rich textures, classical art style, museum quality',
  watercolor: 'watercolor painting, soft flowing edges, paper texture, delicate washes of color',
  render3d: 'ultra-detailed 3D render, octane style, realistic materials and reflections, studio lighting',
  isometric: 'isometric view, clean geometric lines, flat colors, modern game art style',
  minimal: 'minimalist composition, negative space, muted palette, clean lines, editorial look',
  comic: 'comic book style, bold outlines, halftone shading, dynamic pose, pop art colors',
  pixel: 'pixel art, 16-bit retro video game aesthetic, limited palette, crisp pixels',
  neon: 'neon noir, cyberpunk, wet reflective streets, deep shadows, saturated magenta and cyan',
  vintage: 'vintage 70s film photograph, faded colors, subtle grain, analog warmth',
};

export class PicAIError extends Error {
  constructor(message) {
    super(message);
    this.name = 'PicAIError';
  }
}

export class InsufficientCreditsError extends PicAIError {
  constructor(payload = {}) {
    const credits = Number(payload.credits ?? 0);
    const balance = Number(payload.balance ?? 0);
    const dailyRemaining = Number(payload.dailyRemaining ?? 0);
    const dailyLimit = Number(payload.dailyLimit ?? 0);
    const cost = Number(payload.cost ?? 0);
    super(
      `Insufficient credits: need ${cost}, have ${credits} (daily remaining: ${dailyRemaining}/${dailyLimit}).`
    );
    this.name = 'InsufficientCreditsError';
    this.credits = credits;
    this.balance = balance;
    this.dailyRemaining = dailyRemaining;
    this.dailyLimit = dailyLimit;
    this.cost = cost;
  }
}

export class PicAIClient {
  /**
   * @param {object} [options]
   * @param {string} [options.sessionFile] Path to store session cookie
   * @param {string} [options.cookieSid] Explicit picai_sid cookie value
   * @param {number} [options.timeoutMs] Per-request timeout in ms (default 60000)
   */
  constructor({ sessionFile = '.picai_session.json', cookieSid = null, timeoutMs = 60000 } = {}) {
    this.baseUrl = BASE_URL;
    this.sessionFile = path.resolve(sessionFile);
    this.timeoutMs = timeoutMs;
    this.sid = cookieSid || process.env.PICAI_SID || null;
    this._loaded = Boolean(this.sid);
  }

  async _loadSession() {
    if (this._loaded) return;
    this._loaded = true;
    try {
      const raw = await fs.readFile(this.sessionFile, 'utf8');
      const data = JSON.parse(raw);
      if (data && typeof data.picai_sid === 'string' && data.picai_sid) {
        this.sid = data.picai_sid;
      }
    } catch {
      // Session file does not exist or cannot be parsed yet.
    }
  }

  async _saveSession() {
    if (!this.sid) return;
    await fs.writeFile(
      this.sessionFile,
      JSON.stringify({ picai_sid: this.sid }, null, 2) + '\n',
      { encoding: 'utf8', mode: 0o600 }
    );
    try {
      await fs.chmod(this.sessionFile, 0o600);
    } catch {
      // Ignore chmod errors on platforms that do not support POSIX modes.
    }
  }

  _extractCookies(response) {
    const setCookies =
      typeof response.headers.getSetCookie === 'function'
        ? response.headers.getSetCookie()
        : [];
    for (const cookieStr of setCookies) {
      const match = cookieStr.match(/(?:^|;\s*)picai_sid=([^;]+)/);
      if (match && match[1]) {
        this.sid = match[1];
      }
    }
  }

  async _request(endpoint, { method = 'GET', body = undefined, headers = {} } = {}) {
    await this._loadSession();

    const reqHeaders = {
      'User-Agent':
        'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
      Accept: 'application/json, text/plain, */*',
      Origin: this.baseUrl,
      Referer: `${this.baseUrl}/app`,
      ...headers,
    };

    if (this.sid) {
      reqHeaders.Cookie = `picai_sid=${this.sid}`;
    }

    let payload = body;
    if (body !== undefined && typeof body === 'object' && !(body instanceof Uint8Array)) {
      reqHeaders['Content-Type'] = 'application/json';
      payload = JSON.stringify(body);
    }

    const url = endpoint.startsWith('http') ? endpoint : `${this.baseUrl}${endpoint}`;
    const response = await fetch(url, {
      method,
      headers: reqHeaders,
      body: payload,
      signal: AbortSignal.timeout(this.timeoutMs),
    });

    this._extractCookies(response);
    return response;
  }

  async _ensureSession() {
    await this._loadSession();
    if (!this.sid) {
      await this.getMe();
    }
  }

  async getMe() {
    const res = await this._request('/api/me');
    if (!res.ok) {
      throw new PicAIError(`GET /api/me failed with HTTP ${res.status}`);
    }
    const data = await res.json();
    await this._saveSession();
    return data;
  }

  async listModels(tool = 'generate') {
    const res = await this._request('/api/models');
    if (!res.ok) {
      throw new PicAIError(`GET /api/models failed with HTTP ${res.status}`);
    }
    const data = await res.json();
    const models = Array.isArray(data.models) ? data.models : [];
    return tool ? models.filter((m) => m.tool === tool) : models;
  }

  /**
   * Request an email OTP code (works for both sign-up and sign-in on PicAI.com).
   */
  async requestEmailAuth(email) {
    await this._ensureSession();
    const res = await this._request('/api/auth/email/request', {
      method: 'POST',
      body: { email },
    });
    const data = await safeJson(res);
    if (!res.ok) {
      const err = new PicAIError(`Email auth request failed: ${data.error || data.detail || `http_${res.status}`}`);
      err.status = res.status;
      err.code = data.error || data.detail || `http_${res.status}`;
      err.retryAfterS = Number(data.retryAfterS ?? 0) || null;
      if (res.headers.get('retry-after')) err.retryAfterS = err.retryAfterS || Number(res.headers.get('retry-after'));
      throw err;
    }
    await this._saveSession();
    return data;
  }

  /**
   * Verify the email OTP code and persist the authenticated session.
   */
  async verifyEmailAuth(email, code) {
    await this._ensureSession();
    const res = await this._request('/api/auth/email/verify', {
      method: 'POST',
      body: { email, code },
    });
    const data = await safeJson(res);
    if (!res.ok) {
      throw new PicAIError(`Email auth verification failed: ${data.detail || data.error || `http_${res.status}`}`);
    }
    await this._saveSession();
    return this.getMe();
  }

  async logout() {
    try {
      await this._request('/api/logout', { method: 'POST' });
    } catch {
      // Ignore network errors during logout.
    }
    this.sid = null;
    try {
      await fs.unlink(this.sessionFile);
    } catch {
      // Ignore if session file did not exist.
    }
  }

  async enhancePrompt(prompt, tool = 'generate') {
    await this._ensureSession();
    const res = await this._request('/api/prompt/enhance', {
      method: 'POST',
      body: { prompt, tool },
    });
    const data = await safeJson(res);
    if (!res.ok || !data.prompt) {
      throw new PicAIError(`Prompt enhance failed: ${data.error || `http_${res.status}`}`);
    }
    await this._saveSession();
    return String(data.prompt);
  }

  async uploadImage(filePath) {
    await this._ensureSession();
    const buf = await fs.readFile(filePath);
    const ext = path.extname(filePath).toLowerCase();
    const mimeMap = {
      '.png': 'image/png',
      '.jpg': 'image/jpeg',
      '.jpeg': 'image/jpeg',
      '.webp': 'image/webp',
      '.gif': 'image/gif',
    };
    const mime = mimeMap[ext] || 'image/png';
    const dataUrl = `data:${mime};base64,${buf.toString('base64')}`;

    const res = await this._request('/api/fal/upload', {
      method: 'POST',
      body: { dataUrl },
    });
    const data = await safeJson(res);
    if (!res.ok || !data.url) {
      throw new PicAIError(`Image upload failed: ${data.detail || data.error || `http_${res.status}`}`);
    }
    await this._saveSession();
    return String(data.url);
  }

  /**
   * Generate image(s) from text prompt via PicAI.com.
   */
  async generateImage({
    prompt,
    modelId = 'flux-schnell',
    aspectRatio = '1:1',
    style = 'none',
    numImages = 1,
    numInferenceSteps = 28,
    enhance = false,
    outputDir = 'output',
    outputFile = null,
    pollIntervalMs = 2000,
    maxWaitMs = 300000,
    onStatus = null,
  }) {
    if (!ASPECT_RATIOS[aspectRatio]) {
      throw new Error(`Invalid aspectRatio '${aspectRatio}'. Valid: ${Object.keys(ASPECT_RATIOS).join(', ')}`);
    }
    if (!(style in STYLES)) {
      throw new Error(`Invalid style '${style}'. Valid: ${Object.keys(STYLES).join(', ')}`);
    }
    if (numImages < 1 || numImages > 4) {
      throw new Error('numImages must be between 1 and 4.');
    }

    let workingPrompt = String(prompt || '').trim();
    if (!workingPrompt) {
      throw new Error('Prompt cannot be empty.');
    }

    await this._ensureSession();

    if (enhance) {
      onStatus?.('Enhancing prompt...');
      workingPrompt = await this.enhancePrompt(workingPrompt, 'generate');
    }

    const styleSuffix = STYLES[style];
    const finalPrompt = styleSuffix ? `${workingPrompt}, ${styleSuffix}` : workingPrompt;
    const ratioCfg = ASPECT_RATIOS[aspectRatio];

    const payload = {
      modelId,
      input: {
        prompt: finalPrompt,
        image_size: ratioCfg.image_size,
        aspect_ratio: ratioCfg.ratio,
        num_images: numImages,
        width: ratioCfg.width,
        height: ratioCfg.height,
        num_inference_steps: numInferenceSteps,
      },
      libraryMeta: {
        prompt: workingPrompt,
      },
    };

    onStatus?.(`Submitting job to ${modelId}...`);
    const res = await this._request('/api/fal/run', {
      method: 'POST',
      body: payload,
    });
    const data = await safeJson(res);
    await this._saveSession();

    if (res.status === 402) {
      throw new InsufficientCreditsError(data);
    }
    if (!res.ok) {
      throw new PicAIError(`Failed to start generation: ${data.detail || data.error || `http_${res.status}`}`);
    }
    if (typeof data.jobId !== 'string' || !data.jobId) {
      throw new PicAIError(`Unexpected response (missing jobId): ${JSON.stringify(data)}`);
    }

    const jobData = await this._pollJob(data.jobId, { pollIntervalMs, maxWaitMs, onStatus });
    const imageUrls = (jobData.outputs || [])
      .filter((item) => item && item.kind !== 'video' && item.url)
      .map((item) => item.url);

    if (imageUrls.length === 0) {
      throw new PicAIError(`Job succeeded but returned no images: ${JSON.stringify(jobData)}`);
    }

    const savedPaths =
      outputFile !== null || outputDir !== null
        ? await this._downloadImages({
            urls: imageUrls,
            prompt: workingPrompt,
            modelId,
            outputDir,
            outputFile,
            onStatus,
          })
        : [];

    const me = await this.getMe().catch(() => null);
    const creditsObj = me || jobData.credits || {};

    return {
      jobId: data.jobId,
      modelId,
      prompt: finalPrompt,
      imageUrls,
      savedPaths,
      credits: Number(creditsObj.credits ?? 0),
      dailyRemaining: Number(creditsObj.dailyRemaining ?? 0),
      dailyLimit: Number(creditsObj.dailyLimit ?? 0),
      raw: jobData,
    };
  }

  async _pollJob(jobId, { pollIntervalMs, maxWaitMs, onStatus }) {
    const deadline = Date.now() + maxWaitMs;
    let lastStatus = null;

    while (true) {
      if (Date.now() > deadline) {
        throw new PicAIError(`Timed out waiting for job ${jobId} after ${Math.round(maxWaitMs / 1000)}s.`);
      }

      const res = await this._request(`/api/fal/jobs/${encodeURIComponent(jobId)}`);
      if (res.status === 404) throw new PicAIError(`Job not found: ${jobId}`);
      if (res.status === 403) throw new PicAIError(`Access forbidden for job: ${jobId}`);
      if (!res.ok) {
        await sleep(pollIntervalMs);
        continue;
      }

      const data = await safeJson(res);
      if (data.status !== lastStatus) {
        if (data.status === 'pending') onStatus?.('Queued...');
        if (data.status === 'running') onStatus?.('Generating...');
        lastStatus = data.status;
      }

      if (data.status === 'succeeded') return data;
      if (data.status === 'failed') {
        throw new PicAIError(`Generation failed: ${data.error || data.errorCode || 'unknown_error'}`);
      }

      await sleep(pollIntervalMs);
    }
  }

  async _downloadImages({ urls, prompt, modelId, outputDir, outputFile, onStatus }) {
    const saved = [];
    const slug = slugify(prompt).slice(0, 40) || 'image';
    const timestamp = formatTimestamp(new Date());

    for (let i = 0; i < urls.length; i++) {
      const idx = i + 1;
      const url = urls[i];
      onStatus?.(`Downloading image ${idx}/${urls.length}...`);

      const res = await fetch(url, { signal: AbortSignal.timeout(this.timeoutMs) });
      if (!res.ok) {
        throw new PicAIError(`Failed to download image ${idx}: HTTP ${res.status}`);
      }

      const ext = guessExt(url, res.headers.get('content-type') || '');
      const buf = Buffer.from(await res.arrayBuffer());

      let target;
      if (outputFile) {
        const parsed = path.parse(path.resolve(outputFile));
        const finalExt = parsed.ext || ext;
        target =
          urls.length > 1
            ? path.join(parsed.dir, `${parsed.name}_${idx}${finalExt}`)
            : path.join(parsed.dir, `${parsed.name}${finalExt}`);
      } else {
        const dir = path.resolve(outputDir || 'output');
        const suffix = urls.length > 1 ? `_${idx}` : '';
        target = path.join(dir, `${timestamp}_${modelId}_${slug}${suffix}${ext}`);
      }

      await fs.mkdir(path.dirname(target), { recursive: true });
      await fs.writeFile(target, buf);
      saved.push(target);
    }

    return saved;
  }
}

async function safeJson(res) {
  try {
    const data = await res.json();
    return data && typeof data === 'object' ? data : {};
  } catch {
    return {};
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function slugify(text) {
  return String(text)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
}

function formatTimestamp(date) {
  const pad = (n) => String(n).padStart(2, '0');
  return (
    `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}_` +
    `${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`
  );
}

function guessExt(url, contentType) {
  try {
    const ext = path.extname(new URL(url).pathname).toLowerCase();
    if (['.png', '.jpg', '.jpeg', '.webp', '.gif'].includes(ext)) return ext;
  } catch {
    // Fallback to content-type.
  }
  const ctype = contentType.split(';')[0].trim().toLowerCase();
  const map = {
    'image/png': '.png',
    'image/jpeg': '.jpg',
    'image/webp': '.webp',
    'image/gif': '.gif',
  };
  return map[ctype] || '.png';
}
