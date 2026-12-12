import config from '../config/env.js';
import db from '../db/index.js';
import { INDUSIND_API_NAMES, INDUSIND_RELATIONSHIP } from '../constants/indusind.constants.js';
import { withoutCredentials } from '../helpers/indusind.helper.js';
import * as store from './healthPurchase.service.js';
import * as repo from '../repositories/healthPurchase.repository.js';
import * as indusind from '../repositories/healthIndusind.repository.js';
import { encrypt, decrypt, currentKeyVersion } from '../utils/healthCrypto.js';

// ─────────────────────────────────────────────────────────────────────────────
// IndusInd General → health purchase store (migrations 008 + 015).
//
// Called by controllers/indusind.controller.js beside the existing audit row,
// with what went up and what came back. It never changes a call or its answer
// and never throws (store.guarded). Off while the store is off, and while
// migration 015 is not applied here (checked on first use: the store's own
// boot check counts tables and passes without it).
//
//   premium / coverage   log only
//   CKYC                 a health_indusind_kyc row by our UNIQUEID (no purchase yet)
//   KYC return           the same row: document-upload result, as the browser brought it
//   proposal             creates the purchase (key: IndusInd's ProposalNo):
//                        health_indusind_proposals, proposer, insured, nominee
//   payment session      health_payments + health_indusind_payments, the KYC row linked
//   payment return       recorded on the session; NOT a verdict (the browser brought it)
//   proposal status      IndusInd's own answer: a PolicyNumber → paid and ISSUED
//   schedule             the PDF, encrypted, in health_policy_documents
//
// Nothing about the credentials is stored: they are stripped before the log.
// ─────────────────────────────────────────────────────────────────────────────

const INSURER = 'INDUSIND';
const LOG_TABLE = 'health_indusind_api_logs';
const GATEWAY = 'INDUSIND_PG';
const RECHECK_MISSING_MS = 5 * 60 * 1000;

const insurerEnv = () => (config.indusind.environment === 'production' ? 'PROD' : 'UAT');

let ownTables = { ready: null, checkedAt: 0, warned: false };

async function ownTablesReady() {
  if (ownTables.ready === true) return true;
  if (ownTables.ready === false && Date.now() - ownTables.checkedAt < RECHECK_MISSING_MS) return false;
  const n = await indusind.countOwnTables(db.runner());
  ownTables = { ...ownTables, ready: n === 5, checkedAt: Date.now() };
  if (!ownTables.ready && !ownTables.warned) {
    console.warn('⚠️  Purchase store [indusind]: migration 015 is not applied here; IndusInd calls are audited but not stored.');
    ownTables.warned = true;
  }
  return ownTables.ready;
}

/** For tests. */
export function setOwnTablesReadyForTests(value) {
  ownTables = { ready: value, checkedAt: Date.now(), warned: true };
}

function guarded(label, fn) {
  return store.guarded(`indusind ${label}`, async () => ((await ownTablesReady()) ? fn() : null));
}

async function writeLog(entry) {
  try {
    const log = await store.writeApiLog(LOG_TABLE, { insurerEnv: insurerEnv(), direction: 'OUTBOUND', ...entry });
    return log?.id ? { table: LOG_TABLE, id: log.id } : null;
  } catch (error) {
    console.error(`⚠️  Purchase store [indusind ${entry.apiName}] log not saved: ${error.message}`);
    return null;
  }
}

/** The log entry of one outbound exchange (credentials stripped, KYC described). */
function exchangeEntry(apiName, { exchange, error, correlationType = null, correlationId = null, insurerStatus = null, describeRequest = null }) {
  const request = exchange?.request ? withoutCredentials(exchange.request) : null;
  const response = exchange?.response ? withoutCredentials(exchange.response) : (error?.details ?? null);
  return {
    apiName,
    httpMethod: exchange?.method || 'POST',
    endpointUrl: exchange?.url || null,
    httpStatus: exchange?.status || error?.details?.httpStatus || null,
    outcome: error ? (error.code === 'TIMEOUT_ERROR' ? 'TIMEOUT' : 'FAILED') : 'SUCCESS',
    insurerStatus,
    correlationType,
    correlationId: correlationId ?? exchange?.correlationId ?? null,
    durationMs: exchange?.durationMs ?? null,
    request: describeRequest ? describeRequest(request) : request,
    requestExact: describeRequest ? describeRequest(request) : request,
    response,
    errorCode: error?.code ?? null,
    errorMessage: error?.message ?? null,
  };
}

// ── Quote calls: log only ───────────────────────────────────────────────────

export function recordQuote({ apiName, exchange, error, data }) {
  return guarded(apiName, async () => {
    await writeLog(exchangeEntry(apiName, {
      exchange, error,
      correlationType: data?.traceId ? 'TRACE_ID' : null,
      correlationId: data?.traceId ?? null,
      insurerStatus: error ? null : (data?.premium?.finalPremium != null ? 'PRICED' : null),
    }));
    return null;
  });
}

// ── KYC ─────────────────────────────────────────────────────────────────────

const KYC_ID_FIELDS = ['PAN', 'CKYC', 'AADHAAR_NO', 'VOTERID', 'DL_No', 'PASSPORT', 'CIN', 'DOB', 'MOBILE', 'FULLNAME', 'PINCODE', 'BIRTHYEAR', 'GENDER'];

/** A CKYC request as "which fields were given": no identity number is kept, even encrypted. */
function describeCkyc(request) {
  if (!request) return null;
  const out = {};
  for (const [k, v] of Object.entries(request)) {
    if (KYC_ID_FIELDS.includes(k)) out[k] = v ? '[given]' : '';
    else if (k === 'ReturnURL' || k === 'UNIQUEID') out[k] = v;
  }
  return out;
}

/**
 * A CKYC exchange as it may be kept anywhere (audit row, store log): which
 * fields were given and the verdict. Never the person's CKYC record, whose
 * keys (PERM_LINE1, MOB_NUM, …) the generic masks do not all recognise.
 */
export function ckycExchangeForLog(exchange) {
  if (!exchange) return null;
  const a = exchange.response && typeof exchange.response === 'object' ? exchange.response : null;
  return {
    ...exchange,
    request: describeCkyc(exchange.request),
    response: a ? {
      success: a.success ?? null,
      KYC_Verified: a.KYC_Verified ?? null,
      PAN_Verified: a.PAN_Verified ?? null,
      message: a.message ?? null,
      personalDetailsReturned: Boolean(a.kyc_data?.CKYC?.result?.PERSONAL_DETAILS),
      documentUploadOffered: Boolean(a.Endpoint_2_URL),
    } : null,
  };
}

const KYC_RETURN_KEPT = ['uniqueid', 'kyc_process', 'kyc_verified', 'id_type'];

/** The document-upload post-back as it may be kept: its verdict fields; the rest only as given or not. */
export function kycReturnForLog(fields) {
  if (!fields || typeof fields !== 'object') return null;
  const out = {};
  for (const [k, v] of Object.entries(fields)) {
    const key = String(k).trim();
    out[key] = KYC_RETURN_KEPT.includes(key.toLowerCase()) ? String(v ?? '').slice(0, 100) : (v ? '[given]' : '');
  }
  return out;
}

const kycStatusOf = (data, error) => {
  if (error) return 'FAILED';
  if (data?.verified) return 'VERIFIED';
  return data?.documentUploadUrl ? 'PENDING' : 'REJECTED';
};

export function recordCkyc({ uniqueId, exchange, error, data }) {
  return guarded('ckyc', async () => {
    const status = kycStatusOf(data, error);
    await writeLog({
      ...exchangeEntry(INDUSIND_API_NAMES.CKYC, {
        exchange: ckycExchangeForLog(exchange), error, correlationType: 'UNIQUE_ID', correlationId: uniqueId,
        insurerStatus: error ? null : status,
      }),
      // The answer carries the person's CKYC record: the verdict only, never the exact bytes.
      responseExact: null,
    });
    if (!uniqueId) return null;
    await store.withPurchaseLock(`${INSURER}:kyc:${uniqueId}`, async (connection) => {
      await indusind.saveKyc(db.runner(connection), uniqueId, {
        method: 'CKYC',
        status,
        pan_verified: data ? (data.panVerified ? 1 : 0) : null,
        ckyc_number_enc: encrypt(data?.ckycNumber || null),
        status_message: text(error?.message || data?.message, 500),
        verified_at: status === 'VERIFIED' ? new Date() : null,
        enc_key_version: currentKeyVersion(),
      });
    });
    return null;
  });
}

const kycReturnStatus = (record) => (record?.status === 'VERIFIED' ? 'VERIFIED' : (record?.status === 'DOCUMENTS_PENDING' ? 'PENDING' : 'REJECTED'));

/**
 * The log entry of one KYC return, as it arrived and as it was answered: the
 * request's real method, the status this service answered (303 on to the
 * website, or 200 for the neutral page) and how the body came (`received`:
 * content type, size, field names; never a value).
 */
export function kycReturnLogEntry({ uniqueId, record, fields, received = null, httpMethod = 'POST', httpStatus = 303, durationMs = null }) {
  return {
    apiName: INDUSIND_API_NAMES.KYC_RETURN,
    direction: 'INBOUND',
    httpMethod,
    endpointUrl: config.indusind.kycReturnUrl,
    httpStatus,
    outcome: record ? 'SUCCESS' : 'FAILED',
    insurerStatus: record ? kycReturnStatus(record) : 'UNKNOWN_UNIQUEID',
    correlationType: 'UNIQUE_ID',
    correlationId: uniqueId || null,
    durationMs,
    // The post-back is a person's KYC record: its verdict fields only.
    request: { received, fields: kycReturnForLog(fields) },
    requestExact: null,
    response: null,
    errorCode: record ? null : 'UNKNOWN_UNIQUEID',
    errorMessage: record ? null : 'KYC return for a UNIQUEID this server did not issue (or expired)',
  };
}

/** The document-upload page's post-back (Endpoint 2), as recorded by the session store. */
export function recordKycReturn({ uniqueId, record, fields, received = null, httpMethod = 'POST', httpStatus = 303, durationMs = null }) {
  return guarded('kyc return', async () => {
    const status = kycReturnStatus(record);
    await writeLog(kycReturnLogEntry({ uniqueId, record, fields, received, httpMethod, httpStatus, durationMs }));
    if (!record || !uniqueId) return null;
    await store.withPurchaseLock(`${INSURER}:kyc:${uniqueId}`, async (connection) => {
      const run = db.runner(connection);
      await indusind.saveKyc(run, uniqueId, {
        method: 'DOCUMENT_UPLOAD',
        status,
        id_type: text(record.idType, 40),
        status_message: text(record.kycProcess ? `kyc_process ${record.kycProcess}` : null, 500),
        verified_at: status === 'VERIFIED' ? new Date() : null,
        enc_key_version: currentKeyVersion(),
      });
      await indusind.countKycReturn(run, uniqueId);
    });
    return null;
  });
}

// ── Proposal ────────────────────────────────────────────────────────────────

/**
 * @param {object} input
 *   req, productKey, body (the request as received, credentials never on it),
 *   exchange, error, data (indusindApi.proposal's data)
 * @returns {Promise<{purchaseRef}|null>}
 */
export function recordProposal({ req, body, exchange, error, data }) {
  return guarded('proposal', async () => {
    const proposalNo = data?.proposalNo || null;
    const log = await writeLog(exchangeEntry(INDUSIND_API_NAMES.PROPOSAL, {
      exchange, error,
      correlationType: proposalNo ? 'PROPOSAL_NO' : (data?.traceId ? 'TRACE_ID' : null),
      correlationId: proposalNo || data?.traceId || null,
      insurerStatus: error ? null : (data?.referral?.length ? 'REFERRED' : 'SUBMITTED'),
    }));
    // A refused proposal has no ProposalNo to keep a purchase under: logged only.
    if (error || !proposalNo) return null;

    const found = await store.withPurchaseLock(`${INSURER}:${proposalNo}`, async (connection) => {
      const run = db.runner(connection);
      const resolved = await store.resolvePurchase(run, {
        insurerCode: INSURER,
        insurerEnv: insurerEnv(),
        findByInsurerRef: (r) => indusind.findPurchaseIdByProposalNo(r, proposalNo),
        headerRef: req?.get?.('X-Purchase-Id') || null,
        acceptHeader: async (r, purchase) => !(await indusind.proposalNoOfPurchase(r, purchase.id)),
        create: true,
      });
      if (!resolved) return null;
      const { purchase } = resolved;
      await saveProposerAndMembers(run, purchase, body);

      const referred = Boolean(data.referral?.length);
      const policy = body?.Policy || {};
      const risk = body?.RiskDetails || {};
      const premium = data.premium || {};
      const proposalRowId = await indusind.saveProposal(run, purchase.id, {
        proposal_no: text(proposalNo, 40),
        quote_no: text(data.quoteNo, 40),
        product_code: text(data.productCode, 10),
        plan_id: text(risk.PlanID, 10),
        cover_type_id: text(risk.CoverTypeID, 5),
        sum_insured: num(risk.SumInsured),
        tenure: int(policy.Tenure),
        member_count: int(risk.MemberCount),
        final_premium: num(premium.finalPremium),
        net_premium: num(premium.netPremium),
        tax_amount: num(premium.taxAmount),
        trace_id: text(data.traceId, 80),
        referred: referred ? 1 : 0,
        referral_message: text(referred ? data.referral.join(' | ') : null, 1000),
        status: referred ? 'REFERRED' : 'SUBMITTED',
        status_message: text(data.messages?.length ? data.messages.join(' | ') : null, 500),
      });
      const members = Array.isArray(body?.InsuredDetailsList) ? body.InsuredDetailsList : [];
      await store.applyPurchaseChange(run, purchase, {
        statuses: {
          proposal_status: referred ? 'REFERRED' : 'SUBMITTED',
          status: referred ? 'UW_REFERRED' : 'PROPOSAL_SUBMITTED',
        },
        fields: {
          productCode: text(data.productCode, 50),
          productName: text(data.product === 'GAIN' ? 'Health Gain' : 'Health Infinity', 100),
          planVariant: text(risk.PlanID, 50),
          coverType: String(risk.CoverTypeID) === '0' ? 'FLOATER' : 'INDIVIDUAL',
          sumInsured: num(risk.SumInsured),
          tenureYears: int(policy.Tenure),
          adults: members.filter((m) => !isChild(m)).length || null,
          children: members.filter(isChild).length || null,
          finalPremium: num(premium.finalPremium),
          gstAmount: num(premium.taxAmount),
          proposalNumber: text(proposalNo, 80),
          policyStartDate: toSqlDate(policy.PolicyStartDate),
          policyEndDate: toSqlDate(policy.PolicyEndDate),
        },
        entity: 'PROPOSAL', entityId: proposalRowId, apiLog: log,
        message: referred ? `NSTP: ${text(data.referral[0], 200)}` : null,
      });
      return purchase;
    });
    if (found && log) await store.linkApiLog(LOG_TABLE, log.id, found.id);
    return found?.purchase_ref ? { purchaseRef: found.purchase_ref } : null;
  });
}

// IndusInd's relationship master: 321 Son, 322 Daughter.
const CHILD_RELATIONS = new Set(Object.entries(INDUSIND_RELATIONSHIP)
  .filter(([, label]) => label === 'Son' || label === 'Daughter').map(([id]) => Number(id)));
const isChild = (m) => CHILD_RELATIONS.has(Number(m?.RelationshipWithProposerID));

async function saveProposerAndMembers(run, purchase, body) {
  const c = body?.ClientDetails || {};
  const a = c.ClientAddress?.CommunicationAddress || {};
  await store.saveCustomer(run, purchase, {
    mobile: c.MobileNo ?? null,
    email: c.Email ?? null,
    // FirstName as the catalogues name it; ForeName / MidName as IndusInd's own samples send them.
    fullName: [c.FirstName ?? c.ForeName, c.MiddleName ?? c.MidName, c.LastName].filter(Boolean).join(' ') || null,
    dob: c.DOB ?? null,
    address: pick(a, ['Address1', 'Address2', 'Address3', 'StateID', 'DistrictID', 'CityID', 'AreaID', 'Pincode']),
    gender: genderOf(c.Gender),
    pincode: a.Pincode ?? null,
  });

  const members = Array.isArray(body?.InsuredDetailsList) ? body.InsuredDetailsList : [];
  const identity = new Set(['Salutation', 'FirstName', 'MiddleName', 'LastName', 'DOB', 'Gender', 'Age',
    'RelationshipWithProposerID', 'RelationshipWithProposer', 'MaritalStatusID', 'MaritalStatus', 'OccupationID', 'Occupation']);
  await store.saveMembers(run, purchase, 'INSURED', members.filter((m) => m && typeof m === 'object').map((m) => ({
    fullName: [m.FirstName, m.MiddleName, m.LastName].filter(Boolean).join(' ') || null,
    dob: m.DOB ?? null,
    ageAtPurchase: Number.isFinite(Number(m.Age)) && m.Age !== '' ? Number(m.Age) : ageFrom(m.DOB),
    gender: genderOf(m.Gender),
    relation: relationName(m.RelationshipWithProposerID),
    insurerRelation: m.RelationshipWithProposerID ?? null,
    occupation: m.OccupationID ?? null,
    // Height, weight, PED and question answers: encrypted.
    medical: Object.fromEntries(Object.entries(m).filter(([k]) => !identity.has(k))),
  })));

  const n = body?.NomineeDetails || null;
  if (n && typeof n === 'object') {
    await store.saveMembers(run, purchase, 'NOMINEE', [{
      fullName: [n.FirstName, n.MiddleName, n.LastName].filter(Boolean).join(' ') || null,
      dob: n.DOB ?? null,
      ageAtPurchase: ageFrom(n.DOB),
      relation: null,
      insurerRelation: n.NomineeRelationshipID ?? null,
      nomineeShare: 100,
    }]);
  }
}

// ── Payment ─────────────────────────────────────────────────────────────────

/** A payment session started (the URL was handed to the browser). */
export function recordPaymentSession({ session, paymentUrl, frontendReturnUrl = null }) {
  return guarded('payment session', async () => {
    const log = await writeLog({
      apiName: INDUSIND_API_NAMES.PAYMENT_SESSION,
      httpMethod: 'GET',
      endpointUrl: paymentUrl, // stored without its query string (endpointParts)
      httpStatus: null,
      outcome: 'SUCCESS',
      insurerStatus: 'URL_ISSUED',
      correlationType: 'PROPOSAL_NO',
      correlationId: session.proposalNo,
      request: {
        proposalNo: session.proposalNo, amount: session.amount, paymentType: '1',
        isDocumentUpload: session.isDocumentUpload, isForm60: session.isForm60, sessionId: session.sessionId,
      },
      response: null,
    });
    const found = await store.withPurchaseLock(`${INSURER}:${session.proposalNo}`, async (connection) => {
      const run = db.runner(connection);
      const id = await indusind.findPurchaseIdByProposalNo(run, session.proposalNo);
      if (!id) return null; // the proposal was made before the store was on
      const purchase = await repo.findPurchaseById(run, id, { forUpdate: true });
      const { payment } = await store.ensurePayment(run, purchase, {
        insurerCode: INSURER, paymentRef: session.sessionId, gateway: GATEWAY,
        amount: num(session.amount) ?? 0, frontendReturnUrl,
      });
      if (!(await indusind.findIndusindPayment(run, session.sessionId, { forUpdate: true }))) {
        await indusind.insertIndusindPayment(run, {
          purchase_id: purchase.id,
          health_payment_id: payment.id,
          session_id: String(session.sessionId).slice(0, 40),
          proposal_no: String(session.proposalNo).slice(0, 40),
          amount: num(session.amount) ?? 0,
          is_document_upload: session.isDocumentUpload ? 1 : 0,
          is_form60: session.isForm60 ? 1 : 0,
        });
      }
      if (session.kycUniqueId) await indusind.linkKyc(run, session.kycUniqueId, purchase.id);
      await store.applyPurchaseChange(run, purchase, {
        statuses: { kyc_status: 'VERIFIED', payment_status: 'INITIATED', status: 'PAYMENT_PENDING' },
        entity: 'PAYMENT', entityId: payment.id, apiLog: log,
        message: `payment page issued (${session.isDocumentUpload ? 'document-upload KYC' : 'CKYC'})`,
      });
      return purchase;
    });
    if (found && log) await store.linkApiLog(LOG_TABLE, log.id, found.id);
    return null;
  });
}

/** The browser back from the payment page with Output=…: recorded, never believed. */
export function recordPaymentReturn({ output, session, rawOutput }) {
  return guarded('payment return', async () => {
    const log = await writeLog({
      apiName: INDUSIND_API_NAMES.PAYMENT_RETURN,
      direction: 'INBOUND',
      httpMethod: 'GET',
      endpointUrl: config.indusind.paymentReturnUrl,
      httpStatus: 303,
      outcome: output && session ? 'SUCCESS' : 'FAILED',
      insurerStatus: output ? `Output ${output.status}${output.transactionStatus ? ` ${output.transactionStatus}` : ''}` : null,
      correlationType: output?.proposalNo ? 'PROPOSAL_NO' : null,
      correlationId: output?.proposalNo ?? null,
      request: output ? { ...output } : { output: typeof rawOutput === 'string' ? rawOutput.slice(0, 300) : null },
      response: null,
      errorCode: !output ? 'UNREADABLE_OUTPUT' : (!session ? 'UNKNOWN_PROPOSAL' : null),
      errorMessage: !output ? 'Output missing or not in the documented form'
        : (!session ? 'Output for a ProposalNo with no payment session on this server' : null),
    });
    if (!output || !session) return null;
    const found = await store.withPurchaseLock(`${INSURER}:${session.proposalNo}`, async (connection) => {
      const run = db.runner(connection);
      const row = await indusind.findIndusindPayment(run, session.sessionId, { forUpdate: true });
      if (!row) return null;
      await indusind.recordReturn(run, row.id, {
        output_status: text(output.status, 5),
        output_txn_status: text(output.transactionStatus, 40),
        output_policy_no: text(output.policyNumber, 40),
        transaction_number: text(output.transactionNumber, 60),
        gateway_name: text(output.gatewayName, 40),
      });
      const purchase = await repo.findPurchaseById(run, row.purchase_id, { forUpdate: true });
      await repo.insertEvent(run, {
        purchase_id: purchase.id, entity: 'PAYMENT', entity_id: row.health_payment_id, event_type: 'NOTE',
        source: 'CALLBACK', api_log_table: log?.table ?? null, api_log_id: log?.id ?? null,
        message: `browser return: Output ${output.status} (unverified; ProposalStatus decides)`,
      });
      return purchase;
    });
    if (found && log) await store.linkApiLog(LOG_TABLE, log.id, found.id);
    return null;
  });
}

/**
 * One ProposalStatus answer for a payment session. A PolicyNumber is the
 * confirmation: payment SUCCESS (STATUS_API), policy ISSUED. With none, and
 * the browser's last return a failure, the attempt is FAILED.
 */
export function recordStatusCheck({ session, exchange, error, data, lastReturnFailed = false }) {
  return guarded('proposal status', async () => {
    const issued = !error && Boolean(data?.policyNumber);
    const log = await writeLog({
      ...exchangeEntry(INDUSIND_API_NAMES.PROPOSAL_STATUS, {
        exchange, error, correlationType: 'PROPOSAL_NO', correlationId: session.proposalNo,
        insurerStatus: data ? [data.proposalStatus, data.policyStageStatus].filter(Boolean).join('/') || null : null,
      }),
      dedupeUnchanged: true,
    });
    if (error) return null;
    const found = await store.withPurchaseLock(`${INSURER}:${session.proposalNo}`, async (connection) => {
      const run = db.runner(connection);
      const row = await indusind.findIndusindPayment(run, session.sessionId, { forUpdate: true });
      if (!row) return null;
      await indusind.recordStatusCheck(run, row.id, {
        lastStatus: text([data.proposalStatus, data.policyStageStatus].filter(Boolean).join(' / '), 80),
        confirmed: issued,
      });
      const purchase = await repo.findPurchaseById(run, row.purchase_id, { forUpdate: true });
      const payment = await repo.findPaymentByRef(run, INSURER, session.sessionId, { forUpdate: true });
      const statuses = {};
      const fields = {};
      if (issued) {
        await store.applyPaymentResult(run, purchase, payment, {
          status: 'SUCCESS', verifiedVia: 'STATUS_API', source: 'STATUS_POLL', apiLog: log,
          paidAmount: num(row.amount),
        });
        await indusind.savePolicy(run, purchase.id, {
          policy_no: text(data.policyNumber, 40),
          status: 'ISSUED',
          proposal_status: text(data.proposalStatus, 40),
          policy_stage_status: text(data.policyStageStatus, 40),
          start_date: toSqlDate(purchase.policy_start_date),
          end_date: toSqlDate(purchase.policy_end_date),
        });
        Object.assign(statuses, { payment_status: 'SUCCESS', policy_status: 'ISSUED', status: 'ISSUED' });
        Object.assign(fields, { policyNumber: text(data.policyNumber, 80), completedAt: new Date() });
      } else if (lastReturnFailed && payment) {
        await store.applyPaymentResult(run, purchase, payment, {
          status: 'FAILED', verifiedVia: 'STATUS_API', source: 'STATUS_POLL', apiLog: log,
          failureReason: 'payment page returned failure; ProposalStatus shows no policy',
        });
        Object.assign(statuses, { payment_status: 'FAILED', status: 'PAYMENT_FAILED' });
      }
      await store.applyPurchaseChange(run, purchase, {
        statuses, fields, entity: issued ? 'POLICY' : 'PAYMENT', apiLog: log, source: 'STATUS_POLL',
        message: text([data.proposalStatus && `ProposalStatus ${data.proposalStatus}`, data.policyStageStatus && `PolicyStageStatus ${data.policyStageStatus}`]
          .filter(Boolean).join(', '), 500),
      });
      return purchase;
    });
    if (found && log) await store.linkApiLog(LOG_TABLE, log.id, found.id);
    return null;
  });
}

// ── The policy schedule ─────────────────────────────────────────────────────

/** Keeps the schedule PDF, encrypted, against the purchase its policy number belongs to. */
export function recordSchedule({ proposalNo, policyNumber, bytes }) {
  return guarded('schedule', async () => {
    if (!bytes?.length || !proposalNo) return null;
    return store.withPurchaseLock(`${INSURER}:${proposalNo}`, async (connection) => {
      const run = db.runner(connection);
      const id = await indusind.findPurchaseIdByProposalNo(run, proposalNo);
      if (!id) return null;
      const purchase = await repo.findPurchaseById(run, id, { forUpdate: true });
      const { id: documentId } = await store.storeDocument(run, purchase, {
        documentType: 'POLICY_SCHEDULE', bytes, mimeType: 'application/pdf', policyNumber,
      });
      await indusind.savePolicy(run, purchase.id, { document_id: documentId });
      await store.applyPurchaseChange(run, purchase, { entity: 'DOCUMENT', entityId: documentId });
      return { documentId };
    });
  });
}

/** The stored schedule's bytes for a policy number, or null (store off, not stored). */
export function storedSchedule(policyNumber) {
  return guarded('schedule read', async () => {
    const row = await indusind.findStoredSchedule(db.runner(), policyNumber);
    if (!row?.content_enc) return null;
    const bytes = decrypt(row.content_enc);
    return bytes?.length ? bytes : null;
  });
}

/** The schedule exchange, logged (the link itself never is). */
export function recordScheduleCall({ policyNumber, exchange, error }) {
  return guarded('schedule call', async () => {
    await writeLog(exchangeEntry(INDUSIND_API_NAMES.SCHEDULE, {
      exchange, error, correlationType: 'POLICY_NO', correlationId: policyNumber,
      insurerStatus: error ? null : 'LINK_ISSUED',
    }));
    return null;
  });
}

// ── Small helpers ───────────────────────────────────────────────────────────

function text(value, n) {
  return value === null || value === undefined || value === '' ? null : String(value).slice(0, n);
}

function num(value) {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function int(value) {
  const n = num(value);
  return n === null ? null : Math.round(n);
}

// IndusInd's Gender master: 0 male, 1 female, 2/3 transgender.
function genderOf(value) {
  const s = String(value ?? '').trim();
  if (s === '0' || /^m/i.test(s)) return 'M';
  if (s === '1' || /^f/i.test(s)) return 'F';
  return s ? 'O' : null;
}

/** 2058 → 'FATHER_IN_LAW' (the label in IndusInd's master, as the store's relation). */
const relationName = (id) => {
  const label = INDUSIND_RELATIONSHIP[String(id)];
  return label ? label.toUpperCase().replace(/\s+/g, '_') : null;
};

function pick(obj, keys) {
  const out = {};
  for (const k of keys) if (obj?.[k] !== undefined && obj[k] !== null && obj[k] !== '') out[k] = obj[k];
  return Object.keys(out).length ? out : null;
}

/** dd/MM/yyyy, dd-MM-yyyy, yyyy-MM-dd or a Date → 'YYYY-MM-DD', or null. */
export function toSqlDate(value) {
  if (!value) return null;
  const s = String(value).trim(); // the pool runs with dateStrings: DATE columns are 'YYYY-MM-DD'
  let m = /^(\d{4})-(\d{2})-(\d{2})/.exec(s);
  if (m) return `${m[1]}-${m[2]}-${m[3]}`;
  m = /^(\d{1,2})[-/](\d{1,2})[-/](\d{4})$/.exec(s);
  if (m) return `${m[3]}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}`;
  return null;
}

function ageFrom(dob, now = new Date()) {
  const iso = toSqlDate(dob);
  if (!iso) return null;
  const [y, mo, d] = iso.split('-').map(Number);
  let age = now.getFullYear() - y;
  if (now.getMonth() + 1 < mo || (now.getMonth() + 1 === mo && now.getDate() < d)) age -= 1;
  return age >= 0 && age < 130 ? age : null;
}
