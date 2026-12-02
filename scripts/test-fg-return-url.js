// Proves where Future Generali's payment callback sends the buyer, over real
// HTTP against the real Express app: POST /health/future-generali/payment/session
// (with and without frontendReturnUrl), then FG's callback as their UAT gateway
// sends it (a plaintext form POST: WS_P_ID, TID, PGID, Premium, Response).
//
// Replays 2 Dec 2026: Generali Central's tester paid on UAT (TP4150, TID
// NC1796191304817, PGID 31543811409, ₹17,384) and landed on the old app,
// insurance.tommyandfurry.com/tommyandfurryuat/#/health-insurance/fg-return,
// which no longer answers, because the server's FRONTEND_URL is still the old app.
//
// Nothing is sent anywhere: no proposal is held, so a Success callback starts no
// issuance; MySQL is pointed at a port nothing listens on, so every audit write
// fails into safeSave. The payment settings are dummies (the form is built,
// never submitted).
//
//   npm run test:fg-return
//
// The store writes into a fresh temporary directory, or into an existing one
// named by FG_RETURN_TARGET_DIR; only files this run created are removed.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { format } from 'node:util';

const givenDir = process.env.FG_RETURN_TARGET_DIR;
const dir = givenDir || mkdtempSync(join(tmpdir(), 'fg-return-test-'));
const existing = new Set(readdirSync(dir));
const writtenByThisRun = (name) => !existing.has(name) && name.includes('.fg-return.json');

// The UAT server's effective values (GET /future-generali/config/test, 2 Dec 2026).
const OLD_APP = 'https://insurance.tommyandfurry.com/tommyandfurryuat/#/health-insurance';
const UAT_SITE_BASE = 'https://uat-site.tommyandfurry.com/insurance/get-quote/health';
const UAT_SITE_PAGE = `${UAT_SITE_BASE}/fg-return`;
const LOCAL_PAGE = 'http://localhost:5173/insurance/get-quote/health/fg-return';

process.env.NODE_ENV = 'uat';
process.env.FRONTEND_URL = OLD_APP;
process.env.FG_FRONTEND_RETURN_PATH = '/fg-return';
// Empty rather than deleted, so a .env in the working directory cannot fill them in.
process.env.FG_FRONTEND_URL = '';
process.env.FG_FRONTEND_RETURN_ORIGINS = '';
process.env.NIVABUPA_FRONTEND_RETURN_ORIGINS = '';
process.env.FG_RETURN_TARGET_DIR = dir;
process.env.FG_PAYMENT_GATEWAY_URL = 'https://fgnluat.fggeneral.in/Ecom_UAT/WEBAPPLN/UI/Common/WebAggPayNew.aspx';
process.env.FG_PAYMENT_RETURN_URL = 'https://healthinsurance.tommyandfurry.com/health/future-generali/payment/return';
process.env.FG_PG_CRYPTO_KEY = '12345678';
process.env.FG_PG_CRYPTO_IV = '1,2,3,4,5,6,7,8';
process.env.NIVABUPA_DB_HOST = '127.0.0.1';
process.env.NIVABUPA_DB_PORT = '1';

const { default: config } = await import('../src/config/env.js');
const { createApp } = await import('../src/app.js');
const { default: db } = await import('../src/db/index.js');

const logs = [];
const savedConsole = { log: console.log, warn: console.warn, error: console.error };
let server;
let base;

before(async () => {
  for (const method of Object.keys(savedConsole)) console[method] = (...args) => logs.push(format(...args));
  server = createApp().listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  await new Promise((resolve) => server.close(resolve));
  await db.closePool().catch(() => undefined);
  Object.assign(console, savedConsole);
  for (const name of readdirSync(dir)) {
    if (writtenByThisRun(name)) unlinkSync(join(dir, name));
  }
  if (!givenDir) rmSync(dir, { recursive: true, force: true });
});

// The body the new site sends (src/services/health/fg/payment.ts), as JSON.
function sessionBody(transactionId, extra = {}) {
  return {
    transactionId,
    paymentOption: '3',
    proposalNumber: 'PR_1234567890123',
    premiumAmount: 17384,
    customer: { firstName: 'Asha', lastName: 'Rao', mobile: '9876543210', email: 'asha@example.com' },
    ...extra,
  };
}

async function startPayment(body) {
  const res = await fetch(`${base}/health/future-generali/payment/session`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: 'https://uat-site.tommyandfurry.com' },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() };
}

// FG's gateway: a form POST to the ResponseURL, as on UAT (plaintext fields).
async function fgCallback(fields) {
  const res = await fetch(`${base}/health/future-generali/payment/return`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(fields).toString(),
    redirect: 'manual',
  });
  const location = res.headers.get('location');
  const why = location ? '' : `${await res.text()}\n${logs.slice(-12).join('\n')}`;
  return { status: res.status, location, why };
}

const paid = (tid, wsPId) => ({ WS_P_ID: wsPId, TID: tid, PGID: '31543811409', Premium: '17384.00', Response: 'Success' });

function refOf(location) {
  return new URL(location.replace('#/', '')).searchParams.get('ref');
}

test('defaults: uat-site and www may name a page, and with FG_FRONTEND_URL unset the default is still FRONTEND_URL', () => {
  assert.deepEqual(config.fg.frontendReturnOrigins, ['https://uat-site.tommyandfurry.com', 'https://www.tommyandfurry.com']);
  assert.equal(config.fg.frontendUrl, null);
  assert.equal(config.fg.returnTargets.dir, dir);
});

test('2 Dec replay, before the fix: a payment that names no page lands on the old app (unchanged behaviour)', async () => {
  const started = await startPayment(sessionBody('NC1796191304817'));
  assert.equal(started.status, 200, JSON.stringify(started.body));
  const back = await fgCallback(paid('NC1796191304817', 'TP4150'));
  assert.equal(back.status, 303, back.why);
  assert.ok(back.location.startsWith(`${OLD_APP}/fg-return?ref=`), back.location);
});

test('2 Dec replay, with the fix: the uat-site payment comes back to uat-site, and the result reads there', async () => {
  const tid = 'NC1796191304818';
  const started = await startPayment(sessionBody(tid, { frontendReturnUrl: UAT_SITE_PAGE }));
  assert.equal(started.status, 200, JSON.stringify(started.body));

  // Kept on disk against the TransactionID, exactly as sent.
  const kept = JSON.parse(readFileSync(join(dir, `${tid}.fg-return.json`), 'utf8'));
  assert.equal(kept.url, UAT_SITE_PAGE);
  assert.ok(logs.some((line) => line.includes(`Return page for ${tid}: ${UAT_SITE_PAGE}`)));

  const back = await fgCallback(paid(tid, 'TP4151'));
  assert.equal(back.status, 303, back.why);
  assert.ok(back.location.startsWith(`${UAT_SITE_PAGE}?ref=`), back.location);

  // The page then reads the payment by that ref.
  const res = await fetch(`${base}/health/future-generali/payment/result/${refOf(back.location)}`);
  const result = await res.json();
  assert.equal(res.status, 200);
  assert.equal(result.data.status, 'success');
  assert.equal(result.data.wsPId, 'TP4151');
  assert.equal(result.data.transactionId, tid);
});

test('the return page never reaches the gateway form: same fields and CheckSum as a payment that names none', async () => {
  const plain = await startPayment(sessionBody('NC2000000000001'));
  const named = await startPayment(sessionBody('NC2000000000001', { frontendReturnUrl: UAT_SITE_PAGE }));
  assert.equal(named.status, 200);
  assert.deepEqual(named.body.fields, plain.body.fields);
  assert.equal(JSON.stringify(named.body).includes('uat-site'), false);
  const responseUrl = named.body.fields.find((field) => field.name === 'ResponseURL').value;
  assert.equal(responseUrl, process.env.FG_PAYMENT_RETURN_URL);
});

test('a page on a site that is not allowed, or not an /fg-return page, is ignored: the payment goes ahead to the default', async () => {
  for (const [tid, page] of [
    ['NC3000000000001', 'https://evil.example/insurance/get-quote/health/fg-return'],
    ['NC3000000000002', 'https://uat-site.tommyandfurry.com/insurance/get-quote/health/nivabupa-return'],
    ['NC3000000000003', `${UAT_SITE_PAGE}?next=https://evil.example`],
    ['NC3000000000004', LOCAL_PAGE],
  ]) {
    const started = await startPayment(sessionBody(tid, { frontendReturnUrl: page }));
    assert.equal(started.status, 200, `${page}: ${JSON.stringify(started.body)}`);
    assert.equal(existsSync(join(dir, `${tid}.fg-return.json`)), false, page);
    const back = await fgCallback(paid(tid, `TP${tid.slice(-4)}`));
    assert.ok(back.location.startsWith(`${OLD_APP}/fg-return?ref=`), `${page} → ${back.location}`);
  }
  assert.ok(logs.some((line) => line.includes('frontendReturnUrl ignored (origin https://evil.example is not allowed)')));
});

test('FG_FRONTEND_URL moves the default for payments that name no page; a named page still wins', async () => {
  config.fg.frontendUrl = UAT_SITE_BASE;
  try {
    await startPayment(sessionBody('NC4000000000001'));
    const back = await fgCallback(paid('NC4000000000001', 'TP4001'));
    assert.ok(back.location.startsWith(`${UAT_SITE_PAGE}?ref=`), back.location);

    // The FG config test reports the new default.
    const res = await fetch(`${base}/health/future-generali/config/test`);
    const body = await res.json();
    assert.equal(body.data.frontendReturn, UAT_SITE_PAGE);

    config.fg.frontendReturnOrigins = [...config.fg.frontendReturnOrigins, 'http://localhost:5173'];
    await startPayment(sessionBody('NC4000000000002', { frontendReturnUrl: LOCAL_PAGE }));
    const local = await fgCallback(paid('NC4000000000002', 'TP4002'));
    assert.ok(local.location.startsWith(`${LOCAL_PAGE}?ref=`), local.location);
  } finally {
    config.fg.frontendUrl = null;
    config.fg.frontendReturnOrigins = config.fg.frontendReturnOrigins.filter((origin) => origin !== 'http://localhost:5173');
  }
});

test('a page kept by an earlier process (a restart between payment and callback) is still honoured', async () => {
  const tid = 'NC5000000000001';
  writeFileSync(join(dir, `${tid}.fg-return.json`), JSON.stringify({ referenceId: tid, url: UAT_SITE_PAGE, savedAt: new Date().toISOString() }), 'utf8');
  const back = await fgCallback(paid(tid, 'TP5001'));
  assert.ok(back.location.startsWith(`${UAT_SITE_PAGE}?ref=`), back.location);
});

test('a kept page whose site was removed from the list since, or that is older than 72 hours, goes to the default', async () => {
  const stale = 'NC6000000000001';
  writeFileSync(join(dir, `${stale}.fg-return.json`), JSON.stringify({
    referenceId: stale, url: UAT_SITE_PAGE, savedAt: new Date(Date.now() - 73 * 60 * 60 * 1000).toISOString(),
  }), 'utf8');
  const old = await fgCallback(paid(stale, 'TP6001'));
  assert.ok(old.location.startsWith(`${OLD_APP}/fg-return?ref=`), old.location);

  const tid = 'NC6000000000002';
  await startPayment(sessionBody(tid, { frontendReturnUrl: UAT_SITE_PAGE }));
  const saved = config.fg.frontendReturnOrigins;
  config.fg.frontendReturnOrigins = ['https://www.tommyandfurry.com'];
  try {
    const back = await fgCallback(paid(tid, 'TP6002'));
    assert.ok(back.location.startsWith(`${OLD_APP}/fg-return?ref=`), back.location);
  } finally {
    config.fg.frontendReturnOrigins = saved;
  }
});

test('a failed or cancelled payment returns to the named page too', async () => {
  const tid = 'NC7000000000001';
  await startPayment(sessionBody(tid, { frontendReturnUrl: UAT_SITE_PAGE }));
  const back = await fgCallback({ WS_P_ID: 'TP7001', TID: tid, PGID: '', Premium: '17384.00', Response: 'Failure' });
  assert.equal(back.status, 303, back.why);
  assert.ok(back.location.startsWith(`${UAT_SITE_PAGE}?ref=`), back.location);
});
