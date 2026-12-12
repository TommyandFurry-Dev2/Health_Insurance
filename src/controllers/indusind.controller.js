import fs from 'node:fs';
import path from 'node:path';

import config, { missingIndusindVariables, missingIndusindReturnVariables } from '../config/env.js';
import * as indusindApi from '../services/indusindApi.service.js';
import * as sessions from '../services/indusindSessions.service.js';
import * as purchaseStore from '../services/indusindPurchaseStore.service.js';
import { lookupPincode, pincodeMasterStatus } from '../services/indusindPincode.service.js';
import { purchaseStoreStatus } from '../services/healthPurchase.service.js';
import * as journeyService from '../services/journey.service.js';
import { observe } from '../services/policyRecorder.service.js';
import { INDUSIND_BUYER, INDUSIND_ISSUED } from '../services/policyAdapters.js';
import {
  INDUSIND_API_NAMES, INDUSIND_PROVIDER, INDUSIND_PATH_PREFIX, INDUSIND_PRODUCTS, INDUSIND_MASTERS,
  INDUSIND_GENDER, INDUSIND_MARITAL_STATUS, INDUSIND_RELATIONSHIP, INDUSIND_FLOATER_RELATIONSHIPS,
  INDUSIND_NOMINEE_RELATIONSHIP, INDUSIND_COVER_TYPE, INDUSIND_BUSINESS_TYPE, INDUSIND_TENURES,
  INDUSIND_INFINITY_FREE_ADDON,
} from '../constants/indusind.constants.js';
import {
  indusindError, notFoundError, maskIndusind, withoutCredentials, isPlainObject, text, shortRef,
  indusindLog as logger,
} from '../helpers/indusind.helper.js';

// ─────────────────────────────────────────────────────────────────────────────
// IndusInd General (Health Infinity 2824, Health Gain 2888) endpoints.
//
// Pass-throughs in the sense the other direct insurers' are: the website sends
// IndusInd's own request body; services/indusindApi.service.js checks it, adds
// this channel's credentials and returns IndusInd's answer without them.
//
// ── Envelope ────────────────────────────────────────────────────────────────
// Success:  { ok, provider:'indusind', operation, data, meta:{ traceId, correlationId } }
// Failure:  { ok:false, error:{ code, message, provider, details } }
//
// ── Persistence, three places, none of which can fail a call ────────────────
//   api_transactions        every call, masked (recordStandaloneApiCall)
//   health purchase store   indusindPurchaseStore.service.js (migration 015)
//   My Policies             observe() with INDUSIND_BUYER / INDUSIND_ISSUED
// and the small session files of indusindSessions.service.js, which the
// payment and KYC legs need to work at all.
// ─────────────────────────────────────────────────────────────────────────────

function respondWithError(res, error) {
  return res.status(error.indusind ? error.status : 500).json({
    ok: false,
    error: {
      code: error.code || 'INTERNAL_ERROR',
      message: error.message,
      provider: error.provider === undefined ? INDUSIND_PROVIDER : error.provider,
      details: error.details || null,
    },
  });
}

function envelope(operation, data, exchange = null) {
  return {
    ok: true,
    provider: INDUSIND_PROVIDER,
    operation,
    data,
    meta: { traceId: data?.traceId ?? null, correlationId: exchange?.correlationId ?? null },
  };
}

const withoutQuery = (url) => (url ? String(url).split('?')[0] : null);

// One audit row per call, success or failure. Never throws (safeSave). The
// request and response are stripped of the channel's credentials and masked.
function audit({
  req, apiName, startedAt, exchange = null, error = null,
  httpMethod = 'POST', httpStatus = null, endpointUrl = null, requestPayload, responsePayload, correlationId = null,
}) {
  return journeyService.recordStandaloneApiCall({
    journeyId: req.journeyId || null,
    apiName,
    httpMethod: exchange?.method || httpMethod,
    endpointUrl: withoutQuery(exchange?.url || endpointUrl),
    status: error ? 'FAILED' : 'SUCCESS',
    httpStatus: exchange?.status || error?.details?.httpStatus || httpStatus || null,
    durationMs: Date.now() - startedAt,
    requestPayload: maskIndusind(withoutCredentials(requestPayload !== undefined ? requestPayload : (exchange?.request ?? null))),
    responsePayload: maskIndusind(withoutCredentials(responsePayload !== undefined ? responsePayload : (exchange?.response ?? error?.details ?? null))),
    errorCode: error ? (error.code || 'INTERNAL_ERROR') : null,
    errorMessage: error ? error.message : null,
    correlationId: correlationId || exchange?.correlationId || error?.details?.correlationId || null,
  });
}

// ── Quote ───────────────────────────────────────────────────────────────────

function quoteCall(apiName, operation, call) {
  return async (req, res) => {
    const startedAt = Date.now();
    try {
      const { data, exchange } = await call(req.body);
      void audit({ req, apiName, startedAt, exchange });
      void purchaseStore.recordQuote({ apiName, exchange, data });
      return res.status(200).json(envelope(operation, data, exchange));
    } catch (error) {
      void audit({ req, apiName, startedAt, exchange: error.exchange, error });
      void purchaseStore.recordQuote({ apiName, exchange: error.exchange, error });
      return respondWithError(res, error);
    }
  };
}

export const infinityCoverage = quoteCall(INDUSIND_API_NAMES.COVERAGE, 'coverage', (body) => indusindApi.coverage('INFINITY', body));
export const infinityPremium = quoteCall(INDUSIND_API_NAMES.PREMIUM, 'premium', (body) => indusindApi.premium('INFINITY', body));
export const gainPremium = quoteCall(INDUSIND_API_NAMES.PREMIUM, 'premium', (body) => indusindApi.premium('GAIN', body));

// ── Proposal ────────────────────────────────────────────────────────────────

function proposalCall(productKey) {
  return async (req, res) => {
    const startedAt = Date.now();
    const body = req.body;
    let result;
    try {
      result = await indusindApi.proposal(productKey, body);
    } catch (error) {
      void audit({ req, apiName: INDUSIND_API_NAMES.PROPOSAL, startedAt, exchange: error.exchange, error });
      void purchaseStore.recordProposal({ req, body, exchange: error.exchange, error });
      return respondWithError(res, error);
    }
    const { data, exchange } = result;
    void audit({ req, apiName: INDUSIND_API_NAMES.PROPOSAL, startedAt, exchange, correlationId: data.proposalNo });
    void purchaseStore.recordProposal({ req, body, exchange, data });
    void observe({ apiName: INDUSIND_BUYER, requestPayload: body, responsePayload: data });

    // The amount a payment session will charge: IndusInd's FinalPremium, kept here.
    try {
      sessions.rememberProposal({
        proposalNo: data.proposalNo,
        product: productKey,
        finalPremium: data.premium.finalPremium,
        referred: Boolean(data.referral?.length),
        policyStartDate: text(body?.Policy?.PolicyStartDate) || null,
        policyEndDate: text(body?.Policy?.PolicyEndDate) || null,
      });
    } catch (error) {
      logger.warn(`proposal ${shortRef(data.proposalNo)} not kept for payment: ${error.message}`);
      return respondWithError(res, indusindError(
        `IndusInd created proposal ${data.proposalNo}, but this server could not keep it for payment. Please contact support with the proposal number.`,
        { status: 500, code: 'STORE_ERROR', provider: null, details: { proposalNo: data.proposalNo } },
      ));
    }
    return res.status(200).json(envelope('proposal', data, exchange));
  };
}

export const infinityProposal = proposalCall('INFINITY');
export const gainProposal = proposalCall('GAIN');

// ── KYC ─────────────────────────────────────────────────────────────────────

/**
 * POST /indusind/ckyc — Verify_CKYC_Details with our UNIQUEID. Answers the
 * verdict and a kycToken the website keeps: the payment session needs it, and
 * /indusind-kyc-return reads the document-upload result with it.
 */
export async function ckyc(req, res) {
  const startedAt = Date.now();
  const body = isPlainObject(req.body) ? req.body : {};
  let started;
  try {
    started = sessions.startKyc({ frontendReturnUrl: body.frontendReturnUrl || null });
  } catch (error) {
    return respondWithError(res, error);
  }
  try {
    const { data, exchange } = await indusindApi.verifyCkyc(body, { uniqueId: started.uniqueId });
    sessions.recordCkycResult(started.uniqueId, { data, pan: text(body.PAN) || null });
    const logged = purchaseStore.ckycExchangeForLog(exchange);
    void audit({ req, apiName: INDUSIND_API_NAMES.CKYC, startedAt, exchange: logged, correlationId: started.uniqueId });
    void purchaseStore.recordCkyc({ uniqueId: started.uniqueId, exchange, data });
    return res.status(200).json(envelope('ckyc', { ...data, kycToken: started.token }, exchange));
  } catch (error) {
    const logged = purchaseStore.ckycExchangeForLog(error.exchange);
    void audit({ req, apiName: INDUSIND_API_NAMES.CKYC, startedAt, exchange: logged, error, correlationId: started.uniqueId });
    void purchaseStore.recordCkyc({ uniqueId: started.uniqueId, exchange: error.exchange, error });
    return respondWithError(res, error);
  }
}

const NEUTRAL_KYC_TEXT = [
  'You have returned from the IndusInd General KYC page.',
  '',
  'We could not match this KYC to an application on our website here.',
  'Go back to the Tommy & Furry website to continue your IndusInd Health application.',
].join('\n');

const NEUTRAL_PAYMENT_TEXT = [
  'You have returned from the IndusInd General payment page.',
  '',
  'We could not confirm the status of this payment here. Please do not pay again yet.',
  'Go back to the Tommy & Furry website to check your IndusInd Health application, or contact us with your proposal number.',
].join('\n');

const sendNeutralPage = (res, body) => res.status(200).type('text/plain').send(body);

/** The form/query fields of a return, as one flat object of strings. */
function returnFields(req) {
  const out = {};
  for (const source of [req.query, req.body]) {
    if (!isPlainObject(source)) continue;
    for (const [k, v] of Object.entries(source)) out[k] = Array.isArray(v) ? text(v[0]) : text(v);
  }
  return out;
}

const RETURN_FIELD_NAME = /^[\w .-]{1,40}$/;
// The shape startKyc gives a UNIQUEID ("TF" + time + random). Anything else a
// return names is not echoed into the log.
const OUR_UNIQUEID = /^TF[A-Z0-9]{12,30}$/;

/**
 * How a KYC return arrived, for the logs: content type, declared size, whether
 * a body parser read anything, and the field names. Never a value: the
 * post-back is a person's KYC record. IndusInd don't document the format, so
 * this is what tells a return in an unread format (multipart/form-data,
 * text/plain…) from one that never came.
 */
function kycReturnReceived(req, fields) {
  const length = Number.parseInt(req.get('content-length') ?? '', 10);
  return {
    contentType: text(req.get('content-type')).slice(0, 100) || null,
    bodyBytes: Number.isFinite(length) ? length : null,
    bodyRead: isPlainObject(req.body) && Object.keys(req.body).length > 0,
    fieldNames: Object.keys(fields).slice(0, 40)
      .map((k) => String(k).trim())
      .map((k) => (RETURN_FIELD_NAME.test(k) ? k : '[unusual name]')),
  };
}

/**
 * ALL /indusind/kyc/return — IndusInd's document-upload page (Endpoint 2)
 * posting its result, through the buyer's browser. Recorded against our
 * UNIQUEID; the buyer is sent on (303) with nothing in the URL.
 */
export function kycReturn(req, res) {
  const startedAt = Date.now();
  const fields = returnFields(req);
  const uniqueId = text(sessions.kycReturnFields(fields).uniqueid) || null;
  const received = kycReturnReceived(req, fields);
  let outcome = { record: null, page: null };
  try {
    outcome = sessions.recordKycReturn(fields);
  } catch (error) {
    logger.warn(`kyc return not recorded: ${error.message}`);
  }
  const httpStatus = outcome.page ? 303 : 200;

  const arrived = `kyc return: ${req.method} ${received.contentType || '(no content type)'}, `
    + `${received.bodyBytes ?? '?'} bytes, fields [${received.fieldNames.join(', ')}]`;
  const shownId = uniqueId && OUR_UNIQUEID.test(uniqueId) ? uniqueId : (uniqueId ? '[not a UNIQUEID]' : 'none');
  if (outcome.record) logger.info(`${arrived} → UNIQUEID ${shownId} recorded as ${outcome.record.status}`);
  else logger.warn(`${arrived} → not matched to a KYC this server started (UNIQUEID ${shownId})`);

  void purchaseStore.recordKycReturn({
    uniqueId, record: outcome.record, fields, received, httpMethod: req.method, httpStatus, durationMs: Date.now() - startedAt,
  });
  void audit({
    req, apiName: INDUSIND_API_NAMES.KYC_RETURN, startedAt, httpMethod: req.method, httpStatus,
    endpointUrl: config.indusind.kycReturnUrl, correlationId: uniqueId,
    requestPayload: { received, fields: purchaseStore.kycReturnForLog(fields) },
    responsePayload: { recorded: Boolean(outcome.record), status: outcome.record?.status ?? null },
    error: outcome.record ? null : { code: 'UNKNOWN_UNIQUEID', message: 'KYC return for a UNIQUEID this server did not issue (or expired)' },
  });
  if (outcome.page) return res.redirect(303, outcome.page);
  return sendNeutralPage(res, NEUTRAL_KYC_TEXT);
}

// GET /indusind/kyc/result/:token — what /indusind-kyc-return reads.
export function kycResult(req, res) {
  const data = sessions.kycResult(req.params.token);
  if (!data) return respondWithError(res, notFoundError('No IndusInd KYC for that token on this server (or it has expired).'));
  return res.status(200).json(envelope('kycResult', data));
}

// ── Payment ─────────────────────────────────────────────────────────────────

/**
 * POST /indusind/payment/session { proposalNo, kycToken, panNo?, frontendReturnUrl? }
 * → { paymentUrl, method:'GET', token }. The amount is the proposal's
 * FinalPremium as IndusInd answered it; the browser cannot choose it.
 */
export function paymentSession(req, res) {
  const startedAt = Date.now();
  const body = isPlainObject(req.body) ? req.body : {};
  const proposalNo = text(body.proposalNo);
  try {
    const session = sessions.createPaymentSession({
      proposalNo, kycToken: body.kycToken, panNo: body.panNo || '', frontendReturnUrl: body.frontendReturnUrl || null,
    });
    const summary = {
      sessionId: session.sessionId, proposalNo: session.proposalNo, amount: session.amount,
      isDocumentUpload: session.isDocumentUpload, isForm60: session.isForm60,
    };
    // The URL carries the subscription key and userID: never logged, only its path.
    void audit({
      req, apiName: INDUSIND_API_NAMES.PAYMENT_SESSION, startedAt, httpMethod: 'GET', endpointUrl: session.paymentUrl,
      requestPayload: { proposalNo }, responsePayload: summary, correlationId: session.proposalNo,
    });
    void purchaseStore.recordPaymentSession({ session, paymentUrl: session.paymentUrl, frontendReturnUrl: body.frontendReturnUrl || null });
    return res.status(200).json(envelope('paymentSession', {
      ...summary, paymentUrl: session.paymentUrl, method: session.method, token: session.token,
    }));
  } catch (error) {
    void audit({
      req, apiName: INDUSIND_API_NAMES.PAYMENT_SESSION, startedAt, httpMethod: 'GET',
      endpointUrl: config.indusind.baseUrl, requestPayload: { proposalNo }, responsePayload: null, error, correlationId: proposalNo || null,
    });
    return respondWithError(res, error);
  }
}

/**
 * ALL /indusind/payment/return?Output=Status|PolicyNumber|TransactionNumber|
 * Optional|Gateway|ProposalNo|TxnStatus| — the buyer's browser after the
 * payment page. Recorded, never believed; the buyer is sent on (303) to the
 * page their session named, with nothing in the URL. A dead end here is a
 * buyer who paid and sees an error, so it never answers an error page.
 */
export function paymentReturn(req, res) {
  const startedAt = Date.now();
  const raw = returnFields(req).Output || '';
  let outcome = { page: null, output: null, session: null };
  try {
    outcome = sessions.recordPaymentReturn(raw);
  } catch (error) {
    logger.warn(`payment return not recorded: ${error.message}`);
  }
  void purchaseStore.recordPaymentReturn({ output: outcome.output, session: outcome.session, rawOutput: raw });
  void audit({
    req, apiName: INDUSIND_API_NAMES.PAYMENT_RETURN, startedAt, httpMethod: req.method,
    endpointUrl: config.indusind.paymentReturnUrl, correlationId: outcome.output?.proposalNo || null,
    requestPayload: outcome.output || { output: raw.slice(0, 300) },
    responsePayload: { recorded: Boolean(outcome.session), redirected: Boolean(outcome.page) },
    error: outcome.output && outcome.session ? null : {
      code: outcome.output ? 'UNKNOWN_PROPOSAL' : 'UNREADABLE_OUTPUT',
      message: outcome.output ? 'Output for a ProposalNo with no payment session on this server' : 'Output missing or not in the documented form',
    },
  });
  if (outcome.page) return res.redirect(303, outcome.page);
  return sendNeutralPage(res, NEUTRAL_PAYMENT_TEXT);
}

/**
 * GET /indusind/payment/result/:token[?refresh=1] — what /indusind-return
 * reads. Asks IndusInd's ProposalStatus while the policy is unconfirmed; a
 * PolicyNumber there is the confirmation (status 'issued').
 */
export async function paymentResult(req, res) {
  const startedAt = Date.now();
  let result;
  try {
    result = await sessions.paymentResult(req.params.token, { refresh: req.query.refresh === '1' });
  } catch (error) {
    return respondWithError(res, error);
  }
  if (!result) return respondWithError(res, notFoundError('No IndusInd payment session for that token on this server (or it has expired).'));

  const { data, exchange, newlyIssued, session, checkError, statusData } = result;
  if (exchange || checkError) {
    void audit({
      req, apiName: INDUSIND_API_NAMES.PROPOSAL_STATUS, startedAt, exchange, error: checkError,
      correlationId: session.proposalNo,
    });
    const last = session.returns[session.returns.length - 1];
    void purchaseStore.recordStatusCheck({
      session, exchange, error: checkError, data: statusData, lastReturnFailed: Boolean(last && !last.success),
    });
  }
  if (newlyIssued) {
    void observe({ apiName: INDUSIND_ISSUED, responsePayload: { proposalNo: session.proposalNo, policyNumber: data.policyNumber } });
    // The schedule, fetched once now so it is stored before anyone asks for it.
    void keepSchedule(req, session, data.policyNumber).catch((error) => {
      logger.warn(`schedule for ${shortRef(data.policyNumber)} not kept yet: [${error.code || 'ERROR'}] ${error.message}`);
    });
  }
  return res.status(200).json(envelope('paymentResult', data));
}

/** DownloadScheduleLink → the PDF behind it, audited, and kept in the purchase store. */
async function keepSchedule(req, session, policyNumber) {
  let startedAt = Date.now();
  let link;
  try {
    const { data, exchange } = await indusindApi.scheduleLink(policyNumber);
    void audit({ req, apiName: INDUSIND_API_NAMES.SCHEDULE, startedAt, exchange, correlationId: policyNumber });
    void purchaseStore.recordScheduleCall({ policyNumber, exchange });
    link = data.downloadLink;
  } catch (error) {
    void audit({ req, apiName: INDUSIND_API_NAMES.SCHEDULE, startedAt, exchange: error.exchange, error, correlationId: policyNumber });
    void purchaseStore.recordScheduleCall({ policyNumber, exchange: error.exchange, error });
    throw error;
  }
  startedAt = Date.now();
  try {
    const { bytes, host } = await indusindApi.downloadSchedulePdf(link);
    // The link carries a token: only its host is recorded.
    void audit({
      req, apiName: INDUSIND_API_NAMES.POLICY_PDF, startedAt, httpMethod: 'GET', endpointUrl: `https://${host}`,
      requestPayload: { policyNumber }, responsePayload: { bytes: bytes.length }, correlationId: policyNumber,
    });
    await purchaseStore.recordSchedule({ proposalNo: session.proposalNo, policyNumber, bytes });
    return bytes;
  } catch (error) {
    void audit({
      req, apiName: INDUSIND_API_NAMES.POLICY_PDF, startedAt, httpMethod: 'GET', endpointUrl: null,
      requestPayload: { policyNumber }, responsePayload: null, error, correlationId: policyNumber,
    });
    throw error;
  }
}

/**
 * GET /indusind/payment/result/:token/document — the issued policy's
 * schedule PDF: from the purchase store when kept, else from IndusInd (and
 * then kept).
 */
export async function paymentDocument(req, res) {
  const session = sessions.sessionForToken(req.params.token);
  if (!session) return respondWithError(res, notFoundError('No IndusInd payment session for that token on this server (or it has expired).'));
  const policyNumber = session.outcome?.issued ? session.outcome.policyNumber : null;
  if (!policyNumber) {
    return respondWithError(res, indusindError('The policy is not confirmed as issued yet.', { status: 409, code: 'NOT_ISSUED', provider: null }));
  }
  try {
    const bytes = (await purchaseStore.storedSchedule(policyNumber)) || (await keepSchedule(req, session, policyNumber));
    const safeName = String(policyNumber).replace(/[^A-Za-z0-9_-]/g, '');
    return res.status(200)
      .set('Content-Type', 'application/pdf')
      .set('Content-Disposition', `attachment; filename="IndusInd-${safeName}.pdf"`)
      .set('Cache-Control', 'no-store')
      .send(bytes);
  } catch (error) {
    return respondWithError(res, error);
  }
}

// ── Reference data ──────────────────────────────────────────────────────────

// GET /indusind/masters — the kit's masters, as the website needs them to build a body.
export function masters(req, res) {
  const products = Object.fromEntries(Object.values(INDUSIND_PRODUCTS).map((p) => [p.key, {
    name: p.name,
    productCode: p.productCode,
    ...(p.planIds ? { planIds: p.planIds, sumInsured: p.sumInsured } : {}),
    ...(p.plans ? { plans: p.plans } : {}),
    hasCoverageApi: Boolean(p.paths.coverage),
  }]));
  return res.status(200).json(envelope('masters', {
    products,
    gender: INDUSIND_GENDER,
    maritalStatus: INDUSIND_MARITAL_STATUS,
    relationship: INDUSIND_RELATIONSHIP,
    floaterRelationships: INDUSIND_FLOATER_RELATIONSHIPS,
    nomineeRelationship: INDUSIND_NOMINEE_RELATIONSHIP,
    coverType: INDUSIND_COVER_TYPE,
    businessType: INDUSIND_BUSINESS_TYPE,
    tenures: INDUSIND_TENURES,
    infinityFreeAddon: INDUSIND_INFINITY_FREE_ADDON,
    occupations: INDUSIND_MASTERS.occupations,
    states: INDUSIND_MASTERS.states,
    gainPlanSumInsured: INDUSIND_MASTERS.gainPlanSumInsured,
  }));
}

// GET /indusind/pincode/:pin — StateID / DistrictID / CityID (503 until a master is configured).
export function pincode(req, res) {
  try {
    return res.status(200).json(envelope('pincode', { pincode: req.params.pin, matches: lookupPincode(req.params.pin) }));
  } catch (error) {
    return respondWithError(res, error);
  }
}

// ── Config ──────────────────────────────────────────────────────────────────

function storeDirWritable() {
  try {
    const dir = path.resolve(config.indusind.storeDir);
    fs.mkdirSync(dir, { recursive: true });
    fs.accessSync(dir, fs.constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * GET /indusind/config/test — what this process would need to reach IndusInd
 * and take a payment. 503 while anything required is missing, naming it.
 * Prints no values: names, the host and yes/no.
 */
export function testConfig(req, res) {
  const missing = missingIndusindVariables();
  const missingReturns = missingIndusindReturnVariables();
  let host = null;
  try { host = config.indusind.baseUrl ? new URL(config.indusind.baseUrl).host : null; } catch { host = 'invalid INDUSIND_BASE_URL'; }
  const writable = storeDirWritable();
  const ready = missing.length === 0 && missingReturns.length === 0 && writable;
  return res.status(ready ? 200 : 503).json({
    ok: ready,
    provider: INDUSIND_PROVIDER,
    environment: config.indusind.environment,
    configured: missing.length === 0,
    missing: [...missing, ...missingReturns],
    routes: `${INDUSIND_PATH_PREFIX}/*`,
    upstreamHost: host,
    subscriptionKeyHeader: config.indusind.subscriptionKeyHeader,
    ckycSubscriptionKeyHeader: config.indusind.ckycSubscriptionKeyHeader,
    secureAuthToken: config.indusind.secureAuthToken ? 'set' : 'not set (AuthToken is sent)',
    frontendReturnPages: {
      payment: config.indusind.frontendReturnUrl ? 'set' : 'not set',
      kyc: config.indusind.frontendKycReturnUrl ? 'set' : 'not set',
      allowedOrigins: config.indusind.frontendReturnOrigins.length,
    },
    pincodeMaster: pincodeMasterStatus(),
    documentHosts: config.indusind.documentHosts,
    sessionStore: { writable },
    purchaseStore: purchaseStoreStatus(),
  });
}
