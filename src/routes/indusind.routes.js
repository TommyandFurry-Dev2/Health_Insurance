import express from 'express';
import * as controller from '../controllers/indusind.controller.js';

const router = express.Router();

// ─────────────────────────────────────────────────────────────────────────────
// IndusInd General health routes (Health Infinity 2824, Health Gain 2888).
//
// Each insurer call is named after IndusInd's own operation, per product:
//
//   POST /indusind/health-infinity/coverage   CoverBenefitsForHealth (Infinity only)
//   POST /indusind/health-infinity/premium    PremiumCalulationForHealthInfinity
//   POST /indusind/health-infinity/proposal   ProposalCreationForHealth (HealthInfinityAPIService)
//   POST /indusind/health-gain/premium        PremiumCalulationForHealth
//   POST /indusind/health-gain/proposal       ProposalCreationForHealth (Services)
//   POST /indusind/ckyc                       Verify_CKYC_Details
//
// The payment leg is a browser GET of IndusInd's payment page; this service
// builds its URL and reads the outcome from IndusInd's ProposalStatus. The
// policy schedule comes from DownloadScheduleLink. See docs/indusind.md.
// ─────────────────────────────────────────────────────────────────────────────

// Configured? Prints no values.
router.get('/indusind/config/test', controller.testConfig);

// Reference data the website builds bodies with.
router.get('/indusind/masters', controller.masters);
router.get('/indusind/pincode/:pin', controller.pincode);

// ── Quote → proposal ────────────────────────────────────────────────────────
// Pricing only — nothing is created at IndusInd.
router.post('/indusind/health-infinity/coverage', controller.infinityCoverage);
router.post('/indusind/health-infinity/premium', controller.infinityPremium);
router.post('/indusind/health-gain/premium', controller.gainPremium);

// Creates a proposal at IndusInd (ProposalNo). Never retried.
router.post('/indusind/health-infinity/proposal', controller.infinityProposal);
router.post('/indusind/health-gain/proposal', controller.gainProposal);

// ── KYC ─────────────────────────────────────────────────────────────────────
router.post('/indusind/ckyc', controller.ckyc);

// ⚠️ INDUSIND_KYC_RETURN_URL: IndusInd's document-upload page posts here
// through the buyer's browser. Must stay reachable; `all`: the method is not
// documented.
router.all('/indusind/kyc/return', controller.kycReturn);
router.get('/indusind/kyc/result/:token', controller.kycResult);

// ── Payment ─────────────────────────────────────────────────────────────────
router.post('/indusind/payment/session', controller.paymentSession);

// ⚠️ INDUSIND_PAYMENT_RETURN_URL (Responseurl): IndusInd append ?Output=…
// and send the buyer here. Must never 404 or rate-limit.
router.all('/indusind/payment/return', controller.paymentReturn);

// What /indusind-return reads, by the session token (never by ProposalNo).
router.get('/indusind/payment/result/:token', controller.paymentResult);
router.get('/indusind/payment/result/:token/document', controller.paymentDocument);

export default router;
