import crypto from 'node:crypto';

import { REDACTED, idClassOf } from '../constants/apiLog.constants.js';
import {
  sensitivityOf, inheritedSensitivity, isPairName, isPairValue,
} from './apiLogFields.helper.js';

// ─────────────────────────────────────────────────────────────────────────────
// Masks one API call — URL, headers, both bodies and its error — before any of
// it is written to disk. One createCallMasker() per call.
//
// Bodies are masked as TEXT: only the sensitive values are replaced and every
// other byte stays what was on the wire, so a decimal, a duplicate key, the
// whitespace or a broken JSON body is logged as the insurer really sent it.
//
// Three things catch a value, in this order:
//   1. its field name (helpers/apiLogFields.helper.js), in JSON, XML — including
//      XML escaped or CDATA-wrapped inside XML, as FG send it — form bodies, the
//      pipe-separated pairs Niva Bupa's payment uses, query strings and headers
//   2. being the same value as one of those elsewhere in the call: a rejection
//      that quotes the proposer's name masks that name in the message too
//   3. its form, whatever the field: PAN, Aadhaar, mobile, e-mail, GSTIN, JWT,
//      and every credential this process is configured with
//
// Transaction, proposal, policy and correlation ids are collected on the way and
// never masked: they are what the log is searched by.
// ─────────────────────────────────────────────────────────────────────────────

const MAX_NESTING = 12;
const MAX_KNOWN_VALUES = 400;
const MAX_MASKED_FIELDS = 300;
const MAX_IDS_PER_CLASS = 20;

// ── Shapes ──────────────────────────────────────────────────────────────────

/** 'ABCDE1234F' → 'XXXXX####X', 'Rahul  Sharma' → 'Xxxxx  Xxxxxx'. */
function shape(value) {
  const text = String(value);
  // Letters outside A-Z need Unicode's own classes; most values do not.
  // eslint-disable-next-line no-control-regex
  if (/^[\x00-\x7f]*$/.test(text)) return text.replace(/[0-9]/g, '#').replace(/[A-Z]/g, 'X').replace(/[a-z]/g, 'x');
  return text
    .replace(/\p{Nd}/gu, '#')
    .replace(/\p{Lu}/gu, 'X')
    .replace(/[\p{L}\p{M}]/gu, (ch) => (ch === 'X' ? 'X' : 'x'));
}

const PUBLIC_MAIL_HOSTS = /^(gmail|yahoo|outlook|hotmail|live|rediffmail|icloud|aol|protonmail)\.[a-z.]+$/i;

function shapeContact(value) {
  const at = value.lastIndexOf('@');
  if (at > 0) {
    const host = value.slice(at + 1);
    return `${shape(value.slice(0, at))}@${PUBLIC_MAIL_HOSTS.test(host) ? host : shape(host)}`;
  }
  return shape(value);
}

// The year stays: age is what premium and eligibility turn on.
function shapeDate(value) {
  const year = /(?<!\d)(19|20)\d{2}(?!\d)/.exec(value);
  if (!year) return shape(value);
  return shape(value.slice(0, year.index)) + year[0] + shape(value.slice(year.index + 4));
}

const firstChars = (value, n) => (value.length > n + 4 ? `${value.slice(0, n)}***` : '***');

function applyKind(kind, value) {
  const text = String(value);
  switch (kind) {
    case 'secret': return REDACTED;
    case 'credential': return firstChars(text, 4);
    case 'dob': return shapeDate(text);
    case 'pincode': return text.slice(0, 3) + shape(text.slice(3));
    case 'contact': return shapeContact(text);
    case 'ip': return text.replace(/(\d+\.\d+)\.\d+\.\d+/g, '$1.x.x').replace(/([0-9a-f]+:[0-9a-f]+):[0-9a-f:]+/gi, '$1:x');
    default: return shape(text);
  }
}

// ── Documents ───────────────────────────────────────────────────────────────
//
// A base64 policy PDF or KYC scan IS the customer's personal data and cannot be
// masked, only left out. Its size and hash stay, which is enough to tell whether
// the right file was sent.

const MAGIC = [
  ['PDF', Buffer.from('%PDF')],
  ['JPEG', Buffer.from([0xff, 0xd8, 0xff])],
  ['PNG', Buffer.from([0x89, 0x50, 0x4e, 0x47])],
  ['GIF', Buffer.from('GIF8')],
  ['ZIP', Buffer.from([0x50, 0x4b, 0x03, 0x04])],
  ['TIFF', Buffer.from([0x49, 0x49, 0x2a, 0x00])],
  ['TIFF', Buffer.from([0x4d, 0x4d, 0x00, 0x2a])],
  ['WEBP', Buffer.from('RIFF')],
];

function fileKind(bytes) {
  const match = MAGIC.find(([, magic]) => bytes.subarray(0, magic.length).equals(magic));
  return match ? match[0] : null;
}

const sha256 = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex').slice(0, 16);

// An encrypted envelope (Galaxy, Niva Bupa KYC) is base64 too and is kept, so
// only something this long is taken for a document on length alone.
const BLOB_MIN_LENGTH = 16384;
const BLOB_RUN = 64;

// Which characters base64 is made of, by character code.
const BASE64 = new Uint8Array(128);
for (const ch of 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/_-') BASE64[ch.charCodeAt(0)] = 1;

// A line break inside base64, plain or escaped for JSON or XML.
const BLOB_BREAK = /(?:\r?\n|\\r\\n|\\n|&#xD;\n?|&#13;\n?)/y;

// A scan by character rather than one regular expression over the whole body:
// this runs on every body, and a KYC upload is several megabytes.
function collapseBlobs(text) {
  const { length } = text;
  let out = '';
  let copied = 0;
  let i = 0;
  const runEnd = (from) => {
    let end = from;
    while (end < length) {
      const code = text.charCodeAt(end);
      if (code > 127 || BASE64[code] === 0) break;
      end += 1;
    }
    return end;
  };

  while (i < length) {
    // Nothing shorter than a run can be one: look at its last character first.
    const probe = i + BLOB_RUN - 1;
    if (probe >= length) break;
    const code = text.charCodeAt(probe);
    if (code > 127 || BASE64[code] === 0) { i = probe + 1; continue; }

    let start = probe;
    while (start > i) {
      const before = text.charCodeAt(start - 1);
      if (before > 127 || BASE64[before] === 0) break;
      start -= 1;
    }
    let end = runEnd(probe + 1);
    if (end - start < BLOB_RUN) { i = end; continue; }

    for (;;) {
      BLOB_BREAK.lastIndex = end;
      const gap = BLOB_BREAK.exec(text);
      if (!gap) break;
      const next = runEnd(end + gap[0].length);
      if (next === end + gap[0].length) break;
      end = next;
    }
    while (text[end] === '=') end += 1;
    i = end;

    const prefix = /data:[\w.+-]{1,40}\/[\w.+-]{1,60};base64,$/.exec(text.slice(Math.max(0, start - 120), start));
    const kind = fileKind(Buffer.from(text.slice(start, start + 16), 'base64'));
    if (!kind && !prefix && end - start < BLOB_MIN_LENGTH) continue;
    const bytes = Buffer.from(text.slice(start, end).replace(/\\r|\\n|&#xD;|&#13;|\s/g, ''), 'base64');
    out += text.slice(copied, prefix ? start - prefix[0].length : start);
    out += `[${kind || 'base64 data'}, ${bytes.length} bytes, sha256 ${sha256(bytes)}, content not logged]`;
    copied = end;
  }
  return copied ? out + text.slice(copied) : text;
}

export function describeBinary(bytes, contentType) {
  const kind = fileKind(bytes) || (contentType ? String(contentType).split(';')[0] : 'binary');
  return `[${kind}, ${bytes.length} bytes, sha256 ${sha256(bytes)}, content not logged]`;
}

// ── Values recognised without a field name ──────────────────────────────────

// Aadhaar's own check digit. Without it every 12-digit reference (Niva Bupa's
// application number is one) would be taken for an Aadhaar number.
const D = [
  '0123456789', '1234067895', '2340178956', '3401289567', '4012395678',
  '5987604321', '6598710432', '7659821043', '8765932104', '9876543210',
];
const P = [
  '0123456789', '1576283094', '5803796142', '8916043527',
  '9453126870', '4286573901', '2793806415', '7046913258',
];
function isAadhaar(digits) {
  let c = 0;
  for (let i = 0; i < 12; i += 1) c = Number(D[c][Number(P[i % 8][Number(digits[11 - i])])]);
  return c === 0;
}

const JWT = /\beyJ[A-Za-z0-9_-]{8,8192}\.[A-Za-z0-9_-]{8,16384}\.[A-Za-z0-9_-]{0,8192}/g;
const AUTH_VALUE = /\b(Basic|Bearer)\s+[A-Za-z0-9._~+/=-]{8,}/gi;
// Every repetition is bounded: these run on whatever an insurer answers, and an
// unbounded one turns a long token into seconds of a stopped event loop.
const EMAIL = /[A-Z0-9._%+-]{1,64}@[A-Z0-9-]{1,63}(?:\.[A-Z0-9-]{1,63}){1,6}/gi;
const GSTIN = /\b\d{2}[A-Z]{5}\d{4}[A-Z][A-Z\d]Z[A-Z\d]\b/gi;
const PAN = /(?<![A-Za-z0-9])[A-Z]{5}\d{4}[A-Z](?![A-Za-z0-9])/gi;
const AADHAAR = /(?<![\dA-Za-z.])[2-9]\d{3}([ -]?)\d{4}\1\d{4}(?![\dA-Za-z])/g;
const MOBILE = /(?<![\dA-Za-z.])(?:\+?91[ -]?|0)?[6-9]\d{9}(?![\dA-Za-z])/g;
// key=value / "key":"value" / key: value inside free text, such as a token
// endpoint that echoes the grant back in its error message.
const PAIR_IN_TEXT = /(["']?)([A-Za-z][\w-]{1,40})\1(\s*[:=]\s*)(["']?)([^"'\s&|,;<>{}]{1,200})\4/g;

const END_OF_LITERAL = new Set([' ', '\n', '\r', '\t', '{', '}', '[', ']', ',', ':', '"']);

const escapeRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const XML_ENTITIES = { lt: '<', gt: '>', amp: '&', quot: '"', apos: "'" };
const unescapeXml = (text) => text
  .replace(/&(lt|gt|amp|quot|apos);/g, (_, name) => XML_ENTITIES[name])
  .replace(/&#x([0-9a-f]+);/gi, (_, hex) => String.fromCodePoint(parseInt(hex, 16)))
  .replace(/&#(\d+);/g, (_, dec) => String.fromCodePoint(Number(dec)));
const escapeXml = (text) => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

const looksLikeXml = (text) => /^\s*(<\?xml|<!--|<[A-Za-z_][\w:.-]*[\s/>])/.test(text) && !/^\s*<(!doctype html|html)/i.test(text);
const looksLikeJson = (text) => /^\s*[{[]/.test(text) && /[}\]]\s*$/.test(text);
const looksLikePairs = (text, separator) => {
  if (!text.includes('=')) return false;
  const parts = text.split(separator);
  return parts.length > 1 && parts.every((part) => part === '' || /^[\w.[\]%+-]{1,60}=/.test(part));
};

// ── Names seen in earlier calls ─────────────────────────────────────────────
//
// A status call carries only an application number, and its answer can still say
// "Dear Raghunandan". Within the call nothing marks that word as a name, so the
// names of the last calls are kept — in memory only, as single words — and masked
// in free text too. Words insurers use themselves are not taken for names, or one
// payee called "General Insurance Ltd" would blank every message after it.
const NOT_A_NAME = new Set(('insurance assurance insurer general health life limited company private bank policy policies premium '
  + 'plan proposal proposer customer member nominee appointee insured holder self spouse husband wife father mother brother sister '
  + 'daughter grand relative others other test testing user agent partner branch india indian mumbai delhi male female single married '
  + 'iffco tokio niva bupa future generali icici lombard chola cholamandalam galaxy elevate absolute reassure novacred tommy furry '
  + 'invalid error valid missing required failed failure success request response field value number date name mobile email '
  + 'technical runtime service system server with from this that have been doesn match received provided please contact').split(' '));

export function createRecentNames(limit = 1500) {
  const words = new Set();
  return {
    add(value) {
      const parts = String(value).trim().split(/\s+/);
      if (parts.length > 4) return;
      for (const part of parts) {
        const word = part.replace(/^[.,]+|[.,]+$/g, '').toLowerCase();
        if (word.length < 4 || NOT_A_NAME.has(word) || !/^[\p{L}\p{M}][\p{L}\p{M}'-]+$/u.test(word)) continue;
        words.delete(word); // most recent last
        words.add(word);
        if (words.size > limit) words.delete(words.values().next().value);
      }
    },
    has: (word) => words.has(word.toLowerCase()),
    get size() { return words.size; },
  };
}

const WORD = /[\p{L}\p{M}][\p{L}\p{M}'-]{3,}/gu;

/**
 * @param {object} [options]
 * @param {string[]} [options.secrets]  configured credential values, removed wherever they appear
 * @param {ReturnType<typeof createRecentNames>} [options.recentNames]
 */
export function createCallMasker({ secrets = [], recentNames = null } = {}) {
  const known = new Map();      // lower-case value → kind
  const ids = {};
  const idValues = new Set();
  const maskedFields = { request: new Set(), response: new Set() };
  const texts = new Map();      // free text already searched in this call
  let knownPattern = null;
  let collecting = false;
  let side = 'request';

  const secretList = secrets.filter((secret) => typeof secret === 'string' && secret.length >= 6);

  function remember(kind, value, name = null) {
    const text = String(value).trim();
    // "aadhaar.pdf" is masked where it stands, but the word is not a person's name.
    if (/^filename$/i.test(name ?? '')) return;
    const min = kind === 'name' || kind === 'address' ? 3 : 4;
    // A bare `name` in an answer is as often a plan's name as a person's.
    if (recentNames && kind === 'name' && (side === 'request' || !/^name$/i.test(name ?? ''))) recentNames.add(text);
    if (known.size >= MAX_KNOWN_VALUES || text.length < min || text.length > 200) return;
    // Redacting every '1990' or 'Y' in the call would hide more than it protects.
    if (['pincode', 'medical', 'income', 'ip', 'credential'].includes(kind)) return;
    if (/^(true|false|null|none|self|male|female|n\/a|test|yes|no|undefined)$/i.test(text) || /^0+$/.test(text)) return;
    known.set(text.toLowerCase(), kind);
    knownPattern = null;
    texts.clear();
  }

  function rememberId(idClass, value) {
    const text = String(value).trim();
    if (text.length < 3 || text.length > 100 || /\s/.test(text) || /^(null|undefined|none|n\/a|0+)$/i.test(text)) return;
    const list = ids[idClass] || (ids[idClass] = []);
    if (!list.includes(text) && list.length < MAX_IDS_PER_CLASS) list.push(text);
    if (!idValues.has(text)) {
      idValues.add(text);
      texts.clear();
    }
  }

  function knownRegExp() {
    if (known.size === 0) return null;
    if (!knownPattern) {
      const values = [...known.keys()].sort((a, b) => b.length - a.length).map(escapeRegExp);
      knownPattern = new RegExp(`(?<![\\p{L}\\p{N}])(?:${values.join('|')})(?![\\p{L}\\p{N}])`, 'giu');
    }
    return knownPattern;
  }

  const unlessId = (replace) => (match, ...rest) => (idValues.has(match.trim()) ? match : replace(match, ...rest));

  function removeSecrets(text) {
    let out = text;
    for (const secret of secretList) {
      if (out.includes(secret)) out = out.split(secret).join(REDACTED);
    }
    return out;
  }

  /** Free text: an error message, a header value, a field with an innocent name. */
  function maskText(input) {
    const given = String(input ?? '');
    if (given.length < 3) return given;
    const seen = texts.get(given);
    if (seen !== undefined) return seen;
    const masked = searchText(given);
    if (given.length < 200 && texts.size < 5000) texts.set(given, masked);
    return masked;
  }

  function searchText(given) {
    let text = removeSecrets(given);
    if (text.includes('eyJ')) text = text.replace(JWT, REDACTED);
    if (/ba|be/i.test(text)) text = text.replace(AUTH_VALUE, (_, scheme) => `${scheme} ${REDACTED}`);
    if (/[:=]/.test(text)) {
      text = text.replace(PAIR_IN_TEXT, (match, q1, key, separator, q2, value) => {
        if (value === REDACTED || idClassOf(key)) return match;
        const kind = sensitivityOf(key);
        if (!kind) return match;
        // "mobile: Invalid number" is an insurer naming a field, not its value.
        if (!q2 && separator.includes(':') && /^[A-Za-z][A-Za-z.'-]*$/.test(value)) return match;
        return `${q1}${key}${q1}${separator}${q2}${applyKind(kind, value)}${q2}`;
      });
    }
    const pattern = knownRegExp();
    if (pattern) {
      text = text.replace(pattern, unlessId((match) => applyKind(known.get(match.toLowerCase()) || 'name', match)));
    }
    if (recentNames && recentNames.size) {
      text = text.replace(WORD, unlessId((word) => (recentNames.has(word) ? shape(word) : word)));
    }
    if (text.includes('@')) text = text.replace(EMAIL, shapeContact);
    if (!/\d{4}/.test(text)) return text;
    return text
      .replace(GSTIN, unlessId(shape))
      .replace(PAN, unlessId(shape))
      .replace(AADHAAR, unlessId((match) => (isAadhaar(match.replace(/\D/g, '')) ? shape(match) : match)))
      .replace(MOBILE, unlessId(shape));
  }

  function noteMasked(path) {
    if (collecting || !path) return;
    const list = maskedFields[side];
    if (list.size < MAX_MASKED_FIELDS) list.add(typeof path === 'function' ? path() : path);
  }

  /**
   * The replacement for one leaf value, or undefined to leave it untouched.
   * `forced` is the kind inherited from a sensitive container or a name/value pair.
   */
  function maskLeaf(name, value, { path, forced = null, depth = 0 } = {}) {
    if (value === null || value === undefined || value === '') return undefined;
    const idClass = idClassOf(name);
    if (idClass && typeof value !== 'boolean') {
      if (collecting) rememberId(idClass, value);
      const cleaned = typeof value === 'string' ? removeSecrets(value) : value;
      return cleaned === value ? undefined : cleaned;
    }

    const kind = sensitivityOf(name) || forced;
    if (kind) {
      if (typeof value === 'boolean') {
        if (kind !== 'medical') return undefined;
        noteMasked(path);
        return '[boolean]';
      }
      // "Y" / "N" under a name like mobileNo is a switch, not a value.
      if (kind !== 'medical' && kind !== 'secret' && String(value).length === 1) return undefined;
      if (String(value).trim() === '' || /^\[[^\]]*content not logged\]$/.test(value)) return undefined;
      if (collecting) {
        remember(kind, value, name);
        return undefined;
      }
      noteMasked(path);
      const masked = applyKind(kind, value);
      return typeof value === 'number' && kind !== 'secret' ? `[number] ${masked}` : masked;
    }

    if (typeof value === 'boolean') return undefined;
    if (typeof value === 'number') {
      if (collecting) return undefined;
      const text = String(value);
      const masked = maskText(text);
      if (masked === text) return undefined;
      noteMasked(path);
      return `[number] ${masked}`;
    }

    const masked = maskNested(value, depth + 1, path);
    if (masked === value) return undefined;
    // What is inside has named its own fields.
    noteMasked(path);
    return masked;
  }

  // A value that is itself a document: JSON in a JSON string, FG's <Root> inside
  // a SOAP string, a query string, Niva Bupa's field=value|field=value.
  function maskNested(text, depth, lazyPath) {
    if (depth > MAX_NESTING) return collecting ? text : maskText(text);
    // Most values are a code, a number or a word: nothing below can apply to them.
    if (text.length < 3 || !/[{[<=:/]/.test(text)) return collecting ? text : maskText(text);
    const path = typeof lazyPath === 'function' ? lazyPath() : lazyPath;
    if (looksLikeJson(text)) return maskJson(text, depth, path);
    if (looksLikeXml(text)) return maskXml(text, depth, path);
    if (/^https?:\/\/\S+$/i.test(text.trim())) return maskUrl(text, path);
    if (looksLikePairs(text, '|')) return maskPairs(text, '|', { path, decode: false, depth });
    if (looksLikePairs(text, '&')) return maskPairs(text, '&', { path, decode: true, depth });
    return collecting ? text : maskText(text);
  }

  // ── JSON ──

  function maskJson(text, depth = 0, basePath = '') {
    let out = '';
    let copied = 0;              // text up to here is in out
    let i = 0;
    const stack = [];
    const top = () => stack[stack.length - 1];
    // Everything that is not replaced is copied in one piece, when something is.
    const put = (from, to, replacement) => {
      out += text.slice(copied, from) + JSON.stringify(replacement);
      copied = to;
    };

    const pathOf = () => {
      const parts = stack.map((f) => (f.array ? `[${f.index}]` : (f.key ?? ''))).filter((part) => part !== '');
      const inner = parts.join('.').replace(/\.\[/g, '[');
      return basePath && inner ? `${basePath}.${inner}` : (inner || basePath);
    };
    const currentName = () => {
      for (let f = stack.length - 1; f >= 0; f -= 1) if (!stack[f].array) return stack[f].key;
      return null;
    };

    const leaf = (value, from, to) => {
      const frame = top();
      const name = currentName();
      const inherited = frame ? inheritedSensitivity(name, frame.inherited) : null;
      let forced = inherited;
      if (frame && !frame.array && typeof value === 'string' && isPairName(name)) {
        const named = sensitivityOf(value);
        if (named) frame.pair = named;      // the sibling `value` is the sensitive one
        // "planCode" is the name of an attribute, not of a person.
        if (named || /^[a-z]+([A-Z][a-z0-9]*)+$|_/.test(value)) return undefined;
      }
      if (frame && !frame.array && frame.pair && isPairValue(name)) forced = frame.pair;
      const masked = maskLeaf(name, value, { path: pathOf, forced, depth });
      if (masked !== undefined && from !== null) put(from, to, masked);
      return masked;
    };

    while (i < text.length) {
      const ch = text[i];
      if (ch === '"') {
        const from = i;
        let end = i + 1;
        for (;;) {
          end = text.indexOf('"', end);
          if (end === -1) { end = text.length; break; }
          let slashes = 0;
          while (text.charCodeAt(end - 1 - slashes) === 92) slashes += 1;
          if (slashes % 2 === 0) { end += 1; break; }
          end += 1;
        }
        const raw = text.slice(i, end);
        i = end;
        let value;
        if (raw.length > 1 && raw.endsWith('"') && !raw.includes('\\')) value = raw.slice(1, -1);
        else try { value = JSON.parse(raw); } catch { value = raw.replace(/^"|"$/g, ''); }
        let next = i;
        while (next < text.length && text.charCodeAt(next) <= 32) next += 1;
        const frame = top();
        if (frame && !frame.array && text.charCodeAt(next) === 58) frame.key = value;
        else leaf(value, from, end);
      } else if (ch === '{' || ch === '[') {
        const name = currentName();
        const parent = top();
        const inherited = sensitivityOf(name) || (parent ? inheritedSensitivity(name, parent.inherited) : null);
        stack.push({ array: ch === '[', key: null, index: 0, inherited, pair: null });
        i += 1;
      } else if (ch === '}' || ch === ']') {
        stack.pop();
        i += 1;
      } else if (ch === ',') {
        const frame = top();
        if (frame) { if (frame.array) frame.index += 1; else frame.key = null; }
        i += 1;
      } else if (ch === ':' || ch === ' ' || ch === '\n' || ch === '\r' || ch === '\t') {
        i += 1;
      } else {
        const from = i;
        i += 1;
        while (i < text.length && !END_OF_LITERAL.has(text[i])) i += 1;
        const raw = text.slice(from, i);
        if (raw === 'true' || raw === 'false') leaf(raw === 'true', from, i);
        else if (raw !== 'null') {
          const number = Number(raw);
          // A long integer loses digits as a Number, so its text is what is masked.
          if (Number.isNaN(number) || String(number) === raw) {
            leaf(Number.isNaN(number) ? raw : number, from, i);
          } else {
            const masked = leaf(raw, null, i);
            if (masked !== undefined) put(from, i, `[number] ${masked}`);
          }
        }
      }
    }
    return copied ? out + text.slice(copied) : text;
  }

  // ── XML ──

  function maskXml(text, depth = 0, basePath = '') {
    const tokens = text.match(/<!\[CDATA\[[\s\S]*?(?:\]\]>|$)|<!--[\s\S]*?(?:-->|$)|<\?[\s\S]*?(?:\?>|$)|<[^<>]*>?|[^<]+/g) || [];
    const stack = [];
    const local = (name) => name.slice(name.indexOf(':') + 1);
    const pathOf = () => {
      const inner = stack.map((f) => f.name).join('.');
      return basePath && inner ? `${basePath}.${inner}` : (inner || basePath);
    };
    const leaf = (value) => {
      const frame = stack[stack.length - 1];
      const forced = frame ? inheritedSensitivity(frame.name, frame.inherited) : null;
      const masked = maskLeaf(frame ? frame.name : null, value, { path: pathOf(), forced, depth });
      return masked === undefined ? null : String(masked);
    };

    return tokens.map((token) => {
      if (token.startsWith('<![CDATA[')) {
        const closed = token.endsWith(']]>');
        const inner = token.slice(9, closed ? -3 : undefined);
        const masked = leaf(inner);
        return masked === null ? token : `<![CDATA[${masked}${closed ? ']]>' : ''}`;
      }
      if (token.startsWith('<!--')) return collecting ? token : maskText(token);
      if (token.startsWith('<?') || token.startsWith('<!')) return token;
      if (token.startsWith('</')) {
        if (stack.length) stack.pop();
        return token;
      }
      if (token.startsWith('<')) {
        const open = /^<([\w:.-]+)/.exec(token);
        if (!open) return token;
        const name = local(open[1]);
        const parent = stack[stack.length - 1];
        const inherited = sensitivityOf(name) || (parent ? inheritedSensitivity(name, parent.inherited) : null);
        if (!/\/>$/.test(token)) stack.push({ name, inherited });
        return token.replace(/([\w:.-]+)(\s*=\s*)("([^"]*)"|'([^']*)')/g, (match, attr, eq, quoted, dq, sq) => {
          if (/^xmlns/.test(attr)) return match;
          const quote = quoted[0];
          const masked = maskLeaf(local(attr), unescapeXml(dq ?? sq ?? ''), { path: `${pathOf()}@${local(attr)}`, depth });
          return masked === undefined ? match : `${attr}${eq}${quote}${escapeXml(String(masked)).replace(/"/g, '&quot;')}${quote}`;
        });
      }
      if (token.trim() === '') return token;
      const lead = /^\s*/.exec(token)[0];
      const tail = /\s*$/.exec(token)[0];
      const masked = leaf(unescapeXml(token.slice(lead.length, token.length - tail.length)));
      return masked === null ? token : `${lead}${escapeXml(masked)}${tail}`;
    }).join('');
  }

  // ── name=value lists ──

  function maskPairs(text, separator, { path = '', decode = true, depth = 0 } = {}) {
    return text.split(separator).map((pair) => {
      const at = pair.indexOf('=');
      if (at === -1) return pair;
      const rawName = pair.slice(0, at);
      const rawValue = pair.slice(at + 1);
      const name = decode ? safeDecode(rawName) : rawName;
      const value = decode ? safeDecode(rawValue) : rawValue;
      const masked = maskLeaf(name, value, { path: path ? `${path}.${name}` : name, depth });
      if (masked === undefined) return pair;
      return `${rawName}=${decode ? encodeMasked(String(masked)) : masked}`;
    }).join(separator);
  }

  // Keeps masks readable ("***REDACTED***", "XXXXX####X") inside an encoded body.
  function encodeMasked(text) {
    return encodeURIComponent(text).replace(/%23/g, '#').replace(/%40/g, '@').replace(/%5B/g, '[').replace(/%5D/g, ']');
  }

  function safeDecode(text) {
    try { return decodeURIComponent(text.replace(/\+/g, ' ')); } catch { return text; }
  }

  // ── URL ──

  function maskUrl(url, path = '') {
    const text = String(url);
    const [, base, query, hash] = /^([^?#]*)(\?[^#]*)?(#[\s\S]*)?$/.exec(text) || [null, text, '', ''];
    const cleanBase = base
      .replace(/^([a-z][a-z0-9+.-]*:\/\/)[^/@\s]+@/i, `$1${REDACTED}@`)
      .split('/')
      .map((segment, index) => {
        if (index < 3 || collecting) return segment;
        const decoded = safeDecode(segment);
        const masked = maskText(decoded);
        return masked === decoded ? segment : masked;
      })
      .join('/');
    const cleanQuery = query ? `?${maskPairs(query.slice(1), '&', { path: path || 'query' })}` : '';
    const cleanHash = hash ? (collecting ? hash : maskText(hash)) : '';
    return cleanBase + cleanQuery + cleanHash;
  }

  // ── Headers ──

  function maskHeaders(headers) {
    const out = {};
    for (const [name, raw] of Object.entries(headers || {})) {
      if (raw === undefined || raw === null || raw === false) continue;
      const value = Array.isArray(raw) ? raw.map(String) : String(raw);
      out[name] = Array.isArray(value) ? value.map((item) => maskHeader(name, item)) : maskHeader(name, value);
    }
    return out;
  }

  function maskHeader(name, value) {
    const idClass = idClassOf(name);
    if (idClass) {
      rememberId(idClass, value);
      return removeSecrets(value);
    }
    const kind = sensitivityOf(name);
    if (kind === 'secret') {
      const scheme = /^(Basic|Bearer|Digest|Token)\s+\S/i.exec(value);
      if (scheme && /authori[sz]ation/i.test(name)) return `${scheme[1]} ${REDACTED}`;
      // Cookie names say which session layer answered; their values are sessions.
      if (/cookie/i.test(name)) return value.replace(/(^|;\s*)([^=;\s]+)=([^;]*)/g, (m, lead, key, val) => (
        /^(path|domain|expires|max-age|samesite)$/i.test(key) ? m : `${lead}${key}=${val ? REDACTED : ''}`));
      return REDACTED;
    }
    if (kind) return applyKind(kind, value);
    return maskText(value);
  }

  // ── Bodies ──

  function bodyText(text, contentType, path) {
    // A body cut off part-way is still JSON and still has names to mask by.
    if (looksLikeJson(text) || /^\s*[{[][\s\S]*"\s*:/.test(text) || (/json/i.test(contentType || '') && !looksLikeXml(text) && !/^\s*</.test(text))) return { format: 'json', text: maskJson(text, 0, path) };
    if (looksLikeXml(text) || (/xml/i.test(contentType || '') && text.trim().startsWith('<'))) {
      return { format: 'xml', text: maskXml(text, 0, path) };
    }
    if (/x-www-form-urlencoded/i.test(contentType || '') || looksLikePairs(text, '&')) {
      return { format: 'form', text: maskPairs(text, '&', { path }) };
    }
    if (looksLikePairs(text, '|')) return { format: 'text', text: maskPairs(text, '|', { path, decode: false }) };
    return { format: /^\s*<(!doctype html|html)/i.test(text) ? 'html' : 'text', text: collecting ? text : maskText(text) };
  }

  // Both passes take a body that has been through collapseBlobs().

  /** First pass: learn this call's ids and personal values from a body. */
  function learn(text, contentType, which = 'request') {
    if (!text) return;
    side = which;
    collecting = true;
    try { bodyText(text, contentType, ''); } finally { collecting = false; }
  }

  /** Second pass: the body as it may be stored. */
  function maskBody(text, contentType, which) {
    side = which;
    return bodyText(text, contentType, '');
  }

  return {
    learn,
    learnId: rememberId,
    learnUrl(url) {
      collecting = true;
      try { maskUrl(url); } finally { collecting = false; }
    },
    learnPersonal: remember,
    maskBody,
    maskHeaders,
    maskUrl: (url) => { side = 'request'; return maskUrl(url); },
    maskText,
    maskField: (name, value, which = 'request') => {
      side = which;
      const masked = maskLeaf(name, value, { path: name });
      return masked === undefined ? value : masked;
    },
    ids: () => ids,
    maskedFields: (which) => [...maskedFields[which]],
  };
}

export { collapseBlobs, shape };
