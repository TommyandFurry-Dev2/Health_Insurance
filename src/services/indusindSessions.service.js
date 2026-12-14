import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import config from '../config/env.js';
import {
  INDUSIND_PATHS, INDUSIND_PAYMENT_TYPE, INDUSIND_PAYMENT_RETURN_PAGE, INDUSIND_KYC_RETURN_PAGE,
} from '../constants/indusind.constants.js';
import {
  validationError, configError, notFoundError, indusindError, parseOutput, text, shortRef, indusindLog as logger,
} from '../helpers/indusind.helper.js';
import { resolveFrontendReturnUrl } from '../helpers/payment.helper.js';
import { healthCryptoStatus, encryptJson, decryptText } from '../utils/healthCrypto.js';
import * as indusindApi from './indusindApi.service.js';

// ─────────────────────────────────────────────────────────────────────────────
// IndusInd's two browser legs, and what links them to the website:
//
//   KYC      POST /indusind/ckyc → Verify_CKYC_Details. Not verified → the
//            buyer is sent to IndusInd's document-upload page (Endpoint_2_URL),
//            which posts its result to /indusind/kyc/return with our UNIQUEID.
//   Payment  POST /indusind/payment/session → IndusInd's payment page URL.
//            The page sends the buyer to /indusind/payment/return?Output=1|…|
//
// ── Neither return carries anything a browser could not forge ──────────────
// Both are the buyer's browser bringing back what IndusInd's page put in the
// URL or form. So:
//   * a return is recorded, never believed. A payment is ISSUED only when
//     ProposalStatus shows a PolicyNumber for the proposal;
//   * the return pages are told nothing: the buyer is sent on with no
//     reference in the URL. The website reads the outcome with the session
//     TOKEN it was given when the session started, which IndusInd never see
//     and a return cannot name. Knowing someone's ProposalNo (R + 11 digits,
//     sequential) gets a stranger nothing.
//
// ── On disk ─────────────────────────────────────────────────────────────────
// INDUSIND_STORE_DIR (data/indusind, gitignored), one small JSON file per
// proposal, KYC attempt and payment session, as galaxyPayment.service.js keeps
// its orders: no MySQL needed on a deployment without the purchase tables.
// Tokens are stored as SHA-256 hashes only. The CKYC number and any KYC person
// details are kept encrypted (HEALTH_DATA_ENC_KEYS); without those keys the
// person details are not kept at all and the CKYC number is kept as written.
// Nothing here is ever logged but references.
// ─────────────────────────────────────────────────────────────────────────────

const PAYMENT_RETURN_PAGE = INDUSIND_PAYMENT_RETURN_PAGE;
const KYC_RETURN_PAGE = INDUSIND_KYC_RETURN_PAGE;
const SAFE_ID = /^[A-Za-z0-9_-]{1,60}$/;

// ── Files ───────────────────────────────────────────────────────────────────

const root = () => path.resolve(config.indusind.storeDir);
const fileFor = (kind, id) => (SAFE_ID.test(String(id ?? '')) ? path.join(root(), kind, `${id}.json`) : null);

function writeRecord(kind, id, value) {
  const file = fileFor(kind, id);
  if (!file) throw validationError(`not a usable ${kind} reference`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(value, null, 1)}\n`, { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tmp, file);
  return value;
}

function readRecord(kind, id) {
  const file = fileFor(kind, id);
  if (!file) return null;
  try {
    const record = JSON.parse(fs.readFileSync(file, 'utf8'));
    const created = Date.parse(record?.createdAt);
    if (!Number.isFinite(created) || Date.now() - created > config.indusind.sessionTtlHours * 3600 * 1000) return null;
    return record;
  } catch (error) {
    if (error.code !== 'ENOENT') logger.warn(`${kind} record ${shortRef(id)} unreadable: ${error.message}`);
    return null;
  }
}

const sha256 = (v) => crypto.createHash('sha256').update(String(v)).digest('hex');

function sameHash(a, b) {
  const x = Buffer.from(String(a ?? ''), 'hex');
  const y = Buffer.from(String(b ?? ''), 'hex');
  return x.length === 32 && x.length === y.length && crypto.timingSafeEqual(x, y);
}

/** A sealed value when the health store keys are set, else null (not kept). */
function seal(value) {
  if (value === null || value === undefined || !healthCryptoStatus().configured) return null;
  return encryptJson(value).toString('base64');
}

function unseal(blob) {
  if (!blob) return null;
  try { return JSON.parse(decryptText(Buffer.from(blob, 'base64'))); } catch { return null; }
}

/** The CKYC number: sealed when keys are set, else kept as written. */
const keepCkyc = (n) => (n ? (healthCryptoStatus().configured ? { sealed: seal(n) } : { plain: String(n) }) : null);
const readCkyc = (k) => (k?.sealed ? unseal(k.sealed) : (k?.plain ?? null));

/** `<id>.<secret>`: the id finds the record, the secret proves the holder. */
function newToken(id) {
  const secret = crypto.randomBytes(24).toString('base64url');
  return { token: `${id}.${secret}`, secretHash: sha256(secret) };
}

function splitToken(token) {
  const [id, secret, extra] = String(token ?? '').split('.');
  if (extra !== undefined || !SAFE_ID.test(id || '') || !secret || secret.length < 20) return null;
  return { id, secret };
}

function returnPage(value, fallback, page) {
  const asked = resolveFrontendReturnUrl(value, config.indusind.frontendReturnOrigins, page);
  if (value && !asked.url) throw validationError(`frontendReturnUrl refused: ${asked.reason}`);
  if (asked.url) return asked.url;
  const fallbackPage = resolveFrontendReturnUrl(fallback, config.indusind.frontendReturnOrigins, page);
  return fallbackPage.url || null;
}

// ── Proposals created through this service ──────────────────────────────────

/** Kept after every successful ProposalCreation: the amount a payment is for. */
export function rememberProposal({ proposalNo, product, finalPremium, referred = false, policyStartDate = null, policyEndDate = null }) {
  if (!SAFE_ID.test(String(proposalNo ?? ''))) return null;
  const existing = readRecord('proposals', proposalNo);
  return writeRecord('proposals', proposalNo, {
    proposalNo,
    product,
    finalPremium: Number(finalPremium),
    referred: Boolean(referred),
    policyStartDate,
    policyEndDate,
    sessions: existing?.sessions || [],
    createdAt: existing?.createdAt || new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  });
}

export function findProposal(proposalNo) {
  return readRecord('proposals', proposalNo);
}

// ── KYC ─────────────────────────────────────────────────────────────────────

/** A new KYC attempt: our UNIQUEID and the token the website keeps. */
export function startKyc({ frontendReturnUrl = null } = {}) {
  const uniqueId = `TF${Date.now().toString(36).toUpperCase()}${crypto.randomBytes(5).toString('hex').toUpperCase()}`;
  const page = returnPage(frontendReturnUrl, config.indusind.frontendKycReturnUrl, KYC_RETURN_PAGE);
  const { token, secretHash } = newToken(uniqueId);
  writeRecord('kyc', uniqueId, {
    uniqueId, secretHash, frontendReturnUrl: page, status: 'STARTED', method: 'CKYC',
    createdAt: new Date().toISOString(),
  });
  return { uniqueId, token };
}

/** What Verify_CKYC_Details answered, kept against the attempt. */
export function recordCkycResult(uniqueId, { data, pan = null }) {
  const record = readRecord('kyc', uniqueId);
  if (!record) return null;
  const status = data.verified ? 'VERIFIED' : (data.documentUploadUrl ? 'DOCUMENTS_NEEDED' : 'REJECTED');
  return writeRecord('kyc', uniqueId, {
    ...record,
    status,
    method: 'CKYC',
    panHash: pan ? sha256(String(pan).trim().toUpperCase()) : record.panHash ?? null,
    ckyc: keepCkyc(data.ckycNumber) || record.ckyc || null,
    message: data.message || null,
    updatedAt: new Date().toISOString(),
  });
}

/**
 * A KYC return's fields keyed by name trimmed and lower-cased, so "UniqueId",
 * "UNIQUEID" and the kit's "kyc_process " (trailing space) all read as the
 * documented lower-case name. The first non-empty value of a name wins.
 */
export function kycReturnFields(fields) {
  const out = {};
  if (!fields || typeof fields !== 'object') return out;
  for (const [k, v] of Object.entries(fields)) {
    const key = String(k).trim().toLowerCase();
    if (!key || text(out[key])) continue;
    out[key] = v;
  }
  return out;
}

/**
 * The document-upload page's post to /indusind/kyc/return
 * ("document for End point 2.pdf"): uniqueid, kyc_process, kyc_verified,
 * ckyc_no, id_type, …, the person's details. Returns the page to send the
 * buyer on to (or null when the attempt is not ours).
 */
export function recordKycReturn(fields) {
  const named = kycReturnFields(fields);
  const get = (k) => text(named[k]);
  const uniqueId = get('uniqueid');
  const record = readRecord('kyc', uniqueId);
  if (!record) return { record: null, page: returnPage(null, config.indusind.frontendKycReturnUrl, KYC_RETURN_PAGE) };
  const verified = get('kyc_verified').toLowerCase() === 'true';
  const ckycNo = get('ckyc_no') || get('ckyc_number');
  const person = {
    name: get('registered_name') || null, dob: get('dob') || null, gender: get('gender') || null,
    mobile: get('mobile') || null, email: get('email') || null,
    correspondenceAddress: {
      line1: get('corr_address_line1') || null, line2: get('corr_address_line2') || null,
      city: get('corr_address_city') || null, state: get('corr_address_state') || null,
      pincode: get('corr_address_pincode') || null,
    },
    permanentAddress: {
      line1: get('per_address_line1') || null, line2: get('per_address_line2') || null,
      city: get('per_address_city') || null, state: get('per_address_state') || null,
      pincode: get('per_address_pincode') || null,
    },
  };
  const updated = writeRecord('kyc', uniqueId, {
    ...record,
    method: 'DOCUMENT_UPLOAD',
    status: verified ? 'VERIFIED' : (get('kyc_process').toLowerCase() === 'pending' ? 'DOCUMENTS_PENDING' : 'REJECTED'),
    kycProcess: get('kyc_process') || null,
    idType: get('id_type') || null,
    ckyc: keepCkyc(ckycNo) || record.ckyc || null,
    person: seal(person),
    returns: (record.returns || 0) + 1,
    // Brought by the buyer's browser: shown, and used for the payment URL, but
    // IndusInd re-check KYC on their side against UNIQUEID / CKYC number.
    source: 'browser',
    updatedAt: new Date().toISOString(),
  });
  return { record: updated, page: record.frontendReturnUrl || returnPage(null, config.indusind.frontendKycReturnUrl, KYC_RETURN_PAGE) };
}

function kycByToken(token) {
  const parts = splitToken(token);
  if (!parts) return null;
  const record = readRecord('kyc', parts.id);
  return record && sameHash(sha256(parts.secret), record.secretHash) ? record : null;
}

/** What the /indusind-kyc-return page may read, by the KYC token. */
export function kycResult(token) {
  const record = kycByToken(token);
  if (!record) return null;
  return {
    uniqueId: record.uniqueId,
    status: record.status,
    method: record.method,
    verified: record.status === 'VERIFIED',
    hasCkycNumber: Boolean(readCkyc(record.ckyc)),
    person: unseal(record.person),
    message: record.message || null,
  };
}

// ── Payment ─────────────────────────────────────────────────────────────────

/**
 * The payment page URL for a proposal this service created, exactly as
 * payment_API_Online.docx and "Document of Added New Tags CKYC" list it:
 *   ProposalNo, userID, ProposalAmount (FinalPremium from the proposal),
 *   PaymentType 1, Responseurl, CKYC, IsDocumentUpload, PanNo, IsForm60,
 *   subscription-key.
 *
 * The amount is the one IndusInd answered the proposal with, never the
 * browser's. KYC must be verified; its CKYC number (or, failing one, our
 * UNIQUEID with IsDocumentUpload=true) goes on the URL.
 */
export function createPaymentSession({ proposalNo, kycToken, panNo = '', frontendReturnUrl = null }) {
  indusindApi.assertConfigured();
  if (!config.indusind.paymentReturnUrl) {
    throw configError('IndusInd payment needs INDUSIND_PAYMENT_RETURN_URL.', { details: { missing: ['INDUSIND_PAYMENT_RETURN_URL'] } });
  }
  if (!SAFE_ID.test(String(proposalNo ?? ''))) throw validationError('proposalNo is required.');
  const proposal = findProposal(proposalNo);
  if (!proposal) throw notFoundError('No IndusInd proposal with that number was created on this server (or it has expired).');
  if (!(proposal.finalPremium > 0)) throw validationError('The proposal has no payable amount.');

  const kyc = kycByToken(kycToken);
  if (!kyc) throw validationError('kycToken is missing or not valid: complete KYC first.');
  if (kyc.status !== 'VERIFIED') {
    throw indusindError('KYC is not verified yet: complete it before paying.', { status: 409, code: 'KYC_NOT_VERIFIED', provider: null, details: { kycStatus: kyc.status } });
  }

  // PanNo is mandatory on the URL; IsForm60 true only when there is none.
  const pan = text(panNo).toUpperCase();
  if (pan && !/^[A-Z]{5}\d{4}[A-Z]$/.test(pan)) throw validationError('panNo is not a valid PAN.');
  if (pan && kyc.panHash && !sameHash(sha256(pan), kyc.panHash)) {
    throw validationError('panNo is not the PAN KYC was completed with.');
  }
  const isForm60 = !pan;

  const ckycNumber = readCkyc(kyc.ckyc);
  const isDocumentUpload = !ckycNumber;
  const page = returnPage(frontendReturnUrl, config.indusind.frontendReturnUrl, PAYMENT_RETURN_PAGE);

  const sessionId = `INS${crypto.randomBytes(9).toString('hex').toUpperCase()}`;
  const { token, secretHash } = newToken(sessionId);

  const query = new URLSearchParams();
  query.set('ProposalNo', proposalNo);
  query.set('userID', config.indusind.userId);
  query.set('ProposalAmount', String(proposal.finalPremium));
  query.set('PaymentType', INDUSIND_PAYMENT_TYPE);
  query.set('Responseurl', config.indusind.paymentReturnUrl);
  query.set('CKYC', ckycNumber || kyc.uniqueId);
  query.set('IsDocumentUpload', String(isDocumentUpload));
  query.set('PanNo', pan);
  query.set('IsForm60', String(isForm60));
  query.set(config.indusind.subscriptionKeyParam, config.indusind.subscriptionKey);
  const paymentUrl = `${config.indusind.baseUrl}${INDUSIND_PATHS.payment}?${query.toString()}`;

  writeRecord('payments', sessionId, {
    sessionId, secretHash, proposalNo, product: proposal.product, amount: proposal.finalPremium,
    kycUniqueId: kyc.uniqueId, isDocumentUpload, isForm60, frontendReturnUrl: page,
    returns: [], check: null, outcome: null, createdAt: new Date().toISOString(),
  });
  writeRecord('proposals', proposalNo, { ...proposal, sessions: [...(proposal.sessions || []), sessionId].slice(-10), updatedAt: new Date().toISOString() });

  return {
    sessionId, token, paymentUrl, method: 'GET', amount: proposal.finalPremium, proposalNo,
    kycUniqueId: kyc.uniqueId, isDocumentUpload, isForm60,
  };
}

/**
 * The buyer's browser back from the payment page with ?Output=…. Recorded
 * against the proposal's latest session; nothing is believed. Returns the
 * page to send the buyer on to and what was recorded.
 */
export function recordPaymentReturn(rawOutput) {
  const output = parseOutput(typeof rawOutput === 'string' ? rawOutput : '');
  const fallback = returnPage(null, config.indusind.frontendReturnUrl, PAYMENT_RETURN_PAGE);
  if (!output) return { page: fallback, output: null, session: null };
  const proposal = findProposal(output.proposalNo);
  const sessionId = proposal?.sessions?.[proposal.sessions.length - 1];
  const session = sessionId ? readRecord('payments', sessionId) : null;
  if (!session) return { page: fallback, output, session: null };
  const entry = {
    at: new Date().toISOString(),
    status: output.status,
    success: output.success,
    policyNumber: output.policyNumber,
    transactionNumber: output.transactionNumber,
    gatewayName: output.gatewayName,
    transactionStatus: output.transactionStatus,
  };
  const updated = writeRecord('payments', session.sessionId, { ...session, returns: [...session.returns, entry].slice(-20) });
  return { page: session.frontendReturnUrl || fallback, output, session: updated };
}

function paymentByToken(token) {
  const parts = splitToken(token);
  if (!parts) return null;
  const record = readRecord('payments', parts.id);
  return record && sameHash(sha256(parts.secret), record.secretHash) ? record : null;
}

/** The session a token names, for the controller's document route. */
export function sessionForToken(token) {
  return paymentByToken(token);
}

function summarise(session) {
  const last = session.returns[session.returns.length - 1] || null;
  const check = session.check;
  let status = 'pending';
  if (session.outcome?.issued) status = 'issued';
  else if (last?.success) status = 'confirming';
  else if (last && !last.success) status = 'failed';
  return {
    sessionId: session.sessionId,
    proposalNo: session.proposalNo,
    product: session.product,
    amount: session.amount,
    status,
    verified: Boolean(session.outcome?.issued),
    policyNumber: session.outcome?.policyNumber || null,
    // What the payment page said, shown as such: not a confirmation.
    reported: last ? {
      success: last.success, transactionNumber: last.transactionNumber, gatewayName: last.gatewayName,
      transactionStatus: last.transactionStatus, at: last.at,
    } : null,
    insurerStatus: check ? {
      proposalStatus: check.proposalStatus, policyStageStatus: check.policyStageStatus, subReason: check.subReason, checkedAt: check.at,
    } : null,
    referred: Boolean(findProposal(session.proposalNo)?.referred),
    documentAvailable: Boolean(session.outcome?.issued),
  };
}

/**
 * What the /indusind-return page reads. Asks IndusInd (ProposalStatus) when
 * the policy is not confirmed yet and the last check is older than
 * INDUSIND_RECHECK_MIN_SECONDS — or on `refresh`. A PolicyNumber on that
 * answer is the confirmation.
 * Returns { data, exchange, newlyIssued, session } or null for an unknown token.
 */
export async function paymentResult(token, { refresh = false } = {}) {
  let session = paymentByToken(token);
  if (!session) return null;
  let exchange = null;
  let newlyIssued = false;
  let checkError = null;
  let statusData = null;

  const lastAt = Date.parse(session.check?.at || 0) || 0;
  const due = Date.now() - lastAt > config.indusind.recheckMinSeconds * 1000;
  const worthAsking = session.returns.length > 0 || refresh;
  if (!session.outcome?.issued && worthAsking && due) {
    try {
      const result = await indusindApi.proposalStatus({ proposalNo: session.proposalNo });
      exchange = result.exchange;
      const s = result.data;
      statusData = s;
      const check = {
        at: new Date().toISOString(), proposalStatus: s.proposalStatus, policyStageStatus: s.policyStageStatus,
        subReason: s.subReason, hasPolicyNumber: Boolean(s.policyNumber),
      };
      let outcome = session.outcome;
      if (s.policyNumber && (!s.proposalNo || s.proposalNo === session.proposalNo)) {
        outcome = { issued: true, policyNumber: s.policyNumber, confirmedAt: check.at, via: 'PROPOSAL_STATUS' };
        newlyIssued = true;
      }
      session = writeRecord('payments', session.sessionId, { ...session, check, outcome });
    } catch (error) {
      exchange = error.exchange || null;
      checkError = error;
      session = writeRecord('payments', session.sessionId, {
        ...session, check: { ...(session.check || {}), at: new Date().toISOString(), error: error.code || 'ERROR' },
      });
    }
  }
  return {
    data: { ...summarise(session), checkError: checkError ? (checkError.code || 'ERROR') : null },
    exchange, newlyIssued, session, checkError, statusData,
  };
}

export { PAYMENT_RETURN_PAGE, KYC_RETURN_PAGE, readCkyc };
