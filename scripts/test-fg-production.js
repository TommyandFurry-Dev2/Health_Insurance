// Proves that one process serves Generali Central UAT to the UAT site and
// Generali Central PRODUCTION to the production site, over real HTTP against the
// real Express app, and that neither reaches the other:
//
//   * no X-App-Env (the UAT site)  → FG_* : UAT host, UAT partner codes, UAT key
//   * X-App-Env: prod (www)        → FG_PROD_* : production host and path,
//                                    production codes, gateway, key, CKYC login
//   * production refused while FG_PRODUCTION_ENABLED is off or any FG_PROD_* host
//     looks like UAT; the UAT profile refused when it points at production
//   * the payment callback's environment comes from its path
//     (/payment/return/production), and a payment token is only readable in
//     the environment it was made in
//   * the GC-CKYC token is cached per environment
//   * a queued policy PDF is fetched from the environment that issued it
//
// Both "FG"s are one local mock: UAT at http://127.0.0.1:<port>/uat…, production
// at http://127.1:<port>/live…. 127.1 is 127.0.0.1 (the URL parser makes it so),
// written that way only so the production profile's configured hosts do not
// look like UAT to fgEnvironmentRefusal; the /uat and /live paths are what tell
// the two apart in the assertions. Nothing leaves this machine. The checks that the UAT profile
// refuses production hosts call the middleware directly, so even a broken
// refusal could not send a request to Generali Central.
//
//   npm run test:fg-production
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { format } from 'node:util';

// ── The mock FG ─────────────────────────────────────────────────────────────
const received = [];
const mock = http.createServer((req, res) => {
  let body = '';
  req.on('data', (chunk) => { body += chunk; });
  req.on('end', () => {
    received.push({ method: req.method, path: req.url, headers: req.headers, body });
    if (req.url.endsWith('/token')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({
        access_token: req.url.startsWith('/live') ? 'live-token' : 'uat-token', token_type: 'Bearer', expires_in: 3600,
      }));
    }
    if (req.url.includes('/GCKYC/')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ status: 'success', result: { proposal_id: 'PR_1234567890123', url: 'https://kyc.example/x' } }));
    }
    res.writeHead(200, { 'Content-Type': 'text/xml; charset=utf-8' });
    if (req.url.includes('Service1.svc')) {
      return res.end('<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/"><s:Body>'
        + '<GetPDFResponse xmlns="http://tempuri.org/"><GetPDFResult>Kindly contact FG for policy document.</GetPDFResult>'
        + '</GetPDFResponse></s:Body></s:Envelope>');
    }
    return res.end('<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/"><s:Body>'
      + '<CreatePolicyResponse xmlns="http://tempuri.org/"><CreatePolicyResult/></CreatePolicyResponse></s:Body></s:Envelope>');
  });
});
await new Promise((resolve) => mock.listen(0, '127.0.0.1', resolve));
const port = mock.address().port;
const UAT = `http://127.0.0.1:${port}/uat`;
const LIVE = `http://127.1:${port}/live`;

// ── Both profiles. Set before config/env.js is imported; empty rather than
// deleted, so a .env in the working directory cannot fill one in. ───────────
const dir = mkdtempSync(join(tmpdir(), 'fg-production-test-'));
const UAT_SITE = 'https://uat-site.tommyandfurry.com/insurance/get-quote/health';
const WWW = 'https://www.tommyandfurry.com/insurance/get-quote/health';
const RETURN = 'https://healthinsurance.tommyandfurry.com/health/future-generali/payment/return';
Object.assign(process.env, {
  NODE_ENV: 'uat',
  NIVABUPA_DB_HOST: '127.0.0.1',
  NIVABUPA_DB_PORT: '1',
  FRONTEND_URL: 'https://insurance.tommyandfurry.com/tommyandfurryuat/#/health-insurance',
  FG_RETURN_TARGET_DIR: dir,
  FG_FRONTEND_RETURN_ORIGINS: '',
  NIVABUPA_FRONTEND_RETURN_ORIGINS: '',
  FG_DEBUG: '0',

  FG_BO_BASE_URL: UAT,
  FG_BO_SERVICE_PATH: '',
  FG_VENDOR_CODE: 'webagg',
  FG_VENDOR_USER_ID: '',
  FG_AGENT_CODE: '60048599',
  FG_BRANCH_CODE: '51',
  FG_PDF_BASE_URL: `${UAT}pdf`,
  FG_PDF_SERVICE_PATH: '',
  FG_BANCA_CHANNEL: 'Retail sales to Saving Account Customers',
  FG_PAYMENT_GATEWAY_URL: 'https://fgnluat.fggeneral.in/Ecom_UAT/WEBAPPLN/UI/Common/WebAggPayNew.aspx',
  FG_PAYMENT_RETURN_URL: RETURN,
  FG_PG_CRYPTO_KEY: '12345678',
  FG_PG_CRYPTO_IV: '1,2,3,4,5,6,7,8',
  FG_RECONCILE_URL: '',
  FG_GCKYC_ENABLED: 'true',
  FG_GCKYC_TOKEN_URL: `${UAT}/token`,
  FG_GCKYC_BASE_URL: UAT,
  FG_GCKYC_CLIENT_KEY: 'uat-client-key',
  FG_GCKYC_CLIENT_SECRET: 'uat-client-secret',
  FG_GCKYC_USERNAME: 'uat-user',
  FG_GCKYC_PASSWORD: 'uat-password',
  FG_GCKYC_SYSTEM_NAME: 'KYCWEBAGG',
  FG_CKYC_BASE_URL: '',
  FG_FRONTEND_URL: UAT_SITE,

  FG_PRODUCTION_ENABLED: 'true',
  FG_PROD_BO_BASE_URL: LIVE,
  FG_PROD_BO_SERVICE_PATH: '/FG-Health/1.0/CreatePolicy',
  FG_PROD_VENDOR_CODE: 'NOVACRED',
  FG_PROD_VENDOR_USER_ID: '',
  FG_PROD_AGENT_CODE: '60123579',
  FG_PROD_BRANCH_CODE: '16',
  FG_PROD_PDF_BASE_URL: `${LIVE}pdf`,
  FG_PROD_PDF_SERVICE_PATH: '/HealthBuzzPdf/Service1.svc',
  FG_PROD_BANCA_CHANNEL: 'Retail sales to Saving Account Customers',
  FG_PROD_PAYMENT_GATEWAY_URL: 'https://digi.generalicentralinsurance.com/Ecom_NL/WEBAPPLN/UI/Common/WebAggPayNew.aspx',
  FG_PROD_PAYMENT_RETURN_URL: `${RETURN}/production`,
  FG_PROD_PG_CRYPTO_KEY: '87654321',
  FG_PROD_PG_CRYPTO_IV: '8,7,6,5,4,3,2,1',
  FG_PROD_RECONCILE_URL: 'https://gen.futuregenerali.in/quick_pay/quickpay/comservice.asmx',
  FG_PROD_GCKYC_ENABLED: 'true',
  FG_PROD_GCKYC_TOKEN_URL: `${LIVE}/token`,
  FG_PROD_GCKYC_BASE_URL: LIVE,
  FG_PROD_GCKYC_CLIENT_KEY: 'live-client-key',
  FG_PROD_GCKYC_CLIENT_SECRET: 'live-client-secret',
  FG_PROD_GCKYC_USERNAME: 'live-user',
  FG_PROD_GCKYC_PASSWORD: 'live-password',
  FG_PROD_GCKYC_SYSTEM_NAME: 'KYCWEBAGG',
  FG_PROD_GCKYC_VERSION: '2.1.0',
  FG_PROD_CKYC_BASE_URL: '',
  FG_PROD_FRONTEND_URL: WWW,
  FG_PROD_FRONTEND_RETURN_ORIGINS: '',
});

const { default: config, fgEnvironmentRefusal } = await import('../src/config/env.js');
const { createApp } = await import('../src/app.js');
const { default: db } = await import('../src/db/index.js');
const { requireFgClientEnvironment } = await import('../src/middleware/fgClientEnvironment.js');
const { runInFgEnvironment } = await import('../src/helpers/fgEnvironment.helper.js');
const policyPdf = await import('../src/services/policyPdf.service.js');

const logs = [];
const savedConsole = { log: console.log, warn: console.warn, error: console.error };
let server;
let base;

before(async () => {
  for (const method of Object.keys(savedConsole)) console[method] = (...args) => logs.push(format(...args));
  server = createApp().listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  base = `http://127.0.0.1:${server.address().port}/health/future-generali`;
});

after(async () => {
  await new Promise((resolve) => server.close(resolve));
  await new Promise((resolve) => mock.close(resolve));
  await db.closePool().catch(() => undefined);
  Object.assign(console, savedConsole);
  rmSync(dir, { recursive: true, force: true });
});

const PROD = { 'X-App-Env': 'prod' };

async function call(method, path, body, headers = {}) {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
    redirect: 'manual',
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* a redirect or XML */ }
  return { status: res.status, body: json, text, location: res.headers.get('location') };
}

// What reached the mock during fn().
async function capture(fn) {
  const from = received.length;
  const result = await fn();
  return { result, calls: received.slice(from) };
}

const tag = (xml, name) => (xml.match(new RegExp(`<${name}>([^<]*)</${name}>`)) || [])[1];

function quoteBody() {
  return {
    product: 'HEALTH_ABSOLUTE',
    policy: { startDate: '18/12/2026', endDate: '17/12/2027' },
    client: {
      salutation: 'MR', firstName: 'Test', lastName: 'Buyer', dob: '06/09/1992', gender: 'M', maritalStatus: 'M',
      occupation: 'COME', pan: 'ABCPE1234F',
      address1: {
        line1: '12 MG Road', line2: 'Indiranagar', pincode: '560038', city: 'Bengaluru', state: 'Karnataka',
        mobileNo: '9876543210', email: 'buyer@example.test',
      },
    },
    risk: {
      members: [{
        memberId: 1, insuredName: 'Test Buyer', insuredDob: '06/09/1992', insuredGender: 'M', insuredOccupation: 'COME',
        coverType: 'Classic', sumInsured: 500000, relation: 'SELF', nomineeName: 'Kiran Devi', nomineeRelation: 'MOTH',
        height: 172, weight: 70,
      }],
    },
  };
}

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

// FG's response encryption: single DES as 3DES with the key repeated (fgPayment.helper.js).
function encrypt(plain, key, iv) {
  const raw = Buffer.from(key, 'utf8');
  const cipher = crypto.createCipheriv('des-ede3-cbc', Buffer.concat([raw, raw, raw]), Buffer.from(iv.split(',').map(Number)));
  return Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]).toString('base64');
}

async function callback(path, fields) {
  const res = await fetch(`${base}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(fields).toString(),
    redirect: 'manual',
  });
  return { status: res.status, location: res.headers.get('location') };
}

const refOf = (location) => new URL(location).searchParams.get('ref');

// ── config/test ─────────────────────────────────────────────────────────────

test('config/test: the UAT answer is unchanged, and production is reported beside it, ready', async () => {
  const { status, body } = await call('GET', '/config/test');
  assert.equal(status, 200);
  const d = body.data;
  assert.equal(d.quote.endpoint, `${UAT}/BO/Service.svc`);
  assert.equal(d.payment.responseUrl, RETURN);
  assert.equal(d.frontendReturn, `${UAT_SITE}/fg-return`);
  assert.equal(d.policyDocument.endpoint, `${UAT}pdf/TCSPDFService/Service1.svc`);

  const p = d.production;
  assert.equal(p.enabled, true);
  assert.equal(p.configured, true, JSON.stringify(p));
  assert.equal(p.refusal, null);
  assert.deepEqual(p.missing, []);
  assert.equal(p.quote.endpoint, `${LIVE}/FG-Health/1.0/CreatePolicy`);
  assert.equal(p.payment.gatewayUrl, process.env.FG_PROD_PAYMENT_GATEWAY_URL);
  assert.equal(p.payment.responseUrl, `${RETURN}/production`);
  assert.equal(p.policyDocument.endpoint, `${LIVE}pdf/HealthBuzzPdf/Service1.svc`);
  assert.equal(p.frontendReturn, `${WWW}/fg-return`);
  assert.deepEqual(p.frontendReturnOrigins, ['https://www.tommyandfurry.com']);
  assert.equal(JSON.stringify(body).includes('NOVACRED'), false, 'a partner code in config/test');
  assert.equal(JSON.stringify(body).includes('live-password'), false, 'a credential in config/test');
});

// ── Quote ───────────────────────────────────────────────────────────────────

test('quote from the UAT site (no header) goes to FG UAT with the UAT partner codes', async () => {
  const { calls } = await capture(() => call('POST', '/quote', quoteBody()));
  assert.equal(calls.length, 1, JSON.stringify(calls.map((c) => c.path)));
  const [c] = calls;
  assert.equal(c.path, '/uat/BO/Service.svc');
  assert.equal(c.headers.soapaction, 'http://tempuri.org/IService/CreatePolicy');
  const xml = c.body.replace(/&lt;/g, '<').replace(/&gt;/g, '>');
  assert.equal(tag(xml, 'VendorCode'), 'webagg');
  assert.equal(tag(xml, 'AgentCode'), '60048599');
  assert.equal(tag(xml, 'BranchCode'), '51');
});

test('quote from the production site (X-App-Env: prod) goes to FG production\'s gateway path with the production codes', async () => {
  const { calls } = await capture(() => call('POST', '/quote', quoteBody(), PROD));
  assert.equal(calls.length, 1, JSON.stringify(calls.map((c) => c.path)));
  const [c] = calls;
  assert.equal(c.path, '/live/FG-Health/1.0/CreatePolicy');
  assert.equal(c.headers.soapaction, 'http://tempuri.org/IService/CreatePolicy');
  const xml = c.body.replace(/&lt;/g, '<').replace(/&gt;/g, '>');
  assert.equal(tag(xml, 'VendorCode'), 'NOVACRED');
  assert.equal(tag(xml, 'VendorUserId'), 'NOVACRED');
  assert.equal(tag(xml, 'AgentCode'), '60123579');
  assert.equal(tag(xml, 'BranchCode'), '16');
  assert.equal(xml.includes('webagg'), false, 'a UAT code in a production request');
  assert.equal(xml.includes('60048599'), false, 'a UAT code in a production request');
});

test('X-App-Env: uat is UAT; an unknown X-App-Env is refused before FG', async () => {
  const uat = await capture(() => call('POST', '/quote', quoteBody(), { 'X-App-Env': 'uat' }));
  assert.equal(uat.calls[0]?.path, '/uat/BO/Service.svc');
  const odd = await capture(() => call('POST', '/quote', quoteBody(), { 'X-App-Env': 'staging' }));
  assert.equal(odd.result.status, 403);
  assert.equal(odd.result.body.error.code, 'ENVIRONMENT_MISMATCH');
  assert.equal(odd.calls.length, 0);
});

test('production is refused, before FG, while FG_PRODUCTION_ENABLED is off — and config/test says so', async () => {
  config.fgProduction.enabled = false;
  try {
    const { result, calls } = await capture(() => call('POST', '/quote', quoteBody(), PROD));
    assert.equal(result.status, 403);
    assert.equal(result.body.error.code, 'ENVIRONMENT_MISMATCH');
    assert.match(result.body.error.message, /FG_PRODUCTION_ENABLED/);
    assert.equal(calls.length, 0);
    const probe = await call('GET', '/config/test');
    assert.equal(probe.body.data.production.enabled, false);
    // The UAT site is unaffected.
    const uat = await capture(() => call('POST', '/quote', quoteBody()));
    assert.equal(uat.calls[0]?.path, '/uat/BO/Service.svc');
  } finally {
    config.fgProduction.enabled = true;
  }
});

test('production pointed at a UAT host is refused, naming the variable, and reported not ready', async () => {
  for (const [field, set, name] of [
    ['boBaseUrl', (p, v) => { p.boBaseUrl = v; }, 'FG_PROD_BO_BASE_URL'],
    ['gatewayUrl', (p, v) => { p.payment.gatewayUrl = v; }, 'FG_PROD_PAYMENT_GATEWAY_URL'],
  ]) {
    const saved = field === 'gatewayUrl' ? config.fgProduction.payment.gatewayUrl : config.fgProduction[field];
    set(config.fgProduction, field === 'gatewayUrl'
      ? 'https://fgnluat.fggeneral.in/Ecom_UAT/WEBAPPLN/UI/Common/WebAggPayNew.aspx'
      : 'https://healthuat.generalicentralinsurance.com');
    try {
      assert.match(fgEnvironmentRefusal('production'), new RegExp(name));
      const { result, calls } = await capture(() => call('POST', '/ckyc/status', { proposalId: 'PR_1' }, PROD));
      assert.equal(result.status, 403, name);
      assert.equal(calls.length, 0, name);
      const probe = await call('GET', '/config/test');
      assert.match(probe.body.data.production.refusal, new RegExp(name));
    } finally {
      set(config.fgProduction, saved);
    }
  }
  assert.equal(fgEnvironmentRefusal('production'), null);
});

test('the UAT profile pointed at FG production is refused (no request is made: the middleware is called directly)', () => {
  const saved = config.fgUat.boBaseUrl;
  config.fgUat.boBaseUrl = 'https://apigw.generalicentralinsurance.com';
  try {
    assert.match(fgEnvironmentRefusal('uat'), /FG_BO_BASE_URL point.*PRODUCTION/);
    let answered = null;
    let nextCalled = false;
    const req = { method: 'POST', path: '/quote', originalUrl: '/health/future-generali/quote', get: () => undefined };
    const res = { status(code) { answered = { code }; return this; }, json(body) { answered.body = body; return this; } };
    requireFgClientEnvironment(req, res, () => { nextCalled = true; });
    assert.equal(nextCalled, false);
    assert.equal(answered.code, 403);
    assert.equal(answered.body.error.code, 'ENVIRONMENT_MISMATCH');
  } finally {
    config.fgUat.boBaseUrl = saved;
  }
  assert.equal(fgEnvironmentRefusal('uat'), null);
});

// ── Payment ─────────────────────────────────────────────────────────────────

test('payment session: each site gets its own gateway and its own ResponseURL', async () => {
  const uat = await call('POST', '/payment/session', sessionBody('NC5000000000001'));
  assert.equal(uat.status, 200, JSON.stringify(uat.body));
  assert.equal(uat.body.url, process.env.FG_PAYMENT_GATEWAY_URL);
  assert.equal(uat.body.fields.find((f) => f.name === 'ResponseURL').value, RETURN);

  const live = await call('POST', '/payment/session', sessionBody('NC5000000000002'), PROD);
  assert.equal(live.status, 200, JSON.stringify(live.body));
  assert.equal(live.body.url, process.env.FG_PROD_PAYMENT_GATEWAY_URL);
  assert.equal(live.body.fields.find((f) => f.name === 'ResponseURL').value, `${RETURN}/production`);
  // Same TransactionID/amount, different environment → different CheckSum input, same field names.
  assert.deepEqual(live.body.fields.map((f) => f.name), uat.body.fields.map((f) => f.name));
});

test('a production callback is decrypted with the production key and sends the buyer to www; its result reads only on www', async () => {
  const plain = 'WS_P_ID=TPLIVE1&TID=NC5000000000002&PGID=99999&Premium=17384.00&Response=Success';
  const back = await callback('/payment/return/production', { ResponseData: encrypt(plain, '87654321', '8,7,6,5,4,3,2,1') });
  assert.equal(back.status, 303);
  assert.ok(back.location.startsWith(`${WWW}/fg-return?ref=`), back.location);
  const ref = refOf(back.location);

  const onWww = await call('GET', `/payment/result/${ref}`, undefined, PROD);
  assert.equal(onWww.status, 200, JSON.stringify(onWww.body));
  assert.equal(onWww.body.data.status, 'success');
  assert.equal(onWww.body.data.wsPId, 'TPLIVE1');

  // The UAT site cannot read it, nor issue against it.
  const onUat = await call('GET', `/payment/result/${ref}`);
  assert.equal(onUat.status, 404);
  const issueOnUat = await capture(() => call('POST', '/payment/issue', { token: ref, proposal: quoteBody() }));
  assert.equal(issueOnUat.result.status, 400);
  assert.equal(issueOnUat.calls.length, 0);
});

test('the same production ciphertext on the UAT callback is not readable (UAT key): recorded unverified, never success', async () => {
  const plain = 'WS_P_ID=TPLIVE2&TID=NC5000000000003&PGID=99998&Premium=17384.00&Response=Success';
  const back = await callback('/payment/return', { ResponseData: encrypt(plain, '87654321', '8,7,6,5,4,3,2,1') });
  assert.equal(back.status, 303);
  assert.ok(back.location.startsWith(`${UAT_SITE}/fg-return?ref=`), back.location);
  const result = await call('GET', `/payment/result/${refOf(back.location)}`);
  assert.equal(result.status, 200);
  assert.notEqual(result.body.data.status, 'success');
});

test('a UAT callback still works exactly as before: UAT key, uat-site page, readable on the UAT site only', async () => {
  const plain = 'WS_P_ID=TPUAT1&TID=NC5000000000001&PGID=11111&Premium=17384.00&Response=Success';
  const back = await callback('/payment/return', { ResponseData: encrypt(plain, '12345678', '1,2,3,4,5,6,7,8') });
  assert.ok(back.location.startsWith(`${UAT_SITE}/fg-return?ref=`), back.location);
  const ref = refOf(back.location);
  const onUat = await call('GET', `/payment/result/${ref}`);
  assert.equal(onUat.body.data.status, 'success');
  assert.equal(onUat.body.data.wsPId, 'TPUAT1');
  assert.equal((await call('GET', `/payment/result/${ref}`, undefined, PROD)).status, 404);
});

// ── CKYC ────────────────────────────────────────────────────────────────────

test('GC-CKYC: each environment logs in with its own credentials, keeps its own token, and uses its own version', async () => {
  const body = { reqId: 'T-1', idType: 'PAN', idNum: 'ABCPE1234F', fullName: 'Test Buyer', gender: 'M', dob: '06-09-1992', mobile: '9876543210' };
  const uat = await capture(() => call('POST', '/ckyc/create', body));
  const live = await capture(() => call('POST', '/ckyc/create', body, PROD));
  const again = await capture(() => call('POST', '/ckyc/create', body, PROD));

  const basic = (key, secret) => `Basic ${Buffer.from(`${key}:${secret}`).toString('base64')}`;
  const uatToken = uat.calls.find((c) => c.path.endsWith('/token'));
  const liveToken = live.calls.find((c) => c.path.endsWith('/token'));
  assert.equal(uatToken.path, '/uat/token');
  assert.equal(uatToken.headers.authorization, basic('uat-client-key', 'uat-client-secret'));
  assert.match(uatToken.body, /username=uat-user/);
  assert.equal(liveToken.path, '/live/token');
  assert.equal(liveToken.headers.authorization, basic('live-client-key', 'live-client-secret'));
  assert.match(liveToken.body, /username=live-user/);

  const uatVerify = uat.calls.find((c) => c.path.includes('/GCKYC/'));
  const liveVerify = live.calls.find((c) => c.path.includes('/GCKYC/'));
  assert.equal(uatVerify.path, '/uat/GCKYC/3.0.0/Web/VerifyCKYC');
  assert.equal(uatVerify.headers.authorization, 'Bearer uat-token');
  assert.equal(liveVerify.path, '/live/GCKYC/2.1.0/Web/VerifyCKYC');
  assert.equal(liveVerify.headers.authorization, 'Bearer live-token');

  // The production token is reused, not minted again, and never the UAT one.
  assert.equal(again.calls.some((c) => c.path.endsWith('/token')), false);
  assert.equal(again.calls.find((c) => c.path.includes('/GCKYC/')).headers.authorization, 'Bearer live-token');
});

// ── Policy document ─────────────────────────────────────────────────────────

test('policy PDF: each site asks its own FG document service', async () => {
  const uat = await capture(() => call('GET', '/policy/FHA-51-26-0000932-00-000/pdf?meta=1'));
  assert.equal(uat.calls[0]?.path, '/uatpdf/TCSPDFService/Service1.svc');
  assert.equal(uat.calls[0].headers.soapaction, 'http://tempuri.org/IService1/GetPDF');
  const live = await capture(() => call('GET', '/policy/FHA-16-27-0000001-00-000/pdf?meta=1', undefined, PROD));
  assert.equal(live.calls[0]?.path, '/livepdf/HealthBuzzPdf/Service1.svc');
  assert.equal(live.calls[0].headers.soapaction, 'http://tempuri.org/IService1/GetPDF');
  assert.match(live.calls[0].body, /<tem:PolicyNO>FHA-16-27-0000001-00-000<\/tem:PolicyNO>/);
});

test('the PDF download link (no header possible) picks production with ?env=prod, and only there', async () => {
  const uat = await capture(() => call('GET', '/policy/FHA-51-26-0000932-00-000/pdf/download'));
  assert.equal(uat.calls[0]?.path, '/uatpdf/TCSPDFService/Service1.svc');
  const live = await capture(() => call('GET', '/policy/FHA-16-27-0000003-00-000/pdf/download?env=prod'));
  assert.equal(live.calls[0]?.path, '/livepdf/HealthBuzzPdf/Service1.svc');
  // Elsewhere the query is ignored: a quote asking ?env=prod without the header stays UAT.
  const quote = await capture(() => call('POST', '/quote?env=prod', quoteBody()));
  assert.equal(quote.calls[0]?.path, '/uat/BO/Service.svc');
  // And the link is refused like a header while production is off.
  config.fgProduction.enabled = false;
  try {
    const off = await capture(() => call('GET', '/policy/FHA-16-27-0000003-00-000/pdf/download?env=prod'));
    assert.equal(off.result.status, 403);
    assert.equal(off.calls.length, 0);
  } finally {
    config.fgProduction.enabled = true;
  }
});

test('a queued policy PDF is tagged with the issuing environment and fetched from it later, outside any request', async () => {
  assert.equal(policyPdf.environmentOf('fg'), 'uat');
  assert.equal(runInFgEnvironment('production', () => policyPdf.environmentOf('fg')), 'prod');

  const live = await capture(() => policyPdf.FETCHERS.fg({ policyNumber: 'FHA-16-27-0000002-00-000', environment: 'prod' }).catch((e) => e));
  assert.equal(live.calls[0]?.path, '/livepdf/HealthBuzzPdf/Service1.svc');
  assert.match(live.result.message, /no document yet/);
  const uat = await capture(() => policyPdf.FETCHERS.fg({ policyNumber: 'FHA-51-26-0000932-00-000', environment: 'uat' }).catch((e) => e));
  assert.equal(uat.calls[0]?.path, '/uatpdf/TCSPDFService/Service1.svc');
});

test('no production credential or partner code appears in what this run logged', () => {
  const text = logs.join('\n');
  for (const secret of ['live-password', 'live-client-secret', '87654321']) {
    assert.equal(text.includes(secret), false, `${secret} logged`);
  }
});
