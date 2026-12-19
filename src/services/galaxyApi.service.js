import crypto from 'node:crypto';
import fs from 'node:fs';

import config, { missingGalaxyVariables } from '../config/env.js';
import { GALAXY_PRODUCT_CODES } from '../constants/galaxy.constants.js';
import {
  configError, requireFields, extractQuoteSummary, extractOrder, withProducerCode, envelope, galaxyLog as logger,
} from '../helpers/galaxy.helper.js';
import { checkQuickQuote } from '../helpers/galaxyDictionary.helper.js';
import { istDate } from '../helpers/galaxyKeyDay.helper.js';
import { galaxyClient } from './galaxyClient.service.js';
import { rememberProposal } from './galaxyCollection.service.js';
import { keyFingerprint } from './galaxyKeyStore.service.js';

// ─────────────────────────────────────────────────────────────────────────────
// Galaxy Health operations — the working implementation's GalaxyAdapter
// (src/providers/galaxy/gxAdapter.js), unchanged:
//
//   getQuote          → quickQuote        (product default: GXGLXYMRVL)
//   createProposal    → saveFullProposal
//   issuePolicy       → createOrder       (returns GHI's payment returnUrl + orderId)
//   uploadDocument, downloadDocument, searchDocument
//   refreshCurrentKey, refreshNextKey, rotateKeys   (ops only)
//
// The bodies go to GHI as the caller sent them (the GX schemas are rich and
// product-specific; the SPA builds them), with only the mandatory-field guards
// the specs document. One addition: getQuote LOGS what GHI's Marvel data
// dictionary does not list and the mandatory fields that are empty — it never
// refuses on it.
// ─────────────────────────────────────────────────────────────────────────────

function assertConfigured() {
  const missing = missingGalaxyVariables();
  if (missing.length) {
    throw configError(`Galaxy is not configured. Missing: ${missing.join(', ')}`, { details: { missing } });
  }
}

/** quickQuote. `input` is the decrypted quickQuote body (productCode, basicDetails, members, discountLoads). */
export async function getQuote(input) {
  assertConfigured();
  const client = galaxyClient();
  const payload = withProducerCode({ productCode: GALAXY_PRODUCT_CODES.MARVEL, ...input }, client.cfg.producerCode);
  requireFields(payload, ['productCode', 'applicationNumber', 'basicDetails', 'members'], 'GX quickQuote');

  const check = checkQuickQuote(payload);
  if (check.missing.length || check.notInDictionary.length) {
    logger.warn('quickQuote pre-flight (information only, still sent)', check);
  }

  const res = await client.call({ operation: 'quickQuote', payload });
  // The spec's decrypted success response is an array holding the quote
  // ("Unencrypted Success Response"); a bare quote object is still accepted.
  const quotes = Array.isArray(res.data) ? res.data : [res.data];
  const data = { ...quotes[0], summary: extractQuoteSummary(quotes[0]) };
  if (quotes.length > 1) data.quotes = quotes;
  return envelope('getQuote', data, res);
}

/**
 * saveFullProposal. `input` is the decrypted proposal body. An accepted new
 * proposal is kept, as sent, for its payment to be attached once paid
 * (galaxyCollection.service.js); GHI's answer is returned unchanged.
 */
export async function createProposal(input) {
  assertConfigured();
  const payload = { productCode: GALAXY_PRODUCT_CODES.MARVEL, ...input };
  requireFields(payload, ['productCode'], 'GX saveFullProposal');
  const res = await galaxyClient().call({ operation: 'saveProposal', payload });
  rememberProposal(payload, res.data);
  return envelope('createProposal', res.data, res);
}

/** createOrder. `input`: { refId, txnAmount, txnCurr, referenceNo, firstName, lastName, mobileNo, emailId, orderType, ... }. */
export async function issuePolicy(input) {
  assertConfigured();
  requireFields(input, ['refId', 'txnAmount', 'txnCurr', 'firstName', 'orderType'], 'GX createOrder');
  const res = await galaxyClient().call({ operation: 'createOrder', payload: input });
  return envelope('issuePolicy', extractOrder(res.data), res);
}

export async function uploadDocument(input) {
  assertConfigured();
  const res = await galaxyClient().call({ operation: 'uploadDocument', payload: input });
  return envelope('uploadDocument', res.data, res);
}

export async function downloadDocument(input) {
  assertConfigured();
  const res = await galaxyClient().call({ operation: 'downloadDocument', payload: input });
  return envelope('downloadDocument', res.data, res);
}

export async function searchDocument(input) {
  assertConfigured();
  const res = await galaxyClient().call({ operation: 'searchDocument', payload: input });
  return envelope('searchDocument', res.data, res);
}

/** Fetch GHI's current public key (Y) and store it. One of GHI's 3 a day. */
export async function refreshCurrentKey() {
  assertConfigured();
  const res = await galaxyClient().getCurrentPubKey();
  return envelope('refreshCurrentKey', res.data, res);
}

/** Fetch GHI's next public key (Z) and store it. */
export async function refreshNextKey() {
  assertConfigured();
  const res = await galaxyClient().getNextPubKey();
  return envelope('refreshNextKey', res.data, res);
}

/** Promote next→current (daily rollover). Changes nothing without a next key whose day has come. */
export async function rotateKeys() {
  assertConfigured();
  const { keyStore } = galaxyClient();
  const promoted = await keyStore.withFetchLock(() => keyStore.promoteGhi());
  return envelope('rotateKeys', { promoted }, {});
}

/**
 * The key store's state, for GET /galaxy-health/config/test and the boot
 * banner. Dates and counts only: no key material.
 */
export function keyStatus(now = new Date()) {
  const client = galaxyClient();
  const ks = client.keyStore;
  const state = ks.snapshot();
  const writable = ks.writable();
  return {
    keyStoreDir: ks.dir,
    todaysGhiKey: ks.hasGhiKeyFor(now, client.cfg.keyRefreshAt, state),
    lastKeyReceivedAt: ks.ghiReceivedAt(state),
    keyFetchesToday: ks.keyFetchesOn(now, state),
    storeSource: state.source,
    storeWritable: writable.ok ? true : `no (${writable.errorCode})`,
    previousKeyKnown: Boolean(state.ghi.previous),
    lastFetch: lastFetchOf(state),
  };
}

// The outcome of the latest getCurrentPubKey, as codes: no texts, no keys.
function lastFetchOf(state) {
  if (!state.lastFetch) return null;
  const { at, finishedAt, outcome, attempt, repeat, transient, code, httpStatus, ghiStatusCode, errorCode, requestUID } = state.lastFetch;
  return { at, finishedAt, outcome, attempt, repeat, transient, code, httpStatus, ghiStatusCode, errorCode, requestUID };
}

const textFingerprint = (value) => (value
  ? `${String(value).length} chars, ${crypto.createHash('sha256').update(String(value)).digest('hex').slice(0, 10)}`
  : 'not set');

/**
 * Everything a key fetch depends on, for comparing two machines: GET
 * /galaxy-health/ops/keys (X-Ops-Key) and scripts/galaxy-keys.js status. Public
 * keys are shown as fingerprints, the appKey as a length and a fingerprint;
 * private keys not at all, except whether each one matches its public key.
 */
export function keyDiagnostics(now = new Date()) {
  const client = galaxyClient();
  const ks = client.keyStore;
  const { cfg } = client;
  const state = ks.snapshot();
  const pair = (p) => (p ? { fingerprint: keyFingerprint(p.publicKey), privateKeyMatches: privateKeyMatches(p) } : null);
  const lock = ks.lockInfo();
  let folder = null;
  try { const s = fs.statSync(ks.dir); folder = { mode: (s.mode & 0o777).toString(8), uid: s.uid, gid: s.gid }; } catch (e) { folder = { errorCode: e.code }; }
  return {
    time: { utc: now.toISOString(), istDate: istDate(now), keyRefreshAt: `${cfg.keyRefreshAt} IST`, retryMinutes: cfg.keyRetryMinutes },
    process: { pid: process.pid, uid: process.getuid?.() ?? null, node: process.version, scheduler: config.galaxy.keyScheduler ? 'on' : 'off' },
    store: { source: state.source, rev: state.rev, folder, writable: ks.writable(), lock: lock ? { pid: lock.pid, at: lock.at, stale: lock.stale } : 'free' },
    plan: planOf(ks, now, cfg, client._settingsFingerprint()),
    ghi: {
      todaysKey: ks.hasGhiKeyFor(now, cfg.keyRefreshAt, state),
      receivedAt: ks.ghiReceivedAt(state),
      current: keyFingerprint(state.ghi.current),
      previous: keyFingerprint(state.ghi.previous),
      static: keyFingerprint(ks.ghiStatic()),
      next: keyFingerprint(state.next?.ghi),
    },
    novacred: { current: pair(state.nc.current), previous: pair(state.nc.previous), pending: state.nc.pending.map(pair), older: state.nc.older.length },
    fetches: { today: ks.keyFetchesOn(now, state), last: lastFetchOf(state) },
    settings: {
      GX_BASE_URL: cfg.baseUrl, GX_CHANNEL_ID: cfg.channelId, GX_USER_AGENT: cfg.userAgent,
      GX_SRC_SYSTEM_NAME: cfg.srcSystemName, GX_SRC_CLIENT_ID: cfg.srcClientId, GX_CLIENT_IP: cfg.clientIp,
      GX_PRODUCER_CODE: cfg.producerCode || 'not set', GX_APP_KEY: textFingerprint(cfg.appKey),
      GX_GHI_STATIC_PUBLIC_KEY: textFingerprint(cfg.ghiStaticPublicKey), crypto: cfg.crypto,
      fingerprint: client._settingsFingerprint(),
    },
  };
}

function planOf(ks, now, cfg, settings) {
  const plan = ks.fetchPlan({ now, at: cfg.keyRefreshAt, retryMinutes: cfg.keyRetryMinutes, settings });
  return plan.until ? `${plan.action} until ${plan.until.toISOString()}` : plan.action;
}

function privateKeyMatches({ publicKey, privateKey }) {
  try {
    return keyFingerprint(crypto.createPublicKey(crypto.createPrivateKey(privateKey)).export({ type: 'spki', format: 'pem' })) === keyFingerprint(publicKey);
  } catch { return false; }
}
