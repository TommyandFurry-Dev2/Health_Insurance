// ─────────────────────────────────────────────────────────────────────────────
// Every issued health policy's PDF, into our own bucket.
//
// Pet and motor PDFs are already copied into the private bucket (tnf-user-policy)
// by the backend that talks to the insurer. For health that is this service:
//
//   1. a policy is issued (policyRecorder, or Niva Bupa's own hook):
//      queue(insurer, reference, policyNumber), noting which insurer system
//      (uat or prod) issued it while the request still says so (ICICI)
//   2. the PDF is fetched from the insurer (FETCHERS below, one per insurer)
//   3. it is POSTed to insuranceapi's /api/internal/health-policies/pdf, which
//      stores it as <uat|prod>/health/<insurer>/<yyyy>/<mm>/<policy no.>.pdf
//      and gives the policy our permanent link: My Policies then offers it
//
// Insurers often have no document for a while after issuing (IFFCO served
// "Policy is not active" for 20 minutes once), and insuranceapi may not have the
// row yet, so each step is simply tried again later: 2, 5, 15, 30 minutes, then
// hourly up to every 6 hours, for MY_POLICIES_PDF_MAX_DAYS (14). Each queue entry
// is an encrypted file (data/my-policies-pdf), so a restart loses nothing.
//
// Off while My Policies is off (MY_POLICIES_INTAKE_URL / HEALTH_POLICY_SECRET).
// Never throws into a sale, never logs the PDF, the mobile or the name.
// scripts/policy-pdfs.js lists the queue, adds old policies and runs it now.
// ─────────────────────────────────────────────────────────────────────────────
import axios from 'axios';

import config from '../config/env.js';
import { currentIciciEnvironment, runInIciciEnvironment } from '../helpers/iciciEnvironment.helper.js';
import { currentFgEnvironment, runInFgEnvironment } from '../helpers/fgEnvironment.helper.js';
import * as myPolicies from './myPolicies.service.js';
import { createStore, idOf } from './myPoliciesStore.service.js';

export const store = createStore(() => config.myPolicies.pdfStoreDir);

const MINUTE = 60 * 1000;
const DAY = 24 * 60 * MINUTE;
const MAX_PDF_BYTES = 15 * 1024 * 1024;
// Minutes before try n+1 (the last value repeats).
const WAITS = [2, 5, 15, 30, 60, 120, 240, 360];
const KEEP_DONE_DAYS = 30;

const text = (v) => (v === null || v === undefined ? '' : String(v).trim());

export const isPdf = (buf) => Buffer.isBuffer(buf) && buf.length > 4 && buf.subarray(0, 5).toString('latin1') === '%PDF-';

/** A failure worth trying again later (the default) or not. */
class PdfError extends Error {
  constructor(message, { retryable = true } = {}) {
    super(message);
    this.retryable = retryable;
  }
}

/**
 * The PDF anywhere inside an insurer's answer: the bytes themselves, base64
 * text (starts 'JVBERi0', i.e. '%PDF-'), or either inside nested objects. Niva
 * Bupa's kit never showed which key wraps its base64, ICICI's envelope nests it.
 */
export function findPdf(value, depth = 0) {
  if (value === null || value === undefined || depth > 6) return null;
  if (Buffer.isBuffer(value) || value instanceof Uint8Array) {
    const buf = Buffer.from(value);
    return isPdf(buf) ? buf : null;
  }
  if (typeof value === 'string') {
    const s = value.trim().replace(/^data:application\/pdf;base64,/i, '');
    if (!s.startsWith('JVBERi0')) return null;
    const buf = Buffer.from(s, 'base64');
    return isPdf(buf) ? buf : null;
  }
  if (typeof value === 'object') {
    for (const item of Array.isArray(value) ? value : Object.values(value)) {
      const found = findPdf(item, depth + 1);
      if (found) return found;
    }
  }
  return null;
}

/** GET a document link the insurer gave; must answer a PDF. */
async function downloadLink(url, label) {
  if (!/^https:\/\//i.test(text(url))) throw new PdfError(`${label} gave no https document link yet`);
  const res = await axios.get(url, { responseType: 'arraybuffer', timeout: 60 * 1000, maxContentLength: MAX_PDF_BYTES, validateStatus: () => true });
  const buf = Buffer.from(res.data || []);
  if (res.status < 200 || res.status >= 300) throw new PdfError(`${label} document link answered HTTP ${res.status}`);
  if (!isPdf(buf)) throw new PdfError(`${label} document link did not answer a PDF yet`);
  return buf;
}

// Imported when first used, so loading this file never loads every insurer.
const lazy = (path) => () => import(path);
const itgiApi = lazy('./itgiApi.service.js');
const iciciApi = lazy('./iciciApi.service.js');
const fgPdf = lazy('./fgPdf.service.js');
const indusindApi = lazy('./indusindApi.service.js');
const caseApi = lazy('./caseApi.service.js');
const cholaRepository = lazy('../repositories/chola.repository.js');

/**
 * How to get each insurer's PDF: ({ ref, policyNumber, environment }) → Buffer.
 * Keys are policyAdapters' keys. Tests replace entries.
 */
export const FETCHERS = {
  // IFFCO-Tokio: policy download (by POLICY number) → a link to their document service
  itgi: async ({ policyNumber }) => {
    const { data } = await (await itgiApi()).downloadPolicy({ policyDownloadNo: policyNumber });
    return downloadLink(data?.policyDownloadLink, 'IFFCO-Tokio');
  },
  // ICICI Lombard: the certificate of insurance by OUR TransactionId, from the ICICI system that issued it
  elevate: async ({ ref, environment }) => runInIciciEnvironment(environment === 'prod' ? 'production' : 'uat', async () => {
    const { result } = await (await iciciApi()).coi({ transactionId: ref });
    const pdf = findPdf(result);
    if (!pdf) throw new PdfError('ICICI Lombard returned no certificate yet');
    return pdf;
  }),
  // Generali Central: GetPDF by policy number (a link, which getPdf follows), from the FG system that issued it
  fg: async ({ policyNumber, environment }) => runInFgEnvironment(environment === 'prod' ? 'production' : 'uat', async () => {
    const answer = await (await fgPdf()).getPdf({ policyNo: policyNumber });
    const pdf = answer?.ok ? findPdf(answer.pdfBase64) : null;
    if (!pdf) throw new PdfError(`Generali Central gave no document yet${answer?.message ? ` (${text(answer.message).slice(0, 120)})` : ''}`);
    return pdf;
  }),
  // IndusInd General: schedule link by policy number, then the PDF
  indusind: async ({ policyNumber }) => {
    const answer = await (await indusindApi()).fetchPolicyPdf(policyNumber);
    if (!answer?.ok) throw new PdfError(`IndusInd: ${text(answer?.reason).slice(0, 160)}`, { retryable: answer?.retryable !== false });
    const pdf = findPdf(answer.bytes);
    if (!pdf) throw new PdfError('IndusInd returned a schedule that is not a PDF');
    return pdf;
  },
  // Chola MS: the issuer already downloads the schedule into health_chola_proposals
  chola: async ({ ref }) => {
    const row = await (await cholaRepository()).findPolicyPdf(ref);
    const pdf = findPdf(row?.policy_pdf);
    if (!pdf) throw new PdfError('Chola MS schedule is not stored yet');
    return pdf;
  },
  // Niva Bupa: caseapi getalldocument by policy number (base64 somewhere in the answer)
  nivabupa: async ({ policyNumber }) => {
    const answer = await (await caseApi()).downloadPolicy(policyNumber);
    const pdf = findPdf(answer);
    if (!pdf) throw new PdfError('Niva Bupa returned no policy document yet');
    return pdf;
  },
  // Galaxy Health sends this service no policy number, so there is nothing to ask for.
};

/** 'uat' or 'prod' from a configured host: no host, or one marked as a test system, is uat. */
export function hostEnvironment(url) {
  let host = '';
  try {
    host = new URL(text(url)).hostname.toLowerCase();
  } catch {
    return 'uat';
  }
  // 'uat', 'sandbox', 'staging' or 'preprod' anywhere (digitaluat.nivabupa.com),
  // or a host part that starts test / dev / sit / qa / demo (test-api.…, sit2.…).
  const marked = /uat|sandbox|staging|pre-?prod/.test(host)
    || host.split('.').some((part) => /^(test|dev|sit|qa|demo|stg)([\-_\d]|$)/.test(part) || /^(test|dev)\w*/.test(part));
  return marked ? 'uat' : 'prod';
}

function overrides() {
  return Object.fromEntries(text(config.myPolicies.pdfEnvironments).split(',')
    .map((pair) => pair.split('=').map((s) => s.trim().toLowerCase()))
    .filter(([k, v]) => k && (v === 'uat' || v === 'prod')));
}

/**
 * Which insurer system issued a policy just now: the bucket's first folder.
 * Call it while the insurer's request is still running (ICICI is chosen per request).
 */
export function environmentOf(insurer) {
  const forced = overrides()[insurer];
  if (forced) return forced;
  switch (insurer) {
    case 'elevate': return currentIciciEnvironment() === 'production' ? 'prod' : 'uat';
    case 'indusind': return config.indusind?.environment === 'production' ? 'prod' : 'uat';
    case 'itgi': return hostEnvironment(config.itgi?.baseUrl);
    case 'fg': return currentFgEnvironment() === 'production' ? 'prod' : 'uat';
    case 'chola': return hostEnvironment(config.chola?.baseUrl);
    case 'nivabupa': return hostEnvironment(config.nivabupa?.caseApi?.policyDownloadUrl);
    default: return 'uat';
  }
}

const pdfUrl = () => `${text(config.myPolicies.url).replace(/\/+$/, '')}/pdf`;

/** POSTs the PDF to insuranceapi. { ok } or { ok: false, status, reason, final }. Never throws. */
export async function sendPdf({ insurer, ref, environment }, pdf) {
  try {
    const res = await axios.post(pdfUrl(), {
      insurer, reference: ref, environment, pdfBase64: pdf.toString('base64'),
    }, {
      timeout: Math.max(config.myPolicies.timeoutMs || 0, 60 * 1000),
      headers: { 'content-type': 'application/json', 'X-Health-Policy-Secret': config.myPolicies.secret },
      maxBodyLength: 30 * 1024 * 1024,
      validateStatus: () => true,
    });
    if (res.status >= 200 && res.status < 300) return { ok: true, data: res.data };
    // 404 / 409: insuranceapi has no issued row for it yet: comes right later.
    // 400 on anything but the PDF itself: this request will never be accepted.
    const final = res.status === 400 && text(res.data?.field) !== 'pdfBase64';
    return { ok: false, status: res.status, reason: text(res.data?.message) || `HTTP ${res.status}`, final };
  } catch (error) {
    return { ok: false, reason: error.code || error.message || 'network_error', final: false };
  }
}

/**
 * Puts an issued policy in the queue (once). `environment` defaults to the
 * insurer system serving the current request. Returns the entry, or null.
 */
export function queue({ insurer, ref, policyNumber, environment }) {
  try {
    if (!myPolicies.isConfigured()) return null;
    const reference = text(ref);
    const number = text(policyNumber);
    if (!FETCHERS[insurer] || !reference || !number) return null;
    const id = idOf(insurer, reference);
    const before = store.load(id);
    // Already queued for this number: keep its tries (and its environment).
    if (before && before.policyNumber === number) return before;
    const entry = {
      id,
      insurer,
      ref: reference,
      policyNumber: number,
      environment: environment === 'prod' || environment === 'uat' ? environment : environmentOf(insurer),
      createdAt: new Date().toISOString(),
      attempts: 0,
      // The insurer seldom has the document the second it issues.
      nextAt: new Date(Date.now() + WAITS[0] * MINUTE).toISOString(),
    };
    store.save(entry);
    console.log(`📄 Policy PDF: ${id} queued (${entry.environment})`);
    return entry;
  } catch (error) {
    console.warn(`⚠️  Policy PDF: ${insurer}:${ref} not queued: ${error.message}`);
    return null;
  }
}

const waitAfter = (attempts) => WAITS[Math.min(Math.max(attempts - 1, 0), WAITS.length - 1)] * MINUTE;

/** One try for one entry: fetch, then send. Saves the outcome. */
export async function tryEntry(entry, { now = Date.now() } = {}) {
  const attempts = (entry.attempts || 0) + 1;
  const later = (reason, { final = false } = {}) => {
    const gaveUp = final || now - Date.parse(entry.createdAt) > config.myPolicies.pdfMaxDays * DAY;
    store.save({
      ...entry, attempts, lastError: reason, lastTryAt: new Date(now).toISOString(),
      nextAt: new Date(now + waitAfter(attempts)).toISOString(), gaveUp,
    });
    console.warn(`⚠️  Policy PDF: ${entry.id} try ${attempts}: ${reason}${gaveUp ? ' — GIVEN UP (npm run policy-pdfs)' : ''}`);
    return { ok: false, reason, gaveUp };
  };

  const fetch = FETCHERS[entry.insurer];
  if (!fetch) return later('no fetcher for this insurer', { final: true });
  let pdf;
  try {
    pdf = await fetch({ ref: entry.ref, policyNumber: entry.policyNumber, environment: entry.environment });
  } catch (error) {
    return later(text(error.message).slice(0, 200) || 'fetch failed', { final: error.retryable === false });
  }
  if (!isPdf(pdf)) return later('the insurer answered something that is not a PDF');
  if (pdf.length > MAX_PDF_BYTES) return later(`the PDF is too large (${pdf.length} bytes)`, { final: true });

  const sent = await sendPdf(entry, pdf);
  if (!sent.ok) return later(`insuranceapi: ${sent.status || ''} ${sent.reason}`.replace(/\s+/g, ' ').trim(), { final: sent.final });
  store.save({ ...entry, attempts, doneAt: new Date(now).toISOString(), key: text(sent.data?.key), lastError: null, gaveUp: false });
  console.log(`📄 Policy PDF: ${entry.id} stored (${pdf.length} bytes, ${sent.data?.action || 'ok'})`);
  return { ok: true, key: sent.data?.key };
}

/** Tries every entry that is due, and drops finished ones after a while. */
export async function runDue({ now = Date.now(), force = false } = {}) {
  if (!myPolicies.isConfigured()) return [];
  const results = [];
  for (const entry of store.all()) {
    try {
      if (entry.doneAt) {
        if (now - Date.parse(entry.doneAt) > KEEP_DONE_DAYS * DAY) store.remove(entry.id);
        continue;
      }
      if (entry.gaveUp && !force) continue;
      if (!force && entry.nextAt && Date.parse(entry.nextAt) > now) continue;
      results.push({ id: entry.id, ...(await tryEntry(entry, { now })) });
    } catch (error) {
      console.warn(`⚠️  Policy PDF: ${entry.id} not tried: ${error.message}`);
    }
  }
  return results;
}

let timer = null;
let running = false;

export function startPolicyPdfs() {
  if (!myPolicies.isConfigured()) {
    console.log('  📄 Policy PDFs: OFF (needs MY_POLICIES_INTAKE_URL and HEALTH_POLICY_SECRET)');
    return;
  }
  console.log(`  📄 Policy PDFs: ON (${Object.keys(FETCHERS).join(', ')}), queue checked every minute`);
  const run = () => {
    if (running) return;
    running = true;
    runDue().catch((e) => console.warn(`⚠️  Policy PDFs: ${e.message}`)).finally(() => { running = false; });
  };
  timer = setInterval(run, MINUTE);
  timer.unref();
}

export function stopPolicyPdfs() {
  if (timer) clearInterval(timer);
  timer = null;
}
