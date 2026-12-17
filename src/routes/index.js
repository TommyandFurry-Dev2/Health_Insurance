import express from 'express';
import cors from 'cors';

import config from '../config/env.js';
import db from '../db/index.js';
import auth_routes from './auth.routes.js';
import quote_routes from './quote.routes.js';
import proposal_routes from './proposal.routes.js';
import payment_routes from './payment.routes.js';
import case_routes from './case.routes.js';
import kyc_routes from './nivabupaKyc.routes.js';
import journey_routes from './journey.routes.js';
import itgi_routes from './itgi.routes.js';
import fg_routes from './fg.routes.js';
import icici_routes from './icici.routes.js';
import chola_routes from './chola.routes.js';
import galaxy_routes from './galaxy.routes.js';
import { paymentBodyError as galaxyPaymentBodyError } from '../controllers/galaxy.controller.js';
import { GALAXY_PATH_PREFIX } from '../constants/galaxy.constants.js';
import indusind_routes from './indusind.routes.js';
import { INDUSIND_PATH_PREFIX } from '../constants/indusind.constants.js';
import { resolveJourney } from '../middleware/journeyContext.js';
import { logRequest } from '../middleware/requestLogger.js';
import { errorHandler, notFound } from '../middleware/errorHandler.js';
import { requireIciciClientEnvironment } from '../middleware/iciciClientEnvironment.js';
import { requireFgClientEnvironment } from '../middleware/fgClientEnvironment.js';

// Every NivaBupa route lives under this one prefix, and so does every piece of
// middleware below — nothing in this router runs for a path outside it. That
// scoping is what lets the same router be mounted twice (at '/' and at the
// compatibility alias) without its middleware running twice for one request.
//
// The literal, not config.pathPrefix, because the route tables in the sibling
// *.routes.js files and the journey regex in middleware/journeyContext.js
// contain the same literal; config re-exports it for the payment-return
// default URL.
export const NIVABUPA_PATH_PREFIX = '/nivabupa';

// Every IFFCO Tokio route lives under this one prefix, and so does every piece
// of its middleware — the same scoping property NIVABUPA_PATH_PREFIX has, and
// for the same reason: it lets createItgiRouter() be mounted twice (at '/' and
// at the compatibility alias) without its middleware running twice.
//
// A literal, and not env-driven, for one more reason than the NivaBupa prefix
// has: it is the tail of the payment response URL REGISTERED WITH ITGI against
// our partner code —
//   https://<host>/health/iffcotokio/payment/return
// — so it is fixed on their side. An env var here could not change what they
// redirect to; it could only move this service's route away from it, which is
// precisely the failure that loses a policy number.
export const ITGI_PATH_PREFIX = '/iffcotokio';

// Every Future Generali route lives under this one prefix, and so does every
// piece of its middleware — the same scoping property the two prefixes above
// have, and for the same reason: it lets createFgRouter() be mounted twice (at
// '/' and at the compatibility alias) without its middleware running twice.
//
// A literal, not env-driven, for the same reason ITGI_PATH_PREFIX is not: it is
// the tail of the ResponseURL this service sends to FG's payment gateway on
// every payment, so an env var here could not change where FG post the outcome
// — it could only move this service's route away from it, which is precisely
// the failure that loses a paid buyer's WS_P_ID and PGID.
export const FG_PATH_PREFIX = '/future-generali';

// Every ICICI Lombard route lives under this one prefix, and so does every piece
// of its middleware — the same scoping property the three prefixes above have,
// and for the same reason: it lets createIciciRouter() be mounted twice (at '/'
// and at the compatibility alias) without its middleware running twice.
//
// A literal, not env-driven, like the others. Unlike ITGI and FG there is no
// payment callback behind it that an insurer holds a copy of — ICICI's hosted
// gateway returns the buyer to the SPA directly — so it is fixed only by the
// route table (routes/icici.routes.js) and the SPA's api/elevate.js.
export const ICICI_PATH_PREFIX = '/icici-lombard';

// Every Chola MS route lives under this one prefix, and so does every piece of
// its middleware — the same scoping property the four prefixes above have, and
// for the same reason: it lets createCholaRouter() be mounted twice (at '/' and
// at the compatibility alias) without its middleware running twice.
//
// A literal, not env-driven, like the others. Like ICICI there is no payment
// callback behind it that an insurer holds a copy of — Chola's hosted payment
// page returns the buyer to the SPA directly — so it is fixed only by the route
// table (routes/chola.routes.js) and the SPA's api/chola.js.
export const CHOLA_PATH_PREFIX = '/chola-ms';

// Every Galaxy Health route lives under this prefix ('/galaxy-health', defined
// in constants/galaxy.constants.js), and so does every piece of its middleware
// — the same scoping property the prefixes above have, for the same reason.
export { GALAXY_PATH_PREFIX };

// Every IndusInd General route lives under this prefix ('/indusind', defined
// in constants/indusind.constants.js), and so does every piece of its
// middleware — the same scoping property, for the same reason. It is also the
// tail of the two return URLs IndusInd's pages send the buyer to
// (INDUSIND_PAYMENT_RETURN_URL, INDUSIND_KYC_RETURN_URL).
export { INDUSIND_PATH_PREFIX };

// verify: captures the exact raw bytes on req.rawBody before the body is
// decoded — kept from the original backend for diagnosing the NivaBupa
// payment/return callback (does not change parsing behavior for any route).
const captureRawBody = (req, res, buf) => { req.rawBody = buf; };

// `origins` defaults to the NivaBupa/global list, which is what every existing
// caller passes (none) — the parameter exists so the ITGI router can be given
// ITGI_CORS_ORIGINS when a deployment needs the two to differ. Behaviour with
// no argument is unchanged.
function corsOptions(origins = config.corsOrigins) {
  return origins === '*'
    ? {}
    : { origin: origins.split(',').map((o) => o.trim()).filter(Boolean) };
}

// The NivaBupa router, self-contained: its own CORS policy, its own body
// parsers and its own access log, all scoped to NIVABUPA_PATH_PREFIX.
//
// Three properties of this stack are load-bearing and must not be "tidied up"
// into an app-level equivalent:
//   * CORS — the journey endpoints use PATCH and PUT, so any allow-list must
//     admit them or a browser preflight fails.
//   * no rate limiting — NivaBupa's gateway POSTs /nivabupa/payment/return
//     server-to-server; a 429 there means the buyer paid and never got a
//     confirmation.
//   * body parsing — express.json()/urlencoded() with the raw-body verify hook
//     and the default 100kb limit. req.rawBody is what the payment callback
//     falls back to when form decoding mangles a '+' in the ciphertext.
export function createNivabupaRouter() {
  const router = express.Router();

  router.use(
    NIVABUPA_PATH_PREFIX,
    cors(corsOptions()),
    express.json({ verify: captureRawBody }),
    // NivaBupa's payment gateway posts the return callback as a form body, not JSON.
    express.urlencoded({ extended: true, verify: captureRawBody }),
    logRequest,
  );

  // Journey routes are mounted ABOVE resolveJourney, and the order is load-bearing.
  //
  // resolveJourney deletes journeyId / resumeToken from req.body so the
  // pass-through controllers below cannot forward them into a NivaBupa payload
  // (see middleware/journeyContext.js). The journey endpoints take those same two
  // values as legitimate body fields — POST /nivabupa/journey/resume is nothing
  // but a resumeToken — so running the middleware first would strip the very
  // field the handler needs and answer 400 on every resume.
  router.use(journey_routes);   // POST/GET/PATCH/PUT /nivabupa/journey/*

  // Everything below is a NivaBupa pass-through: resolve the optional journey and
  // scrub the identity fields out of the forwarded body. Registered here rather
  // than in app.js so it runs for both mount points ('/' and the compatibility
  // alias) without being wired up twice.
  router.use(NIVABUPA_PATH_PREFIX, resolveJourney);

  router.use(auth_routes);      // GET  /nivabupa/token/test
  router.use(quote_routes);     // POST /nivabupa/premium
  router.use(proposal_routes);  // POST /nivabupa/uw-decision, /nivabupa/datapush
  router.use(payment_routes);   // POST /nivabupa/payment/initiate, /nivabupa/payment/return
  router.use(case_routes);      // POST /nivabupa/proposal-status, /nivabupa/policy-download
  router.use(kyc_routes);       // POST /nivabupa/kyc/RedirectionLinkEnc, /GetKycStatusEnc, /EKYCOTPDetailEnc, /EKYCDetailEnc, /ReSendOTPEnc

  // Path-scoped, so a request that is not for this router falls through to
  // app.js's own handlers instead of being answered here.
  router.use(NIVABUPA_PATH_PREFIX, notFound);
  router.use(NIVABUPA_PATH_PREFIX, errorHandler);

  return router;
}

// The IFFCO Tokio router — a sibling of the NivaBupa one above, built the same
// way and scoped just as tightly to its own prefix. Kept as a separate router
// rather than another `router.use()` inside createNivabupaRouter() because the
// two integrations must be able to fail independently: nothing here can affect
// a NivaBupa request, and an ITGI deployment that was never configured simply
// answers 503 on its own paths.
//
// Three differences from the NivaBupa stack, each deliberate:
//   * body limit — CKYC create carries base64 document uploads (PAN, address
//     proof, photograph), which do not fit the 100kb express.json default.
//     ITGI_JSON_BODY_LIMIT, 6mb by default.
//   * no rate limiting — same reason: ITGI redirect the buyer to
//     /iffcotokio/payment/return, and a 429 there means the buyer paid and the
//     policy number was thrown away.
//   * its own CORS list — ITGI_CORS_ORIGINS, falling back to the shared one.
export function createItgiRouter() {
  const router = express.Router();

  router.use(
    ITGI_PATH_PREFIX,
    cors(corsOptions(config.itgi.corsOrigins)),
    express.json({ limit: config.itgi.jsonBodyLimit }),
    // The payment return may arrive as a form POST rather than the observed
    // GET, so the urlencoded parser has to be here too.
    express.urlencoded({ extended: true, limit: config.itgi.jsonBodyLimit }),
    logRequest,
  );

  // The same optional journey resolution the NivaBupa pass-throughs use, reused
  // rather than reimplemented. It does two things that matter equally here: it
  // hangs an optional journey on the request so ITGI calls can be audited
  // against it, and it DELETES journeyId / resumeToken from the body so neither
  // can be forwarded into an ITGI payload — ITGI reject unknown fields with the
  // same generic error they use for everything else.
  //
  // Its journey-API bypass keys on '/nivabupa/journey', which no ITGI path
  // matches, so every ITGI request takes the normal branch.
  router.use(ITGI_PATH_PREFIX, resolveJourney);

  router.use(itgi_routes);

  // Path-scoped, so a request that is not for this router falls through to
  // app.js's own handlers instead of being answered here.
  router.use(ITGI_PATH_PREFIX, notFound);
  router.use(ITGI_PATH_PREFIX, errorHandler);

  return router;
}

// The Future Generali router — a sibling of the two above, built the same way
// and scoped just as tightly to its own prefix. Kept separate rather than
// folded into either for the same reason they are separate from each other: the
// three integrations must be able to fail independently. Nothing here can
// affect a NivaBupa or IFFCO Tokio request, and an FG deployment that was never
// configured simply answers 503 on its own paths.
//
// Three differences from the NivaBupa stack, each deliberate:
//   * body parsing — FG's payment gateway posts its callback as a FORM body,
//     not JSON, so the urlencoded parser is load-bearing here rather than
//     defensive. Without it the callback body is empty and a paid customer
//     looks unpaid.
//   * no rate limiting — same reason as ITGI, and sharper: FG POST the payment
//     outcome to /future-generali/payment/return, and a 429 there means the
//     buyer paid and the WS_P_ID and PGID that issuance is impossible without
//     were thrown away.
//   * its own CORS list — FG_CORS_ORIGINS, falling back to the shared one.
export function createFgRouter() {
  const router = express.Router();

  router.use(
    FG_PATH_PREFIX,
    cors(corsOptions(config.fg.corsOrigins)),
    express.json({ limit: config.fg.jsonBodyLimit, verify: captureRawBody }),
    // FG's payment gateway answers with a form POST. `extended: true` because
    // the callback is read as a plain key/value map either way, and matching
    // the other routers costs nothing.
    express.urlencoded({ extended: true, limit: config.fg.jsonBodyLimit, verify: captureRawBody }),
    logRequest,
    // Which FG each request reaches — UAT, or production for X-App-Env: prod
    // and for the production payment callback. Everything after it reads
    // config.fg as that environment's profile.
    requireFgClientEnvironment,
  );

  // The same optional journey resolution the other two routers use, reused
  // rather than reimplemented. It hangs an optional journey on the request so
  // FG calls can be audited against it, and it DELETES journeyId / resumeToken
  // from the body so neither can be forwarded into an FG payload — FG's <Root>
  // builder would silently ignore them, but the payment session stores the
  // proposal verbatim and they have no business being in it.
  //
  // Its journey-API bypass keys on '/nivabupa/journey', which no FG path
  // matches, so every FG request takes the normal branch.
  router.use(FG_PATH_PREFIX, resolveJourney);

  router.use(fg_routes);

  // Path-scoped, so a request that is not for this router falls through to
  // app.js's own handlers instead of being answered here.
  router.use(FG_PATH_PREFIX, notFound);
  router.use(FG_PATH_PREFIX, errorHandler);

  return router;
}

// The ICICI Lombard router — a sibling of the three above, built the same way
// and scoped just as tightly to its own prefix. Kept separate for the same
// reason they are separate from each other: the integrations must be able to
// fail independently. Nothing here can affect a NivaBupa, IFFCO Tokio or Future
// Generali request, and an ICICI deployment that was never configured simply
// answers 503 on its own paths.
//
// Differences from the NivaBupa stack, each deliberate:
//   * body limit — EL_JSON_BODY_LIMIT, 6mb by default: the OVD upload carries
//     two base64-encoded proofs of up to 2 MB each, far past express's 100kb
//     default.
//   * urlencoded — extended:false, matching the working implementation's
//     parser. No ICICI route expects a form body today.
//   * no rate limiting — same policy as every other insurer router.
//   * its own CORS list — EL_CORS_ORIGINS, falling back to the shared one.
//   * the calling build picks the ICICI environment (X-App-Env): absent/uat →
//     UAT ICICI as always, prod → production ICICI when enabled. The two SPAs
//     share an origin, so CORS cannot do this. See
//     middleware/iciciClientEnvironment.js.
export function createIciciRouter() {
  const router = express.Router();

  router.use(
    ICICI_PATH_PREFIX,
    // X-Purchase-Id is exposed so the SPA can read the Purchase ID the
    // purchase store returns (services/iciciPurchaseStore.service.js).
    cors({ ...corsOptions(config.icici.corsOrigins), exposedHeaders: ['X-Purchase-Id'] }),
    express.json({ limit: config.icici.jsonBodyLimit }),
    express.urlencoded({ extended: false, limit: config.icici.jsonBodyLimit }),
    logRequest,
    requireIciciClientEnvironment,
  );

  // The same optional journey resolution the other routers use, reused rather
  // than reimplemented. It hangs an optional journey on the request so ICICI
  // calls can be audited against it, and it DELETES journeyId / resumeToken
  // from the body so neither is forwarded into an ICICI payload — the premium,
  // proposal and sync bodies go to ICICI verbatim.
  //
  // Its journey-API bypass keys on '/nivabupa/journey', which no ICICI path
  // matches, so every ICICI request takes the normal branch.
  router.use(ICICI_PATH_PREFIX, resolveJourney);

  router.use(icici_routes);

  // Path-scoped, so a request that is not for this router falls through to
  // app.js's own handlers instead of being answered here.
  router.use(ICICI_PATH_PREFIX, notFound);
  router.use(ICICI_PATH_PREFIX, errorHandler);

  return router;
}

// The Chola MS router — a sibling of the four above, built the same way and
// scoped just as tightly to its own prefix. Kept separate for the same reason
// they are separate from each other: the integrations must be able to fail
// independently. Nothing here can affect a NivaBupa, IFFCO Tokio, Future
// Generali or ICICI request, and a Chola deployment that was never configured
// simply answers 503 on its own paths.
//
// Differences from the NivaBupa stack, each deliberate:
//   * body limit — CHOLA_JSON_BODY_LIMIT, 5mb by default: the limit the working
//     implementation parsed every Chola body under.
//   * urlencoded — extended:false, matching the working implementation's
//     parser. Freecharge's callback (/chola-ms/freecharge/return) is the one
//     Chola route that receives a form body: FCPG post { clientId, encData }.
//   * no rate limiting — same policy as every other insurer router.
//   * its own CORS list — CHOLA_CORS_ORIGINS, falling back to the shared one.
//     The ops routes' X-Ops-Key is a non-safelisted header; cors() reflects the
//     requested headers on the preflight, so it is admitted.
export function createCholaRouter() {
  const router = express.Router();

  router.use(
    CHOLA_PATH_PREFIX,
    cors(corsOptions(config.chola.corsOrigins)),
    express.json({ limit: config.chola.jsonBodyLimit }),
    express.urlencoded({ extended: false, limit: config.chola.jsonBodyLimit }),
    logRequest,
  );

  // The same optional journey resolution the other routers use, reused rather
  // than reimplemented. It hangs an optional journey on the request so Chola
  // calls can be audited against it, and it DELETES journeyId / resumeToken
  // from the body so neither is forwarded into a Chola payload, which is sent
  // upstream verbatim and has no such member.
  //
  // Its journey-API bypass keys on '/nivabupa/journey', which no Chola path
  // matches, so every Chola request takes the normal branch.
  router.use(CHOLA_PATH_PREFIX, resolveJourney);

  router.use(chola_routes);

  // Path-scoped, so a request that is not for this router falls through to
  // app.js's own handlers instead of being answered here.
  router.use(CHOLA_PATH_PREFIX, notFound);
  router.use(CHOLA_PATH_PREFIX, errorHandler);

  return router;
}

// The Galaxy Health router — a sibling of the insurer routers above, built the
// same way and scoped just as tightly to its own prefix, so the integrations
// fail independently: nothing here can affect another insurer's request, and a
// deployment never given GX_* answers 503 on its own paths.
//
// Differences from the NivaBupa stack, each deliberate:
//   * body limit — GX_JSON_BODY_LIMIT, 5mb by default: the limit the working
//     implementation parsed every body under; uploadDocument carries a file.
//   * no rate limiting — same policy as every other insurer router.
//   * its own CORS list — GX_CORS_ORIGINS, falling back to the shared one. The
//     ops routes' X-Ops-Key is a non-safelisted header; cors() reflects the
//     requested headers on the preflight, so it is admitted.
export function createGalaxyRouter() {
  const router = express.Router();

  // GHI's payment callback and redirect, and its policy callback, are read RAW,
  // whatever their type, BEFORE the parsers below — which skip a request whose
  // body was already read. A malformed or unexpected body therefore reaches the
  // handler byte for byte and is captured before anything is decided about it,
  // instead of being turned into a 500 by express.json() and lost.
  const paymentPaths = [
    `${GALAXY_PATH_PREFIX}/payment/callback`,
    `${GALAXY_PATH_PREFIX}/payment/return`,
    `${GALAXY_PATH_PREFIX}/policy/callback`,
  ];
  router.use(paymentPaths, express.raw({ type: () => true, limit: config.galaxy.jsonBodyLimit }));

  router.use(
    GALAXY_PATH_PREFIX,
    cors(corsOptions(config.galaxy.corsOrigins)),
    // The raw bytes are kept (req.rawBody) because GHI's payment redirect and
    // callback are captured exactly as received while their format is unknown,
    // and either may arrive as JSON, a form or plain text.
    express.json({ limit: config.galaxy.jsonBodyLimit, verify: captureRawBody }),
    express.urlencoded({ extended: false, limit: config.galaxy.jsonBodyLimit, verify: captureRawBody }),
    express.text({ type: 'text/*', limit: config.galaxy.jsonBodyLimit, verify: captureRawBody }),
    logRequest,
  );

  // The same optional journey resolution the other routers use. It DELETES
  // journeyId / resumeToken from the body, so neither is encrypted into a GHI
  // payload, which goes upstream verbatim.
  router.use(GALAXY_PATH_PREFIX, resolveJourney);

  router.use(galaxy_routes);

  // A payment body that never reached its handler (too large, cut off): the
  // callback answers an error GHI can act on, the buyer is still sent on.
  router.use(paymentPaths, galaxyPaymentBodyError);

  router.use(GALAXY_PATH_PREFIX, notFound);
  router.use(GALAXY_PATH_PREFIX, errorHandler);

  return router;
}

// The IndusInd General router — a sibling of the insurer routers above, built
// the same way and scoped to its own prefix, so a deployment never given
// INDUSIND_* answers 503 on its own paths and nothing here can touch another
// insurer's request.
//   * body limit — INDUSIND_INBOUND_BODY_LIMIT (256kb): proposal bodies and the
//     KYC page's form post; no file uploads pass through this service.
//   * no rate limiting — the two return URLs must never answer 429.
//   * urlencoded as well as JSON — the document-upload page's post-back format
//     is not documented.
//   * the KYC return's access-log line hides its query string (see below).
//
// IndusInd's document-upload page may bring a person's KYC details back in the
// query string of the KYC return (its post-back format is not documented), so
// that path's access-log line shows the path and "?[query hidden]" instead.
// Every other IndusInd path is logged by logRequest exactly as before.
const INDUSIND_KYC_RETURN_PATH = /\/indusind\/kyc\/return\/?$/i;

function logIndusindRequest(req, res, next) {
  const url = String(req.originalUrl || '');
  const queryAt = url.indexOf('?');
  const pathOnly = queryAt === -1 ? url : url.slice(0, queryAt);
  if (!INDUSIND_KYC_RETURN_PATH.test(pathOnly)) return logRequest(req, res, next);
  const startedAt = Date.now();
  const shown = queryAt === -1 ? pathOnly : `${pathOnly}?[query hidden]`;
  res.on('finish', () => {
    console.log(`[${new Date().toISOString()}] ${req.method} ${shown} → ${res.statusCode} (${Date.now() - startedAt}ms)`);
  });
  return next();
}

export function createIndusindRouter() {
  const router = express.Router();

  router.use(
    INDUSIND_PATH_PREFIX,
    cors(corsOptions()),
    express.json({ limit: config.indusind.inboundBodyLimit }),
    express.urlencoded({ extended: false, limit: config.indusind.inboundBodyLimit }),
    logIndusindRequest,
  );

  // Optional journey identity, as on the other routers; it deletes journeyId /
  // resumeToken from the body, so neither is sent to IndusInd.
  router.use(INDUSIND_PATH_PREFIX, resolveJourney);

  router.use(indusind_routes);

  router.use(INDUSIND_PATH_PREFIX, notFound);
  router.use(INDUSIND_PATH_PREFIX, errorHandler);

  return router;
}

// GET /healthz and GET /readyz — the service's own probes, at the paths an
// orchestrator polls. Kept outside the /nivabupa prefix deliberately: a load
// balancer health check should not have to know the API's route layout.
export function createNivabupaProbeRouter() {
  const router = express.Router();

  router.use(['/healthz', '/readyz'], cors(corsOptions()), logRequest);

  // Liveness only — deliberately does NOT touch MySQL. An orchestrator must not
  // restart a healthy process because the database is briefly unreachable: the
  // NivaBupa pass-through endpoints keep serving without it (persistence
  // degrades, the integration does not stop — see services/journey.service.js).
  router.get('/healthz', (req, res) => {
    res.status(200).json({
      status: 'OK',
      service: 'nivabupa-backend',
      env: config.env,
      timestamp: new Date().toISOString()
    });
  });

  // Readiness — this one does check MySQL, and reports 503 when journey
  // persistence is unavailable. Use this for "can this instance serve resume
  // requests", and /healthz for "is the process alive".
  router.get('/readyz', async (req, res) => {
    const result = await db.verifyConnection();
    return res.status(result.ok ? 200 : 503).json({
      status: result.ok ? 'READY' : 'DEGRADED',
      service: 'nivabupa-backend',
      env: config.env,
      database: result.ok
        ? { connected: true, schema: result.db, version: result.version }
        : { connected: false, error: result.error },
      journeyPersistence: result.ok ? 'ENABLED' : 'UNAVAILABLE — NivaBupa pass-through still served',
      timestamp: new Date().toISOString()
    });
  });

  return router;
}
