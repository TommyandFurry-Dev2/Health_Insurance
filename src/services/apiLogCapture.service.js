import http from 'node:http';
import https from 'node:https';
import { syncBuiltinESMExports } from 'node:module';

import { isInsideLoggedCall, runAsLoggedCall } from '../helpers/apiLogContext.helper.js';

// ─────────────────────────────────────────────────────────────────────────────
// The hooks that see every outbound call, whichever client makes it.
//
//   axios   its adapter — the last step before the wire. Not an interceptor: the
//           adapter sees the body as serialised, the answer before it is parsed,
//           and every attempt of a retry. It returns axios's own promise, so
//           timing, results and errors are exactly what they were.
//   fetch   globalThis.fetch
//   http(s) http.request / https.request, for a library that brings its own
//           client. axios ends up here too; isInsideLoggedCall() is what keeps
//           that from being a second record.
//
// Each hook observes and hands over references. None of them consumes a body,
// adds a listener that would change how a response is read, or alters a call.
// ─────────────────────────────────────────────────────────────────────────────

const HOOKED = Symbol.for('nivabupa-api.apiLog.hooked');
const MAX_TAPPED_BYTES = 8 * 1024 * 1024;

const callerStack = () => {
  const holder = {};
  const before = Error.stackTraceLimit;
  Error.stackTraceLimit = 40;
  Error.captureStackTrace(holder);
  Error.stackTraceLimit = before;
  return holder.stack;
};

const plainHeaders = (headers) => {
  if (!headers) return {};
  if (typeof headers.toJSON === 'function') return { ...headers.toJSON() };
  if (typeof headers.entries === 'function') return Object.fromEntries(headers.entries());
  return { ...headers };
};

// ── Multipart ───────────────────────────────────────────────────────────────
//
// A form-data body is a stream that can be read once, by the request. What it
// will contain is readable beforehand from its own part list, so the fields are
// logged and each file is described without touching the stream.
function describeFormData(form) {
  const parts = [];
  if (Array.isArray(form._streams)) {
    let current = null;
    for (const item of form._streams) {
      if (typeof item === 'string' && /content-disposition:/i.test(item)) {
        const name = /\bname="([^"]*)"/i.exec(item)?.[1] ?? '';
        const filename = /\bfilename="([^"]*)"/i.exec(item)?.[1];
        const contentType = /content-type:\s*([^\r\n]+)/i.exec(item)?.[1] ?? null;
        current = filename === undefined ? { name, value: '' } : { name, filename, contentType, bytes: null };
        parts.push(current);
      } else if (current && (typeof item === 'string' || Buffer.isBuffer(item))) {
        if (current.filename === undefined) current.value += item.toString();
        else current.bytes = (current.bytes || 0) + Buffer.byteLength(item);
      }
    }
  } else if (typeof form.entries === 'function') {
    for (const [name, value] of form.entries()) {
      parts.push(typeof value === 'string' ? { name, value }
        : { name, filename: value.name || 'blob', contentType: value.type || null, bytes: value.size ?? null });
    }
  }
  return { multipart: true, parts, bytes: null };
}

function snapshotBody(body) {
  if (body === undefined || body === null || typeof body === 'string' || body instanceof URLSearchParams) return body;
  if (Buffer.isBuffer(body) || body instanceof ArrayBuffer || ArrayBuffer.isView(body)) return body;
  if (typeof body.getHeaders === 'function' || (typeof FormData !== 'undefined' && body instanceof FormData)) return describeFormData(body);
  if (typeof Blob !== 'undefined' && body instanceof Blob) return { unread: `[blob ${body.type || ''}, content not read]`, bytes: body.size };
  if (typeof body.pipe === 'function' || typeof body.getReader === 'function' || typeof body[Symbol.asyncIterator] === 'function') {
    return { unread: '[stream, content not read]' };
  }
  return body;
}

// ── axios ───────────────────────────────────────────────────────────────────

// What really went out, including the headers the client added on its own
// (User-Agent, Content-Length). Falls back to what it was asked to send.
function wireHeaders(request, configured) {
  const candidates = [request, request?._currentRequest, request?.req];
  for (const candidate of candidates) {
    if (typeof candidate?.getHeaders !== 'function') continue;
    const sent = candidate.getHeaders();
    if (!sent || Object.keys(sent).length === 0) continue;
    // getHeaders() lower-cases the names; keep the spelling that was written.
    const spelling = new Map(Object.keys(configured).map((name) => [name.toLowerCase(), name]));
    for (const name of candidate.getRawHeaderNames?.() || []) spelling.set(name.toLowerCase(), name);
    return Object.fromEntries(Object.entries(sent).map(([name, value]) => [spelling.get(name.toLowerCase()) || name, value]));
  }
  return configured;
}

export function hookAxios(axios, log) {
  if (axios.defaults.adapter?.[HOOKED]) return true;
  if (typeof axios.getAdapter !== 'function') {
    console.error('⚠️  API call log: this axios has no getAdapter — axios calls are logged through node:http instead.');
    return false;
  }
  const configuredAdapter = axios.defaults.adapter;

  const loggedAdapter = function loggedAdapter(config) {
    const adapter = axios.getAdapter(configuredAdapter, config);
    const call = log.guard('starting a record', () => log.begin({
      client: 'axios',
      method: config.method,
      url: axios.getUri(config),
      headers: plainHeaders(config.headers),
      body: snapshotBody(config.data),
      timeoutMs: Number(config.timeout) || 0,
      followRedirects: config.maxRedirects !== 0,
      stack: callerStack(),
    }));
    if (!call) return adapter(config);

    let promise;
    try {
      promise = runAsLoggedCall(() => adapter(config));
    } catch (error) {
      call.settle({ error });
      throw error;
    }

    const answered = (response, error = null) => log.guard('reading an answer', () => {
      const configured = plainHeaders(config.headers);
      call.settle({
        error,
        sentHeaders: wireHeaders(response?.request || error?.request, configured),
        response: response ? {
          status: response.status,
          statusText: response.statusText,
          headers: plainHeaders(response.headers),
          body: snapshotBody(response.data),
          finalUrl: response.request?.res?.responseUrl || null,
        } : null,
      });
    });
    // A branch of the promise, not a link in it: the caller gets the original.
    promise.then((response) => answered(response), (error) => answered(error?.response || null, error));
    return promise;
  };
  loggedAdapter[HOOKED] = true;
  axios.defaults.adapter = loggedAdapter;
  return true;
}

// ── fetch ───────────────────────────────────────────────────────────────────

export function hookFetch(log, scope = globalThis) {
  const original = scope.fetch;
  if (typeof original !== 'function' || original[HOOKED]) return false;

  const loggedFetch = function fetch(input, init) {
    if (isInsideLoggedCall()) return original.call(this, input, init);

    const call = log.guard('starting a record', () => {
      const request = typeof Request !== 'undefined' && input instanceof Request ? input : null;
      const headers = { ...plainHeaders(request?.headers), ...plainHeaders(init?.headers ? new Headers(init.headers) : null) };
      let body = init?.body !== undefined ? snapshotBody(init.body) : undefined;
      if (body === undefined && request?.body) body = { unread: '[Request stream, content not read]' };
      if (typeof body === 'string' && !Object.keys(headers).some((name) => name.toLowerCase() === 'content-type')) {
        headers['content-type'] = 'text/plain;charset=UTF-8';
      }
      return log.begin({
        client: 'fetch',
        method: init?.method || request?.method || 'GET',
        url: request ? request.url : String(input),
        headers,
        body,
        followRedirects: (init?.redirect || request?.redirect || 'follow') === 'follow',
        stack: callerStack(),
      });
    });

    const promise = call ? runAsLoggedCall(() => original.call(this, input, init)) : original.call(this, input, init);
    if (!call) return promise;

    promise.then((response) => log.guard('reading an answer', () => {
      const answer = {
        status: response.status, statusText: response.statusText, headers: plainHeaders(response.headers), finalUrl: response.url || null,
      };
      const length = Number(response.headers.get('content-length') || 0);
      const streaming = /event-stream|x-ndjson/i.test(response.headers.get('content-type') || '');
      if (!response.body || streaming || length > MAX_TAPPED_BYTES) {
        call.settle({ response: { ...answer, body: response.body ? { unread: '[stream, content not read]', bytes: length || null } : null } });
        return;
      }
      // A clone, so the caller's own body is untouched.
      response.clone().arrayBuffer().then(
        (bytes) => call.settle({ response: { ...answer, body: Buffer.from(bytes) } }),
        (error) => call.settle({ response: { ...answer, body: null }, error })
      );
    }), (error) => call.settle({ error }));
    return promise;
  };
  loggedFetch[HOOKED] = true;
  scope.fetch = loggedFetch;
  return true;
}

// ── node:http / node:https ──────────────────────────────────────────────────

function collector() {
  const chunks = [];
  let bytes = 0;
  return {
    add(chunk, encoding) {
      if (chunk === undefined || chunk === null || typeof chunk === 'function') return;
      const buffer = typeof chunk === 'string' ? Buffer.from(chunk, typeof encoding === 'string' ? encoding : 'utf8') : Buffer.from(chunk);
      bytes += buffer.length;
      if (bytes <= MAX_TAPPED_BYTES) chunks.push(buffer);
    },
    body: () => (bytes === 0 ? null : bytes > MAX_TAPPED_BYTES
      ? { unread: `[body over ${MAX_TAPPED_BYTES} bytes, content not read]`, bytes } : Buffer.concat(chunks)),
  };
}

// Wraps methods on this one request and response. emit() is wrapped rather than
// listened to: adding a 'response' listener would stop Node discarding an answer
// nobody reads, and adding an 'error' listener would swallow an unhandled error.
function observeRequest(req, log, protocol) {
  const host = req.getHeader('host') || req.host || 'unknown';
  const sent = collector();
  const call = log.begin({
    client: 'http',
    method: req.method,
    url: `${protocol}//${host}${req.path}`,
    headers: { ...req.getHeaders() },
    body: null,
    stack: callerStack(),
  });
  if (!call) return req;

  const { write, end, emit } = req;
  req.write = function tappedWrite(chunk, encoding, ...rest) {
    log.guard('reading a request', () => sent.add(chunk, encoding));
    return write.call(this, chunk, encoding, ...rest);
  };
  req.end = function tappedEnd(chunk, encoding, ...rest) {
    log.guard('reading a request', () => sent.add(chunk, encoding));
    return end.call(this, chunk, encoding, ...rest);
  };

  const settle = (outcome) => call.settle({ ...outcome, sentHeaders: { ...req.getHeaders() }, sentBody: sent.body() });

  req.emit = function tappedEmit(event, ...args) {
    log.guard('reading an answer', () => {
      if (event === 'response') observeResponse(args[0]);
      else if (event === 'error') settle({ error: args[0] });
      else if (event === 'close') settle({ error: Object.assign(new Error('The connection closed before an answer arrived'), { code: 'ECONNRESET' }) });
    });
    return emit.call(this, event, ...args);
  };

  function observeResponse(res) {
    const received = collector();
    const answer = () => ({
      status: res.statusCode, statusText: res.statusMessage, headers: { ...res.headers }, body: received.body(), finalUrl: null,
    });
    const { push, emit: emitResponse } = res;
    res.push = function tappedPush(chunk, encoding) {
      log.guard('reading an answer', () => {
        if (chunk === null) settle({ response: answer() });
        else received.add(chunk, encoding);
      });
      return push.call(this, chunk, encoding);
    };
    res.emit = function tappedResponseEmit(event, ...args) {
      if (event === 'aborted' || event === 'error' || event === 'close') {
        log.guard('reading an answer', () => settle({
          response: answer(),
          error: event === 'error' ? args[0] : Object.assign(new Error('The answer was cut off'), { code: 'ECONNRESET' }),
        }));
      }
      return emitResponse.call(this, event, ...args);
    };
  }
  return req;
}

export function hookHttp(log) {
  for (const [module, protocol] of [[http, 'http:'], [https, 'https:']]) {
    if (module.request[HOOKED]) continue;
    const originalRequest = module.request;

    const request = function request(...args) {
      const req = originalRequest.apply(this, args);
      if (!isInsideLoggedCall()) log.guard('starting a record', () => observeRequest(req, log, protocol));
      return req;
    };
    request[HOOKED] = true;
    // http.get calls its own module's request directly, so it needs replacing too.
    const get = function get(...args) {
      const req = request.apply(this, args);
      req.end();
      return req;
    };
    get[HOOKED] = true;
    module.request = request;
    module.get = get;
  }
  // So `import { request } from 'node:https'` sees the hook as well.
  syncBuiltinESMExports();
}
