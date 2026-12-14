// ─────────────────────────────────────────────────────────────────────────────
// What each health insurer's calls mean for My Policies. The ONLY insurer-
// specific part: services/policyRecorder.service.js does the rest the same way
// for everyone, and scripts/my-policies.js replays stored calls through the
// same functions.
//
// An adapter's `calls` maps an api_transactions api_name to a function of that
// call ({ requestPayload, responsePayload }) answering null or one event:
//
//   { type: 'buyer',  ref, buyer }                   who is buying
//   { type: 'paid',   ref }                          money taken, no number yet
//   { type: 'issued', ref, policyNumber, buyer?, … } the insurer's policy number
//
// `ref` is the insurer's own reference, the same from proposal to policy.
// `historyOnly`: read only by the script. Niva Bupa's own hooks (proposal and
// case controllers) already send these live.
//
// A NEW INSURER needs one adapter here. scripts/test-policy-recorder.js fails
// while a mounted insurer router has none.
// ─────────────────────────────────────────────────────────────────────────────
import { ITGI_API_NAMES } from '../constants/itgi.constants.js';
import { ICICI_API_NAMES } from '../constants/icici.constants.js';
import { CHOLA_API_NAMES, CHOLA_PROPOSAL_STATUS } from '../constants/chola.constants.js';
import { GALAXY_PAYMENT_STATUS } from '../constants/galaxy.constants.js';
import { INDUSIND_RELATIONSHIP } from '../constants/indusind.constants.js';
import { POLICY_STATUS } from '../constants/journey.constants.js';
import * as policyRepo from '../repositories/policy.repository.js';
import * as proposalRepo from '../repositories/proposal.repository.js';
import { isoDate, nivaBupaPolicyBody } from './myPolicies.service.js';

const text = (v) => (v === null || v === undefined ? '' : String(v).trim());
const money = (v) => (Number(v) > 0 ? Number(v) : undefined);
const list = (v) => (Array.isArray(v) ? v.filter((m) => m && typeof m === 'object') : []);
const name = (...parts) => parts.map(text).filter(Boolean).join(' ');
const day = (v) => isoDate(text(v).split(/[T ]/)[0]) || undefined;

/** 'SELF' → 'Self', 'FATHER_IN_LAW' → 'Father in law'. */
function relationLabel(value) {
  const s = text(value).toLowerCase().replace(/_/g, ' ');
  return s ? s.charAt(0).toUpperCase() + s.slice(1) : '';
}

function person({ fullName, relation, dob, gender }) {
  const g = text(gender).charAt(0).toUpperCase();
  return {
    name: text(fullName),
    relation: relationLabel(relation),
    ...(day(dob) ? { dob: day(dob) } : {}),
    ...(g === 'M' || g === 'F' ? { gender: g } : {}),
  };
}

/** The last day of cover: the day before the `years`-th anniversary. */
function endOf(start, years) {
  if (!start) return undefined;
  const d = new Date(`${start}T00:00:00Z`);
  if (Number.isNaN(d.getTime())) return undefined;
  d.setUTCFullYear(d.getUTCFullYear() + (Number(years) || 1));
  d.setUTCDate(d.getUTCDate() - 1);
  return d.toISOString().slice(0, 10);
}

// The plan names the website shows.
const ITGI_PLANS = { FHP: 'Family Health Protector', IHP: 'Individual Health Plan' };
const FG_PLANS = { HEALTH_ABSOLUTE: 'Health Absolute', HEALTH_TOTAL: 'Health Total', ADVANTAGE_TOP_UP: 'Advantage Top-Up' };
const CHOLA_PLANS = { FLEXI_HEALTH: 'Chola Flexi Health', SUPREME: 'Chola Flexi Health Supreme', SUPER_TOPUP: 'Chola Flexi Super Topup' };

// ── IFFCO Tokio: orderNo, from the proposal to the payment return ───────────
const iffco = {
  key: 'itgi',
  name: 'IFFCO-Tokio',
  router: 'createItgiRouter',
  calls: {
    [ITGI_API_NAMES.PROPOSAL]: ({ requestPayload: q, responsePayload: a }) => {
      const h = q?.health || {};
      const p = h.policyProfile || {};
      const members = list(h.individualMembers);
      return {
        type: 'buyer',
        ref: text(a?.orderNo),
        buyer: {
          mobile: text(p.mobile),
          email: text(p.emailId),
          holder: name(p.firstName, p.lastName),
          premium: money(h.premiumPayble), // ITGI's spelling
          plan: ITGI_PLANS[q?.contractType] || text(q?.contractType),
          cover: money(h.sumInsured) || money(members[0]?.sumInsured),
          insured: members.map((m) => person({
            fullName: name(m.firstName, m.lastName), relation: m.relationship, dob: m.dateOfBirth, gender: m.gender,
          })),
          startDate: day(h.inceptionDate),
          endDate: day(h.expirationDate),
        },
      };
    },
    // responsePayload is parsePaymentResponse(): only SUCCESS means a policy.
    [ITGI_API_NAMES.PAYMENT_CALLBACK]: ({ responsePayload: a }) => {
      if (!a?.succeeded) return null;
      return a.policyNo
        ? { type: 'issued', ref: text(a.orderNo), policyNumber: text(a.policyNo), premium: money(a.premiumPayable) }
        : { type: 'paid', ref: text(a.orderNo) };
    },
  },
};

// ── ICICI Lombard: TransactionId, from the quote to the status ──────────────
const iciciIssued = ({ requestPayload: q, responsePayload: a }) => {
  const ref = text(q?.TransactionId || a?.transactionId);
  // A draft can carry a number too: on a status answer only ACTIVE is issued.
  if (a?.policyNo && (a.policyStatus === undefined || text(a.policyStatus).toUpperCase() === 'ACTIVE')) {
    return { type: 'issued', ref, policyNumber: text(a.policyNo), startDate: day(a.startDate), endDate: day(a.endDate) };
  }
  return text(a?.paymentStatus).toLowerCase() === 'paid' ? { type: 'paid', ref } : null;
};

const icici = {
  key: 'elevate', // the website's key for ICICI Lombard
  name: 'ICICI Lombard',
  router: 'createIciciRouter',
  calls: {
    [ICICI_API_NAMES.PROPOSAL]: ({ requestPayload: q, responsePayload: a }) => ({
      type: 'buyer',
      ref: text(q?.TransactionId || a?.transactionId),
      buyer: {
        mobile: text(q?.Proposer?.MobileNo),
        email: text(q?.Proposer?.EmailId),
        holder: text(q?.Proposer?.Name),
        premium: money(a?.totalPremium) || money(list(q?.PaymentDetails)[0]?.Amount),
        plan: 'Elevate',
        cover: money(q?.SumInsured),
        insured: list(q?.Insured).map((m) => person({
          fullName: m.Name, relation: m.RelationshipWithProposer, dob: m.DateOfBirth, gender: m.Gender,
        })),
        startDate: day(a?.policyStartDate),
        endDate: day(a?.policyEndDate),
      },
    }),
    [ICICI_API_NAMES.POLICY_STATUS]: iciciIssued,
    [ICICI_API_NAMES.POLICY_SYNC]: iciciIssued,
  },
};

// ── Chola MS: GenconProposalNumber ──────────────────────────────────────────
// PolicyGeneration (website, ops, and the issuer itself, which Freecharge calls
// with no route around it) and the Freecharge status name both numbers. Three
// answer shapes: the issuer's { status }, the PG path's { succeeded } and the
// Freecharge row's { paymentStatus, issueStatus }, whose `succeeded` means paid.
const cholaIssued = ({ requestPayload: q, responsePayload: a }) => {
  const ref = text(a?.genconProposalNumber || q?.GenconProposalNumber);
  const policyNumber = text(a?.genconPolicyNumber);
  const issued = [a?.status, a?.outcome, a?.issueStatus].includes(CHOLA_PROPOSAL_STATUS.POLICY_ISSUED)
    || (a?.paymentStatus === undefined && a?.succeeded === true);
  if (issued && policyNumber && policyNumber !== '0') {
    return { type: 'issued', ref, policyNumber };
  }
  return a?.paymentStatus === 'SUCCESS' ? { type: 'paid', ref } : null;
};

const chola = {
  key: 'chola',
  name: 'Chola MS',
  router: 'createCholaRouter',
  calls: {
    [CHOLA_API_NAMES.PROPOSAL]: ({ requestPayload: q, responsePayload: a }) => {
      const startDate = day(q?.PolicyStartDate);
      const members = list(q?.InsuredDetails);
      return {
        type: 'buyer',
        ref: text(a?.genconProposalNumber),
        buyer: {
          mobile: text(q?.MobileNumber),
          email: text(q?.EmailID),
          holder: text(q?.CustomerName),
          premium: money(a?.premium),
          plan: CHOLA_PLANS[q?.product] || 'Chola Health',
          cover: money(members[0]?.SumInsured),
          insured: members.map((m) => person({
            fullName: m.InsuredName, relation: m.Relation, dob: m.DOB, gender: m.Gender,
          })),
          startDate,
          endDate: endOf(startDate, q?.Tenure),
        },
      };
    },
    [CHOLA_API_NAMES.POLICY_GENERATION]: cholaIssued,
    [CHOLA_API_NAMES.OPS_POLICY_GENERATION]: cholaIssued,
    [CHOLA_API_NAMES.FREECHARGE_STATUS]: cholaIssued,
  },
};

// ── Generali Central (formerly Future Generali) ─────────────────────────────
// FG's audit rows hold XML or bare references, never the buyer. Every issuance
// (after payment, or the raw /issue route) goes through fgApi.issuePolicy, whose
// input carries the buyer, so the one observe() there is enough.
export const FG_ISSUED = 'FG_POLICY_ISSUED';

const fg = {
  key: 'fg',
  name: 'Generali Central',
  router: 'createFgRouter',
  calls: {
    [FG_ISSUED]: ({ requestPayload: q, responsePayload: a }) => {
      if (!a?.ok || !a.policyNo) return null;
      const c = q?.client || {};
      const members = list(q?.risk?.members);
      return {
        type: 'issued',
        ref: text(q?.receipt?.uniqueTranKey) || text(a.policyNo),
        policyNumber: text(a.policyNo),
        buyer: {
          mobile: text(c.address1?.mobileNo),
          email: text(c.address1?.email),
          holder: name(c.firstName, c.lastName),
          premium: money(q?.receipt?.amount),
          plan: FG_PLANS[q?.product] || text(q?.product),
          cover: money(members[0]?.sumInsured),
          insured: members.map((m) => person({
            fullName: m.insuredName, relation: m.relation, dob: m.insuredDob, gender: m.insuredGender,
          })),
          startDate: day(q?.policy?.startDate),
          endDate: day(q?.policy?.endDate),
        },
      };
    },
  },
};

// ── Galaxy Health ───────────────────────────────────────────────────────────
// The audit rows are masked, so galaxyPayment observes these itself: the order
// (buyer), GHI's payment result (paid), and GHI's policy callback (issued, the
// policy number; GHI's "Proposal Consumer Callback" spec), all by our order id.
export const GALAXY_ORDER = 'GALAXY_PAYMENT_ORDER';
export const GALAXY_RESULT = 'GALAXY_PAYMENT_RESULT';
export const GALAXY_POLICY = 'GALAXY_POLICY_ISSUED';

const galaxy = {
  key: 'galaxy',
  name: 'Galaxy Health',
  router: 'createGalaxyRouter',
  calls: {
    [GALAXY_ORDER]: ({ requestPayload: q, responsePayload: a }) => ({
      type: 'buyer',
      ref: text(a?.orderId),
      buyer: {
        mobile: text(q?.mobileNo),
        email: text(q?.emailId),
        holder: name(q?.firstName, q?.lastName),
        premium: money(Number(q?.txnAmount) / 100), // paise
        plan: 'Galaxy Marvel',
      },
    }),
    [GALAXY_RESULT]: ({ responsePayload: a }) => (
      a?.status === GALAXY_PAYMENT_STATUS.CHARGED ? { type: 'paid', ref: text(a.orderId) } : null
    ),
    [GALAXY_POLICY]: ({ responsePayload: a }) => (
      text(a?.orderId) && text(a?.policyNumber)
        ? { type: 'issued', ref: text(a.orderId), policyNumber: text(a.policyNumber) }
        : null
    ),
  },
};

// ── IndusInd General: ProposalNo, from the proposal to ProposalStatus ───────
// The audit rows are masked, so the IndusInd controller observes these two
// itself: the proposal it sent with IndusInd's answer, and a ProposalStatus
// answer carrying a PolicyNumber (the browser's payment return never counts).
export const INDUSIND_BUYER = 'INDUSIND_PROPOSAL_BUYER';
export const INDUSIND_ISSUED = 'INDUSIND_POLICY_ISSUED';

// IndusInd's Gender master: 0 male, 1 female.
const indusindGender = (v) => ({ 0: 'M', 1: 'F' }[text(v)] || '');

const indusind = {
  key: 'indusind',
  name: 'IndusInd General',
  router: 'createIndusindRouter',
  calls: {
    [INDUSIND_BUYER]: ({ requestPayload: q, responsePayload: a }) => {
      const c = q?.ClientDetails || {};
      const risk = q?.RiskDetails || {};
      return {
        type: 'buyer',
        ref: text(a?.proposalNo),
        buyer: {
          mobile: text(c.MobileNo),
          email: text(c.Email),
          holder: name(c.FirstName || c.ForeName, c.LastName), // ForeName: IndusInd's samples
          premium: money(a?.premium?.finalPremium),
          plan: a?.product === 'GAIN' ? 'IndusInd Health Gain' : 'IndusInd Health Infinity',
          cover: money(risk.SumInsured),
          insured: list(q?.InsuredDetailsList).map((m) => person({
            fullName: name(m.FirstName, m.LastName),
            relation: INDUSIND_RELATIONSHIP[text(m.RelationshipWithProposerID)] || '',
            dob: m.DOB,
            gender: indusindGender(m.Gender),
          })),
          startDate: day(q?.Policy?.PolicyStartDate),
          endDate: day(q?.Policy?.PolicyEndDate),
        },
      };
    },
    [INDUSIND_ISSUED]: ({ responsePayload: a }) => (
      a?.policyNumber ? { type: 'issued', ref: text(a.proposalNo), policyNumber: text(a.policyNumber) } : null
    ),
  },
};

// ── Niva Bupa: SOURCING_APPNO, then their POLICY_CODE ───────────────────────
const nivabupa = {
  key: 'nivabupa',
  name: 'Niva Bupa',
  router: 'createNivabupaRouter',
  historyOnly: true,
  calls: {
    DATAPUSH: ({ requestPayload: q, responsePayload: a }) => {
      const pushed = proposalRepo.extractDataPush(a);
      if (!proposalRepo.isDataPushSuccess(pushed.status)) return null;
      const body = nivaBupaPolicyBody(q, { stage: 'paid' });
      if (!body) return null;
      const { insurer, insurerName, reference, stage, ...buyer } = body;
      // The policy code is what proposal-status is later asked by.
      return { type: 'paid', ref: reference, alias: text(pushed.policyCode), buyer };
    },
    PROPOSAL_STATUS: ({ requestPayload: q, responsePayload: a }) => {
      const s = policyRepo.extractPreIssuanceStatus(a);
      if (!s.policyNumber || policyRepo.mapPolicyStatus(s.status) !== POLICY_STATUS.ISSUED) return null;
      return { type: 'issued', ref: text(q?.ApplicationNumber), policyNumber: text(s.policyNumber) };
    },
  },
};

export const ADAPTERS = [iffco, icici, chola, fg, galaxy, indusind, nivabupa];

const BY_API_NAME = new Map(ADAPTERS.flatMap((adapter) => Object.keys(adapter.calls).map((api) => [api, adapter])));

/** The api_names worth reading from api_transactions. */
export const API_NAMES = [...BY_API_NAME.keys()];

/** { adapter, event } for one call, or null when it means nothing for My Policies. */
export function readCall(entry) {
  const adapter = BY_API_NAME.get(entry?.apiName);
  if (!adapter || entry.status === 'FAILED' || entry.status === 'TIMEOUT') return null;
  const event = adapter.calls[entry.apiName](entry);
  return event?.ref ? { adapter, event } : null;
}
