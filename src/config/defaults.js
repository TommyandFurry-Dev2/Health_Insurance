// ─────────────────────────────────────────────────────────────────────────────
// Bundled fallbacks — the ONLY place in this codebase where a NivaBupa URL,
// credential, key or channel constant appears as a literal.
//
// Nothing outside this file reads a literal endpoint or secret: every module
// goes through config/env.js, which resolves `process.env.X || DEFAULTS.x`. So
// moving UAT → production is `.env` changes and nothing else.
//
// Why the fallbacks exist at all, rather than requiring every variable:
// this is inherited behaviour from the working implementation and removing it
// would change it. Production's `.env` is gitignored and the deploy pipeline
// never edits it, so a newly-added variable silently never reaches production —
// falling back to the known-good UAT value means a plain deploy keeps serving
// instead of erroring on a variable nobody knew to add. `process.env` always
// wins when it is set.
//
// ⚠️ These are UAT values. A production deployment MUST override every entry
// under `nivabupa` in its own `.env` — otherwise it will quietly transact
// against UAT. config/validate.js prints a warning at boot naming every value
// that came from this table instead of the environment, and refuses to start
// when NODE_ENV=production leaves a production-critical one unset.
//
// The two deliberate exceptions with NO fallback are caseApi.userId and
// caseApi.clientId: NivaBupa ship no sample values for those
// (24_PROPOSAL_STATUS_POLICY_DOWNLOAD.txt labels them "Partner specific to be
// shared separately on mail"), so they fail loudly rather than sending
// "undefined" credentials.
// ─────────────────────────────────────────────────────────────────────────────

// Values that must differ between UAT and production. Every one of these is
// listed in config/validate.js's PRODUCTION_REQUIRED set.
export const NIVABUPA_UAT_DEFAULTS = {
  // OAuth client_credentials pair for the /api/generic/* family
  // (token / premium / uwDecision / datapush).
  clientId: 'cdceaca20073415586ed9e28c7337ae1',
  clientSecret: 'idcscs-91476a29-94d2-494f-bbb4-990c28984050',
  identifierCode: 'BR08860001',
  tokenUrl: 'https://digitaluat.nivabupa.com/api/generic/token',
  scope: 'https://uat.nbhi.ohi.ocs.oraclecloud.com/uat/urn::ohi-components-apis',

  premiumUrl: 'https://digitaluat.nivabupa.com/api/generic/premium',
  uwDecisionUrl: 'https://digitaluat.nivabupa.com/api/generic/uwDecision',
  dataPushUrl: 'https://digitaluat.nivabupa.com/api/generic/datapush',

  // Case API (Proposal Status / Policy Download) — different host prefix
  // (/caseapi/), different credential pair, token goes in an `access_token`
  // header rather than `Authorization`.
  caseApiTokenUrl: 'https://digitaluat.nivabupa.com/caseapi/api/auth/v1/getauthtoken',
  proposalStatusUrl: 'https://digitaluat.nivabupa.com/caseapi/api/common/getpreissuancestatus',
  policyDownloadUrl: 'https://digitaluat.nivabupa.com/caseapi/api/document/getalldocument',

  // Payment — Juspay-backed gateway page plus the WCF SOAP service that
  // encrypts the outbound querystring and decrypts the return callback.
  paymentGatewayUrl: 'https://paymbhid.nivabupa.com/Pages/getPaymentValues.aspx',
  soapUrl: 'https://uat-transactions.nivabupa.com/websiteService/Service1.svc',
  paymentEncryptionKey: 'nivabupauat@(!!*()@',
  // "!max#bupa@" confirmed working 2026-07-28 by direct test — cleanly
  // decrypted a real returnMessage (sourcingsystem=TOMMYANDFURRY, the old
  // value). NivaBupa support's "!max#bupaNovacred@" (for sourcingsystem=
  // Novacred) has NOT decrypted anything successfully in testing.
  paymentDecryptionKey: '!max#bupa@',
};

// ─────────────────────────────────────────────────────────────────────────────
// IFFCO Tokio (ITGI) — Partner Health.
//
// Deliberately NOT symmetrical with NIVABUPA_UAT_DEFAULTS above: there is no
// host, no credential, no partner code here, and there must never be one.
//
// The NivaBupa table holds UAT values because that behaviour was inherited from
// a working deployment and removing it would change it (see its own note). ITGI
// arrives new, so it starts with the property that table cannot have: nothing
// in this codebase knows an ITGI hostname. A process without ITGI_BASE_URL,
// ITGI_USERNAME, ITGI_PASSWORD and ITGI_PARTNER_CODE cannot reach ITGI at all —
// the endpoints answer 503 naming the missing variables instead of quietly
// transacting against staging, which is what a bundled default would do the
// first time somebody deployed without setting them.
//
// What IS here is the API contract: the request paths appended to the base URL.
// Those are identical in UAT and production — they are what the endpoints are
// CALLED, not where they live — so they are not environment configuration. They
// stay overridable all the same (ITGI_*_PATH), so a path change on ITGI's side
// is still a .env edit rather than a release.
// ─────────────────────────────────────────────────────────────────────────────
export const ITGI_DEFAULTS = {
  // Appended to ITGI_BASE_URL. Verified against ITGI_PARTNER_HEALTH_KIT v3.5
  // (health) and Partner CKYC Kit v1.4.1 (kyc).
  paths: {
    premium: '/partner-services/health/premium',
    proposal: '/partner-services/health/proposal',
    // The hosted gateway page the buyer's browser is POSTed to. Not called
    // server-to-server — ITGI return the same URL on the proposal response as
    // `itgiPaymentUrl`, and that value is preferred over this one.
    paymentInitiate: '/partner-services/transaction/initiate',
    paymentConfirmation: '/partner-services/payment/confirmation',
    policyDownload: '/partner-services/policy/download',
    // CKYC. Only source of `itgiKYCReferenceNo`, which every proposal needs.
    kycFetch: '/partner-services/kyc/fetch',
    kycCreate: '/partner-services/kyc/create',
  },

  // FHP (family floater, one policy-level sum insured) or IHP (individual, one
  // sum insured per member). Applied when a caller sends no contractType.
  contractType: 'FHP',

  // Every ITGI route lives under this prefix. Not env-driven, for the same
  // reason APP_DEFAULTS.pathPrefix is not: it is baked into the route table
  // (routes/itgi.routes.js) AND it is the tail of the response URL registered
  // with ITGI against our partner code — an env var here could change neither.
  pathPrefix: '/iffcotokio',

  // SPA route the payment return redirects to, appended to FRONTEND_URL.
  frontendReturnPath: '/iffcotokio-return',

  // CKYC create carries base64 document uploads (PAN/address proof/photograph),
  // which do not fit the 100kb express.json default the NivaBupa router uses.
  jsonBodyLimit: '6mb',

  // Retries on transport failures and 502/503/504 only — never on a 200 that
  // carried a validation error[], which would just repeat the rejection.
  maxRetries: 2,
};

// ─────────────────────────────────────────────────────────────────────────────
// Future Generali (FG) — TCS "BO" health SOAP service, GC-CKYC/NL-CKYC and the
// web-aggregator payment gateway.
//
// Follows the ITGI rule above, not the NivaBupa one: there is NO host, NO
// credential, NO agent/vendor/branch code and NO gateway URL here, and there
// must never be one. A process without FG_BO_BASE_URL, FG_VENDOR_CODE,
// FG_AGENT_CODE and FG_BRANCH_CODE cannot reach FG at all — the endpoints
// answer 503 naming the missing variables instead of quietly transacting
// against UAT, which is what a bundled default does the first time somebody
// deploys without setting them.
//
// Two things in particular are deliberately absent, because the working
// NovaCred implementation bundled them and that is exactly what this project's
// ITGI rule exists to prevent:
//
//   * the payment gateway URL. That implementation shipped BOTH a UAT and a
//     PRODUCTION URL plus a boolean to pick between them, so a build could be
//     one unset boolean away from taking real money on a test tenant, or from
//     sending a live buyer to UAT. Here there is ONE variable,
//     FG_PAYMENT_GATEWAY_URL, with no default: whichever environment's URL is
//     in .env is the only one this process can reach.
//   * the DES key and IV that decrypt FG's payment response. They are
//     credentials, they live in .env, and .env.example documents which values
//     FG publish for them.
//
// What IS here is CONTRACT — the service paths appended to a base URL, the SOAP
// namespace, FG's documented "partner has none" placeholders, and our own route
// prefixes. Those are identical in UAT and production (they are what the
// endpoints are CALLED, not where they live), and they stay overridable so a
// path change on FG's side is a .env edit rather than a release.
// ─────────────────────────────────────────────────────────────────────────────
export const FG_DEFAULTS = {
  // Appended to FG_BO_BASE_URL / FG_PDF_BASE_URL. Verified against the TCS
  // Health API Kit's own Postman collections.
  paths: {
    // The BO service — every quote, proposal and issuance. Contract: IService.
    boService: '/BO/Service.svc',
    // The policy document — a DIFFERENT WCF endpoint with a different contract
    // (IService1). Split out so it can be pointed elsewhere without moving the
    // BO service.
    pdfService: '/TCSPDFService/Service1.svc',
  },

  // The SOAP namespace FG's WSDL publishes. A protocol constant, not an
  // address: it is never resolved and never differs between environments.
  soapTempuri: 'http://tempuri.org/',

  // Every FG route lives under this prefix. Not env-driven, for the same reason
  // ITGI_DEFAULTS.pathPrefix is not: it is baked into the route table
  // (routes/fg.routes.js) AND it is the tail of the ResponseURL handed to FG's
  // gateway on every payment, so an env var here could change neither.
  pathPrefix: '/future-generali',

  // SPA route the payment return redirects to, appended to FG_FRONTEND_URL (or
  // FRONTEND_URL). Only an opaque token travels on that URL — never a payment detail.
  frontendReturnPath: '/fg-return',

  // Where each payment's chosen return page waits for FG's callback, relative
  // to the working directory (gitignored), and for how long it counts.
  returnTargetDir: 'data/fg-return-targets',
  returnTargetTtlHours: 72,

  // FG's documented placeholders for a partner they have issued no gateway
  // identity to ("NA" per the v1.39 parameter sheet). Protocol values, not
  // credentials — but they DO go into the CheckSum, so a partner who was issued
  // real ones and left these unset gets a checksum FG reject. config/validate.js
  // names them at boot for exactly that reason.
  paymentUserIdentifier: 'NA',
  paymentUserId: 'NA',
  // "Vendor Type": blank/0 = .Net, 1 = PHP (v1.39). Declares which reference
  // implementation produced the CheckSum, not who we are, and is optional. UAT
  // accepts '1', which is what has worked to date.
  paymentVendor: '1',

  // Receipt <TransactionDate>/<TranRefNoDate> carry the time as well as the
  // date, matching FG's own post-payment issuance sample
  // ("16/04/2026 10:21:59"). Set FG_RECEIPT_DATE_WITH_TIME=false for the
  // 10-character form the FHA field table documents.
  receiptDateWithTime: true,

  // How long a parsed payment result stays retrievable by its token.
  resultTtlMs: 30 * 60 * 1000,

  // <source> on FG's Common Reconciliation Service (FetchTRNDetails). A
  // protocol constant, not an address: their own example sends "webaggregator",
  // the alternative being "Quickpay" for their retail channel.
  reconcileSource: 'webaggregator',

  // Rupees the reconciled amount may differ from the amount collected before it
  // is treated as tampering rather than rounding. FG return the gateway's own
  // figure, which can sit a rupee off a paise-level premium — their sample
  // shows PaymentAmount 2530 against premiums carried to two decimals.
  reconcileAmountTolerance: 1,

  // FG's CKYC create/status bodies are small, but the callback and proposal
  // payloads are not, and the FG router parses form posts from the gateway.
  jsonBodyLimit: '2mb',
};

// ─────────────────────────────────────────────────────────────────────────────
// ICICI Lombard — "Elevate" Health (JWT-authenticated REST/JSON).
//
// Follows the ITGI / FG rule, not the NivaBupa one: there is NO host, NO login,
// NO password, NO AES key and NO client name here, and there must never be one.
// The working NovaCred implementation bundled the UAT host as a default for
// EL_BASE_URL — that is exactly the default this rule exists to remove. A
// process without EL_BASE_URL, EL_LOGIN and EL_PASSWORD (plus EL_AES_KEY unless
// the password is supplied pre-encrypted) cannot reach ICICI at all; the
// /icici-lombard endpoints answer 503 naming the missing variables.
//
// What IS here is CONTRACT — the request paths appended to EL_BASE_URL (from
// IL's "Elevate_Fresh_API_Kit_V3", "CKYC_API_Kit_V2" and
// "AccessToken_and_EncryptedKey"), identical in UAT and production, plus the
// behaviour defaults the working implementation shipped. Paths stay
// overridable (EL_*_PATH) so a path change on IL's side is a .env edit.
// ─────────────────────────────────────────────────────────────────────────────
export const ICICI_DEFAULTS = {
  paths: {
    token: '/auth-api/access/token',
    premium: '/health-fresh/elevate/generic/premium',
    proposal: '/health-fresh/elevate/generic/proposal-payment',
    policySync: '/health-servicing/payment/generic/sync',
    policyStatus: '/health-servicing/proposal/generic/status',
    emiDue: '/health-servicing/emi/generic/getdue',
    emiProcess: '/health-servicing/emi/generic/process',
    // {clientname} and {transactionId} are interpolated per call.
    coi: '/generic/common/customer/{clientname}/certificate/health/{transactionId}',
    zone: '/Generic/Health/Zone',
    ckyc: '/generic/common/ckyc/generic/health/ckyc',
    ovdInitiate: '/generic/common/ckyc/generic/health/ovdinitiate',
  },

  // Every ICICI route lives under this prefix. Not env-driven, for the same
  // reason the other insurer prefixes are not: it is baked into the route table
  // (routes/icici.routes.js).
  pathPrefix: '/icici-lombard',

  // IL's usual password scheme when a plaintext password + key are shared.
  // Unused when EL_PASSWORD_PRE_ENCRYPTED=true.
  aesMode: 'aes-128-ecb',

  // Refresh the JWT this many seconds before its stated expiry.
  tokenSkewSeconds: 60,

  // Business-call retries on transport failures and 502/503/504 — the working
  // implementation's EL_MAX_RETRIES default. The token call uses 1.
  maxRetries: 2,

  // First retry delay; doubles per attempt. The working implementation's
  // HTTP_RETRY_BASE_DELAY_MS default.
  retryBaseDelayMs: 500,

  // The OVD upload is the reason ICICI needs more than express's 100kb default:
  // the SPA sends two proofs of up to 2 MB each, base64-encoded (x4/3) in one
  // JSON body. 6mb holds that pair — the same limit ITGI's CKYC create uses for
  // its base64 documents. The working implementation parsed up to 5mb.
  jsonBodyLimit: '6mb',
};

// ─────────────────────────────────────────────────────────────────────────────
// Chola MS (Cholamandalam MS General Insurance) — Health (OAuth2 REST/JSON),
// plus the CKYC e-policy portal.
//
// Follows the ITGI / FG / ICICI rule, not the NivaBupa one: there is NO host,
// NO client id/secret, NO intermediary code and NO CKYC private key here, and
// there must never be one. The working NovaCred implementation bundled the UAT
// hosts as defaults for CHOLA_BASE_URL, CHOLA_CKYC_BASE_URL and
// CHOLA_TOPUP_PROPOSAL_URL — exactly the defaults this rule exists to remove. A
// process without CHOLA_BASE_URL, CHOLA_CLIENT_ID, CHOLA_CLIENT_SECRET and
// CHOLA_INTERMEDIARY_CODE cannot reach Chola at all; the /chola-ms endpoints
// answer 503 naming the missing variables.
//
// What IS here is CONTRACT — the request paths appended to the two base URLs
// (from Chola's Flexi Health / Supreme / Super Topup and UAT_CKYC Postman
// collections), identical in UAT and production, plus the behaviour defaults
// the working implementation shipped. Paths stay overridable (CHOLA_*_PATH) so
// a path change on Chola's side is a .env edit.
// ─────────────────────────────────────────────────────────────────────────────
export const CHOLA_DEFAULTS = {
  paths: {
    // Appended to CHOLA_BASE_URL.
    token: '/oauth2/token',
    // Every product operation. {product} is the product's path segment
    // (constants/chola.constants.js CHOLA_PRODUCTS) and {operation} one of
    // PremiumComputation | ProposalSave | PolicyGeneration | PolicySchedule.
    product: '/endpoint/{product}/v1.0.0/{operation}',
    // Appended to CHOLA_CKYC_BASE_URL. Case-sensitive exactly as the kit spells
    // them: Auth is under /epolicyv3api, Verify and Query under /Epolicyv3API.
    ckycAuth: '/epolicyv3api/api/KYC/CholaMS_CKYC_Auth',
    ckycVerify: '/Epolicyv3API/api/KYC/CholaMS_CKYC_Verify',
    ckycQuery: '/Epolicyv3API/api/KYC/CholaMS_CKYC_Query',
  },

  // Every Chola route lives under this prefix. Not env-driven, for the same
  // reason the other insurer prefixes are not: it is baked into the route table
  // (routes/chola.routes.js).
  pathPrefix: '/chola-ms',

  // How the BACKEND tags payment when it builds PolicyGeneration itself (the ops
  // route, and the website's route under APD): PG_CHOLA | PG_DIRECT | APD. The
  // working implementation's default.
  paymentMode: 'PG_CHOLA',

  // Refresh the OAuth2 token this many seconds before its stated expiry.
  tokenSkewSeconds: 60,

  // Product-call retries on transport failures and 502/503/504 — the working
  // implementation's CHOLA_MAX_RETRIES default. The token and CKYC calls use 1,
  // and the backend-built PolicyGeneration 0 (it is sent once, never retried).
  maxRetries: 2,

  // First retry delay; doubles per attempt. The working implementation's
  // HTTP_RETRY_BASE_DELAY_MS default.
  retryBaseDelayMs: 500,

  // The working implementation parsed every body up to 5mb. Chola carry no
  // document uploads, but a family ProposalSave is not small, and matching the
  // limit it has always run under costs nothing.
  jsonBodyLimit: '5mb',
};

// ─────────────────────────────────────────────────────────────────────────────
// Chola MS — the Freecharge payment gateway (FCPG) Chola collect premium
// through, reached on Chola's own WSO2 gateway. The merchant is Chola's.
//
// Same rule as CHOLA_DEFAULTS: no host, no client id/secret, no merchant id and
// no checkout or callback URL here. What IS here is contract — the request
// paths from Chola's "Free Charge APIs" Postman collection, appended to
// CHOLA_FREECHARGE_BASE_URL (CHOLA_BASE_URL when unset) — and the currency the
// collection sends. Paths stay overridable (CHOLA_FREECHARGE_*_PATH).
// ─────────────────────────────────────────────────────────────────────────────
export const CHOLA_FREECHARGE_DEFAULTS = {
  paths: {
    // Used only while CHOLA_FREECHARGE_TOKEN_URL is unset: Chola are to share
    // the final token URL separately.
    token: '/oauth2/token',
    encrypt: '/endpoint/free-charge/v1/crypto/encrypt',
    decrypt: '/endpoint/free-charge/v1/crypto/decrypt',
    txnStatus: '/endpoint/free-charge/v1/checkout/txn/status',
    payLinkCreate: '/endpoint/free-charge/v1/paylinkqr/create',
    payLinkStatus: '/endpoint/free-charge/v1/payment/link/status',
    refund: '/endpoint/free-charge/v1/refund',
  },

  currency: 'INR',
};

// ─────────────────────────────────────────────────────────────────────────────
// Galaxy Health Insurance (GHI, CBOS-GX V2) — moved from the working
// implementation (novacred-insurance-integrations, :4002), whose defaults these
// are, unchanged.
//
// Same rule as CHOLA_DEFAULTS: no host, no channel id, no appKey, no GHI public
// key, no producer code and no ops key here — those are GHI-issued and per
// environment (GX_BASE_URL, GX_CHANNEL_ID, GX_APP_KEY, GX_GHI_STATIC_PUBLIC_KEY,
// GX_PRODUCER_CODE, GX_OPS_KEY). What IS here is the agreed crypto contract
// (validated with GHI in both directions on 27 Oct 2026), the key-day timing
// GHI asked for (mail of 29 Oct 2026) and the behaviour of the working
// implementation.
// ─────────────────────────────────────────────────────────────────────────────
export const GALAXY_DEFAULTS = {
  // Our identity in GH-CLIENT-CONTEXT and the User-Agent CBOS issued with the
  // appKey ("Galaxy-NovaCred", GHI mail of 28 Oct 2026).
  srcSystemName: 'NovaCred',
  srcClientId: 'API',
  userAgent: 'Galaxy-NovaCred',
  clientIp: 'S2S',

  crypto: {
    rsaPadding: 'oaep',      // oaep | pkcs1
    oaepHash: 'sha256',      // sha256 | sha1
    aesMode: 'aes-256-gcm',  // aes-256-gcm | aes-256-ecb | aes-256-cbc
    aesIvLength: 32,         // bytes, GCM only
    aesTagLength: 16,        // bytes, GCM only
  },

  // GHI keys + NovaCred keypairs (services/galaxyKeyStore.service.js).
  // Git-ignored. Must be on disk a deploy does not overwrite.
  keyStoreDir: './data/galaxy-keys',

  // The daily getCurrentPubKey job. OFF by default: exactly one process per GHI
  // environment may run it (every fetch registers a new NovaCred key with GHI).
  keyScheduler: false,
  // HH:MM IST. GHI: "Non-PRD: 5:05 AM onwards, PRD: 12:05 AM onwards".
  keyRefreshAt: '05:05',
  keyRetryMinutes: 15,

  // Business-call retries on transport failures and 502/503/504 (key fetches
  // are never retried) — the working implementation's HTTP_MAX_RETRIES and
  // HTTP_RETRY_BASE_DELAY_MS defaults.
  maxRetries: 2,
  retryBaseDelayMs: 500,

  // The working implementation parsed every body up to 5mb; uploadDocument
  // carries a base64 file.
  jsonBodyLimit: '5mb',

  // The payment leg (services/galaxyPayment.service.js): order records and
  // captures of GHI's redirect/callback (git-ignored), and the lifetime of the
  // Bearer token our token API gives GHI for the callback.
  payment: {
    storeDir: './data/galaxy-payments',
    tokenTtlSeconds: 3600,
    // After GHI's Collection callback marks an order paid, send its proposal again
    // with the payment attached (galaxyCollection.service.js). GX_COLLECTION_ATTACH=false
    // stops that; the order then says why, and scripts/galaxy-attach-collection.js
    // can send it later.
    attachCollection: true,
  },
};

// IndusInd General (Health Infinity 2824, Health Gain 2888). No host and no
// credential here: the kit gives the host only as a UAT example and masks every
// credential (docs/indusind.md). These are this service's own operating values.
export const INDUSIND_DEFAULTS = {
  // The APIM subscription key's header, as IndusInd's UAT gateway answered on
  // 3 Dec 2026: the premium, proposal-status and schedule APIs take only
  // Ocp-Apim-Subscription-Key (APIM's default; "Subscription-Key" is answered 403
  // like no key at all), Verify_CKYC_Details only "Subscription-Key", as its
  // document says (INDUSIND_SUBSCRIPTION_KEY_HEADER, INDUSIND_CKYC_SUBSCRIPTION_KEY_HEADER).
  subscriptionKeyHeader: 'Ocp-Apim-Subscription-Key',
  ckycSubscriptionKeyHeader: 'Subscription-Key',
  // The payment page takes it as a query parameter, by this name.
  subscriptionKeyParam: 'subscription-key',
  // Retries cover transport failures and 502/503/504 only, and never
  // ProposalCreation (a retried proposal could create a second one).
  maxRetries: 2,
  retryBaseDelayMs: 500,
  // Body limit for the inbound KYC and payment returns.
  inboundBodyLimit: '256kb',
  // Where payment sessions, results and KYC results wait, relative to the
  // working directory (gitignored like data/galaxy-payments).
  storeDir: './data/indusind',
  // How long a payment or KYC session can still be completed or read.
  sessionTtlHours: 72,
  // An upstream re-check of a payment result at most this often per session.
  recheckMinSeconds: 15,
  // Policy schedules are fetched from IndusInd's DownloadLink. Only these hosts
  // (and their subdomains) are fetched. reliancegeneral.co.in is the host of the
  // sample DownloadLink in DownloadScheduleLink.docx; the API host is added at
  // run time.
  documentHosts: 'reliancegeneral.co.in',
  // A policy schedule larger than this is refused.
  maxDocumentBytes: 15 * 1024 * 1024,
  // UAT only, while INDUSIND_PINCODE_MASTER_FILE is unset: the PIN codes whose
  // StateID / DistrictID / CityID IndusInd's own kit samples carry (proposal and
  // premium JSON logs), relative to the repo root. Never used in production:
  // there an unset file answers 503, as before.
  uatPincodeMasterFile: 'src/constants/indusind/pincode-master-uat-kit.csv',
};

// Novacred's own channel identity on every UW Decision / Data Push request
// (NivaBupa's observations on our payload, 2026-08-07). Not per-buyer data —
// there is no form field or API response any of them could come from.
//
// NivaBupa could reassign the branch/agent codes per partner, so all three are
// env-overridable; the values here are authoritative until they do.
export const PROPOSAL_DEFAULTS = {
  // POLICY.POLICY_OTHER_DETAILS.LOGIN_BRANCH_CODE / NOC_BRANCH_CODE — both were
  // going out null.
  loginBranchCode: '511101',
  nocBranchCode: '511101',
  // POLICY.SOURCING_INFO.AGENT_INFO.AGENT_CODE — was null. Same value as the
  // OAuth Identifier_code (NIVABUPA_IDENTIFIER_CODE).
  agentCode: 'BR08860001',
  // POLICY.PAYMENT_INFO.PAYMENT_COLLECT_MODE — was ''. "OL" = collected online,
  // which every payment through the Juspay gateway is.
  paymentCollectMode: 'OL',
  // POLICY.PAYMENT_INFO.PAYMENT_RECEIVED_FLAG — was 'N'. Data Push only runs
  // after a SUCCESS callback, so the money is always in by then.
  paymentReceivedFlag: 'Y',
};

// Applied to every payment/initiate request before the caller's own body is
// spread over them. Gateway-contract values, not per-buyer data.
export const PAYMENT_DEFAULTS_VALUES = {
  paymentType: 'mxbpofflinewithoutemi',
  isjuspay: 'yes',
};

// Per-attempt HTTP budgets, milliseconds.
export const TIMEOUT_DEFAULTS = {
  token: 15000,
  api: 20000,
  soap: 20000,
  // Data Push gets its own, much longer budget. 20s is fine for Premium and
  // UW, which compute and answer; Data Push writes a proposal and, when
  // underwriting comes back NSTP, hands it to a manual workflow — measured
  // live on 2026-08-06 as still not answering at 20s, which aborted the call
  // with no idea whether the proposal had been created.
  //
  // That ambiguity is the expensive failure here: payment has already been
  // taken by the time this runs, so giving up early risks money moving
  // against a policy nobody can account for. Waiting is strictly better than
  // guessing.
  //
  // Kept under the frontend's own 60s axios timeout (nivabupaClient.js) so
  // this server is what gives up first and can report why, rather than the
  // browser cutting a live request and leaving no server-side record.
  dataPush: 55000,
  // NivaBupa KYC. The CKYC OTP calls go through to the CKYC registry, and
  // NivaBupa's own Postman samples show EKYCOTPDetailEnc at 58s and
  // EKYCDetailEnc at 63s. Cutting those short would waste an OTP.
  kyc: 120000,

  // ── IFFCO Tokio ──
  // Premium and proposal answer in ~1s on staging, but the same host has been
  // seen taking far longer under load, and a proposal that times out has an
  // unknown outcome (an orderNo may exist). 60s rather than 20s.
  itgi: 60000,
  // CKYC create is the outlier: measured at 44 SECONDS on ITGI staging
  // (2026-08-25, the run that returned IURN UVXPSRBNIFZ2JK) against ~1s for
  // every health call. It writes to CERSAI through ITGI, and a timeout costs
  // the customer their document uploads, so it gets triple the health budget.
  itgiCkycCreate: 120000,

  // ── Future Generali ──
  // Quote (ENQ) and proposal validation (CRT) answered in 1.6–6.8s on FG's UAT.
  // 30s leaves headroom without letting a hung SOAP call occupy a worker.
  fg: 30000,
  // Issuance gets its own, much longer budget. CreatePolicy with a filled
  // Receipt writes a policy, a receipt AND an application at FG's end; quoting
  // and validating write nothing. Measured on UAT 2026-08-17: a real issuance
  // did not answer inside 30s at all.
  //
  // That is the expensive failure in this whole integration — the premium has
  // already been collected by the time issuance runs, so giving up early leaves
  // a PAID customer with an outcome nobody can see, and the service has to
  // record it as `unresolved` rather than as a failure precisely because FG may
  // have created the policy anyway. Waiting is strictly better than guessing.
  fgIssuance: 120000,
  // GC-CKYC/NL-CKYC are ordinary REST calls, but CKYC goes out to CERSAI behind
  // FG, so it gets more room than a quote.
  fgCkyc: 60000,
  // The policy document is fetched over a link FG return, and the documents run
  // to ~500 KB.
  fgPdf: 60000,

  // ── ICICI Lombard ──
  // The working implementation's HTTP_TIMEOUT_MS default, which every Elevate
  // call (token included) ran under. Kept under the frontend's 60s axios budget.
  icici: 30000,

  // ── Chola MS ──
  // The working implementation's HTTP_TIMEOUT_MS default, which every Chola
  // call (token and CKYC included) ran under. Kept under the SPA's 60s axios
  // budget (api/cholaClient.js).
  chola: 30000,
  // PolicyGeneration built by the BACKEND (APD) gets its own, much longer
  // budget. It took 23.8 s on UAT (2026-09-28) against the 30 s above, and
  // giving up early is the expensive failure: the request has been sent, the
  // deposit may be debited, and the proposal becomes NEEDS_REVIEW for a person
  // to reconcile. The working implementation hard-coded this value.
  cholaPolicyGeneration: 120000,

  // ── Galaxy Health ──
  // The working implementation's HTTP_TIMEOUT_MS default, which every GHI call
  // ran under. Kept under the SPA's 45s galaxyClient budget for one attempt.
  galaxy: 30000,

  // ── IndusInd General ──
  // No measured figure yet (no credentials, no live call). 30s per attempt,
  // like ICICI and Chola, under the SPA's 60s budget. ProposalCreation is never
  // retried, so its one attempt gets the whole budget.
  indusind: 30000,
  // ProposalCreation alone: IndusInd's UAT had not answered a Health Infinity
  // proposal after 30s on 19 Dec 2026, while its quotes took 3-4s. Never
  // retried, so this is the whole wait; under the website's 100s indusindClient.
  indusindProposal: 90000,
  // The policy schedule PDF, fetched from IndusInd's DownloadLink.
  indusindDocument: 60000,
};

// Ours, not NivaBupa's — see config/env.js for why each default is what it is.
export const APP_DEFAULTS = {
  port: 4000,
  devFrontendUrl: 'http://localhost:5173',
  prodFrontendUrl: 'https://insurance.tommyandfurry.com',
  // Where handlePaymentReturn 302s the buyer after decrypting the callback.
  frontendReturnPath: '/nivabupa-return',
  // Where NivaBupa's HOSTED KYC page sends the buyer when they finish — a page
  // of the SPA, not a route of ours. Sent as CallBack_URL on RedirectionLinkEnc.
  frontendKycReturnPath: '/nivabupa-kyc-return',
  // The public URL registered with NivaBupa as `returnPath`.
  prodPaymentReturnUrl: 'https://ondc.healthinsurance.tommyandfurry.com/health/nivabupa/payment/return',
  // Frontends allowed to name their own payment return page on payment/initiate
  // (frontendReturnUrl): the new site, on UAT and in production. Comma-separated.
  // The old app names none and keeps returning to FRONTEND_URL.
  frontendReturnOrigins: 'https://uat-site.tommyandfurry.com,https://www.tommyandfurry.com',
  // Added on a local run only (NODE_ENV=development, or a FRONTEND_URL on this
  // machine), so a local backend can send the local Vite dev server (the same
  // address as devFrontendUrl) back to itself.
  devFrontendReturnOrigins: 'http://localhost:5173,http://127.0.0.1:5173',
  // Where each payment's chosen return page waits for its gateway callback,
  // relative to the working directory (gitignored), and for how long it counts.
  returnTargetDir: 'data/nivabupa-return-targets',
  returnTargetTtlHours: 72,
  // Every NivaBupa route lives under this prefix.
  pathPrefix: '/nivabupa',
  // Compatibility alias: the ONDC backend served every route under /health too,
  // so a deployed frontend build whose base URL still ends in /health keeps
  // working without a rebuild. Empty string disables the alias.
  aliasPrefix: '/health',
  corsOrigins: '*',
};

// MySQL — the journey tables live in the host Laravel application's schema
// (policy_db), which owns the `users` table journeys attach to.
export const DB_DEFAULTS = {
  connection: 'mysql',
  host: '127.0.0.1',
  port: 3306,
  database: 'policy_db',
  username: 'root',
  poolSize: 10,
  connectTimeoutMs: 10000,
};

// External API call log (docs/api-logging.md). Files, so it needs no database.
export const API_LOG_DEFAULTS = {
  // Relative to the project, not to the directory the process was started in.
  dir: 'logs/api-calls',
  retentionDays: 30,
  // Per file, and for the whole log: past it the oldest days are removed first.
  maxFileMb: 50,
  maxTotalMb: 2048,
  // Per body, after documents have been left out of it.
  maxBodyKb: 2048,
};

export const JOURNEY_DEFAULTS = {
  // How long a broken journey stays resumable. 7 days: long enough to cover
  // a buyer who abandons at payment and comes back the following weekend,
  // short enough that stale quotes (whose premium is only valid for the
  // premiumCalculationDate sent upstream) are not silently resumed months
  // later at a price NivaBupa would no longer honour.
  ttlDays: 7,
  // Journeys idle longer than this are swept to ABANDONED by the sweeper so
  // funnel reporting distinguishes "still deciding" from "gone".
  abandonAfterHours: 48,
  sweepIntervalMinutes: 60,
};
