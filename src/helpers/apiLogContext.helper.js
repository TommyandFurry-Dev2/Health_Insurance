import { AsyncLocalStorage } from 'node:async_hooks';

// ─────────────────────────────────────────────────────────────────────────────
// Two pieces of per-call context for the external API call log.
//
//   * which request of OURS an outbound call was made for — set once per request
//     by middleware/apiLogContext.js, so a proposal's calls can be listed
//     together. Empty outside a request (key scheduler, scripts).
//   * whether an outer client is already logging this call. axios sends through
//     node:http, which is logged too when used directly; this is what keeps one
//     call from producing two records.
// ─────────────────────────────────────────────────────────────────────────────

const origin = new AsyncLocalStorage();
const alreadyLogged = new AsyncLocalStorage();

export function runWithApiLogOrigin(value, fn) {
  return origin.run(value, fn);
}

export function currentApiLogOrigin() {
  return origin.getStore() || null;
}

export function runAsLoggedCall(fn) {
  return alreadyLogged.run(true, fn);
}

export function isInsideLoggedCall() {
  return alreadyLogged.getStore() === true;
}
