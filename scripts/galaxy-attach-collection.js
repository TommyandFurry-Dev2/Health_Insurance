// ─────────────────────────────────────────────────────────────────────────────
// Galaxy Health — attach a paid order's payment to its proposal, by hand.
//
//   node scripts/galaxy-attach-collection.js --order <id>          dry run: what would be sent
//   node scripts/galaxy-attach-collection.js --order <id> --send   send it to GHI, once
//
//   --body          dry run: print the whole request too (personal data masked)
//   --store <dir>   another payment store (default GX_PAYMENT_STORE_DIR, else
//                   ./data/galaxy-payments, the same folder the service uses)
//   --json          print the result as JSON
//
// The service does this by itself once, right after GHI's Collection callback
// marks an order paid (services/galaxyCollection.service.js). This script is for
// an order where that did not happen: the order's `collection` says not_sent
// (e.g. GX_COLLECTION_ATTACH was off) or failed (e.g. GHI's servers were off),
// or a send that never finished. It refuses an order not paid (CHARGED) or one
// whose payment is already attached. A retry keeps the application number of the
// first try, so GHI refuse a second proposal and name the first one instead.
//
// Without --send it never contacts GHI and writes nothing. With --send it makes
// ONE saveFullProposal call to GHI (the GX_BASE_URL in .env): a real proposal.
// Run it from the app directory, as the user the service runs as.
// ─────────────────────────────────────────────────────────────────────────────
import path from 'node:path';

function usage(message) {
  if (message) console.error(`${message}\n`);
  console.error('usage: node scripts/galaxy-attach-collection.js --order <id> [--send] [--body] [--store <dir>] [--json]');
  process.exit(2);
}

const args = process.argv.slice(2);
let orderId = null;
let store = null;
let send = false;
let showBody = false;
let asJson = false;
for (let i = 0; i < args.length; i += 1) {
  const a = args[i];
  if (a === '--send') send = true;
  else if (a === '--body') showBody = true;
  else if (a === '--json') asJson = true;
  else if (a === '--order') { if (!args[i + 1]) usage('--order needs an order id'); orderId = args[i += 1]; }
  else if (a === '--store') { if (!args[i + 1]) usage('--store needs a folder'); store = args[i += 1]; }
  else if (a === '--help' || a === '-h') usage();
  else usage(`unknown argument: ${a}`);
}
if (!orderId) usage('--order is required');

// Before config is read: dotenv never overrides a variable that is already set.
if (store) process.env.GX_PAYMENT_STORE_DIR = path.resolve(store);

const { default: config } = await import('../src/config/env.js');
const payments = await import('../src/services/galaxyPayment.service.js');
const { maskPersonalData } = await import('../src/helpers/galaxyMask.helper.js');

if (!payments.isValidOrderId(orderId)) usage(`not an order reference: ${orderId}`);
const before = payments.getOrder(orderId);
const result = await payments.attachCollection(orderId, { trigger: 'manual', send });
const plan = result.plan ? { ...result.plan, body: showBody ? maskPersonalData(result.plan.body) : undefined } : undefined;
const report = {
  mode: send ? 'send' : 'dry run',
  store: path.resolve(config.galaxy.payment.storeDir),
  orderId,
  proposalNumber: before?.proposalNumber ?? null,
  orderStatus: before?.status ?? null,
  collectionBefore: before?.collection ?? null,
  outcome: result.outcome,
  ...(result.note ? { note: result.note } : {}),
  ...(plan ? { plan } : {}),
  ...(result.collection ? { collection: result.collection } : {}),
};

if (asJson) {
  console.log(JSON.stringify(report, null, 2));
} else {
  console.log(`Galaxy Health: attach the payment to the proposal, ${send ? 'SEND (one call to GHI)' : 'DRY RUN (GHI is not contacted, nothing is written)'}`);
  console.log(`store: ${report.store}`);
  console.log(`order ${orderId}  proposal ${report.proposalNumber ?? '-'}  ${report.orderStatus ?? 'no such order'}`);
  if (report.collectionBefore) console.log(`before: collection ${report.collectionBefore.status}${report.collectionBefore.note ? ` (${report.collectionBefore.note})` : ''}${report.collectionBefore.errorDesc ? ` (${report.collectionBefore.errorDesc})` : ''}`);
  if (plan) {
    console.log('would send saveFullProposal (flag C, collectionFlag Y):');
    console.log(`  collectionRefNo ${plan.collectionRefNo}  collectionAmount ${plan.collectionAmount}  collectionDateTime ${plan.collectionDateTime}`);
    console.log(`  policy ${plan.startDate} 00:00:00 to ${plan.endDate}  applicationNumberEntry1 ${plan.applicationNumber}`);
    if (plan.body) console.log(JSON.stringify(plan.body, null, 2));
  }
  const c = result.collection;
  if (result.outcome === 'attached') {
    console.log(`-> ATTACHED: GHI's new proposal ${c?.proposalNumber}, collection ${c?.collectionNumber ?? '-'}, receipt ${c?.receiptAmount ?? '-'}${c?.note ? ` (${c.note})` : ''}`);
  } else if (result.outcome === 'failed') {
    console.log(`-> FAILED: ${c?.ghiStatusCode ?? c?.errorCode ?? ''} ${result.note ?? ''}  requestUID ${c?.requestUID ?? '-'}  ${c?.retryable ? '(may go through later)' : ''}`);
  } else if (result.outcome !== 'would send') {
    console.log(`-> ${result.outcome}: ${result.note}`);
  }
  console.log(send ? 'Done.' : 'Nothing was sent or written. Add --send to send it.');
}
process.exit(0);
