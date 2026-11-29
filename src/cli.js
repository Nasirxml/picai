#!/usr/bin/env node
import fs from 'node:fs/promises';
import path from 'node:path';
import readline from 'node:readline/promises';
import { stdin as input, stdout as output } from 'node:process';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import {
  ASPECT_RATIOS,
  STYLES,
  InsufficientCreditsError,
  PicAIClient,
  PicAIError,
} from './picaiClient.js';
import { autoRegister, autoRegisterBatch } from './autoRegister.js';
import { DEFAULT_TEMPMAIL_BASE, MAIL_DOMAINS } from './tempMail.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, '..');

function printHelp() {
  console.log(`Usage:
  node src/cli.js "<prompt>" [options]
  node src/cli.js --list-models
  node src/cli.js --credits
  node src/cli.js --signup <email>
  node src/cli.js --login <email>
  node src/cli.js --auto-register [--count n]
  node src/cli.js --logout

Options:
  -m, --model <id>        Model ID (default: flux-schnell)
  -r, --ratio <ratio>     Aspect ratio: ${Object.keys(ASPECT_RATIOS).join(', ')} (default: 1:1)
  -s, --style <style>     Style preset: ${Object.keys(STYLES).join(', ')} (default: none)
  -n, --num <1-4>         Number of images to generate (default: 1)
      --enhance           Enhance prompt via PicAI before generating
  -o, --out <path>        Output file path (e.g. cat.png) or folder (default: ./output)
      --no-download       Only print image URL(s) without saving locally
      --session-file <f>  Path to session cookie JSON (default: .picai_session.json)
      --cookie <sid>      Optional picai_sid cookie (or set PICAI_SID env var)
      --list-models       List available image generation models & costs
      --credits           Check remaining account/session credits
      --signup <email>    Sign up / verify account using your email OTP
      --login <email>     Alias for --signup (PicAI uses unified email OTP auth)
      --auto-register     Buat akun otomatis via email sementara (tanpa OTP manual)
      --count <n>         Jumlah akun untuk --auto-register (default: 1)
      --temp-domain <d>   Domain email sementara (default: random). Pilihan: ${MAIL_DOMAINS.join(', ')}
      --temp-base <url>   Base URL Tempmailo edge (default: ${DEFAULT_TEMPMAIL_BASE})
      --accounts-dir <d>  Folder simpan session akun hasil auto-register (default: ./accounts)
      --logout            Log out and clear saved session
  -h, --help              Show this help message

Examples:
  node src/cli.js "a cyberpunk cat in Jakarta neon rain"
  node src/cli.js "minimalist coffee shop logo" -m gpt-image-2 -r 1:1 -s minimal --enhance -o logo.png
  node src/cli.js --signup you@example.com
`);
}

async function cmdListModels(client) {
  const models = await client.listModels('generate');
  if (models.length === 0) {
    console.log('No image generation models returned.');
    return 1;
  }

  models.sort((a, b) => (a.cost ?? 999) - (b.cost ?? 999) || String(a.id).localeCompare(String(b.id)));
  console.log(
    `${'MODEL ID'.padEnd(16)} ${'COST'.padEnd(7)} ${'SPEED'.padEnd(8)} ${'NAME'.padEnd(20)} DESCRIPTION`
  );
  console.log('-'.repeat(92));
  for (const m of models) {
    console.log(
      `${String(m.id || '').padEnd(16)} ` +
        `${`${m.cost ?? '?'} cr`.padEnd(7)} ` +
        `${String(m.speed || '-').padEnd(8)} ` +
        `${String(m.name || '').padEnd(20)} ` +
        `${m.description || ''}`
    );
  }
  return 0;
}

async function cmdCredits(client) {
  const me = await client.getMe();
  const user = me.user;
  if (user) {
    console.log(`Account : ${user.email || user.name || user.id}`);
  } else {
    console.log('Account : Guest (anonymous session)');
  }
  console.log(`Credits : ${me.credits ?? 0} total`);
  console.log(`Daily   : ${me.dailyRemaining ?? 0}/${me.dailyLimit ?? 0} remaining`);
  console.log(`Balance : ${me.balance ?? 0}`);
  return 0;
}

async function cmdEmailAuth(client, email) {
  console.log(`Sending verification code to ${email}...`);
  await client.requestEmailAuth(email);

  const rl = readline.createInterface({ input, output });
  let code = '';
  try {
    code = (await rl.question('Enter OTP code from your email: ')).trim();
  } finally {
    rl.close();
  }

  if (!code) {
    console.error('Aborted: empty verification code.');
    return 1;
  }

  const me = await client.verifyEmailAuth(email, code);
  console.log(`Authenticated! Account: ${me.user?.email || email}`);
  console.log(`Credits : ${me.credits ?? 0} total (daily ${me.dailyRemaining ?? 0}/${me.dailyLimit ?? 0})`);
  return 0;
}

async function cmdAutoRegister(values) {
  const count = Number.parseInt(values.count, 10);
  if (!Number.isInteger(count) || count < 1) {
    console.error('Error: --count must be an integer >= 1.');
    return 1;
  }
  const outDir = path.resolve(values['accounts-dir']);

  if (count === 1) {
    const res = await autoRegister({
      domain: values['temp-domain'] || null,
      tempBase: values['temp-base'],
      sessionFile: path.join(outDir, '.pending.session.json'),
      onStatus: (m) => console.log(`[auto-register] ${m}`),
    });
    const finalSession = path.join(outDir, `${res.email.split('@')[0]}.session.json`);
    await fs.mkdir(outDir, { recursive: true });
    if (res.sessionFile) await fs.rename(res.sessionFile, finalSession).catch(() => {});
    console.log('');
    console.log('OK');
    console.log(`Email   : ${res.email}`);
    console.log(`Credits : ${res.me?.credits ?? '?'} (daily ${res.me?.dailyRemaining ?? '?'}/${res.me?.dailyLimit ?? '?'})`);
    console.log(`Session : ${finalSession}`);
    return 0;
  }

  const { results, logFile } = await autoRegisterBatch({
    count,
    domain: values['temp-domain'] || null,
    tempBase: values['temp-base'],
    outDir,
    onStatus: (m) => console.log(`[auto-register] ${m}`),
  });
  const ok = results.filter((r) => !r.error);
  console.log('');
  console.log(`Done: ${ok.length}/${results.length} accounts created.`);
  for (const r of results) {
    if (r.error) console.log(`  FAIL ${r.email} — ${r.error}`);
    else console.log(`  OK   ${r.email}  credits=${r.credits ?? '?'}`);
  }
  console.log(`Log: ${logFile}`);
  return ok.length === results.length ? 0 : 1;
}

async function main() {
  let parsed;
  try {
    parsed = parseArgs({
      allowPositionals: true,
      options: {
        model: { type: 'string', short: 'm', default: 'flux-schnell' },
        ratio: { type: 'string', short: 'r', default: '1:1' },
        style: { type: 'string', short: 's', default: 'none' },
        num: { type: 'string', short: 'n', default: '1' },
        enhance: { type: 'boolean', default: false },
        out: { type: 'string', short: 'o' },
        'no-download': { type: 'boolean', default: false },
        'session-file': { type: 'string', default: path.join(PROJECT_ROOT, '.picai_session.json') },
        cookie: { type: 'string' },
        'list-models': { type: 'boolean', default: false },
        credits: { type: 'boolean', default: false },
        signup: { type: 'string' },
        login: { type: 'string' },
        'auto-register': { type: 'boolean', default: false },
        count: { type: 'string', default: '1' },
        'temp-domain': { type: 'string' },
        'temp-base': { type: 'string', default: DEFAULT_TEMPMAIL_BASE },
        'accounts-dir': { type: 'string', default: path.join(PROJECT_ROOT, 'accounts') },
        logout: { type: 'boolean', default: false },
        help: { type: 'boolean', short: 'h', default: false },
      },
    });
  } catch (err) {
    console.error(`Argument error: ${err.message}`);
    return 1;
  }

  const { values, positionals } = parsed;
  if (values.help) {
    printHelp();
    return 0;
  }

  const client = new PicAIClient({
    sessionFile: values['session-file'],
    cookieSid: values.cookie || null,
  });

  try {
    if (values.logout) {
      await client.logout();
      console.log('Logged out and removed saved session.');
      return 0;
    }

    const authEmail = values.signup || values.login;
    if (authEmail) {
      return await cmdEmailAuth(client, authEmail);
    }

    if (values['auto-register']) {
      return await cmdAutoRegister(values);
    }

    if (values['list-models']) {
      return await cmdListModels(client);
    }

    if (values.credits) {
      return await cmdCredits(client);
    }

    const prompt = positionals.join(' ').trim();
    if (!prompt) {
      printHelp();
      return 1;
    }

    const numImages = Number.parseInt(values.num, 10);
    if (!Number.isInteger(numImages) || numImages < 1 || numImages > 4) {
      console.error('Error: --num must be an integer between 1 and 4.');
      return 1;
    }

    let outputDir = null;
    let outputFile = null;
    if (!values['no-download']) {
      if (values.out) {
        if (path.extname(values.out)) {
          outputFile = values.out;
        } else {
          outputDir = values.out;
        }
      } else {
        outputDir = path.join(PROJECT_ROOT, 'output');
      }
    }

    const result = await client.generateImage({
      prompt,
      modelId: values.model,
      aspectRatio: values.ratio,
      style: values.style,
      numImages,
      enhance: values.enhance,
      outputDir,
      outputFile,
      onStatus: (msg) => console.log(`[PicAI] ${msg}`),
    });

    console.log('\nDone!');
    console.log(`Job ID  : ${result.jobId}`);
    console.log(`Model   : ${result.modelId}`);
    console.log(`Credits : ${result.credits} remaining (daily ${result.dailyRemaining}/${result.dailyLimit})`);
    result.imageUrls.forEach((url, i) => console.log(`URL ${i + 1}   : ${url}`));
    result.savedPaths.forEach((p, i) => console.log(`Saved ${i + 1} : ${p}`));
    return 0;
  } catch (err) {
    if (err instanceof InsufficientCreditsError) {
      console.error(`Error: ${err.message}`);
      console.error('Tip: Use a cheaper model (e.g. -m flux-schnell) or sign in with --login <email>.');
      return 2;
    }
    if (err instanceof PicAIError || err instanceof Error) {
      console.error(`Error: ${err.message}`);
      return 1;
    }
    console.error('Unexpected error:', err);
    return 1;
  }
}

process.exitCode = await main();
