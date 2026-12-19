import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import config from '../config/env.js';
import {
  GALAXY_API_NAMES, GALAXY_COLLECTION_DETAILS, GALAXY_COLLECTION_PROPOSAL, GALAXY_PAYMENT_STATUS,
} from '../constants/galaxy.constants.js';
import { galaxyLog as logger } from '../helpers/galaxy.helper.js';
import { maskPersonalData } from '../helpers/galaxyMask.helper.js';
import { galaxyClient } from './galaxyClient.service.js';
import * as journeyService from './journey.service.js';

// ─────────────────────────────────────────────────────────────────────────────
// Galaxy Health: the payment attached to a proposal, so GHI can convert it.
//
// The online order of things cannot carry the payment in the first proposal:
//
//   saveFullProposal  → GHI's proposal number            (collectionFlag N)
//   createOrder       → needs that proposal number (referenceNo) and gives the
//                       order id, which is the payment's reference
//   the buyer pays    → GHI's Collection callback marks the order CHARGED
//
// GHI convert only a proposal that carries its payment ("collectionFlag Y" and
// collectionPaymentDetails, Ragul D, GHI, 16 Dec 2026), and the payment must
// come before the policy starts (same mail). GHI's update (flag "U") answered
// CBOSRES-500 to every spec-shaped try (7 tries, 16 Dec 2026). What GHI accepted
// AND converted is a new saveFullProposal (flag "C") of the same proposal with:
//
//   * GHI's own flags (GALAXY_COLLECTION_PROPOSAL: tVC REJECT, issueQuoteFlag Y, str*)
//   * collectionFlag "Y" and collectionPaymentDetails:
//       currency INR, collectionRefNo = our createOrder order id,
//       collectionAmount = the order's amount in rupees ("3369"),
//       collectionSource "Online PG", collectionStatus "PENDING",
//       collectionDateTime = GHI's own paymentDate ("yyyy-MM-dd HH:mm:ss", IST)
//   * a new applicationNumberEntry1 (GHI refuse one already used)
//   * the policy starting the day after the payment, 00:00:00 (IST)
//
// That is the UAT proposal sent by hand on 16 Dec 2026, converted to a policy the same day. So:
//
//   1. rememberProposal  keeps each proposal GHI accept (the body as sent),
//                        under data/galaxy-payments/proposals (git-ignored,
//                        owner-only), until its payment is attached; at most
//                        PROPOSAL_KEEP_DAYS days (GHI accept a start date at
//                        most 7 days away).
//   2. planCollection    decides, from the CHARGED order and the kept proposal,
//                        whether and what to send. Pure.
//   3. sendCollectionProposal sends it once and reads GHI's answer. The answer's
//                        proposal number is the one GHI convert; the order keeps
//                        both (galaxyPayment.service.js, attachCollection).
//
// The proposal number changes: the order and GHI's payment still name the first
// one, the policy will be issued on the second. The policy callback matches
// either (galaxyPayment.service.js, ordersForProposal).
// ─────────────────────────────────────────────────────────────────────────────

/** How long a proposal is kept for its payment: GHI's start date may be at most 7 days away. */
export const PROPOSAL_KEEP_DAYS = 7;

const payCfg = () => config.galaxy.payment;
const proposalsDir = () => path.join(payCfg().storeDir, 'proposals');
const NAME_RE = /^[A-Za-z0-9_-]{1,80}$/;
const fileOf = (proposalNumber) => path.join(proposalsDir(),
  `${NAME_RE.test(proposalNumber) ? proposalNumber : crypto.createHash('sha256').update(proposalNumber).digest('hex')}.json`);

/** Written for the service's user only: a proposal is a person's KYC. */
function writePrivate(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tmp, file);
}

const first = (data) => (Array.isArray(data) ? data[0] : data) || null;
const text = (v) => (v === null || v === undefined || v === '' ? null : String(v));

/**
 * Keeps a proposal GHI accepted, as it was sent, for its payment to be attached
 * later. Only a new proposal without a payment (flag C, collectionFlag not Y).
 * Never throws: the proposal and the buyer's payment go ahead either way; the
 * order then says why its payment was not attached.
 */
export function rememberProposal(payload, data, now = new Date()) {
  try {
    const answer = first(data);
    const proposalNumber = text(answer?.proposalNumber);
    if (!proposalNumber || !payload || typeof payload !== 'object') return false;
    if ((payload.flag && payload.flag !== 'C') || payload.collectionFlag === 'Y') return false;
    writePrivate(fileOf(proposalNumber), {
      proposalNumber,
      refId: text(answer.refId),
      partyCode: text(answer.proposerPartyCode),
      savedAt: now.toISOString(),
      body: payload,
    });
    pruneProposals(now);
    return true;
  } catch (error) {
    logger.error(`saveFullProposal: proposal not kept for its payment (${error.message})`);
    return false;
  }
}

/** The kept proposal { proposalNumber, refId, partyCode, savedAt, body }, or null. */
export function readProposal(proposalNumber) {
  if (!proposalNumber) return null;
  try { return JSON.parse(fs.readFileSync(fileOf(String(proposalNumber)), 'utf8')); } catch { return null; }
}

/** Removes a kept proposal (once its payment is attached). */
export function forgetProposal(proposalNumber) {
  if (!proposalNumber) return;
  try { fs.rmSync(fileOf(String(proposalNumber)), { force: true }); } catch (error) {
    logger.warn(`kept proposal not removed (${error.message})`);
  }
}

/** Removes proposals kept longer than PROPOSAL_KEEP_DAYS. Never throws. */
export function pruneProposals(now = new Date()) {
  const limit = now.getTime() - PROPOSAL_KEEP_DAYS * 86400000;
  let names = [];
  try { names = fs.readdirSync(proposalsDir()).filter((f) => f.endsWith('.json')); } catch { return; }
  for (const name of names) {
    const file = path.join(proposalsDir(), name);
    try { if (fs.statSync(file).mtimeMs < limit) fs.rmSync(file, { force: true }); } catch { /* next */ }
  }
}

// ── The proposal to send ────────────────────────────────────────────────────

// GHI's collectionDateTime format, and the format of their Collection callback's
// paymentDate (IST): "2026-12-18 11:42:11".
const DATE_TIME_RE = /^(\d{4})-(\d{2})-(\d{2}) ([01]\d|2[0-3]):[0-5]\d:[0-5]\d$/;
const isoDay = (ms) => new Date(ms).toISOString().slice(0, 10);

/**
 * The policy period for a payment made at `paymentDateTime` (IST, GHI's format):
 * from the next day, 00:00:00, for one year. Null when it is not such a time.
 *   "2026-12-18 11:42:11" → { startDate "2026-12-19", endDate "2027-12-18" }
 */
export function policyPeriodAfter(paymentDateTime) {
  const m = DATE_TIME_RE.exec(String(paymentDateTime ?? ''));
  if (!m) return null;
  const [y, mo, d] = m.slice(1, 4).map(Number);
  if (isoDay(Date.UTC(y, mo - 1, d)) !== `${m[1]}-${m[2]}-${m[3]}`) return null; // 2026-02-30
  const start = new Date(Date.UTC(y, mo - 1, d + 1));
  const end = Date.UTC(start.getUTCFullYear() + 1, start.getUTCMonth(), start.getUTCDate() - 1);
  return { startDate: isoDay(start.getTime()), endDate: isoDay(end), startTime: '00:00:00' };
}

/** Rupees as GHI's collectionAmount, from our paise: "3369" (as GHI's own request), "3369.50". Null when not an amount. */
export function rupeesText(paise) {
  const n = Number(paise);
  if (!Number.isSafeInteger(n) || n <= 0) return null;
  return n % 100 === 0 ? String(n / 100) : (n / 100).toFixed(2);
}

/** A new 17-digit applicationNumberEntry1, like the site's (millisecond time + 4 digits). */
export function newApplicationNumber(now = Date.now()) {
  return `${now}${String(crypto.randomInt(10_000)).padStart(4, '0')}`;
}

const list = (v) => (Array.isArray(v) ? v : []);
const setIf = (obj, key, value) => {
  if (obj && typeof obj === 'object' && Object.prototype.hasOwnProperty.call(obj, key)) obj[key] = value;
};

/**
 * The saveFullProposal that carries the payment: the kept body with the new
 * policy period, a new application number, GHI's flags and the collection.
 * Only fields the kept body has are changed (dates), nothing personal is.
 */
export function collectionProposalBody(stored, { orderId, amount, dateTime, startDate, endDate, startTime = '00:00:00', applicationNumber }) {
  const body = structuredClone(stored);
  Object.assign(body, { refId: '', flag: 'C', proposalNumber: '', policyNumber: '' });
  setIf(body, 'policyInceptionDate', startDate);
  setIf(body, 'policyExpiryDate', endDate);
  for (const b of list(body.basicdetailAttribute)) {
    setIf(b, 'expectedPolicyStartDate', startDate);
    setIf(b, 'policyEffectiveTime', startTime);
    setIf(b, 'policyExpiryDate', endDate);
    if (b && typeof b === 'object') b.applicationNumberEntry1 = applicationNumber;
  }
  for (const r of list(body.relations)) setIf(r?.party, 'effectiveDate', startDate);
  for (const m of list(body.members)) {
    setIf(m, 'inceptionDate', startDate);
    setIf(m, 'expiryDate', endDate);
    setIf(m?.party, 'effectiveDate', startDate);
  }
  Object.assign(body, GALAXY_COLLECTION_PROPOSAL, { strProduct: body.productCode });
  body.collectionPaymentDetails = {
    currency: GALAXY_COLLECTION_DETAILS.currency,
    collectionRefNo: orderId,
    collectionAmount: amount,
    collectionSource: GALAXY_COLLECTION_DETAILS.collectionSource,
    collectionStatus: GALAXY_COLLECTION_DETAILS.collectionStatus,
    collectionDateTime: dateTime,
  };
  return body;
}

// A send that never finished (the process stopped mid-call) may be tried again after this.
const SENDING_STALE_MS = 10 * 60 * 1000;

/**
 * Whether the order's payment can be attached, and what to send. Reads only.
 *
 *   trigger "callback"  the first time (GHI's Collection callback just marked the
 *                       order paid): only an order with no collection record yet
 *   trigger "manual"    scripts/galaxy-attach-collection.js: also after not_sent,
 *                       failed, or a send that never finished
 *
 * Returns one of
 *   { refused }   nothing to do and nothing to record (not paid, already done)
 *   { notSent }   recorded on the order as not_sent, with this reason
 *   { send: true, body, applicationNumber, startDate, endDate, amount, dateTime }
 */
export function planCollection(order, stored, { trigger = 'callback', enabled = payCfg().attachCollection, now = Date.now() } = {}) {
  if (!order) return { refused: 'no such order' };
  if (order.status !== GALAXY_PAYMENT_STATUS.CHARGED) return { refused: `the order is ${order.status}, not paid (CHARGED)` };
  const existing = order.collection || null;
  if (existing?.status === 'attached') return { refused: `already attached (proposal ${existing.proposalNumber})` };
  if (trigger === 'callback' && existing) return { refused: `already handled (${existing.status})` };
  if (existing?.status === 'sending' && now - (Date.parse(existing.startedAt) || 0) < SENDING_STALE_MS) {
    return { refused: 'a send is in progress' };
  }

  const p = order.payment || {};
  // Only GHI's Collection callback says a payment was taken with an amount we checked
  // (galaxyPayment.service.js, collectionMismatch): nothing else is put in a proposal.
  if (String(p.functionCode || '').toUpperCase() !== 'COLLECTION' || String(p.ghiStatus || '').toUpperCase() !== 'SUCCESS'
    || !['callback', 'replay'].includes(p.via)) {
    return { notSent: 'the payment was not confirmed by GHI\'s Collection callback' };
  }
  const period = policyPeriodAfter(p.datetime);
  if (!period) return { notSent: 'GHI\'s payment time is not in the yyyy-MM-dd HH:mm:ss format' };
  const amount = rupeesText(order.amountPaise);
  if (!amount) return { notSent: 'the order has no amount' };
  if (!enabled) return { notSent: 'GX_COLLECTION_ATTACH is off' };
  if (!stored?.body) return { notSent: 'the proposal was not kept (made before this change, or on another server)' };
  if (stored.proposalNumber && order.proposalNumber && stored.proposalNumber !== order.proposalNumber) {
    return { notSent: 'the kept proposal is another proposal' };
  }
  if (stored.refId && order.refId && stored.refId !== order.refId) return { notSent: 'the kept proposal has another refId' };

  // A retry keeps its application number: GHI then refuse a second proposal
  // ("Application Number … already exists for proposal …") and name the first.
  const applicationNumber = existing?.applicationNumber || newApplicationNumber(now);
  const details = { orderId: order.orderId, amount, dateTime: p.datetime, ...period, applicationNumber };
  return { send: true, body: collectionProposalBody(stored.body, details), ...details };
}

// ── Sending it ──────────────────────────────────────────────────────────────

/** GHI's answer to the proposal with the payment: its new proposal and GHI's record of the collection. */
export function readCollectionAnswer(data) {
  const a = first(data);
  if (!a?.proposalNumber) return null;
  const coll = a.collResponse || {};
  const net = Number(a?.pemiumDetails?.premiumDetails?.[0]?.netPremium);
  return {
    proposalNumber: String(a.proposalNumber),
    refId: text(a.refId),
    partyCode: text(a.proposerPartyCode),
    policyStatus: text(a.policyStatus),
    collectionNumber: text(coll.collectionNumber),
    voucherNumber: text(coll.voucherNumber),
    receiptAmount: text(coll.receiptAmount),
    premium: Number.isFinite(net) ? net : null,
  };
}

/**
 * Why GHI refused, from the error the client threw: GHI's code, its errorDesc
 * (inside the 4xx body our client keeps), the requestUID GHI support asks for,
 * and whether trying again later can help.
 */
export function ghiFailureOf(error) {
  const d = error?.details || {};
  let errorDesc = d.errorDesc || null;
  if (!errorDesc && typeof d.body === 'string') {
    try { errorDesc = JSON.parse(d.body)?.results?.[0]?.errorDesc || null; } catch {
      errorDesc = /"errorDesc"\s*:\s*"([^"]*)"/.exec(d.body)?.[1] || null; // a body cut at 400 characters
    }
  }
  const code = error?.code || 'INTERNAL_ERROR';
  const httpStatus = Number(d.httpStatus) || null;
  return {
    code,
    ghiStatusCode: text(d.ghiStatusCode || d.statusCode),
    errorDesc: errorDesc || (error?.galaxy ? error.message : 'unexpected error'),
    requestUID: text(d.requestUID),
    httpStatus,
    // No answer, no key today, or GHI's own 5xx: the same body may go through later.
    retryable: ['TIMEOUT_ERROR', 'CONFIG_ERROR'].includes(code) || (httpStatus !== null && httpStatus >= 500)
      || /CBOSRES-500/.test(String(d.ghiStatusCode || '')) || (code === 'UPSTREAM_ERROR' && !httpStatus && !d.ghiStatusCode),
  };
}

// GHI's refusal of an application number already used: our earlier try went through.
// GHI's words, 15 Dec 2026: "Application Number <number> already exists for proposal Q<number>".
const DUPLICATE_APPLICATION_RE = /Application Number (\d+) already exists for proposal ([A-Za-z0-9][A-Za-z0-9_-]*)/i;

/**
 * Sends the planned proposal once (galaxyClient retries only GHI's 502/503/504
 * and network failures; a repeat is refused by GHI, the application number and
 * the payment reference being single-use). Audited masked, like every GHI call.
 *
 * @returns {{ attached: true, answer, requestUID, ms, note? } | { attached: false, failure, ms }}
 */
export async function sendCollectionProposal(plan) {
  const startedAt = Date.now();
  const client = galaxyClient();
  let res;
  try {
    res = await client.call({ operation: 'saveProposal', payload: plan.body });
  } catch (error) {
    const failure = ghiFailureOf(error);
    void audit(client, plan, startedAt, { error, failure });
    const duplicate = DUPLICATE_APPLICATION_RE.exec(failure.errorDesc || '');
    if (duplicate && duplicate[1] === plan.applicationNumber) {
      return {
        attached: true, ms: Date.now() - startedAt, requestUID: failure.requestUID,
        answer: { proposalNumber: duplicate[2], refId: null, partyCode: null, policyStatus: null, collectionNumber: null, voucherNumber: null, receiptAmount: null, premium: null },
        note: 'GHI already had this proposal from an earlier try',
      };
    }
    return { attached: false, failure, ms: Date.now() - startedAt };
  }
  void audit(client, plan, startedAt, { res });
  const answer = readCollectionAnswer(res.data);
  if (!answer) {
    return {
      attached: false, ms: Date.now() - startedAt,
      failure: { code: 'PARSE_ERROR', ghiStatusCode: text(res.statusCode), errorDesc: 'GHI\'s answer has no proposal number', requestUID: text(res.requestUID), httpStatus: 200, retryable: false },
    };
  }
  return { attached: true, answer, requestUID: text(res.requestUID), ms: Date.now() - startedAt };
}

// One audit row, masked (a proposal is a person's KYC). Never throws.
function audit(client, plan, startedAt, { res, error, failure }) {
  try {
    return journeyService.recordStandaloneApiCall({
      journeyId: null,
      apiName: GALAXY_API_NAMES.collectionProposal,
      httpMethod: 'POST',
      endpointUrl: client.urlFor('saveProposal'),
      status: error ? 'FAILED' : 'SUCCESS',
      httpStatus: error ? failure.httpStatus : 200,
      durationMs: Date.now() - startedAt,
      requestPayload: maskPersonalData(plan.body),
      responsePayload: maskPersonalData(res ? res.data : null),
      errorCode: error ? failure.code : null,
      errorMessage: error ? failure.errorDesc : null,
      correlationId: (res ? res.requestUID : failure.requestUID) || null,
    }).catch(() => {});
  } catch {
    return undefined;
  }
}
