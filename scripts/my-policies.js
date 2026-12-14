// Every health insurer's policies, from the stored insurer calls: who has been
// issued a policy, and (with --send) puts them in the customer's My Policies.
//
//   npm run my-policies                          last 30 days, every insurer
//   npm run my-policies -- --insurer iffco       part of the key or the name
//   npm run my-policies -- --mobile 9876543210
//   npm run my-policies -- --ref <order / proposal / transaction / policy number>
//   npm run my-policies -- --days 90
//   npm run my-policies -- --send                send the issued ones to insuranceapi
//   npm run my-policies -- --ref X --send        just that one
//   … --send --env prod                          the insurer system that issued them, for the
//                                                PDF folder (default: read from the configured host;
//                                                ICICI cannot be told outside a request: say it)
//
// --send also queues each issued policy's PDF for our bucket (npm run policy-pdfs).
//
// Reads nivabupa_api_transactions only, and without --send changes nothing.
// --send may be repeated: insuranceapi updates the same row.
//
// Not in those rows, so only recorded from now on: the buyer of a Generali
// Central policy (stored as XML), Galaxy (masked), and a Chola policy
// Freecharge issued in the background that nobody re-checked.
import { parseArgs } from 'node:util';

import db from '../src/db/index.js';
import * as myPolicies from '../src/services/myPolicies.service.js';
import * as policyPdf from '../src/services/policyPdf.service.js';
import { ADAPTERS, API_NAMES, readCall } from '../src/services/policyAdapters.js';
import { policyBody } from '../src/services/policyRecorder.service.js';

const { values: args } = parseArgs({
  options: {
    insurer: { type: 'string' }, mobile: { type: 'string' }, ref: { type: 'string' },
    days: { type: 'string', default: '30' }, send: { type: 'boolean' }, env: { type: 'string' }, help: { type: 'boolean' },
  },
});

const digits = (v) => String(v ?? '').replace(/\D/g, '').slice(-10);
const masked = (v) => (digits(v).length === 10 ? `${digits(v).slice(0, 2)}XXXXXX${digits(v).slice(-2)}` : '-');

/** The stored calls, oldest first, folded into one line per purchase. */
export function fold(rows) {
  const purchases = new Map();
  const aliases = new Map();
  for (const row of rows) {
    let read = null;
    try {
      read = readCall({
        apiName: row.api_name, status: row.status, requestPayload: db.fromJson(row.request_payload), responsePayload: db.fromJson(row.response_payload),
      });
    } catch { /* an old row in another shape */ }
    if (!read) continue;
    const { adapter, event } = read;
    const own = `${adapter.key}:${event.ref}`;
    const id = aliases.get(own) || own;
    if (event.alias) aliases.set(`${adapter.key}:${event.alias}`, id);
    const p = purchases.get(id) || { adapter, ref: id.slice(adapter.key.length + 1), state: 'proposal' };
    if (event.buyer && !(p.policyNumber && p.buyer)) p.buyer = event.buyer;
    if (event.type === 'paid' && p.state === 'proposal') p.state = 'paid';
    if (event.type === 'issued') {
      const { type, ref, policyNumber, buyer, alias, ...details } = event;
      Object.assign(p, { state: 'issued', policyNumber, details });
    }
    p.at = row.created_at;
    purchases.set(id, p);
  }
  return [...purchases.values()];
}

async function main() {
  if (args.help) {
    console.log('Usage: npm run my-policies -- [--insurer X] [--mobile N] [--ref X] [--days N] [--send [--env uat|prod]]');
    return;
  }
  const days = Number.parseInt(args.days, 10);
  if (!(days > 0)) throw new Error('--days must be a whole number above 0');
  if (args.send && !myPolicies.isConfigured()) {
    throw new Error('--send needs MY_POLICIES_INTAKE_URL and HEALTH_POLICY_SECRET in .env');
  }
  const rows = await db.query(
    `SELECT api_name, status, request_payload, response_payload, created_at FROM nivabupa_api_transactions
     WHERE api_name IN (${API_NAMES.map(() => '?').join(',')}) AND created_at >= NOW() - INTERVAL ${days} DAY
     ORDER BY id`,
    API_NAMES,
  );
  const wanted = (args.insurer || '').toLowerCase();
  const found = fold(rows).filter((p) => {
    if (wanted && ![p.adapter.key, p.adapter.name.toLowerCase()].some((s) => s.includes(wanted))) return false;
    if (args.mobile && digits(p.buyer?.mobile) !== digits(args.mobile)) return false;
    return !args.ref || [p.ref, p.policyNumber].includes(args.ref);
  });

  if (!found.length) console.log(`Nothing found in the last ${days} days (insurers: ${ADAPTERS.map((a) => a.key).join(', ')}).`);
  for (const p of found) {
    const body = policyBody(p.adapter, p.ref, p);
    let note = '';
    if (p.state === 'issued' && !body) note = 'buyer not in the stored calls, cannot be sent';
    if (body && args.send) {
      const r = await myPolicies.recordHealthPolicy(body);
      note = r.ok ? `sent: ${r.data?.action || 'saved'}` : `NOT sent: ${r.status || ''} ${r.reason}`;
      if (!r.ok) process.exitCode = 1;
      if (r.ok && p.state === 'issued') {
        const queued = policyPdf.queue({ insurer: p.adapter.key, ref: p.ref, policyNumber: p.policyNumber, environment: args.env });
        if (queued) note += `, PDF queued (${queued.environment})`;
      }
    } else if (body) note = 'ready to send (--send)';
    const when = p.at instanceof Date ? p.at.toISOString().slice(0, 16).replace('T', ' ') : String(p.at);
    console.log([when, p.adapter.name.padEnd(16), p.state.padEnd(8), `ref ${p.ref}`, `policy ${p.policyNumber || '-'}`, masked(p.buyer?.mobile), note].filter(Boolean).join('  '));
  }
}

if (process.argv[1] && /my-policies\.js$/.test(process.argv[1]) && !/test-/.test(process.argv[1])) {
  try {
    await main();
  } catch (error) {
    console.error(`❌ ${error.message}`);
    process.exitCode = 1;
  } finally {
    await db.closePool().catch(() => undefined);
  }
}
