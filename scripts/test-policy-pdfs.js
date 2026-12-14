// Health policy PDFs → our bucket, through insuranceapi (services/policyPdf.service.js).
// A local HTTP server stands in for insuranceapi; the insurers are stand-in fetchers.
//
//   npm run test:policy-pdfs
import { after, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

const received = [];
let reply = { status: 200, body: { status: 'ok', id: 227, action: 'uploaded', key: 'uat/health/itgi/2026/12/H1234567.pdf' } };
const server = http.createServer((req, res) => {
  let raw = '';
  req.on('data', (c) => { raw += c; });
  req.on('end', () => {
    received.push({ url: req.url, secret: req.headers['x-health-policy-secret'], body: JSON.parse(raw) });
    res.writeHead(reply.status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(reply.body));
  });
});
await new Promise((r) => { server.listen(0, '127.0.0.1', r); });
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'policy-pdfs-'));
after(() => { server.close(); fs.rmSync(dir, { recursive: true, force: true }); });

process.env.MY_POLICIES_INTAKE_URL = `http://127.0.0.1:${server.address().port}/api/internal/health-policies`;
process.env.HEALTH_POLICY_SECRET = 'test-secret';
process.env.MY_POLICIES_STORE_DIR = path.join(dir, 'policies');
process.env.MY_POLICIES_PDF_STORE_DIR = path.join(dir, 'pdf');
process.env.NIVABUPA_DB_HOST = '127.0.0.1';
process.env.NIVABUPA_DB_PORT = '1';

const { default: config } = await import('../src/config/env.js');
const pdfs = await import('../src/services/policyPdf.service.js');
const { observe } = await import('../src/services/policyRecorder.service.js');
const myPolicies = await import('../src/services/myPolicies.service.js');
const { parsePaymentResponse } = await import('../src/helpers/itgi.helper.js');
const { runInIciciEnvironment } = await import('../src/helpers/iciciEnvironment.helper.js');

const logs = [];
for (const m of ['log', 'warn']) console[m] = (...a) => logs.push(a.join(' '));

const PDF = Buffer.from('%PDF-1.4 a health policy');
const realFetchers = { ...pdfs.FETCHERS };
const calls = [];
beforeEach(() => {
  received.length = 0;
  calls.length = 0;
  reply = { status: 200, body: { status: 'ok', id: 227, action: 'uploaded', key: 'uat/health/itgi/2026/12/H1234567.pdf' } };
  fs.rmSync(dir, { recursive: true, force: true });
  config.myPolicies.pdfEnvironments = '';
  Object.assign(pdfs.FETCHERS, realFetchers);
  for (const key of Object.keys(realFetchers)) {
    pdfs.FETCHERS[key] = async (args) => { calls.push({ key, ...args }); return PDF; };
  }
});

const due = (entry) => ({ ...entry, nextAt: new Date(0).toISOString() });

test('finds the PDF as bytes, as base64, or nested in an insurer answer; nothing else', () => {
  const b64 = PDF.toString('base64');
  assert.ok(b64.startsWith('JVBERi0'));
  assert.deepEqual(pdfs.findPdf(PDF), PDF);
  assert.deepEqual(pdfs.findPdf(b64), PDF);
  assert.deepEqual(pdfs.findPdf(`data:application/pdf;base64,${b64}`), PDF);
  assert.deepEqual(pdfs.findPdf({ Status: 'OK', data: [{ DocumentName: 'x', Document: b64 }] }), PDF);
  assert.equal(pdfs.findPdf({ html: Buffer.from('<html>').toString('base64') }), null);
  assert.equal(pdfs.findPdf(null), null);
});

test('which insurer system issued it: the host, the ICICI request, the override', async () => {
  assert.equal(pdfs.hostEnvironment('https://digitaluat.nivabupa.com/caseapi/x'), 'uat');
  assert.equal(pdfs.hostEnvironment('https://uat-transactions.nivabupa.com/x'), 'uat');
  assert.equal(pdfs.hostEnvironment('https://pre-prod.example.in'), 'uat');
  assert.equal(pdfs.hostEnvironment('https://janus.icicilombard.com'), 'prod');
  assert.equal(pdfs.hostEnvironment('https://www.statusupdate.com'), 'prod'); // 'stat…' is not 'stag…'
  assert.equal(pdfs.hostEnvironment(''), 'uat');
  assert.equal(pdfs.environmentOf('elevate'), 'uat');
  assert.equal(await runInIciciEnvironment('production', async () => pdfs.environmentOf('elevate')), 'prod');
  assert.equal(pdfs.environmentOf('galaxy'), 'uat');
  config.myPolicies.pdfEnvironments = 'itgi=prod, fg = uat, chola=live';
  assert.equal(pdfs.environmentOf('itgi'), 'prod');
  assert.equal(pdfs.environmentOf('fg'), 'uat');
});

test('queued once, fetched, and sent to insuranceapi /pdf with the secret', async () => {
  const entry = pdfs.queue({ insurer: 'itgi', ref: 'ORD1', policyNumber: 'H1234567', environment: 'uat' });
  assert.equal(entry.environment, 'uat');
  assert.ok(Date.parse(entry.nextAt) > Date.now(), 'not tried the same second it was issued');
  assert.equal(pdfs.queue({ insurer: 'itgi', ref: 'ORD1', policyNumber: 'H1234567', environment: 'prod' }).environment, 'uat');

  assert.deepEqual(await pdfs.runDue(), [], 'nothing due yet');
  const results = await pdfs.runDue({ now: Date.now() + 3 * 60 * 1000 });
  assert.equal(results.length, 1);
  assert.equal(results[0].ok, true);
  assert.deepEqual(calls, [{ key: 'itgi', ref: 'ORD1', policyNumber: 'H1234567', environment: 'uat' }]);
  assert.equal(received.length, 1);
  assert.equal(received[0].url, '/api/internal/health-policies/pdf');
  assert.equal(received[0].secret, 'test-secret');
  assert.deepEqual(received[0].body, { insurer: 'itgi', reference: 'ORD1', environment: 'uat', pdfBase64: PDF.toString('base64') });
  const stored = pdfs.store.load('itgi:ORD1');
  assert.ok(stored.doneAt);
  assert.equal(stored.key, 'uat/health/itgi/2026/12/H1234567.pdf');
  // Stored: never sent again
  assert.deepEqual(await pdfs.runDue({ now: Date.now() + DAY_MS }), []);
});
const DAY_MS = 24 * 60 * 60 * 1000;

test('no document yet, or no row at insuranceapi yet: tried again later with a longer wait', async () => {
  pdfs.FETCHERS.fg = async () => { throw new Error('Generali Central gave no document yet'); };
  const entry = pdfs.queue({ insurer: 'fg', ref: 'T1', policyNumber: 'P1', environment: 'uat' });
  const first = await pdfs.tryEntry(due(entry));
  assert.equal(first.ok, false);
  assert.equal(first.gaveUp, false);
  const after1 = pdfs.store.load('fg:T1');
  assert.equal(after1.attempts, 1);
  assert.match(after1.lastError, /no document yet/);
  assert.ok(Date.parse(after1.nextAt) > Date.now());

  pdfs.FETCHERS.fg = async () => PDF;
  reply = { status: 404, body: { status: 'error', message: 'No policy is recorded under this insurer and reference yet.' } };
  const second = await pdfs.tryEntry(pdfs.store.load('fg:T1'));
  assert.equal(second.ok, false);
  assert.equal(pdfs.store.load('fg:T1').attempts, 2);

  reply = { status: 200, body: { status: 'ok', action: 'uploaded', key: 'uat/health/fg/2026/12/P1.pdf' } };
  assert.equal((await pdfs.tryEntry(pdfs.store.load('fg:T1'))).ok, true);
});

test('gives up on what cannot change, and after MY_POLICIES_PDF_MAX_DAYS', async () => {
  reply = { status: 400, body: { status: 'error', message: 'insurer must be…', field: 'insurer' } };
  const a = pdfs.queue({ insurer: 'chola', ref: 'G1', policyNumber: 'P1', environment: 'uat' });
  assert.equal((await pdfs.tryEntry(a)).gaveUp, true);

  reply = { status: 500, body: { status: 'error', message: 'The PDF was not stored (upload_failed).' } };
  const b = { ...pdfs.queue({ insurer: 'chola', ref: 'G2', policyNumber: 'P2', environment: 'uat' }), createdAt: new Date(Date.now() - 15 * DAY_MS).toISOString() };
  assert.equal((await pdfs.tryEntry(b)).gaveUp, true);
  // Given up: left alone by the timer, tried again by the script (--run)
  assert.deepEqual(await pdfs.runDue({ now: Date.now() + DAY_MS }), []);
  reply = { status: 200, body: { status: 'ok', action: 'uploaded', key: 'k' } };
  assert.equal((await pdfs.runDue({ force: true })).filter((r) => r.ok).length, 2);
});

test('only insurers with a fetcher, and only real policy numbers, are queued', () => {
  assert.equal(pdfs.queue({ insurer: 'galaxy', ref: 'O1', policyNumber: 'X' }), null);
  assert.equal(pdfs.queue({ insurer: 'itgi', ref: 'O1', policyNumber: '' }), null);
  assert.equal(pdfs.queue({ insurer: 'itgi', ref: '', policyNumber: 'X' }), null);
});

test('an IFFCO policy issued through the recorder is queued for its PDF', async () => {
  const ok = (apiName, requestPayload, responsePayload) => ({ apiName, status: 'SUCCESS', requestPayload, responsePayload });
  await observe(ok('ITGI_PROPOSAL', {
    contractType: 'FHP',
    health: {
      sumInsured: 500000, premiumPayble: 12345,
      policyProfile: { firstName: 'Priya', lastName: 'Sharma', mobile: '9876543210' },
      individualMembers: [{ firstName: 'Priya', lastName: 'Sharma', relationship: 'Self', dateOfBirth: '06/08/1988', gender: 'F' }],
    },
  }, { orderNo: 'ORD9' }));
  await observe(ok('ITGI_PAYMENT_CALLBACK', {}, parsePaymentResponse({ ITGIResponse: 'FHP|ORD9|TR1|H999|12345|SUCCESS' })));
  const entry = pdfs.store.load('itgi:ORD9');
  assert.ok(entry, 'queued');
  assert.equal(entry.policyNumber, 'H999');
});

test("Niva Bupa: an issued policy is queued, its earlier policy code is not", async () => {
  const body = { insurer: 'nivabupa', insurerName: 'Niva Bupa', reference: 'A1', mobile: '9876543210' };
  await myPolicies.recordInBackground('test', { ...body, stage: 'paid', policyNumber: '60263740', numberKind: 'code' });
  assert.equal(pdfs.store.load('nivabupa:A1'), null);
  await myPolicies.recordInBackground('test', { ...body, stage: 'issued', policyNumber: '31234567201' });
  assert.equal(pdfs.store.load('nivabupa:A1').policyNumber, '31234567201');
});

test('the real fetchers read each insurer the way it answers', async () => {
  Object.assign(pdfs.FETCHERS, realFetchers);
  // Chola: the schedule the issuer already stored; Niva Bupa: base64 somewhere in the answer
  const { default: cholaRepoMod } = { default: await import('../src/repositories/chola.repository.js') };
  assert.equal(typeof cholaRepoMod.findPolicyPdf, 'function');
  const { default: caseApiMod } = { default: await import('../src/services/caseApi.service.js') };
  assert.equal(typeof caseApiMod.downloadPolicy, 'function');
  const { default: indusind } = { default: await import('../src/services/indusindApi.service.js') };
  assert.equal(typeof indusind.fetchPolicyPdf, 'function');
  const { default: fg } = { default: await import('../src/services/fgPdf.service.js') };
  assert.equal(typeof fg.getPdf, 'function');
  const { default: itgi } = { default: await import('../src/services/itgiApi.service.js') };
  assert.equal(typeof itgi.downloadPolicy, 'function');
  const { default: icici } = { default: await import('../src/services/iciciApi.service.js') };
  assert.equal(typeof icici.coi, 'function');
  assert.deepEqual(Object.keys(pdfs.FETCHERS).sort(), ['chola', 'elevate', 'fg', 'indusind', 'itgi', 'nivabupa']);
});
