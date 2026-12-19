import config, { missingIndusindVariables } from '../config/env.js';
import {
  INDUSIND_PATHS, INDUSIND_PRODUCTS, INDUSIND_COVER_TYPE, INDUSIND_FLOATER_RELATIONSHIPS,
  INDUSIND_RELATIONSHIP, INDUSIND_TENURES,
} from '../constants/indusind.constants.js';
import {
  configError, validationError, upstreamError, parseError, rejectedError,
  requireFields, isEmpty, isPlainObject, isDdMmYyyy,
  withCredentials, withoutCredentials, readErrorMessages, premiumSummary,
  scheduleRequestXml, parseScheduleXml, proposalStatusRequestXml, readProposalStatus,
  parseXml, text, num, indusindLog as logger,
} from '../helpers/indusind.helper.js';
import { indusindRequest } from './indusindHttp.service.js';

// ─────────────────────────────────────────────────────────────────────────────
// IndusInd General API calls.
//
// The website builds IndusInd's own request body (the field names and master
// IDs in the catalogues); this service
//   1. refuses the call while a required credential is missing (503),
//   2. checks what the kit documents as mandatory, and the product's own
//      limits (plan, sum insured, cover type, member count), before anything
//      is sent,
//   3. puts this channel's UserID / SourceSystemID / AuthToken on the body and
//      the APIM subscription key on the request — the browser never sees or
//      chooses them,
//   4. reads IndusInd's ErrorMessages block, and takes the credentials they
//      echo back out of the answer before it leaves.
//
// Each function returns { data, exchange } — exchange is what the controller
// audits: { url, method, status, request, response, correlationId, durationMs }.
// ─────────────────────────────────────────────────────────────────────────────

function assertConfigured() {
  const missing = missingIndusindVariables();
  if (missing.length) {
    throw configError(`IndusInd is not configured: ${missing.join(', ')} not set.`, { details: { missing } });
  }
}

function urlFor(path) {
  return `${config.indusind.baseUrl}${path}`;
}

function apimHeaders(contentType = 'application/json', keyHeader = config.indusind.subscriptionKeyHeader) {
  return {
    'Content-Type': contentType,
    Accept: 'application/json, application/xml;q=0.9, text/xml;q=0.8, */*;q=0.5',
    [keyHeader]: config.indusind.subscriptionKey,
  };
}

/** The body as JSON: IndusInd answers JSON, but a gateway error page is text. */
function asJson(data, what) {
  if (isPlainObject(data) || Array.isArray(data)) return data;
  if (typeof data === 'string') {
    const trimmed = data.trim();
    if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
      try { return JSON.parse(trimmed); } catch { /* fall through */ }
    }
  }
  throw parseError(`IndusInd ${what} answer is not JSON`, { details: { preview: String(data ?? '').slice(0, 200) } });
}

/** A non-2xx answer as a typed failure, with what IndusInd said about it. */
function httpFailure(response, what) {
  const body = response.data;
  let message = null;
  if (isPlainObject(body)) {
    const e = readErrorMessages(body);
    message = e.errors[0] || text(body.message || body.Message || body.error) || null;
  }
  return upstreamError(`IndusInd ${what} answered HTTP ${response.status}${message ? `: ${message}` : ''}`, {
    details: { httpStatus: response.status, correlationId: response.correlationId, messages: message ? [message] : [] },
  });
}

function exchangeOf(response, { url, method, request }) {
  return {
    url, method, status: response?.status ?? null, request,
    response: response?.data ?? null,
    correlationId: response?.correlationId ?? null,
    durationMs: response?.durationMs ?? null,
  };
}

// ── Request checks (premium and proposal) ───────────────────────────────────

const bool = (v) => v === true || String(v).trim().toLowerCase() === 'true';

// Dates of birth: dd/MM/yyyy as the catalogues say, and dd-MM-yyyy, which
// IndusInd's own Infinity floater and NSTP samples send and were answered.
const isDob = (v) => isDdMmYyyy(String(v ?? '').replace(/-/g, '/'));

/**
 * The mandatory fields and product limits the catalogues document, checked
 * before a premium or proposal call. Returns { quickQuote } on success.
 *
 * Quick quote (IsQuickquote "true") needs less: the catalogues' "PremiuC IP
 * QQ = true" / "Premium Calcula isquote true" sheets list Pincode as the only
 * address field. A full premium or a proposal needs the proposer and address.
 */
function checkRequest(product, body, { forProposal = false } = {}) {
  if (!isPlainObject(body)) throw validationError('The request body must be the IndusInd request object.');
  const quickQuote = !forProposal && bool(body.IsQuickquote ?? body.Policy?.IsQuickquote ?? body.Policy?.IsQuickQuote);
  if (forProposal && bool(body.IsQuickquote)) {
    throw validationError('A proposal is never a quick quote: send IsQuickquote "false".');
  }

  // "Mandatory fields For premium calculation and Quick Quote" (Infinity) and
  // "Premium Calcula isquote true" (Gain), New business rows.
  const infinity = product.key === 'INFINITY';
  const fields = [
    'Policy.Tenure', 'Policy.PolicyStartDate', 'Policy.PolicyEndDate',
    infinity ? 'Policy.BusinessType' : 'Policy.BusinessTypeID', 'Policy.ExternalSystemID',
    'ClientDetails.DOB', 'ClientDetails.Gender', 'ClientDetails.ClientTypeID',
    'ClientDetails.ClientAddress.CommunicationAddress.Pincode',
    'RiskDetails.PlanID', 'RiskDetails.SumInsured', 'RiskDetails.CoverTypeID', 'RiskDetails.MemberCount',
  ];
  if (!infinity) {
    fields.push('RiskDetails.DOBofSeniorMost', 'RiskDetails.MultipleSI', 'RiskDetails.PlanwiseAddOn', 'RiskDetails.AddOnPlansType');
    // The catalogue marks these mandatory too, but IndusInd's own Gain quick
    // quote samples were answered without them; a proposal always has them.
    if (forProposal) fields.push('Policy.Branch_Code', 'RiskDetails.PaymentBy', 'RiskDetails.Tenure', 'RiskDetails.Age');
  }
  // "Proposal Creation Input": the proposer, the address IDs and the nominee.
  if (forProposal) {
    fields.push(
      'ClientDetails.FirstName', 'ClientDetails.LastName', 'ClientDetails.MobileNo', 'ClientDetails.Email',
      'ClientDetails.Salutation', 'ClientDetails.MaritalStatusID',
      'ClientDetails.ClientAddress.CommunicationAddress.Address1',
      'ClientDetails.ClientAddress.CommunicationAddress.StateID',
      'ClientDetails.ClientAddress.CommunicationAddress.DistrictID',
      'ClientDetails.ClientAddress.CommunicationAddress.CityID',
      'NomineeDetails.FirstName', 'NomineeDetails.DOB', 'NomineeDetails.NomineeRelationshipID',
    );
  }
  requireFields(body, fields, forProposal ? 'proposal' : 'premium');
  if (infinity && !(Array.isArray(body.lstFreeAddonsHI) && body.lstFreeAddonsHI.length)) {
    // "one should be always opted".
    throw validationError('Health Infinity needs one free add-on in lstFreeAddonsHI.', { missing: ['lstFreeAddonsHI'] });
  }

  const problems = [];
  for (const [path, value] of [
    ['Policy.PolicyStartDate', body.Policy.PolicyStartDate],
    ['Policy.PolicyEndDate', body.Policy.PolicyEndDate],
  ]) {
    if (!isDdMmYyyy(value)) problems.push(`${path} must be dd/MM/yyyy`);
  }
  if (!isDob(body.ClientDetails.DOB)) problems.push('ClientDetails.DOB must be dd/MM/yyyy');
  if (!INDUSIND_TENURES.includes(Number(body.Policy.Tenure))) problems.push('Policy.Tenure must be 1, 2 or 3');

  // Product code: the route decides it, the body has to agree.
  if (!isEmpty(body.Policy.ProductCode) && String(body.Policy.ProductCode) !== product.productCode) {
    problems.push(`Policy.ProductCode must be ${product.productCode} for ${product.name}`);
  }

  const planId = Number(body.RiskDetails.PlanID);
  const si = Number(body.RiskDetails.SumInsured);
  if (product.key === 'INFINITY') {
    if (!product.planIds.includes(planId)) problems.push(`RiskDetails.PlanID must be one of ${product.planIds.join(', ')}`);
    if (!product.sumInsured.includes(si)) problems.push(`RiskDetails.SumInsured must be one of ${product.sumInsured.join(', ')}`);
  } else {
    const plan = product.plans[planId];
    if (!plan) problems.push(`RiskDetails.PlanID must be one of ${Object.keys(product.plans).join(', ')}`);
    else if (!plan.sumInsured.includes(si)) problems.push(`RiskDetails.SumInsured must be one of ${plan.sumInsured.join(', ')} for plan ${planId}`);
  }

  const coverType = Number(body.RiskDetails.CoverTypeID);
  if (![INDUSIND_COVER_TYPE.FLOATER, INDUSIND_COVER_TYPE.INDIVIDUAL].includes(coverType)) {
    problems.push('RiskDetails.CoverTypeID must be 0 (floater) or 1 (individual)');
  }

  const members = Array.isArray(body.InsuredDetailsList) ? body.InsuredDetailsList : [];
  if (!members.length) problems.push('InsuredDetailsList must list at least one member');
  if (Number(body.RiskDetails.MemberCount) !== members.length) {
    problems.push('RiskDetails.MemberCount must equal the number of InsuredDetailsList members');
  }
  // Floater limits: "Max Number of members(floter)" — Infinity 8; Gain 8/10/12 by plan.
  const floaterMax = product.key === 'INFINITY' ? 8 : ({ 100: 8, 101: 10, 102: 12 }[planId] ?? 8);
  if (coverType === INDUSIND_COVER_TYPE.FLOATER && members.length > floaterMax) {
    problems.push(`a floater covers at most ${floaterMax} members`);
  }
  members.forEach((m, i) => {
    const at = `InsuredDetailsList[${i}]`;
    const rel = Number(m?.RelationshipWithProposerID);
    const memberFields = ['RelationshipWithProposerID', 'DOB', 'Gender', 'MaritalStatusID'];
    if (infinity) memberFields.push('FirstName', 'LastName', 'Height', 'Weight', 'OccupationID', 'IsAnyPreExistingIllness');
    // Gain's member Age: catalogue-mandatory, but absent from IndusInd's own
    // answered premium samples; required on a proposal.
    if (forProposal) memberFields.push('FirstName', 'LastName', 'Height', 'Weight', ...(infinity ? [] : ['Age']));
    for (const key of new Set(memberFields)) {
      if (isEmpty(m?.[key])) problems.push(`${at}.${key} is required`);
    }
    if (!infinity && isEmpty(m?.PreExistingDisease?.IsExistingIllness)) {
      problems.push(`${at}.PreExistingDisease.IsExistingIllness is required`);
    }
    if (!isEmpty(m?.DOB) && !isDob(m.DOB)) problems.push(`${at}.DOB must be dd/MM/yyyy`);
    if (!isEmpty(m?.RelationshipWithProposerID) && !INDUSIND_RELATIONSHIP[rel]) problems.push(`${at}.RelationshipWithProposerID ${rel} is not in the relationship master`);
    // Infinity "Common Masters" FloaterRelationship.
    if (product.key === 'INFINITY' && coverType === INDUSIND_COVER_TYPE.FLOATER && !INDUSIND_FLOATER_RELATIONSHIPS.includes(rel)) {
      problems.push(`${at}: relationship ${rel} cannot be on a Health Infinity floater (Self, Spouse, Son, Daughter only)`);
    }
  });

  if (problems.length) {
    throw validationError(`IndusInd ${forProposal ? 'proposal' : 'premium'} request is not valid: ${problems[0]}`, { problems });
  }
  return { quickQuote };
}

/** The product's request with the route's product code on it. */
function forProduct(product, body) {
  return { ...body, Policy: { ...body.Policy, ProductCode: product.productCode } };
}

// ── Coverage (Health Infinity) ──────────────────────────────────────────────

/**
 * CoverBenefitsForHealth. Only the Infinity specification lists a coverage
 * URL. The method is not stated; the "Coverage Input" sheet documents a
 * request body, so it is sent as a POST. Unverified until a live call.
 */
export async function coverage(productKey, body) {
  assertConfigured();
  const product = INDUSIND_PRODUCTS[productKey];
  if (!product?.paths.coverage) {
    throw validationError(`${product?.name || 'This product'} has no coverage API in IndusInd's kit.`);
  }
  if (!isPlainObject(body)) throw validationError('The request body must be the IndusInd request object.');
  const url = urlFor(product.paths.coverage);
  const request = withCredentials(forProduct(product, body));
  const response = await indusindRequest({ opName: 'coverage', method: 'POST', url, headers: apimHeaders(), data: request });
  const exchange = exchangeOf(response, { url, method: 'POST', request });
  if (response.status < 200 || response.status >= 300) throw Object.assign(httpFailure(response, 'coverage'), { exchange });
  const answer = asJson(response.data, 'coverage');
  const errs = readErrorMessages(answer);
  if (errs.errors.length) throw Object.assign(rejectedError(`IndusInd coverage: ${errs.errors[0]}`, { messages: errs.errors, errorCode: errs.errorCode }), { exchange });
  return {
    data: {
      product: product.key,
      discounts: answer.lstDiscountApplicable ?? null,
      chargeableAddons: answer.lstChargeableAddonsHI ?? null,
      freeAddons: answer.lstFreeAddonsHI ?? null,
      benefits: answer.LstHealthCoverageBenefitsDetails ?? null,
      response: withoutCredentials(answer),
    },
    exchange,
  };
}

// ── Premium ─────────────────────────────────────────────────────────────────

/** PremiumCalulationForHealth[Infinity]: quick quote or full premium. Creates nothing at IndusInd. */
export async function premium(productKey, body) {
  assertConfigured();
  const product = INDUSIND_PRODUCTS[productKey];
  if (!product) throw validationError('Unknown IndusInd product.');
  const { quickQuote } = checkRequest(product, body);
  const url = urlFor(product.paths.premium);
  const request = withCredentials(forProduct(product, body));
  const response = await indusindRequest({ opName: `${product.key.toLowerCase()} premium`, method: 'POST', url, headers: apimHeaders(), data: request });
  const exchange = exchangeOf(response, { url, method: 'POST', request });
  if (response.status < 200 || response.status >= 300) throw Object.assign(httpFailure(response, 'premium'), { exchange });

  const answer = asJson(response.data, 'premium');
  const errs = readErrorMessages(answer);
  const summary = premiumSummary(answer.Premium);
  if (errs.errors.length || summary.finalPremium === null) {
    const message = errs.errors[0] || 'IndusInd returned no FinalPremium';
    throw Object.assign(rejectedError(`IndusInd premium: ${message}`, {
      messages: errs.errors, errorCode: errs.errorCode, traceId: text(answer.TraceID) || null,
    }), { exchange });
  }
  return {
    data: {
      product: product.key,
      productCode: product.productCode,
      quickQuote,
      premium: summary,
      discounts: Array.isArray(answer.LstDiscount) ? answer.LstDiscount : [],
      zone: text(answer.RiskDetails?.Zone) || null,
      referral: errs.referral,
      traceId: text(answer.TraceID) || null,
      response: withoutCredentials(answer),
    },
    exchange,
  };
}

// ── Proposal ────────────────────────────────────────────────────────────────

/**
 * ProposalCreationForHealth. Never retried: a second attempt could create a
 * second proposal. An NSTP answer (ReferalMessages) still carries a
 * ProposalNo and is a success: the buyer pays, and IndusInd issue after their
 * tele-underwriting.
 */
export async function proposal(productKey, body) {
  assertConfigured();
  const product = INDUSIND_PRODUCTS[productKey];
  if (!product) throw validationError('Unknown IndusInd product.');
  checkRequest(product, body, { forProposal: true });
  const url = urlFor(product.paths.proposal);
  const request = withCredentials(forProduct(product, body));
  const response = await indusindRequest({
    opName: `${product.key.toLowerCase()} proposal`, method: 'POST', url, headers: apimHeaders(), data: request, maxRetries: 0,
    // Slower than the other operations at IndusInd's UAT (INDUSIND_PROPOSAL_TIMEOUT_MS).
    timeoutMs: config.timeouts.indusindProposal,
  });
  const exchange = exchangeOf(response, { url, method: 'POST', request });
  if (response.status < 200 || response.status >= 300) throw Object.assign(httpFailure(response, 'proposal'), { exchange });

  const answer = asJson(response.data, 'proposal');
  const errs = readErrorMessages(answer);
  const proposalNo = text(answer.Policy?.ProposalNo) || null;
  const summary = premiumSummary(answer.Premium);
  if (!proposalNo) {
    const message = errs.errors[0] || 'IndusInd returned no ProposalNo';
    throw Object.assign(rejectedError(`IndusInd proposal: ${message}`, {
      messages: errs.errors, errorCode: errs.errorCode, traceId: text(answer.TraceID) || null,
    }), { exchange });
  }
  if (summary.finalPremium === null) {
    // A proposal exists at IndusInd; without its amount it cannot be paid.
    throw Object.assign(parseError(`IndusInd proposal ${proposalNo} came back without Premium.FinalPremium`, {
      details: { proposalNo },
    }), { exchange });
  }
  return {
    data: {
      product: product.key,
      productCode: product.productCode,
      proposalNo,
      quoteNo: text(answer.Policy?.QuoteNo) || null,
      premium: summary,
      referral: errs.referral,
      // The NSTP samples carry no ErrMessages; a message here with a
      // ProposalNo is kept for the buyer, not treated as a refusal.
      messages: errs.errors,
      traceId: text(answer.TraceID) || null,
      response: withoutCredentials(answer),
    },
    exchange,
  };
}

// ── CKYC ────────────────────────────────────────────────────────────────────

// The documented request fields ("Request Field Details"), in the kit's order.
// "DL_No" as the field table spells it (the sample body has "DL_No " with a
// trailing space).
const CKYC_FIELDS = ['PAN', 'DOB', 'CKYC', 'MOBILE', 'PINCODE', 'BIRTHYEAR', 'ReturnURL', 'UNIQUEID',
  'CIN', 'VOTERID', 'DL_No', 'PASSPORT', 'AADHAAR_NO', 'FULLNAME', 'GENDER'];
const ID_FIELDS = ['PAN', 'CKYC', 'AADHAAR_NO', 'VOTERID', 'DL_No', 'PASSPORT', 'CIN'];

const yes = (v) => v === true || String(v ?? '').trim().toLowerCase() === 'true';

/**
 * Verify_CKYC_Details. ReturnURL and UNIQUEID are ours, never the caller's:
 * the document-upload page posts its result to ReturnURL with UNIQUEID.
 */
export async function verifyCkyc(input, { uniqueId }) {
  assertConfigured();
  if (!config.indusind.kycReturnUrl) {
    throw configError('IndusInd CKYC needs INDUSIND_KYC_RETURN_URL (the page posts its result there).', {
      details: { missing: ['INDUSIND_KYC_RETURN_URL'] },
    });
  }
  if (!isPlainObject(input)) throw validationError('The request body must be an object of the CKYC fields.');
  const request = Object.fromEntries(CKYC_FIELDS.map((k) => [k, text(input[k])]));
  request.ReturnURL = config.indusind.kycReturnUrl;
  request.UNIQUEID = uniqueId;
  request.PAN = request.PAN.toUpperCase();
  request.GENDER = request.GENDER.toUpperCase();

  const problems = [];
  if (!ID_FIELDS.some((k) => request[k])) problems.push(`one of ${ID_FIELDS.join(', ')} is required`);
  if (request.PAN && !/^[A-Z]{5}\d{4}[A-Z]$/.test(request.PAN)) problems.push('PAN is not a valid PAN');
  if (request.DOB && !/^(0[1-9]|[12]\d|3[01])-(0[1-9]|1[0-2])-\d{4}$/.test(request.DOB)) problems.push('DOB must be DD-MM-YYYY');
  if (request.GENDER && !['M', 'F', 'T'].includes(request.GENDER)) problems.push('GENDER must be M, F or T');
  if (request.PINCODE && !/^\d{6}$/.test(request.PINCODE)) problems.push('PINCODE must be 6 digits');
  if (request.AADHAAR_NO) {
    // "Mandatory for Aadhaar": DOB, GENDER, FULLNAME.
    for (const k of ['DOB', 'GENDER', 'FULLNAME']) if (!request[k]) problems.push(`${k} is required with AADHAAR_NO`);
  }
  if (problems.length) throw validationError(`CKYC request is not valid: ${problems[0]}`, { problems });

  const url = urlFor(INDUSIND_PATHS.ckyc);
  const response = await indusindRequest({
    opName: 'ckyc', method: 'POST', url, headers: apimHeaders('application/json', config.indusind.ckycSubscriptionKeyHeader), data: request,
  });
  const exchange = exchangeOf(response, { url, method: 'POST', request });
  if (response.status < 200 || response.status >= 300) throw Object.assign(httpFailure(response, 'CKYC'), { exchange });
  const answer = asJson(response.data, 'CKYC');

  const details = answer?.kyc_data?.CKYC?.result?.PERSONAL_DETAILS;
  const p = isPlainObject(details) ? details : null;
  const verified = yes(answer.KYC_Verified);
  return {
    data: {
      uniqueId,
      success: yes(answer.success),
      verified,
      panVerified: yes(answer.PAN_Verified),
      message: text(answer.message) || null,
      // The kit's success sample spells it " Unique_Id" (leading space).
      insurerUniqueId: text(answer.Unique_Id ?? answer[' Unique_Id']) || null,
      ckycNumber: p ? (text(p.CKYC_NO) || null) : null,
      // The document-upload page, for a buyer CKYC could not verify.
      documentUploadUrl: verified ? null : (text(answer.Endpoint_2_URL) || null),
      person: p ? {
        prefix: text(p.PREFIX) || null,
        firstName: text(p.FNAME) || null,
        middleName: text(p.MNAME) || null,
        lastName: text(p.LNAME) || null,
        fullName: text(p.FULLNAME) || null,
        gender: text(p.GENDER) || null,
        dob: text(p.DOB) || null,
        mobile: text(p.MOB_NUM) || null,
        email: text(p.EMAIL) || null,
        permanentAddress: {
          line1: text(p.PERM_LINE1) || null, line2: text(p.PERM_LINE2) || null, line3: text(p.PERM_LINE3) || null,
          city: text(p.PERM_CITY) || null, district: text(p.PERM_DIST) || null, state: text(p.PERM_STATE) || null,
          pincode: text(p.PERM_PIN) || null,
        },
        correspondenceAddress: {
          line1: text(p.CORRES_LINE1) || null, line2: text(p.CORRES_LINE2) || null, line3: text(p.CORRES_LINE3) || null,
          city: text(p.CORRES_CITY) || null, district: text(p.CORRES_DIST) || null, state: text(p.CORRES_STATE) || null,
          pincode: text(p.CORRES_PIN) || null,
        },
      } : null,
    },
    exchange,
  };
}

// ── Proposal status ─────────────────────────────────────────────────────────

/**
 * ProposalStatusForEndorsement: XML in, JSON out (as documented). Read only.
 * What a ProposalStatus value means for an issued policy is not documented
 * beyond the sample ("NEW" / "Pending"); a PolicyNumber on the answer is what
 * this integration treats as issued.
 */
export async function proposalStatus({ proposalNo = '', policyNumber = '' }) {
  assertConfigured();
  if (!proposalNo && !policyNumber) throw validationError('proposalNo or policyNumber is required.');
  if (proposalNo && !/^[A-Za-z0-9_-]{1,40}$/.test(proposalNo)) throw validationError('proposalNo is not valid.');
  if (policyNumber && !/^[A-Za-z0-9_-]{1,40}$/.test(policyNumber)) throw validationError('policyNumber is not valid.');
  const url = urlFor(INDUSIND_PATHS.proposalStatus);
  const request = proposalStatusRequestXml({ proposalNo, policyNumber });
  const response = await indusindRequest({
    opName: 'proposal status', method: 'POST', url, headers: apimHeaders('application/xml; charset=utf-8'), data: request,
    responseType: 'text', transformResponse: [(d) => d],
  });
  const exchange = exchangeOf(response, { url, method: 'POST', request: { proposalNo, policyNumber } });
  if (response.status < 200 || response.status >= 300) throw Object.assign(httpFailure(response, 'proposal status'), { exchange });

  let body;
  const raw = String(response.data ?? '').trim();
  if (raw.startsWith('{')) body = asJson(raw, 'proposal status');
  else if (raw.startsWith('<')) body = parseXml(raw, 'proposal status');
  else throw Object.assign(parseError('IndusInd proposal status answer is neither JSON nor XML'), { exchange });
  exchange.response = body;

  const status = readProposalStatus(body);
  if (!status.proposalNo && !status.policyNumber && status.errors.length) {
    throw Object.assign(rejectedError(`IndusInd proposal status: ${status.errors[0]}`, { messages: status.errors }), { exchange });
  }
  return { data: status, exchange };
}

// ── Policy schedule ─────────────────────────────────────────────────────────

/** DownloadScheduleLink: XML in, XML out. The link carries a token: it never leaves this service. */
export async function scheduleLink(policyNumber) {
  assertConfigured();
  if (!/^[A-Za-z0-9_-]{1,40}$/.test(String(policyNumber ?? ''))) throw validationError('policyNumber is not valid.');
  const url = urlFor(INDUSIND_PATHS.schedule);
  const request = scheduleRequestXml({ policyNumber });
  const response = await indusindRequest({
    opName: 'schedule link', method: 'POST', url, headers: apimHeaders('application/xml; charset=utf-8'), data: request,
    responseType: 'text', transformResponse: [(d) => d],
  });
  const exchange = exchangeOf(response, { url, method: 'POST', request: { policyNumber } });
  if (response.status < 200 || response.status >= 300) throw Object.assign(httpFailure(response, 'DownloadScheduleLink'), { exchange });
  const parsed = parseScheduleXml(response.data);
  exchange.response = { containsValidationErrors: parsed.containsValidationErrors, errors: parsed.errors, hasLink: Boolean(parsed.downloadLink) };
  if (!parsed.downloadLink) {
    const first = parsed.errors[0];
    throw Object.assign(rejectedError(`IndusInd DownloadScheduleLink: ${first?.message || 'no DownloadLink returned'}`, {
      errors: parsed.errors,
    }), { exchange });
  }
  return { data: { downloadLink: parsed.downloadLink }, exchange };
}

/** Is `host` one of the configured document hosts, or a subdomain of one? */
export function isAllowedDocumentHost(host) {
  const h = String(host || '').toLowerCase();
  const allowed = [...config.indusind.documentHosts];
  try { if (config.indusind.baseUrl) allowed.push(new URL(config.indusind.baseUrl).hostname); } catch { /* ignore */ }
  return allowed.some((a) => {
    const d = String(a).toLowerCase().replace(/^\*?\./, '');
    return d && (h === d || h.endsWith(`.${d}`));
  });
}

/**
 * The schedule PDF behind a DownloadLink. https only, the configured hosts
 * only (redirects checked hop by hop, at most 3), at most maxDocumentBytes,
 * and it must be a PDF.
 */
export async function downloadSchedulePdf(downloadLink) {
  let current = String(downloadLink || '');
  for (let hop = 0; hop <= 3; hop += 1) {
    let u;
    try { u = new URL(current); } catch { throw parseError('IndusInd DownloadLink is not a URL'); }
    if (u.protocol !== 'https:') throw upstreamError('IndusInd DownloadLink is not https; not fetched.', { details: { host: u.hostname } });
    if (!isAllowedDocumentHost(u.hostname)) {
      throw upstreamError(`IndusInd DownloadLink host ${u.hostname} is not in INDUSIND_DOCUMENT_HOSTS; not fetched.`, { details: { host: u.hostname } });
    }
    const response = await indusindRequest({
      opName: 'schedule pdf', method: 'GET', url: current, responseType: 'arraybuffer',
      timeoutMs: config.timeouts.indusindDocument,
      maxContentLength: config.indusind.maxDocumentBytes,
      headers: { Accept: 'application/pdf, */*;q=0.5' },
    });
    if ([301, 302, 303, 307, 308].includes(response.status) && response.headers?.location) {
      current = new URL(response.headers.location, current).toString();
      continue;
    }
    if (response.status !== 200) {
      throw upstreamError(`IndusInd schedule download answered HTTP ${response.status}`, { details: { httpStatus: response.status } });
    }
    const bytes = Buffer.from(response.data);
    if (bytes.length < 5 || bytes.subarray(0, 5).toString('latin1') !== '%PDF-') {
      throw parseError('IndusInd schedule download is not a PDF', { details: { contentType: response.headers?.['content-type'] || null, size: bytes.length } });
    }
    return { bytes, contentType: 'application/pdf', host: u.hostname };
  }
  throw upstreamError('IndusInd schedule download redirected too many times.');
}

/**
 * The policy schedule as { ok:true, bytes } or { ok:false, reason, retryable }:
 * the contract of the per-insurer FETCHERS in services/policyDocument.service.js
 * (branch feature/health-policy-pdf), so My Policies can send IndusInd's PDF
 * once that lands. Never throws.
 */
export async function fetchPolicyPdf(policyNumber) {
  try {
    const { data } = await scheduleLink(policyNumber);
    const { bytes } = await downloadSchedulePdf(data.downloadLink);
    return { ok: true, bytes };
  } catch (error) {
    const retryable = ['TIMEOUT_ERROR', 'UPSTREAM_ERROR'].includes(error.code)
      && !String(error.message).includes('INDUSIND_DOCUMENT_HOSTS');
    logger.warn(`policy pdf not fetched: [${error.code || 'ERROR'}] ${error.message}`);
    return { ok: false, reason: `${error.code || 'ERROR'}: ${error.message}`, retryable };
  }
}

export { urlFor, assertConfigured, checkRequest };
