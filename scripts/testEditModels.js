#!/usr/bin/env node
/**
 * End-to-end test for every image-to-image (tool: "edit") model.
 * Drives the REST API, not the client lib — what the server exposes is what gets tested.
 *
 *   node scripts/testEditModels.js [--base http://127.0.0.1:8787] [--image ./output/x.png]
 */
import fs from 'node:fs/promises';
import path from 'node:path';

const args = process.argv.slice(2);
const argOf = (name, fallback) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : fallback;
};

const BASE = argOf('--base', process.env.API_BASE || 'http://127.0.0.1:8787');
const OUT_DIR = path.resolve(argOf('--out', 'output/edits'));
const PROMPT = argOf('--prompt', 'make it a watercolor painting, soft washes, warm palette');

async function api(method, route, body) {
  const res = await fetch(`${BASE}${route}`, {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(900000),
  });
  const text = await res.text();
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    data = { raw: text.slice(0, 400) };
  }
  if (!res.ok || data.ok === false) throw new Error(`${method} ${route} -> ${res.status} ${data.error || text.slice(0, 200)}`);
  return data;
}

async function pickSourceImage() {
  const explicit = argOf('--image');
  if (explicit) return path.resolve(explicit);
  const files = await fs.readdir(path.resolve('output')).catch(() => []);
  const png = files.filter((f) => /\.(png|jpg|jpeg|webp)$/i.test(f)).sort().pop();
  if (!png) throw new Error('No source image in ./output — pass --image <path>');
  return path.resolve('output', png);
}

async function download(url, fileBase) {
  const res = await fetch(url, { signal: AbortSignal.timeout(120000) });
  if (!res.ok) throw new Error(`download HTTP ${res.status}`);
  const buf = Buffer.from(await res.arrayBuffer());
  const ext = extFrom(url, res.headers.get('content-type') || '', buf);
  const file = `${fileBase}${ext}`;
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, buf);
  const format = sniffFormat(buf);
  if (!format) throw new Error(`downloaded bytes are not a known image (${buf.length}B)`);
  return { file, bytes: buf.length, format, ext };
}

/** Magic-byte sniff: authoritative, ignore what the URL/header claims. */
function sniffFormat(buf) {
  if (buf.subarray(0, 8).toString('hex') === '89504e470d0a1a0a') return 'png';
  if (buf.subarray(0, 3).toString('hex') === 'ffd8ff') return 'jpeg';
  if (buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP') return 'webp';
  if (buf.subarray(0, 4).toString('ascii') === 'GIF8') return 'gif';
  if (buf.subarray(0, 4).toString('ascii') === 'fLaC') return 'flac';
  if (buf.subarray(4, 8).toString('ascii') === 'ftyp') return 'mp4';
  return null;
}

function extFrom(url, contentType, buf) {
  const sniffed = sniffFormat(buf);
  if (sniffed) return `.${sniffed}`;
  try {
    const e = path.extname(new URL(url).pathname).toLowerCase();
    if (e) return e;
  } catch {
    /* ignore */
  }
  const ct = contentType.split(';')[0].trim().toLowerCase();
  return { 'image/png': '.png', 'image/jpeg': '.jpg', 'image/webp': '.webp', 'image/gif': '.gif' }[ct] || '.bin';
}

const main = async () => {
  const source = await pickSourceImage();
  const stat = await fs.stat(source);
  console.log(`source image : ${source} (${stat.size} bytes)`);
  console.log(`api base     : ${BASE}`);

  const { models } = await api('GET', '/api/models?tool=edit');
  console.log(`edit models  : ${models.length}\n`);

  const results = [];
  for (const model of models) {
    const started = Date.now();
    const row = { id: model.id, name: model.name, cost: model.cost, status: 'FAIL', details: '' };
    try {
      const res = await api('POST', '/api/edit', {
        model: model.id,
        prompt: PROMPT,
        path: source,
        strength: model.id === 'flux-lora-canny' ? 0.85 : undefined,
      });
      const urls = res.imageUrls || [];
      if (urls.length === 0) throw new Error('no image outputs');
      const saved = [];
      for (let i = 0; i < urls.length; i++) {
        const base = path.join(OUT_DIR, `${model.id}_${Date.now()}_${i + 1}`);
        const dl = await download(urls[i], base);
        saved.push(dl);
      }
      row.status = 'OK';
      row.details = `job ${res.jobId} · acct ${res.account} · ${res.cost}cr · ${saved.map((s) => `${s.format} ${s.bytes}B`).join(',')}`;
      row.saved = saved.map((s) => s.file);
      row.accountPurged = res.accountPurged;
      row.poolCreditsAfter = res.credits;
    } catch (err) {
      row.details = err.message;
    }
    row.ms = Date.now() - started;
    results.push(row);
    console.log(`${row.status.padEnd(4)} ${row.id.padEnd(20)} ${String(row.cost).padStart(3)}cr ${String(row.ms).padStart(6)}ms  ${row.details}`);
  }

  const ok = results.filter((r) => r.status === 'OK');
  console.log(`\n${ok.length}/${results.length} edit models passed`);
  await fs.mkdir(OUT_DIR, { recursive: true });
  await fs.writeFile(path.join(OUT_DIR, 'report.json'), JSON.stringify({ at: new Date().toISOString(), source, results }, null, 2));
  console.log(`report: ${path.join(OUT_DIR, 'report.json')}`);
  process.exitCode = ok.length === results.length ? 0 : 1;
};

main().catch((err) => {
  console.error('fatal:', err.message);
  process.exitCode = 1;
});