// ─────────────────────────────────────────────────────────────────────────────
// IndusInd General Insurance (formerly Reliance General) — health constants.
//
// Every value here is taken from IndusInd's integration kit
// (IndusInd_Health_Integration.zip, received 2026-12-03). Nothing below is
// inferred from another insurer:
//
//   _infinity/…/Integration API(Health Infinity) Specification.docx   URLs, method sequence
//   _infinity/…/HealthInfinity Catalouge.xlsx                         fields, masters
//   _gain/…/Integration API(Health Gain 2888) Specification.docx       URLs, method sequence
//   _gain/…/HG_3.0_Catalogue.xlsx                                     fields, masters
//   */payment_API_Online.docx                                         payment page + Output
//   */DownloadScheduleLink.docx                                       policy schedule (XML)
//   Common_CKYC_and_ProposalStatus/APIM_ProposalStatusAPI_VERSION_1.2.5.txt
//   _ekyc/…/CKYC Details - Technical document_APIM_UAT_1.1.doc        Verify_CKYC_Details
//   _ekyc/…/document for End point 2.pdf                              the document-upload KYC page
//   _ekyc/…/Document of Added New Tags CKYC_07_12_2022.docx           CKYC/PanNo on the payment URL
//
// Host: the kit documents ONE host, https://api.brobotinsurance.com (Azure APIM;
// the CKYC document calls it "UAT"). No production host is in the kit, so the
// host is INDUSIND_BASE_URL with no default.
//
// Every business call carries UserID, SourceSystemID and AuthToken in its body
// (DownloadScheduleLink: SecureAuthToken). The kit masks all of them as XXXXXX.
// The APIM subscription key is documented as a header for CKYC
// ("Subscription-Key") and as a query parameter on the payment page
// ("subscription-key"); see config/env.js.
// ─────────────────────────────────────────────────────────────────────────────

import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

export const INDUSIND_PROVIDER = 'indusind';

// Every IndusInd route lives under this prefix (and the /health alias).
export const INDUSIND_PATH_PREFIX = '/indusind';

// The two products in the kit. Values verbatim from the specifications and
// catalogues.
export const INDUSIND_PRODUCTS = Object.freeze({
  INFINITY: Object.freeze({
    key: 'INFINITY',
    name: 'Health Infinity',
    productCode: '2824',
    // "Common Masters" → Plan: ID 84 "Plan A".
    planIds: Object.freeze([84]),
    // "Common Masters" → SumInsured.
    sumInsured: Object.freeze([1000000, 1500000, 5000000, 10000000, 20000000, 30000000, 50000000]),
    paths: Object.freeze({
      coverage: '/smartzone-health1/api/Services/CoverBenefitsForHealth?productcode=2824&planId=84',
      premium: '/smartzone-health1/API/HealthInfinityAPIService/PremiumCalulationForHealthInfinity',
      proposal: '/smartzone-health1/api/HealthInfinityAPIService/ProposalCreationForHealth',
    }),
  }),
  GAIN: Object.freeze({
    key: 'GAIN',
    name: 'Health Gain',
    productCode: '2888',
    // "Large Masters" → Planwise SumInsured, BussinessTypeId 1 (new business).
    plans: Object.freeze({
      100: Object.freeze({ name: 'Plus', sumInsured: Object.freeze([300000, 500000]) }),
      101: Object.freeze({ name: 'Power', sumInsured: Object.freeze([1000000, 1500000, 2000000]) }),
      102: Object.freeze({ name: 'Prime', sumInsured: Object.freeze([2500000, 3000000, 5000000, 10000000, 30000000, 50000000]) }),
    }),
    paths: Object.freeze({
      // The Gain specification lists no coverage URL of its own.
      coverage: null,
      premium: '/smartzone-health1/api/Services/PremiumCalulationForHealth',
      proposal: '/smartzone-health1/api/Services/ProposalCreationForHealth',
    }),
  }),
});

/** 'INFINITY' | 'GAIN' from a route segment (health-infinity / health-gain) or a product code. */
export function productFor(value) {
  const v = String(value ?? '').trim().toLowerCase();
  if (v === 'health-infinity' || v === 'infinity' || v === '2824') return INDUSIND_PRODUCTS.INFINITY;
  if (v === 'health-gain' || v === 'gain' || v === '2888') return INDUSIND_PRODUCTS.GAIN;
  return null;
}

// Calls shared by both products.
export const INDUSIND_PATHS = Object.freeze({
  // Verify_CKYC_Details: POST, JSON, Subscription-Key header (every other API: Ocp-Apim-Subscription-Key).
  ckyc: '/Verify_CKYC_Details',
  // The payment page: a browser GET, never called by this service.
  payment: '/common/PaymentIntegration/PaymentIntegration',
  // XML in, XML out.
  schedule: '/common/api/service/DownloadScheduleLink',
  // XML in, JSON out (APIM_ProposalStatusAPI_VERSION_1.2.5.txt).
  proposalStatus: '/common/API/Service/ProposalStatusForEndorsement',
});

// The website pages the buyer is sent back to (INDUSIND_FRONTEND_RETURN_URL and
// INDUSIND_FRONTEND_KYC_RETURN_URL must end in these). Shared by the session
// service and config/validate.js.
export const INDUSIND_PAYMENT_RETURN_PAGE = '/indusind-return';
export const INDUSIND_KYC_RETURN_PAGE = '/indusind-kyc-return';

// The names this integration's calls are audited under (api_transactions and
// health_indusind_api_logs).
export const INDUSIND_API_NAMES = Object.freeze({
  COVERAGE: 'INDUSIND_COVERAGE',
  PREMIUM: 'INDUSIND_PREMIUM',
  PROPOSAL: 'INDUSIND_PROPOSAL',
  CKYC: 'INDUSIND_CKYC',
  KYC_RETURN: 'INDUSIND_KYC_RETURN',
  PAYMENT_SESSION: 'INDUSIND_PAYMENT_SESSION',
  PAYMENT_RETURN: 'INDUSIND_PAYMENT_RETURN',
  PROPOSAL_STATUS: 'INDUSIND_PROPOSAL_STATUS',
  SCHEDULE: 'INDUSIND_SCHEDULE',
  POLICY_PDF: 'INDUSIND_POLICY_PDF',
});

// PaymentType on the payment URL: "Gate way identification number (Masters ID
// should be "1")" — payment_API_Online.docx.
export const INDUSIND_PAYMENT_TYPE = '1';

// The payment page redirects to Responseurl + "?Output=" + these fields joined
// by '|' (payment_API_Online.docx, "Output Parameter Description").
export const INDUSIND_OUTPUT_FIELDS = Object.freeze([
  'status', // 1 – Success, 0 – Failure
  'policyNumber',
  'transactionNumber',
  'optionalValue',
  'gatewayName',
  'proposalNo',
  'transactionStatus',
]);

export const INDUSIND_OUTPUT_STATUS = Object.freeze({ SUCCESS: '1', FAILURE: '0' });

// ── Masters used to check a request before it is sent ───────────────────────
// Verbatim IDs from "Common Masters" (Infinity) and "Small Masters" (Gain),
// which agree on every value below.

export const INDUSIND_GENDER = Object.freeze({ MALE: 0, FEMALE: 1, MALE_TRANSGENDER: 2, FEMALE_TRANSGENDER: 3 });

export const INDUSIND_MARITAL_STATUS = Object.freeze({
  1951: 'Married', 1952: 'Single', 1953: 'Divorcee', 1954: 'Widow', 1994: 'Widower',
});

// RiskDetails / InsuredDetailsList RelationshipWithProposerID.
export const INDUSIND_RELATIONSHIP = Object.freeze({
  345: 'Self', 320: 'Spouse', 321: 'Son', 322: 'Daughter', 319: 'Father', 1255: 'Mother',
  2058: 'Father In Law', 2057: 'Mother In Law', 2059: 'Son In Law', 2060: 'Daughter In Law',
  2063: 'Grand Father', 2064: 'Grand Mother', 2061: 'Grand Son', 2062: 'Grand Daughter',
  324: 'Brother', 323: 'Sister', 2671: 'Brother In Law', 2672: 'Sister In Law',
  3095: 'Nephew', 3759: 'Niece',
});

// Infinity "Common Masters" → FloaterRelationship.
export const INDUSIND_FLOATER_RELATIONSHIPS = Object.freeze([345, 320, 321, 322]);

// NomineeDetails NomineeRelationshipID ("Nominee RelationshipWithProposer").
export const INDUSIND_NOMINEE_RELATIONSHIP = Object.freeze({
  1255: 'Mother', 1256: 'Employer', 319: 'Father', 320: 'Spouse', 321: 'Son', 322: 'Daughter',
  323: 'Sister', 324: 'Brother', 325: 'Others', 1986: 'Dependant Father', 1987: 'Dependant Mother',
});

export const INDUSIND_COVER_TYPE = Object.freeze({ FLOATER: 0, INDIVIDUAL: 1 });

export const INDUSIND_BUSINESS_TYPE = Object.freeze({ NEW: 1, RENEWAL: 2, ROLLOVER: 5 });

export const INDUSIND_TENURES = Object.freeze([1, 2, 3]);

// The free add-on Health Infinity requires ("one should be always opted",
// HealthInfinity Catalouge.xlsx, Proposal Creation Input row 156), as every
// Infinity sample sends it.
export const INDUSIND_INFINITY_FREE_ADDON = Object.freeze({
  FreeAddonsIdHI: 3, FreeAddonsDescHI: 'More Global', IsFree: true,
});

// The masters a website form is built from (occupation, state, Gain plan-wise
// sum insured), extracted verbatim from the two catalogues; the file records
// each workbook's sha256. Read the way constants/galaxy's dictionary is.
const MASTERS_FILE = fileURLToPath(new URL('./indusind/masters.json', import.meta.url));
export const INDUSIND_MASTERS = Object.freeze(JSON.parse(fs.readFileSync(MASTERS_FILE, 'utf8')));
