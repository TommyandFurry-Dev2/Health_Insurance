import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import config from '../config/env.js';
import { GALAXY_PAYMENT_RETURN_PAGE, GALAXY_PAYMENT_STATUS } from '../constants/galaxy.constants.js';
import { resolveFrontendReturnUrl } from '../helpers/payment.helper.js';
import { galaxyLog as logger, configError, galaxyError } from '../helpers/galaxy.helper.js';
import { GxCrypto } from '../helpers/galaxyCrypto.helper.js';
import * as galaxyApi from './galaxyApi.service.js';
import { galaxyClient } from './galaxyClient.service.js';
import * as collection from './galaxyCollection.service.js';
import { GALAXY_ORDER, GALAXY_POLICY, GALAXY_RESULT } from './policyAdapters.js';
import { observe } from './policyRecorder.service.js';

// ─────────────────────────────────────────────────────────────────────────────
// Galaxy Health — the payment leg after createOrder.
//
//   createOrder   → GHI's payment page. The SPA also sends `frontendReturnUrl`
//                   (its /galaxy-return page); it is stripped before the body
//                   is encrypted for GHI and kept with the order, on disk.
//   token API     → POST /galaxy-health/payment/token. GHI exchange the client
//                   id/secret we issued them for a short-lived Bearer token.
//   callback      → POST /galaxy-health/payment/callback, server to server,
//                   with that token. GHI's payment result.
//   redirect      → /galaxy-health/payment/return, the buyer's browser. The
//                   same result; the buyer is sent on to the SPA's
//                   /galaxy-return page with ?ref=<orderId>.
//   status        → GET /galaxy-health/payment/status/:orderId, what the
//                   /galaxy-return page reads.
//   collection    → once the callback marks an order paid, its proposal is sent
//                   to GHI again with the payment attached, the proposal GHI
//                   convert (galaxyCollection.service.js; see "Collection").
//   policy        → POST /galaxy-health/policy/callback, server to server, with
//                   a token from the same token API (or /policy/token, the
//                   same token in the shape GHI's "Proposal Consumer Callback"
//                   spec shows). GHI's policy number once the paid proposal is
//                   converted to a policy (by hand on UAT). See "Policy callback".
//
// GHI's createOrder spec lists the result's fields (proposalNo, payment_id,
// currency, datetime, order_id, status CHARGED | PENDING_VBV |
// AUTHENTICATION_FAILED | AUTHORIZATION_FAILED, amount, bank_ref_no) and says
// they arrive "AES Encrypted", but not the parameter names, the method or the
// key. Until GHI say, every redirect and callback is CAPTURED as received
// (data/galaxy-payments/captures, git-ignored) and opened with each scheme that
// is plausible:
//
//   1. GHI's API envelope: encryptedData + apiKey (RSA-wrapped with OUR public
//      key) + checkSum, in the body, the query or the headers — verified and
//      decrypted exactly as an API response is.
//   2. A static AES key, if GHI issue one (GX_PAYMENT_AES_KEY), with GHI's
//      AES-256-GCM packing.
//   3. GHI's redirect cipher (mail of 7 Dec 2026): AES/CBC/NoPadding with their
//      "Salt" and IV (GX_PAYMENT_REDIRECT_SALT / _IV). On UAT the redirect
//      carries only our order id, encrypted so. Replayable (fixed key and IV),
//      so like plain fields it routes the buyer but sets no status itself.
//   4. Plain fields (order_id, status…) — used to route the buyer, but a
//      status is applied only when it was decrypted (1, 2) or came on the
//      token-authenticated callback.
//
// Single process, like the key scheduler: the order records are files.
// ─────────────────────────────────────────────────────────────────────────────

const payCfg = () => config.galaxy.payment;
const dir = (...parts) => path.join(payCfg().storeDir, ...parts);

// ── Token API ───────────────────────────────────────────────────────────────

const b64url = (buf) => Buffer.from(buf).toString('base64url');
const tokenKey = () => crypto.createHash('sha256').update(`galaxy-payment-token|${payCfg().clientSecret}`).digest();
const safeEqual = (a, b) => {
  const x = Buffer.from(String(a ?? ''));
  const y = Buffer.from(String(b ?? ''));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
};

export function tokenApiConfigured() {
  return Boolean(payCfg().clientId && payCfg().clientSecret);
}

const B64_RE = /^[A-Za-z0-9+/]+={0,2}$/;

/**
 * The inverse of GHI's B64(ROT47(B64(value))) — the transform GHI's GX
 * Authentication V2 spec defines for GH-CLIENT-CONTEXT (GxCrypto.rot47), which
 * GHI apply to the token-API credentials too. Returns the plain value, or null
 * when `value` is not in that form. Never logged.
 */
function decodeGhiEncoded(value) {
  if (typeof value !== 'string' || value.length % 4 !== 0 || !B64_RE.test(value)) return null;
  const rot = Buffer.from(value, 'base64').toString('utf8');
  const inner = GxCrypto.rot47(rot);
  if (inner.length % 4 !== 0 || !B64_RE.test(inner)) return null;
  const plain = Buffer.from(inner, 'base64').toString('utf8');
  if (!plain || plain.includes('�')) return null;
  // Only the exact (canonical) encoding: base64 ignores the low bits of a padded
  // final character, so e.g. "...NGw=" and "...NGx=" decode alike; re-encoding
  // must give back exactly what was sent.
  const canonical = Buffer.from(GxCrypto.rot47(Buffer.from(plain, 'utf8').toString('base64')), 'utf8').toString('base64');
  return canonical === value ? plain : null;
}

/** `given` is the configured value, sent plain or B64(ROT47(B64())) encoded. Constant-time. */
const credentialMatches = (given, expected) => {
  const plain = safeEqual(given, expected);
  const encoded = safeEqual(decodeGhiEncoded(given), expected);
  return plain || encoded;
};

/** The id/secret pairs the token API accepts: GX_PAYMENT_CLIENT_ID/_SECRET, then the optional _2 pair. */
const credentialPairs = () => [
  [payCfg().clientId, payCfg().clientSecret],
  [payCfg().altClientId, payCfg().altClientSecret],
].filter(([id, secret]) => id && secret);

// Field names, compared without case, "_" or "-". GHI's own APIs name an e-mail
// `emailId` (createOrder); GHI's mail of 27 Nov 2026 says only "email address and
// password", so the usual spellings are all read.
const fieldName = (k) => String(k).toLowerCase().replace(/[^a-z0-9]/g, '');
const ID_FIELDS = ['clientid', 'email', 'emailid', 'emailaddress', 'username', 'userid', 'loginid'];
const SECRET_FIELDS = ['clientsecret', 'password', 'pwd', 'passwd'];

function findField(obj, names) {
  if (!obj || typeof obj !== 'object') return {};
  for (const name of names) {
    const key = Object.keys(obj).find((k) => fieldName(k) === name);
    if (key !== undefined && obj[key] !== null && obj[key] !== undefined && obj[key] !== '') return { key, value: String(obj[key]) };
  }
  return {};
}

/** The token request's body as an object: parsed JSON/form, else its raw text read as JSON or a query string. */
function tokenBody(req) {
  const b = req.body;
  if (b && typeof b === 'object' && !Buffer.isBuffer(b) && Object.keys(b).length) return b;
  const raw = Buffer.isBuffer(b) ? b : Buffer.isBuffer(req.rawBody) ? req.rawBody : null;
  const text = raw ? raw.toString('utf8') : typeof b === 'string' ? b : '';
  return (text.trim() && parseText(text.trim())) || {};
}

/**
 * The client id/secret from the token request, in any of the forms a
 * client-credentials caller sends:
 *   JSON or form {clientId, clientSecret} / {client_id, client_secret} /
 *   {email | emailId | emailAddress | userName | userId | loginId, password | pwd}
 *   (field names in any case)
 *   "Authorization: Basic base64(id:secret)", or Basic B64(ROT47(B64(id:secret)))
 * Each value may itself be plain or B64(ROT47(B64())) encoded (credentialMatches).
 * `from`, `idField` and `secretField` say where they were found, for the log of a refusal.
 */
function credentialsOf(req) {
  const auth = String(req.headers.authorization || '');
  if (/^basic\s+/i.test(auth)) {
    const token = auth.replace(/^basic\s+/i, '').trim();
    for (const decoded of [Buffer.from(token, 'base64').toString('utf8'), decodeGhiEncoded(token)]) {
      const i = typeof decoded === 'string' ? decoded.indexOf(':') : -1;
      if (i > 0) return { id: decoded.slice(0, i), secret: decoded.slice(i + 1), from: 'basic', idField: null, secretField: null };
    }
  }
  // Never from the query string: a URL with a secret in it ends up in access logs.
  const body = tokenBody(req);
  const id = findField(body, ID_FIELDS);
  const secret = findField(body, SECRET_FIELDS);
  if (id.key || secret.key) return { id: id.value, secret: secret.value, from: 'body', idField: id.key ?? null, secretField: secret.key ?? null };
  return { id: undefined, secret: undefined, from: 'none', idField: null, secretField: null };
}

/**
 * A refused token request, described without any credential value: where the
 * id/secret were found, whether each looks plain or B64(ROT47(B64())) encoded,
 * its length, and whether it matches a configured value. GHI see only "Invalid
 * client credentials."; this log says why. Its own keys avoid the words the log
 * masks (secret, password, authorization, token).
 */
function describeRefusal(req, found) {
  const describe = (value, expected) => {
    if (value === undefined || value === null || value === '') return 'missing';
    const form = decodeGhiEncoded(value) !== null ? 'encoded' : 'plain';
    const match = expected.findIndex((e) => credentialMatches(value, e));
    return `${form}, ${String(value).length} chars, ${match >= 0 ? `matches pair ${match + 1}` : 'no match'}`;
  };
  const body = req.body && typeof req.body === 'object' && !Buffer.isBuffer(req.body) ? req.body : null;
  return {
    contentType: req.headers['content-type'] || null,
    bodyFields: body ? Object.keys(body).slice(0, 20) : [],
    bodyBytes: Buffer.isBuffer(req.rawBody) ? req.rawBody.length : null,
    queryFields: Object.keys(req.query || {}).slice(0, 20),
    authScheme: req.headers.authorization ? String(req.headers.authorization).split(' ')[0] : null,
    credentialsFrom: found.from,
    idField: found.idField,
    pwField: found.secretField,
    id: describe(found.id, credentialPairs().map(([id]) => id)),
    pw: describe(found.secret, credentialPairs().map(([, secret]) => secret)),
  };
}

/** POST /payment/token → { access_token, token_type, expires_in }. Throws 401/503. */
export function issueToken(req, now = Date.now()) {
  if (!tokenApiConfigured()) throw configError('The Galaxy payment token API is off: GX_PAYMENT_CLIENT_ID / GX_PAYMENT_CLIENT_SECRET are not set.');
  const found = credentialsOf(req);
  if (!credentialPairs().some(([id, secret]) => credentialMatches(found.id, id) && credentialMatches(found.secret, secret))) {
    logger.warn('payment token refused: invalid client credentials', describeRefusal(req, found));
    throw galaxyError('Invalid client credentials.', { status: 401, code: 'UNAUTHORIZED', provider: null });
  }
  const ttl = payCfg().tokenTtlSeconds;
  const iat = Math.floor(now / 1000);
  const body = b64url(JSON.stringify({ sub: payCfg().clientId, iat, exp: iat + ttl, jti: crypto.randomUUID() }));
  const sig = b64url(crypto.createHmac('sha256', tokenKey()).update(body).digest());
  return { access_token: `${body}.${sig}`, token_type: 'Bearer', expires_in: ttl };
}

/** True when the request carries a Bearer token this service issued and that has not expired. */
export function hasValidToken(req, now = Date.now()) {
  if (!tokenApiConfigured()) return false;
  const m = /^bearer\s+([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]+)$/i.exec(String(req.headers.authorization || '').trim());
  if (!m) return false;
  const expected = b64url(crypto.createHmac('sha256', tokenKey()).update(m[1]).digest());
  if (!safeEqual(m[2], expected)) return false;
  try {
    const claims = JSON.parse(Buffer.from(m[1], 'base64url').toString('utf8'));
    return claims.sub === payCfg().clientId && Number(claims.exp) * 1000 > now;
  } catch {
    return false;
  }
}

// ── Order records ───────────────────────────────────────────────────────────

// GHI's order ids are letters and digits (e.g. 2522260000000000ABCDE); our own test
// orders add "-" and "_". Anything else is not an order reference.
const ORDER_ID_RE = /^[A-Za-z0-9_-]{1,80}$/;

/** True when `orderId` has the shape of an order reference (it may still name no order). */
export function isValidOrderId(orderId) {
  return typeof orderId === 'string' && ORDER_ID_RE.test(orderId);
}

const safeName = (id) => (ORDER_ID_RE.test(String(id)) ? String(id) : crypto.createHash('sha256').update(String(id)).digest('hex'));

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
  fs.renameSync(tmp, file);
}

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

export function getOrder(orderId) {
  if (!orderId) return null;
  return readJson(dir('orders', `${safeName(orderId)}.json`));
}

function saveOrder(order) {
  writeJson(dir('orders', `${safeName(order.orderId)}.json`), order);
  return order;
}

/**
 * The order a result names: by its order id. Only a result that carries no
 * order id is matched by proposal number (the newest order for it). An order id
 * this server never created matches nothing, even beside a known proposal
 * number: GHI's result for another order (an older one, or one created by
 * another backend) must not change this one.
 */
function findOrder({ orderId, proposalNo }) {
  if (orderId) return getOrder(orderId);
  if (!proposalNo) return null;
  return ordersForProposal(proposalNo)[0] || null;
}

/**
 * Every order this server holds for a proposal number, newest first: the
 * proposal it was created for, or the proposal its payment was attached to
 * (order.collection.proposalNumber, the one GHI convert).
 */
function ordersForProposal(proposalNo) {
  let files = [];
  try { files = fs.readdirSync(dir('orders')).filter((f) => f.endsWith('.json')); } catch { return []; }
  return files.map((f) => readJson(dir('orders', f))).filter((o) => o && isForProposal(o, proposalNo))
    .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
}

/** True when the order was created for `proposalNo`, or its payment was attached to it. */
const isForProposal = (order, proposalNo) => Boolean(proposalNo)
  && (order.proposalNumber === proposalNo || order.collection?.proposalNumber === proposalNo);

/**
 * createOrder with the SPA's return page kept beside it. The page is checked
 * against the allowed origins and a /galaxy-return path; one that fails is
 * dropped with a warning — the payment still goes ahead.
 */
export async function createOrder(input = {}) {
  const { frontendReturnUrl, ...order } = input || {};
  const target = resolveFrontendReturnUrl(frontendReturnUrl, payCfg().frontendReturnOrigins, GALAXY_PAYMENT_RETURN_PAGE);
  if (target.reason) logger.warn(`createOrder: frontendReturnUrl ignored (${target.reason})`);

  const result = await galaxyApi.issuePolicy(order);
  const orderId = result?.data?.orderId;
  if (orderId) {
    void observe({ apiName: GALAXY_ORDER, requestPayload: order, responsePayload: result.data });
    try {
      saveOrder({
        orderId,
        proposalNumber: order.referenceNo || null,
        refId: order.refId || null,
        amountPaise: order.txnAmount || null,
        frontendReturnUrl: target.url,
        expireDateTime: result.data.expireDateTime || null,
        createdAt: new Date().toISOString(),
        status: GALAXY_PAYMENT_STATUS.CREATED,
        payment: null,
        events: [],
      });
    } catch (error) {
      // The buyer can still pay; the return page then says it cannot confirm.
      logger.error(`createOrder: order ${orderId} not recorded: ${error.message}`);
    }
  }
  return result;
}

// ── The body, as received ───────────────────────────────────────────────────
//
// The payment routes read the body RAW, whatever its type (express.raw in
// routes/index.js, mounted before the JSON/form parsers, which then skip it).
// So a malformed or unexpected body still reaches this code byte for byte and
// is captured before anything decides what it means. Decoding follows the
// declared Content-Type only:
//
//   application/json (+json)            → parsed; invalid JSON → 'malformed-json'
//   application/x-www-form-urlencoded   → parsed
//   text/*                              → kept as text
//   anything else, or no Content-Type   → 'unsupported-content-type' (kept raw, not interpreted)
//   no bytes                            → 'empty'

/**
 * @returns {{ raw: Buffer|null, type: string, body: object, text: string,
 *             problem: null|'empty'|'malformed-json'|'unsupported-content-type' }}
 */
export function readBody(req) {
  const type = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
  const raw = Buffer.isBuffer(req.body) ? req.body : null;
  if (!raw || raw.length === 0) return { raw, type, body: {}, text: '', problem: 'empty' };
  const text = raw.toString('utf8');
  if (type === 'application/json' || type.endsWith('+json')) {
    try {
      const value = JSON.parse(text);
      return { raw, type, body: value && typeof value === 'object' ? value : {}, text: typeof value === 'string' ? value.trim() : '', problem: null };
    } catch {
      return { raw, type, body: {}, text: '', problem: 'malformed-json' };
    }
  }
  if (type === 'application/x-www-form-urlencoded') {
    return { raw, type, body: Object.fromEntries(new URLSearchParams(text)), text: '', problem: null };
  }
  if (type.startsWith('text/')) return { raw, type, body: {}, text: text.trim(), problem: null };
  return { raw, type, body: {}, text: '', problem: 'unsupported-content-type' };
}

// ── Captures ────────────────────────────────────────────────────────────────

const MAX_CAPTURES = 500;

/**
 * Writes what arrived, exactly — the whole body (the parser's limit,
 * GX_JSON_BODY_LIMIT, bounds it), and base64 too when it is not valid UTF-8 —
 * minus credential VALUES. Returns the file name, or null when it could not be
 * written (never throws): the callback then refuses to acknowledge.
 */
function capture(via, req, info) {
  try {
    const at = new Date().toISOString();
    const raw = info.raw ? info.raw.toString('utf8') : null;
    const h = req.headers;
    const record = {
      at, via, method: req.method, path: req.originalUrl.split('?')[0], query: req.query,
      headers: {
        'content-type': h['content-type'] || null,
        'user-agent': h['user-agent'] || null,
        'x-forwarded-for': h['x-forwarded-for'] || null,
        referer: h.referer || null,
        authorization: h.authorization ? `${String(h.authorization).split(' ')[0]} (${String(h.authorization).length} chars)` : null,
        apiKey: h.apikey ? `present (${String(h.apikey).length} chars)` : null,
        checkSum: h.checksum ? `present (${String(h.checksum).length} chars)` : null,
      },
      bodyBytes: info.raw ? info.raw.length : 0,
      bodyProblem: info.problem,
      rawBody: raw,
      ...(raw !== null && raw.includes('�') ? { rawBodyBase64: info.raw.toString('base64') } : {}),
    };
    const file = dir('captures', `${at.replace(/[:.]/g, '-')}-${via}-${crypto.randomBytes(3).toString('hex')}.json`);
    writeJson(file, record);
    const all = fs.readdirSync(dir('captures')).sort();
    for (const old of all.slice(0, Math.max(0, all.length - MAX_CAPTURES))) fs.rmSync(dir('captures', old), { force: true });
    return path.basename(file);
  } catch (error) {
    logger.error(`payment ${via}: capture failed: ${error.message}`);
    return null;
  }
}

// ── Opening a result ────────────────────────────────────────────────────────

const ALIASES = {
  encryptedData: ['encrypteddata', 'encdata', 'encresp', 'encryptedresponse', 'response', 'data', 'payload'],
  apiKey: ['apikey', 'api_key'],
  checkSum: ['checksum', 'check_sum'],
};

function pick(obj, names) {
  if (!obj || typeof obj !== 'object') return undefined;
  const key = Object.keys(obj).find((k) => names.includes(k.toLowerCase()));
  const v = key === undefined ? undefined : obj[key];
  return typeof v === 'string' && v.trim() ? v.trim() : undefined;
}

/**
 * The result's fields, normalised, from an object or an array holding one.
 * Values are trimmed; names are compared without case or punctuation, each
 * field's names in the order listed. Two vocabularies are read:
 *
 *   GHI's createOrder spec (the redirect): proposalNo, payment_id, currency,
 *     datetime, order_id, status, amount (rupees), bank_ref_no
 *   GHI's server-to-server callback, as GHI send it (seen on every UAT payment
 *     7-9 Dec 2026; not in their spec): functionCode, channelId, orderId,
 *     amount (paise, a number), currency, status, paymentDate, paymentType,
 *     pgName, refNo (the proposal number), bankReferenceNo
 */
function fieldsOf(value) {
  const o = Array.isArray(value) ? value[0] : value;
  if (!o || typeof o !== 'object') return null;
  const keys = Object.keys(o);
  const get = (...names) => {
    for (const name of names) {
      const key = keys.find((k) => k.toLowerCase().replace(/[^a-z]/g, '') === name);
      if (key === undefined || o[key] === null || o[key] === undefined) continue;
      const v = String(o[key]).trim();
      if (v) return v;
    }
    return null;
  };
  const fields = {
    proposalNo: get('proposalno', 'referenceno', 'refno'),
    paymentId: get('paymentid'),
    currency: get('currency'),
    datetime: get('datetime', 'paymentdate'),
    orderId: get('orderid'),
    status: get('status'),
    amount: get('amount'),
    bankRefNo: get('bankrefno', 'bankreferenceno'),
    paymentType: get('paymenttype'),
    pgName: get('pgname'),
    functionCode: get('functioncode'),
    channelId: get('channelid'),
  };
  return fields.orderId || fields.status || fields.proposalNo ? fields : null;
}

function parseText(text) {
  try { return JSON.parse(text); } catch { /* not JSON */ }
  if (/^[^=&\s]+=[^&]*(&[^=&\s]+=[^&]*)*$/.test(text)) return Object.fromEntries(new URLSearchParams(text));
  return null;
}

/**
 * Tries every plausible scheme on what arrived. Returns
 * { fields, verified, scheme } — fields null when nothing could be read.
 */
export function openResult(req, info = readBody(req)) {
  const { body, text: textBody } = info;
  const envelope = body.requestData || (Array.isArray(body.results) ? body.results[0] : null) || {};
  const enc = pick(body, ALIASES.encryptedData) || pick(envelope, ALIASES.encryptedData) || pick(req.query, ALIASES.encryptedData)
    || (textBody && !textBody.startsWith('{') ? textBody : undefined);
  const apiKey = pick(body, ALIASES.apiKey) || pick(req.query, ALIASES.apiKey) || pick(req.headers, ALIASES.apiKey);
  const checkSum = pick(body, ALIASES.checkSum) || pick(req.query, ALIASES.checkSum) || pick(req.headers, ALIASES.checkSum);
  const gx = new GxCrypto();

  // 1. GHI's API envelope, verified with our private keys and the checkSum.
  if (enc && apiKey && checkSum) {
    try {
      const data = galaxyClient()._openResult('paymentResult', { requestUID: null }, { encryptedData: enc }, { headers: { apiKey, checkSum } });
      const fields = fieldsOf(data.raw !== undefined ? parseText(data.raw) : data);
      if (fields) return { fields, verified: true, scheme: 'gx-envelope' };
    } catch (error) {
      logger.warn(`payment result: GHI envelope did not open (${error.message})`);
    }
  }

  // 2. A static AES key GHI issued, with GHI's GCM packing.
  if (enc && payCfg().aesKey) {
    try {
      const fields = fieldsOf(parseText(gx.aesDecrypt(enc, payCfg().aesKey)));
      if (fields) return { fields, verified: true, scheme: 'static-aes' };
    } catch (error) {
      logger.warn(`payment result: GX_PAYMENT_AES_KEY did not open it (${error.message})`);
    }
  }

  // 3. GHI's redirect cipher (GX_PAYMENT_REDIRECT_SALT / _IV). Not "verified": the
  //    key and IV are fixed, so a value always encrypts alike and one captured from
  //    an earlier payment can be replayed (a CHARGED beside another order's id). It
  //    routes the buyer to their order; a status still needs the token-authenticated
  //    callback, where receiveCallback trusts what it reads.
  const decrypted = openRedirectFields([req.query, body], textBody);
  if (decrypted) return { fields: decrypted, verified: false, scheme: 'redirect-aes' };

  // 4. Plain fields.
  const plain = fieldsOf(Object.keys(body).length ? body : null) || fieldsOf(req.query) || (textBody ? fieldsOf(parseText(textBody)) : null);
  if (plain) return { fields: plain, verified: false, scheme: 'plain' };

  return { fields: null, verified: false, scheme: enc ? 'undecoded' : 'empty' };
}

/**
 * One value in GHI's redirect cipher (GHI mail, 7 Dec 2026): AES/CBC/NoPadding
 * with GHI's "Salt" as the AES key and GHI's IV, base64 or base64url; GHI pad the
 * plain text with NUL bytes (PKCS#7 padding is taken off too). Seen on UAT: the
 * redirect's order id, 32 bytes. Returns the plain text, or null when the value
 * is not such a cipher text (a wrong key gives bytes, not text) or the settings
 * are missing.
 */
function openRedirectValue(value) {
  const { redirectSalt, redirectIv } = payCfg();
  if (!redirectSalt || !redirectIv || typeof value !== 'string') return null;
  const v = value.trim();
  if (!/^[A-Za-z0-9+/_-]{16,}={0,2}$/.test(v)) return null;
  const data = Buffer.from(v, 'base64'); // Node's base64 also reads the base64url alphabet
  const key = Buffer.from(redirectSalt, 'utf8');
  const iv = Buffer.from(redirectIv, 'utf8');
  if (!data.length || data.length % 16 !== 0 || ![16, 24, 32].includes(key.length) || iv.length !== 16) return null;
  try {
    const decipher = crypto.createDecipheriv(`aes-${key.length * 8}-cbc`, key, iv);
    decipher.setAutoPadding(false);
    let out = Buffer.concat([decipher.update(data), decipher.final()]);
    const pad = out[out.length - 1];
    if (pad >= 1 && pad <= 16 && out.subarray(out.length - pad).every((b) => b === pad)) out = out.subarray(0, out.length - pad);
    const text = out.toString('latin1').replace(/[\0\s]+$/, '');
    return text && /^[\x20-\x7e]+$/.test(text) ? text : null;
  } catch {
    return null;
  }
}

/**
 * The result's fields when at least one parameter (query, body, or a text body)
 * opens with the redirect cipher: each opened value replaces its cipher text, and
 * one that opens to JSON or a query string adds its fields. Null otherwise.
 */
function openRedirectFields(sources, textBody) {
  const merged = {};
  let opened = false;
  const take = (key, plain) => {
    opened = true;
    const inner = parseText(plain);
    if (inner && typeof inner === 'object') Object.assign(merged, Array.isArray(inner) ? inner[0] : inner);
    else if (key !== null) merged[key] = plain;
  };
  for (const source of sources) {
    if (!source || typeof source !== 'object' || Array.isArray(source)) continue;
    for (const [key, value] of Object.entries(source)) {
      const plain = openRedirectValue(value);
      if (plain !== null) take(key, plain);
      else if (!(key in merged)) merged[key] = value;
    }
  }
  if (!opened && textBody) {
    const plain = openRedirectValue(textBody);
    if (plain !== null) take(null, plain);
  }
  return opened ? fieldsOf(merged) : null;
}

// GHI's four result statuses (CREATED is ours, never GHI's).
const KNOWN_STATUSES = new Set(Object.values(GALAXY_PAYMENT_STATUS).filter((s) => s !== GALAXY_PAYMENT_STATUS.CREATED));

// GHI's own server-to-server callback (see fieldsOf) carries functionCode
// "Collection". Its status vocabulary is not the spec's: every UAT payment of
// 7-9 Dec 2026 sent "SUCCESS", and for each of them GHI's own encrypted redirect
// said CHARGED for the same payment. SUCCESS is the only value of this format
// seen; GHI have not listed the others (failed, pending), so no other value of
// it is applied — it is recorded, never guessed.
const COLLECTION_FUNCTION = 'COLLECTION';
const COLLECTION_STATUS = Object.freeze({ SUCCESS: GALAXY_PAYMENT_STATUS.CHARGED });
// The routes a Collection SUCCESS may come in on: the token-authenticated
// callback, or a replay of one stored from it (replayStoredCallback).
const COLLECTION_VIA = new Set(['callback', 'replay']);

const isCollection = (fields) => String(fields.functionCode || '').toUpperCase() === COLLECTION_FUNCTION;

/**
 * A Collection SUCCESS marks an order paid only when it names exactly that order
 * and the money it was created for. Null when it does; otherwise why not.
 *
 *   orderId  our createOrder order id                (the order was found by it)
 *   refNo    the order's proposal number             (createOrder's referenceNo)
 *   amount   the order's amount in paise, digits only (createOrder's txnAmount;
 *            GHI sent 336900 for a Rs 3,369 order)
 *   currency INR
 */
function collectionMismatch(order, fields) {
  if (!fields.orderId) return 'order id missing';
  if (fields.orderId !== order.orderId) return 'order id mismatch';
  if (!fields.proposalNo) return 'proposal number missing';
  if (!order.proposalNumber) return 'proposal number not recorded on the order';
  if (fields.proposalNo !== order.proposalNumber) return 'proposal number mismatch';
  if (!fields.amount) return 'amount missing';
  const expected = Number(order.amountPaise);
  if (!Number.isSafeInteger(expected) || expected <= 0) return 'amount not recorded on the order';
  if (!/^\d+$/.test(fields.amount) || Number(fields.amount) !== expected) return 'amount mismatch';
  if (!fields.currency) return 'currency missing';
  if (fields.currency.toUpperCase() !== 'INR') return 'currency mismatch';
  return null;
}

/**
 * What a result does to its order. Reads only. Returns
 *   { status, setsStatus, note }
 *   status      GHI's status as sent, upper-cased (null when none)
 *   setsStatus  the order status it sets, or null
 *   note        why it sets nothing, or null. Kept on the order's event:
 *
 *   unverified        a redirect not decrypted with a verifiable scheme: it routes
 *                     the buyer only (a browser can be made to send anything)
 *   no status         nothing to apply
 *   unknown status    not one of the spec's four (CHARGED, PENDING_VBV,
 *                     AUTHENTICATION_FAILED, AUTHORIZATION_FAILED), nor a
 *                     Collection SUCCESS; never guessed
 *   not a callback    a Collection SUCCESS that did not come on the callback
 *   (collectionMismatch's notes)  a Collection SUCCESS for another order or amount
 *   duplicate         the status the order already has: the first result's
 *                     payment details are kept (a repeated callback)
 *   already CHARGED   a later result never overwrites a payment
 */
function decide(order, fields, { via, trusted }) {
  const status = String(fields.status || '').toUpperCase() || null;
  const skip = (note) => ({ status, setsStatus: null, note });
  if (!trusted) return skip('unverified');
  if (!status) return skip('no status');
  let setsStatus;
  if (isCollection(fields)) {
    setsStatus = COLLECTION_STATUS[status];
    if (!setsStatus) return skip('unknown status');
    if (!COLLECTION_VIA.has(via)) return skip('not a callback');
    const mismatch = collectionMismatch(order, fields);
    if (mismatch) return skip(mismatch);
  } else {
    if (!KNOWN_STATUSES.has(status)) return skip('unknown status');
    setsStatus = status;
  }
  if (order.status === setsStatus) return skip('duplicate');
  if (order.status === GALAXY_PAYMENT_STATUS.CHARGED) return skip('already CHARGED');
  return { status, setsStatus, note: null };
}

/**
 * The order after one result: its event appended, and status/payment when it
 * applies. `receivedAt`: when GHI's result really arrived, for a replay (the
 * payment then also says when it was applied); otherwise it is now.
 */
function withResult(order, opened, decision, { via, trusted, captureFile, receivedAt = null }) {
  const { fields } = opened;
  const applied = Boolean(decision.setsStatus);
  const event = {
    at: new Date().toISOString(), via, scheme: opened.scheme, trusted, status: decision.status,
    applied, ...(decision.note ? { note: decision.note } : {}),
    ...(applied && decision.setsStatus !== decision.status ? { appliedAs: decision.setsStatus } : {}),
    captureFile,
  };
  const updated = { ...order, events: [...(order.events || []), event].slice(-50) };
  if (applied) {
    updated.status = decision.setsStatus;
    updated.payment = {
      ghiStatus: decision.status,
      paymentId: fields.paymentId, bankRefNo: fields.bankRefNo, amount: fields.amount,
      ...(isCollection(fields) ? { amountUnit: 'paise' } : {}),
      currency: fields.currency, datetime: fields.datetime,
      ...(isCollection(fields) ? { paymentType: fields.paymentType, pgName: fields.pgName, functionCode: fields.functionCode, channelId: fields.channelId } : {}),
      via, scheme: opened.scheme, receivedAt: receivedAt || event.at,
      ...(receivedAt ? { appliedAt: event.at } : {}),
    };
  }
  return updated;
}

/** The log lines a result's decision deserves (none for a plain success). */
function logDecision(order, fields, decision, { via, captureFile }) {
  const { note } = decision;
  if (note === 'already CHARGED') {
    logger.warn('payment result ignored: the order is already CHARGED', { orderId: order.orderId, status: decision.status, via, captureFile });
  } else if (note === 'duplicate' && decision.status === GALAXY_PAYMENT_STATUS.CHARGED
    && fields.paymentId && order.payment?.paymentId && fields.paymentId !== order.payment.paymentId) {
    logger.warn('payment result ignored: a second CHARGED with a different payment id (check with GHI)', { orderId: order.orderId, via, captureFile });
  } else if (note && isCollection(fields) && decision.status === 'SUCCESS' && note !== 'duplicate') {
    // A payment GHI report as taken that we did not mark paid: someone must look.
    logger.warn(`payment SUCCESS not applied: ${note}`, {
      orderId: order.orderId, via, captureFile,
      ...(note === 'amount mismatch' ? { expectedPaise: Number(order.amountPaise) || null, receivedAmount: fields.amount } : {}),
    });
  }
}

/**
 * Applies an opened result to its order. `trusted`: decrypted, or plain on
 * the token-authenticated callback. A redirect's plain fields only route the
 * buyer. A CHARGED status is never overwritten by a later result, and a
 * repeated result changes nothing but the event list.
 */
function apply(opened, { via, trusted, captureFile }) {
  const { fields } = opened;
  const order = fields ? findOrder({ orderId: fields.orderId, proposalNo: fields.proposalNo }) : null;
  if (!order) return null;
  const decision = decide(order, fields, { via, trusted });
  const updated = withResult(order, opened, decision, { via, trusted, captureFile });
  if (decision.setsStatus) void observe({ apiName: GALAXY_RESULT, responsePayload: { orderId: order.orderId, status: decision.setsStatus } });
  logDecision(order, fields, decision, { via, captureFile });
  const saved = saveOrder(updated);
  // Paid: attach the payment to the proposal, after the callback is answered.
  if (paidByCollection(decision, fields)) void attachCollection(saved.orderId, { trigger: 'callback', defer: true });
  return saved;
}

/** True when this result just marked its order paid by GHI's Collection callback. */
const paidByCollection = (decision, fields) => decision.setsStatus === GALAXY_PAYMENT_STATUS.CHARGED && isCollection(fields);

/**
 * The Collection callback's reply, as GHI expect it (Ragul D, GHI, 16 Dec 2026,
 * "as per the specification"; GHI's API kit has no Collection callback spec).
 * Refusals use the same two keys: see the controller's respondToCollection.
 */
export const COLLECTION_CALLBACK_REPLY = Object.freeze({ responseCode: '200', responseMessage: 'Success' });

// A refused callback, after it was captured: the sender is told, never a 200.
const refused = (status, code, message, captureFile) => galaxyError(message, {
  status, code, provider: null, details: { stored: Boolean(captureFile), reference: captureFile },
});

/**
 * The callback. In this order:
 *   1. capture the request as received   — not stored → 500, never acknowledged
 *   2. Bearer token                      — missing/invalid → 401
 *   3. the body                          — empty → 400, malformed JSON → 400,
 *                                          a type this service does not read → 415
 *   4. open and apply it                 → 200 COLLECTION_CALLBACK_REPLY
 *
 * 200 means: authenticated, stored, and the body was readable. Whether its
 * status could be applied to an order is on the order's event and in the log;
 * an unmatched result is logged and kept for reconciliation.
 */
export function receiveCallback(req) {
  const info = readBody(req);
  const captureFile = capture('callback', req, info);
  if (!captureFile) {
    throw refused(500, 'NOT_STORED', 'The callback could not be stored; nothing was processed. Please send it again.', null);
  }
  if (!hasValidToken(req)) {
    logger.warn('payment callback refused: no valid Bearer token from /galaxy-health/payment/token', { captureFile });
    throw refused(401, 'UNAUTHORIZED', 'A valid Bearer token from the token API is required.', captureFile);
  }
  const hasQuery = Object.keys(req.query || {}).length > 0;
  // Each refusal is logged with its capture, so a callback GHI say they sent can be found.
  const refuse = (status, code, message) => {
    logger.warn(`payment callback refused: ${code}`, { contentType: info.type || null, bodyBytes: info.raw ? info.raw.length : 0, captureFile });
    return refused(status, code, message, captureFile);
  };
  if (info.problem === 'empty' && !hasQuery) {
    throw refuse(400, 'EMPTY_PAYLOAD', 'The callback has no body and no query parameters.');
  }
  if (info.problem === 'malformed-json') {
    throw refuse(400, 'MALFORMED_JSON', 'The body is declared as JSON but is not valid JSON.');
  }
  if (info.problem === 'unsupported-content-type') {
    throw refuse(415, 'UNSUPPORTED_CONTENT_TYPE',
      `Content-Type "${info.type || '(none)'}" is not read here. Send application/json, application/x-www-form-urlencoded or text/plain.`);
  }
  const opened = openResult(req, info);
  const trusted = opened.verified || opened.fields !== null;
  const order = apply(opened, { via: 'callback', trusted, captureFile });
  const event = order?.events?.[order.events.length - 1] || null;
  const log = order ? logger.info : logger.warn;
  let message = 'payment callback received';
  if (!opened.fields) message = 'payment callback received but unreadable: no order id, status or proposal number found (kept for reconciliation)';
  else if (!order) message = 'payment callback received but not matched to an order (kept for reconciliation)';
  log(message, {
    scheme: opened.scheme, orderId: opened.fields?.orderId || null, status: opened.fields?.status || null,
    matchedOrder: Boolean(order), applied: Boolean(event?.applied), appliedAs: event?.appliedAs || null, note: event?.note || null,
    // Names only, never values: what to map once GHI's format is known.
    ...(opened.fields ? {} : { fieldNames: Object.keys(info.body || {}).slice(0, 20) }),
    captureFile,
  });
  // Exactly GHI's reply, nothing added: their client may map it strictly.
  // Whether the result was applied is on the order's event and in the log line above.
  return { ...COLLECTION_CALLBACK_REPLY };
}

/**
 * GX_PAYMENT_FRONTEND_RETURN_URL, when it names an allowed /galaxy-return
 * page; null otherwise (the buyer then gets the neutral page from the controller).
 */
export function fallbackReturnPage() {
  const page = resolveFrontendReturnUrl(payCfg().frontendReturnUrl, payCfg().frontendReturnOrigins, GALAXY_PAYMENT_RETURN_PAGE);
  if (page.reason) logger.warn(`GX_PAYMENT_FRONTEND_RETURN_URL ignored (${page.reason})`);
  return page.url;
}

/**
 * The browser redirect: capture, open, apply, and where to send the buyer.
 * Never refuses: a body this service cannot read still sends the buyer on.
 * Its status is applied only when decrypted (a browser can be made to send
 * anything).
 */
export function receiveRedirect(req) {
  const info = readBody(req);
  const captureFile = capture('return', req, info);
  const opened = openResult(req, info);
  const order = apply(opened, { via: 'redirect', trusted: opened.verified, captureFile });
  logger.info('payment return received', {
    scheme: opened.scheme, orderId: opened.fields?.orderId || null, status: opened.fields?.status || null,
    matchedOrder: Boolean(order), bodyProblem: info.problem === 'empty' ? null : info.problem, captureFile,
  });
  const page = order?.frontendReturnUrl || fallbackReturnPage();
  if (!page) return null;
  const ref = order?.orderId || opened.fields?.orderId;
  return ref ? `${page}?ref=${encodeURIComponent(ref)}` : page;
}

/**
 * A payment route's body that never reached the handler (too large, aborted):
 * logged with what is known — the body itself is gone, which is why the
 * callback answers with an error the sender can act on.
 */
export function noteUnreadBody(via, req, error) {
  const route = via === 'policy callback' ? via : `payment ${via}`;
  logger.error(`${route}: body not read (${error.type || error.message}); not stored`, {
    contentType: req.headers['content-type'] || null, contentLength: req.headers['content-length'] || null,
  });
}

// ── Policy callback (GHI's "Proposal Consumer Callback") ────────────────────
//
// GHI's spec (Proposal Consumer Callback, DRAFT, received 14 Dec 2026): once a
// proposal is converted to a policy (by hand on UAT, GHI's mail of 12 Dec
// 2026), GHI POST, as JSON,
//
//   referenceNo  M  the reference number passed to createOrder: our proposal number
//   policyNo     M  GHI's policy number
//   orderId      O  createOrder's order id
//   refId        O  saveFullProposal's refId
//
// with "Authorization: Bearer <token>" from a token API of ours, and expect
// { statusCode: "200", statusDescription: "OK" }. The token is the payment
// token (same credentials, same tokens): /policy/token answers it in the shape
// the spec shows, /payment/token in the shape GHI's payment callback already
// reads. A token from either is accepted by both callbacks.
//
// The policy is recorded on our order for that proposal, never guessed:
//   * with orderId: that order, which must be for referenceNo
//   * without: the proposal's CHARGED order (the newest), else its newest order
//   * refId, when both sides have one, must be the order's
// "For referenceNo" and "the order's refId" mean the proposal the order was
// created for, or the one its payment was attached to (order.collection): GHI
// convert the second, and their spec says referenceNo is createOrder's, the first.
// Once recorded it is kept: the same number again is a duplicate (200); another
// number for an order that has one is refused (409) for a person to check with
// GHI. Every request is captured before anything is decided, like the payment
// callback, so a refused or unmatched one is still on disk.

/** POST /policy/token: the payment token, in the spec's response shape. Throws 401/503 like issueToken. */
export function issuePolicyToken(req, now = Date.now()) {
  const { access_token: accessToken, expires_in: expiresIn, token_type: tokenType } = issueToken(req, now);
  return { statusCode: '200', statusDescription: 'OK', access_token: accessToken, expires_in: expiresIn, token_type: tokenType };
}

// GHI's sample: referenceNo Q11250000045398, policyNo P11250000002482; STRING[50]
// in the spec. "/" is allowed: other insurers' policy numbers carry it.
const POLICY_REF_RE = /^[A-Za-z0-9][A-Za-z0-9/._-]{0,49}$/;
const REF_ID_RE = /^[A-Za-z0-9_-]{1,50}$/;

/**
 * The policy callback's fields, names compared without case or punctuation.
 * GHI's payment callback named the proposal number otherwise than its spec did
 * (refNo), so the usual spellings are read for it here too.
 */
function policyFieldsOf(value) {
  const o = Array.isArray(value) ? value[0] : value;
  if (!o || typeof o !== 'object') return null;
  const keys = Object.keys(o);
  const get = (...names) => {
    for (const name of names) {
      const key = keys.find((k) => k.toLowerCase().replace(/[^a-z]/g, '') === name);
      if (key === undefined || o[key] === null || o[key] === undefined || typeof o[key] === 'object') continue;
      const v = String(o[key]).trim();
      if (v) return v;
    }
    return null;
  };
  return {
    referenceNo: get('referenceno', 'refno', 'proposalno', 'proposalnumber'),
    policyNo: get('policyno', 'policynumber'),
    orderId: get('orderid'),
    refId: get('refid'),
  };
}

/** Why the fields cannot be recorded as they are, or null. */
function policyFieldsProblem(f) {
  const missing = [!f.referenceNo && 'referenceNo', !f.policyNo && 'policyNo'].filter(Boolean);
  if (missing.length) return `${missing.join(' and ')} missing`;
  if (!POLICY_REF_RE.test(f.referenceNo)) return 'referenceNo is not a reference number';
  if (!POLICY_REF_RE.test(f.policyNo)) return 'policyNo is not a policy number';
  if (f.orderId && !isValidOrderId(f.orderId)) return 'orderId is not an order reference';
  if (f.refId && !REF_ID_RE.test(f.refId)) return 'refId is not a refId';
  return null;
}

/**
 * The order a policy callback is for, and why it may not be recorded there:
 * { order, refusal } — refusal null, or { status, code, note }.
 */
function orderForPolicy(f) {
  let order;
  if (f.orderId) {
    order = getOrder(f.orderId);
    if (!order) return { order: null, refusal: { status: 404, code: 'NOT_FOUND', note: 'no order with this orderId on this server' } };
    if (!isForProposal(order, f.referenceNo)) return { order, refusal: { status: 409, code: 'CONFLICT', note: 'orderId is for another referenceNo' } };
  } else {
    const all = ordersForProposal(f.referenceNo);
    order = all.find((o) => o.status === GALAXY_PAYMENT_STATUS.CHARGED) || all[0] || null;
    if (!order) return { order: null, refusal: { status: 404, code: 'NOT_FOUND', note: 'no order for this referenceNo on this server' } };
  }
  if (f.refId && order.refId && f.refId !== order.refId && f.refId !== order.collection?.refId) {
    return { order, refusal: { status: 409, code: 'CONFLICT', note: 'refId is not this order\'s' } };
  }
  const recorded = order.policy?.policyNumber;
  if (recorded && recorded !== f.policyNo) {
    return { order, refusal: { status: 409, code: 'CONFLICT', note: 'another policy number is already recorded for this order' } };
  }
  return { order, refusal: null };
}

/** The order with one policy callback's event, and its policy when `applied`. */
function withPolicy(order, fields, { applied, note, captureFile }) {
  const at = new Date().toISOString();
  const event = {
    at, via: 'policy-callback', scheme: 'plain', trusted: true, policyNo: fields.policyNo,
    applied, ...(note ? { note } : {}), captureFile,
  };
  const updated = { ...order, events: [...(order.events || []), event].slice(-50) };
  if (applied) {
    // GHI's callback carries no policy dates.
    updated.policy = { policyNumber: fields.policyNo, startDate: null, endDate: null, via: 'callback', receivedAt: at, captureFile };
  }
  return updated;
}

const sentence = (note) => `${note.charAt(0).toUpperCase()}${note.slice(1)}.`;

/**
 * The policy callback. In this order:
 *   1. capture the request as received  — not stored → 500, never acknowledged
 *   2. Bearer token                     — missing/invalid → 401
 *   3. the body                         — empty or malformed JSON → 400, a type
 *                                         this service does not read → 415
 *   4. referenceNo and policyNo         — missing or malformed → 400
 *   5. the order                        — none on this server → 404; one that
 *                                         contradicts it → 409 (orderForPolicy)
 *   6. record the policy, tell My Policies → 200 { statusCode: '200', statusDescription: 'OK' }
 *
 * A refusal is thrown with its status and code; the controller answers it in
 * GHI's shape. A policy on an order not (yet) marked paid is still recorded —
 * GHI issued it — and logged as a warning: the payment needs checking with GHI.
 */
export function receivePolicyCallback(req) {
  const info = readBody(req);
  const captureFile = capture('policy', req, info);
  if (!captureFile) {
    throw refused(500, 'NOT_STORED', 'The policy callback could not be stored; nothing was processed. Please send it again.', null);
  }
  if (!hasValidToken(req)) {
    logger.warn('policy callback refused: no valid Bearer token from the token API', { captureFile });
    throw refused(401, 'UNAUTHORIZED', 'A valid Bearer token from the token API is required.', captureFile);
  }
  const refuse = (status, code, message, extra = {}) => {
    logger.warn(`policy callback refused: ${code}`, { contentType: info.type || null, bodyBytes: info.raw ? info.raw.length : 0, ...extra, captureFile });
    return refused(status, code, message, captureFile);
  };
  if (info.problem === 'empty') throw refuse(400, 'EMPTY_PAYLOAD', 'The policy callback has no body.');
  if (info.problem === 'malformed-json') throw refuse(400, 'MALFORMED_JSON', 'The body is declared as JSON but is not valid JSON.');
  if (info.problem === 'unsupported-content-type') {
    throw refuse(415, 'UNSUPPORTED_CONTENT_TYPE', `Content-Type "${info.type || '(none)'}" is not read here. Send application/json.`);
  }
  const fields = policyFieldsOf(Object.keys(info.body).length ? info.body : parseText(info.text)) || {};
  const problem = policyFieldsProblem(fields);
  // Names only, never values: what to map if GHI send other field names.
  if (problem) throw refuse(400, 'INVALID_FIELDS', sentence(problem), { fieldNames: Object.keys(info.body || {}).slice(0, 20) });

  const { order, refusal } = orderForPolicy(fields);
  const ids = { referenceNo: fields.referenceNo, policyNo: fields.policyNo, orderId: order?.orderId || fields.orderId || null };
  if (refusal) {
    if (order) saveOrder(withPolicy(order, fields, { applied: false, note: refusal.note, captureFile }));
    throw refuse(refusal.status, refusal.code, `${sentence(refusal.note)} The callback is stored.`, { ...ids, note: refusal.note });
  }
  const duplicate = order.policy?.policyNumber === fields.policyNo;
  const unpaid = order.status !== GALAXY_PAYMENT_STATUS.CHARGED;
  const note = duplicate ? 'duplicate' : unpaid ? `order is ${order.status}, not CHARGED` : null;
  saveOrder(withPolicy(order, fields, { applied: !duplicate, note, captureFile }));
  if (duplicate) {
    logger.info('policy callback received again (duplicate): nothing changed', { ...ids, captureFile });
  } else {
    void observe({ apiName: GALAXY_POLICY, responsePayload: { orderId: order.orderId, policyNumber: fields.policyNo } });
    (unpaid ? logger.warn : logger.info)(unpaid ? 'policy recorded on an order not marked paid: check the payment with GHI' : 'policy recorded', {
      ...ids, orderStatus: order.status, captureFile,
    });
  }
  return { statusCode: '200', statusDescription: 'OK' };
}

// ── Replaying a stored callback ─────────────────────────────────────────────

// capture()'s names for a callback: <ISO time, ":" and "." as "-">-callback-<6 hex>.json
const CALLBACK_CAPTURE_RE = /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z-callback-[0-9a-f]{6}\.json$/;

/** What a replay report shows about a result against its order. Values are ours or GHI's ids and amounts, no personal data. */
function checksOf(order, fields) {
  return {
    format: isCollection(fields) ? 'Collection callback' : 'spec fields',
    orderId: fields.orderId ? fields.orderId === order.orderId : null,
    refNo: fields.proposalNo ? fields.proposalNo === order.proposalNumber : null,
    amount: fields.amount ?? null,
    expectedPaise: order.amountPaise ?? null,
    currency: fields.currency ?? null,
  };
}

/**
 * Re-reads one callback GHI already sent, as stored in captures/, under the
 * rules in force now, for an order still waiting on it (GHI's SUCCESS of 7-9 Dec
 * 2026, which this service did not read yet). Never contacts GHI.
 *
 * Only a callback that came in authenticated is replayed. The capture keeps no
 * token, so the proof is the order's own event for that capture — via
 * "callback", trusted — which receiveCallback writes only after the Bearer
 * token checked out. Anything else is refused.
 *
 * A dry run unless `apply`: reads, decides, writes nothing. With `apply`, a
 * result that sets a status is written exactly as a live callback's would be,
 * except its event and payment say via "replay" (so lastCallbackAt still shows
 * when GHI's callback really came), payment.receivedAt is that time and
 * payment.appliedAt now, and My Policies hears of the payment as from a live one.
 *
 * @returns {{ orderId, captureFile, outcome: 'would apply'|'applied'|'not applied'|'refused',
 *             orderStatus, status?, setsStatus?, note?, checks? }}
 */
export async function replayStoredCallback(orderId, captureFile, { apply = false } = {}) {
  const result = { orderId, captureFile, orderStatus: null };
  const refuse = (note) => ({ ...result, outcome: 'refused', note });
  if (!isValidOrderId(orderId)) return refuse('not an order reference');
  const order = getOrder(orderId);
  if (!order) return refuse('no such order');
  result.orderStatus = order.status;
  if (typeof captureFile !== 'string' || !CALLBACK_CAPTURE_RE.test(captureFile)) return refuse('not a callback capture name');
  const event = (order.events || []).find((e) => e.captureFile === captureFile);
  if (!event || event.via !== 'callback' || event.trusted !== true) return refuse('not an authenticated callback of this order');
  const stored = readJson(dir('captures', captureFile));
  if (!stored) return refuse('capture missing');
  if (stored.via !== 'callback') return refuse('capture is not a callback');

  const raw = typeof stored.rawBodyBase64 === 'string' ? Buffer.from(stored.rawBodyBase64, 'base64')
    : typeof stored.rawBody === 'string' ? Buffer.from(stored.rawBody, 'utf8') : Buffer.alloc(0);
  const req = {
    method: stored.method || 'POST', originalUrl: stored.path || '', query: stored.query || {},
    headers: stored.headers?.['content-type'] ? { 'content-type': stored.headers['content-type'] } : {},
    body: raw,
  };
  const info = readBody(req);
  if (info.problem && !(info.problem === 'empty' && Object.keys(req.query).length)) return refuse(`body ${info.problem}`);
  const opened = openResult(req, info);
  if (!opened.fields) return refuse('unreadable');
  const named = findOrder({ orderId: opened.fields.orderId, proposalNo: opened.fields.proposalNo });
  if (!named || named.orderId !== order.orderId) return refuse('names another order');

  const decision = decide(order, opened.fields, { via: 'replay', trusted: true });
  Object.assign(result, { status: decision.status, setsStatus: decision.setsStatus, note: decision.note, checks: checksOf(order, opened.fields) });
  if (!decision.setsStatus) return { ...result, outcome: 'not applied' };
  if (!apply) return { ...result, outcome: 'would apply' };

  // The live service writes these files too: write only if the order is still as read.
  const now = getOrder(orderId);
  if (!now || now.status !== order.status || (now.events || []).length !== (order.events || []).length) {
    return refuse('the order changed while replaying; run again');
  }
  const updated = saveOrder(withResult(order, opened, decision, { via: 'replay', trusted: true, captureFile, receivedAt: event.at || null }));
  logger.info('payment callback replayed', { orderId, captureFile, appliedAs: decision.setsStatus });
  // Awaited so a command-line run does not exit before My Policies is told (observe never throws).
  await observe({ apiName: GALAXY_RESULT, responsePayload: { orderId: order.orderId, status: decision.setsStatus } });
  // As after a live callback; awaited for the same reason. Never throws.
  if (paidByCollection(decision, opened.fields)) await attachCollection(orderId, { trigger: 'callback' });
  return { ...result, outcome: 'applied', orderStatus: updated.status };
}

// ── Collection: the payment attached to the proposal GHI convert ───────────
//
// galaxyCollection.service.js explains why and what is sent. Here: when, and
// what the order records, as `order.collection` (never an event: the events
// stay GHI's results, and the order's last event is still GHI's callback):
//
//   { status: 'sending',  trigger, applicationNumber, startDate, endDate,
//                         collectionRefNo, collectionAmount, collectionDateTime, startedAt, attempts }
//   { status: 'attached', … + proposalNumber, refId, partyCode, policyStatus,
//                         collectionNumber, voucherNumber, receiptAmount, premium,
//                         requestUID, attachedAt, note? }
//   { status: 'failed',   … + errorCode, ghiStatusCode, errorDesc, requestUID,
//                         httpStatus, retryable, failedAt }
//   { status: 'not_sent', note, at }   nothing was sent, and why
//
// Automatically once, right after GHI's Collection callback marked the order
// paid (or a replay of it). Again only by hand: scripts/galaxy-attach-collection.js.

const attaching = new Map();

/** Writes `change(order)` over the order as it is on disk now (read and write with no await between). */
function updateOrder(orderId, change) {
  const order = getOrder(orderId);
  return order ? saveOrder(change(order)) : null;
}

/**
 * Attaches the payment of a paid order to its proposal: one send at a time per
 * order, at most once automatically. Never throws.
 *
 * @param {{ trigger?: 'callback'|'manual', send?: boolean, defer?: boolean, now?: number }} options
 *   send   false = dry run: plan only, write nothing (the script's default)
 *   defer  wait for the next turn first (the callback's answer goes out before)
 * @returns {Promise<{ orderId, outcome: 'refused'|'not sent'|'would not send'|'would send'|'attached'|'failed',
 *                     note?, plan?, collection? }>}
 */
export function attachCollection(orderId, { trigger = 'callback', send = true, defer = false, now } = {}) {
  if (send && attaching.has(orderId)) return attaching.get(orderId);
  const run = (async () => {
    if (defer) await new Promise((resolve) => { setImmediate(resolve); });
    return attachOnce(orderId, { trigger, send, now: now ?? Date.now() });
  })().catch((error) => {
    logger.error(`collection: unexpected failure for order ${orderId}: ${error.message}`);
    return { orderId, outcome: 'failed', note: 'unexpected failure' };
  });
  if (!send) return run;
  attaching.set(orderId, run);
  return run.finally(() => attaching.delete(orderId));
}

/** Resolves once any attach running for the order has finished (tests, scripts). */
export const collectionSettled = (orderId) => attaching.get(orderId) || Promise.resolve();

async function attachOnce(orderId, { trigger, send, now }) {
  const order = getOrder(orderId);
  const stored = order?.proposalNumber ? collection.readProposal(order.proposalNumber) : null;
  const plan = collection.planCollection(order, stored, { trigger, now });
  if (plan.refused) return { orderId, outcome: 'refused', note: plan.refused };
  if (plan.notSent) {
    if (!send) return { orderId, outcome: 'would not send', note: plan.notSent };
    const record = updateOrder(orderId, (o) => ({ ...o, collection: { status: 'not_sent', note: plan.notSent, at: new Date(now).toISOString() } }));
    logger.warn(`collection not sent: ${plan.notSent}`, { orderId, proposalNumber: order.proposalNumber });
    return { orderId, outcome: 'not sent', note: plan.notSent, collection: record?.collection };
  }
  const base = {
    trigger,
    applicationNumber: plan.applicationNumber,
    startDate: plan.startDate,
    endDate: plan.endDate,
    collectionRefNo: plan.orderId,
    collectionAmount: plan.amount,
    collectionDateTime: plan.dateTime,
  };
  if (!send) return { orderId, outcome: 'would send', plan: { ...base, body: plan.body } };

  const attempts = (order.collection?.attempts || 0) + 1;
  updateOrder(orderId, (o) => ({ ...o, collection: { status: 'sending', ...base, startedAt: new Date(now).toISOString(), attempts } }));
  logger.info('collection: sending the proposal with the payment to GHI', { orderId, proposalNumber: order.proposalNumber, attempt: attempts });

  const sent = await collection.sendCollectionProposal(plan);
  const at = new Date().toISOString();
  if (sent.attached) {
    const a = sent.answer;
    const receiptDiffers = a.receiptAmount !== null && Number(a.receiptAmount) !== Number(plan.amount);
    const note = [sent.note, receiptDiffers ? `GHI's receipt amount ${a.receiptAmount} is not ${plan.amount}` : null].filter(Boolean).join('; ') || null;
    const record = updateOrder(orderId, (o) => ({
      ...o,
      collection: {
        status: 'attached', ...base, startedAt: o.collection?.startedAt || null, attempts,
        proposalNumber: a.proposalNumber, refId: a.refId, partyCode: a.partyCode, policyStatus: a.policyStatus,
        collectionNumber: a.collectionNumber, voucherNumber: a.voucherNumber, receiptAmount: a.receiptAmount, premium: a.premium,
        requestUID: sent.requestUID, attachedAt: at, ...(note ? { note } : {}),
      },
    }));
    collection.forgetProposal(order.proposalNumber);
    (note ? logger.warn : logger.info)('collection attached: GHI convert the new proposal', {
      orderId, proposalNumber: order.proposalNumber, collectionProposal: a.proposalNumber,
      collectionNumber: a.collectionNumber, requestUID: sent.requestUID, ...(note ? { note } : {}),
    });
    return { orderId, outcome: 'attached', collection: record?.collection };
  }
  const f = sent.failure;
  const record = updateOrder(orderId, (o) => ({
    ...o,
    collection: {
      status: 'failed', ...base, startedAt: o.collection?.startedAt || null, attempts,
      errorCode: f.code, ghiStatusCode: f.ghiStatusCode, errorDesc: f.errorDesc, requestUID: f.requestUID,
      httpStatus: f.httpStatus, retryable: f.retryable, failedAt: at,
    },
  }));
  logger.error('collection NOT attached: GHI refused the proposal with the payment (send it again by hand once the cause is known)', {
    orderId, proposalNumber: order.proposalNumber, errorCode: f.code, ghiStatusCode: f.ghiStatusCode,
    errorDesc: f.errorDesc, requestUID: f.requestUID, retryable: f.retryable,
  });
  return { orderId, outcome: 'failed', note: f.errorDesc, collection: record?.collection };
}

/** Rupees from the paise createOrder was sent (our own amount: its unit is known). */
const rupeesOf = (paise) => {
  const n = Number(paise);
  return Number.isFinite(n) && n > 0 ? Math.round(n) / 100 : null;
};

/**
 * When the order last heard from GHI (`via` omitted: a callback or redirect), or
 * last heard on that route. A replay (replayStoredCallback) is not GHI being heard.
 */
const lastAt = (order, via) => {
  const events = order.events || [];
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const e = events[i];
    if (via ? e.via === via : e.via !== 'replay') return e.at || null;
  }
  return null;
};

/**
 * The order's issued policy, as GHI's policy callback recorded it on the order
 * (receivePolicyCallback) — never derived from the payment. Null until then.
 * GHI's callback carries no dates, so startDate/endDate are null; receivedAt is
 * when the callback came.
 */
function policyOf(order) {
  const p = order.policy;
  if (!p || typeof p.policyNumber !== 'string' || !p.policyNumber.trim()) return null;
  return { policyNumber: p.policyNumber.trim(), startDate: p.startDate || null, endDate: p.endDate || null, receivedAt: p.receivedAt || null };
}

/**
 * The order's payment attached to a proposal (attachCollection), for the status:
 * ids and dates only. Null until the order was paid and its attach ran.
 */
function collectionOf(order) {
  const c = order.collection;
  if (!c || typeof c.status !== 'string') return null;
  return {
    status: c.status,
    proposalNumber: c.proposalNumber || null,
    startDate: c.startDate || null,
    endDate: c.endDate || null,
    at: c.attachedAt || c.failedAt || c.at || c.startedAt || null,
  };
}

/**
 * What the SPA's /galaxy-return page may read: the order's state, no personal
 * data. Null for an unknown order. `status` is CREATED until a verified result
 * (the token-authenticated callback, or a decrypted envelope) sets GHI's own.
 *
 *   amount          the amount the order was created for, in rupees (ours)
 *   payment         the result that set `status`, as GHI sent it (null until one did);
 *                   via "replay" when it was applied later from the stored callback
 *   collection      null until the paid order's payment was attached to a proposal:
 *                   { status: attached | failed | not_sent | sending, proposalNumber
 *                   (the one GHI convert), startDate, endDate, at } (see collectionOf)
 *   policy          null until GHI's policy callback recorded one (see policyOf)
 *   lastEventAt     the last callback (payment or policy) or redirect seen for the order
 *   lastCallbackAt  the last payment callback seen for it (applied or not)
 */
export function paymentStatus(orderId) {
  if (!isValidOrderId(orderId)) return null;
  const order = getOrder(orderId);
  if (!order) return null;
  return {
    orderId: order.orderId,
    proposalNumber: order.proposalNumber || null,
    status: order.status,
    amount: rupeesOf(order.amountPaise),
    payment: order.payment || null,
    collection: collectionOf(order),
    policy: policyOf(order),
    createdAt: order.createdAt || null,
    expireDateTime: order.expireDateTime || null,
    lastEventAt: lastAt(order),
    lastCallbackAt: lastAt(order, 'callback'),
  };
}
