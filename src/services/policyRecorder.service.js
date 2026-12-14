// ─────────────────────────────────────────────────────────────────────────────
// One path to My Policies for every health insurer.
//
// journey.service recordStandaloneApiCall, which every insurer's controller
// already calls, hands each call to observe(). The insurer's adapter
// (policyAdapters.js) says what the call means; from there everything is the
// same for all of them:
//
//   buyer   keep who is buying, under the insurer's reference
//   paid    note it; nothing is sent until there is a policy number, because
//           My Policies would list the policy as active
//   issued  send the policy to insuranceapi (myPolicies.recordHealthPolicy)
//
// A send that fails (insuranceapi down, wrong secret, 5xx) is kept and tried
// again every retryMinutes. A refusal that cannot change (400, 409) is logged
// and kept for the script, not retried.
//
// Off while MY_POLICIES_INTAKE_URL or HEALTH_POLICY_SECRET is empty. Never
// throws, never delays a sale, and logs the insurer and reference only.
// ─────────────────────────────────────────────────────────────────────────────
import config from '../config/env.js';
import * as myPolicies from './myPolicies.service.js';
import * as store from './myPoliciesStore.service.js';
import * as policyPdf from './policyPdf.service.js';
import { readCall } from './policyAdapters.js';

const DAY = 24 * 60 * 60 * 1000;
// Not bought / already delivered / paid or undelivered.
const KEEP_DAYS = { buyer: 30, sent: 30, open: 90 };
const isFinal = (status) => status === 400 || status === 409;

const without = (o) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined && v !== '' && v !== null));

/** insuranceapi's body for an issued policy, or null without a mobile. */
export function policyBody(adapter, ref, { buyer, policyNumber, details = {} }) {
  if (!buyer?.mobile || !policyNumber) return null;
  const insured = (buyer.insured || []).filter((m) => m.name).slice(0, 12);
  const members = buyer.members
    || (buyer.insured || []).map((m) => (m.relation === 'Self' ? 'You' : m.relation)).filter(Boolean);
  return {
    ...without({ ...buyer, ...without(details) }),
    insurer: adapter.key,
    insurerName: adapter.name,
    reference: ref,
    stage: 'issued',
    policyNumber,
    members,
    ...(insured.length ? { insured } : {}),
  };
}

async function deliver(id) {
  const record = store.load(id);
  if (!record?.body || record.sentAt || record.refused) return null;
  const result = await myPolicies.recordHealthPolicy(record.body);
  // Read again: another call may have changed the record while this one was out.
  const now = store.load(id) || record;
  if (JSON.stringify(now.body) !== JSON.stringify(record.body)) return result;
  if (result.ok) {
    store.save({ ...now, sentAt: new Date().toISOString(), error: null });
    console.log(`📋 My Policies: ${id} → ${result.data?.action || 'saved'}`);
  } else {
    const refused = isFinal(result.status);
    store.save({ ...now, refused, error: `${result.status || ''} ${result.reason}`.trim() });
    console.warn(`⚠️  My Policies: ${id} not saved (${`${result.status || ''} ${result.reason}`.trim()})${refused ? '' : ', will try again'}`);
  }
  return result;
}

/** Applies one event to what is stored. Answers true when there is something to send. */
function apply(adapter, event) {
  const id = store.idOf(adapter.key, event.ref);
  const before = store.load(id) || { id, insurer: adapter.key, ref: event.ref, createdAt: new Date().toISOString() };

  if (event.type === 'buyer') {
    // A policy already issued keeps the buyer it was issued to.
    if (!before.policyNumber) store.save({ ...before, buyer: event.buyer });
    return false;
  }
  if (event.type === 'paid') {
    if (!before.paidAt && !before.policyNumber) {
      store.save({ ...before, paidAt: new Date().toISOString(), buyer: before.buyer || event.buyer });
      console.log(`📋 My Policies: ${id} paid, waiting for the policy number`);
    }
    return false;
  }

  const { type, ref, policyNumber, buyer: own, ...details } = event;
  // The same answer again (a refreshed status page, a repeated callback).
  if (before.body && before.policyNumber === policyNumber) return !before.sentAt;
  const buyer = own || before.buyer;
  const body = policyBody(adapter, ref, { buyer, policyNumber, details });
  store.save({ ...before, buyer, policyNumber, body, sentAt: null, refused: false });
  if (!body) {
    console.warn(`⚠️  My Policies: ${id} is issued but its buyer was never seen here; not sent. See: npm run my-policies`);
    return false;
  }
  // Its PDF, into our bucket once insuranceapi has the policy (policyPdf.service.js).
  // Queued here, inside the insurer's request, so ICICI's environment is still known.
  policyPdf.queue({ insurer: adapter.key, ref, policyNumber });
  return true;
}

/**
 * Looks at one insurer call ({ apiName, status, requestPayload, responsePayload }).
 * Returns the send's promise so tests can await it; callers ignore it.
 */
export function observe(entry) {
  try {
    if (!myPolicies.isConfigured()) return Promise.resolve(null);
    const read = readCall(entry);
    if (!read || read.adapter.historyOnly) return Promise.resolve(null);
    if (!apply(read.adapter, read.event)) return Promise.resolve(null);
    return deliver(store.idOf(read.adapter.key, read.event.ref)).catch((error) => {
      console.warn(`⚠️  My Policies: ${read.adapter.key} send failed: ${error.message}`);
      return null;
    });
  } catch (error) {
    console.warn(`⚠️  My Policies: ${entry?.apiName} not read: ${error.message}`);
    return Promise.resolve(null);
  }
}

/** Sends what is still waiting, and drops what is no longer needed. */
export async function retryPending(now = Date.now()) {
  if (!myPolicies.isConfigured()) return;
  for (const record of store.all()) {
    try {
      const age = (now - Date.parse(record.updatedAt)) / DAY;
      const bought = record.paidAt || record.policyNumber;
      const keep = record.sentAt ? KEEP_DAYS.sent : (bought ? KEEP_DAYS.open : KEEP_DAYS.buyer);
      // A send that keeps failing renews updatedAt; its age counts from createdAt.
      const since = record.body && !record.sentAt ? (now - Date.parse(record.createdAt)) / DAY : age;
      if (since > keep) {
        if (bought && !record.sentAt) console.warn(`⚠️  My Policies: ${record.id} dropped after ${keep} days, never delivered`);
        store.remove(record.id);
      } else {
        await deliver(record.id);
      }
    } catch (error) {
      console.warn(`⚠️  My Policies: ${record.id} retry failed: ${error.message}`);
    }
  }
}

let timer = null;

export function startPolicyRetry() {
  if (!myPolicies.isConfigured()) {
    console.log('  📋 My Policies: OFF (needs MY_POLICIES_INTAKE_URL and HEALTH_POLICY_SECRET)');
    return;
  }
  console.log(`  📋 My Policies: ON for every health insurer, unsent policies retried every ${config.myPolicies.retryMinutes} min`);
  const run = () => { void retryPending(); };
  setTimeout(run, 30 * 1000).unref();
  timer = setInterval(run, config.myPolicies.retryMinutes * 60 * 1000);
  timer.unref();
}

export function stopPolicyRetry() {
  if (timer) clearInterval(timer);
  timer = null;
}
