// ─────────────────────────────────────────────────────────────────────────────
// External API call log — the vocabulary of a log record. See docs/api-logging.md.
// ─────────────────────────────────────────────────────────────────────────────

export const API_LOG_OUTCOME = Object.freeze({ SUCCESS: 'SUCCESS', FAILED: 'FAILED' });

// Why a call is FAILED. An insurer's rejection inside an HTTP 200 is a failure
// too (BUSINESS_ERROR): IFFCO Tokio, Chola, ICICI and FG all answer that way.
export const API_LOG_ERROR = Object.freeze({
  TIMEOUT: 'TIMEOUT',
  CONNECTION: 'CONNECTION_ERROR',
  DNS: 'DNS_ERROR',
  TLS: 'TLS_ERROR',
  NETWORK: 'NETWORK_ERROR',
  ABORTED: 'ABORTED',
  HTTP: 'HTTP_ERROR',
  BUSINESS: 'BUSINESS_ERROR',
  // The process exited while the call was still waiting for its answer.
  INTERRUPTED: 'INTERRUPTED',
});

export const REDACTED = '***REDACTED***';

// Request/response field → the identifier it carries, by normalised field name
// (lower case, letters and digits only). These values are what a log is
// searched by, so they are collected from every body and never masked.
const ID_FIELDS = {
  transactionId: [
    'transactionid', 'txnid', 'transid', 'tranid', 'merchanttxnid', 'merchanttransactionid',
    'txnreferenceid', 'paymenttransactionid', 'paymenttxnid', 'traceno', 'ptnrtransactionlogid',
    'uniquetransactionid', 'transactionnumber', 'transactionno', 'uniquetrankey', 'tranrefno',
    'pgtransactionid', 'pgid', 'wspid', 'paymentid', 'orderid', 'fgtransactionid', 'tid',
    'entitytxnid', 'quotetransactionid', 'transactionreferenceno', 'bankreferenceno',
  ],
  proposalId: [
    'proposalno', 'proposalnumber', 'proposalid', 'proposalcode', 'genconproposalnumber', 'orderno',
    'applicationno', 'applicationnumber', 'applicationid', 'sourcingappno', 'appno', 'appnumber',
    'apprefno', 'unqpolicynumber', 'proposalrefno', 'partnerproposalno',
  ],
  correlationId: [
    'correlationid', 'corelationid', 'requestid', 'reqid', 'requestuid', 'uniquereferenceno',
    'uniquereferenceid', 'uniquerefno', 'uid', 'messageid', 'xrequestid', 'xcorrelationid',
    'partnerrequestid', 'referenceno', 'referenceid', 'refno', 'refid', 'partnerrefno', 'xrcor',
    'cycrequestid', 'ckyctransactionid', 'kycid', 'traceid', 'tracingid', 'activityid', 'customerreferencenumber',
  ],
  policyId: [
    'policyno', 'policynumber', 'policycode', 'policyid', 'policydownloadno', 'genconpolicynumber',
    'pfpolicyno', 'basepfpolicyno', 'certificateno',
  ],
  quoteId: ['quoteid', 'quoteno', 'quotenumber', 'quotationno', 'quotationid', 'quotationnumber'],
  kycId: [
    'itgikycreferenceno', 'itgiuniquereferenceid', 'ckycrefno', 'ckycreferenceno', 'kycreferenceno',
    'kycreferenceid', 'kycrefid', 'iurn',
  ],
};

export const ID_CLASSES = Object.freeze(Object.keys(ID_FIELDS));

const ID_CLASS_BY_FIELD = new Map(
  Object.entries(ID_FIELDS).flatMap(([idClass, fields]) => fields.map((field) => [field, idClass]))
);

// Remembered, because the same few hundred names are asked about for every value
// of every body. Bounded: names come from outside.
const normalized = new Map();
export function normalizeField(name) {
  const key = String(name ?? '');
  let field = normalized.get(key);
  if (field === undefined) {
    field = key.toLowerCase().replace(/[^a-z0-9]/g, '');
    if (normalized.size >= 5000) normalized.clear();
    if (key.length <= 100) normalized.set(key, field);
  }
  return field;
}

/** Which identifier a field carries ('proposalId', …), or null. */
export function idClassOf(name) {
  return ID_CLASS_BY_FIELD.get(normalizeField(name)) || null;
}
