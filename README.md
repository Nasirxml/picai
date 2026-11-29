# PicAI Image Generator (Node.js)

Toolkit Node.js (ESM, zero dependency — pakai `fetch` bawaan Node 20+) untuk [https://picai.com/](https://picai.com/): REST API dengan pool akun otomatis, CLI, dan modul.

Tiga lapis:
- **REST API** (`src/server.js`) — mode utama: rotasi akun, auto-register via email sementara, auto-purge akun habis.
- **Auto-register** (`src/autoRegister.js`) — daftar akun headless lewat Tempmailo.
- **CLI** (`src/cli.js`) — generate manual tanpa server.

## Persyaratan

- Node.js v22+
- Tidak perlu `npm install` (0 dependency eksternal)

## REST API (mode utama)

Server HTTP tanpa dependency, dengan rotasi akun otomatis + auto-register + auto-purge akun yang kreditnya habis.

```bash
node src/server.js
# atau
npm run serve
```

Env:
- `PORT` (default `8787`), `HOST` (default `127.0.0.1`)
- `API_KEY` — kalau diisi, semua request wajib header `X-Api-Key` (atau `Authorization: Bearer <key>`). Kosong = terbuka.
- `ACCOUNTS_DIR` (default `./accounts`)
- `INITIAL_ACCOUNTS` (default `50`) — saat start, pool diisi sampai jumlah ini (jalan di background, tidak memblok `listen`)
- `REGISTER_PAUSE_MS` (default `6000`) — jeda antar registrasi
- `FILL_MAX_MINUTES` (default `240`) — batas waktu pengisian pool
- `AUTO_REGISTER=0` — matikan pembuatan akun on-demand
- `DELETE_WHEN_EXHAUSTED=0` — jangan purge akun yang sudah habis
- `MAX_ACCOUNTS` (default `200`)
- `TEMPMAIL_BASE` (default `https://email.gue.lol`)

Server listen dulu, pengisian pool jalan di belakang. Progres bisa dipantau di `GET /api/status` → `pool.fill`:

```json
"fill": { "running": true, "target": 50, "created": 7, "failed": 2, "current": 14,
          "lastError": "rate_limited", "aborted": null, "done": false }
```

### Endpoint

| Method | Path | Fungsi |
|---|---|---|
| GET | `/health` | liveness |
| GET | `/api/status` | ringkasan pool + daftar tool + config |
| GET | `/api/tools` | semua tool beserta jumlah & rentang biaya model |
| GET | `/api/models?tool=edit` | daftar model (filter per tool) |
| GET | `/api/accounts` | isi pool + status per akun |
| POST | `/api/accounts` | body `{ "count": 2, "domain": "nbteam.dev" }` — bikin akun baru |
| DELETE | `/api/accounts/:id` | purge akun (server-side delete + hapus dari pool) |
| POST | `/api/accounts/refresh` | refresh saldo semua akun dari server |
| GET | `/api/credits` | total kredit & sisa harian seluruh pool |
| POST | `/api/generate` | text→image |
| POST | `/api/edit` | image→image (5 model `edit`) |
| POST | `/api/run` | generik untuk tool apa pun (`remove-bg`, `upscale`, `video`, dll) |
| POST | `/api/upload` | upload gambar → URL PicAI |
| POST | `/api/pool/fill` | isi pool sampai N akun (non-blocking), body `{ "count": 50, "pauseMs": 6000 }` |
| POST | `/api/pool/purge-exhausted` | sapu bersih akun yang sudah habis |
| GET | `/api/jobs/:id` | cek status job fal |

### Text → Image

```bash
curl -s http://127.0.0.1:8787/api/generate \
  -H 'Content-Type: application/json' \
  -d '{"prompt":"neon rat in the walls","model":"flux-schnell","ratio":"1:1","numImages":1}'
```

### Image → Image (semua model `edit`)

Model image-to-image yang tersedia: `gpt-image-2-edit` (3cr), `seedream-v4-edit` (6cr), `nano-banana-edit` (8cr), `flux-kontext-pro` (8cr), `flux-lora-canny` (14cr).

```bash
curl -s http://127.0.0.1:8787/api/edit \
  -H 'Content-Type: application/json' \
  -d '{"model":"gpt-image-2-edit","prompt":"make it watercolor","path":"./output/cat.png"}'
```

Field gambar yang diterima (`salah satu`):
- `imageUrl` / `url` — URL http(s) yang sudah di-host
- `dataUrl` — `data:image/png;base64,...`
- `base64` — base64 mentah
- `path` — file lokal (relatif ke project root)

Selain itu: `prompt` (wajib), `strength` (hanya dipakai `flux-lora-canny`, default `0.85`), `ratio`, `numImages`, `maxAttempts`, `accountId` (pin ke akun tertentu, untuk tes/drain).
Model dengan `image_urls[]` (`gpt-image-2-edit`, `nano-banana-edit`, `seedream-v4-edit`) otomatis dikirim sebagai array; sisanya `image_url`.

### Tool gambar lain (`/api/run`)

`/api/run` menerima model apa pun dari katalog; payload dibangun otomatis sesuai `tool`-nya.

```bash
# hapus background
curl -s http://127.0.0.1:8787/api/run -H 'Content-Type: application/json' \
  -d '{"model":"bria-rmbg","path":"./output/cat.png"}'

# upscale 2x
curl -s http://127.0.0.1:8787/api/run -H 'Content-Type: application/json' \
  -d '{"model":"topaz-upscale","path":"./output/cat.png","input":{"upscale_factor":2,"scale":2}}'

# upscale 4x
curl -s http://127.0.0.1:8787/api/run -H 'Content-Type: application/json' \
  -d '{"model":"recraft-crisp","path":"./output/cat.png"}'
```

Argumen yang sama seperti `/api/edit`: `imageUrl` | `url` | `dataUrl` | `base64` | `path`, plus `prompt`, `ratio`, `numImages`, `accountId`, `input` (merge ke payload untuk parameter khusus seperti `upscale_factor`/`scale`).

### Rotasi akun & purge

- Setiap job memilih akun dengan `credits >= cost`, prioritas sisa harian terbesar lalu yang paling lama tak dipakai.
- **`dailyRemaining` bukan gate.** Diuji langsung: job 8 kredit jalan di akun dengan `dailyRemaining: 2` → `HTTP 200`, `dailyRemaining` dijepit ke `0`. Yang menentukan cuma saldo `credits`.
- Kalau tidak ada akun yang cukup → akun baru didaftarkan otomatis (maks 3 percobaan per request).
- Registrasi kena cooldown: server balas `429 {"error":"rate_limited","retryAfterS":1638}` dan angka itu dipakai apa adanya (`sleep retryAfterS+5`), bukan backoff tebakan.
- `402 Insufficient Credits` di tengah job → akun di-settle, job diulang di akun lain.
- Setelah job: saldo di-refresh. Kalau `credits <= 0` → akun di-purge (server-side `POST /api/me/delete`) lalu dihapus dari pool.
- Akun `401/403` ditandai `failed`, tidak dipakai lagi.
- Akun baru = **20 kredit**, jadi satu akun cukup untuk ~1 model mahal (14cr) atau beberapa model murah.

### Tes model & verifikasi

Dua script, keduanya narik lewat REST API (bukan langsung ke lib) supaya yang dites adalah jalur yang benar-benar dipakai:

```bash
npm run test:edit     # semua model tool=edit
npm run test:tools    # remove-bg + upscale
```

```bash
node scripts/testEditModels.js --base http://127.0.0.1:8787 --prompt "make it watercolor"
node scripts/testTools.js --tool remove-bg --tool upscale
node scripts/testTools.js --tool face-swap --tool expand --image ./output/x.png
node scripts/testTools.js --tool upscale --model seedvr --account jaur21pa9z
```

Opsi `testTools.js`:
- `--tool <id>` (boleh diulang) — tool apa pun dari katalog; default `remove-bg`, `upscale`
- `--model <id>` (boleh diulang) — batasi ke model tertentu
- `--skip-model <id>` — lewati model tertentu
- `--image <path>` — gambar sumber (default: gambar terbaru di `./output`)
- `--prompt <text>` — prompt yang dipakai
- `--account <id/email>` — pin job ke satu akun
- `--out <dir>` — folder output (default `output/tools`, edit pakai `output/edits`)

**Standar verifikasi (bukan cuma status 200):**

1. Output wajib ≥1 file, diunduh dan disimpan.
2. Format ditentukan dari **magic byte**, bukan dari URL/ekstensi yang diklaim server (PNG `89504e47`, JPEG `ffd8ff`, WebP `RIFF…WEBP`, MP4 `ftyp`). Byte yang bukan media dikenal = FAIL.
3. Ekstensi file mengikuti hasil sniff (model tertentu balikin JPEG walau URL-nya `.png`).
4. Untuk `remove-bg`, dicek colour type PNG = RGBA (transparansi benar-benar ada).
5. Gambar hasil dibandingkan md5-nya dengan sumber — sama berarti echo, bukan edit.

Ringkasan disimpan ke `report.json` di folder output.

### Status tes (hasil nyata, bukan asumsi)

**Image-to-image — 5/5 lolos** (`output/edits/`)

| Model | Cost | Format | Dimensi |
|---|---|---|---|
| `gpt-image-2-edit` | 3cr | PNG | 1024×1024 |
| `seedream-v4-edit` | 6cr | JPEG | 2048×2048 |
| `flux-kontext-pro` | 8cr | JPEG | 1024×1024 |
| `nano-banana-edit` | 8cr | PNG | 1024×1024 |
| `flux-lora-canny` | 14cr | PNG | 1024×1024 |

**remove-bg — 2/3** (`output/tools/`)

| Model | Cost | Hasil | Catatan |
|---|---|---|---|
| `rembg` | 2cr | PNG 1024×1024 RGBA | lolos |
| `bria-rmbg` | 4cr | PNG 1024×1024 RGBA | lolos |
| `rembg-enhance` | 3cr | — | **RUSAK DI HULU** |

**upscale — 3/3**

| Model | Cost | Hasil | Skala |
|---|---|---|---|
| `seedvr` | 2cr | JPEG 2048×2048 | 2× |
| `recraft-crisp` | 4cr | WebP 4096×4096 | 4× |
| `topaz-upscale` | 12cr | JPEG 2048×2048 + EXIF Topaz | 2× |

### Model yang rusak di hulu (bukan bug tool ini)

`rembg-enhance` — error konsisten, reproducible:

```
POST /api/run {"model":"rembg-enhance"}
→ Job failed: Application "smoretalk-ai" not found
```

Katalog PicAI sendiri yang menunjuk endpoint tidak valid:

```
rembg          endpoint=fal-ai/imageutils/rembg            (sehat)
bria-rmbg      endpoint=fal-ai/bria/background/remove      (sehat)
rembg-enhance  endpoint=fal-ai/smoretalk-ai/rembg-enhance   (app tidak ada di fal)
```

Rotasi akun tidak menolong — ini rusak di sisi layanan. Job gagal seperti ini juga **tidak memotong kredit** (terverifikasi: total potongan cocok persis dengan jumlah biaya model yang sukses).

Tool yang belum dites: `face-swap`, `portrait`, `photoshoot`, `expand`, `restoration`, `image-to-3d`, `video`, `animate`. Semuanya bisa dites lewat `testTools.js` tanpa ubah kode.

## Cara Pakai (CLI)

### 1. Generate gambar langsung
Default memakai model `flux-schnell` (1 kredit/gambar):

```bash
node src/cli.js "a cyberpunk cat in Jakarta neon rain"
```

Atau via npm script:

```bash
npm run generate -- "a cyberpunk cat in Jakarta neon rain"
```

### 2. Pilih model, rasio, style, enhance prompt, & file output

```bash
node src/cli.js "minimalist coffee shop logo" \
  --model gpt-image-2 \
  --ratio 1:1 \
  --style minimal \
  --enhance \
  --out ./logo.png
```

Opsi tersedia:
- `-m, --model`: `flux-schnell`, `gpt-image-2`, `seedream-v4`, `nano-banana`, `flux-pro`, `recraft-v3`, `ideogram-v2`
- `-r, --ratio`: `1:1`, `16:9`, `9:16`, `4:3`, `3:4`, `3:2`, `2:3`
- `-s, --style`: `none`, `photo`, `cinematic`, `anime`, `oil`, `watercolor`, `render3d`, `isometric`, `minimal`, `comic`, `pixel`, `neon`, `vintage`
- `-n, --num`: jumlah gambar (`1` sampai `4`)
- `--enhance`: optimalkan prompt otomatis via PicAI
- `-o, --out`: path file tujuan (mis. `hasil.png`) atau folder output (default `./output`)
- `--no-download`: hanya tampilkan URL hasil tanpa download lokal

### 3. Cek daftar model & sisa kredit

```bash
node src/cli.js --list-models
node src/cli.js --credits
```

### 4. Sign up / Login dengan Email OTP

PicAI memakai alur OTP email terpadu untuk daftar maupun login. Jalankan perintah berikut lalu masukkan kode OTP yang masuk ke inbox email kamu:

```bash
node src/cli.js --signup emailkamu@example.com
```

Atau gunakan cookie `picai_sid` langsung via environment variable:

```bash
PICAI_SID="nilai_cookie_kamu" node src/cli.js "neon cyberpunk city" --model flux-pro
```

Logout & hapus sesi lokal:

```bash
node src/cli.js --logout
```

### 5. Auto-Register (email sementara, tanpa input OTP manual)

Bikin akun PicAI otomatis: mailbox dibuat di Tempmailo (`email.gue.lol`), OTP diambil langsung dari inbox, lalu sesi disimpan.

```bash
# 1 akun
node src/cli.js --auto-register

# batch
node src/autoRegister.js --count 5 --domain nbteam.dev --out ./accounts
```

Opsi:
- `--count <n>`: jumlah akun (default 1)
- `--temp-domain <d>`: `nbteam.dev`, `dracinku.app`, `dracinku.my.id`, `pastego.my.id`, `dramastream.site` (default random)
- `--temp-base <url>`: base Tempmailo edge (default `https://email.gue.lol`, bisa override via env `TEMPMAIL_BASE`)
- `--accounts-dir <d>`: folder session (default `./accounts`)
- `--pause <ms>`: jeda antar akun di batch (default 4000)
- `--pickup-timeout <s>`: timeout tunggu OTP (default 180)
- `--poll <ms>`: interval polling inbox (default 3000)

Hasil:
- `accounts/<username>.session.json` → `{ "picai_sid": "..." }`
- `accounts/accounts.jsonl` → log `email, sid, credits, dailyRemaining, createdAt`

Pakai session hasil register:

```bash
node src/cli.js --credits --session-file ./accounts/ratq3ztf88p4.session.json
node src/cli.js "neon cat" --session-file ./accounts/ratq3ztf88p4.session.json
```

As module:

```js
import { autoRegister, autoRegisterBatch } from './src/autoRegister.js';

const acc = await autoRegister({ domain: 'nbteam.dev' });
console.log(acc.email, acc.me.credits, acc.sid);
```

Catatan operasional:
- `gue.lol` hanya frontend. Domain email valid: lihat `MAIL_DOMAINS` di `src/tempMail.js`.
- Akun baru biasanya dapat 20 kredit total, kuota harian 5.
- Tiap akun = session file sendiri → bisa rotasi kalau kredit habis.

## Cara Pakai sebagai Module (ESM)

```js
import { PicAIClient } from './src/picaiClient.js';

const client = new PicAIClient();
const result = await client.generateImage({
  prompt: 'a serene Japanese temple at sunset',
  modelId: 'flux-schnell',
  aspectRatio: '16:9',
  style: 'cinematic',
  outputDir: 'output',
});

console.log('URLs:', result.imageUrls);
console.log('Saved:', result.savedPaths);
console.log('Remaining credits:', result.credits);
```

Pakai pool + runner langsung (tanpa HTTP):

```js
import { AccountPool } from './src/pool.js';
import { ModelCatalog, buildInput, runJob } from './src/runner.js';
import { ASPECT_RATIOS } from './src/picaiClient.js';

const pool = await new AccountPool({ dir: './accounts' }).init();
const catalog = new ModelCatalog();

const result = await runJob({
  pool,
  catalog,
  modelId: 'bria-rmbg',
  input: buildInput({ tool: 'remove-bg', modelId: 'bria-rmbg', imageUrl: 'https://cdn.picai.com/…png' }),
  tool: 'remove-bg',
  onProgress: (m) => console.log(m),
});

console.log(result.imageUrls, 'acct:', result.account, 'purged:', result.accountPurged);
```

## Struktur Project

```
src/
  server.js         REST API (node:http, zero dep)
  pool.js           AccountPool: pick/acquire/settle/purge + pool.json
  runner.js         ModelCatalog + buildInput per tool + runJob (rotasi & retry 402)
  picaiClient.js    client PicAI (auth OTP, upload, generate, poll job)
  autoRegister.js   registrasi headless (mailbox → OTP → session)
  tempMail.js       client Tempmailo + parser OTP + daftar domain mail
  cli.js            CLI
scripts/
  testEditModels.js tes semua model tool=edit
  testTools.js      tes tool apa pun (remove-bg, upscale, dst)
accounts/           pool.json + session per akun (gitignored)
output/             hasil generate, edits/, tools/ (gitignored)
```

## npm Scripts

| Script | Fungsi |
|---|---|
| `npm run serve` / `npm run api` | jalankan REST API |
| `npm run register` | auto-register 1 akun via CLI |
| `npm run register:batch` | batch 5 akun |
| `npm run generate -- "<prompt>"` | generate via CLI |
| `npm run models` / `npm run credits` | daftar model / sisa kredit |
| `npm run test:edit` | tes semua model image-to-image |
| `npm run test:tools` | tes remove-bg + upscale |

## Batasan yang Sudah Diverifikasi

- Akun baru = **20 kredit**, `dailyLimit: 5` — tapi `dailyRemaining` bukan gate, jadi model 14cr tetap jalan selama saldo cukup.
- **Registrasi di-rate-limit global per IP**, bukan per domain: `429 {"error":"rate_limited","retryAfterS":1638}` pada semua domain mail sekaligus, cooldown ±27 menit. Kode membaca `retryAfterS` dan menunggu persis selama itu (cap 30 menit).
- Praktisnya satu jendela cooldown menghasilkan belasan akun; mengisi 50 akun butuh beberapa jam dan itu memang perilaku server, bukan bug tool. `ensureSize()` jalan di background dengan `INITIAL_ACCOUNTS=50`.
- Model bisa rusak di hulu (contoh `rembg-enhance`) — jangan diasumsikan bug lokal, cek `endpoint` di katalog dulu.
- Job gagal tidak memotong kredit.

---

## 📄 Lisensi

Distributed under the **MIT License**.  
Developed with ❤️ by [Nasirxml](https://github.com/Nasirxml).
