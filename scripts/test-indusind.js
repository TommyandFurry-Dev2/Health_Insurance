// ─────────────────────────────────────────────────────────────────────────────
// IndusInd General (Health Infinity 2824, Health Gain 2888) — offline test suite.
//
//   npm run test:indusind
//
// Drives every /indusind route through the REAL Express app against a local
// mock of IndusInd's APIM gateway that answers in the shapes of the kit's own
// JSON / XML samples. Nothing leaves this machine:
//   * a socket block refuses every connection that is not to 127.0.0.1 / ::1 /
//     localhost, installed before any project module is loaded;
//   * INDUSIND_BASE_URL is the mock, pinned before config is read, and the
//     suite refuses to run if config was loaded earlier (a --import preload);
//   * MySQL is a closed port and the purchase store's keys are unset, so no
//     row is written anywhere; My Policies is off.
//
// The schedule PDF is served over https by a second local server with a
// self-signed certificate made by openssl for this run (skipped, and said so,
// when openssl is not installed).
//
// No test framework, like the other suites. Exit 0 = all passed.
// ─────────────────────────────────────────────────────────────────────────────
import net from 'node:net';
import http from 'node:http';
import https from 'node:https';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

// ── 0. The socket block, before anything else ───────────────────────────────

const LOOPBACK = new Set(['127.0.0.1', '::1', 'localhost', '::ffff:127.0.0.1']);
const refused = [];
const realConnect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function connect(...args) {
  let opts = args[0];
  if (Array.isArray(opts)) opts = opts[0];
  let host = 'localhost';
  if (opts && typeof opts === 'object') host = opts.path ? null : (opts.host ?? 'localhost');
  else if (typeof opts === 'number') host = typeof args[1] === 'string' ? args[1] : 'localhost';
  else if (typeof opts === 'string') host = null; // a pipe
  if (host !== null && !LOOPBACK.has(String(host).toLowerCase())) {
    refused.push(String(host));
    const error = Object.assign(new Error(`test socket block: connection to ${host} refused`), { code: 'ECONNREFUSED' });
    process.nextTick(() => this.destroy(error));
    return this;
  }
  return realConnect.apply(this, args);
};

// ── 1. The mock IndusInd gateway ────────────────────────────────────────────

const received = []; // { method, path, query, headers, raw, json }
const handlers = new Map(); // path → (entry) => { status, json | xml | text }
const on = (p, fn) => handlers.set(p, fn);

const mock = http.createServer((req, res) => {
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', async () => {
    const url = new URL(req.url, 'http://mock');
    const raw = Buffer.concat(chunks).toString('utf8');
    let json = null;
    try { json = raw ? JSON.parse(raw) : null; } catch { json = null; }
    const entry = { method: req.method, path: url.pathname, query: url.searchParams, headers: req.headers, raw, json };
    received.push(entry);
    const fn = handlers.get(url.pathname);
    if (!fn) { res.writeHead(404, { 'Content-Type': 'application/json' }); res.end('{"mock":"no handler"}'); return; }
    try {
      const out = await fn(entry);
      if (out.xml !== undefined) { res.writeHead(out.status ?? 200, { 'Content-Type': 'application/xml' }); res.end(out.xml); return; }
      if (out.text !== undefined) { res.writeHead(out.status ?? 200, { 'Content-Type': 'text/plain' }); res.end(out.text); return; }
      res.writeHead(out.status ?? 200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(out.json ?? {}));
    } catch (error) {
      res.writeHead(599, { 'Content-Type': 'text/plain' });
      res.end(`mock failure: ${error.message}`);
    }
  });
});
await new Promise((resolve) => mock.listen(0, '127.0.0.1', resolve));
const MOCK = `http://127.0.0.1:${mock.address().port}`;

// ── 2. The https document host (self-signed, this run only) ─────────────────

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'indusind-test-'));
const STORE_DIR = path.join(TMP, 'store');
const PDF_BYTES = Buffer.from('%PDF-1.4\n% IndusInd test schedule\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n', 'latin1');
let docServer = null;
let DOC_ORIGIN = null;
let docHits = 0;
try {
  execFileSync('openssl', [
    'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
    '-keyout', path.join(TMP, 'key.pem'), '-out', path.join(TMP, 'cert.pem'),
    '-subj', '/CN=localhost', '-addext', 'subjectAltName=DNS:localhost',
  ], { stdio: 'ignore' });
  const cert = fs.readFileSync(path.join(TMP, 'cert.pem'));
  docServer = https.createServer({ key: fs.readFileSync(path.join(TMP, 'key.pem')), cert }, (req, res) => {
    docHits += 1;
    if (req.url.startsWith('/api/service/DownloadSchedule')) {
      res.writeHead(200, { 'Content-Type': 'application/pdf' });
      res.end(PDF_BYTES);
    } else if (req.url.startsWith('/not-a-pdf')) {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end('<html>login</html>');
    } else {
      res.writeHead(404);
      res.end();
    }
  });
  await new Promise((resolve) => docServer.listen(0, '127.0.0.1', resolve));
  DOC_ORIGIN = `https://localhost:${docServer.address().port}`;
  // Trust this run's certificate only, for the default agent axios uses.
  https.globalAgent.options.ca = [cert];
} catch {
  docServer = null;
}

// The pincode master the operator would supply (our CSV layout).
const PINCODE_FILE = path.join(TMP, 'pincodes.csv');
fs.writeFileSync(PINCODE_FILE, [
  'pincode,stateId,stateName,districtId,districtName,cityId,cityName',
  '370001,12,Gujarat,140,Kachchh,96498,Bhuj',
  '400013,21,Maharashtra,321,Mumbai,238881,Mumbai',
  '400013,21,Maharashtra,321,Mumbai,238882,"Lower Parel, Mumbai"',
  'bad,row,,x,,y,',
].join('\n'));

// ── 3. Environment, pinned before config is read ────────────────────────────

const SECRETS = {
  userId: 'IND-USER-7731',
  sourceSystemId: 'IND-SRC-5529',
  authToken: 'test-indusind-authtoken-6f1d0c2b9a8e',
  secureAuthToken: 'test-indusind-secure-token-77a1',
  subscriptionKey: 'test-apim-subscription-key-c0ffee42',
};
const PERSON = { pan: 'ABCDE1234F', mobile: '9876543210', email: 'asha.rao@example.com', ckyc: '30062993040501' };
const FRONT = 'https://uat-site.tommyandfurry.com/insurance/get-quote/health/indusind-return';
const FRONT_KYC = 'https://uat-site.tommyandfurry.com/insurance/get-quote/health/indusind-kyc-return';

Object.assign(process.env, {
  NODE_ENV: 'test',
  INDUSIND_ENVIRONMENT: 'uat',
  INDUSIND_BASE_URL: MOCK,
  INDUSIND_USER_ID: SECRETS.userId,
  INDUSIND_SOURCE_SYSTEM_ID: SECRETS.sourceSystemId,
  INDUSIND_AUTH_TOKEN: SECRETS.authToken,
  INDUSIND_SECURE_AUTH_TOKEN: SECRETS.secureAuthToken,
  INDUSIND_SUBSCRIPTION_KEY: SECRETS.subscriptionKey,
  INDUSIND_PAYMENT_RETURN_URL: 'https://api.example.test/health/indusind/payment/return',
  INDUSIND_KYC_RETURN_URL: 'https://api.example.test/health/indusind/kyc/return',
  INDUSIND_FRONTEND_RETURN_URL: FRONT,
  INDUSIND_FRONTEND_KYC_RETURN_URL: FRONT_KYC,
  INDUSIND_FRONTEND_RETURN_ORIGINS: 'https://uat-site.tommyandfurry.com',
  INDUSIND_PINCODE_MASTER_FILE: PINCODE_FILE,
  INDUSIND_DOCUMENT_HOSTS: 'localhost',
  INDUSIND_STORE_DIR: STORE_DIR,
  INDUSIND_MAX_RETRIES: '2',
  INDUSIND_RETRY_BASE_DELAY_MS: '1',
  INDUSIND_API_TIMEOUT_MS: '3000',
  INDUSIND_RECHECK_MIN_SECONDS: '0',
  INDUSIND_DEBUG: '0',
  NIVABUPA_ALIAS_PREFIX: '/health',
  CORS_ORIGINS: '*',
  API_LOG_ENABLED: 'false',
  MY_POLICIES_INTAKE_URL: '',
  HEALTH_DATA_ENC_KEYS: '',
  HEALTH_DATA_HASH_KEY: '',
  // A closed port: audit writes fail fast and are swallowed, and nothing can
  // reach a developer's real MySQL.
  NIVABUPA_DB_HOST: '127.0.0.1',
  NIVABUPA_DB_PORT: '1',
  NIVABUPA_DB_CONNECT_TIMEOUT_MS: '500',
});

// ── 4. Capture everything logged ────────────────────────────────────────────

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

// ── 5. The application ──────────────────────────────────────────────────────

const { default: config } = await import('../src/config/env.js');
// SAFETY: refuse to run unless config really is this suite's (see test-galaxy.js, 30 Nov 2026).
if (config.indusind.baseUrl !== MOCK || path.resolve(config.indusind.storeDir) !== path.resolve(STORE_DIR) || config.db.port !== 1) {
  original.error('REFUSED: src/config/env.js was loaded before this suite set its test environment. Nothing was run.');
  process.exit(2);
}

const { createApp } = await import('../src/app.js');
const { readCall } = await import('../src/services/policyAdapters.js');
const { identifyCall, readRejection } = await import('../src/helpers/apiLogServices.helper.js');
const { parseOutput } = await import('../src/helpers/indusind.helper.js');
const { default: db } = await import('../src/db/index.js');

const app = createApp();
const server = app.listen(0, '127.0.0.1');
await new Promise((resolve) => server.once('listening', resolve));
const APP = `http://127.0.0.1:${server.address().port}`;

async function call(method, urlPath, body, { form = false, headers = {}, redirect = 'manual' } = {}) {
  const init = { method, redirect, headers: { ...headers } };
  if (body !== undefined) {
    init.headers['Content-Type'] = form ? 'application/x-www-form-urlencoded' : 'application/json';
    init.body = form ? new URLSearchParams(body).toString() : JSON.stringify(body);
  }
  const res = await fetch(`${APP}${urlPath}`, init);
  const buf = Buffer.from(await res.arrayBuffer());
  const text = buf.toString('utf8');
  let json = null;
  try { json = JSON.parse(text); } catch { json = null; }
  return { status: res.status, headers: res.headers, text, json, buf };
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
const clone = (v) => JSON.parse(JSON.stringify(v));
const responses = []; // every JSON the app answered, checked for credentials at the end
const keep = (r) => { responses.push(r.text); return r; };

// ── 7. Fixtures (the kit's field names; synthetic people) ───────────────────

const PATHS = {
  infCoverage: '/smartzone-health1/api/Services/CoverBenefitsForHealth',
  infPremium: '/smartzone-health1/API/HealthInfinityAPIService/PremiumCalulationForHealthInfinity',
  infProposal: '/smartzone-health1/api/HealthInfinityAPIService/ProposalCreationForHealth',
  gainPremium: '/smartzone-health1/api/Services/PremiumCalulationForHealth',
  gainProposal: '/smartzone-health1/api/Services/ProposalCreationForHealth',
  ckyc: '/Verify_CKYC_Details',
  status: '/common/API/Service/ProposalStatusForEndorsement',
  schedule: '/common/api/service/DownloadScheduleLink',
};

const DATES = { PolicyStartDate: '10/12/2026', PolicyEndDate: '09/12/2027' };
const INF_BODY = {
  // A caller's own credentials must never reach IndusInd.
  UserID: 'CALLER-FAKE', SourceSystemID: 'CALLER-FAKE', AuthToken: 'CALLER-FAKE',
  IsQuickquote: 'false',
  Policy: { Tenure: '1', ...DATES, BusinessType: '1', ExternalSystemID: '0', Branch_Code: '9202' },
  ClientDetails: {
    ClientTypeID: '0', DOB: '11/10/1988', Gender: '1', FirstName: 'Asha', ForeName: 'Asha', LastName: 'Rao',
    MobileNo: PERSON.mobile, Email: PERSON.email, Salutation: 'Mrs.', MaritalStatusID: '1951', PanNo: PERSON.pan,
    ClientAddress: { CommunicationAddress: { Address1: '12 Test Road', StateID: '12', DistrictID: '140', CityID: '96498', Pincode: '370001' } },
  },
  InsuredDetailsList: [{
    RelationshipWithProposerID: '345', FirstName: 'Asha', LastName: 'Rao', Gender: '1', DOB: '11/10/1988',
    MaritalStatusID: '1951', OccupationID: '6', Height: '160', Weight: '58', IsAnyPreExistingIllness: 'No',
    PreExistingDisease: { IsExistingIllness: 'false', DiseaseList: [] },
  }],
  RiskDetails: { PlanID: '84', SumInsured: '1000000', CoverTypeID: '1', MemberCount: '1' },
  NomineeDetails: { FirstName: 'Ravi', LastName: 'Rao', DOB: '02/02/1985', NomineeRelationshipID: '320' },
  lstFreeAddonsHI: [{ FreeAddonsIdHI: 3, FreeAddonsDescHI: 'More Global', IsFree: true }],
};

const GAIN_QQ = {
  IsQuickquote: 'true',
  Policy: { Tenure: '1', ...DATES, BusinessTypeID: '1', ExternalSystemID: '0' },
  ClientDetails: { ClientTypeID: '0', DOB: '11-10-1988', Gender: '1', ClientAddress: { CommunicationAddress: { Pincode: '400013' } } },
  InsuredDetailsList: [{ RelationshipWithProposerID: '345', DOB: '11-10-1988', Gender: '1', MaritalStatusID: '1951', PreExistingDisease: { IsExistingIllness: 'false' } }],
  RiskDetails: { PlanID: '101', SumInsured: '1000000', CoverTypeID: '1', MemberCount: '1', DOBofSeniorMost: '11/10/1988', MultipleSI: 'false', PlanwiseAddOn: 'false', AddOnPlansType: '0' },
};

const GAIN_PROPOSAL = (() => {
  const b = clone(INF_BODY);
  delete b.lstFreeAddonsHI;
  b.Policy = { Tenure: '1', ...DATES, BusinessTypeID: '1', ExternalSystemID: '0', Branch_Code: '9202' };
  b.RiskDetails = { ...GAIN_QQ.RiskDetails, PaymentBy: 'Others', Tenure: '1', Age: '38' };
  b.InsuredDetailsList[0].Age = '38';
  return b;
})();

// IndusInd's answer: the request echoed (credentials included, as the kit's
// samples show), with Premium, ErrorMessages and TraceID filled in.
const premiumBlock = (final) => ({
  SumInsured: '1000000', BasicPremium: '9000.0', NetPremium: String(final - 1800), FinalPremium: `${final}.0`,
  TotalAddonPremium: '0', Sec80DPremium: '', LstTaxComponentDetails: [{ TaxName: 'IGST', Rate: '18', Amount: '1800' }],
});
const echo = (entry, extra) => ({
  ...entry.json,
  ...extra,
  UserID: entry.json?.UserID, SourceSystemID: entry.json?.SourceSystemID, AuthToken: entry.json?.AuthToken,
});
const NO_ERRORS = { ErrMessages: '', ErrorCode: null, ErrorDetect: null, ReferalMessages: null, IsEligible: null };

const mockState = {
  premiumErrors: null, premiumStatus: 200, failStatusTimes: 0,
  proposalSeq: 0, proposalStatus: 200, proposalDelayMs: 0, referral: null,
  ckyc: 'verified', proposalStatusAnswer: () => null, scheduleLink: null,
};

on(PATHS.infCoverage, (e) => ({ json: echo(e, { lstFreeAddonsHI: e.json?.lstFreeAddonsHI, LstHealthCoverageBenefitsDetails: [{ CoverName: 'In-patient' }], ErrorMessages: NO_ERRORS }) }));
const premiumHandler = (final) => (e) => {
  if (mockState.failStatusTimes > 0) { mockState.failStatusTimes -= 1; return { status: 503, text: 'Service Unavailable' }; }
  if (mockState.premiumErrors) return { json: echo(e, { Premium: {}, ErrorMessages: { ...NO_ERRORS, ErrMessages: mockState.premiumErrors, ErrorCode: 'E101' }, TraceID: 'E2824TRACE-ERR' }) };
  return { json: echo(e, { Premium: premiumBlock(final), ErrorMessages: NO_ERRORS, TraceID: 'E2824TRACE1', RiskDetails: { ...e.json.RiskDetails, Zone: 'Zone A' } }) };
};
on(PATHS.infPremium, premiumHandler(11800));
on(PATHS.gainPremium, premiumHandler(9836));
const proposalHandler = (final) => async (e) => {
  if (mockState.proposalDelayMs) await new Promise((resolve) => setTimeout(resolve, mockState.proposalDelayMs));
  if (mockState.proposalStatus !== 200) return { status: mockState.proposalStatus, text: 'Bad Gateway' };
  mockState.proposalSeq += 1;
  const proposalNo = `R1812260${String(mockState.proposalSeq).padStart(4, '0')}`;
  return {
    json: echo(e, {
      Policy: { ...e.json.Policy, ProposalNo: proposalNo, QuoteNo: `9202226Q2824000${mockState.proposalSeq}`, status: '1' },
      Premium: premiumBlock(final),
      ErrorMessages: { ...NO_ERRORS, ReferalMessages: mockState.referral },
      TraceID: `E2824PROP${mockState.proposalSeq}`,
    }),
  };
};
on(PATHS.infProposal, proposalHandler(11800));
on(PATHS.gainProposal, proposalHandler(9836));

on(PATHS.ckyc, (e) => {
  if (mockState.ckyc === 'verified') {
    return {
      json: {
        success: true, message: '', Endpoint_2_URL: '', PAN_Verified: 'true', KYC_Verified: 'true',
        kyc_data: { CKYC: { success: true, result: { PERSONAL_DETAILS: {
          PREFIX: 'MRS', FNAME: 'ASHA', LNAME: 'RAO', FULLNAME: 'MRS ASHA RAO', GENDER: 'F', DOB: '11-10-1988',
          MOB_NUM: PERSON.mobile, EMAIL: PERSON.email, CKYC_NO: PERSON.ckyc,
          PERM_LINE1: '12 Test Road', PERM_CITY: 'Bhuj', PERM_DIST: 'Kachchh', PERM_STATE: 'Gujarat', PERM_PIN: '370001',
        } } } },
        ' Unique_Id': e.json?.UNIQUEID,
      },
    };
  }
  return {
    json: {
      success: true, message: 'KYC not found', Unique_Id: 'b4f89851-8588-48b0-8be7-44c4d05e5129',
      Endpoint_2_URL: 'https://szuat.reliancegeneral.co.in:100/kyc/e2kyc?ID=7nc+IfCZo', PAN_Verified: 'false', KYC_Verified: 'false',
    },
  };
});

on(PATHS.status, () => {
  const a = mockState.proposalStatusAnswer() || {};
  return {
    json: {
      ProposalDetails: {
        ErrorMessages: '', status: '0', TraceID: '',
        Proposal: {
          InsuredName: 'Mrs. ASHA RAO', ProposalNo: a.proposalNo || '', PolicyNumber: a.policyNumber || '',
          ProposalStatus: a.proposalStatus || 'NEW', PolicyStageStatus: a.stage || 'NEW', SubReason: a.subReason || 'Pending', UWRemarks: '',
        },
      },
    },
  };
});

on(PATHS.schedule, (e) => {
  const policy = /<PolicyNumber>([^<]*)<\/PolicyNumber>/.exec(e.raw)?.[1] || '';
  const link = mockState.scheduleLink ?? (DOC_ORIGIN ? `${DOC_ORIGIN}/api/service/DownloadSchedule?id=abc|${SECRETS.secureAuthToken}` : 'https://localhost:1/api/service/DownloadSchedule?id=x');
  return {
    xml: `<?xml version="1.0" encoding="utf-8"?><GenerateScheduleResponse><PolicyNumber>${policy}</PolicyNumber>`
      + `<SourceSystemID>${SECRETS.sourceSystemId}</SourceSystemID><SecureAuthToken>${SECRETS.secureAuthToken}</SecureAuthToken>`
      + `<DownloadLink>${link.replace(/&/g, '&amp;')}</DownloadLink><ContainsValidationErrors>false</ContainsValidationErrors></GenerateScheduleResponse>`,
  };
});

// ═════════════════════════════════════════════════════════════════════════════
heading('A. Configuration and reference data');

await test('GET /indusind/config/test → 200, names only', async () => {
  const r = keep(await call('GET', '/indusind/config/test'));
  eq(r.status, 200, `status ${r.text}`);
  eq([r.json.configured, r.json.missing, r.json.environment], [true, [], 'uat'], 'configured');
  eq(r.json.pincodeMaster.pincodes, 2, 'pincode master loaded');
  for (const v of Object.values(SECRETS)) assert(!r.text.includes(v), 'a credential value was printed');
});

await test('unconfigured → every IndusInd call answers 503 naming the variable', async () => {
  const saved = config.indusind.authToken;
  config.indusind.authToken = null;
  try {
    const n = received.length;
    const r = await call('POST', '/indusind/health-gain/premium', GAIN_QQ);
    eq([r.status, r.json.error.code], [503, 'CONFIG_ERROR'], 'status/code');
    assert(r.json.error.details.missing.includes('INDUSIND_AUTH_TOKEN'), 'names INDUSIND_AUTH_TOKEN');
    eq(sentSince(n).length, 0, 'nothing sent');
    eq((await call('GET', '/indusind/config/test')).status, 503, 'config/test 503');
  } finally {
    config.indusind.authToken = saved;
  }
});

await test('GET /indusind/masters → the kit masters', async () => {
  const r = await call('GET', '/indusind/masters');
  eq(r.status, 200, 'status');
  eq([r.json.data.occupations.infinity.length, r.json.data.states.length], [154, 40], 'occupations / states');
  eq(r.json.data.products.INFINITY.productCode, '2824', 'Infinity code');
  eq(Object.keys(r.json.data.products.GAIN.plans), ['100', '101', '102'], 'Gain plans');
  eq(r.json.data.floaterRelationships, [345, 320, 321, 322], 'Infinity floater relations');
});

await test('GET /indusind/pincode/:pin → IDs, every city; 404 unknown; 400 malformed', async () => {
  const r = await call('GET', '/indusind/pincode/400013');
  eq(r.status, 200, 'status');
  eq(r.json.data.matches.map((m) => [m.stateId, m.districtId, m.cityId]), [[21, 321, 238881], [21, 321, 238882]], 'rows');
  eq(r.json.data.matches[1].cityName, 'Lower Parel, Mumbai', 'quoted CSV field');
  eq((await call('GET', '/indusind/pincode/110001')).status, 404, 'unknown');
  eq((await call('GET', '/indusind/pincode/11A001')).status, 400, 'malformed');
});

await test('no pincode master → 503 naming INDUSIND_PINCODE_MASTER_FILE', async () => {
  const saved = config.indusind.pincodeMasterFile;
  config.indusind.pincodeMasterFile = null;
  try {
    const r = await call('GET', '/indusind/pincode/400013');
    eq([r.status, r.json.error.details.missing], [503, ['INDUSIND_PINCODE_MASTER_FILE']], 'status/missing');
  } finally {
    config.indusind.pincodeMasterFile = saved;
  }
});

await test('INDUSIND_PINCODE_MASTER_FILE unset → the kit PIN codes in UAT, nothing in production', async () => {
  // Config is read once per process: a child reads it with each environment.
  const read = (environment) => JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', [
    "const { default: c } = await import('./src/config/env.js');",
    'console.log(JSON.stringify({ file: c.indusind.pincodeMasterFile, kit: c.indusind.pincodeMasterIsUatKit }));',
  ].join('\n')], {
    cwd: path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..'),
    env: { ...process.env, INDUSIND_ENVIRONMENT: environment, INDUSIND_PINCODE_MASTER_FILE: '' },
    encoding: 'utf8',
  }).trim().split('\n').pop());
  const uat = read('uat');
  eq(uat.kit, true, 'UAT uses the kit list');
  assert(uat.file && fs.existsSync(uat.file) && uat.file.endsWith('pincode-master-uat-kit.csv'), `kit file ${uat.file}`);
  eq(read('production'), { file: null, kit: false }, 'production has no fallback');

  const saved = [config.indusind.pincodeMasterFile, config.indusind.pincodeMasterIsUatKit];
  config.indusind.pincodeMasterFile = uat.file;
  config.indusind.pincodeMasterIsUatKit = true;
  try {
    const ids = async (pin) => (await call('GET', `/indusind/pincode/${pin}`)).json.data.matches.map((m) => [m.stateId, m.districtId, m.cityId]);
    // The IDs of IndusInd's own samples (Infinity premium/proposal logs, Gain proposal logs).
    eq(await ids('400013'), [[21, 321, 238881]], 'Mumbai 400013');
    eq(await ids('560077'), [[17, 219, 540312]], 'Bengaluru 560077');
    eq(await ids('395004'), [[12, 150, 539878]], 'Surat 395004');
    eq((await call('GET', '/indusind/pincode/110001')).status, 404, 'a PIN outside the kit');
    const status = (await call('GET', '/indusind/config/test')).json.pincodeMaster;
    eq([status.source, status.pincodes, status.rows], ['uat-kit', 7, 7], 'config/test says uat-kit');
  } finally {
    [config.indusind.pincodeMasterFile, config.indusind.pincodeMasterIsUatKit] = saved;
  }
});

// ═════════════════════════════════════════════════════════════════════════════
heading('B. Quote: coverage and premium');

await test('Infinity premium: our credentials, APIM key header, product code; theirs stripped from the answer', async () => {
  const n = received.length;
  const r = keep(await call('POST', '/indusind/health-infinity/premium', INF_BODY));
  eq(r.status, 200, `status ${r.text.slice(0, 300)}`);
  eq([r.json.ok, r.json.provider, r.json.operation], [true, 'indusind', 'premium'], 'envelope');
  eq(r.json.data.premium.finalPremium, 11800, 'FinalPremium');
  eq(r.json.data.premium.taxAmount, 1800, 'tax');
  eq(r.json.data.traceId, 'E2824TRACE1', 'TraceID');
  const [sent] = sentSince(n);
  eq(sent.path, PATHS.infPremium, 'path');
  eq([sent.json.UserID, sent.json.SourceSystemID, sent.json.AuthToken], [SECRETS.userId, SECRETS.sourceSystemId, SECRETS.authToken], 'credentials are ours');
  eq(sent.headers['ocp-apim-subscription-key'], SECRETS.subscriptionKey, 'Ocp-Apim-Subscription-Key header');
  assert(!('subscription-key' in sent.headers), 'no CKYC-style key header on a premium call');
  eq(sent.json.Policy.ProductCode, '2824', 'ProductCode set by the route');
  for (const k of ['UserID', 'SourceSystemID', 'AuthToken']) assert(!(k in r.json.data.response), `${k} left in the answer`);
});

await test('Gain quick quote (dd-MM-yyyy DOBs, as the kit samples send) → 200', async () => {
  const n = received.length;
  const r = keep(await call('POST', '/indusind/health-gain/premium', GAIN_QQ));
  eq(r.status, 200, `status ${r.text.slice(0, 300)}`);
  eq([r.json.data.quickQuote, r.json.data.premium.finalPremium], [true, 9836], 'quick quote / premium');
  eq(sentSince(n)[0].json.Policy.ProductCode, '2888', 'ProductCode 2888');
});

await test('Infinity coverage → 200 with the benefits', async () => {
  const r = keep(await call('POST', '/indusind/health-infinity/coverage', INF_BODY));
  eq(r.status, 200, `status ${r.text.slice(0, 200)}`);
  eq(r.json.data.benefits, [{ CoverName: 'In-patient' }], 'benefits');
});

await test('Gain has no coverage route → 404', async () => {
  eq((await call('POST', '/indusind/health-gain/coverage', GAIN_QQ)).status, 404, 'status');
});

await test('validation before sending: a sum insured not in the plan → 400, nothing sent', async () => {
  const n = received.length;
  const body = clone(GAIN_QQ);
  body.RiskDetails.SumInsured = '700000';
  const r = await call('POST', '/indusind/health-gain/premium', body);
  eq([r.status, r.json.error.code], [400, 'VALIDATION_ERROR'], 'status/code');
  assert(/SumInsured must be one of 1000000, 1500000, 2000000 for plan 101/.test(r.json.error.message), r.json.error.message);
  eq(sentSince(n).length, 0, 'nothing sent');
});

await test('validation: an Infinity floater with a parent → 400', async () => {
  const body = clone(INF_BODY);
  body.RiskDetails.CoverTypeID = '0';
  body.RiskDetails.MemberCount = '2';
  body.InsuredDetailsList.push({ ...body.InsuredDetailsList[0], RelationshipWithProposerID: '319', DOB: '01/01/1960' });
  const r = await call('POST', '/indusind/health-infinity/premium', body);
  eq(r.status, 400, 'status');
  assert(r.json.error.details.problems.some((p) => /cannot be on a Health Infinity floater/.test(p)), r.text);
});

await test('IndusInd refusal (ErrMessages) → 422 INDUSIND_REJECTED with their message', async () => {
  mockState.premiumErrors = 'Age of the insured is not within the eligible range';
  try {
    const r = keep(await call('POST', '/indusind/health-gain/premium', GAIN_QQ));
    eq([r.status, r.json.error.code], [422, 'INDUSIND_REJECTED'], 'status/code');
    assert(r.json.error.message.includes('Age of the insured'), r.json.error.message);
    eq(r.json.error.details.errorCode, 'E101', 'ErrorCode');
  } finally {
    mockState.premiumErrors = null;
  }
});

await test('503 from the gateway is retried (INDUSIND_MAX_RETRIES), then succeeds', async () => {
  mockState.failStatusTimes = 2;
  const n = received.length;
  const r = await call('POST', '/indusind/health-gain/premium', GAIN_QQ);
  eq(r.status, 200, 'status');
  eq(sentSince(n).length, 3, 'three attempts');
});

await test('503 three times → 502 UPSTREAM_ERROR', async () => {
  mockState.failStatusTimes = 3;
  const r = await call('POST', '/indusind/health-gain/premium', GAIN_QQ);
  eq([r.status, r.json.error.code], [502, 'UPSTREAM_ERROR'], 'status/code');
  mockState.failStatusTimes = 0;
});

// ═════════════════════════════════════════════════════════════════════════════
heading('C. Proposal');

let infProposalNo = null;
await test('Infinity proposal → ProposalNo, FinalPremium; kept for payment', async () => {
  const r = keep(await call('POST', '/indusind/health-infinity/proposal', INF_BODY));
  eq(r.status, 200, `status ${r.text.slice(0, 300)}`);
  infProposalNo = r.json.data.proposalNo;
  assert(/^R\d{11}$/.test(infProposalNo), `ProposalNo ${infProposalNo}`);
  eq([r.json.data.premium.finalPremium, r.json.data.referral], [11800, null], 'premium / referral');
  assert(r.json.data.quoteNo, 'QuoteNo from Policy.QuoteNo');
  const kept = JSON.parse(fs.readFileSync(path.join(STORE_DIR, 'proposals', `${infProposalNo}.json`), 'utf8'));
  eq([kept.finalPremium, kept.product], [11800, 'INFINITY'], 'kept amount');
});

await test('a proposal without the nominee → 400 naming NomineeDetails, nothing sent', async () => {
  const n = received.length;
  const body = clone(INF_BODY);
  delete body.NomineeDetails;
  const r = await call('POST', '/indusind/health-infinity/proposal', body);
  eq(r.status, 400, 'status');
  assert(r.json.error.details.missing.includes('NomineeDetails.FirstName'), r.text);
  eq(sentSince(n).length, 0, 'nothing sent');
});

await test('a proposal waits INDUSIND_PROPOSAL_TIMEOUT_MS, not the other calls\' timeout; one attempt either way', async () => {
  const saved = [config.timeouts.indusind, config.timeouts.indusindProposal];
  eq(saved[1], 90000, 'default 90 s');
  config.timeouts.indusind = 100;
  config.timeouts.indusindProposal = 3000;
  mockState.proposalDelayMs = 400;
  try {
    const ok = await call('POST', '/indusind/health-infinity/proposal', INF_BODY);
    eq(ok.status, 200, `slower than INDUSIND_API_TIMEOUT_MS, inside INDUSIND_PROPOSAL_TIMEOUT_MS: ${ok.text.slice(0, 200)}`);
    config.timeouts.indusindProposal = 100;
    const n = received.length;
    const late = await call('POST', '/indusind/health-infinity/proposal', INF_BODY);
    eq([late.status, late.json.error.code], [504, 'TIMEOUT_ERROR'], 'past INDUSIND_PROPOSAL_TIMEOUT_MS');
    eq(sentSince(n).length, 1, 'not retried');
  } finally {
    [config.timeouts.indusind, config.timeouts.indusindProposal] = saved;
    mockState.proposalDelayMs = 0;
    await new Promise((resolve) => setTimeout(resolve, 450)); // the late answer lands before the next test
  }
});

await test('a proposal is never retried: one 502 → one attempt', async () => {
  mockState.proposalStatus = 502;
  const n = received.length;
  try {
    const r = await call('POST', '/indusind/health-gain/proposal', GAIN_PROPOSAL);
    eq(r.status, 502, 'status');
    eq(sentSince(n).length, 1, 'attempts');
  } finally {
    mockState.proposalStatus = 200;
  }
});

let gainProposalNo = null;
await test('Gain NSTP proposal (ReferalMessages) → success, with the referral for the buyer', async () => {
  mockState.referral = 'Please note that your application is in the process of medical evaluation.\r\nProposal is reffered to approver\r\n';
  try {
    const r = keep(await call('POST', '/indusind/health-gain/proposal', GAIN_PROPOSAL));
    eq(r.status, 200, `status ${r.text.slice(0, 300)}`);
    gainProposalNo = r.json.data.proposalNo;
    eq(r.json.data.referral, ['Please note that your application is in the process of medical evaluation.', 'Proposal is reffered to approver'], 'referral lines');
    eq(r.json.data.premium.finalPremium, 9836, 'premium');
  } finally {
    mockState.referral = null;
  }
});

// ═════════════════════════════════════════════════════════════════════════════
heading('D. KYC');

const CKYC_BODY = { PAN: PERSON.pan.toLowerCase(), DOB: '11-10-1988', GENDER: 'f', PINCODE: '370001', FULLNAME: 'Asha Rao', ReturnURL: 'https://evil.example/steal', UNIQUEID: 'CALLER-CHOSEN' };
let kycToken = null;
await test('CKYC verified → kycToken; our UNIQUEID and ReturnURL, never the caller\'s', async () => {
  mockState.ckyc = 'verified';
  const n = received.length;
  const r = keep(await call('POST', '/indusind/ckyc', { ...CKYC_BODY, frontendReturnUrl: FRONT_KYC }));
  eq(r.status, 200, `status ${r.text.slice(0, 300)}`);
  eq([r.json.data.verified, r.json.data.panVerified, r.json.data.ckycNumber], [true, true, PERSON.ckyc], 'verdict');
  kycToken = r.json.data.kycToken;
  assert(/^TF[A-Z0-9]+\.[\w-]{20,}$/.test(kycToken), `token ${kycToken}`);
  const [sent] = sentSince(n);
  eq([sent.json.ReturnURL, sent.json.PAN, sent.json.GENDER], [config.indusind.kycReturnUrl, PERSON.pan, 'F'], 'request');
  eq(sent.json.UNIQUEID, kycToken.split('.')[0], 'UNIQUEID is ours');
  eq(sent.headers['subscription-key'], SECRETS.subscriptionKey, 'Subscription-Key header (CKYC only)');
  assert(!('ocp-apim-subscription-key' in sent.headers), 'CKYC is sent only its own key header');
  assert(!('UserID' in sent.json) && !('AuthToken' in sent.json), 'CKYC body carries only its documented fields');
});

await test('CKYC with no identity number → 400, nothing sent', async () => {
  const n = received.length;
  const r = await call('POST', '/indusind/ckyc', { DOB: '11-10-1988', PINCODE: '370001' });
  eq([r.status, r.json.error.code], [400, 'VALIDATION_ERROR'], 'status/code');
  eq(sentSince(n).length, 0, 'nothing sent');
});

let docKycToken = null;
await test('CKYC not verified → document-upload URL; its return (form POST) → 303 with nothing in the URL', async () => {
  mockState.ckyc = 'not-found';
  const r = keep(await call('POST', '/indusind/ckyc', { PAN: PERSON.pan, DOB: '11-10-1988' }));
  eq(r.status, 200, 'status');
  eq(r.json.data.verified, false, 'not verified');
  assert(r.json.data.documentUploadUrl.startsWith('https://szuat.reliancegeneral.co.in'), 'Endpoint_2_URL');
  docKycToken = r.json.data.kycToken;
  const uniqueid = docKycToken.split('.')[0];

  const pending = await call('GET', `/indusind/kyc/result/${docKycToken}`);
  eq(pending.json.data.status, 'DOCUMENTS_NEEDED', 'before the return');

  const back = await call('POST', '/health/indusind/kyc/return', {
    uniqueid, kyc_process: 'Completed', kyc_verified: 'true', ckyc_no: '', ckyc_number: '', id_type: 'PAN', id_num: PERSON.pan,
    registered_name: 'ASHA RAO', dob: '11-10-1988', gender: 'F', mobile: PERSON.mobile, email: PERSON.email,
    corr_address_line1: '12 Test Road', corr_address_pincode: '370001',
  }, { form: true });
  eq(back.status, 303, 'redirect');
  eq(back.headers.get('location'), FRONT_KYC, 'the frontend KYC page, no identifiers');

  const done = await call('GET', `/indusind/kyc/result/${docKycToken}`);
  eq([done.json.data.status, done.json.data.method, done.json.data.verified, done.json.data.hasCkycNumber], ['VERIFIED', 'DOCUMENT_UPLOAD', true, false], 'after');
  mockState.ckyc = 'verified';
});

await test('a KYC return for a UNIQUEID we never issued → the default page, recorded nowhere', async () => {
  const r = await call('POST', '/indusind/kyc/return', { uniqueid: 'TFNOTOURS', kyc_verified: 'true' }, { form: true });
  eq([r.status, r.headers.get('location')], [303, FRONT_KYC], 'redirect');
});

/** A fresh not-verified CKYC attempt: its kycToken and our UNIQUEID. */
async function documentUploadAttempt() {
  mockState.ckyc = 'not-found';
  const r = await call('POST', '/indusind/ckyc', { PAN: PERSON.pan, DOB: '11-10-1988' });
  mockState.ckyc = 'verified';
  const token = r.json.data.kycToken;
  return { token, uniqueid: token.split('.')[0] };
}

await test('KYC return as JSON with upper/mixed-case field names → recorded; logged with its shape, never its values', async () => {
  const { token, uniqueid } = await documentUploadAttempt();
  const n = logged.length;
  const back = await call('POST', '/health/indusind/kyc/return', {
    UniqueId: uniqueid, KYC_PROCESS: 'complete', Kyc_Verified: 'True', ID_TYPE: 'PAN', Mobile: PERSON.mobile, Email: PERSON.email,
  });
  eq([back.status, back.headers.get('location')], [303, FRONT_KYC], 'redirect');
  const done = await call('GET', `/indusind/kyc/result/${token}`);
  eq([done.json.data.status, done.json.data.method], ['VERIFIED', 'DOCUMENT_UPLOAD'], 'recorded');
  const lines = logged.slice(n).join('\n');
  assert(lines.includes('kyc return: POST application/json, '), `method and content type logged:\n${lines}`);
  assert(lines.includes('fields [UniqueId, KYC_PROCESS, Kyc_Verified, ID_TYPE, Mobile, Email]'), `field names logged:\n${lines}`);
  assert(lines.includes(`UNIQUEID ${uniqueid} recorded as VERIFIED`), `outcome logged:\n${lines}`);
  assert(!lines.includes(PERSON.mobile) && !lines.includes(PERSON.email), 'no field value logged');
});

await test('KYC return by GET with a query string → recorded as documents pending; logged as a GET', async () => {
  const { token, uniqueid } = await documentUploadAttempt();
  const n = logged.length;
  const back = await call('GET', `/health/indusind/kyc/return?uniqueid=${uniqueid}&kyc_process=pending&kyc_verified=false`);
  eq([back.status, back.headers.get('location')], [303, FRONT_KYC], 'redirect');
  eq((await call('GET', `/indusind/kyc/result/${token}`)).json.data.status, 'DOCUMENTS_PENDING', 'recorded');
  const lines = logged.slice(n).join('\n');
  assert(lines.includes('kyc return: GET (no content type), ? bytes, fields [uniqueid, kyc_process, kyc_verified]'), `logged:\n${lines}`);
});

await test('KYC return in a format no parser reads (text/plain) → the default page; its content type and size are logged', async () => {
  const n = logged.length;
  const body = 'uniqueid=TFNOTREADABLE00000';
  const res = await fetch(`${APP}/indusind/kyc/return`, { method: 'POST', redirect: 'manual', headers: { 'Content-Type': 'text/plain' }, body });
  eq([res.status, res.headers.get('location')], [303, FRONT_KYC], 'redirect');
  const lines = logged.slice(n).join('\n');
  assert(lines.includes(`kyc return: POST text/plain, ${body.length} bytes, fields [] → not matched to a KYC this server started (UNIQUEID none)`), `logged:\n${lines}`);
});

await test('the purchase-store log of a KYC return carries its real method and status, and only the verdict values', async () => {
  const { kycReturnLogEntry } = await import('../src/services/indusindPurchaseStore.service.js');
  const received = { contentType: 'text/plain', bodyBytes: 5, bodyRead: false, fieldNames: ['UniqueId', 'Mobile'] };
  const unknown = kycReturnLogEntry({ uniqueId: 'TFX', record: null, fields: { UniqueId: 'TFX', Mobile: PERSON.mobile }, received, httpMethod: 'GET', httpStatus: 200 });
  eq([unknown.httpMethod, unknown.httpStatus, unknown.direction, unknown.outcome, unknown.insurerStatus], ['GET', 200, 'INBOUND', 'FAILED', 'UNKNOWN_UNIQUEID'], 'unknown attempt');
  eq(unknown.request, { received, fields: { UniqueId: 'TFX', Mobile: '[given]' } }, 'kept: the shape and the verdict fields only');
  const ours = kycReturnLogEntry({ uniqueId: 'TFY', record: { status: 'VERIFIED' }, fields: {}, httpMethod: 'POST', httpStatus: 303 });
  eq([ours.httpMethod, ours.httpStatus, ours.outcome, ours.insurerStatus], ['POST', 303, 'SUCCESS', 'VERIFIED'], 'recorded attempt');
});

await test('boot check: a local CKYC ReturnURL is flagged; a public https one is not', async () => {
  const { loopbackReturnUrl } = await import('../src/config/validate.js');
  eq([
    'http://localhost:4000/indusind/kyc/return', 'http://127.0.0.1:4000/indusind/kyc/return', 'http://[::1]:4000/x',
    'https://healthinsurance.tommyandfurry.com/health/indusind/kyc/return', 'https://example.trycloudflare.com/health/indusind/kyc/return', 'not a url',
  ].map(loopbackReturnUrl), [true, true, true, false, false, false], 'flags');
});

await test('KYC result: a wrong secret or unknown token → 404', async () => {
  const [id] = kycToken.split('.');
  eq((await call('GET', `/indusind/kyc/result/${id}.wrongsecretwrongsecretwrong`)).status, 404, 'wrong secret');
  eq((await call('GET', '/indusind/kyc/result/nope')).status, 404, 'malformed');
});

// ═════════════════════════════════════════════════════════════════════════════
heading('E. Payment');

let payToken = null;
let paymentUrl = null;
await test('payment session → IndusInd\'s payment URL with the documented parameters; amount from the proposal', async () => {
  const r = keep(await call('POST', '/indusind/payment/session', {
    proposalNo: infProposalNo, kycToken, panNo: PERSON.pan, frontendReturnUrl: FRONT, amount: 1, ProposalAmount: 1,
  }));
  eq(r.status, 200, `status ${r.text.slice(0, 300)}`);
  paymentUrl = new URL(r.json.data.paymentUrl);
  payToken = r.json.data.token;
  eq(`${paymentUrl.origin}${paymentUrl.pathname}`, `${MOCK}/common/PaymentIntegration/PaymentIntegration`, 'page');
  const q = Object.fromEntries(paymentUrl.searchParams);
  eq(q, {
    ProposalNo: infProposalNo, userID: SECRETS.userId, ProposalAmount: '11800', PaymentType: '1',
    Responseurl: config.indusind.paymentReturnUrl, CKYC: PERSON.ckyc, IsDocumentUpload: 'false', PanNo: PERSON.pan,
    IsForm60: 'false', 'subscription-key': SECRETS.subscriptionKey,
  }, 'parameters');
  eq(r.json.data.method, 'GET', 'method');
});

await test('document-upload KYC → CKYC carries our UNIQUEID, IsDocumentUpload true; no PAN → IsForm60 true', async () => {
  const r = await call('POST', '/indusind/payment/session', { proposalNo: gainProposalNo, kycToken: docKycToken });
  eq(r.status, 200, `status ${r.text.slice(0, 300)}`);
  const q = new URL(r.json.data.paymentUrl).searchParams;
  eq([q.get('CKYC'), q.get('IsDocumentUpload'), q.get('PanNo'), q.get('IsForm60'), q.get('ProposalAmount')],
    [docKycToken.split('.')[0], 'true', '', 'true', '9836'], 'parameters');
});

await test('payment session refusals: no KYC 400, unverified KYC 409, unknown proposal 404, other PAN 400, foreign return page 400', async () => {
  eq((await call('POST', '/indusind/payment/session', { proposalNo: infProposalNo })).status, 400, 'no kycToken');
  mockState.ckyc = 'not-found';
  const unverified = (await call('POST', '/indusind/ckyc', { PAN: PERSON.pan })).json.data.kycToken;
  mockState.ckyc = 'verified';
  eq((await call('POST', '/indusind/payment/session', { proposalNo: infProposalNo, kycToken: unverified })).status, 409, 'unverified');
  eq((await call('POST', '/indusind/payment/session', { proposalNo: 'R99999999999', kycToken })).status, 404, 'unknown proposal');
  eq((await call('POST', '/indusind/payment/session', { proposalNo: infProposalNo, kycToken, panNo: 'ZZZZZ9999Z' })).status, 400, 'other PAN');
  eq((await call('POST', '/indusind/payment/session', { proposalNo: infProposalNo, kycToken, frontendReturnUrl: 'https://evil.example/indusind-return' })).status, 400, 'foreign page');
});

await test('payment return (success Output) → 303 to the session\'s page, nothing in the URL', async () => {
  const output = `1||TXN778899|optional|PayU|${infProposalNo}|SUCCESS|`;
  const r = await call('GET', `/health/indusind/payment/return?Output=${encodeURIComponent(output)}`);
  eq([r.status, r.headers.get('location')], [303, FRONT], 'redirect');
});

await test('payment result while IndusInd show no policy → "confirming", unverified', async () => {
  mockState.proposalStatusAnswer = () => ({ proposalNo: infProposalNo, proposalStatus: 'NEW', stage: 'NEW', subReason: 'Pending' });
  const n = received.length;
  const r = keep(await call('GET', `/indusind/payment/result/${payToken}`));
  eq(r.status, 200, `status ${r.text.slice(0, 300)}`);
  eq([r.json.data.status, r.json.data.verified, r.json.data.policyNumber], ['confirming', false, null], 'state');
  eq(r.json.data.reported.transactionNumber, 'TXN778899', 'what the page reported, labelled as such');
  const [sent] = sentSince(n);
  eq(sent.path, PATHS.status, 'ProposalStatus asked');
  assert(/^application\/xml/.test(sent.headers['content-type']), 'XML content type');
  assert(sent.raw.includes(`<ProposalNo>${infProposalNo}</ProposalNo>`), 'ProposalNo in XML');
  assert(sent.raw.includes(`<AuthToken>${SECRETS.authToken}</AuthToken>`) && sent.raw.includes(`<UserID>${SECRETS.userId}</UserID>`), 'credentials in XML');
  eq(sent.headers['ocp-apim-subscription-key'], SECRETS.subscriptionKey, 'ProposalStatus: Ocp-Apim-Subscription-Key header');
});

await test('document before issuance → 409', async () => {
  const r = await call('GET', `/indusind/payment/result/${payToken}/document`);
  eq([r.status, r.json.error.code], [409, 'NOT_ISSUED'], 'status/code');
});

const POLICY_NO = '920222628240398713';
await test('ProposalStatus with a PolicyNumber → "issued", verified', async () => {
  mockState.proposalStatusAnswer = () => ({ proposalNo: infProposalNo, policyNumber: POLICY_NO, proposalStatus: 'Policy Issued', stage: 'Issued', subReason: '' });
  const r = keep(await call('GET', `/indusind/payment/result/${payToken}?refresh=1`));
  eq([r.json.data.status, r.json.data.verified, r.json.data.policyNumber, r.json.data.documentAvailable], ['issued', true, POLICY_NO, true], 'state');
});

await test('an issued session is not asked about again', async () => {
  const n = received.length;
  await new Promise((resolve) => setTimeout(resolve, 150)); // the background schedule fetch
  const before = sentSince(n).filter((e) => e.path === PATHS.status).length;
  const r = await call('GET', `/indusind/payment/result/${payToken}?refresh=1`);
  eq(r.json.data.status, 'issued', 'still issued');
  eq(sentSince(n).filter((e) => e.path === PATHS.status).length, before, 'no new ProposalStatus call');
});

if (docServer) {
  await test('policy schedule: DownloadScheduleLink (XML, SecureAuthToken) → the PDF over https', async () => {
    const n = received.length;
    const hits = docHits;
    const r = await call('GET', `/indusind/payment/result/${payToken}/document`);
    eq(r.status, 200, `status ${r.text.slice(0, 200)}`);
    eq(r.headers.get('content-type'), 'application/pdf', 'type');
    assert(r.buf.subarray(0, 5).toString('latin1') === '%PDF-', 'a PDF');
    assert(/attachment; filename="IndusInd-920222628240398713.pdf"/.test(r.headers.get('content-disposition')), 'filename');
    const sent = sentSince(n).find((e) => e.path === PATHS.schedule);
    assert(sent, 'DownloadScheduleLink called');
    assert(sent.raw.includes(`<PolicyNumber>${POLICY_NO}</PolicyNumber>`) && sent.raw.includes(`<SecureAuthToken>${SECRETS.secureAuthToken}</SecureAuthToken>`), 'schedule XML');
    assert(docHits > hits, 'document host reached');
  });

  await test('a DownloadLink that is not a PDF → 502, nothing served', async () => {
    mockState.scheduleLink = `${DOC_ORIGIN}/not-a-pdf`;
    try {
      const r = await call('GET', `/indusind/payment/result/${payToken}/document`);
      eq([r.status, r.json.error.code], [502, 'PARSE_ERROR'], 'status/code');
    } finally {
      mockState.scheduleLink = null;
    }
  });
} else {
  out('  – schedule PDF over https: skipped (openssl not found)');
}

await test('a DownloadLink on a host outside INDUSIND_DOCUMENT_HOSTS, or plain http → refused, never fetched', async () => {
  for (const link of ['https://evil.example/doc.pdf', 'http://localhost:1/api/service/DownloadSchedule?id=x']) {
    mockState.scheduleLink = link;
    const r = await call('GET', `/indusind/payment/result/${payToken}/document`);
    eq([r.status, r.json.error.code], [502, 'UPSTREAM_ERROR'], `status/code for ${link}`);
  }
  mockState.scheduleLink = null;
  assert(!refused.includes('evil.example'), 'the refused host was never even dialled');
});

await test('failure Output, ProposalStatus without a policy → "failed"', async () => {
  const fresh = (await call('POST', '/indusind/payment/session', { proposalNo: infProposalNo, kycToken })).json.data.token;
  mockState.proposalStatusAnswer = () => ({ proposalNo: infProposalNo, proposalStatus: 'NEW', stage: 'NEW' });
  const back = await call('GET', `/indusind/payment/return?Output=${encodeURIComponent(`0||TXN1|x|PayU|${infProposalNo}|FAILED|`)}`);
  eq(back.status, 303, 'redirect');
  const r = await call('GET', `/indusind/payment/result/${fresh}`);
  eq([r.json.data.status, r.json.data.verified], ['failed', false], 'state');
});

await test('unreadable Output → the default page; a forged Output for an unknown ProposalNo → the default page', async () => {
  for (const q of ['', '?Output=garbage', `?Output=${encodeURIComponent('1|POL|T|o|g|R00000000001|S|')}`]) {
    const r = await call('GET', `/indusind/payment/return${q}`);
    eq([r.status, r.headers.get('location')], [303, FRONT], `redirect for "${q}"`);
  }
});

await test('without a default page the buyer sees a neutral page, never an error', async () => {
  const saved = config.indusind.frontendReturnUrl;
  config.indusind.frontendReturnUrl = null;
  try {
    const r = await call('GET', '/indusind/payment/return?Output=garbage');
    eq(r.status, 200, 'status');
    assert(/could not confirm the status of this payment/.test(r.text), r.text);
  } finally {
    config.indusind.frontendReturnUrl = saved;
  }
});

await test('payment result by an unknown or tampered token → 404', async () => {
  eq((await call('GET', '/indusind/payment/result/INSXXXX.abcdefghijklmnopqrstuvwxyz')).status, 404, 'unknown');
  const [id] = payToken.split('.');
  eq((await call('GET', `/indusind/payment/result/${id}.abcdefghijklmnopqrstuvwxyz`)).status, 404, 'wrong secret');
});

// ═════════════════════════════════════════════════════════════════════════════
heading('F. My Policies, API log naming, Output parsing');

await test('My Policies adapter: the buyer from the proposal, issued from ProposalStatus', () => {
  const buyer = readCall({ apiName: 'INDUSIND_PROPOSAL_BUYER', requestPayload: INF_BODY, responsePayload: { proposalNo: 'R1', product: 'INFINITY', premium: { finalPremium: 11800 } } });
  eq(buyer.adapter.key, 'indusind', 'adapter');
  eq([buyer.event.type, buyer.event.ref, buyer.event.buyer.mobile, buyer.event.buyer.premium, buyer.event.buyer.plan], ['buyer', 'R1', PERSON.mobile, 11800, 'IndusInd Health Infinity'], 'buyer');
  eq(buyer.event.buyer.insured, [{ name: 'Asha Rao', relation: 'Self', dob: '1988-10-11', gender: 'F' }], 'insured');
  eq([buyer.event.buyer.startDate, buyer.event.buyer.endDate], ['2026-12-10', '2027-12-09'], 'dates');
  const issued = readCall({ apiName: 'INDUSIND_POLICY_ISSUED', responsePayload: { proposalNo: 'R1', policyNumber: 'P9' } });
  eq([issued.event.type, issued.event.ref, issued.event.policyNumber], ['issued', 'R1', 'P9'], 'issued');
  eq(readCall({ apiName: 'INDUSIND_PROPOSAL', requestPayload: INF_BODY, responsePayload: {} }), null, 'the masked audit name means nothing');
});

await test('API call log names every IndusInd endpoint and reads its rejections', () => {
  eq(identifyCall({ url: `${MOCK}${PATHS.infPremium}` }).api, 'infinity.premium', 'Infinity premium');
  eq(identifyCall({ url: `${MOCK}${PATHS.gainProposal}` }).api, 'gain.proposal', 'Gain proposal');
  eq(identifyCall({ url: `${MOCK}${PATHS.infCoverage}?productcode=2824&planId=84` }).api, 'infinity.coverage', 'coverage');
  eq(identifyCall({ url: `${MOCK}${PATHS.status}` }).serviceName, 'IndusInd General', 'service name');
  eq(readRejection({ service: 'indusind-general', api: 'gain.premium', body: JSON.stringify({ ErrorMessages: { ErrMessages: 'Bad age', ErrorCode: 'E1' } }) })?.message, 'Bad age', 'rejection');
  eq(readRejection({ service: 'indusind-general', api: 'gain.proposal', body: JSON.stringify({ ErrorMessages: { ErrMessages: '', ReferalMessages: 'NSTP' } }) }), null, 'NSTP is not a rejection');
});

await test('Output parsing: 7 documented fields, status 1/0, a safe ProposalNo', () => {
  eq(parseOutput('1|P1|T1|o|g|R123|SUCCESS|')?.success, true, 'success');
  eq(parseOutput('0|||||R123||')?.success, false, 'failure');
  eq(parseOutput('2|P|T|o|g|R1|S|'), null, 'unknown status');
  eq(parseOutput('1|P|T|o|g|R1 OR 1=1|S|'), null, 'unsafe ProposalNo');
  eq(parseOutput('1|P|T'), null, 'too short');
});

// ═════════════════════════════════════════════════════════════════════════════
heading('G. Nothing leaks; the other insurers are untouched');

await test('the /health alias serves the IndusInd routes', async () => {
  eq((await call('GET', '/health/indusind/config/test')).status, 200, 'alias');
});

await test('an unknown /indusind path → 404 envelope', async () => {
  const r = await call('POST', '/indusind/nothing-here', {});
  eq(r.status, 404, 'status');
});

await test('the other insurers\' routers are still mounted', async () => {
  for (const p of ['/chola-ms/config/test', '/icici-lombard/config/test', '/future-generali/config/test', '/iffcotokio/config/test', '/galaxy-health/config/test']) {
    const r = await call('GET', p);
    assert(r.status !== 404, `${p} answered 404`);
  }
  eq((await call('GET', '/healthz')).status, 200, '/healthz');
});

await test('no answer to the browser carried IndusInd credentials', () => {
  const all = responses.join('\n');
  for (const [name, value] of [['AuthToken', SECRETS.authToken], ['SourceSystemID', SECRETS.sourceSystemId], ['SecureAuthToken', SECRETS.secureAuthToken]]) {
    assert(!all.includes(value), `${name} reached the browser`);
  }
  // userID and the subscription key are on the payment URL by IndusInd's design
  // (payment_API_Online.docx), and only there.
  const withoutPaymentUrls = all.replace(/"paymentUrl":"[^"]*"/g, '');
  assert(!withoutPaymentUrls.includes(SECRETS.subscriptionKey), 'the subscription key outside the payment URL');
  assert(!withoutPaymentUrls.includes(SECRETS.userId), 'userID outside the payment URL');
  return `${responses.length} answers checked`;
});

await test('nothing logged carries a credential, a PAN, a mobile, an e-mail or a CKYC number', () => {
  const all = logged.join('\n');
  for (const [name, value] of [...Object.entries(SECRETS), ['PAN', PERSON.pan], ['mobile', PERSON.mobile], ['e-mail', PERSON.email], ['CKYC', PERSON.ckyc]]) {
    assert(!all.includes(value), `${name} appeared in the log`);
  }
  return `${logged.length} log lines checked`;
});

await test('session files keep token hashes only, and no credential', () => {
  const files = ['kyc', 'payments', 'proposals'].flatMap((k) => {
    const dir = path.join(STORE_DIR, k);
    return fs.existsSync(dir) ? fs.readdirSync(dir).map((f) => fs.readFileSync(path.join(dir, f), 'utf8')) : [];
  });
  assert(files.length > 5, `only ${files.length} session files`);
  const all = files.join('\n');
  for (const t of [kycToken, docKycToken, payToken]) assert(!all.includes(t.split('.')[1]), 'a token secret was stored');
  for (const [name, value] of Object.entries(SECRETS)) assert(!all.includes(value), `${name} stored in a session file`);
  // No health store keys in this run: the person's KYC details are not kept at all.
  assert(!all.includes('ASHA RAO') && !all.includes('12 Test Road'), 'KYC person details kept without encryption');
  return `${files.length} files`;
});

await test('the socket block refused nothing it should not have, and nothing left this machine', () => {
  const unexpected = refused.filter((h) => !['evil.example'].includes(h));
  eq(unexpected, [], 'connections refused');
});

// ── Done ────────────────────────────────────────────────────────────────────

server.close();
mock.close();
docServer?.close();
await db.closePool().catch(() => {});
fs.rmSync(TMP, { recursive: true, force: true });

const failed = results.filter((r) => !r.ok);
out(`\n${results.length - failed.length}/${results.length} passed`);
if (failed.length) {
  out('\nFailed:');
  for (const f of failed) out(`  ✗ [${f.section}] ${f.name}\n      ${f.error.split('\n').join('\n      ')}`);
}
process.exit(failed.length ? 1 : 0);
