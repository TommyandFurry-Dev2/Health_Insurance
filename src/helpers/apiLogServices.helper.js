import config, { ICICI_PATH_VARIABLES } from '../config/env.js';
import { GALAXY_OPERATIONS } from '../constants/galaxy.constants.js';
import { INDUSIND_PRODUCTS, INDUSIND_PATHS } from '../constants/indusind.constants.js';
import { readErrorMessages as readIndusindErrors } from './indusind.helper.js';
import { decryptKycPayload } from './nivabupaKycCrypto.helper.js';

// ─────────────────────────────────────────────────────────────────────────────
// Which insurer and which API an outbound call belongs to, decided from its URL
// against the configured endpoints, so no integration has to say so itself.
//
// A call to a host nobody configured is still logged: it is named after the
// service file that made it (the PDF links insurers answer with are on hosts of
// their own), and failing that after its host.
//
// Also here, because they are the only other insurer-specific knowledge the log
// needs: reading a rejection out of an HTTP 200, and opening Niva Bupa's KYC
// envelope, whose key is static.
// ─────────────────────────────────────────────────────────────────────────────

const SERVICE_NAMES = {
  'iffco-tokio': 'IFFCO Tokio',
  'niva-bupa': 'Niva Bupa',
  'future-generali': 'Future Generali',
  'icici-lombard': 'ICICI Lombard',
  'chola-ms': 'Chola MS',
  'galaxy-health': 'Galaxy Health',
  'indusind-general': 'IndusInd General',
  'agent-otp': 'TommyandFurry agent API (OTP)',
  'my-policies': 'TommyandFurry My Policies',
};

// "policyDownload" → "Policy Download"
const label = (key) => String(key)
  .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
  .replace(/[_-]+/g, ' ')
  .replace(/\b\w/g, (ch) => ch.toUpperCase())
  .replace(/\bKyc\b/g, 'KYC')
  .replace(/\bCkyc\b/g, 'CKYC')
  .trim();

const trimSlash = (value) => String(value || '').replace(/\/+$/, '');

function parse(url) {
  try { return new URL(String(url)); } catch { return null; }
}

// The endpoint table is rebuilt for every call (see endpoints() below); its URLs
// and patterns are the part worth keeping.
const remembered = (make) => {
  const kept = new Map();
  return (key) => {
    if (!kept.has(key)) {
      if (kept.size >= 500) kept.clear();
      kept.set(key, make(key));
    }
    return kept.get(key);
  };
};
const parseBase = remembered(parse);

// '/endpoint/{product}/v1.0.0/{operation}' → a pattern with named groups.
const templatePattern = remembered((path) => {
  const source = String(path)
    .split(/(\{\w+\})/)
    .map((part) => (/^\{\w+\}$/.test(part)
      ? `(?<${part.slice(1, -1)}>[^/]+)`
      : part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))
    .join('');
  return new RegExp(`^${source}/?$`, 'i');
});

const ITGI = (c) => Object.entries(c.itgi.paths).map(([api, path]) => ({
  service: 'iffco-tokio', base: c.itgi.baseUrl, path, api,
}));

const NIVA = (c) => {
  const n = c.nivabupa;
  const at = (url, api, apiName) => ({ service: 'niva-bupa', url, api, apiName });
  return [
    at(n.tokenUrl, 'token', 'Token'),
    at(n.premiumUrl, 'premium', 'Premium'),
    at(n.uwDecisionUrl, 'uwDecision', 'UW Decision'),
    at(n.dataPushUrl, 'dataPush', 'Data Push'),
    at(n.caseApi.tokenUrl, 'caseApiToken', 'Case API Token'),
    at(n.caseApi.proposalStatusUrl, 'proposalStatus', 'Proposal Status'),
    at(n.caseApi.policyDownloadUrl, 'policyDownload', 'Policy Download'),
    {
      ...at(n.payment.soapUrl, 'paymentSoap', 'Payment SOAP'),
      refine: ({ soapOperation }) => ({
        encResp: { api: 'payment.encResp', apiName: 'Payment Encrypt (encResp)' },
        decResp: { api: 'payment.decResp', apiName: 'Payment Decrypt (decResp)' },
      }[soapOperation]),
    },
    {
      service: 'niva-bupa', base: n.kyc.baseUrl, path: '/{operation}', api: 'kyc',
      refine: ({ groups }) => ({ api: `kyc.${groups.operation}`, apiName: `KYC ${groups.operation}` }),
    },
  ];
};

const FG = (c) => {
  const f = c.fg;
  const at = (rest) => ({ service: 'future-generali', ...rest });
  return [
    at({
      base: f.boBaseUrl, path: f.paths.boService, api: 'boService', apiName: 'BO Service',
      refine: ({ soapOperation, body }) => {
        if (!soapOperation) return null;
        // The same operation quotes (ENQ) and issues (CRT); METHOD tells them apart.
        const method = /(?:<|&lt;)METHOD(?:>|&gt;)\s*(\w+)/i.exec(body || '')?.[1];
        return {
          api: method ? `${soapOperation}.${method}` : soapOperation,
          apiName: method ? `${soapOperation} (${method})` : soapOperation,
        };
      },
    }),
    at({ base: f.pdfBaseUrl, path: f.paths.pdfService, api: 'GetPDF', apiName: 'Policy Document (GetPDF)' }),
    at({ url: f.payment.reconcileUrl, api: 'FetchTRNDetails', apiName: 'Payment Revalidation (FetchTRNDetails)' }),
    at({ url: f.gcKyc.tokenUrl, api: 'gcKycToken', apiName: 'GC-CKYC Token' }),
    at({ base: f.gcKyc.baseUrl, everythingUnder: true, api: 'gcKyc', apiName: 'GC-CKYC' }),
    at({ base: f.ckyc.baseUrl, everythingUnder: true, api: 'ckyc', apiName: 'CKYC' }),
  ];
};

const ICICI = (c) => [['uat', c.icici], ['production', c.iciciProduction]].flatMap(([environment, profile]) => (
  Object.keys(ICICI_PATH_VARIABLES).map((api) => ({
    service: 'icici-lombard',
    base: profile.baseUrl,
    path: profile.paths[api],
    api,
    apiName: { coi: 'Certificate of Insurance', ovdInitiate: 'CKYC OVD Upload', ckyc: 'CKYC' }[api],
    environment,
  }))
));

const CHOLA = (c) => {
  const h = c.chola;
  const at = (rest) => ({ service: 'chola-ms', ...rest });
  return [
    at({
      base: h.baseUrl, path: h.paths.token, api: 'token', apiName: 'Token',
      // Freecharge's token is minted at the same URL by a separate OAuth2 client.
      refine: ({ callSite }) => (callSite.some((line) => /cholaFreecharge/.test(line))
        ? { api: 'freecharge.token', apiName: 'Freecharge Token' } : null),
    }),
    at({ base: h.ckyc.baseUrl, path: h.paths.ckycAuth, api: 'ckycAuth', apiName: 'CKYC Auth' }),
    at({ base: h.ckyc.baseUrl, path: h.paths.ckycVerify, api: 'ckycVerify', apiName: 'CKYC Verify' }),
    at({ base: h.ckyc.baseUrl, path: h.paths.ckycQuery, api: 'ckycQuery', apiName: 'CKYC Query' }),
    at({ url: h.topupProposalUrl, api: 'ProposalSave', apiName: 'ProposalSave (Super Topup)' }),
    // Before the product template, which would match these paths too.
    at({ url: h.freecharge.tokenUrl, api: 'freecharge.token', apiName: 'Freecharge Token' }),
    ...Object.entries(h.freecharge.paths).map(([key, path]) => at({
      base: h.freecharge.baseUrl, path, api: `freecharge.${key}`, apiName: `Freecharge ${label(key)}`,
    })),
    at({
      base: h.baseUrl, path: h.paths.product, api: 'product', apiName: 'Product API',
      refine: ({ groups }) => ({ api: groups.operation, apiName: `${groups.operation} (${groups.product})` }),
    }),
  ];
};

const GALAXY = (c) => Object.entries(GALAXY_OPERATIONS).map(([api, { path }]) => ({
  service: 'galaxy-health', base: c.galaxy.baseUrl, path, api,
}));

// IndusInd's coverage path carries its own query string (productcode, planId);
// only the path is matched.
const INDUSIND = (c) => [
  ...Object.values(INDUSIND_PRODUCTS).flatMap((product) => Object.entries(product.paths)
    .filter(([, path]) => path)
    .map(([op, path]) => ({
      service: 'indusind-general', base: c.indusind.baseUrl, path: path.split('?')[0],
      api: `${product.key.toLowerCase()}.${op}`, apiName: `${product.name} ${label(op)}`,
    }))),
  ...Object.entries(INDUSIND_PATHS).map(([api, path]) => ({ service: 'indusind-general', base: c.indusind.baseUrl, path, api })),
];

const OTP = (c) => [{
  service: 'agent-otp', url: c.healthJourney?.otpVerifyUrl, api: 'agentCheck', apiName: 'OTP Verify (agent_check)',
}];

const MY_POLICIES = (c) => [{ service: 'my-policies', url: c.myPolicies?.url, api: 'intake', apiName: 'My Policies Intake' }];

// Read from the live config on every call rather than cached, so a process that
// is pointed somewhere else (a test, a second profile) is named correctly.
const endpoints = () => [ITGI, NIVA, FG, ICICI, CHOLA, GALAXY, INDUSIND, OTP, MY_POLICIES].flatMap((build) => build(config));

// The service file an unrecognised URL was called from.
const BY_CALLER = [
  [/\/itgi\w*\.service/, 'iffco-tokio'],
  [/\/fg[A-Z]\w*\.service/, 'future-generali'],
  [/\/icici\w*\.service/, 'icici-lombard'],
  [/\/chola\w*\.service/, 'chola-ms'],
  [/\/galaxy\w*\.service/, 'galaxy-health'],
  [/\/indusind\w*\.service/, 'indusind-general'],
  [/\/(nivabupa|caseApi|genericApi|soap)\w*\.service/, 'niva-bupa'],
  [/\/healthJourneyOtp\.service/, 'agent-otp'],
];

const slug = (text) => String(text).toLowerCase().replace(/[^a-z0-9.-]+/g, '-').replace(/^[.-]+|[.-]+$/g, '').slice(0, 60) || 'unknown';

/** The SOAP operation of a call, from its SOAPAction header. */
function soapOperationOf(headers) {
  const entry = Object.entries(headers || {}).find(([name]) => name.toLowerCase() === 'soapaction');
  const action = entry ? String(entry[1]).replace(/"/g, '') : '';
  return action.split(/[/#]/).filter(Boolean).pop() || null;
}

/**
 * @returns {{ service: string, serviceName: string, api: string, apiName: string, environment: string|null }}
 */
export function identifyCall({ url, headers = {}, body = '', callSite = [] }) {
  const target = parse(url);
  const soapOperation = soapOperationOf(headers);

  if (target) {
    const href = `${target.origin}${target.pathname}`.toLowerCase();
    let hostMatch = null;
    for (const endpoint of endpoints()) {
      const base = parseBase(endpoint.url || endpoint.base || '');
      if (!base) continue;

      let groups = null;
      if (endpoint.url) {
        if (trimSlash(href) !== trimSlash(`${base.origin}${base.pathname}`.toLowerCase())) groups = undefined;
        else groups = {};
      } else if (endpoint.everythingUnder) {
        const prefix = trimSlash(`${base.origin}${base.pathname}`.toLowerCase());
        if (href === prefix || href.startsWith(`${prefix}/`)) {
          const rest = `${target.origin}${target.pathname}`.slice(prefix.length).replace(/^\/+/, '');
          const name = rest || endpoint.api;
          return finish({ ...endpoint, api: `${endpoint.api}.${name}`.replace(/\.$/, ''), apiName: `${endpoint.apiName} ${name}`.trim() });
        }
      } else if (endpoint.path) {
        const full = `${trimSlash(base.pathname)}${endpoint.path}`;
        const match = base.origin === target.origin ? templatePattern(full).exec(decodePath(target.pathname)) : null;
        groups = match ? { ...match.groups } : undefined;
      }

      if (groups) return finish({ ...endpoint, ...(endpoint.refine?.({ groups, soapOperation, body, callSite }) || {}) });
      if (!hostMatch && base.host === target.host) hostMatch = endpoint;
    }

    const caller = serviceOfCaller(callSite);
    const service = caller || hostMatch?.service || slug(target.hostname);
    const segments = target.pathname.split('/').filter(Boolean);
    const api = soapOperation || segments[segments.length - 1] || target.hostname;
    const isDocument = /\.pdf$/i.test(api);
    return finish({
      service,
      api: isDocument ? 'documentDownload' : api,
      apiName: isDocument ? 'Document Download' : api,
      environment: hostMatch?.environment,
    });
  }

  return finish({ service: serviceOfCaller(callSite) || 'unknown', api: 'unknown', apiName: 'Unknown' });
}

function decodePath(path) {
  try { return decodeURIComponent(path); } catch { return path; }
}

function serviceOfCaller(callSite) {
  for (const line of callSite) {
    const match = BY_CALLER.find(([pattern]) => pattern.test(line.replace(/\\/g, '/')));
    if (match) return match[1];
  }
  return null;
}

function finish({ service, api, apiName, environment = null }) {
  return {
    service: slug(service),
    serviceName: SERVICE_NAMES[service] || service,
    api,
    apiName: apiName || label(api),
    environment,
  };
}

// ── A rejection inside an HTTP 200 ──────────────────────────────────────────

const text = (value) => (value === undefined || value === null ? '' : String(value).trim());
const list = (value) => (Array.isArray(value) ? value : []);
const tag = (xml, name) => {
  const match = new RegExp(`<(?:[\\w.-]+:)?${name}(?:\\s[^>]*)?>([\\s\\S]*?)</(?:[\\w.-]+:)?${name}>`, 'i').exec(xml);
  return match ? match[1].replace(/<!\[CDATA\[|\]\]>/g, '').trim() : null;
};

// ITGI's four failure shapes — the ones services/itgiApi.service.js
// assertUpstreamOk and the CKYC create envelope raise on.
function itgiRejection(d, { api }) {
  const named = (entries, field, message) => entries
    .map((entry) => [entry?.[field], entry?.[message]].filter(Boolean).join(': ')).filter(Boolean).join('; ');
  if (list(d.error).length) return { message: named(d.error, 'errorField', 'errorMessage'), details: d.error };
  if (list(d.errors).length) return { message: named(d.errors, 'field', 'message'), details: d.errors };
  if (Number(d.status) >= 400) return { message: text(d.message) || `status ${d.status}`, details: null };
  if (api === 'kycCreate' && d.result && !text(d.result.itgiUniqueReferenceId)) {
    return { message: text(d.result.status) || 'CKYC create returned no reference', details: d.result };
  }
  return null;
}

function nivaRejection(d) {
  const envelope = d.premiumResponse || d.RESPONSE || d;
  const status = text(envelope.STATUS ?? envelope.Status).toLowerCase();
  if (!['false', 'failed', 'failure', 'fail', 'error'].includes(status)) return null;
  const messages = list(envelope.STATUS_MESSAGE)
    .map((m) => [m?.MESSAGE_CODE, m?.MESSAGE_DESC ?? m?.MESSAGE].filter(Boolean).join(': ')).filter(Boolean).join('; ');
  return { message: messages || text(envelope.StatusMessage ?? envelope.Message) || `STATUS ${status}`, details: null };
}

function iciciRejection(d) {
  if (d.Success !== false && d.success !== false) return null;
  return {
    message: text(d.ErrorMessage || d.DisplayMessage || d.TechnicalError || d.errorMessage) || 'Success: false',
    details: { errorCode: d.ErrorCode ?? d.errorCode ?? null, statusCode: d.StatusCode ?? null },
  };
}

function cholaRejection(d) {
  const status = text(d.Status ?? d.status).toLowerCase();
  if (!['failure', 'failed', 'fail', 'error'].includes(status)) return null;
  return { message: text(d.Errormessage ?? d.ErrorMessage ?? d.ErrorMsg ?? d.ErrorMSG ?? d.errorMessage ?? d.Message) || status, details: null };
}

function galaxyRejection(d) {
  const code = text(d.statusCode);
  const desc = list(d.results).map((r) => text(r?.errorDesc)).filter(Boolean).join('; ');
  if ((code === '' || code === '200') && !desc) return null;
  return { message: [code, text(d.statusDescription), desc].filter(Boolean).join(' — '), details: null };
}

// ErrorMessages.ErrMessages on Coverage / Premium / Proposal; success:false on CKYC.
// ReferalMessages (NSTP) are not a rejection.
function indusindRejection(d) {
  const { errors, errorCode } = readIndusindErrors(d);
  if (errors.length) return { message: errors.join('; '), details: { errorCode } };
  return d.success === false ? { message: text(d.message) || 'success: false', details: null } : null;
}

function genericRejection(d) {
  const status = text(d.Status ?? d.status).toLowerCase();
  if (d.success === false || ['failure', 'failed', 'fail', 'error', 'false'].includes(status)) {
    return { message: text(d.message ?? d.Message ?? d.errorMessage ?? d.error_description ?? d.error) || `status ${status || 'false'}`, details: null };
  }
  return null;
}

const REJECTION = {
  'iffco-tokio': itgiRejection,
  'niva-bupa': nivaRejection,
  'icici-lombard': iciciRejection,
  'chola-ms': cholaRejection,
  'galaxy-health': galaxyRejection,
  'indusind-general': indusindRejection,
};

function fgRejection(xml) {
  const result = /<(?:[\w.-]+:)?(\w+Result)(?:\s[^>]*)?(?:\/>|>\s*<\/(?:[\w.-]+:)?\1>)/.exec(xml);
  if (result) return { message: `Empty <${result[1]}> — Future Generali's generic rejection, no reason attached`, details: null };
  const inner = xml.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
  const reason = tag(inner, 'ErrorMsg') || tag(inner, 'ErrorMessage') || tag(inner, 'ValidationError');
  const failed = /^fail/i.test(tag(inner, 'Status') || '');
  if (!failed && !reason) return null;
  return { message: reason || text(inner.match(/<Status>\s*Fail\w*\s*<\/Status>([^<]+)/i)?.[1]) || 'Status Fail', details: null };
}

/**
 * The insurer's own rejection in an answer, or null. Classification only: it
 * decides how a record is labelled and never reaches the caller.
 */
export function readRejection({ service, api, body }) {
  if (!body) return null;
  if (/^\s*</.test(body)) {
    if (/<(?:[\w.-]+:)?Fault[\s>]/.test(body)) {
      return { message: `SOAP Fault: ${tag(body, 'faultstring') || tag(body, 'Text') || 'no reason given'}`, details: null };
    }
    return service === 'future-generali' ? fgRejection(body) : null;
  }
  let parsed;
  try { parsed = JSON.parse(body); } catch { return null; }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  return (REJECTION[service] || genericRejection)(parsed, { api });
}

// ── Opening an envelope ─────────────────────────────────────────────────────

/**
 * The plain text inside an encrypted body, when this process can read it without
 * the integration's help, or null. Niva Bupa's KYC payloads only: Galaxy wrap
 * each request in a fresh key that this service does not keep.
 */
export function openEnvelope({ service, api, body }) {
  if (service !== 'niva-bupa' || !api.startsWith('kyc.') || !config.nivabupa.kyc.encryptionKey || !body) return null;
  try {
    const parsed = JSON.parse(body);
    const payload = parsed.payload ?? parsed.Payload;
    return typeof payload === 'string' ? decryptKycPayload(payload, config.nivabupa.kyc.encryptionKey) : null;
  } catch {
    return null;
  }
}

/**
 * Identifiers no field name gives away: Niva Bupa's decrypted payment result is
 * a positional string — source|reference|amount|date|reference|transaction|status.
 */
export function positionalIds({ api, body }) {
  if (api !== 'payment.decResp' || !body) return {};
  const parts = (tag(body, 'decRespResult') || '').split('|');
  return parts.length < 6 ? {} : { proposalId: parts[1], transactionId: parts[5] };
}

// ── Credentials this process holds ──────────────────────────────────────────

// Any key, IV, password, secret or token; not public keys. ENC_KEYS holds several.
const SECRET_VARIABLE = /(PASSWORD|SECRET|BASIC_AUTH|_TOKEN|_IV|(?<!PUBLIC)_KEYS?)$/;

const SECRETS_TTL_MS = 10000;
let secrets = { at: 0, values: [] };

/**
 * Every configured credential value, so each can be removed wherever it appears.
 * Kept for a few seconds: reading the whole environment takes milliseconds on
 * Windows.
 */
export function configuredSecrets() {
  if (Date.now() - secrets.at > SECRETS_TTL_MS || !secrets.at) secrets = { at: Date.now(), values: readSecrets() };
  return secrets.values;
}

function readSecrets() {
  const fromEnv = Object.entries(process.env)
    .filter(([name]) => SECRET_VARIABLE.test(name))
    .flatMap(([, value]) => [value, ...value.split(/[,:\s]+/)]);
  // The Niva Bupa UAT fallbacks are bundled in config/defaults.js, not the env.
  const bundled = [
    config.nivabupa.clientSecret, config.nivabupa.payment.encryptionKey, config.nivabupa.payment.decryptionKey,
    config.db.password,
    // IndusInd's kit lists UserID and SourceSystemID under "Credentials", with
    // AuthToken; their names end in neither _TOKEN nor _KEY.
    config.indusind?.userId, config.indusind?.sourceSystemId,
  ];
  const basic = [
    [config.itgi.username, config.itgi.password],
    [config.chola.clientId, config.chola.clientSecret],
    [config.chola.freecharge.clientId, config.chola.freecharge.clientSecret],
    // Both FG environments by name: config.fg is only the current request's.
    [config.fgUat.gcKyc.clientKey, config.fgUat.gcKyc.clientSecret],
    [config.fgProduction.gcKyc.clientKey, config.fgProduction.gcKyc.clientSecret],
  ].filter(([user, pass]) => user && pass).map(([user, pass]) => Buffer.from(`${user}:${pass}`, 'utf8').toString('base64'));
  return [...new Set([...fromEnv, ...bundled, ...basic])]
    .filter((value) => typeof value === 'string' && value.length >= 6 && !/^(true|false|production|development)$/i.test(value))
    .sort((a, b) => b.length - a.length);
}

export { SERVICE_NAMES };
