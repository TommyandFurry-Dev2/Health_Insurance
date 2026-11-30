import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';

// ─────────────────────────────────────────────────────────────────────────────
// The external API call log on disk.
//
//   <dir>/<YYYY-MM-DD, IST>/<service>.ndjson       one JSON record per line
//   <dir>/<YYYY-MM-DD, IST>/<service>.1.ndjson     next file once that one is full
//
// Split by day and insurer because those are the two things every search names,
// so a search opens only the files it needs. Files rather than MySQL: this
// service runs without a database on purpose, and a call made while MySQL is
// down is exactly the one worth having.
//
// Writing is asynchronous and batched: append() only queues. Nothing here throws
// into its caller — a full disk costs log records, never an API call.
// ─────────────────────────────────────────────────────────────────────────────

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const LOG_FILE = /^([a-z0-9][a-z0-9.-]*?)(?:\.(\d{1,5}))?\.ndjson$/;
const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;

/** The IST calendar day of an instant, YYYY-MM-DD. */
export function istDay(at = Date.now()) {
  return new Date(Number(at) + IST_OFFSET_MS).toISOString().slice(0, 10);
}

/** 2026-11-30T12:40:08.123+05:30 */
export function istTimestamp(at = Date.now()) {
  return `${new Date(Number(at) + IST_OFFSET_MS).toISOString().slice(0, -1)}+05:30`;
}

const fileName = (service, index) => `${service}${index ? `.${index}` : ''}.ndjson`;

export function createApiLogStore({
  dir, maxFileBytes = 50 * 1024 * 1024, retentionDays = 30, maxTotalBytes = 2 * 1024 * 1024 * 1024,
}) {
  let pending = [];              // [{ day, service, line }] not yet assigned to a file
  let batches = [];              // [[file, text]] waiting their turn
  let inFlight = null;           // the batch being written
  let writing = null;            // the flush in progress
  let scheduled = false;
  let lastWarningAt = 0;
  const open = new Map();        // `${day}/${service}` → { index, bytes }

  function warn(message) {
    if (Date.now() - lastWarningAt < 60000) return;
    lastWarningAt = Date.now();
    console.error(`⚠️  API call log: ${message} (API calls are unaffected)`);
  }

  // Where the next line of a service goes, starting from what is already on disk
  // so a restart continues the same file.
  function fileFor(day, service, bytes) {
    const key = `${day}/${service}`;
    let state = open.get(key);
    if (!state) {
      for (const known of open.keys()) if (!known.startsWith(`${day}/`)) open.delete(known);
      state = { index: 0, bytes: 0 };
      try {
        for (const name of fs.readdirSync(path.join(dir, day))) {
          const match = LOG_FILE.exec(name);
          if (match && match[1] === service) state.index = Math.max(state.index, Number(match[2] || 0));
        }
        state.bytes = fs.statSync(path.join(dir, day, fileName(service, state.index))).size;
      } catch { /* nothing there yet */ }
      open.set(key, state);
    }
    if (state.bytes > 0 && state.bytes + bytes > maxFileBytes) {
      state.index += 1;
      state.bytes = 0;
    }
    state.bytes += bytes;
    return path.join(dir, day, fileName(service, state.index));
  }

  function takeBatches() {
    const batches = new Map();
    for (const { day, service, line } of pending) {
      const file = fileFor(day, service, Buffer.byteLength(line));
      batches.set(file, (batches.get(file) || '') + line);
    }
    pending = [];
    return batches;
  }

  // Opened for each batch rather than kept open, so deleting the log by hand while
  // the service runs just starts a new file.
  function openForAppend(file) {
    try {
      return fs.openSync(file, 'a', 0o600);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
      return fs.openSync(file, 'a', 0o600);
    }
  }

  function writeBatch([file, text]) {
    return new Promise((resolve) => {
      let fd = null;
      const done = (error) => {
        inFlight = null;
        if (fd !== null) try { fs.closeSync(fd); } catch { /* nothing left to do with it */ }
        if (error) warn(`could not write ${path.basename(file)}: ${error.message}`);
        resolve();
      };
      try {
        const bytes = Buffer.from(text);
        fd = openForAppend(file);
        inFlight = { fd, bytes, end: fs.fstatSync(fd).size + bytes.length };
        const next = (from) => fs.write(fd, bytes, from, bytes.length - from, null, (error, written) => {
          if (error || from + written >= bytes.length) done(error);
          else next(from + written);
        });
        next(0);
      } catch (error) {
        done(error);
      }
    });
  }

  async function write() {
    while (pending.length || batches.length) {
      if (!batches.length) batches = [...takeBatches()];
      await writeBatch(batches.shift());
    }
  }

  function startWriting() {
    if (!writing) writing = write().finally(() => { writing = null; });
    return writing;
  }

  function append(record) {
    let line;
    try {
      line = `${JSON.stringify(record)}\n`;
    } catch (error) {
      warn(`could not serialise a record: ${error.message}`);
      return;
    }
    pending.push({ day: istDay(Date.parse(record.timestamp)), service: record.service, line });
    if (scheduled) return;
    scheduled = true;
    setImmediate(() => {
      scheduled = false;
      startWriting();
    });
  }

  async function flush() {
    do { await startWriting(); } while (pending.length || batches.length);
  }

  // The write in progress belongs to a thread that keeps running while this one
  // waits for it. If it never started (the process is being torn down) the batch
  // is written here; should both land, the reader drops the repeated ids.
  function finishInFlight() {
    if (!inFlight) return;
    const { fd, bytes, end } = inFlight;
    inFlight = null;
    const pause = new Int32Array(new SharedArrayBuffer(4));
    for (let waited = 0; waited < 100; waited += 2) {
      if (fs.fstatSync(fd).size >= end) return;
      Atomics.wait(pause, 0, 0, 2);
    }
    fs.writeSync(fd, bytes);
  }

  /** Last resort for process.on('exit'), where nothing asynchronous runs. */
  function flushSync() {
    try { finishInFlight(); } catch (error) { warn(`could not finish a write: ${error.message}`); }
    for (const [file, text] of [...batches.splice(0), ...takeBatches()]) {
      try {
        const fd = openForAppend(file);
        fs.writeSync(fd, text);
        fs.closeSync(fd);
      } catch (error) {
        warn(`could not write ${path.basename(file)}: ${error.message}`);
      }
    }
  }

  // Deletes whole days: those older than the retention, then the oldest ones
  // until the total fits. Touches nothing but <dir>/<day>/<service>.ndjson, and
  // never today's.
  async function prune(now = Date.now()) {
    const removed = [];
    try {
      const today = istDay(now);
      const oldestKept = istDay(now - (retentionDays - 1) * 86400000);
      const days = [];
      for (const day of (await fs.promises.readdir(dir).catch(() => [])).filter((name) => DAY.test(name)).sort()) {
        const files = (await fs.promises.readdir(path.join(dir, day))).filter((name) => LOG_FILE.test(name));
        const sizes = await Promise.all(files.map(async (name) => (await fs.promises.stat(path.join(dir, day, name))).size));
        days.push({ day, files, bytes: sizes.reduce((sum, size) => sum + size, 0) });
      }
      let total = days.reduce((sum, { bytes }) => sum + bytes, 0);
      for (const { day, files, bytes } of days) {
        if (day >= today || (day >= oldestKept && total <= maxTotalBytes)) continue;
        for (const name of files) await fs.promises.unlink(path.join(dir, day, name));
        await fs.promises.rmdir(path.join(dir, day)).catch(() => undefined); // only when empty
        total -= bytes;
        removed.push(day);
      }
    } catch (error) {
      warn(`could not remove old logs: ${error.message}`);
    }
    return removed;
  }

  return { dir, append, flush, flushSync, prune };
}

// ── Reading ─────────────────────────────────────────────────────────────────

const includes = (value, wanted) => String(value ?? '').toLowerCase().includes(String(wanted).toLowerCase());
const anyId = (list, wanted) => (list || []).some((value) => String(value).toLowerCase() === String(wanted).toLowerCase());

function matches(record, c) {
  if (c.logId && !String(record.id).startsWith(c.logId)) return false;
  if (c.insurer && !includes(record.service, c.insurer) && !includes(record.serviceName, c.insurer)) return false;
  if (c.api && !includes(record.api, c.api) && !includes(record.apiName, c.api)) return false;
  if (c.transactionId && !anyId(record.ids?.transactionId, c.transactionId)) return false;
  if (c.proposalId && !anyId(record.ids?.proposalId, c.proposalId)) return false;
  if (c.correlationId && !anyId(record.ids?.correlationId, c.correlationId)
    && record.origin?.requestId !== c.correlationId) return false;
  if (c.policyId && !anyId(record.ids?.policyId, c.policyId)) return false;
  if (c.ref && !Object.values(record.ids || {}).some((list) => anyId(list, c.ref))
    && ![record.id, record.origin?.requestId, record.origin?.journeyId].includes(c.ref)) return false;
  if (c.outcome && record.outcome !== c.outcome) return false;
  if (c.errorType && record.error?.type !== c.errorType) return false;
  if (c.status && record.response?.status !== Number(c.status)) return false;
  return true;
}

/**
 * Records matching the criteria, newest first.
 *
 * @param {object} criteria
 * @param {string} criteria.dir
 * @param {string} [criteria.from] [criteria.to]  IST days, YYYY-MM-DD, inclusive
 * @param {string} [criteria.insurer] [criteria.api]          part of the name
 * @param {string} [criteria.transactionId] [criteria.proposalId] [criteria.correlationId] [criteria.policyId]
 * @param {string} [criteria.ref]      any identifier at all
 * @param {string} [criteria.text]     anything in the record
 * @param {string} [criteria.outcome] [criteria.errorType] [criteria.status] [criteria.logId]
 * @param {number} [criteria.limit]
 */
export async function searchApiLogs({ dir, from, to, limit = 50, ...criteria }) {
  const days = (await fs.promises.readdir(dir).catch(() => []))
    .filter((name) => DAY.test(name) && (!from || name >= from) && (!to || name <= to))
    .sort().reverse();

  // Compared against the raw line before it is parsed: most lines of a large
  // file are dismissed without being decoded.
  const quick = [criteria.transactionId, criteria.proposalId, criteria.correlationId, criteria.policyId, criteria.ref, criteria.text]
    .filter(Boolean).map((value) => JSON.stringify(String(value)).slice(1, -1).toLowerCase());

  const found = [];
  const seen = new Set();
  for (const day of days) {
    const inDay = [];
    for (const name of (await fs.promises.readdir(path.join(dir, day))).filter((file) => LOG_FILE.test(file))) {
      const lines = readline.createInterface({
        input: fs.createReadStream(path.join(dir, day, name), 'utf8'), crlfDelay: Infinity,
      });
      for await (const line of lines) {
        if (!line) continue;
        if (quick.length) {
          const lower = line.toLowerCase();
          if (!quick.every((value) => lower.includes(value))) continue;
        }
        let record;
        try { record = JSON.parse(line); } catch { continue; } // a line cut short by a crash
        if (seen.has(record.id) || !matches(record, criteria)) continue;
        seen.add(record.id);
        inDay.push(record);
      }
    }
    inDay.sort((a, b) => (a.timestamp < b.timestamp ? 1 : -1));
    found.push(...inDay);
    if (found.length >= limit) break;
  }
  return found.slice(0, limit);
}
