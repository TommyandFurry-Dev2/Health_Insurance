// The queue of health policy PDFs on their way to our bucket
// (src/services/policyPdf.service.js).
//
//   npm run policy-pdfs                               what is queued, stored, failing
//   npm run policy-pdfs -- --run                      try every one not stored yet, now
//                                                     (also the ones given up on)
//   npm run policy-pdfs -- --add itgi A0000268 IHP20261201U1 [--env uat|prod]
//                                                     queue one by hand: insurer key, the
//                                                     insurer's reference (as My Policies
//                                                     has it), the policy number
//
// Insurer keys: itgi, elevate (ICICI), fg, indusind, chola, nivabupa. Older
// policies are easier with `npm run my-policies -- --send`, which queues each
// issued one. Needs MY_POLICIES_INTAKE_URL and HEALTH_POLICY_SECRET in .env.
// Prints insurer, reference, policy number and the reason only: never the PDF,
// a mobile or a name.
import { parseArgs } from 'node:util';

import db from '../src/db/index.js';
import * as myPolicies from '../src/services/myPolicies.service.js';
import * as policyPdf from '../src/services/policyPdf.service.js';

const { values: args, positionals } = parseArgs({
  allowPositionals: true,
  options: { run: { type: 'boolean' }, add: { type: 'boolean' }, env: { type: 'string' }, help: { type: 'boolean' } },
});

function show() {
  const entries = policyPdf.store.all().sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)));
  if (!entries.length) {
    console.log('The queue is empty.');
    return;
  }
  for (const e of entries) {
    let state = 'waiting';
    if (e.doneAt) state = 'STORED';
    else if (e.gaveUp) state = 'GIVEN UP';
    console.log([
      String(e.createdAt).slice(0, 16).replace('T', ' '),
      state.padEnd(8),
      e.environment.padEnd(4),
      `${e.insurer}:${e.ref}`,
      `policy ${e.policyNumber}`,
      `tries ${e.attempts || 0}`,
      e.doneAt ? e.key : (e.lastError || `next ${String(e.nextAt).slice(0, 16).replace('T', ' ')}`),
    ].join('  '));
  }
}

async function main() {
  if (args.help) {
    console.log('Usage: npm run policy-pdfs -- [--run] [--add <insurer> <reference> <policy no.> [--env uat|prod]]');
    return;
  }
  if (!myPolicies.isConfigured()) throw new Error('Needs MY_POLICIES_INTAKE_URL and HEALTH_POLICY_SECRET in .env');
  if (args.env && !['uat', 'prod'].includes(args.env)) throw new Error('--env must be uat or prod');

  if (args.add) {
    const [insurer, ref, policyNumber] = positionals;
    if (!insurer || !ref || !policyNumber) throw new Error('--add needs: <insurer> <reference> <policy no.>');
    if (!policyPdf.FETCHERS[insurer]) throw new Error(`No PDF fetcher for "${insurer}" (${Object.keys(policyPdf.FETCHERS).join(', ')})`);
    const entry = policyPdf.queue({ insurer, ref, policyNumber, environment: args.env });
    if (!entry) throw new Error('Not queued (see the warning above)');
    // Queued by hand: try it now, not in 2 minutes.
    console.log(await policyPdf.tryEntry(entry));
  }
  if (args.run) {
    const results = await policyPdf.runDue({ force: true });
    if (!results.length) console.log('Nothing to try.');
  }
  show();
}

main()
  .catch((error) => {
    console.error(`policy-pdfs: ${error.message}`);
    process.exitCode = 1;
  })
  .finally(() => db.closePool().catch(() => undefined));
