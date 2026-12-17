import { fgEnvironmentRefusal } from '../config/env.js';
import { runInFgEnvironment } from '../helpers/fgEnvironment.helper.js';

// ─────────────────────────────────────────────────────────────────────────────
// Which Generali Central (Future Generali) a request reaches.
//
// This backend serves the UAT site (uat-site) and the production site (www),
// and both call the same host, so CORS cannot tell them apart. The build says
// which it is, as it does for ICICI (middleware/iciciClientEnvironment.js):
//
//   X-App-Env absent or `uat` → FG UAT (FG_*). The UAT site sends nothing, so
//                               it is served exactly as before.
//   X-App-Env `prod`          → FG production (FG_PROD_*) — only while
//                               FG_PRODUCTION_ENABLED=true and the production
//                               profile points at no UAT host; refused
//                               otherwise, never quietly served from UAT.
//   anything else             → refused.
//
// FG's payment gateway calls back with no such header, so the callback's
// environment is in its PATH instead: FG_PROD_PAYMENT_RETURN_URL ends in
// /payment/return/production, which is handled in production; the plain
// /payment/return stays UAT. A callback is never refused here — it is the only
// record of a payment, so even one arriving after production was switched off
// is read and kept (in the environment whose key encrypted it).
//
// The policy document's download route is opened as a plain link (the browser
// renders the PDF itself), and a link cannot carry a header, so that one GET
// also takes ?env=prod. A header, when present, wins. Nowhere else is the query
// read: every other call is made by the page's own code, with the header.
//
// A guard against a build reaching the wrong FG, not access control: anyone can
// set a header, but production FG is what the public production site offers
// anyway. Preflights and GET /future-generali/config/test pass untouched.
// ─────────────────────────────────────────────────────────────────────────────

const HEADER = 'X-App-Env';
const PDF_DOWNLOAD = /^\/policy\/[^/]+\/pdf\/download$/;

export const FG_PRODUCTION_RETURN_SUFFIX = '/payment/return/production';

export function requireFgClientEnvironment(req, res, next) {
  if (req.method === 'OPTIONS' || (req.method === 'GET' && req.path === '/config/test')) return next();

  if (req.path === FG_PRODUCTION_RETURN_SUFFIX) return runInFgEnvironment('production', next);
  if (req.path === '/payment/return') return runInFgEnvironment('uat', next);

  const fromLink = req.method === 'GET' && PDF_DOWNLOAD.test(req.path) ? req.query?.env : undefined;
  const declared = String(req.get(HEADER) || fromLink || '').trim().toLowerCase();
  const environment = declared === 'prod' ? 'production' : 'uat';
  const refusal = declared && !['uat', 'prod'].includes(declared)
    ? `Unknown ${HEADER} "${declared}" — expected uat or prod.`
    : fgEnvironmentRefusal(environment);
  if (!refusal) return runInFgEnvironment(environment, next);

  console.warn(
    `⚠️  [future-generali] refused ${req.method} ${req.originalUrl} — ${HEADER}: ${declared || 'none'} `
    + `(origin ${req.get('Origin') || 'none'}): ${refusal}`
  );
  return res.status(403).json({
    ok: false,
    error: {
      code: 'ENVIRONMENT_MISMATCH',
      message: refusal,
      provider: 'future-generali',
      details: { declared: declared || null },
    },
  });
}
