import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import config from '../config/env.js';
import { GALAXY_KEY_FETCHES_PER_DAY } from '../constants/galaxy.constants.js';
import { GxCrypto } from '../helpers/galaxyCrypto.helper.js';
import { istDate, istTime } from '../helpers/galaxyKeyDay.helper.js';
import { configError, isTransient, galaxyLog as logger } from '../helpers/galaxy.helper.js';

// ─────────────────────────────────────────────────────────────────────────────
// Persists the RSA keys of the GX daily key exchange, and decides which of them
// each getCurrentPubKey must use ("GHI Public key steps - NovaCred").
//
// ── The keys, by GHI's letters ──────────────────────────────────────────────
//   X  ghi.previous  GHI's key of the previous day. EVERY getCurrentPubKey of the
//                    day is wrapped with it, also a repeat (note 19.1).
//   Y  ghi.current   the last key GHI returned: today's, or the one tomorrow's
//                    first fetch is wrapped with, also after a missed day (GHI
//                    mail, 29 Oct 2026). It wraps every business call of its day.
//                    Before the first ever fetch, GX_GHI_STATIC_PUBLIC_KEY.
//   A  nc.previous   the NovaCred key GHI held when the day began. GHI wraps every
//                    getCurrentPubKey reply of the day with it, also on a repeat
//                    (step 14, note 19.2).
//   B  nc.current    the NovaCred key of the latest successful fetch. GHI wraps
//                    business replies with it.
//
// So a repeat on the same day must NOT use Y, and must not let B take A's place.
// Until 30 Nov 2026 it did both, and GHI refused it with CBOS-GXSEC-401.
//
// ── How they are stored ─────────────────────────────────────────────────────
// One file, gx-keystate.json, replaced whole (temporary file, fsync, rename): a
// reader or a crash sees the state before a fetch or after it, never half of it.
// It is written for the owner only (0600) and is never tracked by git. Because it
// is replaced, the process needs to be able to write the FOLDER; who owns an
// older key file does not matter.
//
//   nc.pending   private keys sent to GHI whose answer never came. GHI may have
//                stored them, so they stay usable for opening replies.
//   nc.older     earlier private keys, for replies still on their way.
//
// The separate .pem/.key files of the first version are read when there is no
// state file yet, and are never written again. A file that cannot be read or
// understood is an error: keys are never regenerated over one that may be fine.
//
// ── One fetch at a time ─────────────────────────────────────────────────────
// withFetchLock() is a lock file in the same folder, so it holds across every
// process that uses the store (PM2 cluster, two apps, a second start).
//
// ONE key store per GHI environment all the same: every getCurrentPubKey
// registers a new NovaCred key with GHI, which breaks business calls made from
// any OTHER store, and no lock in this folder can see that one.
// ─────────────────────────────────────────────────────────────────────────────
const STATE_FILE = 'gx-keystate.json';
const LOCK_FILE = 'gx-fetch.lock';
const VERSION = 1;
const MAX_KEPT_KEYS = 6;
// Longer than any fetch can take (one attempt of GX_API_TIMEOUT_MS, no retries).
const LOCK_STALE_MS = 10 * 60 * 1000;

// Lock tokens this process holds, so its own leftover (same host, same pid after
// a container restart) is not mistaken for a live one.
const heldTokens = new Set();

const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });
const pauseSync = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

const emptyState = () => ({
  version: VERSION,
  rev: 0,
  ghi: { current: null, receivedAt: null, previous: null },
  nc: { current: null, previous: null, pending: [], older: [] },
  next: null, // getNextPubKey: { ghi (Z), nc (C), fetchedAt }
  fetches: { istDate: null, count: 0 },
  lastFetch: null,
});

export class GxKeyStore {
  constructor(dir = config.galaxy.keyStoreDir) {
    this.dir = dir;
  }

  _f(name) { return path.join(this.dir, name); }

  // --- The state file -------------------------------------------------------

  /** The whole state as one consistent snapshot, with `source`: 'state' | 'legacy' | 'empty'. */
  snapshot() {
    const text = this._readFile(STATE_FILE);
    if (text === null) return this._fromLegacyFiles();
    const state = parseJson(text);
    if (!state || state.version !== VERSION || !state.ghi || !Array.isArray(state.nc?.pending) || !Array.isArray(state.nc?.older)) {
      throw configError(`Galaxy key store: ${STATE_FILE} is damaged or of an unknown version. Restore it from a backup; keys are not regenerated over it.`);
    }
    return { ...state, source: 'state' };
  }

  /**
   * Reads, changes and replaces the state. On the fetch path this always runs
   * under withFetchLock. If the new state cannot be written, nothing changed.
   */
  update(change) {
    const { source, ...state } = this.snapshot();
    const result = change(state);
    state.rev += 1;
    this._replaceFile(STATE_FILE, `${JSON.stringify(state, null, 1)}\n`);
    return result;
  }

  // Only "there is no such file" means absent. Anything else (no permission, a
  // folder in the way, an I/O error) must never look like an empty store.
  _readFile(name) {
    for (let attempt = 1; ; attempt += 1) {
      try {
        return fs.readFileSync(this._f(name), 'utf8');
      } catch (e) {
        if (e.code === 'ENOENT') return null;
        if (retryOnWindows(e, attempt)) continue;
        throw configError(`Galaxy key store: ${name} cannot be read (${e.code})`, { details: { errorCode: e.code } });
      }
    }
  }

  _replaceFile(name, text) {
    const temporary = this._f(`${name}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`);
    try {
      fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
      const fd = fs.openSync(temporary, 'wx', 0o600);
      try {
        fs.writeFileSync(fd, text, 'utf8');
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      for (let attempt = 1; ; attempt += 1) {
        try { fs.renameSync(temporary, this._f(name)); break; } catch (e) { if (!retryOnWindows(e, attempt)) throw e; }
      }
    } catch (e) {
      try { fs.unlinkSync(temporary); } catch { /* it was never created, or is already gone */ }
      throw notWritable(name, e);
    }
    // The rename itself survives a power cut only once the folder is synced (not possible on Windows).
    try { const d = fs.openSync(this.dir, 'r'); try { fs.fsyncSync(d); } finally { fs.closeSync(d); } } catch { /* best effort */ }
  }

  // The first version's separate files, read only. What GHI's X was cannot be
  // known from them (ghi-prev.pem was never X), so a repeat is refused until the
  // next day's first fetch has recorded it.
  _fromLegacyFiles() {
    const state = emptyState();
    const broken = (file, why) => configError(`Galaxy key store: ${file} ${why}. Restore it; keys are not regenerated over it.`);
    const pair = (name) => {
      const key = this._readFile(`${name}.key`);
      if (key === null) return null;
      try { return { publicKey: publicPemOf(key), privateKey: key }; } catch { return undefined; } // there, but not a key
    };
    const ghi = this._readFile('ghi-current.pem');
    const current = pair('nc-current');
    if (current === undefined) throw broken('nc-current.key', 'is not a private key');
    if (current === null && (ghi !== null || this._readFile('nc-current.pem') !== null)) throw broken('nc-current.key', 'is missing');

    if (ghi !== null) {
      if (keyFingerprint(ghi) === 'unreadable') throw broken('ghi-current.pem', 'is not a public key');
      state.ghi.current = normalizePem(ghi);
      state.ghi.receivedAt = parseJson(this._readFile('ghi-current.json'))?.receivedAt ?? null;
    }
    state.nc.current = current;
    state.nc.previous = pair('nc-prev') ?? null;
    const unanswered = pair('nc-next');
    if (unanswered && current && unanswered.publicKey !== current.publicKey) state.nc.pending.push(unanswered);

    const counted = parseJson(this._readFile('key-fetches.json'));
    if (counted?.istDate) state.fetches = { istDate: counted.istDate, count: Number(counted.count) || 0 };

    return { ...state, source: current ? 'legacy' : 'empty' };
  }

  /**
   * Run by the key scheduler at start-up: moves a first-version store into the
   * state file, removes temporary files a crash left behind, and so proves that
   * this process can write here, hours before the fetch needs it.
   *
   * If the first-version files hold a LATER GHI key than the state (the previous
   * release ran here for a while), they are the ones GHI is paired with now: the
   * latest fetch wins. The state's own keys are kept for opening replies.
   */
  async prepare({ waitMs = 90000 } = {}) {
    return this.withFetchLock(() => {
      for (const name of fs.readdirSync(this.dir)) {
        if (name.startsWith(`${STATE_FILE}.`) && name.endsWith('.tmp')) {
          try { fs.unlinkSync(this._f(name)); } catch { /* the write below reports a folder that cannot be written */ }
        }
      }
      const before = this.snapshot();
      if (before.source === 'state') {
        const legacyAt = Date.parse(parseJson(this._readFile('ghi-current.json'))?.receivedAt);
        if (!(legacyAt > Date.parse(this.ghiReceivedAt(before) ?? 0))) {
          this.update(() => {}); // the write is the test
          return { source: 'state', imported: false };
        }
        const { source, ...legacy } = this._fromLegacyFiles();
        this.update((state) => {
          const kept = [state.nc.current, state.nc.previous, ...state.nc.pending, ...state.nc.older].filter(Boolean);
          const held = new Set([legacy.nc.current, legacy.nc.previous].filter(Boolean).map((p) => p.publicKey));
          legacy.nc.older = kept.filter((p) => !held.has(p.publicKey)).slice(0, MAX_KEPT_KEYS);
          Object.assign(state, legacy, { rev: state.rev });
        });
        logger.warn(`the separate .pem/.key files hold a later GHI key than ${STATE_FILE}: they were taken over`);
        return { source: 'legacy', imported: true };
      }
      this.update(() => {});
      if (before.source === 'legacy') logger.info(`key store moved into ${STATE_FILE}; the separate .pem/.key files are no longer used`);
      return { source: before.source, imported: before.source === 'legacy' };
    }, { waitMs });
  }

  // --- GHI public keys ------------------------------------------------------

  /** GHI's current public key (Y). Falls back to the static bootstrap key. */
  ghiCurrent(state = this.snapshot()) {
    return state.ghi.current || this.ghiStatic();
  }

  /** When Y was received (ISO string), or null. */
  ghiReceivedAt(state = this.snapshot()) { return state.ghi.receivedAt ?? null; }

  /**
   * True when Y was received on `now`'s IST day at or after `at` (HH:MM IST, from
   * when GHI's key of the day can be fetched). Only then may business calls use
   * it (GHI mail, 29 Oct 2026).
   */
  hasGhiKeyFor(now = new Date(), at = config.galaxy.keyRefreshAt, state = this.snapshot()) {
    return Boolean(state.ghi.current) && Date.parse(this.ghiReceivedAt(state)) >= istTime(at, now).getTime();
  }

  ghiNext() { return this.snapshot().next?.ghi ?? null; }

  /** The static public key shipped in the UAT config (normalized to PEM). */
  ghiStatic() {
    const raw = config.galaxy.ghiStaticPublicKey;
    if (!raw) return null;
    return normalizePem(raw);
  }

  /** Puts a GHI key in place without a fetch (set-up and tests): its X is unknown. */
  setGhiCurrent(pem, receivedAt = new Date()) {
    this.update((state) => {
      state.ghi = { current: normalizePem(pem), receivedAt: receivedAt.toISOString(), previous: null };
    });
    logger.info('stored GHI current public key');
  }

  /** getNextPubKey's answer (Z) and the NovaCred key sent for it (C). */
  setNext(ghiPem, pair, now = new Date()) {
    this.update((state) => {
      state.next = { ghi: normalizePem(ghiPem), nc: pair, fetchedAt: now.toISOString() };
      state.nc.pending = without(state.nc.pending, pair);
    });
    logger.info('stored GHI next public key');
  }

  /**
   * Makes the stored next key the current one, on a later day than it was fetched
   * on (Z and C are "not for current day"). With none stored, or too early, it
   * changes nothing and returns false.
   */
  promoteGhi(now = new Date(), at = config.galaxy.keyRefreshAt) {
    const { next } = this.snapshot();
    if (!next || istDate(new Date(next.fetchedAt)) >= istDate(now) || now < istTime(at, now)) return false;
    this.update((state) => receive(state, { ghiPem: next.ghi, pair: next.nc, wrapKey: state.ghi.current, repeat: false, now }));
    return true;
  }

  // --- NovaCred keypairs ----------------------------------------------------

  /** Our current keypair (B; A before the day's fetch). Generated on first use of an empty store. */
  ncCurrent() {
    const { nc } = this.snapshot();
    if (nc.current) return nc.current;
    const pair = GxCrypto.generateRsaKeyPair();
    this.update((state) => { state.nc.current = pair; });
    logger.info('generated NovaCred current keypair (A)');
    return pair;
  }

  /** The keypair GHI held when the day began (A), or null. */
  ncPrev() { return this.snapshot().nc.previous; }

  /** Every private key of ours GHI may have wrapped a reply with, the likeliest first. */
  responseKeys(state = this.snapshot()) {
    const { nc, next } = state;
    const pairs = [nc.current, nc.previous, ...nc.pending, next?.nc, ...nc.older];
    return [...new Set(pairs.filter(Boolean).map((p) => p.privateKey))];
  }

  /** Keeps a key that is about to be sent to GHI (getNextPubKey's C). */
  addPending(pair) {
    this.update((state) => { state.nc.pending = [pair, ...state.nc.pending].slice(0, MAX_KEPT_KEYS); });
  }

  // --- A key fetch, in three steps ------------------------------------------

  /**
   * The key a key fetch must be wrapped with, and whether it is a repeat.
   * First of the day: the last key GHI returned (the static key before the first
   * ever). Repeat, i.e. today's key is already here: X, never Y (note 19.1).
   */
  fetchKey(now = new Date(), at = config.galaxy.keyRefreshAt, state = this.snapshot()) {
    const repeat = this.hasGhiKeyFor(now, at, state);
    const wrapKey = repeat ? state.ghi.previous : this.ghiCurrent(state);
    if (!wrapKey) {
      throw configError(repeat
        ? "Galaxy key fetch: today's key is already here, and the key it was fetched with (GHI's X) is not known, so a repeat cannot be sent correctly. Nothing was sent."
        : 'No GHI public key available (set GX_GHI_STATIC_PUBLIC_KEY or fetch one)');
    }
    return { repeat, wrapKey };
  }

  /**
   * 1. Before sending: checks that a fetch is allowed, generates B, and writes
   *    the count and B's private key. If any of that fails nothing is sent and
   *    nothing is counted.
   */
  beginFetch({ now = new Date(), at = config.galaxy.keyRefreshAt, settings = null } = {}) {
    return this.update((state) => {
      // A fetch cannot be undone, so the lock is checked once more right before it.
      if (!this.holdsLock()) throw configError('Galaxy key store: the key-fetch lock was lost. Nothing was sent.', { details: { busy: true } });
      if (now < istTime(at, now)) {
        throw configError(`GX getCurrentPubKey: GHI's key of ${istDate(now)} can be fetched from ${at} IST. Nothing was sent.`);
      }
      const used = this.keyFetchesOn(now, state);
      if (used >= GALAXY_KEY_FETCHES_PER_DAY) {
        throw configError(`GX getCurrentPubKey: today's ${GALAXY_KEY_FETCHES_PER_DAY} key fetches (IST ${istDate(now)}) are used`, { details: { used } });
      }
      const { repeat, wrapKey } = this.fetchKey(now, at, state);
      const attempt = used + 1;
      state.nc.current ||= GxCrypto.generateRsaKeyPair();
      const pair = GxCrypto.generateRsaKeyPair();
      state.nc.pending = [pair, ...state.nc.pending].slice(0, MAX_KEPT_KEYS);
      state.fetches = { istDate: istDate(now), count: attempt };
      state.lastFetch = { at: now.toISOString(), outcome: 'SENT', attempt, repeat, wrappedWith: keyFingerprint(wrapKey), settings };

      // B first (the API sheet says GHI wrap the reply with it), then A (their steps
      // and their UAT). On a repeat A is nc.previous; nc.current is the earlier B.
      const a = repeat ? [state.nc.previous, state.nc.current] : [state.nc.current, state.nc.previous];
      const likeliest = [pair, ...a].filter(Boolean).map((p) => p.privateKey);
      return { repeat, wrapKey, pair, attempt, responseKeys: [...new Set([...likeliest, ...this.responseKeys(state)])] };
    });
  }

  /** 2a. GHI answered with a valid key: X, Y, A and B change together, in one write. */
  commitFetch(claim, ghiPem, now = new Date()) {
    this.update((state) => {
      receive(state, { ghiPem, pair: claim.pair, wrapKey: claim.wrapKey, repeat: claim.repeat, now });
      state.lastFetch = { ...state.lastFetch, outcome: 'OK', finishedAt: now.toISOString() };
    });
    logger.info('stored GHI current public key', { repeat: claim.repeat, ghi: keyFingerprint(ghiPem) });
  }

  /** 2b. It failed: only the outcome is recorded (codes, no texts). Never throws. */
  failFetch(error, now = new Date()) {
    const d = error?.details || {};
    const outcome = {
      outcome: 'FAILED',
      finishedAt: now.toISOString(),
      transient: isTransient(error),
      code: error?.code ?? null,
      httpStatus: d.httpStatus ?? d.status ?? null,
      ghiStatusCode: d.ghiStatusCode ?? d.statusCode ?? null,
      errorCode: d.errorCode ?? null,
      requestUID: d.requestUID ?? null,
    };
    try {
      this.update((state) => { state.lastFetch = { ...state.lastFetch, ...outcome }; });
    } catch (e) {
      logger.error(`the failed getCurrentPubKey could not be recorded: ${e.message}`);
    }
  }

  // --- What the scheduler should do now -------------------------------------

  /**
   * Decided from the stored state alone, so that a restart, or a second
   * scheduler, cannot spend a fetch the first one already knows is useless.
   *
   *   present    today's key is here                    → nothing to do
   *   wait       until `until`: before GHI's hour, or a failure that may pass
   *   exhausted  today's 3 fetches are used
   *   blocked    today's last fetch was refused, and neither the settings nor the
   *              key it was sent with changed since: it would be refused again
   *   fetch      go
   */
  fetchPlan({ now = new Date(), at = config.galaxy.keyRefreshAt, retryMinutes = config.galaxy.keyRetryMinutes, settings = null } = {}) {
    const state = this.snapshot();
    if (this.hasGhiKeyFor(now, at, state)) return { action: 'present' };
    const from = istTime(at, now);
    if (now < from) return { action: 'wait', until: from, why: `today ${at} IST` };
    const used = this.keyFetchesOn(now, state);
    if (used >= GALAXY_KEY_FETCHES_PER_DAY) return { action: 'exhausted', used };
    const last = state.lastFetch;
    if (used > 0 && last && last.outcome !== 'OK' && istDate(new Date(last.at)) === istDate(now)) {
      const same = last.settings === settings && last.wrappedWith === keyFingerprint(this.ghiCurrent(state));
      if (same) {
        // 'SENT' with no outcome: the process died while it waited for GHI.
        if (last.outcome !== 'SENT' && !last.transient) return { action: 'blocked', used, last };
        const until = new Date(Date.parse(last.finishedAt || last.at) + retryMinutes * 60 * 1000);
        if (now < until) return { action: 'wait', until, why: 'retry' };
      }
    }
    return { action: 'fetch', used };
  }

  /** getCurrentPubKey sends counted on `now`'s IST day. */
  keyFetchesOn(now = new Date(), state = this.snapshot()) {
    return state.fetches?.istDate === istDate(now) ? state.fetches.count : 0;
  }

  // --- One fetch at a time, across processes --------------------------------

  /**
   * Runs `fn` while holding the store's lock file. Waits up to `waitMs` for
   * another holder, then throws CONFIG_ERROR with details.busy.
   */
  async withFetchLock(fn, { waitMs = 0, pollMs = 200 } = {}) {
    const deadline = Date.now() + waitMs;
    const token = crypto.randomUUID();
    while (!this._tryLock(token)) {
      if (Date.now() >= deadline) {
        throw configError('Galaxy key store: another process is using it for a key fetch right now. Nothing was sent.', { details: { busy: true } });
      }
      await sleep(pollMs);
    }
    heldTokens.add(token);
    try {
      return await fn();
    } finally {
      heldTokens.delete(token);
      this._unlock(token);
    }
  }

  _tryLock(token) {
    const file = this._f(LOCK_FILE);
    const mine = JSON.stringify({ token, pid: process.pid, host: os.hostname(), at: new Date().toISOString() });
    for (let attempt = 1; ; attempt += 1) {
      try {
        fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
        fs.writeFileSync(file, mine, { flag: 'wx', mode: 0o600 }); // fails when the file exists: that is the lock
        return true;
      } catch (e) {
        if (e.code === 'EEXIST') break;
        if (!retryOnWindows(e, attempt)) throw notWritable(LOCK_FILE, e);
      }
    }
    const held = this.lockInfo();
    if (!held?.stale) return false; // in use, or released meanwhile: the next poll takes it
    return this._takeOver(held, mine);
  }

  // Replaces a dead holder's lock. Only the process that creates the guard file may
  // remove a lock it does not own, and it looks again once it has the guard: what
  // it saw before may have been replaced by a live lock meanwhile.
  _takeOver(held, mine) {
    const file = this._f(LOCK_FILE);
    const guard = `${file}.takeover`;
    try {
      fs.writeFileSync(guard, String(process.pid), { flag: 'wx', mode: 0o600 });
    } catch {
      // Another process is at it. A guard that a crash left behind goes after a minute.
      try { if (Date.now() - fs.statSync(guard).mtimeMs > 60 * 1000) fs.unlinkSync(guard); } catch { /* gone already */ }
      return false;
    }
    try {
      const now = this.lockInfo();
      if (!now?.stale || now.token !== held.token) return false;
      fs.unlinkSync(file);
      fs.writeFileSync(file, mine, { flag: 'wx', mode: 0o600 });
      logger.warn('took over the key-fetch lock of a process that is gone', { pid: held.pid, since: held.at });
      return true;
    } catch {
      return false; // another process was quicker to create the new lock
    } finally {
      try { fs.unlinkSync(guard); } catch { /* it goes after a minute */ }
    }
  }

  /** True while this process holds the lock: the file itself is asked, not our memory of it. */
  holdsLock() {
    return heldTokens.has(parseJson(safeRead(this._f(LOCK_FILE)))?.token);
  }

  _unlock(token) {
    const file = this._f(LOCK_FILE);
    for (let attempt = 1; ; attempt += 1) {
      try {
        if (parseJson(fs.readFileSync(file, 'utf8'))?.token === token) fs.unlinkSync(file);
        return;
      } catch (e) {
        if (e.code === 'ENOENT') return;
        if (retryOnWindows(e, attempt)) continue;
        logger.warn(`the key-fetch lock could not be released (${e.code}); it expires by itself`);
        return;
      }
    }
  }

  /** The lock's holder and whether it is stale, or null when nobody holds it. */
  lockInfo() {
    const file = this._f(LOCK_FILE);
    let modified;
    try { modified = fs.statSync(file).mtimeMs; } catch { return null; }
    const lock = parseJson(safeRead(file)) || {};
    // Its own time, when it can be read: a file's time can come from another clock (a network folder).
    const ageMs = Date.now() - (Date.parse(lock.at) || modified);
    let gone = false;
    if (lock.host === os.hostname() && Number.isInteger(lock.pid)) {
      // Our own pid with a token we do not hold: left by an earlier process that
      // had the same pid (a restarted container).
      gone = lock.pid === process.pid ? !heldTokens.has(lock.token) : !processIsAlive(lock.pid);
    }
    return { token: lock.token ?? null, pid: lock.pid ?? null, at: lock.at ?? null, ageMs, stale: gone || ageMs > LOCK_STALE_MS };
  }

  /** Whether this process can write the folder, without writing anything. */
  writable() {
    try {
      fs.accessSync(this.dir, fs.constants.W_OK | fs.constants.X_OK);
      return { ok: true, errorCode: null };
    } catch (e) {
      return { ok: false, errorCode: e.code };
    }
  }
}

// A key GHI returned: the one place X, Y, A and B change.
function receive(state, { ghiPem, pair, wrapKey, repeat, now }) {
  const { nc } = state;
  const replaced = [];
  if (repeat) {
    replaced.push(nc.current); // the day's earlier B. X and A stay: GHI keep using them all day.
  } else {
    replaced.push(nc.previous);
    state.ghi.previous = wrapKey;
    nc.previous = nc.current;
  }
  nc.older = [...replaced, ...without(nc.pending, pair), ...nc.older].filter(Boolean).slice(0, MAX_KEPT_KEYS);
  nc.pending = [];
  nc.current = pair;
  state.ghi.current = normalizePem(ghiPem);
  state.ghi.receivedAt = now.toISOString();
  state.next = null;
}

const without = (pairs, pair) => pairs.filter((p) => p.publicKey !== pair.publicKey);

function notWritable(name, e) {
  return configError(
    `Galaxy key store: ${name} cannot be written (${e.code}). The user this service runs as must be able to write to the key store folder (GX_KEY_STORE_DIR).`,
    { details: { errorCode: e.code } },
  );
}

function parseJson(text) {
  try { return text ? JSON.parse(text) : null; } catch { return null; }
}

function safeRead(file) {
  try { return fs.readFileSync(file, 'utf8'); } catch { return null; }
}

function processIsAlive(pid) {
  try { process.kill(pid, 0); return true; } catch (e) { return e.code !== 'ESRCH'; }
}

// Windows refuses to open, replace or delete a file for the instant another
// process has it open. Elsewhere the same code is a real permission problem.
function retryOnWindows(e, attempt) {
  if (process.platform !== 'win32' || attempt >= 100 || !['EPERM', 'EACCES', 'EBUSY'].includes(e.code)) return false;
  pauseSync(5 + Math.floor(Math.random() * 20));
  return true;
}

function publicPemOf(privatePem) {
  return crypto.createPublicKey(crypto.createPrivateKey(privatePem)).export({ type: 'spki', format: 'pem' });
}

/** A short fingerprint of a PUBLIC key (sha256 of its SPKI): safe to log, and to compare two servers by. */
export function keyFingerprint(pem) {
  if (!pem) return null;
  try {
    const der = crypto.createPublicKey(normalizePem(pem)).export({ type: 'spki', format: 'der' });
    return crypto.createHash('sha256').update(der).digest('hex').slice(0, 12);
  } catch {
    return 'unreadable';
  }
}

export function normalizePem(pem) {
  const s = String(pem).trim();
  if (s.includes('BEGIN')) return s;
  const wrapped = s.replace(/\s+/g, '').match(/.{1,64}/g).join('\n');
  return `-----BEGIN PUBLIC KEY-----\n${wrapped}\n-----END PUBLIC KEY-----\n`;
}

/**
 * Inverse of normalizePem: the bare base64 SPKI body on one line, with no
 * BEGIN/END lines and no line breaks. This is the form GHI wants as the
 * plaintext of a getCurrent/getNextPubKey payload (GHI mail, 30 Sep 2026).
 */
export function pemBody(pem) {
  return crypto.createPublicKey(normalizePem(pem)).export({ type: 'spki', format: 'der' }).toString('base64');
}
