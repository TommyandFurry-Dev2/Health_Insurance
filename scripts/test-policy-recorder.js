// Every health insurer → My Policies (services/policyRecorder.service.js). A local
// HTTP server stands in for insuranceapi; no database, no insurer.
//
//   npm run test:policy-recorder
import { after, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

const received = [];
let status = 200;
const server = http.createServer((req, res) => {
  let raw = '';
  req.on('data', (c) => { raw += c; });
  req.on('end', () => {
    received.push(JSON.parse(raw));
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ status: status === 200 ? 'ok' : 'error', action: 'inserted', message: 'no' }));
  });
});
await new Promise((r) => { server.listen(0, '127.0.0.1', r); });
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'policy-recorder-'));
after(() => { server.close(); fs.rmSync(dir, { recursive: true, force: true }); });

process.env.MY_POLICIES_INTAKE_URL = `http://127.0.0.1:${server.address().port}/api/internal/health-policies`;
process.env.HEALTH_POLICY_SECRET = 'test-secret';
process.env.MY_POLICIES_STORE_DIR = dir;
const pdfDir = fs.mkdtempSync(path.join(os.tmpdir(), 'policy-recorder-pdf-'));
after(() => fs.rmSync(pdfDir, { recursive: true, force: true }));
process.env.MY_POLICIES_PDF_STORE_DIR = pdfDir;
process.env.NIVABUPA_DB_HOST = '127.0.0.1';
process.env.NIVABUPA_DB_PORT = '1';

const { default: config } = await import('../src/config/env.js');
const { ADAPTERS, FG_ISSUED, GALAXY_ORDER, GALAXY_RESULT, readCall } = await import('../src/services/policyAdapters.js');
const { observe, retryPending } = await import('../src/services/policyRecorder.service.js');
const myPolicies = await import('../src/services/myPolicies.service.js');
const { parsePaymentResponse } = await import('../src/helpers/itgi.helper.js');
const { fold } = await import('./my-policies.js');
const app = await import('../src/index.js');
const journeyService = await import('../src/services/journey.service.js');

const logs = [];
for (const m of ['log', 'warn']) console[m] = (...a) => logs.push(a.join(' '));

const clear = () => { for (const f of fs.readdirSync(dir)) fs.rmSync(path.join(dir, f), { recursive: true, force: true }); };
beforeEach(() => { received.length = 0; status = 200; clear(); });

const ok = (apiName, requestPayload, responsePayload) => ({ apiName, status: 'SUCCESS', requestPayload, responsePayload });

const ITGI_PROPOSAL = ok('ITGI_PROPOSAL', {
  contractType: 'FHP',
  health: {
    sumInsured: 500000, premiumPayble: 12345, inceptionDate: '01/12/2026', expirationDate: '30/11/2027',
    policyProfile: { firstName: 'Priya', lastName: 'Sharma', mobile: '9876543210', emailId: 'p@example.com' },
    individualMembers: [
      { firstName: 'Priya', lastName: 'Sharma', relationship: 'Self', dateOfBirth: '06/08/1988', gender: 'F' },
      { firstName: 'Rahul', lastName: 'Sharma', relationship: 'Spouse', dateOfBirth: '14/01/1986', gender: 'M' },
    ],
  },
}, { orderNo: 'ORD1' });
const itgiReturn = (line) => ok('ITGI_PAYMENT_CALLBACK', {}, parsePaymentResponse({ ITGIResponse: line }));
const ITGI_PAID = itgiReturn('FHP|ORD1|TR1|H1234567|12345|SUCCESS');

const push = (stage) => ({ insurer: 'nivabupa', insurerName: 'Niva Bupa', reference: 'A1', mobile: '9876543210', stage });

test('every mounted insurer router has an adapter', () => {
  const mounted = Object.keys(app).filter((k) => /^create\w+Router$/.test(k) && k !== 'createNivabupaProbeRouter').sort();
  assert.deepEqual(ADAPTERS.map((a) => a.router).sort(), mounted);
});

test('IFFCO: proposal then payment return, the whole body', async () => {
  await observe(ITGI_PROPOSAL);
  assert.equal(received.length, 0);
  await observe(ITGI_PAID);
  assert.deepEqual(received, [{
    mobile: '9876543210', email: 'p@example.com', holder: 'Priya Sharma', premium: 12345,
    plan: 'Family Health Protector', cover: 500000, startDate: '2026-12-01', endDate: '2027-11-30',
    insurer: 'itgi', insurerName: 'IFFCO-Tokio', reference: 'ORD1', stage: 'issued', policyNumber: 'H1234567',
    members: ['You', 'Spouse'],
    insured: [
      { name: 'Priya Sharma', relation: 'Self', dob: '1988-08-06', gender: 'F' },
      { name: 'Rahul Sharma', relation: 'Spouse', dob: '1986-01-14', gender: 'M' },
    ],
  }]);
});

test('the audit call every controller makes is what feeds it', async () => {
  void journeyService.recordStandaloneApiCall(ITGI_PROPOSAL);
  void journeyService.recordStandaloneApiCall(ITGI_PAID);
  for (let i = 0; i < 100 && !received.length; i += 1) await new Promise((r) => { setTimeout(r, 20); });
  assert.equal(received[0]?.policyNumber, 'H1234567');
});

test('a repeated return is sent once; a failed or pending one never', async () => {
  await observe(ITGI_PROPOSAL);
  await observe(itgiReturn('FHP|ORD1|TR1|H1234567|12345|FAIL'));
  await observe(itgiReturn('FHP|ORD1|TR1||12345|PENDING'));
  await observe({ ...ITGI_PAID, status: 'FAILED' });
  assert.equal(received.length, 0);
  await observe(ITGI_PAID);
  await observe(ITGI_PAID);
  assert.equal(received.length, 1);
});

test('paid without a number is held; an unknown order is not sent', async () => {
  await observe(ITGI_PROPOSAL);
  await observe(itgiReturn('FHP|ORD1|TR1||12345|SUCCESS'));
  await observe(itgiReturn('FHP|OTHER|TR1|H9|12345|SUCCESS'));
  assert.equal(received.length, 0);
});

test('ICICI: only an ACTIVE policy is issued', async () => {
  await observe(ok('ICICI_PROPOSAL', {
    TransactionId: 'bnc_1', Proposer: { Name: 'Asha Rao', MobileNo: '9876543210', EmailId: 'a@example.com' },
    Insured: [{ Name: 'Asha Rao', RelationshipWithProposer: 'SELF', DateOfBirth: '10-Oct-1989', Gender: 'Female' }],
  }, { totalPremium: 9000, policyStartDate: '01-Dec-2026', policyEndDate: '30-Nov-2027' }));
  for (const policyStatus of ['DRAFT', null]) {
    await observe(ok('ICICI_POLICY_STATUS', { TransactionId: 'bnc_1' }, { policyNo: 'P1', policyStatus, paymentStatus: 'Paid' }));
  }
  assert.equal(received.length, 0);
  await observe(ok('ICICI_POLICY_STATUS', { TransactionId: 'bnc_1' }, { policyNo: 'P1', policyStatus: 'ACTIVE', paymentStatus: 'Paid' }));
  const [b] = received;
  assert.deepEqual([b.insurer, b.policyNumber, b.startDate, b.endDate, b.insured[0].dob], ['elevate', 'P1', '2026-12-01', '2027-11-30', '1989-10-10']);
});

const CHOLA_PROPOSAL = ok('CHOLA_PROPOSAL_SAVE', {
  product: 'FLEXI_HEALTH', CustomerName: 'Asha Rao', MobileNumber: '9876543210', PolicyStartDate: '02/12/2026', Tenure: 1,
  InsuredDetails: [{ InsuredName: 'Asha Rao', Relation: 'Self', DOB: '10/10/1989', Gender: 'Female', SumInsured: 500000 }],
}, { genconProposalNumber: 'G1', premium: 8000 });

test('Chola: the issuer, the website path and the Freecharge status', async () => {
  for (const a of [
    { status: 'POLICY_ISSUED', genconPolicyNumber: 'C1' },
    { succeeded: true, status: 'Success', genconPolicyNumber: 'C1' },
    { succeeded: true, paymentStatus: 'SUCCESS', issueStatus: 'POLICY_ISSUED', genconPolicyNumber: 'C1' },
  ]) {
    received.length = 0;
    clear();
    await observe(CHOLA_PROPOSAL);
    await observe(ok('CHOLA_POLICY_GENERATION', { GenconProposalNumber: 'G1' }, a));
    assert.deepEqual([received[0]?.policyNumber, received[0]?.startDate, received[0]?.endDate], ['C1', '2026-12-02', '2027-12-01']);
  }
});

test('Chola: refused, under review, or paid and not issued: nothing is sent', async () => {
  await observe(CHOLA_PROPOSAL);
  for (const a of [
    { status: 'NEEDS_REVIEW', genconPolicyNumber: 'C1' },
    { succeeded: true, status: 'Success', genconPolicyNumber: null, paymentUrl: 'https://x' },
    { succeeded: true, paymentStatus: 'SUCCESS', issueStatus: 'IN_PROGRESS', genconPolicyNumber: null },
    { succeeded: false, status: 'Failure', genconPolicyNumber: 'C1' },
  ]) await observe(ok('CHOLA_POLICY_GENERATION', { GenconProposalNumber: 'G1' }, a));
  assert.equal(received.length, 0);
});

test('Generali Central: issuance alone carries everything', async () => {
  const q = {
    product: 'HEALTH_TOTAL', policy: { startDate: '01/12/2026', endDate: '30/11/2027' },
    client: { firstName: 'Asha', lastName: 'Rao', address1: { mobileNo: '9876543210', email: 'a@example.com' } },
    risk: { members: [{ insuredName: 'Asha Rao', relation: 'SELF', insuredDob: '10/10/1989', insuredGender: 'F', sumInsured: '500000' }] },
    receipt: { amount: 7000, uniqueTranKey: 'WS1' },
  };
  await observe({ apiName: FG_ISSUED, requestPayload: q, responsePayload: { ok: false, policyNo: 'F1' } });
  assert.equal(received.length, 0);
  await observe({ apiName: FG_ISSUED, requestPayload: q, responsePayload: { ok: true, policyNo: 'F1' } });
  assert.deepEqual([received[0].reference, received[0].plan, received[0].cover, received[0].members], ['WS1', 'Health Total', 500000, ['You']]);
});

test('Galaxy: a paid order is held, GHI send no policy number', async () => {
  await observe({ apiName: GALAXY_ORDER, requestPayload: { mobileNo: '+919876543210', firstName: 'Asha', txnAmount: '405500' }, responsePayload: { orderId: 'O1' } });
  await observe({ apiName: GALAXY_RESULT, responsePayload: { orderId: 'O1', status: 'CHARGED' } });
  assert.equal(received.length, 0);
});

test('insuranceapi down: kept, sent by the retry, once', async () => {
  await observe(ITGI_PROPOSAL);
  status = 503;
  await observe(ITGI_PAID);
  status = 200;
  await retryPending();
  await retryPending();
  assert.equal(received.length, 2);
  assert.equal(received[1].policyNumber, 'H1234567');
});

test('Niva Bupa sends are retried too, and paid never replaces a waiting issued', async () => {
  status = 503;
  await myPolicies.recordInBackground('t', { ...push('issued'), policyNumber: 'N1' });
  await myPolicies.recordInBackground('t', push('paid'));
  received.length = 0;
  status = 200;
  await retryPending();
  assert.deepEqual(received.map((b) => b.stage), ['issued']);
});

test('a 409 is not retried', async () => {
  await observe(ITGI_PROPOSAL);
  status = 409;
  await observe(ITGI_PAID);
  await retryPending();
  assert.equal(received.length, 1);
});

test('an abandoned purchase is dropped after 30 days, an unsent policy is not', async () => {
  await observe(ITGI_PROPOSAL);
  await retryPending(Date.now() + 31 * 86400000);
  assert.equal(fs.readdirSync(dir).length, 0);
  await observe(ITGI_PROPOSAL);
  status = 503;
  await observe(ITGI_PAID);
  await retryPending(Date.now() + 31 * 86400000);
  assert.equal(fs.readdirSync(dir).length, 1);
});

test('nothing personal in the files or the logs', async () => {
  await observe(ITGI_PROPOSAL);
  await observe(ITGI_PAID);
  const bytes = fs.readdirSync(dir).map((f) => fs.readFileSync(path.join(dir, f), 'latin1')).join('') + logs.join('\n');
  for (const secret of ['9876543210', 'Priya', 'Sharma', 'p@example.com']) assert.ok(!bytes.includes(secret), secret);
});

test('a malformed call never throws, and off means nothing is kept', async () => {
  await observe(ok('ITGI_PROPOSAL', { health: { individualMembers: 'x' } }, null));
  await observe(null);
  const { url } = config.myPolicies;
  config.myPolicies.url = '';
  await observe(ITGI_PROPOSAL);
  config.myPolicies.url = url;
  assert.equal(fs.readdirSync(dir).length, 0);
});

test('the script folds stored calls, Niva Bupa included', () => {
  const row = (c) => ({
    api_name: c.apiName, status: c.status, created_at: 'now',
    request_payload: JSON.stringify(c.requestPayload), response_payload: JSON.stringify(c.responsePayload),
  });
  const datapush = ok('DATAPUSH', {
    Proposal: {
      POLICY: { CONTRACT_DETAILS: { SOURCING_APPNO: 'A1', PRODUCT_VARIANT: 'Gold' } },
      PROPOSER: { PERSON_DETAILS: { FIRST_NAME: 'Asha' }, CONTACT_DETAILS: { MOBILE: '9876543210' } }, MEMBER: [],
    },
  }, { Response: { STATUS: 'SUCCESS', POLICY_CODE: '60263740' } });
  const asked = ok('PROPOSAL_STATUS', { ApplicationNumber: '60263740' }, { preIssuanceStatusData: [{ Status: 'ISSUED', PolicyNumber: 'N1' }] });
  const found = fold([ITGI_PROPOSAL, ITGI_PAID, datapush, asked].map(row));
  assert.deepEqual(found.map((p) => [p.adapter.key, p.ref, p.state, p.policyNumber, p.buyer.mobile]),
    [['itgi', 'ORD1', 'issued', 'H1234567', '9876543210'], ['nivabupa', 'A1', 'issued', 'N1', '9876543210']]);
  assert.equal(readCall(datapush).adapter.historyOnly, true);
});
