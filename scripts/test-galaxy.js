// ─────────────────────────────────────────────────────────────────────────────
// Galaxy Health (GHI, CBOS-GX V2) — offline test suite.
//
//   npm run test:galaxy
//
// Exercises every /galaxy-health route through the REAL Express app against a
// local mock of GHI's gateway that speaks GHI's actual wire format: it holds a
// "GHI" RSA keypair, RSA-OAEP-decrypts the apiKey header, verifies the checkSum,
// AES-256-GCM-decrypts requestData.encryptedData, and answers with a fresh
// apiKey wrapped in OUR public key, its checkSum, and an encrypted result —
// the same scheme GHI UAT answered with on 24–25 Nov 2026. No request leaves
// this machine: GX_BASE_URL points at the mock before any module reads config,
// the key store is a temporary directory, and the database is a closed port.
//
// Carries over what the working implementation's Jest suites proved
// (test/galaxy/gxAdapter, gxCrypto, gxKeyScheduler, gxMask, gxRoutes,
// gxDataDictionary in novacred-insurance-integrations) and adds what the
// migration itself must prove:
//
//   * the envelopes are the ones the SPA reads; GHI's names and the short
//     names reach the same handler; the /health alias serves them too
//   * an unconfigured deployment answers 503 naming the variables
//   * today's-key gate, the 3-a-day key-fetch quota, the ops-key guard
//   * no appKey, ops key, private key, PAN, mobile or e-mail is ever logged
//   * the other insurers' routers are still mounted and answering
//
// No test framework: this service has none. Exit 0 = all passed.
// ─────────────────────────────────────────────────────────────────────────────
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import nodeCrypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

// ── 1. GHI's keypair and the mock gateway (before any config is read) ───────

const ghiKeys = nodeCrypto.generateKeyPairSync('rsa', {
  modulusLength: 2048,
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
});

const handlers = new Map(); // path → (request) => reply
const received = [];        // every request the mock decrypted

function onGhi(opPath, handler) { handlers.set(opPath, handler); }

const mock = http.createServer((req, res) => {
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', async () => {
    const raw = Buffer.concat(chunks).toString('utf8');
    const entry = { path: req.url, headers: req.headers, raw };
    received.push(entry);
    const handler = handlers.get(req.url);
    if (!handler) { res.writeHead(404, { 'Content-Type': 'application/json' }); res.end('{}'); return; }
    try {
      const reply = await handler(entry);
      res.writeHead(reply.status ?? 200, { 'Content-Type': 'application/json', ...(reply.headers || {}) });
      res.end(typeof reply.body === 'string' ? reply.body : JSON.stringify(reply.body ?? {}));
    } catch (error) {
      res.writeHead(599, { 'Content-Type': 'text/plain' });
      res.end(`mock failure: ${error.message}`);
    }
  });
});
await new Promise((resolve) => mock.listen(0, '127.0.0.1', resolve));
const MOCK = `http://127.0.0.1:${mock.address().port}`;

// ── 2. Environment ──────────────────────────────────────────────────────────

const KEY_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'galaxy-keys-'));
const PAY_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'galaxy-payments-'));
const SECRETS = {
  appKey: 'TEST-APPKEY-6f1d0c2b9a8e7d6c5b4a',
  opsKey: 'test-gx-ops-key-1234',
  payClientId: 'GHI-PAYMENT-TEST',
  payClientSecret: 'test-pay-secret-9f8e7d6c5b4a3210',
  payClientId2: 'ghi.uat.caller@example.com',
  payClientSecret2: 'Second-Pass-7731',
  // Test values only (16 characters, like GHI's): never GHI's real Salt/IV.
  redirectSalt: 'TESTSALT12345678',
  redirectIv: 'TESTIV8765432109',
};
const PERSON = { pan: 'ABCDE1234F', mobile: '9876543210', email: 'asha.rao@example.com' };

Object.assign(process.env, {
  NODE_ENV: 'test',
  GX_BASE_URL: MOCK,
  GX_CHANNEL_ID: '2522',
  GX_APP_KEY: SECRETS.appKey,
  GX_GHI_STATIC_PUBLIC_KEY: ghiKeys.publicKey,
  GX_PRODUCER_CODE: 'PRODUCER-TEST',
  GX_CLIENT_IP: '203.0.113.7',
  GX_KEY_STORE_DIR: KEY_DIR,
  GX_KEY_SCHEDULER: 'false',
  // 00:00, so "today's key" does not depend on the hour the suite runs at.
  GX_KEY_REFRESH_AT: '00:00',
  GX_OPS_KEY: SECRETS.opsKey,
  GX_PAYMENT_CLIENT_ID: SECRETS.payClientId,
  GX_PAYMENT_CLIENT_SECRET: SECRETS.payClientSecret,
  GX_PAYMENT_CLIENT_ID_2: SECRETS.payClientId2,
  GX_PAYMENT_CLIENT_SECRET_2: SECRETS.payClientSecret2,
  GX_PAYMENT_AES_KEY: '',
  GX_PAYMENT_REDIRECT_SALT: SECRETS.redirectSalt,
  GX_PAYMENT_REDIRECT_IV: SECRETS.redirectIv,
  GX_PAYMENT_STORE_DIR: PAY_DIR,
  GX_PAYMENT_FRONTEND_RETURN_URL: 'https://uat-site.tommyandfurry.com/insurance/get-quote/health/galaxy-return',
  GX_PAYMENT_FRONTEND_RETURN_ORIGINS: 'https://uat-site.tommyandfurry.com',
  GX_MAX_RETRIES: '2',
  GX_RETRY_BASE_DELAY_MS: '1',
  GX_API_TIMEOUT_MS: '3000',
  GX_DEBUG: '0',
  GX_CORS_ORIGINS: '*',
  NIVABUPA_ALIAS_PREFIX: '/health',
  // A closed port: audit writes fail fast and are swallowed, and nothing can
  // reach a developer's real MySQL.
  NIVABUPA_DB_HOST: '127.0.0.1',
  NIVABUPA_DB_PORT: '1',
  NIVABUPA_DB_CONNECT_TIMEOUT_MS: '500',
});

// ── 3. Capture everything logged, to prove no secret or personal datum is printed

const VERBOSE = process.env.TEST_VERBOSE === '1';
const logged = [];
const original = { log: console.log, warn: console.warn, error: console.error };
for (const level of ['log', 'warn', 'error']) {
  console[level] = (...args) => {
    const line = args.map((a) => (typeof a === 'string' ? a : safeStringify(a))).join(' ');
    logged.push(line);
    if (VERBOSE) original[level](...args);
  };
}
function safeStringify(value) {
  try { return JSON.stringify(value); } catch { return String(value); }
}
const out = (...args) => original.log(...args);

// ── 4. The application ──────────────────────────────────────────────────────

const { default: config } = await import('../src/config/env.js');

// SAFETY: refuse to run unless the app really is on this suite's mock and temp
// folders. Config is read once, on first import, so anything that loads it
// earlier (a --import preload) keeps the real .env and the settings above are
// ignored. On 30 Nov 2026 that sent this suite to real GHI UAT and it rotated
// the real GHI keys.
if (config.galaxy.baseUrl !== MOCK || config.galaxy.keyStoreDir !== KEY_DIR || config.galaxy.payment.storeDir !== PAY_DIR) {
  original.error('REFUSED: src/config/env.js was loaded before this suite set its test environment. Nothing was run.');
  process.exit(2);
}

const { createApp } = await import('../src/app.js');
const { GxCrypto } = await import('../src/helpers/galaxyCrypto.helper.js');
const { GxKeyStore, pemBody, normalizePem } = await import('../src/services/galaxyKeyStore.service.js');
const { galaxyClient } = await import('../src/services/galaxyClient.service.js');
const { isTransient, startGxKeyScheduler } = await import('../src/services/galaxyKeyScheduler.service.js');
const { maskPersonalData, MASK } = await import('../src/helpers/galaxyMask.helper.js');
const dictionary = await import('../src/helpers/galaxyDictionary.helper.js');
const { istDate, istTime } = await import('../src/helpers/galaxyKeyDay.helper.js');
const { default: db } = await import('../src/db/index.js');

const gx = new GxCrypto();
const keyStore = new GxKeyStore(KEY_DIR);

const app = createApp();
const server = app.listen(0, '127.0.0.1');
await new Promise((resolve) => server.once('listening', resolve));
const APP = `http://127.0.0.1:${server.address().port}`;

async function call(method, urlPath, body, headers = {}) {
  const res = await fetch(`${APP}${urlPath}`, {
    method,
    headers: { ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...headers },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { json = null; }
  return { status: res.status, text, json };
}

// ── 5. GHI's side of the wire ───────────────────────────────────────────────

/** Opens a request the way GHI does: unwrap apiKey, verify checkSum, decrypt. */
function openRequest(entry, ghiPrivateKey = ghiKeys.privateKey) {
  const body = JSON.parse(entry.raw);
  const encData = body.requestData.encryptedData;
  const rawApiKey = gx.rsaDecryptApiKey(entry.headers.apikey, ghiPrivateKey);
  if (!gx.verifyChecksum(rawApiKey, encData, entry.headers.checksum)) throw new Error('request checkSum mismatch');
  return gx.aesDecrypt(encData, rawApiKey);
}

/** GHI's encrypted answer: fresh apiKey wrapped with OUR current public key. */
function ghiReply(plaintext, { statusCode = '200', statusDescription = 'OK', requestUID = 'ghi-uid', tamper, ncPublicKey } = {}) {
  const respApiKey = gx.generateApiKey();
  const encryptedData = gx.aesEncrypt(typeof plaintext === 'string' ? plaintext : JSON.stringify(plaintext), respApiKey);
  const headers = {
    apiKey: gx.rsaEncryptApiKey(respApiKey, ncPublicKey || keyStore.ncCurrent().publicKey),
    checkSum: gx.checksum(respApiKey, encryptedData),
  };
  if (tamper) tamper(headers);
  return { status: 200, headers, body: { statusCode, statusDescription, requestUID, results: [{ encryptedData }] } };
}

/** Today's GHI key in the store, received now (the mock's public key). */
function seedTodaysKey() {
  keyStore.setGhiCurrent(ghiKeys.publicKey, new Date());
}

// ── 6. Runner ───────────────────────────────────────────────────────────────

const results = [];
let section = '';
function heading(name) {
  section = name;
  out(`\n── ${name} ${'─'.repeat(Math.max(0, 62 - name.length))}`);
}
function assert(condition, message) {
  if (!condition) throw new Error(message);
}
function eq(actual, expected, message) {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a !== e) throw new Error(`${message}\n  expected ${e}\n  got      ${a}`);
}
async function test(name, fn) {
  try {
    const note = await fn();
    results.push({ section, name, ok: true });
    out(`  ✓ ${name}${note ? `  (${note})` : ''}`);
  } catch (error) {
    results.push({ section, name, ok: false, error: error.stack || String(error) });
    out(`  ✗ ${name}\n      ${String(error.message).split('\n').join('\n      ')}`);
  }
}
const sentSince = (n) => received.slice(n);

const QUOTE_BODY = {
  applicationNumber: '17640000000000123',
  basicDetails: {
    proposerPinCode: '600019', intermediaryName: 'NovaCred', plan: 'STANDARD', planType: 'IND', policyTenure: '1Y',
    premiumFrequency: 'B', sourceCode: 'SLLRPORT', typeOfBusiness: 'NB', quoteStartDate: '2026-11-25',
    numberOfMembers: '1', policyStartDate: '2026-11-25', quoteExpiryDate: '2027-11-24', pedBuyBack: 'NA',
  },
  members: [{
    memberDetails: {
      memberId: '0', age: '34', applicableSumInsured: '500000', gender: 'F', relationship: '24',
      dateOfBirth: '1992-04-15', whetherAnNRI: 'N', deductibleOptions: 'NA', deductiblePerClaim: 'NA',
    },
    covers: [{ coverCode: 'PPN', coverName: null, coverAttribute: null }],
  }],
};
const QUOTE_ANSWER = [{
  planCode: 'STANDARD', premiumFrequency: 'B', sourceName: 'SLLRPORT', policyStatus: 'QUOTE',
  quotePremiumDetails: {
    tenureOptions: [{
      policyTenure: '1Y',
      premiumOptions: [
        { frequency: 'E', basePremium: '3436.44', tax: '618.56', premiumAfterTax: '4055.00' },
        { frequency: 'B', basePremium: '3436.44', tax: '618.56', premiumAfterTax: '4055.00' },
      ],
    }],
  },
}];

// ═════════════════════════════════════════════════════════════════════════════
heading('A. Crypto primitives (unchanged from the working implementation)');

await test('AES-256-GCM packs [32][IV(32)][ciphertext][tag(16)] and round-trips', () => {
  const key = gx.generateApiKey();
  assert(key.length === 32, 'apiKey is 32 characters');
  const enc = gx.aesEncrypt('{"a":"ü ₹"}', key);
  const buf = Buffer.from(enc, 'base64');
  eq(buf[0], 32, 'first byte is the IV length');
  eq(buf.length, 1 + 32 + Buffer.byteLength('{"a":"ü ₹"}') + 16, 'packed length');
  eq(gx.aesDecrypt(enc, key), '{"a":"ü ₹"}', 'round trip');
});

await test('a tampered ciphertext fails the GCM tag (CRYPTO_ERROR)', () => {
  const key = gx.generateApiKey();
  const buf = Buffer.from(gx.aesEncrypt('payload', key), 'base64');
  buf[40] ^= 0xff;
  try { gx.aesDecrypt(buf.toString('base64'), key); } catch (e) { eq(e.code, 'CRYPTO_ERROR', 'code'); return; }
  throw new Error('decrypted a tampered payload');
});

await test('RSA-OAEP-SHA256 wraps the apiKey for GHI and only GHI\'s private key opens it', () => {
  const key = gx.generateApiKey();
  const wrapped = gx.rsaEncryptApiKey(key, ghiKeys.publicKey);
  eq(nodeCrypto.privateDecrypt({ key: ghiKeys.privateKey, padding: nodeCrypto.constants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha256' }, Buffer.from(wrapped, 'base64')).toString(), key, 'OAEP SHA-256 / MGF1-SHA256');
});

await test('checkSum = SHA-256(rawApiKey + encryptedData), verified in constant time', () => {
  const sum = gx.checksum('K'.repeat(32), 'DATA');
  eq(sum, nodeCrypto.createHash('sha256').update(`${'K'.repeat(32)}DATA`).digest('hex'), 'hash');
  assert(gx.verifyChecksum('K'.repeat(32), 'DATA', sum), 'verifies');
  assert(!gx.verifyChecksum('K'.repeat(32), 'DATA', `${sum.slice(0, -1)}0`), 'rejects a changed sum');
  assert(!gx.verifyChecksum('K'.repeat(32), 'DATA', undefined), 'rejects a missing sum');
});

await test('GH-CLIENT-CONTEXT is base64(ROT47(base64(JSON))) and decodes back', () => {
  const ctx = { requestUID: '2522-x', channelID: '2522' };
  eq(gx.decodeClientContext(gx.buildClientContext(ctx)), ctx, 'round trip');
  eq(GxCrypto.rot47(GxCrypto.rot47('abcXYZ019+/=')), 'abcXYZ019+/=', 'ROT47 is its own inverse');
});

await test('pemBody gives the bare one-line SPKI body GHI wants; normalizePem wraps it back', () => {
  const body = pemBody(ghiKeys.publicKey);
  assert(!body.includes('BEGIN') && !/\s/.test(body), 'bare base64');
  eq(nodeCrypto.createPublicKey(normalizePem(body)).export({ type: 'spki', format: 'pem' }), ghiKeys.publicKey, 'same key');
});

await test('IST key day: 05:05 IST on 25 Nov is 23:35 UTC on 24 Nov', () => {
  eq(istTime('05:05', new Date('2026-11-25T06:00:00Z')).toISOString(), '2026-11-24T23:35:00.000Z', 'instant');
  eq(istDate(new Date('2026-11-24T19:00:00Z')), '2026-11-25', 'IST date after 18:30 UTC');
});

// ═════════════════════════════════════════════════════════════════════════════
heading('B. Today\'s-key gate (GHI mail, 29 Oct 2026)');

await test('no key received today → 503 CONFIG_ERROR and nothing is sent to GHI', async () => {
  keyStore.setGhiCurrent(ghiKeys.publicKey, new Date(Date.now() - 2 * 86400000));
  const before = received.length;
  const r = await call('POST', '/galaxy-health/quickQuote', QUOTE_BODY);
  eq(r.status, 503, 'status');
  eq(r.json?.error?.code, 'CONFIG_ERROR', 'code');
  assert(/has not been fetched yet/.test(r.json.error.message), r.json.error.message);
  eq(sentSince(before).length, 0, 'requests sent');
});

await test('config/test reports the missing key as 503, with dates and counts only', async () => {
  const r = await call('GET', '/galaxy-health/config/test');
  eq(r.status, 503, 'status');
  eq(r.json.configured, true, 'configured');
  eq(r.json.keys.todaysGhiKey, false, 'today\'s key');
  assert(!r.text.includes(SECRETS.appKey) && !r.text.includes(SECRETS.opsKey), 'no secret in the body');
  assert(!r.text.includes('BEGIN'), 'no key material in the body');
});

seedTodaysKey();

// ═════════════════════════════════════════════════════════════════════════════
heading('C. quickQuote');

let quoteEntry = null;
onGhi('/cbosgx-quote/api/v2/quickQuote', (entry) => {
  quoteEntry = { ...entry, plaintext: openRequest(entry) };
  return ghiReply(QUOTE_ANSWER, { requestUID: entry.headers.requestuid });
});

await test('POST /galaxy-health/quickQuote → 200, the working implementation\'s envelope', async () => {
  const r = await call('POST', '/galaxy-health/quickQuote', QUOTE_BODY);
  eq(r.status, 200, `status ${r.text.slice(0, 300)}`);
  eq([r.json.ok, r.json.provider, r.json.operation], [true, 'galaxy', 'getQuote'], 'envelope');
  eq(r.json.data.summary.options.map((o) => [o.policyTenure, o.frequency, o.premiumAfterTax]), [['1Y', 'E', 4055], ['1Y', 'B', 4055]], 'summary');
  eq(r.json.data.planCode, 'STANDARD', 'the decrypted quote is kept beside the summary');
  assert(/^2522-[0-9a-f-]{36}$/.test(r.json.meta.requestUID), `meta.requestUID ${r.json.meta.requestUID}`);
});

await test('GHI received the caller\'s body, with productCode and GX_PRODUCER_CODE filled in', () => {
  const sent = JSON.parse(quoteEntry.plaintext);
  eq(sent.productCode, 'GXGLXYMRVL', 'productCode default');
  eq(sent.basicDetails.producerCode, 'PRODUCER-TEST', 'producerCode from GX_PRODUCER_CODE');
  eq(sent.members, QUOTE_BODY.members, 'members verbatim');
  eq(sent.applicationNumber, QUOTE_BODY.applicationNumber, 'applicationNumber verbatim');
});

await test('headers: Basic appKey, Galaxy-NovaCred, requestUID, GH-CLIENT-CONTEXT', () => {
  const h = quoteEntry.headers;
  eq(h.authorization, `Basic ${SECRETS.appKey}`, 'Authorization');
  eq(h['user-agent'], 'Galaxy-NovaCred', 'User-Agent');
  const ctx = gx.decodeClientContext(h['gh-client-context']);
  eq([ctx.channelID, ctx.clientIp, ctx.srcSystemName, ctx.requestUID], ['2522', '203.0.113.7', 'NovaCred', h.requestuid], 'context');
});

await test('GHI\'s bare success body (no requestUID) → meta.requestUID is the one we sent', async () => {
  onGhi('/cbosgx-quote/api/v2/quickQuote', (entry) => {
    quoteEntry = { ...entry, plaintext: openRequest(entry) };
    const reply = ghiReply(QUOTE_ANSWER);
    return { ...reply, body: { results: reply.body.results } };
  });
  const r = await call('POST', '/galaxy-health/quickQuote', QUOTE_BODY);
  eq(r.status, 200, 'status');
  eq(r.json.meta.requestUID, quoteEntry.headers.requestuid, 'meta.requestUID');
  onGhi('/cbosgx-quote/api/v2/quickQuote', (entry) => {
    quoteEntry = { ...entry, plaintext: openRequest(entry) };
    return ghiReply(QUOTE_ANSWER, { requestUID: entry.headers.requestuid });
  });
});

await test('a producerCode the caller sent is kept', async () => {
  await call('POST', '/galaxy-health/quickQuote', { ...QUOTE_BODY, basicDetails: { ...QUOTE_BODY.basicDetails, producerCode: 'CALLER-CODE' } });
  eq(JSON.parse(quoteEntry.plaintext).basicDetails.producerCode, 'CALLER-CODE', 'producerCode');
});

await test('the short name and the /health alias reach the same handler', async () => {
  for (const p of ['/galaxy-health/quote', '/health/galaxy-health/quickQuote', '/health/galaxy-health/quote']) {
    const r = await call('POST', p, QUOTE_BODY);
    eq([r.status, r.json?.operation], [200, 'getQuote'], p);
  }
});

await test('journeyId / resumeToken are stripped before the body is encrypted for GHI', async () => {
  await call('POST', '/galaxy-health/quickQuote', { ...QUOTE_BODY, journeyId: 'j-1', resumeToken: 'r-1' });
  const sent = JSON.parse(quoteEntry.plaintext);
  assert(!('journeyId' in sent) && !('resumeToken' in sent), 'journey fields reached GHI');
});

await test('a body without members → 400 VALIDATION_ERROR naming it, nothing sent', async () => {
  const before = received.length;
  const r = await call('POST', '/galaxy-health/quickQuote', { applicationNumber: '1', basicDetails: {} });
  eq(r.status, 400, 'status');
  eq(r.json.error.code, 'VALIDATION_ERROR', 'code');
  eq(r.json.error.details.missing, ['members'], 'missing');
  eq(sentSince(before).length, 0, 'requests sent');
});

await test('GHI\'s 25 Nov 500: statusCode "500" with an encrypted [{"members":[]}] → 502, detail decrypted', async () => {
  onGhi('/cbosgx-quote/api/v2/quickQuote', (entry) => ghiReply([{ members: [] }], {
    statusCode: '500', statusDescription: 'Internal Server Error', requestUID: entry.headers.requestuid,
  }));
  const r = await call('POST', '/galaxy-health/quickQuote', QUOTE_BODY);
  eq(r.status, 502, 'status');
  eq(r.json.error.code, 'UPSTREAM_ERROR', 'code');
  eq(r.json.error.message, 'GX quickQuote failed: Internal Server Error', 'message');
  eq(r.json.error.details.ghiResponse, [{ members: [] }], 'decrypted GHI detail');
  assert(/^2522-/.test(r.json.error.details.requestUID), 'requestUID for GHI support');
});

await test('GHI\'s decrypted error detail is masked before it reaches the caller', async () => {
  onGhi('/cbosgx-quote/api/v2/quickQuote', () => ghiReply(
    { message: `PAN ${PERSON.pan} invalid`, mobileNo: PERSON.mobile, emailId: PERSON.email, code: 'CBOS-GXQUT-5001' },
    { statusCode: 'CBOS-GXQUT-5001', statusDescription: `Bad request for ${PERSON.email}` },
  ));
  const r = await call('POST', '/galaxy-health/quickQuote', QUOTE_BODY);
  eq(r.status, 502, 'status');
  const d = r.json.error.details.ghiResponse;
  eq([d.mobileNo, d.emailId, d.code], [MASK, MASK, 'CBOS-GXQUT-5001'], 'masked keys, codes kept');
  eq(d.message, `PAN ${MASK} invalid`, 'PAN in free text masked');
  assert(!r.text.includes(PERSON.pan) && !r.text.includes(PERSON.email), 'personal data in the response');
});

await test('a response checkSum that does not match → 502 PARSE_ERROR', async () => {
  onGhi('/cbosgx-quote/api/v2/quickQuote', () => ghiReply(QUOTE_ANSWER, { tamper: (h) => { h.checkSum = '0'.repeat(64); } }));
  const r = await call('POST', '/galaxy-health/quickQuote', QUOTE_BODY);
  eq([r.status, r.json.error.code], [502, 'PARSE_ERROR'], 'status/code');
  assert(/checkSum does not match/.test(r.json.error.message), r.json.error.message);
});

await test('a response apiKey wrapped for someone else\'s key → 502 PARSE_ERROR', async () => {
  const stranger = nodeCrypto.generateKeyPairSync('rsa', { modulusLength: 2048, publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });
  onGhi('/cbosgx-quote/api/v2/quickQuote', () => ghiReply(QUOTE_ANSWER, { ncPublicKey: stranger.publicKey }));
  const r = await call('POST', '/galaxy-health/quickQuote', QUOTE_BODY);
  eq([r.status, r.json.error.code], [502, 'PARSE_ERROR'], 'status/code');
});

await test('GHI HTTP 500 → 502 with httpStatus, not retried', async () => {
  let hits = 0;
  onGhi('/cbosgx-quote/api/v2/quickQuote', () => { hits += 1; return { status: 500, body: { message: 'boom' } }; });
  const r = await call('POST', '/galaxy-health/quickQuote', QUOTE_BODY);
  eq([r.status, r.json.error.code, r.json.error.details.httpStatus, hits], [502, 'UPSTREAM_ERROR', 500, 1], 'status/code/httpStatus/hits');
});

await test('GHI 503 is retried (GX_MAX_RETRIES=2 → 3 attempts), then 502', async () => {
  let hits = 0;
  onGhi('/cbosgx-quote/api/v2/quickQuote', () => { hits += 1; return { status: 503, body: {} }; });
  const r = await call('POST', '/galaxy-health/quickQuote', QUOTE_BODY);
  eq([r.status, r.json.error.code, hits], [502, 'UPSTREAM_ERROR', 3], 'status/code/hits');
});

await test('a 503 that recovers on the retry → 200', async () => {
  let hits = 0;
  onGhi('/cbosgx-quote/api/v2/quickQuote', () => { hits += 1; return hits === 1 ? { status: 503, body: {} } : ghiReply(QUOTE_ANSWER); });
  const r = await call('POST', '/galaxy-health/quickQuote', QUOTE_BODY);
  eq([r.status, hits], [200, 2], 'status/hits');
});

// ═════════════════════════════════════════════════════════════════════════════
heading('D. saveFullProposal and createOrder');

const PROPOSAL_BODY = {
  refId: '', flag: 'C', productCode: 'GALMARVEL', policyBranch: '33501',
  basicdetailAttribute: [{ producerCode: 'GHI00000001', hniCustomer: 'N', applicationNumberEntry1: '17640000000000999' }],
  relations: [{ party: { partyDetails: [{ panNo: PERSON.pan, fatherName: 'Test Father' }] } }],
  members: [{ riskid: 0, memberDetails: [{ relationship: '24' }] }],
};
let proposalPlain = null;
onGhi('/cbosgx-rpolicy/api/v2/saveFullProposal', (entry) => {
  proposalPlain = openRequest(entry);
  return ghiReply([{ proposalNumber: 'Q1127', refId: 'REF-1', proposerPartyCode: 'PHI1', pemiumDetails: { premiumDetails: [{ netPremium: '4055.0' }] } }]);
});

await test('POST /galaxy-health/saveFullProposal → 200, GHI\'s decrypted answer as data', async () => {
  const r = await call('POST', '/galaxy-health/saveFullProposal', PROPOSAL_BODY);
  eq([r.status, r.json.operation], [200, 'createProposal'], `status ${r.text.slice(0, 200)}`);
  eq(r.json.data[0].proposalNumber, 'Q1127', 'proposal number');
  // { productCode: default, ...body }, as the working implementation built it: same content, productCode first.
  eq(JSON.parse(proposalPlain), { productCode: 'GALMARVEL', ...PROPOSAL_BODY }, 'body reached GHI verbatim (GALMARVEL kept)');
});

await test('/galaxy-health/proposal is the same handler', async () => {
  const r = await call('POST', '/galaxy-health/proposal', PROPOSAL_BODY);
  eq([r.status, r.json.operation], [200, 'createProposal'], 'status/operation');
});

const ORDER_BODY = {
  refId: 'REF-1', txnAmount: '405500', txnCurr: 'INR', referenceNo: 'Q1127', firstName: 'Asha', lastName: 'Rao',
  mobileNo: `+91${PERSON.mobile}`, emailId: PERSON.email, orderType: '01', partyCode: '', partyType: '', customerId: 'PHI1',
};
let orderPlain = null;
onGhi('/cbosgx-rpolicy/api/v2/createOrder', (entry) => {
  orderPlain = openRequest(entry);
  return ghiReply([{ returnUrl: 'https://uat-pay.example/cbospay-collections/order?orderid=abc', orderId: 'ORDER-1', expireDateTime: '2026-11-26 10:00:00' }]);
});

await test('POST /galaxy-health/createOrder → 200 with returnUrl and orderId (extractOrder)', async () => {
  const r = await call('POST', '/galaxy-health/createOrder', ORDER_BODY);
  eq([r.status, r.json.operation], [200, 'issuePolicy'], `status ${r.text.slice(0, 200)}`);
  eq([r.json.data.returnUrl, r.json.data.orderId], ['https://uat-pay.example/cbospay-collections/order?orderid=abc', 'ORDER-1'], 'order');
  eq(JSON.parse(orderPlain), ORDER_BODY, 'body reached GHI verbatim');
});

await test('/galaxy-health/issue is the same handler', async () => {
  const r = await call('POST', '/galaxy-health/issue', ORDER_BODY);
  eq([r.status, r.json.operation], [200, 'issuePolicy'], 'status/operation');
});

await test('createOrder without refId / txnAmount → 400 naming them, nothing sent', async () => {
  const before = received.length;
  const r = await call('POST', '/galaxy-health/createOrder', { txnCurr: 'INR', firstName: 'A', orderType: '01' });
  eq([r.status, r.json.error.code], [400, 'VALIDATION_ERROR'], 'status/code');
  eq(r.json.error.details.missing, ['refId', 'txnAmount'], 'missing');
  eq(sentSince(before).length, 0, 'requests sent');
});

await test('documents: upload / download / search reach GHI\'s utils paths', async () => {
  for (const [route, op] of [['uploadDocument', 'uploadDocument'], ['downloadDocument', 'downloadDocument'], ['searchDocument', 'searchDocument']]) {
    onGhi(`/cbosgx-utils/api/v2/${op}`, () => ghiReply([{ ok: op }]));
    const r = await call('POST', `/galaxy-health/${route}`, { documentId: 'D1' });
    eq([r.status, r.json.operation, r.json.data[0].ok], [200, op, op], route);
  }
});

// ═════════════════════════════════════════════════════════════════════════════
heading('E. Ops: key rotation (X-Ops-Key, 3 fetches a day)');

const nextGhiKeys = nodeCrypto.generateKeyPairSync('rsa', { modulusLength: 2048, publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });
let keyFetchPlain = null;
onGhi('/cbosgx-sec/api/v2/getCurrentPubKey', (entry) => {
  keyFetchPlain = openRequest(entry);
  // GHI UAT answered with our CURRENT key A (28 Oct 2026), bare: results only.
  const reply = ghiReply(pemBody(nextGhiKeys.publicKey));
  return { ...reply, body: { results: reply.body.results } };
});

for (const route of ['getCurrentPubKey', 'getNextPubKey', 'rotateKeys']) {
  await test(`ops/${route} without the key → 401, nothing sent`, async () => {
    const before = received.length;
    const r = await call('POST', `/galaxy-health/ops/${route}`, {});
    eq([r.status, r.json.error.code], [401, 'UNAUTHORIZED'], 'status/code');
    eq(sentSince(before).length, 0, 'requests sent');
  });
}

await test('a wrong key → 401', async () => {
  const r = await call('POST', '/galaxy-health/ops/getCurrentPubKey', {}, { 'X-Ops-Key': `${SECRETS.opsKey.slice(0, -1)}X` });
  eq(r.status, 401, 'status');
});

await test('switched off (503) while GX_OPS_KEY is unset', async () => {
  config.galaxy.opsKey = '';
  try {
    const r = await call('POST', '/galaxy-health/ops/getCurrentPubKey', {}, { 'X-Ops-Key': 'anything' });
    eq(r.status, 503, 'status');
    assert(/GX_OPS_KEY is not set/.test(r.json.error.message), r.json.error.message);
  } finally {
    config.galaxy.opsKey = SECRETS.opsKey;
  }
});

await test('ops/keys needs the key too, and shows fingerprints only', async () => {
  const refused = await call('GET', '/galaxy-health/ops/keys');
  eq([refused.status, refused.json.error.code], [401, 'UNAUTHORIZED'], 'without the key');
  const before = received.length;
  const r = await call('GET', '/galaxy-health/ops/keys', undefined, { 'X-Ops-Key': SECRETS.opsKey });
  eq([r.status, r.json.data.ghi.todaysKey, r.json.data.novacred.current.privateKeyMatches], [200, true, true], 'content');
  assert(!/BEGIN|PRIVATE/.test(r.text) && ![SECRETS.appKey, SECRETS.opsKey].some((s) => r.text.includes(s)), 'a secret in the body');
  eq(sentSince(before).length, 0, 'requests sent');
});

// The fetches below are the day's: until now the store only had yesterday's key.
keyStore.setGhiCurrent(ghiKeys.publicKey, new Date(Date.now() - 86400000));

await test('getCurrentPubKey sends our NEW key B (bare SPKI), stores GHI\'s key, rotates ours, counts 1', async () => {
  const oldNc = keyStore.ncCurrent();
  const r = await call('POST', '/galaxy-health/ops/getCurrentPubKey', {}, { 'X-Ops-Key': SECRETS.opsKey });
  eq([r.status, r.json.operation], [200, 'refreshCurrentKey'], `status ${r.text.slice(0, 300)}`);
  assert(!keyFetchPlain.includes('BEGIN') && !/\s/.test(keyFetchPlain), 'payload is bare base64');
  const nowNc = keyStore.ncCurrent();
  eq(pemBody(nowNc.publicKey), keyFetchPlain, 'the key sent became our current key');
  eq(keyStore.ncPrev().publicKey, oldNc.publicKey, 'the replaced key is kept as nc-prev');
  eq(pemBody(keyStore.ghiCurrent()), pemBody(nextGhiKeys.publicKey), 'GHI\'s returned key stored');
  eq(keyStore.keyFetchesOn(), 1, 'fetches counted');
  assert(keyStore.hasGhiKeyFor(new Date(), '00:00'), 'today\'s key present');
});

await test('business calls then use GHI\'s new key', async () => {
  onGhi('/cbosgx-quote/api/v2/quickQuote', (entry) => { openRequest(entry, nextGhiKeys.privateKey); return ghiReply(QUOTE_ANSWER); });
  const r = await call('POST', '/galaxy-health/quickQuote', QUOTE_BODY);
  eq(r.status, 200, `status ${r.text.slice(0, 200)}`);
});

await test('the 4th key fetch of the IST day → 503, nothing sent', async () => {
  keyStore.update((s) => { s.fetches = { istDate: istDate(), count: 3 }; });
  const before = received.length;
  const r = await call('POST', '/galaxy-health/ops/getCurrentPubKey', {}, { 'X-Ops-Key': SECRETS.opsKey });
  eq([r.status, r.json.error.code], [503, 'CONFIG_ERROR'], 'status/code');
  assert(/key fetches .* are used/.test(r.json.error.message), r.json.error.message);
  eq(sentSince(before).length, 0, 'requests sent');
});

await test('a key fetch is never retried, even on a 503', async () => {
  keyStore.update((s) => { s.fetches = { istDate: istDate(), count: 1 }; });
  let hits = 0;
  onGhi('/cbosgx-sec/api/v2/getCurrentPubKey', () => { hits += 1; return { status: 503, body: {} }; });
  const r = await call('POST', '/galaxy-health/ops/getCurrentPubKey', {}, { 'X-Ops-Key': SECRETS.opsKey });
  eq([r.status, hits, keyStore.keyFetchesOn()], [502, 1, 2], 'status/hits/counted');
});

await test('rotateKeys with no ghi-next → promoted false', async () => {
  const r = await call('POST', '/galaxy-health/ops/rotateKeys', {}, { 'X-Ops-Key': SECRETS.opsKey });
  eq([r.status, r.json.data.promoted], [200, false], 'status/promoted');
});

// ═════════════════════════════════════════════════════════════════════════════
heading('F. Key scheduler');

await test('isTransient: timeout, network failure and 5xx yes; GHI error envelope and 4xx no', () => {
  eq(isTransient({ code: 'TIMEOUT_ERROR' }), true, 'timeout');
  eq(isTransient({ code: 'UPSTREAM_ERROR', details: { errorCode: 'ECONNRESET' } }), true, 'network');
  eq(isTransient({ code: 'UPSTREAM_ERROR', details: { status: 503 } }), true, 'exhausted 503');
  eq(isTransient({ code: 'UPSTREAM_ERROR', details: { httpStatus: 500 } }), true, 'HTTP 500');
  eq(isTransient({ code: 'UPSTREAM_ERROR', details: { statusCode: 'CBOS-GXSEC-401' } }), false, 'GHI envelope');
  eq(isTransient({ code: 'UPSTREAM_ERROR', details: { httpStatus: 401 } }), false, '401');
  eq(isTransient({ code: 'PARSE_ERROR' }), false, 'parse');
});

await test('with today\'s key present it fetches nothing and waits for tomorrow', async () => {
  seedTodaysKey();
  const before = received.length;
  const s = startGxKeyScheduler(galaxyClient(), { at: '00:00', retryMinutes: 15 });
  await new Promise((resolve) => setTimeout(resolve, 50));
  s.stop();
  eq(sentSince(before).length, 0, 'requests sent');
});

await test('a bad GX_KEY_REFRESH_AT fails at start-up', () => {
  try { startGxKeyScheduler(galaxyClient(), { at: '5:5' }); } catch (e) { eq(e.code, 'CONFIG_ERROR', 'code'); return; }
  throw new Error('started with a bad time');
});

// ═════════════════════════════════════════════════════════════════════════════
heading('G. GHI\'s Marvel data dictionary (GALMARVEL_Data_Dictionary.ods)');

await test('the transcription is GHI\'s file (sha256 recorded) and indexes Marvel\'s codes', () => {
  eq(dictionary.SOURCE.sha256, '24226773686124c9925b0c9d4c9d30353f447e04be06c3cefd43d157d7b5c8e7', 'source sha256');
  eq(dictionary.codes('applicableSumInsured'), ['500000', '750000', '1000000', '1500000', '2000000', '2500000', '10000000', '20000000'], 'sum insured');
  eq(dictionary.codes('familySize').sort(), ['1A+1C', '1A+2C', '1A+3C', '2A', '2A+1C', '2A+2C', '2A+3C'], 'family sizes');
  eq(dictionary.find('memberRelationship', '24').name, 'Self', 'Self = 24');
  eq(dictionary.find('nomineeRelationship', '13').name, 'Spouse', 'nominee Spouse = 13');
  eq(dictionary.find('occupation', '1045').name, 'Private Sector - Service', 'occupation 1045');
  eq(dictionary.find('cover', 'PPN').name, 'Preferred Partner Network', 'cover code from Attribute Name');
});

await test('checkQuickQuote: the SPA\'s body is clean; missing deductibles and unlisted codes are reported', () => {
  eq(dictionary.checkQuickQuote({ productCode: 'GXGLXYMRVL', ...QUOTE_BODY }), { missing: [], notInDictionary: [] }, 'clean body');
  const m = { ...QUOTE_BODY.members[0], memberDetails: { ...QUOTE_BODY.members[0].memberDetails, relationship: '99' } };
  delete m.memberDetails.deductibleOptions;
  const r = dictionary.checkQuickQuote({ productCode: 'GXGLXYMRVL', ...QUOTE_BODY, members: [m] });
  eq(r.missing, ['members[0].memberDetails.deductibleOptions'], 'missing');
  eq(r.notInDictionary.map((x) => [x.field, x.value]), [['members[0].memberDetails.relationship', '99']], 'not in dictionary');
});

await test('the pre-flight is information only: an unlisted code is still sent to GHI', async () => {
  onGhi('/cbosgx-quote/api/v2/quickQuote', (entry) => { quoteEntry = { plaintext: openRequest(entry, nextGhiKeys.privateKey) }; return ghiReply(QUOTE_ANSWER); });
  keyStore.setGhiCurrent(nextGhiKeys.publicKey, new Date());
  const body = { ...QUOTE_BODY, basicDetails: { ...QUOTE_BODY.basicDetails, planType: 'ODD' } };
  const r = await call('POST', '/galaxy-health/quickQuote', body);
  eq(r.status, 200, 'status');
  eq(JSON.parse(quoteEntry.plaintext).basicDetails.planType, 'ODD', 'sent as given');
  assert(logged.some((l) => l.includes('quickQuote pre-flight')), 'pre-flight logged');
});

// ═════════════════════════════════════════════════════════════════════════════
heading('H. Masking, configuration and the other insurers');

await test('maskPersonalData keeps codes and structure, replaces personal data', () => {
  const masked = maskPersonalData({ firstName: 'Asha', panNo: PERSON.pan, statusCode: '200', nested: [{ mobileNo: PERSON.mobile, addressLine1: 'x' }], note: `call ${PERSON.mobile}` });
  eq(masked, { firstName: MASK, panNo: MASK, statusCode: '200', nested: [{ mobileNo: MASK, addressLine1: MASK }], note: `call ${MASK}` }, 'masked');
});

await test('config/test → 200 when configured with today\'s key; no values in it', async () => {
  const r = await call('GET', '/galaxy-health/config/test');
  eq([r.status, r.json.ok, r.json.keys.todaysGhiKey, r.json.opsRoutesEnabled], [200, true, true, true], 'status/ok/key/ops');
  for (const v of [SECRETS.appKey, SECRETS.opsKey, 'BEGIN', 'PRODUCER-TEST']) assert(!r.text.includes(v), `${v} appeared`);
});

await test('unconfigured → every business route answers 503 naming the variables', async () => {
  const saved = { ...config.galaxy };
  Object.assign(config.galaxy, { baseUrl: null, channelId: null, appKey: null, ghiStaticPublicKey: null });
  try {
    for (const p of ['quickQuote', 'saveFullProposal', 'createOrder', 'searchDocument']) {
      const r = await call('POST', `/galaxy-health/${p}`, {});
      eq([r.status, r.json.error.code], [503, 'CONFIG_ERROR'], p);
      eq(r.json.error.details.missing, ['GX_BASE_URL', 'GX_CHANNEL_ID', 'GX_APP_KEY', 'GX_GHI_STATIC_PUBLIC_KEY'], `${p} missing`);
    }
  } finally {
    Object.assign(config.galaxy, saved);
  }
});

await test('an unknown /galaxy-health path → 404 envelope, not another router', async () => {
  const r = await call('POST', '/galaxy-health/getDomain', {});
  eq(r.status, 404, 'status');
  assert(/Route not found/.test(r.text), r.text);
});

await test('the other insurers\' routers are still mounted', async () => {
  for (const p of ['/chola-ms/config/test', '/icici-lombard/config/test', '/future-generali/config/test', '/iffcotokio/config/test']) {
    const r = await call('GET', p);
    assert(r.status !== 404, `${p} answered 404`);
  }
  eq((await call('GET', '/healthz')).status, 200, '/healthz');
});

// ═════════════════════════════════════════════════════════════════════════════
heading('P. Payment: token API, callback, redirect, status');

const FRONT = 'https://uat-site.tommyandfurry.com/insurance/get-quote/health/galaxy-return';
let orderSeq = 0;
let lastOrderPlain = null;
onGhi('/cbosgx-rpolicy/api/v2/createOrder', (entry) => {
  lastOrderPlain = JSON.parse(openRequest(entry, nextGhiKeys.privateKey));
  orderSeq += 1;
  return ghiReply([{ returnUrl: `https://uat-pay.example/cbospay-collections/order?orderid=x${orderSeq}`, orderId: `2522261125TEST${orderSeq}`, expireDateTime: '2026-11-26 10:00:00' }]);
});
const newOrder = async (extra = {}) => {
  const r = await call('POST', '/galaxy-health/createOrder', { ...ORDER_BODY, referenceNo: `Q-PAY-${orderSeq + 1}`, frontendReturnUrl: FRONT, ...extra });
  assert(r.status === 200, `createOrder ${r.status} ${r.text.slice(0, 200)}`);
  return r.json.data.orderId;
};
/** GHI's result as an API-style envelope: AES with a fresh key wrapped for OUR public key. */
const envelopeOf = (fields) => {
  const key = gx.generateApiKey();
  const encryptedData = gx.aesEncrypt(JSON.stringify(fields), key);
  return { encryptedData, apiKey: gx.rsaEncryptApiKey(key, keyStore.ncCurrent().publicKey), checkSum: gx.checksum(key, encryptedData) };
};
const resultFor = (orderId, status, extra = {}) => ({
  proposalNo: 'Q1127', payment_id: 'PAY-1', currency: 'INR', datetime: '2026-11-25 16:20:00.000',
  order_id: orderId, status, amount: '4055.00', bank_ref_no: 'RRN-1', ...extra,
});
const statusOf = async (orderId) => (await call('GET', `/galaxy-health/payment/status/${orderId}`)).json?.data;
const captures = () => (fs.existsSync(path.join(PAY_DIR, 'captures')) ? fs.readdirSync(path.join(PAY_DIR, 'captures')).sort() : []);
let token = null;

await test('token API: JSON client credentials → Bearer token (1 h)', async () => {
  const r = await call('POST', '/galaxy-health/payment/token', { clientId: SECRETS.payClientId, clientSecret: SECRETS.payClientSecret });
  eq([r.status, r.json.token_type, r.json.expires_in], [200, 'Bearer', 3600], `token ${r.text.slice(0, 200)}`);
  token = r.json.access_token;
  assert(/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(token), 'token shape');
});

await test('token API: Basic auth and OAuth2 form (client_id / client_secret) also work', async () => {
  const basic = Buffer.from(`${SECRETS.payClientId}:${SECRETS.payClientSecret}`).toString('base64');
  eq((await call('POST', '/galaxy-health/payment/token', {}, { Authorization: `Basic ${basic}` })).status, 200, 'Basic');
  const form = await fetch(`${APP}/galaxy-health/payment/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: `grant_type=client_credentials&client_id=${SECRETS.payClientId}&client_secret=${SECRETS.payClientSecret}`,
  });
  eq(form.status, 200, 'form');
});

await test('token API: credentials sent B64(ROT47(B64(value))) encoded are accepted (JSON, email/password, Basic)', async () => {
  const enc = (v) => Buffer.from(GxCrypto.rot47(Buffer.from(v, 'utf8').toString('base64')), 'utf8').toString('base64');
  const post = (body, headers = {}) => call('POST', '/galaxy-health/payment/token', body, headers);
  eq((await post({ clientId: enc(SECRETS.payClientId), clientSecret: enc(SECRETS.payClientSecret) })).status, 200, 'JSON clientId/clientSecret, encoded');
  eq((await post({ email: SECRETS.payClientId, password: SECRETS.payClientSecret })).status, 200, 'email/password, plain');
  eq((await post({ email: enc(SECRETS.payClientId), password: enc(SECRETS.payClientSecret) })).status, 200, 'email/password, encoded');
  eq((await post({ userName: enc(SECRETS.payClientId), password: SECRETS.payClientSecret })).status, 200, 'userName encoded + password plain');
  eq((await post({ emailId: enc(SECRETS.payClientId), password: enc(SECRETS.payClientSecret) })).status, 200, 'emailId/password, encoded');
  eq((await post({ emailAddress: enc(SECRETS.payClientId), password: enc(SECRETS.payClientSecret) })).status, 200, 'emailAddress/password, encoded');
  eq((await post({}, { Authorization: `Basic ${enc(`${SECRETS.payClientId}:${SECRETS.payClientSecret}`)}` })).status, 200, 'Basic B64(ROT47(B64(id:secret)))');
  eq((await post({}, { Authorization: `Basic ${Buffer.from(`${enc(SECRETS.payClientId)}:${enc(SECRETS.payClientSecret)}`).toString('base64')}` })).status, 200, 'Basic base64(enc(id):enc(secret))');
  eq((await post({ email: enc(SECRETS.payClientId), password: enc('wrong-secret') })).status, 401, 'encoded wrong secret');
  // base64 ignores the low bits of a padded final character: an altered last character can decode alike.
  const encSecret = enc(SECRETS.payClientSecret);
  const alias = encSecret.replace(/([A-Za-z0-9+/])(=+)$/, (m, c, pad) => { const A = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'; const i = A.indexOf(c); return A[i ^ 1] + pad; });
  if (alias !== encSecret) eq((await post({ email: enc(SECRETS.payClientId), password: alias })).status, 401, 'non-canonical encoding of the right secret');
  eq((await post({ email: enc('someone-else'), password: enc(SECRETS.payClientSecret) })).status, 401, 'encoded wrong id');
  eq((await post({ clientId: SECRETS.payClientId, clientSecret: Buffer.from(SECRETS.payClientSecret).toString('base64') })).status, 401, 'plain base64 alone is not the GHI encoding');
});

await test('token API: a wrong secret → 401; switched off (503) without GX_PAYMENT_CLIENT_*', async () => {
  eq((await call('POST', '/galaxy-health/payment/token', { clientId: SECRETS.payClientId, clientSecret: 'wrong' })).status, 401, 'wrong secret');
  const saved = config.galaxy.payment.clientSecret;
  config.galaxy.payment.clientSecret = null;
  try {
    eq((await call('POST', '/galaxy-health/payment/token', { clientId: SECRETS.payClientId, clientSecret: saved })).status, 503, 'off');
  } finally {
    config.galaxy.payment.clientSecret = saved;
  }
});

await test('token API: the second pair (GX_PAYMENT_CLIENT_ID_2/_SECRET_2) works too, never mixed with the first', async () => {
  const enc = (v) => Buffer.from(GxCrypto.rot47(Buffer.from(v, 'utf8').toString('base64')), 'utf8').toString('base64');
  const post = (body) => call('POST', '/galaxy-health/payment/token', body);
  const r = await post({ emailId: enc(SECRETS.payClientId2), password: enc(SECRETS.payClientSecret2) });
  eq(r.status, 200, 'second pair, encoded');
  // A token from the second pair authenticates a callback like any other.
  eq((await call('POST', '/galaxy-health/payment/callback', resultFor('NO-SUCH-ORDER', 'CHARGED'), { Authorization: `Bearer ${r.json.access_token}` })).status, 200, 'callback with it');
  eq((await post({ clientId: SECRETS.payClientId, clientSecret: SECRETS.payClientSecret })).status, 200, 'first pair still');
  eq((await post({ clientId: SECRETS.payClientId, clientSecret: SECRETS.payClientSecret2 })).status, 401, 'first id + second secret');
  eq((await post({ email: SECRETS.payClientId2, password: SECRETS.payClientSecret })).status, 401, 'second id + first secret');
});

await test('token API: field names in any case are read; credentials in the query string are not', async () => {
  eq((await call('POST', '/galaxy-health/payment/token', { EmailID: SECRETS.payClientId2, Password: SECRETS.payClientSecret2 })).status, 200, 'EmailID/Password');
  eq((await call('POST', '/galaxy-health/payment/token', { CLIENT_ID: SECRETS.payClientId, CLIENT_SECRET: SECRETS.payClientSecret })).status, 200, 'CLIENT_ID/CLIENT_SECRET');
  // A test-only pair, so no real secret is ever put in a URL (and so in an access log).
  const q = new URLSearchParams({ emailId: 'query-id', password: 'query-pw' });
  eq((await call('POST', `/galaxy-health/payment/token?${q}`, {})).status, 401, 'query string');
});

await test('token API: a refusal is logged with where and how the credentials came, never their values', async () => {
  const from = logged.length;
  const r = await call('POST', '/galaxy-health/payment/token', { emailId: SECRETS.payClientId2, password: 'not-the-password' });
  eq(r.status, 401, 'refused');
  const line = logged.slice(from).find((l) => l.includes('payment token refused'));
  assert(line, `no refusal log line in ${JSON.stringify(logged.slice(from))}`);
  for (const part of ['"credentialsFrom":"body"', '"idField":"emailId"', '"pwField":"password"', '"id":"plain, 26 chars, matches pair 2"', '"pw":"plain, 16 chars, no match"', 'application/json']) {
    assert(line.includes(part), `log line lacks ${part}: ${line}`);
  }
  assert(!line.includes(SECRETS.payClientId2) && !line.includes('not-the-password'), 'a credential value was logged');
  const none = logged.length;
  await call('POST', '/galaxy-health/payment/token', {});
  assert(logged.slice(none).some((l) => l.includes('"credentialsFrom":"none"') && l.includes('"id":"missing"')), 'empty request described');
});

let orderA = null;
await test('createOrder keeps frontendReturnUrl with the order and never sends it to GHI', async () => {
  orderA = await newOrder();
  assert(!('frontendReturnUrl' in lastOrderPlain), 'frontendReturnUrl reached GHI');
  const s = await statusOf(orderA);
  eq([s.status, s.proposalNumber], ['CREATED', lastOrderPlain.referenceNo], 'order recorded');
  const rec = JSON.parse(fs.readFileSync(path.join(PAY_DIR, 'orders', `${orderA}.json`), 'utf8'));
  eq(rec.frontendReturnUrl, FRONT, 'page kept');
});

await test('a frontendReturnUrl on another origin is dropped; the payment still goes ahead', async () => {
  const id = await newOrder({ frontendReturnUrl: 'https://evil.example/insurance/get-quote/health/galaxy-return' });
  const rec = JSON.parse(fs.readFileSync(path.join(PAY_DIR, 'orders', `${id}.json`), 'utf8'));
  eq(rec.frontendReturnUrl, null, 'page dropped');
});

await test('callback without a token → 401, but captured', async () => {
  const before = captures().length;
  const r = await call('POST', '/galaxy-health/payment/callback', envelopeOf(resultFor(orderA, 'CHARGED')));
  eq([r.status, r.json.responseCode, r.json.errorCode, Boolean(r.json.reference)], [401, '401', 'UNAUTHORIZED', true], 'status/code/stored');
  eq(captures().length, before + 1, 'captured');
  eq((await statusOf(orderA)).status, 'CREATED', 'not applied');
});

await test('callback with a forged or expired token → 401', async () => {
  const [body] = token.split('.');
  const forged = `${body}.${Buffer.from('x'.repeat(32)).toString('base64url')}`;
  eq((await call('POST', '/galaxy-health/payment/callback', {}, { Authorization: `Bearer ${forged}` })).status, 401, 'forged');
  const expired = Buffer.from(JSON.stringify({ sub: SECRETS.payClientId, iat: 1, exp: 2, jti: 'x' })).toString('base64url');
  const key = nodeCrypto.createHash('sha256').update(`galaxy-payment-token|${SECRETS.payClientSecret}`).digest();
  const sig = nodeCrypto.createHmac('sha256', key).update(expired).digest('base64url');
  eq((await call('POST', '/galaxy-health/payment/callback', {}, { Authorization: `Bearer ${expired}.${sig}` })).status, 401, 'expired');
});

await test('callback with the token and GHI\'s encrypted envelope → 200 GHI\'s reply, order CHARGED', async () => {
  const r = await call('POST', '/galaxy-health/payment/callback', envelopeOf(resultFor(orderA, 'CHARGED')), { Authorization: `Bearer ${token}` });
  eq([r.status, r.json], [200, { responseCode: '200', responseMessage: 'Success' }], `status ${r.text}`);
  const s = await statusOf(orderA);
  eq([s.status, s.payment.paymentId, s.payment.bankRefNo, s.payment.scheme], ['CHARGED', 'PAY-1', 'RRN-1', 'gx-envelope'], 'applied');
});

await test('a later failure never overwrites CHARGED', async () => {
  await call('POST', '/galaxy-health/payment/callback', envelopeOf(resultFor(orderA, 'AUTHORIZATION_FAILED')), { Authorization: `Bearer ${token}` });
  eq((await statusOf(orderA)).status, 'CHARGED', 'still CHARGED');
});

await test('callback with plain fields is trusted (token-authenticated)', async () => {
  const id = await newOrder();
  const r = await call('POST', '/galaxy-health/payment/callback', resultFor(id, 'PENDING_VBV'), { Authorization: `Bearer ${token}` });
  eq(r.status, 200, 'status');
  eq((await statusOf(id)).status, 'PENDING_VBV', 'applied');
});

await test('callback encrypted with a static AES key (GX_PAYMENT_AES_KEY) → applied', async () => {
  const id = await newOrder();
  config.galaxy.payment.aesKey = 'K3y-For-Static-AES-0123456789abc';
  try {
    const enc = gx.aesEncrypt(JSON.stringify(resultFor(id, 'CHARGED')), config.galaxy.payment.aesKey);
    const r = await call('POST', '/galaxy-health/payment/callback', { encData: enc }, { Authorization: `Bearer ${token}` });
    eq(r.status, 200, 'status');
    const s = await statusOf(id);
    eq([s.status, s.payment.scheme], ['CHARGED', 'static-aes'], 'applied');
  } finally {
    config.galaxy.payment.aesKey = null;
  }
});

await test('redirect with GHI\'s encrypted envelope (form POST) → 303 to the order\'s page, status applied', async () => {
  const id = await newOrder();
  const res = await fetch(`${APP}/health/galaxy-health/payment/return`, {
    method: 'POST',
    redirect: 'manual',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(envelopeOf(resultFor(id, 'AUTHENTICATION_FAILED'))).toString(),
  });
  eq([res.status, res.headers.get('location')], [303, `${FRONT}?ref=${id}`], 'redirect');
  eq((await statusOf(id)).status, 'AUTHENTICATION_FAILED', 'applied');
});

await test('redirect with plain query fields → routed to the page, status NOT applied (unverified)', async () => {
  const id = await newOrder();
  const res = await fetch(`${APP}/galaxy-health/payment/return?order_id=${id}&status=CHARGED`, { redirect: 'manual' });
  eq([res.status, res.headers.get('location')], [303, `${FRONT}?ref=${id}`], 'redirect');
  eq((await statusOf(id)).status, 'CREATED', 'not applied');
});

await test('redirect nothing can read → 303 to GX_PAYMENT_FRONTEND_RETURN_URL, captured as received', async () => {
  const res = await fetch(`${APP}/galaxy-health/payment/return`, { method: 'POST', redirect: 'manual', headers: { 'Content-Type': 'text/plain' }, body: 'opaque-ciphertext-AAAA' });
  eq([res.status, res.headers.get('location')], [303, FRONT], 'redirect');
  const cap = JSON.parse(fs.readFileSync(path.join(PAY_DIR, 'captures', captures().pop()), 'utf8'));
  eq([cap.via, cap.rawBody], ['return', 'opaque-ciphertext-AAAA'], 'captured');
});

/** GHI's redirect cipher, as seen on UAT: AES/CBC/NoPadding, NUL-padded, base64url. */
const redirectCipher = (plain) => {
  const c = nodeCrypto.createCipheriv('aes-128-cbc', Buffer.from(SECRETS.redirectSalt), Buffer.from(SECRETS.redirectIv));
  c.setAutoPadding(false);
  const buf = Buffer.from(plain, 'utf8');
  const padded = Buffer.concat([buf, Buffer.alloc((16 - (buf.length % 16)) % 16)]);
  return Buffer.concat([c.update(padded), c.final()]).toString('base64url');
};

await test('redirect with GHI\'s CBC-encrypted order id (as on UAT 7 Dec) → 303 to the order\'s page, ?ref=<our order id>, no status', async () => {
  const id = await newOrder();
  const res = await fetch(`${APP}/galaxy-health/payment/return?orderid=${redirectCipher(id)}`, { redirect: 'manual' });
  eq([res.status, res.headers.get('location')], [303, `${FRONT}?ref=${id}`], 'redirect');
  const s = await statusOf(id);
  eq([s.status, Boolean(s.lastEventAt)], ['CREATED', true], 'return recorded, status not set');
  const rec = JSON.parse(fs.readFileSync(path.join(PAY_DIR, 'orders', `${id}.json`), 'utf8'));
  eq([rec.events.at(-1).via, rec.events.at(-1).scheme, rec.events.at(-1).trusted], ['redirect', 'redirect-aes', false], 'event');
});

await test('redirect: an encrypted CHARGED replayed beside an order id does not mark it paid', async () => {
  const id = await newOrder();
  const res = await fetch(`${APP}/galaxy-health/payment/return?orderid=${redirectCipher(id)}&status=${redirectCipher('CHARGED')}`, { redirect: 'manual' });
  eq([res.status, res.headers.get('location')], [303, `${FRONT}?ref=${id}`], 'redirect');
  eq((await statusOf(id)).status, 'CREATED', 'not applied');
});

await test('callback (Bearer) in the redirect cipher → status applied: one encrypted JSON body, or each field encrypted', async () => {
  const id = await newOrder();
  const r = await call('POST', '/galaxy-health/payment/callback', { encData: redirectCipher(JSON.stringify(resultFor(id, 'CHARGED'))) }, { Authorization: `Bearer ${token}` });
  eq(r.status, 200, 'acknowledged');
  const s = await statusOf(id);
  eq([s.status, s.payment.paymentId, s.payment.amount, s.payment.scheme], ['CHARGED', 'PAY-1', '4055.00', 'redirect-aes'], 'whole body');
  const id2 = await newOrder();
  await call('POST', '/galaxy-health/payment/callback', { order_id: redirectCipher(id2), status: redirectCipher('AUTHORIZATION_FAILED') }, { Authorization: `Bearer ${token}` });
  eq((await statusOf(id2)).status, 'AUTHORIZATION_FAILED', 'per field');
});

await test('without GX_PAYMENT_REDIRECT_SALT the encrypted id only reaches the default page (the behaviour before)', async () => {
  const saved = config.galaxy.payment.redirectSalt;
  config.galaxy.payment.redirectSalt = null;
  try {
    const id = await newOrder();
    const cipher = redirectCipher(id);
    const res = await fetch(`${APP}/galaxy-health/payment/return?orderid=${cipher}`, { redirect: 'manual' });
    eq([res.status, res.headers.get('location')], [303, `${FRONT}?ref=${cipher}`], 'redirect');
    eq((await statusOf(id)).lastEventAt, null, 'not matched');
  } finally {
    config.galaxy.payment.redirectSalt = saved;
  }
});

await test('captures keep no credential values', () => {
  const all = captures().map((f) => fs.readFileSync(path.join(PAY_DIR, 'captures', f), 'utf8')).join('\n');
  assert(!all.includes(token), 'Bearer token in a capture');
  assert(!all.includes(SECRETS.payClientSecret), 'client secret in a capture');
});

await test('callback with malformed JSON → 400 MALFORMED_JSON, captured byte for byte, never 200', async () => {
  const r = await call('POST', '/galaxy-health/payment/callback', undefined, { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` });
  // (call() sends no body when given undefined; send the malformed body directly)
  const res = await fetch(`${APP}/galaxy-health/payment/callback`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` }, body: '{"order_id": "X", bad' });
  const j = await res.json();
  eq([res.status, j.responseCode, j.errorCode, Boolean(j.reference)], [400, '400', 'MALFORMED_JSON', true], 'status/code/stored');
  const cap = JSON.parse(fs.readFileSync(path.join(PAY_DIR, 'captures', captures().pop()), 'utf8'));
  eq([cap.rawBody, cap.bodyProblem], ['{"order_id": "X", bad', 'malformed-json'], 'captured as received');
  eq(r.status, 400, 'an empty JSON body is refused too (EMPTY_PAYLOAD)');
});

await test('callback with an unsupported Content-Type (XML) → 415, captured, never 200', async () => {
  const res = await fetch(`${APP}/galaxy-health/payment/callback`, { method: 'POST', headers: { 'Content-Type': 'application/xml', Authorization: `Bearer ${token}` }, body: '<order_id>X</order_id>' });
  const j = await res.json();
  eq([res.status, j.responseCode, j.errorCode, Boolean(j.reference)], [415, '415', 'UNSUPPORTED_CONTENT_TYPE', true], 'status/code/stored');
  const cap = JSON.parse(fs.readFileSync(path.join(PAY_DIR, 'captures', captures().pop()), 'utf8'));
  eq(cap.rawBody, '<order_id>X</order_id>', 'captured as received');
});

await test('callback with NO Content-Type header → 415, body still captured', async () => {
  const status = await new Promise((resolve, reject) => {
    const req = http.request(`${APP}/galaxy-health/payment/callback`, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Length': 9 } }, (res) => { res.resume(); res.on('end', () => resolve(res.statusCode)); });
    req.on('error', reject);
    req.end('raw-bytes');
  });
  eq(status, 415, 'status');
  const cap = JSON.parse(fs.readFileSync(path.join(PAY_DIR, 'captures', captures().pop()), 'utf8'));
  eq([cap.rawBody, cap.headers['content-type']], ['raw-bytes', null], 'captured');
});

await test('callback with neither body nor query → 400 EMPTY_PAYLOAD', async () => {
  const res = await fetch(`${APP}/galaxy-health/payment/callback`, { method: 'POST', headers: { Authorization: `Bearer ${token}` } });
  eq([res.status, (await res.json()).errorCode], [400, 'EMPTY_PAYLOAD'], 'status/code');
});

await test('callback that cannot be stored → 500 NOT_STORED, never acknowledged', async () => {
  const blocker = path.join(os.tmpdir(), `gx-not-a-dir-${process.pid}`);
  fs.writeFileSync(blocker, 'x');
  const saved = config.galaxy.payment.storeDir;
  config.galaxy.payment.storeDir = blocker;
  try {
    const res = await fetch(`${APP}/galaxy-health/payment/callback`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` }, body: JSON.stringify(resultFor(orderA, 'CHARGED')) });
    const j = await res.json();
    eq([res.status, j.responseCode, j.errorCode, Boolean(j.reference)], [500, '500', 'NOT_STORED', false], 'status/code/stored');
  } finally {
    config.galaxy.payment.storeDir = saved;
    fs.rmSync(blocker, { force: true });
  }
});

await test('callback larger than GX_JSON_BODY_LIMIT → 413 PAYLOAD_TOO_LARGE, never 200', async () => {
  const res = await fetch(`${APP}/galaxy-health/payment/callback`, { method: 'POST', headers: { 'Content-Type': 'text/plain', Authorization: `Bearer ${token}` }, body: 'x'.repeat(5 * 1024 * 1024 + 10) });
  const j = await res.json();
  eq([res.status, j.responseCode, j.errorCode, Boolean(j.reference)], [413, '413', 'PAYLOAD_TOO_LARGE', false], 'status/code/stored');
});

await test('redirect with malformed JSON or XML still sends the buyer on, and is captured', async () => {
  for (const [type, body] of [['application/json', '{bad'], ['application/xml', '<x/>']]) {
    const res = await fetch(`${APP}/galaxy-health/payment/return`, { method: 'POST', redirect: 'manual', headers: { 'Content-Type': type }, body });
    eq([res.status, res.headers.get('location')], [303, FRONT], type);
    const cap = JSON.parse(fs.readFileSync(path.join(PAY_DIR, 'captures', captures().pop()), 'utf8'));
    eq(cap.rawBody, body, `${type} captured`);
  }
});

await test('no return page known → a neutral page that claims no payment outcome', async () => {
  const saved = config.galaxy.payment.frontendReturnUrl;
  config.galaxy.payment.frontendReturnUrl = null;
  try {
    for (const p of ['/galaxy-health/payment/return', '/galaxy-health/payment/return?order_id=UNKNOWN&status=CHARGED']) {
      const res = await fetch(`${APP}${p}`, { redirect: 'manual' });
      const text = await res.text();
      eq(res.status, 200, `${p} status`);
      assert(/could not confirm the status/i.test(text), `neutral wording: ${text}`);
      assert(!/received|success|successful|paid|confirmed\b/i.test(text.replace(/could not confirm/i, '')), `claims an outcome: ${text}`);
    }
  } finally {
    config.galaxy.payment.frontendReturnUrl = saved;
  }
});

await test('a fallback page on a disallowed origin is ignored → neutral page', async () => {
  const saved = config.galaxy.payment.frontendReturnUrl;
  config.galaxy.payment.frontendReturnUrl = 'https://evil.example/insurance/get-quote/health/galaxy-return';
  try {
    const res = await fetch(`${APP}/galaxy-health/payment/return`, { redirect: 'manual' });
    eq([res.status, res.headers.get('location')], [200, null], 'not redirected off-site');
  } finally {
    config.galaxy.payment.frontendReturnUrl = saved;
  }
});

await test('the JSON/form parsers do not re-read a payment body (raw reader first)', async () => {
  const id = await newOrder();
  const res = await fetch(`${APP}/galaxy-health/payment/callback`, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', Authorization: `Bearer ${token}` }, body: new URLSearchParams(envelopeOf(resultFor(id, 'CHARGED'))).toString() });
  eq(res.status, 200, 'status');
  eq((await statusOf(id)).status, 'CHARGED', 'form envelope decoded from the raw body');
});

await test('status of an unknown order → 404', async () => {
  const r = await call('GET', '/galaxy-health/payment/status/NOPE-1');
  eq([r.status, r.json.error.code], [404, 'NOT_FOUND'], 'status/code');
});

await test('status of something that is not an order reference → 400 INVALID_ORDER_ID', async () => {
  for (const bad of ['has%20space', '..%2F..%2Forders%2Fx', 'semi%3Bcolon', 'A'.repeat(81)]) {
    const r = await call('GET', `/galaxy-health/payment/status/${bad}`);
    eq([r.status, r.json?.error?.code], [400, 'INVALID_ORDER_ID'], bad);
  }
});

await test('status of a new order: CREATED, our amount in rupees, no payment, no collection, no policy, no events', async () => {
  const id = await newOrder();
  const r = await call('GET', `/galaxy-health/payment/status/${id}`);
  eq([r.status, r.json.ok, r.json.operation], [200, true, 'paymentStatus'], 'envelope');
  const s = r.json.data;
  eq(Object.keys(s).sort(), ['amount', 'collection', 'createdAt', 'expireDateTime', 'lastCallbackAt', 'lastEventAt', 'orderId', 'payment', 'policy', 'proposalNumber', 'status'], 'fields');
  eq([s.orderId, s.status, s.amount, s.payment, s.collection, s.policy, s.lastEventAt, s.lastCallbackAt, s.expireDateTime], [id, 'CREATED', 4055, null, null, null, null, null, '2026-11-26 10:00:00'], 'values');
  assert(s.proposalNumber && !Number.isNaN(Date.parse(s.createdAt)), 'proposal number and createdAt');
});

await test('duplicate callbacks: the first CHARGED is kept, each one is recorded with why it changed nothing', async () => {
  const id = await newOrder();
  const auth = { Authorization: `Bearer ${token}` };
  const from = logged.length;
  eq((await call('POST', '/galaxy-health/payment/callback', resultFor(id, 'CHARGED'), auth)).status, 200, 'first');
  eq((await call('POST', '/galaxy-health/payment/callback', resultFor(id, 'CHARGED'), auth)).status, 200, 'same again');
  eq((await call('POST', '/galaxy-health/payment/callback', resultFor(id, 'CHARGED', { payment_id: 'PAY-2' }), auth)).status, 200, 'another payment id');
  eq((await call('POST', '/galaxy-health/payment/callback', resultFor(id, 'AUTHORIZATION_FAILED'), auth)).status, 200, 'a failure after');
  const s = await statusOf(id);
  eq([s.status, s.payment.paymentId, s.policy], ['CHARGED', 'PAY-1', null], 'first payment kept, no policy invented');
  eq(s.lastCallbackAt, s.lastEventAt, 'lastCallbackAt');
  const rec = JSON.parse(fs.readFileSync(path.join(PAY_DIR, 'orders', `${id}.json`), 'utf8'));
  eq(rec.events.map((e) => [e.via, e.status, e.applied, e.note ?? null]), [
    ['callback', 'CHARGED', true, null],
    ['callback', 'CHARGED', false, 'duplicate'],
    ['callback', 'CHARGED', false, 'duplicate'],
    ['callback', 'AUTHORIZATION_FAILED', false, 'already CHARGED'],
  ], 'events');
  const lines = logged.slice(from).join('\n');
  assert(lines.includes('a second CHARGED with a different payment id'), 'different payment id warned');
  assert(lines.includes('the order is already CHARGED'), 'later failure warned');
  assert(!lines.includes('PAY-2'), 'a payment id was logged');
});

await test('callback authentication failure changes nothing on the order', async () => {
  const id = await newOrder();
  const [body] = token.split('.');
  const forged = `${body}.${Buffer.from('y'.repeat(32)).toString('base64url')}`;
  for (const headers of [{}, { Authorization: `Bearer ${forged}` }, { Authorization: 'Bearer not-a-token' }, { Authorization: `Basic ${Buffer.from(`${SECRETS.payClientId}:${SECRETS.payClientSecret}`).toString('base64')}` }]) {
    eq((await call('POST', '/galaxy-health/payment/callback', resultFor(id, 'CHARGED'), headers)).status, 401, JSON.stringify(Object.keys(headers)));
  }
  const s = await statusOf(id);
  eq([s.status, s.payment, s.lastEventAt, s.lastCallbackAt], ['CREATED', null, null, null], 'untouched');
});

await test('an authenticated callback with a status GHI never listed is recorded, not applied', async () => {
  const id = await newOrder();
  eq((await call('POST', '/galaxy-health/payment/callback', resultFor(id, 'SUCCESS'), { Authorization: `Bearer ${token}` })).status, 200, 'acknowledged');
  const s = await statusOf(id);
  eq([s.status, s.payment], ['CREATED', null], 'not applied');
  const rec = JSON.parse(fs.readFileSync(path.join(PAY_DIR, 'orders', `${id}.json`), 'utf8'));
  eq([rec.events.at(-1).applied, rec.events.at(-1).note], [false, 'unknown status'], 'event');
});

await test('a result for an order id this server never created does not touch another order of the same proposal', async () => {
  const id = await newOrder({ referenceNo: 'Q-SHARED-PROPOSAL' });
  const r = await call('POST', '/galaxy-health/payment/callback', resultFor('2522260000000000OTHER', 'CHARGED', { proposalNo: 'Q-SHARED-PROPOSAL' }), { Authorization: `Bearer ${token}` });
  eq(r.status, 200, 'acknowledged (kept for reconciliation)');
  const s = await statusOf(id);
  eq([s.status, s.lastEventAt], ['CREATED', null], 'not applied to the proposal\'s order');
});

await test('a result with no order id is matched by proposal number (the newest order for it)', async () => {
  const older = await newOrder({ referenceNo: 'Q-PROPOSAL-ONLY' });
  const newer = await newOrder({ referenceNo: 'Q-PROPOSAL-ONLY' });
  const { order_id: _omit, ...noOrderId } = resultFor('x', 'PENDING_VBV', { proposalNo: 'Q-PROPOSAL-ONLY' });
  eq((await call('POST', '/galaxy-health/payment/callback', noOrderId, { Authorization: `Bearer ${token}` })).status, 200, 'acknowledged');
  eq([(await statusOf(older)).status, (await statusOf(newer)).status], ['CREATED', 'PENDING_VBV'], 'newest order');
});

await test('a refused callback (400 / 415) is logged with its capture', async () => {
  const from = logged.length;
  await fetch(`${APP}/galaxy-health/payment/callback`, { method: 'POST', headers: { Authorization: `Bearer ${token}` } });
  await fetch(`${APP}/galaxy-health/payment/callback`, { method: 'POST', headers: { 'Content-Type': 'application/xml', Authorization: `Bearer ${token}` }, body: '<x/>' });
  const lines = logged.slice(from).join('\n');
  for (const code of ['EMPTY_PAYLOAD', 'UNSUPPORTED_CONTENT_TYPE']) assert(lines.includes(`payment callback refused: ${code}`), `${code} not logged`);
  assert(/captureFile/.test(lines), 'capture named');
});

await test('a verified CHARGED sets no policy on the order: status shows policy null (issuance pending)', async () => {
  const id = await newOrder();
  await call('POST', '/galaxy-health/payment/callback', envelopeOf(resultFor(id, 'CHARGED')), { Authorization: `Bearer ${token}` });
  const s = await statusOf(id);
  eq([s.status, s.policy], ['CHARGED', null], 'status');
  const rec = JSON.parse(fs.readFileSync(path.join(PAY_DIR, 'orders', `${id}.json`), 'utf8'));
  assert(!('policy' in rec), 'a policy was written to the order');
});

// ═════════════════════════════════════════════════════════════════════════════
heading('R. GHI\'s Collection callback (SUCCESS), and replaying stored callbacks');

// The body GHI's callback sent on UAT (9 Dec 2026 15:23 IST, Java-http-client,
// application/json), byte for byte. Only the order id and proposal number are
// placeholders: this repository is public.
const GHI_UAT_CALLBACK = '{"functionCode":"Collection","channelId":"2522","orderId":"__ORDER_ID__","amount":336900,"currency":"INR","status":"SUCCESS","paymentDate":"2026-12-09 15:22:36","paymentType":"DEBITCARD","pgName":"GHI_UAT_BILLDESK","refNo":"__REF_NO__","bankReferenceNo":"ABC123"}';
const ghiCallback = (orderId, refNo, edit = (s) => s) => edit(GHI_UAT_CALLBACK.replace('__ORDER_ID__', orderId).replace('__REF_NO__', refNo));
const postCallback = (raw, headers = { Authorization: `Bearer ${token}` }) => fetch(`${APP}/galaxy-health/payment/callback`, {
  method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: raw,
});
const orderPath = (id) => path.join(PAY_DIR, 'orders', `${id}.json`);
const orderRec = (id) => JSON.parse(fs.readFileSync(orderPath(id), 'utf8'));
let collectionSeq = 0;
/** An order like the UAT ones: Rs 3,369, so createOrder's txnAmount is 336900 paise. */
const paidOrder = async () => {
  collectionSeq += 1;
  const ref = `Q-COLLECTION-${collectionSeq}`;
  return { id: await newOrder({ txnAmount: '336900', referenceNo: ref }), ref };
};
/** Posts each body to one order and returns each event's note; the order stays CREATED. */
const notesFor = async (id, bodies) => {
  const notes = [];
  for (const raw of bodies) {
    // eslint-disable-next-line no-await-in-loop
    eq((await postCallback(raw)).status, 200, 'acknowledged');
    notes.push(orderRec(id).events.at(-1).note);
  }
  eq([(await statusOf(id)).status, (await statusOf(id)).payment], ['CREATED', null], 'not applied');
  return notes;
};

await test('GHI\'s exact UAT callback (Collection, status SUCCESS, amount in paise) → CHARGED; the reply is GHI\'s', async () => {
  const { id, ref } = await paidOrder();
  const res = await postCallback(ghiCallback(id, ref));
  eq([res.status, await res.text()], [200, '{"responseCode":"200","responseMessage":"Success"}'], 'reply, byte for byte');
  const s = await statusOf(id);
  eq([s.status, s.amount], ['CHARGED', 3369], 'status');
  const { receivedAt, ...payment } = s.payment;
  eq(payment, {
    ghiStatus: 'SUCCESS', paymentId: null, bankRefNo: 'ABC123', amount: '336900', amountUnit: 'paise', currency: 'INR',
    datetime: '2026-12-09 15:22:36', paymentType: 'DEBITCARD', pgName: 'GHI_UAT_BILLDESK', functionCode: 'Collection', channelId: '2522',
    via: 'callback', scheme: 'plain',
  }, 'payment');
  assert(receivedAt === s.lastCallbackAt, 'receivedAt is the callback\'s time');
  const ev = orderRec(id).events.at(-1);
  eq([ev.via, ev.trusted, ev.status, ev.applied, ev.appliedAs, ev.note], ['callback', true, 'SUCCESS', true, 'CHARGED', undefined], 'event');
});

await test('every Collection callback reply is in GHI\'s shape: 200 exactly {responseCode, responseMessage}, refusals the same keys', async () => {
  const GHI_REPLY = '{"responseCode":"200","responseMessage":"Success"}';
  const { id, ref } = await paidOrder();
  // Applied, the same again (duplicate), an unknown status, an order this server never created, an unreadable body.
  for (const [label, raw] of [
    ['applied', ghiCallback(id, ref)],
    ['duplicate', ghiCallback(id, ref)],
    ['unknown status', ghiCallback(id, ref, (b) => b.replace('"status":"SUCCESS"', '"status":"SOMETHING_NEW"'))],
    ['unknown order', ghiCallback('2522260000000000NONE1', 'Q-NOWHERE')],
    ['no order id or status', '{"hello":"world"}'],
  ]) {
    // eslint-disable-next-line no-await-in-loop
    const res = await postCallback(raw);
    // eslint-disable-next-line no-await-in-loop
    eq([res.status, res.headers.get('content-type')?.split(';')[0], await res.text()], [200, 'application/json', GHI_REPLY], label);
  }
  eq((await statusOf(id)).status, 'CHARGED', 'applied once');
  // Refusals: no token, an XML body, an unreadable JSON body (from the body parser).
  const refusals = [
    [await postCallback(ghiCallback(id, ref), {}), 401, 'UNAUTHORIZED'],
    [await fetch(`${APP}/galaxy-health/payment/callback`, { method: 'POST', headers: { 'Content-Type': 'application/xml', Authorization: `Bearer ${token}` }, body: '<x/>' }), 415, 'UNSUPPORTED_CONTENT_TYPE'],
    [await postCallback('{"orderId": "X", bad'), 400, 'MALFORMED_JSON'],
  ];
  for (const [res, status, code] of refusals) {
    // eslint-disable-next-line no-await-in-loop
    const j = await res.json();
    eq([res.status, j.responseCode, j.errorCode, typeof j.responseMessage], [status, String(status), code, 'string'], code);
    assert(!('ok' in j) && !('error' in j), `${code}: the old { ok, error } envelope is still sent`);
  }
});

await test('Collection SUCCESS with another amount → recorded, not applied (336800, "3369.00" in rupees, 3369, missing)', async () => {
  const { id, ref } = await paidOrder();
  const from = logged.length;
  const notes = await notesFor(id, [
    ghiCallback(id, ref, (s) => s.replace('"amount":336900', '"amount":336800')),
    ghiCallback(id, ref, (s) => s.replace('"amount":336900', '"amount":"3369.00"')),
    ghiCallback(id, ref, (s) => s.replace('"amount":336900', '"amount":3369')),
    ghiCallback(id, ref, (s) => s.replace('"amount":336900,', '')),
  ]);
  eq(notes, ['amount mismatch', 'amount mismatch', 'amount mismatch', 'amount missing'], 'notes');
  const warn = logged.slice(from).find((l) => l.includes('payment SUCCESS not applied: amount mismatch'));
  assert(warn && warn.includes('"expectedPaise":336900') && warn.includes('"receivedAmount":"336800"'), `warning: ${warn}`);
});

await test('Collection SUCCESS with another refNo, or none → recorded, not applied', async () => {
  const { id, ref } = await paidOrder();
  const notes = await notesFor(id, [
    ghiCallback(id, ref, (s) => s.replace(`"refNo":"${ref}"`, '"refNo":"Q-ANOTHER-PROPOSAL"')),
    ghiCallback(id, ref, (s) => s.replace(`"refNo":"${ref}",`, '')),
  ]);
  eq(notes, ['proposal number mismatch', 'proposal number missing'], 'notes');
});

await test('Collection SUCCESS in another currency, or with no order id → recorded, not applied', async () => {
  const { id, ref } = await paidOrder();
  eq(await notesFor(id, [ghiCallback(id, ref, (s) => s.replace('"currency":"INR"', '"currency":"USD"'))]), ['currency mismatch'], 'currency');
  // No order id: matched by the proposal number (findOrder), and still refused.
  eq(await notesFor(id, [ghiCallback(id, ref, (s) => s.replace(`"orderId":"${id}",`, ''))]), ['order id missing'], 'no order id');
});

await test('a Collection status GHI have not documented (FAILED, PENDING, CHARGED) → recorded, never applied', async () => {
  const { id, ref } = await paidOrder();
  const notes = await notesFor(id, ['FAILED', 'PENDING', 'CHARGED'].map((st) => ghiCallback(id, ref, (s) => s.replace('"status":"SUCCESS"', `"status":"${st}"`))));
  eq(notes, ['unknown status', 'unknown status', 'unknown status'], 'notes');
  eq(orderRec(id).events.map((e) => e.status), ['FAILED', 'PENDING', 'CHARGED'], 'recorded as sent');
});

await test('SUCCESS through the redirect never marks the order paid (plain query, per-field cipher, whole-body cipher, POSTed body)', async () => {
  const { id, ref } = await paidOrder();
  const ret = (qs, init = {}) => fetch(`${APP}/galaxy-health/payment/return${qs}`, { redirect: 'manual', ...init });
  const plain = new URLSearchParams({ functionCode: 'Collection', orderId: id, amount: '336900', currency: 'INR', status: 'SUCCESS', refNo: ref });
  const perField = new URLSearchParams({ order_id: redirectCipher(id), status: redirectCipher('SUCCESS'), proposalNo: redirectCipher(ref), amount: redirectCipher('336900'), currency: redirectCipher('INR') });
  for (const [label, res] of [
    ['plain query', await ret(`?${plain}`)],
    ['per-field cipher', await ret(`?${perField}`)],
    ['whole body in the cipher', await ret(`?encData=${redirectCipher(ghiCallback(id, ref))}`)],
    ['GHI\'s body POSTed by a browser', await ret('', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: ghiCallback(id, ref) })],
  ]) {
    eq([res.status, res.headers.get('location')], [303, `${FRONT}?ref=${id}`], `${label}: buyer sent on`);
    const ev = orderRec(id).events.at(-1);
    eq([ev.via, ev.trusted, ev.applied, ev.note], ['redirect', false, false, 'unverified'], `${label}: event`);
  }
  eq([(await statusOf(id)).status, (await statusOf(id)).payment], ['CREATED', null], 'still CREATED');
});

await test('GHI\'s exact body without a valid Bearer token → 401, the order untouched', async () => {
  const { id, ref } = await paidOrder();
  for (const headers of [{}, { Authorization: 'Bearer not-a-token' }]) {
    eq((await postCallback(ghiCallback(id, ref), headers)).status, 401, JSON.stringify(headers));
  }
  const s = await statusOf(id);
  eq([s.status, s.lastEventAt], ['CREATED', null], 'untouched');
});

await test('GHI\'s callback sent twice → the second is a duplicate: the first payment details are kept', async () => {
  const { id, ref } = await paidOrder();
  await postCallback(ghiCallback(id, ref));
  const first = (await statusOf(id)).payment;
  eq((await postCallback(ghiCallback(id, ref, (s) => s.replace('"bankReferenceNo":"ABC123"', '"bankReferenceNo":"XYZ999"')))).status, 200, 'acknowledged');
  const s = await statusOf(id);
  eq([s.status, s.payment], ['CHARGED', first], 'first kept');
  eq([orderRec(id).events.at(-1).applied, orderRec(id).events.at(-1).note], [false, 'duplicate'], 'event');
});

// ── Replay: what the server holds for the 7-9 Dec orders ──
// An order whose callback came in authenticated (trusted event) but was not
// applied, and its capture, in the exact shapes the server wrote on 9 Dec.
const payments = await import('../src/services/galaxyPayment.service.js');
const CAPTURES = path.join(PAY_DIR, 'captures');
let storedSeq = 0;
const captureName = (kind) => {
  storedSeq += 1;
  return `2026-12-09T09-53-${String(10 + storedSeq).padStart(2, '0')}-684Z-${kind}-${nodeCrypto.randomBytes(3).toString('hex')}.json`;
};
const writeCapture = (name, record) => {
  fs.mkdirSync(CAPTURES, { recursive: true });
  fs.writeFileSync(path.join(CAPTURES, name), `${JSON.stringify(record, null, 2)}\n`);
};
const callbackCapture = (raw) => ({
  at: '2026-12-09T09:53:12.684Z', via: 'callback', method: 'POST', path: '/health/galaxy-health/payment/callback', query: {},
  headers: { 'content-type': 'application/json', 'user-agent': 'Java-http-client/21.0.4', 'x-forwarded-for': null, referer: null, authorization: 'Bearer (213 chars)', apiKey: null, checkSum: null },
  bodyBytes: Buffer.byteLength(raw), bodyProblem: null, rawBody: raw,
});
/** A CREATED order holding a trusted, unapplied callback event (as 7-9 Dec), its capture written. */
const storedUnapplied = async ({ edit, event = {} } = {}) => {
  const { id, ref } = await paidOrder();
  const ret = captureName('return');
  const cb = captureName('callback');
  writeCapture(ret, { at: '2026-12-09T09:52:55.240Z', via: 'return', method: 'GET', path: '/health/galaxy-health/payment/return', query: { order_id: redirectCipher(id), status: redirectCipher('CHARGED') }, headers: {}, bodyBytes: 0, bodyProblem: 'empty', rawBody: null });
  writeCapture(cb, callbackCapture(ghiCallback(id, ref, edit)));
  const rec = orderRec(id);
  rec.events = [
    { at: '2026-12-09T09:52:55.243Z', via: 'redirect', scheme: 'redirect-aes', trusted: false, status: 'CHARGED', captureFile: ret },
    { at: '2026-12-09T09:53:12.687Z', via: 'callback', scheme: 'plain', trusted: true, status: 'SUCCESS', captureFile: cb, ...event },
  ];
  fs.writeFileSync(orderPath(id), `${JSON.stringify(rec, null, 2)}\n`);
  return { id, ref, ret, cb };
};

await test('replay, dry run: a stored authenticated SUCCESS "would apply"; nothing is written (byte for byte)', async () => {
  const st = await storedUnapplied();
  const before = fs.readFileSync(orderPath(st.id));
  const capsBefore = captures();
  const r = await payments.replayStoredCallback(st.id, st.cb);
  eq([r.outcome, r.orderStatus, r.status, r.setsStatus, r.note], ['would apply', 'CREATED', 'SUCCESS', 'CHARGED', null], 'outcome');
  eq(r.checks, { format: 'Collection callback', orderId: true, refNo: true, amount: '336900', expectedPaise: '336900', currency: 'INR' }, 'checks');
  assert(fs.readFileSync(orderPath(st.id)).equals(before), 'the order file changed on a dry run');
  eq(captures(), capsBefore, 'captures unchanged');
});

await test('replay, apply: CHARGED via "replay"; lastCallbackAt / lastEventAt still GHI\'s times; a second run changes nothing', async () => {
  const st = await storedUnapplied();
  const r = await payments.replayStoredCallback(st.id, st.cb, { apply: true });
  eq([r.outcome, r.orderStatus], ['applied', 'CHARGED'], 'outcome');
  const s = await statusOf(st.id);
  eq([s.status, s.payment.ghiStatus, s.payment.amount, s.payment.amountUnit, s.payment.bankRefNo, s.payment.via], ['CHARGED', 'SUCCESS', '336900', 'paise', 'ABC123', 'replay'], 'payment');
  eq([s.lastCallbackAt, s.lastEventAt, s.payment.receivedAt], ['2026-12-09T09:53:12.687Z', '2026-12-09T09:53:12.687Z', '2026-12-09T09:53:12.687Z'], 'GHI\'s times kept');
  assert(Date.parse(s.payment.appliedAt) > Date.parse('2026-12-09T09:53:12.687Z'), `appliedAt ${s.payment.appliedAt}`);
  const ev = orderRec(st.id).events.at(-1);
  eq([ev.via, ev.trusted, ev.applied, ev.appliedAs, ev.captureFile], ['replay', true, true, 'CHARGED', st.cb], 'replay event');
  const after = fs.readFileSync(orderPath(st.id));
  const again = await payments.replayStoredCallback(st.id, st.cb, { apply: true });
  eq([again.outcome, again.note, again.orderStatus], ['not applied', 'duplicate', 'CHARGED'], 'second run');
  assert(fs.readFileSync(orderPath(st.id)).equals(after), 'a second run wrote to the order');
});

await test('replay of a stored callback that fails the checks → "not applied" with the reason, even with apply', async () => {
  for (const [edit, note] of [
    [(s) => s.replace('"amount":336900', '"amount":336800'), 'amount mismatch'],
    [(s) => s.replace(/"refNo":"[^"]*"/, '"refNo":"Q-ANOTHER-PROPOSAL"'), 'proposal number mismatch'],
    [(s) => s.replace('"status":"SUCCESS"', '"status":"FAILED"'), 'unknown status'],
  ]) {
    // eslint-disable-next-line no-await-in-loop
    const st = await storedUnapplied({ edit });
    const before = fs.readFileSync(orderPath(st.id));
    // eslint-disable-next-line no-await-in-loop
    const r = await payments.replayStoredCallback(st.id, st.cb, { apply: true });
    eq([r.outcome, r.note, r.orderStatus], ['not applied', note, 'CREATED'], note);
    assert(fs.readFileSync(orderPath(st.id)).equals(before), `${note}: the order was written`);
  }
});

await test('replay refuses what is not an authenticated callback of that order', async () => {
  const st = await storedUnapplied();
  const refusal = async (id, file) => {
    const r = await payments.replayStoredCallback(id, file, { apply: true });
    eq(r.outcome, 'refused', `${id} ${file}: outcome`);
    return r.note;
  };
  eq(await refusal('../orders/x', st.cb), 'not an order reference', 'bad order id');
  eq(await refusal('2522260000000000NONE', st.cb), 'no such order', 'unknown order');
  eq(await refusal(st.id, st.ret), 'not a callback capture name', 'the redirect\'s capture');
  for (const bad of ['../orders/x.json', 'x.json', `${st.cb}/../x`]) eq(await refusal(st.id, bad), 'not a callback capture name', bad);

  // A callback refused live (no token): captured, but never an event of the order.
  const { id, ref } = await paidOrder();
  const capsBefore = new Set(captures());
  eq((await postCallback(ghiCallback(id, ref), {})).status, 401, 'refused live');
  const refusedCapture = captures().filter((f) => !capsBefore.has(f));
  eq(refusedCapture.length, 1, 'the 401 was captured');
  eq(await refusal(id, refusedCapture[0]), 'not an authenticated callback of this order', '401 capture');

  // An event that was not trusted, and one whose capture is gone.
  const untrusted = await storedUnapplied({ event: { trusted: false } });
  eq(await refusal(untrusted.id, untrusted.cb), 'not an authenticated callback of this order', 'untrusted event');
  const gone = await storedUnapplied();
  fs.rmSync(path.join(CAPTURES, gone.cb));
  eq(await refusal(gone.id, gone.cb), 'capture missing', 'capture missing');

  // Another order's capture listed on this order.
  const other = await storedUnapplied();
  const rec = orderRec(st.id);
  rec.events.push({ at: '2026-12-09T09:54:00.000Z', via: 'callback', scheme: 'plain', trusted: true, status: 'SUCCESS', captureFile: other.cb });
  fs.writeFileSync(orderPath(st.id), `${JSON.stringify(rec, null, 2)}\n`);
  eq(await refusal(st.id, other.cb), 'names another order', 'another order\'s capture');
  eq([(await statusOf(st.id)).status, (await statusOf(other.id)).status], ['CREATED', 'CREATED'], 'nothing applied');
});

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const runReapply = (...args) => spawnSync(process.execPath, ['scripts/galaxy-reapply-callbacks.js', ...args], {
  cwd: REPO, encoding: 'utf8', timeout: 60000, env: { ...process.env, DOTENV_CONFIG_QUIET: 'true' },
});
const storeHash = () => {
  const h = nodeCrypto.createHash('sha256');
  for (const sub of ['orders', 'captures']) {
    for (const f of fs.readdirSync(path.join(PAY_DIR, sub)).sort()) h.update(f).update(fs.readFileSync(path.join(PAY_DIR, sub, f)));
  }
  return h.digest('hex');
};

await test('scripts/galaxy-reapply-callbacks.js: dry run by default, writes nothing; lists only orders waiting on an authenticated callback', async () => {
  const waiting = await storedUnapplied();
  const { id: charged, ref } = await paidOrder();
  await postCallback(ghiCallback(charged, ref));
  const before = storeHash();

  const named = runReapply('--store', PAY_DIR, '--order', waiting.id, '--json');
  eq(named.status, 0, `exit ${named.status}: ${named.stderr}`);
  const report = JSON.parse(named.stdout.slice(named.stdout.indexOf('{')));
  eq([report.summary.mode, report.summary.orders, report.summary.wouldApply, report.summary.applied], ['dry run', 1, 1, 0], 'summary');
  const [entry] = report.orders;
  eq([entry.orderId, entry.statusBefore, entry.statusAfter, entry.results.length, entry.results[0].outcome, entry.results[0].captureFile], [waiting.id, 'CREATED', 'CREATED', 1, 'would apply', waiting.cb], 'entry');

  const all = runReapply('--store', PAY_DIR);
  eq(all.status, 0, `exit ${all.status}: ${all.stderr}`);
  assert(all.stdout.includes('DRY RUN (nothing is written)') && all.stdout.includes('Nothing was written. Add --apply to write.'), all.stdout.slice(0, 400));
  assert(new RegExp(`\\b${waiting.id}\\b`).test(all.stdout), 'the waiting order is listed');
  assert(!new RegExp(`\\b${charged}\\b`).test(all.stdout), 'a CHARGED order was listed');
  eq(storeHash(), before, 'the store changed on a dry run');

  const unknown = runReapply('--bogus');
  eq(unknown.status, 2, 'an unknown argument stops it');
});

// ═════════════════════════════════════════════════════════════════════════════
heading('Q. GHI\'s policy callback (Proposal Consumer Callback, spec received 14 Dec 2026)');

// GHI's spec: POST { referenceNo, policyNo, orderId?, refId? } with a Bearer token
// from our token API, which GHI call with { email, pwd }, each B64(ROT47(B64())).
const encGhi = (v) => Buffer.from(GxCrypto.rot47(Buffer.from(v, 'utf8').toString('base64')), 'utf8').toString('base64');
let policyToken = null;
const postPolicy = (body, { headers, contentType = 'application/json' } = {}) => fetch(`${APP}/galaxy-health/policy/callback`, {
  method: 'POST',
  headers: { 'Content-Type': contentType, ...(headers || { Authorization: `Bearer ${policyToken}` }) },
  body: typeof body === 'string' ? body : JSON.stringify(body),
});
const replyOf = async (res) => [res.status, await res.json()];
/** A paid order, as on UAT: createOrder, then GHI's Collection SUCCESS callback. */
const chargedOrder = async (extra = {}) => {
  collectionSeq += 1;
  const ref = extra.referenceNo || `Q-POLICY-${collectionSeq}`;
  const id = await newOrder({ txnAmount: '336900', ...extra, referenceNo: ref });
  eq((await postCallback(ghiCallback(id, ref))).status, 200, 'payment callback');
  eq((await statusOf(id)).status, 'CHARGED', 'paid');
  return { id, ref };
};
let policySeq = 0;
const nextPolicyNo = () => { policySeq += 1; return `P1125000000${String(2480 + policySeq)}`; };

await test('policy token: GHI\'s sample request ({ email, pwd }, encoded) → the spec\'s response, keys in its order', async () => {
  const r = await call('POST', '/galaxy-health/policy/token', { email: encGhi(SECRETS.payClientId2), pwd: encGhi(SECRETS.payClientSecret2) });
  eq(r.status, 200, r.text.slice(0, 200));
  eq(Object.keys(r.json), ['statusCode', 'statusDescription', 'access_token', 'expires_in', 'token_type'], 'keys');
  eq([r.json.statusCode, r.json.statusDescription, r.json.expires_in, r.json.token_type], ['200', 'OK', 3600, 'Bearer'], 'values');
  policyToken = r.json.access_token;
  const bad = await call('POST', '/galaxy-health/policy/token', { email: encGhi(SECRETS.payClientId2), pwd: encGhi('not-the-password') });
  eq([bad.status, bad.json.statusCode, bad.json.errorCode], [401, '401', 'UNAUTHORIZED'], 'wrong pwd → 401 in GHI\'s shape');
  eq((await call('POST', '/galaxy-health/payment/token', { clientId: SECRETS.payClientId, clientSecret: SECRETS.payClientSecret })).json.statusCode, undefined, 'the payment token API\'s reply is unchanged');
});

await test('GHI\'s sample body { referenceNo, policyNo } on a paid order → 200 { statusCode "200", "OK" }; the status shows the policy', async () => {
  const { id, ref } = await chargedOrder();
  const no = nextPolicyNo();
  eq(await replyOf(await postPolicy({ referenceNo: ref, policyNo: no })), [200, { statusCode: '200', statusDescription: 'OK' }], 'reply');
  const s = await statusOf(id);
  eq([s.status, s.policy.policyNumber, s.policy.startDate, s.policy.endDate], ['CHARGED', no, null, null], 'status');
  assert(s.policy.receivedAt && s.policy.receivedAt === s.lastEventAt, 'policy.receivedAt is the callback\'s time');
  eq([s.payment.via, s.lastCallbackAt], ['callback', s.payment.receivedAt], 'the payment and lastCallbackAt are untouched');
  const ev = orderRec(id).events.at(-1);
  eq([ev.via, ev.trusted, ev.policyNo, ev.applied, ev.note], ['policy-callback', true, no, true, undefined], 'event');
  const cap = JSON.parse(fs.readFileSync(path.join(PAY_DIR, 'captures', ev.captureFile), 'utf8'));
  eq([cap.via, cap.path, JSON.parse(cap.rawBody)], ['policy', '/galaxy-health/policy/callback', { referenceNo: ref, policyNo: no }], 'captured as received');
  assert(!JSON.stringify(cap).includes(policyToken), 'the token itself is not captured');
});

await test('with orderId and refId (the spec\'s optional fields) matching the order → recorded; a payment token works too', async () => {
  const { id, ref } = await chargedOrder();
  const paymentToken = (await call('POST', '/galaxy-health/payment/token', { clientId: SECRETS.payClientId, clientSecret: SECRETS.payClientSecret })).json.access_token;
  const no = nextPolicyNo();
  const res = await postPolicy({ referenceNo: ref, policyNo: no, orderId: id, refId: 'REF-1' }, { headers: { Authorization: `Bearer ${paymentToken}` } });
  eq(await replyOf(res), [200, { statusCode: '200', statusDescription: 'OK' }], 'reply');
  eq((await statusOf(id)).policy.policyNumber, no, 'recorded');
  // A policy token authenticates GHI's payment callback just as well (one token API).
  eq((await postCallback(ghiCallback('NO-SUCH-ORDER', 'Q-NONE'), { Authorization: `Bearer ${policyToken}` })).status, 200, 'payment callback with a policy token');
});

await test('field names in another case or spelling are read (ReferenceNo/PolicyNumber, refNo/policyNo)', async () => {
  const a = await chargedOrder();
  eq((await postPolicy({ ReferenceNo: a.ref, PolicyNumber: nextPolicyNo() })).status, 200, 'ReferenceNo/PolicyNumber');
  assert((await statusOf(a.id)).policy, 'recorded');
  const b = await chargedOrder();
  eq((await postPolicy({ refNo: b.ref, policyNo: nextPolicyNo() })).status, 200, 'refNo');
  assert((await statusOf(b.id)).policy, 'recorded');
});

await test('no or an invalid Bearer token → 401 in GHI\'s shape; captured; the order untouched', async () => {
  const { id, ref } = await chargedOrder();
  const before = captures().length;
  for (const headers of [{}, { Authorization: 'Bearer not-a-token' }, { Authorization: `Basic ${Buffer.from(`${SECRETS.payClientId}:${SECRETS.payClientSecret}`).toString('base64')}` }]) {
    const [status, body] = await replyOf(await postPolicy({ referenceNo: ref, policyNo: nextPolicyNo() }, { headers }));
    eq([status, body.statusCode, body.errorCode, Boolean(body.reference)], [401, '401', 'UNAUTHORIZED', true], JSON.stringify(headers));
  }
  eq(captures().length - before, 3, 'each refused request captured');
  eq((await statusOf(id)).policy, null, 'no policy');
});

await test('referenceNo or policyNo missing or malformed, empty or malformed JSON → 400; another Content-Type → 415', async () => {
  const { id, ref } = await chargedOrder();
  const cases = [
    [{ policyNo: nextPolicyNo() }, 'ReferenceNo missing.'],
    [{ referenceNo: ref }, 'PolicyNo missing.'],
    [{}, 'ReferenceNo and policyNo missing.'],
    [{ referenceNo: ref, policyNo: 'P 1<script>' }, 'PolicyNo is not a policy number.'],
    [{ referenceNo: ref, policyNo: 'P'.repeat(51) }, 'PolicyNo is not a policy number.'],
    [{ referenceNo: ref, policyNo: { no: 1 } }, 'PolicyNo missing.'],
  ];
  for (const [body, description] of cases) {
    const [status, reply] = await replyOf(await postPolicy(body));
    eq([status, reply.statusCode, reply.errorCode, reply.statusDescription], [400, '400', 'INVALID_FIELDS', description], JSON.stringify(body));
  }
  eq((await replyOf(await postPolicy('')))[1].errorCode, 'EMPTY_PAYLOAD', 'empty');
  eq((await replyOf(await postPolicy('{"referenceNo":')))[1].errorCode, 'MALFORMED_JSON', 'malformed');
  const [status, reply] = await replyOf(await postPolicy('<x/>', { contentType: 'application/xml' }));
  eq([status, reply.errorCode], [415, 'UNSUPPORTED_CONTENT_TYPE'], 'xml');
  eq((await statusOf(id)).policy, null, 'no policy');
});

await test('a referenceNo or orderId this server never created → 404 in GHI\'s shape, stored', async () => {
  const before = captures().length;
  const [s1, r1] = await replyOf(await postPolicy({ referenceNo: 'Q11259999999999', policyNo: nextPolicyNo() }));
  eq([s1, r1.statusCode, r1.errorCode, r1.statusDescription], [404, '404', 'NOT_FOUND', 'No order for this referenceNo on this server. The callback is stored.'], 'referenceNo');
  const { ref } = await chargedOrder();
  const [s2, r2] = await replyOf(await postPolicy({ referenceNo: ref, policyNo: nextPolicyNo(), orderId: '2522269999999999NONE' }));
  eq([s2, r2.errorCode], [404, 'NOT_FOUND'], 'an unknown orderId does not fall back to the proposal');
  eq(captures().length - before >= 2, true, 'stored');
});

await test('orderId of another proposal, or a refId that is not the order\'s → 409, recorded as an event only', async () => {
  const a = await chargedOrder();
  const b = await chargedOrder();
  const [s1, r1] = await replyOf(await postPolicy({ referenceNo: a.ref, policyNo: nextPolicyNo(), orderId: b.id }));
  eq([s1, r1.errorCode, r1.statusDescription], [409, 'CONFLICT', 'OrderId is for another referenceNo. The callback is stored.'], 'orderId of b');
  const ev = orderRec(b.id).events.at(-1);
  eq([ev.via, ev.applied, ev.note], ['policy-callback', false, 'orderId is for another referenceNo'], 'event on b');
  const [s2, r2] = await replyOf(await postPolicy({ referenceNo: a.ref, policyNo: nextPolicyNo(), refId: 'REF-OTHER' }));
  eq([s2, r2.errorCode], [409, 'CONFLICT'], 'refId');
  eq([(await statusOf(a.id)).policy, (await statusOf(b.id)).policy], [null, null], 'neither has a policy');
});

await test('sent again → 200, a duplicate: nothing changes; another number afterwards → 409, the first kept', async () => {
  const { id, ref } = await chargedOrder();
  const no = nextPolicyNo();
  await postPolicy({ referenceNo: ref, policyNo: no });
  const first = (await statusOf(id)).policy;
  eq(await replyOf(await postPolicy({ referenceNo: ref, policyNo: no })), [200, { statusCode: '200', statusDescription: 'OK' }], 'again');
  eq((await statusOf(id)).policy, first, 'unchanged');
  eq([orderRec(id).events.at(-1).applied, orderRec(id).events.at(-1).note], [false, 'duplicate'], 'duplicate event');
  const from = logged.length;
  const [status, reply] = await replyOf(await postPolicy({ referenceNo: ref, policyNo: nextPolicyNo() }));
  eq([status, reply.errorCode], [409, 'CONFLICT'], 'another number');
  eq((await statusOf(id)).policy, first, 'first kept');
  assert(logged.slice(from).some((l) => l.includes('policy callback refused: CONFLICT') && l.includes('another policy number is already recorded')), 'logged');
});

await test('two orders for one proposal, no orderId → the paid one gets the policy, even when the unpaid one is newer', async () => {
  const { id: paid, ref } = await chargedOrder();
  const unpaid = await newOrder({ txnAmount: '336900', referenceNo: ref });
  assert(orderRec(unpaid).createdAt >= orderRec(paid).createdAt, 'the unpaid order is the newer');
  const no = nextPolicyNo();
  eq((await postPolicy({ referenceNo: ref, policyNo: no })).status, 200, 'accepted');
  eq([(await statusOf(paid)).policy?.policyNumber, (await statusOf(unpaid)).policy], [no, null], 'on the paid order');
});

await test('an order not marked paid still gets GHI\'s policy, with a warning to check the payment', async () => {
  const id = await newOrder({ txnAmount: '336900', referenceNo: 'Q-POLICY-UNPAID' });
  const from = logged.length;
  const no = nextPolicyNo();
  eq((await postPolicy({ referenceNo: 'Q-POLICY-UNPAID', policyNo: no })).status, 200, 'accepted');
  const s = await statusOf(id);
  eq([s.status, s.policy.policyNumber], ['CREATED', no], 'recorded, payment status untouched');
  eq(orderRec(id).events.at(-1).note, 'order is CREATED, not CHARGED', 'note');
  assert(logged.slice(from).some((l) => l.includes('policy recorded on an order not marked paid')), 'warned');
});

await test('a policy body larger than GX_JSON_BODY_LIMIT → 413 in GHI\'s shape, never 200', async () => {
  const big = JSON.stringify({ referenceNo: 'Q1', policyNo: 'P1', pad: 'x'.repeat(6 * 1024 * 1024) });
  const [status, reply] = await replyOf(await postPolicy(big));
  eq([status, reply.statusCode, reply.errorCode], [413, '413', 'PAYLOAD_TOO_LARGE'], `limit ${config.galaxy.jsonBodyLimit}`);
});

await test('My Policies: the policy number is sent as "issued" under the order id, with the buyer from createOrder', async () => {
  const MP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'galaxy-mypolicies-'));
  const saved = { ...config.myPolicies };
  const intake = [];
  onGhi('/my-policies-intake', (entry) => { intake.push({ headers: entry.headers, body: JSON.parse(entry.raw) }); return { status: 200, body: { ok: true, data: { action: 'created' } } }; });
  Object.assign(config.myPolicies, { url: `${MOCK}/my-policies-intake`, secret: 'test-intake-secret', storeDir: MP_DIR });
  try {
    const { id, ref } = await chargedOrder();
    eq(intake.length, 0, 'nothing sent while only paid');
    const no = nextPolicyNo();
    eq((await postPolicy({ referenceNo: ref, policyNo: no, orderId: id })).status, 200, 'policy callback');
    for (let i = 0; i < 50 && !intake.length; i += 1) await new Promise((r) => { setTimeout(r, 20); }); // eslint-disable-line no-await-in-loop
    eq(intake.length, 1, 'one send');
    const { body, headers } = intake[0];
    eq([body.insurer, body.reference, body.stage, body.policyNumber, body.premium, body.plan], ['galaxy', id, 'issued', no, 3369, 'Galaxy Marvel'], 'body');
    assert(String(body.mobile).endsWith(PERSON.mobile), 'the buyer from createOrder');
    eq(headers['x-health-policy-secret'], 'test-intake-secret', 'secret header');
    await postPolicy({ referenceNo: ref, policyNo: no, orderId: id });
    await new Promise((r) => { setTimeout(r, 100); });
    eq(intake.length, 1, 'a duplicate is not sent again');
  } finally {
    Object.assign(config.myPolicies, saved);
    handlers.delete('/my-policies-intake');
    fs.rmSync(MP_DIR, { recursive: true, force: true });
  }
});

// ═════════════════════════════════════════════════════════════════════════════
heading('S. The payment attached to the proposal (collection), after GHI\'s callback');

const collectionSvc = await import('../src/services/galaxyCollection.service.js');

// The website's saveFullProposal (src/services/health/galaxy/proposal.ts on
// main, 18 Dec 2026), cut to the fields this change touches and the personal
// ones it must not: start = the proposal's own time, collectionFlag N.
const SITE_PROPOSAL = {
  refId: '', flag: 'C', productCode: 'GALMARVEL', policyBranch: '33501', policyTermUnit: 'G',
  policyInceptionDate: '2026-12-09', premiumFrequency: 'B', proposalNumber: '', policyNumber: '',
  policyExpiryDate: '2027-12-08', policyTerm: '1Y', tVCTypeOfActionFlag: 'ACCEPT', collectionFlag: 'N',
  basicdetailAttribute: [{
    partyLinks: 'I', applicableSumInsured: '500000', title: 'Ms.', policyHolderFirstName: 'Asha', policyholderLastName2: 'Rao',
    fullName: 'Asha Rao', policyholderDateOfBirth: '1992-04-15', applicationNumberEntry1: '17975000000001234', typeOfBusiness: 'NB',
    expectedPolicyStartDate: '2026-12-09', policyEffectiveTime: '15:20:41', policyExpiryDate: '2027-12-08', policyExpiryTime: '23:59:59',
    mobileNumber: PERSON.mobile, emailId: PERSON.email, producerCode: 'GHI00000001', sourceCode: 'SLLRPORT', hniCustomer: 'N',
  }],
  relations: [{
    role: 'POLICY-HOL',
    party: {
      indvOrOrg: 'I', partyCode: '', firstName: 'Asha', lastName: 'Rao', createOrUpdateFlag: 'C', dateOfBirth: '1992-04-15', effectiveDate: '2026-12-09',
      contactDetails: [{ typeOfContact: 'Permanent', addressLine1: '12 Test Street', pinCode: '411018', mobileNumber: PERSON.mobile, email1: PERSON.email }],
      partyDetails: [{ panNo: PERSON.pan, fatherName: 'Test Father', bankAccountDetails: [{ ifscCode: 'HDFC0000123', bankAcNo: '1234567890' }] }],
    },
  }],
  members: [{
    riskCode: 'MEMBER', riskid: 0, riskName: 'MEMBER', inceptionDate: '2026-12-09', expiryDate: '2027-12-08',
    party: { indvOrOrg: 'I', firstName: 'Asha', createOrUpdateFlag: 'C', effectiveDate: '2026-12-09', partyDetails: [{ panNo: PERSON.pan }] },
    memberDetails: [{ firstName: 'Asha', dateOfBirth: '1992-04-15', age: '34', relationship: '24', mobileNumber: PERSON.mobile, nominee: [{ nomineeName: 'Ravi Rao', age: '36' }] }],
    benefits: [{ benefitCode: 'PPN', benefitName: 'Preferred Partner Network', attributes: null }],
  }],
};

// GHI's side: every saveFullProposal decrypted; a site proposal gets Q-SITE-n,
// one with collectionFlag Y gets Q-COLL-n and GHI's collection record (the
// shape of GHI's answer to the proposal they converted, 16 Dec 2026).
const ghiProposals = [];
const ghiProposalUids = []; // the requestUID header of each, which GHI echo in their answer
let proposalReply = null;
let siteSeq = 0;
let collSeq = 0;
const collectionSends = () => ghiProposals.filter((b) => b.collectionFlag === 'Y');
const ghiRefusal = (status, statusCode, errorDesc) => ({
  status, body: { statusCode, statusDescription: 'Bad Request', requestUID: ghiProposalUids.at(-1), results: [{ errorDesc }] },
});
const collectionAnswer = (body) => {
  collSeq += 1;
  return ghiReply([{
    proposalNumber: `Q-COLL-${collSeq}`, refId: `REF-COLL-${collSeq}`, proposerPartyCode: `PHI-COLL-${collSeq}`, policyStatus: 'DRAFT',
    collResponse: { proposalNumber: `Q-COLL-${collSeq}`, policyNumber: '', collectionNumber: `PC-26-10001-00${collSeq}`, voucherNumber: `54-26-10001-00${collSeq}`, receiptAmount: `${body.collectionPaymentDetails.collectionAmount}.0`, response: '' },
    pemiumDetails: { premiumDetails: [{ grossPremium: '3369.0', netPremium: '3369.0' }] },
  }]);
};
onGhi('/cbosgx-rpolicy/api/v2/saveFullProposal', async (entry) => {
  const body = JSON.parse(openRequest(entry, nextGhiKeys.privateKey));
  ghiProposals.push(body);
  ghiProposalUids.push(entry.headers.requestuid);
  if (proposalReply) return proposalReply(body);
  if (body.collectionFlag === 'Y') return collectionAnswer(body);
  siteSeq += 1;
  return ghiReply([{ proposalNumber: `Q-SITE-${siteSeq}`, refId: `REF-SITE-${siteSeq}`, proposerPartyCode: `PHI-SITE-${siteSeq}`, policyStatus: 'DRAFT', pemiumDetails: { premiumDetails: [{ netPremium: '3369.0' }] } }]);
});

const keptFile = (no) => path.join(PAY_DIR, 'proposals', `${no}.json`);
/** The website's journey up to payment: saveFullProposal, then createOrder for it (Rs 3,369). */
const siteOrder = async (editBody = (b) => b) => {
  const r = await call('POST', '/galaxy-health/saveFullProposal', editBody(structuredClone(SITE_PROPOSAL)));
  eq(r.status, 200, `saveFullProposal ${r.text.slice(0, 200)}`);
  const p = r.json.data[0];
  const id = await newOrder({ txnAmount: '336900', referenceNo: p.proposalNumber, refId: p.refId, customerId: p.proposerPartyCode });
  return { id, ref: p.proposalNumber, refId: p.refId };
};
/** GHI's exact UAT Collection callback for the order (paid 2026-12-09 15:22:36), then the attach it starts. */
const payByGhi = async (id, ref, edit) => {
  const res = await postCallback(ghiCallback(id, ref, edit));
  const reply = await res.text();
  await payments.collectionSettled(id);
  return { status: res.status, reply };
};
/** Sorted keys: GHI read JSON by name, so the order of keys is not part of the contract. */
const canon = (v) => JSON.stringify(v, (k, x) => (x && typeof x === 'object' && !Array.isArray(x) ? Object.fromEntries(Object.entries(x).sort(([a], [b]) => a.localeCompare(b))) : x));

await test('a proposal GHI accept is kept for its payment, as sent; one that already carries a payment is not', async () => {
  const before = ghiProposals.length;
  const r = await call('POST', '/galaxy-health/saveFullProposal', SITE_PROPOSAL);
  eq([r.status, r.json.data[0].proposalNumber], [200, `Q-SITE-${siteSeq}`], 'GHI\'s answer is returned unchanged');
  eq(canon(ghiProposals.at(-1)), canon(SITE_PROPOSAL), 'the body reached GHI as the site sent it');
  eq(ghiProposals.length, before + 1, 'one call');
  const kept = JSON.parse(fs.readFileSync(keptFile(`Q-SITE-${siteSeq}`), 'utf8'));
  eq([kept.proposalNumber, kept.refId, kept.partyCode], [`Q-SITE-${siteSeq}`, `REF-SITE-${siteSeq}`, `PHI-SITE-${siteSeq}`], 'ids');
  eq(canon(kept.body), canon(SITE_PROPOSAL), 'the body, as sent');
  if (process.platform !== 'win32') eq(fs.statSync(keptFile(`Q-SITE-${siteSeq}`)).mode & 0o777, 0o600, 'owner-only');
  const withPayment = await call('POST', '/galaxy-health/saveFullProposal', { ...SITE_PROPOSAL, collectionFlag: 'Y', collectionPaymentDetails: { collectionRefNo: 'X' } });
  eq(withPayment.status, 200, 'sent');
  assert(!fs.existsSync(keptFile(`Q-COLL-${collSeq}`)), 'a proposal with a payment is not kept');
});

let attached = null; // the paid order of the next test, for the policy callback tests
await test('paid (GHI\'s exact Collection callback): the proposal is sent again ONCE with the payment and a next-day 00:00 start; GHI\'s new proposal is kept on the order', async () => {
  const { id, ref, refId } = await siteOrder();
  const sendsBefore = collectionSends().length;
  const { status, reply } = await payByGhi(id, ref);
  eq([status, reply], [200, '{"responseCode":"200","responseMessage":"Success"}'], 'the callback\'s reply is unchanged, byte for byte');
  eq(collectionSends().length, sendsBefore + 1, 'one proposal with the payment');
  const sent = collectionSends().at(-1);

  // What GHI must receive, written out by hand from the request GHI converted on 16 Dec 2026.
  const expected = structuredClone(SITE_PROPOSAL);
  Object.assign(expected, {
    policyInceptionDate: '2026-12-10', policyExpiryDate: '2027-12-09',
    tVCTypeOfActionFlag: 'REJECT', collectionFlag: 'Y', roleCode: '', strCompany: 'GHI', strCountry: 'IND', strState: 'ALL',
    strProduct: 'GALMARVEL', strProductId: '', strProductName: '', strBranchCode: '10001', issueQuoteFlag: 'Y', issueQuoteConfirmFlag: '',
    collectionPaymentDetails: {
      currency: 'INR', collectionRefNo: id, collectionAmount: '3369', collectionSource: 'Online PG',
      collectionStatus: 'PENDING', collectionDateTime: '2026-12-09 15:22:36',
    },
  });
  const appNo = sent.basicdetailAttribute[0].applicationNumberEntry1;
  Object.assign(expected.basicdetailAttribute[0], {
    expectedPolicyStartDate: '2026-12-10', policyEffectiveTime: '00:00:00', policyExpiryDate: '2027-12-09', applicationNumberEntry1: appNo,
  });
  expected.relations[0].party.effectiveDate = '2026-12-10';
  Object.assign(expected.members[0], { inceptionDate: '2026-12-10', expiryDate: '2027-12-09' });
  expected.members[0].party.effectiveDate = '2026-12-10';
  eq(canon(sent), canon(expected), 'the request GHI received');
  assert(/^\d{17}$/.test(appNo) && appNo !== SITE_PROPOSAL.basicdetailAttribute[0].applicationNumberEntry1, 'a new 17-digit application number');

  const c = orderRec(id).collection;
  eq([c.status, c.proposalNumber, c.refId, c.partyCode, c.collectionNumber, c.voucherNumber, c.receiptAmount, c.premium],
    ['attached', `Q-COLL-${collSeq}`, `REF-COLL-${collSeq}`, `PHI-COLL-${collSeq}`, `PC-26-10001-00${collSeq}`, `54-26-10001-00${collSeq}`, '3369.0', 3369], 'order.collection');
  eq([c.collectionRefNo, c.collectionAmount, c.collectionDateTime, c.startDate, c.endDate, c.applicationNumber, c.trigger, c.attempts, c.note],
    [id, '3369', '2026-12-09 15:22:36', '2026-12-10', '2027-12-09', appNo, 'callback', 1, undefined], 'what was sent');
  const s = await statusOf(id);
  eq([s.status, s.proposalNumber, s.collection.status, s.collection.proposalNumber, s.collection.startDate, s.collection.endDate],
    ['CHARGED', ref, 'attached', `Q-COLL-${collSeq}`, '2026-12-10', '2027-12-09'], 'status: paid, the first proposal, and the one GHI convert');
  eq([s.payment.paymentType, s.payment.pgName, s.payment.bankRefNo, s.payment.datetime], ['DEBITCARD', 'GHI_UAT_BILLDESK', 'ABC123', '2026-12-09 15:22:36'], 'the payment type and gateway stay on the order (GHI\'s collection block has no such fields)');
  const ev = orderRec(id).events.at(-1);
  eq([ev.via, ev.status, ev.applied], ['callback', 'SUCCESS', true], 'the last event is still GHI\'s callback');
  assert(!fs.existsSync(keptFile(ref)), 'the kept proposal is removed once attached');
  attached = { id, ref, refId, collection: c };
});

await test('the callback is answered before GHI answer the proposal with the payment', async () => {
  const { id, ref } = await siteOrder();
  let release;
  const gate = new Promise((r) => { release = r; });
  proposalReply = async (body) => { await gate; return collectionAnswer(body); };
  try {
    const res = await postCallback(ghiCallback(id, ref));
    eq([res.status, await res.text()], [200, '{"responseCode":"200","responseMessage":"Success"}'], 'answered');
    for (let i = 0; i < 50 && orderRec(id).collection?.status !== 'sending'; i += 1) await new Promise((r) => { setTimeout(r, 10); }); // eslint-disable-line no-await-in-loop
    eq([orderRec(id).status, orderRec(id).collection.status], ['CHARGED', 'sending'], 'paid; the proposal is still with GHI');
    eq((await statusOf(id)).collection.status, 'sending', 'the status says so');
  } finally {
    release();
    await payments.collectionSettled(id);
    proposalReply = null;
  }
  eq(orderRec(id).collection.status, 'attached', 'then attached');
});

await test('duplicate callbacks (again, later, and two at once) send nothing more', async () => {
  const sends = collectionSends().length;
  for (let i = 0; i < 2; i += 1) {
    // eslint-disable-next-line no-await-in-loop
    eq((await payByGhi(attached.id, attached.ref)).status, 200, 'acknowledged');
  }
  eq(orderRec(attached.id).events.at(-1).note, 'duplicate', 'recorded as a duplicate');
  eq(collectionSends().length, sends, 'nothing sent for the repeats');
  eq(orderRec(attached.id).collection.proposalNumber, attached.collection.proposalNumber, 'the attached proposal is kept');

  const { id, ref } = await siteOrder();
  const both = await Promise.all([postCallback(ghiCallback(id, ref)), postCallback(ghiCallback(id, ref))]);
  eq(both.map((r) => r.status), [200, 200], 'both acknowledged');
  await payments.collectionSettled(id);
  eq(collectionSends().length, sends + 1, 'one proposal with the payment for two callbacks at once');
  eq(orderRec(id).events.slice(-2).map((e) => e.note ?? null), [null, 'duplicate'], 'one applied, one duplicate');
  const again = await payments.attachCollection(id, { trigger: 'manual' });
  eq([again.outcome, collectionSends().length], ['refused', sends + 1], `a manual send after it is refused (${again.note})`);
});

await test('a failed payment sends nothing: GHI\'s failure status, an unknown Collection status, an unverified redirect', async () => {
  const sends = collectionSends().length;
  const failed = await siteOrder();
  const auth = { Authorization: `Bearer ${token}` };
  eq((await call('POST', '/galaxy-health/payment/callback', resultFor(failed.id, 'AUTHORIZATION_FAILED', { proposalNo: failed.ref }), auth)).status, 200, 'failure acknowledged');
  await payments.collectionSettled(failed.id);
  eq([(await statusOf(failed.id)).status, orderRec(failed.id).collection], ['AUTHORIZATION_FAILED', undefined], 'failed, no collection');

  const unknown = await siteOrder();
  await payByGhi(unknown.id, unknown.ref, (b) => b.replace('"status":"SUCCESS"', '"status":"FAILED"'));
  eq([(await statusOf(unknown.id)).status, orderRec(unknown.id).events.at(-1).note, orderRec(unknown.id).collection], ['CREATED', 'unknown status', undefined], 'not applied, no collection');

  const redirected = await siteOrder();
  const r = await fetch(`${APP}/galaxy-health/payment/return?${new URLSearchParams(resultFor(redirected.id, 'CHARGED', { proposalNo: redirected.ref }))}`, { redirect: 'manual' });
  eq(r.status, 303, 'the buyer is sent on');
  await payments.collectionSettled(redirected.id);
  eq([(await statusOf(redirected.id)).status, orderRec(redirected.id).collection], ['CREATED', undefined], 'a redirect sets nothing');

  eq(collectionSends().length, sends, 'GHI received no proposal with a payment');
  for (const o of [failed, unknown, redirected]) assert(fs.existsSync(keptFile(o.ref)), 'the proposal stays kept (the buyer may pay again)');
});

await test('GHI refuse (400): failed, with GHI\'s code, reason and requestUID; the order stays paid; a manual retry keeps the application number', async () => {
  const { id, ref } = await siteOrder();
  proposalReply = () => ghiRefusal(400, 'CBOSRES-4004', 'Instrument Number already present');
  const from = logged.length;
  try {
    eq((await payByGhi(id, ref)).reply, '{"responseCode":"200","responseMessage":"Success"}', 'the callback is still answered as GHI expect');
  } finally {
    proposalReply = null;
  }
  const c = orderRec(id).collection;
  eq([c.status, c.errorCode, c.ghiStatusCode, c.errorDesc, c.requestUID, c.httpStatus, c.retryable],
    ['failed', 'UPSTREAM_ERROR', 'CBOSRES-4004', 'Instrument Number already present', ghiProposalUids.at(-1), 400, false], 'order.collection');
  assert(/^2522-/.test(c.requestUID), 'GHI\'s requestUID (our channel\'s, echoed by GHI)');
  eq([orderRec(id).status, (await statusOf(id)).collection.status], ['CHARGED', 'failed'], 'paid; the status shows the failure');
  assert(fs.existsSync(keptFile(ref)), 'the proposal stays kept for a retry');
  assert(logged.slice(from).some((l) => l.includes('collection NOT attached') && l.includes(c.requestUID)), 'logged as an error with GHI\'s requestUID');

  // By hand once the cause is fixed: GHI already hold that application number → the
  // first proposal is named and recorded, nothing new is created.
  const firstAppNo = c.applicationNumber;
  proposalReply = (body) => ghiRefusal(400, 'CBOSRES-4004', `Application Number ${body.basicdetailAttribute[0].applicationNumberEntry1} already exists for proposal Q-COLL-EARLIER`);
  let r;
  try { r = await payments.attachCollection(id, { trigger: 'manual' }); } finally { proposalReply = null; }
  eq(collectionSends().at(-1).basicdetailAttribute[0].applicationNumberEntry1, firstAppNo, 'the retry sent the same application number');
  const c2 = orderRec(id).collection;
  eq([r.outcome, c2.status, c2.proposalNumber, c2.attempts, c2.trigger, c2.note], ['attached', 'attached', 'Q-COLL-EARLIER', 2, 'manual', 'GHI already had this proposal from an earlier try'], 'recorded from GHI\'s answer');
});

await test('GHI\'s 500 or no answer: failed and retryable; a manual retry attaches it', async () => {
  const { id, ref } = await siteOrder();
  proposalReply = () => ghiRefusal(500, 'CBOSRES-500', 'An error occurred. Please contact support with the request ID');
  try { await payByGhi(id, ref); } finally { proposalReply = null; }
  const c = orderRec(id).collection;
  eq([c.status, c.ghiStatusCode, c.httpStatus, c.retryable], ['failed', 'CBOSRES-500', 500, true], 'failed, retryable');
  const r = await payments.attachCollection(id, { trigger: 'manual' });
  eq([r.outcome, orderRec(id).collection.status, orderRec(id).collection.attempts], ['attached', 'attached', 2], 'attached on the retry');
  eq(collectionSends().at(-1).basicdetailAttribute[0].applicationNumberEntry1, c.applicationNumber, 'same application number');
});

await test('no kept proposal (made before this change, or elsewhere): not_sent with the reason, GHI not contacted', async () => {
  const sends = ghiProposals.length;
  const id = await newOrder({ txnAmount: '336900', referenceNo: 'Q-NOT-KEPT-1' });
  await payByGhi(id, 'Q-NOT-KEPT-1');
  const c = orderRec(id).collection;
  eq([orderRec(id).status, c.status, c.note], ['CHARGED', 'not_sent', 'the proposal was not kept (made before this change, or on another server)'], 'recorded');
  eq(ghiProposals.length, sends, 'nothing sent');
});

const { spawn } = await import('node:child_process');
const reportOf = (output) => JSON.parse(output.slice(output.indexOf('{\n  "mode"')));
const runAttach = (...args) => new Promise((resolve) => {
  const child = spawn(process.execPath, ['scripts/galaxy-attach-collection.js', ...args], { cwd: REPO, env: { ...process.env, DOTENV_CONFIG_QUIET: 'true' } });
  let output = '';
  child.stdout.on('data', (d) => { output += d; });
  child.stderr.on('data', (d) => { output += d; });
  child.on('close', (code) => resolve({ code, output }));
});

await test('GX_COLLECTION_ATTACH off: not_sent; the script\'s dry run sends and writes nothing, --send attaches it', async () => {
  const { id, ref } = await siteOrder();
  config.galaxy.payment.attachCollection = false;
  try { await payByGhi(id, ref); } finally { config.galaxy.payment.attachCollection = true; }
  eq([orderRec(id).collection.status, orderRec(id).collection.note], ['not_sent', 'GX_COLLECTION_ATTACH is off'], 'recorded');

  const sends = ghiProposals.length;
  const orderBefore = fs.readFileSync(orderPath(id), 'utf8');
  const dry = await runAttach('--order', id, '--json');
  eq(dry.code, 0, dry.output.slice(0, 400));
  const report = reportOf(dry.output);
  eq([report.mode, report.outcome, report.plan.collectionRefNo, report.plan.collectionAmount, report.plan.startDate], ['dry run', 'would send', id, '3369', '2026-12-10'], 'dry run report');
  eq([ghiProposals.length, fs.readFileSync(orderPath(id), 'utf8')], [sends, orderBefore], 'nothing sent, nothing written');
  const withBody = await runAttach('--order', id, '--body');
  assert(withBody.output.includes('collectionFlag') && !withBody.output.includes(PERSON.pan) && !withBody.output.includes(PERSON.mobile), 'the printed body is masked');

  const sent = await runAttach('--order', id, '--send', '--json');
  eq(sent.code, 0, sent.output.slice(0, 400));
  const done = reportOf(sent.output);
  eq([done.outcome, done.collection.status, ghiProposals.length], ['attached', 'attached', sends + 1], 'sent once and attached');
  eq(orderRec(id).collection.trigger, 'manual', 'by hand');
  const repeat = await runAttach('--order', id, '--send', '--json');
  eq([reportOf(repeat.output).outcome, ghiProposals.length], ['refused', sends + 1], 'a second --send is refused');
});

await test('GHI\'s policy callback for the proposal they converted (the one with the payment) is recorded on the paid order', async () => {
  const no = nextPolicyNo();
  eq(await replyOf(await postPolicy({ referenceNo: attached.collection.proposalNumber, policyNo: no })), [200, { statusCode: '200', statusDescription: 'OK' }], 'by the new proposal number');
  eq((await statusOf(attached.id)).policy.policyNumber, no, 'recorded on the order');

  const { id, ref } = await siteOrder();
  await payByGhi(id, ref);
  const c = orderRec(id).collection;
  const no2 = nextPolicyNo();
  eq((await postPolicy({ referenceNo: c.proposalNumber, policyNo: no2, orderId: id, refId: c.refId })).status, 200, 'with orderId and the new proposal\'s refId');
  eq((await statusOf(id)).policy.policyNumber, no2, 'recorded');

  const other = await siteOrder();
  await payByGhi(other.id, other.ref);
  const no3 = nextPolicyNo();
  eq((await postPolicy({ referenceNo: other.ref, policyNo: no3, orderId: other.id, refId: other.refId })).status, 200, 'by createOrder\'s referenceNo, as before');
  eq((await postPolicy({ referenceNo: c.proposalNumber, policyNo: nextPolicyNo(), orderId: other.id })).status, 409, 'another order\'s new proposal is still refused');
});

await test('dates and amounts: next day 00:00 across month, year and 29 Feb; rupees as GHI\'s request', () => {
  const p = collectionSvc.policyPeriodAfter;
  eq(p('2026-12-18 11:42:11'), { startDate: '2026-12-19', endDate: '2027-12-18', startTime: '00:00:00' }, 'a UAT payment\'s time (18 Dec 2026)');
  eq(p('2026-12-31 23:59:59'), { startDate: '2027-01-01', endDate: '2027-12-31', startTime: '00:00:00' }, 'new year');
  eq(p('2028-02-28 10:00:00'), { startDate: '2028-02-29', endDate: '2029-02-28', startTime: '00:00:00' }, 'leap day');
  eq(p('2027-02-28 00:00:00'), { startDate: '2027-03-01', endDate: '2028-02-29', startTime: '00:00:00' }, 'into a leap year');
  eq([p('2026-02-30 10:00:00'), p('2026-12-09T15:22:36'), p('2026-12-09 24:00:00'), p(''), p(null)], [null, null, null, null, null], 'not GHI\'s format');
  eq([collectionSvc.rupeesText('336900'), collectionSvc.rupeesText(336950), collectionSvc.rupeesText('0'), collectionSvc.rupeesText('abc')], ['3369', '3369.50', null, null], 'rupees');
});

await test('a kept proposal is removed after 7 days', () => {
  const file = keptFile('Q-OLD-1');
  fs.writeFileSync(file, JSON.stringify({ proposalNumber: 'Q-OLD-1', body: {} }));
  const fresh = keptFile('Q-FRESH-1');
  fs.writeFileSync(fresh, JSON.stringify({ proposalNumber: 'Q-FRESH-1', body: {} }));
  const eightDaysAgo = new Date(Date.now() - 8 * 86400000);
  fs.utimesSync(file, eightDaysAgo, eightDaysAgo);
  collectionSvc.pruneProposals();
  eq([fs.existsSync(file), fs.existsSync(fresh)], [false, true], 'old removed, fresh kept');
  fs.rmSync(fresh, { force: true });
});

// ═════════════════════════════════════════════════════════════════════════════
heading('L. Logging never leaks a credential or personal data');

await test('no appKey, ops key, private key, PAN, mobile or e-mail was logged', () => {
  const all = logged.join('\n');
  const privateKeys = keyStore.responseKeys();
  assert(privateKeys.length >= 2, 'no private keys to check the log for');
  for (const [name, value] of [
    ['appKey', SECRETS.appKey], ['ops key', SECRETS.opsKey], ['payment client secret', SECRETS.payClientSecret], ['PAN', PERSON.pan], ['mobile', PERSON.mobile], ['e-mail', PERSON.email],
    ['second client id', SECRETS.payClientId2], ['second client secret', SECRETS.payClientSecret2], ['redirect salt', SECRETS.redirectSalt], ['redirect IV', SECRETS.redirectIv],
    ['GHI private key', ghiKeys.privateKey.split('\n')[1]],
    ...privateKeys.map((k, i) => [`NovaCred private key ${i}`, k.split('\n')[1]]),
  ]) {
    assert(!all.includes(value), `${name} appeared in the log`);
  }
  assert(!all.includes('PRIVATE KEY'), 'a private key appeared in the log');
  return `${logged.length} log lines checked`;
});

// ── Done ────────────────────────────────────────────────────────────────────

server.close();
mock.close();
await db.closePool().catch(() => {});
fs.rmSync(KEY_DIR, { recursive: true, force: true });
fs.rmSync(PAY_DIR, { recursive: true, force: true });

const failed = results.filter((r) => !r.ok);
out(`\n${results.length - failed.length}/${results.length} passed`);
if (failed.length) {
  out('\nFailed:');
  for (const f of failed) out(`  ✗ [${f.section}] ${f.name}\n      ${f.error.split('\n').join('\n      ')}`);
}
process.exit(failed.length ? 1 : 0);
