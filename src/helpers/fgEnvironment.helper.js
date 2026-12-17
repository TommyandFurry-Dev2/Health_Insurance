import { AsyncLocalStorage } from 'node:async_hooks';

// ─────────────────────────────────────────────────────────────────────────────
// Which Generali Central (Future Generali) environment the current call
// belongs to — 'uat' or 'production'.
//
// Set once per request by middleware/fgClientEnvironment.js, and read by
// config/env.js, whose `config.fg` answers with that environment's profile. So
// every FG service, helper and controller reaches the right host, partner codes,
// payment gateway and CKYC login without naming an environment itself. One
// process thereby serves the UAT SPA from FG UAT and the production SPA from FG
// production, and neither reaches the other.
//
// Work started inside a request (the callback-side issuance, the policy-PDF
// delivery it queues) keeps the request's environment: AsyncLocalStorage
// follows promises and timers. Anything outside a request (boot checks, smoke
// scripts, tests) is UAT unless it says otherwise with runInFgEnvironment.
//
// Deliberately separate from the ICICI environment
// (helpers/iciciEnvironment.helper.js): each insurer is switched to production
// on its own, with its own flag.
// ─────────────────────────────────────────────────────────────────────────────

const store = new AsyncLocalStorage();

export const FG_ENVIRONMENTS = Object.freeze(['uat', 'production']);

export function runInFgEnvironment(environment, fn) {
  return store.run(environment === 'production' ? 'production' : 'uat', fn);
}

export function currentFgEnvironment() {
  return store.getStore() || 'uat';
}
