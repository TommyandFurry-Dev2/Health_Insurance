// ─────────────────────────────────────────────────────────────────────────────
// The cURL command that repeats a logged call, built from the MASKED request.
//
// A credential becomes a shell variable ("Authorization: Basic $AUTHORIZATION")
// so the command can be pasted after one `export`. Personal data stays masked:
// the record's request.maskedFields lists what has to be filled back in.
// ─────────────────────────────────────────────────────────────────────────────
import { REDACTED } from '../constants/apiLog.constants.js';

// curl sets these itself; sending the logged ones would be wrong for the new body.
const NOT_REPEATED = new Set(['content-length', 'host', 'connection', 'transfer-encoding', 'accept-encoding', 'expect']);

const single = (text) => `'${String(text).replace(/'/g, "'\\''")}'`;
const double = (text) => `"${String(text).replace(/([\\"`$])/g, '\\$1')}"`;

function headerArgument(name, value) {
  const line = `${name}: ${value}`;
  if (!String(value).includes(REDACTED)) return single(line);
  const variable = `$${name.toUpperCase().replace(/[^A-Z0-9]+/g, '_')}`;
  return double(line).replace(REDACTED, () => variable);
}

/**
 * @param {object} request
 * @param {string} request.method
 * @param {string} request.url        masked
 * @param {object} request.headers    masked
 * @param {string} [request.body]     masked text body
 * @param {Array}  [request.parts]    masked multipart parts, instead of a body
 * @param {number} [request.timeoutMs]
 * @param {boolean} [request.followRedirects]
 */
export function buildCurl({ method, url, headers = {}, body = null, parts = null, timeoutMs = 0, followRedirects = false }) {
  const args = [`curl -X ${method} ${single(url)}`];
  const names = Object.keys(headers);

  for (const name of names) {
    const lower = name.toLowerCase();
    if (NOT_REPEATED.has(lower)) continue;
    // curl -F writes its own boundary.
    if (parts && lower === 'content-type') continue;
    for (const value of [].concat(headers[name])) args.push(`-H ${headerArgument(name, value)}`);
  }
  if (names.some((name) => name.toLowerCase() === 'accept-encoding')) args.push('--compressed');
  if (followRedirects) args.push('--location');
  if (timeoutMs > 0) args.push(`--max-time ${Math.ceil(timeoutMs / 1000)}`);

  if (parts) {
    for (const part of parts) {
      args.push(part.filename !== undefined
        ? `-F ${single(`${part.name}=@<${part.filename || 'file'}>${part.contentType ? `;type=${part.contentType}` : ''}`)}`
        : `-F ${single(`${part.name}=${part.value}`)}`);
    }
  } else if (body !== null && body !== undefined && body !== '') {
    args.push(`--data-raw ${single(body)}`);
  }
  return args.join(' \\\n  ');
}
