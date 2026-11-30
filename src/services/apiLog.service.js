import crypto from 'node:crypto';
import os from 'node:os';
import zlib from 'node:zlib';

import { API_LOG_ERROR, API_LOG_OUTCOME } from '../constants/apiLog.constants.js';
import { createCallMasker, createRecentNames, collapseBlobs, describeBinary } from '../helpers/apiLogMask.helper.js';
import { buildCurl } from '../helpers/apiLogCurl.helper.js';
import { currentApiLogOrigin } from '../helpers/apiLogContext.helper.js';
import { istTimestamp } from './apiLogStore.service.js';

// ─────────────────────────────────────────────────────────────────────────────
// From one captured call to one log record.
//
// The client hooks (services/apiLogCapture.service.js) call begin() as a request
// goes out and settle the returned call once with its answer or its failure.
// Both only keep references. Everything that costs time — identifying, masking,
// the cURL, serialising, writing — happens later, one call per event-loop turn,
// so a request is never held up by its own log.
//
// Nothing here may throw into a client: every entry point is guarded, and a
// record that cannot be built is reported on the console and dropped.
//
// ⚠️ Must not import config/env.js, nor anything that does: see apiLogRegister.js.
// What needs the configuration arrives through load(), on the first call.
// ─────────────────────────────────────────────────────────────────────────────

const TEXT_TYPES = /json|xml|text|html|javascript|x-www-form-urlencoded|graphql|csv/i;
const TIMEOUT_CODES = new Set(['ECONNABORTED', 'ETIMEDOUT', 'ESOCKETTIMEDOUT', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT', 'TIMEOUT_ERR']);
const CONNECTION_CODES = new Set(['ECONNREFUSED', 'ECONNRESET', 'EPIPE', 'EHOSTUNREACH', 'ENETUNREACH', 'EHOSTDOWN', 'EADDRNOTAVAIL', 'UND_ERR_SOCKET']);
const DNS_CODES = new Set(['ENOTFOUND', 'EAI_AGAIN', 'EAI_FAIL', 'ENODATA']);
const TLS_CODES = /^(ERR_TLS|ERR_SSL|CERT_|DEPTH_ZERO|UNABLE_TO_|SELF_SIGNED|EPROTO|HOSTNAME_MISMATCH)/;

/** A body as the hooks see it, reduced to text or to a description of what it is. */
function readBody(raw, headers) {
  const contentType = headerOf(headers, 'content-type');
  if (raw === undefined || raw === null || raw === '') return { kind: 'empty', text: null, bytes: 0, contentType };
  const asText = (whole, bytes = Buffer.byteLength(whole)) => ({ kind: 'text', text: collapseBlobs(whole), whole, bytes, contentType });
  if (typeof raw === 'string') return asText(raw);
  if (raw instanceof URLSearchParams) return asText(raw.toString());
  if (raw.multipart) return { kind: 'multipart', text: null, parts: raw.parts, bytes: raw.bytes ?? null, contentType };
  if (raw.unread) return { kind: 'unread', text: null, note: raw.unread, bytes: raw.bytes ?? null, contentType };

  let bytes = null;
  if (Buffer.isBuffer(raw)) bytes = raw;
  else if (raw instanceof ArrayBuffer) bytes = Buffer.from(raw);
  else if (ArrayBuffer.isView(raw)) bytes = Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength);
  if (bytes) {
    const plain = decompress(bytes, headerOf(headers, 'content-encoding'));
    if (TEXT_TYPES.test(contentType || '') || (!contentType && isMostlyText(plain))) {
      return asText(plain.toString('utf8'), plain.length);
    }
    return { kind: 'binary', text: null, note: describeBinary(plain, contentType), bytes: plain.length, contentType };
  }
  if (typeof raw.pipe === 'function' || typeof raw.getReader === 'function') {
    return { kind: 'unread', text: null, note: '[stream, content not read]', bytes: null, contentType };
  }
  try {
    return asText(JSON.stringify(raw));
  } catch {
    return { kind: 'unread', text: null, note: '[unserialisable body]', bytes: null, contentType };
  }
}

// Only node:http hands over undecoded bytes; axios and fetch decode them first.
function decompress(bytes, encoding) {
  try {
    if (/gzip/i.test(encoding || '') && bytes[0] === 0x1f && bytes[1] === 0x8b) return zlib.gunzipSync(bytes);
    if (/deflate/i.test(encoding || '')) return zlib.inflateSync(bytes);
    if (/\bbr\b/i.test(encoding || '')) return zlib.brotliDecompressSync(bytes);
  } catch { /* already decoded, or cut off: use what there is */ }
  return bytes;
}

const isMostlyText = (bytes) => !bytes.subarray(0, 512).includes(0);

function headerOf(headers, name) {
  const key = Object.keys(headers || {}).find((header) => header.toLowerCase() === name);
  const value = key === undefined ? null : headers[key];
  return Array.isArray(value) ? value.join(', ') : value;
}

// The call's own place in this codebase: file and line, outermost last, with
// node_modules and Node's internals left out.
function callSiteOf(stack) {
  return String(stack || '')
    .split('\n')
    .slice(1)
    .filter((line) => !/node_modules|\(?node:|apiLog(Capture)?\.service|<anonymous>\)?$/.test(line))
    .map((line) => line.trim().replace(/^at (async )?/, '').replace('file://', '').replace(/\\/g, '/')
      .replace(/\/?(?:[A-Za-z]:)?\/[^()\s]*?\/((?:src|scripts)\/)/, '$1'))
    .slice(0, 12);
}

function errorTypeOf(error) {
  const codes = [error?.code, error?.cause?.code, ...(error?.errors || error?.cause?.errors || []).map((e) => e?.code)].filter(Boolean).map(String);
  const name = String(error?.name || '');
  const message = String(error?.message || '');
  if (codes.some((code) => TIMEOUT_CODES.has(code)) || name === 'TimeoutError' || /\btime(d)? ?out\b/i.test(message)) return API_LOG_ERROR.TIMEOUT;
  if (codes.some((code) => DNS_CODES.has(code))) return API_LOG_ERROR.DNS;
  if (codes.some((code) => TLS_CODES.test(code))) return API_LOG_ERROR.TLS;
  if (codes.some((code) => CONNECTION_CODES.has(code)) || /socket hang up/i.test(message)) return API_LOG_ERROR.CONNECTION;
  if (codes.includes('ERR_CANCELED') || /^(AbortError|CanceledError)$/.test(name) || /aborted/i.test(message)) return API_LOG_ERROR.ABORTED;
  return API_LOG_ERROR.NETWORK;
}

// The chain underneath: a refused connection names each address that was tried.
function describeCause(error, masker, depth = 0) {
  const cause = error?.cause;
  if (!cause || depth > 3) return null;
  const describe = (e) => ({
    name: e.name ?? null,
    code: e.code ?? null,
    message: masker.maskText(e.message || String(e)),
    ...(e.syscall ? { syscall: e.syscall } : {}),
    ...(e.address ? { remote: `${e.address}${e.port ? `:${e.port}` : ''}` } : {}),
  });
  const deeper = describeCause(cause, masker, depth + 1);
  return {
    ...describe(cause),
    ...(Array.isArray(cause.errors) ? { attempts: cause.errors.slice(0, 5).map(describe) } : {}),
    ...(deeper ? { cause: deeper } : {}),
  };
}

/**
 * @param {object} options
 * @param {() => Promise<{ enabled?: boolean, services, store, maxBodyBytes?: number }>} [options.load]
 *   called once, on the first call or on start()
 * @param {object} [options.services]  helpers/apiLogServices.helper.js, when there is no load()
 * @param {{ append(record): void, flush(): Promise<void>, flushSync(): void }} [options.store]
 * @param {number} [options.maxBodyBytes]   longer bodies are cut, and say so
 * @param {number} [options.maxQueuedBytes] past this, queued calls keep everything but their bodies
 */
export function createApiLog({
  load = null, services = null, store = null, maxBodyBytes = 2 * 1024 * 1024, maxQueuedBytes = 64 * 1024 * 1024,
}) {
  let state = load ? 'idle' : 'on';   // idle → loading → on | off
  let loading = null;
  const inFlight = new Set();
  const queue = [];
  const recentNames = createRecentNames();
  let queuedBytes = 0;
  let draining = false;
  const instance = `${os.hostname()}:${process.pid}`;

  const guard = (what, fn) => {
    try { return fn(); } catch (error) {
      console.error(`⚠️  API call log: ${what} failed: ${error.message} (the API call is unaffected)`);
      return undefined;
    }
  };

  /** Reads the configuration and opens the store, once. Never rejects. */
  function start() {
    if (state === 'idle') {
      state = 'loading';
      loading = Promise.resolve().then(load).then((loaded) => {
        if (loaded.enabled === false) { turnOff(); return; }
        ({ services, store } = loaded);
        if (loaded.maxBodyBytes) maxBodyBytes = loaded.maxBodyBytes;
        state = 'on';
      }).catch((error) => {
        console.error(`⚠️  API call log could not be started: ${error.message} (API calls are unaffected, and unlogged)`);
        turnOff();
      });
    }
    return loading || Promise.resolve();
  }

  function turnOff() {
    state = 'off';
    queue.length = 0;
    queuedBytes = 0;
    inFlight.clear();
  }

  const sizeOf = (raw) => (typeof raw === 'string' ? raw.length : raw?.byteLength ?? raw?.bytes ?? 0);

  /** A request is going out. Returns the handle the hook settles exactly once. */
  function begin({ client, method, url, headers, body, timeoutMs = 0, followRedirects = false, stack }) {
    if (state === 'off') return undefined;
    if (state === 'idle') void start();
    const call = {
      id: crypto.randomUUID(),
      client, method: String(method || 'GET').toUpperCase(), url: String(url), headers, body, timeoutMs, followRedirects, stack,
      startedAt: Date.now(),
      startedTick: performance.now(),
      origin: currentApiLogOrigin(),
      response: null,
      error: null,
      settled: false,
    };
    inFlight.add(call);

    call.settle = ({ response = null, error = null, sentHeaders = null, sentBody } = {}) => guard('recording a call', () => {
      if (call.settled || state === 'off') return;
      call.settled = true;
      call.durationMs = Math.round((performance.now() - call.startedTick) * 10) / 10;
      call.response = response;
      call.error = error;
      if (sentHeaders) call.headers = sentHeaders;
      if (sentBody !== undefined) call.body = sentBody;
      inFlight.delete(call);
      enqueue(call);
    });
    return call;
  }

  function enqueue(call) {
    const bytes = sizeOf(call.body) + sizeOf(call.response?.body);
    if (queuedBytes + bytes > maxQueuedBytes) {
      const note = { unread: '[body not logged: the log queue is full]', bytes: null };
      if (call.body) call.body = note;
      if (call.response?.body) call.response.body = note;
    }
    call.queuedBytes = sizeOf(call.body) + sizeOf(call.response?.body);
    queuedBytes += call.queuedBytes;
    queue.push(call);
    if (!draining) {
      draining = true;
      setImmediate(drainOne);
    }
  }

  function takeOne() {
    const call = queue.shift();
    queuedBytes -= call.queuedBytes;
    const record = guard('building a record', () => buildRecord(call));
    if (record) guard('storing a record', () => store.append(record));
  }

  function drainOne() {
    if (state === 'loading') { void loading.then(() => setImmediate(drainOne)); return; }
    if (queue.length) takeOne();
    if (queue.length) setImmediate(drainOne);
    else draining = false;
  }

  function cut(text) {
    return text.length > maxBodyBytes
      ? { text: text.slice(0, maxBodyBytes), truncated: text.length - maxBodyBytes }
      : { text, truncated: 0 };
  }

  // One side of the call as it is stored. A JSON body is stored as JSON so it can
  // be read and queried; its exact text is kept beside it when re-serialising
  // would not give the same bytes back (1.10, a duplicate key, an HTML page).
  function storedBody(read, masker, side) {
    if (read.kind === 'empty') return { bodyFormat: 'empty', bodyBytes: 0, body: null };
    if (read.kind === 'multipart') {
      const parts = read.parts.map((part) => (part.filename !== undefined ? {
        ...part, filename: masker.maskField('filename', part.filename, side),
      } : { ...part, value: masker.maskField(part.name, part.value, side) }));
      return { bodyFormat: 'multipart', bodyBytes: read.bytes, body: parts, parts };
    }
    if (read.kind !== 'text') return { bodyFormat: read.kind, bodyBytes: read.bytes, body: read.note };

    const { text, truncated } = cut(read.text);
    const masked = masker.maskBody(text, read.contentType, side);
    const stored = { bodyFormat: masked.format, bodyBytes: read.bytes, body: masked.text, maskedText: masked.text };
    if (truncated) stored.bodyTruncatedChars = truncated;
    if (masked.format === 'json' && !truncated) {
      try {
        stored.body = JSON.parse(masked.text);
        if (JSON.stringify(stored.body) !== masked.text) stored.bodyText = masked.text;
      } catch { stored.bodyFormat = 'invalid-json'; }
    }
    return stored;
  }

  function buildRecord(call) {
    const requestBody = readBody(call.body, call.headers);
    const responseBody = call.response ? readBody(call.response.body, call.response.headers) : null;
    const callSite = callSiteOf(call.stack);
    const { openEnvelope, positionalIds, configuredSecrets } = services;
    const identity = services.identifyCall({
      url: call.url, headers: call.headers, body: (requestBody.text || '').slice(0, 65536), callSite,
    });

    const opened = (read) => {
      const text = openEnvelope({ ...identity, body: read?.whole });
      return text ? collapseBlobs(text) : null;
    };
    const openedRequest = opened(requestBody);
    const openedResponse = opened(responseBody);

    const masker = createCallMasker({ secrets: configuredSecrets(), recentNames });
    for (const [text, type, side] of [
      [requestBody.text && cut(requestBody.text).text, requestBody.contentType, 'request'],
      [responseBody?.text && cut(responseBody.text).text, responseBody?.contentType, 'response'],
      [openedRequest, 'application/json', 'request'],
      [openedResponse, 'application/json', 'response'],
    ]) masker.learn(text, type, side);
    masker.learnUrl(call.url);
    for (const part of requestBody.parts || []) {
      if (part.filename === undefined) masker.learn(JSON.stringify({ [part.name]: part.value }), 'application/json');
    }
    for (const [idClass, value] of Object.entries(positionalIds({ ...identity, body: responseBody?.text }))) {
      if (value) masker.learnId(idClass, value);
    }

    const request = storedBody(requestBody, masker, 'request');
    const url = masker.maskUrl(call.url);
    const headers = masker.maskHeaders(call.headers);
    const response = responseBody ? storedBody(responseBody, masker, 'response') : null;
    const error = describeFailure(call, identity, responseBody, masker, callSite);

    const { parts, maskedText: requestText, ...requestStored } = request;
    const { maskedText: _responseText, parts: _parts, ...responseStored } = response || {};
    const parsed = (text, side) => (text ? JSON.parse(masker.maskBody(text, 'application/json', side).text) : undefined);
    const decryptedRequest = guard('reading an envelope', () => parsed(openedRequest, 'request'));
    const decryptedResponse = guard('reading an envelope', () => parsed(openedResponse, 'response'));

    return {
      id: call.id,
      timestamp: new Date(call.startedAt).toISOString(),
      timestampIst: istTimestamp(call.startedAt),
      service: identity.service,
      serviceName: identity.serviceName,
      api: identity.api,
      apiName: identity.apiName,
      ...(identity.environment ? { environment: identity.environment } : {}),
      outcome: error ? API_LOG_OUTCOME.FAILED : API_LOG_OUTCOME.SUCCESS,
      durationMs: call.durationMs,
      method: call.method,
      url,
      ids: masker.ids(),
      origin: call.origin || null,
      request: {
        headers,
        ...requestStored,
        ...(decryptedRequest ? { decryptedBody: decryptedRequest } : {}),
        maskedFields: masker.maskedFields('request'),
      },
      response: call.response ? {
        status: call.response.status ?? null,
        statusText: call.response.statusText || null,
        ...(call.response.finalUrl && call.response.finalUrl !== call.url ? { finalUrl: masker.maskUrl(call.response.finalUrl) } : {}),
        headers: masker.maskHeaders(call.response.headers),
        ...responseStored,
        ...(decryptedResponse ? { decryptedBody: decryptedResponse } : {}),
        maskedFields: masker.maskedFields('response'),
      } : null,
      error,
      curl: buildCurl({
        method: call.method,
        url,
        headers,
        body: parts ? null : (requestText ?? (typeof request.body === 'string' ? request.body : null)),
        parts: parts || null,
        timeoutMs: call.timeoutMs,
        followRedirects: call.followRedirects,
      }),
      callSite,
      client: call.client,
      instance,
    };
  }

  function describeFailure(call, identity, responseBody, masker, callSite) {
    const status = call.response?.status ?? null;
    const at = callSite.length ? callSite.map((line) => `    at ${line}`).join('\n') : null;
    const rejection = guard('reading a rejection', () => services.readRejection({ ...identity, body: responseBody?.text })) || null;
    const details = rejection?.details
      ? JSON.parse(masker.maskBody(JSON.stringify(rejection.details), 'application/json', 'response').text) : null;

    if (call.error?.interrupted) {
      return {
        type: API_LOG_ERROR.INTERRUPTED, name: null, code: null, httpStatus: null,
        message: 'The process exited before an answer arrived — the outcome at the insurer is unknown.',
        details: null, stack: at, cause: null,
      };
    }
    // A transport failure, or a client that throws for the status it received.
    if (call.error && status === null) {
      const { error } = call;
      return {
        type: errorTypeOf(error),
        name: error.name ?? null,
        code: error.code ?? error.cause?.code ?? null,
        httpStatus: null,
        message: masker.maskText(error.message || error.cause?.message || error.code || String(error)),
        details: null,
        stack: masker.maskText([error.stack, at && `Called from:\n${at}`].filter(Boolean).join('\n')),
        cause: describeCause(error, masker),
      };
    }
    if (status !== null && status >= 400) {
      return {
        type: API_LOG_ERROR.HTTP,
        name: call.error?.name ?? null,
        code: call.error?.code ?? null,
        httpStatus: status,
        message: masker.maskText([`HTTP ${status}${call.response.statusText ? ` ${call.response.statusText}` : ''}`, rejection?.message].filter(Boolean).join(' — ')),
        details,
        stack: masker.maskText([call.error?.stack, at && `Called from:\n${at}`].filter(Boolean).join('\n')),
        cause: null,
      };
    }
    // The answer broke off after its status line, or the client refused it.
    if (call.error) {
      return {
        type: errorTypeOf(call.error), name: call.error.name ?? null, code: call.error.code ?? null, httpStatus: status,
        message: masker.maskText(call.error.message || ''),
        details, stack: masker.maskText([call.error.stack, at && `Called from:\n${at}`].filter(Boolean).join('\n')), cause: describeCause(call.error, masker),
      };
    }
    if (rejection) {
      return {
        type: API_LOG_ERROR.BUSINESS, name: null, code: null, httpStatus: status,
        message: masker.maskText(rejection.message), details, stack: at, cause: null,
      };
    }
    return null;
  }

  async function flush() {
    if (state === 'loading') await loading;
    if (state !== 'on') return;
    while (queue.length) takeOne();
    await store.flush();
  }

  /** process.on('exit'): writes what is queued and what is still waiting for an answer. */
  function flushSync() {
    guard('flushing on exit', () => {
      // Off, nothing called yet, or exiting within the first call's first milliseconds.
      if (state !== 'on') return;
      for (const call of [...inFlight]) call.settle({ error: { interrupted: true } });
      while (queue.length) takeOne();
      store.flushSync();
    });
  }

  return { begin, start, flush, flushSync, guard, pending: () => queue.length, inFlight: () => inFlight.size };
}
