// ─────────────────────────────────────────────────────────────────────────────
// Galaxy Health — re-read stored payment callbacks under the current rules.
//
//   node scripts/galaxy-reapply-callbacks.js                          dry run, every waiting order
//   node scripts/galaxy-reapply-callbacks.js --order <id> [--order <id> ...]
//   node scripts/galaxy-reapply-callbacks.js --order <id> --apply     write
//
//   --store <dir>   another payment store (default GX_PAYMENT_STORE_DIR, else
//                   ./data/galaxy-payments, the same folder the service uses)
//   --json          print the report as JSON
//
// For GHI callbacks that arrived authenticated but were not applied when they
// came: GHI's "SUCCESS" of 7-9 Dec 2026, before this service read that word.
// It reads the order files and the callbacks stored beside them; it never
// contacts GHI, and it writes nothing without --apply. With --apply an order
// changes exactly as the live callback would change it now (same checks: our
// order id, the proposal number, the amount in paise, INR), its event says via
// "replay", and My Policies is told of the payment as from a live callback.
//
// Only a callback the order's own event shows came in with a valid token is
// considered (services/galaxyPayment.service.js, replayStoredCallback).
// Run it from the app directory, as the user the service runs as.
// ─────────────────────────────────────────────────────────────────────────────
import fs from 'node:fs';
import path from 'node:path';

function usage(message) {
  if (message) console.error(`${message}\n`);
  console.error('usage: node scripts/galaxy-reapply-callbacks.js [--order <id> ...] [--store <dir>] [--apply] [--json]');
  process.exit(2);
}

const args = process.argv.slice(2);
const orderIds = [];
let store = null;
let apply = false;
let asJson = false;
for (let i = 0; i < args.length; i += 1) {
  const a = args[i];
  if (a === '--apply') apply = true;
  else if (a === '--json') asJson = true;
  else if (a === '--order') { if (!args[i + 1]) usage('--order needs an order id'); orderIds.push(args[i += 1]); }
  else if (a === '--store') { if (!args[i + 1]) usage('--store needs a folder'); store = args[i += 1]; }
  else if (a === '--help' || a === '-h') usage();
  else usage(`unknown argument: ${a}`);
}

// Before config is read: dotenv never overrides a variable that is already set.
if (store) process.env.GX_PAYMENT_STORE_DIR = path.resolve(store);

const { default: config } = await import('../src/config/env.js');
const payments = await import('../src/services/galaxyPayment.service.js');
const { GALAXY_PAYMENT_STATUS } = await import('../src/constants/galaxy.constants.js');

const storeDir = path.resolve(config.galaxy.payment.storeDir);
const ordersDir = path.join(storeDir, 'orders');
if (!fs.existsSync(ordersDir)) usage(`no orders folder at ${ordersDir}`);

const readOrder = (file) => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; } };
const authenticatedCallbacks = (order) => (order?.events || []).filter((e) => e.via === 'callback' && e.trusted === true && e.captureFile);

// Which orders: the ones named, else every order not yet CHARGED that has an authenticated callback.
const ids = orderIds.length ? orderIds : fs.readdirSync(ordersDir).filter((f) => f.endsWith('.json')).sort()
  .map((f) => readOrder(path.join(ordersDir, f)))
  .filter((o) => o && o.status !== GALAXY_PAYMENT_STATUS.CHARGED && authenticatedCallbacks(o).length)
  .map((o) => o.orderId);

const report = [];
for (const orderId of ids) {
  const order = payments.getOrder(orderId);
  const callbacks = authenticatedCallbacks(order);
  const entry = { orderId, proposalNumber: order?.proposalNumber ?? null, statusBefore: order?.status ?? null, results: [] };
  if (!order) entry.results.push({ outcome: 'refused', note: 'no such order' });
  else if (!callbacks.length) entry.results.push({ outcome: 'refused', note: 'no authenticated callback recorded on this order' });
  for (const cb of callbacks) {
    // eslint-disable-next-line no-await-in-loop -- one order file at a time, in order
    const r = await payments.replayStoredCallback(orderId, cb.captureFile, { apply });
    entry.results.push({ ...r, receivedAt: cb.at });
  }
  entry.statusAfter = payments.getOrder(orderId)?.status ?? null;
  report.push(entry);
}

const outcomes = report.flatMap((e) => e.results.map((r) => r.outcome));
const count = (o) => outcomes.filter((x) => x === o).length;
const summary = {
  mode: apply ? 'apply' : 'dry run', store: storeDir, orders: report.length,
  wouldApply: count('would apply'), applied: count('applied'), notApplied: count('not applied'), refused: count('refused'),
};

if (asJson) {
  console.log(JSON.stringify({ summary, orders: report }, null, 2));
} else {
  const yes = (v) => (v === true ? 'ok' : v === false ? 'NO' : 'n/a');
  console.log(`Galaxy Health: stored payment callbacks, ${apply ? 'APPLY (orders are written)' : 'DRY RUN (nothing is written)'}`);
  console.log(`store: ${storeDir}`);
  console.log(`orders: ${report.length}${orderIds.length ? ' (named)' : ' (every order not yet CHARGED with an authenticated callback)'}\n`);
  for (const e of report) {
    console.log(`${e.orderId}  proposal ${e.proposalNumber ?? '-'}  ${e.statusBefore ?? '-'}`);
    for (const r of e.results) {
      if (r.captureFile) console.log(`  callback ${r.captureFile}  (received ${r.receivedAt ?? '?'})`);
      if (r.checks) {
        const c = r.checks;
        const amountOk = c.amount !== null && c.expectedPaise !== null && /^\d+$/.test(String(c.amount)) && Number(c.amount) === Number(c.expectedPaise);
        console.log(`  format ${c.format}, GHI status ${r.status ?? '-'}`);
        console.log(`  checks  orderId ${yes(c.orderId)}  refNo ${yes(c.refNo)}  amount ${c.amount ?? '-'} vs ${c.expectedPaise ?? '-'} paise ${amountOk ? 'ok' : 'NO'}  currency ${c.currency ?? '-'}`);
      }
      if (r.outcome === 'would apply') console.log(`  -> would apply: ${r.orderStatus} -> ${r.setsStatus}`);
      else if (r.outcome === 'applied') console.log(`  -> APPLIED: now ${r.orderStatus}`);
      else console.log(`  -> ${r.outcome}: ${r.note}`);
    }
    console.log('');
  }
  console.log(`Summary: ${summary.wouldApply} would apply, ${summary.applied} applied, ${summary.notApplied} not applied, ${summary.refused} refused.`);
  console.log(apply ? 'Done.' : 'Nothing was written. Add --apply to write.');
}
process.exit(0);
