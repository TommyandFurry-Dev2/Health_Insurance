// ─────────────────────────────────────────────────────────────────────────────
// Search the external API call log (docs/api-logging.md). Reads files only: makes
// no call and changes nothing.
//
//   npm run logs:api -- --insurer iffco --api proposal
//   npm run logs:api -- --insurer iffco --api proposal --failed --full
//   npm run logs:api -- --proposal FHP20261130U7
//   npm run logs:api -- --transaction 087610 --days 7
//   npm run logs:api -- --date 2026-11-30 --status 502
//   npm run logs:api -- --log 3f2a91c4 --curl
// ─────────────────────────────────────────────────────────────────────────────
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import config from '../src/config/env.js';
import { searchApiLogs, istDay } from '../src/services/apiLogStore.service.js';

const HELP = `
Search the external API call log.

  Which calls
    --insurer <name>       iffco, niva, generali, icici, chola, galaxy, otp (part of the name)
    --api <name>           premium, proposal, kyc, token … (part of the name)
    --transaction <id>     transaction id, trace no, order id …
    --proposal <id>        proposal / application / IFFCO order number
    --correlation <id>     unique reference no, request id, our own request id
    --policy <id>          policy number
    --ref <id>             any of those, or a journey id
    --text <words>         anything anywhere in the record
    --date <YYYY-MM-DD>    one IST day (default: today)
    --from <day> --to <day>, --days <n>, --all
    --failed | --success
    --error <type>         TIMEOUT, CONNECTION_ERROR, DNS_ERROR, TLS_ERROR, HTTP_ERROR, BUSINESS_ERROR …
    --status <code>        HTTP status
    --log <id>             one record, by the id in the first column

  What to show            (default: one line per call)
    --full                 everything
    --curl                 the cURL command only
    --json                 raw records, one per line
    --limit <n>            default 50
`;

const VALUE_OPTIONS = {
  insurer: 'insurer', api: 'api', transaction: 'transactionId', proposal: 'proposalId', correlation: 'correlationId',
  policy: 'policyId', ref: 'ref', text: 'text', date: 'date', from: 'from', to: 'to', days: 'days', error: 'errorType',
  status: 'status', log: 'logId', limit: 'limit',
};
const FLAGS = new Set(['failed', 'success', 'full', 'curl', 'json', 'all', 'help']);

function parseArguments(argv) {
  const options = {};
  for (let i = 0; i < argv.length; i += 1) {
    const [name, inline] = argv[i].replace(/^--/, '').split(/=(.*)/s);
    if (!argv[i].startsWith('--') || (!FLAGS.has(name) && !VALUE_OPTIONS[name])) throw new Error(`Unknown option ${argv[i]}`);
    if (FLAGS.has(name)) {
      options[name] = true;
    } else {
      const value = inline !== undefined ? inline : argv[i += 1];
      if (value === undefined || value === '') throw new Error(`--${name} needs a value`);
      options[VALUE_OPTIONS[name]] = value;
    }
  }
  for (const day of ['date', 'from', 'to']) {
    if (options[day] && !/^\d{4}-\d{2}-\d{2}$/.test(options[day])) throw new Error(`--${day} must be YYYY-MM-DD`);
  }
  return options;
}

function dayRange(options) {
  if (options.date) return { from: options.date, to: options.date };
  if (options.from || options.to) return { from: options.from, to: options.to };
  if (options.days) return { from: istDay(Date.now() - (Number(options.days) - 1) * 86400000) };
  // A record id or an identifier names its own call; the day is not the question.
  if (options.all || options.logId || options.ref || options.transactionId || options.proposalId
    || options.correlationId || options.policyId) return {};
  return { from: istDay(), to: istDay() };
}

const show = (value) => (typeof value === 'string' ? value : JSON.stringify(value, null, 2));
const idLine = (ids) => Object.entries(ids || {}).map(([name, values]) => `${name}=${values.join(',')}`).join('  ');

function line(record) {
  const result = record.response ? `HTTP ${record.response.status}` : '—';
  const summary = [
    record.id.slice(0, 8),
    record.timestampIst.slice(0, 19).replace('T', ' '),
    record.outcome === 'SUCCESS' ? 'OK    ' : 'FAILED',
    record.serviceName.padEnd(16),
    record.apiName.padEnd(26),
    result.padEnd(9),
    `${Math.round(record.durationMs)}ms`.padStart(8),
  ].join('  ');
  const detail = [idLine(record.ids), record.error ? `${record.error.type}: ${record.error.message}` : ''].filter(Boolean);
  return [summary, ...detail.map((text) => `          ${text.replace(/\s+/g, ' ').slice(0, 220)}`)].join('\n');
}

function full(record) {
  const section = (title, body) => (body ? `\n── ${title} ──\n${body}` : '');
  const { request, response, error } = record;
  return [
    '═'.repeat(100),
    `${record.serviceName} — ${record.apiName}${record.environment ? ` (${record.environment})` : ''}   ${record.outcome}`,
    `Log id     : ${record.id}`,
    `Time (IST) : ${record.timestampIst}`,
    `Duration   : ${record.durationMs} ms`,
    `Request    : ${record.method} ${record.url}`,
    `Ids        : ${idLine(record.ids) || '—'}`,
    `Our route  : ${record.origin ? `${record.origin.method} ${record.origin.path}  (request ${record.origin.requestId})` : '—'}`,
    section('Request headers', show(request.headers)),
    section(`Request body (${request.bodyFormat}, ${request.bodyBytes ?? '?'} bytes)`, request.body === null ? '(empty)' : show(request.body)),
    section('Request body, decrypted', request.decryptedBody && show(request.decryptedBody)),
    section('Masked in the request', request.maskedFields?.length ? request.maskedFields.join('\n') : null),
    response ? section('Response', `HTTP ${response.status} ${response.statusText || ''}${response.finalUrl ? `\nfrom ${response.finalUrl}` : ''}`)
      : section('Response', 'none received'),
    response ? section('Response headers', show(response.headers)) : '',
    response ? section(`Response body (${response.bodyFormat}, ${response.bodyBytes ?? '?'} bytes)`, response.body === null ? '(empty)' : show(response.body)) : '',
    response ? section('Response body, decrypted', response.decryptedBody && show(response.decryptedBody)) : '',
    error ? section('Error', [
      `${error.type}${error.code ? ` (${error.code})` : ''}: ${error.message}`,
      error.details ? `details: ${show(error.details)}` : '',
      error.cause ? `cause: ${show(error.cause)}` : '',
      error.stack || '',
    ].filter(Boolean).join('\n')) : '',
    section('cURL', record.curl),
    section('Called from', record.callSite?.join('\n')),
  ].filter(Boolean).join('\n');
}

let options;
try {
  options = parseArguments(process.argv.slice(2));
} catch (error) {
  console.error(error.message);
  console.error(HELP);
  process.exit(2);
}
if (options.help) {
  console.log(HELP);
  process.exit(0);
}

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dir = path.resolve(root, config.apiLog.dir);
const range = dayRange(options);
const limit = Math.max(1, Number(options.limit) || 50);
const records = await searchApiLogs({
  ...options,
  ...range,
  dir,
  outcome: options.failed ? 'FAILED' : options.success ? 'SUCCESS' : undefined,
  errorType: options.errorType?.toUpperCase(),
  limit: limit + 1,
});
const shown = records.slice(0, limit);

if (options.json) {
  for (const record of shown) console.log(JSON.stringify(record));
} else if (options.curl) {
  for (const record of shown) console.log(`# ${line(record).split('\n')[0]}\n${record.curl}\n`);
} else if (options.full) {
  // Oldest first, so a retry reads after the attempt it repeats.
  for (const record of shown.reverse()) console.log(full(record));
} else {
  for (const record of shown) console.log(line(record));
}

if (!options.json) {
  const when = range.from && range.from === range.to ? `on ${range.from}` : range.from || range.to ? `from ${range.from || 'the start'} to ${range.to || 'today'}` : 'in the whole log';
  if (!shown.length) console.log(`No matching calls ${when}. Log directory: ${dir}`);
  else if (records.length > limit) console.log(`\n… more than ${limit} calls match; add --limit or narrow the search.`);
}
