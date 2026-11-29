#!/usr/bin/env node
/**
 * End-to-end test for any PicAI tool via the REST API.
 *
 *   node scripts/testTools.js --tool remove-bg --tool upscale
 *   node scripts/testTools.js --tool upscale --image ./output/x.png --prompt "..."
 *
 * Downloads every output, sniffs the real format from magic bytes, and writes a
 * report. A tool passes only if it returned at least one valid image/video file.
 */
import fs from 'node:fs/promises';
import path from 'node:path';

const args = process.argv.slice(2);
const argOf = (name, fallback) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : fallback;
};
const argAll = (name) => {
  const out = [];
  args.forEach((a, i) => {
    if (a === name && args[i + 1]) out.push(args[i + 1]);
  });
  return out;
};

const BASE = argOf('--base', process.env.API_BASE || 'http://127.0.0.1:8787');
const OUT_DIR = path.resolve(argOf('--out', 'output/tools'));
const PROMPT = argOf('--prompt', 'restore natural detail, clean edges, professional look');
const TOOLS = argAll('--tool').length ? argAll('--tool') : ['remove-bg', 'upscale'];
const SKIP = argAll('--skip-model');
const ONLY = argAll('--model');
const REQUEST_TIMEOUT = Number(argOf('--timeout', '900')) * 1000;

async function api(method, route, body) {
  const res = await fetch(`${BASE}${route}`, {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(REQUEST_TIMEOUT),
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

function sniffFormat(buf) {
  if (buf.subarray(0, 8).toString('hex') === '89504e470d0a1a0a') return { ext: 'png', kind: 'image' };
  if (buf.subarray(0, 3).toString('hex') === 'ffd8ff') return { ext: 'jpg', kind: 'image' };
  if (buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP') return { ext: 'webp', kind: 'image' };
  if (buf.subarray(0, 4).toString('ascii') === 'GIF8') return { ext: 'gif', kind: 'image' };
  if (buf.subarray(4, 8).toString('ascii') === 'ftyp') return { ext: 'mp4', kind: 'video' };
  if (buf.subarray(0, 4).toString('ascii') === 'fLaC') return { ext: 'flac', kind: 'audio' };
  return null;
}

function alphaRatio(buf) {
  // PNG colour type 6 (RGBA) or 4 (grey+alpha) means the file carries transparency.
  if (buf.subarray(0, 8).toString('hex') !== '89504e470d0a1a0a') return null;
  const colorType = buf[25];
  return colorType === 6 || colorType === 4;
}

async function download(url, fileBase) {
  const res = await fetch(url, { signal: AbortSignal.timeout(180000) });
  if (!res.ok) throw new Error(`download HTTP ${res.status}`);
  const buf = Buffer.from(await res.arrayBuffer());
  const sniff = sniffFormat(buf);
  if (!sniff) throw new Error(`not a known media file (${buf.length}B)`);
  const file = `${fileBase}.${sniff.ext}`;
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, buf);
  return { file, bytes: buf.length, format: sniff.ext, kind: sniff.kind, hasAlpha: alphaRatio(buf) };
}

async function pickSourceImage() {
  const explicit = argOf('--image');
  if (explicit) return path.resolve(explicit);
  const files = await fs.readdir(path.resolve('output')).catch(() => []);
  const img = files.filter((f) => /\.(png|jpe?g|webp)$/i.test(f)).sort().pop();
  if (!img) throw new Error('No source image in ./output — pass --image <path>');
  return path.resolve('output', img);
}

const main = async () => {
  const source = await pickSourceImage();
  const stat = await fs.stat(source);
  console.log(`source   : ${source} (${stat.size}B)`);
  console.log(`api      : ${BASE}`);
  console.log(`tools    : ${TOOLS.join(', ')}\n`);

  const all = [];
  for (const tool of TOOLS) {
    const { models } = await api('GET', `/api/models?tool=${encodeURIComponent(tool)}`);
    let list = models;
    if (ONLY.length) list = list.filter((m) => ONLY.includes(m.id));
    if (SKIP.length) list = list.filter((m) => !SKIP.includes(m.id));
    console.log(`--- ${tool} (${list.length} models)`);

    for (const model of list) {
      const started = Date.now();
      const row = { tool, id: model.id, name: model.name, cost: model.cost, status: 'FAIL', details: '' };
      try {
        const body = { model: model.id, prompt: PROMPT, path: source, accountId: argOf('--account') };
        if (model.id === 'topaz-upscale') body.input = { upscale_factor: 2, scale: 2 };
        if (model.id === 'seedvr') body.input = { upscale_factor: 2, scale: 2 };
        const res = await api('POST', '/api/run', body);
        const urls = [...(res.imageUrls || []), ...(res.videoUrls || [])];
        if (urls.length === 0) throw new Error('no outputs');
        const saved = [];
        for (let i = 0; i < urls.length; i++) {
          saved.push(await download(urls[i], path.join(OUT_DIR, `${model.id}_${Date.now()}_${i + 1}`)));
        }
        row.status = 'OK';
        row.saved = saved.map((s) => s.file);
        row.hasAlpha = saved.some((s) => s.hasAlpha === true);
        row.details =
          `job ${res.jobId} · ${res.account} · ${res.cost}cr · ` +
          saved.map((s) => `${s.format} ${s.bytes}B${s.hasAlpha === true ? ' (alpha)' : ''}`).join(', ');
      } catch (err) {
        row.details = err.message;
      }
      row.ms = Date.now() - started;
      all.push(row);
      console.log(`${row.status.padEnd(4)} ${row.id.padEnd(18)} ${String(row.cost).padStart(3)}cr ${String(row.ms).padStart(6)}ms  ${row.details}`);
    }
    console.log('');
  }

  const ok = all.filter((r) => r.status === 'OK');
  console.log(`${ok.length}/${all.length} models passed`);
  await fs.mkdir(OUT_DIR, { recursive: true });
  const reportPath = path.join(OUT_DIR, 'report.json');
  await fs.writeFile(reportPath, JSON.stringify({ at: new Date().toISOString(), source, results: all }, null, 2));
  console.log(`report   : ${reportPath}`);
  process.exitCode = ok.length === all.length ? 0 : 1;
};

main().catch((err) => {
  console.error('fatal:', err.message);
  process.exitCode = 1;
});