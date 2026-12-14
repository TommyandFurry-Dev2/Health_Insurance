// ─────────────────────────────────────────────────────────────────────────────
// External API call log — offline test suite.
//
//   npm run test:api-log
//
// Makes real calls through the real services and the real Express app to a local
// mock of the insurers, and reads back what was written to disk. No request
// leaves this machine, the database is a closed port, and the log goes to a
// temporary directory.
//
// What it proves:
//   * IFFCO Tokio's proposal: the request body, headers, cURL, answer, ids and
//     error are recorded as they were on the wire — success, a rejection inside
//     an HTTP 200, an HTTP error, a timeout, a refused and a broken connection
//   * every insurer's calls are recorded, named and searchable, each exactly once,
//     retries included
//   * no credential and no personal value of any call is on disk, in any form
//   * a call's result, error and timing are untouched, even when the log fails
//   * axios instances, fetch, node:http and node:https are covered too
//   * src/ has no outbound client the hooks do not see
//
// No test framework: this service has none. Exit 0 = all passed.
// ─────────────────────────────────────────────────────────────────────────────
import fs from 'node:fs';
import http from 'node:http';
import { spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'api-log-test-'));

// ── 1. The mock insurers ────────────────────────────────────────────────────

const handlers = new Map();
const received = [];
const on = (route, ...list) => handlers.set(route, list);
const json = (body, status = 200, headers = {}) => ({ status, headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });
const xml = (body, status = 200) => ({ status, headers: { 'Content-Type': 'text/xml; charset=utf-8' }, body });

const mock = http.createServer((req, res) => {
  const chunks = [];
  req.on('data', (chunk) => chunks.push(chunk));
  req.on('end', async () => {
    const entry = { method: req.method, url: req.url, path: req.url.split('?')[0], headers: req.headers, raw: Buffer.concat(chunks) };
    received.push(entry);
    const list = handlers.get(`${entry.method} ${entry.path}`);
    if (!list) { res.writeHead(404, { 'Content-Type': 'application/json' }); res.end('{"mock":"no handler"}'); return; }
    const handler = list.length > 1 ? list.shift() : list[0];
    const out = typeof handler === 'function' ? await handler(entry, res) : handler;
    if (!out) return; // the handler dealt with the socket itself
    res.writeHead(out.status ?? 200, out.headers || {});
    res.end(out.body ?? '');
  });
});
await new Promise((resolve) => mock.listen(0, '127.0.0.1', resolve));
const MOCK = `http://127.0.0.1:${mock.address().port}`;

// A port nothing listens on.
const CLOSED_PORT = await new Promise((resolve) => {
  const probe = http.createServer().listen(0, '127.0.0.1', () => {
    const { port } = probe.address();
    probe.close(() => resolve(port));
  });
});
const CLOSED = `http://127.0.0.1:${CLOSED_PORT}`;

// ── 2. Pin the environment BEFORE config is imported ────────────────────────

const SECRETS = {
  itgiPassword: 'itgi-Passw0rd-93ac',
  nivaSecret: 'niva-client-secret-71fe',
  nivaEncKey: '!enc#key@niva-55',
  nivaDecKey: '!dec#key@niva-66',
  kycPassword: 'kyc-password-2b1c',
  kycKey: 'kyc-aes-key-0123456789',
  iciciPassword: 'icici-password-cipher-8ab1',
  cholaSecret: 'chola-client-secret-40de',
  cholaKey: 'chola-ckyc-private-key-19cc',
  cholaBasic: 'ZnJlZWNoYXJnZTpzZWNyZXQtNDQ=',
  fgSecret: 'fg-gc-client-secret-77aa',
  fgPassword: 'fg-gc-password-88bb',
  policies: 'policies-intake-secret-66cc',
};
const TOKENS = { niva: 'niva-access-token-aa11', icici: 'icici-jwt-token-bb22', chola: 'chola-access-token-cc33', kyc: 'kyc-access-token-dd44', fg: 'fg-access-token-ee55' };

Object.assign(process.env, {
  NODE_ENV: 'uat',
  NIVABUPA_DB_HOST: '127.0.0.1', NIVABUPA_DB_PORT: '1', NIVABUPA_DB_CONNECT_TIMEOUT_MS: '300',
  NIVABUPA_ALIAS_PREFIX: '/health', NIVABUPA_CORS_ORIGINS: '*',
  ITGI_BASE_URL: `${MOCK}/itgi`, ITGI_USERNAME: 'itgi-user', ITGI_PASSWORD: SECRETS.itgiPassword, ITGI_PARTNER_CODE: 'ITGITEST01',
  ITGI_API_TIMEOUT_MS: '400', ITGI_MAX_RETRIES: '2', ITGI_DEBUG: '0',
  NIVABUPA_CLIENT_ID: 'niva-client-id-0001', NIVABUPA_CLIENT_SECRET: SECRETS.nivaSecret,
  NIVABUPA_TOKEN_URL: `${MOCK}/niva/token`, NIVABUPA_PREMIUM_URL: `${MOCK}/niva/premium`,
  NIVABUPA_UW_DECISION_URL: `${MOCK}/niva/uw`, NIVABUPA_DATAPUSH_URL: `${MOCK}/niva/datapush`,
  NIVABUPA_SOAP_URL: `${MOCK}/niva/Service1.svc`,
  NIVABUPA_PAYMENT_ENCRYPTION_KEY: SECRETS.nivaEncKey, NIVABUPA_PAYMENT_DECRYPTION_KEY: SECRETS.nivaDecKey,
  NIVABUPA_CASEAPI_TOKEN_URL: `${MOCK}/niva/case/token`, NIVABUPA_CASEAPI_USER_ID: 'case-user-id-777', NIVABUPA_CASEAPI_CLIENT_ID: 'case-client-id-888',
  NIVABUPA_PROPOSAL_STATUS_URL: `${MOCK}/niva/case/status`, NIVABUPA_POLICY_DOWNLOAD_URL: `${MOCK}/niva/case/document`,
  NIVABUPA_KYC_BASE_URL: `${MOCK}/niva/kyc/api/KYCNew`, NIVABUPA_KYC_PARTNER_NAME: 'partner-x', NIVABUPA_KYC_USERNAME: 'kyc-user-name',
  NIVABUPA_KYC_PASSWORD: SECRETS.kycPassword, NIVABUPA_KYC_ENCRYPTION_KEY: SECRETS.kycKey, NIVABUPA_DEBUG: '0',
  FG_BO_BASE_URL: `${MOCK}/fg`, FG_VENDOR_CODE: 'VEND01', FG_AGENT_CODE: 'AG01', FG_BRANCH_CODE: 'BR01', FG_PDF_BASE_URL: `${MOCK}/fg`,
  FG_RECONCILE_URL: `${MOCK}/fg/reconcile.svc`, FG_DEBUG: '0',
  FG_GCKYC_ENABLED: 'true', FG_GCKYC_TOKEN_URL: `${MOCK}/fgkyc/token`, FG_GCKYC_BASE_URL: `${MOCK}/fgkyc/api`,
  FG_GCKYC_CLIENT_KEY: 'fg-client-key-123456', FG_GCKYC_CLIENT_SECRET: SECRETS.fgSecret, FG_GCKYC_USERNAME: 'fg-user', FG_GCKYC_PASSWORD: SECRETS.fgPassword,
  EL_BASE_URL: `${MOCK}/icici`, EL_LOGIN: 'icici-login-id', EL_PASSWORD: SECRETS.iciciPassword, EL_PASSWORD_PRE_ENCRYPTED: 'true',
  EL_CLIENT_NAME: 'novacred', EL_RETRY_BASE_DELAY_MS: '5', EL_DEBUG: '0',
  CHOLA_BASE_URL: `${MOCK}/chola`, CHOLA_CLIENT_ID: 'chola-client-id', CHOLA_CLIENT_SECRET: SECRETS.cholaSecret, CHOLA_INTERMEDIARY_CODE: '2002',
  CHOLA_CKYC_BASE_URL: `${MOCK}/cholakyc`, CHOLA_CKYC_PRIVATE_KEY: SECRETS.cholaKey, CHOLA_RETRY_BASE_DELAY_MS: '5', CHOLA_DEBUG: '0',
  CHOLA_FREECHARGE_BASE_URL: `${MOCK}/chola`, CHOLA_FREECHARGE_TOKEN_URL: '', CHOLA_FREECHARGE_BASIC_AUTH: SECRETS.cholaBasic, CHOLA_FREECHARGE_MERCHANT_ID: 'MER01',
  CHOLA_FREECHARGE_CHECKOUT_URL: `${MOCK}/checkout`, CHOLA_FREECHARGE_CALLBACK_URL: `${MOCK}/callback`,
  HEALTH_JOURNEY_OTP_VERIFY_URL: `${MOCK}/api/agent_check`,
  MY_POLICIES_INTAKE_URL: `${MOCK}/api/internal/health-policies`, HEALTH_POLICY_SECRET: SECRETS.policies,
  INDUSIND_BASE_URL: `${MOCK}/indusind`, INDUSIND_USER_ID: 'IND-USER-1', INDUSIND_SOURCE_SYSTEM_ID: 'IND-SRC-1',
  INDUSIND_AUTH_TOKEN: 'indusind-auth-token-zz', INDUSIND_SUBSCRIPTION_KEY: 'indusind-apim-key-zz',
});

// ── 3. The application, with the hooks in place ─────────────────────────────

const VERBOSE = process.env.TEST_VERBOSE === '1';
const original = { log: console.log, warn: console.warn, error: console.error };
const complaints = [];
for (const level of ['log', 'warn', 'error']) {
  console[level] = (...args) => {
    if (String(args[0]).includes('API call log')) complaints.push(args.join(' '));
    if (VERBOSE) original[level](...args);
  };
}
const out = (...args) => original.log(...args);

const { default: axios } = await import('axios');
const { createApiLogStore, searchApiLogs, istDay } = await import('../src/services/apiLogStore.service.js');
const { createApiLog } = await import('../src/services/apiLog.service.js');
const { hookAxios, hookFetch, hookHttp } = await import('../src/services/apiLogCapture.service.js');
const { createCallMasker } = await import('../src/helpers/apiLogMask.helper.js');
const { sensitivityOf } = await import('../src/helpers/apiLogFields.helper.js');

const services = await import('../src/helpers/apiLogServices.helper.js');
const store = createApiLogStore({ dir: DIR });
const log = createApiLog({ store, services });
const unhooked = { request: http.request, adapter: axios.defaults.adapter };
hookAxios(axios, log);
hookFetch(log);
hookHttp(log);

const { default: config } = await import('../src/config/env.js');
const { createApp } = await import('../src/app.js');
const { default: db } = await import('../src/db/index.js');
const itgiCkyc = await import('../src/services/itgiCkyc.service.js');
const { encryptPaymentParams, decryptPaymentReturn } = await import('../src/services/soap.service.js');
const nivaGeneric = await import('../src/services/genericApi.service.js');
const nivaCase = await import('../src/services/caseApi.service.js');
const nivaKyc = await import('../src/services/nivabupaKyc.service.js');
const { encryptKycPayload } = await import('../src/helpers/nivabupaKycCrypto.helper.js');
const fgApi = await import('../src/services/fgApi.service.js');
const fgCkyc = await import('../src/services/fgCkyc.service.js');
const fgPdf = await import('../src/services/fgPdf.service.js');
const fgReconcile = await import('../src/services/fgReconcile.service.js');
const iciciApi = await import('../src/services/iciciApi.service.js');
const iciciCkyc = await import('../src/services/iciciCkyc.service.js');
const cholaApi = await import('../src/services/cholaApi.service.js');
const cholaIssuer = await import('../src/services/cholaPolicyIssuer.service.js');
const cholaCkyc = await import('../src/services/cholaCkyc.service.js');
const cholaFreecharge = await import('../src/services/cholaFreecharge.service.js');
const { galaxyRequest } = await import('../src/services/galaxyHttp.service.js');
const { indusindRequest } = await import('../src/services/indusindHttp.service.js');
// Not in every build of this service.
const { verifyOtpWithAgentApi } = await import('../src/services/healthJourneyOtp.service.js').catch(() => ({}));
const myPolicies = await import('../src/services/myPolicies.service.js').catch(() => null);

const server = createApp().listen(0, '127.0.0.1');
await new Promise((resolve) => server.once('listening', resolve));
const APP_PORT = server.address().port;

// Our own client for our own app: unhooked, so it is not part of what is tested.
function callApp(method, route, body, headers = {}) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? null : JSON.stringify(body);
    const req = unhooked.request({
      host: '127.0.0.1', port: APP_PORT, method, path: route,
      headers: { ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {}), ...headers },
    }, (res) => {
      let data = '';
      res.on('data', (chunk) => { data += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, json: (() => { try { return JSON.parse(data); } catch { return null; } })() }));
    });
    req.on('error', reject);
    req.end(payload ?? undefined);
  });
}

// ── 4. Test helpers ─────────────────────────────────────────────────────────

let passed = 0;
const failures = [];
async function test(name, fn) {
  try {
    await fn();
    passed += 1;
    out(`  ✅ ${name}`);
  } catch (error) {
    failures.push(name);
    out(`  ❌ ${name}\n       ${String(error.stack || error).split('\n').slice(0, 4).join('\n       ')}`);
  }
}
function ok(condition, message) { if (!condition) throw new Error(message); }
function equal(actual, expected, message) {
  const a = JSON.stringify(actual);
  const b = JSON.stringify(expected);
  if (a !== b) throw new Error(`${message}: expected ${b}, got ${a}`);
}

const everything = () => fs.readdirSync(DIR).flatMap((day) => fs.readdirSync(path.join(DIR, day))
  .map((file) => fs.readFileSync(path.join(DIR, day, file), 'utf8'))).join('');
async function records() {
  await log.flush();
  return everything().split('\n').filter(Boolean).map((line) => JSON.parse(line));
}
// The records a piece of work produced, and the requests the mock saw for it.
async function during(fn) {
  const before = new Set((await records()).map((r) => r.id));
  const seenBefore = received.length;
  let result;
  let error = null;
  try { result = await fn(); } catch (e) { error = e; }
  const made = (await records()).filter((r) => !before.has(r.id)).sort((a, b) => a.timestamp.localeCompare(b.timestamp));
  return { made, hits: received.slice(seenBefore), result, error };
}

// What curl would be given: the POSIX shell's own word splitting.
function shellWords(command) {
  const words = [];
  let word = null;
  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i];
    if (ch === "'") {
      const end = command.indexOf("'", i + 1);
      word = (word ?? '') + command.slice(i + 1, end);
      i = end;
    } else if (ch === '"') {
      word = word ?? '';
      for (i += 1; command[i] !== '"'; i += 1) {
        if (command[i] === '\\' && '\\"`$'.includes(command[i + 1])) i += 1;
        word += command[i];
      }
    } else if (ch === '\\' && command[i + 1] === '\n') i += 1;
    else if (ch === '\\') { word = (word ?? '') + command[i + 1]; i += 1; }
    else if (/\s/.test(ch)) { if (word !== null) { words.push(word); word = null; } } else word = (word ?? '') + ch;
  }
  if (word !== null) words.push(word);
  return words;
}
const argsOf = (words, flag) => words.flatMap((word, i) => (word === flag ? [words[i + 1]] : []));

// ── 5. The customer ─────────────────────────────────────────────────────────

const PERSON = {
  first: 'Raghunandan', last: "D'Souza-Iyer", mobile: '9820098200', email: 'raghu.iyer@gmail.com', dob: '17/08/1988',
  pan: 'ABCPI1234K', aadhaar: '234123412346', account: '50100123456789', address1: 'B-704 Palm Grove CHS', address2: 'Veera Desai Rd, Andheri',
  nominee: 'Meenakshi', nomineeLast: 'Subramaniam', emergency: 'Vaidehi Iyer', emergencyMobile: '9769012345',
};
// Every form a value could reach the disk in.
const FORBIDDEN = () => {
  const values = [
    PERSON.first, PERSON.last, PERSON.mobile, PERSON.email, PERSON.dob, '1988-08-17', '17-08-1988', PERSON.pan, PERSON.aadhaar,
    '2341 2341 2346', PERSON.account, PERSON.address1, PERSON.address2, PERSON.nominee, PERSON.nomineeLast, PERSON.emergency, PERSON.emergencyMobile,
    ...Object.values(SECRETS), ...Object.values(TOKENS),
    Buffer.from(`itgi-user:${SECRETS.itgiPassword}`).toString('base64'),
    Buffer.from(`chola-client-id:${SECRETS.cholaSecret}`).toString('base64'),
    Buffer.from(`fg-client-key-123456:${SECRETS.fgSecret}`).toString('base64'),
  ];
  return values.flatMap((v) => [v, encodeURIComponent(v), JSON.stringify(v).slice(1, -1), v.replace(/'/g, '&apos;'), v.toLowerCase(), v.toUpperCase()]);
};
async function nothingLeaked() {
  await log.flush();
  const text = everything();
  for (const value of new Set(FORBIDDEN())) ok(!text.includes(value), `"${value}" is in the log`);
}

// Dates ITGI's validation accepts, whatever day the suite runs on.
const ddmmyyyy = (days) => {
  const d = new Date(Date.now() + days * 86400000);
  return [String(d.getDate()).padStart(2, '0'), String(d.getMonth() + 1).padStart(2, '0'), d.getFullYear()].join('/');
};
const PROPOSAL = () => ({
  uniqueReferenceNo: 'NOVA-20261130-000117',
  itgiKYCReferenceNo: 'ITGIURN77001',
  ignoreCkyc: 'false',
  health: {
    insuranceType: 'NEW', sumInsured: 500000, tenure: 1, premiumPayble: 15539.5,
    criticalIllnessCovered: 'N', consumables: 'N', roomRentWaiver: 'N', iffcoTokioPolicy: 'N',
    inceptionDate: ddmmyyyy(1), expirationDate: ddmmyyyy(365),
    emergencyContactName: PERSON.emergency, emergencyContactMobile: PERSON.emergencyMobile,
    accountNumber: PERSON.account, ifscCode: 'HDFC0001234', payeeName: `${PERSON.first} ${PERSON.last}`,
    policyProfile: {
      salutation: 'MR', firstName: PERSON.first, lastName: PERSON.last, gender: 'M', dateOfBirth: PERSON.dob,
      mobile: PERSON.mobile, emailId: PERSON.email, address1: PERSON.address1, address2: PERSON.address2,
      pincode: '400058', city: 'MUMBAI', state: 'MH', country: 'INDIA', panNumber: PERSON.pan,
    },
    nominee: [{
      nomineeFirstName: PERSON.nominee, nomineeLastName: PERSON.nomineeLast, nomineeRelationship: 'SPOU', nomineePercentageShare: '100',
      nomineeAdress1: PERSON.address1, nomineeAdress2: PERSON.address2, nomineePinCode: '400058',
    }],
    individualMembers: [{
      recordIndex: 0, firstName: PERSON.first, lastName: PERSON.last, dateOfBirth: PERSON.dob, gender: 'M', relationship: 'Self',
      height: 172, weight: 71, alcohol: 'N', smoke: 'N', tobacco: 'N',
      medicalHistoryQuestions: ['Q1', 'Q2', 'Q11', 'Q98', 'Q99'].map((qid) => ({ qid, answer: false })),
    }],
  },
});
const PROPOSAL_OK = {
  error: [], statusMessage: 'SUCCESS', uniqueReferenceNo: 'NOVA-20261130-000117', ptnrTransactionLogId: '4471902',
  orderNo: 'FHP20261130U7', traceNo: '087610', itgiPaymentUrl: `${MOCK}/itgi/partner-services/transaction/initiate`,
  premiumPayble: 15539.5,
};
const PROPOSAL_ROUTE = 'POST /itgi/partner-services/health/proposal';

// ── 6. IFFCO Tokio ──────────────────────────────────────────────────────────

out('\nIFFCO Tokio');

await test('a successful proposal: request, cURL, answer and ids are recorded, and the buyer gets the same answer', async () => {
  on(PROPOSAL_ROUTE, json(PROPOSAL_OK, 200, { 'X-Request-Id': 'itgi-req-9001', 'Set-Cookie': 'JSESSIONID=abcdef123456; Path=/; HttpOnly' }));
  const { made, hits, result } = await during(() => callApp('POST', '/health/iffcotokio/proposal', PROPOSAL(), { 'X-Journey-Id': 'journey-uuid-1' }));
  equal(result.status, 200, 'answer to the buyer');
  equal(result.json.data.orderNo, 'FHP20261130U7', 'order number to the buyer');
  equal(hits.length, 1, 'requests ITGI received');
  equal(made.length, 1, 'records');
  const [r] = made;

  equal([r.service, r.serviceName, r.api, r.apiName, r.outcome, r.method], ['iffco-tokio', 'IFFCO Tokio', 'proposal', 'Proposal', 'SUCCESS', 'POST'], 'identity');
  equal(r.url, `${MOCK}/itgi/partner-services/health/proposal`, 'url');
  ok(!Number.isNaN(Date.parse(r.timestamp)) && r.timestampIst.endsWith('+05:30'), 'timestamps');
  ok(r.durationMs >= 0 && r.durationMs < 5000, 'duration');
  equal(r.error, null, 'error');

  // Headers as they went out, the client's own included, with the credential gone.
  const header = (name) => Object.entries(r.request.headers).find(([key]) => key.toLowerCase() === name)?.[1];
  equal(header('authorization'), 'Basic ***REDACTED***', 'Authorization');
  equal(header('content-type'), 'application/json', 'Content-Type');
  ok(/^axios\//.test(header('user-agent')), 'User-Agent the client added');
  equal(Number(header('content-length')), hits[0].raw.length, 'Content-Length');

  // The body, against what ITGI received: same fields, same types, same
  // non-sensitive values, and the question text this service filled in.
  const sent = JSON.parse(hits[0].raw.toString('utf8'));
  equal(r.request.bodyBytes, hits[0].raw.length, 'body size');
  const shapeOf = (v) => (Array.isArray(v) ? v.map(shapeOf) : v && typeof v === 'object'
    ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, shapeOf(x)])) : null);
  equal(shapeOf(r.request.body), shapeOf(sent), 'every field of the request body');
  for (const field of ['uniqueReferenceNo', 'itgiKYCReferenceNo', 'contractType', 'ignoreCkyc']) equal(r.request.body[field], sent[field], field);
  equal(r.request.body.partnerDetail, { partnerCode: 'ITGITEST01' }, 'partnerDetail');
  for (const field of ['sumInsured', 'premiumPayble', 'inceptionDate', 'insuranceType']) equal(r.request.body.health[field], sent.health[field], field);
  const member = r.request.body.health.individualMembers[0];
  equal(member.medicalHistoryQuestions[0].question, 'High or low blood pressure', 'question text');
  equal(member.medicalHistoryQuestions[0].answer, '[boolean]', 'medical answer keeps its type only');
  equal([member.relationship, member.gender, member.recordIndex], ['Self', 'M', 0], 'member codes');

  // Masked values keep what a format mistake is found by.
  const profile = r.request.body.health.policyProfile;
  equal(profile.firstName, 'Xxxxxxxxxxx', 'first name');
  equal(profile.lastName, "X'Xxxxx-Xxxx", 'last name');
  equal(profile.panNumber, 'XXXXX####X', 'PAN');
  equal(profile.mobile, '##########', 'mobile');
  equal(profile.dateOfBirth, '##/##/1988', 'date of birth');
  equal(profile.pincode, '400###', 'pincode');
  equal([profile.city, profile.state, profile.salutation], ['MUMBAI', 'MH', 'MR'], 'codes');
  equal(member.height, '[number] ###', 'height');
  ok(r.request.maskedFields.includes('health.policyProfile.panNumber'), 'maskedFields names the PAN');
  ok(r.request.maskedFields.includes('health.nominee[0].nomineeAdress1'), 'maskedFields names an array entry');

  // The answer.
  equal(r.response.status, 200, 'status');
  equal(r.response.body, PROPOSAL_OK, 'answer body');
  equal(r.response.headers['x-request-id'], 'itgi-req-9001', 'answer header');
  equal(r.response.headers['set-cookie'], ['JSESSIONID=***REDACTED***; Path=/; HttpOnly'], 'cookie');

  equal(r.ids.proposalId, ['FHP20261130U7'], 'proposal id');
  equal([...r.ids.transactionId].sort(), ['087610', '4471902'], 'transaction ids');
  ok(r.ids.correlationId.includes('NOVA-20261130-000117') && r.ids.correlationId.includes('itgi-req-9001'), 'correlation ids');
  equal(r.ids.kycId, ['ITGIURN77001'], 'KYC reference');
  equal([r.origin.method, r.origin.path, r.origin.journeyId], ['POST', '/health/iffcotokio/proposal', 'journey-uuid-1'], 'our own request');
  ok(r.callSite[0].includes('src/services/itgiApi.service.js'), `call site: ${r.callSite[0]}`);
  await nothingLeaked();
});

await test('the cURL repeats that call: same method, URL, headers and body', async () => {
  const [r] = (await records()).filter((x) => x.api === 'proposal');
  const words = shellWords(r.curl);
  equal(words.slice(0, 4), ['curl', '-X', 'POST', r.url], 'command');
  const headers = argsOf(words, '-H');
  ok(headers.includes('Authorization: Basic $AUTHORIZATION'), `credential is a shell variable: ${headers}`);
  ok(/-H "Authorization: Basic \$AUTHORIZATION"/.test(r.curl), 'and the shell will expand it');
  ok(headers.includes('Content-Type: application/json') && headers.includes('Accept: application/json'), 'headers');
  ok(!headers.some((h) => /^(content-length|host|connection):/i.test(h)), 'headers curl sets itself are left to it');
  equal(JSON.parse(argsOf(words, '--data-raw')[0]), r.request.body, 'body survives the quoting, apostrophe included');
  equal(argsOf(words, '--max-time'), ['1'], 'timeout');
});

await test('a rejection inside an HTTP 200 is a FAILED record with ITGI\'s own words', async () => {
  on(PROPOSAL_ROUTE, json({ error: [{ errorField: 'runtime', errorMessage: `Technical error for ${PERSON.first} ${PERSON.last}, PAN ${PERSON.pan}` }], uniqueReferenceNo: 'NOVA-20261130-000117' }));
  const { made, result } = await during(() => callApp('POST', '/iffcotokio/proposal', PROPOSAL()));
  equal(result.status, 502, 'answer to the buyer');
  equal(made.length, 1, 'records');
  const [r] = made;
  equal([r.outcome, r.error.type, r.error.httpStatus, r.response.status], ['FAILED', 'BUSINESS_ERROR', 200, 200], 'classification');
  equal(r.error.message, "runtime: Technical error for Xxxxxxxxxxx X'Xxxxx-Xxxx, PAN XXXXX####X", 'message, with the values it quotes masked');
  equal(r.error.details[0].errorField, 'runtime', 'details');
  equal(r.response.body.error[0].errorField, 'runtime', 'answer body');
  ok(r.error.stack.includes('itgiApi.service.js') && r.error.stack.includes('itgi.controller.js'), 'stack reaches the controller');
  await nothingLeaked();
});

await test('an HTTP error with an HTML body is recorded whole', async () => {
  const page = '<!DOCTYPE html><html><body><h1>500 Internal Server Error</h1><p>Request Rejected</p></body></html>';
  on(PROPOSAL_ROUTE, { status: 500, headers: { 'Content-Type': 'text/html', Server: 'BigIP' }, body: page });
  const { made } = await during(() => callApp('POST', '/iffcotokio/proposal', PROPOSAL()));
  equal(made.length, 1, 'records');
  equal([made[0].error.type, made[0].error.message], ['HTTP_ERROR', 'HTTP 500 Internal Server Error'], 'error');
  equal([made[0].response.bodyFormat, made[0].response.body], ['html', page], 'body');
  equal(made[0].response.headers.server, 'BigIP', 'who answered');
});

await test('a timeout is recorded once, with no answer, and is not retried', async () => {
  on(PROPOSAL_ROUTE, () => null); // never answers
  const { made, result } = await during(() => callApp('POST', '/iffcotokio/proposal', PROPOSAL()));
  equal([result.status, result.json.code], [504, 'ITGI_TIMEOUT_ERROR'], 'answer to the buyer');
  equal(made.length, 1, 'records');
  const [r] = made;
  equal([r.outcome, r.error.type, r.error.code, r.response], ['FAILED', 'TIMEOUT', 'ECONNABORTED', null], 'error');
  equal(r.error.message, 'timeout of 400ms exceeded', 'message');
  ok(r.error.stack.includes('AxiosError') && r.error.stack.includes('src/services/itgiApi.service.js'), 'stack');
  ok(r.durationMs >= 380, `duration ${r.durationMs}`);
  equal(r.request.body.uniqueReferenceNo, 'NOVA-20261130-000117', 'the body is kept');
  ok(r.curl.includes('--data-raw'), 'and so is the cURL');
});

await test('a refused connection and an unknown host are recorded', async () => {
  const { baseUrl } = config.itgi;
  const { itgi: timeout } = config.timeouts;
  try {
    config.itgi.baseUrl = CLOSED;
    let round = await during(() => callApp('POST', '/iffcotokio/proposal', PROPOSAL()));
    equal([round.made.length, round.made[0]?.error.type, round.made[0]?.error.code, round.made[0]?.response], [1, 'CONNECTION_ERROR', 'ECONNREFUSED', null], 'refused');
    equal([round.made[0].service, round.made[0].api], ['iffco-tokio', 'proposal'], 'still named');
    config.itgi.baseUrl = 'http://no-such-host.invalid';
    config.timeouts.itgi = 10000; // a resolver can take its time to say no
    round = await during(() => callApp('POST', '/iffcotokio/proposal', PROPOSAL()));
    ok(round.made.length === 1 && round.made[0].error.type === 'DNS_ERROR', `unknown host: ${JSON.stringify(round.made[0]?.error)}`);
  } finally {
    config.itgi.baseUrl = baseUrl;
    config.timeouts.itgi = timeout;
  }
});

await test('an answer that breaks off part-way is recorded', async () => {
  on(PROPOSAL_ROUTE, (entry, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': 5000 });
    res.write('{"orderNo":"FHP');
    setTimeout(() => res.destroy(), 20);
    return null;
  });
  const { made } = await during(() => callApp('POST', '/iffcotokio/proposal', PROPOSAL()));
  equal(made.length, 1, 'records');
  equal(made[0].outcome, 'FAILED', 'outcome');
  ok(['CONNECTION_ERROR', 'ABORTED', 'NETWORK_ERROR'].includes(made[0].error.type), made[0].error.type);
});

await test('each attempt of a retried quote is its own record, and none is duplicated', async () => {
  on('POST /itgi/partner-services/health/premium',
    json({ message: 'busy' }, 503),
    { status: 200, headers: { 'Content-Type': 'application/json' }, body: '{"basePremium": 13169.00,\n "premiumPayble":15539.50, "error":[]}' });
  const { made, hits, result } = await during(() => callApp('POST', '/iffcotokio/premium', {
    uniqueReferenceNo: 'NOVA-Q-1', health: { ...PROPOSAL().health },
  }));
  equal(result.status, 200, 'answer to the buyer');
  equal([made.length, hits.length], [2, 2], 'records and requests');
  equal(made.map((r) => [r.api, r.outcome, r.response.status]), [['premium', 'FAILED', 503], ['premium', 'SUCCESS', 200]], 'attempts');
  ok(/^[0-9a-f-]{36}$/.test(made[0].origin.requestId), 'our own request id');
  equal(made[0].origin.requestId, made[1].origin.requestId, 'both belong to the same request of ours');
  equal(made[1].response.bodyText, '{"basePremium": 13169.00,\n "premiumPayble":15539.50, "error":[]}', 'the exact text is kept when re-serialising would change it');
  equal(made[1].response.body.premiumPayble, 15539.5, 'beside the readable one');
});

await test('CKYC: identifiers are masked and document scans are left out', async () => {
  const pdf = Buffer.concat([Buffer.from('%PDF-1.4\n'), Buffer.alloc(3000, 7)]);
  const jpg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(400, 9)]);
  on('POST /itgi/partner-services/kyc/create', json({ status: '200', result: { recordCreated: 'N', documentStored: 'N', status: `Provided Name doesn't match for PAN ${PERSON.pan}`, itgiUniqueReferenceId: '' } }));
  const { made } = await during(() => itgiCkyc.createCkyc({
    firstName: PERSON.first, lastName: PERSON.last, dateofBirth: '17-08-1988', gender: 'M', mobileNumber: PERSON.mobile, emailAddress: PERSON.email,
    addressLine1: PERSON.address1, city: 'MUMBAI', district: 'MUMBAI', state: 'MH', country: 'IN', pinCode: '400058',
    correspondenceAddressLine1: PERSON.address1, correspondenceCity: 'MUMBAI', correspondenceDistrict: 'MUMBAI', correspondenceState: 'MH', correspondenceCountry: 'IN', correspondencePinCode: '400058',
    kycDocuments: [
      { idType: 'IDENTITY_PROOF', idName: 'PAN', idNumber: PERSON.pan, fileName: `${PERSON.first}_pan`, fileExtension: 'pdf', fileBase64: pdf.toString('base64') },
      { idType: 'ADDRESS_PROOF', idName: 'AADHAR CARD NUMBER', idNumber: PERSON.aadhaar, fileName: 'aadhaar', fileExtension: 'pdf', fileBase64: pdf.toString('base64') },
      { idType: 'OTHERS', idName: 'PHOTOGRAPH', idNumber: 'PHOTO', fileName: 'photo', fileExtension: 'jpg', fileBase64: jpg.toString('base64') },
    ],
  }));
  if (made.length === 0) throw new Error('not sent — the fixture failed local validation');
  equal(made.length, 1, 'records');
  const body = JSON.stringify(made[0].request.body);
  ok(/\[PDF, 3009 bytes, sha256 [0-9a-f]{16}, content not logged\]/.test(body), 'PDF described');
  ok(/\[JPEG, 404 bytes, sha256/.test(body), 'photo described');
  ok(body.includes('"idName":"AADHAR CARD NUMBER"'), 'document names stay');
  equal(made[0].error.type, 'BUSINESS_ERROR', 'a create that made nothing is a failure');
  await nothingLeaked();
});

// ── 7. Every other integration ──────────────────────────────────────────────

out('\nEvery other integration');

await test('Niva Bupa: token, premium, UW, Data Push, with a 429 retry', async () => {
  on('POST /niva/token', json({ access_token: TOKENS.niva, expires_in: 3600 }));
  on('POST /niva/premium', json({ premiumResponse: { STATUS: 'True', PREMIUM: 21000 } }));
  on('POST /niva/uw', json({ RESPONSE: { STATUS: 'False', STATUS_MESSAGE: [{ MESSAGE_CODE: 'UW-11', MESSAGE: 'Declined' }] } }));
  on('POST /niva/datapush', json({ RESPONSE: { STATUS: 'True', POLICY_CODE: 'POL778899' } }));
  const { made, hits } = await during(async () => {
    await nivaGeneric.getPremium({ member: [{ DOB: '17/Aug/1988' }], sumInsured: 500000 });
    await nivaGeneric.getUwDecision({ PROPOSER: { FIRST_NAME: PERSON.first, KYC: { PAN_NUMBER: PERSON.pan, AADHAR_NUMBER: PERSON.aadhaar } }, POLICY: { SOURCING_APPNO: '793429106310' } });
    await nivaGeneric.submitDataPush({ PROPOSER: { FIRST_NAME: PERSON.first, CONTACT: { MOBILE: PERSON.mobile, EMAIL: PERSON.email } }, POLICY: { SOURCING_APPNO: '793429106310', BANK_DETAILS: { BANK_ACCOUNT_NO: PERSON.account } } });
  });
  equal(made.map((r) => r.api), ['token', 'premium', 'uwDecision', 'dataPush'], 'records');
  equal(made.length, hits.length, 'one per request');
  equal(made[0].request.body, undefined ?? made[0].request.body, 'token body');
  ok(/client_secret=\*\*\*REDACTED\*\*\*/.test(made[0].request.body), `token form: ${made[0].request.body}`);
  equal(made[0].response.body.access_token, '***REDACTED***', 'token answer');
  equal([made[2].error.type, made[2].error.message], ['BUSINESS_ERROR', 'UW-11: Declined'], 'UW decline');
  // A 12-digit application number is not an Aadhaar number.
  equal(made[2].ids.proposalId, ['793429106310'], 'application number');
  equal(made[3].ids.policyId, ['POL778899'], 'policy number');
  await nothingLeaked();
});

await test('Niva Bupa payment SOAP: keys and the pipe-separated customer fields', async () => {
  const soap = (method, value) => `<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/"><s:Body><${method}Response xmlns="http://tempuri.org/"><${method}Result>${value}</${method}Result></${method}Response></s:Body></s:Envelope>`;
  on('POST /niva/Service1.svc',
    xml(soap('encResp', 'QmFzZTY0Q2lwaGVy')),
    xml(soap('decResp', 'MAXBUPA|793429106310|3824|10/31/2026 12:19:15|793429106310|31543607837|M001||N||JUSPAY')),
    xml('<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/"><s:Body><s:Fault><faultcode>s:Client</faultcode><faultstring>The server was unable to process the request</faultstring></s:Fault></s:Body></s:Envelope>', 500));
  const { made } = await during(async () => {
    await encryptPaymentParams(`unqPolicyNumber=793429106310|premiumValue=3824|mobile=${PERSON.mobile}|email=${PERSON.email}|zone=`);
    await decryptPaymentReturn('Y2lwaGVyVGV4dA==');
    await decryptPaymentReturn('Z2FyYmFnZQ==').catch(() => undefined);
  });
  equal(made.map((r) => r.apiName), ['Payment Encrypt (encResp)', 'Payment Decrypt (decResp)', 'Payment Decrypt (decResp)'], 'named by SOAP operation');
  ok(made[0].request.body.includes('<tem:EncryptionKey>***REDACTED***</tem:EncryptionKey>'), 'key');
  ok(made[0].request.body.includes('unqPolicyNumber=793429106310|premiumValue=3824|mobile=##########|email='), `plain text: ${made[0].request.body}`);
  equal([made[1].ids.transactionId, made[1].ids.proposalId], [['31543607837'], ['793429106310']], 'ids from the positional result');
  equal([made[2].error.type, made[2].error.message], ['HTTP_ERROR', 'HTTP 500 Internal Server Error — SOAP Fault: The server was unable to process the request'], 'fault');
  await nothingLeaked();
});

await test('Niva Bupa Case API: credentials, status, and a base64 policy PDF', async () => {
  on('POST /niva/case/token', json({ Status: 'Success', Token: `eyJhbGciOiJIUzI1NiJ9.${Buffer.from('{"exp":4102444800}').toString('base64url')}.c2lnbmF0dXJl` }));
  on('POST /niva/case/status', json({ Status: 'Success', preIssuanceStatusData: [{ ApplicationNumber: '793429106310', CustomerName: `${PERSON.first} ${PERSON.last}` }] }));
  on('POST /niva/case/document', json({ Status: 'Success', Document: Buffer.concat([Buffer.from('%PDF-1.7'), Buffer.alloc(40000, 3)]).toString('base64') }));
  const { made } = await during(async () => {
    await nivaCase.getProposalStatus({ ApplicationNumber: '793429106310', MobileNumber: PERSON.mobile });
    await nivaCase.downloadPolicy('POL778899');
  });
  equal(made.map((r) => r.api), ['caseApiToken', 'proposalStatus', 'policyDownload'], 'records');
  equal([made[0].request.body.UserID, made[0].request.body.Client_id], ['case***', 'case***'], 'partner credentials');
  ok(!JSON.stringify(made).includes('eyJhbGciOi'), 'JWT');
  ok(/\[PDF, 40008 bytes/.test(made[2].response.body.Document), 'PDF left out');
  equal(made[2].ids.policyId, ['POL778899'], 'policy number');
  await nothingLeaked();
});

await test('Niva Bupa KYC: the encrypted envelope is logged with its contents, masked', async () => {
  const seal = (data) => json({ payload: encryptKycPayload(JSON.stringify(data), SECRETS.kycKey) });
  on('POST /niva/kyc/api/KYCNew/GenerateTokenEnc', seal({ Status: '200', access_token: TOKENS.kyc, expires_in: 0 }));
  on('POST /niva/kyc/api/KYCNew/GetKycStatusEnc', seal({ Status: 'Success', CKYCStatus: 'Completed', CKYC_NUMBER: '30012345678901', Name: `${PERSON.first} ${PERSON.last}` }));
  const { made } = await during(() => nivaKyc.getKycStatusEnc({ applicationNo: '793429106310', partnerRequestId: 'PRQ-5501' }, {}));
  equal(made.map((r) => r.apiName), ['KYC GenerateTokenEnc', 'KYC GetKycStatusEnc'], 'records');
  equal([made[0].request.decryptedBody.Password, made[0].response.decryptedBody.access_token], ['***REDACTED***', '***REDACTED***'], 'credentials');
  equal(made[1].request.decryptedBody.ApplicationNo, '793429106310', 'request inside the envelope');
  equal(made[1].response.decryptedBody.CKYC_NUMBER, '##############', 'CKYC number');
  equal(made[1].ids.correlationId, ['PRQ-5501'], 'ids from inside the envelope');
  ok(Object.entries(made[1].request.headers).some(([k, v]) => k.toLowerCase() === 'athorizationtoken' && v === '***REDACTED***'), 'their misspelt token header');
  await nothingLeaked();
});

const FG_XML = `<Root><PolicyHeader><VendorCode>VEND01</VendorCode><METHOD>CRT</METHOD></PolicyHeader><Client><FirstName>${PERSON.first}</FirstName><LastName>D&apos;Souza-Iyer</LastName><DOB>${PERSON.dob}</DOB><PANNo>${PERSON.pan}</PANNo><MobileNo>${PERSON.mobile}</MobileNo><EmailAddr>${PERSON.email}</EmailAddr><City>MUMBAI</City></Client><Receipt><UniqueTranKey>WS1779</UniqueTranKey><Amount>15539</Amount></Receipt></Root>`;

await test('Future Generali: XML inside SOAP, escaped and in CDATA', async () => {
  const result = (inner) => xml(`<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/"><s:Body><CreatePolicyResponse xmlns="http://tempuri.org/"><CreatePolicyResult>${inner}</CreatePolicyResult></CreatePolicyResponse></s:Body></s:Envelope>`);
  const esc = (t) => t.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  on('POST /fg/BO/Service.svc',
    result(esc('<Root><Policy><Status>Successful</Status><PolicyNo>FGH-99801</PolicyNo></Policy></Root>')),
    result(esc(`<Root><Status>Fail</Status><ValidationError>BancaChannel Value INVALID for ${PERSON.first}</ValidationError></Root>`)),
    xml('<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/"><s:Body><CreatePolicyResponse xmlns="http://tempuri.org/"><CreatePolicyResult/></CreatePolicyResponse></s:Body></s:Envelope>'));
  const { made } = await during(async () => {
    for (let i = 0; i < 3; i += 1) await fgApi.callFg({ operation: 'CreatePolicy', product: 'HTO', innerXml: FG_XML, maxRetries: 0 }).catch(() => undefined);
  });
  equal(made.map((r) => r.apiName), Array(3).fill('CreatePolicy (CRT)'), 'named by operation and METHOD');
  equal(made.map((r) => r.error?.type ?? null), [null, 'BUSINESS_ERROR', 'BUSINESS_ERROR'], 'outcomes');
  ok(/BancaChannel Value INVALID for Xxxxxxxxxxx/.test(made[1].error.message), made[1].error.message);
  ok(/Empty <CreatePolicyResult>/.test(made[2].error.message), made[2].error.message);
  ok(/##\/##\/1988/.test(made[0].request.body) && /MUMBAI/.test(made[0].request.body), 'masked inside the inner document');
  equal([made[0].ids.transactionId, made[0].ids.policyId], [['WS1779'], ['FGH-99801']], 'ids');
  await nothingLeaked();
});

await test('Future Generali: policy PDF, revalidation and GC-CKYC', async () => {
  on('POST /fg/TCSPDFService/Service1.svc', xml(`<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/"><s:Body><GetPDFResponse xmlns="http://tempuri.org/"><GetPDFResult>${MOCK}/fg/docs/policy.pdf?key=abc</GetPDFResult></GetPDFResponse></s:Body></s:Envelope>`));
  on('GET /fg/docs/policy.pdf', { status: 200, headers: { 'Content-Type': 'application/pdf' }, body: Buffer.concat([Buffer.from('%PDF-1.4 '), Buffer.from(PERSON.first), Buffer.alloc(2000, 1)]) });
  on('POST /fg/reconcile.svc', xml('<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/"><s:Body><FetchTRNDetailsResponse><FetchTRNDetailsResult/></FetchTRNDetailsResponse></s:Body></s:Envelope>'));
  const { made, result } = await during(async () => {
    const pdf = await fgPdf.getPdf({ policyNo: 'FGH-99801' });
    await fgReconcile.fetchTransactionDetails('WS1779').catch(() => undefined);
    return pdf;
  });
  equal(result.ok, true, 'the PDF still arrives');
  ok(result.bytes > 2000, 'whole');
  equal(made.map((r) => r.apiName), ['Policy Document (GetPDF)', 'Document Download', 'Payment Revalidation (FetchTRNDetails)'], 'records');
  equal(made[1].service, 'future-generali', 'a document link is credited to the service that followed it');
  ok(/^\[PDF, \d+ bytes, sha256/.test(made[1].response.body), 'binary answer described');
  await nothingLeaked();
});

await test('Future Generali: GC-CKYC token and verification', async () => {
  on('POST /fgkyc/token', json({ access_token: TOKENS.fg, token_type: 'Bearer', expires_in: 60000 }));
  on('POST /fgkyc/api/GCKYC/3.0.0/Web/VerifyCKYC', json({ status: 'success', result: { proposal_id: 'GCP-1' } }));
  const { made, hits } = await during(() => fgCkyc.createCKYC({
    reqId: 'REQ-71', idType: 'PAN', idNum: PERSON.pan, dob: '17-08-1988', fullName: `${PERSON.first} ${PERSON.last}`, gender: 'M', mobile: PERSON.mobile,
  }).catch(() => undefined));
  equal([made.length, hits.length], [2, 2], 'one per request');
  equal(made.map((r) => [r.service, r.apiName]), [['future-generali', 'GC-CKYC Token'], ['future-generali', 'GC-CKYC GCKYC/3.0.0/Web/VerifyCKYC']], 'records');
  equal(made[0].request.body, 'grant_type=password&username=***&password=***REDACTED***', 'password grant');
  equal(made[0].response.body.access_token, '***REDACTED***', 'token answer');
  equal([made[1].request.body.id_num, made[1].request.body.dob, made[1].request.body.id_type], ['XXXXX####X', '##-##-1988', 'PAN'], 'body');
  equal([made[1].ids.correlationId, made[1].ids.proposalId], [['REQ-71'], ['GCP-1']], 'ids');
  await nothingLeaked();
});

await test('ICICI Lombard: login, quote, multipart KYC upload, binary certificate', async () => {
  on('POST /icici/auth-api/access/token', json({ token: TOKENS.icici, expiry: new Date(Date.now() + 3600e3).toISOString(), encKey: 'pem', success: true }));
  on('POST /icici/health-fresh/elevate/generic/premium', json({ Success: true, TransactionId: 'bnc_77110', RequestId: 'rq-1', TotalPremium: 12000 }));
  on('POST /icici/health-fresh/elevate/generic/proposal-payment', json({ Success: false, ErrorCode: 'E45', DisplayMessage: `Invalid details for ${PERSON.first}` }));
  on('POST /icici/generic/common/ckyc/generic/health/ovdinitiate', json({ Success: true, isKycSuccess: true, CustomerName: `${PERSON.first} ${PERSON.last}` }));
  on('GET /icici/generic/common/customer/novacred/certificate/health/bnc_77110', { status: 200, headers: { 'Content-Type': 'application/pdf' }, body: Buffer.concat([Buffer.from('%PDF-1.4 '), Buffer.alloc(900, 2)]) });
  const { made, hits, error } = await during(async () => {
    await iciciApi.callIcici({ operation: 'premium', body: { Proposer: { Name: `${PERSON.first} ${PERSON.last}`, DateOfBirth: PERSON.dob, PanNumber: PERSON.pan } } });
    await iciciApi.callIcici({ operation: 'proposal', body: { TransactionId: 'bnc_77110', NomineeName: PERSON.nominee } }).catch(() => undefined);
    await iciciCkyc.ovdInitiate({
      quoteTransactionId: 'bnc_77110', proofOfIdentityType: 'PAN', proofOfAddressType: 'AADHAAR',
      proofOfIdentity: { base64: Buffer.from([0xff, 0xd8, 0xff, 1, 2]).toString('base64'), filename: `${PERSON.first}.jpg`, contentType: 'image/jpeg' },
      proofOfAddress: { base64: Buffer.from('%PDF-1.4 x').toString('base64'), filename: 'a.pdf', contentType: 'application/pdf' },
    });
    await iciciApi.callIcici({ operation: 'coi', params: { transactionId: 'bnc_77110' }, responseType: 'arraybuffer' });
  });
  if (error) throw error;
  equal(made.map((r) => r.api), ['token', 'premium', 'proposal', 'ovdInitiate', 'coi'], 'records');
  equal(made.length, hits.length, 'one per request');
  equal([made[0].request.body.Login, made[0].request.body.Password, made[0].environment], ['icic***', '***REDACTED***', 'uat'], 'login');
  equal([made[2].error.type, made[2].error.message], ['BUSINESS_ERROR', 'Invalid details for Xxxxxxxxxxx'], 'Success:false');
  equal(made[3].request.bodyFormat, 'multipart', 'multipart');
  equal(made[3].request.body.map((p) => [p.name, p.value ?? p.filename, p.bytes ?? null]), [
    ['quoteTransactionId', 'bnc_77110', null], ['ProofOfIdentityType', 'PAN', null], ['ProofOfAddressType', 'AADHAAR', null],
    ['ProofOfIdentify', 'Xxxxxxxxxxx.xxx', 5], ['ProofOfAddress', 'x.xxx', 10],
  ], 'parts');
  ok(hits[3].raw.includes('%PDF-1.4 x') && hits[3].raw.includes('bnc_77110'), 'the upload itself is intact');
  ok(/-F 'ProofOfAddress=@<x\.xxx>;type=application\/pdf'/.test(made[3].curl), 'cURL -F');
  ok(/^\[PDF, 909 bytes/.test(made[4].response.body), 'certificate described');
  await nothingLeaked();
});

await test('Chola MS: token, quote, CKYC, and a Status:Failure', async () => {
  on('POST /chola/oauth2/token', json({ access_token: TOKENS.chola, token_type: 'Bearer', expires_in: 3600 }));
  on('POST /chola/endpoint/Health-flexiretail/v1.0.0/PremiumComputation', json({ Status: 'Failure', Errormessage: 'Invalid intermediary code' }));
  on('POST /cholakyc/epolicyv3api/api/KYC/CholaMS_CKYC_Auth', json({ Status: 'Success', TokenKey: 'chola-token-key-55' }));
  on('POST /cholakyc/Epolicyv3API/api/KYC/CholaMS_CKYC_Verify', json({ Status: 'Success', Transaction_ID: 'CK-9', Customer_Name: `${PERSON.first} ${PERSON.last}`, Aadhar_No: PERSON.aadhaar }));
  on('POST /chola/endpoint/free-charge/v1/checkout/txn/status', json({ statusCode: 'SPG-0000', merchantTxnId: 'MTX-77', txnReferenceId: 'FCR-88' }));
  on(`POST /chola${config.chola.paths.token}`, json({ access_token: TOKENS.chola, token_type: 'Bearer', expires_in: 3600 }));
  const { made, hits, error } = await during(async () => {
    await cholaApi.callChola({ productKey: 'FLEXI_HEALTH', operation: 'PremiumComputation', body: { InsuredDetails: [{ InsuredName: PERSON.first, InsuredDateofBirth: PERSON.dob }] } });
    await cholaCkyc.verify({ customerName: `${PERSON.first} ${PERSON.last}`, dobDoi: '17-Aug-1988', panNo: PERSON.pan, appRefNo: 'APP-1', customerType: 'I', gender: 'M', mobileNo: PERSON.mobile });
    await cholaFreecharge.txnStatus({ merchantTxnId: 'MTX-77' });
  });
  if (error) throw error;
  equal(made.length, hits.length, 'one per request');
  equal(made.map((r) => [r.service, r.api]), [
    ['chola-ms', 'token'], ['chola-ms', 'PremiumComputation'], ['chola-ms', 'ckycAuth'], ['chola-ms', 'ckycVerify'],
    ['chola-ms', 'freecharge.token'], ['chola-ms', 'freecharge.txnStatus'],
  ], 'records — and the two OAuth clients on one token URL are told apart');
  equal([made[1].apiName, made[1].error.type, made[1].error.message], ['PremiumComputation (Health-flexiretail)', 'BUSINESS_ERROR', 'Invalid intermediary code'], 'failure');
  equal(made[0].response.body, { access_token: '***REDACTED***', token_type: 'Bearer', expires_in: 3600 }, 'token answer');
  equal(made[2].request.body.PrivateKey, '***REDACTED***', 'CKYC private key');
  equal(made[3].ids.proposalId, ['APP-1'], 'application reference');
  equal(made[5].ids.transactionId, ['MTX-77', 'FCR-88'], 'payment ids');
  await nothingLeaked();
});

await test('Chola MS: issuance, and the policy PDF from whatever host Chola link to', async () => {
  // Chola link to a host no configuration names (10.105.63.69 on UAT).
  const elsewhere = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/pdf' });
    res.end(Buffer.concat([Buffer.from('%PDF-1.5 '), Buffer.alloc(500, 4)]));
  });
  await new Promise((resolve) => elsewhere.listen(0, '127.0.0.1', resolve));
  on('POST /chola/endpoint/Health-flexiretail/v1.0.0/PolicyGeneration', json({ Status: 'Success', PolicyNumber: '2876/00123456/000/00', Errormessage: '', URL: '' }));
  on('POST /chola/endpoint/Health-flexiretail/v1.0.0/PolicySchedule', json({ CMSScheduleURL: `http://127.0.0.1:${elsewhere.address().port}/doc/CMSPage.aspx?OP=abc`, CISScheduleURL: '' }));
  const restore = cholaIssuer.setCholaIssuerDependencies({
    store: {
      claimForPolicyGeneration: async () => ({ claimed: true }), insertPolicyGenerationLog: async () => 1, recordOutcome: async () => 1, recordSchedule: async () => 1,
    },
  });
  const { made, result, error } = await during(() => cholaIssuer.issue({ product: 'FLEXI_HEALTH', GenconProposalNumber: '289012345678', Amount: 13239, paymentReference: 'NCPAY1' }, { mode: 'PG_DIRECT' }));
  restore();
  elsewhere.close();
  if (error) throw error;
  equal(result.result.data.schedule.pdfStored, true, 'the PDF still arrives');
  equal(made.map((r) => [r.service, r.api]), [['chola-ms', 'PolicyGeneration'], ['chola-ms', 'PolicySchedule'], ['chola-ms', 'CMSPage.aspx']], 'records');
  equal([made[0].ids.proposalId, made[0].ids.policyId], [['289012345678'], ['2876/00123456/000/00']], 'ids');
  ok(/^\[PDF, 509 bytes/.test(made[2].response.body), 'PDF described');
});

await test('Galaxy Health and the OTP service', async () => {
  const galaxyBase = `${MOCK}/galaxy`;
  config.galaxy.baseUrl = galaxyBase;
  on('POST /galaxy/cbosgx-quote/api/v2/quickQuote', json({ statusCode: 'CBOSRES-4004', statusDescription: 'Invalid Product Code.', results: [{ errorDesc: 'bad code' }] }));
  on('POST /api/agent_check', json({ status: 'success', access_token: 'agent-access-token-zz', mobile: PERSON.mobile }));
  const { made } = await during(async () => {
    await galaxyRequest({ opName: 'quickQuote', method: 'POST', url: `${galaxyBase}/cbosgx-quote/api/v2/quickQuote`, headers: { Authorization: 'Basic galaxy-app-key-1', apiKey: 'wrapped-key', checkSum: 'abc', requestUID: '2522-uuid-1' }, data: { requestData: { encryptedData: 'QUJDREVG' } } });
    if (verifyOtpWithAgentApi) await verifyOtpWithAgentApi({ mobile: PERSON.mobile, otp: '482913', clientIp: '49.36.112.7' });
  });
  equal(made.map((r) => [r.service, r.api]), [['galaxy-health', 'quickQuote'], ...(verifyOtpWithAgentApi ? [['agent-otp', 'agentCheck']] : [])], 'records');
  equal(made[0].error.message, 'CBOSRES-4004 — Invalid Product Code. — bad code', 'rejection');
  equal(made[0].ids.correlationId, ['2522-uuid-1'], 'requestUID header');
  if (!verifyOtpWithAgentApi) return;
  equal([made[1].request.body.otp, made[1].request.body.mobile], ['***REDACTED***', '##########'], 'OTP');
  equal(Object.entries(made[1].request.headers).find(([k]) => k.toLowerCase() === 'x-forwarded-for')[1], '49.36.x.x', 'the buyer\'s address');
  ok(!JSON.stringify(made).includes('galaxy-app-key-1') && !JSON.stringify(made).includes('agent-access-token-zz'), 'tokens');
});

await test('IndusInd General: named per product, the refusal read, no credential kept', async () => {
  // The INDUSIND_* values are set with the suite's environment, so config holds them from boot.
  const base = `${MOCK}/indusind`;
  on('POST /indusind/smartzone-health1/api/Services/PremiumCalulationForHealth', json({
    UserID: 'IND-USER-1', SourceSystemID: 'IND-SRC-1', AuthToken: 'indusind-auth-token-zz',
    Premium: {}, ErrorMessages: { ErrMessages: 'Age of the insured is not within the eligible range', ErrorCode: 'E101' }, TraceID: 'E2888TRACE1',
  }));
  {
    const { made, error } = await during(() => indusindRequest({
      opName: 'premium', method: 'POST', url: `${base}/smartzone-health1/api/Services/PremiumCalulationForHealth`,
      headers: { 'Content-Type': 'application/json', 'Subscription-Key': 'indusind-apim-key-zz' },
      data: { UserID: 'IND-USER-1', SourceSystemID: 'IND-SRC-1', AuthToken: 'indusind-auth-token-zz', IsQuickquote: 'true', ClientDetails: { DOB: '11/10/1988', MobileNo: PERSON.mobile } },
    }));
    if (error) throw error;
    equal(made.map((r) => [r.service, r.api, r.outcome]), [['indusind-general', 'gain.premium', 'FAILED']], 'record');
    equal(made[0].error.message, 'Age of the insured is not within the eligible range', 'IndusInd\'s own words');
    const text = JSON.stringify(made);
    ok(!text.includes('indusind-auth-token-zz') && !text.includes('indusind-apim-key-zz'), 'AuthToken and subscription key masked');
    ok(!text.includes('IND-USER-1') && !text.includes('IND-SRC-1'), 'UserID and SourceSystemID masked');
    ok(!text.includes(PERSON.mobile), 'mobile masked');
  }
});

if (myPolicies) {
  await test('My Policies intake', async () => {
    on('POST /api/internal/health-policies', json({ action: 'saved' }));
    const { made } = await during(() => myPolicies.recordHealthPolicy({ insurer: 'nivabupa', reference: '793429106310', mobile: PERSON.mobile, holder: `${PERSON.first} ${PERSON.last}`, email: PERSON.email }));
    equal(made.map((r) => [r.service, r.api, r.outcome]), [['my-policies', 'intake', 'SUCCESS']], 'record');
    await nothingLeaked();
  });
}

// ── 8. Other ways of calling ────────────────────────────────────────────────

out('\nOther clients, and no interference');

await test('axios instances, query strings and redirects: one record each', async () => {
  on('GET /other/items', json({ ok: true }));
  on('GET /other/moved', { status: 302, headers: { Location: `${MOCK}/other/items` }, body: '' });
  const instance = axios.create({ baseURL: `${MOCK}/other` });
  let round = await during(() => instance.get('/items', { params: { policyNo: 'P-1', token: 'query-token-123', mobile: PERSON.mobile } }));
  equal(round.made.length, 1, 'instance');
  equal(round.made[0].url, `${MOCK}/other/items?policyNo=P-1&token=***REDACTED***&mobile=##########`, 'query string');
  equal(round.made[0].ids.policyId, ['P-1'], 'id in the query string');
  round = await during(() => axios.get(`${MOCK}/other/moved`));
  equal([round.made.length, round.hits.length], [1, 2], 'a redirect is one call');
  equal(round.made[0].response.finalUrl, `${MOCK}/other/items`, 'where it ended');
});

await test('fetch is recorded once and its body is still readable', async () => {
  on('POST /other/fetch', json({ orderNo: 'F-1', name: PERSON.first }));
  const { made, result } = await during(async () => {
    const res = await fetch(`${MOCK}/other/fetch`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer fetch-token-1' }, body: JSON.stringify({ firstName: PERSON.first, orderNo: 'F-1' }) });
    const body = await res.json();
    await new Promise((resolve) => setTimeout(resolve, 30));
    return body;
  });
  equal(result.name, PERSON.first, 'the caller\'s answer is untouched');
  equal([made.length, made[0].client, made[0].ids.proposalId], [1, 'fetch', ['F-1']], 'record');
  equal([made[0].request.body.firstName, made[0].response.body.name], ['Xxxxxxxxxxx', 'Xxxxxxxxxxx'], 'masked');
  const failed = await during(() => fetch(`${CLOSED}/none`));
  equal([failed.made.length, failed.made[0].error.type], [1, 'CONNECTION_ERROR'], 'failure');
  const timedOut = await during(() => { on('GET /other/slow', () => null); return fetch(`${MOCK}/other/slow`, { signal: AbortSignal.timeout(60) }); });
  equal([timedOut.made.length, timedOut.made[0].error.type], [1, 'TIMEOUT'], 'timeout');
  await nothingLeaked();
});

await test('node:http is recorded once — default import, named import and get()', async () => {
  const { request: namedRequest } = await import('node:http');
  on('POST /other/http', json({ traceNo: 'T-1' }));
  on('GET /other/http', json({ traceNo: 'T-2' }));
  const send = (fn, options, body) => new Promise((resolve, reject) => {
    const req = fn(options, (res) => { let t = ''; res.on('data', (c) => { t += c; }); res.on('end', () => resolve(t)); });
    req.on('error', reject);
    if (body !== undefined) { req.write(body.slice(0, 5)); req.end(body.slice(5)); } else if (fn !== http.get) req.end();
  });
  const options = { host: '127.0.0.1', port: mock.address().port, path: '/other/http', method: 'POST', headers: { 'Content-Type': 'application/json' } };
  const { made, result } = await during(async () => [
    await send(http.request, options, JSON.stringify({ mobile: PERSON.mobile })),
    await send(namedRequest, options, '{"a":1}'),
    await send(http.get, `${MOCK}/other/http`),
  ]);
  equal(result.map((t) => JSON.parse(t).traceNo), ['T-1', 'T-1', 'T-2'], 'answers');
  equal(made.map((r) => [r.client, r.method, r.response.status]), [['http', 'POST', 200], ['http', 'POST', 200], ['http', 'GET', 200]], 'records');
  equal(made[0].request.body, { mobile: '##########' }, 'body written in pieces');
  const refused = await during(() => send(http.request, { host: '127.0.0.1', port: CLOSED_PORT, path: '/x' }));
  equal([refused.made.length, refused.made[0].error.type, refused.error.code], [1, 'CONNECTION_ERROR', 'ECONNREFUSED'], 'the caller still gets the error');
});

await test('results and errors are the same objects, and the timing has no extra step', async () => {
  on('POST /other/echo', (entry) => ({ status: 422, headers: { 'Content-Type': 'application/json' }, body: entry.raw }));
  const given = { a: 1.5, name: PERSON.first };
  const { error } = await during(() => axios.post(`${MOCK}/other/echo`, given));
  equal([error.name, error.response.status, error.response.data], ['AxiosError', 422, given], 'axios error');
  ok(error.config.data === JSON.stringify(given), 'config.data as axios leaves it');
  const promise = Promise.resolve({ status: 200, data: 'x', headers: {}, config: {} });
  const fake = { defaults: { adapter: () => promise }, getAdapter: (a) => a, getUri: () => `${MOCK}/fake` };
  hookAxios(fake, log);
  ok(fake.defaults.adapter({ method: 'get', headers: {} }) === promise, 'the client\'s own promise is returned');
});

await test('a log that cannot be written, or fails outright, does not reach the call', async () => {
  const broken = createApiLog({ services, store: { append() { throw new Error('disk full'); }, flush: async () => {}, flushSync() {} } });
  const client = axios.create();
  client.defaults.adapter = unhooked.adapter;
  hookAxios({ ...client, defaults: client.defaults, getAdapter: axios.getAdapter, getUri: axios.getUri.bind(axios) }, broken);
  on('GET /other/ok', json({ fine: true }));
  equal((await client.get(`${MOCK}/other/ok`)).data, { fine: true }, 'store throws');
  await broken.flush();
  const blocked = path.join(DIR, 'not-a-directory');
  fs.writeFileSync(blocked, 'x');
  const unwritable = createApiLogStore({ dir: blocked });
  unwritable.append({ timestamp: new Date().toISOString(), service: 'x' });
  await unwritable.flush();
  fs.unlinkSync(blocked);
  ok(complaints.length >= 2, 'both are reported');
});

await test('building and writing a record happens after the call, not during it', async () => {
  let written = 0;
  const counting = createApiLog({ services, store: { append() { written += 1; }, flush: async () => {}, flushSync() {} } });
  const stub = { defaults: { adapter: async () => ({ status: 200, data: '{}', headers: {} }) }, getAdapter: (a) => a, getUri: () => `${MOCK}/stub` };
  hookAxios(stub, counting);
  await stub.defaults.adapter({ method: 'get', headers: {} });
  equal([written, counting.pending()], [0, 1], 'the caller has its answer before the record is built');
  await counting.flush();
  equal(written, 1, 'and it is built afterwards');

  on('GET /other/big', json({ list: Array.from({ length: 4000 }, (_, i) => ({ i, name: PERSON.first, text: 'x'.repeat(40) })) }));
  await log.flush();
  const call = axios.get(`${MOCK}/other/big`).then((res) => ({ pending: log.pending() + log.inFlight(), res }));
  const { res } = await call;
  equal(res.data.list.length, 4000, 'answer');
  await log.flush();
  equal(log.pending(), 0, 'and is done afterwards');
});

await test('a call still waiting when the process exits is written as INTERRUPTED', async () => {
  const dir = path.join(DIR, 'exit-test');
  const exitStore = createApiLogStore({ dir });
  const exitLog = createApiLog({ store: exitStore, services });
  exitLog.begin({ client: 'axios', method: 'post', url: `${MOCK}/itgi/partner-services/health/proposal`, headers: {}, body: '{"uniqueReferenceNo":"NOVA-EXIT-1"}' });
  exitLog.flushSync();
  const [found] = await searchApiLogs({ dir, ref: 'NOVA-EXIT-1' });
  fs.rmSync(dir, { recursive: true });
  equal([found.error.type, found.api, found.response], ['INTERRUPTED', 'proposal', null], 'record');
});

await test('preloading it does not read the configuration before the program does', () => {
  // The program sets a variable, then loads the config — as the suites and
  // uat-chola-apd.js do. Its value must be the one the config holds.
  const program = [
    "process.env.ITGI_BASE_URL = 'http://pinned.invalid';",
    "process.env.CHOLA_PAYMENT_MODE = 'APD';",
    "const { default: c } = await import('./src/config/env.js');",
    "console.log('RESULT', c.itgi.baseUrl, c.chola.paymentMode);",
  ].join('\n');
  const env = { ...process.env };
  delete env.ITGI_BASE_URL;
  delete env.CHOLA_PAYMENT_MODE;
  const run = spawnSync(process.execPath, ['--import', './src/apiLogRegister.js', '--input-type=module', '-e', program], { cwd: ROOT, env, encoding: 'utf8' });
  ok(run.stdout.includes('RESULT http://pinned.invalid APD'), run.stdout + run.stderr);
});

await test('nothing the register imports at load reads the configuration', () => {
  const seen = new Set();
  const visit = (file) => {
    if (seen.has(file)) return;
    seen.add(file);
    const text = fs.readFileSync(file, 'utf8');
    for (const [, spec] of text.matchAll(/^\s*(?:import|export)\s[^;]*?from\s+'(\.[^']+)'/gm)) visit(path.resolve(path.dirname(file), spec));
  };
  visit(path.join(ROOT, 'src/apiLogRegister.js'));
  const reads = [...seen].map((f) => path.relative(ROOT, f).replace(/\\/g, '/')).filter((f) => f.startsWith('src/config/'));
  equal(reads, [], 'config modules reached by static imports');
  ok(seen.size >= 6, 'the import graph was walked');
});

await test('switched off, or unable to start: calls go out as usual and nothing is kept', async () => {
  on('GET /other/off', json({ fine: true }));
  for (const load of [async () => ({ enabled: false }), async () => { throw new Error('no disk'); }]) {
    const lazy = createApiLog({ load });
    const stub = { defaults: { adapter: unhooked.adapter }, getAdapter: axios.getAdapter, getUri: axios.getUri.bind(axios) };
    hookAxios(stub, lazy);
    const client = axios.create();
    client.defaults.adapter = stub.defaults.adapter;
    equal((await client.get(`${MOCK}/other/off`)).data, { fine: true }, 'first call');
    await lazy.start();
    equal((await client.get(`${MOCK}/other/off`)).data, { fine: true }, 'second call');
    await lazy.flush();
    equal([lazy.pending(), lazy.inFlight()], [0, 0], 'nothing kept');
  }
});

await test('the first call is recorded although the configuration is only read then', async () => {
  const kept = [];
  let loads = 0;
  const lazy = createApiLog({ load: async () => { loads += 1; return { services, store: { append: (r) => kept.push(r), flush: async () => {}, flushSync() {} } }; } });
  const stub = { defaults: { adapter: async () => ({ status: 200, data: '{"orderNo":"L-1"}', headers: {} }) }, getAdapter: (a) => a, getUri: () => `${MOCK}/itgi/partner-services/health/premium` };
  hookAxios(stub, lazy);
  await Promise.all([1, 2, 3].map(() => stub.defaults.adapter({ method: 'post', headers: {}, data: '{}' })));
  await lazy.flush();
  equal([loads, kept.map((r) => r.api)], [1, ['premium', 'premium', 'premium']], 'one load, every call');
});

// ── 9. Masking ──────────────────────────────────────────────────────────────

out('\nMasking');

await test('field names of every insurer are classified', async () => {
  const expected = {
    secret: ['password', 'Password', 'client_secret', 'access_token', 'TokenKey', 'AthorizationToken', 'EncryptionKey', 'apiKey', 'checkSum', 'otp', 'OTP', 'PrivateKey', 'resumeToken', 'Authorization', 'set-cookie', 'aesKey', 'encKey'],
    credential: ['Login', 'username', 'UserID', 'client_id', 'clientId', 'authorizationCode'],
    name: ['name', 'Name', 'holder', 'firstName', 'LAST_NAME', 'nomineeFirstName', 'relatedPersonMiddleName', 'emergencyContactName', 'payeeName', 'NomineeName', 'Name_of_the_Appointee', 'NameOfAccountHolder', 'NameAsPerAadhaar', 'Customer_Name', 'AppointeeBankAccountHolderName', 'SpecifiedPersonName', 'fileName', 'full_name', 'InsuredName'],
    dob: ['dob', 'DOB', 'dateOfBirth', 'dateofBirth', 'InsuredDob', 'Nominee_DOB', 'proposerDOB', 'DOB_DOI', 'BirthDate'],
    contact: ['mobile', 'mobileNo', 'MobileNumber', 'emailId', 'EmailAddr', 'Appointee_Email_ID', 'HomeTelNo', 'NomineeContactNo', 'emergencyContactMobile', 'phoneNo', 'FAXNO'],
    govid: ['pan', 'PAN_NUMBER', 'panNumber', 'CustomerPANNo', 'PAN_No', 'PANNo', 'Pan', 'AadharNo', 'AADHAR_NUMBER', 'aadhaarNumber', 'Passport_no', 'Voter_ID', 'DL_No', 'idNumber', 'id_num', 'kycDocumentNo', 'CKYC_NUMBER', 'CKYCNo', 'UDIDNumber', 'AbhaNo', 'GSTIN', 'GST_NO', 'POSPANNumber', 'addressProofNumber'],
    bank: ['accountNumber', 'BANK_ACCOUNT_NO', 'Account_No', 'NomineeAccountNo', 'ifscCode', 'NomineeIFSCMICRCode', 'MICRCode', 'EInsuranceAccountNo'],
    address: ['address1', 'nomineeAdress1', 'addressLine1', 'correspondenceAddressLine1', 'NomineePermanentAddress', 'Landmark', 'CustomerAddress', 'street'],
    pincode: ['pincode', 'pinCode', 'PinCode', 'nomineePinCode', 'correspondencePinCode', 'postalCode'],
    income: ['AnualIncome', 'annualIncome', 'AnnualIncome'],
    medical: ['answer', 'height', 'HEIGHT_CM', 'weight', 'HeightInFeet', 'PreExstDisease', 'PreExistingDiseaseCode', 'MedicalHistoryDetail', 'smoke', 'smokeCigarettePerDay', 'alcoholConsumptionPerWeek', 'IsPED', 'DisabilityRemarks', 'AdverseHistoryDetails'],
  };
  for (const [kind, names] of Object.entries(expected)) for (const name of names) equal(sensitivityOf(name), kind, name);
  // What a rejection is usually about, and must stay readable.
  for (const name of ['productName', 'planName', 'partnerCode', 'partnerName', 'sumInsured', 'premiumPayble', 'gender', 'salutation', 'relationship', 'nomineeRelationship',
    'city', 'state', 'country', 'district', 'orderNo', 'uniqueReferenceNo', 'errorField', 'errorMessage', 'idName', 'idType', 'fileExtension', 'question', 'qid', 'contractType',
    'inceptionDate', 'policyStartDate', 'GST_on_TotalPremium', 'gst', 'gstAmount', 'medicalLoading', 'BankName', 'tokenType', 'token_type', 'expires_in', 'insurerName', 'zoneName',
    'medicalHistoryQuestions', 'AddressType', 'proofOfAddressType', 'VendorCode', 'AgentCode', 'BranchCode', 'METHOD', 'companyNo', 'DarpanID', 'lifespan', 'transport', 'passengerCount']) {
    equal(sensitivityOf(name), null, name);
  }
});

await test('odd bodies are masked too: nested JSON, arrays, pairs, broken JSON, big numbers', async () => {
  const mask = (text, type = 'application/json') => {
    const m = createCallMasker({ secrets: ['configured-secret-1'] });
    m.learn(text, type);
    return m.maskBody(text, type, 'request').text;
  };
  equal(mask('{"data":"{\\"mobile\\":\\"9820098200\\"}"}'), '{"data":"{\\"mobile\\":\\"##########\\"}"}', 'JSON in a string');
  equal(mask('{"mobiles":["9820098200","9820098201"]}'), '{"mobiles":["##########","##########"]}', 'array of values');
  equal(mask('{"address":{"line1":"12 MG Road","city":"Pune","pin":"411001"}}'), '{"address":{"line1":"## XX Xxxx","city":"Pune","pin":"***REDACTED***"}}', 'container');
  equal(mask('{"attributes":[{"name":"mobileNo","value":"9820098200"},{"name":"planCode","value":"GX1"}]}'), '{"attributes":[{"name":"mobileNo","value":"##########"},{"name":"planCode","value":"GX1"}]}', 'name/value pairs');
  equal(mask('{"firstName":"Raghunandan","mobile":"98200'), '{"firstName":"Xxxxxxxxxxx","mobile":"#####"', 'cut-off JSON');
  equal(mask('{"accountNumber":50100123456789012345}'), '{"accountNumber":"[number] ####################"}', 'a number too long for a Number');
  equal(mask('{"premium": 100.10, "amount":1e5, "x":null, "ok":true}'), '{"premium": 100.10, "amount":1e5, "x":null, "ok":true}', 'untouched bytes');
  equal(mask('{"mobile":"","email":null,"pan":"  "}'), '{"mobile":"","email":null,"pan":"  "}', 'missing values stay visibly missing');
  equal(mask('{"message":"contact raghu@corp-mail.in or 9820098200, PAN abcpi1234k, Aadhaar 2341 2341 2346"}'), '{"message":"contact xxxxx@xxxx-xxxx.xx or ##########, PAN xxxxx####x, Aadhaar #### #### ####"}', 'values in free text');
  equal(mask('{"message":"mobile: Invalid number, password=hunter22"}'), '{"message":"mobile: Invalid number, password=***REDACTED***"}', 'pairs in free text');
  equal(mask('{"note":"key is configured-secret-1"}'), '{"note":"key is ***REDACTED***"}', 'configured secret');
  equal(mask('grant_type=password&username=svc-account&password=p%40ss', 'application/x-www-form-urlencoded'), 'grant_type=password&username=svc-***&password=***REDACTED***', 'form');
  equal(mask('<a:Req xmlns:a="u"><a:Mobile type="home">9820098200</a:Mobile><a:Plan Name="Raghu">X</a:Plan></a:Req>', 'text/xml'), '<a:Req xmlns:a="u"><a:Mobile type="home">##########</a:Mobile><a:Plan Name="Xxxxx">X</a:Plan></a:Req>', 'XML attributes');
  equal(mask('{"fullName":"श्याम कुमार","x":"hello श्याम कुमार"}').includes('श्याम'), false, 'names in other scripts');
  equal(mask('{"order_id":"9876543210","applicationNumber":"793429106310"}'), '{"order_id":"9876543210","applicationNumber":"793429106310"}', 'ids are never masked');
});

await test('no answer, however odd, can hold the event loop for long', async () => {
  const long = 'a'.repeat(100000);
  for (const text of [`${long}@`, `${long}@${long}`, 'a@'.repeat(50000), 'eyJ'.repeat(30000), `eyJ${long}.${long}`, 'x=y '.repeat(30000), '"a":'.repeat(30000),
    '<a>'.repeat(30000), '{"a":'.repeat(30000), '<'.repeat(90000), '1234 '.repeat(20000), "Aa'-".repeat(25000), `{"${long}":"${long}@"}`]) {
    const started = performance.now();
    for (const type of ['application/json', 'text/xml', 'text/plain']) {
      const m = createCallMasker();
      m.learn(text, type);
      m.maskBody(text, type, 'response');
    }
    const ms = performance.now() - started;
    ok(ms < 3000, `${text.slice(0, 12)}… took ${Math.round(ms)} ms`);
  }
});

// ── 10. Storage and search ──────────────────────────────────────────────────

out('\nStorage and search');

await test('search by insurer, API, transaction, proposal, correlation, date, outcome', async () => {
  const find = (criteria) => searchApiLogs({ dir: DIR, limit: 500, ...criteria });
  ok((await find({ insurer: 'iffco' })).every((r) => r.service === 'iffco-tokio'), 'insurer');
  ok((await find({ insurer: 'IFFCO Tokio', api: 'Proposal' })).length >= 6, 'insurer by display name, API');
  equal((await find({ transactionId: '087610' })).map((r) => r.api), ['proposal'], 'transaction id');
  equal((await find({ proposalId: 'fhp20261130u7' })).map((r) => r.api), ['proposal'], 'proposal id, any case');
  ok((await find({ correlationId: 'NOVA-20261130-000117' })).length >= 2, 'correlation id');
  ok((await find({ ref: 'journey-uuid-1' })).length === 1, 'our journey id');
  equal((await find({ proposalId: 'FHP2026' })).length, 0, 'a part of an id is not that id');
  ok((await find({ outcome: 'FAILED', errorType: 'TIMEOUT', insurer: 'iffco' })).length >= 1, 'timeouts');
  ok((await find({ status: '503' })).every((r) => r.response.status === 503), 'status');
  ok((await find({ from: istDay(), to: istDay() })).length > 20, 'today');
  equal((await find({ from: '2020-01-01', to: '2020-01-31' })).length, 0, 'another month');
  const all = await find({});
  ok(all.every((r, i) => i === 0 || all[i - 1].timestamp >= r.timestamp), 'newest first');
  equal((await find({ limit: 3 })).length, 3, 'limit');
  equal(new Set(all.map((r) => r.id)).size, all.length, 'no id twice');
});

await test('files rotate by size, resume after a restart, and old days are removed', async () => {
  const dir = path.join(DIR, 'rotate-test');
  const record = (i) => ({ id: `id-${i}`, timestamp: new Date().toISOString(), service: 'iffco-tokio', serviceName: 'IFFCO Tokio', api: 'p', apiName: 'P', ids: {}, pad: 'x'.repeat(300) });
  const first = createApiLogStore({ dir, maxFileBytes: 1000 });
  for (let i = 0; i < 5; i += 1) first.append(record(i));
  await first.flush();
  const second = createApiLogStore({ dir, maxFileBytes: 1000 });
  second.append(record(5));
  await second.flush();
  const files = fs.readdirSync(path.join(dir, istDay())).sort();
  equal(files, ['iffco-tokio.1.ndjson', 'iffco-tokio.2.ndjson', 'iffco-tokio.ndjson'], 'files');
  ok(files.every((f) => fs.statSync(path.join(dir, istDay(), f)).size <= 1000), 'sizes');
  fs.appendFileSync(path.join(dir, istDay(), 'iffco-tokio.2.ndjson'), '{"id":"torn');
  equal((await searchApiLogs({ dir, insurer: 'iffco' })).length, 6, 'all readable, a torn line skipped');

  for (const day of ['2020-01-01', istDay(Date.now() - 86400000)]) {
    fs.mkdirSync(path.join(dir, day), { recursive: true });
    fs.writeFileSync(path.join(dir, day, 'iffco-tokio.ndjson'), '{}\n');
  }
  fs.mkdirSync(path.join(dir, 'keep-me'));
  fs.writeFileSync(path.join(dir, '2020-01-01', 'notes.txt'), 'not ours');
  equal(await first.prune(), ['2020-01-01'], 'past the retention');
  ok(fs.existsSync(path.join(dir, '2020-01-01', 'notes.txt')) && fs.existsSync(path.join(dir, 'keep-me')), 'nothing but log files is removed');
  equal(await createApiLogStore({ dir, maxTotalBytes: 10 }).prune(), ['2020-01-01', istDay(Date.now() - 86400000)], 'over the total size: oldest first, never today');
  fs.rmSync(dir, { recursive: true });
});

// ── 11. Coverage ────────────────────────────────────────────────────────────

out('\nCoverage');

await test('every axios call site in src/services produced at least one record', async () => {
  const seen = new Set((await records()).flatMap((r) => r.callSite.map((line) => /src\/services\/([\w.]+:\d+)/.exec(line)?.[1])));
  const missing = [];
  let sites = 0;
  for (const file of fs.readdirSync(path.join(ROOT, 'src/services')).filter((f) => !f.startsWith('apiLog'))) {
    fs.readFileSync(path.join(ROOT, 'src/services', file), 'utf8').split('\n').forEach((line, i) => {
      if (!/\baxios(\.\w+)?\(/.test(line) || /^\s*(\/\/|\*)/.test(line)) return;
      sites += 1;
      if (!seen.has(`${file}:${i + 1}`)) missing.push(`${file}:${i + 1}`);
    });
  }
  equal(missing, [], `call sites without a record, of ${sites}`);
  ok(sites >= 18, `found only ${sites} call sites`);
});

await test('src/ makes outbound calls only through clients the hooks see', async () => {
  const COVERED = new Set(['axios', 'http', 'https', 'form-data']);
  const UNCOVERED = /^(http2|net|tls|dgram|child_process|worker_threads|cluster|undici|got|needle|superagent|request|node-fetch|ws|soap|strong-soap|nodemailer|ioredis|redis|@aws-sdk\/.*|aws-sdk)$/;
  const files = (dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? files(path.join(dir, e.name)) : /\.(m|c)?js$/.test(e.name) ? [path.join(dir, e.name)] : []));
  const clients = new Set();
  for (const file of files(path.join(ROOT, 'src'))) {
    // chola-ops.js runs in the browser.
    if (file.includes(`${path.sep}ops${path.sep}`)) continue;
    const text = fs.readFileSync(file, 'utf8');
    for (const [, name] of text.matchAll(/(?:from\s+|import\s*\(\s*|require\s*\(\s*|import\s+)['"](?:node:)?([^'"./][^'"]*)['"]/g)) {
      if (UNCOVERED.test(name)) throw new Error(`${path.relative(ROOT, file)} uses "${name}", which the log does not see`);
      if (COVERED.has(name)) clients.add(name);
    }
    // An explicit adapter would step around the hook.
    if (!file.includes('apiLog') && /\badapter\s*:/.test(text)) throw new Error(`${path.relative(ROOT, file)} sets its own axios adapter`);
  }
  ok(clients.has('axios'), 'axios is in use');
});

await test('one record for every request this suite made', async () => {
  const all = await records();
  equal(new Set(all.map((r) => r.id)).size, all.length, 'ids are unique');
  await nothingLeaked();
});

// ── 12. Done ────────────────────────────────────────────────────────────────

server.close();
server.closeAllConnections?.();
mock.close();
mock.closeAllConnections?.();
await db.closePool().catch(() => undefined);
if (process.env.KEEP_API_LOG_TEST === '1') out(`\nLog kept in ${DIR}`);
else fs.rmSync(DIR, { recursive: true, force: true });

out(`\n${passed} passed, ${failures.length} failed`);
process.exit(failures.length ? 1 : 0);
