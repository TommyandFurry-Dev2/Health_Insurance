// ─────────────────────────────────────────────────────────────────────────────
// Galaxy Health (GHI) — the daily key exchange, offline.
//
//   npm run test:galaxy-keys
//
// Runs the real key store, client and scheduler against a simulator that enforces
// GHI's "Public key steps" (scripts/support/ghi-key-simulator.js): wrap a fetch
// with the wrong key and it answers 401, as GHI UAT did on 30 Nov 2026. Several
// tests start real separate processes. No request leaves this machine, and every
// key store is a temporary folder.
//
// No test framework: this service has none. Exit 0 = all passed.
// ─────────────────────────────────────────────────────────────────────────────
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SELF = fileURLToPath(import.meta.url);
const ROOT = path.resolve(path.dirname(SELF), '..');
const WORKER = process.argv[2] === '--worker' ? process.argv[3] : null;
const BASE = WORKER ? process.env.GX_KEY_STORE_DIR : fs.mkdtempSync(path.join(os.tmpdir(), 'gx-keys-test-'));
const APP_KEY = 'TEST-APPKEY-0a1b2c3d4e5f60718293';
const AT = '05:05';

if (!WORKER) {
  Object.assign(process.env, {
    NODE_ENV: 'test',
    GX_BASE_URL: 'http://127.0.0.1:9',
    GX_CHANNEL_ID: '2522',
    GX_APP_KEY: APP_KEY,
    GX_GHI_STATIC_PUBLIC_KEY: 'set per test',
    GX_PRODUCER_CODE: 'PRODUCER-TEST',
    GX_USER_AGENT: 'Galaxy-Test',
    GX_KEY_STORE_DIR: BASE,
    GX_KEY_SCHEDULER: 'false',
    GX_KEY_REFRESH_AT: AT,
    GX_KEY_RETRY_MINUTES: '15',
    GX_MAX_RETRIES: '0',
    GX_API_TIMEOUT_MS: '4000',
    GX_DEBUG: '0',
    API_LOG_ENABLED: 'false',
    DOTENV_CONFIG_QUIET: 'true',
    NIVABUPA_DB_HOST: '127.0.0.1',
    NIVABUPA_DB_PORT: '1',
  });
}

const logged = [];
const original = { log: console.log, warn: console.warn, error: console.error };
for (const level of ['log', 'warn', 'error']) {
  console[level] = (...args) => {
    logged.push(args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' '));
    if (process.env.TEST_VERBOSE === '1') original[level](...args);
  };
}
const out = (...args) => original.log(...args);

const { default: config } = await import('../src/config/env.js');

// SAFETY: config is read once, on first import. Anything that loads it earlier (a
// --import preload) keeps the real .env, and everything below would use the real
// GHI and the real keys (30 Nov 2026).
const isLoopback = (() => { try { return new URL(config.galaxy.baseUrl).hostname === '127.0.0.1'; } catch { return false; } })();
if (!isLoopback || config.galaxy.keyStoreDir !== BASE || !BASE.startsWith(fs.realpathSync(os.tmpdir()).slice(0, 3))) {
  original.error('REFUSED: src/config/env.js was loaded before this suite set its test environment. Nothing was run.');
  process.exit(2);
}

const { GxCrypto } = await import('../src/helpers/galaxyCrypto.helper.js');
const { GxKeyStore, keyFingerprint } = await import('../src/services/galaxyKeyStore.service.js');
const { GxClient } = await import('../src/services/galaxyClient.service.js');
const { startGxKeyScheduler } = await import('../src/services/galaxyKeyScheduler.service.js');

const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

// ── Worker processes (the concurrency tests start several of these) ─────────

if (WORKER) {
  const client = new GxClient();
  const answer = (o) => { fs.writeSync(1, `${JSON.stringify(o)}\n`); process.exit(0); };
  const quote = () => client.call({ operation: 'quickQuote', payload: {} }).then((r) => r.data.premium, (e) => `${e.code}: ${e.message}`);
  // All workers start together, at the moment the parent gives.
  await sleep(Math.max(0, Number(process.env.GX_TEST_START) - Date.now()));

  if (WORKER === 'scheduler') {
    startGxKeyScheduler(client, { at: '00:00', retryMinutes: 15 });
    // Until today's key is there, or a fetch failed and 2 s passed in which a wrong second one would show.
    const until = Date.now() + 90000;
    let failedAt = 0;
    while (Date.now() < until && !client.keyStore.hasGhiKeyFor(new Date(), '00:00')) {
      if (!failedAt && client.keyStore.snapshot().lastFetch?.outcome === 'FAILED') failedAt = Date.now();
      if (failedAt && Date.now() - failedAt > 2000) break;
      await sleep(40);
    }
    answer({ key: client.keyStore.hasGhiKeyFor(new Date(), '00:00'), quote: await quote() });
  } else if (WORKER === 'ops') {
    await client.getCurrentPubKey().then(() => answer({ ok: true }), (e) => answer({ ok: false, code: e.code, busy: Boolean(e.details?.busy) }));
  } else if (WORKER === 'lock') {
    // Whoever is inside creates this file exclusively: a second one inside fails. No
    // clock is compared, because two processes' clocks differ by some milliseconds.
    const marker = `${client.keyStore.dir}.inside`;
    let held = 0; const together = [];
    for (let i = 0; i < 8; i += 1) {
      await client.keyStore.withFetchLock(async () => {
        try { fs.writeFileSync(marker, String(process.pid), { flag: 'wx' }); } catch (e) { together.push(e.code); return; }
        await sleep(10 + Math.random() * 30);
        for (let a = 0; a < 200; a += 1) try { fs.unlinkSync(marker); break; } catch { await sleep(5); }
        held += 1;
      }, { waitMs: 90000, pollMs: 2 });
    }
    answer({ held, together });
  } else if (WORKER === 'reader') {
    const bad = []; let reads = 0;
    const until = Date.now() + 2500;
    while (Date.now() < until) {
      try {
        const s = client.keyStore.snapshot();
        reads += 1;
        // Each write sets these three together: a mix means half a write was seen.
        if (s.source !== 'state' || s.test?.a !== s.rev || s.test?.b !== s.rev) bad.push(`${s.source} ${s.rev} ${JSON.stringify(s.test)}`);
      } catch (e) { bad.push(e.message); }
      await sleep(1);
    }
    answer({ reads, bad: bad.slice(0, 3), badCount: bad.length });
  }
  await sleep(60000);
}

function worker(mode, w, { start = Date.now() + 900 } = {}) {
  const child = spawn(process.execPath, [SELF, '--worker', mode], {
    cwd: ROOT,
    env: {
      ...process.env, GX_KEY_STORE_DIR: w.dir, GX_BASE_URL: w.ghi ? w.ghi.url : 'http://127.0.0.1:9',
      GX_GHI_STATIC_PUBLIC_KEY: w.ghi ? w.ghi.static : 'x', GX_KEY_REFRESH_AT: '00:00',
      GX_TEST_START: String(start), TEST_VERBOSE: '0',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let text = ''; let err = '';
  child.stdout.on('data', (d) => { text += d; });
  child.stderr.on('data', (d) => { err += d; });
  const done = new Promise((resolve) => {
    child.on('close', (code) => { try { resolve(JSON.parse(text.trim().split('\n').pop())); } catch { resolve({ crashed: true, code, text, err: err.slice(0, 400) }); } });
  });
  return { child, done };
}

// ── Time ────────────────────────────────────────────────────────────────────
// `new Date()` / Date.now() as the code under test sees them.

const RealDate = Date;
let shift = 0;
globalThis.Date = class extends RealDate {
  constructor(...args) { if (args.length) super(...args); else super(RealDate.now() + shift); }
  static now() { return RealDate.now() + shift; }
};
const ist = (text) => RealDate.parse(`${text}+05:30`);
const setNow = (text) => { shift = ist(text) - RealDate.now(); };
const plus = (minutes) => { shift += minutes * 60000; };

// ── A world: one GHI, one key store, as many clients ("processes") as needed ─

const GX = new GxCrypto();
const { startGhi, rsaPair } = await import('./support/ghi-key-simulator.js');
let n = 0;
const worlds = [];

async function world({ day = '2026-12-01T05:10:00', realTime = false } = {}) {
  if (realTime) shift = 0; else setNow(day);
  n += 1;
  const dir = path.join(BASE, `w${n}`);
  const ghi = await startGhi(GX);
  ghi.static = ghi.X.publicKey;
  const w = { dir, ghi };
  w.use = () => { config.galaxy.baseUrl = ghi.url; config.galaxy.ghiStaticPublicKey = ghi.static; };
  w.process = () => new GxClient({ keyStore: new GxKeyStore(dir) });
  w.use();
  w.client = w.process();
  w.ks = w.client.keyStore;
  ghi.A = w.ks.ncCurrent().publicKey;
  // The next day, 05:10 IST: GHI has made its new key.
  w.nextDay = (days = 1) => { for (let i = 0; i < days; i += 1) { plus(24 * 60); ghi.newDay(); } };
  worlds.push(w);
  return w;
}

const fp = (pair) => keyFingerprint(pair?.publicKey ?? pair);
const quote = async (client) => (await client.call({ operation: 'quickQuote', payload: { q: 1 } })).data.premium;
const refusal = async (promise) => { try { await promise; } catch (e) { return e; } throw new Error('it was not refused'); };
/** One scheduler, until it has decided what to do (it logs its next check). */
async function scheduler(client, options = {}) {
  const from = logged.length;
  const s = startGxKeyScheduler(client, { at: AT, retryMinutes: 15, ...options });
  for (let i = 0; i < 2400 && !logged.slice(from).some((l) => l.includes('next getCurrentPubKey check')); i += 1) await sleep(25);
  s.stop();
  return logged.slice(from).join('\n');
}
const keysOf = (ks) => {
  const s = ks.snapshot();
  return JSON.stringify([fp(s.ghi.previous), fp(s.ghi.current), s.ghi.receivedAt, fp(s.nc.previous), fp(s.nc.current)]);
};
const files = (dir) => Object.fromEntries(fs.readdirSync(dir).sort().map((f) => [f, fs.readFileSync(path.join(dir, f), 'utf8')]));

/** Makes one fs call fail the way the operating system would, inside `fn` only. */
async function withFault(name, when, code, fn) {
  const real = fs[name];
  fs[name] = (...args) => {
    if (when(...args)) throw Object.assign(new Error(`${code}: injected, ${name}`), { code });
    return real(...args);
  };
  try { return await fn(); } finally { fs[name] = real; }
}
// Windows retries EPERM/EACCES/EBUSY (another process has the file open for an
// instant); ENOSPC/EROFS are never retried there, and are the same path.
const DENIED = process.platform === 'win32' ? 'EROFS' : 'EACCES';

// ── Runner ──────────────────────────────────────────────────────────────────

const results = [];
const only = process.env.TEST_ONLY;
const heading = (name) => out(`\n── ${name} ${'─'.repeat(Math.max(0, 70 - name.length))}`);
async function test(name, fn) {
  if (only && !name.includes(only)) return;
  try {
    await fn();
    results.push(true);
    out(`  ✅ ${name}`);
  } catch (e) {
    results.push(false);
    const where = String(e.stack).split('\n').slice(0, 3).join('\n       ');
    out(`  ❌ ${name}\n       ${where}\n       the last log lines:\n         ${logged.slice(-10).join('\n         ').slice(0, 3000)}`);
  }
}
const assert = (ok, message) => { if (!ok) throw new Error(message); };
const eq = (a, b, message) => assert(JSON.stringify(a) === JSON.stringify(b), `${message}: expected ${JSON.stringify(b)}, got ${JSON.stringify(a)}`);

// ═════════════════════════════════════════════════════════════════════════════
heading('1. First fetch of a day');

await test('the first ever: wrapped with the static key, B sent, Y stored, quickQuote answers', async () => {
  const w = await world();
  const a = w.ks.ncCurrent();
  await w.client.getCurrentPubKey();
  const s = w.ks.snapshot();
  eq([fp(s.ghi.current), fp(s.ghi.previous)], [fp(w.ghi.Y), fp(w.ghi.static)], 'Y, X');
  eq([fp(s.nc.current), fp(s.nc.previous)], [fp(w.ghi.B), fp(a)], 'B, A');
  eq([w.ks.keyFetchesOn(), s.lastFetch.outcome, s.nc.pending.length], [1, 'OK', 0], 'count, outcome, pending');
  eq(await quote(w.client), 4055, 'premium');
});

await test('a reply wrapped with B instead of A is read too', async () => {
  const w = await world();
  w.ghi.replyWith = 'B';
  await w.client.getCurrentPubKey();
  eq(await quote(w.client), 4055, 'premium');
});

await test('today\'s key is on disk and usable by another process that never fetched it', async () => {
  const w = await world();
  await w.client.getCurrentPubKey();
  eq(await quote(w.process()), 4055, 'premium');
});

await test('five days in a row, one fetch a day, each wrapped with the day before\'s key', async () => {
  const w = await world();
  for (let d = 1; d <= 5; d += 1) {
    await w.client.getCurrentPubKey();
    eq(await quote(w.client), 4055, `day ${d}`);
    w.nextDay();
  }
  eq(w.ghi.refused, 0, 'refused');
});

await test('after missed days the first fetch still uses the last key GHI returned', async () => {
  const w = await world();
  await w.client.getCurrentPubKey();
  w.nextDay(4);
  eq((await refusal(quote(w.client))).code, 'CONFIG_ERROR', 'yesterday\'s key is not used');
  await w.client.getCurrentPubKey();
  eq([await quote(w.client), w.ghi.refused], [4055, 0], 'premium, refused');
});

await test('before 05:05 IST nothing is sent and nothing is counted', async () => {
  const w = await world({ day: '2026-12-01T05:04:30' });
  const e = await refusal(w.client.getCurrentPubKey());
  eq([e.code, w.ghi.fetches, w.ks.keyFetchesOn()], ['CONFIG_ERROR', 0, 0], 'code, sent, counted');
  assert(/from 05:05 IST/.test(e.message), e.message);
});

await test('no appKey: refused before a fetch is counted', async () => {
  const w = await world();
  config.galaxy.appKey = null;
  try { await refusal(w.client.getCurrentPubKey()); } finally { config.galaxy.appKey = APP_KEY; }
  eq([w.ghi.fetches, w.ks.keyFetchesOn()], [0, 0], 'sent, counted');
});

// ═════════════════════════════════════════════════════════════════════════════
heading('2. Repeated fetch on the same day (note 19)');

await test('a repeat is wrapped with X, not with the new Y; GHI accepts it; quickQuote answers', async () => {
  const w = await world();
  await w.client.getCurrentPubKey();
  w.nextDay();
  const x = fp(w.ks.snapshot().ghi.current);
  await w.client.getCurrentPubKey();
  const y = fp(w.ks.snapshot().ghi.current);
  await w.client.getCurrentPubKey();
  const s = w.ks.snapshot();
  eq([s.lastFetch.wrappedWith, s.lastFetch.repeat, fp(s.ghi.previous), fp(s.ghi.current)], [x, true, x, y], 'wrapped with, repeat, X, Y');
  eq([w.ghi.refused, await quote(w.client)], [0, 4055], 'refused, premium');
});

await test('A stays the previous day\'s key through both repeats; B is the newest', async () => {
  const w = await world();
  await w.client.getCurrentPubKey();
  w.nextDay();
  const a = fp(w.ks.ncCurrent());
  for (let i = 0; i < 3; i += 1) await w.client.getCurrentPubKey();
  const s = w.ks.snapshot();
  eq([fp(s.nc.previous), fp(s.nc.current), fp(w.ghi.A)], [a, fp(w.ghi.B), a], 'A, B, GHI\'s A');
  eq([w.ghi.refused, await quote(w.client)], [0, 4055], 'refused, premium');
});

await test('the 4th fetch of the day is refused here; the next day\'s first fetch works', async () => {
  const w = await world();
  for (let i = 0; i < 3; i += 1) await w.client.getCurrentPubKey();
  const e = await refusal(w.client.getCurrentPubKey());
  eq([e.code, w.ghi.fetches], ['CONFIG_ERROR', 3], 'code, sent');
  assert(/3 key fetches .* are used/.test(e.message), e.message);
  w.nextDay();
  await w.client.getCurrentPubKey();
  eq([w.ghi.refused, await quote(w.client)], [0, 4055], 'refused, premium');
});

await test('a reply to a quote sent before the repeat (wrapped with the earlier B) still opens', async () => {
  const w = await world();
  await w.client.getCurrentPubKey();
  const earlier = w.ks.ncCurrent();
  await w.client.getCurrentPubKey();
  assert(w.ks.responseKeys().includes(earlier.privateKey), 'the earlier B was dropped');
});

await test('X unknown (a store of the previous release, key already fetched today): refused, nothing sent or counted, quotes unaffected', async () => {
  const w = await world();
  await w.client.getCurrentPubKey();
  w.ks.update((s) => { s.ghi.previous = null; s.fetches.count = 1; });
  const e = await refusal(w.client.getCurrentPubKey());
  eq([e.code, w.ghi.fetches, w.ks.keyFetchesOn()], ['CONFIG_ERROR', 1, 1], 'code, sent, counted');
  eq(await quote(w.client), 4055, 'premium');
});

await test('getNextPubKey on the same day also uses X; rotateKeys waits for the next day', async () => {
  const w = await world();
  await w.client.getCurrentPubKey();
  await w.client.getNextPubKey();
  eq([w.ghi.refused, w.ks.promoteGhi()], [0, false], 'refused, promoted the same day');
  w.nextDay();
  eq([w.ks.promoteGhi(), fp(w.ks.snapshot().ghi.current)], [true, fp(w.ghi.X)], 'promoted the next day (the simulator returns the same key for both)');
});

await test('rotateKeys with no next key changes nothing', async () => {
  const w = await world();
  await w.client.getCurrentPubKey();
  const before = files(w.dir);
  eq([w.ks.promoteGhi(), JSON.stringify(files(w.dir)) === JSON.stringify(before)], [false, true], 'promoted, files unchanged');
});

// ═════════════════════════════════════════════════════════════════════════════
heading('3. HTTP 401');

const refusedWorld = async () => {
  const w = await world();
  await w.client.getCurrentPubKey();
  w.nextDay();
  w.ghi.X = rsaPair(); // GHI is paired with another store now
  return w;
};

await test('every key stays as it was; only the count and GHI\'s code are recorded', async () => {
  const w = await refusedWorld();
  const before = keysOf(w.ks);
  const e = await refusal(w.client.getCurrentPubKey());
  eq([e.code, e.details.httpStatus, e.details.ghiStatusCode], ['UPSTREAM_ERROR', 401, 'CBOS-GXSEC-401'], 'error');
  const s = w.ks.snapshot();
  eq([keysOf(w.ks) === before, w.ks.keyFetchesOn()], [true, 1], 'keys unchanged, counted');
  eq([s.lastFetch.outcome, s.lastFetch.httpStatus, s.lastFetch.ghiStatusCode, s.lastFetch.transient], ['FAILED', 401, 'CBOS-GXSEC-401', false], 'recorded');
});

await test('the scheduler does not retry it, and FIVE RESTARTS send nothing more (25-30 Nov: each one used a fetch)', async () => {
  const w = await refusedWorld();
  w.ghi.fetches = 0;
  const first = await scheduler(w.process());
  assert(/getCurrentPubKey failed: .*HTTP 401/.test(first) && /not retried/.test(first), first);
  for (let i = 0; i < 5; i += 1) {
    const log = await scheduler(w.process());
    assert(/refused earlier today and nothing changed/.test(log), log);
  }
  eq([w.ghi.fetches, w.ks.keyFetchesOn()], [1, 1], 'sent, counted');
});

await test('it tries again when a setting changed', async () => {
  const w = await refusedWorld();
  await scheduler(w.process());
  config.galaxy.userAgent = 'Galaxy-Corrected';
  w.ghi.X = { ...w.ghi.lastReturned };
  try { await scheduler(w.process()); } finally { config.galaxy.userAgent = 'Galaxy-Test'; }
  eq([w.ghi.fetches, await quote(w.client)], [2, 4055], 'sent, premium');
});

await test('it tries again when the store was replaced by the one GHI is paired with', async () => {
  const w = await refusedWorld();
  const paired = JSON.stringify({ ...w.ks.snapshot(), source: undefined });
  w.ks.update((s) => { s.ghi.current = rsaPair().publicKey; }); // the stale store
  await scheduler(w.process());
  eq(w.ks.snapshot().lastFetch.outcome, 'FAILED', 'stale store refused');
  w.ghi.X = { ...w.ghi.lastReturned };
  fs.writeFileSync(path.join(w.dir, 'gx-keystate.json'), paired);
  await scheduler(w.process());
  eq(await quote(w.client), 4055, 'premium');
});

await test('it tries again the next day, and a manual fetch is possible the same day', async () => {
  const w = await refusedWorld();
  await scheduler(w.process());
  await refusal(w.client.getCurrentPubKey());
  eq(w.ghi.fetches, 2, 'the manual one was sent');
  w.ghi.X = { ...w.ghi.lastReturned };
  w.nextDay();
  await scheduler(w.process());
  eq(await quote(w.client), 4055, 'premium');
});

await test('an answer that is not a key: nothing stored, not retried', async () => {
  const w = await world();
  w.ghi.fault = 'garbage';
  const before = keysOf(w.ks);
  const log = await scheduler(w.process());
  assert(/valid RSA public key/.test(log) && /not retried/.test(log), log);
  eq([keysOf(w.ks) === before, w.ks.keyFetchesOn()], [true, 1], 'keys unchanged, counted');
});

// ═════════════════════════════════════════════════════════════════════════════
heading('4. Retry after a failure that may pass');

for (const [fault, what] of [['503', 'HTTP 503'], ['500', 'HTTP 500'], ['hang', 'a timeout']]) {
  await test(`${what}: waits 15 minutes, also across restarts, then fetches`, async () => {
    const w = await world();
    w.ghi.fault = fault;
    await scheduler(w.process());
    eq(w.ks.snapshot().lastFetch.transient, true, 'transient');
    for (let i = 0; i < 3; i += 1) await scheduler(w.process());
    plus(14);
    await scheduler(w.process());
    eq(w.ghi.fetches, 1, 'sent within the 15 minutes');
    plus(2);
    await scheduler(w.process());
    eq([w.ghi.fetches, await quote(w.client)], [2, 4055], 'sent, premium');
  });
}

await test('GHI accepted the fetch but its reply was lost: the retry uses X again and quickQuote answers', async () => {
  const w = await world();
  await w.client.getCurrentPubKey();
  w.nextDay();
  w.ghi.fault = 'lost-reply';
  await scheduler(w.process());
  const s = w.ks.snapshot();
  eq([s.lastFetch.errorCode, s.nc.pending.length, fp(s.nc.pending[0])], ['ECONNRESET', 1, fp(w.ghi.B)], 'B\'s private key was kept');
  plus(16);
  await scheduler(w.process());
  eq([w.ghi.refused, await quote(w.client)], [0, 4055], 'refused, premium');
  w.nextDay();
  await scheduler(w.process());
  eq([w.ghi.refused, await quote(w.client)], [0, 4055], 'the next day');
});

await test('three failures use the day\'s fetches; a 4th is never sent; the next day works', async () => {
  const w = await world();
  for (let i = 0; i < 5; i += 1) { w.ghi.fault = '503'; await scheduler(w.process()); plus(16); }
  eq(w.ghi.fetches, 3, 'sent');
  w.ghi.fault = null;
  w.nextDay();
  await scheduler(w.process());
  eq(await quote(w.client), 4055, 'premium');
});

await test('GHI answered but the answer could not be stored: kept open, repeated later with X, recovers', async () => {
  const w = await world();
  await w.client.getCurrentPubKey();
  w.nextDay();
  let writes = 0;
  const log = await withFault('renameSync', (from, to) => String(to).endsWith('gx-keystate.json') && ++writes === 3, 'ENOSPC', () => scheduler(w.process()));
  assert(/cannot be written \(ENOSPC\)/.test(log), log);
  eq([w.ks.hasGhiKeyFor(new Date(), AT), w.ks.snapshot().lastFetch.outcome], [false, 'SENT'], 'not stored, still open');
  await scheduler(w.process());
  eq(w.ghi.fetches, 1, 'not repeated at once');
  plus(16);
  await scheduler(w.process());
  eq([w.ghi.refused, await quote(w.client)], [0, 4055], 'refused, premium');
});

// ═════════════════════════════════════════════════════════════════════════════
heading('5. Storage: permissions, atomic writes, the previous release\'s files');

for (const [call, when] of [
  ['writeFileSync', (f, _, o) => o?.flag === 'wx'],
  ['openSync', (f, flag) => flag === 'wx'],
  ['renameSync', (_, to) => String(to).endsWith('gx-keystate.json')],
]) {
  await test(`folder not writable (${call}): NOTHING is sent and NOTHING is counted, and it recovers once fixed`, async () => {
    const w = await world();
    await w.client.getCurrentPubKey();
    w.nextDay();
    const before = files(w.dir);
    const log = await withFault(call, when, DENIED, () => scheduler(w.process()));
    assert(new RegExp(`could not run: .*cannot be written \\(${DENIED}\\)`).test(log) && /check: retry, in 15 min/.test(log), log);
    assert(!log.includes(w.dir), 'the folder\'s path is in the message');
    eq([w.ghi.fetches, w.ks.keyFetchesOn()], [0, 0], 'sent, counted');
    eq(files(w.dir), before, 'files left as they were, no temporary file or lock behind');
    await scheduler(w.process());
    eq(await quote(w.client), 4055, 'premium after the folder is fixed');
  });
}

if (process.platform !== 'win32' && process.getuid() !== 0) {
  await test('really not writable (chmod 0555): nothing sent or counted; the state file is owner-only', async () => {
    const w = await world();
    await w.client.getCurrentPubKey();
    eq((fs.statSync(path.join(w.dir, 'gx-keystate.json')).mode & 0o777).toString(8), '600', 'mode');
    w.nextDay();
    fs.chmodSync(w.dir, 0o555);
    try { await scheduler(w.process()); eq([w.ghi.fetches, w.ks.writable().ok], [0, false], 'sent, writable'); } finally { fs.chmodSync(w.dir, 0o700); }
    await scheduler(w.process());
    eq(await quote(w.client), 4055, 'premium');
  });
}

if (process.platform === 'win32') {
  await test('really not writable (Windows ACL denies writing): nothing sent or counted; recovers once fixed', async () => {
    const w = await world();
    await w.client.getCurrentPubKey();
    w.nextDay();
    const user = os.userInfo().username;
    const acl = (...a) => spawnSync('icacls', [w.dir, ...a], { encoding: 'utf8' });
    assert(acl('/deny', `${user}:(OI)(CI)(WD,AD,DC)`).status === 0, 'icacls could not set the test up');
    try {
      const e = await refusal(w.client.getCurrentPubKey());
      eq([e.code, w.ghi.fetches], ['CONFIG_ERROR', 0], 'code, sent');
    } finally { acl('/remove:d', user); }
    eq(w.ks.keyFetchesOn(), 0, 'counted');
    await scheduler(w.process());
    eq(await quote(w.client), 4055, 'premium');
  });
}

await test('a crash while writing leaves the old state whole; the leftover is removed at the next start', async () => {
  const w = await world();
  await w.client.getCurrentPubKey();
  fs.writeFileSync(path.join(w.dir, 'gx-keystate.json.999.abcd.tmp'), '{"half":');
  eq(await quote(w.client), 4055, 'premium');
  await scheduler(w.process());
  eq(fs.readdirSync(w.dir), ['gx-keystate.json'], 'files');
});

await test('a damaged state file is reported, never replaced by new keys', async () => {
  const w = await world();
  await w.client.getCurrentPubKey();
  const file = path.join(w.dir, 'gx-keystate.json');
  for (const text of ['', '{"version":1,', '[]', '{"version":99}']) {
    fs.writeFileSync(file, text);
    for (const p of [quote(w.client), w.client.getCurrentPubKey(), w.ks.prepare()]) {
      const e = await refusal(p);
      eq(e.code, 'CONFIG_ERROR', 'code');
      assert(/damaged/.test(e.message), e.message);
    }
    eq(fs.readFileSync(file, 'utf8'), text, 'left as it was');
  }
  eq(w.ghi.fetches, 1, 'nothing sent');
});

await test('a file that exists but cannot be read is an error, not an empty store', async () => {
  const w = await world();
  await w.client.getCurrentPubKey();
  const before = files(w.dir);
  await withFault('readFileSync', (f) => String(f).startsWith(w.dir), DENIED, async () => {
    const e = await refusal(quote(w.client));
    assert(new RegExp(`cannot be read \\(${DENIED}\\)`).test(e.message), e.message);
    await refusal(w.client.getCurrentPubKey());
  });
  fs.rmSync(path.join(w.dir, 'gx-fetch.lock'), { force: true });
  eq([files(w.dir), w.ghi.fetches], [before, 1], 'unchanged, nothing sent');
});

await test('three processes read while this one writes 300 times: never half a state', async () => {
  const w = await world({ realTime: true });
  w.ks.update((s) => { s.test = { a: s.rev + 1, b: s.rev + 1 }; });
  const start = RealDate.now() + 1500;
  const readers = [1, 2, 3].map(() => worker('reader', w, { start }));
  await sleep(start - RealDate.now() + 100);
  for (let i = 0; i < 300; i += 1) { w.ks.update((s) => { s.test = { a: s.rev + 1, b: s.rev + 1 }; }); if (i % 10 === 0) await sleep(5); }
  for (const r of await Promise.all(readers.map((x) => x.done))) {
    eq([r.crashed, r.badCount, r.bad], [undefined, 0, []], 'bad reads');
    assert(r.reads > 50, `only ${r.reads} reads`);
  }
});

/** The previous release's separate files, as they are on UAT today. */
function writeLegacy(dir, { ghiPem, receivedAt, current, previous, next, count }) {
  fs.mkdirSync(dir, { recursive: true });
  const put = (name, text) => fs.writeFileSync(path.join(dir, name), text);
  put('ghi-current.pem', ghiPem);
  put('ghi-current.json', `${JSON.stringify({ receivedAt })}\n`);
  for (const [name, p] of [['nc-current', current], ['nc-prev', previous], ['nc-next', next]]) if (p) { put(`${name}.pem`, p.publicKey); put(`${name}.key`, p.privateKey); }
  if (count) put('key-fetches.json', JSON.stringify(count));
}
/** A world whose GHI is already paired with previous-release files, fetched "yesterday" or today. */
async function legacyWorld({ fetchedToday = false } = {}) {
  const w = await world();
  await w.client.getCurrentPubKey();
  if (!fetchedToday) w.nextDay();
  const s = w.ks.snapshot();
  fs.rmSync(w.dir, { recursive: true });
  writeLegacy(w.dir, { ghiPem: s.ghi.current, receivedAt: s.ghi.receivedAt, current: s.nc.current, previous: s.nc.previous, next: rsaPair() });
  return w;
}

await test('previous release\'s files: quickQuote works from them and writes nothing', async () => {
  const w = await legacyWorld({ fetchedToday: true });
  const before = files(w.dir);
  eq([await quote(w.client), w.ks.snapshot().source], [4055, 'legacy'], 'premium, source');
  eq(files(w.dir), before, 'files');
});

await test('previous release\'s files: the scheduler moves them over, fetches, and never changes them', async () => {
  const w = await legacyWorld();
  const before = files(w.dir);
  await scheduler(w.process());
  const after = files(w.dir);
  eq([w.ghi.refused, await quote(w.client), w.ks.snapshot().source], [0, 4055, 'state'], 'refused, premium, source');
  delete after['gx-keystate.json'];
  eq(after, before, 'the separate files (tracked by git) are untouched');
});

await test('previous release\'s files that are READ-ONLY for this user no longer matter (UAT, 27-30 Nov)', async () => {
  const w = await legacyWorld();
  for (const f of fs.readdirSync(w.dir)) fs.chmodSync(path.join(w.dir, f), 0o444);
  await scheduler(w.process());
  eq([w.ghi.refused, await quote(w.client)], [0, 4055], 'refused, premium');
});

await test('after the move, a git pull that deletes the separate files changes nothing', async () => {
  const w = await legacyWorld();
  await scheduler(w.process());
  for (const f of fs.readdirSync(w.dir)) if (f !== 'gx-keystate.json') fs.rmSync(path.join(w.dir, f));
  eq(await quote(w.client), 4055, 'premium');
  w.nextDay();
  await scheduler(w.process());
  eq([w.ghi.refused, await quote(w.client)], [0, 4055], 'the next day');
});

await test('today\'s count of the previous release is kept', async () => {
  const w = await legacyWorld();
  fs.writeFileSync(path.join(w.dir, 'key-fetches.json'), JSON.stringify({ istDate: '2026-12-02', count: 3 }));
  w.ghi.fetches = 0;
  const log = await scheduler(w.process());
  assert(/calls are used/.test(log), log);
  eq(w.ghi.fetches, 0, 'sent');
});

await test('incomplete files are reported, never completed with new keys', async () => {
  for (const [name, damage] of [['missing', (f) => fs.rmSync(f)], ['not a private key', (f) => fs.writeFileSync(f, 'x')]]) {
    const w = await legacyWorld();
    damage(path.join(w.dir, 'nc-current.key'));
    const before = files(w.dir);
    const log = await scheduler(w.process());
    assert(log.includes(`nc-current.key is ${name}`), log);
    eq([files(w.dir), w.ks.writable().ok], [before, true], 'unchanged');
  }
});

await test('if the previous release ran here again and fetched a later key, that one is taken over at start-up', async () => {
  const w = await world();
  await w.client.getCurrentPubKey();
  const mine = w.ks.snapshot();
  w.nextDay();
  const other = new GxClient({ keyStore: new GxKeyStore(path.join(BASE, `rollback${n}`)) });
  fs.cpSync(w.dir, other.keyStore.dir, { recursive: true });
  await other.getCurrentPubKey(); // stands for the previous release
  const s = other.keyStore.snapshot();
  writeLegacy(w.dir, { ghiPem: s.ghi.current, receivedAt: s.ghi.receivedAt, current: s.nc.current, previous: s.nc.previous });
  const log = await scheduler(w.process());
  assert(/they were taken over/.test(log), log);
  eq([await quote(w.client), w.ghi.fetches], [4055, 1], 'premium, no second fetch');
  assert(w.ks.responseKeys().includes(mine.nc.current.privateKey), 'our own keys are kept');
  w.nextDay();
  await scheduler(w.process());
  eq([w.ghi.refused, await quote(w.client)], [0, 4055], 'the next day');
});

await test('older separate files never replace a newer state', async () => {
  const w = await legacyWorld();
  await scheduler(w.process());
  const before = keysOf(w.ks);
  await scheduler(w.process());
  eq(keysOf(w.ks), before, 'keys');
});

await test('git can never track or overwrite the state file or the lock', () => {
  // On a server this may run as another user than the one who cloned the repository.
  const git = (...a) => spawnSync('git', ['-c', 'safe.directory=*', ...a], { cwd: ROOT }).status;
  if (git('rev-parse') !== 0) return; // no git here, or not a clone: nothing to check
  for (const f of ['data/galaxy-keys/gx-keystate.json', 'data/galaxy-keys/gx-fetch.lock']) {
    eq(git('check-ignore', '-q', f), 0, `${f} ignored`);
    eq(git('ls-files', '--error-unmatch', f), 1, `${f} untracked`);
  }
});

// ═════════════════════════════════════════════════════════════════════════════
heading('6. Several schedulers and processes on one store');

await test('SIX scheduler processes at once: ONE request to GHI, and quickQuote answers from all six', async () => {
  const w = await world({ realTime: true });
  w.ghi.delayMs = 700;
  const start = RealDate.now() + 1500;
  const all = await Promise.all(Array.from({ length: 6 }, () => worker('scheduler', w, { start }).done));
  eq(all.map((r) => r.quote), Array(6).fill(4055), `premiums ${JSON.stringify(all.filter((r) => r.crashed)[0] || '')}`);
  eq([w.ghi.fetches, w.ghi.accepted, w.ghi.refused, w.ks.keyFetchesOn()], [1, 1, 0, 1], 'sent, accepted, refused, counted');
  eq(fs.readdirSync(w.dir), ['gx-keystate.json'], 'no lock or temporary file left');
});

await test('six processes, GHI answers 503: ONE request, the others respect the 15 minutes', async () => {
  const w = await world({ realTime: true });
  w.ghi.delayMs = 300;
  w.ghi.fault = '503';
  const start = RealDate.now() + 1500;
  const all = await Promise.all(Array.from({ length: 6 }, () => worker('scheduler', w, { start }).done));
  eq([w.ghi.fetches, w.ks.keyFetchesOn(), all.filter((r) => r.key).length], [1, 1, 0], 'sent, counted, with a key');
});

await test('six processes, GHI answers 401: ONE request, nobody retries', async () => {
  const w = await world({ realTime: true });
  w.ghi.X = rsaPair();
  const start = RealDate.now() + 1500;
  await Promise.all(Array.from({ length: 6 }, () => worker('scheduler', w, { start }).done));
  eq([w.ghi.fetches, w.ks.keyFetchesOn()], [1, 1], 'sent, counted');
});

await test('four manual fetches at once: one is sent, the others are refused unsent, and its key is the valid one', async () => {
  const w = await world({ realTime: true });
  w.ghi.delayMs = 700;
  const start = RealDate.now() + 1500;
  const all = await Promise.all(Array.from({ length: 4 }, () => worker('ops', w, { start }).done));
  eq([all.filter((r) => r.ok).length, all.filter((r) => r.busy).length, w.ghi.fetches], [1, 3, 1], 'ok, refused as busy, sent');
  config.galaxy.keyRefreshAt = '00:00';
  try { eq(await quote(w.client), 4055, 'premium'); } finally { config.galaxy.keyRefreshAt = AT; }
});

await test('a scheduler that starts while another is fetching waits, then uses that key', async () => {
  const w = await world({ realTime: true }); // a lock's age is real time
  w.ghi.delayMs = 600;
  config.galaxy.keyRefreshAt = '00:00';
  try {
    const at = { at: '00:00' };
    const [a, b] = await Promise.all([scheduler(w.process(), at), sleep(150).then(() => scheduler(w.process(), at))]);
    assert(/fetched/.test(a) && !/failed|took over/.test(a + b), a + b);
    eq([w.ghi.fetches, await quote(w.client)], [1, 4055], 'sent, premium');
  } finally { config.galaxy.keyRefreshAt = AT; }
});

await test('three that all decided to fetch before any of them got the lock: the last two decide again, ONE request', async () => {
  for (const [fault, actions] of [[null, ['fetched', 'present', 'present']], ['503', ['failed', 'wait', 'wait']]]) {
    const w = await world({ realTime: true });
    w.ghi.delayMs = 500;
    w.ghi.fault = fault;
    let three;
    await w.ks.withFetchLock(async () => { // all three decide, then queue behind this
      three = [1, 2, 3].map(() => w.process().ensureTodaysKey({ at: '00:00' }));
      await sleep(300);
      eq(w.ghi.fetches, 0, 'sent while the lock was held');
    });
    const all = await Promise.all(three);
    eq([all.map((r) => r.action).sort(), w.ghi.fetches], [actions.sort(), 1], 'actions, sent');
  }
});

await test('quotes during a fetch are refused, never sent with a mix of two days\' keys', async () => {
  const w = await world();
  await w.client.getCurrentPubKey();
  w.nextDay();
  w.ghi.delayMs = 300;
  w.ghi.quotes = 0;
  const fetching = w.client.getCurrentPubKey();
  await sleep(100);
  eq([(await refusal(quote(w.process()))).code, w.ghi.quotes], ['CONFIG_ERROR', 0], 'code, quotes sent');
  await fetching;
  eq(await quote(w.process()), 4055, 'premium');
});

await test('quotes keep working through a repeat, whichever B GHI uses for the reply', async () => {
  const w = await world();
  await w.client.getCurrentPubKey();
  w.ghi.delayMs = 300;
  const repeating = w.client.getCurrentPubKey();
  await sleep(100);
  eq(await quote(w.process()), 4055, 'during');
  await repeating;
  eq(await quote(w.process()), 4055, 'after');
});

await test('killed in the middle of a fetch: the next start takes the lock over, waits, and recovers', async () => {
  const w = await world({ realTime: true });
  w.ghi.delayMs = 1000;
  const a = worker('scheduler', w, { start: RealDate.now() + 600 });
  for (let i = 0; i < 2400 && w.ghi.fetches === 0; i += 1) await sleep(25);
  a.child.kill('SIGKILL');
  await a.done;
  assert(fs.existsSync(path.join(w.dir, 'gx-fetch.lock')), 'the dead process left its lock');
  await sleep(1300); // GHI accepts it meanwhile; nobody is there to read the reply
  w.ghi.delayMs = 0;
  eq([w.ghi.accepted, w.ks.snapshot().lastFetch.outcome], [1, 'SENT'], 'accepted by GHI, open here');
  await scheduler(w.process(), { at: '00:00' });
  eq(w.ghi.fetches, 1, 'not repeated within the 15 minutes');
  w.ks.update((s) => { s.lastFetch.at = new RealDate(RealDate.now() - 16 * 60000).toISOString(); });
  const log = await scheduler(w.process(), { at: '00:00' });
  config.galaxy.keyRefreshAt = '00:00';
  try { eq([w.ghi.refused, await quote(w.client)], [0, 4055], `refused, premium\n${log}`); } finally { config.galaxy.keyRefreshAt = AT; }
});

const lockFile = (w, lock) => { fs.mkdirSync(w.dir, { recursive: true }); fs.writeFileSync(path.join(w.dir, 'gx-fetch.lock'), JSON.stringify(lock)); };

await test('six processes fight for a dead process\'s lock, 48 times: never two of them at once', async () => {
  const w = await world({ realTime: true });
  const dead = spawnSync(process.execPath, ['-e', '0']).pid;
  lockFile(w, { token: 'dead', pid: dead, host: os.hostname(), at: new RealDate().toISOString() });
  const start = RealDate.now() + 2500;
  const all = await Promise.all(Array.from({ length: 6 }, () => worker('lock', w, { start }).done));
  eq(all.filter((r) => r.crashed), [], 'crashed');
  eq([all.flatMap((r) => r.together), all.reduce((sum, r) => sum + r.held, 0)], [[], 48], 'two at once, held');
  eq(fs.readdirSync(w.dir), ['gx-keystate.json'], 'no lock or guard file left');
});

await test('a lock that became live between the first look and the takeover is left alone', async () => {
  const w = await world({ realTime: true });
  lockFile(w, { token: 'dead', pid: process.pid, host: os.hostname(), at: new RealDate().toISOString() });
  const seen = w.ks.lockInfo();
  eq(seen.stale, true, 'first look');
  lockFile(w, { token: 'live', pid: 1, host: 'another-host', at: new RealDate().toISOString() });
  eq(w.ks._takeOver(seen, '{"token":"mine"}'), false, 'taken over');
  assert(fs.readFileSync(path.join(w.dir, 'gx-fetch.lock'), 'utf8').includes('live'), 'the live lock was removed');
  assert(!fs.existsSync(path.join(w.dir, 'gx-fetch.lock.takeover')), 'the guard was left behind');
});

await test('a process that lost the lock sends nothing', async () => {
  const w = await world();
  const e = await refusal(w.ks.withFetchLock(() => {
    lockFile(w, { token: 'another', pid: 1, host: 'another-host', at: new Date().toISOString() });
    return w.client._fetchCurrentKey();
  }));
  eq([e.code, w.ghi.fetches, w.ks.keyFetchesOn()], ['CONFIG_ERROR', 0, 0], 'code, sent, counted');
  assert(fs.readFileSync(path.join(w.dir, 'gx-fetch.lock'), 'utf8').includes('another'), 'the other one\'s lock was removed');
});

await test('a takeover guard left by a crash blocks nothing for longer than a minute', async () => {
  const w = await world({ realTime: true });
  lockFile(w, { token: 'previous-life', pid: process.pid, host: os.hostname(), at: new RealDate().toISOString() });
  const guard = path.join(w.dir, 'gx-fetch.lock.takeover');
  fs.writeFileSync(guard, '1');
  eq((await refusal(w.ks.withFetchLock(() => 1))).details.busy, true, 'respected while fresh');
  const old = new RealDate(RealDate.now() - 61000);
  fs.utimesSync(guard, old, old);
  eq(await w.ks.withFetchLock(() => 'mine', { waitMs: 2000, pollMs: 20 }), 'mine', 'then removed');
});

await test('a live process\'s lock is respected, whatever its age below 10 minutes', async () => {
  const w = await world({ realTime: true });
  const live = spawn(process.execPath, ['-e', 'setTimeout(()=>{},20000)']);
  try {
    lockFile(w, { token: 'live', pid: live.pid, host: os.hostname(), at: new RealDate().toISOString() });
    const e = await refusal(w.client.getCurrentPubKey());
    eq([e.code, e.details.busy, w.ghi.fetches], ['CONFIG_ERROR', true, 0], 'refused unsent');
    assert(fs.readFileSync(path.join(w.dir, 'gx-fetch.lock'), 'utf8').includes('live'), 'the lock is still theirs');
  } finally { live.kill(); }
});

await test('another host\'s lock, or an unreadable one, is respected for 10 minutes and then taken over', async () => {
  for (const lock of [{ token: 'x', pid: 1, host: 'another-host' }, null]) {
    const w = await world({ realTime: true });
    lockFile(w, lock);
    eq((await refusal(w.ks.withFetchLock(() => true))).details.busy, true, 'fresh');
    const old = new RealDate(RealDate.now() - 11 * 60000);
    fs.utimesSync(path.join(w.dir, 'gx-fetch.lock'), old, old);
    eq(await w.ks.withFetchLock(() => 'mine'), 'mine', 'old');
  }
});

await test('after a container restart our own pid on an old lock is not mistaken for a live holder', async () => {
  const w = await world({ realTime: true });
  lockFile(w, { token: 'previous-life', pid: process.pid, host: os.hostname(), at: new RealDate().toISOString() });
  eq(await w.ks.withFetchLock(() => 'mine'), 'mine', 'taken over');
  eq(await w.ks.withFetchLock(async () => (await refusal(w.process().keyStore.withFetchLock(() => 1))).details.busy), true, 'our own live lock is respected');
});

// ═════════════════════════════════════════════════════════════════════════════
heading('7. Handing the pairing over, and the tool (scripts/galaxy-keys.js)');

const tool = (w, ...args) => spawnSync(process.execPath, ['scripts/galaxy-keys.js', ...args], {
  cwd: ROOT, encoding: 'utf8', env: { ...process.env, GX_KEY_STORE_DIR: w.dir, GX_BASE_URL: w.ghi.url, GX_GHI_STATIC_PUBLIC_KEY: w.ghi.static, GX_KEY_REFRESH_AT: '00:00' },
});

await test('status: fingerprints only, writes nothing, sends nothing', async () => {
  const w = await world({ realTime: true });
  config.galaxy.keyRefreshAt = '00:00';
  try { await w.client.getCurrentPubKey(); } finally { config.galaxy.keyRefreshAt = AT; }
  const before = files(w.dir);
  const r = tool(w, 'status');
  eq(r.status, 0, r.stderr);
  const s = JSON.parse(r.stdout.slice(r.stdout.indexOf('{')));
  eq([s.ghi.todaysKey, s.ghi.current, s.ghi.previous, s.novacred.current], [true, fp(w.ghi.Y), fp(w.ghi.static), { fingerprint: fp(w.ghi.B), privateKeyMatches: true }], 'content');
  eq([s.plan, s.store.lock, s.settings.GX_APP_KEY.split(',')[0]], ['present', 'free', `${APP_KEY.length} chars`], 'plan, lock, appKey');
  assert(!/BEGIN|PRIVATE/.test(r.stdout) && !r.stdout.includes(APP_KEY), 'a key or the appKey was printed');
  eq([files(w.dir), w.ghi.fetches], [before, 1], 'files, sent');
});

await test('export → another machine\'s folder: it quotes at once WITHOUT a fetch, and fetches the next day', async () => {
  const w = await world();
  await w.client.getCurrentPubKey();
  const file = path.join(BASE, `handover${n}.json`);
  const r = tool(w, 'export', file);
  eq(r.status, 0, r.stderr);
  const server = new GxClient({ keyStore: new GxKeyStore(path.join(BASE, `server${n}`)) });
  fs.mkdirSync(server.keyStore.dir);
  // The server's own files: an older pairing (25 Nov), still there and read-only.
  const old = rsaPair();
  writeLegacy(server.keyStore.dir, { ghiPem: rsaPair().publicKey, receivedAt: '2026-11-25T04:24:36.467Z', current: old, previous: rsaPair(), next: old });
  fs.copyFileSync(file, path.join(server.keyStore.dir, 'gx-keystate.json'));
  const sent = w.ghi.fetches;
  await scheduler(server);
  eq([await quote(server), w.ghi.fetches - sent], [4055, 0], 'premium, fetches needed');
  w.nextDay();
  await scheduler(server);
  eq([w.ghi.refused, await quote(server)], [0, 4055], 'the next day');
});

await test('export from the previous release\'s files gives the same pairing', async () => {
  const w = await legacyWorld({ fetchedToday: true });
  const before = files(w.dir);
  const file = path.join(BASE, `handover${n}.json`);
  eq(tool(w, 'export', file).status, 0, 'exit');
  const server = new GxClient({ keyStore: new GxKeyStore(path.join(BASE, `server${n}`)) });
  fs.mkdirSync(server.keyStore.dir);
  fs.copyFileSync(file, path.join(server.keyStore.dir, 'gx-keystate.json'));
  eq([await quote(server), files(w.dir)], [4055, before], 'premium, this machine\'s files unchanged');
});

await test('export refuses to write into a repository that can be pushed, or over a file', async () => {
  const w = await world();
  await w.client.getCurrentPubKey();
  assert(tool(w, 'export', path.join(ROOT, 'state-copy.json')).status !== 0, 'a repository');
  assert(!fs.existsSync(path.join(ROOT, 'state-copy.json')), 'written into the repository');
  const file = path.join(BASE, `there${n}.json`);
  fs.writeFileSync(file, 'keep');
  assert(tool(w, 'export', file).status !== 0 && fs.readFileSync(file, 'utf8') === 'keep', 'overwritten');
});

await test('init: a fresh pair for a GHI reset, refused on a store that holds anything', async () => {
  const w = await world();
  assert(tool(w, 'init').status !== 0, 'a used store was accepted');
  fs.rmSync(w.dir, { recursive: true });
  const r = tool(w, 'init');
  eq(r.status, 0, r.stderr);
  assert(!/PRIVATE/.test(r.stdout), 'the private key was printed');
  w.ghi.A = w.ks.ncCurrent().publicKey; // GHI is given the printed key
  assert(r.stdout.includes(w.ghi.A.replace(/-----[A-Z ]+-----|\s/g, '')), 'the printed key is the stored one');
  await scheduler(w.process());
  eq([w.ghi.refused, await quote(w.client)], [0, 4055], 'refused, premium');
});

// ═════════════════════════════════════════════════════════════════════════════
heading('8. Nothing secret is logged');

await test('no private key and no appKey in any log line', () => {
  const all = logged.join('\n');
  assert(!/PRIVATE KEY/.test(all), 'private key');
  assert(!all.includes(APP_KEY), 'appKey');
  for (const w of worlds) {
    let keys = [];
    try { keys = w.ks.responseKeys(); } catch { /* a store a test damaged on purpose */ }
    for (const k of keys) assert(!all.includes(k.split('\n')[2]), 'private key body');
  }
});

for (const w of worlds) await w.ghi.close();
fs.rmSync(BASE, { recursive: true, force: true });
const failed = results.filter((r) => !r).length;
out(`\n${'═'.repeat(74)}\n  ${results.length - failed} passed, ${failed} failed\n`);
process.exit(failed ? 1 : 0);
