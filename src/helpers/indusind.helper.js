import { create } from 'xmlbuilder2';
import { XMLParser } from 'fast-xml-parser';

import config from '../config/env.js';
import { INDUSIND_PROVIDER, INDUSIND_OUTPUT_FIELDS, INDUSIND_OUTPUT_STATUS } from '../constants/indusind.constants.js';
import { maskForStore, MASK } from './healthMask.helper.js';

// ─────────────────────────────────────────────────────────────────────────────
// IndusInd General — the small pieces either side of the wire.
//
//   * indusindError and the typed factories  the failure this integration throws
//   * requireFields / getPath / isEmpty      payload guards
//   * withCredentials / withoutCredentials   UserID, SourceSystemID, AuthToken in;
//                                            and out again before a response leaves
//   * readErrorMessages                      IndusInd's ErrorMessages block
//   * parseOutput                            the payment page's Output=1|…|
//   * scheduleRequestXml / parseScheduleXml  DownloadScheduleLink (XML)
//   * proposalStatusRequestXml               ProposalStatusForEndorsement (XML in)
//   * maskIndusind                           masked copies for audit rows
//
// The envelope the controller answers with is the one the other direct
// insurers use: { ok, provider, operation, data, meta } and
// { ok:false, error:{ code, message, provider, details } }.
// ─────────────────────────────────────────────────────────────────────────────

/**
 *   status   — the HTTP status the controller answers with
 *   code     — machine-readable, stable across message rewording
 *   provider — 'indusind', or null for a local validation failure
 *   details  — what the caller needs in order to act (never a credential)
 */
function indusindError(message, {
  status = 502, code = 'UPSTREAM_ERROR', provider = INDUSIND_PROVIDER, details = null, cause = null,
} = {}) {
  const error = new Error(message);
  error.status = status;
  error.code = code;
  error.provider = provider;
  error.details = details;
  error.indusind = true;
  if (cause) error.cause = cause;
  return error;
}

const validationError = (message, details = null) =>
  indusindError(message, { status: 400, code: 'VALIDATION_ERROR', provider: null, details });
const upstreamError = (message, { details = null, cause = null } = {}) =>
  indusindError(message, { status: 502, code: 'UPSTREAM_ERROR', details, cause });
const timeoutError = (message, { details = null, cause = null } = {}) =>
  indusindError(message, { status: 504, code: 'TIMEOUT_ERROR', details, cause });
const parseError = (message, { details = null, cause = null } = {}) =>
  indusindError(message, { status: 502, code: 'PARSE_ERROR', details, cause });
const configError = (message, { details = null } = {}) =>
  indusindError(message, { status: 503, code: 'CONFIG_ERROR', details });
const notFoundError = (message, details = null) =>
  indusindError(message, { status: 404, code: 'NOT_FOUND', provider: null, details });
// IndusInd answered, and the answer is a refusal (ErrorMessages.ErrMessages).
// 422: the request reached them and was rejected on its content.
const rejectedError = (message, details = null) =>
  indusindError(message, { status: 422, code: 'INDUSIND_REJECTED', details });

// A timeout, a network failure or a 5xx may pass on a later try.
function isTransient(e) {
  if (e?.code === 'TIMEOUT_ERROR') return true;
  if (e?.code !== 'UPSTREAM_ERROR' || !e.details) return false;
  return Number(e.details.httpStatus) >= 500 || 'errorCode' in e.details;
}

// ── Payload guards ──────────────────────────────────────────────────────────

function getPath(obj, path) {
  return path.split('.').reduce((acc, k) => (acc == null ? acc : acc[k]), obj);
}

function isEmpty(v) {
  return v === undefined || v === null || (typeof v === 'string' && v.trim() === '');
}

/** Throws VALIDATION_ERROR naming every empty dot-path in `fields`. */
function requireFields(obj, fields, context = 'request') {
  const missing = fields.filter((path) => isEmpty(getPath(obj, path)));
  if (missing.length) {
    throw validationError(`Missing required field(s) for ${context}: ${missing.join(', ')}`, { context, missing });
  }
}

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

/** dd/MM/yyyy, the catalogues' date format ("All Date format dd/MM/yyyy"). */
const DD_MM_YYYY = /^(0[1-9]|[12]\d|3[01])\/(0[1-9]|1[0-2])\/\d{4}$/;

function isDdMmYyyy(value) {
  if (!DD_MM_YYYY.test(String(value ?? ''))) return false;
  const [d, m, y] = String(value).split('/').map(Number);
  const date = new Date(Date.UTC(y, m - 1, d));
  return date.getUTCFullYear() === y && date.getUTCMonth() === m - 1 && date.getUTCDate() === d;
}

/** 'dd/MM/yyyy' → 'yyyy-MM-dd', or null. */
function isoFromDdMmYyyy(value) {
  if (!isDdMmYyyy(value)) return null;
  const [d, m, y] = String(value).split('/');
  return `${y}-${m}-${d}`;
}

// ── Credentials ─────────────────────────────────────────────────────────────

const CREDENTIAL_KEYS = ['UserID', 'SourceSystemID', 'AuthToken', 'SecureAuthToken'];

/**
 * The caller's body with this channel's UserID / SourceSystemID / AuthToken
 * set on it, always overriding whatever the caller sent: a browser never
 * chooses whose credentials a call goes out under.
 */
function withCredentials(body) {
  const { userId, sourceSystemId, authToken } = config.indusind;
  return { ...body, UserID: userId, SourceSystemID: sourceSystemId, AuthToken: authToken };
}

/**
 * IndusInd echo the request's credentials in their answers (every Gain
 * response carries UserID, SourceSystemID and AuthToken). They never reach
 * the browser: removed at every depth.
 */
function withoutCredentials(value, depth = 0) {
  if (depth > 12) return value;
  if (Array.isArray(value)) return value.map((v) => withoutCredentials(v, depth + 1));
  if (!isPlainObject(value)) return value;
  const out = {};
  for (const [k, v] of Object.entries(value)) {
    if (CREDENTIAL_KEYS.includes(k)) continue;
    out[k] = withoutCredentials(v, depth + 1);
  }
  return out;
}

// ── IndusInd's ErrorMessages block ──────────────────────────────────────────

const text = (v) => (v === null || v === undefined ? '' : String(v).replace(/\r\n/g, '\n').trim());

/**
 * { errors, errorCode, referral } from a response's ErrorMessages, as every
 * sample answer carries it:
 *   ErrMessages      a refusal ("" or null when there is none)
 *   ErrorCode        alongside it
 *   ReferalMessages  the proposal is created but referred to tele-underwriting
 *                    (the kit's NSTP samples): not a failure
 */
function readErrorMessages(response) {
  const block = isPlainObject(response?.ErrorMessages) ? response.ErrorMessages : {};
  const list = (v) => (Array.isArray(v) ? v.map(text) : [text(v)]).flatMap((s) => s.split('\n')).map((s) => s.trim()).filter(Boolean);
  const errors = [...new Set(list(block.ErrMessages))];
  const referral = [...new Set(list(block.ReferalMessages))];
  return {
    errors,
    errorCode: text(block.ErrorCode) || null,
    referral: referral.length ? referral : null,
    isEligible: block.IsEligible ?? null,
  };
}

const num = (v) => {
  if (v === undefined || v === null || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};

/** The figures the website shows, from a Premium block. */
function premiumSummary(premium) {
  const p = isPlainObject(premium) ? premium : {};
  const taxes = Array.isArray(p.LstTaxComponentDetails) ? p.LstTaxComponentDetails : [];
  return {
    basicPremium: num(p.BasicPremium),
    netPremium: num(p.NetPremium),
    finalPremium: num(p.FinalPremium),
    totalAddonPremium: num(p.TotalAddonPremium),
    totalDiscount: num(p.TotalDiscountAmount),
    sec80DPremium: num(p.Sec80DPremium),
    taxes: taxes.map((t) => ({ name: text(t?.TaxName) || null, rate: num(t?.Rate), amount: num(t?.Amount) })),
    taxAmount: taxes.reduce((sum, t) => sum + (num(t?.Amount) || 0), 0) || null,
  };
}

// ── The payment page's Output ───────────────────────────────────────────────

/**
 * `Output=1|920222528880000534|C512122300611|0|CCAvenue|R22072500286|Success|`
 * → { status, policyNumber, transactionNumber, optionalValue, gatewayName,
 *     proposalNo, transactionStatus, success }
 * Fields in the order payment_API_Online.docx lists them. Null when there is
 * no Output or it does not have the documented shape.
 */
function parseOutput(raw) {
  if (typeof raw !== 'string' || !raw.includes('|')) return null;
  const parts = raw.split('|').map((p) => p.trim());
  if (parts.length < INDUSIND_OUTPUT_FIELDS.length) return null;
  const out = Object.fromEntries(INDUSIND_OUTPUT_FIELDS.map((name, i) => [name, parts[i] || null]));
  if (![INDUSIND_OUTPUT_STATUS.SUCCESS, INDUSIND_OUTPUT_STATUS.FAILURE].includes(out.status)) return null;
  if (!out.proposalNo || !/^[A-Za-z0-9_-]{1,60}$/.test(out.proposalNo)) return null;
  out.success = out.status === INDUSIND_OUTPUT_STATUS.SUCCESS;
  return out;
}

// ── XML calls ───────────────────────────────────────────────────────────────

const xmlParser = new XMLParser({
  ignoreAttributes: true,
  parseTagValue: false, // a policy number must stay a string
  trimValues: true,
  removeNSPrefix: true,
});

function parseXml(raw, what) {
  try {
    return xmlParser.parse(String(raw ?? ''));
  } catch (cause) {
    throw parseError(`IndusInd ${what} answer is not XML`, { cause });
  }
}

/** DownloadScheduleLink.docx's GenerateScheduleRequest. */
function scheduleRequestXml({ policyNumber, endorsementNo = '' }) {
  const { sourceSystemId, secureAuthToken, authToken } = config.indusind;
  return create({ version: '1.0', encoding: 'utf-8' })
    .ele('GenerateScheduleRequest')
    .ele('PolicyNumber').txt(String(policyNumber)).up()
    .ele('SourceSystemID').txt(String(sourceSystemId ?? '')).up()
    .ele('SecureAuthToken').txt(String(secureAuthToken || authToken || '')).up()
    .ele('EndorsementNo').txt(String(endorsementNo ?? '')).up()
    .end({ prettyPrint: false });
}

/** { downloadLink, errors } from a GenerateScheduleResponse. */
function parseScheduleXml(raw) {
  const doc = parseXml(raw, 'DownloadScheduleLink');
  const r = doc?.GenerateScheduleResponse;
  if (!isPlainObject(r)) throw parseError('IndusInd DownloadScheduleLink answer has no GenerateScheduleResponse');
  const v = r.ValidationErrors;
  const items = [];
  const collect = (node) => {
    if (Array.isArray(node)) node.forEach(collect);
    else if (isPlainObject(node)) {
      if ('UserFriendlyErrorCode' in node || 'UserFriendlyErrorMessage' in node) {
        items.push({ code: text(node.UserFriendlyErrorCode) || null, message: text(node.UserFriendlyErrorMessage) || null });
      } else Object.values(node).forEach(collect);
    }
  };
  collect(v);
  return {
    downloadLink: text(r.DownloadLink) || null,
    containsValidationErrors: text(r.ContainsValidationErrors).toLowerCase() === 'true',
    errors: items.filter((e) => e.code || e.message),
  };
}

/** APIM_ProposalStatusAPI_VERSION_1.2.5.txt's ProposalDetails request. */
function proposalStatusRequestXml({ proposalNo = '', policyNumber = '' }) {
  const { userId, sourceSystemId, authToken } = config.indusind;
  const root = create({ version: '1.0', encoding: 'utf-8' })
    .ele('ProposalDetails', {
      'xmlns:xsi': 'http://www.w3.org/2001/XMLSchema-instance',
      'xmlns:xsd': 'http://www.w3.org/2001/XMLSchema',
    });
  root.ele('ValidateFlag').txt('false');
  root.ele('UserID').txt(String(userId ?? ''));
  const policy = root.ele('Policy');
  policy.ele('ProposalNo').txt(String(proposalNo ?? ''));
  policy.ele('PolicyNumber').txt(String(policyNumber ?? ''));
  root.ele('ErrorMessages');
  root.ele('SourceSystemID').txt(String(sourceSystemId ?? ''));
  root.ele('AuthToken').txt(String(authToken ?? ''));
  // Present and empty in the kit's sample; the motor fields are not ours to fill.
  const auth = root.ele('Authentication');
  for (const name of ['PolicyNumber', 'EngineNo', 'ChassisNo', 'RegistrationNo', 'PolicyEndDate', 'ProposerDOB']) auth.ele(name);
  return root.end({ prettyPrint: false });
}

/**
 * The status answer, normalised. The documented answer is JSON:
 * { ProposalDetails: { ErrorMessages, status, TraceID, Proposal: { … } } }.
 */
function readProposalStatus(body) {
  const d = isPlainObject(body?.ProposalDetails) ? body.ProposalDetails : (isPlainObject(body) ? body : {});
  const p = isPlainObject(d.Proposal) ? d.Proposal : {};
  const errs = d.ErrorMessages;
  const errors = (Array.isArray(errs) ? errs : [errs]).map((e) => (isPlainObject(e) ? text(e.ErrMessages ?? e.Message ?? '') : text(e))).filter(Boolean);
  return {
    proposalNo: text(p.ProposalNo) || null,
    policyNumber: text(p.PolicyNumber) || null,
    proposalStatus: text(p.ProposalStatus) || null,
    policyStageStatus: text(p.PolicyStageStatus) || null,
    subReason: text(p.SubReason) || null,
    uwRemarks: text(p.UWRemarks) || null,
    status: text(d.status) || null,
    traceId: text(d.TraceID) || null,
    errors,
  };
}

// ── Masking for audit rows ──────────────────────────────────────────────────

/** maskForStore plus this channel's identifiers, which it does not cover. */
function maskIndusind(value) {
  const masked = maskForStore(value ?? null);
  const scrub = (v, depth = 0) => {
    if (depth > 12) return v;
    if (Array.isArray(v)) return v.map((x) => scrub(x, depth + 1));
    if (!isPlainObject(v)) return v;
    const out = {};
    for (const [k, x] of Object.entries(v)) {
      out[k] = ['UserID', 'SourceSystemID', 'userID'].includes(k) && !isEmpty(x) ? MASK : scrub(x, depth + 1);
    }
    return out;
  };
  return scrub(masked);
}

/** "R18112503126" → "R1811…3126": enough to find a case, not enough to act on it. */
function shortRef(value) {
  const s = text(value);
  return s.length > 8 ? `${s.slice(0, 5)}…${s.slice(-4)}` : s;
}

// Logs carry the operation and references, never a body.
const indusindLog = {
  info: (message, meta = {}) => console.log(`[indusind] ${message}`, Object.keys(meta).length ? meta : ''),
  warn: (message, meta = {}) => console.warn(`[indusind] ${message}`, Object.keys(meta).length ? meta : ''),
  debug: (message, meta = {}) => {
    if (process.env.INDUSIND_DEBUG === '1') console.log(`[indusind] ${message}`, Object.keys(meta).length ? meta : '');
  },
};

export {
  indusindError,
  validationError,
  upstreamError,
  timeoutError,
  parseError,
  configError,
  notFoundError,
  rejectedError,
  isTransient,
  getPath,
  isEmpty,
  isPlainObject,
  requireFields,
  isDdMmYyyy,
  isoFromDdMmYyyy,
  withCredentials,
  withoutCredentials,
  readErrorMessages,
  premiumSummary,
  parseOutput,
  parseXml,
  scheduleRequestXml,
  parseScheduleXml,
  proposalStatusRequestXml,
  readProposalStatus,
  maskIndusind,
  shortRef,
  text,
  num,
  indusindLog,
};
